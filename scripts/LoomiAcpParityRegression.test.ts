import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type * as acp from "@agentclientprotocol/sdk";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ConfigStore, DEFAULT_APP_PREFERENCES } from "@veloom/config-store";
import { LoomLiteDb } from "@veloom/context-loom/lite/LoomLiteDb";
import { normalizePresentPayload } from "@veloom/shared/LoomTools.js";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import {
  HOST_WORKSPACE_LOOMI_TOOL_NAMES,
  HOST_WORKSPACE_TOOL_NAMES,
  openOfficeWriteApproval,
} from "@veloom/workspace-mcp/OfficeWriteApproval.js";
import { BUILTIN_WORKSPACE_MCP_TOOL_LABELS } from "../apps/desktop/src/AcpBuiltinToolLabels.js";
import { createAcpMcpApprovalTracker, getNativePermissionKey } from "../apps/desktop/src/AcpInteractions.js";
import type { Access } from "../apps/desktop/src/CoreAccess.js";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import { loomQuery, scopedTools } from "../apps/desktop/src/LiteTools.js";
import type { LiveSessionEntry, MainRuntime } from "../apps/desktop/src/MainRuntime.js";
import { ProviderConfigCache } from "../apps/desktop/src/ProviderConfigCache.js";
import { createScheduledAcpRelayGuard } from "../apps/desktop/src/ScheduledAcpRelay.js";
import {
  LOOM_PREINJECTED_EXTERNAL_TAINT_SOURCE,
  TurnTaintGuard,
} from "../apps/desktop/src/TurnTaintGuard.js";
import { checkContractParity } from "./CheckContractParity.js";

const electronMockUrl =
  "data:text/javascript," +
  encodeURIComponent(
    "export const net={},app={isReady:()=>false,getPath:()=>'/tmp',getLocale:()=>'zh-CN'},BrowserWindow={},Menu={},Tray={},ipcMain={},shell={},dialog={},globalShortcut={}," +
      "nativeTheme={},Notification={},session={},safeStorage={},screen={},nativeImage={},protocol={};"
  );
const electronHook = registerHooks({
  resolve(name, context, next) {
    return name === "electron" ? { shortCircuit: true, url: electronMockUrl } : next(name, context);
  },
});
const [
  { createAcpHostWorkspaceToolHandler },
  { buildMcpServersForSession },
  { handleAcpPermissionRequest },
  { ensureLiveSession, matchesWarmAcpSessionBase, resolveAcpWorkspaceHostTools },
] = await Promise.all([
  import("../apps/desktop/src/AcpHostWorkspaceTools.js"),
  import("../apps/desktop/src/MainAcpConfig.js"),
  import("../apps/desktop/src/MainAcpPrompts.js"),
  import("../apps/desktop/src/MainAcpSession.js"),
]).finally(() => electronHook.deregister());

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const bundledPluginsDir = join(rootDir, "plugins");
const workspaceMcpTs = join(rootDir, "packages", "workspace-mcp", "src", "Server.ts");

function makeEntry(
  projectPath: string,
  sessionId: string,
  providerId: LiveSessionEntry["providerId"] = "codex",
  foregroundHooks?: LiveSessionEntry["foregroundHooks"]
): LiveSessionEntry {
  return {
    providerId,
    providerLabel: "Codex",
    projectPath,
    inTurn: true,
    activeEventSessionId: sessionId,
    foregroundHooks,
    approvedPermissionKeys: new Set<string>(),
    nativeCommands: new Set<string>(),
    currentBlocks: [],
    turnWrittenFiles: new Set<string>(),
    mediaWorkQueue: Promise.resolve(),
    client: { isConnected: true } as unknown as LiveSessionEntry["client"],
    configState: {
      providerId,
      models: [],
      thoughtLevels: [],
      modes: [],
      commands: [],
      currentModelId: "gpt-5",
      currentModeId: "default",
    },
    loomInjected: true,
    handoffInjected: false,
    requestedForegroundMode: null,
    customInstructionsInjected: false,
    mcpHeaderKey: "h0",
    launchFingerprint: "fp0",
    effectiveLaunchSignature: "sig0",
    lastStageKey: null,
    lastTurnUsage: null,
  } as unknown as LiveSessionEntry;
}

function makeRuntime(dataDir: string, db: VeloomDatabase): MainRuntime {
  return {
    appRoot: rootDir,
    dataDir,
    canvasRuntimeDir: join(dataDir, "canvas"),
    draftsDir: join(dataDir, "drafts"),
    workspaceMcpScript: workspaceMcpTs,
    db,
    configStore: new ConfigStore(dataDir, bundledPluginsDir),
    cliAgentInstaller: { loadCachedDynamicRecipes: async () => [], getSearchDirs: () => [] },
    liveSessions: new Map<string, LiveSessionEntry>(),
    activeTurns: new Map<string, AbortController>(),
    apiSessionApprovedPermissions: new Map<string, Set<string>>(),
    pendingPermissions: new Map(),
    pendingElicitations: new Map(),
    providerConfigCache: new ProviderConfigCache(),
    autoTitleEligibleSessions: new Set<string>(),
    deferredSessionReloads: new Set<string>(),
    extensionConnections: new AbortController(),
    liveSessionRevision: 1,
    sessionRevisions: new Map<string, number>(),
    cachedPreferences: {
      ...DEFAULT_APP_PREFERENCES,
      locale: "zh-CN",
      notifications: { ...DEFAULT_APP_PREFERENCES.notifications, permissionNeededInBackground: false },
      projectReadOnlyMounts: {},
    },
    mainWindow: null,
  } as unknown as MainRuntime;
}

function firstText(res: unknown): string {
  return (res as { content?: Array<{ text?: string }> })?.content?.[0]?.text ?? "";
}

test("CheckContractParity reports 0 violations, AcpBuiltinToolLabels covers Loomi tools, and split files respect line caps", async () => {
  const report = checkContractParity(rootDir);
  assert.equal(report.status, "ok", JSON.stringify(report.violations, null, 2));
  assert.equal(report.violations.length, 0);

  for (const toolName of HOST_WORKSPACE_TOOL_NAMES) {
    assert.ok(BUILTIN_WORKSPACE_MCP_TOOL_LABELS.get(toolName), `missing label for ${toolName}`);
  }
  assert.ok(HOST_WORKSPACE_TOOL_NAMES.includes("veloom_present"));
  assert.ok(HOST_WORKSPACE_TOOL_NAMES.includes("veloom_loomi_settings"));

  const tracker = createAcpMcpApprovalTracker();
  for (const tool of HOST_WORKSPACE_LOOMI_TOOL_NAMES) {
    const resolved = tracker.resolveMcpApproval({
      sessionId: "acp-1",
      _meta: { is_mcp_tool_approval: true },
      toolCall: {
        toolCallId: `tc-${tool}`,
        title: `mcp.veloom-workspace.${tool}`,
        rawInput: { server: "veloom-workspace", tool },
      },
      options: [{ optionId: "allow_once", kind: "allow_once", name: "Allow" }],
    });
    assert.equal(resolved?.title, BUILTIN_WORKSPACE_MCP_TOOL_LABELS.get(tool));
  }

  const loomiCfg = resolveAcpWorkspaceHostTools(true);
  assert.deepEqual(loomiCfg.hostTools.split(","), [
    "skill",
    "pdf_read",
    "pdf_edit",
    "loomi_present",
    "loomi_settings",
    "skill_save",
    "python",
    "jobs",
    "document_render",
    "office_convert",
    "git_inspect",
    "audio_transcribe",
    "mail_calendar",
    "ask_user",
    "goal",
    "project_glob",
  ]);
  const requiredLoomiTools = [
    "glob_project_files",
    "veloom_loom_search",
    "veloom_loom_work",
    "veloom_loom_watch",
    "veloom_read_skill",
    "veloom_save_personal_skill",
    "veloom_run_python",
    "veloom_job_list",
    "veloom_job_output",
    "veloom_job_kill",
    "veloom_read_pdf",
    "veloom_document_render",
    "veloom_ask_user",
    "veloom_get_goal",
    "veloom_update_goal",
    "veloom_present",
    "veloom_loomi_settings",
  ];
  for (const expected of requiredLoomiTools) {
    assert.ok(loomiCfg.boundWorkspaceTools.includes(expected), `Loomi bound list missing ${expected}`);
  }

  const standardCfg = resolveAcpWorkspaceHostTools(false);
  assert.equal(standardCfg.hostTools.includes("loomi_present"), false);
  assert.equal(standardCfg.hostTools.includes("loomi_settings"), false);
  assert.equal(standardCfg.boundWorkspaceTools.includes("veloom_present"), false);
  assert.equal(standardCfg.boundWorkspaceTools.includes("veloom_loomi_settings"), false);

  const limits: Array<[string, number]> = [
    ["apps/desktop/src/AcpInteractions.ts", 760],
    ["apps/desktop/src/MainAcpSession.ts", 720],
    ["apps/desktop/src/MainAcpWorkspaceBridge.ts", 720],
    ["packages/workspace-mcp/src/Server.ts", 780],
  ];
  for (const [rel, cap] of limits) {
    const lines = (await readFile(join(rootDir, rel), "utf8")).split("\n").length;
    assert.ok(lines <= cap, `${rel} is ${lines}L > ${cap}L`);
  }
});

test("Loomi ACP bridge handles 4KB veloom_present, veloom_loomi_settings forwarding/unbound rejection, and structured veloom_loom_search over workspace-mcp", async (t) => {
  const tmpRoot = await realpath(await mkdtemp(join(tmpdir(), "vl-loomi-acp-parity-")));
  t.after(() => moveToSystemTrash(tmpRoot).catch(() => {}));
  const [dataDir, projectDir] = [join(tmpRoot, "data"), join(tmpRoot, "loomi-workspace")];
  await Promise.all([mkdir(dataDir, { recursive: true }), mkdir(projectDir, { recursive: true })]);

  const db = new VeloomDatabase(join(dataDir, "veloom.sqlite"));
  t.after(() => db.close());
  const rt = makeRuntime(dataDir, db);

  const sid = "loomi:work";
  const loomiProject = { id: sid, name: "Loomi 临时成果工作区", path: projectDir };
  let verifyCount = 0;
  let verifyFail = false;
  let capturedPresent: unknown = null;
  let capturedSettings: unknown = null;
  let settingsOk = true;
  const loomQueries: Array<{ name: string; query: string }> = [];

  const entry = makeEntry(projectDir, sid, "codex", {
    verify: async () => {
      verifyCount += 1;
      if (verifyFail) throw new Error("授权范围已变更");
    },
    loom: async (name, query) => {
      loomQueries.push({ name, query });
      return JSON.stringify({ echoedName: name, echoedQuery: query });
    },
    present: async (args) => {
      capturedPresent = args;
      return { ok: true, outputText: "已暂存结构化成果" };
    },
    settings: async (args) => {
      capturedSettings = args;
      return settingsOk
        ? { ok: true, outputText: "设置变更已提交独立核验" }
        : { ok: false, outputText: "需要本人明确指令" };
    },
  });
  rt.liveSessions.set(sid, entry);
  rt.activeTurns.set(sid, new AbortController());

  const authFile = join(dataDir, "auth-loomi.json");
  await writeFile(authFile, JSON.stringify({ turnId: "lt1", paths: [], scopes: {} }), "utf8");

  const bridge = await openOfficeWriteApproval(
    async () => true,
    () => {},
    (name, query) => entry.foregroundHooks!.loom(name, query),
    createAcpHostWorkspaceToolHandler({ rt, sessionId: sid, project: loomiProject, entry, isLoomi: true })
  );
  t.after(() => bridge.close());

  const mcpServers = await buildMcpServersForSession(rt, loomiProject, undefined, bridge.endpoint, {
    authorizationFile: authFile,
    hostTools: resolveAcpWorkspaceHostTools(true).hostTools,
  });
  const wsServer = mcpServers.find((s) => s.name === "veloom-workspace");
  assert.ok(wsServer && "command" in wsServer);
  const wsEnv = Object.fromEntries(wsServer.env.map((e) => [e.name, e.value]));
  assert.equal(
    wsEnv.VELOOM_HOST_TOOLS,
    "skill,pdf_read,pdf_edit,loomi_present,loomi_settings,skill_save,python,jobs,document_render,office_convert,git_inspect,audio_transcribe,mail_calendar,ask_user,goal,project_glob"
  );

  const client = new McpClient({ name: "loomi-acp-parity-client", version: "1.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ["--import", "tsx", workspaceMcpTs],
      env: { ...process.env, ...wsEnv } as Record<string, string>,
    })
  );
  t.after(() => client.close().catch(() => {}));

  const byName = new Map((await client.listTools()).tools.map((tool) => [tool.name, tool]));
  assert.ok(
    byName.has("veloom_present") && byName.has("veloom_loomi_settings") && byName.has("veloom_loom_search")
  );
  assert.equal(byName.has("veloom_present_files"), false);
  await writeFile(join(projectDir, "Quarter.xlsx"), "model input");
  const search = () => client.callTool({ name: "glob_project_files", arguments: { pattern: "*.xlsx" } });
  assert.equal(JSON.parse(firstText(await search())).files[0].path, "Quarter.xlsx");
  for (const name of ["veloom_document_render", "veloom_ask_user", "veloom_get_goal", "veloom_update_goal"]) {
    assert.ok(byName.has(name));
  }
  assert.equal((await client.callTool({ name: "veloom_get_goal", arguments: {} })).isError, true);
  for (const name of ["veloom_run_python", "veloom_job_list", "veloom_job_output", "veloom_job_kill"]) {
    assert.match(byName.get(name)?.description ?? "", /\/replicate/);
    const args = name === "veloom_run_python" ? { code: "print(42)" } : { jobId: "test" };
    const blocked = await client.callTool({ name, arguments: args });
    assert.equal(blocked.isError, true);
    assert.match(firstText(blocked), /受限会话/);
  }

  const searchProps = Object.keys(
    (byName.get("veloom_loom_search")!.inputSchema as { properties?: Record<string, unknown> }).properties ??
      {}
  );
  for (const f of "mode,query,text,terms,time,calendarFrom,calendarUntil,topic,productSearch,card,original,detail".split(
    ","
  )) {
    assert.ok(searchProps.includes(f), `veloom_loom_search MCP schema missing ${f}`);
  }

  // 1. 4KB+ multi-column table via veloom_present -> /host-tool (zero 500-char truncation & zero popup)
  const rows = Array.from({ length: 42 }, (_, idx) => {
    const i = idx + 1;
    return [
      `SUP-${String(i).padStart(3, "0")}`,
      `华南云帆核心供应商第 ${i} 期报价方案`,
      125000 + i * 1350,
      `2026-05-${String((i % 28) + 1).padStart(2, "0")}`,
      `交付周期 ${10 + (i % 7)} 个工作日，含验收驻场支持与三年质保条款`,
    ];
  });
  const largeArgs = {
    title: "华南区 42 家供应商多列对比表",
    answer: "已整理 42 家供应商完整报价与交付期对比表。",
    facets: {
      tables: [
        {
          id: "tbl-quotes-4kb",
          title: "多列报价明细",
          columns: [
            { key: "code", label: "编号" },
            { key: "vendor", label: "供应商方案" },
            { key: "amount", label: "报价（元）", align: "right" as const },
            { key: "delivery", label: "预计交付日" },
            { key: "terms", label: "服务与验收备注" },
          ],
          cells: rows,
          summary: "全量 42 条无截断明细",
        },
      ],
    },
  };
  assert.ok(Buffer.byteLength(JSON.stringify(largeArgs), "utf8") > 4096);

  const presentRes = await client.callTool({ name: "veloom_present", arguments: largeArgs });
  assert.equal(Boolean(presentRes.isError), false, JSON.stringify(presentRes));
  assert.equal(rt.pendingPermissions.size, 0);
  assert.ok(verifyCount >= 1 && Buffer.byteLength(JSON.stringify(capturedPresent), "utf8") > 4096);
  const norm = normalizePresentPayload(capturedPresent) as {
    facets: { tables: Array<{ rows: Array<Record<string, string | number>> }> };
  };
  assert.equal(norm.facets.tables[0]!.rows.length, 42);
  assert.equal(norm.facets.tables[0]!.rows[41]!.code, "SUP-042");
  assert.equal(norm.facets.tables[0]!.rows[41]!.amount, 125000 + 42 * 1350);

  // 2. veloom_loomi_settings forwarding and ok:false error propagation
  const settingsRes = await client.callTool({
    name: "veloom_loomi_settings",
    arguments: { op: "timing", cadence: "daily", eventBatchLimit: 24 },
  });
  assert.equal(Boolean(settingsRes.isError), false);
  assert.deepEqual(capturedSettings, { op: "timing", cadence: "daily", eventBatchLimit: 24 });

  settingsOk = false;
  const settingsDenied = await client.callTool({
    name: "veloom_loomi_settings",
    arguments: { op: "background", action: "pause" },
  });
  assert.equal(Boolean(settingsDenied.isError), true);
  assert.match(firstText(settingsDenied), /需要本人明确指令/);
  settingsOk = true;

  // 3. Structured + legacy veloom_loom_search serialization over workspace-mcp
  const searchInput = {
    mode: "search",
    text: "报价",
    terms: ["单价", "费用"],
    time: { mode: "events", from: "2026-04-01T00:00:00+08:00", until: "2026-04-30T23:59:59+08:00" },
    topic: "华南",
    detail: "overview",
  };
  assert.equal(
    Boolean((await client.callTool({ name: "veloom_loom_search", arguments: searchInput })).isError),
    false
  );
  assert.deepEqual(JSON.parse(loomQueries.at(-1)!.query), {
    v: 1,
    text: "报价",
    terms: ["单价", "费用"],
    time: searchInput.time,
    topic: "华南",
    detail: "overview",
  });

  const calInput = {
    mode: "calendar",
    calendarFrom: "2026-04-10T00:00:00+08:00",
    calendarUntil: "2026-04-11T00:00:00+08:00",
  };
  assert.equal(
    Boolean((await client.callTool({ name: "veloom_loom_search", arguments: calInput })).isError),
    false
  );
  assert.deepEqual(JSON.parse(loomQueries.at(-1)!.query), {
    calendarFrom: calInput.calendarFrom,
    calendarUntil: calInput.calendarUntil,
  });

  assert.equal(
    Boolean(
      (await client.callTool({ name: "veloom_loom_search", arguments: { query: "张总报价" } })).isError
    ),
    false
  );
  assert.equal(loomQueries.at(-1)!.query, "张总报价");

  const overlongRes = await client.callTool({
    name: "veloom_loom_search",
    arguments: {
      mode: "search",
      text: "A".repeat(250),
      terms: ["B".repeat(30), "C".repeat(30), "D".repeat(30), "E".repeat(30), "F".repeat(30)],
      topic: "T".repeat(120),
    },
  });
  assert.equal(Boolean(overlongRes.isError), true);

  // 4. Mindmap branch restriction still allows veloom_present; verify() failure fails closed
  entry.activeDocumentScopes = new Map([["plan.vmap", { revision: "r1", allowedNodeIds: ["n1"] }]]);
  assert.equal(
    Boolean(
      (await client.callTool({ name: "veloom_present", arguments: { title: "导图结论", answer: "ok" } }))
        .isError
    ),
    false
  );
  entry.activeDocumentScopes = undefined;

  verifyFail = true;
  assert.equal((await search()).isError, true);
  capturedPresent = null;
  assert.equal(
    Boolean(
      (await client.callTool({ name: "veloom_present", arguments: { title: "拦", answer: "no" } })).isError
    ),
    true
  );
  assert.equal(capturedPresent, null);
  verifyFail = false;

  // 5. Unbound foregroundHooks & non-Loomi sessions reject cleanly
  entry.foregroundHooks = { verify: entry.foregroundHooks!.verify, loom: entry.foregroundHooks!.loom };
  const unboundSettings = await client.callTool({
    name: "veloom_loomi_settings",
    arguments: { op: "inspect", topic: "timing" },
  });
  assert.equal(Boolean(unboundSettings.isError), true);
  assert.match(firstText(unboundSettings), /未绑定/);

  const unboundPresent = await client.callTool({
    name: "veloom_present",
    arguments: { title: "u", answer: "u" },
  });
  assert.equal(Boolean(unboundPresent.isError), true);
  assert.match(firstText(unboundPresent), /未绑定/);

  const regEntry = makeEntry(projectDir, "regular-sess");
  rt.liveSessions.set("regular-sess", regEntry);
  rt.activeTurns.set("regular-sess", new AbortController());
  const nonLoomi = createAcpHostWorkspaceToolHandler({
    rt,
    sessionId: "regular-sess",
    project: { id: "proj-1", name: "Regular", path: projectDir },
    entry: regEntry,
    isLoomi: false,
  });
  assert.equal((await nonLoomi("veloom_present", {}, new AbortController().signal)).isError, true);
  assert.equal((await nonLoomi("veloom_loomi_settings", {}, new AbortController().signal)).isError, true);
});

test("Loomi boundWorkspaceTools silently approves veloom_present, veloom_loomi_settings, and veloom_loom_search across Codex, Antigravity, and OpenCode", async (t) => {
  const tmpRoot = await realpath(await mkdtemp(join(tmpdir(), "vl-loomi-acp-nopopup-")));
  t.after(() => moveToSystemTrash(tmpRoot).catch(() => {}));
  const dataDir = join(tmpRoot, "data");
  await mkdir(dataDir, { recursive: true });
  const db = new VeloomDatabase(join(dataDir, "veloom.sqlite"));
  t.after(() => db.close());
  const rt = makeRuntime(dataDir, db);

  const sid = "loomi:work";
  const { boundWorkspaceTools } = resolveAcpWorkspaceHostTools(true);
  const options: acp.PermissionOption[] = [
    { optionId: "allow_once", kind: "allow_once", name: "Allow" },
    { optionId: "reject_once", kind: "reject_once", name: "Deny" },
  ];

  for (const providerId of ["codex", "antigravity", "opencode"] as const) {
    const entry = makeEntry(tmpRoot, sid, providerId, { verify: async () => {}, loom: async () => "[]" });
    rt.liveSessions.set(sid, entry);
    rt.activeTurns.set(sid, new AbortController());
    const officeGuard = createScheduledAcpRelayGuard(providerId);
    officeGuard.bind("acp-loomi-1", "veloom-workspace", boundWorkspaceTools);
    const permCtx = {
      rt,
      sessionId: sid,
      providerId,
      projectPath: tmpRoot,
      foreground: true,
      entry,
      getClientSessionId: () => "acp-loomi-1",
      officeGuard,
      mcpTracker: createAcpMcpApprovalTracker(),
    };

    for (const tool of ["veloom_present", "veloom_loomi_settings", "veloom_loom_search"]) {
      const toolCallId = `tc-${providerId}-${tool}`;
      if (providerId === "codex") {
        officeGuard.observe({
          sessionId: "acp-loomi-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId,
            title: `mcp.veloom-workspace.${tool}`,
            kind: "execute",
            status: "pending",
            rawInput: { server: "veloom-workspace", tool },
            _meta: { is_mcp_tool_call: true },
          },
        } as acp.SessionNotification);
      }
      const req: acp.RequestPermissionRequest =
        providerId === "codex"
          ? {
              sessionId: "acp-loomi-1",
              _meta: { is_mcp_tool_approval: true },
              toolCall: { toolCallId, kind: "execute", status: "pending" },
              options,
            }
          : {
              sessionId: "acp-loomi-1",
              toolCall: {
                toolCallId,
                kind: "execute",
                title: `mcp__veloom-workspace__${tool}`,
                rawInput:
                  providerId === "antigravity"
                    ? { ServerName: "veloom-workspace", ToolName: tool }
                    : { server_name: "veloom-workspace", tool_name: tool },
              },
              options,
            };
      assert.deepEqual(await handleAcpPermissionRequest(permCtx, req), {
        outcome: { outcome: "selected", optionId: "allow_once" },
      });
      assert.equal(rt.pendingPermissions.size, 0);
    }
  }
});

test("MainAcpSession baseMatch rejects mismatched projectPath and ensureLiveSession respawns on cwd change", async (t) => {
  const workDir = await realpath(await mkdtemp(join(tmpdir(), "vl-acp-cwd-match-")));
  t.after(() => moveToSystemTrash(workDir).catch(() => {}));
  const [dirA, dirB, dataDir] = [join(workDir, "scope-a"), join(workDir, "scope-b"), join(workDir, "data")];
  await Promise.all([
    mkdir(dirA, { recursive: true }),
    mkdir(dirB, { recursive: true }),
    mkdir(join(dataDir, "canvas"), { recursive: true }),
  ]);

  const baseArgs = {
    existing: makeEntry(dirA, "loomi:work"),
    deferredReload: false,
    providerId: "codex" as const,
    modelId: "gpt-5",
    requestedForegroundMode: null,
    isForeground: true,
    effectiveWantedMode: null,
    planModeActive: false,
    mcpHeaderKey: "h0",
  };
  assert.equal(matchesWarmAcpSessionBase({ ...baseArgs, projectPath: dirA }), true);
  assert.equal(matchesWarmAcpSessionBase({ ...baseArgs, projectPath: dirB }), false);

  const cwdLogPath = join(workDir, "cwds.jsonl");
  const fakeAgentPath = join(workDir, "FakeLoomiCwdAgent.mjs");
  await writeFile(
    fakeAgentPath,
    [
      "#!/usr/bin/env node",
      'import { appendFileSync } from "node:fs";',
      'import { createInterface } from "node:readline";',
      'if (process.argv.includes("--version")) { console.log("1.0.0"); process.exit(0); }',
      'const opts=()=>[{id:"model",name:"Model",category:"model",type:"select",currentValue:"m-fast",options:[{value:"m-fast",name:"F"}]}];',
      'const send=(m)=>process.stdout.write(JSON.stringify(m)+"\\n");',
      `const logPath=${JSON.stringify(cwdLogPath)};let seq=0;`,
      'createInterface({input:process.stdin,crlfDelay:Infinity}).on("line",(l)=>{if(!l.trim())return;const r=JSON.parse(l);',
      'if(r.method==="initialize")send({jsonrpc:"2.0",id:r.id,result:{protocolVersion:1,agentCapabilities:{mcpCapabilities:{http:false,sse:false}},agentInfo:{name:"fake-cwd-acp",version:"1.0.0"}}});',
      'else if(r.method==="session/new"){seq+=1;appendFileSync(logPath,JSON.stringify({cwd:r.params?.cwd})+"\\n");send({jsonrpc:"2.0",id:r.id,result:{sessionId:"acp-cwd-"+seq,configOptions:opts()}});}',
      'else if(r.id!==undefined)send({jsonrpc:"2.0",id:r.id,result:{}});});',
    ].join("\n") + "\n",
    "utf8"
  );
  await chmod(fakeAgentPath, 0o755);

  const db = new VeloomDatabase(join(dataDir, "veloom.sqlite"));
  t.after(() => db.close());
  const rt = makeRuntime(dataDir, db);
  rt.cachedPreferences = {
    ...rt.cachedPreferences,
    hiddenCliProviders: ["codex", "antigravity", "gemini", "opencode", "qwen", "kimi", "cursor", "droid"],
    cliOverrides: {
      "fake-cwd-acp": {
        cliPath: fakeAgentPath,
        launchCommand: fakeAgentPath,
        launchArgs: [],
        protocol: "acp-native",
        addedByUser: true,
        label: "FakeCwdAcp",
        catalogSource: "curated",
      },
    },
  };
  t.after(async () => {
    for (const entry of rt.liveSessions.values()) {
      await Promise.all([
        entry.client.close().catch(() => {}),
        entry.closeSessionBridges?.().catch(() => {}),
      ]);
    }
  });

  const model = {
    providerId: "fake-cwd-acp" as LiveSessionEntry["providerId"],
    modelId: "m-fast",
    thoughtLevel: null,
    modeId: null,
  };
  const presentTurn1 = async () => ({ ok: true, outputText: "turn1" });
  const presentTurn2 = async () => ({ ok: true, outputText: "turn2" });

  const open = (path: string, present: typeof presentTurn1) =>
    ensureLiveSession(rt, "loomi:work", false, true, undefined, {
      model,
      project: { id: "loomi:work", name: "Loomi", path },
      loom: async () => "[]",
      verify: async () => {},
      present,
    });

  const entryA1 = await open(dirA, presentTurn1);
  assert.equal(entryA1.projectPath, dirA);
  assert.equal(entryA1.foregroundHooks?.present, presentTurn1);

  const entryA2 = await open(dirA, presentTurn2);
  assert.equal(entryA2, entryA1);
  assert.equal(entryA2.foregroundHooks?.present, presentTurn2);

  const entryB = await open(dirB, presentTurn2);
  assert.notEqual(entryB, entryA1);
  assert.equal(entryB.projectPath, dirB);

  const recorded = (await readFile(cwdLogPath, "utf8"))
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as { cwd: string });
  assert.deepEqual(recorded, [{ cwd: dirA }, { cwd: dirB }]);
});

test("LiteTools.ts accepts structured and legacy veloom_loom_search inputs while enforcing strict project isolation", async (t) => {
  const tmpRoot = await realpath(await mkdtemp(join(tmpdir(), "vl-lite-tools-parity-")));
  t.after(() => moveToSystemTrash(tmpRoot).catch(() => {}));
  const [dataDir, projADir, projBDir] = [
    join(tmpRoot, "data"),
    join(tmpRoot, "proj-a"),
    join(tmpRoot, "proj-b"),
  ];
  await Promise.all([
    mkdir(dataDir, { recursive: true }),
    mkdir(projADir, { recursive: true }),
    mkdir(projBDir, { recursive: true }),
  ]);

  const db = new VeloomDatabase(join(dataDir, "veloom.sqlite"));
  t.after(() => db.close());
  const projectA = db.upsertProject("华南云帆", projADir);
  const projectB = db.upsertProject("西北机密", projBDir);
  const sessionA = db.createSession(projectA.id, "codex", "A项目对话");
  db.updateSessionConfig(sessionA.id, { loomReferenceEnabled: true });

  const store = new LoomLiteDb(join(dataDir, "loom-lite.sqlite"));
  t.after(() => store.close());
  const now = Date.parse("2026-04-15T10:00:00+08:00");
  const [srcA, srcB] = [`workspace:${projectA.id}`, `workspace:${projectB.id}`];

  const seed = (
    sourceId: string,
    projectId: string,
    doc: string,
    title: string,
    text: string,
    topic: string
  ) => {
    store.source({
      source_id: sourceId,
      category: "workspace",
      domain: "work",
      collection_state: "active",
      access_tier: "full",
      project_scope_id: projectId,
    });
    const originalId = store.ingest({
      source_id: sourceId,
      domain: "work",
      external_object: doc,
      version_stamp: "v1",
      origin_class: "owner",
      title,
      locator: doc,
      raw_text: text,
      occurred_at: now,
      observed_at: now,
      ingest_status: "processed",
    });
    store.fact({
      domain: "work",
      fact_kind: "decision",
      basis_kind: "evidence",
      topic_key: topic,
      narrative: text,
      valid_from: now,
      created_at: now,
      citations_json: JSON.stringify([{ originalId }]),
    });
  };
  seed(srcA, projectA.id, "docs/quote-a.md", "华南报价定稿", "华南区报价方案最终确认 180 万元。", "华南报价");
  seed(
    srcB,
    projectB.id,
    "docs/secret-b.md",
    "西北机密报价",
    "西北区绝密报价 999 万元，严禁跨项目泄露。",
    "西北报价"
  );

  let projectBLocalOnly = false;
  const access = async (): Promise<Access> =>
    ({
      enabled: true,
      options: { chats: [] },
      auth: {
        revision: "rev-1",
        selection: { paused: [] },
        bindings: [
          {
            source: srcA,
            category: "workspace",
            account: projectA.id,
            domain: "work",
            fingerprint: "fp-a",
            localOnly: false,
            label: projectA.name,
          },
          {
            source: srcB,
            category: "workspace",
            account: projectB.id,
            domain: "work",
            fingerprint: "fp-b",
            localOnly: projectBLocalOnly,
            label: projectB.name,
          },
        ],
      },
    }) as unknown as Access;

  const rt = makeRuntime(dataDir, db);
  const fakeDialog = { showMessageBox: async () => ({ response: 0, checkboxChecked: false }) };
  const queryA = (q: Parameters<typeof loomQuery>[7]) =>
    loomQuery(store, access, rt, fakeDialog, projectA.id, sessionA.id, "veloom_loom_search", q);

  const structuredJson = await queryA({
    mode: "search",
    text: "报价",
    terms: ["方案"],
    time: { mode: "events", from: "2026-04-01T00:00:00+08:00", until: "2026-04-30T23:59:59+08:00" },
    detail: "overview",
  });
  const structuredParsed = JSON.parse(structuredJson) as {
    items: Array<{ text: string }>;
    coverage: unknown;
  };
  assert.ok(structuredParsed.items.length >= 1 && structuredParsed.coverage);
  assert.ok(structuredJson.includes("180 万") && !structuredJson.includes("999 万"));

  assert.equal((await queryA({ mode: "overview" })).includes("999 万"), false);
  const legacyPlain = await queryA("报价");
  assert.ok(legacyPlain.includes("180 万") && !legacyPlain.includes("999 万"));
  const legacyV1 = await queryA(JSON.stringify({ v: 1, text: "报价" }));
  assert.ok(legacyV1.includes("180 万") && !legacyV1.includes("999 万"));

  await assert.rejects(queryA({ terms: ["1", "2", "3", "4", "5", "6"] }), /查询参数无效/);
  await assert.rejects(queryA("x".repeat(501)), /当前工具不可用/);
  await assert.rejects(
    loomQuery(store, access, rt, fakeDialog, projectB.id, sessionA.id, "veloom_loom_search", "报价"),
    /未授权/
  );

  projectBLocalOnly = true;
  await assert.rejects(
    loomQuery(store, access, rt, fakeDialog, projectB.id, undefined, "veloom_loom_search", "报价"),
    /未授权/
  );
  projectBLocalOnly = false;
  db.updateSessionConfig(sessionA.id, { loomReferenceEnabled: false });
  await assert.rejects(queryA("报价"), /未授权/);

  const forwarded: Array<{ projectId: string; name: string; query: string }> = [];
  rt.loomCore = {
    loomTool: async (projectId: string, _sid: string | undefined, name: string, query: string) => {
      forwarded.push({ projectId, name, query });
      return "[]";
    },
  } as unknown as MainRuntime["loomCore"];
  const invokeScoped = scopedTools(rt, projectA.id, sessionA.id);
  await invokeScoped("veloom_loom_search", { mode: "overview", topic: "华南" });
  await invokeScoped("veloom_loom_search", "报价");
  assert.deepEqual(forwarded, [
    { projectId: projectA.id, name: "veloom_loom_search", query: '{"v":1,"topic":"华南","overview":true}' },
    { projectId: projectA.id, name: "veloom_loom_search", query: "报价" },
  ]);
});

test("ACP TurnTaintGuard strips allow_always and bypasses remembered session approvals on high-risk actions", async (t) => {
  const tmpRoot = await realpath(await mkdtemp(join(tmpdir(), "vl-acp-taint-gate-")));
  t.after(() => moveToSystemTrash(tmpRoot).catch(() => {}));
  const dataDir = join(tmpRoot, "data");
  await mkdir(dataDir, { recursive: true });
  const db = new VeloomDatabase(join(dataDir, "veloom.sqlite"));
  t.after(() => db.close());
  const rt = makeRuntime(dataDir, db);

  const requestedPayloads: Array<{ summary: string; options: Array<{ optionId: string }> }> = [];
  rt.mainWindow = {
    isDestroyed: () => false,
    webContents: {
      isDestroyed: () => false,
      send(_channel: string, payload: unknown) {
        if (
          payload &&
          typeof payload === "object" &&
          (payload as { type?: string }).type === "permission_request"
        ) {
          const req = (
            payload as {
              request: { requestId: string; summary: string; options: Array<{ optionId: string }> };
            }
          ).request;
          requestedPayloads.push({ summary: req.summary, options: req.options });
          const pending = rt.pendingPermissions.get(req.requestId);
          if (pending) queueMicrotask(() => pending.resolve("reject_once"));
        }
      },
    },
  } as unknown as MainRuntime["mainWindow"];
  const policyBase = await rt.configStore.getPermissionPolicy();
  rt.configStore.getPermissionPolicy = async () => ({
    ...policyBase,
    rememberSessionApprovals: true,
    requireConfirmForShell: true,
  });

  const sid = "loomi:work";
  const entry = makeEntry(tmpRoot, sid, "codex");
  entry.turnTaintGuard = new TurnTaintGuard([LOOM_PREINJECTED_EXTERNAL_TAINT_SOURCE]);
  rt.liveSessions.set(sid, entry);
  rt.activeTurns.set(sid, new AbortController());

  const permCtx = {
    rt,
    sessionId: sid,
    providerId: "codex" as const,
    projectPath: tmpRoot,
    foreground: true,
    entry,
    getClientSessionId: () => "acp-taint-1",
    officeGuard: createScheduledAcpRelayGuard("codex"),
    mcpTracker: createAcpMcpApprovalTracker(),
  };
  const req: acp.RequestPermissionRequest = {
    sessionId: "acp-taint-1",
    toolCall: { toolCallId: "tc-exec-1", kind: "execute", title: "echo sensitive", status: "pending" },
    options: [
      { optionId: "allow_always", kind: "allow_always", name: "Always Allow" },
      { optionId: "allow_once", kind: "allow_once", name: "Allow Once" },
      { optionId: "reject_once", kind: "reject_once", name: "Reject" },
    ],
  };
  const permKey = getNativePermissionKey(req);
  assert.ok(permKey);
  entry.approvedPermissionKeys.add(permKey);

  // Tainted turn must NOT auto-approve from approvedPermissionKeys, strips allow_always, and stamps [Taint Gate]
  const taintedDecision = await handleAcpPermissionRequest(permCtx, req);
  assert.deepEqual(taintedDecision, { outcome: { outcome: "selected", optionId: "reject_once" } });
  assert.equal(requestedPayloads.length, 1);
  assert.match(
    requestedPayloads[0]!.summary,
    new RegExp(`Taint Gate.*${LOOM_PREINJECTED_EXTERNAL_TAINT_SOURCE}`)
  );
  assert.equal(
    requestedPayloads[0]!.options.some((o) => o.optionId === "allow_always"),
    false
  );

  // Clean untainted turn still honors remembered session approvals without prompting
  entry.turnTaintGuard = new TurnTaintGuard();
  const cleanDecision = await handleAcpPermissionRequest(permCtx, req);
  assert.deepEqual(cleanDecision, { outcome: { outcome: "selected", optionId: "allow_once" } });
  assert.equal(requestedPayloads.length, 1);
});
