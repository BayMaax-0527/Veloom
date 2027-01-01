import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, symlink, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { TurnInbox } from "@veloom/acp-gateway";
import {
  ACTION_CARD_TOOL_NAME,
  EXIT_PLAN_MODE_TOOL_NAME,
  PRESENT_FILES_TOOL_NAME,
  resolvePresentableFile,
  TODO_WRITE_TOOL_NAME,
} from "../apps/desktop/src/AgentWorkflowTools.js";
import {
  CrossSessionDispatchGuard,
  executeCrossSessionTool,
  LIST_SESSIONS_TOOL_NAME,
  SESSION_SEARCH_TOOL_NAME,
  SESSION_SEND_MESSAGE_TOOL_NAME,
  SESSION_TRACE_TOOL_NAME,
} from "../apps/desktop/src/CrossSessionTools.js";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import type { LiveSessionEntry, MainRuntime } from "../apps/desktop/src/MainRuntime.js";
import { SessionWorkflowManager } from "../apps/desktop/src/SessionWorkflowState.js";
import { buildApiWorkspaceToolset } from "../apps/desktop/src/WorkspaceTools.js";
import { fetchPublicWebPage, resolveWebSearchProbeUrl } from "../apps/desktop/src/WorkspaceToolsExtra.js";
import { DEFAULT_PERMISSION_POLICY } from "../packages/config-store/src/StoreHelpers.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import type { ApiProviderProfile, StreamEvent } from "../packages/shared/src/Types.js";
import { createDefaultWebSearchStoredConfig } from "../packages/shared/src/WebSearchTypes.js";

const mockElectronState = {
  appReady: true,
  resolveProxy: async (_url: string) => "DIRECT",
  netFetchCalls: [] as string[],
  netFetchImpl: async (url: string) =>
    new Response("{}", { status: 200, headers: { "content-type": "application/json", "x-url": url } }),
  ipcHandlers: new Map<string, (...args: unknown[]) => unknown>(),
};

(globalThis as Record<string, unknown>).__VELOOM_B3_ELECTRON_MOCK__ = mockElectronState;

const electronStubUrl =
  "data:text/javascript," +
  encodeURIComponent(`
    const st = globalThis.__VELOOM_B3_ELECTRON_MOCK__;
    export const net = {
      fetch: async (input, init) => {
        const href = typeof input === "string" ? input : input?.url ?? String(input);
        st.netFetchCalls.push(href);
        return st.netFetchImpl(href, init);
      },
    };
    export const app = {
      getPath: () => "/tmp",
      isReady: () => st.appReady,
      isPackaged: false,
      setLoginItemSettings: () => {},
    };
    export const session = {
      defaultSession: {
        resolveProxy: (url) => st.resolveProxy(url),
        setProxy: async () => {},
      },
      fromPartition: () => ({
        resolveProxy: (url) => st.resolveProxy(url),
        setProxy: async () => {},
      }),
    };
    export const ipcMain = {
      handle: (channel, fn) => { st.ipcHandlers.set(channel, fn); },
      removeHandler: (channel) => { st.ipcHandlers.delete(channel); },
      on: () => {},
      once: () => {},
    };
    export const BrowserWindow = {};
    export const Menu = {};
    export const Tray = {};
    export const shell = { trashItem: async () => {}, openExternal: async () => {}, showItemInFolder: () => {} };
    export const dialog = {};
    export const globalShortcut = { register: () => true, unregister: () => {} };
    export const nativeTheme = { themeSource: "system" };
    export const safeStorage = { isEncryptionAvailable: () => false };
    export const screen = {};
    export const nativeImage = {};
    export const protocol = {};
    export const Notification = { isSupported: () => false };
  `);

const electronHook = registerHooks({
  resolve(specifier, context, next) {
    return specifier === "electron" ? { shortCircuit: true, url: electronStubUrl } : next(specifier, context);
  },
});

const [
  { hasProxyEnvConfigured, isProxyPacResultActive, resolveSystemProxyActive },
  { openDirectWorkspace },
  { registerPhase2Ipc },
  { registerWorkspaceIpc },
  { registerAgentIpc },
  { getPrePlanAcpMode, syncLiveAcpSessionForPlanMode },
  { handleLiveAcpModeNotification },
  { createInteractiveMcpTurnResolver },
] = await Promise.all([
  import("../apps/desktop/src/MainRuntimeSystem.js"),
  import("../apps/desktop/src/SharedTurn.js"),
  import("../apps/desktop/src/MainIpcPhase2.js"),
  import("../apps/desktop/src/MainIpcWorkspace.js"),
  import("../apps/desktop/src/MainIpcAgent.js"),
  import("../apps/desktop/src/MainAcpConfig.js"),
  import("../apps/desktop/src/MainAcpSession.js"),
  import("../apps/desktop/src/InteractiveMcp.js"),
]).finally(() => electronHook.deregister());

const noop = () => {};

const TEST_PROFILE: ApiProviderProfile = {
  id: "cloud-1",
  name: "Cloud API",
  protocol: "openai-compatible",
  baseUrl: "https://api.example.com/v1",
  apiKey: "sk-test",
  defaultModel: "gpt-5",
  models: ["gpt-5"],
  enabled: true,
};

function makeFakeWindow(events: StreamEvent[], appRoot = "/app") {
  const wc = {
    id: 1,
    isDestroyed: () => false,
    send: (channel: string, payload: unknown) => {
      if (channel === "veloom:event") events.push(payload as StreamEvent);
    },
    mainFrame: { url: pathToFileURL(join(appRoot, "dist", "ui", "index.html")).href },
  };
  return {
    isDestroyed: () => false,
    isFocused: () => true,
    on: noop,
    webContents: wc,
  };
}

function makeSenderEvent(win: ReturnType<typeof makeFakeWindow>) {
  return {
    sender: win.webContents,
    senderFrame: win.webContents.mainFrame,
  };
}

const VALID_1X1_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000000020001e221bc330000000049454e44ae426082",
  "hex"
);

test("R1-P1-01: Dynamic OS system proxy detection via resolveProxy across web_search, web_fetch, testProvider, and fetchRemoteImageDataUrl", async (t) => {
  const envKeys = [
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
  ] as const;
  const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  for (const k of envKeys) delete process.env[k];
  const workDir = await realpath(await mkdtemp(join(tmpdir(), "vl-b3-r1p101-")));
  t.after(async () => {
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    mockElectronState.resolveProxy = async () => "DIRECT";
    mockElectronState.netFetchCalls.length = 0;
    mockElectronState.ipcHandlers.clear();
    await moveToSystemTrash(workDir).catch(noop);
  });

  // 1) PAC result parsing & env checks
  assert.equal(isProxyPacResultActive(""), false);
  assert.equal(isProxyPacResultActive("DIRECT"), false);
  assert.equal(isProxyPacResultActive("direct; PROXY 127.0.0.1:7890"), false);
  assert.equal(isProxyPacResultActive("PROXY 127.0.0.1:7890"), true);
  assert.equal(isProxyPacResultActive("PROXY 127.0.0.1:7890; DIRECT"), true);
  assert.equal(isProxyPacResultActive("SOCKS5 127.0.0.1:1080"), true);
  assert.equal(isProxyPacResultActive("HTTPS proxy.corp.example:443"), true);
  assert.equal(hasProxyEnvConfigured({}), false);
  assert.equal(hasProxyEnvConfigured({ https_proxy: "http://127.0.0.1:7890" }), true);

  // 2) Per-URL PAC routing via session.defaultSession.resolveProxy
  const probedUrls: string[] = [];
  mockElectronState.appReady = true;
  mockElectronState.resolveProxy = async (url) => {
    probedUrls.push(url);
    return url.includes("brave.com") || url.includes("93.184.216.34") || url.includes("proxied.example")
      ? "PROXY 127.0.0.1:7890; DIRECT"
      : "DIRECT";
  };
  assert.equal(await resolveSystemProxyActive("https://api.search.brave.com/res/v1/web/search"), true);
  assert.equal(await resolveSystemProxyActive("https://direct.example/page"), false);
  assert.equal(
    await resolveSystemProxyActive("https://direct.example/page", {
      env: { HTTPS_PROXY: "http://127.0.0.1:7890" },
    }),
    false
  );
  assert.equal(await resolveSystemProxyActive("not-a-url"), false);
  assert.equal(await resolveSystemProxyActive("file:///etc/passwd"), false);
  assert.ok(probedUrls.includes("https://api.search.brave.com/res/v1/web/search"));

  // Probe URL mapping for all host search providers
  const cfg = createDefaultWebSearchStoredConfig();
  cfg.providers.brave = { enabled: true, apiKey: "brave-token" };
  cfg.providers.searxng = { enabled: true, baseUrl: "https://searx.example.org/" };
  assert.equal(resolveWebSearchProbeUrl("brave", cfg), "https://api.search.brave.com/res/v1/web/search");
  assert.equal(resolveWebSearchProbeUrl("searxng", cfg), "https://searx.example.org/search");

  // 3) WorkspaceTools web_search & web_fetch use dynamic resolveProxyActive -> routes via mcpFetch when OS proxy is active
  const mcpFetchCalls: string[] = [];
  const fakeMcpFetch: typeof fetch = async (input) => {
    const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    mcpFetchCalls.push(href);
    if (href.includes("api.search.brave.com")) {
      return new Response(
        JSON.stringify({
          web: {
            results: [{ title: "Proxy Search Hit", url: "https://proxied.example/doc", description: "ok" }],
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    return new Response("<html><title>Proxied</title><body><p>Hello via proxy</p></body></html>", {
      status: 200,
      headers: { "content-type": "text/html" },
    });
  };

  const toolset = await buildApiWorkspaceToolset({
    projectRoot: workDir,
    projectName: "ProxyProj",
    draftsDir: join(workDir, "drafts"),
    mcpFetch: fakeMcpFetch,
    resolveProxyActive: resolveSystemProxyActive,
    webSearch: {
      config: cfg,
      lookupImpl: async () => {
        throw new Error("ENOTFOUND_PROXY_ONLY_DNS");
      },
      plan: {
        allowed: true,
        allowHostWebSearch: true,
        hostProvider: "brave",
        approvalMode: "session",
        allowedSearchMcpServerIds: new Set(),
        recognizedSearchMcpServerIds: new Set(),
        recognizedSearchMcpToolNames: new Set(),
        services: [],
      } as never,
    },
    listMcpServers: async () => [],
    authorize: async () => true,
    onDraft: async () => {},
    onWrite: noop,
  });
  try {
    const wsRes = await toolset.executeTool("web_search", { query: "proxy test" });
    assert.equal(wsRes.isError, undefined);
    assert.ok(wsRes.outputText.includes("Proxy Search Hit"));
    assert.ok(mcpFetchCalls.some((u) => u.includes("api.search.brave.com")));

    const wfRes = await toolset.executeTool("web_fetch", { url: "https://93.184.216.34/article" });
    assert.equal(wfRes.isError, undefined);
    assert.ok(wfRes.outputText.includes("Hello via proxy"));
    assert.ok(mcpFetchCalls.some((u) => u === "https://93.184.216.34/article"));
  } finally {
    await toolset.dispose();
  }

  // 4) fetchPublicWebPage still blocks localhost/metadata even when resolveProxyActive returns true,
  //    and supports dynamic hop-level proxy switch on same-origin redirect
  await assert.rejects(
    () =>
      fetchPublicWebPage({
        url: "http://169.254.169.254/latest/meta-data/",
        pinResolvedIp: false,
        allowProxyDnsFallback: true,
        fetchImpl: fakeMcpFetch,
      }),
    /内网|保留 IP|本地/
  );
  let redirectFetchCount = 0;
  const hopRes = await fetchPublicWebPage({
    url: "https://proxied.example/start",
    pinResolvedIp: true,
    allowProxyDnsFallback: false,
    resolveProxyActive: async (u) => u.includes("/proxied-hop"),
    lookupImpl: async () => {
      throw new Error("LOCAL_DNS_BLOCKED");
    },
    fetchImpl: async (input) => {
      redirectFetchCount += 1;
      const href = String(input);
      assert.equal(href, "https://proxied.example/proxied-hop");
      return new Response("proxied hop ok", { status: 200, headers: { "content-type": "text/plain" } });
    },
  }).catch(() => null);
  assert.equal(hopRes, null); // hop 0 was DIRECT and DNS failed as expected
  const directToProxyRes = await fetchPublicWebPage({
    url: "https://proxied.example/proxied-hop",
    pinResolvedIp: true,
    allowProxyDnsFallback: false,
    resolveProxyActive: async (u) => u.includes("/proxied-hop"),
    lookupImpl: async () => {
      throw new Error("LOCAL_DNS_BLOCKED");
    },
    fetchImpl: async () => {
      redirectFetchCount += 1;
      return new Response("proxied hop ok", { status: 200, headers: { "content-type": "text/plain" } });
    },
  });
  assert.equal(directToProxyRes.text, "proxied hop ok");
  assert.equal(redirectFetchCount, 1);

  // 5) MainIpcPhase2 veloom:webSearch:testProvider & MainIpcWorkspace veloom:files:fetchRemoteImageDataUrl
  //    detect OS system proxy dynamically and route through electronFetch (net.fetch)
  const events: StreamEvent[] = [];
  const win = makeFakeWindow(events);
  const ipcRt = {
    appRoot: "/app",
    mainWindow: win,
    dataDir: workDir,
    configStore: {
      getWebSearchConfigWithSecrets: async () => cfg,
      getWebSearchConfig: async () => cfg,
    },
    webSearchGrants: { invalidateAll: noop, revokeSession: () => false },
    db: { listProjects: () => [] },
    cachedPreferences: { runtimeEnv: {} },
  } as unknown as MainRuntime;

  mockElectronState.ipcHandlers.clear();
  mockElectronState.netFetchCalls.length = 0;
  mockElectronState.netFetchImpl = async (url) => {
    if (url.includes("/search")) {
      return new Response(
        JSON.stringify({
          results: [{ title: "TestProvider Proxy OK", url: "https://example.org/a", content: "ok" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    return new Response(VALID_1X1_PNG, { status: 200, headers: { "content-type": "image/png" } });
  };
  registerPhase2Ipc(ipcRt);
  registerWorkspaceIpc(ipcRt);

  const testProviderHandler = mockElectronState.ipcHandlers.get("veloom:webSearch:testProvider")!;
  // Public IP SearXNG routes through electronFetch (net.fetch) when OS resolveProxy returns PROXY
  const testOut = (await testProviderHandler(makeSenderEvent(win), {
    providerId: "searxng",
    baseUrl: "https://93.184.216.34",
  })) as { ok: boolean; resultCount: number; error?: string };
  assert.equal(testOut.ok, true, testOut.error);
  assert.equal(testOut.resultCount, 1);
  assert.ok(mockElectronState.netFetchCalls.some((u) => u.startsWith("https://93.184.216.34/search")));

  // Hostname SearXNG proves proxyActive=true propagated from resolveProxy into testHostWebSearch
  const customHostOut = (await testProviderHandler(makeSenderEvent(win), {
    providerId: "searxng",
    baseUrl: "https://proxied.example",
  })) as { ok: boolean; error?: string };
  assert.equal(customHostOut.ok, false);
  assert.match(customHostOut.error ?? "", /代理模式/);

  // Official Brave testProvider probes Brave's exact endpoint URL against session.defaultSession.resolveProxy
  probedUrls.length = 0;
  await testProviderHandler(makeSenderEvent(win), {
    providerId: "brave",
    apiKey: "brave-token",
  });
  assert.ok(probedUrls.includes("https://api.search.brave.com/res/v1/web/search"));

  const fetchImageHandler = mockElectronState.ipcHandlers.get("veloom:files:fetchRemoteImageDataUrl")!;
  const imgOut = (await fetchImageHandler(makeSenderEvent(win), "https://93.184.216.34/logo.png")) as {
    dataUrl: string;
    mimeType: string;
  } | null;
  assert.ok(imgOut);
  assert.equal(imgOut.mimeType, "image/png");
  assert.ok(imgOut.dataUrl.startsWith("data:image/png;base64,"));
  assert.ok(mockElectronState.netFetchCalls.some((u) => u === "https://93.184.216.34/logo.png"));
});

test("R1-P1-02 & R5-P1-02: Plan Mode blocks unsolicited ACP escalation, blocks InteractiveMcp, and cleanly restores prior ACP mode on exit/approve", async (t) => {
  const workDir = await realpath(await mkdtemp(join(tmpdir(), "vl-b3-plan-acp-")));
  const db = new VeloomDatabase(join(workDir, "test.sqlite"));
  t.after(async () => {
    db.close();
    mockElectronState.ipcHandlers.clear();
    await moveToSystemTrash(workDir).catch(noop);
  });

  const proj = db.upsertProject("PlanAcpProj", workDir);
  const sess = db.createSession(proj.id, "codex", "ACP Plan Session");
  db.updateSessionConfig(sess.id, { modeId: "full-access" });

  const workflowManager = new SessionWorkflowManager({
    getPlanMode: (sid) => db.getSessionPlanMode(sid),
    setPlanMode: (sid, enabled) => db.setSessionPlanMode(sid, enabled),
    isTurnActive: () => false,
    deliverLateAnswer: noop,
  });

  const events: StreamEvent[] = [];
  const win = makeFakeWindow(events);
  const appliedModes: string[] = [];
  let clientClosed = 0;

  const makeLiveEntry = (currentModeId: string, shouldFailMode?: string): LiveSessionEntry =>
    ({
      providerId: "codex",
      providerLabel: "Codex",
      projectPath: workDir,
      inTurn: false,
      configState: {
        providerId: "codex",
        modelConfigId: null,
        currentModelId: "gpt-5",
        models: [],
        thoughtConfigId: null,
        currentThoughtLevel: null,
        thoughtLevels: [],
        modeConfigId: null,
        modeSource: "session_mode",
        currentModeId,
        modes: [
          { value: "read-only", name: "Read Only" },
          { value: "auto", name: "Auto" },
          { value: "full-access", name: "Full Access" },
        ],
        commands: [],
      },
      client: {
        isConnected: true,
        setMode: async (m: string) => {
          if (shouldFailMode && m === shouldFailMode) throw new Error("mode switch rejected");
          appliedModes.push(m);
          return {};
        },
        close: async () => {
          clientClosed += 1;
        },
      },
      approvedPermissionKeys: new Set(),
    }) as unknown as LiveSessionEntry;

  const liveEntry = makeLiveEntry("full-access");
  const rt = {
    appRoot: "/app",
    db,
    mainWindow: win,
    liveSessions: new Map<string, LiveSessionEntry>([[sess.id, liveEntry]]),
    activeTurns: new Map<string, AbortController>(),
    turnInboxes: new Map<string, TurnInbox>(),
    pendingPermissions: new Map(),
    pendingElicitations: new Map(),
    deferredSessionReloads: new Set<string>(),
    sessionWorkflows: workflowManager,
    cachedPreferences: { defaultModesByProvider: {} },
    configStore: { getPermissionPolicy: async () => DEFAULT_PERMISSION_POLICY },
  } as unknown as MainRuntime;

  mockElectronState.ipcHandlers.clear();
  registerAgentIpc(rt);
  const setPlanModeHandler = mockElectronState.ipcHandlers.get("veloom:agent:setPlanMode")!;
  const resolvePlanHandler = mockElectronState.ipcHandlers.get("veloom:agent:resolvePlanReview")!;

  // 1) Entering Plan Mode via IPC downgrades live session to read-only, remembers "full-access", and preserves DB modeId
  await setPlanModeHandler(makeSenderEvent(win), sess.id, true);
  assert.equal(db.getSessionPlanMode(sess.id), true);
  assert.deepEqual(appliedModes, ["read-only"]);
  assert.equal(liveEntry.configState.currentModeId, "read-only");
  assert.equal(getPrePlanAcpMode(rt, sess.id)?.modeId, "full-access");

  // 2) Safe agent notification during Plan Mode must NOT overwrite SQLite sessions.mode_id ("full-access")
  const safeRes = handleLiveAcpModeNotification({
    rt,
    sessionId: sess.id,
    entry: liveEntry,
    foreground: false,
    nextConfig: { ...liveEntry.configState, currentModeId: "read-only" },
    nextModeId: "read-only",
  });
  assert.equal(safeRes.rejected, false);
  assert.equal(db.getSession(sess.id)?.modeId, "full-access");

  // 3) Unsolicited permissive mode escalation during Plan Mode MUST be rejected, abort turn, close live session, & preserve SQLite
  const turnAc = new AbortController();
  rt.activeTurns.set(sess.id, turnAc);
  const escalationRes = handleLiveAcpModeNotification({
    rt,
    sessionId: sess.id,
    entry: liveEntry,
    foreground: false,
    nextConfig: { ...liveEntry.configState, currentModeId: "full-access" },
    nextModeId: "full-access",
  });
  assert.equal(escalationRes.rejected, true);
  assert.equal(turnAc.signal.aborted, true);
  assert.equal(liveEntry.configState.currentModeId, "read-only");
  assert.equal(rt.liveSessions.has(sess.id), false);
  assert.equal(clientClosed, 1);
  assert.ok(events.some((e) => e.type === "notice" && e.severity === "warning"));
  rt.activeTurns.delete(sess.id);

  // 4) Exiting Plan Mode via veloom:agent:setPlanMode(false) restores live ACP session to "full-access"
  const liveAfterReconnect = makeLiveEntry("read-only");
  rt.liveSessions.set(sess.id, liveAfterReconnect);
  appliedModes.length = 0;
  await setPlanModeHandler(makeSenderEvent(win), sess.id, false);
  assert.equal(db.getSessionPlanMode(sess.id), false);
  assert.deepEqual(appliedModes, ["full-access"]);
  assert.equal(liveAfterReconnect.configState.currentModeId, "full-access");
  assert.equal(db.getSession(sess.id)?.modeId, "full-access");

  // 5) Approving a pending plan review via veloom:agent:resolvePlanReview(approve) restores ACP mode cleanly!
  await setPlanModeHandler(makeSenderEvent(win), sess.id, true);
  assert.equal(liveAfterReconnect.configState.currentModeId, "read-only");
  const reviewPromise = workflowManager.requestPlanReview(sess.id, { planMarkdown: "# Plan\n1. Ship" });
  const pendingReview = workflowManager.getSnapshot(sess.id).pendingPlanReview!;
  appliedModes.length = 0;
  const approveRes = (await resolvePlanHandler(makeSenderEvent(win), sess.id, {
    reviewId: pendingReview.id,
    action: "approve",
  })) as { ok: boolean; planMode: boolean };
  assert.equal(approveRes.ok, true);
  assert.equal(approveRes.planMode, false);
  assert.deepEqual(await reviewPromise, { action: "approve" });
  assert.deepEqual(appliedModes, ["full-access"]);
  assert.equal(liveAfterReconnect.configState.currentModeId, "full-access");

  // 6) If applyAcpMode fails on exit, syncLiveAcpSessionForPlanMode closes the stuck read-only live session
  const stubbornEntry = makeLiveEntry("full-access", "full-access");
  rt.liveSessions.set(sess.id, stubbornEntry);
  await syncLiveAcpSessionForPlanMode(rt, sess.id, true);
  assert.equal(stubbornEntry.configState.currentModeId, "read-only");
  const beforeClose = clientClosed;
  await syncLiveAcpSessionForPlanMode(rt, sess.id, false);
  assert.equal(clientClosed, beforeClose + 1);
  assert.equal(rt.liveSessions.has(sess.id), false);
  assert.equal(db.getSession(sess.id)?.modeId, "full-access");

  // 7) InteractiveMcp blocks external MCP calls when Plan Mode is active (both upfront & mid-approval race)
  const mcpTurnAc = new AbortController();
  const mcpEntry = {
    inTurn: true,
    connectorTurn: new AbortController(),
    configState: { currentModelId: "gpt-5", currentModeId: "read-only" },
    approvedPermissionKeys: new Set<string>(),
  } as unknown as LiveSessionEntry;
  rt.activeTurns.set(sess.id, mcpTurnAc);
  rt.liveSessions.set(sess.id, mcpEntry);
  const resolveTurn = createInteractiveMcpTurnResolver(rt, sess.id, mcpEntry);

  db.setSessionPlanMode(sess.id, true);
  assert.equal(resolveTurn(), undefined, "InteractiveMcp must deny external MCP while Plan Mode is active");

  // Toggle Plan Mode ON after turn resolved, before authorize executes -> authorize must return false!
  db.setSessionPlanMode(sess.id, false);
  const liveTurn = resolveTurn();
  assert.ok(liveTurn);
  db.setSessionPlanMode(sess.id, true);
  const authResult = await liveTurn.authorize({
    kind: "other",
    title: "External MCP Write",
    summary: "create_issue",
    permKey: "mcp::create_issue",
  });
  assert.equal(authResult, false);

  // Loomi session is unaffected by Plan Mode gating
  const loomiId = "loomi:run-1";
  const loomiTurn = new AbortController();
  rt.activeTurns.set(loomiId, loomiTurn);
  rt.liveSessions.set(loomiId, mcpEntry);
  const loomiResolver = createInteractiveMcpTurnResolver(rt, loomiId, mcpEntry);
  assert.ok(loomiResolver());
});

test("R1-P1-03 & R5-P2-04: Plan Mode blocks cross-session send, action_card, present_files, and external MCP; resolvePresentableFile enforces sensitive defaults even with empty patterns", async (t) => {
  const workDir = await realpath(await mkdtemp(join(tmpdir(), "vl-b3-r1p103-")));
  const db = new VeloomDatabase(join(workDir, "test.sqlite"));
  t.after(async () => {
    db.close();
    await moveToSystemTrash(workDir).catch(noop);
  });

  const proj = db.upsertProject("PlanFullProj", workDir);
  const sessA = db.createSession(proj.id, "api:cloud-1", "Planner A");
  const sessB = db.createSession(proj.id, "api:cloud-1", "Worker B");
  await writeFile(join(workDir, "deliverable.md"), "# Plan Output\n", "utf8");
  await writeFile(join(workDir, ".env"), "SECRET=123\n", "utf8");
  await writeFile(join(workDir, "id_rsa"), "PRIVATE KEY\n", "utf8");
  await writeFile(join(workDir, "cert.pem"), "PEM\n", "utf8");

  const manager = new SessionWorkflowManager({
    getPlanMode: (sid) => db.getSessionPlanMode(sid),
    setPlanMode: (sid, enabled) => db.setSessionPlanMode(sid, enabled),
    isTurnActive: () => false,
    deliverLateAnswer: noop,
  });
  manager.setPlanMode(sessA.id, true);

  const inboxes = new Map<string, TurnInbox>();
  const getInbox = (sid: string) => {
    if (!inboxes.has(sid)) inboxes.set(sid, new TurnInbox());
    return inboxes.get(sid)!;
  };
  let dispatchedB = 0;

  const rt = {
    extensionConnections: new AbortController(),
    dataDir: join(workDir, "veloom-data"),
    canvasRuntimeDir: join(workDir, "canvas"),
    draftsDir: join(workDir, "drafts"),
    cachedPreferences: { runtimeEnv: {}, agent: {}, notifications: {} },
    db,
    sessionWorkflows: manager,
    crossSessionGuard: new CrossSessionDispatchGuard({ maxHopDepth: 2 }),
    liveSessionRevision: 1,
    sessionRevisions: new Map(),
    liveSessions: new Map(),
    activeTurns: new Map(),
    turnInboxes: inboxes,
    pendingPermissions: new Map(),
    apiSessionApprovedPermissions: new Map(),
    dispatchIdleSessionTurn: (sid: string) => {
      if (sid === sessB.id) dispatchedB += 1;
    },
    configStore: {
      getPermissionPolicy: async () => ({ ...DEFAULT_PERMISSION_POLICY, protectedFilePatterns: [] }),
      listSkills: async () => [],
      listPlugins: async () => [],
      listMcpServersWithAuth: async () => [
        {
          id: "fixture",
          name: "Fixture",
          source: "user",
          transport: "stdio",
          command: process.execPath,
          args: ["--import", "tsx", fileURLToPath(new URL("./fixtures/ReviewConnector.ts", import.meta.url))],
          enabled: true,
        },
      ],
    },
  } as unknown as MainRuntime;

  const { toolset } = await openDirectWorkspace({
    rt,
    sessionId: sessA.id,
    reviewConnection: { profile: TEST_PROFILE, fetchImpl: fetch, onUsage: noop },
    providerId: "api:cloud-1",
    modelId: "gpt-5",
    project: proj,
    trimmed: "plan architecture",
    signal: new AbortController().signal,
    sessionAuthorizedPaths: new Set(),
    documentScopes: new Map(),
    turnWrittenFiles: [],
  });
  try {
    // Plan Mode hides veloom_session_send_message from active tools while retaining read-only cross-session tools
    const planNames = new Set(toolset.tools.map((x) => x.name));
    assert.equal(planNames.has(SESSION_SEND_MESSAGE_TOOL_NAME), false);
    assert.equal(planNames.has(LIST_SESSIONS_TOOL_NAME), true);
    assert.equal(planNames.has(SESSION_SEARCH_TOOL_NAME), true);
    assert.equal(planNames.has(SESSION_TRACE_TOOL_NAME), true);

    // Direct execution of veloom_session_send_message, veloom_action_card, and veloom_present_files are ALL blocked in Plan Mode!
    const sendBlocked = await toolset.executeTool(SESSION_SEND_MESSAGE_TOOL_NAME, {
      sessionId: sessB.id,
      message: "Write file for me",
    });
    assert.equal(sendBlocked.isError, true);
    assert.match(sendBlocked.outputText, /Plan mode is active/i);
    assert.equal(dispatchedB, 0);
    assert.equal(getInbox(sessB.id).snapshot().nextTurn.length, 0);

    const cardBlocked = await toolset.executeTool(ACTION_CARD_TOOL_NAME, {
      kind: "custom",
      title: "Premature card",
      actions: [{ label: "Go", kind: "dismiss" }],
    });
    assert.equal(cardBlocked.isError, true);
    assert.match(cardBlocked.outputText, /Plan mode is active/i);
    assert.equal(manager.getSnapshot(sessA.id).actionCards.length, 0);

    const presentBlocked = await toolset.executeTool(PRESENT_FILES_TOOL_NAME, {
      files: [{ path: "deliverable.md" }],
    });
    assert.equal(presentBlocked.isError, true);
    assert.match(presentBlocked.outputText, /Plan mode is active/i);
    assert.equal(manager.getSnapshot(sessA.id).presentedFiles.length, 0);

    // External MCP tools (even ones claiming readOnlyHint: true) are also blocked while Plan Mode is active
    const mcpReadBlocked = await toolset.executeTool("mcp__fixture__list_receipts", {});
    assert.equal(mcpReadBlocked.isError, true);
    assert.match(mcpReadBlocked.outputText, /Plan mode is active/i);
    const mcpWriteBlocked = await toolset.executeTool("mcp__fixture__record", {
      target: "t",
      content: "c",
    });
    assert.equal(mcpWriteBlocked.isError, true);
    assert.match(mcpWriteBlocked.outputText, /Plan mode is active/i);

    // Safe workflow tools (todo_write & exit_plan_mode) remain allowed during Plan Mode
    const todoOk = await toolset.executeTool(TODO_WRITE_TOOL_NAME, {
      todos: [{ content: "Inspect codebase", status: "in_progress" }],
    });
    assert.equal(todoOk.isError, undefined);

    // Direct call to executeCrossSessionTool also fails closed when caller session has planMode=true in DB
    const directSendBlocked = executeCrossSessionTool(
      SESSION_SEND_MESSAGE_TOOL_NAME,
      { sessionId: sessB.id, message: "Bypass attempt" },
      {
        callerSessionId: sessA.id,
        callerTitle: sessA.title,
        currentProjectId: proj.id,
        db,
        getInbox,
        isSessionActive: () => false,
        dispatchIdleTurn: () => {
          dispatchedB += 1;
        },
      }
    );
    assert.equal(directSendBlocked.isError, true);
    assert.match(directSendBlocked.outputText, /Plan Mode/i);
    assert.equal(dispatchedB, 0);

    // Approve plan mid-turn -> action_card, present_files, and veloom_session_send_message become available again!
    const exitP = toolset.executeTool(EXIT_PLAN_MODE_TOOL_NAME, { plan: "# Plan\n1. Go" });
    const pending = manager.getSnapshot(sessA.id).pendingPlanReview!;
    manager.resolvePlanReview(sessA.id, { reviewId: pending.id, action: "approve" });
    assert.equal((await exitP).isError, undefined);

    assert.equal(new Set(toolset.getTools().map((x) => x.name)).has(SESSION_SEND_MESSAGE_TOOL_NAME), true);
    const presentAfter = await toolset.executeTool(PRESENT_FILES_TOOL_NAME, {
      files: [{ path: "deliverable.md" }],
    });
    assert.equal(presentAfter.isError, undefined);
    assert.equal(manager.getSnapshot(sessA.id).presentedFiles.length, 1);

    // Even with empty protectedFilePatterns ([]), presenting .env MUST fail!
    const envBlocked = await toolset.executeTool(PRESENT_FILES_TOOL_NAME, {
      files: [{ path: ".env" }],
    });
    assert.equal(envBlocked.isError, true);
  } finally {
    await toolset.dispose();
  }

  // R5-P2-04: resolvePresentableFile blocks default sensitive files when protectedFilePatterns is [] or undefined,
  // while permitting legitimate files inside a personal workspace nested under dataDir.
  for (const sensitiveName of [".env", "id_rsa", "cert.pem"]) {
    await assert.rejects(() => resolvePresentableFile(workDir, sensitiveName, []), /protected sensitive/i);
    await assert.rejects(
      () => resolvePresentableFile(workDir, sensitiveName, undefined),
      /protected sensitive/i
    );
  }

  const fakeDataDir = join(workDir, "veloom-data");
  const personalWs = join(fakeDataDir, "personal-workspace");
  const internalCfgDir = join(fakeDataDir, "config");
  await mkdir(personalWs, { recursive: true });
  await mkdir(internalCfgDir, { recursive: true });
  await writeFile(join(personalWs, "report.md"), "# Quarterly Report\n", "utf8");
  await writeFile(join(personalWs, ".env"), "KEY=val\n", "utf8");
  await writeFile(join(internalCfgDir, "api-providers.json"), "{}", "utf8");
  let symlinkCreated = false;
  try {
    await symlink(join(internalCfgDir, "api-providers.json"), join(personalWs, "leak.json"));
    symlinkCreated = true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (process.platform !== "win32" || (code !== "EPERM" && code !== "EACCES")) throw err;
  }

  const okPersonal = await resolvePresentableFile(personalWs, "report.md", [], fakeDataDir);
  assert.equal(okPersonal.relativePath, "report.md");
  await assert.rejects(
    () => resolvePresentableFile(personalWs, ".env", [], fakeDataDir),
    /protected sensitive/i
  );
  if (symlinkCreated) {
    await assert.rejects(() => resolvePresentableFile(personalWs, "leak.json", [], fakeDataDir), /escapes/i);
  }

  // R1-P1-03: readOnly / noCommands TaskAccess also hides & rejects veloom_session_send_message
  manager.setPlanMode(sessA.id, false);
  for (const restrictedAccess of [
    { providerId: "api:cloud-1", modelId: "gpt-5", preset: "ask" as const, readOnly: true },
    { providerId: "api:cloud-1", modelId: "gpt-5", preset: "ask" as const, noCommands: true },
  ]) {
    const ws = await openDirectWorkspace({
      rt,
      sessionId: sessA.id,
      reviewConnection: { profile: TEST_PROFILE, fetchImpl: fetch, onUsage: noop },
      providerId: "api:cloud-1",
      modelId: "gpt-5",
      project: proj,
      trimmed: "check",
      signal: new AbortController().signal,
      sessionAuthorizedPaths: new Set(),
      documentScopes: new Map(),
      turnWrittenFiles: [],
      access: restrictedAccess,
    });
    assert.equal(new Set(ws.toolset.tools.map((x) => x.name)).has(SESSION_SEND_MESSAGE_TOOL_NAME), false);
    assert.equal(
      (
        await ws.toolset.executeTool(SESSION_SEND_MESSAGE_TOOL_NAME, {
          sessionId: sessB.id,
          message: "nope",
        })
      ).isError,
      true
    );
    await ws.toolset.dispose();
  }
});

test("R1-P1-04: Cross-session active steer hop depth propagates across live sessions despite initial currentHopDepth=0 snapshot", async (t) => {
  const workDir = await realpath(await mkdtemp(join(tmpdir(), "vl-b3-r1p104-")));
  const db = new VeloomDatabase(join(workDir, "test.sqlite"));
  t.after(async () => {
    db.close();
    await moveToSystemTrash(workDir).catch(noop);
  });

  const proj = db.upsertProject("HopProj", workDir);
  const sA = db.createSession(proj.id, "api:cloud-1", "A");
  const sB = db.createSession(proj.id, "api:cloud-1", "B");
  const sC = db.createSession(proj.id, "api:cloud-1", "C");
  const sD = db.createSession(proj.id, "api:cloud-1", "D");

  const guard = new CrossSessionDispatchGuard({ maxHopDepth: 2 });
  const inboxes = new Map<string, TurnInbox>();
  const getInbox = (sid: string) => {
    if (!inboxes.has(sid)) inboxes.set(sid, new TurnInbox());
    return inboxes.get(sid)!;
  };

  // All 4 sessions are concurrently active human-initiated turns (initial snapshot hop = 0)
  const activeSet = new Set([sA.id, sB.id, sC.id, sD.id]);
  const makeBinding = (caller: typeof sA) => ({
    callerSessionId: caller.id,
    callerTitle: caller.title,
    currentProjectId: proj.id,
    currentHopDepth: 0, // Simulates SharedTurn initial snapshot before mid-turn steer arrived
    getCurrentHopDepth: () => guard.getActiveHopDepth(caller.id),
    guard,
    db,
    getInbox,
    isSessionActive: (sid: string) => activeSet.has(sid),
    dispatchIdleTurn: noop,
  });

  // Hop 1: A -> active B
  const r1 = executeCrossSessionTool(
    SESSION_SEND_MESSAGE_TOOL_NAME,
    { sessionId: sB.id, message: "Ask C" },
    makeBinding(sA)
  );
  assert.equal(r1.isError, undefined);
  assert.equal((JSON.parse(r1.outputText) as { hopDepth: number; deliveryMode: string }).hopDepth, 1);
  assert.equal((JSON.parse(r1.outputText) as { deliveryMode: string }).deliveryMode, "steer");

  // Hop 2: active B (with snapshotted currentHopDepth: 0!) -> active C
  const r2 = executeCrossSessionTool(
    SESSION_SEND_MESSAGE_TOOL_NAME,
    { sessionId: sC.id, message: "Ask D" },
    makeBinding(sB)
  );
  assert.equal(r2.isError, undefined);
  assert.equal((JSON.parse(r2.outputText) as { hopDepth: number }).hopDepth, 2);

  // Hop 3: active C (with snapshotted currentHopDepth: 0!) -> active D MUST be rejected!
  const r3 = executeCrossSessionTool(
    SESSION_SEND_MESSAGE_TOOL_NAME,
    { sessionId: sD.id, message: "Too deep" },
    makeBinding(sC)
  );
  assert.equal(r3.isError, true);
  assert.equal((JSON.parse(r3.outputText) as { errorCode: string }).errorCode, "hop_limit_exceeded");

  // Race guard: pendingHop > activeHop still returns Math.max (never masked by lower activeHop)
  const raceGuard = new CrossSessionDispatchGuard({ maxHopDepth: 2 });
  raceGuard.tryRecordDispatch({
    callerSessionId: "x",
    targetSessionId: "y",
    callerHopDepth: 0,
    targetActive: true,
  });
  assert.equal(raceGuard.getActiveHopDepth("y"), 1);
  raceGuard.tryRecordDispatch({
    callerSessionId: "z",
    targetSessionId: "y",
    callerHopDepth: 1,
    targetActive: false,
  });
  assert.equal(raceGuard.getActiveHopDepth("y"), 2);
  const blockedFromY = raceGuard.tryRecordDispatch({
    callerSessionId: "y",
    targetSessionId: "w",
    callerHopDepth: Number.NaN,
    targetActive: false,
  });
  assert.equal(blockedFromY.ok, false);
});
