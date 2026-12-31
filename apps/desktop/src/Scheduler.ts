import type {
  ProjectRecord,
  ScheduledRunRetry,
  ScheduledTaskRecord,
  ScheduledTaskRunRecord,
  StreamEvent,
} from "@veloom/shared";
import { applyStreamEventToBlocks, extractLegacySummaryFromBlocks } from "@veloom/shared/Timeline.js";
import { latestCronSlot } from "./Cron.js";
import type { VeloomDatabase } from "./Database.js";
import {
  lacksNativeAuthorization,
  nativeAuthorizationMessage,
  scheduleBlockReason,
} from "./TaskPermissions.js";
import { veloomLogger } from "./VeloomLogger.js";

export interface ScheduledRunContext {
  task: ScheduledTaskRecord;
  project: ProjectRecord;
  run: ScheduledTaskRunRecord;
  signal: AbortSignal;
  onIncompleteData?: (reason: string) => void;
  currentOutput?: () => string;
  emit: (event: StreamEvent) => void;
}

interface SchedulerDeps {
  db: VeloomDatabase;
  execute: (context: ScheduledRunContext) => Promise<void>;
  onRunUpdated: (taskId: string, run: ScheduledTaskRunRecord) => void;
  now?: () => Date;
  maxConcurrent?: number;
}

const DEFAULT_MAX_CONCURRENT_SCHEDULED_TASKS = 2;

export class TaskScheduler {
  private timer: NodeJS.Timeout | null = null;
  private readonly running = new Map<string, { controller: AbortController; completion: Promise<void> }>();
  private activeSlots = 0;
  private readonly slotQueue: Array<() => void> = [];
  private readonly maxConcurrent: number;

  constructor(private readonly deps: SchedulerDeps) {
    this.maxConcurrent = Math.max(1, deps.maxConcurrent ?? DEFAULT_MAX_CONCURRENT_SCHEDULED_TASKS);
  }

  private acquireSlot(signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return Promise.resolve(false);
    if (this.activeSlots < this.maxConcurrent) {
      this.activeSlots += 1;
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve) => {
      const grant = () => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) {
          this.releaseSlot();
          resolve(false);
          return;
        }
        resolve(true);
      };
      const onAbort = () => {
        const idx = this.slotQueue.indexOf(grant);
        if (idx >= 0) this.slotQueue.splice(idx, 1);
        resolve(false);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.slotQueue.push(grant);
    });
  }

  private releaseSlot(): void {
    const next = this.slotQueue.shift();
    if (next) {
      next();
    } else {
      this.activeSlots = Math.max(0, this.activeSlots - 1);
    }
  }

  start(): void {
    if (this.timer) return;
    this.deps.db.recoverInterruptedTaskRuns();
    for (const task of this.deps.db.listAllEnabledScheduledTasks()) {
      if (scheduleBlockReason(task) || lacksNativeAuthorization(task))
        this.deps.db.toggleScheduledTask(task.id, false);
    }
    this.timer = setInterval(() => this.tick(), 30_000);
    this.tick();
  }

  async stop(): Promise<void> {
    clearInterval(this.timer ?? undefined);
    this.timer = null;
    await Promise.all([...this.running.keys()].map((id) => this.cancel(id)));
  }

  isRunning(taskId: string): boolean {
    return this.running.has(taskId);
  }

  async cancel(taskId: string): Promise<void> {
    const running = this.running.get(taskId);
    if (!running) return;
    running.controller.abort(new Error("已停止定时任务"));
    await running.completion;
  }

  tick(now = this.deps.now?.() ?? new Date()): void {
    const byCron = new Map<string, string | null>();
    for (const task of this.deps.db.listAllEnabledScheduledTasks()) {
      if (scheduleBlockReason(task) || this.isRunning(task.id)) continue;
      try {
        let slot = byCron.get(task.cron);
        if (slot === undefined) {
          slot = latestCronSlot(task.cron, now);
          byCron.set(task.cron, slot);
        }
        if (slot && slot > task.scheduleSince && (!task.lastScheduledAt || slot > task.lastScheduledAt)) {
          this.runTask(task.id, slot);
        }
      } catch (error) {
        veloomLogger.error("scheduler", "定时任务调度跳过异常任务", { taskId: task.id, error });
      }
    }
  }

  runTask(
    taskId: string,
    scheduledAt: string | null = null,
    retry?: ScheduledRunRetry
  ): { ok: boolean; runId?: string; error?: string } {
    if (this.isRunning(taskId)) return { ok: false, error: "该定时任务正在运行中" };
    const task = this.deps.db.getScheduledTask(taskId);
    const project = task && this.deps.db.getProject(task.projectId);
    if (!task || !project) return { ok: false, error: "未找到定时任务或关联项目" };

    const reason = scheduleBlockReason(task);
    if (reason) return { ok: false, error: reason };
    if (lacksNativeAuthorization(task)) return { ok: false, error: nativeAuthorizationMessage };
    const run = this.deps.db.createTaskRun(task, scheduledAt, null, retry);
    if (!run && retry) return { ok: false, error: "请从使用同一参数对照表且尚未完成的记录继续本期任务" };
    if (!run) return { ok: false, error: "该次计划已经登记或任务正在执行" };
    const controller = new AbortController();
    const completion = Promise.resolve()
      .then(async () => {
        const acquired = await this.acquireSlot(controller.signal);
        if (!acquired) {
          const finished = this.deps.db.finishTaskRun(run.id, task.id, {
            status: "cancelled",
            summary: "已停止定时任务",
            output: "",
            blocks: [],
          });
          if (finished) this.deps.onRunUpdated(taskId, finished);
          return;
        }
        try {
          await this.execute(task, project, run, controller.signal);
        } finally {
          this.releaseSlot();
        }
      })
      .catch((error) => {
        veloomLogger.error("scheduler", "定时任务记录失败", { error });
      })
      .finally(() => this.running.delete(task.id));
    this.running.set(taskId, { controller, completion });
    this.deps.onRunUpdated(taskId, run);
    return { ok: true, runId: run.id };
  }

  private async execute(
    task: ScheduledTaskRecord,
    project: ProjectRecord,
    run: ScheduledTaskRunRecord,
    signal: AbortSignal
  ): Promise<void> {
    let blocks: Parameters<typeof extractLegacySummaryFromBlocks>[0] = [];
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(5 * 60_000)]);
    const incomplete = new Set<string>();
    let status: Exclude<ScheduledTaskRunRecord["status"], "running"> = "succeeded";
    let error: string | undefined;
    try {
      deadline.throwIfAborted();
      const current = this.deps.db.getScheduledTask(task.id);
      if (!current || current.retiredReason) throw new Error(current?.retiredReason ?? "定时任务不存在");
      await this.deps.execute({
        task: run.replication
          ? { ...current, prompt: run.replication.prompt, cron: run.replication.cron }
          : current,
        project,
        run,
        signal: deadline,
        currentOutput: () => extractLegacySummaryFromBlocks(blocks).content,
        onIncompleteData: (reason) => {
          incomplete.add(reason);
        },
        emit: (event) => {
          blocks = applyStreamEventToBlocks(blocks, event);
        },
      });
      deadline.throwIfAborted();
    } catch (reason) {
      if (signal.aborted) status = "cancelled";
      else {
        status = "failed";
        error = reason instanceof Error ? reason.message : String(reason);
      }
    }
    if (status === "succeeded" && incomplete.size) {
      status = "partial";
      if (run.replication) {
        run.replication.question = [...incomplete].join("\n");
        this.deps.db.checkpointScheduledReplication(run);
      }
    }
    const text = extractLegacySummaryFromBlocks(blocks).content;
    const output = text || (status === "succeeded" ? "（定时任务已完成，无文本输出）" : "");
    const summary =
      status === "cancelled"
        ? "已停止定时任务"
        : status === "partial"
          ? "资料不完整 · " + [...incomplete].join("；")
          : error
            ? `执行失败：${error.slice(0, 100)}`
            : output.replace(/\s+/g, " ").trim().slice(0, 140);
    const finished = this.deps.db.finishTaskRun(run.id, task.id, {
      status,
      summary,
      output,
      blocks,
      error,
    });
    if (finished) this.deps.onRunUpdated(task.id, finished);
  }
}
