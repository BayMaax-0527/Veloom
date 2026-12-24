import type { VeloomApi } from "@veloom/shared";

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
      steer: async (_sessionId, text) => ({
        ok: true,
        item: { id: "mock-steer", kind: "steer", text, createdAt: Date.now() },
        snapshot: { nextStep: [], nextTurn: [] },
      }),
      queueFollowup: async (_sessionId, text) => ({
        ok: true,
        item: { id: "mock-followup", kind: "followup", text, createdAt: Date.now() },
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
