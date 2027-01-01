import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createWriteStream, mkdirSync, type WriteStream } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { TurnInbox } from "@veloom/acp-gateway";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import { redactRuntimeSecrets } from "@veloom/shared/StructuredLogger.js";
import type {
  BackgroundJobKind,
  BackgroundJobOutputChannel,
  BackgroundJobOutputReadResult,
  BackgroundJobStatus,
  BackgroundJobSummary,
} from "@veloom/shared/Types.js";
import {
  DEFAULT_MAX_CONSECUTIVE_WAKES,
  DEFAULT_READ_MAX_BYTES,
  LIVE_RING_CAP_BYTES,
  MAX_WAKEUP_TAIL_BYTES,
  OutputRing,
  SETTLED_TAIL_CAP_BYTES,
} from "./JobOutputRing.js";
import { killProcessTree, spawnWorkspaceProcess } from "./OfficeProcessRunner.js";

export {
  DEFAULT_MAX_CONSECUTIVE_WAKES,
  LIVE_RING_CAP_BYTES,
  MAX_WAKEUP_TAIL_BYTES,
  OutputRing,
  SETTLED_TAIL_CAP_BYTES,
} from "./JobOutputRing.js";

const MAX_SPILL_FILE_BYTES = 16 * 1024 * 1024;
export const DEFAULT_MAX_SHELL_JOB_TTL_MS = 30 * 60 * 1000;
export const DEFAULT_MAX_SETTLED_JOBS_PER_SESSION = 50;

interface InternalJob {
  id: string;
  sessionId: string;
  runId?: string;
  replication?: boolean;
  kind: BackgroundJobKind;
  label: string;
  command?: string;
  cwd?: string;
  status: BackgroundJobStatus;
  startedAt: number;
  finishedAt?: number;
  exitCode?: number | null;
  signal?: string | null;
  error?: string;
  pid?: number;
  ring: OutputRing;
  modelCursor: number;
  spilled: boolean;
  spillPath?: string;
  spillStream?: WriteStream;
  spillClosePromise?: Promise<void>;
  spillBytes: number;
  child?: ChildProcess;
  abortController?: AbortController;
  ttlTimer?: ReturnType<typeof setTimeout>;
  detachStreams?: () => void;
  onCleanup?: () => void;
  redactionTail?: string;
  waiters: Set<() => void>;
}

export interface JobRegistryOptions {
  spillDir?: string;
  liveRingCapBytes?: number;
  settledTailCapBytes?: number;
  maxConsecutiveWakes?: number;
  maxShellJobTtlMs?: number;
  maxSettledJobsPerSession?: number;
  getInbox?: (sessionId: string, replicationRunId?: string) => TurnInbox | undefined;
  isTurnActive?: (sessionId: string) => boolean;
  onIdleWakeup?: (sessionId: string) => void;
  onJobsUpdated?: (sessionId: string, jobs: BackgroundJobSummary[], urgent: boolean) => void;
}

export interface LaunchShellJobInput {
  sessionId: string;
  label?: string;
  command: string;
  cwd: string;
  shellBin: string;
  shellArgs: readonly string[];
  sandboxMode?: import("./OsSandboxRunner.js").OsSandboxMode;
  env: NodeJS.ProcessEnv;
  onCleanup?: () => void;
}

export interface AttachProcessJobInput {
  sessionId: string;
  runId?: string;
  replication?: boolean;
  label?: string;
  command: string;
  cwd: string;
  child: ChildProcess;
  initialStdout?: string;
  initialStderr?: string;
  /** The launcher may enforce a deadline even if the process exits cleanly on SIGTERM. */
  getFailureReason?: () => string | undefined;
  onCleanup?: () => void;
}

export interface RegisterTaskJobInput {
  sessionId: string;
  label: string;
  run: (ctx: {
    appendOutput: (text: string, channel?: BackgroundJobOutputChannel) => void;
    signal: AbortSignal;
  }) => Promise<void>;
}

export interface ReadJobOutputOptions {
  offset?: number;
  maxBytes?: number;
  wait?: boolean;
  timeoutSec?: number;
  consumeCursor?: boolean;
  sessionId?: string;
  signal?: AbortSignal;
}

export class JobRegistry {
  private readonly jobs = new Map<string, InternalJob>();
  private readonly consecutiveWakesBySession = new Map<string, number>();
  private readonly spillDir?: string;
  private readonly liveRingCapBytes: number;
  private readonly settledTailCapBytes: number;
  private readonly maxConsecutiveWakes: number;
  private readonly maxShellJobTtlMs: number;
  private readonly maxSettledJobsPerSession: number;
  private readonly getInbox?: JobRegistryOptions["getInbox"];
  private readonly isTurnActive?: (sessionId: string) => boolean;
  private readonly onIdleWakeup?: (sessionId: string) => void;
  private readonly onJobsUpdated?: (sessionId: string, jobs: BackgroundJobSummary[], urgent: boolean) => void;

  constructor(options: JobRegistryOptions = {}) {
    this.spillDir = options.spillDir;
    this.liveRingCapBytes = Math.max(256, options.liveRingCapBytes ?? LIVE_RING_CAP_BYTES);
    this.settledTailCapBytes = Math.max(128, options.settledTailCapBytes ?? SETTLED_TAIL_CAP_BYTES);
    this.maxConsecutiveWakes = Math.max(1, options.maxConsecutiveWakes ?? DEFAULT_MAX_CONSECUTIVE_WAKES);
    this.maxShellJobTtlMs = Math.max(0, options.maxShellJobTtlMs ?? DEFAULT_MAX_SHELL_JOB_TTL_MS);
    this.maxSettledJobsPerSession = Math.max(
      1,
      Math.floor(options.maxSettledJobsPerSession ?? DEFAULT_MAX_SETTLED_JOBS_PER_SESSION)
    );
    this.getInbox = options.getInbox;
    this.isTurnActive = options.isTurnActive;
    this.onIdleWakeup = options.onIdleWakeup;
    this.onJobsUpdated = options.onJobsUpdated;
  }

  resetWakeCounter(sessionId: string): void {
    this.consecutiveWakesBySession.delete(sessionId);
  }

  getConsecutiveWakeCount(sessionId: string): number {
    return this.consecutiveWakesBySession.get(sessionId) ?? 0;
  }

  launchShellJob(input: LaunchShellJobInput): BackgroundJobSummary {
    const child = spawnWorkspaceProcess(
      {
        command: input.shellBin,
        args: input.shellArgs,
        env: input.env,
        mode: input.sandboxMode,
      },
      input.cwd
    );
    return this.attachProcessJob({
      sessionId: input.sessionId,
      label: input.label ?? input.command.slice(0, 80),
      command: input.command,
      cwd: input.cwd,
      child,
      onCleanup: input.onCleanup,
    });
  }

  attachProcessJob(input: AttachProcessJobInput): BackgroundJobSummary {
    const id = `job_${randomUUID().slice(0, 12)}`;
    const job: InternalJob = {
      id,
      sessionId: input.sessionId,
      runId: input.runId,
      replication: input.replication,
      kind: "shell",
      label: input.label?.trim() || input.command.slice(0, 80),
      command: input.command,
      cwd: input.cwd,
      status: "running",
      startedAt: Date.now(),
      pid: input.child.pid,
      ring: new OutputRing(),
      modelCursor: 0,
      spilled: false,
      spillBytes: 0,
      child: input.child,
      onCleanup: input.onCleanup,
      waiters: new Set(),
    };
    this.jobs.set(id, job);

    if (input.initialStdout) this.appendChunk(job, input.initialStdout, "stdout", false);
    if (input.initialStderr) this.appendChunk(job, input.initialStderr, "stderr", false);

    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    const flushDecoders = () => {
      const stdoutTail = stdoutDecoder.end();
      if (stdoutTail) this.appendChunk(job, stdoutTail, "stdout", true);
      const stderrTail = stderrDecoder.end();
      if (stderrTail) this.appendChunk(job, stderrTail, "stderr", true);
    };

    const onStdoutData = (buf: Buffer | string) => {
      const text = typeof buf === "string" ? buf : stdoutDecoder.write(buf);
      if (text) this.appendChunk(job, text, "stdout", true);
    };
    const onStdoutEnd = () => {
      const tail = stdoutDecoder.end();
      if (tail) this.appendChunk(job, tail, "stdout", true);
    };
    const onStderrData = (buf: Buffer | string) => {
      const text = typeof buf === "string" ? buf : stderrDecoder.write(buf);
      if (text) this.appendChunk(job, text, "stderr", true);
    };
    const onStderrEnd = () => {
      const tail = stderrDecoder.end();
      if (tail) this.appendChunk(job, tail, "stderr", true);
    };
    job.detachStreams = () => {
      input.child.stdout?.removeListener("data", onStdoutData);
      input.child.stdout?.removeListener("end", onStdoutEnd);
      input.child.stdout?.resume?.();
      input.child.stderr?.removeListener("data", onStderrData);
      input.child.stderr?.removeListener("end", onStderrEnd);
      input.child.stderr?.resume?.();
    };

    input.child.stdout?.on("data", onStdoutData);
    input.child.stdout?.once("end", onStdoutEnd);
    input.child.stderr?.on("data", onStderrData);
    input.child.stderr?.once("end", onStderrEnd);
    input.child.once("error", (err) => {
      flushDecoders();
      this.settleJob(job, "failed", { error: err.message });
    });
    input.child.once("close", (code, sig) => {
      flushDecoders();
      if (job.status !== "running") return;
      let error = input.getFailureReason?.();
      if (!error && code !== 0) error = sig ? `Terminated by signal ${sig}` : `Exited with code ${code}`;
      this.settleJob(job, error ? "failed" : "completed", { exitCode: code, signal: sig, error });
    });

    if (this.maxShellJobTtlMs > 0) {
      const ttlTimer = setTimeout(() => {
        if (job.status !== "running") return;
        if (job.child) killProcessTree(job.child);
        this.settleJob(job, "failed", {
          error: `Background shell job exceeded max lifetime (${Math.round(this.maxShellJobTtlMs / 1000)}s) and was terminated.`,
        });
      }, this.maxShellJobTtlMs);
      ttlTimer.unref?.();
      job.ttlTimer = ttlTimer;
    }

    this.emitJobsUpdated(job.sessionId, true);
    return this.toSummary(job);
  }

  registerTaskJob(input: RegisterTaskJobInput): BackgroundJobSummary {
    const id = `job_${randomUUID().slice(0, 12)}`;
    const controller = new AbortController();
    const job: InternalJob = {
      id,
      sessionId: input.sessionId,
      kind: "task",
      label: input.label.trim() || "Background task",
      status: "running",
      startedAt: Date.now(),
      ring: new OutputRing(),
      modelCursor: 0,
      spilled: false,
      spillBytes: 0,
      abortController: controller,
      waiters: new Set(),
    };
    this.jobs.set(id, job);
    if (this.maxShellJobTtlMs > 0) {
      const ttlTimer = setTimeout(() => {
        if (job.status !== "running") return;
        controller.abort(
          new Error(
            `Background task job exceeded max lifetime (${Math.round(this.maxShellJobTtlMs / 1000)}s).`
          )
        );
        this.settleJob(job, "failed", {
          error: `Background task job exceeded max lifetime (${Math.round(this.maxShellJobTtlMs / 1000)}s) and was aborted.`,
        });
      }, this.maxShellJobTtlMs);
      ttlTimer.unref?.();
      job.ttlTimer = ttlTimer;
    }
    this.emitJobsUpdated(job.sessionId, true);

    void Promise.resolve()
      .then(() =>
        input.run({
          appendOutput: (text, channel) => this.appendChunk(job, text, channel, true),
          signal: controller.signal,
        })
      )
      .then(() => {
        if (job.status === "running") {
          this.settleJob(job, "completed", { exitCode: 0 });
        }
      })
      .catch((err) => {
        if (job.status !== "running") return;
        const message = err instanceof Error ? err.message : String(err);
        this.settleJob(job, controller.signal.aborted ? "killed" : "failed", { error: message });
      });

    return this.toSummary(job);
  }

  listJobs(sessionId?: string): BackgroundJobSummary[] {
    const out: BackgroundJobSummary[] = [];
    for (const job of this.jobs.values()) {
      if (sessionId && job.sessionId !== sessionId) continue;
      out.push(this.toSummary(job));
    }
    return out.sort((a, b) => b.startedAt - a.startedAt);
  }

  getJob(jobId: string, sessionId?: string, runId?: string): BackgroundJobSummary | null {
    const job = this.jobs.get(jobId);
    if (!job || (sessionId && job.sessionId !== sessionId) || (runId && job.runId !== runId)) return null;
    return this.toSummary(job);
  }

  async readOutput(
    jobId: string,
    options: ReadJobOutputOptions = {}
  ): Promise<BackgroundJobOutputReadResult | null> {
    const job = this.jobs.get(jobId);
    if (!job || (options.sessionId && job.sessionId !== options.sessionId)) return null;

    const requestedOffset =
      typeof options.offset === "number" && Number.isFinite(options.offset) && options.offset >= 0
        ? Math.floor(options.offset)
        : options.consumeCursor
          ? job.modelCursor
          : 0;
    const maxBytes =
      typeof options.maxBytes === "number" && Number.isFinite(options.maxBytes) && options.maxBytes > 0
        ? Math.min(256 * 1024, Math.floor(options.maxBytes))
        : DEFAULT_READ_MAX_BYTES;

    let timedOut = false;
    let interrupted = false;

    if (options.wait && job.status === "running" && job.ring.total <= requestedOffset) {
      const timeoutMs =
        Math.min(60, Math.max(1, typeof options.timeoutSec === "number" ? options.timeoutSec : 15)) * 1000;
      const outcome = await this.waitForProgress(job, requestedOffset, timeoutMs, options.signal);
      timedOut = outcome === "timeout";
      interrupted = outcome === "interrupted";
    }

    // A terminal result can hand the consumer a spill path. Wait for the
    // existing close operation so the consumer sees the tail as well.
    if (job.status !== "running" && job.spillClosePromise) await job.spillClosePromise;
    const read = job.ring.readFrom(requestedOffset, maxBytes);
    if (options.consumeCursor) {
      job.modelCursor = Math.max(job.modelCursor, read.nextOffset);
    }
    return {
      jobId: job.id,
      status: job.status,
      chunks: read.chunks,
      text: read.text,
      offset: requestedOffset,
      nextOffset: read.nextOffset,
      totalBytes: job.ring.total,
      earliestOffset: job.ring.earliest,
      lossy: read.lossy,
      spilled: job.spilled,
      ...(job.spillPath ? { spillPath: job.spillPath } : {}),
      done: job.status !== "running",
      ...(timedOut ? { timedOut: true } : {}),
      ...(interrupted ? { interrupted: true } : {}),
      ...(job.exitCode !== undefined ? { exitCode: job.exitCode } : {}),
      ...(job.error ? { error: job.error } : {}),
    };
  }

  killJob(jobId: string, sessionId?: string): { ok: boolean; job?: BackgroundJobSummary; error?: string } {
    const job = this.jobs.get(jobId);
    if (!job || (sessionId && job.sessionId !== sessionId)) {
      return { ok: false, error: `Background job "${jobId}" not found.` };
    }
    if (job.status !== "running") return { ok: true, job: this.toSummary(job) };
    if (job.child) killProcessTree(job.child);
    if (job.abortController) job.abortController.abort(new Error("Background job killed"));
    this.settleJob(job, "killed", { error: "Killed by user or agent" }, false);
    return { ok: true, job: this.toSummary(job) };
  }

  disposeSession(sessionId: string): Promise<void> {
    const toRemove = [...this.jobs.values()].filter((job) => job.sessionId === sessionId);
    const cleanups: Promise<void>[] = [];
    for (const job of toRemove) {
      if (job.status === "running") {
        if (job.child) killProcessTree(job.child);
        if (job.abortController) job.abortController.abort(new Error("Session disposed"));
        this.settleJob(job, "killed", { error: "Session disposed" }, false);
      }
      const closePromise = job.spillClosePromise ?? this.closeSpillStream(job);
      const spillPath = job.spillPath;
      if (spillPath) {
        cleanups.push(
          closePromise
            .catch(() => {})
            .then(() => moveToSystemTrash(spillPath))
            .then(() => undefined)
            .catch(() => undefined)
        );
      }
      this.jobs.delete(job.id);
    }
    this.consecutiveWakesBySession.delete(sessionId);
    if (toRemove.length > 0) this.emitJobsUpdated(sessionId, true);
    return cleanups.length > 0 ? Promise.all(cleanups).then(() => undefined) : Promise.resolve();
  }

  disposeAll(): Promise<void> {
    const sessions = new Set([...this.jobs.values()].map((j) => j.sessionId));
    const tasks = [...sessions].map((sessionId) => this.disposeSession(sessionId));
    return tasks.length > 0 ? Promise.all(tasks).then(() => undefined) : Promise.resolve();
  }

  async sweepStaleSpillFiles(): Promise<number> {
    if (!this.spillDir) return 0;
    let entries: string[];
    try {
      entries = await readdir(this.spillDir);
    } catch {
      return 0;
    }
    const activePaths = new Set(
      [...this.jobs.values()].map((job) => job.spillPath).filter((p): p is string => Boolean(p))
    );
    let trashed = 0;
    for (const name of entries) {
      if (!/^job_[A-Za-z0-9_-]+\.log$/.test(name)) continue;
      const fullPath = join(this.spillDir, name);
      if (activePaths.has(fullPath)) continue;
      const ok = await moveToSystemTrash(fullPath)
        .then(() => true)
        .catch(() => false);
      if (ok) trashed += 1;
    }
    return trashed;
  }

  private appendChunk(
    job: InternalJob,
    text: string,
    channel: BackgroundJobOutputChannel | undefined,
    notify: boolean
  ): void {
    if (!text || job.status !== "running" || this.jobs.get(job.id) !== job) return;
    // Redact with cross-chunk boundary context before storing in ring OR spill file.
    // Compare against redacted `priorTail` so secrets redacted earlier in the prefix
    // do not shift slice offsets and corrupt bytes from `text`.
    const priorTail = job.redactionTail ?? "";
    const combined = priorTail + text;
    const redactedCombined = redactRuntimeSecrets(combined);
    let safeText: string;
    if (priorTail.length === 0) {
      safeText = redactedCombined;
    } else {
      const priorRedacted = redactRuntimeSecrets(priorTail);
      if (redactedCombined.startsWith(priorRedacted)) {
        safeText = redactedCombined.slice(priorRedacted.length);
      } else {
        let common = 0;
        const maxCommon = Math.min(priorRedacted.length, redactedCombined.length);
        while (
          common < maxCommon &&
          priorRedacted.charCodeAt(common) === redactedCombined.charCodeAt(common)
        ) {
          common += 1;
        }
        safeText = redactedCombined.slice(common);
      }
    }
    job.redactionTail = combined.slice(-96);
    const textBytes = Buffer.byteLength(safeText, "utf8");
    const prevTotal = job.ring.total;

    if (this.spillDir && !job.spilled && prevTotal + textBytes > this.liveRingCapBytes) {
      this.ensureSpillStream(job, prevTotal);
    }
    job.ring.append(safeText, channel, this.liveRingCapBytes);
    if (job.spillStream && job.spillBytes < MAX_SPILL_FILE_BYTES) {
      if (job.spillBytes + textBytes <= MAX_SPILL_FILE_BYTES) {
        job.spillStream.write(safeText);
        job.spillBytes += textBytes;
      }
    }

    for (const wake of [...job.waiters]) wake();
    if (notify) this.emitJobsUpdated(job.sessionId, false);
  }

  private ensureSpillStream(job: InternalJob, prevTotal: number): void {
    if (job.spilled || !this.spillDir) return;
    try {
      mkdirSync(this.spillDir, { recursive: true });
      const spillPath = join(this.spillDir, `${job.id}.log`);
      const stream = createWriteStream(spillPath, { flags: "a", encoding: "utf8" });
      stream.on("error", () => {});
      const prior = job.ring.readFrom(0, this.liveRingCapBytes);
      if (prior.text && prevTotal > 0) {
        const safePrior = redactRuntimeSecrets(prior.text);
        stream.write(safePrior);
        job.spillBytes += Buffer.byteLength(safePrior, "utf8");
      }
      job.spilled = true;
      job.spillPath = spillPath;
      job.spillStream = stream;
    } catch {
      // Spill is best-effort; ring buffer stays bounded in RAM regardless.
    }
  }

  private closeSpillStream(job: InternalJob): Promise<void> {
    if (job.spillClosePromise) return job.spillClosePromise;
    const stream = job.spillStream;
    if (!stream) return Promise.resolve();
    job.spillStream = undefined;
    if (stream.closed || stream.destroyed) {
      job.spillClosePromise = Promise.resolve();
      return job.spillClosePromise;
    }
    job.spillClosePromise = new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(done, 1500);
      timer.unref?.();
      stream.once("close", done);
      stream.once("error", done);
      try {
        stream.end();
      } catch {
        done();
      }
    });
    return job.spillClosePromise;
  }

  private settleJob(
    job: InternalJob,
    status: Exclude<BackgroundJobStatus, "running">,
    meta: { exitCode?: number | null; signal?: string | null; error?: string },
    emitWakeup = true
  ): void {
    if (job.status !== "running") return;
    job.status = status;
    job.finishedAt = Date.now();
    if (job.ttlTimer) {
      clearTimeout(job.ttlTimer);
      job.ttlTimer = undefined;
    }
    job.detachStreams?.();
    job.detachStreams = undefined;
    try {
      job.onCleanup?.();
    } catch {
      // ignore job cleanup errors
    }
    job.onCleanup = undefined;
    if (meta.exitCode !== undefined) job.exitCode = meta.exitCode;
    if (meta.signal !== undefined) job.signal = meta.signal;
    if (meta.error) job.error = meta.error;
    job.ring.trim(this.settledTailCapBytes);
    job.redactionTail = undefined;
    this.closeSpillStream(job);
    this.pruneSettledJobs(job.sessionId);

    for (const wake of [...job.waiters]) wake();
    this.emitJobsUpdated(job.sessionId, true);
    if (emitWakeup) this.pushCompletionWakeup(job);
  }

  private pruneSettledJobs(sessionId: string): void {
    const settled: InternalJob[] = [];
    for (const item of this.jobs.values()) {
      if (item.sessionId === sessionId && item.status !== "running") {
        settled.push(item);
      }
    }
    if (settled.length <= this.maxSettledJobsPerSession) return;
    settled.sort((a, b) => (a.finishedAt ?? a.startedAt) - (b.finishedAt ?? b.startedAt));
    const toEvict = settled.slice(0, settled.length - this.maxSettledJobsPerSession);
    for (const victim of toEvict) {
      this.jobs.delete(victim.id);
      const spillPath = victim.spillPath;
      if (spillPath) {
        const closePromise = victim.spillClosePromise ?? this.closeSpillStream(victim);
        void closePromise
          .catch(() => {})
          .then(() => moveToSystemTrash(spillPath))
          .catch(() => {});
      }
    }
  }

  private pushCompletionWakeup(job: InternalJob): void {
    const inbox = this.getInbox?.(job.sessionId, job.replication ? job.runId : undefined);
    if (!inbox) return;

    const currentWakes = this.consecutiveWakesBySession.get(job.sessionId) ?? 0;
    if (currentWakes >= this.maxConsecutiveWakes) return;
    this.consecutiveWakesBySession.set(job.sessionId, currentWakes + 1);

    const summary = this.toSummary(job);
    const tail = redactRuntimeSecrets(job.ring.tailText(MAX_WAKEUP_TAIL_BYTES).trim());
    const safeError = summary.error ? redactRuntimeSecrets(summary.error) : undefined;
    const payload = [
      `<job_completed id="${summary.id}" status="${summary.status}" duration_ms="${summary.durationMs}"${
        summary.exitCode !== undefined && summary.exitCode !== null ? ` exit_code="${summary.exitCode}"` : ""
      }>`,
      `Label: ${summary.label}`,
      ...(safeError ? [`Error: ${safeError}`] : []),
      ...(summary.spilled && summary.spillPath ? [`Full output spilled to: ${summary.spillPath}`] : []),
      ...(tail ? ["Output tail:", tail] : ["(no output)"]),
      "</job_completed>",
    ].join("\n");

    if (this.isTurnActive?.(job.sessionId)) {
      inbox.inject(payload, "job-completed");
    } else {
      inbox.followup(payload, "job-completed");
      this.onIdleWakeup?.(job.sessionId);
    }
  }

  private waitForProgress(
    job: InternalJob,
    fromOffset: number,
    timeoutMs: number,
    signal?: AbortSignal
  ): Promise<"progress" | "timeout" | "interrupted"> {
    if (signal?.aborted) return Promise.resolve("interrupted");
    const inbox = this.getInbox?.(job.sessionId);
    const initialSteerIds = new Set(
      (inbox?.snapshot().nextStep ?? []).filter((item) => item.kind === "steer").map((item) => item.id)
    );

    return new Promise((resolve) => {
      let settled = false;
      const finish = (outcome: "progress" | "timeout" | "interrupted") => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        job.waiters.delete(onJobChange);
        signal?.removeEventListener("abort", onAbort);
        unsubInbox?.();
        resolve(outcome);
      };
      const onJobChange = () => {
        if (job.status !== "running" || job.ring.total > fromOffset) finish("progress");
      };
      const onAbort = () => finish("interrupted");
      const unsubInbox = inbox?.onChange((snap) => {
        if (snap.nextStep.some((item) => item.kind === "steer" && !initialSteerIds.has(item.id))) {
          finish("interrupted");
        }
      });

      const timer = setTimeout(() => finish("timeout"), timeoutMs);
      timer.unref?.();
      job.waiters.add(onJobChange);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  private emitJobsUpdated(sessionId: string, urgent: boolean): void {
    this.onJobsUpdated?.(sessionId, this.listJobs(sessionId), urgent);
  }

  private toSummary(job: InternalJob): BackgroundJobSummary {
    const endAt = job.finishedAt ?? Date.now();
    return {
      id: job.id,
      sessionId: job.sessionId,
      kind: job.kind,
      label: job.label,
      ...(job.command ? { command: job.command } : {}),
      ...(job.cwd ? { cwd: job.cwd } : {}),
      status: job.status,
      startedAt: job.startedAt,
      ...(job.finishedAt !== undefined ? { finishedAt: job.finishedAt } : {}),
      durationMs: Math.max(0, endAt - job.startedAt),
      totalBytes: job.ring.total,
      retainedBytes: job.ring.retainedBytes,
      earliestOffset: job.ring.earliest,
      spilled: job.spilled,
      ...(job.spillPath ? { spillPath: job.spillPath } : {}),
      ...(job.exitCode !== undefined ? { exitCode: job.exitCode } : {}),
      ...(job.signal !== undefined ? { signal: job.signal } : {}),
      ...(job.error ? { error: job.error } : {}),
      ...(job.pid !== undefined ? { pid: job.pid } : {}),
    };
  }
}
