import { type ChildProcess, spawn } from "node:child_process";
import { resolveSafeSpawnCommand } from "./WinFsHelpers.js";

export class AsyncSemaphore {
  readonly capacity: number;
  private active = 0;
  private readonly queue: Array<{
    resolve: (release: () => void) => void;
    reject: (err: unknown) => void;
    cleanup: () => void;
  }> = [];

  constructor(capacity: number) {
    this.capacity = Math.max(1, Math.floor(capacity));
  }

  get inFlight(): number {
    return this.active;
  }

  get queued(): number {
    return this.queue.length;
  }

  private makeRelease(): () => void {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.active = Math.max(0, this.active - 1);
      const next = this.queue.shift();
      if (next) {
        next.cleanup();
        this.active += 1;
        next.resolve(this.makeRelease());
      }
    };
  }

  acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) {
      return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error("操作已取消"));
    }
    if (this.active < this.capacity) {
      this.active += 1;
      return Promise.resolve(this.makeRelease());
    }
    return new Promise<() => void>((resolve, reject) => {
      const entry = {
        resolve,
        reject,
        cleanup: () => {
          signal?.removeEventListener("abort", onAbort);
        },
      };
      const onAbort = () => {
        const idx = this.queue.indexOf(entry);
        if (idx >= 0) this.queue.splice(idx, 1);
        entry.cleanup();
        reject(signal?.reason instanceof Error ? signal.reason : new Error("操作已取消"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.queue.push(entry);
    });
  }

  async run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const release = await this.acquire(signal);
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

export const sofficeSemaphore = new AsyncSemaphore(2);

const DEFAULT_PROCESS_KILL_GRACE_MS = 1500;
const POST_KILL_SETTLE_GRACE_MS = 2000;
const DEFAULT_MAX_OUTPUT_BYTES = 128 * 1024;

const activeSofficeChildren = new Set<ChildProcess>();

export function isChildTerminated(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

/**
 * Cross-platform process-tree termination:
 * - Unix: signals the detached process group (`-pid`) with SIGTERM, escalating to SIGKILL after grace period.
 * - Windows: invokes `taskkill /pid <pid> /t /f` to terminate the full process tree.
 * Checks both `exitCode` and `signalCode` to avoid PID-reuse hazards on signal-terminated children.
 */
export function killIsolatedProcessTree(
  child: ChildProcess,
  graceMs = DEFAULT_PROCESS_KILL_GRACE_MS,
  getExtraGroup?: (proc: ChildProcess) => number | undefined
): void {
  const pid = child.pid;
  if (!pid || isChildTerminated(child)) return;
  if (process.platform === "win32") {
    try {
      const killer = spawn("taskkill", ["/pid", String(pid), "/t", "/f"], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.unref();
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        // already exited
      }
    }
    return;
  }

  const signalGroup = (signal: NodeJS.Signals) => {
    const extraGroup = getExtraGroup?.(child);
    if (extraGroup) {
      try {
        process.kill(-extraGroup, signal);
        return;
      } catch {
        // The monitor can report a PID before the child has called setsid().
      }
    }
    try {
      process.kill(-pid, signal);
    } catch {
      try {
        child.kill(signal);
      } catch {
        // already exited
      }
    }
  };
  signalGroup("SIGTERM");
  const timer = setTimeout(() => {
    if (!isChildTerminated(child)) signalGroup("SIGKILL");
  }, graceMs);
  timer.unref?.();
}

export function getActiveSofficeProcessCount(): number {
  return activeSofficeChildren.size;
}

/**
 * Terminates all currently tracked detached LibreOffice process trees during app shutdown.
 */
export async function terminateAllActiveSofficeProcesses(graceMs = 800): Promise<number> {
  const snapshot = [...activeSofficeChildren];
  if (snapshot.length === 0) return 0;
  for (const child of snapshot) {
    killIsolatedProcessTree(child, graceMs);
  }
  const deadline = Date.now() + graceMs + 500;
  await new Promise<void>((resolve) => {
    const poll = () => {
      if (snapshot.every((c) => isChildTerminated(c) || !activeSofficeChildren.has(c))) {
        resolve();
        return;
      }
      if (Date.now() >= deadline) {
        resolve();
        return;
      }
      setTimeout(poll, 40).unref?.();
    };
    poll();
  });
  return snapshot.length;
}

export interface IsolatedSofficeResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
}

export interface RunSofficeIsolatedOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
  maxOutputBytes?: number;
  killGraceMs?: number;
  trackForShutdown?: boolean;
  skipSemaphore?: boolean;
}

function runIsolatedProcessUngated(
  command: string,
  args: readonly string[],
  options: RunSofficeIsolatedOptions = {}
): Promise<IsolatedSofficeResult> {
  const timeoutMs = options.timeoutMs ?? 45_000;
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const killGraceMs = options.killGraceMs ?? DEFAULT_PROCESS_KILL_GRACE_MS;
  const trackForShutdown = options.trackForShutdown ?? true;

  if (options.signal?.aborted) {
    return Promise.reject(
      options.signal.reason instanceof Error ? options.signal.reason : new Error("操作已取消")
    );
  }

  const env = options.env ?? process.env;
  const launch = resolveSafeSpawnCommand(command, args, env);
  return new Promise<IsolatedSofficeResult>((resolve, reject) => {
    const child = spawn(launch.command, launch.args, {
      cwd: options.cwd,
      env,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    if (trackForShutdown) activeSofficeChildren.add(child);

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let killSettleTimer: ReturnType<typeof setTimeout> | null = null;
    let exitCloseTimer: ReturnType<typeof setTimeout> | null = null;

    const appendBounded = (chunks: Buffer[], current: number, data: Buffer): number => {
      if (current >= maxOutputBytes) return current;
      const slice =
        current + data.length > maxOutputBytes ? data.subarray(0, maxOutputBytes - current) : data;
      chunks.push(slice);
      return current + slice.length;
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutBytes = appendBounded(stdoutChunks, stdoutBytes, chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrBytes = appendBounded(stderrChunks, stderrBytes, chunk);
    });

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (killSettleTimer) clearTimeout(killSettleTimer);
      if (exitCloseTimer) clearTimeout(exitCloseTimer);
      options.signal?.removeEventListener("abort", onAbort);
      if (trackForShutdown) activeSofficeChildren.delete(child);
    };

    const settleResult = (code: number | null, sig: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve({
        exitCode: code,
        signal: sig,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        timedOut,
        aborted,
      });
    };

    const schedulePostKillSettlement = () => {
      if (killSettleTimer) return;
      killSettleTimer = setTimeout(() => {
        settleResult(child.exitCode, child.signalCode);
      }, killGraceMs + POST_KILL_SETTLE_GRACE_MS);
      killSettleTimer.unref?.();
    };

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            if (settled) return;
            timedOut = true;
            killIsolatedProcessTree(child, killGraceMs);
            schedulePostKillSettlement();
          }, timeoutMs)
        : null;
    timer?.unref?.();

    const onAbort = () => {
      if (settled) return;
      aborted = true;
      killIsolatedProcessTree(child, killGraceMs);
      schedulePostKillSettlement();
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });

    child.once("exit", (code, sig) => {
      if (settled || exitCloseTimer) return;
      // Guard against grandchildren inheriting stdout/stderr FDs and preventing "close" indefinitely.
      exitCloseTimer = setTimeout(() => {
        settleResult(code, sig);
      }, POST_KILL_SETTLE_GRACE_MS);
      exitCloseTimer.unref?.();
    });

    child.once("close", (code, sig) => {
      settleResult(code, sig);
    });
  });
}

/**
 * Runs a headless LibreOffice invocation inside a detached process group, gated by
 * the shared `sofficeSemaphore`, registered for app-shutdown termination, and protected
 * by a hard post-SIGKILL settlement deadline so semaphore slots can never deadlock.
 */
export function runSofficeProcessIsolated(
  sofficePath: string,
  args: readonly string[],
  options: RunSofficeIsolatedOptions = {}
): Promise<IsolatedSofficeResult> {
  if (options.skipSemaphore) {
    return runIsolatedProcessUngated(sofficePath, args, options);
  }
  return sofficeSemaphore.run(() => runIsolatedProcessUngated(sofficePath, args, options), options.signal);
}
