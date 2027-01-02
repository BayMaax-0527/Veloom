import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import type { ApiChatTurnMessage } from "@veloom/acp-gateway";
import { t } from "@veloom/shared/I18nRuntime.js";
import { isBlockedSensitiveHostPath } from "@veloom/shared/SensitivePathRules.js";
import type {
  MessageRecord,
  PromptAttachment,
  StreamEvent,
  TimelineBlock,
  TurnInboxItem,
} from "@veloom/shared/Types.js";
import { canonicalPathsEqualSync } from "@veloom/shared/WinFsHelpers.js";
import { parsePlanSlashCommand, TODO_WRITE_TOOL_NAME } from "./AgentWorkflowSchemas.js";
import { computeHistoryRecipient } from "./ChatHandoff.js";
import { buildApiChatHistory } from "./ChatImageHistory.js";
import { scopedHistory } from "./ConversationHistory.js";
import { syncLiveAcpSessionForPlanMode } from "./MainAcpConfig.js";
import type { MainRuntime } from "./MainRuntime.js";
import { getOrCreateTurnInbox, sendEvent } from "./MainRuntime.js";
import { isRuntimeQuiescing, setRuntimeQuiescing } from "./RuntimeQuiesceState.js";

export { type PlanSlashParseResult, parsePlanSlashCommand } from "./AgentWorkflowSchemas.js";
export { isRuntimeQuiescing, setRuntimeQuiescing };

import { applyGoalSlashCommand } from "./GoalDriverHelpers.js";

export { type GoalSlashParseResult, parseGoalSlashCommand } from "./GoalDriver.js";

import { assertApiProfileCredentialsAvailable } from "./PluginRuntimePrerequisites.js";
import { enrichPromptWithSessionReferences } from "./SessionReferenceService.js";
import { compactSessionHistory } from "./SettingsSystemIpc.js";
import { veloomLogger } from "./VeloomLogger.js";

interface TrackedTurnEntry {
  sessionId: string;
  controller: AbortController;
  done: Promise<void>;
}

const trackedTurnsByRuntime = new WeakMap<MainRuntime, Set<TrackedTurnEntry>>();
const tearingDownSessions = new WeakMap<MainRuntime, Map<string, "delete" | "archive" | "hide">>();

export function beginSessionTeardown(
  rt: MainRuntime,
  sessionId: string,
  reason: "delete" | "archive" | "hide"
): () => void {
  let map = tearingDownSessions.get(rt);
  if (!map) {
    map = new Map();
    tearingDownSessions.set(rt, map);
  }
  const prev = map.get(sessionId);
  map.set(sessionId, reason);
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    const current = tearingDownSessions.get(rt);
    if (!current) return;
    if (prev !== undefined) current.set(sessionId, prev);
    else current.delete(sessionId);
  };
}

export function isSessionTearingDown(rt: MainRuntime, sessionId: string): boolean {
  return Boolean(tearingDownSessions.get(rt)?.has(sessionId));
}

export function isSessionDeleting(rt: MainRuntime, sessionId: string): boolean {
  return tearingDownSessions.get(rt)?.get(sessionId) === "delete";
}

export function trackActiveTurn(rt: MainRuntime, sessionId: string, controller: AbortController): () => void {
  let set = trackedTurnsByRuntime.get(rt);
  if (!set) {
    set = new Set();
    trackedTurnsByRuntime.set(rt, set);
  }
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  const entry: TrackedTurnEntry = { sessionId, controller, done };
  set.add(entry);
  let settled = false;
  return () => {
    if (settled) return;
    settled = true;
    set?.delete(entry);
    resolveDone();
  };
}

async function awaitBoundedPromises(
  promises: readonly Promise<unknown>[],
  timeoutMs: number
): Promise<boolean> {
  if (promises.length === 0) return true;
  let timer: NodeJS.Timeout | undefined;
  let timedOut = false;
  try {
    await Promise.race([
      Promise.allSettled(promises),
      new Promise<void>((resolve) => {
        timer = setTimeout(
          () => {
            timedOut = true;
            resolve();
          },
          Math.max(50, timeoutMs)
        );
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
  return !timedOut;
}

export async function waitForActiveTurn(
  rt: MainRuntime,
  sessionId: string,
  timeoutMs = 3000
): Promise<boolean> {
  const set = trackedTurnsByRuntime.get(rt);
  if (!set || set.size === 0) return true;
  const matching = [...set].filter((entry) => entry.sessionId === sessionId).map((entry) => entry.done);
  return awaitBoundedPromises(matching, timeoutMs);
}

export async function drainAllActiveTurns(rt: MainRuntime, timeoutMs = 4000): Promise<boolean> {
  const deadline = Date.now() + Math.max(50, timeoutMs);
  for (let pass = 0; pass < 4; pass += 1) {
    const set = trackedTurnsByRuntime.get(rt);
    if (!set || set.size === 0) return true;
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) return false;
    const snapshot = [...set].map((entry) => entry.done);
    const settled = await awaitBoundedPromises(snapshot, remainingMs);
    if (!settled) return false;
  }
  const remaining = trackedTurnsByRuntime.get(rt);
  return !remaining || remaining.size === 0;
}

export function emitTurnErrorIfSessionPresent(rt: MainRuntime, sessionId: string, message: string): void {
  let sessionExists = true;
  try {
    sessionExists = Boolean(rt.db?.getSession?.(sessionId));
  } catch {
    sessionExists = false;
  }
  if (sessionExists && !isSessionTearingDown(rt, sessionId)) {
    sendEvent(rt, { type: "turn_error", sessionId, error: message });
  }
}

export function rehydratePersistedSessionLocalPaths(params: {
  rt: MainRuntime;
  prior: readonly MessageRecord[];
  getAttachments: (msg: MessageRecord) => PromptAttachment[] | undefined;
  retryAnchorAttachments?: readonly PromptAttachment[];
  projectRoot?: string | null;
  protectedFilePatterns?: readonly string[];
}): Set<string> {
  const rehydrated = new Set<string>();
  const consider = (atts?: readonly PromptAttachment[]) => {
    if (!atts) return;
    for (const att of atts) {
      if (att.kind !== "file" && att.kind !== "image") continue;
      const rawPath = att.path?.trim();
      if (!rawPath) continue;
      let realTarget: string;
      try {
        realTarget = realpathSync(rawPath);
      } catch {
        continue;
      }
      const blocked = isBlockedSensitiveHostPath({
        realTargetPath: realTarget,
        dataDir: params.rt.dataDir,
        ...(params.projectRoot ? { allowedDataSubdirs: [params.projectRoot] } : {}),
        ...(params.protectedFilePatterns?.length
          ? { protectedFilePatterns: [...params.protectedFilePatterns] }
          : {}),
      });
      if (blocked.blocked) continue;
      rehydrated.add(realTarget);
      if (canonicalPathsEqualSync(realTarget, rawPath)) {
        rehydrated.add(rawPath);
      }
    }
  };
  for (const msg of params.prior) {
    if (msg.role === "user") consider(params.getAttachments(msg));
  }
  consider(params.retryAnchorAttachments);
  return rehydrated;
}

export function collectSessionAuthorizedPaths(
  rt: MainRuntime,
  safeAttachments: readonly PromptAttachment[],
  prior: readonly MessageRecord[],
  getAttachments: (msg: MessageRecord) => PromptAttachment[] | undefined,
  verifiedScopes?: ReadonlyMap<string, { revision: string }>,
  rehydratedPaths?: ReadonlySet<string>
): Set<string> {
  const authorized = new Set<string>();
  const add = (atts?: readonly PromptAttachment[]) => {
    if (!atts) return;
    for (const att of atts) {
      if (!att.path) continue;
      // A citation may originate directly from a project preview. It is scoped to
      // this turn and to the revision verified when binding the document.
      if (
        rt.authorizedChatLocalPaths?.has(att.path) ||
        rehydratedPaths?.has(att.path) ||
        (att.kind === "file" &&
          att.docScope &&
          !att.nodeIds &&
          att.documentRef &&
          att.documentRef.revision === verifiedScopes?.get(att.path)?.revision)
      ) {
        authorized.add(att.path);
      }
    }
  };
  add(safeAttachments);
  for (const msg of prior) add(getAttachments(msg));
  return authorized;
}

export function commitOverflowRecoveredScope(
  rt: MainRuntime,
  sessionId: string,
  nextStream: string,
  opts?: {
    unverified?: boolean;
    provider?: import("@veloom/shared/Types.js").ProviderId;
    model?: string | null;
    profile?: import("@veloom/shared/Types.js").ApiProviderProfile | null;
  }
): boolean {
  const latestScope = rt.db.historyScope?.(sessionId);
  if (!latestScope) return false;
  const salt = latestScope.salt ?? latestScope.stream;
  const nextRecipient = opts?.unverified
    ? "unverified"
    : opts?.provider !== undefined || opts?.profile !== undefined
      ? computeHistoryRecipient(salt, opts?.profile ?? null)
      : latestScope.recipient;
  rt.db.saveHistoryScope?.(sessionId, {
    ...latestScope,
    salt,
    stream: nextStream,
    ...(opts?.provider !== undefined ? { provider: opts.provider } : {}),
    ...(opts?.model !== undefined ? { model: opts.model } : {}),
    recipient: nextRecipient,
  });
  return true;
}

export function isCliAuthFailureMessage(message: string): boolean {
  return (
    message.includes("尚未完成登录授权") ||
    /(?:authentication required|auth(?:entication)? failed|not logged in|please log ?in|login required)/i.test(
      message
    )
  );
}

export function formatTurnInboxItemsForStandaloneTurn(items: readonly TurnInboxItem[]): string {
  return items
    .map((item) =>
      item.text
        .replace(/^<system_reminder>\s*/i, "")
        .replace(/\s*<\/system_reminder>$/i, "")
        .trim()
    )
    .filter(Boolean)
    .join("\n\n");
}

import type { TaskAccess } from "@veloom/shared/TaskAccess.js";
import { getInboxItemAccess, resolveQueuedTurnAccess } from "./SessionAccessSnapshot.js";

export type QueuedFollowupRunner = (
  text: string,
  attachments?: PromptAttachment[],
  options?: { isSteer?: boolean; replay?: TurnInboxItem["replay"]; access?: TaskAccess }
) => Promise<{ ok: boolean; error?: string }>;

/**
 * Schedules draining any leftover `nextStep` steer/inject items (e.g. from ACP turns that
 * cannot consume mid-turn steers) or the next queued `nextTurn` follow-up after an active
 * turn settles cleanly. Runs asynchronously on the next microtask so the completed turn
 * fully releases `activeTurns` before the follow-up enters `executeChatTurn`.
 */
export function scheduleQueuedFollowupTurn(
  rt: MainRuntime,
  sessionId: string,
  runFollowup: QueuedFollowupRunner
): boolean {
  if (rt.isQuitting || isRuntimeQuiescing(rt) || isSessionTearingDown(rt, sessionId)) return false;
  const inbox = rt.turnInboxes?.get(sessionId);
  if (!inbox) return false;
  // Ephemeral internal workflow nudges must never persist or run as standalone user turns.
  inbox.drainWhere?.((item) => item.source === "todo-reminder");
  if (inbox.hasNextStep) {
    const rawStepItems = inbox.claimStep();
    const discardedIds = rawStepItems
      .filter((item) => item.source === "todo-reminder")
      .map((item) => item.id);
    if (discardedIds.length > 0) inbox.settleClaims(discardedIds);
    const stepItems = rawStepItems.filter((item) => item.source !== "todo-reminder");
    const claimedClearGen = inbox.clearGeneration;
    const claimedIds = stepItems.map((item) => item.id);
    const combinedText = formatTurnInboxItemsForStandaloneTurn(stepItems).trim();
    const combinedAttachments = stepItems.flatMap((item) => item.attachments ?? []);
    const isSteer = stepItems.some((item) => item.kind === "steer");
    if (stepItems.length > 0 && (combinedText || combinedAttachments.length > 0)) {
      queueMicrotask(() => {
        if (inbox.clearGeneration !== claimedClearGen) return;
        if (
          rt.isQuitting ||
          isRuntimeQuiescing(rt) ||
          isSessionTearingDown(rt, sessionId) ||
          !rt.db.getSession(sessionId) ||
          rt.activeTurns.has(sessionId)
        ) {
          inbox.returnClaims(stepItems, "nextStep");
          return;
        }
        let combinedAccess: TaskAccess | undefined;
        for (const stepItem of stepItems) {
          combinedAccess = resolveQueuedTurnAccess(
            rt,
            sessionId,
            getInboxItemAccess(stepItem) ?? combinedAccess
          );
        }
        if (!combinedAccess) {
          combinedAccess = resolveQueuedTurnAccess(rt, sessionId);
        }
        const runPromise = runFollowup(
          combinedText,
          combinedAttachments.length > 0 ? combinedAttachments : undefined,
          isSteer || combinedAccess
            ? {
                ...(isSteer ? { isSteer: true } : {}),
                ...(isSteer && stepItems[0]?.replay ? { replay: stepItems[0].replay } : {}),
                ...(combinedAccess ? { access: combinedAccess } : {}),
              }
            : undefined
        );
        const reserved = rt.activeTurns.has(sessionId);
        if (reserved) inbox.settleClaims(claimedIds);
        void runPromise.then(
          (res) => {
            if (reserved) return;
            if (res?.ok) {
              inbox.settleClaims(claimedIds);
            } else if (
              inbox.clearGeneration === claimedClearGen &&
              !rt.isQuitting &&
              !isRuntimeQuiescing(rt) &&
              !isSessionTearingDown(rt, sessionId) &&
              rt.db.getSession(sessionId)
            ) {
              inbox.returnClaims(stepItems, "nextStep");
            } else {
              inbox.settleClaims(claimedIds);
            }
          },
          (error) => {
            if (!reserved) inbox.settleClaims(claimedIds);
            veloomLogger.warn("turn-inbox", "自动执行未消费插话失败", { sessionId, error });
          }
        );
      });
      return true;
    }
    if (stepItems.length > 0) inbox.settleClaims(claimedIds);
  }
  while (inbox.hasNextTurn) {
    const nextItem: TurnInboxItem | null = inbox.claimTurn();
    if (!nextItem) return false;
    if (nextItem.source === "todo-reminder") {
      inbox.settleClaims([nextItem.id]);
      continue;
    }
    const claimedClearGen = inbox.clearGeneration;
    if (nextItem.source === "goal-round" && rt.goalDriver && !rt.goalDriver.hasArmedGoal(sessionId)) {
      inbox.settleClaims([nextItem.id]);
      continue;
    }
    queueMicrotask(() => {
      if (inbox.clearGeneration !== claimedClearGen) {
        if (nextItem.source === "goal-round") {
          rt.goalDriver?.discardQueuedRoundOnClear(sessionId, nextItem.id);
        }
        return;
      }
      if (nextItem.source === "goal-round" && rt.goalDriver?.isQueuedRoundCancelled(nextItem.id)) {
        rt.goalDriver.claimQueuedRoundForExecution(sessionId, nextItem.id);
        inbox.settleClaims([nextItem.id]);
        return;
      }
      if (
        rt.isQuitting ||
        isRuntimeQuiescing(rt) ||
        isSessionTearingDown(rt, sessionId) ||
        !rt.db.getSession(sessionId) ||
        rt.activeTurns.has(sessionId)
      ) {
        inbox.returnClaims([nextItem], "nextTurn");
        return;
      }
      const goalClaim =
        nextItem.source === "goal-round" && rt.goalDriver
          ? rt.goalDriver.claimQueuedRoundForExecution(sessionId, nextItem.id)
          : undefined;
      if (nextItem.source === "goal-round" && rt.goalDriver && !goalClaim) {
        inbox.settleClaims([nextItem.id]);
        return;
      }
      const nextAttachments = nextItem.attachments?.length ? nextItem.attachments : undefined;
      const itemAccess = resolveQueuedTurnAccess(rt, sessionId, getInboxItemAccess(nextItem));
      const runPromise =
        nextItem.replay || itemAccess
          ? runFollowup(nextItem.text, nextAttachments, {
              ...(nextItem.replay ? { replay: nextItem.replay } : {}),
              ...(itemAccess ? { access: itemAccess } : {}),
            })
          : runFollowup(nextItem.text, nextAttachments);
      const reserved = rt.activeTurns.has(sessionId);
      if (reserved) inbox.settleClaims([nextItem.id]);
      void runPromise.then(
        (res) => {
          if (reserved) return;
          if (res?.ok) {
            inbox.settleClaims([nextItem.id]);
          } else if (
            inbox.clearGeneration === claimedClearGen &&
            !rt.isQuitting &&
            !isRuntimeQuiescing(rt) &&
            !isSessionTearingDown(rt, sessionId) &&
            rt.db.getSession(sessionId)
          ) {
            goalClaim?.restore();
            inbox.returnClaims([nextItem], "nextTurn");
          } else {
            inbox.settleClaims([nextItem.id]);
          }
        },
        (error) => {
          if (!reserved) inbox.settleClaims([nextItem.id]);
          veloomLogger.warn("turn-inbox", "自动执行排队追问失败", { sessionId, itemId: nextItem.id, error });
        }
      );
    });
    return true;
  }
  return false;
}

export function handlePlanSlashCommand(
  rt: MainRuntime,
  sessionId: string,
  text: string,
  hasAttachments: boolean,
  isRetry: boolean
): { handled: boolean; text: string; planSyncPromise?: Promise<void> } {
  if (isRetry) return { handled: false, text };
  const parsed = parsePlanSlashCommand(text);
  if (!parsed.matched) return { handled: false, text };
  if (!rt.db.getSession(sessionId)) return { handled: false, text };
  if (rt.sessionWorkflows) {
    rt.sessionWorkflows.setPlanMode(sessionId, parsed.enabled);
  } else {
    rt.db.setSessionPlanMode(sessionId, parsed.enabled);
  }
  const planSyncPromise = syncLiveAcpSessionForPlanMode(rt, sessionId, parsed.enabled).catch(() => {});
  const updatedSession = rt.db.getSession(sessionId);
  if (updatedSession) {
    sendEvent(rt, { type: "session_updated", sessionId, session: updatedSession });
  }
  if (!parsed.prompt && !hasAttachments) {
    return { handled: true, text: "", planSyncPromise };
  }
  return { handled: false, text: parsed.prompt, planSyncPromise };
}

export function handleGoalSlashCommand(
  rt: MainRuntime,
  sessionId: string,
  text: string,
  isRetry: boolean
): { handled: boolean; text: string } {
  if (!rt.goalDriver) return { handled: false, text };
  return applyGoalSlashCommand(
    {
      sessionExists: (sid) => Boolean(rt.db.getSession(sid)),
      getGoal: (sid) => rt.goalDriver.getGoal(sid),
      createGoal: (sid, obj, opts) => rt.goalDriver.createGoal(sid, obj, undefined, opts),
      pauseGoal: (sid) => rt.goalDriver.pauseGoal(sid),
      resumeGoal: (sid, opts) => rt.goalDriver.resumeGoal(sid, opts),
      clearGoal: (sid) => rt.goalDriver.clearGoal(sid),
      emitNotice: (severity, title, description) => {
        sendEvent(rt, { type: "notice", sessionId, severity, title, description });
      },
    },
    sessionId,
    text,
    isRetry
  );
}

export function handleTurnSlashCommands(
  rt: MainRuntime,
  sessionId: string,
  text: string,
  hasAttachments: boolean,
  isRetry: boolean
): { handled: boolean; text: string; planSyncPromise?: Promise<void> } {
  const plan = handlePlanSlashCommand(rt, sessionId, text, hasAttachments, isRetry);
  if (plan.handled || plan.text !== text || plan.planSyncPromise) return plan;
  return handleGoalSlashCommand(rt, sessionId, text, isRetry);
}

export function buildSessionReferenceContext(rt: MainRuntime, sessionId: string, text: string): string {
  if (!rt.db || !text.includes("veloom-session:")) return "";
  const enriched = enrichPromptWithSessionReferences(rt.db, text, sessionId, {
    isSubagentSession: (sid) => rt.subagents?.isSubagentSessionId(sid) ?? false,
  });
  return enriched.snapshots.join("\n\n");
}

export function handleTurnSettledAutomation(
  rt: MainRuntime,
  sessionId: string,
  outcome: "completed" | "cancelled" | "error",
  aborted: boolean,
  runFollowup: QueuedFollowupRunner,
  options?: { isSteerInterrupt?: boolean }
): boolean {
  if (options?.isSteerInterrupt && (outcome === "cancelled" || aborted)) {
    return scheduleQueuedFollowupTurn(rt, sessionId, runFollowup);
  }
  if (outcome === "cancelled" || aborted) {
    rt.goalDriver?.onTurnSettled(sessionId, "cancelled");
    return false;
  }
  if (outcome !== "completed") {
    rt.goalDriver?.onTurnSettled(sessionId, outcome);
    return false;
  }
  const drainedFollowup = scheduleQueuedFollowupTurn(rt, sessionId, runFollowup);
  if (drainedFollowup) return true;
  return rt.goalDriver?.onTurnSettled(sessionId, "completed") ?? false;
}

export function recordTurnToolBatchStep(
  rt: MainRuntime,
  sessionId: string,
  calls: ReadonlyArray<{ id: string; name: string }>
): void {
  rt.sessionRecovery?.checkpointTurn(sessionId, {
    phase: "tool",
    activeToolCallIds: calls.map((call) => call.id),
    activeToolNames: calls.map((call) => call.name),
  });
  if (!calls.some((call) => call.name === TODO_WRITE_TOOL_NAME)) {
    const reminder = rt.sessionWorkflows?.recordWorkflowStep(sessionId);
    if (reminder) {
      getOrCreateTurnInbox(rt, sessionId).inject(reminder, "todo-reminder");
    }
  }
}

export function validateDirectProfileForTurn(
  profileId: string | null,
  profile: import("@veloom/shared/Types.js").ApiProviderProfile | null | undefined
): string | null {
  if (profileId !== null && !profile) {
    return `未找到已启用的 API 模型配置「${profileId}」，请到设置 → 模型与用量 → 直连 API中检查。`;
  }
  if (profile?.credentialsUnavailable) {
    try {
      assertApiProfileCredentialsAvailable(profile, "chat");
    } catch (credErr) {
      return credErr instanceof Error ? credErr.message : String(credErr);
    }
  }
  return null;
}

export async function clearSessionTurnState(rt: MainRuntime, sessionId: string): Promise<void> {
  rt.turnInboxes?.get(sessionId)?.clear();
  rt.turnInboxes?.delete(sessionId);
  rt.sessionRecovery?.dismiss(sessionId);
  rt.sessionWorkflows?.disposeSession(sessionId);
  rt.teamBoard?.disposeSession(sessionId);
  rt.goalDriver?.disposeSession(sessionId);
  rt.crossSessionGuard?.disposeSession(sessionId);
  rt.mcpLoadedTools?.delete(sessionId);
  rt.activatedBuiltinToolSuites?.delete(sessionId);
  await Promise.allSettled([
    Promise.resolve(rt.jobRegistry?.disposeSession(sessionId)),
    Promise.resolve(rt.portableRuntimeService?.scratch?.clearSession(sessionId)),
    Promise.resolve(rt.sidechatService?.disposeSession(sessionId)),
    Promise.resolve(rt.subagents?.disposeSession(sessionId)),
  ]);
}

export async function recoverContextOverflowHistory(params: {
  rt: MainRuntime;
  sessionId: string;
  retry: boolean;
  prior: MessageRecord[];
  current: ApiChatTurnMessage;
  currentUserMessageId?: string | null;
  signal: AbortSignal;
  getAttachments: (msg: MessageRecord) => PromptAttachment[];
  imageAccess: Parameters<typeof buildApiChatHistory>[2];
  resolveMentions: Parameters<typeof buildApiChatHistory>[3];
  emitTurnEvent: (event: StreamEvent) => void;
}): Promise<{ messages: ApiChatTurnMessage[]; chatSessionKey: string; compacted: boolean }> {
  const {
    rt,
    sessionId,
    retry,
    prior,
    current,
    currentUserMessageId,
    signal,
    getAttachments,
    imageAccess,
    resolveMentions,
    emitTurnEvent,
  } = params;
  sendEvent(rt, {
    type: "turn_stage",
    sessionId,
    stage: "waiting_response",
    label: t("rt.stage.autoCompactingOverflow"),
  });
  let compactedPrior = prior;
  let compactDetail = t("rt.turn.autoCompactTrimmed");
  let nextStream: string | undefined;
  let didCompact = false;
  if (!retry && prior.length >= 6) {
    const compacted = await compactSessionHistory(rt, sessionId, {
      allowActiveTurn: true,
      signal,
    }).catch(() => ({
      ok: false,
      compactedCount: 0,
      nextStream: undefined as string | undefined,
    }));
    if (compacted.ok) {
      didCompact = true;
      nextStream = compacted.nextStream;
      sendEvent(rt, { type: "session_compacted", sessionId });
      const latestList = rt.db.listMessages(sessionId);
      const priorRows = currentUserMessageId
        ? latestList.filter((m) => m.id !== currentUserMessageId)
        : latestList.slice(0, -1);
      compactedPrior = scopedHistory(priorRows, rt.db.historyScope?.(sessionId));
      compactDetail = t("rt.turn.autoCompactCount", { count: compacted.compactedCount });
    }
  }
  emitTurnEvent({
    type: "notice",
    sessionId,
    severity: "info",
    title: t("rt.turn.autoCompactTitle"),
    description: compactDetail,
  });
  const reducedHistory = await buildApiChatHistory(
    compactedPrior,
    getAttachments,
    imageAccess,
    resolveMentions,
    {
      maxMessages: 10,
      maxTotalChars: 20_000,
      maxOlderRefChars: 1_200,
    }
  );
  reducedHistory.push(current);
  return {
    messages: reducedHistory,
    chatSessionKey: nextStream ?? rt.db.historyScope?.(sessionId)?.stream ?? randomUUID(),
    compacted: didCompact,
  };
}

export function buildInterruptedErrorBlocks(
  rawBlocks: readonly TimelineBlock[],
  errorMessage: string
): TimelineBlock[] {
  return [
    ...rawBlocks,
    {
      id: `notice-stream-err-${Date.now().toString(36)}`,
      type: "notice",
      severity: "error",
      title: "生成中断（已保留已输出内容）",
      description: errorMessage,
    },
  ];
}

export function createDirectTurnCallbacks(params: {
  rt: MainRuntime;
  sessionId: string;
  baseCallbacks: import("@veloom/acp-gateway").ApiTurnCallbacks;
  telemetry: import("./DirectUsageCounter.js").TurnTelemetryTracker;
  meter: import("./DirectUsageCounter.js").DirectUsageCounter;
  streamUnmasker?: { push(chunk: string): string } | null;
  thoughtUnmasker?: { push(chunk: string): string } | null;
  getShield?: () => import("@veloom/shared/ReversiblePiiShield.js").ReversiblePiiShield | null;
  onExternalTainted?: (source: string) => void;
  onNativeGroundingCount: (count: number) => void;
  onUsageCommitted: (usageSearchCount: number) => void;
}): import("@veloom/acp-gateway").ApiTurnCallbacks {
  const { rt, sessionId, baseCallbacks, telemetry, meter } = params;
  const unmaskVal = <T>(val: T): T => {
    const shield = params.getShield?.();
    if (!shield || val == null) return val;
    const walk = (node: unknown, depth: number): unknown => {
      if (depth > 8 || node == null) return node;
      if (typeof node === "string") return node ? shield.unmask(node) : node;
      if (Array.isArray(node)) return node.map((item) => walk(item, depth + 1));
      if (typeof node === "object") {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
          out[k] = walk(v, depth + 1);
        }
        return out;
      }
      return node;
    };
    return walk(val, 0) as T;
  };
  let lastRecoveryCheckpointAt = 0;
  const activeToolMap = new Map<string, string>();
  const touchRecovery = (phase: "llm" | "tool", force = false) => {
    const now = Date.now();
    if (!force && now - lastRecoveryCheckpointAt < 4_000) return;
    lastRecoveryCheckpointAt = now;
    rt.sessionRecovery?.checkpointTurn(sessionId, {
      phase,
      at: now,
      ...(phase === "tool" && activeToolMap.size > 0
        ? {
            activeToolCallIds: Array.from(activeToolMap.keys()),
            activeToolNames: Array.from(activeToolMap.values()),
          }
        : {}),
    });
  };
  return {
    ...baseCallbacks,
    onTextDelta: (chunk) => {
      telemetry.markFirstToken();
      touchRecovery("llm");
      const out = params.streamUnmasker ? params.streamUnmasker.push(chunk) : chunk;
      if (out) baseCallbacks.onTextDelta?.(out);
    },
    onThoughtDelta: (chunk) => {
      telemetry.markFirstToken();
      touchRecovery("llm");
      const out = params.thoughtUnmasker ? params.thoughtUnmasker.push(chunk) : chunk;
      if (out) baseCallbacks.onThoughtDelta?.(out);
    },
    onToolCall: (info) => {
      telemetry.markFirstToken();
      const unmasked = unmaskVal(info);
      if (unmasked.toolCallId) {
        activeToolMap.set(unmasked.toolCallId, unmasked.name || unmasked.title || unmasked.toolCallId);
      }
      touchRecovery("tool", true);
      baseCallbacks.onToolCall?.(unmasked);
    },
    onToolCallUpdate: (update) => {
      const unmasked = unmaskVal(update);
      if (unmasked.toolCallId && (unmasked.status === "completed" || unmasked.status === "failed")) {
        activeToolMap.delete(unmasked.toolCallId);
      }
      baseCallbacks.onToolCallUpdate?.(unmasked);
    },
    onUsageProgress: baseCallbacks.onUsage,
    onWebGrounding: (grounding) => {
      params.onExternalTainted?.("web_grounding");
      if (grounding.channelKind === "native") {
        params.onNativeGroundingCount(Math.max(0, grounding.searchCount));
      }
      baseCallbacks.onWebGrounding?.(grounding);
    },
    onUsage: (usage) => {
      baseCallbacks.onUsage?.(usage);
      meter.add(usage);
      params.onUsageCommitted(usage.searchCount ?? 0);
    },
    onMaterialProgress: (info) => {
      if (info && info.requested.length > 0) {
        sendEvent(rt, {
          type: "turn_stage",
          sessionId,
          stage: "connecting",
          label: `正在同步材料 (${info.delivered.length}/${info.requested.length})`,
        });
      }
      baseCallbacks.onMaterialProgress?.(info);
    },
  };
}
