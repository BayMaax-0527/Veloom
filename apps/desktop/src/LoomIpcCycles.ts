import { mkdirSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { DEFAULT_LOOM_DIR, resolveLoomDir } from "../../../packages/context-loom/src/Loom.js";
import {
  buildAvailableDispatchChannels,
  listOptedInWorkspaceSources,
  LoomKernel,
  migrateLegacyLoomDir,
  runCoalaFastCycle,
  runCoalaSlowGardener,
  withSpaceSerialLock,
} from "../../../packages/context-loom/src/Index.js";
import {
  GLOBAL_LOOM_ID,
  type LoomActionDeliverableExportInput,
} from "../../../packages/shared/src/Types.js";
import { createDirectApiSenseCompute } from "./AgenticReadOnlySensor.js";
import type { VeloomDatabase } from "./Database.js";
import {
  buildNativeMailDispatchChannels,
  exportActionDeliverableToProject,
} from "./LoomDeliverableOps.js";
import { collectOptedInExternalSources } from "./LoomExternalSense.js";
import type { RegisterLoom2IpcDeps } from "./LoomIpc.js";
import {
  ackPendingQuickInboxDeltas,
  listPendingQuickInboxDeltas,
  loadQuickInboxEvidenceImages,
} from "./QuickInbox.js";

function withKernel<T>(dataDir: string, fn: (kernel: LoomKernel) => T): T {
  const kernel = new LoomKernel({ dataRoot: dataDir, projectId: GLOBAL_LOOM_ID });
  try {
    return fn(kernel);
  } finally {
    kernel.close();
  }
}

async function withKernelAsync<T>(dataDir: string, fn: (kernel: LoomKernel) => Promise<T>): Promise<T> {
  const kernel = new LoomKernel({ dataRoot: dataDir, projectId: GLOBAL_LOOM_ID });
  try {
    return await fn(kernel);
  } finally {
    kernel.close();
  }
}

function resolveWorkspace(db: VeloomDatabase, workspaceProjectId?: string | null) {
  if (workspaceProjectId) {
    const exact = db.getProject(workspaceProjectId);
    if (exact) return exact;
  }
  return db.listProjects()[0] ?? null;
}

/**
 * Registers Loom cycle orchestration, deliverable export, and manual Todo
 * lifecycle IPC endpoints.
 */
export function registerLoom2CycleAndTodoIpc(deps: RegisterLoom2IpcDeps): void {
  const {
    ipcMain,
    dataDir,
    getDb,
    configStore,
    fetchImpl,
    onWorkspaceFileWritten,
    onLoomUpdated,
    onLoomProgress,
    buildRunner,
    buildSenseCompute,
  } = deps;

  ipcMain.handle("veloom:loom2:runFastCycleNow", async (_e, projectId?: string) => {
    const db = getDb();
    const activeWorkspace = resolveWorkspace(db, projectId);
    const personalFallbackDir = join(dataDir, "personal-workspace");
    mkdirSync(personalFallbackDir, { recursive: true });
    const runnerProject = activeWorkspace ?? { id: GLOBAL_LOOM_ID, name: "个人工作区", path: personalFallbackDir };
    const prefs = await configStore.getAppPreferences();
    const chosenProvider = prefs.loomBackgroundProviderId || prefs.defaultProviderId;
    const chosenModel = prefs.loomBackgroundProviderId
      ? prefs.loomBackgroundModelId ?? null
      : prefs.defaultModelId ?? null;
    if (!chosenProvider) throw new Error("请先在设置中选择默认模型引擎");
    const runner = await buildRunner({
      providerId: chosenProvider,
      modelId: chosenModel,
      project: runnerProject,
    });
    if (!runner) throw new Error(`脉络整理引擎（${chosenProvider}）当前不可用`);

    const [plugins, mcpServers, mailAccounts] = await Promise.all([
      configStore.listPlugins(),
      configStore.listMcpServers(),
      configStore.listMailAccounts(),
    ]);
    const availableDispatchChannels = buildAvailableDispatchChannels({
      plugins,
      mcpServers,
      extraChannels: buildNativeMailDispatchChannels(mailAccounts, plugins),
    });

    const senseCompute = buildSenseCompute
      ? await buildSenseCompute({ providerId: chosenProvider, project: runnerProject, modelId: chosenModel })
      : chosenProvider.startsWith("api:")
        ? await configStore.listApiProfiles().then((list) => {
            const p = list.find((item) => item.id === chosenProvider.slice(4));
            return p ? createDirectApiSenseCompute({ profile: p, modelId: chosenModel, fetchImpl }) : null;
          })
        : null;

    deps.interruptInboxCycle?.();
    return withSpaceSerialLock(GLOBAL_LOOM_ID, () =>
      withKernelAsync(dataDir, async (kernel) => {
        onLoomProgress?.({ projectId: GLOBAL_LOOM_ID, stage: "sense", current: 0, total: 1, label: "正在扫描已纳入的信息来源…" });
        try {
          const allProjects = db.listProjects({ includeHidden: true });
          const optedInWorkspaces = listOptedInWorkspaceSources(kernel, allProjects);
          const chatSessions = allProjects
            .flatMap((p) => db.listSessions(p.id))
            .filter((s) => Boolean(s.loomReferenceEnabled))
            .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
            .slice(0, 30)
            .map((s) => ({
              sessionId: s.id,
              sessionTitle: s.title,
              messages: db.listMessages(s.id).map((m) => ({
                id: m.originMessageId ?? m.id,
                role: m.role,
                content: m.content,
                createdAt: m.createdAt,
              })),
            }));
          const [externalPluginItems, pendingInboxItems] = await Promise.all([
            collectOptedInExternalSources({
              kernel,
              configStore,
              fetchImpl,
              senseCompute,
              onProgress: (label) => onLoomProgress?.({ projectId: GLOBAL_LOOM_ID, stage: "sense", current: 0, total: 1, label }),
            }),
            listPendingQuickInboxDeltas(dataDir, GLOBAL_LOOM_ID),
          ]);
          const report = await runCoalaFastCycle({
            kernel,
            workspaceSources: optedInWorkspaces,
            runner,
            chatSessions,
            externalPluginItems: [...externalPluginItems, ...pendingInboxItems],
            availableDispatchChannels,
            loadEvidenceImages: (ev) => loadQuickInboxEvidenceImages(dataDir, GLOBAL_LOOM_ID, ev),
            onProgress: onLoomProgress,
            triggerSource: "scheduled_fast",
          });
          if (pendingInboxItems.length > 0) {
            await ackPendingQuickInboxDeltas(
              dataDir,
              GLOBAL_LOOM_ID,
              pendingInboxItems.map((item) => item.sourceKey)
            );
          }
          if (!report.skippedZeroToken) onLoomUpdated?.(GLOBAL_LOOM_ID, "fast_cycle");
          return report;
        } finally {
          onLoomProgress?.({ projectId: GLOBAL_LOOM_ID, stage: "done", current: 1, total: 1, label: "" });
        }
      })
    );
  });

  ipcMain.handle("veloom:loom2:runSlowGardenerNow", async (_e, projectId?: string) => {
    const db = getDb();
    const activeWorkspace = resolveWorkspace(db, projectId);
    const personalFallbackDir = join(dataDir, "personal-workspace");
    mkdirSync(personalFallbackDir, { recursive: true });
    const runnerProject = activeWorkspace ?? { id: GLOBAL_LOOM_ID, name: "个人工作区", path: personalFallbackDir };
    const prefs = await configStore.getAppPreferences();
    const chosenProvider = prefs.loomBackgroundProviderId || prefs.defaultProviderId;
    const chosenModel = prefs.loomBackgroundProviderId
      ? prefs.loomBackgroundModelId ?? null
      : prefs.defaultModelId ?? null;
    const runner = chosenProvider
      ? await buildRunner({ providerId: chosenProvider, modelId: chosenModel, project: runnerProject })
      : null;

    deps.interruptInboxCycle?.();
    return withSpaceSerialLock(GLOBAL_LOOM_ID, () =>
      withKernelAsync(dataDir, async (kernel) => {
        const report = await runCoalaSlowGardener({
          kernel,
          runner: runner ?? undefined,
          allowColdEviction: true,
        });
        onLoomUpdated?.(GLOBAL_LOOM_ID, "slow_gardener");
        return report;
      })
    );
  });

  ipcMain.handle(
    "veloom:loom2:exportActionDeliverable",
    async (_e, projectId: string, input: LoomActionDeliverableExportInput) => {
      const db = getDb();
      const project = resolveWorkspace(db, projectId);
      if (!project) return { ok: false, error: "请先打开一个本地工作区文件夹再导出成品" };
      const action = withKernel(dataDir, (kernel) => kernel.getAction(input.actionId));
      if (!action) return { ok: false, error: "未找到对应的待办事项" };
      try {
        const res = await exportActionDeliverableToProject({
          projectRoot: project.path,
          action,
          input,
          onWorkspaceFileWritten,
        });
        onLoomUpdated?.(GLOBAL_LOOM_ID, "deliverable_exported");
        return res;
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
  );

  ipcMain.handle(
    "veloom:loom2:createManualTodo",
    async (_e, input: { title: string; domainScope: "work" | "personal"; notes?: string; dueAt?: string | null }) => {
      const created = withKernel(dataDir, (kernel) => kernel.createManualTodo(input));
      onLoomUpdated?.(GLOBAL_LOOM_ID, "manual_todo_created");
      return created;
    }
  );

  ipcMain.handle(
    "veloom:loom2:updateManualTodo",
    async (
      _e,
      input: {
        actionId: string;
        title: string;
        domainScope: "work" | "personal";
        notes?: string;
        dueAt?: string | null;
      }
    ) => {
      const updated = withKernel(dataDir, (kernel) => kernel.updateManualTodo(input));
      onLoomUpdated?.(GLOBAL_LOOM_ID, "manual_todo_updated");
      return updated;
    }
  );

  ipcMain.handle(
    "veloom:loom2:updateActionDomain",
    async (_e, actionId: string, domainScope: "work" | "personal") => {
      const updated = withKernel(dataDir, (kernel) => kernel.updateActionDomain(actionId, domainScope));
      onLoomUpdated?.(GLOBAL_LOOM_ID, "action_domain_updated");
      return updated;
    }
  );

  ipcMain.handle(
    "veloom:loom2:snoozeAction",
    async (_e, actionId: string, snoozedUntil: string | null) => {
      const updated = withKernel(dataDir, (kernel) => kernel.snoozeAction(actionId, snoozedUntil));
      onLoomUpdated?.(GLOBAL_LOOM_ID, "action_snoozed");
      return updated;
    }
  );

  ipcMain.handle("veloom:loom2:reopenAction", async (_e, actionId: string) => {
    const updated = withKernel(dataDir, (kernel) => kernel.reopenAction(actionId));
    onLoomUpdated?.(GLOBAL_LOOM_ID, "action_reopened");
    return updated;
  });

  ipcMain.handle("veloom:loom2:migrateLegacy", async (_e, _projectId: string, legacyDir: string) => {
    const candidate = resolve(resolveLoomDir(legacyDir));
    const realCandidate = await realpath(candidate).catch(() => candidate);
    const defaultRoot = resolve(resolveLoomDir(DEFAULT_LOOM_DIR));
    const relToDefault = relative(defaultRoot, candidate);
    const insideDefault =
      relToDefault === "" || (!isAbsolute(relToDefault) && relToDefault !== ".." && !relToDefault.startsWith(`..${sep}`));
    const registry = await configStore.getLoomRegistry(DEFAULT_LOOM_DIR);
    const isRegistered = registry.looms.some((l) => resolve(resolveLoomDir(l.dir)) === candidate);
    const isUserSelected = Boolean(deps.selectedLoomDirs?.has(candidate) || deps.selectedLoomDirs?.has(realCandidate));
    if (!insideDefault && !isRegistered && !isUserSelected) {
      throw new Error("未授权的旧脉络迁移目录，请通过目录选择框重新选择");
    }
    const res = withKernel(dataDir, (kernel) => migrateLegacyLoomDir(realCandidate, kernel));
    onLoomUpdated?.(GLOBAL_LOOM_ID, "migrate_legacy");
    return res;
  });
}
