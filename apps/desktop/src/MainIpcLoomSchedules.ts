import type { ScheduledRunRetry, ScheduledTaskInput } from "@veloom/shared";
import { resolveProjectPath } from "@veloom/shared/ProjectFiles.js";
import { z } from "zod";
import { registerCoreLoomIpc } from "./CoreLoomIpc.js";
import { nextCronSlot, validateCronExpression } from "./Cron.js";
import type { MainRuntime } from "./MainRuntime.js";
import { discardCollectionCheckpoint } from "./MainScheduledRuns.js";
import { refreshTrayMenu } from "./MainWindow.js";
import { approvedExternalPath, scheduledCalendarFeeds } from "./ScheduledContext.js";
import { createScopedIpcRegistrar } from "./SecureIpc.js";
import {
  lacksNativeAuthorization,
  nativeAuthorizationMessage,
  scheduleBlockReason,
  taskPermissions,
} from "./TaskPermissions.js";

export function registerLoomSchedulesIpc(rt: MainRuntime): void {
  const handle = createScopedIpcRegistrar(rt, "main-only");
  const singleStringArg = z.tuple([z.string().min(1)]);

  handle("veloom:schedules:list", (_e, projectId: string) => rt.db.listScheduledTasks(projectId), {
    argsSchema: singleStringArg,
  });

  handle("veloom:schedules:upsert", async (_e, input: ScheduledTaskInput) => {
    const check = validateCronExpression(input.cron);
    if (!check.valid) throw new Error(check.error || "Cron 表达式无效");
    const project = rt.db.getProject(input.projectId);
    if (!project) throw new Error("项目不存在");
    const existing = input.id ? rt.db.getScheduledTask(input.id) : null;
    if (input.id && (!existing || existing.projectId !== project.id))
      throw new Error("定时任务不存在于当前项目");
    if (existing && rt.scheduler.isRunning(existing.id)) throw new Error("请等任务结束后再修改配置");
    const reason = existing?.retiredReason ?? scheduleBlockReason(input);
    if (reason) throw new Error(reason);
    const permissions = taskPermissions(input.permissions);
    if (input.enabled && lacksNativeAuthorization({ providerId: input.providerId, permissions })) {
      throw new Error(nativeAuthorizationMessage);
    }
    const added = permissions.calendarSources?.filter(
      (source) => !existing?.permissions.calendarSources?.includes(source)
    );
    if (added?.length && (await scheduledCalendarFeeds(rt, project.id, added)).size !== added.length) {
      throw new Error("日历不可用，请在「Loomi → 视野」确认工作日历详情授权后重新选择");
    }
    for (const path of [input.mindmapPath, ...(input.docPaths ?? [])]) {
      if (path) await resolveProjectPath(project.path, path);
    }
    for (const path of input.externalPaths ?? []) {
      if (!rt.selectedExternalPaths.has(path) && !existing?.externalPaths.includes(path)) {
        throw new Error("请通过系统文件选择器授权项目外参考路径");
      }
      await approvedExternalPath(path);
    }
    if (existing && rt.scheduler.isRunning(existing.id)) throw new Error("请等任务结束后再修改配置");
    const saved = rt.db.upsertScheduledTask({ ...input, permissions });
    refreshTrayMenu(rt);
    return saved;
  });

  handle(
    "veloom:schedules:toggle",
    async (_e, taskId: string, enabled: boolean) => {
      const task = rt.db.getScheduledTask(taskId);
      if (enabled && task?.retiredReason) throw new Error(task.retiredReason);
      if (enabled && task && lacksNativeAuthorization(task)) throw new Error(nativeAuthorizationMessage);
      const updated = rt.db.toggleScheduledTask(taskId, enabled);
      if (!enabled) await rt.scheduler.cancel(taskId);
      refreshTrayMenu(rt);
      return rt.db.getScheduledTask(taskId) ?? updated;
    },
    { argsSchema: z.tuple([z.string().min(1), z.boolean()]) }
  );

  handle(
    "veloom:schedules:delete",
    async (_e, taskId: string) => {
      const task = rt.db.toggleScheduledTask(taskId, false);
      await rt.scheduler.cancel(taskId);
      rt.db.deleteScheduledTask(taskId);
      if (task.dingtalk) await discardCollectionCheckpoint(rt, taskId);
      refreshTrayMenu(rt);
      return { ok: true };
    },
    { argsSchema: singleStringArg }
  );

  handle(
    "veloom:schedules:runNow",
    async (_e, taskId: string, retry?: ScheduledRunRetry) => {
      for (const path of retry?.paths ?? []) {
        if (!rt.selectedExternalPaths.has(path)) throw new Error("请通过系统文件选择器授权本期补充材料");
        await approvedExternalPath(path);
      }
      return rt.scheduler.runTask(taskId, null, retry);
    },
    {
      argsSchema: z.tuple([
        z.string().min(1),
        z
          .object({
            runId: z.string().min(1),
            answer: z.string().max(100_000).optional(),
            paths: z.array(z.string().max(4096)).max(200).optional(),
          })
          .optional(),
      ]),
    }
  );
  handle(
    "veloom:schedules:cancelRun",
    async (_e, taskId: string) => {
      await rt.scheduler.cancel(taskId);
      return { ok: true };
    },
    { argsSchema: singleStringArg }
  );
  handle(
    "veloom:schedules:previewCron",
    (_e, expression: string) => {
      const check = validateCronExpression(expression);
      return {
        valid: check.valid,
        error: check.error,
        nextRunAt: check.valid ? nextCronSlot(expression) : null,
      };
    },
    { argsSchema: z.tuple([z.string()]) }
  );

  handle("veloom:schedules:listRuns", (_e, taskId: string) => rt.db.listTaskRuns(taskId), {
    argsSchema: singleStringArg,
  });

  handle(
    "veloom:schedules:listProjectRuns",
    (_e, projectId: string) => rt.db.listProjectTaskRuns(projectId),
    { argsSchema: singleStringArg }
  );

  registerCoreLoomIpc(rt);
}
