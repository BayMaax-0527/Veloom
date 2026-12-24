import { t } from "@veloom/shared/I18n.js";
import type React from "react";
import { useCallback } from "react";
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
    React.SetStateAction<{ sidechatId: string; title?: string; seq: number } | null>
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
  const cuaMonitor = useComputerUseMonitor();

  return {
    agent,
    agentWorkflow,
    agentCollab,
    agentPowerTools,
    cuaMonitor,
    handleStartSidechat,
  };
}
