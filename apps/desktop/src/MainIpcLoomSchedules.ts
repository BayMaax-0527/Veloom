import { realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { dialog, ipcMain, shell } from "electron";
import {
  DEFAULT_LOOM_DIR,
  deleteLoomNote,
  ensureLoomInitialized,
  readLoomFile,
  readLoomOverview,
  rebuildLoomIndex,
  resolveLoomDir,
  sanitizeSlug,
  scanLoomTodos,
  searchLoomNotes,
  updateLoomNoteMetadata,
  upsertLoomNote,
  writeLoomFile,
} from "../../../packages/context-loom/src/Loom.js";
import { resolveProjectPath } from "../../../packages/shared/src/ProjectFiles.js";
import {
  GLOBAL_LOOM_ID,
  type LoomNoteMetadataUpdate,
  type LoomNoteWriteInput,
  type ScheduledTaskInput,
  type ScheduledTaskRecord,
} from "../../../packages/shared/src/Types.js";
import { nextCronSlot, validateCronExpression } from "./Cron.js";
import { buildSenseComputeForProvider } from "./AcpSenseCompute.js";
import { registerLoom2Ipc } from "./LoomIpc.js";
import { buildLoomRunnerForProvider } from "./MainPromptBuilder.js";
import {
  closeAllLiveSessions,
  electronFetch,
  getLoomPluginState,
  type MainRuntime,
  markAppWritten,
  notifyLoom2Progress,
  notifyLoom2Updated,
  syncNewDraftsFromDisk,
} from "./MainRuntime.js";
import { discardCollectionCheckpoint } from "./MainScheduledRuns.js";
import { refreshTrayMenu } from "./MainWindow.js";
import { approvedExternalPath } from "./ScheduledContext.js";
import { isBackgroundPausedByBudget } from "./SecurityRules.js";
import { computeBudgetStatus } from "./SettingsSystemIpc.js";
import { lacksNativeAuthorization, nativeAuthorizationMessage, taskPermissions } from "./TaskPermissions.js";

export function registerLoomSchedulesIpc(rt: MainRuntime): void {
  ipcMain.handle("veloom:schedules:list", (_e, projectId: string) => rt.db.listScheduledTasks(projectId));

  ipcMain.handle("veloom:schedules:upsert", async (_e, input: ScheduledTaskInput) => {
    const check = validateCronExpression(input.cron);
    if (!check.valid) throw new Error(check.error || "Cron 表达式无效");
    const project = rt.db.getProject(input.projectId);
    if (!project) throw new Error("项目不存在");
    const existing = input.id ? rt.db.getScheduledTask(input.id) : null;
    if (input.id && (!existing || existing.projectId !== project.id)) throw new Error("定时任务不存在于当前项目");
    if (existing && rt.scheduler.isRunning(existing.id)) throw new Error("请等任务结束后再修改配置");
    const permissions = taskPermissions(input.permissions);
    if (input.enabled && lacksNativeAuthorization({ providerId: input.providerId, permissions })) {
      throw new Error(nativeAuthorizationMessage);
    }
    const dingtalk = input.dingtalk ?? existing?.dingtalk ?? undefined;
    const loomCycleMode = input.loomCycleMode !== undefined ? input.loomCycleMode : existing?.loom?.cycleMode ?? null;
    const loomId = input.loomId !== undefined ? input.loomId : existing?.loom?.id;
    let loom: ScheduledTaskRecord["loom"] = null;
    if (loomCycleMode === "fast" || loomCycleMode === "slow") {
      loom = { id: GLOBAL_LOOM_ID, dir: join(rt.dataDir, "looms", GLOBAL_LOOM_ID), cycleMode: loomCycleMode };
    } else if (loomId) {
      const state = await getLoomPluginState(rt, loomId);
      if (!state.enabled) throw new Error("请先启用脉络插件");
      const unchanged = existing?.loom?.id === loomId && input.loomId === undefined;
      if (unchanged && existing.loom?.dir !== state.dir) throw new Error("脉络目录已变更，请重新选择授权目标");
      await ensureLoomInitialized(state.dir);
      loom = { id: loomId, dir: state.dir };
    }
    if (dingtalk) {
      throw new Error("旧版独立连接器定时采集已升级至统一「脉络」信息源协议：请删除旧任务，并在「脉络 → 配置 → 信息来源」中启用插件，由脉络快循环自动增量巡检。");
    }
    if (permissions.loomWrites && !loom) throw new Error("请先选择要写入的脉络");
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
    const saved = rt.db.upsertScheduledTask({ ...input, permissions, dingtalk }, loom);
    refreshTrayMenu(rt);
    return saved;
  });

  ipcMain.handle("veloom:schedules:toggle", async (_e, taskId: string, enabled: boolean) => {
    const task = rt.db.getScheduledTask(taskId);
    if (enabled && task?.dingtalk) {
      throw new Error("旧版独立连接器定时采集已升级至统一「脉络」信息源协议：请删除旧任务，并在「脉络 → 配置 → 信息来源」中启用插件。");
    }
    if (enabled && task && lacksNativeAuthorization(task)) throw new Error(nativeAuthorizationMessage);
    const updated = rt.db.toggleScheduledTask(taskId, enabled);
    if (!enabled) await rt.scheduler.cancel(taskId);
    refreshTrayMenu(rt);
    return rt.db.getScheduledTask(taskId) ?? updated;
  });

  ipcMain.handle("veloom:schedules:delete", async (_e, taskId: string) => {
    const task = rt.db.toggleScheduledTask(taskId, false);
    await rt.scheduler.cancel(taskId);
    rt.db.deleteScheduledTask(taskId);
    if (task.dingtalk) await discardCollectionCheckpoint(rt, taskId);
    refreshTrayMenu(rt);
    return { ok: true };
  });

  ipcMain.handle("veloom:schedules:runNow", (_e, taskId: string) => rt.scheduler.runTask(taskId));
  ipcMain.handle("veloom:schedules:cancelRun", async (_e, taskId: string) => {
    await rt.scheduler.cancel(taskId);
    return { ok: true };
  });
  ipcMain.handle("veloom:schedules:previewCron", (_e, expression: string) => {
    const check = validateCronExpression(expression);
    return {
      valid: check.valid,
      error: check.error,
      nextRunAt: check.valid ? nextCronSlot(expression) : null,
    };
  });

  ipcMain.handle("veloom:schedules:listRuns", (_e, taskId: string) => rt.db.listTaskRuns(taskId));

  ipcMain.handle("veloom:schedules:listProjectRuns", (_e, projectId: string) =>
    rt.db.listProjectTaskRuns(projectId)
  );

  ipcMain.handle("veloom:loom:listProfiles", () => rt.configStore.getLoomRegistry(DEFAULT_LOOM_DIR));

  ipcMain.handle(
    "veloom:loom:createProfile",
    async (_e, input: { name: string; description?: string; dir?: string }) => {
      const slug = sanitizeSlug(input.name);
      const baseRoot = resolveLoomDir(DEFAULT_LOOM_DIR);
      let targetDir: string;
      if (input.dir?.trim()) {
        const candidate = resolve(resolveLoomDir(input.dir));
        const realCandidate = await realpath(candidate).catch(() => candidate);
        const relToDefault = relative(resolve(baseRoot), candidate);
        const insideDefault =
          relToDefault === "" || (!isAbsolute(relToDefault) && relToDefault !== ".." && !relToDefault.startsWith(`..${sep}`));
        const registryBefore = await rt.configStore.getLoomRegistry(DEFAULT_LOOM_DIR);
        const alreadyRegistered = registryBefore.looms.some((l) => resolve(resolveLoomDir(l.dir)) === candidate);
        if (!insideDefault && !alreadyRegistered && !rt.selectedLoomDirs.has(candidate) && !rt.selectedLoomDirs.has(realCandidate)) {
          throw new Error("请通过目录选择框指定新脉络的本地存储路径");
        }
        targetDir = realCandidate;
      } else {
        targetDir = join(baseRoot, "looms", `${slug}-${Date.now().toString(36).slice(-4)}`);
      }
      const { profile, registry } = await rt.configStore.createLoomProfile({
        name: input.name,
        description: input.description,
        dir: targetDir,
      });
      await ensureLoomInitialized(targetDir);
      await closeAllLiveSessions(rt);
      const overview = await readLoomOverview(targetDir);
      return {
        profile,
        registry,
        overview: { ...overview, loomId: profile.id, loomName: profile.name },
      };
    }
  );

  ipcMain.handle(
    "veloom:loom:renameProfile",
    async (_e, loomId: string, name: string, description?: string) => {
      return rt.configStore.updateLoomProfile(loomId, { name, description });
    }
  );

  ipcMain.handle("veloom:loom:selectActiveProfile", async (_e, loomId: string) => {
    const registry = await rt.configStore.selectActiveLoom(loomId);
    const target = await getLoomPluginState(rt, loomId);
    await ensureLoomInitialized(target.dir);
    await closeAllLiveSessions(rt);
    const overview = await readLoomOverview(target.dir);
    return {
      registry,
      overview: { ...overview, loomId: target.loomId ?? undefined, loomName: target.loomName },
    };
  });

  ipcMain.handle("veloom:loom:removeProfile", async (_e, loomId: string) => {
    const registry = await rt.configStore.removeLoomProfile(loomId);
    await closeAllLiveSessions(rt);
    return registry;
  });

  ipcMain.handle("veloom:loom:getOverview", async (_e, loomId?: string) => {
    const loom = await getLoomPluginState(rt, loomId);
    const overview = await readLoomOverview(loom.dir);
    return { ...overview, loomId: loom.loomId ?? undefined, loomName: loom.loomName };
  });

  ipcMain.handle("veloom:loom:init", async (_e, loomId?: string) => {
    const loom = await getLoomPluginState(rt, loomId);
    await ensureLoomInitialized(loom.dir);
    const overview = await readLoomOverview(loom.dir);
    return { ...overview, loomId: loom.loomId ?? undefined, loomName: loom.loomName };
  });

  ipcMain.handle("veloom:loom:pickDir", async (_e, loomId?: string) => {
    const result = await dialog.showOpenDialog({
      title: "选择「脉络」本地存储目录",
      properties: ["openDirectory", "createDirectory"],
    });
    if (result.canceled || result.filePaths.length === 0) return { ok: false };
    const chosenDir = result.filePaths[0];
    const target = await getLoomPluginState(rt, loomId);
    let registry;
    if (target.loomId) {
      registry = await rt.configStore.updateLoomProfile(target.loomId, { dir: chosenDir });
    } else {
      await rt.configStore.updatePluginSetting("veloom.context-loom", "loomDir", chosenDir);
      registry = await rt.configStore.getLoomRegistry(DEFAULT_LOOM_DIR);
    }
    await ensureLoomInitialized(chosenDir);
    await closeAllLiveSessions(rt);
    const overview = await readLoomOverview(chosenDir);
    return {
      ok: true,
      dir: chosenDir,
      registry,
      overview: { ...overview, loomId: target.loomId ?? undefined, loomName: target.loomName },
    };
  });

  ipcMain.handle("veloom:loom:pickNewLoomDir", async () => {
    const result = await dialog.showOpenDialog({
      title: "为新脉络选择本地文件夹",
      properties: ["openDirectory", "createDirectory"],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    const chosen = result.filePaths[0];
    rt.selectedLoomDirs.add(resolve(chosen));
    const realChosen = await realpath(chosen).catch(() => resolve(chosen));
    rt.selectedLoomDirs.add(realChosen);
    return realChosen;
  });

  ipcMain.handle("veloom:loom:openInFinder", async (_e, loomId?: string) => {
    const loom = await getLoomPluginState(rt, loomId);
    await ensureLoomInitialized(loom.dir);
    await shell.openPath(loom.dir);
    return { ok: true };
  });

  ipcMain.handle("veloom:loom:readFile", async (_e, relativePath: string, loomId?: string) => {
    const loom = await getLoomPluginState(rt, loomId);
    return readLoomFile(loom.dir, relativePath);
  });

  ipcMain.handle(
    "veloom:loom:saveFile",
    async (_e, relativePath: string, content: string, loomId: string | undefined, expectedRevision: string) => {
      const loom = await getLoomPluginState(rt, loomId);
      const revision = await writeLoomFile(loom.dir, relativePath, content, expectedRevision);
      const overview = await readLoomOverview(loom.dir);
      return { ...overview, revision, loomId: loom.loomId ?? undefined, loomName: loom.loomName };
    }
  );

  ipcMain.handle("veloom:loom:updateNoteMetadata", async (_e, input: LoomNoteMetadataUpdate, loomId?: string) => {
    const loom = await getLoomPluginState(rt, loomId);
    const file = await updateLoomNoteMetadata(loom.dir, input);
    const overview = await readLoomOverview(loom.dir);
    return { file, overview: { ...overview, loomId: loom.loomId ?? undefined, loomName: loom.loomName } };
  });

  ipcMain.handle("veloom:loom:upsertNote", async (_e, input: LoomNoteWriteInput, loomId?: string) => {
    const loom = await getLoomPluginState(rt, loomId);
    const note = await upsertLoomNote(loom.dir, input);
    const overview = await readLoomOverview(loom.dir);
    return {
      note,
      overview: { ...overview, loomId: loom.loomId ?? undefined, loomName: loom.loomName },
    };
  });

  ipcMain.handle("veloom:loom:deleteNote", async (_e, slug: string, loomId?: string) => {
    const loom = await getLoomPluginState(rt, loomId);
    await deleteLoomNote(loom.dir, slug, (filePath) => shell.trashItem(filePath));
    const overview = await readLoomOverview(loom.dir);
    return { ...overview, loomId: loom.loomId ?? undefined, loomName: loom.loomName };
  });

  ipcMain.handle("veloom:loom:search", async (_e, query: string, loomId?: string) => {
    const loom = await getLoomPluginState(rt, loomId);
    return searchLoomNotes(loom.dir, query);
  });

  ipcMain.handle("veloom:loom:rebuildIndex", async (_e, loomId?: string) => {
    const loom = await getLoomPluginState(rt, loomId);
    await rebuildLoomIndex(loom.dir);
    const overview = await readLoomOverview(loom.dir);
    return { ...overview, loomId: loom.loomId ?? undefined, loomName: loom.loomName };
  });

  ipcMain.handle("veloom:loom:scanTodos", async (_e, loomId?: string) => {
    const loom = await getLoomPluginState(rt, loomId);
    return scanLoomTodos(loom.dir);
  });

  registerLoom2Ipc({
    ipcMain,
    dataDir: rt.dataDir,
    draftsDir: rt.draftsDir,
    selectedLoomDirs: rt.selectedLoomDirs,
    interruptInboxCycle: () => rt.quickInboxDistiller.interruptActiveCycle(),
    getDb: () => rt.db,
    configStore: rt.configStore,
    fetchImpl: electronFetch,
    onWorkspaceFileWritten: (filePath) => markAppWritten(rt, filePath),
    onDraftsChanged: () => syncNewDraftsFromDisk(rt),
    onLoomUpdated: (projectId, reason) => notifyLoom2Updated(rt, projectId, reason),
    onLoomProgress: (progress) => notifyLoom2Progress(rt, progress),
    isBackgroundPaused: () => isBackgroundPausedByBudget(computeBudgetStatus(rt)),
    buildRunner: ({ providerId, project, modelId, signal }) =>
      buildLoomRunnerForProvider(rt, { providerId, project, modelId, signal, usageSource: "loom_manual" }),
    buildSenseCompute: ({ providerId, project, modelId }) =>
      buildSenseComputeForProvider(rt, { providerId, projectRoot: project.path, modelId }),
  });
}
