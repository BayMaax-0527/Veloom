import type {
  BackgroundJobOutputReadResult,
  BackgroundJobSummary,
  SessionTrajectorySummary,
  SidechatCreateInput,
  SidechatMessage,
  SidechatStreamEvent,
  SidechatThread,
} from "@veloom/shared";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useOptionalVeloomClient } from "../services/VeloomClient.js";

export type ChatCanvasViewMode = "chat" | "trajectory";

export interface AgentPowerToolsHeaderState {
  activeSessionId: string | null;
  chatViewMode: ChatCanvasViewMode;
  setChatViewMode: (mode: ChatCanvasViewMode) => void;
  activityPanelOpen: boolean;
  setActivityPanelOpen: (open: boolean) => void;
  toggleActivityPanel: () => void;
  runningJobsCount: number;
  runningSidechatsCount: number;
  runningSubagentsCount: number;
  totalJobsCount: number;
  totalSidechatsCount: number;
  totalSubagentsCount: number;
}

const NOOP = () => {};

const DEFAULT_HEADER_STATE: AgentPowerToolsHeaderState = {
  activeSessionId: null,
  chatViewMode: "chat",
  setChatViewMode: NOOP,
  activityPanelOpen: false,
  setActivityPanelOpen: NOOP,
  toggleActivityPanel: NOOP,
  runningJobsCount: 0,
  runningSidechatsCount: 0,
  runningSubagentsCount: 0,
  totalJobsCount: 0,
  totalSidechatsCount: 0,
  totalSubagentsCount: 0,
};

// Shared reactive bridge so AppTitlebar can coordinate with AppChatMainStage without modifying App.tsx
let sharedHeaderState: AgentPowerToolsHeaderState = DEFAULT_HEADER_STATE;
let sharedHeaderOwners = 0;
const headerListeners = new Set<() => void>();

function publishSharedHeaderState(next: AgentPowerToolsHeaderState): void {
  sharedHeaderState = next;
  for (const listener of headerListeners) listener();
}

function subscribeSharedHeaderState(listener: () => void): () => void {
  headerListeners.add(listener);
  return () => {
    headerListeners.delete(listener);
  };
}

function getSharedHeaderStateSnapshot(): AgentPowerToolsHeaderState {
  return sharedHeaderState;
}

export function useAgentPowerToolsHeaderState(): AgentPowerToolsHeaderState {
  return useSyncExternalStore(
    subscribeSharedHeaderState,
    getSharedHeaderStateSnapshot,
    getSharedHeaderStateSnapshot
  );
}

function upsertSidechatThread(threads: SidechatThread[], next: SidechatThread): SidechatThread[] {
  const idx = threads.findIndex((item) => item.id === next.id);
  if (idx < 0) return [next, ...threads];
  const copy = [...threads];
  copy[idx] = next;
  return copy;
}

function appendOrUpdateMessage(
  messages: SidechatMessage[],
  messageId: string,
  updater: (existing: SidechatMessage | undefined) => SidechatMessage
): SidechatMessage[] {
  const idx = messages.findIndex((m) => m.id === messageId);
  if (idx < 0) return [...messages, updater(undefined)];
  const copy = [...messages];
  copy[idx] = updater(copy[idx]);
  return copy;
}

/**
 * Pure reducer applying live SidechatStreamEvent updates for a given active session.
 */
export function applySidechatStreamEvent(
  threads: SidechatThread[],
  event: SidechatStreamEvent,
  activeSessionId: string | null
): SidechatThread[] {
  if (!activeSessionId) return threads;

  switch (event.type) {
    case "thread_created":
    case "thread_updated":
      if (event.thread.parentSessionId !== activeSessionId) return threads;
      return upsertSidechatThread(threads, event.thread);

    case "thread_closed":
      if (event.parentSessionId !== activeSessionId) return threads;
      return threads.filter((item) => item.id !== event.sidechatId);

    case "message_started":
      if (event.parentSessionId !== activeSessionId) return threads;
      return threads.map((thread) => {
        if (thread.id !== event.sidechatId) return thread;
        return {
          ...thread,
          running: true,
          updatedAt: Date.now(),
          messages: appendOrUpdateMessage(thread.messages, event.messageId, (existing) =>
            existing
              ? { ...existing, status: "streaming" }
              : {
                  id: event.messageId,
                  role: "assistant",
                  content: "",
                  thought: "",
                  createdAt: Date.now(),
                  status: "streaming",
                }
          ),
        };
      });

    case "text_delta":
      if (event.parentSessionId !== activeSessionId || !event.text) return threads;
      return threads.map((thread) => {
        if (thread.id !== event.sidechatId) return thread;
        return {
          ...thread,
          running: true,
          updatedAt: Date.now(),
          messages: appendOrUpdateMessage(thread.messages, event.messageId, (existing) =>
            existing
              ? { ...existing, content: existing.content + event.text, status: "streaming" }
              : {
                  id: event.messageId,
                  role: "assistant",
                  content: event.text,
                  createdAt: Date.now(),
                  status: "streaming",
                }
          ),
        };
      });

    case "thought_delta":
      if (event.parentSessionId !== activeSessionId || !event.text) return threads;
      return threads.map((thread) => {
        if (thread.id !== event.sidechatId) return thread;
        return {
          ...thread,
          running: true,
          updatedAt: Date.now(),
          messages: appendOrUpdateMessage(thread.messages, event.messageId, (existing) =>
            existing
              ? {
                  ...existing,
                  thought: (existing.thought ?? "") + event.text,
                  status: "streaming",
                }
              : {
                  id: event.messageId,
                  role: "assistant",
                  content: "",
                  thought: event.text,
                  createdAt: Date.now(),
                  status: "streaming",
                }
          ),
        };
      });

    case "message_completed":
      if (event.parentSessionId !== activeSessionId) return threads;
      return threads.map((thread) => {
        if (thread.id !== event.sidechatId) return thread;
        return {
          ...thread,
          running: false,
          updatedAt: Date.now(),
          messages: appendOrUpdateMessage(thread.messages, event.message.id, () => event.message),
        };
      });

    case "message_error":
      if (event.parentSessionId !== activeSessionId) return threads;
      return threads.map((thread) => {
        if (thread.id !== event.sidechatId) return thread;
        const msgId = event.messageId ?? `side-err-${Date.now()}`;
        return {
          ...thread,
          running: false,
          updatedAt: Date.now(),
          messages: appendOrUpdateMessage(thread.messages, msgId, (existing) =>
            existing
              ? { ...existing, status: "error", error: event.error }
              : {
                  id: msgId,
                  role: "assistant",
                  content: "",
                  createdAt: Date.now(),
                  status: "error",
                  error: event.error,
                }
          ),
        };
      });
  }
}

export interface AgentPowerToolsController {
  jobs: BackgroundJobSummary[];
  runningJobsCount: number;
  sidechats: SidechatThread[];
  runningSidechatsCount: number;
  trajectory: SessionTrajectorySummary | null;
  trajectoryLoading: boolean;
  trajectoryError: string | null;
  chatViewMode: ChatCanvasViewMode;
  setChatViewMode: (mode: ChatCanvasViewMode) => void;
  activityPanelOpen: boolean;
  setActivityPanelOpen: (open: boolean) => void;
  toggleActivityPanel: () => void;
  refreshJobs: () => Promise<void>;
  getJobOutput: (
    jobId: string,
    offset?: number,
    maxBytes?: number
  ) => Promise<BackgroundJobOutputReadResult | null>;
  killJob: (jobId: string) => Promise<{ ok: boolean; job?: BackgroundJobSummary; error?: string }>;
  createSidechat: (
    input: Omit<SidechatCreateInput, "parentSessionId"> & { parentSessionId?: string }
  ) => Promise<{ ok: boolean; thread?: SidechatThread; error?: string }>;
  sendSidechatMessage: (
    sidechatId: string,
    text: string
  ) => Promise<{ ok: boolean; thread?: SidechatThread; error?: string }>;
  stopSidechat: (sidechatId: string) => Promise<{ ok: boolean; stopped: boolean }>;
  closeSidechat: (sidechatId: string) => Promise<{ ok: boolean; closed: boolean }>;
  refreshTrajectory: () => Promise<void>;
}

export interface AgentPowerToolsExternalCounts {
  runningSubagentsCount?: number;
  totalSubagentsCount?: number;
}

export function useAgentPowerTools(
  activeSessionId: string | null,
  externalCounts?: AgentPowerToolsExternalCounts,
  restoreGeneration = 0
): AgentPowerToolsController {
  const client = useOptionalVeloomClient();
  const agent = client?.agent;
  const [restoreTick, setRestoreTick] = useState(0);

  const [jobs, setJobs] = useState<BackgroundJobSummary[]>([]);
  const [sidechats, setSidechats] = useState<SidechatThread[]>([]);
  const [trajectory, setTrajectory] = useState<SessionTrajectorySummary | null>(null);
  const [trajectoryLoading, setTrajectoryLoading] = useState(false);
  const [trajectoryError, setTrajectoryError] = useState<string | null>(null);
  const [chatViewMode, setChatViewModeState] = useState<ChatCanvasViewMode>("chat");
  const [activityPanelOpen, setActivityPanelOpenState] = useState(false);

  const mountedRef = useRef(true);
  const activeSessionIdRef = useRef<string | null>(activeSessionId);
  activeSessionIdRef.current = activeSessionId;
  const sidechatsRef = useRef<SidechatThread[]>([]);

  const jobsSeqRef = useRef(0);
  const sidechatsSeqRef = useRef(0);
  const trajectorySeqRef = useRef(0);

  const updateSidechats = useCallback(
    (updater: SidechatThread[] | ((prev: SidechatThread[]) => SidechatThread[])) => {
      if (typeof updater === "function") {
        const next = updater(sidechatsRef.current);
        sidechatsRef.current = next;
        setSidechats(next);
        return;
      }
      sidechatsRef.current = updater;
      setSidechats(updater);
    },
    []
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const setChatViewMode = useCallback((mode: ChatCanvasViewMode) => {
    setChatViewModeState(mode);
  }, []);

  const setActivityPanelOpen = useCallback((open: boolean) => {
    setActivityPanelOpenState(open);
  }, []);

  const toggleActivityPanel = useCallback(() => {
    setActivityPanelOpenState((prev) => !prev);
  }, []);

  // Subscribe to global background jobs & sidechat stream events
  useEffect(() => {
    if (!agent) return;
    let cancelled = false;

    const unsubJobs =
      typeof agent.onJobsUpdated === "function"
        ? agent.onJobsUpdated((payload) => {
            if (cancelled || !mountedRef.current) return;
            const currentSid = activeSessionIdRef.current;
            if (!currentSid) {
              jobsSeqRef.current += 1;
              setJobs([]);
              return;
            }
            if (payload.sessionId && payload.sessionId !== currentSid) return;
            const incoming = Array.isArray(payload.jobs) ? payload.jobs : [];
            const filtered = payload.sessionId
              ? incoming
              : incoming.filter((job) => job.sessionId === currentSid);
            jobsSeqRef.current += 1;
            setJobs(filtered);
          })
        : undefined;

    const unsubSidechat =
      typeof agent.onSidechatEvent === "function"
        ? agent.onSidechatEvent((event) => {
            if (cancelled || !mountedRef.current) return;
            const currentSid = activeSessionIdRef.current;
            const eventParentSid =
              event.type === "thread_created" || event.type === "thread_updated"
                ? event.thread.parentSessionId
                : event.parentSessionId;
            if (!currentSid || eventParentSid !== currentSid) return;
            const isThreadMutation =
              event.type === "thread_created" ||
              event.type === "thread_updated" ||
              event.type === "thread_closed";
            const hasTargetThread =
              !isThreadMutation && sidechatsRef.current.some((thread) => thread.id === event.sidechatId);
            if (isThreadMutation || hasTargetThread) {
              sidechatsSeqRef.current += 1;
            }
            updateSidechats((prev) => applySidechatStreamEvent(prev, event, currentSid));
          })
        : undefined;

    const unsubRestore =
      typeof client?.chat?.onEvent === "function"
        ? client.chat.onEvent((ev) => {
            if (cancelled || !mountedRef.current) return;
            if (ev.type === "app_state_restored") {
              setRestoreTick((tick) => tick + 1);
            }
          })
        : undefined;

    return () => {
      cancelled = true;
      unsubJobs?.();
      unsubSidechat?.();
      unsubRestore?.();
    };
  }, [agent, client, updateSidechats]);

  // Fetch per-session jobs & sidechats and reset view/trajectory on session switch
  useEffect(() => {
    if (restoreTick < 0) return;
    const jobsSeq = ++jobsSeqRef.current;
    const sidechatsSeq = ++sidechatsSeqRef.current;
    trajectorySeqRef.current += 1;

    setChatViewModeState("chat");
    setTrajectory(null);
    setTrajectoryLoading(false);
    setTrajectoryError(null);

    if (!activeSessionId) {
      setJobs([]);
      updateSidechats([]);
      setActivityPanelOpenState(false);
      return;
    }

    setJobs((prev) => (prev.length > 0 && prev[0]?.sessionId === activeSessionId ? prev : []));
    updateSidechats((prev) => (prev.length > 0 && prev[0]?.parentSessionId === activeSessionId ? prev : []));

    if (!agent) return;

    if (typeof agent.listJobs === "function") {
      void agent
        .listJobs(activeSessionId)
        .then((list) => {
          if (
            !mountedRef.current ||
            jobsSeqRef.current !== jobsSeq ||
            activeSessionIdRef.current !== activeSessionId
          ) {
            return;
          }
          setJobs(Array.isArray(list) ? list : []);
        })
        .catch(() => {
          if (
            mountedRef.current &&
            jobsSeqRef.current === jobsSeq &&
            activeSessionIdRef.current === activeSessionId
          ) {
            setJobs([]);
          }
        });
    }

    if (typeof agent.listSidechats === "function") {
      void agent
        .listSidechats(activeSessionId)
        .then((list) => {
          if (
            !mountedRef.current ||
            sidechatsSeqRef.current !== sidechatsSeq ||
            activeSessionIdRef.current !== activeSessionId
          ) {
            return;
          }
          updateSidechats(Array.isArray(list) ? list : []);
        })
        .catch(() => {
          if (
            mountedRef.current &&
            sidechatsSeqRef.current === sidechatsSeq &&
            activeSessionIdRef.current === activeSessionId
          ) {
            updateSidechats([]);
          }
        });
    }
  }, [activeSessionId, agent, updateSidechats, restoreTick]);

  const fetchTrajectory = useCallback(
    async (sessionId: string) => {
      if (!agent || typeof agent.getTrajectory !== "function") return;
      const seq = ++trajectorySeqRef.current;
      setTrajectoryLoading(true);
      setTrajectoryError(null);
      try {
        const result = await agent.getTrajectory(sessionId);
        if (
          !mountedRef.current ||
          trajectorySeqRef.current !== seq ||
          activeSessionIdRef.current !== sessionId
        ) {
          return;
        }
        setTrajectory(result ?? null);
      } catch (err) {
        if (
          !mountedRef.current ||
          trajectorySeqRef.current !== seq ||
          activeSessionIdRef.current !== sessionId
        ) {
          return;
        }
        setTrajectoryError(err instanceof Error ? err.message : String(err));
      } finally {
        if (
          mountedRef.current &&
          trajectorySeqRef.current === seq &&
          activeSessionIdRef.current === sessionId
        ) {
          setTrajectoryLoading(false);
        }
      }
    },
    [agent]
  );

  // Lazy-fetch trajectory ONLY when viewing Trajectory mode
  useEffect(() => {
    if (chatViewMode !== "trajectory" || !activeSessionId || !agent) return;
    void fetchTrajectory(activeSessionId);
  }, [chatViewMode, activeSessionId, agent, fetchTrajectory]);

  const refreshTrajectory = useCallback(async () => {
    const sid = activeSessionIdRef.current;
    if (!sid) return;
    await fetchTrajectory(sid);
  }, [fetchTrajectory]);

  const refreshJobs = useCallback(async () => {
    const sid = activeSessionIdRef.current;
    if (!sid || !agent || typeof agent.listJobs !== "function") return;
    const seq = ++jobsSeqRef.current;
    try {
      const list = await agent.listJobs(sid);
      if (!mountedRef.current || jobsSeqRef.current !== seq || activeSessionIdRef.current !== sid) return;
      setJobs(Array.isArray(list) ? list : []);
    } catch {
      // Keep last known jobs snapshot on transient refresh failure
    }
  }, [agent]);

  const getJobOutput = useCallback(
    async (
      jobId: string,
      offset?: number,
      maxBytes?: number
    ): Promise<BackgroundJobOutputReadResult | null> => {
      if (!agent || typeof agent.getJobOutput !== "function") return null;
      return await agent.getJobOutput(jobId, offset, maxBytes);
    },
    [agent]
  );

  const killJob = useCallback(
    async (jobId: string): Promise<{ ok: boolean; job?: BackgroundJobSummary; error?: string }> => {
      if (!agent || typeof agent.killJob !== "function") return { ok: false, error: "unavailable" };
      const res = await agent.killJob(jobId);
      if (mountedRef.current && res?.ok && res.job && res.job.sessionId === activeSessionIdRef.current) {
        jobsSeqRef.current += 1;
        setJobs((prev) => prev.map((item) => (item.id === res.job!.id ? res.job! : item)));
      }
      return res ?? { ok: false };
    },
    [agent]
  );

  const createSidechat = useCallback(
    async (
      input: Omit<SidechatCreateInput, "parentSessionId"> & { parentSessionId?: string }
    ): Promise<{ ok: boolean; thread?: SidechatThread; error?: string }> => {
      if (!agent || typeof agent.createSidechat !== "function") {
        return { ok: false, error: "unavailable" };
      }
      const parentSessionId = input.parentSessionId ?? activeSessionIdRef.current;
      if (!parentSessionId) return { ok: false, error: "parentSessionId is required" };
      const res = await agent.createSidechat({ ...input, parentSessionId });
      if (
        mountedRef.current &&
        res?.ok &&
        res.thread &&
        res.thread.parentSessionId === activeSessionIdRef.current
      ) {
        sidechatsSeqRef.current += 1;
        updateSidechats((prev) => upsertSidechatThread(prev, res.thread!));
      }
      return res ?? { ok: false };
    },
    [agent, updateSidechats]
  );

  const sendSidechatMessage = useCallback(
    async (
      sidechatId: string,
      text: string
    ): Promise<{ ok: boolean; thread?: SidechatThread; error?: string }> => {
      if (!agent || typeof agent.sendSidechatMessage !== "function") {
        return { ok: false, error: "unavailable" };
      }
      const res = await agent.sendSidechatMessage(sidechatId, text);
      if (mountedRef.current && res?.thread && res.thread.parentSessionId === activeSessionIdRef.current) {
        sidechatsSeqRef.current += 1;
        updateSidechats((prev) => upsertSidechatThread(prev, res.thread!));
      }
      return res ?? { ok: false };
    },
    [agent, updateSidechats]
  );

  const stopSidechat = useCallback(
    async (sidechatId: string): Promise<{ ok: boolean; stopped: boolean }> => {
      if (!agent || typeof agent.stopSidechat !== "function") return { ok: false, stopped: false };
      return (await agent.stopSidechat(sidechatId)) ?? { ok: false, stopped: false };
    },
    [agent]
  );

  const closeSidechat = useCallback(
    async (sidechatId: string): Promise<{ ok: boolean; closed: boolean }> => {
      if (!agent || typeof agent.closeSidechat !== "function") return { ok: false, closed: false };
      const res = await agent.closeSidechat(sidechatId);
      if (mountedRef.current && res?.ok) {
        sidechatsSeqRef.current += 1;
        updateSidechats((prev) => prev.filter((item) => item.id !== sidechatId));
      }
      return res ?? { ok: false, closed: false };
    },
    [agent, updateSidechats]
  );

  const runningJobsCount = useMemo(() => jobs.filter((job) => job.status === "running").length, [jobs]);
  const runningSidechatsCount = useMemo(
    () => sidechats.filter((thread) => thread.running).length,
    [sidechats]
  );

  // Sync header bridge store for AppTitlebar
  useEffect(() => {
    sharedHeaderOwners += 1;
    return () => {
      sharedHeaderOwners = Math.max(0, sharedHeaderOwners - 1);
      if (sharedHeaderOwners === 0) {
        publishSharedHeaderState(DEFAULT_HEADER_STATE);
      }
    };
  }, []);

  const runningSubagentsCount = Math.max(0, externalCounts?.runningSubagentsCount ?? 0);
  const totalSubagentsCount = Math.max(0, externalCounts?.totalSubagentsCount ?? 0);

  useEffect(() => {
    publishSharedHeaderState({
      activeSessionId,
      chatViewMode,
      setChatViewMode,
      activityPanelOpen,
      setActivityPanelOpen,
      toggleActivityPanel,
      runningJobsCount,
      runningSidechatsCount,
      runningSubagentsCount,
      totalJobsCount: jobs.length,
      totalSidechatsCount: sidechats.length,
      totalSubagentsCount,
    });
  }, [
    activeSessionId,
    chatViewMode,
    setChatViewMode,
    activityPanelOpen,
    setActivityPanelOpen,
    toggleActivityPanel,
    runningJobsCount,
    runningSidechatsCount,
    runningSubagentsCount,
    jobs.length,
    sidechats.length,
    totalSubagentsCount,
  ]);

  return useMemo<AgentPowerToolsController>(
    () => ({
      jobs,
      runningJobsCount,
      sidechats,
      runningSidechatsCount,
      trajectory: trajectory?.sessionId === activeSessionId ? trajectory : null,
      trajectoryLoading,
      trajectoryError,
      chatViewMode,
      setChatViewMode,
      activityPanelOpen,
      setActivityPanelOpen,
      toggleActivityPanel,
      refreshJobs,
      getJobOutput,
      killJob,
      createSidechat,
      sendSidechatMessage,
      stopSidechat,
      closeSidechat,
      refreshTrajectory,
    }),
    [
      jobs,
      runningJobsCount,
      sidechats,
      runningSidechatsCount,
      trajectory,
      activeSessionId,
      trajectoryLoading,
      trajectoryError,
      chatViewMode,
      setChatViewMode,
      activityPanelOpen,
      setActivityPanelOpen,
      toggleActivityPanel,
      refreshJobs,
      getJobOutput,
      killJob,
      createSidechat,
      sendSidechatMessage,
      stopSidechat,
      closeSidechat,
      refreshTrajectory,
    ]
  );
}
