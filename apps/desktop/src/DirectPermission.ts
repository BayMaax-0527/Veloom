import { randomUUID } from "node:crypto";
import type { PermissionRequestPayload } from "@veloom/shared/Types.js";
import type { ToolPermission } from "./ExternalToolPermissions.js";
import { sendAppNavigate } from "./MainWindow.js";
import { type MainRuntime, sendEvent, showDesktopNotification } from "./MainRuntime.js";
import { evaluateShellCommandPolicy, isProtectedSensitiveFile } from "./SecurityRules.js";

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
  const policy = await rt.configStore.getPermissionPolicy();
  const cacheKey = approvalCacheKey ?? sessionId;
  const isLoomi = isLoomiSessionId(sessionId);
  if (rt.activeTurns.get(sessionId)?.signal.aborted || connectorSignal?.aborted) return false;
  const isMcpCall = params.permKey.startsWith('["mcp",');
  if (isMcpCall) {
    if (params.isReadOnly && policy.autoApproveExternalMcpReads) {
      return true;
    }
    if (!params.isReadOnly && policy.requireConfirmForExternalWrites !== false) {
      // Force confirmation card even if session remembered other approvals
    }
  } else {
    if (params.isReadOnly && policy.autoApproveProjectReads) {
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
  const allowRemember = !params.onceOnly && !skipRemember && Boolean(policy.rememberSessionApprovals);
  if (allowRemember && approvedSet.has(params.permKey)) {
    return true;
  }

  const requestId = randomUUID();
  const payload: PermissionRequestPayload = {
    requestId,
    sessionId,
    title: params.title,
    kind: params.kind,
    summary: params.summary,
    options: [
      { optionId: "allow_once", name: "本次允许", kind: "allow_once" },
      ...(allowRemember
        ? [{ optionId: "allow_always", name: "本会话同类操作始终允许", kind: "allow_always" as const }]
        : []),
      { optionId: "reject", name: "拒绝", kind: "reject_once" },
    ],
  };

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

  const chosen = await new Promise<string | null>((resolveChoice) => {
    const abort = () => {
      rt.pendingPermissions.delete(requestId);
      sendEvent(rt, { type: "permission_resolved", sessionId, requestId });
      resolveChoice(null);
    };
    if (connectorSignal?.aborted) {
      abort();
      return;
    }
    connectorSignal?.addEventListener("abort", abort, { once: true });
    rt.pendingPermissions.set(requestId, {
      sessionId,
      resolve: (value) => {
        connectorSignal?.removeEventListener("abort", abort);
        resolveChoice(value);
      },
    });
  });

  if (chosen === "allow_once" || (allowRemember && chosen === "allow_always")) {
    if (allowRemember && chosen === "allow_always") {
      approvedSet.add(params.permKey);
      rt.apiSessionApprovedPermissions.set(cacheKey, approvedSet);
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
