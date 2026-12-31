import type { SessionGoalUpdatePatch } from "@veloom/shared/Types.js";
import type { MainRuntime } from "./MainRuntime.js";
import { queuedFollowupRunner } from "./MainTurnExecution.js";
import { scheduleQueuedFollowupTurn } from "./MainTurnHelpers.js";
import { assertDetachedWindowSessionScope, registerTypedIpc } from "./SecureIpc.js";
import { listSessionCandidates } from "./SessionReferenceService.js";
import { runDesktopAcpSubagent } from "./SubagentAcpRunner.js";
import { runDesktopDirectSubagent } from "./SubagentDesktopRunner.js";

export function registerAgentCollabIpc(rt: MainRuntime): void {
  rt.dispatchIdleSessionTurn = (sessionId: string) => {
    if (rt.isQuitting || rt.activeTurns.has(sessionId)) return;
    scheduleQueuedFollowupTurn(rt, sessionId, queuedFollowupRunner(rt, sessionId));
  };
  rt.runSubagentDirect = (params) => runDesktopDirectSubagent(rt, params);
  rt.runSubagentAcp = (params) => runDesktopAcpSubagent(rt, params);

  registerTypedIpc(
    rt,
    "veloom:agent:listSubagents",
    (event, parentSessionId: string) => {
      assertDetachedWindowSessionScope(rt, event, parentSessionId);
      return rt.subagents.listSubagents(parentSessionId);
    },
    { scope: "main-or-workbench" }
  );

  registerTypedIpc(
    rt,
    "veloom:agent:interruptSubagent",
    (event, agentId: string) => {
      const rootSid =
        rt.subagents.getRootSessionId(agentId) ?? rt.subagents.getAgent(agentId)?.parentSessionId;
      assertDetachedWindowSessionScope(rt, event, rootSid);
      return rt.subagents.interruptSubagent(agentId);
    },
    { scope: "main-or-workbench" }
  );

  registerTypedIpc(
    rt,
    "veloom:agent:sendSubagentMessage",
    async (event, agentId: string, text: string) => {
      const rootSid =
        rt.subagents.getRootSessionId(agentId) ?? rt.subagents.getAgent(agentId)?.parentSessionId;
      assertDetachedWindowSessionScope(rt, event, rootSid);
      return await rt.subagents.sendSubagentMessage(agentId, text);
    },
    { scope: "main-or-workbench" }
  );

  registerTypedIpc(rt, "veloom:agent:setTeamMode", (_event, sessionId: string, enabled: boolean) => {
    if (!rt.db.getSession(sessionId)) {
      return { ok: false, board: rt.teamBoard.getBoard(sessionId), error: "会话不存在" };
    }
    const board = rt.teamBoard.setTeamMode(sessionId, enabled);
    return { ok: true, board };
  });

  registerTypedIpc(rt, "veloom:agent:getTeamBoard", (_event, sessionId: string) => {
    return rt.teamBoard.getBoard(sessionId);
  });

  registerTypedIpc(
    rt,
    "veloom:agent:listSessionCandidates",
    (_event, query?: string, excludeSessionId?: string) => {
      return listSessionCandidates(rt.db, {
        query,
        excludeSessionId,
        isSubagentSession: (sid) => rt.subagents.isSubagentSessionId(sid),
      });
    }
  );

  registerTypedIpc(rt, "veloom:agent:getGoal", (_event, sessionId: string) => {
    return rt.goalDriver.getGoal(sessionId);
  });

  registerTypedIpc(
    rt,
    "veloom:agent:createGoal",
    (_event, sessionId: string, objective: string, maxRounds?: number) => {
      const res = rt.goalDriver.createGoal(sessionId, objective, maxRounds);
      if (res.ok && res.goal && !rt.activeTurns.has(sessionId)) {
        rt.goalDriver.onTurnSettled(sessionId, "completed");
      }
      return {
        ok: res.ok,
        ...(res.goal ? { goal: res.goal } : {}),
        ...(res.error ? { error: res.error } : {}),
      };
    }
  );

  registerTypedIpc(
    rt,
    "veloom:agent:updateGoal",
    (_event, sessionId: string, patch: SessionGoalUpdatePatch) => {
      const res = rt.goalDriver.updateGoal(sessionId, patch, {
        requireRevision: false,
        enforceBlockFloor: false,
      });
      return {
        ok: res.ok,
        ...(res.goal ? { goal: res.goal } : {}),
        ...(res.error ? { error: res.error } : {}),
      };
    }
  );

  const stopPendingQuestion = (sessionId: string) => {
    if (rt.goalDriver.getGoal(sessionId)?.replication && rt.sessionWorkflows.hasBlockingQuestion(sessionId))
      rt.activeTurns.get(sessionId)?.abort();
  };
  registerTypedIpc(rt, "veloom:agent:pauseGoal", (_event, sessionId: string) => {
    stopPendingQuestion(sessionId);
    const res = rt.goalDriver.pauseGoal(sessionId);
    return {
      ok: res.ok,
      ...(res.goal ? { goal: res.goal } : {}),
      ...(res.error ? { error: res.error } : {}),
    };
  });

  registerTypedIpc(rt, "veloom:agent:resumeGoal", (_event, sessionId: string) => {
    const res = rt.goalDriver.resumeGoal(sessionId);
    if (res.ok && res.goal && !rt.activeTurns.has(sessionId)) {
      rt.goalDriver.onTurnSettled(sessionId, "completed");
    }
    return {
      ok: res.ok,
      ...(res.goal ? { goal: res.goal } : {}),
      ...(res.error ? { error: res.error } : {}),
    };
  });

  registerTypedIpc(rt, "veloom:agent:clearGoal", (_event, sessionId: string) => {
    stopPendingQuestion(sessionId);
    return rt.goalDriver.clearGoal(sessionId);
  });
}
