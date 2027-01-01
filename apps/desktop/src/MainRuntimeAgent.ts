import { join } from "node:path";
import { acpSteerStrategyToUiMode, TurnInbox } from "@veloom/acp-gateway";
import { inferDefaultSteerMode, type TurnInboxSnapshot, type TurnSteerMode } from "@veloom/shared/Types.js";
import {
  loadPersistedAgentRuntimeState,
  type PersistedSubagentSummary,
  type PersistedTeamBoardSnapshot,
  savePersistedAgentRuntimeState,
} from "./AgentStatePersistence.js";
import { AgentTeamBoard } from "./AgentTeamBoard.js";
import { CrossSessionDispatchGuard } from "./CrossSessionTools.js";
import { GoalDriver } from "./GoalDriver.js";
import { JobRegistry } from "./JobRegistry.js";
import {
  isLoomiReplication,
  notifyLoomiReplication,
  readLoomiGoal,
  writeLoomiGoal,
} from "./LoomiReplication.js";
import type { MainRuntime } from "./MainRuntime.js";
import { electronFetch } from "./MainRuntimeEnv.js";
import { broadcastWorkbenchEvent, resolveScopedWorkbenchTargetIds } from "./MainRuntimeWorkspace.js";
import { sendTypedRendererEvent } from "./SecureIpcPush.js";
import { SessionRecoveryManager } from "./SessionRecovery.js";
import { SessionWorkflowManager } from "./SessionWorkflowState.js";
import { SidechatService } from "./SidechatService.js";
import { SubagentService } from "./SubagentService.js";
import { hasSessionPrivacyTainted, resolveConfiguredPrivacyTarget } from "./TurnPrivacyRouter.js";

async function isProjectLocalOnly(rt: MainRuntime, projectId: string): Promise<boolean> {
  if (!projectId) return false;
  if (rt.cachedPreferences?.privacyModeEnabled === false) return false;
  try {
    const overview = await rt.loomCore?.overview?.();
    return Boolean(
      overview?.options?.sources?.some(
        (s) => s.category === "workspace" && s.account === projectId && s.localOnly
      )
    );
  } catch {
    return false;
  }
}

export function resolveSessionSteerMode(rt: MainRuntime, sessionId: string): TurnSteerMode {
  const liveStrategy = rt.liveSessions?.get(sessionId)?.steerStrategy;
  if (liveStrategy) return acpSteerStrategyToUiMode(liveStrategy);
  let providerId: string | undefined;
  try {
    providerId = rt.db?.getSession?.(sessionId)?.providerId;
  } catch {
    providerId = undefined;
  }
  return inferDefaultSteerMode(providerId);
}

const INTERNAL_INBOX_SOURCES = new Set(["goal-round", "subagent-completed", "todo-reminder"]);

export function enrichInboxSnapshot(
  rt: MainRuntime,
  sessionId: string,
  snapshot: TurnInboxSnapshot
): TurnInboxSnapshot {
  return {
    ...snapshot,
    nextStep: snapshot.nextStep.filter((item) => !item.source || !INTERNAL_INBOX_SOURCES.has(item.source)),
    nextTurn: snapshot.nextTurn.filter((item) => !item.source || !INTERNAL_INBOX_SOURCES.has(item.source)),
    steerMode: resolveSessionSteerMode(rt, sessionId),
  };
}

export function pushSessionInboxSnapshot(rt: MainRuntime, sessionId: string): void {
  const base: TurnInboxSnapshot = rt.turnInboxes?.get(sessionId)?.snapshot() ?? {
    nextStep: [],
    nextTurn: [],
  };
  sendTypedRendererEvent(rt.mainWindow, "veloom:agent:inboxUpdated", {
    sessionId,
    snapshot: enrichInboxSnapshot(rt, sessionId, base),
  });
}

export function getOrCreateTurnInbox(rt: MainRuntime, sessionId: string): TurnInbox {
  let inbox = rt.turnInboxes.get(sessionId);
  if (!inbox) {
    inbox = new TurnInbox((snapshot) => {
      sendTypedRendererEvent(rt.mainWindow, "veloom:agent:inboxUpdated", {
        sessionId,
        snapshot: enrichInboxSnapshot(rt, sessionId, snapshot),
      });
    });
    rt.turnInboxes.set(sessionId, inbox);
  }
  return inbox;
}

export function initAgentRuntimeServices(rt: MainRuntime, dataDir: string): void {
  (rt as { sessionRecovery: SessionRecoveryManager }).sessionRecovery = new SessionRecoveryManager({
    getDb: () => rt.db,
    onUpdated: (items) => {
      sendTypedRendererEvent(rt.mainWindow, "veloom:agent:recoveryUpdated", { items });
    },
  });
  const replicationRunId = (sessionId: string) => {
    const goal = rt.goalDriver?.getGoal(sessionId);
    if (goal?.replication && goal.status === "active" && goal.activation === "armed") return goal.id;
  };
  (rt as { sessionWorkflows: SessionWorkflowManager }).sessionWorkflows = new SessionWorkflowManager({
    getReplicationQuestion: (sessionId) => {
      const goal = rt.goalDriver?.getGoal(sessionId);
      return goal?.replication && goal.status === "waiting_user" ? goal.question : undefined;
    },
    saveReplicationQuestion: (sessionId, question, answer) =>
      rt.goalDriver?.rememberReplicationQuestion(sessionId, question, answer),
    replicationRunId,
    getPlanMode: (sessionId) => rt.db?.getSessionPlanMode?.(sessionId) ?? false,
    setPlanMode: (sessionId, enabled) => {
      rt.db?.setSessionPlanMode?.(sessionId, enabled);
    },
    isTurnActive: (sessionId) => rt.activeTurns.has(sessionId),
    deliverLateAnswer: (sessionId, mode, text) => {
      const inbox = getOrCreateTurnInbox(rt, sessionId);
      if (mode === "steer") {
        inbox.steer(text, "question_answer");
      } else {
        inbox.followup(text, "question_answer");
      }
    },
    onWorkflowUpdated: (snapshot) => {
      if (isLoomiReplication(snapshot.sessionId)) return notifyLoomiReplication(rt, snapshot.sessionId);
      const targets = resolveScopedWorkbenchTargetIds(rt, { sessionId: snapshot.sessionId });
      broadcastWorkbenchEvent(rt, "veloom:agent:workflowUpdated", snapshot, undefined, targets);
    },
    onSessionStatusesUpdated: (statuses) => {
      sendTypedRendererEvent(rt.mainWindow, "veloom:agent:sessionStatusesUpdated", statuses, {
        coalesceMs: 30,
      });
    },
  });
  (rt as { jobRegistry: JobRegistry }).jobRegistry = new JobRegistry({
    spillDir: join(dataDir, "job-spills"),
    // Suspended jobs keep their readable output without steering a different task.
    getInbox: (sessionId, owner) =>
      owner && replicationRunId(sessionId) !== owner ? undefined : getOrCreateTurnInbox(rt, sessionId),
    isTurnActive: (sessionId) => rt.activeTurns.has(sessionId),
    onIdleWakeup: (sessionId) => {
      if (rt.isQuitting || rt.activeTurns.has(sessionId)) return;
      rt.wakeIdleSessionFromJob?.(sessionId);
    },
    onJobsUpdated: (sessionId, jobs, urgent) => {
      sendTypedRendererEvent(
        rt.mainWindow,
        "veloom:agent:jobsUpdated",
        { sessionId, jobs },
        urgent ? { coalesceKey: sessionId } : { coalesceMs: 120, coalesceKey: sessionId }
      );
    },
  });
  const resolveChatPrivacyTarget = async (
    profiles: readonly import("@veloom/shared/Types.js").ApiProviderProfile[]
  ) => {
    const { detectDesktopAcpProviders } = await import("./MainIpcCliAgents.js");
    const acpProviders = await detectDesktopAcpProviders(rt, { onlyInstalledOrAdded: true }).catch(() => []);
    return resolveConfiguredPrivacyTarget({
      prefs: rt.cachedPreferences,
      scope: "chat",
      profiles,
      acpProviders,
    });
  };
  (rt as { sidechatService: SidechatService }).sidechatService = new SidechatService({
    getSession: (sessionId) => rt.db?.getSession(sessionId),
    getProjectPath: (projectId) => rt.db?.getProject(projectId)?.path,
    listMessages: (sessionId) => rt.db?.listMessages(sessionId) ?? [],
    getHistoryScope: (sessionId) => rt.db?.historyScope?.(sessionId) ?? null,
    isProjectLocalOnly: (projectId) => isProjectLocalOnly(rt, projectId),
    isPrivacyModeEnabled: () => rt.cachedPreferences?.privacyModeEnabled !== false,
    isSessionPrivacyTainted: (sessionId) => hasSessionPrivacyTainted(rt, sessionId),
    resolvePrivacyTarget: resolveChatPrivacyTarget,
    listApiProfiles: () => rt.configStore?.listApiProfiles() ?? Promise.resolve([]),
    getDefaultProviderId: () => rt.cachedPreferences?.defaultProviderId ?? null,
    getCustomInstructions: () => rt.cachedPreferences?.agent?.customInstructions?.trim() ?? "",
    recordUsageEvent: (input) => {
      rt.db?.recordUsageEvent?.(input);
    },
    fetchImpl: electronFetch,
    breaker: rt.llmCircuitBreaker,
    onEvent: (event) => {
      const parentSessionId =
        "parentSessionId" in event ? event.parentSessionId : event.thread?.parentSessionId;
      const targets = resolveScopedWorkbenchTargetIds(rt, { sessionId: parentSessionId });
      broadcastWorkbenchEvent(rt, "veloom:agent:sidechatEvent", event, undefined, targets);
    },
    isAcpProviderReady: async (providerId) => {
      if (!rt.runSidechatAcpPrompt) return false;
      const { detectDesktopAcpProviders } = await import("./MainIpcCliAgents.js");
      const detected = await detectDesktopAcpProviders(rt, {
        onlyInstalledOrAdded: false,
        includeAuthStatus: true,
      });
      return detected.some((p) => p.id === providerId && p.ready && Boolean(p.launchCommand));
    },
    runAcpPrompt: async (params) => {
      if (!rt.runSidechatAcpPrompt) {
        throw new Error("ACP sidechat runner is not initialized.");
      }
      return await rt.runSidechatAcpPrompt(params);
    },
  });
  (rt as { crossSessionGuard: CrossSessionDispatchGuard }).crossSessionGuard =
    new CrossSessionDispatchGuard();
  const persistedAgentState = loadPersistedAgentRuntimeState(dataDir);
  const persistedSubagents = new Map<string, PersistedSubagentSummary>(
    persistedAgentState.subagents.map((s) => [s.id, s])
  );
  const persistedBoards = new Map<string, PersistedTeamBoardSnapshot>(
    persistedAgentState.teamBoards.map((b) => [b.sessionId, b])
  );
  let persistAgentTimer: ReturnType<typeof setTimeout> | null = null;
  const flushAgentRuntimeState = async (): Promise<void> => {
    if (persistAgentTimer) {
      clearTimeout(persistAgentTimer);
      persistAgentTimer = null;
    }
    const subagents = Array.from(persistedSubagents.values()).map((s) =>
      rt.isQuitting && (s.status === "running" || s.status === "queued") ? { ...s, status: "interrupted" } : s
    );
    await savePersistedAgentRuntimeState(dataDir, {
      version: 1,
      subagents,
      teamBoards: Array.from(persistedBoards.values()),
    }).catch(() => {});
  };
  rt.flushAgentRuntimeState = flushAgentRuntimeState;
  const schedulePersistAgentState = () => {
    if (persistAgentTimer) return;
    persistAgentTimer = setTimeout(() => {
      persistAgentTimer = null;
      void flushAgentRuntimeState();
    }, 500);
    persistAgentTimer.unref?.();
  };
  (rt as { teamBoard: AgentTeamBoard }).teamBoard = new AgentTeamBoard({
    onUpdated: (board) => {
      if (board.sessionId) {
        if (!board.enabled && (board.tasks?.length ?? 0) === 0) {
          if (persistedBoards.delete(board.sessionId)) {
            schedulePersistAgentState();
          }
        } else {
          persistedBoards.set(board.sessionId, {
            sessionId: board.sessionId,
            tasks: (board.tasks ?? []).map((t) => ({
              id: String(t.id ?? ""),
              title: String(t.title ?? ""),
              status: String(t.status ?? ""),
              ...(t.owner ? { owner: String(t.owner) } : {}),
            })),
            messages: [],
            updatedAt: Date.now(),
          });
          schedulePersistAgentState();
        }
      }
      sendTypedRendererEvent(rt.mainWindow, "veloom:agent:teamBoardUpdated", board);
    },
  });
  rt.teamBoard.hydrateFromSnapshot(persistedAgentState.teamBoards);
  (rt as { subagents: SubagentService }).subagents = new SubagentService({
    getSession: (sessionId) => rt.db?.getSession(sessionId),
    getProject: (projectId) => rt.db?.getProject(projectId),
    listMessages: (sessionId) => rt.db?.listMessages(sessionId) ?? [],
    getHistoryScope: (sessionId) => rt.db?.historyScope?.(sessionId) ?? null,
    isProjectLocalOnly: (projectId) => isProjectLocalOnly(rt, projectId),
    isPrivacyModeEnabled: () => rt.cachedPreferences?.privacyModeEnabled !== false,
    isSessionPrivacyTainted: (sessionId) => hasSessionPrivacyTainted(rt, sessionId),
    resolvePrivacyTarget: resolveChatPrivacyTarget,
    listApiProfiles: () => rt.configStore?.listApiProfiles() ?? Promise.resolve([]),
    getDefaultProviderId: () => rt.cachedPreferences?.defaultProviderId ?? null,
    getMaxConcurrent: () => rt.cachedPreferences?.agentRuntime?.subagentMaxConcurrent ?? 4,
    getAllowedModels: () => rt.cachedPreferences?.agentRuntime?.subagentAllowedModels,
    getInbox: (sessionId) => getOrCreateTurnInbox(rt, sessionId),
    isTurnActive: (sessionId) => rt.activeTurns.has(sessionId),
    onIdleSubagentSettled: (rootSessionId) => {
      if (rt.isQuitting || rt.activeTurns.has(rootSessionId)) return;
      if (rt.goalDriver?.hasArmedGoal(rootSessionId)) return;
      rt.dispatchIdleSessionTurn?.(rootSessionId);
    },
    onSubagentsUpdated: (payload) => {
      if (rt.isQuitting) return;
      const scopeId = payload.parentSessionId;
      const liveIds = new Set(payload.subagents.map((s) => s.id));
      let changed = false;
      if (scopeId) {
        for (const [id, existing] of persistedSubagents.entries()) {
          if (existing.parentSessionId === scopeId && !liveIds.has(id)) {
            persistedSubagents.delete(id);
            changed = true;
          }
        }
      }
      for (const s of payload.subagents) {
        persistedSubagents.set(s.id, {
          id: s.id,
          parentSessionId: scopeId || s.parentSessionId,
          label: s.name || s.role,
          status: s.status,
          summary: s.lastMessagePreview ?? "",
          updatedAt: s.updatedAt || Date.now(),
        });
        changed = true;
      }
      if (changed) schedulePersistAgentState();
      const targets = resolveScopedWorkbenchTargetIds(rt, { sessionId: payload.parentSessionId });
      broadcastWorkbenchEvent(rt, "veloom:agent:subagentsUpdated", payload, undefined, targets);
    },
    runDirectSubagent: async (params) => {
      if (!rt.runSubagentDirect) {
        throw new Error("Direct subagent runner is not initialized.");
      }
      return await rt.runSubagentDirect(params);
    },
    runAcpSubagent: async (params) => {
      if (!rt.runSubagentAcp) {
        throw new Error("ACP subagent runner is not initialized.");
      }
      return await rt.runSubagentAcp(params);
    },
    recordUsageEvent: (input) => {
      rt.db?.recordUsageEvent?.(input);
    },
    fetchImpl: electronFetch,
    breaker: rt.backgroundLlmCircuitBreaker,
  });
  rt.subagents.hydrateFromSnapshot(persistedAgentState.subagents);
  (rt as { goalDriver: GoalDriver }).goalDriver = new GoalDriver({
    onGoalRetired: (sessionId, runId) => {
      if (isLoomiReplication(sessionId)) rt.apiSessionApprovedPermissions?.delete(sessionId);
      rt.sessionWorkflows.retireReplicationTodos(sessionId, runId);
      void rt.portableRuntimeService?.scratch.finish(sessionId, runId).catch(() => {});
    },
    getPersistedGoal: (sessionId) =>
      isLoomiReplication(sessionId)
        ? readLoomiGoal(rt.loomCore?.loomDb, sessionId)
        : (rt.db?.getSessionActiveGoal?.(sessionId) ?? null),
    setPersistedGoal: (sessionId, goal) => {
      if (isLoomiReplication(sessionId)) return writeLoomiGoal(rt.loomCore?.loomDb, sessionId, goal);
      rt.db?.setSessionActiveGoal?.(sessionId, goal);
    },
    sessionExists: (sessionId) =>
      isLoomiReplication(sessionId)
        ? Boolean(rt.loomCore?.loomDb?.isOpen)
        : Boolean(rt.db?.getSession(sessionId)),
    getInbox: (sessionId) =>
      isLoomiReplication(sessionId) ? undefined : getOrCreateTurnInbox(rt, sessionId),
    isTurnActive: (sessionId) => rt.activeTurns.has(sessionId),
    isQuitting: () => rt.isQuitting,
    waitForTreeWork: (sessionId, signal) => rt.subagents.waitForTreeWork(sessionId, signal),
    launchFullTurn: (sessionId) => {
      if (rt.isQuitting || rt.activeTurns.has(sessionId)) return;
      rt.dispatchIdleSessionTurn?.(sessionId);
    },
    checkBudget: () => {
      const budget = rt.cachedPreferences.budget;
      if (!budget?.pauseBackgroundOnLimit || !rt.db) return null;
      const today = rt.db.getUsageStats("today", null, "budget").totals;
      const month = rt.db.getUsageStats("30d", null, "budget").totals;
      const todayUsd = today.costsByCurrency?.USD ?? 0;
      const monthUsd = month.costsByCurrency?.USD ?? 0;
      if (budget.dailyLimitUsd != null && budget.dailyLimitUsd > 0 && todayUsd >= budget.dailyLimitUsd) {
        return `已达今日预算上限（$${budget.dailyLimitUsd}），持续目标已自动暂停。`;
      }
      if (
        budget.monthlyLimitUsd != null &&
        budget.monthlyLimitUsd > 0 &&
        monthUsd >= budget.monthlyLimitUsd
      ) {
        return `已达本月预算上限（$${budget.monthlyLimitUsd}），持续目标已自动暂停。`;
      }
      if (!budget.allowUnpricedBackground) {
        if (budget.dailyLimitUsd != null && budget.dailyLimitUsd > 0 && (today.usdUnverifiedTurns ?? 0) > 0) {
          return "今日存在未核实计费的模型调用，且未允许未定价模型在后台运行，持续目标已自动暂停。";
        }
        if (
          budget.monthlyLimitUsd != null &&
          budget.monthlyLimitUsd > 0 &&
          (month.usdUnverifiedTurns ?? 0) > 0
        ) {
          return "本月存在未核实计费的模型调用，且未允许未定价模型在后台运行，持续目标已自动暂停。";
        }
      }
      return null;
    },
    onGoalUpdated: (payload) => {
      rt.sessionWorkflows.syncReplicationQuestion(payload.sessionId);
      if (isLoomiReplication(payload.sessionId)) return notifyLoomiReplication(rt, payload.sessionId);
      if (!payload.goal || (payload.goal.replication && payload.goal.status !== "waiting_user"))
        rt.sessionWorkflows.retireDeferredQuestion(payload.sessionId);
      sendTypedRendererEvent(rt.mainWindow, "veloom:agent:goalUpdated", payload);
    },
  });
}
