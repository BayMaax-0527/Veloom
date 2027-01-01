import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { EndpointCircuitBreaker, type TurnInbox } from "@veloom/acp-gateway";
import { MASKED_SECRET, maskApiProfileForIpc } from "@veloom/config-store";
import { AgentTeamBoard } from "../apps/desktop/src/AgentTeamBoard.js";
import { CrossSessionDispatchGuard } from "../apps/desktop/src/CrossSessionTools.js";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import {
  forkSessionForModelRetryRow,
  listChildBranchesRows,
} from "../apps/desktop/src/DatabaseSessionBranches.js";
import type { LiveSessionEntry, MainRuntime } from "../apps/desktop/src/MainRuntime.js";
import { findExecutable, TerminalSessionManager } from "../apps/desktop/src/ProjectTerminalManager.js";
import { ProviderConfigCache } from "../apps/desktop/src/ProviderConfigCache.js";
import { SessionRecoveryManager } from "../apps/desktop/src/SessionRecovery.js";
import { SessionWorkflowManager } from "../apps/desktop/src/SessionWorkflowState.js";
import { WebSearchSessionGrantRegistry } from "../apps/desktop/src/WebSearchPolicy.js";
import { requestOpenAiResponses } from "../packages/acp-gateway/src/ApiOpenAiResponses.js";
import { DEFAULT_APP_PREFERENCES } from "../packages/config-store/src/Store.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import type {
  ApiProviderProfile,
  ProviderConfigState,
  StreamEvent,
  TerminalEvent,
  UsageInfo,
} from "../packages/shared/src/Types.js";
import type { WebSearchGroundingPayload } from "../packages/shared/src/WebSearchTypes.js";

const mockElectron = {
  ipcHandlers: new Map<string, (...args: unknown[]) => unknown>(),
  netFetchCalls: [] as Array<{ url: string; headers: Record<string, string> }>,
  netFetchImpl: async (_url: string, _init?: RequestInit): Promise<Response> =>
    new Response(JSON.stringify({ data: [{ id: "gpt-5" }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
};
(globalThis as Record<string, unknown>).__VELOOM_B5_CORE_ELECTRON_MOCK__ = mockElectron;

const electronStubUrl =
  "data:text/javascript," +
  encodeURIComponent(
    `const st=globalThis.__VELOOM_B5_CORE_ELECTRON_MOCK__;const n=()=>{};const an=async()=>{};
    export const ipcMain={handle:(c,f)=>{st.ipcHandlers.set(c,f)},removeHandler:(c)=>{st.ipcHandlers.delete(c)},on:n,once:n};
    export const net={fetch:async(i,init)=>{const u=typeof i==="string"?i:i?.url??String(i);const h={};if(init?.headers)new Headers(init.headers).forEach((v,k)=>{h[k.toLowerCase()]=v});st.netFetchCalls.push({url:u,headers:h});return st.netFetchImpl(u,init)}};
    export const app={getPath:()=>"/tmp",isReady:()=>true,isPackaged:false,setLoginItemSettings:n};
    export const session={defaultSession:{resolveProxy:async()=>"DIRECT",setProxy:an},fromPartition:()=>({resolveProxy:async()=>"DIRECT",setProxy:an})};
    export const shell={trashItem:an,openExternal:an,showItemInFolder:n};
    export const globalShortcut={register:()=>true,unregister:n};export const nativeTheme={themeSource:"system"};
    export const safeStorage={isEncryptionAvailable:()=>false};export const Notification={isSupported:()=>false};
    export const BrowserWindow={};export const Menu={};export const Tray={};export const dialog={};export const screen={};export const nativeImage={};export const protocol={};`
  );

const electronHook = registerHooks({
  resolve(specifier, context, next) {
    return specifier === "electron" ? { shortCircuit: true, url: electronStubUrl } : next(specifier, context);
  },
});

const [
  { registerApiProfiles },
  { registerAgentIpc },
  { ensureLiveSession, handleLiveAcpModeNotification, rememberPrePlanAcpMode, getPrePlanAcpMode },
  { closeLiveSession },
] = await Promise.all([
  import("../apps/desktop/src/MainIpcApiProfiles.js"),
  import("../apps/desktop/src/MainIpcAgent.js"),
  import("../apps/desktop/src/MainAcpSession.js"),
  import("../apps/desktop/src/MainRuntime.js"),
]).finally(() => electronHook.deregister());

function noop(): void {
  // intentional no-op
}

function makeFakeWindow(events: StreamEvent[], appRoot = "/app") {
  const wc = {
    id: 101,
    isDestroyed: () => false,
    send: (ch: string, payload: unknown) => {
      if (ch === "veloom:event") events.push(payload as StreamEvent);
    },
    mainFrame: { url: pathToFileURL(join(appRoot, "dist", "ui", "index.html")).href },
  };
  return { isDestroyed: () => false, isFocused: () => true, on: noop, webContents: wc };
}

function makeWorkflow(db: VeloomDatabase, activeTurns = new Map<string, AbortController>()) {
  return new SessionWorkflowManager({
    getPlanMode: (sid) => db.getSessionPlanMode(sid),
    setPlanMode: (sid, en) => db.setSessionPlanMode(sid, en),
    isTurnActive: (sid) => activeTurns.has(sid),
    deliverLateAnswer: noop,
  });
}

function makeConfig(
  providerId: string,
  currentModeId: string | null,
  modes: string[] = []
): ProviderConfigState {
  return {
    providerId,
    modelConfigId: null,
    currentModelId: "o3",
    models: [],
    thoughtConfigId: null,
    currentThoughtLevel: null,
    thoughtLevels: [],
    modeConfigId: null,
    modeSource: modes.length ? "session_mode" : null,
    currentModeId,
    modes: modes.map((value) => ({ value, name: value })),
    commands: [],
  };
}

function makeStubLiveEntry(
  projectPath: string,
  modeId: string,
  modes: string[],
  opts?: { inTurn?: boolean; onMode?: (m: string) => void; onClose?: () => void }
): LiveSessionEntry {
  let connected = true;
  const entry = {
    providerId: "codex",
    providerLabel: "Codex",
    projectPath,
    inTurn: Boolean(opts?.inTurn),
    approvedPermissionKeys: new Set<string>(),
    configState: makeConfig("codex", modeId, modes),
    client: {
      get isConnected() {
        return connected;
      },
      setMode: async (m: string) => opts?.onMode?.(m),
      close: async () => {
        connected = false;
        opts?.onClose?.();
      },
    },
  } as unknown as LiveSessionEntry;
  return entry;
}

function makeBaseRuntime(
  win: ReturnType<typeof makeFakeWindow>,
  extra: Record<string, unknown>
): MainRuntime {
  const lazy = new Proxy({}, { get: () => noop });
  const emptyA = async () => [];
  return {
    appRoot: "/app",
    mainWindow: win,
    loomiPopup: null,
    isQuitting: false,
    liveSessionRevision: 1,
    sessionRevisions: new Map<string, number>(),
    deferredSessionReloads: new Set<string>(),
    extensionConnections: new AbortController(),
    liveSessions: new Map<string, LiveSessionEntry>(),
    activeTurns: new Map<string, AbortController>(),
    turnInboxes: new Map<string, TurnInbox>(),
    pendingPermissions: new Map(),
    pendingElicitations: new Map(),
    apiSessionApprovedPermissions: new Map(),
    providerConfigCache: new ProviderConfigCache(),
    webSearchGrants: new WebSearchSessionGrantRegistry(),
    cachedPreferences: { ...DEFAULT_APP_PREFERENCES },
    cliAgentInstaller: { loadCachedDynamicRecipes: emptyA, getSearchDirs: () => [] },
    configStore: {
      listMcpServersWithAuth: emptyA,
      listSkills: emptyA,
      listPlugins: emptyA,
      getPermissionPolicy: async () => null,
    },
    subagents: lazy,
    goalDriver: lazy,
    sidechatService: lazy,
    ...extra,
  } as unknown as MainRuntime;
}

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function sseResponse(frames: Array<Record<string, unknown> | "[DONE]">, beforeClose?: () => void): Response {
  const enc = new TextEncoder();
  return new Response(
    new ReadableStream<Uint8Array>({
      start(ctrl) {
        for (const f of frames)
          ctrl.enqueue(enc.encode(`data: ${f === "[DONE]" ? f : JSON.stringify(f)}\n\n`));
        beforeClose?.();
        ctrl.close();
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } }
  );
}

function baseProfile(overrides: Partial<ApiProviderProfile> = {}): ApiProviderProfile {
  return {
    id: "openai-main",
    name: "OpenAI Main",
    protocol: "openai-compatible",
    baseUrl: "https://api.openai.com/v1",
    apiKey: "sk-real-secret-key",
    defaultModel: "gpt-6",
    models: ["gpt-6", "gpt-5"],
    enabled: true,
    headers: { "X-Custom-Token": "tok-real-header" },
    ...overrides,
  };
}

function makeCaller(win: ReturnType<typeof makeFakeWindow>) {
  const sender = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
  return async <T>(ch: string, ...args: unknown[]): Promise<T> => {
    const fn = mockElectron.ipcHandlers.get(ch);
    assert.ok(fn, `handler ${ch} must be registered`);
    return (await fn(sender, ...args)) as T;
  };
}

// 1. packages/acp-gateway/src/ApiOpenAiResponses.ts
test("R4-P2-05 [ApiOpenAiResponses]: SSE streaming, wire serialization, citations, tool calls, usage, replay, and errors", async () => {
  const reqs: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
  let turn = 0;
  const citeEv = (url: string, title: string, extra: Record<string, unknown> = {}) => ({
    type: "response.output_text.annotation.added",
    annotation: { type: "url_citation", url, title, ...extra },
  });
  const sse = (arr: Array<Record<string, unknown> | "[DONE]">) => sseResponse(arr);
  const fnItem = {
    type: "function_call",
    id: "fc_1",
    call_id: "call_abc",
    name: "read_file",
    arguments: '{"path":"README.md"}',
  };
  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => {
      headers[k.toLowerCase()] = v;
    });
    reqs.push({ url, headers, body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
    turn += 1;
    if (turn === 1) {
      return sse([
        { type: "response.web_search_call.in_progress", item_id: "ws_1" },
        { type: "response.web_search_call.completed", item_id: "ws_1" },
        { type: "response.reasoning_summary_text.delta", delta: "Checking..." },
        { type: "response.output_text.delta", delta: "Calling tool " },
        citeEv("https://example.com/spec", "Spec", { start_index: 0, end_index: 7 }),
        citeEv("https://example.com/spec", "Dup", { start_index: 0, end_index: 7 }),
        citeEv("javascript:alert(1)", "Bad"),
        { type: "response.output_item.added", output_index: 1, item: { ...fnItem, arguments: "" } },
        { type: "response.function_call_arguments.delta", item_id: "fc_1", delta: '{"path":' },
        { type: "response.function_call_arguments.delta", item_id: "fc_1", delta: '"README.md"}' },
        { type: "response.output_item.done", output_index: 1, item: fnItem },
        {
          type: "response.completed",
          response: {
            output: [
              { type: "reasoning", id: "rs_1", encrypted_content: "ENC_BLOB_123" },
              { type: "web_search_call", id: "ws_1", status: "completed", action: { query: "veloom api" } },
              fnItem,
            ],
            usage: {
              input_tokens: 120,
              output_tokens: 45,
              output_tokens_details: { reasoning_tokens: 15 },
              input_tokens_details: { cached_tokens: 40 },
              web_search_cost: 0.01,
              cost: { amount: 0.03, currency: "USD" },
            },
          },
        },
        "[DONE]",
      ]);
    }
    return jsonRes({
      status: "incomplete",
      output: [
        { type: "web_search_call", id: "ws_fail", status: "failed", action: { query: "fallback" } },
        { type: "message", content: [{ type: "output_text", text: "JSON fallback." }] },
      ],
      usage: { input_tokens: 200, output_tokens: 50, total_tokens: 250 },
    });
  };

  const stages: string[] = [];
  const text: string[] = [];
  const thought: string[] = [];
  const groundings: WebSearchGroundingPayload[] = [];
  const usages: UsageInfo[] = [];
  const breaker = new EndpointCircuitBreaker({ failureThreshold: 10, cooldownMs: 10_000 });
  const shared = {
    profile: baseProfile(),
    modelId: "gpt-6",
    thoughtLevel: "off",
    systemPrompt: "  System guidance  ",
    messages: [],
    tools: [{ name: "read_file", description: "Read", inputSchema: { type: "object" } }],
    callbacks: {
      onStage: (s: string) => stages.push(s),
      onTextDelta: (d: string) => text.push(d),
      onThoughtDelta: (d: string) => thought.push(d),
      onWebGrounding: (g: WebSearchGroundingPayload) => groundings.push(g),
      onUsage: (u: UsageInfo) => usages.push(u),
    },
    fetchImpl: mockFetch,
    maxRetries: 0,
    breaker,
  };

  const [res1Wire] = [
    [
      { role: "system", content: "ignored" },
      {
        role: "user",
        content: [
          { type: "text", text: "Img" },
          { type: "image_url", image_url: { url: "data:image/png;base64,AA" } },
        ],
      },
      {
        role: "assistant",
        content: "Prior",
        tool_calls: [{ id: "p1", function: { name: "old", arguments: "{}" } }],
      },
      { role: "tool", tool_call_id: "p1", content: "ok" },
      { role: "user", content: "Read README" },
    ],
  ];
  const res1 = await requestOpenAiResponses({ ...shared, nativeWebSearch: true, wireMessages: res1Wire });

  const [url0, hdr0, body0] = [reqs[0]?.url, reqs[0]?.headers, reqs[0]?.body];
  assert.equal(url0, "https://api.openai.com/v1/responses");
  assert.equal(hdr0?.authorization, "Bearer sk-real-secret-key");
  assert.equal(hdr0?.["x-custom-token"], "tok-real-header");
  assert.equal(body0?.instructions, "System guidance");
  assert.deepEqual(body0?.reasoning, { effort: "none" });
  const input1 = body0?.input as Array<Record<string, unknown>>;
  assert.equal(
    input1.some((i) => i.role === "system"),
    false
  );
  assert.equal((input1[0]?.content as Array<{ type: string }> | undefined)?.[1]?.type, "input_image");
  assert.deepEqual([input1[2]?.type, input1[3]?.type], ["function_call", "function_call_output"]);
  assert.deepEqual([text.join(""), thought.join("")], ["Calling tool ", "Checking..."]);
  assert.ok(stages.includes("tooling") && stages.includes("thinking") && stages.includes("responding"));
  assert.deepEqual(res1.calls?.[0]?.parsed, { ok: true, args: { path: "README.md" } });
  assert.equal(groundings[0]?.citations.length, 1);
  assert.deepEqual(groundings[0]?.queries, ["veloom api"]);
  assert.deepEqual(
    [usages[0]?.totalTokens, usages[0]?.thoughtTokens, usages[0]?.cachedTokens],
    [165, 15, 40]
  );
  assert.deepEqual(usages[0]?.cost, { amount: 0.03, currency: "USD" });

  // Stateless replay of encrypted reasoning + failed search unverifiedNotice + incomplete status
  const res2 = await requestOpenAiResponses({
    ...shared,
    thoughtLevel: "high",
    nativeWebSearch: false,
    wireMessages: [
      { role: "user", content: "Read README" },
      res1.assistant!,
      { role: "tool", tool_call_id: "call_abc", content: "ok" },
    ],
  });
  const input2 = reqs[1]?.body.input as Array<Record<string, unknown>>;
  assert.ok(input2.some((i) => i.type === "reasoning" && i.encrypted_content === "ENC_BLOB_123"));
  assert.deepEqual(reqs[1]?.body.reasoning, { effort: "high" });
  assert.equal(res2.stopReason, "length");
  assert.equal(res2.assistant?.content, "JSON fallback.");
  assert.ok(groundings[1]?.unverifiedNotice);

  // Error matrix: missing model, 402, 500, JSON error, SSE failure, premature EOF, abort
  const errBase = {
    profile: baseProfile({ defaultModel: "gpt-5", models: ["gpt-5"] }),
    modelId: null,
    thoughtLevel: null,
    systemPrompt: "",
    messages: [],
    wireMessages: [{ role: "user", content: "hi" }],
    nativeWebSearch: false,
    maxRetries: 0,
    breaker,
  };
  await assert.rejects(
    () => requestOpenAiResponses({ ...errBase, profile: baseProfile({ defaultModel: "", models: [] }) }),
    /未配置可用模型/
  );
  const errCases: Array<[() => Promise<Response>, RegExp]> = [
    [async () => new Response("pay", { status: 402 }), /402/],
    [async () => new Response("err", { status: 500 }), /500/],
    [async () => jsonRes({ error: { message: "bad json" } }), /bad json/],
    [
      async () => sseResponse([{ type: "response.failed", response: { error: { message: "rate fail" } } }]),
      /rate fail/,
    ],
    [async () => sseResponse([{ type: "response.output_text.delta", delta: "half" }]), /提前结束/],
  ];
  for (const [fetchImpl, pattern] of errCases) {
    await assert.rejects(() => requestOpenAiResponses({ ...errBase, fetchImpl }), pattern);
  }
  const ac = new AbortController();
  const cancelled = await requestOpenAiResponses({
    ...errBase,
    signal: ac.signal,
    fetchImpl: async () =>
      sseResponse([{ type: "response.output_text.delta", delta: "x" }], () => ac.abort()),
  });
  assert.equal(cancelled.stopReason, "cancelled");
});

// 2. apps/desktop/src/ProjectTerminalManager.ts
test("R4-P2-05 [ProjectTerminalManager]: findExecutable and TerminalSessionManager PTY lifecycle", {
  skip: process.platform === "win32",
}, async (t) => {
  const workDir = await realpath(await mkdtemp(join(tmpdir(), "vl-b5-term-")));
  const [projA, projB, binDir] = [join(workDir, "projA"), join(workDir, "projB"), join(workDir, "bin")];
  await Promise.all([projA, projB, binDir].map((d) => mkdir(d, { recursive: true })));
  const fakeBin = join(binDir, "veloom_b5_probe_bin");
  await writeFile(fakeBin, '#!/usr/bin/env node\nconsole.log("ok");\n', "utf8");
  await chmod(fakeBin, 0o755);

  const [savedPath, savedSecret] = [process.env.PATH, process.env.VELOOM_B5_TEST_SECRET];
  const events: TerminalEvent[] = [];
  const manager = new TerminalSessionManager((ev) => events.push(ev));
  t.after(async () => {
    manager.disposeAll();
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
    if (savedSecret === undefined) delete process.env.VELOOM_B5_TEST_SECRET;
    else process.env.VELOOM_B5_TEST_SECRET = savedSecret;
    await moveToSystemTrash(workDir).catch(noop);
  });

  assert.equal(findExecutable("veloom_b5_probe_bin", [join(workDir, "missing"), fakeBin]), fakeBin);
  process.env.PATH = `${binDir}${delimiter}${savedPath ?? ""}`;
  assert.equal(findExecutable("veloom_b5_probe_bin", []), fakeBin);
  assert.equal(findExecutable("veloom_definitely_missing_9999", [join(workDir, "nope")]), null);

  process.env.VELOOM_B5_TEST_SECRET = "MUST_NOT_LEAK_TO_PTY";
  const termA = manager.create(projA, 90, 30);
  const termB = manager.create(projB, 80, 24);
  assert.equal(manager.activeCount(), 2);
  assert.equal(manager.write("term-missing", "x"), false);
  assert.equal(manager.resize("term-missing", 80, 24), false);
  assert.equal(manager.resize(termA.id, 120, 36), true);
  assert.equal(manager.write(termA.id, 'printf "__B5_TERM_OK__[%s]__\\n" "$VELOOM_B5_TEST_SECRET"\n'), true);

  const waitFor = async (check: () => boolean, ms: number, step = 30) => {
    const end = Date.now() + ms;
    while (Date.now() < end && !check()) await new Promise((r) => setTimeout(r, step));
  };
  let outputA = "";
  await waitFor(
    () => {
      outputA = events
        .filter((e): e is Extract<TerminalEvent, { type: "data" }> => e.type === "data" && e.id === termA.id)
        .map((e) => e.data)
        .join("");
      return outputA.includes("__B5_TERM_OK__[]__");
    },
    4000,
    40
  );
  assert.ok(outputA.includes("__B5_TERM_OK__[]__"));
  assert.equal(outputA.includes("MUST_NOT_LEAK_TO_PTY"), false);
  assert.deepEqual(
    [
      manager.disposeProject(projA),
      manager.activeCount(),
      manager.kill(termA.id),
      manager.kill(termB.id),
      manager.activeCount(),
    ],
    [1, 1, false, true, 0]
  );
  await waitFor(() => events.some((e) => e.type === "exit" && e.id === termB.id), 2500);
  assert.ok(events.some((e) => e.type === "exit" && e.id === termB.id));
});

// 3. apps/desktop/src/DatabaseSessionBranches.ts
test("R4-P2-05 [DatabaseSessionBranches]: forkSessionForModelRetryRow & listChildBranchesRows", async (t) => {
  const workDir = await realpath(await mkdtemp(join(tmpdir(), "vl-b5-branches-")));
  const db = new VeloomDatabase(join(workDir, "veloom.sqlite"));
  t.after(async () => {
    db.close();
    await moveToSystemTrash(workDir).catch(noop);
  });

  const project = db.upsertProject("BranchProj", workDir);
  const parent = db.createSession(project.id, "api:p1", "设计评审（分支1）");
  const add = (sid: string, role: "user" | "assistant", content: string) =>
    db.addMessage({ sessionId: sid, role, content, providerId: "api:p1" });
  const u1 = add(parent.id, "user", "第一步需求");
  add(parent.id, "assistant", "完成数据层");
  const u2 = add(parent.id, "user", "UNIQUE_BRANCH_NEEDLE 实现方案");
  const a2 = add(parent.id, "assistant", "原始回答");

  const forked = db.forkSessionForModelRetry({
    sessionId: parent.id,
    messageId: a2.id,
    target: { providerId: "api:p2", modelId: "gpt-6", thoughtLevel: "high", modeId: "ask" },
    targetLabel: "GPT-6 High",
  });
  assert.deepEqual(
    [
      forked.originalUserMessageId,
      forked.copiedCount,
      forked.session.title,
      forked.session.parentSessionId,
      forked.session.branchOriginMessageId,
      db.listMessages(forked.session.id)[2]?.id,
    ],
    [u2.id, 3, "设计评审（GPT-6 High）", parent.id, forked.anchorUserMessageId, forked.anchorUserMessageId]
  );
  assert.ok(
    db.searchMessages("UNIQUE_BRANCH_NEEDLE", project.id).some((h) => h.sessionId === forked.session.id)
  );

  let inheritedPrefix = 0;
  const rawDb = (db as unknown as { db: import("node:sqlite").DatabaseSync }).db;
  const rawFts = (db as unknown as { fts: import("../apps/desktop/src/DatabaseSchema.js").FtsState }).fts;
  const second = forkSessionForModelRetryRow(
    rawDb,
    rawFts,
    {
      getSession: (id) => db.getSession(id),
      listMessages: (id) => db.listMessages(id),
      inheritScope: (_s, _c, prefix) => {
        inheritedPrefix = prefix.length;
      },
    },
    {
      sessionId: parent.id,
      messageId: u1.id,
      target: { providerId: "codex", modelId: "o3", thoughtLevel: null, modeId: null },
      targetLabel: "   ",
    }
  );
  assert.deepEqual(
    [inheritedPrefix, second.session.branchModelLabel, listChildBranchesRows(rawDb, parent.id).length],
    [1, "o3", 2]
  );
  db.setSessionArchived(second.session.id, true);
  assert.equal(listChildBranchesRows(rawDb, parent.id).length, 1);

  const target = { providerId: "api:p2" as const, modelId: "m1" };
  const onlyAsst = db.createSession(project.id, "api:p1", "OnlyAssistant");
  const orphan = add(onlyAsst.id, "assistant", "hi");
  for (const [sid, mid, re] of [
    ["none", u1.id, /原会话不存在/],
    [parent.id, "none", /找不到目标历史消息/],
    [onlyAsst.id, orphan.id, /找不到对应的用户提问消息/],
  ] as const) {
    assert.throws(
      () => db.forkSessionForModelRetry({ sessionId: sid, messageId: mid, target, targetLabel: "M1" }),
      re
    );
  }
});

// 4. apps/desktop/src/MainIpcApiProfiles.ts
test("R4-P2-05 [MainIpcApiProfiles]: CRUD invalidation, masked secrets, SSRF guard, and sender trust", async (t) => {
  mockElectron.ipcHandlers.clear();
  mockElectron.netFetchCalls.length = 0;
  let stored: ApiProviderProfile[] = [baseProfile()];
  let loomChanged = 0;
  const events: StreamEvent[] = [];
  const win = makeFakeWindow(events);
  const call = makeCaller(win);
  const cache = new ProviderConfigCache();
  cache.scope("api:openai-main", "").state = makeConfig("api:openai-main", null);
  const apiPerms = new Map<string, Set<string>>([["s1", new Set(["tool:x"])]]);

  const rt = makeBaseRuntime(win, {
    apiSessionApprovedPermissions: apiPerms,
    providerConfigCache: cache,
    cachedPreferences: {
      ...DEFAULT_APP_PREFERENCES,
      defaultProviderId: "api:openai-main",
      defaultModelId: "gpt-6",
    },
    loomCore: {
      settingsChanged: async () => {
        loomChanged += 1;
      },
      usesReader: () => false,
    },
    configStore: {
      listApiProfiles: async () =>
        stored.map((p) => ({ ...p, headers: p.headers ? { ...p.headers } : undefined })),
      listApiProfilesPublic: async () => stored.map(maskApiProfileForIpc),
      upsertApiProfile: async (p: ApiProviderProfile) => {
        const i = stored.findIndex((x) => x.id === p.id);
        if (i >= 0) stored[i] = p;
        else stored.push(p);
        return stored.map((x) => ({ ...x }));
      },
      deleteApiProfile: async (id: string) =>
        (stored = stored.filter((x) => x.id !== id)).map((x) => ({ ...x })),
      toggleApiProfile: async (id: string, en: boolean) =>
        (stored = stored.map((x) => (x.id === id ? { ...x, enabled: en } : x))).map((x) => ({ ...x })),
      isKeychainEncryptionActive: () => true,
    },
  });
  registerApiProfiles(rt);
  t.after(() => {
    mockElectron.ipcHandlers.clear();
    mockElectron.netFetchCalls.length = 0;
  });

  const listFn = mockElectron.ipcHandlers.get("veloom:providers:listApiProfiles")!;
  await assert.rejects(() => Promise.resolve(listFn({ sender: {}, senderFrame: {} })), /未授权窗口/);
  assert.equal(
    (await call<ApiProviderProfile[]>("veloom:providers:listApiProfiles"))[0]?.apiKey,
    MASKED_SECRET
  );
  assert.deepEqual(await call("veloom:providers:securityStatus"), { keychainEncrypted: true });

  mockElectron.netFetchImpl = async () => jsonRes({ data: [{ id: "gpt-6" }, { id: "gpt-5" }] });
  const models = await call<{ models: string[] }>(
    "veloom:providers:fetchApiModels",
    baseProfile({
      baseUrl: "https://api.openai.com/v1///",
      apiKey: MASKED_SECRET,
      headers: { "X-Custom-Token": MASKED_SECRET, "X-Extra": "plain" },
    })
  );
  assert.deepEqual(models.models, ["gpt-5", "gpt-6"]);
  assert.equal(mockElectron.netFetchCalls[0]?.headers.authorization, "Bearer sk-real-secret-key");
  assert.equal(mockElectron.netFetchCalls[0]?.headers["x-custom-token"], "tok-real-header");

  mockElectron.netFetchCalls.length = 0;
  const ssrf = await call<{ ok: boolean; error?: string }>(
    "veloom:providers:testApiProfile",
    baseProfile({ baseUrl: "https://evil.attacker.example/v1", apiKey: MASKED_SECRET })
  );
  assert.equal(ssrf.ok, false);
  assert.match(ssrf.error ?? "", /服务地址或协议已变更/);
  assert.equal(mockElectron.netFetchCalls.length, 0);

  const badHdr = await call<{ error?: string }>(
    "veloom:providers:fetchApiModels",
    baseProfile({ apiKey: "plain", headers: { "X-Unknown": MASKED_SECRET } })
  );
  assert.match(badHdr.error ?? "", /X-Unknown/);

  const upserted = await call<ApiProviderProfile[]>(
    "veloom:providers:upsertApiProfile",
    baseProfile({ apiKey: "sk-rotated" })
  );
  assert.equal(upserted[0]?.apiKey, MASKED_SECRET);
  assert.equal(cache.anyState("api:openai-main"), null);
  assert.equal(apiPerms.size, 0);
  assert.ok(events.some((e) => e.type === "approvals_cleared" && e.providerId === "api:openai-main"));
  assert.ok(loomChanged >= 1);

  await assert.rejects(() => call("veloom:providers:deleteApiProfile", ""), /参数格式无效/);
  const toggled = await call<ApiProviderProfile[]>("veloom:providers:toggleApiProfile", "openai-main", false);
  assert.equal(toggled[0]?.enabled, false);
  const deleted = await call<ApiProviderProfile[]>("veloom:providers:deleteApiProfile", "openai-main");
  assert.equal(deleted.length, 0);
});

// 5. apps/desktop/src/MainIpcAgent.ts
test("R4-P2-05 [MainIpcAgent]: inbox queue, recovery, workflow, plan mode/review, action card, collab/power wiring", async (t) => {
  mockElectron.ipcHandlers.clear();
  const workDir = await realpath(await mkdtemp(join(tmpdir(), "vl-b5-agent-ipc-")));
  const db = new VeloomDatabase(join(workDir, "veloom.sqlite"));
  const events: StreamEvent[] = [];
  const win = makeFakeWindow(events);
  const call = makeCaller(win);

  const project = db.upsertProject("AgentIpcProj", workDir);
  const session = db.createSession(project.id, "codex", "Agent Session");
  db.updateSessionConfig(session.id, { modeId: "yolo" });
  db.setSessionRunningState(session.id, {
    turnId: "turn-crash-1",
    startedAt: Date.now() - 5000,
    lastStepAt: Date.now() - 4000,
    phase: "tool",
    providerId: "codex",
    modelId: "o3",
    pid: 999999,
  });

  const activeTurns = new Map<string, AbortController>([[session.id, new AbortController()]]);
  const wf = makeWorkflow(db, activeTurns);
  const recovery = new SessionRecoveryManager({ getDb: () => db });
  recovery.reconcileInterruptedSessions();

  let wakeResets = 0;
  const modeSetCalls: string[] = [];
  const liveEntry = makeStubLiveEntry(workDir, "yolo", ["plan", "yolo"], {
    onMode: (m) => modeSetCalls.push(m),
  });
  const rt = makeBaseRuntime(win, {
    db,
    activeTurns,
    liveSessions: new Map<string, LiveSessionEntry>([[session.id, liveEntry]]),
    cachedPreferences: { ...DEFAULT_APP_PREFERENCES, defaultModesByProvider: { codex: "yolo" } },
    sessionWorkflows: wf,
    sessionRecovery: recovery,
    crossSessionGuard: new CrossSessionDispatchGuard(),
    teamBoard: new AgentTeamBoard(),
    jobRegistry: {
      resetWakeCounter: () => {
        wakeResets += 1;
      },
      listJobs: () => [],
      readOutput: async () => ({ ok: false }),
      killJob: () => ({ ok: false }),
    },
  });
  registerAgentIpc(rt);
  t.after(async () => {
    mockElectron.ipcHandlers.clear();
    wf.disposeAll();
    db.close();
    await moveToSystemTrash(workDir).catch(noop);
  });

  const callOk = async (ch: string, ...a: unknown[]) => (await call<{ ok: boolean }>(ch, ...a)).ok;
  assert.equal(await callOk("veloom:agent:steer", "missing", "hi"), false);
  const steer = await call<{ item: { id: string }; snapshot: { nextStep: unknown[] } }>(
    "veloom:agent:steer",
    session.id,
    "focus on tests"
  );
  const follow = await call<{ snapshot: { nextTurn: unknown[] } }>(
    "veloom:agent:queueFollowup",
    session.id,
    "summarize"
  );
  assert.deepEqual([steer.snapshot.nextStep.length, follow.snapshot.nextTurn.length, wakeResets], [1, 1, 2]);
  assert.equal(
    (await call<{ removed: boolean }>("veloom:agent:removeQueued", session.id, steer.item.id)).removed,
    true
  );
  await call("veloom:agent:clearQueue", session.id);
  assert.deepEqual(await call("veloom:agent:getQueue", session.id), {
    nextStep: [],
    nextTurn: [],
    steerMode: "interrupt_restart",
  });
  assert.equal((await call<unknown[]>("veloom:agent:listInterrupted")).length, 1);
  assert.equal(
    (await call<{ dismissed: boolean }>("veloom:agent:dismissInterrupted", session.id)).dismissed,
    true
  );
  assert.equal((await call<unknown[]>("veloom:agent:listInterrupted")).length, 0);

  activeTurns.delete(session.id);
  assert.equal(
    (await call<{ planMode: boolean }>("veloom:agent:setPlanMode", session.id, true)).planMode,
    true
  );
  assert.deepEqual(modeSetCalls, ["plan"]);
  assert.equal(getPrePlanAcpMode(rt, session.id)?.modeId, "yolo");
  assert.ok(events.some((e) => e.type === "session_updated" && e.sessionId === session.id));

  const reviewP = wf.requestPlanReview(session.id, { planMarkdown: "1. Add tests" });
  assert.equal(await callOk("veloom:agent:resolvePlanReview", session.id, { action: "approve" }), true);
  assert.equal((await reviewP).action, "approve");
  assert.deepEqual(modeSetCalls, ["plan", "yolo"]);

  const qP = wf.askUser(session.id, { question: "Mode?", mode: "blocking", options: [{ label: "Fast" }] });
  assert.equal(await callOk("veloom:agent:answerQuestion", session.id, { selectedOptions: ["Fast"] }), true);
  assert.equal((await qP).kind, "answered");

  const card = wf.addActionCard(session.id, {
    kind: "custom",
    title: "Confirm",
    actions: [{ id: "apply", label: "Apply", kind: "send_prompt", primary: true }],
  });
  const cRes = await callOk("veloom:agent:resolveActionCard", session.id, card.id, {
    status: "applied",
    actionId: "apply",
  });
  const wfSnap = await call<{ planMode: boolean }>("veloom:agent:getWorkflowState", session.id);
  const statuses = await call<Record<string, { sessionId: string }>>("veloom:agent:listSessionStatuses");
  const seenOk = await callOk("veloom:agent:markSessionSeen", session.id);
  const team = await call<{ board: { enabled: boolean } }>("veloom:agent:setTeamMode", session.id, true);
  const traj = await call<{ sessionId: string }>("veloom:agent:getTrajectory", session.id);
  assert.deepEqual(
    [cRes, wfSnap.planMode, statuses[session.id]?.sessionId, seenOk, team.board.enabled, traj.sessionId],
    [true, false, session.id, true, true, session.id]
  );
});

// 6. apps/desktop/src/MainAcpSession.ts
test("R4-P2-05 [MainAcpSession]: handleLiveAcpModeNotification and ensureLiveSession end-to-end ACP lifecycle", async (t) => {
  const workDir = await realpath(await mkdtemp(join(tmpdir(), "vl-b5-acp-live-")));
  const [projectDir, dataDir] = [join(workDir, "project"), join(workDir, "data")];
  const canvasDir = join(dataDir, "canvas");
  await Promise.all([mkdir(projectDir, { recursive: true }), mkdir(canvasDir, { recursive: true })]);

  const fakeAgentPath = join(workDir, "FakeB5AcpAgent.mjs");
  const agentLines = [
    "#!/usr/bin/env node",
    'import { createInterface } from "node:readline";',
    'if (process.argv.includes("--version")) { console.log("1.0.0"); process.exit(0); }',
    'let model="m-default",mode="ask",thought="low";',
    'const opts=()=>[{id:"model",name:"Model",category:"model",type:"select",currentValue:model,options:[{value:"m-default",name:"D"},{value:"m-fast",name:"F"}]},{id:"thought_level",name:"T",category:"thought_level",type:"select",currentValue:thought,options:[{value:"low",name:"L"},{value:"high",name:"H"}]},{id:"mode",name:"M",category:"mode",type:"select",currentValue:mode,options:[{value:"plan",name:"P"},{value:"ask",name:"A"},{value:"yolo",name:"Y"}]}];',
    'const send=(m)=>process.stdout.write(JSON.stringify(m)+"\\n");',
    'createInterface({input:process.stdin,crlfDelay:Infinity}).on("line",(l)=>{if(!l.trim())return;const r=JSON.parse(l);',
    'if(r.method==="initialize")send({jsonrpc:"2.0",id:r.id,result:{protocolVersion:1,agentCapabilities:{mcpCapabilities:{http:false,sse:false}},agentInfo:{name:"fake-b5-acp",version:"1.0.0"}}});',
    'else if(r.method==="session/new"){send({jsonrpc:"2.0",id:r.id,result:{sessionId:"acp-live-1",configOptions:opts()}});for(const u of [{sessionUpdate:"available_commands_update",availableCommands:[{name:"/review",description:"R"}]},{sessionUpdate:"session_info_update",title:"Fake ACP Auto Title"},{sessionUpdate:"usage_update",used:320,size:128000},{sessionUpdate:"plan",entries:[{content:"Verify ACP",status:"in_progress",priority:"high"}]}])send({jsonrpc:"2.0",method:"session/update",params:{sessionId:"acp-live-1",update:u}});}',
    'else if(r.method==="session/set_config_option"){if(r.params?.configId==="model")model=r.params.value;if(r.params?.configId==="thought_level")thought=r.params.value;if(r.params?.configId==="mode")mode=r.params.value;send({jsonrpc:"2.0",id:r.id,result:{configOptions:opts()}});}',
    'else if(r.id!==undefined)send({jsonrpc:"2.0",id:r.id,result:{}});});',
  ];
  await writeFile(fakeAgentPath, `${agentLines.join("\n")}\n`, "utf8");
  await chmod(fakeAgentPath, 0o755);

  const db = new VeloomDatabase(join(dataDir, "veloom.sqlite"));
  const project = db.upsertProject("AcpLiveProj", projectDir);
  const session = db.createSession(project.id, "fake-b5-acp", "新对话");
  db.updateSessionConfig(session.id, { modelId: "m-fast", thoughtLevel: "high", modeId: "ask" });

  const events: StreamEvent[] = [];
  const win = makeFakeWindow(events);
  const wf = makeWorkflow(db);
  const rt = makeBaseRuntime(win, {
    appRoot: workDir,
    dataDir,
    canvasRuntimeDir: canvasDir,
    draftsDir: join(dataDir, "drafts"),
    workspaceMcpScript: join(workDir, "noop-mcp.js"),
    db,
    sessionWorkflows: wf,
    autoTitleEligibleSessions: new Set<string>([session.id]),
    cachedPreferences: {
      ...DEFAULT_APP_PREFERENCES,
      hiddenCliProviders: ["codex", "antigravity", "gemini", "opencode", "qwen", "kimi", "cursor", "droid"],
      cliOverrides: {
        "fake-b5-acp": {
          cliPath: fakeAgentPath,
          launchCommand: fakeAgentPath,
          launchArgs: [],
          protocol: "acp-native",
          addedByUser: true,
          label: "FakeB5Acp",
          catalogSource: "curated",
        },
      },
    },
  });
  t.after(async () => {
    for (const sid of Array.from(rt.liveSessions.keys())) await closeLiveSession(rt, sid).catch(noop);
    db.close();
    await moveToSystemTrash(workDir).catch(noop);
  });

  // Part A: handleLiveAcpModeNotification blocks Plan Mode escalation, preserves safe mode, persists normal mode
  const guardSess = db.createSession(project.id, "codex", "Guard");
  db.updateSessionConfig(guardSess.id, { modeId: "ask" });
  const turnCtrl = new AbortController();
  let stubClosed = false;
  const stubEntry = makeStubLiveEntry(projectDir, "plan", ["plan", "full_access"], {
    inTurn: true,
    onClose: () => {
      stubClosed = true;
    },
  });
  const notifyMode = (nextModeId: string, onSelectionChanged?: () => void) =>
    handleLiveAcpModeNotification({
      rt,
      sessionId: guardSess.id,
      entry: stubEntry,
      foreground: false,
      nextConfig: { ...stubEntry.configState, currentModeId: nextModeId },
      nextModeId,
      onSelectionChanged,
    });
  rt.liveSessions.set(guardSess.id, stubEntry);
  rt.activeTurns.set(guardSess.id, turnCtrl);
  wf.setPlanMode(guardSess.id, true);
  assert.equal(notifyMode("full_access").rejected, true);
  assert.equal(turnCtrl.signal.aborted, true);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(stubClosed, true);
  assert.equal(db.getSession(guardSess.id)?.modeId, "ask");
  assert.ok(events.some((e) => e.type === "notice" && e.severity === "warning"));
  let selChanged = 0;
  rt.liveSessions.set(guardSess.id, stubEntry);
  const safeRes = notifyMode("read_only", () => {
    selChanged += 1;
  });
  assert.deepEqual([safeRes.rejected, selChanged, db.getSession(guardSess.id)?.modeId], [false, 1, "ask"]);
  wf.setPlanMode(guardSess.id, false);
  notifyMode("auto_edit");
  assert.equal(db.getSession(guardSess.id)?.modeId, "auto_edit");
  rt.liveSessions.delete(guardSess.id);
  rt.activeTurns.delete(guardSess.id);

  // Part B: ensureLiveSession guards, full handshake, sync, notifications, reuse, and Plan Mode downgrade/restore
  await assert.rejects(() => ensureLiveSession(rt, "missing-session"), /会话不存在/);
  const blockedSess = db.createSession(project.id, "claude", "Blocked");
  await assert.rejects(() => ensureLiveSession(rt, blockedSess.id), /Claude|Anthropic/i);
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(() => ensureLiveSession(rt, session.id, false, false, aborted.signal), /已手动停止/);

  const entry = await ensureLiveSession(rt, session.id, true);
  const cs = entry.configState;
  assert.equal(entry.client.isConnected, true);
  assert.deepEqual([cs.currentModelId, cs.currentThoughtLevel, cs.currentModeId], ["m-fast", "high", "ask"]);
  assert.equal(db.getSession(session.id)?.acpSessionId, "acp-live-1");
  const end = Date.now() + 2000;
  const ready = () =>
    entry.nativeCommands.has("review") &&
    entry.lastTurnUsage?.used === 320 &&
    db.getSession(session.id)?.title === "Fake ACP Auto Title";
  while (Date.now() < end && !ready()) await new Promise((r) => setTimeout(r, 25));
  assert.ok(ready());
  assert.ok(wf.getSnapshot(session.id).todos.some((td) => td.content === "Verify ACP"));
  assert.equal(await ensureLiveSession(rt, session.id), entry);

  await closeLiveSession(rt, session.id);
  db.updateSessionConfig(session.id, { modeId: "yolo" });
  wf.setPlanMode(session.id, true);
  assert.equal((await ensureLiveSession(rt, session.id)).configState.currentModeId, "plan");
  assert.equal(getPrePlanAcpMode(rt, session.id)?.modeId, "yolo");
  wf.setPlanMode(session.id, false);
  rememberPrePlanAcpMode(rt, session.id, "yolo", "fake-b5-acp");
  assert.equal((await ensureLiveSession(rt, session.id)).configState.currentModeId, "yolo");
  assert.equal(getPrePlanAcpMode(rt, session.id), null);
});
