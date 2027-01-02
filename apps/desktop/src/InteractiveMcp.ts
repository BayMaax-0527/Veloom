import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { evaluatePrivacySignals, isPrivacyModeEnabled } from "@veloom/shared/PrivacyRouting.js";
import { createReversiblePiiShield } from "@veloom/shared/ReversiblePiiShield.js";
import type { McpServerConfig } from "@veloom/shared/Types.js";
import { toProjectRelativePosixPath } from "@veloom/shared/WinFsHelpers.js";
import { writeAcpTurnAccess } from "./AcpTurnAccess.js";
import { requestDirectPermission } from "./DirectPermission.js";
import type { ToolPermission } from "./ExternalToolPermissions.js";
import { isLoomiSessionId } from "./LoomiSessionPool.js";
import {
  electronFetch,
  type LiveSessionEntry,
  type MainRuntime,
  markAppWritten,
  sendEvent,
} from "./MainRuntime.js";
import { openDesktopMcp } from "./ScheduledMcp.js";
import { getAcpPiiUnmasker, markSessionPrivacyTainted, setAcpPiiUnmasker } from "./TurnPrivacyRouter.js";
import { applyTaintGateToPermission } from "./TurnTaintGuard.js";

/**
 * Resolves the active interactive turn and enforces Plan Mode + foreground/turn invariants
 * before authorizing any external MCP tool call relayed into an ACP session.
 */
export function createInteractiveMcpTurnResolver(
  rt: MainRuntime,
  sessionId: string,
  entry: LiveSessionEntry
) {
  const isPlanModeBlocked = (activeId: string): boolean =>
    (!isLoomiSessionId(activeId) && Boolean(rt.sessionWorkflows?.getPlanMode(activeId))) ||
    (!isLoomiSessionId(sessionId) && Boolean(rt.sessionWorkflows?.getPlanMode(sessionId)));

  return () => {
    const id = entry.activeEventSessionId ?? sessionId;
    const turn = rt.activeTurns.get(id);
    if (
      !turn ||
      !entry.connectorTurn ||
      !entry.inTurn ||
      rt.liveSessions.get(sessionId) !== entry ||
      isPlanModeBlocked(id) ||
      Array.from(entry.activeDocumentScopes?.values() ?? []).some((scope) => scope.allowedNodeIds)
    )
      return;
    const signal = AbortSignal.any([turn.signal, entry.connectorTurn.signal]);
    return {
      signal,
      blockRawCloudImages: () => Boolean(entry.activeBlockRawCloudImages || getAcpPiiUnmasker(entry)?.shield),
      maskToolOutput: async (rawText: string) => {
        if (!rawText) return rawText;
        let activeShield = getAcpPiiUnmasker(entry)?.shield;
        if (
          !activeShield &&
          isPrivacyModeEnabled(rt.cachedPreferences) &&
          evaluatePrivacySignals({ texts: [rawText] }).isPrivate
        ) {
          markSessionPrivacyTainted(rt, id);
          if (id !== sessionId) markSessionPrivacyTainted(rt, sessionId);
          activeShield = createReversiblePiiShield();
          setAcpPiiUnmasker(entry, {
            shield: activeShield,
            text: activeShield.createStreamUnmasker(),
            thought: activeShield.createStreamUnmasker(),
          });
          await writeAcpTurnAccess(entry).catch(() => {});
        }
        return activeShield ? activeShield.mask(rawText).text : rawText;
      },
      authorize: async (request: ToolPermission, callSignal?: AbortSignal) => {
        if (isPlanModeBlocked(id)) return false;
        await entry.foregroundHooks?.verify();
        if (isPlanModeBlocked(id)) return false;
        const approvalCacheKey = id.startsWith("loomi:") ? id : sessionId;
        const mcpToolName = request.title?.toLowerCase().startsWith("mcp__")
          ? request.title
          : request.permKey?.toLowerCase().startsWith("mcp__")
            ? request.permKey
            : "mcp__relay";
        const gated = applyTaintGateToPermission(entry.turnTaintGuard, mcpToolName, request, false);
        if (!(await requestDirectPermission(rt, id, gated, callSignal, approvalCacheKey))) return false;
        await entry.foregroundHooks?.verify();
        if (isPlanModeBlocked(id)) return false;
        const allowed =
          entry.inTurn && rt.activeTurns.get(id) === turn && rt.liveSessions.get(sessionId) === entry;
        if (allowed) {
          entry.turnTaintGuard?.markTainted(mcpToolName);
        }
        return allowed;
      },
    };
  };
}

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
      currentTurn: createInteractiveMcpTurnResolver(rt, sessionId, entry),
    },
    electronFetch,
    {
      root: entry.projectPath,
      writable: true,
      dataDir: rt.dataDir,
      getProtectedFilePatterns: () =>
        rt.configStore.getPermissionPolicy().then((policy) => policy.protectedFilePatterns),
      onWrite: (writtenPath) => {
        markAppWritten(rt, writtenPath);
        rt.loomCore?.workspaceSaved?.(writtenPath);
        const rel = toProjectRelativePosixPath(entry.projectPath, writtenPath);
        if (rel) entry.turnWrittenFiles.add(rel);
      },
    },
    {
      sessionKey: `acp-relay:${sessionId}:${randomUUID().slice(0, 8)}`,
      dataDir: rt.dataDir,
    }
  );

  if (relay.warnings.length)
    sendEvent(rt, {
      type: "notice",
      sessionId,
      severity: "warning",
      title: "部分外部 MCP 服务未连接",
      description: relay.warnings.join("；"),
    });

  if (!relay.toolNames.length) {
    await relay.close();
    return undefined;
  }

  entry.mcpRelayAlive = relay.isAlive;
  const closeApproval = entry.closeSessionBridges;
  entry.closeSessionBridges = async () => {
    await Promise.all([closeApproval?.(), relay.close()]);
  };

  return relay;
}
