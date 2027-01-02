import { randomUUID } from "node:crypto";
import type { TurnInbox } from "@veloom/acp-gateway";
import type {
  SessionGoalActivation,
  SessionGoalState,
  SessionGoalUpdatePatch,
  TurnInboxItem,
} from "@veloom/shared/Types.js";
import {
  BLOCKED_CHECK_FLOOR,
  buildGoalRoundPrompt,
  clampGoalMaxRounds,
  computeRetryGoalRollback,
  DEFAULT_GOAL_MAX_ROUNDS,
  type GoalSlashParseResult,
  MAX_GOAL_ROUNDS_CAP,
  parseGoalSlashCommand,
  parsePersistedGoal,
  parseSuspendedGoals,
  readReplicationFiles,
  type RetryDiscardedGoalMessage,
  rewriteReplicationGoalMessageId,
  serializeGoalForDb,
  VALID_GOAL_STATUSES,
} from "./GoalDriverHelpers.js";
import type { ReplicationFile } from "./ReplicationFiles.js";

export {
  BLOCKED_CHECK_FLOOR,
  buildGoalRoundPrompt,
  DEFAULT_GOAL_MAX_ROUNDS,
  type GoalSlashParseResult,
  MAX_GOAL_ROUNDS_CAP,
  parseGoalSlashCommand,
};

export interface GoalDriverOptions {
  getPersistedGoal: (sessionId: string) => Record<string, unknown> | null | undefined;
  setPersistedGoal: (sessionId: string, goal: Record<string, unknown> | null) => void;
  sessionExists?: (sessionId: string) => boolean;
  getInbox?: (sessionId: string) => TurnInbox | undefined;
  isTurnActive?: (sessionId: string) => boolean;
  isQuitting?: () => boolean;
  checkBudget?: (sessionId: string) => string | null;
  waitForTreeWork?: (sessionId: string, signal?: AbortSignal) => Promise<void>;
  launchFullTurn?: (sessionId: string) => void;
  onGoalRetired?: (sessionId: string, runId: string) => void;
  onGoalUpdated?: (payload: { sessionId: string; goal: SessionGoalState | null }) => void;
}

export interface GoalMutationResult {
  ok: boolean;
  goal?: SessionGoalState;
  blockDeferred?: boolean;
  message?: string;
  error?: string;
}

/**
 * Clean-room continuous Goal driver:
 * - Persists goal state into `sessions.active_goal_json` via existing DatabaseSessionRuntime helpers.
 * - Keeps `activation` runtime-only so any goal loaded after process restart starts `disarmed`.
 * - Enforces CAS `expectedRevision` and anti-premature-block floor (`consecutiveBlockedChecks >= 2`).
 * - Schedules real full-tool continuation rounds after turns AND subagent tree work settle cleanly.
 */
interface PendingQueuedGoalRound {
  itemId: string;
  previousRoundCount: number;
  targetRoundCount: number;
  foldedNotices: TurnInboxItem[];
}

const MAX_CANCELLED_ROUND_IDS = 128;
const MAX_GOAL_ARMED_MS = 4 * 60 * 60 * 1000;

export class GoalDriver {
  private readonly cache = new Map<string, SessionGoalState | null>();
  // Only the foreground goal is visible to tools, prompts and the automatic round driver.
  private readonly suspended = new Map<string, SessionGoalState[]>();
  // File grants are host-only. Keep them out of IPC goal events and model-facing goal results.
  private readonly inputs = new Map<string, Map<string, ReplicationFile[]>>();
  private readonly owners = new WeakMap<AbortSignal, string>();
  private readonly armedSessions = new Set<string>();
  private readonly armedSince = new Map<string, number>();
  private readonly pendingWaits = new Map<string, AbortController>();
  private readonly pendingQueuedRounds = new Map<string, PendingQueuedGoalRound>();
  private readonly cancelledRoundItemIds = new Set<string>();
  private readonly opts: GoalDriverOptions;

  constructor(options: GoalDriverOptions) {
    this.opts = options;
  }

  private armSession(sessionId: string): void {
    this.armedSessions.add(sessionId);
    this.armedSince.set(sessionId, Date.now());
  }

  private disarmSession(sessionId: string): boolean {
    this.armedSince.delete(sessionId);
    return this.armedSessions.delete(sessionId);
  }

  getGoal(sessionId: string): SessionGoalState | null {
    const hydrated = this.loadGoal(sessionId);
    return hydrated ? { ...hydrated } : null;
  }

  findWaitingReplication(sessionId: string, mode: "replay" | "replicate", skillId?: string) {
    const current = this.loadGoal(sessionId);
    const matches = (goal: SessionGoalState) =>
      goal.status === "waiting_user" &&
      goal.replication?.mode === mode &&
      goal.replication.skillId === skillId;
    return current && matches(current) ? current : this.suspended.get(sessionId)?.findLast(matches);
  }

  bindReplicationTurn(signal: AbortSignal, runId: string) {
    this.owners.set(signal, runId);
  }

  stopReplicationTurn(sessionId: string, controller?: AbortController) {
    const goal = this.loadGoal(sessionId);
    if (controller && goal?.replication && this.owners.get(controller.signal) === goal.id) controller.abort();
  }

  replicationFiles(sessionId: string, runId: string) {
    this.loadGoal(sessionId);
    return this.inputs.get(sessionId)?.get(runId);
  }

  saveReplicationFiles(sessionId: string, runId: string, files: ReplicationFile[]) {
    const goal = this.loadGoal(sessionId);
    if (goal?.id !== runId || !goal.replication || goal.status === "complete") return;
    const records = this.inputs.get(sessionId) ?? new Map<string, ReplicationFile[]>();
    records.set(runId, files);
    this.inputs.set(sessionId, records);
    this.persistGoal(sessionId, goal);
  }

  // A conflicting command starts with its own files. Only the model's explicit
  // selection can return that turn to its matching, still-waiting owner.
  returnToWaiting(sessionId: string, currentId: string, expectedRevision: number, waitingId: string) {
    const current = this.loadGoal(sessionId);
    const stack = this.suspended.get(sessionId);
    const candidate = stack?.find((goal) => goal.id === waitingId);
    if (
      !stack ||
      !candidate?.replication ||
      candidate.status !== "waiting_user" ||
      current?.id !== currentId ||
      current.revision !== expectedRevision ||
      current.status !== "active" ||
      current.replication?.mode !== candidate.replication.mode ||
      current.replication.skillId !== candidate.replication.skillId
    )
      return;
    this.cancelPendingRound(sessionId);
    this.disarmSession(sessionId);
    stack.splice(stack.indexOf(candidate), 1);
    const goal = { ...candidate, revision: current.revision + 1, updatedAt: Date.now() };
    this.saveGoal(sessionId, goal);
    return goal;
  }

  hasPendingRun(sessionId: string, runId: string): boolean {
    const goal = this.loadGoal(sessionId);
    return (
      (goal?.id === runId && goal.status !== "complete") ||
      Boolean(this.suspended.get(sessionId)?.some((item) => item.id === runId))
    );
  }

  // The workflow owns question IDs. Persist the same card with the matching
  // foreground goal without invalidating the model's expectedRevision.
  rememberReplicationQuestion(
    sessionId: string,
    question: SessionGoalState["question"],
    answer?: string
  ): void {
    let goal = this.loadGoal(sessionId);
    if (!goal?.replication) return;
    if (question && goal.status === "active" && goal.activation === "armed") {
      goal =
        this.updateGoal(sessionId, { status: "waiting_user", expectedRevision: goal.revision }).goal ?? goal;
    }
    if (goal.status !== "waiting_user" || (!question && !goal.question)) return;
    this.saveGoal(sessionId, {
      ...goal,
      question,
      ...(answer ? { questionAnswers: [...(goal.questionAnswers ?? []), answer] } : {}),
    });
  }

  // Attachments can arrive after another goal or a repeated command. Remember
  // their message-local identities without changing the model's goal revision.
  rememberReplicationInputs(sessionId: string, runId: string, ids: string[]) {
    const goal = this.loadGoal(sessionId);
    if (goal?.id !== runId || !goal.replication || goal.status === "complete") return;
    const current = goal.replication.supplementIds ?? [];
    const supplementIds = [...new Set([...current, ...ids])];
    if (supplementIds.length !== current.length)
      this.saveGoal(sessionId, { ...goal, replication: { ...goal.replication, supplementIds } });
  }

  hasArmedGoal(sessionId: string): boolean {
    if (!this.armedSessions.has(sessionId)) return false;
    const goal = this.loadGoal(sessionId);
    return Boolean(goal && goal.status === "active" && goal.activation === "armed");
  }

  createGoal(
    sessionId: string,
    rawObjective: string,
    maxRounds?: number,
    options?: { initialRoundCount?: number; replication?: SessionGoalState["replication"] }
  ): GoalMutationResult {
    if (this.opts.sessionExists && !this.opts.sessionExists(sessionId)) {
      return { ok: false, error: `Session "${sessionId}" not found.` };
    }
    const objective = rawObjective.trim();
    if (!objective) return { ok: false, error: "Goal objective must not be empty." };
    // Cancel before taking the snapshot: the queued round may not have run yet.
    this.cancelPendingRound(sessionId);
    const previous = this.loadGoal(sessionId);
    const pending = this.suspended.get(sessionId) ?? [];
    const binding = options?.replication;
    const match = binding && this.findWaitingReplication(sessionId, binding.mode, binding.skillId);
    const related = match?.replication?.inputMessageId === binding?.inputMessageId ? match : undefined;
    if (related && previous?.id === related.id) return { ok: true, goal: previous };
    const index = related ? pending.indexOf(related) : -1;
    const returning = index >= 0 ? pending.splice(index, 1)[0] : undefined;
    // Ordinary /goal replacements retain their existing behavior. A replication
    // command can temporarily take over without destroying an unfinished goal.
    if (previous && previous.status !== "complete" && (binding || previous.replication)) {
      pending.push({
        ...previous,
        activation: "disarmed",
        status: previous.status === "active" ? "paused" : previous.status,
      });
      this.suspended.set(sessionId, pending);
    }
    // The update tool carries a revision but no goal ID. Stale updates from a
    // displaced goal must never apply to the new foreground task.
    const revision = previous && pending.length ? previous.revision + 1 : 1;
    if (returning) {
      this.disarmSession(sessionId);
      const goal = { ...returning, revision, updatedAt: Date.now() };
      this.saveGoal(sessionId, goal);
      return { ok: true, goal };
    }
    const clampedMaxRounds = clampGoalMaxRounds(maxRounds);
    const initialRoundCount =
      typeof options?.initialRoundCount === "number" && Number.isInteger(options.initialRoundCount)
        ? Math.max(0, Math.min(clampedMaxRounds, options.initialRoundCount))
        : 0;
    const goal: SessionGoalState = {
      id: `goal_${randomUUID().slice(0, 10)}`,
      sessionId,
      objective: objective.slice(0, 4000),
      ...(options?.replication ? { replication: options.replication } : {}),
      status: "active",
      activation: "armed",
      revision,
      roundCount: initialRoundCount,
      maxRounds: clampedMaxRounds,
      consecutiveBlockedChecks: 0,
      updatedAt: Date.now(),
    };
    this.armSession(sessionId);
    this.saveGoal(sessionId, goal);
    if (previous?.replication && previous.status === "complete")
      this.opts.onGoalRetired?.(sessionId, previous.id);
    return { ok: true, goal: { ...goal } };
  }

  private restoreSuspended(sessionId: string, finished: SessionGoalState): boolean {
    const previous = this.suspended.get(sessionId)?.pop();
    if (!previous) return false;
    this.saveGoal(sessionId, { ...previous, revision: finished.revision + 1, updatedAt: Date.now() });
    return true;
  }

  updateGoal(
    sessionId: string,
    patch: SessionGoalUpdatePatch,
    options: { requireRevision?: boolean; enforceBlockFloor?: boolean } = {}
  ): GoalMutationResult {
    const existing = this.loadGoal(sessionId);
    if (!existing) return { ok: false, error: "No active goal exists for this session." };
    if (options.requireRevision && patch.expectedRevision === undefined) {
      return {
        ok: false,
        goal: { ...existing },
        error: `expectedRevision is required (current revision: ${existing.revision}).`,
      };
    }
    if (patch.expectedRevision !== undefined) {
      if (!Number.isInteger(patch.expectedRevision) || patch.expectedRevision !== existing.revision) {
        return {
          ok: false,
          goal: { ...existing },
          error: `Goal revision conflict: expected ${String(patch.expectedRevision)}, current is ${existing.revision}.`,
        };
      }
    }

    let nextStatus = existing.status;
    let nextActivation: SessionGoalActivation = existing.activation;
    let nextBlockedChecks = existing.consecutiveBlockedChecks;
    let nextBlockedReason = existing.blockedReason;
    let blockDeferred = false;
    let message: string | undefined;

    if (patch.status !== undefined) {
      if (!VALID_GOAL_STATUSES.has(patch.status)) {
        return { ok: false, goal: { ...existing }, error: `Invalid goal status "${String(patch.status)}".` };
      }
      if (patch.status === "blocked") {
        const enforceFloor = options.enforceBlockFloor !== false;
        nextBlockedChecks = existing.consecutiveBlockedChecks + 1;
        nextBlockedReason = patch.blockedReason?.trim() || existing.blockedReason || "Blocked";
        if (enforceFloor && nextBlockedChecks < BLOCKED_CHECK_FLOOR) {
          nextStatus = "active";
          blockDeferred = true;
          message = `Blocked check ${nextBlockedChecks}/${BLOCKED_CHECK_FLOOR} recorded; goal stays active. Try an alternative approach or verify constraints before marking blocked again.`;
        } else {
          nextStatus = "blocked";
          nextActivation = "disarmed";
          this.disarmSession(sessionId);
          this.cancelPendingRound(sessionId);
        }
      } else if (patch.status === "complete") {
        nextStatus = "complete";
        nextActivation = "disarmed";
        nextBlockedChecks = 0;
        nextBlockedReason = undefined;
        this.disarmSession(sessionId);
        this.cancelPendingRound(sessionId);
      } else if (patch.status === "paused" || patch.status === "waiting_user") {
        nextStatus = patch.status;
        if (patch.status === "waiting_user") {
          nextBlockedChecks = 0;
          nextBlockedReason = undefined;
        }
        nextActivation = "disarmed";
        this.disarmSession(sessionId);
        this.cancelPendingRound(sessionId);
      } else if (patch.status === "active") {
        nextStatus = "active";
        nextActivation = "armed";
        nextBlockedChecks = 0;
        nextBlockedReason = undefined;
        if (existing.activation !== "armed") this.armSession(sessionId);
      }
    } else if (patch.progressSummary?.trim()) {
      nextBlockedChecks = 0;
      nextBlockedReason = undefined;
    }

    const latestAfterCancel = this.loadGoal(sessionId) ?? existing;
    const nextObjective =
      typeof patch.objective === "string" && patch.objective.trim()
        ? patch.objective.trim().slice(0, 4000)
        : existing.objective;
    const nextMaxRounds =
      patch.maxRounds !== undefined
        ? clampGoalMaxRounds(patch.maxRounds)
        : patch.status === "active" &&
            existing.activation !== "armed" &&
            latestAfterCancel.roundCount >= existing.maxRounds
          ? Math.min(MAX_GOAL_ROUNDS_CAP, latestAfterCancel.roundCount + DEFAULT_GOAL_MAX_ROUNDS)
          : existing.maxRounds;
    const nextProgressSummary =
      patch.progressSummary !== undefined
        ? patch.progressSummary.trim().slice(0, 2000) || undefined
        : existing.lastProgressSummary;
    if (patch.status !== "blocked" && patch.blockedReason !== undefined) {
      nextBlockedReason = patch.blockedReason.trim().slice(0, 1000) || undefined;
    }

    const updated: SessionGoalState = {
      ...existing,
      roundCount: latestAfterCancel.roundCount,
      objective: nextObjective,
      status: nextStatus,
      activation: nextActivation,
      revision: existing.revision + 1,
      maxRounds: nextMaxRounds,
      consecutiveBlockedChecks: nextBlockedChecks,
      ...(nextProgressSummary ? { lastProgressSummary: nextProgressSummary } : {}),
      ...(nextBlockedReason ? { blockedReason: nextBlockedReason } : {}),
      updatedAt: Date.now(),
    };
    if (nextStatus !== "waiting_user" && nextStatus !== "paused") delete updated.question;
    if (!nextProgressSummary) delete updated.lastProgressSummary;
    if (!nextBlockedReason) delete updated.blockedReason;

    if (updated.status !== "complete" || !this.restoreSuspended(sessionId, updated)) {
      this.saveGoal(sessionId, updated);
    }
    if (updated.status === "complete" && existing.status !== "complete" && existing.replication) {
      this.opts.onGoalRetired?.(sessionId, updated.id);
    }
    return {
      ok: true,
      goal: { ...updated },
      ...(blockDeferred ? { blockDeferred: true } : {}),
      ...(message ? { message } : {}),
    };
  }

  pauseGoal(sessionId: string): GoalMutationResult {
    const existing = this.loadGoal(sessionId);
    if (!existing) return { ok: false, error: "No goal exists for this session." };
    this.cancelPendingRound(sessionId);
    const current = this.loadGoal(sessionId) ?? existing;
    this.disarmSession(sessionId);
    const updated: SessionGoalState = {
      ...current,
      status: "paused",
      activation: "disarmed",
      revision: current.revision + 1,
      updatedAt: Date.now(),
    };
    this.saveGoal(sessionId, updated);
    return { ok: true, goal: { ...updated } };
  }

  resumeGoal(sessionId: string, options?: { advanceRound?: boolean }): GoalMutationResult {
    const existing = this.loadGoal(sessionId);
    if (!existing) return { ok: false, error: "No goal exists for this session." };
    this.cancelPendingRound(sessionId);
    const current = this.loadGoal(sessionId) ?? existing;
    this.armSession(sessionId);
    if (current.question && current.replication) {
      this.disarmSession(sessionId);
      const waiting: SessionGoalState = {
        ...current,
        status: "waiting_user",
        activation: "disarmed",
        revision: current.revision + 1,
        updatedAt: Date.now(),
      };
      this.saveGoal(sessionId, waiting);
      return { ok: true, goal: waiting };
    }
    const maxRounds =
      current.roundCount >= current.maxRounds
        ? Math.min(MAX_GOAL_ROUNDS_CAP, current.roundCount + DEFAULT_GOAL_MAX_ROUNDS)
        : current.maxRounds;
    const nextRoundCount = options?.advanceRound
      ? Math.min(maxRounds, current.roundCount + 1)
      : current.roundCount;
    const updated: SessionGoalState = {
      ...current,
      status: "active",
      activation: "armed",
      roundCount: nextRoundCount,
      maxRounds,
      consecutiveBlockedChecks: 0,
      revision: current.revision + 1,
      updatedAt: Date.now(),
    };
    delete updated.blockedReason;
    this.saveGoal(sessionId, updated);
    return { ok: true, goal: { ...updated } };
  }

  clearGoal(sessionId: string): { ok: boolean; cleared: boolean } {
    this.cancelPendingRound(sessionId);
    this.disarmSession(sessionId);
    const previous = this.loadGoal(sessionId);
    if (!previous || !this.restoreSuspended(sessionId, previous)) {
      this.cache.set(sessionId, null);
      this.inputs.delete(sessionId);
      this.opts.setPersistedGoal(sessionId, null);
      this.emit(sessionId, null);
    }
    if (previous?.replication) this.opts.onGoalRetired?.(sessionId, previous.id);
    return { ok: true, cleared: previous !== null };
  }

  rollbackGoalsForRetry(
    sessionId: string,
    discardedMessages: readonly RetryDiscardedGoalMessage[],
    fromIndex: number
  ): { commit: () => void; restore: () => void } {
    this.cancelPendingRound(sessionId);
    const current = this.loadGoal(sessionId);
    const stack = [...(this.suspended.get(sessionId) ?? [])];
    if (!current && stack.length === 0) return { commit: () => {}, restore: () => {} };
    const existingInputs = this.inputs.get(sessionId);
    const savedInputs = existingInputs
      ? new Map([...existingInputs.entries()].map(([k, v]) => [k, [...v]]))
      : undefined;

    const plan = computeRetryGoalRollback({ current, stack, discardedMessages, fromIndex });
    if (!plan.changed) return { commit: () => {}, restore: () => {} };

    if (plan.keptStack.length > 0) this.suspended.set(sessionId, plan.keptStack);
    else this.suspended.delete(sessionId);

    if (plan.currentRolledBack) {
      this.disarmSession(sessionId);
      if (plan.nextForeground) {
        this.saveGoal(sessionId, plan.nextForeground);
      } else {
        this.cache.set(sessionId, null);
        this.inputs.delete(sessionId);
        this.opts.setPersistedGoal(sessionId, null);
        this.emit(sessionId, null);
      }
    } else if (plan.nextForeground) {
      this.saveGoal(sessionId, plan.nextForeground);
    }

    let settled = false;
    return {
      commit: () => {
        if (settled) return;
        settled = true;
        for (const runId of plan.retiredRunIds) this.opts.onGoalRetired?.(sessionId, runId);
      },
      restore: () => {
        if (settled) return;
        settled = true;
        this.cancelPendingRound(sessionId);
        this.disarmSession(sessionId);
        if (stack.length > 0) this.suspended.set(sessionId, [...stack]);
        else this.suspended.delete(sessionId);
        if (savedInputs) this.inputs.set(sessionId, savedInputs);
        else this.inputs.delete(sessionId);
        if (current) {
          this.saveGoal(sessionId, {
            ...current,
            activation: "disarmed",
            status: current.status === "active" ? "paused" : current.status,
            updatedAt: Date.now(),
          });
        } else {
          this.cache.set(sessionId, null);
          this.opts.setPersistedGoal(sessionId, null);
          this.emit(sessionId, null);
        }
      },
    };
  }

  rebindReplicationMessageId(sessionId: string, oldMessageId: string, newMessageId: string): void {
    if (!oldMessageId || !newMessageId || oldMessageId === newMessageId) return;
    const current = this.loadGoal(sessionId);
    const stack = this.suspended.get(sessionId);
    if (!current && !stack?.length) return;
    let stackChanged = false;
    if (stack?.length) {
      const nextStack = stack.map((item) => {
        const res = rewriteReplicationGoalMessageId(item, oldMessageId, newMessageId);
        if (res.changed) stackChanged = true;
        return res.goal;
      });
      if (stackChanged) this.suspended.set(sessionId, nextStack);
    }
    if (current) {
      const res = rewriteReplicationGoalMessageId(current, oldMessageId, newMessageId);
      if (res.changed || stackChanged) {
        this.cache.set(sessionId, { ...res.goal });
        this.persistGoal(sessionId, res.goal);
        if (res.changed) this.emit(sessionId, { ...res.goal });
      }
    }
  }

  cancelPendingRound(sessionId: string, options?: { replayNotices?: boolean }): void {
    this.purgeQueuedGoalRounds(sessionId, options?.replayNotices ?? true);
    const controller = this.pendingWaits.get(sessionId);
    if (!controller) return;
    this.pendingWaits.delete(sessionId);
    controller.abort(new Error("Pending goal round cancelled"));
  }

  isQueuedRoundCancelled(itemId: string): boolean {
    return this.cancelledRoundItemIds.has(itemId);
  }

  claimQueuedRoundForExecution(sessionId: string, itemId: string): { restore: () => void } | null {
    if (this.cancelledRoundItemIds.delete(itemId)) {
      return null;
    }
    if (!this.hasArmedGoal(sessionId)) {
      this.purgeQueuedGoalRounds(sessionId, true);
      return null;
    }
    const pending = this.pendingQueuedRounds.get(sessionId);
    if (pending && pending.itemId === itemId) {
      this.pendingQueuedRounds.delete(sessionId);
      return {
        restore: () => {
          if (!this.pendingQueuedRounds.has(sessionId)) {
            this.pendingQueuedRounds.set(sessionId, pending);
          }
        },
      };
    }
    return { restore: () => {} };
  }

  discardQueuedRoundOnClear(sessionId: string, itemId: string): void {
    const pending = this.pendingQueuedRounds.get(sessionId);
    if (pending && pending.itemId === itemId) {
      this.purgeQueuedGoalRounds(sessionId, false);
    }
  }

  onTurnSettled(sessionId: string, outcome: "completed" | "cancelled" | "error"): boolean {
    if (outcome === "cancelled" || outcome === "error") {
      this.cancelPendingRound(sessionId);
      if (this.disarmSession(sessionId)) {
        const current = this.loadGoal(sessionId);
        if (current) {
          const disarmed: SessionGoalState = { ...current, activation: "disarmed", updatedAt: Date.now() };
          this.cache.set(sessionId, disarmed);
          this.emit(sessionId, disarmed);
        }
      }
      return false;
    }
    if (this.opts.isQuitting?.()) return false;

    const goal = this.loadGoal(sessionId);
    if (!goal || goal.activation !== "armed" || goal.status !== "active") return false;
    if (goal.roundCount >= goal.maxRounds) {
      this.disarmSession(sessionId);
      const capped: SessionGoalState = {
        ...goal,
        status: "paused",
        activation: "disarmed",
        lastProgressSummary:
          goal.lastProgressSummary || `Reached maxRounds (${goal.maxRounds}); paused automatically.`,
        revision: goal.revision + 1,
        updatedAt: Date.now(),
      };
      this.saveGoal(sessionId, capped);
      return false;
    }

    this.cancelPendingRound(sessionId);
    const waitController = new AbortController();
    this.pendingWaits.set(sessionId, waitController);
    void this.driveNextRound(sessionId, waitController);
    return true;
  }

  disposeSession(sessionId: string): void {
    this.cancelPendingRound(sessionId, { replayNotices: false });
    this.disarmSession(sessionId);
    this.cache.delete(sessionId);
    this.suspended.delete(sessionId);
    this.inputs.delete(sessionId);
  }

  retireAllForOverwrite(): void {
    const retiredRuns: Array<[string, string]> = [];
    const seenPairs = new Set<string>();
    const collectRun = (sessionId: string, runId: string) => {
      const key = `${sessionId}::${runId}`;
      if (seenPairs.has(key)) return;
      seenPairs.add(key);
      retiredRuns.push([sessionId, runId]);
    };
    for (const [sessionId, goal] of this.cache) {
      if (goal?.replication) collectRun(sessionId, goal.id);
    }
    for (const [sessionId, list] of this.suspended) {
      for (const goal of list) {
        if (goal.replication) collectRun(sessionId, goal.id);
      }
    }
    for (const [sessionId, map] of this.inputs) {
      for (const runId of map.keys()) collectRun(sessionId, runId);
    }
    for (const [sessionId, runId] of retiredRuns) {
      try {
        this.opts.onGoalRetired?.(sessionId, runId);
      } catch {
        // ignore retirement hook errors during backup overwrite quiesce
      }
    }
  }

  disposeAll(): void {
    const affectedSessions = new Set([
      ...this.pendingWaits.keys(),
      ...this.pendingQueuedRounds.keys(),
      ...this.armedSessions,
      ...this.cache.keys(),
      ...this.suspended.keys(),
      ...this.inputs.keys(),
    ]);
    for (const sessionId of affectedSessions) this.cancelPendingRound(sessionId, { replayNotices: false });
    this.armedSessions.clear();
    this.armedSince.clear();
    this.cache.clear();
    this.suspended.clear();
    this.inputs.clear();
    this.cancelledRoundItemIds.clear();
    for (const sessionId of affectedSessions) {
      this.emit(sessionId, null);
    }
  }

  // Loomi owns its live request rather than a chat-session dispatcher.
  // Claim each continuation synchronously under the same goal and budget.
  takeForegroundRound(sessionId: string): string | undefined {
    if (this.opts.isQuitting?.()) return;
    const round = this.prepareNextRound(sessionId);
    if (!round) return;
    this.saveGoal(sessionId, round.nextGoal);
    return buildGoalRoundPrompt(round.nextGoal);
  }

  private prepareNextRound(sessionId: string) {
    const latest = this.loadGoal(sessionId);
    if (!latest || latest.activation !== "armed" || latest.status !== "active") return;
    if (latest.roundCount >= latest.maxRounds) {
      this.disarmSession(sessionId);
      this.saveGoal(sessionId, {
        ...latest,
        status: "paused",
        activation: "disarmed",
        revision: latest.revision + 1,
        updatedAt: Date.now(),
      });
      return;
    }
    const startedAt = this.armedSince.get(sessionId);
    if (startedAt && Date.now() - startedAt > MAX_GOAL_ARMED_MS) {
      this.disarmSession(sessionId);
      this.saveGoal(sessionId, {
        ...latest,
        status: "paused",
        activation: "disarmed",
        lastProgressSummary: "已达到连续目标单次安全运行时长上限（4 小时），已自动暂停。",
        revision: latest.revision + 1,
        updatedAt: Date.now(),
      });
      return;
    }
    const budgetReason = this.opts.checkBudget?.(sessionId) ?? null;
    if (budgetReason) {
      this.disarmSession(sessionId);
      this.saveGoal(sessionId, {
        ...latest,
        status: "paused",
        activation: "disarmed",
        lastProgressSummary: budgetReason,
        revision: latest.revision + 1,
        updatedAt: Date.now(),
      });
      return;
    }

    const nextGoal: SessionGoalState = {
      ...latest,
      roundCount: latest.roundCount + 1,
      updatedAt: Date.now(),
    };
    return { latest, nextGoal };
  }

  private async driveNextRound(sessionId: string, waitController: AbortController): Promise<void> {
    try {
      if (this.opts.waitForTreeWork) {
        await this.opts.waitForTreeWork(sessionId, waitController.signal);
      }
      if (waitController.signal.aborted || this.opts.isQuitting?.() || this.opts.isTurnActive?.(sessionId)) {
        return;
      }

      const inbox = this.opts.getInbox?.(sessionId);
      if (!inbox) return;

      this.purgeQueuedGoalRounds(sessionId, true);
      const round = this.prepareNextRound(sessionId);
      if (!round) return;
      const { latest, nextGoal } = round;
      const settledNotices = inbox.drainWhere((item) => item.source === "subagent-completed");
      const basePrompt = buildGoalRoundPrompt(nextGoal);
      const combinedPrompt =
        settledNotices.length > 0
          ? `${settledNotices.map((item) => item.text).join("\n\n")}\n\n${basePrompt}`
          : basePrompt;
      const queued = inbox.followup(combinedPrompt, "goal-round");
      this.pendingQueuedRounds.set(sessionId, {
        itemId: queued.id,
        previousRoundCount: latest.roundCount,
        targetRoundCount: nextGoal.roundCount,
        foldedNotices: settledNotices,
      });
      this.saveGoal(sessionId, nextGoal);
      this.opts.launchFullTurn?.(sessionId);
    } catch {
      // Ignore abort/cancellation cleanly
    } finally {
      if (this.pendingWaits.get(sessionId) === waitController) {
        this.pendingWaits.delete(sessionId);
      }
    }
  }

  private trackCancelledRoundItemId(itemId: string): void {
    while (this.cancelledRoundItemIds.size >= MAX_CANCELLED_ROUND_IDS) {
      const oldest = this.cancelledRoundItemIds.values().next();
      if (oldest.done) break;
      this.cancelledRoundItemIds.delete(oldest.value);
    }
    this.cancelledRoundItemIds.add(itemId);
  }

  private purgeQueuedGoalRounds(sessionId: string, replayNotices = true): void {
    const inbox = this.opts.getInbox?.(sessionId);
    inbox?.drainWhere((item) => item.source === "goal-round");
    const pending = this.pendingQueuedRounds.get(sessionId);
    if (!pending) return;
    this.pendingQueuedRounds.delete(sessionId);
    this.trackCancelledRoundItemId(pending.itemId);
    const current = this.loadGoal(sessionId);
    if (current && current.roundCount === pending.targetRoundCount) {
      this.saveGoal(sessionId, {
        ...current,
        roundCount: pending.previousRoundCount,
        updatedAt: Date.now(),
      });
    }
    if (replayNotices && pending.foldedNotices.length > 0 && inbox) {
      inbox.returnClaims(pending.foldedNotices, "nextTurn");
    }
  }

  private loadGoal(sessionId: string): SessionGoalState | null {
    if (this.cache.has(sessionId)) {
      const cached = this.cache.get(sessionId) ?? null;
      return cached
        ? { ...cached, activation: this.armedSessions.has(sessionId) ? "armed" : "disarmed" }
        : null;
    }
    const raw = this.opts.getPersistedGoal(sessionId);
    const parsed = parsePersistedGoal(sessionId, raw);
    const pending = parseSuspendedGoals(sessionId, raw);
    if (pending.length) this.suspended.set(sessionId, pending);
    if (raw?.replicationFiles && typeof raw.replicationFiles === "object") {
      const files = new Map<string, ReplicationFile[]>();
      for (const [runId, stored] of Object.entries(raw.replicationFiles)) {
        const inputs = readReplicationFiles(stored);
        if (inputs) files.set(runId, inputs);
      }
      this.inputs.set(sessionId, files);
    }
    this.cache.set(sessionId, parsed);
    return parsed
      ? { ...parsed, activation: this.armedSessions.has(sessionId) ? "armed" : "disarmed" }
      : null;
  }

  private persistGoal(sessionId: string, goal: SessionGoalState) {
    const suspended = this.suspended.get(sessionId) ?? [];
    const raw = serializeGoalForDb(goal, suspended);
    const records = this.inputs.get(sessionId);
    if (records) {
      const live = new Set(
        [goal, ...suspended].filter((item) => item.status !== "complete").map((item) => item.id)
      );
      for (const key of records.keys()) if (!live.has(key)) records.delete(key);
      if (records.size) raw.replicationFiles = Object.fromEntries(records);
    }
    this.opts.setPersistedGoal(sessionId, raw);
  }

  private saveGoal(sessionId: string, goal: SessionGoalState): void {
    this.cache.set(sessionId, { ...goal });
    this.persistGoal(sessionId, goal);
    this.emit(sessionId, { ...goal });
  }

  private emit(sessionId: string, goal: SessionGoalState | null): void {
    try {
      this.opts.onGoalUpdated?.({ sessionId, goal: goal ? { ...goal } : null });
    } catch {
      // Listener errors must never destabilize GoalDriver.
    }
  }
}
