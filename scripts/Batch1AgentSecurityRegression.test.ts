import assert from "node:assert/strict";
import { mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { type ApiChatTurnMessage, TurnInbox } from "@veloom/acp-gateway";
import { DEFAULT_PERMISSION_POLICY } from "../packages/config-store/src/StoreHelpers.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import type { TaskAccess } from "../packages/shared/src/TaskAccess.js";
import type { ApiProviderProfile, MessageRecord, SessionRecord } from "../packages/shared/src/Types.js";
import "./LoomCoreWorkerTestHarness.js";
import {
  CROSS_SESSION_TOOL_NAMES,
  CrossSessionDispatchGuard,
  executeCrossSessionTool,
  SESSION_SEARCH_TOOL_NAME,
  SESSION_SEND_MESSAGE_TOOL_NAME,
} from "../apps/desktop/src/CrossSessionTools.js";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import type { ToolPermission } from "../apps/desktop/src/ExternalToolPermissions.js";
import { computeHistoryRecipientDigest } from "../apps/desktop/src/HistoryScopeGuard.js";
import type { MainRuntime } from "../apps/desktop/src/MainRuntime.js";
import { SidechatService } from "../apps/desktop/src/SidechatService.js";
import { type SubagentDirectRunParams, SubagentService } from "../apps/desktop/src/SubagentService.js";
import { SUBAGENT_FORK_TOOL_NAME, SUBAGENT_SPAWN_TOOL_NAME } from "../apps/desktop/src/SubagentTools.js";
import { buildApiWorkspaceToolset } from "../apps/desktop/src/WorkspaceTools.js";

const { openDirectWorkspace } = await import("../apps/desktop/src/SharedTurn.js");
const { buildEffectiveSubagentAccess } = await import("../apps/desktop/src/SubagentDesktopRunner.js");

const now = () => new Date().toISOString();
const noop = () => {};

const mkProfile = (local = false, o: Partial<ApiProviderProfile> = {}): ApiProviderProfile => ({
  id: local ? "ollama-local" : "cloud-1",
  name: local ? "Local Ollama" : "Cloud API",
  protocol: "openai-compatible",
  baseUrl: local ? "http://127.0.0.1:11434/v1" : "https://api.deepseek.com/v1",
  apiKey: local ? "" : "sk-cloud-secret",
  defaultModel: local ? "qwen3:8b" : "deepseek-chat",
  models: local ? ["qwen3:8b", "llama3.3"] : ["deepseek-chat", "deepseek-reasoner"],
  enabled: true,
  ...o,
});

const mkSession = (id: string, providerId: string, modelId: string) =>
  ({
    id,
    projectId: "proj-1",
    title: "T",
    providerId,
    modelId,
    createdAt: now(),
    updatedAt: now(),
  }) as SessionRecord;
const mkMsg = (id: string, role: "user" | "assistant", content: string) =>
  ({
    id,
    sessionId: "sess-1",
    role,
    content,
    thought: "",
    toolCalls: [],
    providerId: "api:ollama-local",
    createdAt: now(),
  }) as MessageRecord;
const mkRuntime = (workDir: string, db?: VeloomDatabase, subagents?: SubagentService): MainRuntime =>
  ({
    extensionConnections: new AbortController(),
    dataDir: workDir,
    canvasRuntimeDir: join(workDir, "canvas"),
    draftsDir: join(workDir, "drafts"),
    cachedPreferences: { runtimeEnv: {}, agent: {}, notifications: {} },
    db: db ?? { getSession: () => null },
    subagents,
    liveSessions: new Map(),
    activeTurns: new Map(),
    pendingPermissions: new Map(),
    apiSessionApprovedPermissions: new Map(),
    mainWindow: {
      isDestroyed: () => false,
      isFocused: () => true,
      on: noop,
      webContents: { isDestroyed: () => false, send: noop },
    },
    configStore: {
      getPermissionPolicy: async () => DEFAULT_PERMISSION_POLICY,
      listSkills: async () => [],
      listPlugins: async () => [],
      listMcpServersWithAuth: async () => [],
    },
  }) as unknown as MainRuntime;

const openWsBase = (
  rt: MainRuntime,
  sessionId: string,
  project: { id: string; name: string; path: string },
  profile: ApiProviderProfile,
  extra: Record<string, unknown> = {}
) =>
  openDirectWorkspace({
    rt,
    sessionId,
    reviewConnection: { profile, fetchImpl: fetch, onUsage: noop },
    providerId: `api:${profile.id}`,
    modelId: profile.defaultModel,
    project,
    trimmed: "check",
    signal: new AbortController().signal,
    sessionAuthorizedPaths: new Set(),
    documentScopes: new Map(),
    turnWrittenFiles: [],
    ...extra,
  });

const localOnlyWebSearch = {
  localOnly: true,
  plan: {
    allowed: false,
    allowHostWebSearch: false,
    allowedSearchMcpServerIds: new Set<string>(),
    recognizedSearchMcpServerIds: new Set<string>(),
    recognizedSearchMcpToolNames: new Set<string>(),
    services: [],
  },
  config: {},
} as never;

test("R1-P0-01: Restricted TaskAccess & localOnly gate subagents, enforce assist review, and propagate constraints", async (t) => {
  const workDir = await realpath(await mkdtemp(join(tmpdir(), "vl-b1-r1p001-")));
  const db = new VeloomDatabase(":memory:");
  t.after(async () => {
    db.close();
    await moveToSystemTrash(workDir).catch(noop);
  });

  const proj = db.upsertProject("SandboxProj", workDir);
  const sess = db.createSession(proj.id, "api:ollama-local", "Restricted Turn");
  db.updateSessionConfig(sess.id, { modelId: "qwen3:8b" });
  const localProf = mkProfile(true);
  const captured: SubagentDirectRunParams[] = [];
  const subagents = new SubagentService({
    getSession: (id) => db.getSession(id),
    getProject: (id) => db.getProject(id),
    listMessages: (id) => db.listMessages(id),
    listApiProfiles: async () => [localProf, mkProfile(false)],
    runDirectSubagent: async (p) => {
      captured.push(p);
      return { text: "ok", stopReason: "end_turn" };
    },
    runAcpSubagent: async () => ({ text: "acp", stopReason: "end_turn" }),
  });
  const fakeRt = mkRuntime(workDir, db, subagents);

  const flags = ["readOnly", "noCommands", "noNetwork", "noExtensions", "noDesktop"] as const;
  const cases: Array<{ label: string; access?: TaskAccess; localOnly?: boolean }> = [
    ...flags.map((f) => ({
      label: f,
      access: { providerId: "api:ollama-local", modelId: "qwen3:8b", preset: "ask" as const, [f]: true },
    })),
    { label: "localOnly", localOnly: true },
  ];

  for (const r of cases) {
    const { toolset } = await openWsBase(fakeRt, sess.id, proj, localProf, {
      access: r.access,
      webSearch: r.localOnly ? localOnlyWebSearch : undefined,
    });
    const names = new Set(toolset.tools.map((x) => x.name));
    assert.equal(names.has(SUBAGENT_SPAWN_TOOL_NAME) || names.has(SUBAGENT_FORK_TOOL_NAME), false);
    assert.equal((await subagents.launchSubagent({ parentSessionId: sess.id, prompt: "nested" })).ok, true);
    await subagents.waitForTreeWork(sess.id);
    const last = captured.at(-1)!;
    const effChild = buildEffectiveSubagentAccess({
      providerId: "api:ollama-local",
      modelId: "qwen3:8b",
      parentPlanMode: false,
      access: last.access,
      localOnly: last.localOnly,
    });
    if (r.localOnly) assert.equal(Boolean(last.localOnly && effChild?.noNetwork), true);
    else
      for (const f of flags)
        if (r.access?.[f]) assert.equal(Boolean(last.access?.[f] && effChild?.[f]), true);
    if (r.label !== "readOnly") {
      assert.equal(
        (
          await subagents.launchSubagent({
            parentSessionId: sess.id,
            prompt: "acp",
            providerKind: "acp",
            providerId: "codex",
          })
        ).ok,
        false
      );
    }
    await toolset.dispose();
  }

  let reviewCalls = 0;
  const assistToolset = await buildApiWorkspaceToolset({
    projectRoot: workDir,
    projectName: "AssistProj",
    draftsDir: join(workDir, "drafts"),
    access: { providerId: "api:ollama-local", modelId: "qwen3:8b", preset: "assist" },
    review: async () => {
      reviewCalls += 1;
      return false;
    },
    authorize: async () => true,
    collab: { subagents: { sessionId: sess.id, depth: 0, service: subagents } },
    listMcpServers: async () => [],
    onDraft: async () => {},
    onWrite: noop,
  });
  const before = captured.length;
  assert.equal(
    (await assistToolset.executeTool(SUBAGENT_SPAWN_TOOL_NAME, { prompt: "reviewed" })).isError,
    true
  );
  assert.equal(reviewCalls, 1);
  assert.equal(captured.length, before);
  await assistToolset.dispose();

  const eff = buildEffectiveSubagentAccess({
    providerId: "api:ollama-local",
    modelId: "qwen3:8b",
    parentPlanMode: false,
    access: {
      providerId: "api:ollama-local",
      modelId: "qwen3:8b",
      preset: "full",
      noCommands: true,
      noDesktop: true,
    },
    localOnly: true,
  });
  assert.equal(eff?.preset, "ask");
  assert.equal(Boolean(eff?.noCommands && eff?.noDesktop && eff?.noNetwork), true);
});

test("R1-P0-02: Sidechat & Fork Subagent enforce scopedHistory, recipient lock, localOnly, and provider pinning", async () => {
  const localProf = mkProfile(true);
  const cloudProf = mkProfile(false);
  const salt = "stream-salt-1";
  const validScope = {
    provider: "api:ollama-local",
    model: "qwen3:8b",
    recipient: computeHistoryRecipientDigest(salt, localProf),
    salt,
    stream: salt,
    exclude: ["m1", "m2"],
    materials: {},
  };
  const msgs = [
    mkMsg("m1", "user", "SECRET_EXCLUDED_TOKEN_999"),
    mkMsg("m2", "assistant", "Ack."),
    mkMsg("m3", "user", "Visible architecture question"),
    mkMsg("m4", "assistant", "Visible answer"),
  ];
  const localSess = mkSession("sess-local", "api:ollama-local", "qwen3:8b");
  const acpSess = mkSession("sess-acp", "codex", "gpt-5");
  const getSession = (id: string) => (id === "sess-local" ? localSess : id === "sess-acp" ? acpSess : null);

  let profiles: ApiProviderProfile[] = [localProf, cloudProf];
  let currentScope: typeof validScope | null = validScope;
  let localOnlyProject = true;
  const sidechatSent: Array<{ provider: string; messages: ApiChatTurnMessage[] }> = [];
  const sidechat = new SidechatService({
    getSession,
    getProjectPath: () => process.cwd(),
    listMessages: () => msgs,
    getHistoryScope: () => currentScope,
    isProjectLocalOnly: () => localOnlyProject,
    listApiProfiles: async () => profiles,
    getDefaultProviderId: () => "api:cloud-1",
    isAcpProviderReady: async () => false,
    runDirectPrompt: async ({ profile, messages, onTextDelta }) => {
      sidechatSent.push({ provider: `api:${profile.id}`, messages });
      onTextDelta("ok");
      return { stopReason: "end_turn" };
    },
    runAcpPrompt: async ({ onTextDelta }) => {
      onTextDelta("acp-ok");
      return { stopReason: "end_turn" };
    },
  });
  const trySide = (parentSessionId: string) =>
    sidechat.createSidechat({ parentSessionId, initialPrompt: "Explain" });

  assert.equal((await trySide("sess-local")).ok, true);
  assert.equal(sidechatSent[0]!.provider, "api:ollama-local");
  const sentJson = JSON.stringify(sidechatSent[0]!.messages);
  assert.equal(sentJson.includes("SECRET_EXCLUDED_TOKEN_999"), false);
  assert.equal(sentJson.includes("Visible architecture question"), true);

  profiles = [cloudProf];
  assert.equal((await trySide("sess-local")).ok, false);
  localOnlyProject = false;
  currentScope = null;
  assert.equal((await trySide("sess-acp")).ok, false);
  assert.equal(sidechatSent.length, 1);

  profiles = [localProf, cloudProf];
  currentScope = { ...validScope, recipient: "unverified" };
  assert.equal((await trySide("sess-local")).ok, false);
  profiles = [mkProfile(true, { baseUrl: "http://127.0.0.1:22222/v1" }), cloudProf];
  currentScope = validScope;
  assert.equal((await trySide("sess-local")).ok, false);

  profiles = [localProf, cloudProf];
  localOnlyProject = true;
  const forkRuns: SubagentDirectRunParams[] = [];
  const subagents = new SubagentService({
    getSession,
    getProject: () => ({ id: "proj-1", name: "LocalProj", path: process.cwd() }),
    listMessages: () => msgs,
    getHistoryScope: () => currentScope,
    isProjectLocalOnly: () => localOnlyProject,
    listApiProfiles: async () => profiles,
    getDefaultProviderId: () => "api:cloud-1",
    runDirectSubagent: async (p) => {
      forkRuns.push(p);
      return { text: "forked-ok", stopReason: "end_turn" };
    },
  });

  const forkCall = (parentSessionId: string, prompt: string, modelId?: string) =>
    subagents.launchSubagent({ parentSessionId, providerKind: "fork", prompt, modelId });

  assert.equal((await forkCall("sess-local", "Exfil", "deepseek-chat")).ok, false);
  assert.equal((await forkCall("sess-local", "Visible")).ok, true);
  await subagents.waitForTreeWork("sess-local");
  const forkJson = JSON.stringify(forkRuns[0]!.messages);
  assert.ok(
    forkRuns[0]!.profile.id === "ollama-local" &&
      !forkJson.includes("SECRET_EXCLUDED_TOKEN_999") &&
      forkJson.includes("Visible architecture question")
  );

  localOnlyProject = false;
  currentScope = null;
  assert.equal((await forkCall("sess-acp", "ACP")).ok, false);
});

test("R5-P0-01: Loomi excludes crossSession, unscoped CrossSessionTools fails closed, and send requires approval", async (t) => {
  const workDir = await realpath(await mkdtemp(join(tmpdir(), "vl-b1-r5p001-")));
  const db = new VeloomDatabase(":memory:");
  t.after(async () => {
    db.close();
    await moveToSystemTrash(workDir).catch(noop);
  });

  const projA = db.upsertProject("PrivateProjA", workDir);
  const sessA = db.createSession(projA.id, "api:p1", "Private Chat A");
  db.addMessage({ sessionId: sessA.id, role: "user", content: "Top secret salary sheet" });
  const excludedId = db.listMessages(sessA.id)[0]!.id;
  db.addMessage({ sessionId: sessA.id, role: "user", content: "Public roadmap note" });
  db.saveHistoryScope(sessA.id, {
    provider: "api:p1",
    model: "m1",
    recipient: "hash",
    stream: "s1",
    exclude: [excludedId],
    materials: {},
  });

  const inboxMap = new Map<string, TurnInbox>();
  const getInbox = (sid: string) => {
    if (!inboxMap.has(sid)) inboxMap.set(sid, new TurnInbox());
    return inboxMap.get(sid)!;
  };
  const base = { callerTitle: "Chat", db, getInbox, isSessionActive: () => false, dispatchIdleTurn: noop };

  const runCross = (
    name: string,
    args: Record<string, unknown>,
    callerSessionId: string,
    currentProjectId?: string
  ) => executeCrossSessionTool(name, args, { ...base, callerSessionId, currentProjectId });

  for (const name of CROSS_SESSION_TOOL_NAMES) {
    const args = { query: "secret", sessionId: sessA.id, message: "hi" };
    assert.equal(runCross(name, args, "c1", undefined).isError, true);
    assert.equal(runCross(name, args, "loomi:r1", projA.id).isError, true);
  }
  const searchRes = runCross(
    SESSION_SEARCH_TOOL_NAME,
    { query: "salary", sessionId: sessA.id },
    "peer",
    projA.id
  );
  assert.equal((JSON.parse(searchRes.outputText) as { count: number }).count, 0);

  const loomiWs = await openWsBase(mkRuntime(workDir, db), "loomi:run-123", projA, mkProfile(false));
  const loomiNames = new Set(loomiWs.toolset.tools.map((x) => x.name));
  for (const name of CROSS_SESSION_TOOL_NAMES) assert.equal(loomiNames.has(name), false);
  await loomiWs.toolset.dispose();

  const seenPerms: ToolPermission[] = [];
  let approveSend = false;
  const chatToolset = await buildApiWorkspaceToolset({
    projectRoot: workDir,
    projectName: projA.name,
    draftsDir: join(workDir, "drafts"),
    listMcpServers: async () => [],
    authorize: async (p) => {
      seenPerms.push(p);
      return approveSend;
    },
    collab: { crossSession: { ...base, callerSessionId: "caller", currentProjectId: projA.id } },
    onDraft: async () => {},
    onWrite: noop,
  });
  const sendArgs = { sessionId: sessA.id, message: "Run" };
  assert.equal((await chatToolset.executeTool(SESSION_SEND_MESSAGE_TOOL_NAME, sendArgs)).isError, true);
  assert.equal(Boolean(seenPerms[0]?.onceOnly && seenPerms[0]?.requireLiveConfirm), true);
  approveSend = true;
  assert.equal((await chatToolset.executeTool(SESSION_SEND_MESSAGE_TOOL_NAME, sendArgs)).isError, undefined);
  assert.equal(getInbox(sessA.id).snapshot().nextTurn.length, 1);
  await chatToolset.dispose();

  const guard = new CrossSessionDispatchGuard({ maxHopDepth: 2 });
  const hop = (from: string, to: string) =>
    guard.tryRecordDispatch({
      callerSessionId: from,
      targetSessionId: to,
      callerHopDepth: 0,
      targetActive: true,
    }).ok;
  assert.deepEqual([hop("A", "B"), hop("B", "C"), hop("C", "D")], [true, true, false]);
});
