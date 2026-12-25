import { repairDanglingTimelineBlocks } from "@veloom/acp-gateway";
import type { InterruptedSessionRecord, SessionRunningState } from "@veloom/shared/Types.js";
import type { VeloomDatabase } from "./Database.js";
import { veloomLogger } from "./VeloomLogger.js";

export const CRASH_LOOP_WINDOW_MS = 90_000;
export const CRASH_LOOP_THRESHOLD = 2;
export const DEFAULT_MAX_TRACKED_RECOVERY_SESSIONS = 1024;

export const INTERRUPTED_RESUME_PROMPT =
  "Continue from where the previous interrupted run stopped. Inspect the latest workspace state and any interrupted tool results before taking further actions.";

export interface SessionRecoveryManagerOptions {
  getDb: () => VeloomDatabase | undefined;
  onUpdated?: (items: InterruptedSessionRecord[]) => void;
  maxTrackedSessions?: number;
}

/**
 * Lightweight crash recovery coordinator backed by SQLite `sessions.running_state`:
 * - Tracks active turn start/checkpoint/clear without shadow tables.
 * - On startup, reconciles leftover `running_state` rows, repairs dangling tool-call
 *   blocks in the latest assistant message, enforces the 90s crash-loop guard, and
 *   exposes list/resume/dismiss operations without wiping session permissions.
 */
export class SessionRecoveryManager {
  private readonly records = new Map<string, InterruptedSessionRecord>();
  private readonly crashHistory = new Map<string, number[]>();
  private readonly runGenerations = new Map<string, number>();
  private readonly maxTrackedSessions: number;

  constructor(private readonly options: SessionRecoveryManagerOptions) {
    this.maxTrackedSessions = Math.max(
      1,
      Math.trunc(options.maxTrackedSessions ?? DEFAULT_MAX_TRACKED_RECOVERY_SESSIONS)
    );
  }

  private setRunGeneration(sessionId: string, generation: number): void {
    if (this.runGenerations.has(sessionId)) this.runGenerations.delete(sessionId);
    this.runGenerations.set(sessionId, generation);
    while (this.runGenerations.size > this.maxTrackedSessions) {
      const oldest = this.runGenerations.keys().next();
      if (oldest.done) break;
      this.runGenerations.delete(oldest.value);
    }
  }

  private setCrashHistory(sessionId: string, timestamps: number[], now = Date.now()): void {
    if (this.crashHistory.has(sessionId)) this.crashHistory.delete(sessionId);
    this.crashHistory.set(sessionId, timestamps);
    if (this.crashHistory.size <= this.maxTrackedSessions) return;
    for (const [id, list] of this.crashHistory) {
      if (id === sessionId) continue;
      if (!list.some((ts) => Number.isFinite(ts) && now - ts <= CRASH_LOOP_WINDOW_MS)) {
        this.crashHistory.delete(id);
      }
      if (this.crashHistory.size <= this.maxTrackedSessions) return;
    }
    while (this.crashHistory.size > this.maxTrackedSessions) {
      const oldest = this.crashHistory.keys().next();
      if (oldest.done) break;
      this.crashHistory.delete(oldest.value);
    }
  }

  markTurnRunning(
    sessionId: string,
    input: {
      turnId: string;
      startedAt?: number;
      providerId?: string;
      modelId?: string | null;
      phase?: SessionRunningState["phase"];
    }
  ): void {
    this.setRunGeneration(sessionId, (this.runGenerations.get(sessionId) ?? 0) + 1);
    const db = this.options.getDb();
    if (!db) return;
    const now = input.startedAt ?? Date.now();
    const recentCrashes = this.pruneRecentCrashes(sessionId, now);
    const state: SessionRunningState = {
      turnId: input.turnId,
      startedAt: now,
      lastStepAt: now,
      phase: input.phase ?? "starting",
      providerId: input.providerId,
      modelId: input.modelId ?? null,
      pid: process.pid,
      ...(recentCrashes.length > 0 ? { priorCrashTimestamps: recentCrashes } : {}),
    };
    try {
      db.setSessionRunningState(sessionId, state);
    } catch (error) {
      veloomLogger.warn("session-recovery", "写入 running_state 失败", { sessionId, error });
    }
    if (this.records.delete(sessionId)) {
      this.notify();
    }
  }

  checkpointTurn(
    sessionId: string,
    patch: {
      phase?: SessionRunningState["phase"];
      activeToolCallIds?: string[];
      activeToolNames?: string[];
      at?: number;
    }
  ): void {
    const db = this.options.getDb();
    if (!db) return;
    try {
      const current = db.getSessionRunningState(sessionId);
      if (!current) return;
      const next: SessionRunningState = {
        ...current,
        lastStepAt: patch.at ?? Date.now(),
        ...(patch.phase ? { phase: patch.phase } : {}),
        activeToolCallIds: patch.activeToolCallIds ?? [],
        activeToolNames: patch.activeToolNames ?? [],
      };
      db.setSessionRunningState(sessionId, next);
    } catch (error) {
      veloomLogger.warn("session-recovery", "刷新 running_state 检查点失败", { sessionId, error });
    }
  }

  clearTurnRunning(sessionId: string): void {
    const db = this.options.getDb();
    if (db) {
      try {
        db.clearSessionRunningState(sessionId);
      } catch (error) {
        veloomLogger.warn("session-recovery", "清理 running_state 失败", { sessionId, error });
      }
    }
    if (this.records.delete(sessionId)) {
      this.notify();
    }
  }

  /**
   * Scans SQLite for sessions with leftover `running_state` after an abrupt crash/exit,
   * repairs any unfinished tool-call blocks in their latest assistant message, and
   * builds the in-memory recovery banner list with crash-loop protection.
   */
  reconcileInterruptedSessions(now: number = Date.now()): InterruptedSessionRecord[] {
    const db = this.options.getDb();
    if (!db) return [];

    this.records.clear();
    let rows: ReturnType<VeloomDatabase["listInterruptedSessions"]> = [];
    try {
      rows = db.listInterruptedSessions();
    } catch (error) {
      veloomLogger.warn("session-recovery", "读取中断会话列表失败", { error });
      return [];
    }

    for (const row of rows) {
      const { sessionId, projectId, sessionTitle, runningState } = row;
      const dispatchedSet = new Set(runningState.activeToolCallIds ?? []);
      const repairedCount = this.repairLatestAssistantMessage(db, sessionId, dispatchedSet);

      const combinedPrior = [
        ...(runningState.priorCrashTimestamps ?? []),
        ...(this.crashHistory.get(sessionId) ?? []),
      ];
      const uniqueRecent = Array.from(
        new Set(combinedPrior.filter((ts) => Number.isFinite(ts) && now - ts <= CRASH_LOOP_WINDOW_MS))
      ).sort((a, b) => a - b);

      const crashTimestamps =
        runningState.reconciledAt !== undefined
          ? uniqueRecent.length > 0
            ? uniqueRecent
            : [runningState.reconciledAt]
          : [...uniqueRecent, now];
      this.setCrashHistory(sessionId, crashTimestamps, now);

      const canAutoResume = crashTimestamps.length < CRASH_LOOP_THRESHOLD;
      const interruptedAt = runningState.reconciledAt ?? now;
      const reason = buildInterruptReason(runningState, repairedCount, canAutoResume);

      if (runningState.reconciledAt === undefined) {
        try {
          db.setSessionRunningState(sessionId, {
            ...runningState,
            priorCrashTimestamps: crashTimestamps,
            reconciledAt: interruptedAt,
          });
        } catch {
          // Non-fatal: in-memory recovery record still reflects the reconciliation.
        }
      }

      this.records.set(sessionId, {
        sessionId,
        projectId,
        sessionTitle: sessionTitle || "未命名对话",
        turnId: runningState.turnId,
        startedAt: runningState.startedAt,
        lastStepAt: runningState.lastStepAt,
        interruptedAt,
        reason,
        canAutoResume,
      });
    }

    const list = this.list();
    this.notify();
    return list;
  }

  list(): InterruptedSessionRecord[] {
    return Array.from(this.records.values()).sort((a, b) => b.interruptedAt - a.interruptedAt);
  }

  has(sessionId: string): boolean {
    return this.records.has(sessionId);
  }

  dismiss(sessionId: string): boolean {
    const db = this.options.getDb();
    const existedInMemory = this.records.delete(sessionId);
    this.crashHistory.delete(sessionId);
    this.runGenerations.delete(sessionId);
    let existedInDb = false;
    if (db) {
      try {
        existedInDb = db.getSessionRunningState(sessionId) !== null;
        db.clearSessionRunningState(sessionId);
      } catch (error) {
        veloomLogger.warn("session-recovery", "忽略中断会话时清理 running_state 失败", { sessionId, error });
      }
    }
    if (existedInMemory || existedInDb) {
      this.notify();
      return true;
    }
    return false;
  }

  disposeSession(sessionId: string): void {
    this.dismiss(sessionId);
  }

  /**
   * Resumes an interrupted session by dispatching a clean continuation prompt through
   * the normal chat turn pipeline. Preserves existing session approvals and web-search grants.
   */
  async resume(
    sessionId: string,
    dispatchContinuation: (prompt: string) => Promise<{ ok: boolean; error?: string }>
  ): Promise<{ ok: boolean; error?: string }> {
    const db = this.options.getDb();
    if (!db) return { ok: false, error: "数据库尚未初始化" };
    const session = db.getSession(sessionId);
    if (!session) {
      this.dismiss(sessionId);
      return { ok: false, error: "会话不存在" };
    }
    if (session.archived) {
      return { ok: false, error: "会话已归档，无法恢复中断运行" };
    }
    const existingRecord = this.records.get(sessionId);
    const dbRunningState = db.getSessionRunningState(sessionId);
    if (!existingRecord && !dbRunningState) {
      return { ok: false, error: "该会话没有待恢复的中断运行" };
    }
    if (dbRunningState?.priorCrashTimestamps?.length) {
      const merged = Array.from(
        new Set([...(this.crashHistory.get(sessionId) ?? []), ...dbRunningState.priorCrashTimestamps])
      );
      this.setCrashHistory(sessionId, merged);
    }
    const genBefore = this.runGenerations.get(sessionId) ?? 0;
    this.records.delete(sessionId);
    try {
      db.clearSessionRunningState(sessionId);
    } catch {
      // ignore before markTurnRunning overwrites it
    }
    this.notify();

    const restoreBeforeTurnEntry = () => {
      if ((this.runGenerations.get(sessionId) ?? 0) !== genBefore) return;
      if (existingRecord) {
        this.records.set(sessionId, existingRecord);
      }
      if (dbRunningState) {
        try {
          db.setSessionRunningState(sessionId, dbRunningState);
        } catch {
          // ignore restore failure
        }
      }
      this.notify();
    };

    try {
      const result = await dispatchContinuation(INTERRUPTED_RESUME_PROMPT);
      if (!result.ok) {
        restoreBeforeTurnEntry();
      }
      return result;
    } catch (error) {
      restoreBeforeTurnEntry();
      throw error;
    }
  }

  private repairLatestAssistantMessage(
    db: VeloomDatabase,
    sessionId: string,
    dispatchedToolCallIds: ReadonlySet<string>
  ): number {
    try {
      const messages = db.listMessages(sessionId);
      if (messages.length === 0) return 0;
      const latestAssistant = messages.findLast((m) => m.role === "assistant");
      if (!latestAssistant) return 0;
      const repaired = repairDanglingTimelineBlocks(
        latestAssistant.blocks ?? [],
        latestAssistant.toolCalls ?? [],
        dispatchedToolCallIds
      );
      if (!repaired.changed) return 0;
      db.updateMessageToolState(latestAssistant.id, repaired.toolCalls, repaired.blocks);
      return repaired.repairedToolCallIds.length;
    } catch (error) {
      veloomLogger.warn("session-recovery", "修复中断助手消息的工具块失败", { sessionId, error });
      return 0;
    }
  }

  private pruneRecentCrashes(sessionId: string, now: number): number[] {
    const recent = (this.crashHistory.get(sessionId) ?? []).filter(
      (ts) => Number.isFinite(ts) && now - ts <= CRASH_LOOP_WINDOW_MS
    );
    if (recent.length > 0) this.setCrashHistory(sessionId, recent, now);
    else this.crashHistory.delete(sessionId);
    return recent;
  }

  private notify(): void {
    if (!this.options.onUpdated) return;
    try {
      this.options.onUpdated(this.list());
    } catch {
      // Listener errors must never disrupt recovery state updates.
    }
  }
}

function buildInterruptReason(
  state: SessionRunningState,
  repairedToolCount: number,
  canAutoResume: boolean
): string {
  const base =
    repairedToolCount > 0
      ? `上次运行在执行工具期间中断（已修复 ${repairedToolCount} 个未完成工具调用）`
      : state.phase === "tool" && state.activeToolNames?.length
        ? `上次运行在工具 ${state.activeToolNames.join("、")} 执行期间中断`
        : "上次对话回复在完成前意外中断";
  return canAutoResume ? base : `${base}（短时间内已连续中断多次，请确认后再继续）`;
}
