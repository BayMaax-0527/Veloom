import { applyStreamEventToBlocks, extractLegacySummaryFromBlocks } from "../../../packages/shared/src/Timeline.js";
import type { ProjectRecord, ScheduledTaskRecord, ScheduledTaskRunRecord, StreamEvent } from "../../../packages/shared/src/Types.js";
import { lacksNativeAuthorization, nativeAuthorizationMessage } from "./TaskPermissions.js";
import { latestCronSlot } from "./Cron.js";
import type { VeloomDatabase } from "./Database.js";

export interface ScheduledRunContext {
  task: ScheduledTaskRecord;
  project: ProjectRecord;
  run: ScheduledTaskRunRecord;
  window: { from: string; until: string } | null;
  signal: AbortSignal;
  emit: (event: StreamEvent) => void;
}

interface SchedulerDeps {
  db: VeloomDatabase;
  execute: (context: ScheduledRunContext) => Promise<void>;
  onRunUpdated: (taskId: string, run: ScheduledTaskRunRecord) => void;
  now?: () => Date;
}

const DAY = 86_400_000;

function collectionWindow(task: ScheduledTaskRecord, now: Date): ScheduledRunContext["window"] {
  if (!task.dingtalk) return null;
  const currentSecond = Math.floor(now.getTime() / 1000) * 1000;
  const from = task.collectionCursor ?? new Date(Math.floor(Date.parse(task.scheduleSince) / 1000) * 1000 - DAY).toISOString();
  // Work through a long gap without losing the unread interval on a partial or failed collection.
  const until = task.collectionPendingUntil ?? new Date(Math.min(Date.parse(from) + 7 * DAY, currentSecond)).toISOString();
  return until > from ? { from, until } : null;
}

export class TaskScheduler {
  private timer: NodeJS.Timeout | null = null;
  private readonly running = new Map<string, { controller: AbortController; completion: Promise<void> }>();

  constructor(private readonly deps: SchedulerDeps) {}

  start(): void {
    if (this.timer) return;
    this.deps.db.recoverInterruptedTaskRuns();
    for (const task of this.deps.db.listAllEnabledScheduledTasks()) {
      if (lacksNativeAuthorization(task)) this.deps.db.toggleScheduledTask(task.id, false);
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
    for (const task of this.deps.db.listAllEnabledScheduledTasks()) {
      if (this.isRunning(task.id)) continue;
      try {
        const slot = latestCronSlot(task.cron, now);
        if (slot && slot > task.scheduleSince && (!task.lastScheduledAt || slot > task.lastScheduledAt)) {
          this.runTask(task.id, slot, now);
        }
      } catch (error) {
        console.error("定时任务调度跳过异常任务", task.id, error);
      }
    }
  }

  runTask(taskId: string, scheduledAt: string | null = null, now = this.deps.now?.() ?? new Date()): { ok: boolean; runId?: string; error?: string } {
    if (this.isRunning(taskId)) return { ok: false, error: "该定时任务正在运行中" };
    const task = this.deps.db.getScheduledTask(taskId);
    const project = task && this.deps.db.getProject(task.projectId);
    if (!task || !project) return { ok: false, error: "未找到定时任务或关联项目" };

    if (lacksNativeAuthorization(task)) return { ok: false, error: nativeAuthorizationMessage };
    const window = collectionWindow(task, now);
    const run = this.deps.db.createTaskRun(task, scheduledAt, window?.until ?? null);
    if (!run) return { ok: false, error: "该次计划已经登记或任务正在执行" };
    const controller = new AbortController();
    const completion = Promise.resolve().then(() => this.execute(task, project, run, window, controller.signal))
      .catch((error) => console.error("定时任务记录失败", error))
      .finally(() => this.running.delete(task.id));
    this.running.set(taskId, { controller, completion });
    this.deps.onRunUpdated(taskId, run);
    return { ok: true, runId: run.id };
  }

  private async execute(task: ScheduledTaskRecord, project: ProjectRecord, run: ScheduledTaskRunRecord,
      window: ScheduledRunContext["window"], signal: AbortSignal): Promise<void> {
    let blocks: Parameters<typeof extractLegacySummaryFromBlocks>[0] = [];
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(5 * 60_000)]);
    let status: "succeeded" | "failed" = "succeeded";
    let error: string | undefined;
    try {
      deadline.throwIfAborted();
      await this.deps.execute({
        task, project, run, window, signal: deadline,
        emit: (event) => { blocks = applyStreamEventToBlocks(blocks, event); },
      });
      deadline.throwIfAborted();
    } catch (reason) {
      status = "failed";
      error = reason instanceof Error ? reason.message : String(reason);
    }
    const text = extractLegacySummaryFromBlocks(blocks).content;
    const output = text || (status === "succeeded" ? "（定时任务已完成，无文本输出）" : "");
    const summary = error ? `执行失败：${error.slice(0, 100)}` : output.replace(/\s+/g, " ").trim().slice(0, 140);
    const finished = this.deps.db.finishTaskRun(run.id, task.id, {
      status, summary, output, blocks, error,
      collectionCursor: status === "succeeded" ? window?.until : undefined,
    });
    if (finished) this.deps.onRunUpdated(task.id, finished);
  }
}
