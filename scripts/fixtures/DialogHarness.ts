import { registerHooks } from "node:module";
import type { TestContext } from "node:test";
import type { MatterTurnTarget } from "../../packages/shared/src/MatterAttachment.js";
import type { ApiProviderProfile, PromptAttachment, MessageRecord } from "../../packages/shared/src/Types.js";
import { VeloomDatabase } from "../../apps/desktop/src/Database.js";

// Keep production turn assembly, scope reads, provider selection, retries and SQLite. Replace every
// external side effect, including ACP launch, model transport, skills and workspace discovery.
const fixture =
  "data:text/javascript," +
  encodeURIComponent(`
    export const transport = {};
    export const electronFetch = (...args) => transport.send(...args);
    export const no = () => {}, clearTurnPermissions = no, emitStage = no, assertInsideProject = no,
      markAppWritten = no, showDesktopNotification = no, dismissDesktopNotification = no,
      updatePendingAttentionBadge = no, syncNewDraftsFromDisk = no,
      sendAppNavigate = no, requestDirectPermission = no;
    export const sendEvent = (rt, event) => {
      rt.events.push(event.type);
      if(event.type==="history_preview"){
       const value=rt.answer?.(event)??null;
       rt.pendingPermissions.get(event.requestId)?.resolve(value);
      }
    };
    export const closeLiveSession = async (rt, id) => {
      rt.liveSessions.delete(id);
      transport.afterClose?.();
    };
    export const loadSkillContext = async (_store,_project,_text,options) => {
      transport.loadSkills?.(options);
      return { skills: [], prompt: "" };
    };
    export const buildApiWorkspaceToolset = async () => {
      transport.buildTools?.();
      return {tools: [], getTools: () => [], executeTool: no, dispose: async () => {}, mcpWarnings: []};
    };
    export const compactSessionHistory = async () => ({ ok: false, compactedCount: 0 });
    export const ensureLiveSession = async (rt, id) => {
      const entry = rt.launch();
      rt.liveSessions.set(id, entry);
      return entry;
    };
    export const syncLiveAcpSessionForPlanMode = async () => {};
    export const resolveSystemProxyActive = async () => false;
    export const extractAcpPromptUsage = () => ({});
    export const getOrCreateTurnInbox = (rt, sessionId) => {
      if (!rt.turnInboxes) rt.turnInboxes = new Map();
      let inbox = rt.turnInboxes.get(sessionId);
      if (!inbox) {
        inbox = {
          hasNextStep: false,
          hasNextTurn: false,
          hasPending: false,
          snapshot: () => ({ nextStep: [], nextTurn: [] }),
          claimStep: () => [],
          claimTurn: () => null,
          returnClaims: () => [],
          settleClaims: () => {},
          steer: () => {},
          inject: () => {},
          followup: () => {},
          remove: () => false,
          clear: () => {},
        };
        rt.turnInboxes.set(sessionId, inbox);
      }
      return inbox;
    };
`);
const mocks = new Set([
  "./MainRuntime.js",
  "./MainRuntimeSystem.js",
  "./MainWindow.js",
  "./MainAcpConfig.js",
  "./MainAcpSession.js",
  "./SkillContext.js",
  "./WorkspaceTools.js",
  "./SettingsSystemIpc.js",
]);
const hooks = registerHooks({
  resolve(name, context, next) {
    return mocks.has(name) ? { url: fixture, shortCircuit: true } : next(name, context);
  },
});
const { executeChatTurn } = await import("../../apps/desktop/src/MainTurnExecution.js").finally(() =>
  hooks.deregister()
);
const { transport } = (await import(fixture)) as {
  transport: {
    send: typeof fetch;
    loadSkills?: (options: { selectedSkillId?: string }) => void;
    buildTools?: () => void;
    afterClose?: () => void;
  };
};

const note: PromptAttachment = { id: "loom2:one", kind: "loom_note", name: "脉络事项" };
const completion = () =>
  new Response('data: {"choices":[{"delta":{"content":"完成"}}]}\n\ndata: [DONE]\n\n', {
    headers: { "content-type": "text/event-stream" },
  });

function setup(t: TestContext, useAcp = false, modelId: string | null = "chosen") {
  const db = new VeloomDatabase(":memory:");
  t.after(() => db.close());
  const project = db.upsertProject("fixture", "/fixture");
  const session = db.createSession(project.id, useAcp ? "opencode" : "api:one", "fixture");
  db.updateSessionConfig(session.id, { modelId });
  const target: MatterTurnTarget = {
    projectId: project.id,
    providerId: session.providerId,
    modelId,
    scopeRevision: 7,
  };
  const profile: ApiProviderProfile = {
    id: "one",
    name: "mock",
    protocol: "openai-compatible",
    baseUrl: "https://example.invalid/v1",
    enabled: true,
    apiKey: "mock-key-only",
    defaultModel: "other",
    models: ["other", "chosen"],
    headers: { "x-tenant": "mock-account-only" },
  };
  const options = { enabled: true, revision: 7 };
  const docs = [{ id: "one", title: "离线样本", revision: 1, status: "current", body: "仅供指定模型读取" }];
  const requests: { body: string; url: string; redirect?: RequestRedirect }[] = [];
  transport.loadSkills = undefined;
  transport.buildTools = undefined;
  transport.afterClose = undefined;
  transport.send = async (url, init) => {
    requests.push({ body: String(init?.body), url: String(url), redirect: init?.redirect });
    return completion();
  };
  const entry = {
    providerId: session.providerId,
    projectPath: project.path,
    effectiveLaunchSignature: "first",
    configState: { providerId: session.providerId, currentModelId: modelId },
    nativeCommands: new Set<string>(),
    turnWrittenFiles: new Set<string>(),
    mediaWorkQueue: Promise.resolve(),
    client: {
      isConnected: true,
      sessionId: "acp-1",
      prompt: async (blocks: unknown) => {
        requests.push({ body: JSON.stringify(blocks), url: "acp" });
        return { stopReason: "stop" };
      },
    },
  };
  const runtime = {
    db,
    events: [] as string[],
    pendingPermissions: new Map(),
    answer: undefined as
      | ((event: import("../../packages/shared/src/Types.js").HistoryPreviewEvent) => string | null)
      | undefined,
    activeTurns: new Map(),
    turnInboxes: new Map(),
    sessionConfigUpdates: new Map<string, Promise<unknown>>(),
    liveSessions: new Map<string, typeof entry>(),
    liveSessionRevision: 0,
    launch: () => entry,
    extensionConnections: new AbortController(),
    canvasRuntimeDir: "/fixture",
    draftsDir: "/fixture",
    authorizedChatLocalPaths: new Set(),
    cachedPreferences: { notifications: {} },
    autoTitleEligibleSessions: new Set(),
    configStore: { listApiProfiles: async () => [profile], getPermissionPolicy: async () => ({}) },
    loomCore: {
      overview: async () => structuredClone({ options, documents: docs }),
      documents: async () => structuredClone(docs),
    },
  };
  const rt = runtime as unknown as Parameters<typeof executeChatTurn>[0];
  return {
    db,
    session,
    target,
    entry,
    options,
    docs,
    profile,
    runtime,
    requests,
    send: (expected = target, items = [note]) =>
      executeChatTurn(rt, session.id, "请核对", items, undefined, expected),
    legacy: (items = [note]) => executeChatTurn(rt, session.id, "请核对", items),
    retry: (messages: MessageRecord[]) =>
      executeChatTurn(rt, session.id, messages[0].content, [], { messages, fromIndex: 0 }),
  };
}

export { setup, executeChatTurn, transport, note };
