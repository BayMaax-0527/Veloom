import { dirname, join } from "node:path";
import type { McpServerConfig } from "@veloom/shared/Types.js";
import { openDesktopMcp } from "./ScheduledMcp.js";
import { requestDirectPermission } from "./DirectPermission.js";
import { electronFetch, sendEvent, type MainRuntime, type LiveSessionEntry } from "./MainRuntime.js";

/** Bind the approval to the current turn, even when a native session serves multiple Loomi requests. */
export async function attachInteractiveMcp(
  rt: MainRuntime,
  sessionId: string,
  entry: LiveSessionEntry,
  configuredServers: McpServerConfig[],
  extensionSignal: AbortSignal,
  turnSignal?: AbortSignal
) {
  if (!configuredServers.length) return;
  const relay = await openDesktopMcp(
    configuredServers,
    join(dirname(rt.workspaceMcpScript), "relay.js"),
    extensionSignal,
    {
      scheduled: false,
      startup: turnSignal,
      currentTurn: () => {
        const id = entry.activeEventSessionId ?? sessionId;
        const turn = rt.activeTurns.get(id);
        if (
          !turn ||
          !entry.connectorTurn ||
          !entry.inTurn ||
          rt.liveSessions.get(sessionId) !== entry ||
          Array.from(entry.activeDocumentScopes?.values() ?? []).some((scope) => scope.allowedNodeIds)
        )
          return;
        const signal = AbortSignal.any([turn.signal, entry.connectorTurn.signal]);
        return {
          signal,
          authorize: async (request, callSignal) => {
            await entry.foregroundHooks?.verify();
            if (!(await requestDirectPermission(rt, id, request, callSignal, sessionId))) return false;
            await entry.foregroundHooks?.verify();
            return (
              entry.inTurn && rt.activeTurns.get(id) === turn && rt.liveSessions.get(sessionId) === entry
            );
          },
        };
      },
    },
    electronFetch
  );
  const closeApproval = entry.closeSessionBridges;
  entry.closeSessionBridges = async () => {
    await Promise.all([closeApproval?.(), relay.close()]);
  };

  if (relay.warnings.length)
    sendEvent(rt, {
      type: "notice",
      sessionId,
      severity: "warning",
      title: "部分外部 MCP 服务未连接",
      description: relay.warnings.join("；"),
    });
  return relay;
}
