import { t } from "@veloom/shared/I18n.js";
import type React from "react";
import { useCallback } from "react";
import { parseControlSlashCommand } from "../components/ComposerHelpers.js";
import { pushFloatingToast } from "../components/FloatingToast.js";
import type { AppNavTab } from "./AppTypes.js";
import { useAgentCollab } from "./UseAgentCollab.js";
import { useAgentPowerTools } from "./UseAgentPowerTools.js";
import { useAgentWorkflow } from "./UseAgentWorkflow.js";
import { useComputerUseMonitor } from "./UseComputerUseMonitor.js";
import { useProactiveAgent } from "./UseProactiveAgent.js";

export interface UseAppAgentRuntimeParams {
  navTab: AppNavTab;
  activeProjectId: string | null;
  activeSessionId: string | null;
  activeSessionRef: React.RefObject<string | null>;
  loom2RefreshSignal: number;
  setShowRightPane: React.Dispatch<React.SetStateAction<boolean>>;
  setRequestedSidechat: React.Dispatch<
    React.SetStateAction<{ sidechatId: string; sessionId?: string; title?: string; seq: number } | null>
  >;
}

export function useAppAgentRuntime({
  navTab,
  activeProjectId,
  activeSessionId,
  activeSessionRef,
  loom2RefreshSignal,
  setShowRightPane,
  setRequestedSidechat,
}: UseAppAgentRuntimeParams) {
  const agent = useProactiveAgent(
    navTab === "loom" || navTab === "todo",
    loom2RefreshSignal,
    activeProjectId
  );
  const agentWorkflow = useAgentWorkflow(activeSessionId, {
    isViewingChat: navTab === "chat",
  });
  const agentCollab = useAgentCollab(activeSessionId);
  const agentPowerTools = useAgentPowerTools(activeSessionId, {
    runningSubagentsCount: agentCollab.runningSubagentsCount,
    totalSubagentsCount: agentCollab.subagents.length,
  });
  const handleStartSidechat = useCallback(
    async (opts?: {
      initialPrompt?: string;
      quoteText?: string;
      sourceMessageId?: string;
      title?: string;
    }) => {
      const sid = activeSessionRef.current;
      if (!sid) {
        pushFloatingToast(t("apt.sidechat.noSessionToast"));
        return;
      }
      const res = await agentPowerTools.createSidechat({
        parentSessionId: sid,
        title: opts?.title,
        quoteText: opts?.quoteText,
        sourceMessageId: opts?.sourceMessageId,
      });
      if (!res.ok || !res.thread) {
        pushFloatingToast(res.error || t("apt.sidechat.createFailedToast"), { tone: "error" });
        return;
      }
      setShowRightPane(true);
      setRequestedSidechat({
        sidechatId: res.thread.id,
        sessionId: sid,
        title: res.thread.title,
        seq: Date.now(),
      });
      if (opts?.initialPrompt?.trim()) {
        void agentPowerTools.sendSidechatMessage(res.thread.id, opts.initialPrompt.trim()).then((sendRes) => {
          if (!sendRes.ok && sendRes.error) {
            pushFloatingToast(sendRes.error, { tone: "error" });
          }
        });
      }
    },
    [activeSessionRef, agentPowerTools, setShowRightPane, setRequestedSidechat]
  );
  const handleControlSlashCommand = useCallback(
    async (rawText: string): Promise<boolean> => {
      const cmd = parseControlSlashCommand(rawText);
      if (!cmd) return false;
      const sid = activeSessionRef.current;

      if (cmd.kind === "plan_set") {
        if (!sid) {
          pushFloatingToast(t("aw.plan.noSessionToast"));
          return false;
        }
        const res = await agentWorkflow.setPlanMode(sid, cmd.enabled);
        if (!res.ok) {
          pushFloatingToast(res.error || t("ah.sendFailed"), { tone: "error" });
          return false;
        }
        pushFloatingToast(t(cmd.enabled ? "aw.plan.enabledToast" : "aw.plan.disabledToast"));
        return true;
      }

      if (!sid) {
        pushFloatingToast(t("ac.goal.noSessionToast"));
        return false;
      }

      if (cmd.kind === "goal_status") {
        const g = agentCollab.goal;
        if (!g) {
          pushFloatingToast(t("ac.goal.noActiveGoalToast"));
        } else {
          const statusKey =
            g.status === "active"
              ? "ac.goal.statusActive"
              : g.status === "paused"
                ? "ac.goal.statusPaused"
                : g.status === "blocked"
                  ? "ac.goal.statusBlocked"
                  : "ac.goal.statusComplete";
          pushFloatingToast(
            t("ac.goal.statusToast", {
              round: g.roundCount,
              max: g.maxRounds,
              status: t(statusKey),
              objective: g.objective,
            })
          );
        }
        return true;
      }

      if (cmd.kind === "goal_pause") {
        const res = await agentCollab.pauseGoal(sid);
        if (!res.ok) {
          pushFloatingToast(res.error || t("ac.goal.actionFailed"), { tone: "error" });
          return false;
        }
        pushFloatingToast(t("ac.goal.pausedToast"));
        return true;
      }

      if (cmd.kind === "goal_resume") {
        const res = await agentCollab.resumeGoal(sid);
        if (!res.ok) {
          pushFloatingToast(res.error || t("ac.goal.actionFailed"), { tone: "error" });
          return false;
        }
        pushFloatingToast(t("ac.goal.resumedToast"));
        return true;
      }

      if (cmd.kind === "goal_clear") {
        const res = await agentCollab.clearGoal(sid);
        if (!res.ok) {
          pushFloatingToast(t("ac.goal.actionFailed"), { tone: "error" });
          return false;
        }
        pushFloatingToast(t("ac.goal.clearedToast"));
        return true;
      }

      if (cmd.kind === "goal_create") {
        const res = await agentCollab.createGoal(sid, cmd.objective);
        if (!res.ok) {
          pushFloatingToast(res.error || t("ac.goal.actionFailed"), { tone: "error" });
          return false;
        }
        pushFloatingToast(t("ac.goal.createdToast"));
        return true;
      }

      return false;
    },
    [activeSessionRef, agentWorkflow, agentCollab]
  );

  const cuaMonitor = useComputerUseMonitor();

  return {
    agent,
    agentWorkflow,
    agentCollab,
    agentPowerTools,
    cuaMonitor,
    handleStartSidechat,
    handleControlSlashCommand,
  };
}
