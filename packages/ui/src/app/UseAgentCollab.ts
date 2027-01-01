import type {
  AgentTeamBoardState,
  SessionGoalState,
  SessionGoalUpdatePatch,
  SessionReferenceCandidate,
  SubagentSummary,
} from "@veloom/shared";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useOptionalVeloomClient } from "../services/VeloomClient.js";

function emptyTeamBoard(sessionId: string | null): AgentTeamBoardState {
  return {
    sessionId: sessionId ?? "",
    enabled: false,
    tasks: [],
  };
}

function upsertSubagent(list: SubagentSummary[], next: SubagentSummary): SubagentSummary[] {
  const idx = list.findIndex((item) => item.id === next.id);
  if (idx < 0) return [next, ...list];
  const copy = [...list];
  copy[idx] = next;
  return copy;
}

export interface AgentCollabController {
  subagents: SubagentSummary[];
  runningSubagentsCount: number;
  teamBoard: AgentTeamBoardState;
  goal: SessionGoalState | null;
  refreshSubagents: () => Promise<void>;
  interruptSubagent: (agentId: string) => Promise<{ ok: boolean; agent?: SubagentSummary; error?: string }>;
  sendSubagentMessage: (
    agentId: string,
    text: string
  ) => Promise<{ ok: boolean; agent?: SubagentSummary; error?: string }>;
  setTeamMode: (
    sessionId: string,
    enabled: boolean
  ) => Promise<{ ok: boolean; board: AgentTeamBoardState; error?: string }>;
  listSessionCandidates: (query?: string, excludeSessionId?: string) => Promise<SessionReferenceCandidate[]>;
  createGoal: (
    sessionId: string,
    objective: string,
    maxRounds?: number
  ) => Promise<{ ok: boolean; goal?: SessionGoalState; error?: string }>;
  updateGoal: (
    sessionId: string,
    patch: SessionGoalUpdatePatch
  ) => Promise<{ ok: boolean; goal?: SessionGoalState; error?: string }>;
  pauseGoal: (sessionId: string) => Promise<{ ok: boolean; goal?: SessionGoalState; error?: string }>;
  resumeGoal: (sessionId: string) => Promise<{ ok: boolean; goal?: SessionGoalState; error?: string }>;
  clearGoal: (sessionId: string) => Promise<{ ok: boolean; cleared: boolean }>;
}

export function useAgentCollab(activeSessionId: string | null, restoreGeneration = 0): AgentCollabController {
  const client = useOptionalVeloomClient();
  const agent = client?.agent;
  const [restoreTick, setRestoreTick] = useState(0);

  const [subagents, setSubagents] = useState<SubagentSummary[]>([]);
  const [teamBoard, setTeamBoard] = useState<AgentTeamBoardState>(() => emptyTeamBoard(activeSessionId));
  const [goal, setGoal] = useState<SessionGoalState | null>(null);

  const mountedRef = useRef(true);
  const activeSessionIdRef = useRef<string | null>(activeSessionId);
  activeSessionIdRef.current = activeSessionId;

  const subagentsSeqRef = useRef(0);
  const teamBoardSeqRef = useRef(0);
  const goalSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Subscribe to push updates for subagents, agent team board, and continuous goal
  useEffect(() => {
    if (!agent) return;
    let cancelled = false;

    const unsubSubagents =
      typeof agent.onSubagentsUpdated === "function"
        ? agent.onSubagentsUpdated((payload) => {
            if (cancelled || !mountedRef.current) return;
            const currentSid = activeSessionIdRef.current;
            if (!currentSid || payload.parentSessionId !== currentSid) return;
            subagentsSeqRef.current += 1;
            setSubagents(Array.isArray(payload.subagents) ? payload.subagents : []);
          })
        : undefined;

    const unsubTeamBoard =
      typeof agent.onTeamBoardUpdated === "function"
        ? agent.onTeamBoardUpdated((board) => {
            if (cancelled || !mountedRef.current) return;
            const currentSid = activeSessionIdRef.current;
            if (!currentSid || !board || board.sessionId !== currentSid) return;
            teamBoardSeqRef.current += 1;
            setTeamBoard(board);
          })
        : undefined;

    const unsubGoal =
      typeof agent.onGoalUpdated === "function"
        ? agent.onGoalUpdated((payload) => {
            if (cancelled || !mountedRef.current) return;
            const currentSid = activeSessionIdRef.current;
            if (!currentSid || payload.sessionId !== currentSid) return;
            goalSeqRef.current += 1;
            setGoal(payload.goal ?? null);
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
      unsubSubagents?.();
      unsubTeamBoard?.();
      unsubGoal?.();
      unsubRestore?.();
    };
  }, [agent, client]);

  // Fetch per-session subagents, team board, and goal with stale-session sequence guards
  useEffect(() => {
    if (restoreTick < 0) return;
    const subSeq = ++subagentsSeqRef.current;
    const teamSeq = ++teamBoardSeqRef.current;
    const goalSeq = ++goalSeqRef.current;

    if (!activeSessionId) {
      setSubagents([]);
      setTeamBoard(emptyTeamBoard(null));
      setGoal(null);
      return;
    }

    setSubagents((prev) => (prev.length > 0 && prev[0]?.parentSessionId === activeSessionId ? prev : []));
    setTeamBoard((prev) => (prev.sessionId === activeSessionId ? prev : emptyTeamBoard(activeSessionId)));
    setGoal((prev) => (prev?.sessionId === activeSessionId ? prev : null));

    if (!agent) return;

    if (typeof agent.listSubagents === "function") {
      void agent
        .listSubagents(activeSessionId)
        .then((list) => {
          if (
            !mountedRef.current ||
            subagentsSeqRef.current !== subSeq ||
            activeSessionIdRef.current !== activeSessionId
          ) {
            return;
          }
          setSubagents(Array.isArray(list) ? list : []);
        })
        .catch(() => {
          if (
            mountedRef.current &&
            subagentsSeqRef.current === subSeq &&
            activeSessionIdRef.current === activeSessionId
          ) {
            setSubagents([]);
          }
        });
    }

    if (typeof agent.getTeamBoard === "function") {
      void agent
        .getTeamBoard(activeSessionId)
        .then((board) => {
          if (
            !mountedRef.current ||
            teamBoardSeqRef.current !== teamSeq ||
            activeSessionIdRef.current !== activeSessionId
          ) {
            return;
          }
          setTeamBoard(board ?? emptyTeamBoard(activeSessionId));
        })
        .catch(() => {
          if (
            mountedRef.current &&
            teamBoardSeqRef.current === teamSeq &&
            activeSessionIdRef.current === activeSessionId
          ) {
            setTeamBoard(emptyTeamBoard(activeSessionId));
          }
        });
    }

    if (typeof agent.getGoal === "function") {
      void agent
        .getGoal(activeSessionId)
        .then((nextGoal) => {
          if (
            !mountedRef.current ||
            goalSeqRef.current !== goalSeq ||
            activeSessionIdRef.current !== activeSessionId
          ) {
            return;
          }
          setGoal(nextGoal ?? null);
        })
        .catch(() => {
          if (
            mountedRef.current &&
            goalSeqRef.current === goalSeq &&
            activeSessionIdRef.current === activeSessionId
          ) {
            setGoal(null);
          }
        });
    }
  }, [activeSessionId, agent, restoreTick]);

  const refreshSubagents = useCallback(async () => {
    const sid = activeSessionIdRef.current;
    if (!sid || !agent || typeof agent.listSubagents !== "function") return;
    const seq = ++subagentsSeqRef.current;
    try {
      const list = await agent.listSubagents(sid);
      if (!mountedRef.current || subagentsSeqRef.current !== seq || activeSessionIdRef.current !== sid) {
        return;
      }
      setSubagents(Array.isArray(list) ? list : []);
    } catch {
      // Preserve last known subagent snapshot on transient refresh errors
    }
  }, [agent]);

  const interruptSubagent = useCallback(
    async (agentId: string): Promise<{ ok: boolean; agent?: SubagentSummary; error?: string }> => {
      if (!agent || typeof agent.interruptSubagent !== "function") {
        return { ok: false, error: "unavailable" };
      }
      const res = await agent.interruptSubagent(agentId);
      if (mountedRef.current && res?.agent && res.agent.parentSessionId === activeSessionIdRef.current) {
        subagentsSeqRef.current += 1;
        setSubagents((prev) => upsertSubagent(prev, res.agent!));
      }
      return res ?? { ok: false };
    },
    [agent]
  );

  const sendSubagentMessage = useCallback(
    async (
      agentId: string,
      text: string
    ): Promise<{ ok: boolean; agent?: SubagentSummary; error?: string }> => {
      if (!agent || typeof agent.sendSubagentMessage !== "function") {
        return { ok: false, error: "unavailable" };
      }
      const res = await agent.sendSubagentMessage(agentId, text);
      if (mountedRef.current && res?.agent && res.agent.parentSessionId === activeSessionIdRef.current) {
        subagentsSeqRef.current += 1;
        setSubagents((prev) => upsertSubagent(prev, res.agent!));
      }
      return res ?? { ok: false };
    },
    [agent]
  );

  const setTeamMode = useCallback(
    async (
      sessionId: string,
      enabled: boolean
    ): Promise<{ ok: boolean; board: AgentTeamBoardState; error?: string }> => {
      if (!agent || typeof agent.setTeamMode !== "function") {
        return { ok: false, board: emptyTeamBoard(sessionId), error: "unavailable" };
      }
      const res = await agent.setTeamMode(sessionId, enabled);
      if (mountedRef.current && res?.board && res.board.sessionId === activeSessionIdRef.current) {
        teamBoardSeqRef.current += 1;
        setTeamBoard(res.board);
      }
      return res ?? { ok: false, board: emptyTeamBoard(sessionId) };
    },
    [agent]
  );

  const listSessionCandidates = useCallback(
    async (query?: string, excludeSessionId?: string): Promise<SessionReferenceCandidate[]> => {
      if (!agent || typeof agent.listSessionCandidates !== "function") return [];
      const res = await agent.listSessionCandidates(query, excludeSessionId);
      return Array.isArray(res) ? res : [];
    },
    [agent]
  );

  const createGoal = useCallback(
    async (
      sessionId: string,
      objective: string,
      maxRounds?: number
    ): Promise<{ ok: boolean; goal?: SessionGoalState; error?: string }> => {
      if (!agent || typeof agent.createGoal !== "function") {
        return { ok: false, error: "unavailable" };
      }
      const before = goalSeqRef.current;
      const res = await agent.createGoal(sessionId, objective, maxRounds);
      if (
        goalSeqRef.current === before &&
        mountedRef.current &&
        res?.ok &&
        res.goal &&
        res.goal.sessionId === activeSessionIdRef.current
      ) {
        goalSeqRef.current += 1;
        setGoal(res.goal);
      }
      return res ?? { ok: false };
    },
    [agent]
  );

  const updateGoal = useCallback(
    async (
      sessionId: string,
      patch: SessionGoalUpdatePatch
    ): Promise<{ ok: boolean; goal?: SessionGoalState; error?: string }> => {
      if (!agent || typeof agent.updateGoal !== "function") {
        return { ok: false, error: "unavailable" };
      }
      const before = goalSeqRef.current;
      const res = await agent.updateGoal(sessionId, patch);
      if (
        goalSeqRef.current === before &&
        mountedRef.current &&
        res?.ok &&
        res.goal &&
        res.goal.sessionId === activeSessionIdRef.current
      ) {
        goalSeqRef.current += 1;
        setGoal(res.goal);
      }
      return res ?? { ok: false };
    },
    [agent]
  );

  const pauseGoal = useCallback(
    async (sessionId: string): Promise<{ ok: boolean; goal?: SessionGoalState; error?: string }> => {
      if (!agent || typeof agent.pauseGoal !== "function") {
        return { ok: false, error: "unavailable" };
      }
      const before = goalSeqRef.current;
      const res = await agent.pauseGoal(sessionId);
      if (
        goalSeqRef.current === before &&
        mountedRef.current &&
        res?.ok &&
        res.goal &&
        res.goal.sessionId === activeSessionIdRef.current
      ) {
        goalSeqRef.current += 1;
        setGoal(res.goal);
      }
      return res ?? { ok: false };
    },
    [agent]
  );

  const resumeGoal = useCallback(
    async (sessionId: string): Promise<{ ok: boolean; goal?: SessionGoalState; error?: string }> => {
      if (!agent || typeof agent.resumeGoal !== "function") {
        return { ok: false, error: "unavailable" };
      }
      const before = goalSeqRef.current;
      const res = await agent.resumeGoal(sessionId);
      if (
        goalSeqRef.current === before &&
        mountedRef.current &&
        res?.ok &&
        res.goal &&
        res.goal.sessionId === activeSessionIdRef.current
      ) {
        goalSeqRef.current += 1;
        setGoal(res.goal);
      }
      return res ?? { ok: false };
    },
    [agent]
  );

  const clearGoal = useCallback(
    async (sessionId: string): Promise<{ ok: boolean; cleared: boolean }> => {
      if (!agent || typeof agent.clearGoal !== "function") {
        return { ok: false, cleared: false };
      }
      const before = goalSeqRef.current;
      const res = await agent.clearGoal(sessionId);
      if (
        goalSeqRef.current === before &&
        mountedRef.current &&
        res?.ok &&
        activeSessionIdRef.current === sessionId
      ) {
        goalSeqRef.current += 1;
        setGoal(null);
      }
      return res ?? { ok: false, cleared: false };
    },
    [agent]
  );

  const runningSubagentsCount = useMemo(
    () => subagents.filter((item) => item.status === "running").length,
    [subagents]
  );

  const scopedTeamBoard = useMemo(
    () =>
      activeSessionId && teamBoard.sessionId === activeSessionId
        ? teamBoard
        : emptyTeamBoard(activeSessionId),
    [activeSessionId, teamBoard]
  );

  const scopedGoal = useMemo(
    () => (activeSessionId && goal?.sessionId === activeSessionId ? goal : null),
    [activeSessionId, goal]
  );

  return useMemo<AgentCollabController>(
    () => ({
      subagents,
      runningSubagentsCount,
      teamBoard: scopedTeamBoard,
      goal: scopedGoal,
      refreshSubagents,
      interruptSubagent,
      sendSubagentMessage,
      setTeamMode,
      listSessionCandidates,
      createGoal,
      updateGoal,
      pauseGoal,
      resumeGoal,
      clearGoal,
    }),
    [
      subagents,
      runningSubagentsCount,
      scopedTeamBoard,
      scopedGoal,
      refreshSubagents,
      interruptSubagent,
      sendSubagentMessage,
      setTeamMode,
      listSessionCandidates,
      createGoal,
      updateGoal,
      pauseGoal,
      resumeGoal,
      clearGoal,
    ]
  );
}
