import { randomUUID } from "node:crypto";
import * as acp from "@agentclientprotocol/sdk";
import { t } from "@veloom/shared/I18nRuntime.js";
import { resolveProjectPath } from "@veloom/shared/ProjectFiles.js";
import type { ElicitationDecisionPayload, PermissionRequestPayload } from "@veloom/shared/Types.js";
import {
  HOST_WORKSPACE_LOOMI_TOOL_NAMES,
  HOST_WORKSPACE_READ_TOOL_NAMES,
} from "@veloom/workspace-mcp/OfficeWriteApproval.js";
import {
  buildAcpElicitationResponse,
  type createAcpMcpApprovalTracker,
  evaluateInteractiveAcpPermission,
  extractShellCommandText,
  parseAcpElicitationRequest,
} from "./AcpInteractions.js";
import {
  classifyToolScope,
  extractChangedPathsOfToolCall,
  filterSafeUserPermissionOptions,
  selectSafeAutoAllowOption,
} from "./AcpScopePolicy.js";
import type { AcpToolCallTracker } from "./AcpToolCallTracker.js";
import { isLoomiSessionId } from "./LoomiSessionPool.js";
import {
  emitStage,
  type LiveSessionEntry,
  type MainRuntime,
  sendEvent,
  showDesktopNotification,
} from "./MainRuntime.js";
import { sendAppNavigate } from "./MainWindow.js";
import { type createScheduledAcpRelayGuard, matchScopedMcpPermissionRequest } from "./ScheduledAcpRelay.js";
import { isProtectedSensitiveFile } from "./SecurityRules.js";
import { isHighRiskExportAction } from "./TurnTaintGuard.js";
import { evaluateVeloomHardDeny } from "./VeloomHardDenyGuard.js";

const LOOMI_INTERNAL_WORKSPACE_MCP_TOOLS = new Set<string>([
  ...HOST_WORKSPACE_LOOMI_TOOL_NAMES,
  "veloom_present",
  "veloom_loomi_settings",
]);

const PLAN_MODE_SAFE_WORKSPACE_MCP_TOOLS = new Set<string>([
  ...HOST_WORKSPACE_READ_TOOL_NAMES,
  ...LOOMI_INTERNAL_WORKSPACE_MCP_TOOLS,
  "veloom_read_document",
  "veloom_get_canvas_selection",
  "veloom_loom_search",
  "veloom_loom_work",
]);

export function pickAllowOption(options: acp.PermissionOption[]): acp.PermissionOption | undefined {
  return selectSafeAutoAllowOption(options);
}

export function hasRemainingSessionPrompts(rt: MainRuntime, sessionId: string): boolean {
  for (const p of rt.pendingPermissions.values()) {
    if (p.sessionId === sessionId) return true;
  }
  for (const e of rt.pendingElicitations.values()) {
    if (e.sessionId === sessionId) return true;
  }
  return false;
}

export function combineSignals(a?: AbortSignal, b?: AbortSignal): AbortSignal | undefined {
  if (a && b) return AbortSignal.any([a, b]);
  return a ?? b;
}

export interface AcpPromptContext {
  rt: MainRuntime;
  sessionId: string;
  providerId: string;
  projectPath: string;
  foreground: boolean;
  entry: LiveSessionEntry;
  getClientSessionId: () => string | null | undefined;
  officeGuard: ReturnType<typeof createScheduledAcpRelayGuard>;
  mcpTracker: ReturnType<typeof createAcpMcpApprovalTracker>;
  toolTracker?: AcpToolCallTracker;
}

function promptScope(
  ctx: AcpPromptContext,
  clientSessionId: string | null | undefined,
  reqSignal?: AbortSignal
) {
  const { rt, sessionId, entry, getClientSessionId } = ctx;
  const revision = rt.liveSessionRevision;
  const eventSessionId = entry.activeEventSessionId ?? sessionId;
  const turn = rt.activeTurns.get(eventSessionId) ?? rt.activeTurns.get(sessionId);
  const cancelSignal = combineSignals(turn?.signal, reqSignal);
  const sessionRevision = rt.sessionRevisions?.get(sessionId);
  const modelId = entry.configState?.currentModelId;
  const modeId = entry.configState?.currentModeId;
  const current = () =>
    entry.inTurn &&
    !cancelSignal?.aborted &&
    revision === rt.liveSessionRevision &&
    sessionRevision === rt.sessionRevisions?.get(sessionId) &&
    modelId === entry.configState?.currentModelId &&
    modeId === entry.configState?.currentModeId &&
    clientSessionId === getClientSessionId() &&
    eventSessionId === (entry.activeEventSessionId ?? sessionId) &&
    turn === (rt.activeTurns.get(eventSessionId) ?? rt.activeTurns.get(sessionId));
  return { current, cancelSignal, eventSessionId };
}

export async function handleAcpPermissionRequest(
  ctx: AcpPromptContext,
  rawParams: acp.RequestPermissionRequest,
  reqSignal?: AbortSignal
): Promise<acp.RequestPermissionResponse> {
  const { rt, sessionId, projectPath, entry, getClientSessionId, officeGuard, mcpTracker, toolTracker } = ctx;
  const enriched = toolTracker?.enrichPermissionRequest(rawParams);
  const params = enriched?.params ?? rawParams;
  const changedPaths = enriched?.changedPaths;
  const clientSessionId = getClientSessionId();
  if (clientSessionId && params.sessionId && params.sessionId !== clientSessionId) {
    return { outcome: { outcome: "cancelled" } };
  }
  if (new Set(params.options.map((option) => option.optionId)).size !== params.options.length)
    return { outcome: { outcome: "cancelled" } };
  const { current, cancelSignal, eventSessionId } = promptScope(ctx, clientSessionId, reqSignal);
  const basePolicy = await rt.configStore.getPermissionPolicy();
  const policy = {
    ...basePolicy,
    autoApproveProjectWrites: false,
  };
  if (!current()) return { outcome: { outcome: "cancelled" } };
  try {
    await entry.foregroundHooks?.verify?.();
  } catch {
    return { outcome: { outcome: "cancelled" } };
  }
  if (!current()) return { outcome: { outcome: "cancelled" } };
  const mcpApproval = mcpTracker.resolveMcpApproval(params);
  const taskAccess = entry.activeTaskAccess;
  const isHardReadOnly = Boolean(taskAccess?.readOnly);
  const isPlanMode =
    isHardReadOnly ||
    (!isLoomiSessionId(eventSessionId) && Boolean(rt.sessionWorkflows?.getPlanMode(eventSessionId)));
  const reqToolKind = params.toolCall.kind ?? "other";
  const isCuaMcp =
    mcpApproval?.server === "veloom-computer-use" ||
    /computer[-_]?use|dsh[_-]?cua/i.test(mcpApproval?.server ?? "") ||
    /computer[-_]?use|dsh[_-]?cua/i.test(params.toolCall.title ?? "");
  const isExternalMcpReq = Boolean(mcpApproval && mcpApproval.server !== "veloom-workspace");
  const wsTool = mcpApproval?.server === "veloom-workspace" ? (mcpApproval.tool ?? "") : "";
  if (taskAccess?.noDesktop && (isCuaMcp || (!mcpApproval && reqToolKind === "execute"))) {
    return { outcome: { outcome: "cancelled" } };
  }
  if (
    taskAccess?.noCommands &&
    ((!mcpApproval && reqToolKind === "execute") ||
      wsTool === "veloom_run_python" ||
      wsTool === "veloom_job_kill" ||
      wsTool.startsWith("veloom_browser_"))
  ) {
    return { outcome: { outcome: "cancelled" } };
  }
  if (
    taskAccess?.noExtensions &&
    (isExternalMcpReq ||
      wsTool === "veloom_read_skill" ||
      wsTool === "veloom_save_personal_skill" ||
      wsTool.startsWith("veloom_mail_") ||
      wsTool.startsWith("veloom_calendar_"))
  ) {
    return { outcome: { outcome: "cancelled" } };
  }
  if (
    taskAccess?.noNetwork &&
    (isExternalMcpReq ||
      wsTool.startsWith("veloom_browser_") ||
      wsTool.startsWith("veloom_mail_") ||
      wsTool.startsWith("veloom_calendar_"))
  ) {
    return { outcome: { outcome: "cancelled" } };
  }
  if (isPlanMode) {
    const hardReadOnlyBlockedTools = new Set([
      "veloom_exit_plan_mode",
      "veloom_todo_write",
      "veloom_loomi_settings",
      "veloom_browser_snapshot",
      "veloom_browser_extract",
      "veloom_browser_screenshot",
    ]);
    const allowedPlanTools = isHardReadOnly
      ? new Set([...PLAN_MODE_SAFE_WORKSPACE_MCP_TOOLS].filter((tool) => !hardReadOnlyBlockedTools.has(tool)))
      : PLAN_MODE_SAFE_WORKSPACE_MCP_TOOLS;
    const isPlanReadSafeWorkspaceMcp =
      !isCuaMcp &&
      ((mcpApproval?.server === "veloom-workspace" &&
        Boolean(mcpApproval.tool && allowedPlanTools.has(mcpApproval.tool))) ||
        matchScopedMcpPermissionRequest(params, "veloom-workspace", allowedPlanTools));
    const isPlanReadSafe =
      isPlanReadSafeWorkspaceMcp ||
      (!isCuaMcp &&
        !mcpApproval &&
        params._meta?.is_mcp_tool_approval !== true &&
        (reqToolKind === "read" || reqToolKind === "search"));
    if (!isPlanReadSafe) {
      return { outcome: { outcome: "cancelled" } };
    }
  }
  const allowOpt = pickAllowOption(params.options);
  const branchRestricted = Array.from(entry.activeDocumentScopes?.values() ?? []).some(
    (scope) => (scope.allowedNodeIds?.length ?? 0) > 0
  );
  if (branchRestricted && mcpApproval?.server !== "veloom-workspace") {
    const kind = params.toolCall.kind ?? "other";
    if (["read", "search", "execute", "edit", "delete", "move"].includes(kind)) {
      return { outcome: { outcome: "cancelled" } };
    }
  }

  const locations = params.toolCall.locations ?? [];
  const candidatePaths = Array.isArray(changedPaths)
    ? changedPaths
    : locations.map((loc) => loc.path).filter((p): p is string => typeof p === "string" && p.length > 0);
  const hasProtectedFile = candidatePaths.some(
    (p) => isProtectedSensitiveFile(p, policy.protectedFilePatterns).protected
  );

  const cuaKillSwitchTripped = Boolean(
    rt.cuaKillSwitchTrippedSessions?.has(eventSessionId) || rt.cuaKillSwitchTrippedSessions?.has(sessionId)
  );
  const hasRawInput =
    params.toolCall.rawInput !== undefined &&
    params.toolCall.rawInput !== null &&
    (typeof params.toolCall.rawInput !== "object" || Object.keys(params.toolCall.rawInput).length > 0);
  const rawInputText =
    changedPaths === "unknown" || hasRawInput
      ? (() => {
          try {
            return JSON.stringify([params.toolCall.title ?? "", params.toolCall.rawInput ?? null]);
          } catch {
            return String(params.toolCall.title ?? "");
          }
        })()
      : undefined;
  const preHardDeny = evaluateVeloomHardDeny({
    kind: params.toolCall.kind ?? "other",
    changedPaths: changedPaths ?? candidatePaths,
    rawInputText,
    commandText:
      (params.toolCall.kind ?? "other") === "execute"
        ? extractShellCommandText(params.toolCall.rawInput, params.toolCall.title)
        : "",
    projectRoot: projectPath,
    dataDir: rt.dataDir,
    protectedFilePatterns: policy.protectedFilePatterns,
    cuaKillSwitchTripped,
  });
  if (preHardDeny.deny) {
    return { outcome: { outcome: "cancelled" } };
  }

  // Only allow officeGuard delegation AFTER Plan Mode, branch scope, and Redline hard-deny checks,
  // and reject any call carrying native shell commands or file locations (blocking spoofed execute/edit).
  const hasNativeShellOrLocations =
    Boolean(extractShellCommandText(params.toolCall.rawInput, undefined).trim()) || locations.length > 0;
  if (!hasNativeShellOrLocations) {
    const delegated = officeGuard.permission(params);
    if (delegated?.outcome.outcome === "selected") return delegated;
  }

  let scoped: boolean[] = [];
  if (!mcpApproval) {
    const scopeVerdict = classifyToolScope({
      kind: params.toolCall.kind ?? "other",
      changedPaths: changedPaths ?? extractChangedPathsOfToolCall(params.toolCall),
      projectRoot: projectPath,
      trustedExternalReadDirs: policy.trustedExternalReadDirs,
    });
    if (
      scopeVerdict.scope === "in_workspace_read" ||
      scopeVerdict.scope === "in_workspace_write" ||
      scopeVerdict.scope === "trusted_external_read"
    ) {
      scoped = scopeVerdict.resolvedPaths.map(() => true);
    } else if (scopeVerdict.scope === "outside_workspace") {
      scoped = [false];
    } else {
      scoped = [];
    }
  }

  const captureApprovedEditCheckpoints = async () => {
    const toolKind = params.toolCall.kind ?? "other";
    if (toolKind !== "edit" && toolKind !== "delete" && toolKind !== "move") return;
    if (!entry.activeCheckpointRecorder || locations.length === 0) return;
    for (const loc of locations) {
      if (!loc?.path) continue;
      const resolvedInProject = await resolveProjectPath(projectPath, loc.path, true).catch(() => null);
      if (resolvedInProject) {
        await entry.activeCheckpointRecorder.captureBeforeWrite(resolvedInProject).catch(() => {});
      }
    }
  };

  const toolKind = params.toolCall.kind ?? "other";
  const isOutsideProjectEdit =
    (toolKind === "edit" || toolKind === "delete" || toolKind === "move") &&
    (changedPaths === "unknown" || (scoped.length > 0 && !scoped.every(Boolean)));
  const isExternalMcp = Boolean(mcpApproval && mcpApproval.server !== "veloom-workspace");
  const isTaintedHighRisk = Boolean(
    entry.turnTaintGuard?.isTainted() &&
      (toolKind === "execute" ||
        isExternalMcp ||
        isOutsideProjectEdit ||
        isHighRiskExportAction(
          mcpApproval?.tool ?? params.toolCall.title ?? "",
          toolKind,
          isOutsideProjectEdit
        ))
  );

  const verdict = evaluateInteractiveAcpPermission({
    params,
    policy,
    mcpApproval,
    approvedPermissionKeys: isTaintedHighRisk ? new Set<string>() : entry.approvedPermissionKeys,
    scoped,
    hasProtectedFile,
    allowOpt,
    projectRoot: projectPath,
    dataDir: rt.dataDir,
    cuaKillSwitchTripped,
    changedPaths,
  });
  if (!current()) return { outcome: { outcome: "cancelled" } };
  if (verdict.decision === "allow") {
    await captureApprovedEditCheckpoints();
    if (!current()) return { outcome: { outcome: "cancelled" } };
    return { outcome: { outcome: "selected", optionId: verdict.optionId } };
  }
  if (verdict.decision === "deny") {
    return { outcome: { outcome: "cancelled" } };
  }

  const permitRemember =
    !isTaintedHighRisk && Boolean(verdict.allowRemember && policy.rememberSessionApprovals);
  const effectiveOptions = filterSafeUserPermissionOptions(params.options, permitRemember);
  if (!effectiveOptions.some((o) => o.kind === "allow_once" || o.kind === "allow_always")) {
    if (params.options.some((o) => o.kind === "allow_always")) {
      sendEvent(rt, {
        type: "notice",
        sessionId: eventSessionId,
        severity: "warning",
        title: t("rt.perm.noOnceTitle"),
        description: t("rt.perm.noOnceDetail", { action: verdict.title }),
      });
    }
    return { outcome: { outcome: "cancelled" } };
  }

  const taintSummaryNote = isTaintedHighRisk
    ? `[Taint Gate: this turn read external untrusted input (${entry.turnTaintGuard!.getTaintedSources().slice(0, 4).join(", ")}); single-use confirmation required]`
    : "";
  const requestId = randomUUID();
  const payload: PermissionRequestPayload = {
    requestId,
    sessionId: eventSessionId,
    title: verdict.title,
    kind: verdict.kind,
    summary: taintSummaryNote
      ? verdict.summary
        ? `${verdict.summary}\n${taintSummaryNote}`
        : taintSummaryNote
      : verdict.summary,
    options: effectiveOptions.map((o) => ({
      optionId: o.optionId,
      name:
        o.kind === "allow_always"
          ? allowOpt
            ? t("rt.perm.allowSessionSimilar")
            : t("rt.perm.allowEngineRemember", { name: o.name })
          : o.name,
      kind: o.kind,
    })),
  };
  emitStage(
    rt,
    eventSessionId,
    entry,
    "waiting_permission",
    t("rt.stage.waitingPermission", { title: verdict.title })
  );
  const syncBadge = () => {
    void import("./MainRuntimeSystem.js")
      .then((sys) => {
        sys.syncAppAttentionBadge?.(rt);
      })
      .catch(() => {});
  };
  const dismissNotif = (tag: string) => {
    void import("./MainRuntimeSystem.js")
      .then((sys) => {
        sys.dismissDesktopNotification?.(tag);
      })
      .catch(() => {});
  };
  const notifTag = `perm:${requestId}`;
  const choice = new Promise<string | null>((resolveChoice) => {
    if (cancelSignal?.aborted) {
      sendEvent(rt, { type: "permission_resolved", sessionId: eventSessionId, requestId });
      resolveChoice(null);
      return;
    }
    const onAbort = () => {
      if (rt.pendingPermissions.delete(requestId)) {
        dismissNotif(notifTag);
        syncBadge();
        rt.sessionWorkflows?.clearApprovalPending(eventSessionId, requestId);
        sendEvent(rt, { type: "permission_resolved", sessionId: eventSessionId, requestId });
        resolveChoice(null);
      }
    };
    cancelSignal?.addEventListener("abort", onAbort, { once: true });
    rt.pendingPermissions.set(requestId, {
      sessionId: eventSessionId,
      resolve: (value) => {
        cancelSignal?.removeEventListener("abort", onAbort);
        dismissNotif(notifTag);
        syncBadge();
        rt.sessionWorkflows?.clearApprovalPending(eventSessionId, requestId);
        resolveChoice(value);
      },
    });
    syncBadge();
    rt.sessionWorkflows?.setApprovalPending(eventSessionId, requestId, verdict.title);
  });
  sendEvent(rt, { type: "permission_request", sessionId: eventSessionId, request: payload });
  if (
    !isLoomiSessionId(eventSessionId) &&
    rt.cachedPreferences.notifications.permissionNeededInBackground &&
    (!rt.mainWindow || rt.mainWindow.isDestroyed() || !rt.mainWindow.isFocused())
  ) {
    const targetSess = rt.db.getSession(sessionId);
    showDesktopNotification(
      t("rt.perm.notifTitle"),
      verdict.title,
      () => sendAppNavigate(rt, { tab: "chat", projectId: targetSess?.projectId, sessionId }),
      undefined,
      undefined,
      { tag: notifTag }
    );
  }
  const chosenOptionId = await choice;
  dismissNotif(notifTag);
  syncBadge();
  if (!chosenOptionId) {
    if (!hasRemainingSessionPrompts(rt, eventSessionId)) {
      emitStage(rt, eventSessionId, entry, "waiting_response", t("rt.stage.cancelledWaiting"));
    }
    return { outcome: { outcome: "cancelled" } };
  }
  try {
    await entry.foregroundHooks?.verify?.();
  } catch {
    return { outcome: { outcome: "cancelled" } };
  }
  if (!current()) return { outcome: { outcome: "cancelled" } };
  const chosenOpt = effectiveOptions.find((o) => o.optionId === chosenOptionId);
  if (!chosenOpt) return { outcome: { outcome: "cancelled" } };
  const isRejectChoice = chosenOpt.kind === "reject_once" || chosenOpt.kind === "reject_always";
  if (isRejectChoice) {
    if (chosenOpt.kind === "reject_always" && verdict.permKey) {
      entry.approvedPermissionKeys.delete(verdict.permKey);
    }
    if (!hasRemainingSessionPrompts(rt, eventSessionId)) {
      emitStage(rt, eventSessionId, entry, "waiting_response", t("rt.stage.cancelledWaiting"));
    }
    return { outcome: { outcome: "selected", optionId: chosenOpt.optionId } };
  }
  if (chosenOpt.kind === "allow_always" && !permitRemember) {
    return { outcome: { outcome: "cancelled" } };
  }
  let wireOptionId = chosenOptionId;
  if (chosenOpt.kind === "allow_always" && permitRemember && verdict.permKey && allowOpt) {
    entry.approvedPermissionKeys.add(verdict.permKey);
    wireOptionId = allowOpt.optionId;
  }
  await captureApprovedEditCheckpoints();
  if (!current()) return { outcome: { outcome: "cancelled" } };
  if (!hasRemainingSessionPrompts(rt, eventSessionId)) {
    emitStage(
      rt,
      eventSessionId,
      entry,
      "tooling",
      t("rt.stage.approvedContinuing", { title: verdict.title })
    );
  }
  return { outcome: { outcome: "selected", optionId: wireOptionId } };
}

export async function handleAcpElicitationRequest(
  ctx: AcpPromptContext,
  params: acp.CreateElicitationRequest,
  reqSignal?: AbortSignal
): Promise<acp.CreateElicitationResponse> {
  const { rt, sessionId, entry, getClientSessionId, mcpTracker } = ctx;
  const clientSessionId = getClientSessionId();
  if (
    clientSessionId &&
    "sessionId" in params &&
    typeof params.sessionId === "string" &&
    params.sessionId &&
    params.sessionId !== clientSessionId
  ) {
    return { action: "cancel" };
  }
  const { current, cancelSignal, eventSessionId } = promptScope(ctx, clientSessionId, reqSignal);
  if (!current()) {
    return { action: "cancel" };
  }
  try {
    await entry.foregroundHooks?.verify?.();
  } catch {
    return { action: "cancel" };
  }
  const requestId = randomUUID();
  if (!current()) return { action: "cancel" };
  const rawToolCallId = "toolCallId" in params ? params.toolCallId : null;
  const toolCallId = typeof rawToolCallId === "string" ? rawToolCallId : null;
  const parsed = parseAcpElicitationRequest(
    params,
    requestId,
    eventSessionId,
    mcpTracker.getToolMeta(toolCallId)
  );
  if (!parsed.ok) {
    if (parsed.reason === "unsafe_url") {
      sendEvent(rt, {
        type: "notice",
        sessionId: eventSessionId,
        severity: "warning",
        title: t("rt.perm.unsafeUrlTitle"),
        description: parsed.rawUrl
          ? t("rt.perm.unsafeUrlDetail", { url: parsed.rawUrl })
          : t("rt.perm.unsafeUrlInvalid"),
      });
      return { action: "decline" };
    }
    throw acp.RequestError.invalidParams(parsed.detail || "Unsupported elicitation request");
  }

  const payload = parsed.payload;
  emitStage(
    rt,
    eventSessionId,
    entry,
    "waiting_permission",
    t("rt.stage.waitingInput", { title: payload.title })
  );
  const syncBadge = () => {
    void import("./MainRuntimeSystem.js")
      .then((sys) => {
        sys.syncAppAttentionBadge?.(rt);
      })
      .catch(() => {});
  };
  const reply = new Promise<ElicitationDecisionPayload>((resolveDecision) => {
    if (cancelSignal?.aborted) {
      sendEvent(rt, { type: "elicitation_resolved", sessionId: eventSessionId, requestId });
      resolveDecision({ action: "cancel" });
      return;
    }
    const onAbort = () => {
      if (rt.pendingElicitations.delete(requestId)) {
        syncBadge();
        rt.sessionWorkflows?.clearApprovalPending(eventSessionId, requestId);
        sendEvent(rt, { type: "elicitation_resolved", sessionId: eventSessionId, requestId });
        resolveDecision({ action: "cancel" });
      }
    };
    cancelSignal?.addEventListener("abort", onAbort, { once: true });
    rt.pendingElicitations.set(requestId, {
      sessionId: eventSessionId,
      elicitationId: payload.elicitationId,
      resolve: (value) => {
        cancelSignal?.removeEventListener("abort", onAbort);
        syncBadge();
        rt.sessionWorkflows?.clearApprovalPending(eventSessionId, requestId);
        resolveDecision(value);
      },
    });
    syncBadge();
    rt.sessionWorkflows?.setApprovalPending(eventSessionId, requestId, payload.title);
  });
  sendEvent(rt, { type: "elicitation_request", sessionId: eventSessionId, request: payload });
  if (
    !isLoomiSessionId(eventSessionId) &&
    rt.cachedPreferences.notifications.permissionNeededInBackground &&
    (!rt.mainWindow || rt.mainWindow.isDestroyed() || !rt.mainWindow.isFocused())
  ) {
    const targetSess = rt.db.getSession(sessionId);
    showDesktopNotification(t("rt.perm.elicitationNotifTitle"), payload.title, () =>
      sendAppNavigate(rt, { tab: "chat", projectId: targetSess?.projectId, sessionId })
    );
  }

  const decision = await reply;
  if (!current()) return { action: "cancel" };

  if (decision.action === "accept") {
    try {
      await entry.foregroundHooks?.verify();
    } catch {
      return { action: "cancel" };
    }
  }
  if (!current()) return { action: "cancel" };
  if (!hasRemainingSessionPrompts(rt, eventSessionId)) {
    if (decision.action === "accept") {
      emitStage(
        rt,
        eventSessionId,
        entry,
        "tooling",
        t("rt.stage.submittedContinuing", { title: payload.title })
      );
    } else {
      emitStage(rt, eventSessionId, entry, "waiting_response", t("rt.stage.cancelledInputWaiting"));
    }
  }
  return buildAcpElicitationResponse(payload, decision);
}
