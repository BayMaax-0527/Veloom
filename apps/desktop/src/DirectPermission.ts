import { createHash, randomUUID } from "node:crypto";
import { t } from "@veloom/shared/I18nRuntime.js";
import type { PermissionRequestPayload } from "@veloom/shared/Types.js";
import { ApprovalSuggestionTracker } from "./ApprovalRuleSuggestions.js";
import type { ToolPermission } from "./ExternalToolPermissions.js";
import { type MainRuntime, sendEvent, showDesktopNotification } from "./MainRuntime.js";
import { sendAppNavigate } from "./MainWindow.js";
import { evaluateShellCommandPolicy, isProtectedSensitiveFile } from "./SecurityRules.js";

// Identical requests in the same turn may share the prompt. Only a deliberate
// session grant can authorize more than one dispatch. Never share one-use cards.
const pendingScopes = new WeakMap<MainRuntime, Map<string, Promise<string | null>>>();
const approvalSuggestionTrackers = new WeakMap<MainRuntime, ApprovalSuggestionTracker>();

function getSuggestionTracker(rt: MainRuntime): ApprovalSuggestionTracker {
  let tracker = approvalSuggestionTrackers.get(rt);
  if (!tracker) {
    tracker = new ApprovalSuggestionTracker();
    approvalSuggestionTrackers.set(rt, tracker);
  }
  return tracker;
}

function syncAttentionBadge(rt: MainRuntime): void {
  const count = (rt.pendingPermissions?.size ?? 0) + (rt.pendingElicitations?.size ?? 0);
  void import("./MainRuntimeSystem.js")
    .then((sys) => {
      sys.updatePendingAttentionBadge?.(count);
    })
    .catch(() => {});
}

function dismissPermNotification(tag: string): void {
  void import("./MainRuntimeSystem.js")
    .then((sys) => {
      sys.dismissDesktopNotification?.(tag);
    })
    .catch(() => {});
}

function isLoomiSessionId(sessionId?: string | null): boolean {
  return Boolean(sessionId && (sessionId.startsWith("loomi:") || sessionId.startsWith("loomi-scope:")));
}
export async function requestDirectPermission(
  rt: MainRuntime,
  sessionId: string,
  params: ToolPermission,
  connectorSignal?: AbortSignal,
  approvalCacheKey?: string,
  options?: { lifecycleSignal?: AbortSignal }
): Promise<boolean> {
  const lifecycleSignal = options?.lifecycleSignal;
  const turn = lifecycleSignal ? undefined : rt.activeTurns.get(sessionId);
  const revision = rt.liveSessionRevision;
  const sessionRevision = rt.sessionRevisions?.get(sessionId);
  const current = () =>
    !(lifecycleSignal ?? turn?.signal)?.aborted &&
    !connectorSignal?.aborted &&
    (lifecycleSignal ? true : turn === rt.activeTurns.get(sessionId)) &&
    revision === rt.liveSessionRevision &&
    sessionRevision === rt.sessionRevisions?.get(sessionId);
  const policy = await rt.configStore.getPermissionPolicy();
  const cacheKey = approvalCacheKey ?? sessionId;
  const isLoomi = isLoomiSessionId(sessionId);
  if (!current()) return false;
  const isMcpCall = params.permKey.startsWith('["mcp",');
  if (isMcpCall) {
    if (
      !params.onceOnly &&
      !params.requireLiveConfirm &&
      params.isReadOnly &&
      policy.autoApproveExternalMcpReads
    ) {
      return true;
    }
  } else {
    if (
      !params.onceOnly &&
      !params.requireLiveConfirm &&
      params.isReadOnly &&
      policy.autoApproveProjectReads
    ) {
      return true;
    }
    if (
      !isLoomi &&
      !params.onceOnly &&
      !params.requireLiveConfirm &&
      params.kind === "edit" &&
      params.permKey.startsWith("edit::") &&
      policy.autoApproveProjectWrites
    ) {
      const targetRel = params.permKey.slice("edit::".length);
      if (!isProtectedSensitiveFile(targetRel, policy.protectedFilePatterns).protected) {
        return true;
      }
    }
    if (params.kind === "execute" && params.permKey.startsWith("execute::")) {
      const cmd = params.permKey.slice("execute::".length);
      const sess = rt.db?.getSession?.(sessionId);
      const projectRoot = sess ? rt.db?.getProject?.(sess.projectId)?.path : undefined;
      const verdict = evaluateShellCommandPolicy(cmd, policy, {
        projectRoot,
        dataDir: rt.dataDir,
      });
      if (verdict.decision === "deny") return false;
      if (verdict.decision === "allow" && !isLoomi && !params.onceOnly && !params.requireLiveConfirm)
        return true;
    }
  }
  const approvedSet = rt.apiSessionApprovedPermissions.get(cacheKey) ?? new Set<string>();
  const skipRemember = isMcpCall && !params.isReadOnly && policy.requireConfirmForExternalWrites !== false;
  const rememberKey = params.rememberKey ?? params.permKey;
  const suppressRemember = params.allowSessionRemember === false;
  const unscopedCommand = params.permKey.startsWith("execute::") && !params.rememberKey;
  const allowRemember =
    !suppressRemember &&
    !unscopedCommand &&
    !params.onceOnly &&
    !params.requireLiveConfirm &&
    !skipRemember &&
    Boolean(policy.rememberSessionApprovals);
  if (allowRemember && approvedSet.has(rememberKey)) {
    return true;
  }

  const registry = pendingScopes.get(rt) ?? new Map<string, Promise<string | null>>();
  const scope = allowRemember
    ? createHash("sha256")
        .update(
          JSON.stringify([
            sessionId,
            cacheKey,
            revision,
            sessionRevision,
            rememberKey,
            params.kind,
            params.title,
            params.summary,
          ])
        )
        .digest("hex")
    : null;
  const pending = scope && registry.get(scope);
  if (pending) {
    const previous = await pending;
    return (
      previous === "allow_always" &&
      current() &&
      Boolean(rt.apiSessionApprovedPermissions.get(cacheKey)?.has(rememberKey))
    );
  }
  const requestId = randomUUID();
  const payload: PermissionRequestPayload = {
    requestId,
    sessionId,
    title: params.title,
    kind: params.kind,
    summary: params.summary,
    ...(lifecycleSignal ? { lifecycleOwned: true } : {}),
    ...(params.cua ? { cua: params.cua } : {}),
    options: [
      ...(params.grantTask
        ? [{ optionId: "allow_task", name: t("rt.perm.allowTask"), kind: "allow_once" as const }]
        : []),
      { optionId: "allow_once", name: t("rt.perm.allowOnce"), kind: "allow_once" },
      ...(allowRemember
        ? [
            {
              optionId: "allow_always",
              name: t("rt.perm.allowSessionSimilar"),
              kind: "allow_always" as const,
            },
          ]
        : []),
      { optionId: "reject", name: t("rt.perm.reject"), kind: "reject_once" },
    ],
  };

  const ownerSignal = lifecycleSignal ?? turn?.signal;
  const signal =
    ownerSignal && connectorSignal
      ? AbortSignal.any([ownerSignal, connectorSignal])
      : (ownerSignal ?? connectorSignal);
  const notifTag = `perm:${requestId}`;
  const choice = new Promise<string | null>((resolveChoice) => {
    const abort = () => {
      if (!rt.pendingPermissions.delete(requestId)) return;
      dismissPermNotification(notifTag);
      syncAttentionBadge(rt);
      rt.sessionWorkflows?.clearApprovalPending(sessionId, requestId);
      sendEvent(rt, { type: "permission_resolved", sessionId, requestId });
      resolveChoice(null);
    };
    signal?.addEventListener("abort", abort, { once: true });
    rt.pendingPermissions.set(requestId, {
      sessionId,
      ...(lifecycleSignal ? { lifecycleOwned: true } : {}),
      resolve: (value) => {
        signal?.removeEventListener("abort", abort);
        dismissPermNotification(notifTag);
        syncAttentionBadge(rt);
        rt.sessionWorkflows?.clearApprovalPending(sessionId, requestId);
        resolveChoice(value);
      },
    });
    syncAttentionBadge(rt);
  });
  rt.sessionWorkflows?.setApprovalPending(sessionId, requestId, params.title);

  if (scope) {
    registry.set(scope, choice);
    pendingScopes.set(rt, registry);
  }
  sendEvent(rt, {
    type: "turn_stage",
    sessionId,
    stage: "waiting_permission",
    label: t("rt.stage.waitingPermission", { title: params.title }),
  });
  sendEvent(rt, { type: "permission_request", sessionId, request: payload });
  if (
    !isLoomi &&
    rt.cachedPreferences.notifications.permissionNeededInBackground &&
    (!rt.mainWindow || rt.mainWindow.isDestroyed() || !rt.mainWindow.isFocused())
  ) {
    const targetSess = rt.db.getSession(sessionId);
    showDesktopNotification(
      t("rt.perm.notifTitle"),
      params.title,
      () => sendAppNavigate(rt, { tab: "chat", projectId: targetSess?.projectId, sessionId }),
      undefined,
      undefined,
      { tag: notifTag }
    );
  }

  const chosen = await choice;
  dismissPermNotification(notifTag);
  syncAttentionBadge(rt);
  if (scope && registry.get(scope) === choice) registry.delete(scope);
  if (!current()) return false;
  if (chosen === "allow_task" && params.grantTask) {
    params.grantTask();
    return current();
  }
  if (chosen === "allow_once" || (allowRemember && chosen === "allow_always")) {
    if (allowRemember && chosen === "allow_always") {
      // Never resurrect a stale `approvedSet` snapshot after clearSessionApprovals / invalidation.
      const latest = rt.apiSessionApprovedPermissions.get(cacheKey) ?? new Set<string>();
      latest.add(rememberKey);
      rt.apiSessionApprovedPermissions.set(cacheKey, latest);
    } else if (
      chosen === "allow_once" &&
      params.isReadOnly &&
      !params.onceOnly &&
      !params.requireLiveConfirm
    ) {
      const suggestion = getSuggestionTracker(rt).recordManualApproval(sessionId, {
        kind: params.kind,
        permKey: rememberKey,
        title: params.title,
        isReadOnly: true,
      });
      if (suggestion?.suggestRemember) {
        sendEvent(rt, {
          type: "notice",
          sessionId,
          severity: "info",
          title: "可记住此类只读权限",
          description: `您已连续 ${suggestion.count} 次手动批准「${params.title}」，下次可选择「本会话同类允许」以减少打断。`,
        });
      }
    }
    sendEvent(rt, {
      type: "turn_stage",
      sessionId,
      stage: "tooling",
      label: t("rt.stage.approvedContinuing", { title: params.title }),
    });
    return true;
  }

  const ownerAborted = lifecycleSignal
    ? lifecycleSignal.aborted
    : Boolean(rt.activeTurns.get(sessionId)?.signal.aborted);
  if (!connectorSignal?.aborted && !ownerAborted) {
    sendEvent(rt, {
      type: "turn_stage",
      sessionId,
      stage: "waiting_response",
      label: t("rt.stage.deniedWaiting"),
    });
  }
  return false;
}
