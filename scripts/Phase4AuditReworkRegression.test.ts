import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ApiProviderProfile, SessionRecord } from "@veloom/shared/Types.js";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import { GoalDriver } from "../apps/desktop/src/GoalDriver.js";
import { applyGoalSlashCommand } from "../apps/desktop/src/GoalDriverHelpers.js";
import { JobRegistry } from "../apps/desktop/src/JobRegistry.js";
import { McpToolLoader, type OfferedMcpToolEntry } from "../apps/desktop/src/McpToolLoader.js";
import type { MainRuntime } from "../apps/desktop/src/MainRuntime.js";
import { buildSessionTrajectory } from "../apps/desktop/src/SessionTrajectory.js";
import { SidechatService } from "../apps/desktop/src/SidechatService.js";
import { SubagentService } from "../apps/desktop/src/SubagentService.js";
import { buildApiWorkspaceToolset } from "../apps/desktop/src/WorkspaceTools.js";

const electronStubUrl =
  "data:text/javascript," +
  encodeURIComponent(
    "export const net={},app={getPath:()=>'/tmp'},BrowserWindow={},Menu={},Tray={},ipcMain={},shell={},dialog={},globalShortcut={},nativeTheme={},session={},safeStorage={},screen={},nativeImage={},protocol={},Notification={isSupported:()=>false};"
  );
const electronHook = registerHooks({
  resolve(specifier, context, next) {
    return specifier === "electron" ? { shortCircuit: true, url: electronStubUrl } : next(specifier, context);
  },
});
const [
  { requestDirectPermission },
  { openDirectWorkspace },
  { runDesktopAcpSidechatPrompt },
  { runDesktopAcpSubagent },
] = await Promise.all([
  import("../apps/desktop/src/DirectPermission.js"),
  import("../apps/desktop/src/SharedTurn.js"),
  import("../apps/desktop/src/SidechatAcpRunner.js"),
  import("../apps/desktop/src/SubagentAcpRunner.js"),
]).finally(() => electronHook.deregister());

test("BE-P0-1: McpToolLoader.reconcile scoped to targetSessionId and skipPrune never wipes other sessions", () => {
  const sharedStore = new Map<string, Map<string, Set<string>>>();
  const makeEntry = (serverId: string, rawName: string): OfferedMcpToolEntry => ({
    serverId,
    serverName: serverId,
    rawName,
    exposedName: `mcp__${serverId}__${rawName}`,
    definition: {
      name: `mcp__${serverId}__${rawName}`,
      kind: "read",
      description: `Tool ${rawName}`,
      inputSchema: { type: "object" },
    },
  });

  const entries = [makeEntry("srv-a", "search-issues"), makeEntry("srv-a", "get-pr")];
  const loaderA = new McpToolLoader({ threshold: 1, sessionStore: sharedStore });
  loaderA.reconcile(entries, { sessionId: "sess-A" });
  const loadRes = loaderA.loadTools("sess-A", "srv-a", ["search-issues"]);
  assert.equal(loadRes.ok, true);
  assert.deepEqual(loaderA.getLoadedToolNames("sess-A"), ["search-issues"]);

  // Session B reconciles with empty tools (e.g. subagent or different scope) -> must NOT wipe Session A!
  const loaderB = new McpToolLoader({ threshold: 1, sessionStore: sharedStore });
  loaderB.reconcile([], { sessionId: "sess-B" });
  assert.deepEqual(loaderA.getLoadedToolNames("sess-A"), ["search-issues"]);

  // Session A runs read-only/skipMcp turn -> skipPrune preserves Session A's loaded tools!
  const loaderSkip = new McpToolLoader({ threshold: 1, sessionStore: sharedStore });
  loaderSkip.reconcile([], { sessionId: "sess-A", skipPrune: true });
  assert.deepEqual(loaderA.getLoadedToolNames("sess-A"), ["search-issues"]);

  // Session A refreshes with srv-a missing "search-issues" -> prunes only Session A!
  loaderA.reconcile([makeEntry("srv-a", "get-pr")], { sessionId: "sess-A" });
  assert.deepEqual(loaderA.getLoadedToolNames("sess-A"), []);
});

test("BE-P0-2: SidechatAcpRunner and SubagentAcpRunner reject blocked Claude model IDs up front", async () => {
  const fakeRt = {} as unknown as MainRuntime;
  const ac = new AbortController();

  await assert.rejects(
    () =>
      runDesktopAcpSidechatPrompt(fakeRt, {
        providerId: "codex",
        modelId: "claude-3-5-sonnet",
        projectPath: process.cwd(),
        systemPrompt: "sys",
        promptText: "hi",
        signal: ac.signal,
        onTextDelta: () => {},
        onThoughtDelta: () => {},
      }),
    /Claude|Anthropic/i
  );

  await assert.rejects(
    () =>
      runDesktopAcpSubagent(fakeRt, {
        agentId: "sub_1",
        name: "worker",
        role: "worker",
        parentSessionId: "sess-1",
        rootSessionId: "sess-1",
        providerId: "codex",
        modelId: "anthropic/claude-3.7-sonnet",
        projectRoot: process.cwd(),
        systemPrompt: "sys",
        promptText: "hi",
        signal: ac.signal,
      }),
    /Claude|Anthropic/i
  );
});

test("BE-P0-3: openDirectWorkspace classifies loomi:* sessionId on real user project UUID as Loomi turn", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "veloom-be-p0-3-")));
  const projectDir = join(root, "user-project");
  mkdirSync(projectDir, { recursive: true });
  const db = new VeloomDatabase(join(root, "test.sqlite"));
  try {
    const fakeRt = {
      db,
      dataDir: root,
      canvasRuntimeDir: join(root, "canvas"),
      draftsDir: join(root, "drafts"),
      liveSessionRevision: 1,
      sessionRevisions: new Map<string, number>(),
      extensionConnections: new AbortController(),
      cachedPreferences: { runtimeEnv: {}, networkProxy: { enabled: false }, agent: {} },
      activeTurns: new Map(),
      turnInboxes: new Map(),
      mcpLoadedTools: new Map(),
      sessionWorkflows: { getPlanMode: () => false },
      jobRegistry: {},
      subagents: { isSubagentSessionId: () => false },
      teamBoard: {},
      goalDriver: { getGoal: () => null },
      configStore: {
        listSkills: async () => [],
        listPlugins: async () => [],
        listMcpServersWithAuth: async () => [],
        getPermissionPolicy: async () => ({
          autoApproveProjectReads: true,
          autoApproveProjectWrites: false,
          requireConfirmForShell: true,
          shellAllowPatterns: [],
          protectedFilePatterns: [],
          trustedExternalReadDirs: [],
          rememberSessionApprovals: false,
        }),
      },
    } as unknown as MainRuntime;

    const { toolset, systemParts } = await openDirectWorkspace({
      rt: fakeRt,
      sessionId: "loomi:transient-turn-1",
      providerId: "api:test",
      reviewConnection: {
        profile: {
          id: "test",
          name: "Test",
          protocol: "openai-compatible",
          baseUrl: "https://example.test/v1",
          apiKey: "k",
          enabled: true,
          defaultModel: "gpt-4.1",
          models: ["gpt-4.1"],
        },
        fetchImpl: fetch,
        onUsage: () => {},
      },
      modelId: "gpt-4.1",
      project: { id: "real-project-uuid-123", name: "Real Project", path: projectDir },
      trimmed: "Summarize files",
      signal: new AbortController().signal,
      sessionAuthorizedPaths: new Set(),
      documentScopes: new Map(),
      turnWrittenFiles: [],
    });
    try {
      const names = new Set(toolset.tools.map((t) => t.name));
      assert.equal(names.has("veloom_ask_user"), false);
      assert.equal(names.has("veloom_subagent"), false);
      assert.equal(names.has("veloom_create_goal"), false);
      assert.equal(names.has("veloom_job_list"), false);
      assert.equal(names.has("veloom_team_task_list"), false);
      assert.equal(
        systemParts.some((p) => p.includes("veloom_ask_user")),
        false
      );
    } finally {
      await toolset.dispose();
    }
  } finally {
    db.close();
    await moveToSystemTrash(root).catch(() => {});
  }
});

test("BE-P1-6: requestDirectPermission lifecycleSignal stays valid across parent turn changes and aborts on subagent cancel", async () => {
  const parentTurn1 = new AbortController();
  const pendingPermissions = new Map<
    string,
    { sessionId: string; resolve: (optionId: string | null) => void }
  >();
  const fakeRt = {
    activeTurns: new Map([["sess-root", parentTurn1]]),
    liveSessionRevision: 1,
    sessionRevisions: new Map([["sess-root", 1]]),
    apiSessionApprovedPermissions: new Map(),
    pendingPermissions,
    cachedPreferences: { notifications: { permissionNeededInBackground: false } },
    mainWindow: null,
    db: { getSession: () => null },
    configStore: {
      getPermissionPolicy: async () => ({
        autoApproveProjectReads: false,
        autoApproveProjectWrites: false,
        requireConfirmForShell: true,
        shellAllowPatterns: [],
        protectedFilePatterns: [],
        trustedExternalReadDirs: [],
        rememberSessionApprovals: false,
      }),
    },
  } as unknown as MainRuntime;

  const subagentAc = new AbortController();
  const permPromise = requestDirectPermission(
    fakeRt,
    "sess-root",
    { kind: "edit", title: "Write file", summary: "Edit a.ts", permKey: "edit::a.ts" },
    undefined,
    "sess-root",
    { lifecycleSignal: subagentAc.signal }
  );

  await new Promise((r) => setTimeout(r, 10));
  assert.equal(pendingPermissions.size, 1);
  // Parent turn finishes and even starts a new turn while subagent waits for approval!
  fakeRt.activeTurns.delete("sess-root");
  fakeRt.activeTurns.set("sess-root", new AbortController());
  const [, pending] = [...pendingPermissions.entries()][0]!;
  pendingPermissions.clear();
  pending.resolve("allow_once");

  assert.equal(await permPromise, true, "Subagent approval bound to lifecycleSignal must succeed");

  // Aborting subagent's own lifecycleSignal cancels pending approval cleanly
  const subagentAc2 = new AbortController();
  const permPromise2 = requestDirectPermission(
    fakeRt,
    "sess-root",
    { kind: "edit", title: "Write b", summary: "Edit b.ts", permKey: "edit::b.ts" },
    undefined,
    "sess-root",
    { lifecycleSignal: subagentAc2.signal }
  );
  await new Promise((r) => setTimeout(r, 10));
  subagentAc2.abort(new Error("Subagent interrupted"));
  assert.equal(await permPromise2, false);
});

test("BE-P1-8: WorkspaceTools.executeTool propagates toolSignal abort cleanly", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "veloom-be-p1-8-")));
  try {
    const toolset = await buildApiWorkspaceToolset({
      projectRoot: root,
      projectName: "TimeoutProj",
      draftsDir: join(root, "drafts"),
      listMcpServers: async () => [],
      authorize: async () => true,
      onDraft: async () => {},
      onWrite: () => {},
      signal: new AbortController().signal,
    });
    try {
      const toolAc = new AbortController();
      toolAc.abort(new Error("TOOL_TIMEOUT"));
      await assert.rejects(
        () => toolset.executeTool("list_project_files", {}, toolAc.signal),
        /TOOL_TIMEOUT/
      );
    } finally {
      await toolset.dispose();
    }
  } finally {
    await moveToSystemTrash(root).catch(() => {});
  }
});

test("BE-P1-9: GoalDriver unifies /goal roundCount semantics and disarms goal on turn error", () => {
  const persisted = new Map<string, Record<string, unknown> | null>();
  const driver = new GoalDriver({
    getPersistedGoal: (sid) => persisted.get(sid) ?? null,
    setPersistedGoal: (sid, goal) => persisted.set(sid, goal),
    sessionExists: () => true,
  });

  const slashCtx = {
    sessionExists: () => true,
    getGoal: (sid: string) => driver.getGoal(sid),
    createGoal: (sid: string, obj: string, opts?: { initialRoundCount?: number }) =>
      driver.createGoal(sid, obj, 3, opts),
    pauseGoal: (sid: string) => driver.pauseGoal(sid),
    resumeGoal: (sid: string, opts?: { advanceRound?: boolean }) => driver.resumeGoal(sid, opts),
    clearGoal: (sid: string) => driver.clearGoal(sid),
    emitNotice: () => {},
  };

  // /goal <obj> starts at roundCount = 1 so maxRounds=3 runs 3 total rounds (not 4)
  const created = applyGoalSlashCommand(slashCtx, "s1", "/goal Ship release", false);
  assert.equal(created.handled, false);
  assert.equal(driver.getGoal("s1")?.roundCount, 1);

  // /goal pause -> /goal resume advances roundCount from 1 to 2 consistently with IPC resumeGoal
  applyGoalSlashCommand(slashCtx, "s1", "/goal pause", false);
  const resumed = applyGoalSlashCommand(slashCtx, "s1", "/goal resume", false);
  assert.equal(resumed.handled, false);
  assert.equal(driver.getGoal("s1")?.roundCount, 2);
  assert.match(resumed.text, /round="2"/);

  // Turn error disarms goal instead of leaving zombie active/armed state
  assert.equal(driver.hasArmedGoal("s1"), true);
  assert.equal(driver.onTurnSettled("s1", "error"), false);
  assert.equal(driver.hasArmedGoal("s1"), false);
  assert.equal(driver.getGoal("s1")?.activation, "disarmed");
});

test("BE-P1-11: SidechatService matches ready ACP parent provider before falling back to Direct API profiles", async () => {
  const apiProfile: ApiProviderProfile = {
    id: "p1",
    name: "Fallback API",
    protocol: "openai-compatible",
    baseUrl: "https://api.example.test/v1",
    apiKey: "sk-test",
    enabled: true,
    defaultModel: "gpt-4.1",
    models: ["gpt-4.1"],
  };
  const acpSess: SessionRecord = {
    id: "sess-acp",
    projectId: "proj-1",
    title: "ACP Session",
    providerId: "codex",
    modelId: "gpt-5",
    thoughtLevel: null,
    modeId: null,
    acpSessionId: null,
    groupId: null,
    pinned: false,
    archived: false,
    sortOrder: 0,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  let acpReady = true;
  let acpCalls = 0;
  let directCalls = 0;
  const service = new SidechatService({
    getSession: (id) => (id === "sess-acp" ? acpSess : null),
    getProjectPath: () => "/tmp/proj",
    listMessages: () => [],
    listApiProfiles: async () => [apiProfile],
    getDefaultProviderId: () => "api:p1",
    isAcpProviderReady: async () => acpReady,
    runAcpPrompt: async ({ onTextDelta }) => {
      acpCalls += 1;
      onTextDelta("from-acp");
      return { stopReason: "end_turn" };
    },
    runDirectPrompt: async ({ onTextDelta }) => {
      directCalls += 1;
      onTextDelta("from-direct");
      return { stopReason: "end_turn" };
    },
  });

  // When ACP parent provider is ready, Sidechat routes to ACP even though Direct API profile is enabled!
  const res1 = await service.createSidechat({ parentSessionId: "sess-acp", initialPrompt: "Hello" });
  assert.equal(res1.ok, true);
  assert.equal(acpCalls, 1);
  assert.equal(directCalls, 0);

  // R1-P0-02: When ACP parent provider is NOT ready, Sidechat fails closed instead of silently leaking to Direct API!
  acpReady = false;
  const res2 = await service.createSidechat({ parentSessionId: "sess-acp", initialPrompt: "Hello 2" });
  assert.equal(res2.ok, false);
  assert.equal(directCalls, 0);
});

test("BE-P2-2 / BE-P2-3 / BE-P2-4: JobRegistry lossless non-duplicate spill, SessionTrajectory pre-compaction & @session formatting, and SubagentService default/ACP allowlist", async () => {
  // 1. BE-P2-2: JobRegistry threshold-crossing chunk is written exactly once to spill file
  const spillDir = mkdtempSync(join(tmpdir(), "veloom-be-p2-2-"));
  try {
    const registry = new JobRegistry({ spillDir, liveRingCapBytes: 256, settledTailCapBytes: 128 });
    let signalStarted!: () => void;
    let finish!: () => void;
    const started = new Promise<void>((resolve) => {
      signalStarted = resolve;
    });
    const completed = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const summary = registry.registerTaskJob({
      sessionId: "s-spill",
      label: "Spill check",
      run: async ({ appendOutput }) => {
        appendOutput("A".repeat(200));
        appendOutput("B".repeat(100)); // crosses 256B threshold
        appendOutput("C".repeat(50));
        signalStarted();
        await completed;
      },
    });
    await started;
    const output = registry.readOutput(summary.id, { wait: true, offset: 350 });
    finish();
    assert.equal((await output)?.done, true);
    const settled = registry.getJob(summary.id);
    assert.equal(settled?.spilled, true);
    assert.ok(settled?.spillPath);
    const spillContent = readFileSync(settled!.spillPath!, "utf8");
    assert.equal(spillContent, `${"A".repeat(200)}${"B".repeat(100)}${"C".repeat(50)}`);
    registry.disposeAll();
  } finally {
    await moveToSystemTrash(spillDir).catch(() => {});
  }

  // 2. BE-P2-3: SessionTrajectory skips pre-compaction usage_events in per-turn buckets & formats @[Title](veloom-session:id)
  const traj = buildSessionTrajectory(
    "s-traj",
    [
      {
        id: "u1",
        sessionId: "s-traj",
        role: "user",
        content: "Review @[Release Plan](veloom-session:sess-99) carefully",
        thought: "",
        toolCalls: [],
        providerId: "api:p1",
        createdAt: "2026-01-02T10:00:00.000Z",
      },
      {
        id: "a1",
        sessionId: "s-traj",
        role: "assistant",
        content: "Reviewed @[Release Plan](veloom-session:sess-99).",
        thought: "",
        toolCalls: [],
        providerId: "api:p1",
        createdAt: "2026-01-02T10:00:05.000Z",
      },
    ],
    [
      // Pre-compaction event (earlier than u1) -> counted in stats totals, NOT turn 1!
      {
        id: "1",
        sessionId: "s-traj",
        createdAt: "2026-01-01T08:00:00.000Z",
        inputTokens: 9000,
        outputTokens: 1000,
        thoughtTokens: 0,
        cachedTokens: 0,
        totalTokens: 10000,
        durationMs: 5000,
        costAmount: 0.1,
        costCurrency: "USD",
        charges: {},
      },
      {
        id: "2",
        sessionId: "s-traj",
        createdAt: "2026-01-02T10:00:04.000Z",
        inputTokens: 300,
        outputTokens: 100,
        thoughtTokens: 0,
        cachedTokens: 0,
        totalTokens: 400,
        durationMs: 1200,
        costAmount: 0.01,
        costCurrency: "USD",
        charges: {},
      },
    ]
  );
  assert.equal(traj.turns[0]!.promptPreview, "Review @Release Plan carefully");
  assert.equal(traj.turns[0]!.replyPreview, "Reviewed @Release Plan.");
  assert.equal(traj.turns[0]!.tokens.total, 400, "Pre-compaction usage must not inflate Turn 1");
  assert.equal(traj.stats.totalTokens, 10400, "Session totals still include all usage events");

  // 3. BE-P2-4: SubagentService enforces subagentAllowedModels on omitted/default Direct & ACP launches
  const profileWithTwoModels: ApiProviderProfile = {
    id: "p-sub",
    name: "Sub API",
    protocol: "openai-compatible",
    baseUrl: "https://api.example.test/v1",
    apiKey: "sk-test",
    enabled: true,
    defaultModel: "gpt-4o",
    models: ["gpt-4o", "gpt-4o-mini"],
  };
  const launchedModels: string[] = [];
  const subagents = new SubagentService({
    getSession: () => ({
      id: "root-s",
      projectId: "proj-1",
      title: "Root",
      providerId: "api:p-sub",
      modelId: "gpt-4o",
      thoughtLevel: null,
      modeId: null,
      acpSessionId: null,
      groupId: null,
      pinned: false,
      archived: false,
      sortOrder: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
    getProject: () => ({ id: "proj-1", name: "Proj", path: process.cwd() }),
    listMessages: () => [],
    listApiProfiles: async () => [profileWithTwoModels],
    getAllowedModels: () => ["gpt-4o-mini"],
    runDirectSubagent: async (params) => {
      launchedModels.push(params.modelId);
      return { text: "ok", stopReason: "end_turn" };
    },
    runAcpSubagent: async (params) => {
      launchedModels.push(params.modelId ?? "");
      return { text: "ok", stopReason: "end_turn", modelId: params.modelId };
    },
  });

  // Omitted modelId on Direct must select allowed "gpt-4o-mini" instead of rootSession's disallowed "gpt-4o"
  const directLaunch = await subagents.launchSubagent({ parentSessionId: "root-s", prompt: "Inspect" });
  assert.equal(directLaunch.ok, true);
  assert.equal(directLaunch.agent?.modelId, "gpt-4o-mini");

  // Explicitly disallowed model on ACP must be rejected
  const badAcp = await subagents.launchSubagent({
    parentSessionId: "root-s",
    prompt: "Inspect",
    providerKind: "acp",
    modelId: "gpt-4o",
  });
  assert.equal(badAcp.ok, false);
  assert.match(badAcp.error ?? "", /subagentAllowedModels/);

  // Omitted modelId on ACP picks allowed model instead of disallowed rootSession.modelId
  const okAcp = await subagents.launchSubagent({
    parentSessionId: "root-s",
    prompt: "Inspect",
    providerKind: "acp",
  });
  assert.equal(okAcp.ok, true);
  assert.equal(okAcp.agent?.modelId, "gpt-4o-mini");
  subagents.disposeAll();
});
