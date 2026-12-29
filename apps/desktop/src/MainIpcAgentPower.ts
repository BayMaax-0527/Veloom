import type { SidechatCreateInput } from "@veloom/shared/Types.js";
import type { MainRuntime } from "./MainRuntime.js";
import { executeChatTurn } from "./MainTurnExecution.js";
import { scheduleQueuedFollowupTurn } from "./MainTurnHelpers.js";
import { assertDetachedWindowSessionScope, registerTypedIpc } from "./SecureIpc.js";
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
    async (event, input: SidechatCreateInput) => {
      assertDetachedWindowSessionScope(rt, event, input.parentSessionId);
      return await rt.sidechatService.createSidechat(input);
    },
    { scope: "main-or-workbench" }
  );

  registerTypedIpc(
    rt,
    "veloom:agent:sendSidechatMessage",
    async (event, sidechatId: string, text: string) => {
      assertDetachedWindowSessionScope(rt, event, rt.sidechatService.getParentSessionId(sidechatId));
      return await rt.sidechatService.sendMessage(sidechatId, text);
    },
    { scope: "main-or-workbench" }
  );

  registerTypedIpc(
    rt,
    "veloom:agent:stopSidechat",
    (event, sidechatId: string) => {
      assertDetachedWindowSessionScope(rt, event, rt.sidechatService.getParentSessionId(sidechatId));
      return rt.sidechatService.stopSidechat(sidechatId);
    },
    { scope: "main-or-workbench" }
  );

  registerTypedIpc(
    rt,
    "veloom:agent:listSidechats",
    (event, parentSessionId: string) => {
      assertDetachedWindowSessionScope(rt, event, parentSessionId);
      return rt.sidechatService.listSidechats(parentSessionId);
    },
    { scope: "main-or-workbench" }
  );

  registerTypedIpc(
    rt,
    "veloom:agent:closeSidechat",
    (event, sidechatId: string) => {
      assertDetachedWindowSessionScope(rt, event, rt.sidechatService.getParentSessionId(sidechatId));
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
