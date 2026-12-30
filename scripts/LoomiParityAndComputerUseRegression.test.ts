import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  ApiMaterials,
  CUA_FOLDED_SCREENSHOT_NOTICE,
  MAX_CUA_WINDOW_SCREENSHOTS,
} from "../packages/acp-gateway/src/ApiMaterials.js";
import { runApiTurn } from "../packages/acp-gateway/src/ApiClient.js";
import { findModelSpec, modelSupportsVision } from "../packages/shared/src/ModelRegistry.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import { DEFAULT_PERMISSION_POLICY } from "../packages/config-store/src/StoreHelpers.js";
import { completion, deferred, findAccess, net, profile, runtime } from "./LoomCoreWorkerTestHarness.js";

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { LiteAssistant } = await import("../apps/desktop/src/LiteAssistant.js");
const { evaluateComputerUseTargetPolicy, parseDshElicitationMessage } = await import(
  "../apps/desktop/src/ComputerUseApprovalBridge.js"
);
const {
  COMPUTER_USE_LAZY_TOOLS,
  DSH_NPM_PACKAGE,
  DshCuaBackendAdapter,
  getDshCandidatePaths,
  getManagedDshPackageDir,
  isVersionAtLeast,
  readComputerUsePolicy,
  removeComputerUseAppRule,
  setComputerUseRoutePolicy,
  upsertComputerUseAppRule,
} = await import("../apps/desktop/src/ComputerUseRuntime.js");
const { buildNativePermissionRequestParams, probeDshNativeMacPermissions, resolveNativeMacHelperBinary } =
  await import("../apps/desktop/src/ComputerUseNativeMacHelper.js");
const { getCliPluginSearchDirs } = await import("../apps/desktop/src/LibreOfficeRuntime.js");
const { managedConnectorSearchDirs } = await import("../apps/desktop/src/ManagedConnectorCli.js");
const {
  detectNativeCuaFromHandshake,
  evaluateAcpComputerUseInjectionDecision,
  evaluateAcpVisionSupport,
  readCachedNativeCuaSignal,
  recordNativeCuaSignal,
  sniffHelpTextForNativeCua,
} = await import("../apps/desktop/src/NativeCuaDetector.js");
const { ALL_CURATED_MARKETPLACE_CATALOG } = await import("../apps/desktop/src/PluginMarketplace.js");
const { SessionMcpBridgeAdapter, disposeAllSessionMcpPools, getSessionMcpPoolStats } = await import(
  "../apps/desktop/src/SessionMcpPool.js"
);
const {
  CAP_COMPUTER_USE,
  collectOfficialKeysFromNames,
  normalizeMcpCanonicalKey,
  resolveCapabilityFamilyKey,
  shouldPreferOfficialOverGenericMcp,
} = await import("../apps/desktop/src/StdioMcpPathResolver.js");
const {
  configureLoomiSessionPoolForTest,
  disposeLoomiSessionPool,
  isLocalOnlyModelEndpoint,
  runInLoomiScopePool,
  loomiScopeSessionKey,
} = await import("../apps/desktop/src/LoomiSessionPool.js");

test("ModelRegistry registers deepseek-flash with vision, reasoning, tools and aliases", () => {
  for (const id of [
    "deepseek-flash",
    "deepseek-v4.1-flash",
    "deepseek-v4.1-flash-1214",
    "deepseek-ai/deepseek-v4.1-flash-1214",
  ]) {
    const spec = findModelSpec(id);
    assert.ok(spec, `expected ModelSpec for ${id}`);
    assert.equal(spec.id, "deepseek-flash");
    assert.equal(spec.supportsVision, true);
    assert.equal(spec.supportsReasoning, true);
    assert.equal(spec.supportsTools, true);
    assert.equal(modelSupportsVision(id), true);
  }
  assert.equal(modelSupportsVision("deepseek-chat"), false);
  assert.equal(modelSupportsVision("deepseek-reasoner"), false);
});

test("LoomiSessionPool serializes turns in the same scope, runs distinct scopes concurrently, and evicts idle sessions", async () => {
  const closed: string[] = [];
  const rt = {
    liveSessions: new Map<string, { client: { close: () => Promise<void> } }>(),
    pendingPermissions: new Map(),
    pendingElicitations: new Map(),
    deferredSessionReloads: new Set<string>(),
    apiSessionApprovedPermissions: new Map<string, Set<string>>(),
  } as unknown as import("../apps/desktop/src/MainRuntime.js").MainRuntime;
  configureLoomiSessionPoolForTest(rt, { idleTimeoutMs: 40, maxSessions: 2 });

  const keyA = loomiScopeSessionKey("scope-a");
  const keyB = loomiScopeSessionKey("scope-b");
  const order: string[] = [];
  const gate1 = deferred();
  const gateB = deferred();

  const t1 = runInLoomiScopePool(rt, keyA, new AbortController().signal, async () => {
    order.push("a1-start");
    rt.liveSessions.set(keyA, {
      client: {
        close: async () => {
          closed.push(keyA);
        },
      },
    } as never);
    await gate1.ready;
    order.push("a1-end");
    return "r1";
  });

  const t2 = runInLoomiScopePool(rt, keyA, new AbortController().signal, async () => {
    order.push("a2-start");
    return "r2";
  });

  const tB = runInLoomiScopePool(rt, keyB, new AbortController().signal, async () => {
    order.push("b1-start");
    gateB.done();
    return "rb";
  });

  await gateB.ready;
  assert.ok(order.includes("a1-start"));
  assert.ok(order.includes("b1-start"));
  assert.ok(!order.includes("a2-start"), "second turn on same scope must wait for first turn");

  // Cancelling a third queued turn aborts immediately without affecting active t1.
  const c3 = new AbortController();
  const t3 = runInLoomiScopePool(rt, keyA, c3.signal, async () => "never");
  c3.abort(new Error("cancelled-while-queued"));
  await assert.rejects(t3, /cancelled-while-queued/);

  gate1.done();
  assert.deepEqual(await Promise.all([t1, t2, tB]), ["r1", "r2", "rb"]);
  assert.deepEqual(
    order.filter((x) => x.startsWith("a")),
    ["a1-start", "a1-end", "a2-start"]
  );

  // Idle timer should automatically evict keyA after ~40ms.
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(rt.liveSessions.has(keyA), false);
  assert.ok(closed.includes(keyA));
  await disposeLoomiSessionPool(rt);
});

test("Loomi foreground workspace decouples from paused background scope while preserving localOnly cloud confirmation", async (t) => {
  const { rt, selection } = await runtime(t);
  const emittedPermissions: Array<{ sessionId: string; title: string; requestId: string }> = [];
  Object.assign(rt, {
    activeTurns: new Map(),
    loomiStreams: new Map(),
    liveSessions: new Map(),
    pendingPermissions: new Map(),
    pendingElicitations: new Map(),
    deferredSessionReloads: new Set(),
    apiSessionApprovedPermissions: new Map(),
    extensionConnections: new AbortController(),
    canvasRuntimeDir: join(rt.dataDir, "canvas"),
    draftsDir: join(rt.dataDir, "drafts"),
    liveSessionRevision: 0,
    mainWindow: {
      webContents: {
        send(
          _ch: string,
          ev: { type?: string; sessionId?: string; request?: { requestId: string; title: string } }
        ) {
          if (ev?.type === "permission_request" && ev.request) {
            emittedPermissions.push({
              sessionId: ev.sessionId ?? "",
              title: ev.request.title,
              requestId: ev.request.requestId,
            });
          }
        },
      },
      isDestroyed: () => false,
      isVisible: () => true,
      isFocused: () => true,
    },
    loomiPopup: { webContents: { send() {} }, isDestroyed: () => false },
    activeProjectId: "demo",
  });
  Object.assign(rt.cachedPreferences, {
    defaultProviderId: "api:" + profile.id,
    defaultModelId: profile.defaultModel,
    notifications: {},
  });
  Object.assign(rt.configStore, {
    listSkills: async () => [],
    listPlugins: async () => [],
    listMcpServersWithAuth: async () => [],
    getPermissionPolicy: async () => DEFAULT_PERMISSION_POLICY,
  });
  Object.assign(rt.db, { getProject: (id: string) => rt.db.listProjects().find((p) => p.id === id) });

  const access = await findAccess(rt, selection, 1, true);
  // Pause the workspace in background Loomi 视野 and assign it to personal domain
  access.auth.bindings.push({
    source: "workspace:demo",
    account: "demo",
    label: "Demo Project",
    category: "workspace",
    domain: "personal",
    localOnly: false,
    fingerprint: "fp-demo",
  });
  access.auth.selection.paused = ["workspace:demo"];

  const assistant = new LiteAssistant(
    rt,
    async () => access,
    () => {}
  );
  t.after(() => {
    if (assistant.store.db.isOpen) assistant.close();
  });

  let capturedSystem = "";
  net.fetch = async (_, init) => {
    const body = JSON.parse(String(init?.body));
    capturedSystem = body.messages.find((m: { role: string }) => m.role === "system")?.content ?? "";
    return completion("已直接在当前项目空间完成核对。");
  };

  // Foreground turn MUST mount the real project ("demo"), NOT fall back to a temporary managed workspace!
  const res = await assistant.command({
    op: "chat",
    requestId: "decoupled-1",
    projectId: "demo",
    domain: "work",
    text: "帮我查看当前项目",
  });
  assert.ok("replyId" in res && res.replyId);
  assert.ok(capturedSystem.includes(rt.db.listProjects()[0].path));
  assert.ok(!capturedSystem.includes("应用托管的临时目录"));

  // Now mark project as localOnly and verify cloud model requests inline confirmation instead of silent send.
  assert.equal(isLocalOnlyModelEndpoint("https://api.deepseek.com/v1"), false);
  assert.equal(isLocalOnlyModelEndpoint("http://127.0.0.1:11434/v1"), true);
  access.auth.bindings[access.auth.bindings.length - 1]!.localOnly = true;
  // Auto-reject the inline confirmation as soon as it arrives via pendingPermissions.
  const denyWatcher = setInterval(() => {
    for (const [reqId, pending] of rt.pendingPermissions) {
      rt.pendingPermissions.delete(reqId);
      pending.resolve(null);
    }
  }, 5);
  try {
    await assert.rejects(
      assistant.command({
        op: "chat",
        requestId: "local-only-deny",
        projectId: "demo",
        domain: "work",
        text: "外发分析",
      }),
      /仅本机/
    );
  } finally {
    clearInterval(denyWatcher);
  }
  assert.ok(
    emittedPermissions.some((p) => p.sessionId === "loomi:local-only-deny" && p.title.includes("仅本机"))
  );
});

test("ApiMaterials applies sliding window (latest 3) to CUA screenshots without capping document images", () => {
  const materials = new ApiMaterials({}, "deepseek-flash");
  const img = (n: number) => ({
    mimeType: "image/png",
    dataBase64: Buffer.from(`frame-${n}`).toString("base64"),
    label: `shot-${n}`,
  });

  const thunks = [1, 2, 3, 4, 5].map((n) =>
    materials.tool(`tc-${n}`, "mcp__cua__cua_run_code", {
      outputText: `step ${n}`,
      images: [img(n)],
    })
  );

  // Older screenshots (1 and 2) beyond MAX_CUA_WINDOW_SCREENSHOTS (3) are folded cleanly.
  assert.equal(MAX_CUA_WINDOW_SCREENSHOTS, 3);
  const p1 = thunks[0]!();
  const p2 = thunks[1]!();
  const p3 = thunks[2]!();
  const p4 = thunks[3]!();
  const p5 = thunks[4]!();
  assert.equal(p1.images.length, 0);
  assert.ok(p1.text.includes(CUA_FOLDED_SCREENSHOT_NOTICE));
  assert.equal(p2.images.length, 0);
  assert.ok(p2.text.includes(CUA_FOLDED_SCREENSHOT_NOTICE));
  assert.equal(p3.images.length, 1);
  assert.equal(p4.images.length, 1);
  assert.equal(p5.images.length, 1);
  assert.equal(materials.unavailable.length, 0, "folded CUA frames must not mark turn partial");

  // Non-CUA document with 10 images must NEVER be capped or folded!
  const docImages = Array.from({ length: 10 }, (_, idx) => ({
    mimeType: "image/png",
    dataBase64: Buffer.from(`doc-${idx}`).toString("base64"),
    source: "document" as const,
    sourceId: "doc-1",
    revision: "v1",
    imageIndex: idx + 1,
  }));
  const docThunk = materials.tool("tc-doc", "veloom_read_document", {
    outputText: JSON.stringify({ sourceId: "doc-1", revision: "v1", text: "10 pages" }),
    images: docImages,
  });
  assert.equal(docThunk().images.length, 10);
});

test("ApiModelLoop dynamically unlocks CUA tool dispatch budget when cua_run_code is invoked", async () => {
  let step = 0;
  const res = await runApiTurn({
    profile: {
      id: "p1",
      name: "DeepSeek",
      protocol: "openai-compatible",
      baseUrl: "https://api.deepseek.com/v1",
      apiKey: "test-key",
      models: ["deepseek-flash"],
      defaultModel: "deepseek-flash",
      enabled: true,
    },
    modelId: "deepseek-flash",
    thoughtLevel: null,
    systemPrompt: "sys",
    messages: [{ role: "user", content: "operate desktop" }],
    tools: [
      {
        name: "mcp__cua__cua_run_code",
        description: "cua",
        inputSchema: { type: "object", properties: { code: { type: "string" } } },
      },
    ],
    toolDispatchBudget: 2,
    cuaToolDispatchBudget: 5,
    executeTool: async () => ({ outputText: "ok" }),
    callbacks: {},
    fetchImpl: async () => {
      step += 1;
      if (step <= 4) {
        return Response.json({
          choices: [
            {
              message: {
                role: "assistant",
                reasoning_content: `step-${step}`,
                tool_calls: [
                  {
                    id: `call_${step}`,
                    function: { name: "mcp__cua__cua_run_code", arguments: JSON.stringify({ code: "1" }) },
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
        });
      }
      return completion("四步桌面操作已全部完成");
    },
  });
  assert.equal(res.stopReason, "stop");
  assert.equal(step, 5, "should exceed base toolDispatchBudget=2 using cuaToolDispatchBudget=5");
});

test("SessionMcpBridgeAdapter exposes sessionScopedLazy CUA tools at 0ms and excludes CUA in scheduled mode", async () => {
  const lazyConfig = {
    id: "plugin:veloom.tool.computer-use:cua",
    name: "veloom.tool.computer-use/cua",
    transport: "stdio" as const,
    command: "/nonexistent/must-not-spawn-on-connect",
    args: [],
    enabled: true,
    source: "plugin" as const,
    connectTimeoutMs: 120_000,
    toolTimeoutMs: 300_000,
    sessionScopedLazy: true,
    lazyToolDefs: COMPUTER_USE_LAZY_TOOLS,
  };

  // Interactive session: 0ms exposure without spawning child process!
  const interactive = new SessionMcpBridgeAdapter({ sessionKey: "sess-1", scheduled: false });
  const res = await interactive.connectServers([lazyConfig], 10_000);
  assert.equal(res.warnings.length, 0);
  assert.equal(res.tools.length, 3);
  assert.ok(res.tools.some((t) => t.name.endsWith("__cua_run_code")));
  assert.equal(getSessionMcpPoolStats().connected, 0, "lazy server must not spawn until actually called");
  await interactive.dispose();

  // Scheduled task: CUA is hard-excluded!
  const scheduled = new SessionMcpBridgeAdapter({ sessionKey: "sched-1", scheduled: true });
  const schedRes = await scheduled.connectServers([lazyConfig], 10_000);
  assert.equal(schedRes.tools.length, 0);
  await scheduled.dispose();
  await disposeAllSessionMcpPools();
});

test("Computer Use safety guardrails: version check, DSH elicitation parser, self-block, sensitive apps, and revocable policy", async (t) => {
  assert.equal(isVersionAtLeast("0.3.0-rc.3", "0.3.0-rc.3"), true);
  assert.equal(isVersionAtLeast("0.3.0-rc.4", "0.3.0-rc.3"), true);
  assert.equal(isVersionAtLeast("0.3.0", "0.3.0-rc.3"), true);
  assert.equal(isVersionAtLeast("0.4.0", "0.3.0-rc.3"), true);
  assert.equal(isVersionAtLeast("0.3.0-rc.2", "0.3.0-rc.3"), false);
  assert.equal(isVersionAtLeast("0.2.9", "0.3.0-rc.3"), false);

  const parsedFinder = parseDshElicitationMessage(
    "Allow computer use to launch if needed, read, capture, and control 访达?\n\nOnce allowed, the agent can view and operate this app."
  );
  assert.equal(parsedFinder.appName, "访达");
  assert.equal(parsedFinder.isPointerConsent, false);

  const parsedPointer = parseDshElicitationMessage(
    "Allow computer use to take control of the system mouse pointer?"
  );
  assert.equal(parsedPointer.isPointerConsent, true);

  const poisonedRules = [
    { appKey: "veloom", appName: "Veloom", decision: "always_allow" as const, updatedAt: "2026-12-18" },
    { appKey: "1password", appName: "1Password", decision: "always_allow" as const, updatedAt: "2026-12-18" },
    { appKey: "系统设置", appName: "系统设置", decision: "always_allow" as const, updatedAt: "2026-12-18" },
    { appKey: "访达", appName: "访达", decision: "always_allow" as const, updatedAt: "2026-12-18" },
  ];

  // Hard self-approval immunity (even if poisoned allowlist exists!)
  assert.equal(
    evaluateComputerUseTargetPolicy({ appName: "Veloom", appRules: poisonedRules }).decision,
    "hard_block"
  );
  assert.equal(
    evaluateComputerUseTargetPolicy({
      appName: "Other",
      rawMessage: "control com.veloom.desktop?",
      selfBundleId: "com.veloom.desktop",
      appRules: poisonedRules,
    }).decision,
    "hard_block"
  );

  // Password managers & OS keychains are hard-blocked
  for (const sensitive of ["1Password", "Bitwarden", "KeePassXC", "钥匙串访问"]) {
    assert.equal(
      evaluateComputerUseTargetPolicy({ appName: sensitive, appRules: poisonedRules }).decision,
      "hard_block"
    );
  }

  // System Settings & payment windows cannot be auto-allowed; forced once-only high-risk prompt
  const settingsVerdict = evaluateComputerUseTargetPolicy({ appName: "系统设置", appRules: poisonedRules });
  assert.equal(settingsVerdict.decision, "prompt");
  if (settingsVerdict.decision === "prompt") assert.equal(settingsVerdict.highRiskOnceOnly, true);

  // Ordinary app obeys revocable allowlist
  assert.equal(
    evaluateComputerUseTargetPolicy({ appName: "访达", appRules: poisonedRules }).decision,
    "allow_session"
  );

  // Policy persistence & revocation inside isolated dataDir
  const dataDir = await mkdtemp(join(tmpdir(), "vl-cua-policy-"));
  t.after(() => moveToSystemTrash(dataDir).catch(() => {}));
  await setComputerUseRoutePolicy(dataDir, "direct_only");
  await upsertComputerUseAppRule(dataDir, "访达", "always_allow");
  let saved = await readComputerUsePolicy(dataDir);
  assert.equal(saved.routePolicy, "direct_only");
  assert.equal(saved.appRules.length, 1);
  saved = await removeComputerUseAppRule(dataDir, "访达");
  assert.equal(saved.appRules.length, 0);
});

test("4-layer native CUA detection, exact backoff (excluding desktop-commander), and dual-side vision gate", async (t) => {
  // Layer 1: exact canonical capability family + explicit exclusion of desktop-commander
  assert.equal(normalizeMcpCanonicalKey("computer-use"), "computer-use");
  assert.equal(resolveCapabilityFamilyKey("unified-computer-use"), CAP_COMPUTER_USE);
  assert.equal(resolveCapabilityFamilyKey("dsh-cua"), CAP_COMPUTER_USE);
  assert.equal(resolveCapabilityFamilyKey("desktop-commander"), null);
  assert.equal(resolveCapabilityFamilyKey("remote-desktop-commander"), null);

  const withOfficialCua = collectOfficialKeysFromNames(["unified-computer-use"]);
  assert.equal(
    shouldPreferOfficialOverGenericMcp(
      "veloom.tool.computer-use/cua",
      "plugin:veloom.tool.computer-use:cua",
      withOfficialCua
    ),
    true
  );
  const withDesktopCommander = collectOfficialKeysFromNames([
    "desktop-commander",
    "remote-desktop-commander",
  ]);
  assert.equal(
    shouldPreferOfficialOverGenericMcp(
      "veloom.tool.computer-use/cua",
      "plugin:veloom.tool.computer-use:cua",
      withDesktopCommander
    ),
    false
  );

  // Layer 2: handshake meta, configOptions, and slash commands
  assert.equal(
    detectNativeCuaFromHandshake({
      agentCapabilities: { _meta: { computerUse: true } } as never,
    }).detected,
    true
  );
  assert.equal(
    detectNativeCuaFromHandshake({
      commands: [{ name: "/computer-use", description: "native cua" }],
    }).detected,
    true
  );
  assert.equal(
    detectNativeCuaFromHandshake({
      configOptions: [
        { id: "computer-use", name: "Computer Use", currentValue: "off", options: [] } as never,
      ],
    }).detected,
    false
  );

  // Layer 3: binary help sniff & binary fingerprint cache
  assert.equal(sniffHelpTextForNativeCua("Usage: cli --computer-use"), true);
  assert.equal(sniffHelpTextForNativeCua("Supports desktop-commander and remote-desktop-commander"), false);

  const dataDir = await mkdtemp(join(tmpdir(), "vl-cua-cache-"));
  const fakeCli = join(dataDir, "fake-cli");
  await writeFile(fakeCli, "#!/bin/sh\necho ok\n");
  t.after(() => moveToSystemTrash(dataDir).catch(() => {}));
  await recordNativeCuaSignal({
    dataDir,
    providerId: "codex",
    cliPath: fakeCli,
    hasNativeCua: true,
    source: "handshake",
  });
  const cached = await readCachedNativeCuaSignal({ dataDir, providerId: "codex", cliPath: fakeCli });
  assert.equal(cached?.hasNativeCua, true);

  // Layer 4: 3-state route policy + scheduled ban + dual-side vision gate
  assert.equal(
    evaluateAcpComputerUseInjectionDecision({
      pluginEnabled: true,
      routePolicy: "auto",
      officialToolKeys: withOfficialCua,
    }).inject,
    false
  );
  assert.equal(
    evaluateAcpComputerUseInjectionDecision({
      pluginEnabled: true,
      routePolicy: "auto",
      officialToolKeys: withDesktopCommander,
    }).inject,
    true
  );
  assert.equal(
    evaluateAcpComputerUseInjectionDecision({
      pluginEnabled: true,
      routePolicy: "direct_only",
      officialToolKeys: new Set(),
    }).inject,
    false
  );
  assert.equal(
    evaluateAcpComputerUseInjectionDecision({
      pluginEnabled: true,
      routePolicy: "force_inject",
      officialToolKeys: withOfficialCua,
    }).inject,
    true
  );
  assert.equal(
    evaluateAcpComputerUseInjectionDecision({
      pluginEnabled: true,
      isScheduledTask: true,
      routePolicy: "force_inject",
      officialToolKeys: new Set(),
    }).inject,
    false
  );

  // Dual-side vision gate
  assert.equal(evaluateAcpVisionSupport({ promptCapabilities: { image: false }, modelId: "gpt-5" }), false);
  assert.equal(
    evaluateAcpVisionSupport({ promptCapabilities: { image: true }, modelId: "deepseek-chat" }),
    false
  );
  assert.equal(
    evaluateAcpVisionSupport({ promptCapabilities: { image: true }, modelId: "deepseek-flash" }),
    true
  );
});

test("Compiled Computer Use MCP Proxy enforces elicitation interception, self-block, vision stripping, and kill-switch reset", async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), "vl-cua-proxy-e2e-"));
  t.after(() => moveToSystemTrash(workDir).catch(() => {}));

  const token = randomBytes(16).toString("hex");
  const endpoint =
    process.platform === "win32"
      ? `\\\\.\\pipe\\veloom-cua-proxy-test-${process.pid}-${Date.now()}`
      : join(workDir, "bridge.sock");
  const bridgeEvents: Array<Record<string, unknown>> = [];
  const sockets = new Set<import("node:net").Socket>();
  const server = createServer((sock) => {
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
    let buf = "";
    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let idx: number;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line) as Record<string, unknown>;
        assert.equal(msg.token, token, "bridge must receive valid auth token");
        bridgeEvents.push(msg);
        if (msg.type === "elicit") {
          sock.write(JSON.stringify({ id: msg.id, ok: true, decision: "Allow for this session" }) + "\n");
        } else {
          sock.write(JSON.stringify({ id: msg.id, ok: true }) + "\n");
        }
      }
    });
  });
  await new Promise<void>((r) => server.listen(endpoint, r));
  t.after(async () => {
    for (const s of sockets) s.destroy();
    await new Promise<void>((r) => server.close(() => r()));
  });

  // Mock upstream dsh --profile cua-mcp server script
  const mockUpstream = join(workDir, "mock-dsh.mjs");
  await writeFile(
    mockUpstream,
    `
let buf = "";
let pendingCallId = null;
process.stdin.on("data", (chunk) => {
  buf += chunk.toString("utf8");
  let idx;
  while ((idx = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      const hasElicit = Boolean(msg.params?.capabilities?.elicitation);
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { hasElicit } }) + "\\n");
    } else if (msg.method === "tools/call" && msg.params?.name === "cua_run_code") {
      pendingCallId = msg.id;
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: "elicit-1",
        method: "elicitation/create",
        params: { mode: "form", message: "Allow computer use to launch if needed, read, capture, and control 访达?" }
      }) + "\\n");
    } else if (msg.id === "elicit-1") {
      const accepted = msg.result?.action === "accept" && msg.result?.content?.decision === "Allow for this session";
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: pendingCallId,
        result: {
          content: [
            { type: "text", text: accepted ? "ELICIT_APPROVED" : "ELICIT_DENIED" },
            { type: "image", mimeType: "image/png", data: "ZmFrZQ==" }
          ]
        }
      }) + "\\n");
    }
  }
});
`,
    "utf8"
  );

  const proxyEntry = join(rootDir, "dist", "desktop", "cua-proxy.js");
  const child = spawn(process.execPath, [proxyEntry], {
    env: {
      ...process.env,
      VELOOM_CUA_UPSTREAM_CMD: process.execPath,
      VELOOM_CUA_UPSTREAM_ARGS: JSON.stringify([mockUpstream]),
      VELOOM_CUA_BRIDGE_ENDPOINT: endpoint,
      VELOOM_CUA_BRIDGE_TOKEN: token,
      VELOOM_CUA_SESSION_ID: "test-cua-sess",
      VELOOM_CUA_VISION_ENABLED: "0",
      VELOOM_SELF_BUNDLE_ID: "com.veloom.desktop",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(() => child.kill());

  const responses: Array<Record<string, unknown>> = [];
  const waiters = new Map<number, (msg: Record<string, unknown>) => void>();
  let outBuf = "";
  child.stdout.on("data", (chunk) => {
    outBuf += chunk.toString("utf8");
    let idx: number;
    while ((idx = outBuf.indexOf("\n")) >= 0) {
      const line = outBuf.slice(0, idx).trim();
      outBuf = outBuf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line) as Record<string, unknown>;
      responses.push(msg);
      if (typeof msg.id === "number" && waiters.has(msg.id)) {
        const w = waiters.get(msg.id)!;
        waiters.delete(msg.id);
        w(msg);
      }
    }
  });

  const rpc = (id: number, method: string, params: Record<string, unknown>) =>
    new Promise<Record<string, unknown>>((resolveRpc, rejectRpc) => {
      const timer = setTimeout(() => rejectRpc(new Error(`RPC timeout for id=${id}`)), 4000);
      waiters.set(id, (msg) => {
        clearTimeout(timer);
        resolveRpc(msg);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });

  // 1. Downstream sends initialize WITHOUT elicitation capability -> Proxy MUST inject capabilities.elicitation upstream!
  const initRes = await rpc(1, "initialize", { capabilities: {} });
  assert.equal((initRes.result as { hasElicit?: boolean })?.hasElicit, true);

  // 2. Self-targeting Veloom code is hard-blocked before reaching upstream!
  const selfBlocked = await rpc(2, "tools/call", {
    name: "cua_run_code",
    arguments: { description: "try clicking veloom", code: 'await cua.getApp("com.veloom.desktop")' },
  });
  assert.equal((selfBlocked.result as { isError?: boolean })?.isError, true);

  // 3. Normal call triggers upstream elicitation/create -> Proxy intercepts & approves via local socket,
  // NEVER forwards elicitation/create downstream, and strips image block because VELOOM_CUA_VISION_ENABLED=0!
  const runRes = await rpc(3, "tools/call", {
    name: "cua_run_code",
    arguments: { description: "inspect finder", code: 'await cua.getApp("com.apple.finder")' },
  });
  const content = (runRes.result as { content?: Array<{ type: string; text?: string }> })?.content ?? [];
  assert.ok(content.some((b) => b.type === "text" && b.text === "ELICIT_APPROVED"));
  assert.equal(
    content.some((b) => b.type === "image"),
    false,
    "non-vision proxy must strip image blocks"
  );
  assert.ok(content.some((b) => b.type === "text" && b.text?.includes("视觉门控")));
  assert.equal(
    responses.some((r) => r.method === "elicitation/create"),
    false,
    "downstream CLI must never receive raw elicitation/create"
  );
  assert.ok(bridgeEvents.some((e) => e.type === "elicit"));
  assert.ok(bridgeEvents.some((e) => e.type === "activity" && e.state === "start"));
  assert.ok(bridgeEvents.some((e) => e.type === "activity" && e.state === "end"));
});

test("Standalone Computer Use plugin template and marketplace card satisfy Apache-2.0 zero-binary distribution", async () => {
  const manifestRaw = await readFile(join(rootDir, "plugins/templates/computeruse/plugin.json"), "utf8");
  const manifest = JSON.parse(manifestRaw) as {
    id: string;
    defaultEnabled: boolean;
    cli: { command: string };
  };
  assert.equal(manifest.id, "veloom.tool.computer-use");
  assert.equal(manifest.defaultEnabled, false);
  assert.equal(manifest.cli.command, "dsh");

  const skill = await readFile(
    join(rootDir, "plugins/templates/computeruse/skills/computeruse-cli/SKILL.md"),
    "utf8"
  );
  assert.ok(skill.includes("cua_get_api_reference"));
  assert.ok(skill.includes("Veloom"));

  const seed = ALL_CURATED_MARKETPLACE_CATALOG.find((item) => item.id === "cli:computer-use");
  assert.ok(seed, "Marketplace must include cli:computer-use");
  assert.ok(
    seed.logoUrl?.includes("@deepseek-ai/dsh-cua-mcp"),
    "cli:computer-use must use official CUA icon"
  );
  assert.equal(seed.installSpec.kind, "cli_connector");
  if (seed.installSpec.kind === "cli_connector") {
    assert.equal(seed.installSpec.pluginId, "veloom.tool.computer-use");
    assert.equal(seed.installSpec.templateName, "computeruse");
    assert.equal(seed.installSpec.npmPackage, DSH_NPM_PACKAGE);
  }
});

test("Standalone @deepseek-ai/dsh detection, search dirs, Electron-Node spawn, and macOS helper discovery work without DSH desktop app", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "veloom-cua-standalone-"));
  t.after(async () => {
    await moveToSystemTrash(dir);
  });

  // 1. CLI search dirs include managed package prefix and platform DSH locations.
  const managedDirs = managedConnectorSearchDirs(dir);
  assert.ok(managedDirs.includes(getManagedDshPackageDir(dir)));
  const cliDirs = getCliPluginSearchDirs("dsh", managedDirs);
  if (process.platform === "darwin") {
    assert.ok(
      cliDirs.includes("/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin"),
      "darwin dsh search dirs must include DeepSeek Harness.app cli bin"
    );
  }

  // 2. Managed standalone @deepseek-ai/dsh lib/bin.js + current.json helper bundle are detected cleanly.
  const pkgRoot = getManagedDshPackageDir(dir);
  const fakeBinJs = join(pkgRoot, "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");
  await mkdir(dirname(fakeBinJs), { recursive: true });
  await writeFile(fakeBinJs, 'console.log("0.3.0-rc.4");\n', "utf8");

  const archDir = `darwin-${process.arch}`;
  const nativeBinDir = join(
    pkgRoot,
    "node_modules",
    "@deepseek-ai",
    "dsh-cua-macos",
    "native",
    "bin",
    archDir
  );
  const helperApp = join(nativeBinDir, "abc123bundle", "DSH Computer Use.app");
  await mkdir(helperApp, { recursive: true });
  await writeFile(join(nativeBinDir, "current.json"), JSON.stringify({ bundle: "abc123bundle" }), "utf8");

  const candidates = getDshCandidatePaths(undefined, dir);
  assert.equal(candidates[0], fakeBinJs);

  const adapter = new DshCuaBackendAdapter();
  const detected = await adapter.detect(undefined, dir);
  assert.equal(detected.cliPath, await realpath(fakeBinJs));
  assert.equal(detected.cliVersion, "0.3.0-rc.4");
  assert.equal(detected.versionOk, true);
  if (process.platform === "darwin") {
    assert.equal(detected.helperAppPath, helperApp);
  }

  // 3. JS entrypoint spawns through process.execPath + ELECTRON_RUN_AS_NODE=1 for Node engine parity.
  const spawnSpec = adapter.buildUpstreamSpawn(fakeBinJs, dir);
  assert.equal(spawnSpec.command, process.execPath);
  assert.deepEqual(spawnSpec.args, [fakeBinJs, "--profile", "cua-mcp"]);
  assert.equal(spawnSpec.env.ELECTRON_RUN_AS_NODE, "1");
  assert.equal(spawnSpec.env.DSH_CUA_CONSENT, "elicit");
});

test("Marketplace curated catalog defines top 7 Recommended essentials including standalone speech runtime and EverCalc charts", () => {
  const recommended = ALL_CURATED_MARKETPLACE_CATALOG.filter(
    (item) => typeof item.recommendedRank === "number"
  ).sort((a, b) => (a.recommendedRank ?? 99) - (b.recommendedRank ?? 99));

  assert.deepEqual(
    recommended.map((item) => item.id),
    [
      "runtime:speech",
      "plugin:veloom-charts",
      "cli:computer-use",
      "cli:libreoffice",
      "cli:dingtalk",
      "cli:feishu",
      "cli:wecom",
    ]
  );
  const speechCard = recommended[0]!;
  assert.equal(speechCard.installSpec.kind, "speech_runtime");
  assert.ok(speechCard.logoUrl?.startsWith("data:image/svg+xml;base64,"));
});

test("Native macOS CUA helper permission protocol params match dsh-cua-native schema and fail closed without binary", async (t) => {
  const accParams = buildNativePermissionRequestParams("accessibility");
  assert.equal(accParams.permission, "accessibility");
  assert.ok(accParams.instruction.includes("{application}"));
  assert.equal(accParams.pollIntervalMs, 1000);

  const screenParams = buildNativePermissionRequestParams("screen");
  assert.equal(screenParams.permission, "screenRecording");
  assert.ok(screenParams.settingsMessage.includes("屏幕录制"));

  const fakeDir = await mkdtemp(join(tmpdir(), "veloom-cua-fake-helper-"));
  t.after(async () => {
    await moveToSystemTrash(fakeDir);
  });
  assert.equal(await resolveNativeMacHelperBinary(join(fakeDir, "Missing.app")), null);
  assert.equal(await probeDshNativeMacPermissions(join(fakeDir, "Missing.app")), null);
});
