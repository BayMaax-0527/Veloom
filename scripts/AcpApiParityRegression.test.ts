import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type * as acp from "@agentclientprotocol/sdk";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ConfigStore } from "@veloom/config-store";
import { DEFAULT_PERMISSION_POLICY } from "@veloom/config-store/StoreHelpers.js";
import { VELOOM_CHARTS_MARKETPLACE_ITEM_ID } from "@veloom/shared/PluginMarketplaceTypes.js";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import type { ScheduledTaskRecord, SessionDeliverableItem } from "@veloom/shared/Types.js";
import {
  HOST_WORKSPACE_LOOMI_TOOL_NAMES,
  HOST_WORKSPACE_READ_TOOL_NAMES,
  HOST_WORKSPACE_TOOL_NAMES,
  HOST_WORKSPACE_WRITE_TOOL_NAMES,
  OFFICE_TOOL_NAMES,
  openOfficeWriteApproval,
} from "@veloom/workspace-mcp/OfficeWriteApproval.js";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { createAcpMcpApprovalTracker } from "../apps/desktop/src/AcpInteractions.js";
import {
  BuiltinToolCatalog,
  type BuiltinToolSuiteId,
  createBuiltinToolCatalog,
  detectAutoActivatedSuites,
} from "../apps/desktop/src/BuiltinToolCatalog.js";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import { GoalDriver } from "../apps/desktop/src/GoalDriver.js";
import type { LiveSessionEntry, MainRuntime } from "../apps/desktop/src/MainRuntime.js";
import { ALL_CURATED_MARKETPLACE_CATALOG } from "../apps/desktop/src/PluginMarketplaceCatalog.js";
import { createScheduledAcpRelayGuard } from "../apps/desktop/src/ScheduledAcpRelay.js";
import { openDesktopMcp } from "../apps/desktop/src/ScheduledMcp.js";
import { getSessionMcpPoolStats } from "../apps/desktop/src/SessionMcpPool.js";
import { SessionWorkflowManager } from "../apps/desktop/src/SessionWorkflowState.js";
import { loadSkillContext } from "../apps/desktop/src/SkillContext.js";
import { buildAcpWorkbenchGuide, buildSurfaceGuide } from "../apps/desktop/src/WorkbenchGuidance.js";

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
const [{ createAcpHostWorkspaceToolHandler }, { buildMcpServersForSession }, { handleAcpPermissionRequest }] =
  await Promise.all([
    import("../apps/desktop/src/AcpHostWorkspaceTools.js"),
    import("../apps/desktop/src/MainAcpConfig.js"),
    import("../apps/desktop/src/MainAcpPrompts.js"),
  ]).finally(() => electronHook.deregister());

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const bundledPluginsDir = join(rootDir, "plugins");
const workspaceMcpTs = join(rootDir, "packages", "workspace-mcp", "src", "Server.ts");
const relayTs = join(rootDir, "packages", "workspace-mcp", "src", "Relay.ts");

async function createSamplePdf(targetPath: string, text = "Veloom ACP PDF Contract Alpha"): Promise<void> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([595, 842]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  page.drawText(text, { x: 60, y: 760, size: 16, font });
  const bytes = await doc.save();
  await writeFile(targetPath, bytes);
}

function createMinimalRuntime(opts: {
  dataDir: string;
  db: VeloomDatabase;
  configStore: ConfigStore;
  sessionWorkflows: SessionWorkflowManager;
  goalDriver: GoalDriver;
}): MainRuntime {
  return {
    dataDir: opts.dataDir,
    canvasRuntimeDir: join(opts.dataDir, "canvas"),
    draftsDir: join(opts.dataDir, "drafts"),
    workspaceMcpScript: workspaceMcpTs,
    db: opts.db,
    configStore: opts.configStore,
    sessionWorkflows: opts.sessionWorkflows,
    goalDriver: opts.goalDriver,
    liveSessions: new Map<string, LiveSessionEntry>(),
    activeTurns: new Map<string, AbortController>(),
    apiSessionApprovedPermissions: new Map<string, Set<string>>(),
    pendingPermissions: new Map(),
    pendingElicitations: new Map(),
    liveSessionRevision: 1,
    sessionRevisions: new Map<string, number>(),
    cachedPreferences: {
      locale: "zh-CN",
      notifications: { permissionNeededInBackground: false },
      projectReadOnlyMounts: {},
    },
    mainWindow: null,
  } as unknown as MainRuntime;
}

function createFakeEntry(params: {
  projectPath: string;
  providerId?: string;
  sessionId: string;
}): LiveSessionEntry {
  return {
    providerId: (params.providerId ?? "codex") as LiveSessionEntry["providerId"],
    providerLabel: "Codex",
    projectPath: params.projectPath,
    inTurn: true,
    activeEventSessionId: params.sessionId,
    approvedPermissionKeys: new Set<string>(),
    nativeCommands: new Set<string>(),
    currentBlocks: [],
    turnWrittenFiles: new Set<string>(),
    mediaWorkQueue: Promise.resolve(),
    configState: {
      providerId: "codex",
      models: [],
      thoughtLevels: [],
      modes: [],
      commands: [],
      currentModelId: "gpt-5",
      currentModeId: "default",
    },
    loomInjected: true,
    handoffInjected: false,
    customInstructionsInjected: false,
    mcpHeaderKey: "",
    launchFingerprint: "",
    effectiveLaunchSignature: "",
    lastStageKey: null,
    lastTurnUsage: null,
  } as unknown as LiveSessionEntry;
}

test("WorkbenchGuidance aligns veloom-chart prompt with charts plugin state and generates concise ACP routing", async (t) => {
  // 1. No skills -> empty guide
  assert.equal(buildSurfaceGuide([]), "");

  // 2. Surface enabled, charts NOT enabled -> MUST NOT emit dead veloom-chart reference
  const surfaceOnly = buildSurfaceGuide([{ name: "veloom-intelligent-ui" }]);
  assert.ok(surfaceOnly.includes("veloom-ui"));
  assert.ok(surfaceOnly.includes("veloom_read_skill"));
  assert.equal(surfaceOnly.includes("veloom-chart"), false);
  assert.equal(surfaceOnly.includes("veloom_chart_render"), false);

  // 3. Both surface and charts enabled -> includes calibrated veloom_chart_render + veloom-chart
  const both = buildSurfaceGuide([{ name: "veloom-intelligent-ui" }, { name: "veloom-charts" }]);
  assert.ok(both.includes("veloom_chart_render"));
  assert.ok(both.includes("veloom-chart"));
  assert.ok(both.includes("veloom-ui"));

  // 4. Charts enabled alone -> still provides chart guidance
  const chartsOnly = buildSurfaceGuide([{ name: "veloom-charts" }]);
  assert.ok(chartsOnly.includes("veloom_chart_render"));
  assert.ok(chartsOnly.includes("veloom-charts"));

  // 5. ACP workbench routing guide (interactive vs Loomi)
  const interactiveGuide = buildAcpWorkbenchGuide({
    projectName: "Demo",
    projectPath: "/tmp/demo",
    isLoomi: false,
    skills: [{ name: "veloom-intelligent-ui" }, { name: "veloom-charts" }],
  });
  assert.ok(interactiveGuide.includes("<veloom_workbench_guide>"));
  assert.ok(interactiveGuide.includes("待整理文件/"));
  assert.ok(interactiveGuide.includes("veloom_read_skill"));
  assert.ok(interactiveGuide.includes("veloom_read_pdf"));
  assert.ok(interactiveGuide.includes("veloom_edit_pdf"));
  assert.ok(interactiveGuide.includes("veloom_present_files"));
  assert.ok(interactiveGuide.includes("veloom_get_goal"));
  assert.ok(interactiveGuide.includes("veloom_update_goal"));
  assert.ok(interactiveGuide.includes("veloom_chart_render"));

  const loomiGuide = buildAcpWorkbenchGuide({
    projectName: "Loomi",
    projectPath: "/tmp/loomi",
    isLoomi: true,
    skills: [{ name: "veloom-intelligent-ui" }],
  });
  assert.equal(loomiGuide.includes("veloom_present_files"), false);
  assert.equal(loomiGuide.includes("veloom_update_goal"), false);
  assert.equal(loomiGuide.includes("veloom_edit_pdf"), true);
  assert.equal(loomiGuide.includes("veloom_chart_render"), false);
  assert.ok(loomiGuide.includes("veloom_get_canvas_selection"));
  assert.ok(loomiGuide.includes("veloom_loom_watch"));
  assert.ok(!loomiGuide.includes("veloom_ask_user"));
  const replay = buildAcpWorkbenchGuide({
    projectName: "Loomi",
    projectPath: "temp",
    isLoomi: true,
    managed: true,
    skills: [],
    replication: true,
  });
  for (const name of [
    "veloom_ask_user",
    "veloom_get_goal",
    "veloom_update_goal",
    "veloom_job_kill",
    "veloom_job_list",
    "veloom_run_python",
  ])
    assert.ok(replay.includes(name), name);
  for (const name of ["veloom_propose_edit", "veloom_propose_mindmap_edit", "veloom_get_canvas_selection"])
    assert.ok(!replay.includes(name), name);

  // 6. SkillContext with native + hasReadSkillTool instructs ACP to prefer veloom_read_skill
  const tmpRoot = await realpath(await mkdtemp(join(tmpdir(), "vl-skill-acp-")));
  t.after(() => moveToSystemTrash(tmpRoot).catch(() => {}));
  const store = new ConfigStore(tmpRoot, bundledPluginsDir);
  const ctx = await loadSkillContext(store, tmpRoot, "做个复利试算面板", {
    allowCommands: true,
    native: true,
    hasReadSkillTool: true,
  });
  assert.ok(ctx.prompt?.includes("veloom_read_skill"));
  assert.ok(ctx.prompt?.includes("veloom-intelligent-ui"));
});

test("BuiltinToolCatalog auto-activates on pure Chinese prompts, active canvas file, and sticks across session turns", () => {
  const allTools = [
    { name: "read_project_file", description: "read", inputSchema: { type: "object" } },
    { name: "veloom_generate_pptx", description: "pptx", inputSchema: { type: "object" } },
    { name: "veloom_edit_xlsx", description: "xlsx", inputSchema: { type: "object" } },
    { name: "veloom_read_pdf", description: "pdf", inputSchema: { type: "object" } },
    { name: "veloom_browser_navigate", description: "browser", inputSchema: { type: "object" } },
    { name: "veloom_subagent_launch", description: "subagent", inputSchema: { type: "object" } },
  ];

  // Pure Chinese prompts without file extensions
  assert.equal(detectAutoActivatedSuites({ text: "帮我做份汇报 PPT" }).has("office"), true);
  assert.equal(detectAutoActivatedSuites({ text: "改下表格里的汇总数据" }).has("office"), true);
  assert.equal(detectAutoActivatedSuites({ text: "把季度收入画成柱状图" }).has("office"), true);
  assert.equal(detectAutoActivatedSuites({ text: "审阅这份合同并加个水印" }).has("pdf"), true);
  assert.equal(detectAutoActivatedSuites({ text: "开网页查一下最新公告" }).has("browser"), true);
  assert.equal(detectAutoActivatedSuites({ text: "找子代理并行调研竞品" }).has("collab"), true);

  // Unrelated prompt stays deferred
  const generic = detectAutoActivatedSuites({ text: "解释一下快速排序的时间复杂度" });
  assert.equal(generic.size, 0);

  // Active open canvas file activates suite even on short generic follow-up
  assert.equal(
    detectAutoActivatedSuites({ text: "帮我调整一下", activeCanvasPath: "reports/q4.docx" }).has("office"),
    true
  );
  assert.equal(
    detectAutoActivatedSuites({ text: "帮我看看第3页", activeCanvasPath: "docs/agreement.pdf" }).has("pdf"),
    true
  );
  assert.equal(
    detectAutoActivatedSuites({ text: "改下标题", activeCanvasPath: "charts/rev.vchart" }).has("office"),
    true
  );

  // Cross-turn sticky session suite persistence
  const sessionSuites = new Set<BuiltinToolSuiteId>();
  const turn1 = createBuiltinToolCatalog(allTools, {
    text: "帮我做份汇报",
    persistedSuites: sessionSuites,
  });
  assert.equal(turn1.isDeferred("veloom_generate_pptx"), false);
  assert.equal(turn1.isDeferred("veloom_read_pdf"), true);
  assert.equal(sessionSuites.has("office"), true);

  // Turn 2 with generic follow-up keeps office active and persists manual veloom_load_tools activation
  const turn2 = createBuiltinToolCatalog(allTools, {
    text: "把第三页顺便优化一下",
    persistedSuites: sessionSuites,
  });
  assert.equal(turn2.isDeferred("veloom_generate_pptx"), false);
  assert.equal(turn2.isDeferred("veloom_read_pdf"), true);
  turn2.activateSuite("pdf");
  assert.equal(sessionSuites.has("pdf"), true);

  const turn3 = new BuiltinToolCatalog(allTools, undefined, sessionSuites);
  assert.equal(turn3.isDeferred("veloom_read_pdf"), false);
  assert.equal(turn3.isDeferred("veloom_browser_navigate"), true);
});

test("workspace-mcp exposes veloom_read_skill, veloom_read_pdf, veloom_edit_pdf, veloom_present_files and enforces Plan Mode + security guards", async (t) => {
  const tmpRoot = await realpath(await mkdtemp(join(tmpdir(), "vl-acp-host-tools-")));
  t.after(() => moveToSystemTrash(tmpRoot).catch(() => {}));
  const dataDir = join(tmpRoot, "data");
  const projectDir = join(tmpRoot, "project");
  const outsideDir = join(tmpRoot, "outside");
  await mkdir(dataDir, { recursive: true });
  await mkdir(projectDir, { recursive: true });
  await mkdir(outsideDir, { recursive: true });

  await createSamplePdf(join(projectDir, "contract.pdf"), "Veloom Agreement Clause 42");
  await writeFile(join(projectDir, ".env"), "SECRET_KEY=do-not-present\n", "utf8");
  await writeFile(join(outsideDir, "secret.txt"), "outside", "utf8");
  let hasEscapeSymlink = false;
  try {
    await symlink(join(outsideDir, "secret.txt"), join(projectDir, "escape.txt"));
    hasEscapeSymlink = true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (process.platform !== "win32" || (code !== "EPERM" && code !== "EACCES")) throw err;
  }

  const db = new VeloomDatabase(join(dataDir, "veloom.sqlite"));
  t.after(() => db.close());
  const project = db.upsertProject("ParityWorkspace", projectDir);
  const session = db.createSession(project.id, "codex", "ACP Parity Session");

  const configStore = new ConfigStore(dataDir, bundledPluginsDir);
  const presentedBatches: SessionDeliverableItem[][] = [];
  const workflowManager = new SessionWorkflowManager({
    getPlanMode: (sid) => db.getSessionPlanMode(sid),
    setPlanMode: (sid, enabled) => db.setSessionPlanMode(sid, enabled),
    isTurnActive: () => true,
    deliverLateAnswer: () => {},
    onWorkflowUpdated: (snap) => {
      if (snap.presentedFiles.length > 0) presentedBatches.push(snap.presentedFiles);
    },
  });
  const goalDriver = new GoalDriver({
    getPersistedGoal: (sid) => db.getSessionActiveGoal(sid),
    setPersistedGoal: (sid, goal) => db.setSessionActiveGoal(sid, goal),
    sessionExists: (sid) => Boolean(db.getSession(sid)),
  });

  const rt = createMinimalRuntime({
    dataDir,
    db,
    configStore,
    sessionWorkflows: workflowManager,
    goalDriver,
  });
  const entry = createFakeEntry({ projectPath: projectDir, sessionId: session.id });
  rt.liveSessions.set(session.id, entry);
  const turnAc = new AbortController();
  rt.activeTurns.set(session.id, turnAc);

  // Auto-resolve interactive permission prompts for PDF write in this test
  const origSet = rt.pendingPermissions.set.bind(rt.pendingPermissions);
  rt.pendingPermissions.set = (reqId, item) => {
    const res = origSet(reqId, item);
    queueMicrotask(() => {
      rt.pendingPermissions.delete(reqId);
      item.resolve("allow_once");
    });
    return res;
  };

  const authFile = join(dataDir, "auth.json");
  await writeFile(authFile, JSON.stringify({ turnId: "t1", paths: [], scopes: {} }), "utf8");

  const bridge = await openOfficeWriteApproval(
    async () => true,
    () => {},
    undefined,
    createAcpHostWorkspaceToolHandler({ rt, sessionId: session.id, project, entry })
  );
  t.after(() => bridge.close());

  const mcpServers = await buildMcpServersForSession(rt, project, undefined, bridge.endpoint, {
    authorizationFile: authFile,
  });
  const wsServer = mcpServers.find((s) => s.name === "veloom-workspace");
  assert.ok(wsServer && "command" in wsServer);
  const wsEnv = Object.fromEntries(wsServer.env.map((e) => [e.name, e.value]));
  assert.equal(
    wsEnv.VELOOM_HOST_TOOLS,
    "skill,pdf_read,pdf_edit,present_files,goal,python,jobs,skill_save,document_render,office_convert,git_inspect,audio_transcribe,workbench_focus,mail_calendar,todo,ask_user,plan_exit,project_glob,browser"
  );

  const client = new McpClient({ name: "acp-host-tools-test", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", workspaceMcpTs],
    env: { ...process.env, ...wsEnv } as Record<string, string>,
  });
  await client.connect(transport);
  t.after(() => client.close().catch(() => {}));

  const listed = await client.listTools();
  const names = new Set(listed.tools.map((tool) => tool.name));
  for (const expected of [...HOST_WORKSPACE_READ_TOOL_NAMES, ...HOST_WORKSPACE_WRITE_TOOL_NAMES]) {
    assert.ok(names.has(expected), `workspace-mcp must expose ${expected}`);
  }
  for (const loomiOnly of HOST_WORKSPACE_LOOMI_TOOL_NAMES) {
    assert.equal(names.has(loomiOnly), false, `non-Loomi workspace-mcp must not expose ${loomiOnly}`);
  }

  // No attachments were granted. Project-relative discovery must still work.
  for (const folder of ["A", "B"]) {
    await mkdir(join(projectDir, folder));
    await writeFile(join(projectDir, folder, "Report.xlsx"), "fixture");
  }
  await writeFile(join(projectDir, ".gitignore"), "Excluded.xlsx\n");
  await writeFile(join(projectDir, "Excluded.xlsx"), "ignored");
  const search = (args: Record<string, unknown>) =>
    client.callTool({ name: "glob_project_files", arguments: args });
  const matches = await search({ pattern: "*.xlsx" });
  const paths = (result: typeof matches): string[] =>
    JSON.parse((result.content as { text: string }[])[0].text)
      .files.map((file: { path: string }) => file.path)
      .sort();
  assert.deepEqual(paths(matches), ["A/Report.xlsx", "B/Report.xlsx"]);
  assert.deepEqual(paths(await search({ subdir: "A" })), ["A/Report.xlsx"]);
  assert.ok(!paths(await search({ includeHidden: true })).some((p) => p === ".env" || p === "escape.txt"));
  assert.equal((await search({ subdir: "../outside" })).isError, true);

  // 1. veloom_read_skill reads enabled skill cleanly without cross-dir path friction
  const skillRes = await client.callTool({
    name: "veloom_read_skill",
    arguments: { name: "veloom-intelligent-ui" },
  });
  assert.equal(Boolean(skillRes.isError), false, JSON.stringify(skillRes));
  const skillText = (skillRes.content as Array<{ text: string }>)[0]!.text;
  assert.ok(skillText.includes("veloom-ui"));

  // 2. veloom_read_pdf reads PDF text, pageCount, and revision
  const pdfReadRes = await client.callTool({
    name: "veloom_read_pdf",
    arguments: { path: "contract.pdf" },
  });
  assert.equal(Boolean(pdfReadRes.isError), false, JSON.stringify(pdfReadRes));
  const pdfReadData = JSON.parse((pdfReadRes.content as Array<{ text: string }>)[0]!.text) as {
    pageCount: number;
    revision: string;
    pages: Array<{ text: string }>;
  };
  assert.equal(pdfReadData.pageCount, 1);
  assert.ok(pdfReadData.revision.length >= 32);
  assert.ok(pdfReadData.pages[0]!.text.includes("Clause 42"));

  // 2b. veloom_read_pdf rejects traversal path BEFORE requesting user permission
  let traversalPrompted = false;
  const prevSet = rt.pendingPermissions.set;
  rt.pendingPermissions.set = (reqId, item) => {
    traversalPrompted = true;
    return prevSet(reqId, item);
  };
  const pdfTraversalRes = await client.callTool({
    name: "veloom_read_pdf",
    arguments: { path: "../../etc/passwd" },
  });
  rt.pendingPermissions.set = prevSet;
  assert.equal(Boolean(pdfTraversalRes.isError), true);
  assert.equal(traversalPrompted, false, "unauthorized traversal path must fail before prompting user");

  // 3. veloom_edit_pdf creates watermarked sibling PDF and records turnWrittenFiles
  const pdfEditRes = await client.callTool({
    name: "veloom_edit_pdf",
    arguments: {
      action: "watermark_header_footer",
      path: "contract.pdf",
      watermark: "CONFIDENTIAL",
    },
  });
  assert.equal(Boolean(pdfEditRes.isError), false, JSON.stringify(pdfEditRes));
  const watermarkedPath = join(projectDir, "contract_watermarked.pdf");
  const watermarkedBuf = await readFile(watermarkedPath);
  assert.ok(watermarkedBuf.byteLength > 100);
  assert.ok(entry.turnWrittenFiles.has("contract_watermarked.pdf"));

  // 4. veloom_present_files presents deliverable card and blocks protected/symlink files
  const presentRes = await client.callTool({
    name: "veloom_present_files",
    arguments: {
      files: [{ path: "contract_watermarked.pdf", description: "加盖水印后的合同" }],
    },
  });
  assert.equal(Boolean(presentRes.isError), false, JSON.stringify(presentRes));
  assert.ok(
    presentedBatches.some((batch) => batch.some((item) => item.relativePath === "contract_watermarked.pdf"))
  );

  const envPresent = await client.callTool({
    name: "veloom_present_files",
    arguments: { files: [{ path: ".env" }] },
  });
  assert.equal(Boolean(envPresent.isError), true);

  if (hasEscapeSymlink) {
    const symlinkPresent = await client.callTool({
      name: "veloom_present_files",
      arguments: { files: [{ path: "escape.txt" }] },
    });
    assert.equal(Boolean(symlinkPresent.isError), true);
  }

  // 5. Plan Mode: allows read tools (skill, pdf read, goal read), blocks mutations (edit_pdf, present_files)
  db.setSessionPlanMode(session.id, true);
  const planSkill = await client.callTool({
    name: "veloom_read_skill",
    arguments: { name: "veloom-intelligent-ui" },
  });
  assert.equal(Boolean(planSkill.isError), false);
  const planEditPdf = await client.callTool({
    name: "veloom_edit_pdf",
    arguments: { action: "watermark_header_footer", path: "contract.pdf", watermark: "NO" },
  });
  assert.equal(Boolean(planEditPdf.isError), true);
  const planPresent = await client.callTool({
    name: "veloom_present_files",
    arguments: { files: [{ path: "contract_watermarked.pdf" }] },
  });
  assert.equal(Boolean(planPresent.isError), true);

  // Verify ACP permission layer also enforces Plan Mode allowlist (read-safe vs write-blocked)
  const officeGuard = createScheduledAcpRelayGuard("antigravity");
  officeGuard.bind("acp-sess-1", "veloom-workspace", [...OFFICE_TOOL_NAMES, ...HOST_WORKSPACE_TOOL_NAMES]);
  const mcpTracker = createAcpMcpApprovalTracker();
  const makePermReq = (tool: string): acp.RequestPermissionRequest => ({
    sessionId: "acp-sess-1",
    toolCall: {
      toolCallId: `tc-${tool}`,
      kind: "execute",
      title: `mcp__veloom-workspace__${tool}`,
      rawInput: { ServerName: "veloom-workspace", ToolName: tool },
    },
    options: [
      { optionId: "allow_once", kind: "allow_once", name: "Allow" },
      { optionId: "reject_once", kind: "reject_once", name: "Deny" },
    ],
  });
  const permCtx = {
    rt,
    sessionId: session.id,
    providerId: "antigravity",
    projectPath: projectDir,
    foreground: false,
    entry,
    getClientSessionId: () => "acp-sess-1",
    officeGuard,
    mcpTracker,
  };
  const allowReadSkill = await handleAcpPermissionRequest(permCtx, makePermReq("veloom_read_skill"));
  assert.equal(allowReadSkill.outcome.outcome, "selected");
  const allowGetGoal = await handleAcpPermissionRequest(permCtx, makePermReq("veloom_get_goal"));
  assert.equal(allowGetGoal.outcome.outcome, "selected");
  const blockEditPdf = await handleAcpPermissionRequest(permCtx, makePermReq("veloom_edit_pdf"));
  assert.equal(blockEditPdf.outcome.outcome, "cancelled");
  const blockUpdateGoal = await handleAcpPermissionRequest(permCtx, makePermReq("veloom_update_goal"));
  assert.equal(blockUpdateGoal.outcome.outcome, "cancelled");

  // 6. Mindmap branch restriction: still allows veloom_read_skill, blocks PDF & present_files
  db.setSessionPlanMode(session.id, false);
  const restrictedScope = new Map([["map.vmap", { revision: "r1", allowedNodeIds: ["node-1"] }]]);
  entry.activeDocumentScopes = restrictedScope;
  await writeFile(
    authFile,
    JSON.stringify({
      turnId: "t2",
      paths: [],
      scopes: { "map.vmap": { revision: "r1", allowedNodeIds: ["node-1"] } },
    }),
    "utf8"
  );
  const skillInBranch = await client.callTool({
    name: "veloom_read_skill",
    arguments: { name: "veloom-intelligent-ui" },
  });
  assert.equal(Boolean(skillInBranch.isError), false);
  const pdfInBranch = await client.callTool({
    name: "veloom_read_pdf",
    arguments: { path: "contract.pdf" },
  });
  assert.equal(Boolean(pdfInBranch.isError), true);
});

test("ACP /goal continuous loop: veloom_get_goal & veloom_update_goal enforce session binding, CAS expectedRevision, block floor, and Loomi/scheduled isolation", async (t) => {
  const tmpRoot = await realpath(await mkdtemp(join(tmpdir(), "vl-acp-goal-loop-")));
  t.after(() => moveToSystemTrash(tmpRoot).catch(() => {}));
  const dataDir = join(tmpRoot, "data");
  const projectDir = join(tmpRoot, "project");
  await mkdir(dataDir, { recursive: true });
  await mkdir(projectDir, { recursive: true });

  const db = new VeloomDatabase(join(dataDir, "veloom.sqlite"));
  t.after(() => db.close());
  const project = db.upsertProject("GoalWorkspace", projectDir);
  const sessionA = db.createSession(project.id, "codex", "Goal Session A");
  const sessionB = db.createSession(project.id, "codex", "Goal Session B");

  const configStore = new ConfigStore(dataDir, bundledPluginsDir);
  const workflowManager = new SessionWorkflowManager({
    getPlanMode: (sid) => db.getSessionPlanMode(sid),
    setPlanMode: (sid, enabled) => db.setSessionPlanMode(sid, enabled),
    isTurnActive: () => true,
    deliverLateAnswer: () => {},
  });
  const goalDriver = new GoalDriver({
    getPersistedGoal: (sid) => db.getSessionActiveGoal(sid),
    setPersistedGoal: (sid, goal) => db.setSessionActiveGoal(sid, goal),
    sessionExists: (sid) => Boolean(db.getSession(sid)),
  });

  // Arm distinct goals on sessionA and sessionB
  const createdA = goalDriver.createGoal(sessionA.id, "Verify ACP goal loop A", 5);
  const createdB = goalDriver.createGoal(sessionB.id, "Untouched Goal B", 5);
  assert.equal(createdA.ok, true);
  assert.equal(createdB.ok, true);

  const rt = createMinimalRuntime({
    dataDir,
    db,
    configStore,
    sessionWorkflows: workflowManager,
    goalDriver,
  });
  const entryA = createFakeEntry({ projectPath: projectDir, sessionId: sessionA.id });
  rt.liveSessions.set(sessionA.id, entryA);
  rt.activeTurns.set(sessionA.id, new AbortController());

  const authFile = join(dataDir, "auth-goal.json");
  await writeFile(authFile, JSON.stringify({ turnId: "g1", paths: [], scopes: {} }), "utf8");

  const bridge = await openOfficeWriteApproval(
    async () => true,
    () => {},
    undefined,
    createAcpHostWorkspaceToolHandler({ rt, sessionId: sessionA.id, project, entry: entryA })
  );
  t.after(() => bridge.close());

  const wsServers = await buildMcpServersForSession(rt, project, undefined, bridge.endpoint, {
    authorizationFile: authFile,
  });
  const wsServer = wsServers.find((s) => s.name === "veloom-workspace");
  assert.ok(wsServer && "command" in wsServer);
  const wsEnv = Object.fromEntries(wsServer.env.map((e) => [e.name, e.value]));

  const client = new McpClient({ name: "acp-goal-test", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", workspaceMcpTs],
    env: { ...process.env, ...wsEnv } as Record<string, string>,
  });
  await client.connect(transport);
  t.after(() => client.close().catch(() => {}));

  // 1. veloom_get_goal returns ONLY sessionA's goal
  const getRes = await client.callTool({ name: "veloom_get_goal", arguments: {} });
  assert.equal(Boolean(getRes.isError), false, JSON.stringify(getRes));
  const getBody = JSON.parse((getRes.content as Array<{ text: string }>)[0]!.text) as {
    ok: boolean;
    goal: { objective: string; revision: number; status: string };
  };
  assert.equal(getBody.ok, true);
  assert.equal(getBody.goal.objective, "Verify ACP goal loop A");
  assert.equal(getBody.goal.revision, 1);

  // 2. CAS expectedRevision mismatch is rejected cleanly
  const staleRes = await client.callTool({
    name: "veloom_update_goal",
    arguments: { expectedRevision: 99, progressSummary: "Should fail CAS" },
  });
  assert.equal(Boolean(staleRes.isError), true);
  assert.equal(goalDriver.getGoal(sessionA.id)?.revision, 1);

  // 3. Valid expectedRevision updates sessionA and leaves sessionB untouched
  const update1 = await client.callTool({
    name: "veloom_update_goal",
    arguments: { expectedRevision: 1, progressSummary: "Round 1 completed" },
  });
  assert.equal(Boolean(update1.isError), false, JSON.stringify(update1));
  const goalAfter1 = goalDriver.getGoal(sessionA.id);
  assert.equal(goalAfter1?.revision, 2);
  assert.equal(goalAfter1?.lastProgressSummary, "Round 1 completed");
  assert.equal(goalDriver.getGoal(sessionB.id)?.revision, 1);
  assert.equal(goalDriver.getGoal(sessionB.id)?.objective, "Untouched Goal B");

  // 4. First blocked check honors GoalTools enforceBlockFloor (defers block instead of immediate pause)
  const block1 = await client.callTool({
    name: "veloom_update_goal",
    arguments: { expectedRevision: 2, status: "blocked", blockedReason: "First check" },
  });
  assert.equal(Boolean(block1.isError), false, JSON.stringify(block1));
  const block1Body = JSON.parse((block1.content as Array<{ text: string }>)[0]!.text) as {
    ok: boolean;
    blockDeferred?: boolean;
    goal: { status: string; revision: number };
  };
  assert.equal(block1Body.blockDeferred, true);
  assert.equal(block1Body.goal.status, "active");
  assert.equal(block1Body.goal.revision, 3);

  // 5. Plan Mode allows veloom_get_goal and blocks veloom_update_goal
  db.setSessionPlanMode(sessionA.id, true);
  const planGet = await client.callTool({ name: "veloom_get_goal", arguments: {} });
  assert.equal(Boolean(planGet.isError), false);
  const planUpdate = await client.callTool({
    name: "veloom_update_goal",
    arguments: { expectedRevision: 3, status: "complete" },
  });
  assert.equal(Boolean(planUpdate.isError), true);
  db.setSessionPlanMode(sessionA.id, false);

  // 6. Complete goal cleanly via expectedRevision=3
  const completeRes = await client.callTool({
    name: "veloom_update_goal",
    arguments: {
      expectedRevision: 3,
      status: "complete",
      progressSummary: "All verification checks green",
    },
  });
  assert.equal(Boolean(completeRes.isError), false, JSON.stringify(completeRes));
  const finalGoal = goalDriver.getGoal(sessionA.id);
  assert.equal(finalGoal?.status, "complete");
  assert.equal(finalGoal?.activation, "disarmed");
  assert.equal(finalGoal?.revision, 4);

  // 7. Scheduled tasks and Loomi sessions MUST NOT expose goal tools
  const nowIso = new Date().toISOString();
  const fakeTask: ScheduledTaskRecord = {
    id: "task-goal-isolation",
    name: "Scheduled Audit",
    projectId: project.id,
    cron: "0 9 * * *",
    providerId: "codex",
    modelId: null,
    thoughtLevel: null,
    prompt: "Check repo",
    mindmapPath: null,
    docPaths: [],
    enabled: true,
    permissions: {
      nativeAgent: true,
      projectWrites: true,
      loomWrites: false,
      commands: false,
      externalMcp: false,
      webSearch: false,
    },
    externalPaths: [],
    loom: null,
    dingtalk: null,
    scheduleSince: nowIso,
    lastScheduledAt: null,
    collectionCursor: null,
    collectionPendingUntil: null,
    lastRunAt: null,
    lastRunStatus: null,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  const taskServers = await buildMcpServersForSession(rt, project, fakeTask, bridge.endpoint);
  const taskWs = taskServers[0];
  assert.ok(taskWs && "env" in taskWs);
  const taskEnv = Object.fromEntries(taskWs.env.map((e) => [e.name, e.value]));
  assert.equal(taskEnv.VELOOM_HOST_TOOLS, "");

  const loomiServers = await buildMcpServersForSession(
    rt,
    { id: "loomi:work", name: "Loomi", path: projectDir },
    undefined,
    bridge.endpoint
  );
  const loomiWs = loomiServers.find((s) => s.name === "veloom-workspace");
  assert.ok(loomiWs && "env" in loomiWs);
  const loomiEnv = Object.fromEntries(loomiWs.env.map((e) => [e.name, e.value]));
  assert.equal(loomiEnv.VELOOM_HOST_TOOLS, "skill,pdf_read");
  assert.equal(loomiEnv.VELOOM_HOST_TOOLS.includes("goal"), false);

  // Defense-in-depth: host handler also rejects veloom_get_goal / veloom_update_goal on Loomi session
  const loomiEntry = createFakeEntry({ projectPath: projectDir, sessionId: "loomi:work" });
  rt.liveSessions.set("loomi:work", loomiEntry);
  rt.activeTurns.set("loomi:work", new AbortController());
  const loomiHandler = createAcpHostWorkspaceToolHandler({
    rt,
    sessionId: "loomi:work",
    project: { id: "loomi:work", name: "Loomi", path: projectDir },
    entry: loomiEntry,
  });
  const loomiGoalRes = await loomiHandler("veloom_get_goal", {}, new AbortController().signal);
  assert.equal(loomiGoalRes.isError, true);
});

test("Interactive openDesktopMcp lazily exposes sessionScopedLazy charts plugin at 0ms without eager spawn and cleans up on close", async (t) => {
  const tmpRoot = await realpath(await mkdtemp(join(tmpdir(), "vl-acp-lazy-mcp-")));
  t.after(() => moveToSystemTrash(tmpRoot).catch(() => {}));
  const configDir = join(tmpRoot, "config");
  const projectDir = join(tmpRoot, "project");
  await mkdir(configDir, { recursive: true });
  await mkdir(projectDir, { recursive: true });
  await writeFile(join(projectDir, "sales.csv"), "q,rev\nQ1,120\nQ2,185\n", "utf8");

  const store = new ConfigStore(configDir, bundledPluginsDir);
  const chartMarket = ALL_CURATED_MARKETPLACE_CATALOG.find((x) => x.id === VELOOM_CHARTS_MARKETPLACE_ITEM_ID);
  assert.ok(chartMarket && chartMarket.installSpec.kind === "repo_plugin");
  await store.installRepoPlugin(
    chartMarket.installSpec,
    async () => new Response("offline", { status: 503 })
  );

  const servers = (await store.listMcpServersWithAuth("codex")).filter((s) => s.enabled);
  assert.ok(servers.some((s) => s.sessionScopedLazy && s.lazyToolDefs?.length));

  const beforeStats = getSessionMcpPoolStats();
  const ac = new AbortController();
  const written: string[] = [];
  const relay = await openDesktopMcp(
    servers,
    relayTs,
    ac.signal,
    { scheduled: false, currentTurn: () => ({ signal: ac.signal, authorize: async () => true }) },
    undefined,
    {
      root: projectDir,
      writable: true,
      dataDir: configDir,
      protectedFilePatterns: DEFAULT_PERMISSION_POLICY.protectedFilePatterns,
      onWrite: (p) => written.push(p),
    },
    { sessionKey: "acp-lazy-test-session", dataDir: configDir }
  );
  t.after(async () => {
    ac.abort();
    await relay.close().catch(() => {});
  });

  // Immediately after openDesktopMcp: tools exposed in 0ms, ZERO lazy bridge spawned yet!
  const afterOpenStats = getSessionMcpPoolStats();
  assert.equal(
    afterOpenStats.connected,
    beforeStats.connected,
    "sessionScopedLazy server must NOT spawn eagerly at ACP startup"
  );

  const client = new McpClient({ name: "acp-lazy-client", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: relay.definition.command,
    args: ["--import", "tsx", ...relay.definition.args],
    env: Object.fromEntries(relay.definition.env.map((e) => [e.name, e.value])),
  });
  await client.connect(transport);
  t.after(() => client.close().catch(() => {}));

  const listed = await client.listTools();
  const catalogTool = listed.tools.find((tool) => tool.name.endsWith("veloom_chart_catalog"));
  const renderTool = listed.tools.find((tool) => tool.name.endsWith("veloom_chart_render"));
  assert.ok(catalogTool && renderTool);
  assert.equal(catalogTool.annotations?.readOnlyHint, true);

  // Still not spawned after listTools
  assert.equal(getSessionMcpPoolStats().connected, beforeStats.connected);

  // First call lazily spawns charts MCP, reads workspace CSV, and writes .vchart
  const renderRes = await client.callTool({
    name: renderTool.name,
    arguments: {
      title: "ACP 懒加载图表测试",
      sourceFile: "sales.csv",
      saveAs: "charts/lazy.vchart",
      definition: { type: "column", xField: "q", yFields: [{ field: "rev" }] },
    },
  });
  assert.equal(Boolean(renderRes.isError), false, JSON.stringify(renderRes));
  assert.ok(written.includes(join(projectDir, "charts", "lazy.vchart")));
  assert.ok(getSessionMcpPoolStats().connected > beforeStats.connected);

  // Closing the relay disposes the pooled lazy bridge cleanly
  await client.close();
  await relay.close();
  assert.equal(getSessionMcpPoolStats().connected, beforeStats.connected);
});
