import { extractApiProfileId, isApiProviderId } from "@veloom/acp-gateway";
import type { ScheduledRunRetry, ScheduledTaskInput } from "@veloom/shared";
import { resolveProjectPath } from "@veloom/shared/ProjectFiles.js";
import { z } from "zod";
import { registerCoreLoomIpc } from "./CoreLoomIpc.js";
import { nextCronSlot, validateCronExpression } from "./Cron.js";
import { detectDesktopAcpProviders } from "./MainIpcCliAgents.js";
import type { MainRuntime } from "./MainRuntime.js";
import { discardCollectionCheckpoint } from "./MainScheduledRuns.js";
import { refreshTrayMenu } from "./MainWindow.js";
import { assertApiProfileCredentialsAvailable } from "./PluginRuntimePrerequisites.js";
import { approvedExternalPath, scheduledCalendarFeeds } from "./ScheduledContext.js";
import { createScopedIpcRegistrar } from "./SecureIpc.js";
import {
  lacksNativeAuthorization,
  nativeAuthorizationMessage,
  scheduleBlockReason,
  taskPermissions,
} from "./TaskPermissions.js";

async function assertScheduledProviderReady(
  rt: MainRuntime,
  providerId: string,
  modelId?: string | null
): Promise<void> {
  if (isApiProviderId(providerId)) {
    if (!rt.configStore || typeof rt.configStore.listApiProfiles !== "function") return;
    const profileId = extractApiProfileId(providerId);
    const profiles = await rt.configStore.listApiProfiles();
    const matched = profiles.find((p) => p.id === profileId);
    const effectiveModel =
      (typeof modelId === "string" && modelId.trim()) ||
      matched?.defaultModel ||
      (Array.isArray(matched?.models) ? matched.models[0] : "");
    if (!matched || !matched.enabled || !effectiveModel) {
      throw new Error(`所选模型引擎（${providerId}）尚未就绪，请先在设置中配置并启用`);
    }
    assertApiProfileCredentialsAvailable(matched, "schedule");
    return;
  }
  if (!rt.cliAgentInstaller || typeof rt.cliAgentInstaller.loadCachedDynamicRecipes !== "function") return;
  const acpProviders = await detectDesktopAcpProviders(rt, {
    onlyInstalledOrAdded: true,
    includeAuthStatus: true,
  });
  const matched = acpProviders.find((p) => p.id === providerId);
  if (!matched || !matched.ready) {
    throw new Error(`所选执行引擎（${providerId}）未就绪，请先完成安装或登录后再启用定时任务`);
  }
}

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
    if (input.enabled) {
      await assertScheduledProviderReady(rt, input.providerId, input.modelId);
    }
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
      if (enabled && task) await assertScheduledProviderReady(rt, task.providerId, task.modelId);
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
