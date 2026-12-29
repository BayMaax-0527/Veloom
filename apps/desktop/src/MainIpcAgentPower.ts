import type { SidechatCreateInput } from "@veloom/shared/Types.js";
import type { MainRuntime } from "./MainRuntime.js";
import { executeChatTurn } from "./MainTurnExecution.js";
import { scheduleQueuedFollowupTurn } from "./MainTurnHelpers.js";
import { registerTypedIpc } from "./SecureIpc.js";
import { buildSessionTrajectory } from "./SessionTrajectory.js";
import { runDesktopAcpSidechatPrompt } from "./SidechatAcpRunner.js";

export function registerAgentPowerIpc(rt: MainRuntime): void {
  rt.wakeIdleSessionFromJob = (sessionId: string) => {
    if (rt.isQuitting || rt.activeTurns.has(sessionId)) return;
    scheduleQueuedFollowupTurn(rt, sessionId, (followupText) => executeChatTurn(rt, sessionId, followupText));
  };
  rt.runSidechatAcpPrompt = (params) => runDesktopAcpSidechatPrompt(rt, params);

  registerTypedIpc(rt, "veloom:agent:listJobs", (_event, sessionId?: string) => {
    return rt.jobRegistry.listJobs(sessionId);
  });

  registerTypedIpc(
    rt,
    "veloom:agent:getJobOutput",
    async (_event, jobId: string, offset?: number, maxBytes?: number) => {
      return await rt.jobRegistry.readOutput(jobId, {
        offset,
        maxBytes,
        consumeCursor: false,
      });
    }
  );

  registerTypedIpc(rt, "veloom:agent:killJob", (_event, jobId: string) => {
    return rt.jobRegistry.killJob(jobId);
  });

  registerTypedIpc(
    rt,
    "veloom:agent:createSidechat",
    async (_event, input: SidechatCreateInput) => {
      return await rt.sidechatService.createSidechat(input);
    },
    { scope: "main-or-workbench" }
  );

  registerTypedIpc(
    rt,
    "veloom:agent:sendSidechatMessage",
    async (_event, sidechatId: string, text: string) => {
      return await rt.sidechatService.sendMessage(sidechatId, text);
    },
    { scope: "main-or-workbench" }
  );

  registerTypedIpc(
    rt,
    "veloom:agent:stopSidechat",
    (_event, sidechatId: string) => {
      return rt.sidechatService.stopSidechat(sidechatId);
    },
    { scope: "main-or-workbench" }
  );

  registerTypedIpc(
    rt,
    "veloom:agent:listSidechats",
    (_event, parentSessionId: string) => {
      return rt.sidechatService.listSidechats(parentSessionId);
    },
    { scope: "main-or-workbench" }
  );

  registerTypedIpc(
    rt,
    "veloom:agent:closeSidechat",
    (_event, sidechatId: string) => {
      return rt.sidechatService.closeSidechat(sidechatId);
    },
    { scope: "main-or-workbench" }
  );

  registerTypedIpc(rt, "veloom:agent:getTrajectory", (_event, sessionId: string) => {
    const messages = rt.db.listMessages(sessionId);
    const usageEvents = rt.db.listSessionUsageEvents(sessionId);
    return buildSessionTrajectory(sessionId, messages, usageEvents);
  });
}
