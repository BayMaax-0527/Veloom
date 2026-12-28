import type * as acp from "@agentclientprotocol/sdk";
import {
  BLOCKED_CLAUDE_POLICY_REASON,
  findBlockedConfigModel,
  isBlockedModelId,
} from "@veloom/shared/BlockedProviders.js";
import type { ProviderId } from "@veloom/shared/Types.js";
import { extractProviderConfigState } from "../../../packages/acp-gateway/src/Index.js";
import { isLoomiSessionId } from "./LoomiSessionPool.js";
import { isPermissiveAcpMode } from "./MainAcpConfig.js";
import { closeLiveSession, type LiveSessionEntry, type MainRuntime, sendEvent } from "./MainRuntime.js";

/**
 * Guards unsolicited ACP mode updates (`config_option_update` / `current_mode_update`):
 * - While Plan Mode is active, blocks any escalation into a permissive mode by refusing to persist it,
 *   aborting the active turn, and disconnecting the live session.
 * - While Plan Mode is active with a non-permissive mode update, avoids overwriting the user's
 *   persisted `sessions.mode_id` in SQLite so exiting Plan Mode cleanly restores the original mode.
 */
export function handleLiveAcpModeNotification(params: {
  rt: MainRuntime;
  sessionId: string;
  entry: LiveSessionEntry;
  foreground: boolean;
  nextConfig: LiveSessionEntry["configState"];
  nextModeId: string | null | undefined;
  onSelectionChanged?: (previous: LiveSessionEntry["configState"]) => void;
}): { rejected: boolean } {
  const { rt, sessionId, entry, foreground, nextConfig, nextModeId, onSelectionChanged } = params;
  const eventSessionId = entry.activeEventSessionId ?? sessionId;
  const planModeActive =
    !foreground &&
    !isLoomiSessionId(eventSessionId) &&
    !isLoomiSessionId(sessionId) &&
    Boolean(rt.sessionWorkflows?.getPlanMode(eventSessionId) || rt.sessionWorkflows?.getPlanMode(sessionId));

  if (planModeActive && isPermissiveAcpMode(nextModeId)) {
    const activeTurn = rt.activeTurns?.get(eventSessionId) ?? rt.activeTurns?.get(sessionId);
    activeTurn?.abort(new Error("计划模式下引擎尝试切换为宽松授权模式，已自动断开以保护工作区。"));
    if (rt.liveSessions?.get(sessionId) === entry) {
      void closeLiveSession(rt, sessionId).catch(() => {});
    } else {
      void entry.client?.close?.().catch(() => {});
    }
    sendEvent(rt, {
      type: "notice",
      sessionId: eventSessionId,
      severity: "warning",
      title: "计划模式已阻止授权提权",
      description: `引擎尝试切换至「${nextModeId}」宽松模式，已中止并断开连接。`,
    });
    return { rejected: true };
  }

  const previous = entry.configState;
  entry.configState = nextConfig;
  onSelectionChanged?.(previous);

  if (!planModeActive && !foreground && rt.liveSessions?.get(sessionId) === entry && nextModeId) {
    try {
      const updated = rt.db.updateSessionConfig(sessionId, { modeId: nextModeId });
      sendEvent(rt, { type: "session_updated", sessionId, session: updated });
    } catch {
      // session may have been deleted while ACP notification was in flight
    }
  }
  sendEvent(rt, { type: "config_updated", sessionId, config: entry.configState });
  return { rejected: false };
}

/**
 * Guards live ACP `config_option_update` notifications against blocked models.
 * Returns true if a blocked model became active and the session was aborted/closed.
 */
export function rejectBlockedLiveAcpConfigUpdate(params: {
  rt: MainRuntime;
  sessionId: string;
  entry: LiveSessionEntry;
  configOptions?: readonly acp.SessionConfigOption[] | null;
}): boolean {
  const { rt, sessionId, entry, configOptions } = params;
  if (!findBlockedConfigModel(configOptions)) return false;
  const eventSessionId = entry.activeEventSessionId ?? sessionId;
  const activeTurn = rt.activeTurns?.get(eventSessionId) ?? rt.activeTurns?.get(sessionId);
  activeTurn?.abort(new Error(BLOCKED_CLAUDE_POLICY_REASON));
  if (rt.liveSessions?.get(sessionId) === entry) {
    void closeLiveSession(rt, sessionId).catch(() => {});
  } else {
    void entry.client?.close?.().catch(() => {});
  }
  sendEvent(rt, {
    type: "notice",
    sessionId: eventSessionId,
    severity: "warning",
    title: "已阻止受限模型切换",
    description: BLOCKED_CLAUDE_POLICY_REASON,
  });
  return true;
}

/**
 * Synchronizes the initial ACP model selection while enforcing `BlockedProviders` policy:
 * if raw `initialConfigOptions` reports a blocked model active, switches to a non-blocked model option
 * or throws `BLOCKED_CLAUDE_POLICY_REASON`.
 */
export async function syncInitialAcpModelWithPolicy(params: {
  providerId: ProviderId;
  requestedModelId?: string | null;
  initialConfigOptions?: readonly acp.SessionConfigOption[] | null;
  entry: LiveSessionEntry;
}): Promise<void> {
  const { providerId, requestedModelId, initialConfigOptions, entry } = params;
  const rawRequested = typeof requestedModelId === "string" ? requestedModelId.trim() : "";
  const normalizedRequested = rawRequested && rawRequested !== "default" ? rawRequested : null;
  if (normalizedRequested && isBlockedModelId(normalizedRequested)) {
    throw new Error(BLOCKED_CLAUDE_POLICY_REASON);
  }
  const bootedBlockedModel = Boolean(findBlockedConfigModel(initialConfigOptions));
  const fallbackSafeModel =
    entry.configState.models.find((m) => m.value && !isBlockedModelId(m.value))?.value ?? null;
  const targetModelId = normalizedRequested ?? (bootedBlockedModel ? fallbackSafeModel : null);
  if (bootedBlockedModel && (!targetModelId || !entry.configState.modelConfigId)) {
    throw new Error(BLOCKED_CLAUDE_POLICY_REASON);
  }
  if (
    targetModelId &&
    entry.configState.modelConfigId &&
    (bootedBlockedModel || targetModelId !== entry.configState.currentModelId)
  ) {
    try {
      const updated = await entry.client.setConfigOption(entry.configState.modelConfigId, targetModelId);
      if (findBlockedConfigModel(updated.configOptions)) {
        throw new Error(BLOCKED_CLAUDE_POLICY_REASON);
      }
      entry.configState = extractProviderConfigState(
        providerId,
        updated.configOptions,
        undefined,
        entry.configState
      );
      if (bootedBlockedModel && entry.configState.currentModelId !== targetModelId) {
        throw new Error(BLOCKED_CLAUDE_POLICY_REASON);
      }
    } catch (error) {
      if (bootedBlockedModel || (error instanceof Error && error.message === BLOCKED_CLAUDE_POLICY_REASON)) {
        throw new Error(BLOCKED_CLAUDE_POLICY_REASON);
      }
      // keep default if requested non-blocked model no longer exists
    }
  }
  if (
    bootedBlockedModel &&
    (!entry.configState.currentModelId || isBlockedModelId(entry.configState.currentModelId))
  ) {
    throw new Error(BLOCKED_CLAUDE_POLICY_REASON);
  }
}
