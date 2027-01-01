import { createHash } from "node:crypto";
import { isLocalOnlyModelEndpoint } from "@veloom/shared/PrivacyRouting.js";
import type { TaskAccess } from "@veloom/shared/TaskAccess.js";
import type { ApiProviderProfile, ProviderId } from "@veloom/shared/Types.js";
import type { HistoryScope } from "./ConversationHistory.js";

export interface SubagentExecutionConstraints {
  access?: TaskAccess;
  localOnly?: boolean;
  preferredProviderId?: ProviderId;
  preferredModelId?: string | null;
}

export { isLocalOnlyModelEndpoint };

/**
 * Computes the exact recipient fingerprint persisted in `sessions.history_scope_json`
 * (aligned with `ChatHandoff.ts`) so derived turns (Sidechat, forked Subagents) can
 * verify that the target provider/endpoint/credentials still match user authorization.
 */
export function computeHistoryRecipientDigest(salt: string, profile?: ApiProviderProfile | null): string {
  return profile
    ? createHash("sha256")
        .update(
          JSON.stringify([
            salt,
            profile.id,
            profile.baseUrl,
            profile.protocol,
            profile.apiKey,
            Object.entries(profile.headers ?? {}).sort(),
          ])
        )
        .digest("hex")
    : "cli";
}

export function verifyHistoryScopeForTarget(params: {
  scope: HistoryScope | null | undefined;
  hasHistory: boolean;
  targetProviderId: ProviderId;
  targetProfile?: ApiProviderProfile | null;
  localOnly?: boolean;
  privacyModeEnabled?: boolean;
  privacyRoutedTargetAuthorized?: boolean;
}): { ok: true } | { ok: false; error: string } {
  const {
    scope,
    hasHistory,
    targetProviderId,
    targetProfile,
    localOnly,
    privacyModeEnabled,
    privacyRoutedTargetAuthorized,
  } = params;

  if (localOnly && privacyModeEnabled !== false) {
    if (!targetProfile) {
      return {
        ok: false,
        error: "该项目或轮次受仅本机（localOnly）限制，已阻止将对话内容发送至外部 ACP 引擎。",
      };
    }
    if (!isLocalOnlyModelEndpoint(targetProfile.baseUrl)) {
      return {
        ok: false,
        error: "该项目或轮次受仅本机（localOnly）限制，已阻止将对话内容发送至云端模型。",
      };
    }
  }

  if (scope && hasHistory) {
    if (scope.recipient === "unverified") {
      return {
        ok: false,
        error: "父会话历史接收方尚未核验，请先在主对话完成历史核对后再发起派生对话。",
      };
    }
    if (!privacyRoutedTargetAuthorized) {
      if (scope.provider && scope.provider !== targetProviderId) {
        return {
          ok: false,
          error: `目标模型提供方 (${targetProviderId}) 与父会话已核验接收方 (${scope.provider}) 不一致，已阻止跨提供方外泄历史。`,
        };
      }
      const salt = scope.salt ?? scope.stream;
      const expected = computeHistoryRecipientDigest(salt, targetProfile ?? null);
      if (scope.recipient !== expected) {
        return {
          ok: false,
          error: "父会话模型连接地址或凭据已变更，已阻止未经用户核对发送历史记录。",
        };
      }
    }
  }

  return { ok: true };
}

function stricterPreset(a?: TaskAccess["preset"], b?: TaskAccess["preset"]): TaskAccess["preset"] {
  const rank = (p?: TaskAccess["preset"]): number => (p === "full" ? 2 : p === "assist" ? 1 : 0);
  const minRank = Math.min(rank(a), rank(b));
  return minRank === 2 ? "full" : minRank === 1 ? "assist" : "ask";
}

/**
 * Monotonically merges parent and child TaskAccess / localOnly restrictions so
 * child subagents can NEVER escalate privileges above their parent turn.
 */
export function mergeSubagentConstraints(
  parent?: SubagentExecutionConstraints,
  child?: SubagentExecutionConstraints
): SubagentExecutionConstraints | undefined {
  if (!parent && !child) return undefined;
  const localOnly = Boolean(parent?.localOnly || child?.localOnly);
  const preferredProviderId = child?.preferredProviderId ?? parent?.preferredProviderId;
  const preferredModelId =
    child?.preferredModelId !== undefined ? child.preferredModelId : parent?.preferredModelId;
  const pa = parent?.access;
  const ca = child?.access;
  if (!pa && !ca) {
    if (!localOnly && !preferredProviderId && preferredModelId === undefined) return undefined;
    return {
      ...(localOnly ? { localOnly: true } : {}),
      ...(preferredProviderId ? { preferredProviderId } : {}),
      ...(preferredModelId !== undefined ? { preferredModelId } : {}),
    };
  }
  const base = ca ?? pa!;
  const mergedAccess: TaskAccess = {
    providerId: base.providerId,
    modelId: base.modelId,
    preset: pa && ca ? stricterPreset(pa.preset, ca.preset) : base.preset,
    ...(pa?.readOnly || ca?.readOnly ? { readOnly: true } : {}),
    ...(pa?.noCommands || ca?.noCommands ? { noCommands: true } : {}),
    ...(pa?.noExtensions || ca?.noExtensions ? { noExtensions: true } : {}),
    ...(pa?.noDesktop || ca?.noDesktop ? { noDesktop: true } : {}),
    ...(pa?.noNetwork || ca?.noNetwork || localOnly ? { noNetwork: true } : {}),
  };
  return {
    access: mergedAccess,
    ...(localOnly ? { localOnly: true } : {}),
    ...(preferredProviderId ? { preferredProviderId } : {}),
    ...(preferredModelId !== undefined ? { preferredModelId } : {}),
  };
}

export function hasStrictSubagentSandboxRestriction(constraints?: SubagentExecutionConstraints): boolean {
  const a = constraints?.access;
  return Boolean(
    constraints?.localOnly || a?.readOnly || a?.noCommands || a?.noNetwork || a?.noExtensions || a?.noDesktop
  );
}
