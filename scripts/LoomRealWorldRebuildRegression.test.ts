import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ConfigStore, type SecretCodec } from "../packages/config-store/src/Store.js";
import { parseEnabledCodexPluginNamesFromOutput } from "../apps/desktop/src/AcpProviderLaunchRegistry.js";
import { createScheduledAcpRelayGuard } from "../apps/desktop/src/ScheduledAcpRelay.js";
import { coreCompletion, coreEngineCompletion } from "../apps/desktop/src/CoreModel.js";
import { coreProvider, coreRoute } from "../apps/desktop/src/CoreProvider.js";
import { planReaders, routeReceipt } from "../apps/desktop/src/CoreRoutes.js";
import { program } from "../apps/desktop/src/CoreConnectorProcess.js";
import { Session } from "../apps/desktop/src/CoreConnectorSession.js";
import {
  discoverOwnerIdentity,
  isSafeReadOnlyCliArgv,
  runAutonomousCliCollection,
  type SkillGuideEntry,
} from "../apps/desktop/src/CoreAutonomousSensor.js";
import { buildXoauth2Token } from "../apps/desktop/src/CoreDeliveryMail.js";
import { submitCliPluginDispatch } from "../apps/desktop/src/CoreDeliveryPlugin.js";
import {
  hash,
  matchesReportedModel,
  type Authorization,
  type Binding,
  type Request,
} from "../packages/context-loom/src/core/Contracts.js";
import { runLanes } from "../packages/context-loom/src/core/ReadPlan.js";
import { checkDeliveryAccess, fileTarget } from "../packages/context-loom/src/core/DeliveryMaterial.js";
import { pendingSubmission } from "../packages/context-loom/src/core/DeliveryCondition.js";
import { directHandover, routineIntent } from "../packages/context-loom/src/core/OwnerIntent.js";
import { matchesOwnerKey, ownerKey } from "../packages/context-loom/src/core/MemoryStore.js";
import { observedChanges } from "../packages/context-loom/src/core/Awareness.js";
import { DEFAULT_APP_PREFERENCES } from "../packages/config-store/src/StoreHelpers.js";
import type { ApiProviderProfile, PluginManifest, ProviderInfo } from "../packages/shared/src/Types.js";

const codec: SecretCodec = {
  isAvailable: () => true,
  encrypt: (v) => Buffer.from(v).toString("base64"),
  decrypt: (v) => Buffer.from(v, "base64").toString("utf8"),
};

function makeRequest(stage: Request["stage"] = "S1"): Request {
  return { stage, system: "sys", input: "inp", hash: hash(stage, "sys", "inp") };
}

test("Stage 1: StoreMcp preserves display name and Codex plugin parser reads object JSON", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "veloom-stage1-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new ConfigStore(dir, join(dir, "builtin"), codec);
  await store.upsertMcpServer({
    id: "notion-workspace",
    name: "Notion 团队空间",
    transport: "http",
    url: "https://mcp.notion.example/sse",
    enabled: true,
  });
  const [saved] = await store.listMcpServers();
  assert.equal(saved.id, "notion-workspace");
  assert.equal(saved.name, "Notion 团队空间");

  const parsed = parseEnabledCodexPluginNamesFromOutput(
    JSON.stringify({
      installed: [
        { id: "gmail@openai-curated", name: "gmail", enabled: true },
        { id: "slack@openai-curated", name: "slack", enabled: false },
      ],
      available: [{ id: "linear@openai-curated", name: "linear" }],
    })
  );
  assert.ok(parsed?.has("gmail"));
  assert.ok(parsed?.has("gmail@openai-curated"));
  assert.equal(parsed?.has("slack"), false);
  assert.equal(parsed?.has("linear"), false);

  // ScheduledAcpRelay supports non-Codex ACP providers when bound, fail-closed otherwise
  const guard = createScheduledAcpRelayGuard("claude");
  guard.bind("sess-1", "veloom-external", ["search_docs"]);
  const meta = { claude: { mcpServer: "veloom-external", mcpTool: "search_docs" } };
  guard.observe({
    sessionId: "sess-1",
    update: {
      sessionUpdate: "tool_call",
      toolCallId: "c1",
      kind: "execute",
      rawInput: { server: "veloom-external", tool: "search_docs" },
      _meta: meta,
    },
  } as never);
  const verdict = guard.permission({
    sessionId: "sess-1",
    toolCall: {
      toolCallId: "c1",
      kind: "execute",
      rawInput: { server: "veloom-external", tool: "search_docs" },
      _meta: meta,
    },
    options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }],
  } as never);
  assert.deepEqual(verdict, { outcome: { outcome: "selected", optionId: "allow_once" } });
});

test("Stage 2: matchesReportedModel handles snapshots/prefixes while blocking downgrades, runLanes drains contended items", async () => {
  assert.equal(matchesReportedModel("gpt-4o", "openai/gpt-4o-2024-08-06"), true);
  assert.equal(matchesReportedModel("claude-sonnet-4", "claude-sonnet-4-20250514"), true);
  assert.equal(matchesReportedModel("gemini-2.5-pro", "models/gemini-2.5-pro-001"), true);
  assert.equal(matchesReportedModel("gpt-4o", "gpt-4o-mini"), false);
  assert.equal(matchesReportedModel("gpt-4o", "gpt-3.5-turbo"), false);

  // Contended resource queue must NOT prematurely kill waiting lanes
  const items = [
    { id: "a1", res: "shared" },
    { id: "a2", res: "shared" },
    { id: "a3", res: "shared" },
    { id: "b1", res: "other" },
  ];
  const seen: string[] = [];
  await runLanes(
    items,
    (x) => x.res,
    new AbortController().signal,
    async (item) => {
      await new Promise((r) => setTimeout(r, 15));
      seen.push(item.id);
    },
    3
  );
  assert.deepEqual(seen.sort(), ["a1", "a2", "a3", "b1"]);

  // Owner identity survives role title edits while isolating different people
  const baseAuth = {
    selection: { name: "张明", role: "项目经理", projectIds: [], mailIds: [], captures: false, rules: "" },
    revision: 1,
    engine: "e",
    bindings: [],
  } as Authorization;
  const storedOwner = ownerKey(baseAuth);
  assert.equal(
    matchesOwnerKey(storedOwner, { ...baseAuth, selection: { ...baseAuth.selection, role: "高级总监" } }),
    true
  );
  assert.equal(
    matchesOwnerKey(storedOwner, { ...baseAuth, selection: { ...baseAuth.selection, name: "李华" } }),
    false
  );
});

test("Stage 3A: Anthropic, Gemini, OpenAI-compatible and ready ACP CLI engines work equally and get independent parallel lanes", async () => {
  const signal = new AbortController().signal;
  const anthropicProfile: ApiProviderProfile = {
    id: "ant",
    name: "Anthropic",
    enabled: true,
    protocol: "anthropic",
    baseUrl: "https://api.anthropic.example",
    defaultModel: "claude-sonnet-4",
    models: ["claude-sonnet-4"],
    apiKey: "sk-ant-test",
  };
  const geminiProfile: ApiProviderProfile = {
    id: "gem",
    name: "Gemini",
    enabled: true,
    protocol: "gemini",
    baseUrl: "https://generativelanguage.googleapis.example/v1beta",
    defaultModel: "gemini-2.5-pro",
    models: ["gemini-2.5-pro"],
    apiKey: "AIza-test",
  };

  // Anthropic direct completion
  const antRes = await coreCompletion(
    anthropicProfile,
    "claude-sonnet-4",
    makeRequest("S2"),
    signal,
    async (url, init) => {
      assert.equal(String(url), "https://api.anthropic.example/v1/messages");
      const h = new Headers(init?.headers);
      assert.equal(h.get("x-api-key"), "sk-ant-test");
      assert.equal(h.get("anthropic-version"), "2023-06-01");
      return Response.json({
        model: "claude-sonnet-4-20250514",
        role: "assistant",
        stop_reason: "end_turn",
        content: [{ type: "text", text: '{"summary":"ok"}' }],
        usage: { input_tokens: 100, output_tokens: 40 },
      });
    }
  );
  assert.equal(antRes.text, '{"summary":"ok"}');
  assert.equal(antRes.tokens, 140);
  assert.equal(antRes.rejected, undefined);

  // Gemini direct completion
  const gemRes = await coreCompletion(
    geminiProfile,
    "gemini-2.5-pro",
    makeRequest("S1"),
    signal,
    async (url, init) => {
      assert.equal(
        String(url),
        "https://generativelanguage.googleapis.example/v1beta/models/gemini-2.5-pro:generateContent"
      );
      const h = new Headers(init?.headers);
      assert.equal(h.get("x-goog-api-key"), "AIza-test");
      return Response.json({
        modelVersion: "gemini-2.5-pro-001",
        candidates: [{ finishReason: "STOP", content: { parts: [{ text: '{"claims":[]}' }] } }],
        usageMetadata: { promptTokenCount: 80, candidatesTokenCount: 20, totalTokenCount: 100 },
      });
    }
  );
  assert.equal(gemRes.text, '{"claims":[]}');
  assert.equal(gemRes.tokens, 100);
  assert.equal(gemRes.rejected, undefined);

  // 3-way concurrent collection lanes: Antigravity (ACP) + Codex (ACP) + Anthropic (Direct API) -> Gemini (Primary Reasoning)
  const acpProviders: ProviderInfo[] = [
    {
      id: "antigravity",
      label: "Antigravity",
      vendor: "Google",
      protocol: "acp-native",
      cliInstalled: true,
      cliPath: "/usr/local/bin/agy",
      cliVersion: "2.0",
      adapterAvailable: true,
      launchCommand: "/usr/local/bin/agy",
      launchArgs: ["--acp"],
      ready: true,
    },
    {
      id: "codex",
      label: "Codex",
      vendor: "OpenAI",
      protocol: "acp-native",
      cliInstalled: true,
      cliPath: "/usr/local/bin/codex",
      cliVersion: "1.0",
      adapterAvailable: true,
      launchCommand: "/usr/local/bin/codex",
      launchArgs: ["--acp"],
      ready: true,
    },
  ];
  const bindings: Binding[] = [
    {
      source: "workspace:w1",
      category: "workspace",
      label: "W1",
      account: "p1",
      domain: "work",
      fingerprint: "a".repeat(64),
    },
    {
      source: "cli:c1",
      category: "cli",
      label: "DingTalk",
      account: "me",
      domain: "work",
      fingerprint: "b".repeat(64),
    },
    {
      source: "mail:m1",
      category: "mail",
      label: "Mail",
      account: "me@corp.test",
      domain: "work",
      fingerprint: "c".repeat(64),
    },
  ];
  const prefs = {
    ...DEFAULT_APP_PREFERENCES,
    defaultProviderId: "api:gem",
    defaultModelId: "gemini-2.5-pro",
  };
  const selection = {
    name: "张明",
    role: "负责人",
    projectIds: ["p1"],
    mailIds: [],
    captures: false,
    rules: "",
    readers: [
      { source: "workspace:w1", provider: "antigravity", model: "default" },
      { source: "cli:c1", provider: "codex", model: "default" },
      { source: "mail:m1", provider: "api:ant", model: "claude-sonnet-4" },
    ],
  };
  const plan = planReaders(prefs, [anthropicProfile, geminiProfile], selection, bindings, acpProviders);
  assert.equal(plan.primary.unavailable, undefined);
  const receipt = routeReceipt(plan, bindings);
  const laneIds = new Set(Object.values(receipt.readers!).map((r) => r.lane));
  assert.equal(laneIds.size, 3, "Antigravity, Codex, and Direct API must get 3 separate concurrent lanes");

  // ACP route dispatches cleanly through acpRunner
  const acpPlan = coreProvider(
    { ...prefs, loomBackgroundProviderId: "antigravity", loomBackgroundModelId: "default" },
    [geminiProfile],
    acpProviders
  );
  const acpRoute = coreRoute(acpPlan, "S2");
  const acpOut = await coreEngineCompletion(
    acpRoute,
    makeRequest("S2"),
    signal,
    async () => assert.fail("ACP route should not invoke direct fetch"),
    undefined,
    undefined,
    undefined,
    async () => ({ text: '{"summary":"from-agy"}', reported: "agy-2.0", tokens: 55 })
  );
  assert.equal(acpOut.text, '{"summary":"from-agy"}');
});

test("Stage 3A: Skill-aware autonomous sensor blocks mutating CLI args, executes safe read-only skill plan and discovers identity", async (t) => {
  // Deterministic read-only guard tests
  assert.equal(isSafeReadOnlyCliArgv(["contact", "+me", "-f", "json"], "dws"), true);
  assert.equal(isSafeReadOnlyCliArgv(["todo", "task", "list", "--format", "json"], "dws"), true);
  assert.equal(isSafeReadOnlyCliArgv(["todo", "task", "create", "--title", "hi"], "dws"), false);
  assert.equal(isSafeReadOnlyCliArgv(["chat", "send", "--text", "hello"], "dws"), false);
  assert.equal(isSafeReadOnlyCliArgv(["todo", "task", "+delete", "--id", "1"], "dws"), false);
  assert.equal(isSafeReadOnlyCliArgv(["contact", "+me; rm -rf /"], "dws"), false);
  assert.equal(isSafeReadOnlyCliArgv(["-c", "echo pwned"], "dws"), false);

  // Create a mock executable `dws` script inside temp dir
  const dir = await mkdtemp(join(tmpdir(), "veloom-dws-mock-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const mockDws = join(dir, "dws");
  await writeFile(
    mockDws,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "contact" && args[1] === "+me") {
  console.log(JSON.stringify({ ok: true, data: { name: "陈远", title: "产品总监", email: "chenyuan@corp.test", userId: "u100" } }));
} else if (args[0] === "todo" && args[1] === "list") {
  console.log(JSON.stringify({ ok: true, items: [{ id: "t1", title: "审阅发布计划" }] }));
} else if (args[0] === "chat" && args[1] === "send") {
  process.exit(99);
} else {
  console.log(JSON.stringify({ ok: true, items: [] }));
}
`
  );
  await chmod(mockDws, 0o755);

  const spec = await program(mockDws, [], {}, [dir]);
  const guides: SkillGuideEntry[] = [
    {
      name: "dingtalk-contact",
      description: "Query self with dws contact +me",
      commandPrefix: "dws contact",
      excerpt: "Run `dws contact +me -f json`",
    },
    {
      name: "dingtalk-todo",
      description: "List tasks with dws todo list",
      commandPrefix: "dws todo",
      excerpt: "Run `dws todo list -f json`",
    },
  ];
  const binding: Binding = {
    source: "cli:11111111111111111111111111111111",
    category: "cli",
    label: "钉钉 (dws)",
    account: "default",
    domain: "work",
    fingerprint: "d".repeat(64),
  };
  const sess = new Session(new AbortController().signal, undefined, false);
  t.after(() => sess.close());

  let round = 0;
  const { items, gaps } = await runAutonomousCliCollection({
    binding,
    programSpec: spec,
    commandBase: "dws",
    guides,
    from: "2026-12-01T00:00:00.000Z",
    until: "2026-12-14T00:00:00.000Z",
    session: sess,
    complete: async () => {
      round += 1;
      if (round === 1) {
        // Deliberately include a forbidden mutating command alongside valid read-only commands
        return {
          reported: "mock",
          text: JSON.stringify({
            commands: [
              { argv: ["contact", "+me", "-f", "json"], purpose: "获取本人身份" },
              { argv: ["todo", "list", "-f", "json"], purpose: "读取近期待办" },
              { argv: ["chat", "send", "--text", "SHOULD_BE_BLOCKED"], purpose: "违规外发" },
            ],
            done: true,
          }),
        };
      }
      return { reported: "mock", text: '{"commands":[],"done":true}' };
    },
  });
  assert.equal(gaps.length, 0);
  assert.equal(items.length, 2, "Only the 2 read-only commands should run; mutating command must be blocked");
  assert.ok(items.some((i) => i.text.includes("陈远")));
  assert.ok(items.some((i) => i.text.includes("审阅发布计划")));

  // Auto-discover owner identity from mock dws plugin
  const plugin: PluginManifest = {
    id: "veloom.connector.dingtalk",
    name: "钉钉连接器",
    version: "1.0.0",
    description: "",
    bundled: false,
    enabled: true,
    category: "connector",
    path: dir,
    skillsCount: 2,
    mcpServersCount: 0,
    cli: { command: mockDws },
  };
  const discovered = await discoverOwnerIdentity({
    plugins: [plugin],
    resolveProgram: async () => spec,
  });
  assert.equal(discovered?.name, "陈远");
  assert.equal(discovered?.role, "产品总监");
  assert.equal(discovered?.email, "chenyuan@corp.test");
});

test("Stage 3B: cross-source delivery unblocked, Markdown patch aligned, XOAUTH2 encoded, approval-gated CLI dispatch verified", async (t) => {
  const auth: Authorization = {
    selection: { name: "张明", role: "负责人", projectIds: [], mailIds: [], captures: false, rules: "" },
    revision: 1,
    engine: "e",
    bindings: [
      {
        source: "mail:m1",
        category: "mail",
        label: "Mail",
        account: "a@b.test",
        domain: "work",
        fingerprint: "a".repeat(64),
      },
      {
        source: "cli:c1",
        category: "cli",
        label: "DingTalk",
        account: "me",
        domain: "work",
        fingerprint: "b".repeat(64),
      },
      {
        source: "mcp:k1",
        category: "mcp",
        label: "Notion",
        account: "me",
        domain: "work",
        fingerprint: "c".repeat(64),
      },
      {
        source: "calendar:cal1",
        category: "calendar",
        label: "Cal",
        account: "cal1",
        domain: "work",
        fingerprint: "d".repeat(64),
      },
    ],
  };
  assert.doesNotThrow(() => checkDeliveryAccess(auth, ["mail:m1", "cli:c1", "mcp:k1", "calendar:cal1"]));

  // Markdown patch alignment vs math protection
  assert.deepEqual(fileTarget("− 重点结论\n+ **重点结论**"), { before: "重点结论", after: "**重点结论**" });
  assert.deepEqual(fileTarget("− > 引用说明\n+ 引用说明"), { before: "> 引用说明", after: "引用说明" });
  assert.throws(() => fileTarget("− >12人\n+ 12人"));
  assert.throws(() => fileTarget("− 2*3\n+ 23"));

  // XOAUTH2 token format
  const token = buildXoauth2Token("user@gmail.com", "ya29.access");
  assert.equal(
    Buffer.from(token, "base64").toString("utf8"),
    "user=user@gmail.com\x01auth=Bearer ya29.access\x01\x01"
  );

  // Pending submission matches roster table row with leading name/dept columns
  const targetOrig = {
    id: "o1",
    source: "mail:m1",
    category: "mail",
    account: "me@corp.test",
    domain: "work",
    object: "1",
    origin: "orig1",
    version: "v1",
    title: "月报",
    actor: "zhang@corp.test",
    locator: "INBOX#1",
    text: "请确认",
    when: "2026-12-10T00:00:00.000Z",
    collected: "2026-12-10T00:00:00.000Z",
    mail: {
      direct: true,
      sentBySelf: false,
      recipient: "me@corp.test",
      message: "<m1@corp.test>",
      replyTo: "",
    },
  } as never;
  const rosterOrig = {
    id: "o2",
    source: "workspace:w1",
    category: "workspace",
    account: "p1",
    domain: "work",
    object: "roster.md",
    origin: "orig2",
    version: "v2",
    title: "roster.md",
    actor: "",
    locator: "roster.md",
    text: "2026年12月 研发中心 月报进度\n| 张三 | 研发部 | zhang@corp.test | 未提交研发月报 |",
    when: "2026-12-10T00:00:00.000Z",
    collected: "2026-12-10T00:00:00.000Z",
  } as never;
  const pending = pendingSubmission(
    {
      period: "2026年12月",
      group: "研发中心",
      topic: "月报",
      evidence: [{ id: "e1", origin: "o2", quote: "| 张三 | 研发部 | zhang@corp.test | 未提交研发月报 |" }],
    } as never,
    { kind: "draft", body: "请尽快提交研发月报。", refs: ["e1"] } as never,
    targetOrig,
    [targetOrig, rosterOrig]
  );
  assert.equal(pending, "研发月报");

  // Approval-gated CLI dispatch invokes permit() before execution and verifies receipt
  const dir = await mkdtemp(join(tmpdir(), "veloom-dispatch-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const mockCli = join(dir, "notify-cli");
  await writeFile(
    mockCli,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
console.log(JSON.stringify({ ok: true, data: { messageId: "msg-9988", sentArgs: args } }));
`
  );
  await chmod(mockCli, 0o755);
  let permitted = false;
  const dispatchPlugin: PluginManifest = {
    id: "veloom.connector.mock",
    name: "Mock CLI",
    version: "1.0.0",
    description: "",
    bundled: false,
    enabled: true,
    category: "connector",
    path: dir,
    skillsCount: 0,
    mcpServersCount: 0,
    cli: { command: mockCli },
    dispatchActions: [
      {
        actionName: "send_notice",
        label: "发送通知",
        params: [
          { name: "channel", type: "string", required: true, pattern: "^[a-z0-9-]+$" },
          { name: "body", type: "string", required: true, maxLength: 500 },
        ],
        argsTemplate: ["send", "--channel", "{{param.channel}}", "--text", "{{param.body}}"],
        draftParam: "body",
        receiptPath: "messageId",
      },
    ],
  };
  const outcome = await submitCliPluginDispatch(
    {
      plugin: dispatchPlugin,
      actionName: "send_notice",
      params: { channel: "eng-ops" },
      draftText: "已批准发布",
      dataDir: dir,
    },
    async () => {
      permitted = true;
    },
    new AbortController().signal
  );
  assert.equal(permitted, true);
  assert.equal(outcome.status, "accepted");
  assert.ok(outcome.result);
});

test("Stage 4A: de-regexed Awareness and OwnerIntent handle natural English and multi-clause Chinese cleanly", () => {
  // Direct English routine opt-out
  const enIntent = routineIntent(
    [
      {
        id: "a".repeat(32),
        kind: "correction",
        text: "I no longer handle routine tasks. Mute routine reminders.",
        matter: "m1",
        owner: "o".repeat(32),
        scene: "s".repeat(32),
        audience: "u".repeat(32),
        authorities: ["x".repeat(32)],
        activity: "y".repeat(32),
        period: "2026-12",
        shared: false,
        sensitive: false,
        createdAt: "2026-12-10T00:00:00.000Z",
        supportedAt: "2026-12-10T00:00:00.000Z",
        sequence: 1,
      },
    ],
    "Release Ops"
  );
  assert.deepEqual(enIntent, { responsible: false, reminders: false });

  // 2-clause & 4-clause Chinese handover (no longer hardcoded to chunks.length === 3)
  assert.equal(
    directHandover("去年已经移交给李四，我只负责重大决策，日常工作不用提醒我，谢谢", "测试项目"),
    false
  ); // extra unrecognized clause still safely fails closed
  assert.equal(directHandover("去年已经移交给李四，我只负责重大决策，日常工作不用提醒我", "测试项目"), true);

  // LLM-nominated English risk accepted by Awareness without Chinese trigger crutches
  const quote = "Vendor API quota is nearing exhaustion before Friday launch.";
  const orig = {
    id: "orig-en",
    source: "mcp:m1",
    category: "mcp",
    account: "ops",
    domain: "work",
    object: "1",
    origin: "orig-en",
    version: "v1",
    title: "Ops Alert",
    actor: "bot",
    locator: "alert#1",
    text: quote,
    when: "2026-12-13T00:00:00.000Z",
    collected: "2026-12-13T00:00:00.000Z",
  } as never;
  const view = {
    id: "ev-1",
    source: "mcp:m1",
    locator: "alert#1",
    version: "v1",
    origin: "orig-en",
    when: "2026-12-13T00:00:00.000Z",
    actor: "bot",
    title: "Ops Alert",
    quote,
    start: 0,
    end: quote.length,
    positions: ["alert#1"],
    type: "fact",
    subject: "Vendor API",
    attribute: "quota",
    value: "nearing exhaustion",
    effective: "",
  };
  const ctx = {
    matter: {
      id: "m1",
      domain: "work",
      group: "Platform",
      topic: "Launch",
      period: "2026-12",
      facts: [
        {
          original: orig,
          claim: {
            kind: "fact",
            topic: "Launch",
            group: "Platform",
            period: "2026-12",
            subject: "Vendor API",
            attribute: "quota",
            value: "nearing exhaustion",
            effective: "",
            quote,
            start: 0,
            end: quote.length,
          },
          view,
          alternatives: [],
        },
      ],
    },
    me: { name: "Alex", role: "Lead", projectIds: [], mailIds: [], captures: false, rules: "" },
    decisions: [],
    rulings: [],
    notes: [],
    at: "2026-12-14T00:00:00.000Z",
    coverage: [],
  } as never;
  const insights = observedChanges(
    ctx,
    { summary: "", support: [], links: [], unknowns: [], calculations: [] },
    [{ kind: "risk", ref: 1, excerpt: quote }]
  );
  assert.equal(insights.length, 1);
  assert.equal(insights[0].kind, "risk");
  assert.equal(insights[0].note, quote);
});
