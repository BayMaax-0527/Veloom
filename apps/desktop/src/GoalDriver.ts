import { randomUUID } from "node:crypto";
import type { TurnInbox } from "@veloom/acp-gateway";
import type {
  SessionGoalActivation,
  SessionGoalState,
  SessionGoalUpdatePatch,
} from "@veloom/shared/Types.js";
import {
  BLOCKED_CHECK_FLOOR,
  buildGoalRoundPrompt,
  clampGoalMaxRounds,
  DEFAULT_GOAL_MAX_ROUNDS,
  MAX_GOAL_ROUNDS_CAP,
  parseGoalSlashCommand,
  parsePersistedGoal,
  serializeGoalForDb,
  VALID_GOAL_STATUSES,
  type GoalSlashParseResult,
} from "./GoalDriverHelpers.js";

export {
  BLOCKED_CHECK_FLOOR,
  buildGoalRoundPrompt,
  DEFAULT_GOAL_MAX_ROUNDS,
  MAX_GOAL_ROUNDS_CAP,
  parseGoalSlashCommand,
  type GoalSlashParseResult,
};

export interface GoalDriverOptions {
  getPersistedGoal: (sessionId: string) => Record<string, unknown> | null | undefined;
  setPersistedGoal: (sessionId: string, goal: Record<string, unknown> | null) => void;
  sessionExists?: (sessionId: string) => boolean;
  getInbox?: (sessionId: string) => TurnInbox | undefined;
  isTurnActive?: (sessionId: string) => boolean;
  isQuitting?: () => boolean;
  waitForTreeWork?: (sessionId: string, signal?: AbortSignal) => Promise<void>;
  launchFullTurn?: (sessionId: string) => void;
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
export class GoalDriver {
  private readonly cache = new Map<string, SessionGoalState | null>();
  private readonly armedSessions = new Set<string>();
  private readonly pendingWaits = new Map<string, AbortController>();
  private readonly opts: GoalDriverOptions;

  constructor(options: GoalDriverOptions) {
    this.opts = options;
  }

  getGoal(sessionId: string): SessionGoalState | null {
    const hydrated = this.loadGoal(sessionId);
    return hydrated ? { ...hydrated } : null;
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
    options?: { initialRoundCount?: number }
  ): GoalMutationResult {
    if (this.opts.sessionExists && !this.opts.sessionExists(sessionId)) {
      return { ok: false, error: `Session "${sessionId}" not found.` };
    }
    const objective = rawObjective.trim();
    if (!objective) return { ok: false, error: "Goal objective must not be empty." };
    this.cancelPendingRound(sessionId);
    const clampedMaxRounds = clampGoalMaxRounds(maxRounds);
    const initialRoundCount =
      typeof options?.initialRoundCount === "number" && Number.isInteger(options.initialRoundCount)
        ? Math.max(0, Math.min(clampedMaxRounds, options.initialRoundCount))
        : 0;
    const goal: SessionGoalState = {
      id: `goal_${randomUUID().slice(0, 10)}`,
      sessionId,
      objective: objective.slice(0, 4000),
      status: "active",
      activation: "armed",
      revision: 1,
      roundCount: initialRoundCount,
      maxRounds: clampedMaxRounds,
      consecutiveBlockedChecks: 0,
      updatedAt: Date.now(),
    };
    this.armedSessions.add(sessionId);
    this.saveGoal(sessionId, goal);
    return { ok: true, goal: { ...goal } };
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
          this.armedSessions.delete(sessionId);
          this.cancelPendingRound(sessionId);
        }
      } else if (patch.status === "complete") {
        nextStatus = "complete";
        nextActivation = "disarmed";
        nextBlockedChecks = 0;
        nextBlockedReason = undefined;
        this.armedSessions.delete(sessionId);
        this.cancelPendingRound(sessionId);
      } else if (patch.status === "paused") {
        nextStatus = "paused";
        nextActivation = "disarmed";
        this.armedSessions.delete(sessionId);
        this.cancelPendingRound(sessionId);
      } else if (patch.status === "active") {
        nextStatus = "active";
        nextBlockedChecks = 0;
        nextBlockedReason = undefined;
      }
    } else if (patch.progressSummary?.trim()) {
      nextBlockedChecks = 0;
      nextBlockedReason = undefined;
    }

    const nextObjective =
      typeof patch.objective === "string" && patch.objective.trim()
        ? patch.objective.trim().slice(0, 4000)
        : existing.objective;
    const nextMaxRounds =
      patch.maxRounds !== undefined ? clampGoalMaxRounds(patch.maxRounds) : existing.maxRounds;
    const nextProgressSummary =
      patch.progressSummary !== undefined
        ? patch.progressSummary.trim().slice(0, 2000) || undefined
        : existing.lastProgressSummary;
    if (patch.status !== "blocked" && patch.blockedReason !== undefined) {
      nextBlockedReason = patch.blockedReason.trim().slice(0, 1000) || undefined;
    }

    const updated: SessionGoalState = {
      ...existing,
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
    if (!nextProgressSummary) delete updated.lastProgressSummary;
    if (!nextBlockedReason) delete updated.blockedReason;

    this.saveGoal(sessionId, updated);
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
    this.armedSessions.delete(sessionId);
    const updated: SessionGoalState = {
      ...existing,
      status: "paused",
      activation: "disarmed",
      revision: existing.revision + 1,
      updatedAt: Date.now(),
    };
    this.saveGoal(sessionId, updated);
    return { ok: true, goal: { ...updated } };
  }

  resumeGoal(sessionId: string, options?: { advanceRound?: boolean }): GoalMutationResult {
    const existing = this.loadGoal(sessionId);
    if (!existing) return { ok: false, error: "No goal exists for this session." };
    this.cancelPendingRound(sessionId);
    this.armedSessions.add(sessionId);
    const maxRounds =
      existing.roundCount >= existing.maxRounds
        ? Math.min(MAX_GOAL_ROUNDS_CAP, existing.roundCount + DEFAULT_GOAL_MAX_ROUNDS)
        : existing.maxRounds;
    const nextRoundCount = options?.advanceRound
      ? Math.min(maxRounds, existing.roundCount + 1)
      : existing.roundCount;
    const updated: SessionGoalState = {
      ...existing,
      status: "active",
      activation: "armed",
      roundCount: nextRoundCount,
      maxRounds,
      consecutiveBlockedChecks: 0,
      revision: existing.revision + 1,
      updatedAt: Date.now(),
    };
    delete updated.blockedReason;
    this.saveGoal(sessionId, updated);
    return { ok: true, goal: { ...updated } };
  }

  clearGoal(sessionId: string): { ok: boolean; cleared: boolean } {
    this.cancelPendingRound(sessionId);
    this.armedSessions.delete(sessionId);
    const hadGoal = this.loadGoal(sessionId) !== null;
    this.cache.set(sessionId, null);
    this.opts.setPersistedGoal(sessionId, null);
    this.emit(sessionId, null);
    return { ok: true, cleared: hadGoal };
  }

  cancelPendingRound(sessionId: string): void {
    this.purgeQueuedGoalRounds(sessionId);
    const controller = this.pendingWaits.get(sessionId);
    if (!controller) return;
    this.pendingWaits.delete(sessionId);
    controller.abort(new Error("Pending goal round cancelled"));
  }

  onTurnSettled(sessionId: string, outcome: "completed" | "cancelled" | "error"): boolean {
    if (outcome === "cancelled" || outcome === "error") {
      this.cancelPendingRound(sessionId);
      if (this.armedSessions.delete(sessionId)) {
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
      this.armedSessions.delete(sessionId);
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
    this.cancelPendingRound(sessionId);
    this.armedSessions.delete(sessionId);
    this.cache.delete(sessionId);
  }

  disposeAll(): void {
    for (const sessionId of [...this.pendingWaits.keys()]) this.cancelPendingRound(sessionId);
    this.armedSessions.clear();
    this.cache.clear();
  }

  private async driveNextRound(sessionId: string, waitController: AbortController): Promise<void> {
    try {
      if (this.opts.waitForTreeWork) {
        await this.opts.waitForTreeWork(sessionId, waitController.signal);
      }
      if (waitController.signal.aborted || this.opts.isQuitting?.() || this.opts.isTurnActive?.(sessionId)) {
        return;
      }

      const latest = this.loadGoal(sessionId);
      if (!latest || latest.activation !== "armed" || latest.status !== "active") return;
      if (latest.roundCount >= latest.maxRounds) {
        this.armedSessions.delete(sessionId);
        this.saveGoal(sessionId, {
          ...latest,
          status: "paused",
          activation: "disarmed",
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
      this.saveGoal(sessionId, nextGoal);

      const inbox = this.opts.getInbox?.(sessionId);
      if (!inbox) return;
      this.purgeQueuedGoalRounds(sessionId);
      const settledNotices = inbox.drainWhere((item) => item.source === "subagent-completed");
      const basePrompt = buildGoalRoundPrompt(nextGoal);
      const combinedPrompt =
        settledNotices.length > 0
          ? `${settledNotices.map((item) => item.text).join("\n\n")}\n\n${basePrompt}`
          : basePrompt;
      inbox.followup(combinedPrompt, "goal-round");
      this.opts.launchFullTurn?.(sessionId);
    } catch {
      // Ignore abort/cancellation cleanly
    } finally {
      if (this.pendingWaits.get(sessionId) === waitController) {
        this.pendingWaits.delete(sessionId);
      }
    }
  }

  private purgeQueuedGoalRounds(sessionId: string): void {
    this.opts.getInbox?.(sessionId)?.drainWhere((item) => item.source === "goal-round");
  }

  private loadGoal(sessionId: string): SessionGoalState | null {
    if (this.cache.has(sessionId)) {
      const cached = this.cache.get(sessionId) ?? null;
      return cached
        ? { ...cached, activation: this.armedSessions.has(sessionId) ? "armed" : "disarmed" }
        : null;
    }
    const parsed = parsePersistedGoal(sessionId, this.opts.getPersistedGoal(sessionId));
    this.cache.set(sessionId, parsed);
    return parsed
      ? { ...parsed, activation: this.armedSessions.has(sessionId) ? "armed" : "disarmed" }
      : null;
  }

  private saveGoal(sessionId: string, goal: SessionGoalState): void {
    this.cache.set(sessionId, { ...goal });
    this.opts.setPersistedGoal(sessionId, serializeGoalForDb(goal));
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
