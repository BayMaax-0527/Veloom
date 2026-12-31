import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { type ApiChatTurnMessage, TurnInbox } from "@veloom/acp-gateway";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import type { MainRuntime } from "../apps/desktop/src/MainRuntime.js";
import {
  disposeAllSessionMcpPools,
  disposeSessionMcpPool,
  getSessionMcpPoolStats,
  SessionMcpBridgeAdapter,
} from "../apps/desktop/src/SessionMcpPool.js";
import { SidechatService } from "../apps/desktop/src/SidechatService.js";
import { type SubagentDirectRunParams, SubagentService } from "../apps/desktop/src/SubagentService.js";
import { DEFAULT_PERMISSION_POLICY } from "../packages/config-store/src/StoreHelpers.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import type { ApiProviderProfile, McpServerConfig } from "../packages/shared/src/Types.js";

const mockNetState: { fetchImpl: typeof fetch; resolveProxyImpl: (url: string) => Promise<string> } = {
  fetchImpl: async () => new Response("{}", { status: 200 }),
  resolveProxyImpl: async () => "DIRECT",
};

const electronStubUrl =
  "data:text/javascript," +
  encodeURIComponent(
    [
      "export const net = { fetch: (...a) => globalThis.__vlB3NetFetch(...a) };",
      "export const session = { defaultSession: { resolveProxy: (u) => globalThis.__vlB3ResolveProxy(u) } };",
      "export const app = { getPath: () => '/tmp', isReady: () => false };",
      "export const BrowserWindow = {}, Menu = {}, Tray = {}, ipcMain = {}, shell = {}, dialog = {}, globalShortcut = {}, nativeTheme = {}, safeStorage = {}, screen = {}, nativeImage = {}, protocol = {};",
      "export const Notification = { isSupported: () => false };",
    ].join("\n")
  );
(globalThis as Record<string, unknown>).__vlB3NetFetch = (input: RequestInfo | URL, init?: RequestInit) =>
  mockNetState.fetchImpl(input, init);
(globalThis as Record<string, unknown>).__vlB3ResolveProxy = (url: string) =>
  mockNetState.resolveProxyImpl(url);

const electronHook = registerHooks({
  resolve(specifier, context, next) {
    return specifier === "electron" ? { shortCircuit: true, url: electronStubUrl } : next(specifier, context);
  },
});

const [
  { isSubagentProxyPacActive, resolveSubagentSystemProxyActive, runDesktopDirectSubagent },
  { isUnsolicitedReadOnlyModeViolation, runDesktopAcpSubagent },
  { runDesktopAcpSidechatPrompt },
] = await Promise.all([
  import("../apps/desktop/src/SubagentDesktopRunner.js"),
  import("../apps/desktop/src/SubagentAcpRunner.js"),
  import("../apps/desktop/src/SidechatAcpRunner.js"),
]).finally(() => electronHook.deregister());

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const waitMs = (ms: number) => new Promise((r) => setTimeout(r, ms));

function makeApiProfile(overrides: Partial<ApiProviderProfile> = {}): ApiProviderProfile {
  return {
    id: "prof-test",
    name: "Test Direct API",
    protocol: "openai-compatible",
    baseUrl: "https://api.example.test/v1",
    apiKey: "sk-test-key",
    defaultModel: "gpt-4o-mini",
    models: ["gpt-4o-mini", "gpt-4o"],
    enabled: true,
    ...overrides,
  };
}

function makeOpenAiSse(text: string, usage: { prompt: number; completion: number; total: number }): Response {
  const frames = [
    { choices: [{ delta: { content: text }, finish_reason: "stop" }], usage: null },
    {
      choices: [],
      usage: {
        prompt_tokens: usage.prompt,
        completion_tokens: usage.completion,
        total_tokens: usage.total,
      },
    },
  ];
  return new Response(frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join(""), {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

test("R1-P1-06: sendSubagentMessage never drops queued/concurrent follow-ups on running ACP or Direct maxRounds subagents", async (t) => {
  const db = new VeloomDatabase(":memory:");
  t.after(() => db.close());
  const proj = db.upsertProject("SubProj", process.cwd());
  const rootSess = db.createSession(proj.id, "api:prof-test", "Root");
  const parentInbox = new TurnInbox();

  // 1. Running ACP subagent receives two concurrent follow-ups while Turn 1 is still active.
  const acpPrompts: string[] = [];
  const acpGate1 = deferred<{ text: string; stopReason: string }>();
  const acpGate2 = deferred<{ text: string; stopReason: string }>();

  const directCalls: Array<{ messages: ApiChatTurnMessage[] }> = [];
  const directGate1 = deferred<{ text: string; stopReason: string }>();

  const service = new SubagentService({
    getSession: (id) => db.getSession(id),
    getProject: (id) => db.getProject(id),
    listMessages: (id) => db.listMessages(id),
    listApiProfiles: async () => [makeApiProfile()],
    getInbox: (id) => (id === rootSess.id ? parentInbox : undefined),
    isTurnActive: () => true,
    runAcpSubagent: async (params) => {
      acpPrompts.push(params.promptText);
      if (acpPrompts.length === 1) return await acpGate1.promise;
      return await acpGate2.promise;
    },
    runDirectSubagent: async (params: SubagentDirectRunParams) => {
      directCalls.push({ messages: params.messages.map((m) => ({ ...m })) });
      if (directCalls.length === 1) {
        const res = await directGate1.promise;
        // Simulate ApiModelLoop maxRounds returning late steer to nextTurn.
        const claimed = params.inbox.claimStep();
        if (claimed.length > 0) params.inbox.returnClaims(claimed, "nextTurn");
        return res;
      }
      return { text: "Direct Turn 2 done", stopReason: "end_turn" };
    },
  });
  t.after(() => service.disposeAll());

  const acpLaunch = await service.launchSubagent({
    parentSessionId: rootSess.id,
    name: "acp-worker",
    prompt: "Initial ACP task",
    providerKind: "acp",
    providerId: "codex",
  });
  assert.equal(acpLaunch.ok, true);
  await waitMs(15);
  assert.equal(acpPrompts.length, 1);

  const follow1 = await service.sendSubagentMessage(acpLaunch.agent!.id, "Follow-up instruction 1");
  const follow2 = await service.sendSubagentMessage(acpLaunch.agent!.id, "Follow-up instruction 2");
  assert.equal(follow1.ok, true);
  assert.equal(follow2.ok, true);

  acpGate1.resolve({ text: "Turn 1 ACP reply", stopReason: "end_turn" });
  await waitMs(25);
  assert.equal(acpPrompts.length, 2, "ACP subagent must automatically continue to drain queued follow-ups");
  const secondPrompt = acpPrompts[1]!;
  assert.ok(
    secondPrompt.indexOf("Initial ACP task") < secondPrompt.indexOf("Turn 1 ACP reply") &&
      secondPrompt.indexOf("Turn 1 ACP reply") < secondPrompt.indexOf("Follow-up instruction 1") &&
      secondPrompt.indexOf("Follow-up instruction 1") < secondPrompt.indexOf("Follow-up instruction 2"),
    `Continuation prompt must keep chronological [user, assistant, follow-ups] order, got:\n${secondPrompt}`
  );

  acpGate2.resolve({ text: "Turn 2 ACP reply", stopReason: "end_turn" });
  await service.waitForTreeWork(rootSess.id);
  const settledAcp = service.getAgent(acpLaunch.agent!.id);
  assert.equal(settledAcp?.status, "completed");
  assert.deepEqual(
    settledAcp?.transcript.map((m) => [m.role, m.text]),
    [
      ["user", "Initial ACP task"],
      ["assistant", "Turn 1 ACP reply"],
      ["user", "Follow-up instruction 1"],
      ["user", "Follow-up instruction 2"],
      ["assistant", "Turn 2 ACP reply"],
    ]
  );

  // 2. Direct subagent hitting maxRounds (steer returned to nextTurn) drains via automatic Turn 2.
  const directLaunch = await service.launchSubagent({
    parentSessionId: rootSess.id,
    name: "direct-worker",
    prompt: "Initial direct task",
    providerKind: "spawn",
  });
  assert.equal(directLaunch.ok, true);
  await waitMs(15);
  assert.equal(directCalls.length, 1);

  const lateFollow = await service.sendSubagentMessage(directLaunch.agent!.id, "Late tail steer");
  assert.equal(lateFollow.ok, true);
  directGate1.resolve({ text: "Partial before maxRounds", stopReason: "end_turn" });
  await service.waitForTreeWork(rootSess.id);

  assert.equal(directCalls.length, 2, "Direct subagent must drain nextTurn steer in continuation turn");
  assert.deepEqual(
    directCalls[1]!.messages.map((m) => [m.role, m.content]),
    [
      ["user", "Initial direct task"],
      ["assistant", "Partial before maxRounds"],
      ["user", "Late tail steer"],
    ]
  );
  assert.equal(service.getAgent(directLaunch.agent!.id)?.status, "completed");
});

test("R2-P1-05: interruptSubagent serializes resume behind teardown, blocks stale modelId clobbering, and isolates inbox", async (t) => {
  const db = new VeloomDatabase(":memory:");
  t.after(() => db.close());
  const proj = db.upsertProject("IntProj", process.cwd());
  const rootSess = db.createSession(proj.id, "api:prof-test", "Root");

  let activeInsideRunner = 0;
  let maxConcurrentInsideRunner = 0;
  let run1UnwoundAt = 0;
  let run2StartedAt = 0;
  let stolenByRun1 = 0;
  const run2CapturedMessages: ApiChatTurnMessage[][] = [];
  const run1UnwindGate = deferred<void>();
  let callIndex = 0;

  const service = new SubagentService({
    getSession: (id) => db.getSession(id),
    getProject: (id) => db.getProject(id),
    listMessages: (id) => db.listMessages(id),
    listApiProfiles: async () => [makeApiProfile()],
    runDirectSubagent: async (params) => {
      callIndex += 1;
      const myCall = callIndex;
      activeInsideRunner += 1;
      maxConcurrentInsideRunner = Math.max(maxConcurrentInsideRunner, activeInsideRunner);
      try {
        if (myCall === 1) {
          await run1UnwindGate.promise;
          // Attempt to steal messages from old inbox while unwinding after interrupt.
          stolenByRun1 = params.inbox.claimStep().length;
          run1UnwoundAt = performance.now();
          return { text: "STALE_RUN_1_TEXT", stopReason: "end_turn" };
        }
        run2StartedAt = performance.now();
        run2CapturedMessages.push(params.messages.map((m) => ({ ...m })));
        assert.equal(
          params.inbox.hasPending,
          false,
          "Messages added while waiting on prevRun must already be in messages and not duplicated in inbox"
        );
        return { text: "CLEAN_RUN_2_TEXT", stopReason: "end_turn" };
      } finally {
        activeInsideRunner -= 1;
      }
    },
    runAcpSubagent: async (params) => {
      // Used to test stale modelId guard on ACP runner as well.
      if (params.promptText.includes("ACP_FIRST")) {
        await waitMs(45);
        return { text: "stale", stopReason: "end_turn", modelId: "stale-clobber-model" };
      }
      return { text: "fresh", stopReason: "end_turn", modelId: "gpt-5-fresh" };
    },
  });
  t.after(() => service.disposeAll());

  const launched = await service.launchSubagent({
    parentSessionId: rootSess.id,
    name: "worker-interrupt",
    prompt: "Run 1 task",
  });
  assert.equal(launched.ok, true);
  await waitMs(15);

  // Interrupt synchronously, then IMMEDIATELY resume and enqueue another follow-up before Run 1 unwinds.
  const interrupted = service.interruptSubagent(launched.agent!.id);
  assert.equal(interrupted.ok, true);
  assert.equal(interrupted.agent?.status, "interrupted");

  const resume1 = await service.sendSubagentMessage(launched.agent!.id, "Run 2 primary");
  const resume2 = await service.sendSubagentMessage(launched.agent!.id, "Run 2 queued during unwind");
  assert.equal(resume1.ok, true);
  assert.equal(resume2.ok, true);

  // Confirm Run 2 has NOT entered the runner yet while Run 1 is still unwinding.
  await waitMs(20);
  assert.equal(run2StartedAt, 0, "Run 2 must wait until Run 1 unwinds completely");

  // Release Run 1 unwind -> Run 2 may now start cleanly.
  run1UnwindGate.resolve();
  await service.waitForTreeWork(rootSess.id);
  await service.waitForAgentTeardown(launched.agent!.id);

  assert.equal(maxConcurrentInsideRunner, 1, "Run 1 and Run 2 must NEVER execute concurrently");
  assert.ok(run2StartedAt >= run1UnwoundAt, "Run 2 must start strictly after Run 1 finishes unwinding");
  assert.equal(stolenByRun1, 0, "Unwinding Run 1 must not steal Run 2 inbox messages");
  assert.equal(run2CapturedMessages.length, 1);
  const run2UserTexts = run2CapturedMessages[0]!.filter((m) => m.role === "user").map((m) => m.content);
  assert.deepEqual(run2UserTexts, ["Run 1 task", "Run 2 primary", "Run 2 queued during unwind"]);
  assert.equal(service.getAgent(launched.agent!.id)?.status, "completed");

  // Verify stale modelId from an interrupted ACP run never overwrites agent.modelId.
  const acpSub = await service.launchSubagent({
    parentSessionId: rootSess.id,
    name: "acp-model-guard",
    prompt: "ACP_FIRST",
    providerKind: "acp",
    providerId: "codex",
    modelId: "initial-model",
  });
  assert.equal(acpSub.ok, true);
  await waitMs(10);
  service.interruptSubagent(acpSub.agent!.id);
  await service.waitForAgentTeardown(acpSub.agent!.id);
  assert.equal(
    service.getAgent(acpSub.agent!.id)?.modelId,
    "initial-model",
    "Stale interrupted run must never clobber agent.modelId"
  );
});

test("R2-P1-04: SessionMcpPool decouples shared lazy connect from Caller 1 AbortSignal and keeps live MCP server on single-tool timeout", async (t) => {
  const workDir = await realpath(await mkdtemp(join(tmpdir(), "vl-b3-mcppool-")));
  const spawnLogPath = join(workDir, "spawns.log");
  const serverScript = join(workDir, "mock-lazy-mcp.mjs");
  t.after(async () => {
    await disposeAllSessionMcpPools();
    await moveToSystemTrash(workDir).catch(() => {});
  });

  await writeFile(
    serverScript,
    `
import { appendFileSync } from "node:fs";
const initDelay = Number(process.env.MOCK_INIT_DELAY_MS || "140");
appendFileSync(${JSON.stringify(spawnLogPath)}, String(process.pid) + "\\n");
let buf = "";
function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}
process.stdin.on("data", (chunk) => {
  buf += chunk.toString("utf8");
  for (let i = buf.indexOf("\\n"); i >= 0; i = buf.indexOf("\\n")) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      setTimeout(() => {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion: "2024-11-05",
            capabilities: { tools: {} },
            serverInfo: { name: "mock-lazy", version: "1.0.0" },
          },
        });
      }, initDelay);
    } else if (msg.method === "tools/list") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          tools: [
            { name: "fast_tool", description: "fast", inputSchema: { type: "object", properties: {} } },
            { name: "slow_tool", description: "slow", inputSchema: { type: "object", properties: {} } },
          ],
        },
      });
    } else if (msg.method === "tools/call") {
      const delay = msg.params?.name === "slow_tool" ? 260 : 90;
      setTimeout(() => {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: { content: [{ type: "text", text: JSON.stringify({ pid: process.pid, tool: msg.params?.name }) }] },
        });
      }, delay);
    }
  }
});
`,
    "utf8"
  );

  const makeLazyCfg = (id: string, initDelayMs = 150): McpServerConfig => ({
    id,
    name: id,
    source: "user",
    transport: "stdio",
    command: process.execPath,
    args: [serverScript],
    env: { MOCK_INIT_DELAY_MS: String(initDelayMs) },
    enabled: true,
    sessionScopedLazy: true,
    lazyToolDefs: [
      { name: "fast_tool", description: "fast", inputSchema: { type: "object" }, readOnlyHint: true },
      { name: "slow_tool", description: "slow", inputSchema: { type: "object" }, readOnlyHint: true },
    ],
  });

  // 1. Caller 1 aborts during slow lazy connect -> Caller 2 STILL receives the shared connection and succeeds!
  const adapterA = new SessionMcpBridgeAdapter({ sessionKey: "sess-a" });
  const connA = await adapterA.connectServers([makeLazyCfg("lazy-a", 160)]);
  const fastNameA = connA.tools.find((tool) => tool.name.endsWith("fast_tool"))!.name;
  const slowNameA = connA.tools.find((tool) => tool.name.endsWith("slow_tool"))!.name;

  const ac1 = new AbortController();
  const ac2 = new AbortController();
  const p1 = adapterA.callTool(fastNameA, {}, ac1.signal);
  const p2 = adapterA.callTool(fastNameA, {}, ac2.signal);
  setTimeout(() => ac1.abort(new Error("CALLER1_ABORT")), 35);

  await assert.rejects(() => p1, /CALLER1_ABORT/);
  const res2 = await p2;
  assert.equal(Boolean(res2.isError), false);
  const parsed2 = JSON.parse(res2.outputText) as { pid: number };
  assert.ok(parsed2.pid > 0);
  const spawnsAfterA = (await readFile(spawnLogPath, "utf8")).trim().split("\n").filter(Boolean);
  assert.equal(spawnsAfterA.length, 1, "Shared lazy connect must spawn only once even if Caller 1 aborts");

  // 2. Single-tool timeout/abort does NOT kill live MCP server serving concurrent sibling calls!
  const acSlow = new AbortController();
  const slowCall = adapterA.callTool(slowNameA, {}, acSlow.signal);
  const siblingFast = adapterA.callTool(fastNameA, {});
  setTimeout(() => acSlow.abort(new Error("SINGLE_TOOL_TIMEOUT")), 30);

  await assert.rejects(() => slowCall, /SINGLE_TOOL_TIMEOUT/);
  const siblingRes = await siblingFast;
  assert.equal(Boolean(siblingRes.isError), false);
  const siblingPid = (JSON.parse(siblingRes.outputText) as { pid: number }).pid;
  assert.equal(siblingPid, parsed2.pid, "Sibling concurrent tool must succeed on the SAME live MCP process");
  assert.equal(getSessionMcpPoolStats().connected, 1);

  const followUpRes = await adapterA.callTool(fastNameA, {});
  assert.equal((JSON.parse(followUpRes.outputText) as { pid: number }).pid, parsed2.pid);

  // 3. Caller 2 aborts during slow lazy connect -> rejects promptly while Caller 1 succeeds!
  const adapterB = new SessionMcpBridgeAdapter({ sessionKey: "sess-b" });
  const connB = await adapterB.connectServers([makeLazyCfg("lazy-b", 220)]);
  const fastNameB = connB.tools.find((tool) => tool.name.endsWith("fast_tool"))!.name;
  const acB1 = new AbortController();
  const acB2 = new AbortController();
  const tStartB = Date.now();
  const pB1 = adapterB.callTool(fastNameB, {}, acB1.signal);
  const pB2 = adapterB.callTool(fastNameB, {}, acB2.signal);
  setTimeout(() => acB2.abort(new Error("CALLER2_ABORT")), 30);
  await assert.rejects(() => pB2, /CALLER2_ABORT/);
  assert.ok(Date.now() - tStartB < 180, "Caller 2 abort must reject promptly without waiting for connect");
  const resB1 = await pB1;
  assert.equal(Boolean(resB1.isError), false);
  await disposeSessionMcpPool("sess-b");

  // 4. All waiters aborting during connect cancels and cleans pool entry.
  const adapterC = new SessionMcpBridgeAdapter({ sessionKey: "sess-c" });
  const connC = await adapterC.connectServers([makeLazyCfg("lazy-c", 300)]);
  const fastNameC = connC.tools.find((tool) => tool.name.endsWith("fast_tool"))!.name;
  const acC1 = new AbortController();
  const acC2 = new AbortController();
  const pC1 = adapterC.callTool(fastNameC, {}, acC1.signal);
  const pC2 = adapterC.callTool(fastNameC, {}, acC2.signal);
  setTimeout(() => {
    acC1.abort(new Error("ALL_ABORT_1"));
    acC2.abort(new Error("ALL_ABORT_2"));
  }, 30);
  await assert.rejects(() => pC1, /ALL_ABORT_1/);
  await assert.rejects(() => pC2, /ALL_ABORT_2/);
  await disposeSessionMcpPool("sess-a");
  assert.deepEqual(getSessionMcpPoolStats(), { count: 0, connected: 0 });
});

test("R5-P1-04 & R1-P1-01: DatabaseUsage safe charges parsing, Direct Subagent & Sidechat billing, and dynamic system proxy detection", async (t) => {
  const workDir = await realpath(await mkdtemp(join(tmpdir(), "vl-b3-usage-")));
  const dbPath = join(workDir, "usage.sqlite");
  const db = new VeloomDatabase(dbPath);
  t.after(async () => {
    db.close();
    await moveToSystemTrash(workDir).catch(() => {});
  });

  // 1. DatabaseUsage: malformed usage_breakdowns.charges never crashes getUsageStats or listSessionUsageEvents.
  const proj = db.upsertProject("BillingProj", workDir);
  const sess = db.createSession(proj.id, "api:prof-test", "Billing Chat");
  const evGood = db.recordUsageEvent({
    sessionId: sess.id,
    projectId: proj.id,
    source: "chat",
    providerId: "api:prof-test",
    modelId: "gpt-4o-mini",
    inputTokens: 10,
    outputTokens: 5,
    totalTokens: 15,
    costsByCurrency: { USD: 0.5, EUR: 0.25 },
  });
  const evCorrupt = db.recordUsageEvent({
    sessionId: sess.id,
    projectId: proj.id,
    source: "chat",
    providerId: "api:prof-test",
    modelId: "gpt-4o-mini",
    inputTokens: 20,
    outputTokens: 10,
    totalTokens: 30,
  });
  // Inject malformed JSON & prototype pollution attempts directly into usage_breakdowns.
  const rawSql = new DatabaseSync(dbPath);
  try {
    rawSql
      .prepare("INSERT INTO usage_breakdowns(usage_id, charges) VALUES (?, ?)")
      .run(evCorrupt, "{corrupted-not-json");
    rawSql
      .prepare("UPDATE usage_breakdowns SET charges = ? WHERE usage_id = ?")
      .run('{"USD": 0.5, "EUR": 0.25, "__proto__": 999, "BAD": -10}', evGood);
  } finally {
    rawSql.close();
  }

  const statsAfterCorrupt = db.getUsageStats("all");
  assert.equal(statsAfterCorrupt.totals.turns, 2);
  assert.equal(statsAfterCorrupt.totals.totalTokens, 45);
  assert.deepEqual({ ...statsAfterCorrupt.totals.costsByCurrency }, { USD: 0.5, EUR: 0.25 });
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
  const sessRows = db.listSessionUsageEvents(sess.id);
  assert.equal(sessRows.length, 2);
  assert.deepEqual(sessRows[0]!.charges, { USD: 0.5, EUR: 0.25 });
  assert.deepEqual(sessRows[1]!.charges, {});

  // 2. Direct Subagent billing via runDesktopDirectSubagent -> writes to rt.db.recordUsageEvent.
  mockNetState.fetchImpl = async () =>
    makeOpenAiSse("Subagent verified.", { prompt: 120, completion: 45, total: 165 });
  mockNetState.resolveProxyImpl = async () => "PROXY 127.0.0.1:7890; DIRECT";

  const fakeRt = {
    db,
    dataDir: workDir,
    canvasRuntimeDir: join(workDir, "canvas"),
    draftsDir: join(workDir, "drafts"),
    cachedPreferences: { runtimeEnv: {}, agent: { maxToolRounds: 4 }, agentRuntime: {} },
    sessionWorkflows: { getPlanMode: () => false },
    teamBoard: { isTeamModeEnabled: () => false },
    subagents: {},
    llmCircuitBreaker: undefined,
    configStore: {
      getPermissionPolicy: async () => DEFAULT_PERMISSION_POLICY,
      listSkills: async () => [],
      listPlugins: async () => [],
    },
  } as unknown as MainRuntime;

  const directSubRes = await runDesktopDirectSubagent(fakeRt, {
    agentId: "sub_bill_1",
    name: "billed-worker",
    role: "worker",
    parentSessionId: sess.id,
    rootSessionId: sess.id,
    depth: 1,
    maxDepth: 3,
    projectRoot: workDir,
    projectName: proj.name,
    providerId: "api:prof-test",
    profile: makeApiProfile(),
    modelId: "gpt-4o-mini",
    systemPrompt: "sys",
    messages: [{ role: "user", content: "Check files" }],
    inbox: new TurnInbox(),
    signal: new AbortController().signal,
  });
  assert.equal(directSubRes.text, "Subagent verified.");
  const statsAfterSub = db.getUsageStats("all");
  assert.equal(statsAfterSub.totals.turns, 3);
  assert.equal(statsAfterSub.totals.totalTokens, 45 + 165);

  // 3. Direct Sidechat billing via SidechatService + MainRuntimeAgent wiring check.
  const sidechat = new SidechatService({
    getSession: (id) => db.getSession(id),
    getProjectPath: (id) => db.getProject(id)?.path,
    listMessages: (id) => db.listMessages(id),
    listApiProfiles: async () => [makeApiProfile()],
    recordUsageEvent: (event) => {
      db.recordUsageEvent(event);
    },
    fetchImpl: async () => makeOpenAiSse("Sidechat reply.", { prompt: 80, completion: 30, total: 110 }),
  });
  const sideRes = await sidechat.createSidechat({
    parentSessionId: sess.id,
    initialPrompt: "Explain this quickly",
  });
  assert.equal(sideRes.ok, true);
  const statsAfterSide = db.getUsageStats("all");
  assert.equal(statsAfterSide.totals.turns, 4);
  assert.equal(statsAfterSide.totals.totalTokens, 45 + 165 + 110);

  const mainRuntimeAgentSrc = await readFile(
    join(process.cwd(), "apps/desktop/src/MainRuntimeAgent.ts"),
    "utf8"
  );
  assert.match(
    mainRuntimeAgentSrc,
    /recordUsageEvent:\s*\(input\)\s*=>\s*\{[\s\S]*rt\.db\?\.recordUsageEvent/
  );

  // 4. R1-P1-01: Dynamic system proxy resolution in SubagentDesktopRunner.
  assert.equal(isSubagentProxyPacActive("DIRECT"), false);
  assert.equal(isSubagentProxyPacActive("DIRECT; PROXY 127.0.0.1:7890"), false);
  assert.equal(isSubagentProxyPacActive("PROXY 127.0.0.1:7890; DIRECT"), true);
  assert.equal(isSubagentProxyPacActive("SOCKS5 127.0.0.1:1080"), true);
  assert.equal(
    await resolveSubagentSystemProxyActive("https://example.com", {
      resolveProxy: async () => "PROXY 127.0.0.1:7890",
      env: {},
    }),
    true
  );
  assert.equal(
    await resolveSubagentSystemProxyActive("https://example.com", {
      resolveProxy: async () => "DIRECT",
      env: { HTTPS_PROXY: "http://127.0.0.1:9999" },
    }),
    false
  );
  const runnerSrc = await readFile(join(process.cwd(), "apps/desktop/src/SubagentDesktopRunner.ts"), "utf8");
  assert.equal(runnerSrc.includes("proxyEnabled: false"), false);
  assert.match(runnerSrc, /mcpFetch:\s*electronFetch/);
});

test("R1-P1-02 & R5-P1-04: ACP Subagent & Sidechat fail-closed Plan Mode, unsolicited mode-switch block, and ACP usage billing", async (t) => {
  const workDir = await realpath(await mkdtemp(join(tmpdir(), "vl-b3-acp-")));
  const mockAcpScript = join(workDir, "mock-acp-agent.mjs");
  const db = new VeloomDatabase(":memory:");
  t.after(async () => {
    db.close();
    await moveToSystemTrash(workDir).catch(() => {});
  });

  // Unit assertions for isUnsolicitedReadOnlyModeViolation.
  const modeCases: Array<[boolean, string | null, string, boolean]> = [
    [false, "plan", "yolo", false],
    [true, "plan", "plan", false],
    [true, "plan", "yolo", true],
    [true, "plan", "default", true],
    [true, null, "default", true],
    [true, null, "plan", false],
  ];
  for (const [enforceReadOnlyMode, lockedSafeModeId, nextModeId, expected] of modeCases) {
    assert.equal(
      isUnsolicitedReadOnlyModeViolation({ enforceReadOnlyMode, lockedSafeModeId, nextModeId }),
      expected
    );
  }

  // Real stdio mock ACP subprocess controllable via MOCK_ACP_SCENARIO env var.
  await writeFile(
    mockAcpScript,
    `const scenario = process.env.MOCK_ACP_SCENARIO || "safe_with_usage";
let buf = "";
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
process.stdin.on("data", (chunk) => {
  buf += chunk.toString("utf8");
  for (let i = buf.indexOf("\\n"); i >= 0; i = buf.indexOf("\\n")) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: "mock-acp", version: "1.0.0" } } });
    } else if (msg.method === "session/new") {
      if (scenario === "permissive_only") {
        send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-s-perm", modes: { currentModeId: "yolo", availableModes: [{ id: "yolo", name: "YOLO" }, { id: "auto_edit", name: "Auto Edit" }] } } });
      } else if (scenario === "refuse_safe_mode") {
        send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-s-refuse", configOptions: [{ id: "mode", category: "mode", type: "select", name: "Mode", currentValue: "default", options: [{ value: "plan", name: "Plan" }, { value: "default", name: "Default" }] }] } });
      } else {
        send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-s-" + scenario, modes: { currentModeId: "default", availableModes: [{ id: "plan", name: "Plan" }, { id: "default", name: "Default" }, { id: "yolo", name: "YOLO" }] } } });
      }
    } else if (msg.method === "session/set_config_option") {
      const val = scenario === "refuse_safe_mode" ? "default" : msg.params.value;
      send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [{ id: "mode", category: "mode", type: "select", name: "Mode", currentValue: val, options: [{ value: "plan", name: "Plan" }, { value: "default", name: "Default" }] }] } });
    } else if (msg.method === "session/set_mode") {
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
    } else if (msg.method === "session/prompt") {
      if (scenario === "unsolicited_mode_switch" || scenario === "unsolicited_default_overwrite") {
        const nextMode = scenario === "unsolicited_mode_switch" ? "yolo" : "default";
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "current_mode_update", currentModeId: nextMode } } });
        setTimeout(() => send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }), 80);
      } else if (scenario === "unsolicited_config_mode_switch") {
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "config_option_update", configOptions: [{ id: "mode", category: "mode", type: "select", name: "Mode", currentValue: "auto_edit", options: [{ value: "plan", name: "Plan" }, { value: "auto_edit", name: "Auto Edit" }] }] } } });
        setTimeout(() => send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }), 80);
      } else {
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ACP ok" } } } });
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "usage_update", used: 250, size: 100000, cost: { amount: 0.04, currency: "USD" } } } });
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 200, outputTokens: 50, totalTokens: 250 } } });
      }
    }
  }
});`,
    "utf8"
  );

  const proj = db.upsertProject("AcpProj", workDir);
  const rootSess = db.createSession(proj.id, "mock-acp" as never, "ACP Root");
  let planModeOn = true;

  const makeAcpRt = (scenario: string): MainRuntime =>
    ({
      appRoot: workDir,
      dataDir: workDir,
      db,
      cachedPreferences: {
        runtimeEnv: { customVars: { MOCK_ACP_SCENARIO: scenario } },
        cliOverrides: {},
        hiddenCliProviders: [],
        codexSessionIsolation: false,
      },
      sessionWorkflows: { getPlanMode: () => planModeOn },
      cliAgentInstaller: {
        loadCachedDynamicRecipes: async () => [
          {
            id: "mock-acp",
            label: "Mock ACP",
            vendor: "Test",
            description: "Mock ACP",
            protocol: "acp",
            launchCommand: process.execPath,
            launchArgs: [mockAcpScript],
            probeCommand: process.execPath,
          },
        ],
        getSearchDirs: () => [],
      },
      configStore: {
        getPermissionPolicy: async () => DEFAULT_PERMISSION_POLICY,
        listPlugins: async () => [],
      },
    }) as unknown as MainRuntime;

  // 1. Permissive-only modes -> both ACP Subagent (Plan Mode) & ACP Sidechat fail closed!
  await assert.rejects(
    () =>
      runDesktopAcpSubagent(makeAcpRt("permissive_only"), {
        agentId: "sub_acp_1",
        name: "acp-1",
        role: "worker",
        parentSessionId: rootSess.id,
        rootSessionId: rootSess.id,
        providerId: "mock-acp" as never,
        projectRoot: workDir,
        systemPrompt: "sys",
        promptText: "inspect",
        signal: new AbortController().signal,
      }),
    /no read-only safe mode/i
  );
  await assert.rejects(
    () =>
      runDesktopAcpSidechatPrompt(makeAcpRt("permissive_only"), {
        parentSessionId: rootSess.id,
        projectId: proj.id,
        providerId: "mock-acp" as never,
        projectPath: workDir,
        systemPrompt: "sys",
        promptText: "explain",
        signal: new AbortController().signal,
        onTextDelta: () => {},
        onThoughtDelta: () => {},
      }),
    /no read-only safe mode/i
  );

  // 2. Agent refuses to confirm requested "plan" mode -> both fail closed!
  await assert.rejects(
    () =>
      runDesktopAcpSubagent(makeAcpRt("refuse_safe_mode"), {
        agentId: "sub_acp_2",
        name: "acp-2",
        role: "worker",
        parentSessionId: rootSess.id,
        rootSessionId: rootSess.id,
        providerId: "mock-acp" as never,
        projectRoot: workDir,
        systemPrompt: "sys",
        promptText: "inspect",
        signal: new AbortController().signal,
      }),
    /did not confirm read-only safe mode/i
  );
  await assert.rejects(
    () =>
      runDesktopAcpSidechatPrompt(makeAcpRt("refuse_safe_mode"), {
        parentSessionId: rootSess.id,
        projectId: proj.id,
        providerId: "mock-acp" as never,
        projectPath: workDir,
        systemPrompt: "sys",
        promptText: "explain",
        signal: new AbortController().signal,
        onTextDelta: () => {},
        onThoughtDelta: () => {},
      }),
    /did not confirm read-only safe mode/i
  );

  // 3. Unsolicited mid-prompt mode switch (current_mode_update or config_option_update) -> immediately blocked!
  for (const scenario of [
    "unsolicited_mode_switch",
    "unsolicited_default_overwrite",
    "unsolicited_config_mode_switch",
  ]) {
    await assert.rejects(
      () =>
        runDesktopAcpSubagent(makeAcpRt(scenario), {
          agentId: `sub_acp_${scenario}`,
          name: "acp-unsolicited",
          role: "worker",
          parentSessionId: rootSess.id,
          rootSessionId: rootSess.id,
          providerId: "mock-acp" as never,
          projectRoot: workDir,
          systemPrompt: "sys",
          promptText: "inspect",
          signal: new AbortController().signal,
        }),
      /unsolicited (?:config )?mode switch/i
    );
    await assert.rejects(
      () =>
        runDesktopAcpSidechatPrompt(makeAcpRt(scenario), {
          parentSessionId: rootSess.id,
          projectId: proj.id,
          providerId: "mock-acp" as never,
          projectPath: workDir,
          systemPrompt: "sys",
          promptText: "explain",
          signal: new AbortController().signal,
          onTextDelta: () => {},
          onThoughtDelta: () => {},
        }),
      /unsolicited (?:config )?mode switch/i
    );
  }

  // 4. Safe ACP Subagent + Sidechat succeed and record both tokens and USD cost to DatabaseUsage!
  const acpSubOk = await runDesktopAcpSubagent(makeAcpRt("safe_with_usage"), {
    agentId: "sub_acp_ok",
    name: "acp-ok",
    role: "worker",
    parentSessionId: rootSess.id,
    rootSessionId: rootSess.id,
    providerId: "mock-acp" as never,
    projectRoot: workDir,
    systemPrompt: "sys",
    promptText: "inspect",
    signal: new AbortController().signal,
  });
  assert.equal(acpSubOk.text, "ACP ok");

  let sidechatText = "";
  const acpSideOk = await runDesktopAcpSidechatPrompt(makeAcpRt("safe_with_usage"), {
    parentSessionId: rootSess.id,
    projectId: proj.id,
    providerId: "mock-acp" as never,
    projectPath: workDir,
    systemPrompt: "sys",
    promptText: "explain",
    signal: new AbortController().signal,
    onTextDelta: (d) => {
      sidechatText += d;
    },
    onThoughtDelta: () => {},
  });
  assert.equal(acpSideOk.stopReason, "end_turn");
  assert.equal(sidechatText, "ACP ok");

  const acpStats = db.getUsageStats("all");
  assert.equal(acpStats.totals.turns, 2);
  assert.equal(acpStats.totals.inputTokens, 400);
  assert.equal(acpStats.totals.outputTokens, 100);
  assert.equal(acpStats.totals.totalTokens, 500);
  assert.ok(Math.abs((acpStats.totals.costsByCurrency.USD ?? 0) - 0.08) < 1e-9);
  planModeOn = false;
  assert.equal(planModeOn, false);
});
