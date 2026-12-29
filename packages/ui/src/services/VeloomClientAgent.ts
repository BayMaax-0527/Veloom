import {
  type AppPreferences,
  type AppPreferencesPatch,
  type CliOverrideConfig,
  MAX_DETACHED_WORKBENCH_WINDOWS,
  normalizeLoomiAppearance,
  type VeloomApi,
  type WebSearchConfigPatch,
  type WebSearchProviderId,
  type WebSearchPublicConfig,
  type WorkbenchWindowApi,
} from "@veloom/shared";

function mergeNullableRecord<T extends object>(
  base: Record<string, T> | undefined,
  patch: Record<string, Partial<T> | null> | undefined
): Record<string, T> {
  const next: Record<string, T> = { ...(base ?? {}) };
  if (!patch) return next;
  for (const [key, val] of Object.entries(patch)) {
    if (val === null) {
      delete next[key];
    } else if (val !== undefined) {
      next[key] = { ...(next[key] ?? ({} as T)), ...val };
    }
  }
  return next;
}

function mergeNullableStringMap(
  base: Record<string, string> | undefined,
  patch: Record<string, string | null> | undefined
): Record<string, string> | undefined {
  if (!patch) return base;
  const next: Record<string, string> = { ...(base ?? {}) };
  for (const [key, val] of Object.entries(patch)) {
    if (val === null) delete next[key];
    else if (typeof val === "string") next[key] = val;
  }
  return next;
}

export function mergeMockPreferences(current: AppPreferences, patch: AppPreferencesPatch): AppPreferences {
  return {
    ...current,
    ...patch,
    notifications: { ...current.notifications, ...(patch.notifications ?? {}) },
    loomiAppearance: patch.loomiAppearance
      ? normalizeLoomiAppearance(patch.loomiAppearance, normalizeLoomiAppearance(current.loomiAppearance))
      : current.loomiAppearance,
    cliOverrides: mergeNullableRecord<CliOverrideConfig>(current.cliOverrides, patch.cliOverrides),
    defaultModesByProvider: mergeNullableStringMap(
      current.defaultModesByProvider,
      patch.defaultModesByProvider
    ),
    quietHours: patch.quietHours
      ? ({ ...(current.quietHours ?? {}), ...patch.quietHours } as AppPreferences["quietHours"])
      : current.quietHours,
    networkProxy: patch.networkProxy
      ? ({ ...(current.networkProxy ?? {}), ...patch.networkProxy } as AppPreferences["networkProxy"])
      : current.networkProxy,
    agent: patch.agent
      ? ({ ...(current.agent ?? {}), ...patch.agent } as AppPreferences["agent"])
      : current.agent,
    agentRuntime: patch.agentRuntime
      ? ({ ...(current.agentRuntime ?? {}), ...patch.agentRuntime } as AppPreferences["agentRuntime"])
      : current.agentRuntime,
    runtimeEnv: patch.runtimeEnv
      ? ({
          ...(current.runtimeEnv ?? { customVars: {}, extraPathDirs: [] }),
          ...patch.runtimeEnv,
          customVars:
            patch.runtimeEnv.customVars !== undefined
              ? { ...patch.runtimeEnv.customVars }
              : { ...(current.runtimeEnv?.customVars ?? {}) },
          extraPathDirs:
            patch.runtimeEnv.extraPathDirs !== undefined
              ? [...patch.runtimeEnv.extraPathDirs]
              : [...(current.runtimeEnv?.extraPathDirs ?? [])],
        } as AppPreferences["runtimeEnv"])
      : current.runtimeEnv,
    autoBackup: patch.autoBackup
      ? ({ ...(current.autoBackup ?? {}), ...patch.autoBackup } as AppPreferences["autoBackup"])
      : current.autoBackup,
    budget: patch.budget
      ? ({ ...(current.budget ?? {}), ...patch.budget } as AppPreferences["budget"])
      : current.budget,
    loomCadence: patch.loomCadence
      ? ({ ...(current.loomCadence ?? {}), ...patch.loomCadence } as AppPreferences["loomCadence"])
      : current.loomCadence,
    speech: patch.speech
      ? ({ ...(current.speech ?? {}), ...patch.speech } as AppPreferences["speech"])
      : current.speech,
  };
}

export function createDefaultMockWebSearchConfig(): WebSearchPublicConfig {
  return {
    preferredChannel: "auto",
    preferredHostProvider: "brave",
    allowControlledFallback: false,
    providers: {
      brave: { enabled: false, hasApiKey: false, credentialsUnavailable: false },
      tavily: { enabled: false, hasApiKey: false, credentialsUnavailable: false },
      exa: { enabled: false, hasApiKey: false, credentialsUnavailable: false },
      searxng: { enabled: false, hasApiKey: false, credentialsUnavailable: false, baseUrl: "" },
      duckduckgo: { enabled: false, hasApiKey: false, credentialsUnavailable: false },
      google_cse: {
        enabled: false,
        hasApiKey: false,
        credentialsUnavailable: false,
        searchEngineId: "",
      },
    },
  };
}

export function applyMockWebSearchPatch(
  current: WebSearchPublicConfig,
  patch: WebSearchConfigPatch
): WebSearchPublicConfig {
  const nextProviders = { ...current.providers };
  if (patch.providers) {
    for (const [rawId, provPatch] of Object.entries(patch.providers)) {
      const id = rawId as WebSearchProviderId;
      const prev = nextProviders[id];
      if (!prev || !provPatch) continue;
      nextProviders[id] = {
        ...prev,
        ...(provPatch.enabled !== undefined ? { enabled: provPatch.enabled } : {}),
        ...(provPatch.clearApiKey
          ? { hasApiKey: false }
          : provPatch.apiKey !== undefined
            ? { hasApiKey: provPatch.apiKey.trim().length > 0 }
            : {}),
        ...(provPatch.baseUrl !== undefined ? { baseUrl: provPatch.baseUrl } : {}),
        ...(provPatch.searchEngineId !== undefined ? { searchEngineId: provPatch.searchEngineId } : {}),
      };
    }
  }
  return {
    preferredChannel: patch.preferredChannel ?? current.preferredChannel,
    preferredHostProvider: patch.preferredHostProvider ?? current.preferredHostProvider,
    allowControlledFallback: patch.allowControlledFallback ?? current.allowControlledFallback,
    providers: nextProviders,
  };
}

export function makeNamespaceProxy<T extends object>(defaults: Partial<T>, overrides?: Partial<T>): T {
  const merged = { ...defaults, ...(overrides ?? {}) } as Record<string, unknown>;
  return new Proxy(merged, {
    get(target, prop, receiver) {
      if (typeof prop === "string" && prop in target) {
        return Reflect.get(target, prop, receiver);
      }
      if (typeof prop === "symbol") {
        return Reflect.get(target, prop, receiver);
      }
      const key = String(prop);
      if (key.startsWith("on")) {
        return () => () => {};
      }
      if (key.startsWith("list")) {
        return async () => [];
      }
      return async () => ({ ok: true });
    },
  }) as T;
}

export function createMockAgentBridge(overrides?: Partial<VeloomApi["agent"]>): VeloomApi["agent"] {
  const emptyWorkflow = (sessionId: string, planMode = false) => ({
    sessionId,
    planMode,
    todos: [],
    pendingQuestion: null,
    pendingPlanReview: null,
    actionCards: [],
    presentedFiles: [],
    status: { sessionId, tone: "idle" as const, kind: "idle" as const, updatedAt: Date.now() },
  });

  return makeNamespaceProxy<VeloomApi["agent"]>(
    {
      steer: async (_sessionId, text, attachments) => ({
        ok: true,
        item: {
          id: "mock-steer",
          kind: "steer",
          text,
          ...(attachments?.length ? { attachments } : {}),
          createdAt: Date.now(),
        },
        snapshot: { nextStep: [], nextTurn: [] },
      }),
      queueFollowup: async (_sessionId, text, attachments) => ({
        ok: true,
        item: {
          id: "mock-followup",
          kind: "followup",
          text,
          ...(attachments?.length ? { attachments } : {}),
          createdAt: Date.now(),
        },
        snapshot: { nextStep: [], nextTurn: [] },
      }),
      editQueued: async (_sessionId, itemId, text) => ({
        ok: true,
        item: { id: itemId, kind: "followup", text, createdAt: Date.now() },
        snapshot: { nextStep: [], nextTurn: [] },
      }),
      promoteQueued: async (_sessionId, itemId) => ({
        ok: true,
        item: { id: itemId, kind: "steer", text: "", createdAt: Date.now() },
        snapshot: { nextStep: [], nextTurn: [] },
      }),
      removeQueued: async () => ({ ok: true, removed: false, snapshot: { nextStep: [], nextTurn: [] } }),
      clearQueue: async () => ({ ok: true, snapshot: { nextStep: [], nextTurn: [] } }),
      getQueue: async () => ({ nextStep: [], nextTurn: [] }),
      listInterrupted: async () => [],
      resumeInterrupted: async () => ({ ok: true }),
      dismissInterrupted: async () => ({ ok: true, dismissed: false }),
      onInboxUpdated: () => () => {},
      onRecoveryUpdated: () => () => {},
      getWorkflowState: async (sessionId) => emptyWorkflow(sessionId),
      listSessionStatuses: async () => ({}),
      markSessionSeen: async (sessionId) => ({
        ok: true,
        status: { sessionId, tone: "idle", kind: "idle", updatedAt: Date.now() },
      }),
      answerQuestion: async (sessionId) => ({
        ok: true,
        deliveredMode: "direct",
        snapshot: emptyWorkflow(sessionId),
      }),
      setPlanMode: async (sessionId, enabled) => ({
        ok: true,
        planMode: enabled,
        snapshot: emptyWorkflow(sessionId, enabled),
      }),
      resolvePlanReview: async (sessionId, decision) => ({
        ok: true,
        planMode: decision.action !== "approve",
        snapshot: emptyWorkflow(sessionId, decision.action !== "approve"),
      }),
      resolveActionCard: async (sessionId) => ({
        ok: true,
        snapshot: emptyWorkflow(sessionId),
      }),
      onWorkflowUpdated: () => () => {},
      onSessionStatusesUpdated: () => () => {},
      listJobs: async () => [],
      getJobOutput: async () => null,
      killJob: async () => ({ ok: true }),
      onJobsUpdated: () => () => {},
      createSidechat: async (input) => ({
        ok: true,
        thread: {
          id: "mock-sidechat",
          parentSessionId: input.parentSessionId,
          title: input.title ?? "Sidechat",
          quoteText: input.quoteText,
          sourceMessageId: input.sourceMessageId,
          running: false,
          createdAt: Date.now(),
          updatedAt: Date.now(),
          messages: [],
        },
      }),
      sendSidechatMessage: async () => ({ ok: true }),
      stopSidechat: async () => ({ ok: true, stopped: false }),
      listSidechats: async () => [],
      closeSidechat: async () => ({ ok: true, closed: false }),
      onSidechatEvent: () => () => {},
      getTrajectory: async (sessionId) => ({
        sessionId,
        turns: [],
        stats: {
          sessionId,
          totalTurns: 0,
          totalToolCalls: 0,
          totalErrors: 0,
          totalDurationMs: 0,
          avgTurnMs: 0,
          totalInputTokens: 0,
          totalOutputTokens: 0,
          totalThoughtTokens: 0,
          totalCachedTokens: 0,
          totalTokens: 0,
          costsByCurrency: {},
        },
        generatedAt: Date.now(),
      }),
      listSubagents: async () => [],
      interruptSubagent: async () => ({ ok: true }),
      sendSubagentMessage: async () => ({ ok: true }),
      onSubagentsUpdated: () => () => {},
      setTeamMode: async (sessionId, enabled) => ({
        ok: true,
        board: { sessionId, enabled, tasks: [] },
      }),
      getTeamBoard: async (sessionId) => ({ sessionId, enabled: false, tasks: [] }),
      onTeamBoardUpdated: () => () => {},
      listSessionCandidates: async () => [],
      getGoal: async () => null,
      createGoal: async (sessionId, objective, maxRounds = 10) => ({
        ok: true,
        goal: {
          id: "mock-goal",
          sessionId,
          objective,
          status: "active",
          activation: "armed",
          revision: 1,
          roundCount: 0,
          maxRounds,
          consecutiveBlockedChecks: 0,
          updatedAt: Date.now(),
        },
      }),
      updateGoal: async () => ({ ok: true }),
      pauseGoal: async () => ({ ok: true }),
      resumeGoal: async () => ({ ok: true }),
      clearGoal: async () => ({ ok: true, cleared: true }),
      onGoalUpdated: () => () => {},
    },
    overrides
  );
}

export function createMockWorkbenchBridge(overrides?: Partial<WorkbenchWindowApi>): WorkbenchWindowApi {
  return makeNamespaceProxy<WorkbenchWindowApi>(
    {
      getState: async (windowId = "main") => ({
        windowId,
        group: {
          windowId,
          projectId: null,
          projectRoot: null,
          projectName: null,
          activeSessionId: null,
          tabs: [],
          activeTabId: "",
          revision: 0,
        },
        windows: [],
        dropTarget: null,
        maxDetachedWindows: MAX_DETACHED_WORKBENCH_WINDOWS,
        reason: "init",
      }),
      syncMainGroup: async (snapshot) => ({
        windowId: "main",
        group: { windowId: "main", ...snapshot, revision: 1 },
        windows: [],
        dropTarget: null,
        maxDetachedWindows: MAX_DETACHED_WORKBENCH_WINDOWS,
        reason: "sync",
      }),
      detachTabs: async () => ({ ok: false, errorCode: "invalid_request", error: "mock" }),
      mergeTabs: async () => ({ ok: false, errorCode: "invalid_request", error: "mock" }),
      dockWindow: async () => ({ ok: true, mergedTabIds: [] }),
      closeEmptyWindow: async () => ({ ok: true, closed: false }),
      consumeTransfer: async () => ({ ok: true, snapshot: null }),
      forwardToMainChat: async () => ({ ok: true }),
      reportDropZones: async () => ({ ok: true }),
      dragStart: async () => ({ ok: true, dragId: "mock-drag", dropTarget: null }),
      dragMove: async () => ({ ok: true, dropTarget: null }),
      dragEnd: async () => ({ ok: true, action: "noop" }),
      moveWindow: async () => ({ ok: true }),
      toggleMaximizeWindow: async () => ({ ok: true, maximized: false }),
      requestCloseWindow: async () => ({ ok: true }),
      restoreLayout: async () => ({ ok: true, restoredWindowIds: [], skippedCount: 0 }),
      listWindows: async () => [],
      onStateUpdated: () => () => {},
      onDropTargetUpdated: () => () => {},
      onForwardedToMainChat: () => () => {},
      onWindowCommand: () => () => {},
    },
    overrides
  );
}
