import { createHash, randomUUID } from "node:crypto";
import type { PermissionRequestPayload } from "@veloom/shared/Types.js";
import type { ToolPermission } from "./ExternalToolPermissions.js";
import { sendAppNavigate } from "./MainWindow.js";
import { type MainRuntime, sendEvent, showDesktopNotification } from "./MainRuntime.js";
import { evaluateShellCommandPolicy, isProtectedSensitiveFile } from "./SecurityRules.js";

// Identical requests in the same turn may share the prompt. Only a deliberate
// session grant can authorize more than one dispatch. Never share one-use cards.
const pendingScopes = new WeakMap<MainRuntime, Map<string, Promise<string | null>>>();

function isLoomiSessionId(sessionId?: string | null): boolean {
  return Boolean(sessionId && (sessionId.startsWith("loomi:") || sessionId.startsWith("loomi-scope:")));
}
export async function requestDirectPermission(
  rt: MainRuntime,
  sessionId: string,
  params: ToolPermission,
  connectorSignal?: AbortSignal,
  approvalCacheKey?: string
): Promise<boolean> {
  const turn = rt.activeTurns.get(sessionId);
  const revision = rt.liveSessionRevision;
  const sessionRevision = rt.sessionRevisions?.get(sessionId);
  const current = () =>
    !turn?.signal.aborted &&
    !connectorSignal?.aborted &&
    turn === rt.activeTurns.get(sessionId) &&
    revision === rt.liveSessionRevision &&
    sessionRevision === rt.sessionRevisions?.get(sessionId);
  const policy = await rt.configStore.getPermissionPolicy();
  const cacheKey = approvalCacheKey ?? sessionId;
  const isLoomi = isLoomiSessionId(sessionId);
  if (!current()) return false;
  const isMcpCall = params.permKey.startsWith('["mcp",');
  if (isMcpCall) {
    if (!params.onceOnly && params.isReadOnly && policy.autoApproveExternalMcpReads) {
      return true;
    }
  } else {
    if (!params.onceOnly && params.isReadOnly && policy.autoApproveProjectReads) {
      return true;
    }
    if (
      !isLoomi &&
      !params.onceOnly &&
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
      const verdict = evaluateShellCommandPolicy(cmd, policy);
      if (verdict.decision === "deny") return false;
      if (verdict.decision === "allow" && !isLoomi && !params.onceOnly) return true;
    }
  }
  const approvedSet = rt.apiSessionApprovedPermissions.get(cacheKey) ?? new Set<string>();
  const skipRemember = isMcpCall && !params.isReadOnly && policy.requireConfirmForExternalWrites !== false;
  const rememberKey = params.rememberKey ?? params.permKey;
  const unscopedCommand = params.permKey.startsWith("execute::") && !params.rememberKey;
  const allowRemember =
    !unscopedCommand && !params.onceOnly && !skipRemember && Boolean(policy.rememberSessionApprovals);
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
    options: [
      ...(params.grantTask
        ? [{ optionId: "allow_task", name: "本任务允许", kind: "allow_once" as const }]
        : []),
      { optionId: "allow_once", name: "本次允许", kind: "allow_once" },
      ...(allowRemember
        ? [{ optionId: "allow_always", name: "本会话同类操作始终允许", kind: "allow_always" as const }]
        : []),
      { optionId: "reject", name: "拒绝", kind: "reject_once" },
    ],
  };

  const signal =
    turn && connectorSignal
      ? AbortSignal.any([turn.signal, connectorSignal])
      : (turn?.signal ?? connectorSignal);
  const choice = new Promise<string | null>((resolveChoice) => {
    const abort = () => {
      if (!rt.pendingPermissions.delete(requestId)) return;
      sendEvent(rt, { type: "permission_resolved", sessionId, requestId });
      resolveChoice(null);
    };
    signal?.addEventListener("abort", abort, { once: true });
    rt.pendingPermissions.set(requestId, {
      sessionId,
      resolve: (value) => {
        signal?.removeEventListener("abort", abort);
        resolveChoice(value);
      },
    });
  });

  if (scope) {
    registry.set(scope, choice);
    pendingScopes.set(rt, registry);
  }
  sendEvent(rt, {
    type: "turn_stage",
    sessionId,
    stage: "waiting_permission",
    label: `等待你的确认：${params.title}`,
  });
  sendEvent(rt, { type: "permission_request", sessionId, request: payload });
  if (
    !isLoomi &&
    rt.cachedPreferences.notifications.permissionNeededInBackground &&
    (!rt.mainWindow || rt.mainWindow.isDestroyed() || !rt.mainWindow.isFocused())
  ) {
    const targetSess = rt.db.getSession(sessionId);
    showDesktopNotification("Veloom 需要你的权限确认", params.title, () =>
      sendAppNavigate(rt, { tab: "chat", projectId: targetSess?.projectId, sessionId })
    );
  }

  const chosen = await choice;
  if (scope && registry.get(scope) === choice) registry.delete(scope);
  if (!current()) return false;
  if (chosen === "allow_task" && params.grantTask) {
    params.grantTask();
    return current();
  }
  if (chosen === "allow_once" || (allowRemember && chosen === "allow_always")) {
    if (allowRemember && chosen === "allow_always") {
      const latest = rt.apiSessionApprovedPermissions.get(cacheKey) ?? approvedSet;
      latest.add(rememberKey);
      rt.apiSessionApprovedPermissions.set(cacheKey, latest);
    }
    sendEvent(rt, {
      type: "turn_stage",
      sessionId,
      stage: "tooling",
      label: `已确认，继续执行：${params.title}`,
    });
    return true;
  }

  if (!connectorSignal?.aborted && !rt.activeTurns.get(sessionId)?.signal.aborted) {
    sendEvent(rt, {
      type: "turn_stage",
      sessionId,
      stage: "waiting_response",
      label: "已拒绝该操作，等待模型继续…",
    });
  }
  return false;
}
