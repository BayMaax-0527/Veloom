import type { IpcMain } from "electron";
import { ExternalMcpBridge } from "../../../packages/acp-gateway/src/index.js";
import type { ConfigStore } from "../../../packages/config-store/src/store.js";
import {
  buildAvailableDispatchChannels,
  DispatchRegistry,
  listExternalSources,
  LoomKernel,
  migrateLegacyLoomDir,
  runCoalaFastCycle,
  runCoalaSlowGardener,
  upsertExternalSource,
  type LoomPhaseRunner,
} from "../../../packages/context-loom/src/index.js";
import type {
  LoomActionItem,
  LoomExternalSourceConfig,
  LoomStarMapProjection,
  ProviderId,
} from "../../../packages/shared/src/types.js";
import type { VeloomDatabase } from "./database.js";
import { collectOptedInExternalSources } from "./loom-external-sense.js";

export interface RegisterLoom2IpcDeps {
  ipcMain: IpcMain;
  dataDir: string;
  getDb: () => VeloomDatabase;
  configStore: ConfigStore;
  fetchImpl: typeof fetch;
  onWorkspaceFileWritten: (absPath: string) => void;
  onLoomUpdated?: (projectId: string, reason: string) => void;
  buildRunner: (params: {
    providerId: ProviderId;
    project: { id: string; name: string; path: string };
    modelId?: string | null;
  }) => Promise<LoomPhaseRunner | null>;
}

const dispatchRegistry = new DispatchRegistry();

function withKernel<T>(dataDir: string, projectId: string, fn: (kernel: LoomKernel) => T): T {
  const kernel = new LoomKernel({ dataRoot: dataDir, projectId });
  try {
    return fn(kernel);
  } finally {
    kernel.close();
  }
}

async function withKernelAsync<T>(dataDir: string, projectId: string, fn: (kernel: LoomKernel) => Promise<T>): Promise<T> {
  const kernel = new LoomKernel({ dataRoot: dataDir, projectId });
  try {
    return await fn(kernel);
  } finally {
    kernel.close();
  }
}

export function registerLoom2Ipc(deps: RegisterLoom2IpcDeps): void {
  const { ipcMain, dataDir, getDb, configStore, fetchImpl, onWorkspaceFileWritten, onLoomUpdated, buildRunner } = deps;

  ipcMain.handle("veloom:loom2:getWorkspaceState", async (_e, projectId: string) => {
    const [plugins, mcpServers] = await Promise.all([
      configStore.listPlugins(),
      configStore.listMcpServers(),
    ]);
    return withKernel(dataDir, projectId, (kernel) => {
      const docs = kernel.listAllDocs();
      const actions = kernel.listActions();
      const pendingActionCount = actions.filter((a) => a.status === "pending" || a.status === "draft_saved" || a.status === "unknown").length;
      return {
        projectId,
        spaceDir: kernel.paths.spaceDir,
        selfAnchor: kernel.getSelfAnchor(),
        docs,
        rules: kernel.listRules({ includeDisabled: true, includeSuppressed: false }),
        feedbackLedger: kernel.listFeedbackLedger(20),
        externalSources: listExternalSources(kernel),
        availablePlugins: plugins
          .filter((p) => p.enabled && p.id !== "veloom.context-loom")
          .map((p) => ({
            pluginId: p.id,
            displayName: p.name,
            sourceType: p.cli ? ("cli" as const) : ("mcp" as const),
            hasDispatchActions: Boolean(p.dispatchActions && p.dispatchActions.length > 0),
          })),
        availableMcpServers: mcpServers
          .filter((s) => s.enabled && s.name !== "veloom-workspace")
          .map((s) => ({ id: s.id, name: s.name })),
        clusters: kernel.listClusters(),
        docCount: docs.length,
        maxDocs: 100,
        pendingActionCount,
      };
    });
  });

  ipcMain.handle(
    "veloom:loom2:projectStarMap",
    async (_e, projectId: string, mode: "panorama" | "focus", focusedCoreId?: string | null, includeComets = true): Promise<LoomStarMapProjection> => {
      return withKernel(dataDir, projectId, (kernel) =>
        kernel.projectStarMap({ mode, focusedCoreId, includeComets })
      );
    }
  );

  ipcMain.handle(
    "veloom:loom2:setSelfAnchor",
    async (_e, projectId: string, input: Parameters<LoomKernel["setSelfAnchor"]>[0]) => {
      return withKernel(dataDir, projectId, (kernel) => kernel.setSelfAnchor(input));
    }
  );

  ipcMain.handle(
    "veloom:loom2:readDoc",
    async (_e, projectId: string, docIdOrSlug: string, layer: "semantic" | "body" | "full" = "full") => {
      return withKernel(dataDir, projectId, (kernel) => kernel.readDoc(docIdOrSlug, layer));
    }
  );

  ipcMain.handle(
    "veloom:loom2:humanEditDoc",
    async (_e, projectId: string, docId: string, body: string, title?: string) => {
      return withKernel(dataDir, projectId, (kernel) => kernel.humanEditDoc({ docId, body, title }));
    }
  );

  ipcMain.handle("veloom:loom2:deleteDoc", async (_e, projectId: string, docId: string) => {
    return withKernel(dataDir, projectId, (kernel) => kernel.deleteDoc(docId));
  });

  ipcMain.handle(
    "veloom:loom2:setHumanRule",
    async (_e, projectId: string, input: Parameters<LoomKernel["setHumanRule"]>[0]) => {
      return withKernel(dataDir, projectId, (kernel) => kernel.setHumanRule(input));
    }
  );

  ipcMain.handle("veloom:loom2:toggleRule", async (_e, projectId: string, ruleId: string, enabled: boolean) => {
    return withKernel(dataDir, projectId, (kernel) => kernel.toggleRule(ruleId, enabled));
  });

  ipcMain.handle("veloom:loom2:suppressRule", async (_e, projectId: string, ruleId: string) => {
    return withKernel(dataDir, projectId, (kernel) => kernel.suppressRule(ruleId));
  });

  ipcMain.handle(
    "veloom:loom2:upsertExternalSource",
    async (_e, projectId: string, input: Omit<LoomExternalSourceConfig, "projectId" | "updatedAt">) => {
      return withKernel(dataDir, projectId, (kernel) => upsertExternalSource(kernel, input));
    }
  );

  ipcMain.handle(
    "veloom:loom2:listActions",
    async (_e, projectId: string, statusFilter?: LoomActionItem["status"][]) => {
      return withKernel(dataDir, projectId, (kernel) => kernel.listActions(statusFilter));
    }
  );

  ipcMain.handle(
    "veloom:loom2:decideAction",
    async (_e, projectId: string, params: Parameters<LoomKernel["decideAction"]>[0]) => {
      return withKernel(dataDir, projectId, (kernel) => kernel.decideAction(params));
    }
  );

  ipcMain.handle(
    "veloom:loom2:saveDraftEdit",
    async (_e, projectId: string, actionId: string, draftText: string) => {
      return withKernel(dataDir, projectId, (kernel) => kernel.saveDraftEdit({ actionId, draftText }));
    }
  );

  ipcMain.handle(
    "veloom:loom2:authorizeAndDispatch",
    async (_e, projectId: string, actionId: string, providedApprovalHash: string) => {
      const db = getDb();
      const project = db.getProject(projectId);
      if (!project) throw new Error("未找到对应的项目空间");
      const [plugins, mcpServers] = await Promise.all([
        configStore.listPlugins(),
        configStore.listMcpServersWithAuth(),
      ]);

      return withKernelAsync(dataDir, projectId, async (kernel) =>
        dispatchRegistry.executeAuthorizedDispatch({
          kernel,
          actionId,
          providedApprovalHash,
          context: {
            projectRoot: project.path,
            plugins,
            onWorkspaceFileWritten,
            callMcpTool: async (serverName, toolName, args) => {
              const targetServer = mcpServers.find((s) => s.enabled && s.name === serverName);
              if (!targetServer) return { ok: false, rawOutput: null, error: `未找到已启用的 MCP 服务：${serverName}` };
              const bridge = new ExternalMcpBridge(fetchImpl);
              try {
                const connected = await bridge.connectServers([targetServer], 12_000);
                const matched = connected.tools.find(
                  (t) => t.name === toolName || t.name.endsWith(`__${toolName}`)
                );
                if (!matched) return { ok: false, rawOutput: null, error: `MCP 服务 ${serverName} 未暴露工具 ${toolName}` };
                const res = await bridge.callTool(matched.name, args);
                return { ok: !res.isError, rawOutput: res.outputText, error: res.isError ? res.outputText : undefined };
              } finally {
                await bridge.dispose();
              }
            },
          },
        })
      );
    }
  );

  ipcMain.handle(
    "veloom:loom2:reconcileDispatch",
    async (_e, projectId: string, params: Parameters<LoomKernel["reconcileDispatchAttempt"]>[0]) => {
      return withKernel(dataDir, projectId, (kernel) => kernel.reconcileDispatchAttempt(params));
    }
  );

  ipcMain.handle("veloom:loom2:getActiveUnknownAttempt", async (_e, projectId: string, actionId: string) => {
    return withKernel(dataDir, projectId, (kernel) => kernel.getActiveUnknownAttempt(actionId));
  });

  ipcMain.handle(
    "veloom:loom2:completeActionManually",
    async (_e, projectId: string, actionId: string, note?: string) => {
      return withKernel(dataDir, projectId, (kernel) => kernel.completeActionManually({ actionId, note }));
    }
  );

  ipcMain.handle(
    "veloom:loom2:dismissAction",
    async (_e, projectId: string, params: Parameters<LoomKernel["dismissAction"]>[0]) => {
      return withKernel(dataDir, projectId, (kernel) => kernel.dismissAction(params));
    }
  );

  ipcMain.handle(
    "veloom:loom2:rejectActionAsWrong",
    async (_e, projectId: string, params: Parameters<LoomKernel["rejectActionAsWrong"]>[0]) => {
      return withKernel(dataDir, projectId, (kernel) => kernel.rejectActionAsWrong(params));
    }
  );

  ipcMain.handle(
    "veloom:loom2:rejectInference",
    async (_e, projectId: string, params: Parameters<LoomKernel["rejectInference"]>[0]) => {
      return withKernel(dataDir, projectId, (kernel) => kernel.rejectInference(params));
    }
  );

  ipcMain.handle("veloom:loom2:deleteAction", async (_e, projectId: string, actionId: string) => {
    return withKernel(dataDir, projectId, (kernel) => kernel.deleteAction(actionId));
  });

  ipcMain.handle("veloom:loom2:runFastCycleNow", async (_e, projectId: string) => {
    const db = getDb();
    const project = db.getProject(projectId);
    if (!project) throw new Error("未找到对应的项目空间");
    const prefs = await configStore.getAppPreferences();
    if (!prefs.defaultProviderId) throw new Error("请先在设置中选择默认模型引擎");
    const runner = await buildRunner({ providerId: prefs.defaultProviderId, project });
    if (!runner) throw new Error(`默认引擎（${prefs.defaultProviderId}）当前不可用`);

    const [plugins, mcpServers] = await Promise.all([
      configStore.listPlugins(),
      configStore.listMcpServers(),
    ]);
    const availableDispatchChannels = buildAvailableDispatchChannels({ plugins, mcpServers });

    return withKernelAsync(dataDir, projectId, async (kernel) => {
      const chatSessions = db
        .listSessions(projectId)
        .filter((s) => Boolean(s.loomReferenceEnabled))
        .slice(0, 20)
        .map((s) => ({
          sessionId: s.id,
          sessionTitle: s.title,
          messages: db.listMessages(s.id).map((m) => ({
            id: m.id,
            role: m.role,
            content: m.content,
            createdAt: m.createdAt,
          })),
        }));
      const externalPluginItems = await collectOptedInExternalSources({
        kernel,
        configStore,
        fetchImpl,
      });
      const report = await runCoalaFastCycle({
        kernel,
        projectRoot: project.path,
        runner,
        chatSessions,
        externalPluginItems,
        availableDispatchChannels,
        triggerSource: "scheduled_fast",
      });
      if (!report.skippedZeroToken) onLoomUpdated?.(projectId, "fast_cycle");
      return report;
    });
  });

  ipcMain.handle("veloom:loom2:runSlowGardenerNow", async (_e, projectId: string) => {
    const db = getDb();
    const project = db.getProject(projectId);
    if (!project) throw new Error("未找到对应的项目空间");
    const prefs = await configStore.getAppPreferences();
    const runner = prefs.defaultProviderId
      ? await buildRunner({ providerId: prefs.defaultProviderId, project })
      : null;

    return withKernelAsync(dataDir, projectId, async (kernel) => {
      const report = await runCoalaSlowGardener({
        kernel,
        runner: runner ?? undefined,
        allowColdEviction: true,
      });
      onLoomUpdated?.(projectId, "slow_gardener");
      return report;
    });
  });

  ipcMain.handle("veloom:loom2:migrateLegacy", async (_e, projectId: string, legacyDir: string) => {
    const res = withKernel(dataDir, projectId, (kernel) => migrateLegacyLoomDir(legacyDir, kernel));
    onLoomUpdated?.(projectId, "migrate_legacy");
    return res;
  });
}
