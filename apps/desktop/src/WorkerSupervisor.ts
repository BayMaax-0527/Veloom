import { veloomLogger } from "./VeloomLogger.js";

export type WorkerSupervisorState = "idle" | "running" | "restarting" | "faulted" | "stopped";

export interface WorkerHealthSnapshot {
  name: string;
  state: WorkerSupervisorState;
  restartsInWindow: number;
  totalRestarts: number;
  lastFault: string | null;
  lastFaultAt: number | null;
  nextRetryAt: number | null;
  circuitOpen: boolean;
}

export interface WorkerSupervisorOptions {
  name: string;
  baseDelayMs?: number;
  maxDelayMs?: number;
  maxRestarts?: number;
  windowMs?: number;
  now?: () => number;
  isFatalFault?: (reason: string) => boolean;
  restart: () => Promise<void>;
  onRecovered?: (snapshot: WorkerHealthSnapshot) => void;
  onPermanentFault?: (reason: string, snapshot: WorkerHealthSnapshot) => void;
}

const DEFAULT_FATAL_FAULT_PATTERN =
  /locked|database is locked|占用|锁定|正在使用|另一窗口|完整性|表结构异常|版本不受支持|初始化未完成|数据库缺失|数据库异常|辅助文件异常|格式校验失败|迁移路径缺失|SQLITE_CORRUPT|SQLITE_NOTADB|malformed|disk image|EACCES|EPERM|EROFS|ENOSPC|Cannot find module|MODULE_NOT_FOUND/i;

export function isFatalWorkerFault(reason: string): boolean {
  return DEFAULT_FATAL_FAULT_PATTERN.test(reason);
}

/**
 * Supervises a long-lived background worker with exponential backoff and a
 * sliding-window circuit breaker while keeping fatal storage/lock faults
 * strictly fail-closed.
 */
export class WorkerSupervisor {
  private readonly name: string;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly maxRestarts: number;
  private readonly windowMs: number;
  private readonly now: () => number;
  private readonly checkFatal: (reason: string) => boolean;
  private readonly restartFn: () => Promise<void>;
  private readonly onRecovered?: (snapshot: WorkerHealthSnapshot) => void;
  private readonly onPermanentFault?: (reason: string, snapshot: WorkerHealthSnapshot) => void;

  private state: WorkerSupervisorState = "idle";
  private crashTimestamps: number[] = [];
  private totalRestarts = 0;
  private lastFault: string | null = null;
  private lastFaultAt: number | null = null;
  private nextRetryAt: number | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private activeRestartPromise: Promise<void> | null = null;

  constructor(options: WorkerSupervisorOptions) {
    this.name = options.name;
    this.baseDelayMs = Math.max(10, options.baseDelayMs ?? 1_000);
    this.maxDelayMs = Math.max(this.baseDelayMs, options.maxDelayMs ?? 15_000);
    this.maxRestarts = Math.max(0, options.maxRestarts ?? 3);
    this.windowMs = Math.max(100, options.windowMs ?? 120_000);
    this.now = options.now ?? (() => Date.now());
    this.checkFatal = options.isFatalFault ?? isFatalWorkerFault;
    this.restartFn = options.restart;
    this.onRecovered = options.onRecovered;
    this.onPermanentFault = options.onPermanentFault;
  }

  private pruneWindow(currentTime: number): void {
    const cutoff = currentTime - this.windowMs;
    this.crashTimestamps = this.crashTimestamps.filter((ts) => ts >= cutoff);
  }

  private clearTimer(): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.nextRetryAt = null;
  }

  markRunning(): void {
    if (this.state === "stopped") return;
    this.clearTimer();
    this.state = "running";
  }

  getSnapshot(): WorkerHealthSnapshot {
    this.pruneWindow(this.now());
    return {
      name: this.name,
      state: this.state,
      restartsInWindow: this.crashTimestamps.length,
      totalRestarts: this.totalRestarts,
      lastFault: this.lastFault,
      lastFaultAt: this.lastFaultAt,
      nextRetryAt: this.nextRetryAt,
      circuitOpen: this.state === "faulted",
    };
  }

  reportCrash(reason: string): boolean {
    if (this.state === "stopped" || this.state === "faulted") return false;
    // Ignore duplicate crash signals while a restart attempt is already scheduled or in flight.
    if (this.state === "restarting" && (this.retryTimer || this.activeRestartPromise)) return false;

    const nowMs = this.now();
    this.pruneWindow(nowMs);
    this.lastFault = reason;
    this.lastFaultAt = nowMs;

    if (this.checkFatal(reason)) {
      this.clearTimer();
      this.state = "faulted";
      const snapshot = this.getSnapshot();
      veloomLogger.error("worker-supervisor", `Worker [${this.name}] 遇到致命故障，停止自动重启`, {
        name: this.name,
        reason,
      });
      this.onPermanentFault?.(reason, snapshot);
      return false;
    }

    if (this.crashTimestamps.length >= this.maxRestarts) {
      this.clearTimer();
      this.state = "faulted";
      const snapshot = this.getSnapshot();
      veloomLogger.error("worker-supervisor", `Worker [${this.name}] 重启次数超出熔断阈值，已熔断`, {
        name: this.name,
        reason,
        restartsInWindow: snapshot.restartsInWindow,
        maxRestarts: this.maxRestarts,
        windowMs: this.windowMs,
      });
      this.onPermanentFault?.(reason, snapshot);
      return false;
    }

    this.crashTimestamps.push(nowMs);
    const attempt = this.crashTimestamps.length;
    const delayMs = Math.min(this.maxDelayMs, this.baseDelayMs * 2 ** (attempt - 1));
    this.state = "restarting";
    this.nextRetryAt = nowMs + delayMs;

    veloomLogger.warn(
      "worker-supervisor",
      `Worker [${this.name}] 异常退出，将在 ${delayMs}ms 后尝试第 ${attempt} 次恢复`,
      {
        name: this.name,
        attempt,
        delayMs,
        reason,
      }
    );

    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.nextRetryAt = null;
      void this.executeRestart();
    }, delayMs);
    this.retryTimer.unref?.();
    return true;
  }

  private async executeRestart(): Promise<void> {
    if (this.state !== "restarting") return;
    const task = (async () => {
      try {
        await this.restartFn();
        if (this.state !== "restarting" && this.state !== "running") return;
        this.state = "running";
        this.totalRestarts += 1;
        this.lastFault = null;
        const snapshot = this.getSnapshot();
        veloomLogger.info("worker-supervisor", `Worker [${this.name}] 已自动恢复运行`, {
          name: this.name,
          totalRestarts: snapshot.totalRestarts,
        });
        this.onRecovered?.(snapshot);
      } catch (error) {
        if (this.state !== "restarting") return;
        const nextReason = error instanceof Error ? error.message : String(error);
        this.activeRestartPromise = null;
        this.reportCrash(nextReason);
      }
    })();
    this.activeRestartPromise = task;
    try {
      await task;
    } finally {
      if (this.activeRestartPromise === task) {
        this.activeRestartPromise = null;
      }
    }
  }

  stop(): void {
    this.clearTimer();
    this.state = "stopped";
  }
}
