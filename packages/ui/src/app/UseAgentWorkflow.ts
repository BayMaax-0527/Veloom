import type {
  InterruptedSessionRecord,
  PlanReviewDecisionInput,
  PlanReviewStatus,
  PromptAttachment,
  SessionStatusInfo,
  SessionWorkflowSnapshot,
  TurnInboxSnapshot,
  UserQuestionSubmitInput,
} from "@veloom/shared";
import type { ReplaySelection } from "@veloom/shared/Replication.js";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useOptionalVeloomClient } from "../services/VeloomClient.js";
import { useRestoreGeneration } from "./ChatSharedState.js";

const EMPTY_QUEUE: TurnInboxSnapshot = { nextStep: [], nextTurn: [] };
const EMPTY_STATUSES: Record<string, SessionStatusInfo> = {};

// Shared reactive store so AppUnifiedSidebar can observe session statuses without modifying App.tsx
let sharedStatuses: Record<string, SessionStatusInfo> = EMPTY_STATUSES;
let sharedStatusOwners = 0;
const statusListeners = new Set<() => void>();

function publishSharedStatuses(next: Record<string, SessionStatusInfo>): void {
  sharedStatuses = next;
  for (const listener of statusListeners) listener();
}

function subscribeSharedStatuses(listener: () => void): () => void {
  statusListeners.add(listener);
  return () => {
    statusListeners.delete(listener);
  };
}

function getSharedStatusesSnapshot(): Record<string, SessionStatusInfo> {
  return sharedStatuses;
}

export interface UseAgentWorkflowOptions {
  /** Whether the user is actively viewing the chat session (gates markSessionSeen). */
  isViewingChat?: boolean;
}

export interface ResolvedPlanReviewEvent {
  sessionId: string;
  reviewId: string;
  status: PlanReviewStatus;
}

export interface AgentWorkflowController {
  workflow: SessionWorkflowSnapshot | null;
  queue: TurnInboxSnapshot;
  sessionStatuses: Record<string, SessionStatusInfo>;
  interruptedSessions: InterruptedSessionRecord[];
  activeInterrupted: InterruptedSessionRecord | null;
  lastResolvedPlanReview: ResolvedPlanReviewEvent | null;
  steer: (
    sessionId: string,
    text: string,
    attachments?: PromptAttachment[]
  ) => Promise<{ ok: boolean; error?: string }>;
  queueFollowup: (
    sessionId: string,
    text: string,
    attachments?: PromptAttachment[],
    replay?: ReplaySelection
  ) => Promise<{ ok: boolean; error?: string }>;
  editQueued: (sessionId: string, itemId: string, text: string) => Promise<{ ok: boolean; error?: string }>;
  promoteQueued: (sessionId: string, itemId: string) => Promise<{ ok: boolean; error?: string }>;
  removeQueued: (sessionId: string, itemId: string) => Promise<{ ok: boolean }>;
  clearQueue: (sessionId: string) => Promise<{ ok: boolean }>;
  answerQuestion: (
    sessionId: string,
    answer: UserQuestionSubmitInput
  ) => Promise<{ ok: boolean; deliveredMode?: "direct" | "steer" | "followup" | "skipped"; error?: string }>;
  setPlanMode: (
    sessionId: string,
    enabled: boolean
  ) => Promise<{ ok: boolean; planMode?: boolean; error?: string }>;
  resolvePlanReview: (
    sessionId: string,
    decision: PlanReviewDecisionInput
  ) => Promise<{ ok: boolean; planMode?: boolean; error?: string }>;
  resolveActionCard: (
    sessionId: string,
    cardId: string,
    resolution: { status: "applied" | "dismissed"; actionId?: string }
  ) => Promise<{ ok: boolean; error?: string }>;
  resumeInterrupted: (sessionId: string) => Promise<{ ok: boolean; error?: string }>;
  dismissInterrupted: (sessionId: string) => Promise<{ ok: boolean; dismissed?: boolean }>;
}

export function useAgentWorkflow(
  activeSessionId: string | null,
  options: UseAgentWorkflowOptions = {}
): AgentWorkflowController {
  const { isViewingChat = true } = options;
  const restoreGeneration = useRestoreGeneration();
  const client = useOptionalVeloomClient();
  const agent = client?.agent;

  const [workflow, setWorkflow] = useState<SessionWorkflowSnapshot | null>(null);
  const [queue, setQueue] = useState<TurnInboxSnapshot>(EMPTY_QUEUE);
  const [sessionStatuses, setSessionStatuses] = useState<Record<string, SessionStatusInfo>>(EMPTY_STATUSES);
  const [interruptedSessions, setInterruptedSessions] = useState<InterruptedSessionRecord[]>([]);
  const [lastResolvedPlanReview, setLastResolvedPlanReview] = useState<ResolvedPlanReviewEvent | null>(null);

  const mountedRef = useRef(true);
  const activeSessionIdRef = useRef<string | null>(activeSessionId);
  activeSessionIdRef.current = activeSessionId;

  const workflowSeqRef = useRef(0);
  const queueSeqRef = useRef(0);
  const statusesSeqRef = useRef(0);
  const interruptedSeqRef = useRef(0);
  const livePatchedStatusSessionsRef = useRef<Set<string>>(new Set());
  const seenMarkerRef = useRef<string | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Synchronize global statuses & interrupted recovery list
  useEffect(() => {
    void restoreGeneration;
    const statusesSeq = ++statusesSeqRef.current;
    const interruptedSeq = ++interruptedSeqRef.current;
    livePatchedStatusSessionsRef.current.clear();

    if (!agent) {
      setSessionStatuses(EMPTY_STATUSES);
      setInterruptedSessions([]);
      return;
    }
    let cancelled = false;
    sharedStatusOwners += 1;

    const applyStatuses = (next: Record<string, SessionStatusInfo>) => {
      if (cancelled || !mountedRef.current) return;
      setSessionStatuses(next);
      publishSharedStatuses(next);
    };

    if (typeof agent.listSessionStatuses === "function") {
      void agent
        .listSessionStatuses()
        .then((statuses) => {
          if (cancelled || !mountedRef.current || statusesSeqRef.current !== statusesSeq) return;
          const fetched = statuses ?? EMPTY_STATUSES;
          if (livePatchedStatusSessionsRef.current.size === 0) {
            applyStatuses(fetched);
            return;
          }
          setSessionStatuses((prev) => {
            const merged: Record<string, SessionStatusInfo> = { ...fetched };
            for (const sid of livePatchedStatusSessionsRef.current) {
              const cur = prev[sid];
              if (cur) merged[sid] = cur;
            }
            publishSharedStatuses(merged);
            return merged;
          });
        })
        .catch(() => {});
    }

    if (typeof agent.listInterrupted === "function") {
      void agent
        .listInterrupted()
        .then((items) => {
          if (cancelled || !mountedRef.current || interruptedSeqRef.current !== interruptedSeq) return;
          setInterruptedSessions(Array.isArray(items) ? items : []);
        })
        .catch(() => {});
    }

    const unsubStatuses =
      typeof agent.onSessionStatusesUpdated === "function"
        ? agent.onSessionStatusesUpdated((statuses) => {
            if (cancelled || !mountedRef.current) return;
            statusesSeqRef.current += 1;
            livePatchedStatusSessionsRef.current.clear();
            applyStatuses(statuses ?? EMPTY_STATUSES);
          })
        : undefined;

    const unsubRecovery =
      typeof agent.onRecoveryUpdated === "function"
        ? agent.onRecoveryUpdated(({ items }) => {
            if (cancelled || !mountedRef.current) return;
            interruptedSeqRef.current += 1;
            setInterruptedSessions(Array.isArray(items) ? items : []);
          })
        : undefined;

    const unsubWorkflow =
      typeof agent.onWorkflowUpdated === "function"
        ? agent.onWorkflowUpdated((snapshot) => {
            if (cancelled || !mountedRef.current || !snapshot) return;
            if (snapshot.sessionId === activeSessionIdRef.current) {
              workflowSeqRef.current += 1;
              setWorkflow(snapshot);
            }
            if (snapshot.status) {
              livePatchedStatusSessionsRef.current.add(snapshot.sessionId);
              setSessionStatuses((prev) => {
                const updated = { ...prev, [snapshot.sessionId]: snapshot.status };
                publishSharedStatuses(updated);
                return updated;
              });
            }
          })
        : undefined;

    const unsubInbox =
      typeof agent.onInboxUpdated === "function"
        ? agent.onInboxUpdated(({ sessionId, snapshot }) => {
            if (cancelled || !mountedRef.current) return;
            if (sessionId === activeSessionIdRef.current) {
              queueSeqRef.current += 1;
              setQueue(snapshot ?? EMPTY_QUEUE);
            }
          })
        : undefined;

    return () => {
      cancelled = true;
      sharedStatusOwners = Math.max(0, sharedStatusOwners - 1);
      if (sharedStatusOwners === 0) {
        publishSharedStatuses(EMPTY_STATUSES);
      }
      unsubStatuses?.();
      unsubRecovery?.();
      unsubWorkflow?.();
      unsubInbox?.();
    };
  }, [agent, restoreGeneration]);

  // Fetch per-session workflow snapshot & inbox queue with stale-response guards
  useEffect(() => {
    void restoreGeneration;
    const workflowSeq = ++workflowSeqRef.current;
    const queueSeq = ++queueSeqRef.current;
    seenMarkerRef.current = null;

    if (!activeSessionId || !agent) {
      setWorkflow(null);
      setQueue(EMPTY_QUEUE);
      return;
    }

    setWorkflow((prev) => (prev?.sessionId === activeSessionId ? prev : null));
    setQueue(EMPTY_QUEUE);

    if (typeof agent.getWorkflowState === "function") {
      void agent
        .getWorkflowState(activeSessionId)
        .then((snapshot) => {
          if (
            !mountedRef.current ||
            workflowSeqRef.current !== workflowSeq ||
            activeSessionIdRef.current !== activeSessionId
          ) {
            return;
          }
          setWorkflow(snapshot);
        })
        .catch(() => {
          if (
            mountedRef.current &&
            workflowSeqRef.current === workflowSeq &&
            activeSessionIdRef.current === activeSessionId
          ) {
            setWorkflow(null);
          }
        });
    }

    if (typeof agent.getQueue === "function") {
      void agent
        .getQueue(activeSessionId)
        .then((snapshot) => {
          if (
            !mountedRef.current ||
            queueSeqRef.current !== queueSeq ||
            activeSessionIdRef.current !== activeSessionId
          ) {
            return;
          }
          setQueue(snapshot ?? EMPTY_QUEUE);
        })
        .catch(() => {
          if (
            mountedRef.current &&
            queueSeqRef.current === queueSeq &&
            activeSessionIdRef.current === activeSessionId
          ) {
            setQueue(EMPTY_QUEUE);
          }
        });
    }
  }, [activeSessionId, agent, restoreGeneration]);

  // Mark active session seen cleanly when viewing a session with unread_done
  const activeStatus = activeSessionId
    ? ((workflow?.sessionId === activeSessionId ? workflow.status : undefined) ??
      sessionStatuses[activeSessionId])
    : undefined;

  useEffect(() => {
    if (!isViewingChat || !activeSessionId || !agent || typeof agent.markSessionSeen !== "function") {
      return;
    }
    if (activeStatus?.kind !== "unread_done") return;
    const marker = `${activeSessionId}:${activeStatus.updatedAt}`;
    if (seenMarkerRef.current === marker) return;
    seenMarkerRef.current = marker;

    const targetSessionId = activeSessionId;
    void agent
      .markSessionSeen(targetSessionId)
      .then((res) => {
        if (!mountedRef.current || !res?.ok || !res.status) return;
        livePatchedStatusSessionsRef.current.add(targetSessionId);
        setSessionStatuses((prev) => {
          const updated = { ...prev, [targetSessionId]: res.status };
          publishSharedStatuses(updated);
          return updated;
        });
        if (activeSessionIdRef.current === targetSessionId) {
          setWorkflow((prev) =>
            prev && prev.sessionId === targetSessionId ? { ...prev, status: res.status } : prev
          );
        }
      })
      .catch(() => {
        if (seenMarkerRef.current === marker) seenMarkerRef.current = null;
      });
  }, [isViewingChat, activeSessionId, activeStatus?.kind, activeStatus?.updatedAt, agent]);

  const applyWorkflowResult = useCallback((sessionId: string, snapshot?: SessionWorkflowSnapshot) => {
    if (!mountedRef.current || !snapshot) return;
    if (activeSessionIdRef.current === sessionId) {
      workflowSeqRef.current += 1;
      setWorkflow(snapshot);
    }
    if (snapshot.status) {
      livePatchedStatusSessionsRef.current.add(sessionId);
      setSessionStatuses((prev) => {
        const updated = { ...prev, [sessionId]: snapshot.status };
        publishSharedStatuses(updated);
        return updated;
      });
    }
  }, []);

  const applyQueueResult = useCallback((sessionId: string, snapshot?: TurnInboxSnapshot) => {
    if (!mountedRef.current || !snapshot) return;
    if (activeSessionIdRef.current === sessionId) {
      queueSeqRef.current += 1;
      setQueue(snapshot);
    }
  }, []);

  const steer = useCallback(
    async (sessionId: string, text: string, attachments?: PromptAttachment[]) => {
      if (!agent || typeof agent.steer !== "function") return { ok: false, error: "unavailable" };
      const res = attachments?.length
        ? await agent.steer(sessionId, text, attachments)
        : await agent.steer(sessionId, text);
      if (res?.snapshot) applyQueueResult(sessionId, res.snapshot);
      return { ok: Boolean(res?.ok), error: res?.error };
    },
    [agent, applyQueueResult]
  );

  const queueFollowup = useCallback(
    async (sessionId: string, text: string, attachments?: PromptAttachment[], replay?: ReplaySelection) => {
      if (!agent || typeof agent.queueFollowup !== "function") return { ok: false, error: "unavailable" };
      const res = replay
        ? await agent.queueFollowup(sessionId, text, attachments, replay)
        : attachments?.length
          ? await agent.queueFollowup(sessionId, text, attachments)
          : await agent.queueFollowup(sessionId, text);
      if (res?.snapshot) applyQueueResult(sessionId, res.snapshot);
      return { ok: Boolean(res?.ok), error: res?.error };
    },
    [agent, applyQueueResult]
  );

  const editQueued = useCallback(
    async (sessionId: string, itemId: string, text: string) => {
      if (!agent || typeof agent.editQueued !== "function") return { ok: false, error: "unavailable" };
      const res = await agent.editQueued(sessionId, itemId, text);
      if (res?.snapshot) applyQueueResult(sessionId, res.snapshot);
      return { ok: Boolean(res?.ok), error: res?.error };
    },
    [agent, applyQueueResult]
  );

  const promoteQueued = useCallback(
    async (sessionId: string, itemId: string) => {
      if (!agent || typeof agent.promoteQueued !== "function") return { ok: false, error: "unavailable" };
      const res = await agent.promoteQueued(sessionId, itemId);
      if (res?.snapshot) applyQueueResult(sessionId, res.snapshot);
      return { ok: Boolean(res?.ok), error: res?.error };
    },
    [agent, applyQueueResult]
  );

  const removeQueued = useCallback(
    async (sessionId: string, itemId: string) => {
      if (!agent || typeof agent.removeQueued !== "function") return { ok: false };
      const res = await agent.removeQueued(sessionId, itemId);
      if (res?.snapshot) applyQueueResult(sessionId, res.snapshot);
      return { ok: Boolean(res?.ok) };
    },
    [agent, applyQueueResult]
  );

  const clearQueue = useCallback(
    async (sessionId: string) => {
      if (!agent || typeof agent.clearQueue !== "function") return { ok: false };
      const res = await agent.clearQueue(sessionId);
      if (res?.snapshot) applyQueueResult(sessionId, res.snapshot);
      return { ok: Boolean(res?.ok) };
    },
    [agent, applyQueueResult]
  );

  const answerQuestion = useCallback(
    async (sessionId: string, answer: UserQuestionSubmitInput) => {
      if (!agent || typeof agent.answerQuestion !== "function") return { ok: false, error: "unavailable" };
      const res = await agent.answerQuestion(sessionId, answer);
      if (res?.snapshot) applyWorkflowResult(sessionId, res.snapshot);
      return { ok: Boolean(res?.ok), deliveredMode: res?.deliveredMode, error: res?.error };
    },
    [agent, applyWorkflowResult]
  );

  const setPlanMode = useCallback(
    async (sessionId: string, enabled: boolean) => {
      if (!agent || typeof agent.setPlanMode !== "function") return { ok: false, error: "unavailable" };
      const res = await agent.setPlanMode(sessionId, enabled);
      if (res?.snapshot) applyWorkflowResult(sessionId, res.snapshot);
      return { ok: Boolean(res?.ok), planMode: res?.planMode, error: res?.error };
    },
    [agent, applyWorkflowResult]
  );

  const resolvePlanReview = useCallback(
    async (sessionId: string, decision: PlanReviewDecisionInput) => {
      if (!agent || typeof agent.resolvePlanReview !== "function") {
        return { ok: false, error: "unavailable" };
      }
      const res = await agent.resolvePlanReview(sessionId, decision);
      if (res?.snapshot) applyWorkflowResult(sessionId, res.snapshot);
      if (res?.ok && mountedRef.current && decision.reviewId) {
        setLastResolvedPlanReview({
          sessionId,
          reviewId: decision.reviewId,
          status: decision.action === "approve" ? "approved" : "dismissed",
        });
      }
      return { ok: Boolean(res?.ok), planMode: res?.planMode, error: res?.error };
    },
    [agent, applyWorkflowResult]
  );

  const resolveActionCard = useCallback(
    async (
      sessionId: string,
      cardId: string,
      resolution: { status: "applied" | "dismissed"; actionId?: string }
    ) => {
      if (!agent || typeof agent.resolveActionCard !== "function") {
        return { ok: false, error: "unavailable" };
      }
      const res = await agent.resolveActionCard(sessionId, cardId, resolution);
      if (res?.snapshot) applyWorkflowResult(sessionId, res.snapshot);
      return { ok: Boolean(res?.ok), error: res?.error };
    },
    [agent, applyWorkflowResult]
  );

  const resumeInterrupted = useCallback(
    async (sessionId: string) => {
      if (!agent || typeof agent.resumeInterrupted !== "function") {
        return { ok: false, error: "unavailable" };
      }
      const res = await agent.resumeInterrupted(sessionId);
      if (res?.ok && mountedRef.current) {
        interruptedSeqRef.current += 1;
        setInterruptedSessions((prev) => prev.filter((item) => item.sessionId !== sessionId));
      }
      return { ok: Boolean(res?.ok), error: res?.error };
    },
    [agent]
  );

  const dismissInterrupted = useCallback(
    async (sessionId: string) => {
      if (!agent || typeof agent.dismissInterrupted !== "function") return { ok: false };
      const res = await agent.dismissInterrupted(sessionId);
      if (res?.ok && mountedRef.current) {
        interruptedSeqRef.current += 1;
        setInterruptedSessions((prev) => prev.filter((item) => item.sessionId !== sessionId));
      }
      return { ok: Boolean(res?.ok), dismissed: res?.dismissed };
    },
    [agent]
  );

  const activeInterrupted = useMemo(
    () =>
      activeSessionId
        ? (interruptedSessions.find((item) => item.sessionId === activeSessionId) ?? null)
        : null,
    [activeSessionId, interruptedSessions]
  );

  return useMemo<AgentWorkflowController>(
    () => ({
      workflow: workflow?.sessionId === activeSessionId ? workflow : null,
      queue,
      sessionStatuses,
      interruptedSessions,
      activeInterrupted,
      lastResolvedPlanReview,
      steer,
      queueFollowup,
      editQueued,
      promoteQueued,
      removeQueued,
      clearQueue,
      answerQuestion,
      setPlanMode,
      resolvePlanReview,
      resolveActionCard,
      resumeInterrupted,
      dismissInterrupted,
    }),
    [
      workflow,
      activeSessionId,
      queue,
      sessionStatuses,
      interruptedSessions,
      activeInterrupted,
      lastResolvedPlanReview,
      steer,
      queueFollowup,
      editQueued,
      promoteQueued,
      removeQueued,
      clearQueue,
      answerQuestion,
      setPlanMode,
      resolvePlanReview,
      resolveActionCard,
      resumeInterrupted,
      dismissInterrupted,
    ]
  );
}

/**
 * Observes live F06 session statuses from the shared workflow store when mounted inside App,
 * or subscribes directly when rendered standalone.
 */
export function useAgentSessionStatuses(
  override?: Record<string, SessionStatusInfo>
): Record<string, SessionStatusInfo> {
  const client = useOptionalVeloomClient();
  const shared = useSyncExternalStore(
    subscribeSharedStatuses,
    getSharedStatusesSnapshot,
    getSharedStatusesSnapshot
  );
  const [fallback, setFallback] = useState<Record<string, SessionStatusInfo>>(EMPTY_STATUSES);

  useEffect(() => {
    if (override || sharedStatusOwners > 0 || !client?.agent) return;
    let cancelled = false;
    let seq = 0;
    const fetchSeq = ++seq;
    if (typeof client.agent.listSessionStatuses === "function") {
      void client.agent
        .listSessionStatuses()
        .then((statuses) => {
          if (!cancelled && seq === fetchSeq) setFallback(statuses ?? EMPTY_STATUSES);
        })
        .catch(() => {});
    }
    const unsub =
      typeof client.agent.onSessionStatusesUpdated === "function"
        ? client.agent.onSessionStatusesUpdated((statuses) => {
            if (!cancelled) {
              seq += 1;
              setFallback(statuses ?? EMPTY_STATUSES);
            }
          })
        : undefined;
    return () => {
      cancelled = true;
      unsub?.();
    };
  }, [override, client]);

  if (override) return override;
  return sharedStatusOwners > 0 ? shared : fallback;
}
