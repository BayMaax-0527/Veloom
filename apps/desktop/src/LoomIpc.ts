import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { IpcMain } from "electron";
import { ExternalMcpBridge } from "../../../packages/acp-gateway/src/Index.js";
import type { ConfigStore } from "../../../packages/config-store/src/Store.js";
import {
  buildAvailableDispatchChannels,
  buildLoomDocRewritePrompts,
  DispatchRegistry,
  listOptedInWorkspaceSources,
  LoomKernel,
  migrateLegacyLoomDir,
  parseLoomDocRewriteResponse,
  runCoalaFastCycle,
  runCoalaSlowGardener,
  upsertExternalSource,
  type LoomPhaseRunner,
} from "../../../packages/context-loom/src/Index.js";
import { makeCanvasDraft, writeCanvasDraft } from "../../../packages/shared/src/CanvasState.js";
import { isMissingFile, readEditableText, resolveProjectPath } from "../../../packages/shared/src/ProjectFiles.js";
import {
  BUILTIN_CALENDAR_PLUGIN_ID,
  BUILTIN_MAIL_PLUGIN_ID,
  GLOBAL_LOOM_ID,
  LOOM_MAX_DOCS,
  LOOM_MAX_TOTAL_CHARS,
  type LoomActionDeliverableExportInput,
  type LoomActionItem,
  type LoomCycleProgress,
  type LoomDocMetaPatch,
  type LoomExecutionPlanCategory,
  type LoomExecutionPlanSpec,
  type LoomExternalSourceConfig,
  type LoomStarMapProjection,
  type ProviderId,
} from "../../../packages/shared/src/Types.js";
import type { VeloomDatabase } from "./Database.js";
import {
  bindReviewedMailAccount,
  buildNativeMailDispatchChannels,
  executeNativeMailDispatch,
  exportActionDeliverableToProject,
} from "./LoomDeliverableOps.js";
import { createDirectApiSenseCompute, type AgenticSenseCompute } from "./AgenticReadOnlySensor.js";
import { collectOptedInExternalSources, isLoomCliSource, isLoomPluginSource, listEffectiveLoomSources } from "./LoomExternalSense.js";
import {
  ackPendingQuickInboxDeltas,
  listPendingQuickInboxDeltas,
  loadQuickInboxEvidenceImages,
} from "./QuickInbox.js";

const PLAN_CATEGORY_LABEL: Record<LoomExecutionPlanCategory, string> = {
  code: "代码修改",
  office: "办公文件",
  document: "长文档与脑图",
  media: "图片与视觉",
  multi_step: "多步骤任务",
};

function buildPlanExecutionPrompt(params: {
  action: LoomActionItem;
  plan: LoomExecutionPlanSpec;
  enabledRules: Array<{ strength: string; statement: string }>;
}): string {
  const { action, plan, enabledRules } = params;
  const lines: string[] = [
    `请按以下已批准的执行方案，在当前工作空间内完成任务「${action.title}」。`,
    "",
    `### 任务类型：${PLAN_CATEGORY_LABEL[plan.category] ?? plan.category}`,
    `### 核心目标`,
    plan.summary || action.reasoningView.goal || action.title,
  ];
  if (action.reasoningView.origin) {
    lines.push("", "### 背景来龙去脉", action.reasoningView.origin);
  }
  if (plan.deliverables.length > 0) {
    lines.push("", "### 目标产出物");
    for (const d of plan.deliverables) {
      lines.push(`- \`${d.path}\`：${d.description}${d.format ? `（格式：${d.format}）` : ""}`);
    }
  }
  if (plan.steps.length > 0) {
    lines.push("", "### 执行步骤");
    plan.steps.forEach((step, idx) => {
      lines.push(`${idx + 1}. ${step}`);
    });
  }
  if (plan.acceptanceCriteria && plan.acceptanceCriteria.length > 0) {
    lines.push("", "### 验收标准");
    for (const c of plan.acceptanceCriteria) lines.push(`- ${c}`);
  }
  if (enabledRules.length > 0) {
    lines.push("", "### 需遵守的用户规则");
    for (const r of enabledRules.slice(0, 8)) {
      lines.push(`- [${r.strength === "hard" ? "硬性约束" : "偏好"}] ${r.statement}`);
    }
  }
  lines.push(
    "",
    "### 执行要求",
    "1. 请直接依托当前空间文件与脉络只读工具完成制作、修改与必要校验（代码类请同步运行相关类型检查或测试）。",
    "2. 将最终产出物保存到项目空间内对应路径，不要擅自执行对外发送（邮件/消息等外发动作由用户验收后再确认）。",
    "3. 完成后请用简洁中文汇报：做了哪些变更、最终生成/修改了哪些相对路径文件、自检结果以及仍需用户注意的要点。"
  );
  return lines.join("\n");
}

export interface RegisterLoom2IpcDeps {
  ipcMain: Pick<IpcMain, "handle">;
  dataDir: string;
  draftsDir: string;
  getDb: () => VeloomDatabase;
  configStore: ConfigStore;
  fetchImpl: typeof fetch;
  onWorkspaceFileWritten: (absPath: string) => void;
  onDraftsChanged?: () => Promise<void> | void;
  onLoomUpdated?: (projectId: string, reason: string) => void;
  onLoomProgress?: (progress: LoomCycleProgress) => void;
  buildRunner: (params: {
    providerId: ProviderId;
    project: { id: string; name: string; path: string };
    modelId?: string | null;
  }) => Promise<LoomPhaseRunner | null>;
  buildSenseCompute?: (params: {
    providerId: ProviderId;
    project: { id: string; name: string; path: string };
    modelId?: string | null;
  }) => Promise<AgenticSenseCompute | null>;
}

const dispatchRegistry = new DispatchRegistry();

function withKernel<T>(dataDir: string, _projectId: string | null | undefined, fn: (kernel: LoomKernel) => T): T {
  const kernel = new LoomKernel({ dataRoot: dataDir, projectId: GLOBAL_LOOM_ID });
  try {
    return fn(kernel);
  } finally {
    kernel.close();
  }
}

async function withKernelAsync<T>(dataDir: string, _projectId: string | null | undefined, fn: (kernel: LoomKernel) => Promise<T>): Promise<T> {
  const kernel = new LoomKernel({ dataRoot: dataDir, projectId: GLOBAL_LOOM_ID });
  try {
    return await fn(kernel);
  } finally {
    kernel.close();
  }
}

function resolveTargetWorkspace(
  db: VeloomDatabase,
  workspaceProjectId?: string | null,
  fallbackDataDir?: string
) {
  if (workspaceProjectId) {
    const exact = db.getProject(workspaceProjectId);
    if (exact) return exact;
  }
  const first = db.listProjects()[0] ?? null;
  if (first || !fallbackDataDir) return first;
  const personalDir = join(fallbackDataDir, "personal-workspace");
  mkdirSync(personalDir, { recursive: true });
  return db.upsertProject("个人工作区", personalDir);
}

export function registerLoom2Ipc(deps: RegisterLoom2IpcDeps): void {
  const {
    ipcMain,
    dataDir,
    draftsDir,
    getDb,
    configStore,
    fetchImpl,
    onWorkspaceFileWritten,
    onDraftsChanged,
    onLoomUpdated,
    onLoomProgress,
    buildRunner,
    buildSenseCompute,
  } = deps;

  ipcMain.handle("veloom:loom2:getWorkspaceState", async (_e, _projectId?: string) => {
    const [plugins, mcpServers] = await Promise.all([
      configStore.listPlugins(),
      configStore.listMcpServers(),
    ]);
    const workspaces = getDb()
      .listProjects()
      .map((p) => ({ id: p.id, name: p.name, path: p.path }));
    return withKernel(dataDir, GLOBAL_LOOM_ID, (kernel) => {
      const docs = kernel.listAllDocs();
      const actions = kernel.listActions();
      const pendingActionCount = actions.filter(
        (a) =>
          a.status === "pending" ||
          a.status === "draft_saved" ||
          a.status === "plan_saved" ||
          a.status === "executing" ||
          a.status === "awaiting_review" ||
          a.status === "unknown"
      ).length;
      return {
        projectId: GLOBAL_LOOM_ID,
        spaceDir: kernel.paths.spaceDir,
        selfAnchor: kernel.getSelfAnchor(),
        docs,
        rules: kernel.listRules({ includeDisabled: true, includeSuppressed: false }),
        feedbackLedger: kernel.listFeedbackLedger(20),
        externalSources: listEffectiveLoomSources(kernel, plugins, mcpServers),
        workspaces,
        availablePlugins: plugins
          .filter(isLoomPluginSource)
          .map((p) => ({
            pluginId: p.id,
            displayName: p.name,
            bundled: p.bundled,
            builtinConnector:
              p.id === BUILTIN_MAIL_PLUGIN_ID
                ? ("mail" as const)
                : p.id === BUILTIN_CALENDAR_PLUGIN_ID
                  ? ("calendar" as const)
                  : null,
            sourceType:
              p.id === BUILTIN_MAIL_PLUGIN_ID || p.id === BUILTIN_CALENDAR_PLUGIN_ID
                ? ("builtin" as const)
                : p.cli
                  ? ("cli" as const)
                  : ("mcp" as const),
            hasDispatchActions: Boolean(p.dispatchActions && p.dispatchActions.length > 0),
          })),
        availableMcpServers: mcpServers
          .filter((s) => s.enabled && s.name !== "veloom-workspace")
          .map((s) => ({ id: s.id, name: s.name })),
        clusters: kernel.listClusters(),
        docLinks: kernel.listDocLinks(),
        activities: kernel.listActivityLog(30),
        docCount: docs.length,
        maxDocs: LOOM_MAX_DOCS,
        totalChars: kernel.countTotalDocChars(),
        maxTotalChars: LOOM_MAX_TOTAL_CHARS,
        pendingActionCount,
      };
    });
  });

  ipcMain.handle(
    "veloom:loom2:updateDocMeta",
    async (_e, projectId: string, docId: string, patch: LoomDocMetaPatch) => {
      return withKernel(dataDir, projectId, (kernel) => {
        kernel.updateDocMeta(docId, patch);
        return kernel.readDoc(docId, "full");
      });
    }
  );

  ipcMain.handle(
    "veloom:loom2:listDocLinks",
    async (_e, projectId: string, docIds?: string[]) => {
      return withKernel(dataDir, projectId, (kernel) => kernel.listDocLinks({ docIds }));
    }
  );

  ipcMain.handle(
    "veloom:loom2:removeDocLink",
    async (_e, projectId: string, linkId: string) => {
      const removed = withKernel(dataDir, projectId, (kernel) => kernel.removeDocLink(linkId));
      if (removed) onLoomUpdated?.(projectId, "doc_link_removed");
      return { removed };
    }
  );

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

  ipcMain.handle(
    "veloom:loom2:rewriteDoc",
    async (
      _e,
      input: {
        docId: string;
        mode: "selection" | "full";
        currentContent: string;
        selectedText?: string;
        selectionStart?: number;
        instruction?: string;
        previousReplacement?: string;
      }
    ) => {
      const snapshot = withKernel(dataDir, GLOBAL_LOOM_ID, (kernel) => ({
        doc: kernel.readDoc(input.docId, "full"),
        selfAnchor: kernel.getSelfAnchor(),
        rules: kernel.listRules({ includeDisabled: false, includeSuppressed: false }),
      }));
      if (!snapshot.doc) {
        return { ok: false, error: "未找到对应的脉络文档" };
      }

      const prefs = await configStore.getAppPreferences();
      const chosenProvider = prefs.defaultProviderId || prefs.loomBackgroundProviderId;
      const chosenModel = prefs.defaultProviderId
        ? prefs.defaultModelId ?? null
        : prefs.loomBackgroundModelId ?? null;
      if (!chosenProvider) {
        return { ok: false, error: "请先在「设置 → 模型引擎」中配置并选择一个默认模型引擎" };
      }

      const db = getDb();
      const activeWorkspace = resolveTargetWorkspace(db, null);
      const runnerProject = activeWorkspace ?? { id: GLOBAL_LOOM_ID, name: "个人脉络", path: dataDir };
      const runner = await buildRunner({
        providerId: chosenProvider,
        modelId: chosenModel,
        project: runnerProject,
      });
      if (!runner) {
        return { ok: false, error: "未能初始化所选模型引擎，请在「设置 → 模型引擎」中检查配置" };
      }

      try {
        const built = buildLoomDocRewritePrompts({
          title: snapshot.doc.index.title,
          role: snapshot.doc.index.role,
          mode: input.mode,
          currentContent: input.currentContent,
          selectedText: input.selectedText,
          selectionStart: input.selectionStart,
          instruction: input.instruction,
          previousReplacement: input.previousReplacement,
          selfAnchor: snapshot.selfAnchor,
          rules: snapshot.rules,
        });
        const result = await runner({
          phase: "consolidate",
          cycleRunId: `doc-rewrite:${Date.now()}`,
          systemPrompt: built.systemPrompt,
          workingMemoryPrompt: built.userPrompt,
          allowedTools: [],
          executeTool: () => ({ ok: false }),
        });
        const parsed = parseLoomDocRewriteResponse(result.summaryText);
        return {
          ok: true,
          originalText: built.slice.originalText,
          replacement: parsed.replacement,
          rationale: parsed.rationale,
          matchedScope: built.slice.matchedScope,
        };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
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
      if (input.enabled && input.sourceType === "cli") {
        const plugins = await configStore.listPlugins();
        if (!plugins.some((plugin) => plugin.id === input.pluginId && isLoomCliSource(plugin))) {
          throw new Error("该 CLI 插件没有可用的巡检采集器");
        }
      }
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
    async (_e, projectId: string, actionId: string, draftText: string, mailAccountId?: string) => {
      const mailConfig = mailAccountId === undefined ? null : await Promise.all([
        configStore.listMailAccounts(), configStore.listPlugins(),
      ]);
      return withKernel(dataDir, projectId, (kernel) => {
        const action = kernel.getAction(actionId);
        if (!action) throw new Error("未找到待审草稿");
        if (action.status === "unknown" || action.status === "issued") throw new Error("请先核对本次派发的回执");
        const dispatchPreview = mailConfig && mailAccountId !== undefined
          ? bindReviewedMailAccount(action.dispatchPreview, mailConfig[0], mailAccountId, {
              plugins: mailConfig[1], domainScope: action.domainScope ?? "work",
            })
          : undefined;
        return kernel.saveDraftEdit({ actionId, draftText, dispatchPreview });
      });
    }
  );

  ipcMain.handle(
    "veloom:loom2:savePlanEdit",
    async (_e, projectId: string, actionId: string, executionPlan: LoomExecutionPlanSpec) => {
      return withKernel(dataDir, projectId, (kernel) => kernel.savePlanEdit({ actionId, executionPlan }));
    }
  );

  ipcMain.handle(
    "veloom:loom2:escalateDraftToPlan",
    async (
      _e,
      projectId: string,
      params: { actionId: string; category?: LoomExecutionPlanCategory; reason?: string }
    ) => {
      const updated = withKernel(dataDir, projectId, (kernel) => kernel.escalateDraftToPlan(params));
      onLoomUpdated?.(projectId, "escalated_to_plan");
      return updated;
    }
  );

  ipcMain.handle(
    "veloom:loom2:approveAndStartPlan",
    async (
      _e,
      projectId: string,
      params: {
        actionId: string;
        providerId?: ProviderId;
        modelId?: string | null;
        thoughtLevel?: string | null;
      }
    ) => {
      const db = getDb();
      const project = resolveTargetWorkspace(db, projectId, dataDir);
      if (!project) throw new Error("无法准备执行工作区");

      const prefs = await configStore.getAppPreferences();
      return withKernel(dataDir, GLOBAL_LOOM_ID, (kernel) => {
        const action = kernel.getAction(params.actionId);
        if (!action) throw new Error(`找不到行动卡：${params.actionId}`);
        if (action.actionKind !== "plan") throw new Error("仅执行方案类待办支持启动后台执行");
        const plan = action.executionPlan ?? action.aiExecutionPlan;
        if (!plan) throw new Error("该执行方案缺少结构化步骤说明");

        let session = action.linkedSessionId ? db.getSession(action.linkedSessionId) : null;
        if (session && session.projectId !== project.id) session = null;

        const chosenProviderId: ProviderId | null =
          params.providerId ?? session?.providerId ?? prefs.defaultProviderId ?? null;
        if (!chosenProviderId) {
          throw new Error("请先在设置或方案页选择一个可用的模型引擎");
        }

        if (!session) {
          session = db.createSession(project.id, chosenProviderId, `执行：${action.shortLabel.slice(0, 22)}`);
        }
        session = db.updateSessionConfig(session.id, {
          providerId: chosenProviderId,
          modelId: params.modelId !== undefined ? params.modelId : session.modelId,
          thoughtLevel: params.thoughtLevel !== undefined ? params.thoughtLevel : session.thoughtLevel,
          loomReferenceEnabled: true,
          linkedActionId: action.actionId,
        });

        const startedAction = kernel.startPlanExecution({
          actionId: action.actionId,
          sessionId: session.id,
        });
        const enabledRules = kernel.listRules({ includeDisabled: false, includeSuppressed: false });
        const promptText = buildPlanExecutionPrompt({
          action: startedAction,
          plan,
          enabledRules,
        });
        onLoomUpdated?.(GLOBAL_LOOM_ID, "plan_started");
        return { action: startedAction, session, promptText };
      });
    }
  );

  ipcMain.handle(
    "veloom:loom2:acceptPlanArtifacts",
    async (
      _e,
      projectId: string,
      params: Parameters<LoomKernel["acceptPlanArtifacts"]>[0]
    ) => {
      const res = withKernel(dataDir, projectId, (kernel) => kernel.acceptPlanArtifacts(params));
      onLoomUpdated?.(projectId, "plan_accepted");
      return {
        action: res.action,
        clearedBlockingEdgeIds: res.clearedBlockingEdgeIds,
        followUpDraftAction: res.followUpDraftAction,
      };
    }
  );

  ipcMain.handle(
    "veloom:loom2:stageDraftToWorkspaceRevision",
    async (_e, projectId: string, actionId: string) => {
      const db = getDb();
      const project = resolveTargetWorkspace(db, projectId);
      if (!project) return { ok: false, error: "请先打开一个本地工作区文件夹" };
      const action = withKernel(dataDir, projectId, (kernel) => kernel.getAction(actionId));
      if (!action) return { ok: false, error: "未找到对应的待办草稿" };
      const preview = action.dispatchPreview;
      if (!preview || preview.adapterKind !== "local_workspace") {
        return { ok: false, error: "仅本地文档修订草稿支持推送至空间修订对比" };
      }
      const relPath = String(preview.payload.relativePath ?? preview.payload.filePath ?? preview.targetLabel ?? "").trim();
      if (!relPath) return { ok: false, error: "该草稿缺少目标文件路径" };

      try {
        const absPath = await resolveProjectPath(project.path, relPath, false);
        let originalText = "";
        let replacement = "";
        if (preview.actionName === "patch_file") {
          originalText = String(preview.payload.originalText ?? "");
          replacement = action.draftText ?? String(preview.payload.replacement ?? "");
          if (!originalText) {
            return { ok: false, error: "该局部修订草稿缺少原文锚点片段" };
          }
        } else {
          const existing = await readEditableText(absPath);
          originalText = existing.content;
          replacement = action.draftText ?? String(preview.payload.content ?? "");
        }
        const draft = await makeCanvasDraft({
          projectRoot: project.path,
          canvas: null,
          filePath: absPath,
          originalText,
          replacement,
          rationale: action.reasoningView.goal || action.title,
          kind: "text",
        });
        await writeCanvasDraft(draftsDir, draft);
        await onDraftsChanged?.();
        return { ok: true, draftId: draft.draftId, filePath: draft.filePath };
      } catch (err) {
        if (isMissingFile(err)) {
          return { ok: false, error: "目标文件尚未在空间中创建，可直接点击「批准并写入工作区」新建文件" };
        }
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
  );

  ipcMain.handle(
    "veloom:loom2:authorizeAndDispatch",
    async (_e, projectId: string, actionId: string, providedApprovalHash: string) => {
      const db = getDb();
      const project = resolveTargetWorkspace(db, projectId);
      const [plugins, mcpServers, mailAccounts] = await Promise.all([
        configStore.listPlugins(),
        configStore.listMcpServersWithAuth(),
        configStore.listMailAccountsWithSecrets(),
      ]);

      return withKernelAsync(dataDir, GLOBAL_LOOM_ID, async (kernel) =>
        dispatchRegistry.executeAuthorizedDispatch({
          kernel,
          actionId,
          providedApprovalHash,
          context: {
            projectRoot: project?.path ?? dataDir,
            plugins,
            onWorkspaceFileWritten,
            executeNativeChannel: (channelParams) =>
              executeNativeMailDispatch({
                accounts: mailAccounts,
                plugins,
                ...channelParams,
              }),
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

  ipcMain.handle("veloom:loom2:runFastCycleNow", async (_e, projectId?: string) => {
    const db = getDb();
    const activeWorkspace = resolveTargetWorkspace(db, projectId);
    const runnerProject = activeWorkspace ?? { id: GLOBAL_LOOM_ID, name: "个人脉络", path: dataDir };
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
        ? (() => {
            return configStore.listApiProfiles().then((list) => {
              const p = list.find((item) => item.id === chosenProvider.slice(4));
              return p ? createDirectApiSenseCompute({ profile: p, modelId: chosenModel, fetchImpl }) : null;
            });
          })()
        : null;
    const resolvedSenseCompute = await senseCompute;

    return withKernelAsync(dataDir, GLOBAL_LOOM_ID, async (kernel) => {
      onLoomProgress?.({ projectId: GLOBAL_LOOM_ID, stage: "sense", current: 0, total: 1, label: "正在扫描已纳入的信息来源…" });
      const allProjects = db.listProjects();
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
          senseCompute: resolvedSenseCompute,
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
      onLoomProgress?.({ projectId: GLOBAL_LOOM_ID, stage: "done", current: 1, total: 1, label: "" });
      if (!report.skippedZeroToken) onLoomUpdated?.(GLOBAL_LOOM_ID, "fast_cycle");
      return report;
    });
  });

  ipcMain.handle("veloom:loom2:runSlowGardenerNow", async (_e, projectId?: string) => {
    const db = getDb();
    const activeWorkspace = resolveTargetWorkspace(db, projectId);
    const runnerProject = activeWorkspace ?? { id: GLOBAL_LOOM_ID, name: "个人脉络", path: dataDir };
    const prefs = await configStore.getAppPreferences();
    const chosenProvider = prefs.loomBackgroundProviderId || prefs.defaultProviderId;
    const chosenModel = prefs.loomBackgroundProviderId
      ? prefs.loomBackgroundModelId ?? null
      : prefs.defaultModelId ?? null;
    const runner = chosenProvider
      ? await buildRunner({ providerId: chosenProvider, modelId: chosenModel, project: runnerProject })
      : null;

    return withKernelAsync(dataDir, GLOBAL_LOOM_ID, async (kernel) => {
      const report = await runCoalaSlowGardener({
        kernel,
        runner: runner ?? undefined,
        allowColdEviction: true,
      });
      onLoomUpdated?.(GLOBAL_LOOM_ID, "slow_gardener");
      return report;
    });
  });

  ipcMain.handle(
    "veloom:loom2:exportActionDeliverable",
    async (_e, projectId: string, input: LoomActionDeliverableExportInput) => {
      const db = getDb();
      const project = resolveTargetWorkspace(db, projectId);
      if (!project) return { ok: false, error: "请先打开一个本地工作区文件夹再导出成品" };
      const action = withKernel(dataDir, GLOBAL_LOOM_ID, (kernel) => kernel.getAction(input.actionId));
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
      const created = withKernel(dataDir, GLOBAL_LOOM_ID, (kernel) => kernel.createManualTodo(input));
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
      const updated = withKernel(dataDir, GLOBAL_LOOM_ID, (kernel) => kernel.updateManualTodo(input));
      onLoomUpdated?.(GLOBAL_LOOM_ID, "manual_todo_updated");
      return updated;
    }
  );

  ipcMain.handle(
    "veloom:loom2:updateActionDomain",
    async (_e, actionId: string, domainScope: "work" | "personal") => {
      const updated = withKernel(dataDir, GLOBAL_LOOM_ID, (kernel) =>
        kernel.updateActionDomain(actionId, domainScope)
      );
      onLoomUpdated?.(GLOBAL_LOOM_ID, "action_domain_updated");
      return updated;
    }
  );

  ipcMain.handle(
    "veloom:loom2:snoozeAction",
    async (_e, actionId: string, snoozedUntil: string | null) => {
      const updated = withKernel(dataDir, GLOBAL_LOOM_ID, (kernel) =>
        kernel.snoozeAction(actionId, snoozedUntil)
      );
      onLoomUpdated?.(GLOBAL_LOOM_ID, "action_snoozed");
      return updated;
    }
  );

  ipcMain.handle("veloom:loom2:reopenAction", async (_e, actionId: string) => {
    const updated = withKernel(dataDir, GLOBAL_LOOM_ID, (kernel) => kernel.reopenAction(actionId));
    onLoomUpdated?.(GLOBAL_LOOM_ID, "action_reopened");
    return updated;
  });

  ipcMain.handle("veloom:loom2:migrateLegacy", async (_e, _projectId: string, legacyDir: string) => {
    const res = withKernel(dataDir, GLOBAL_LOOM_ID, (kernel) => migrateLegacyLoomDir(legacyDir, kernel));
    onLoomUpdated?.(GLOBAL_LOOM_ID, "migrate_legacy");
    return res;
  });
}
