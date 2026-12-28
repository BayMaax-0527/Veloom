import { createTaskReviewer, type ReviewConnection } from "./TaskAutoReview.js";
import { taskAuthorization } from "./TaskAuthorization.js";
import { projectCanvasFile, readActiveCanvas } from "@veloom/shared/CanvasState.js";
import { t } from "@veloom/shared/I18nRuntime.js";
import { COMPUTER_USE_PLUGIN_ID } from "@veloom/shared/ComputerUseTypes.js";
import { isPluginCompatibleWithEngine } from "@veloom/shared/Types.js";
import { modelSupportsVision } from "@veloom/shared/ModelRegistry.js";
import { resolveProjectPath } from "@veloom/shared/ProjectFiles.js";
import { SPACE_INBOX_DIR_NAME } from "@veloom/shared/SpaceInbox.js";
import type { ContentBlock } from "@agentclientprotocol/sdk";
import type {
  ApiChatTurnMessage,
  ApiTurnCallbacks,
  ApiToolDefinition,
  ApiToolExecResult,
} from "@veloom/acp-gateway";
import { runApiTurn } from "@veloom/acp-gateway";
import type {
  ApiProviderProfile,
  PromptAttachment,
  ProjectRecord,
  SessionRecord,
  MessageRecord,
} from "@veloom/shared/Types.js";
import type { LoomToolCall } from "@veloom/shared/LoomTools";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { relative, resolve } from "node:path";
import { isContainedPathForPlatform } from "@veloom/shared/WinFsHelpers.js";
import type { TurnTelemetryTracker } from "./DirectUsageCounter.js";
import { writeStateJson } from "@veloom/shared/StateFiles.js";
import type { DocumentScope } from "@veloom/shared/DocumentReader.js";
import type { ChatMatterReferences } from "./ChatMatterReferences.js";
import { createTurnScreenshotBudget } from "./CliToolMediaStore.js";
import { buildManagedComputerUseMcpServer } from "./ComputerUseRuntime.js";
import { requestDirectPermission } from "./DirectPermission.js";
import {
  closeLiveSession,
  electronFetch,
  emitStage,
  getOrCreateTurnInbox,
  markAppWritten,
  syncNewDraftsFromDisk,
  type MainRuntime,
  type LiveSessionEntry,
} from "./MainRuntime.js";
import { resolveSystemProxyActive } from "./MainRuntimeSystem.js";
import { buildCollabSystemPrompts, type WorkspaceCollabBindings } from "./CollabToolsRegistry.js";
import { extractCrossSessionHopDepth } from "./CrossSessionTools.js";
import { buildPromptBlocks, promptImages, promptMaterials, promptText } from "./MainPromptBuilder.js";
import { loadSkillContext } from "./SkillContext.js";
import {
  buildDeliverableReferencePrompt,
  buildPlanModeSystemPrompt,
  buildWorkflowToolsPrompt,
} from "./AgentWorkflowTools.js";
import { buildBackgroundJobsPrompt } from "./JobTools.js";
import {
  checkArtifactStaleness,
  listArtifactLineage,
  recordArtifactLineage,
  type LineageSourceInput,
} from "./ArtifactLineageService.js";
import { normalizeMountTable } from "./ProjectMountTable.js";
import { createTurnCheckpointRecorder } from "./TurnCheckpointService.js";
import { applyTaintGateToPermission, isUntrustedExternalTool, TurnTaintGuard } from "./TurnTaintGuard.js";
import { scheduleBackgroundCatalogRefresh } from "./WorkspaceCatalogDb.js";
import { loadWorkspaceInstructions } from "./WorkspaceInstructionsLoader.js";
import { executeSavePersonalSkillTool } from "./PersonalSkillTool.js";
import { buildApiWorkspaceToolset, type WorkspaceWebSearchBinding } from "./WorkspaceTools.js";
import type { ConcurrentPromptTracker } from "./AcpTurnSteer.js";
import { promptNative } from "./NativeMaterials.js";
import { buildAcpWorkbenchGuide, buildSurfaceGuide } from "./WorkbenchGuidance.js";

type Workspace = Pick<ProjectRecord, "id" | "name" | "path">;
export type TurnModel = Pick<SessionRecord, "providerId" | "modelId" | "thoughtLevel" | "modeId">;
type TurnInput = {
  rt: MainRuntime;
  sessionId: string;
  project: Workspace;
  trimmed: string;
  signal: AbortSignal;
  sessionAuthorizedPaths: Set<string>;
  documentScopes: ReadonlyMap<string, DocumentScope>;
};
export async function openDirectWorkspace({
  rt,
  sessionId,
  approvalCacheKey,
  reviewConnection,
  providerId,
  modelId,
  project,
  trimmed,
  signal,
  sessionAuthorizedPaths,
  documentScopes,
  loom,
  managed,
  verify,
  turnWrittenFiles,
  webSearch,
  access,
  turnId,
  anchorMessageId,
  telemetry,
}: TurnInput & {
  providerId: string;
  approvalCacheKey?: string;
  reviewConnection: ReviewConnection;
  modelId?: string | null;
  verify?: () => Promise<void>;
  managed?: boolean;
  access?: import("@veloom/shared/TaskAccess.js").TaskAccess;
  loom?: LoomToolCall;
  turnWrittenFiles: string[];
  webSearch?: WorkspaceWebSearchBinding;
  turnId?: string;
  anchorMessageId?: string | null;
  telemetry?: TurnTelemetryTracker;
}) {
  const revision = rt.liveSessionRevision;
  const localRevision = rt.sessionRevisions?.get(sessionId);
  const current = () =>
    !signal.aborted &&
    rt.liveSessionRevision === revision &&
    rt.sessionRevisions?.get(sessionId) === localRevision;
  const systemParts: string[] = [];
  const mcpSignal = rt.extensionConnections.signal;
  const skillContext = await loadSkillContext(rt.configStore, project.path, trimmed, {
    allowCommands: !(
      access?.readOnly ||
      access?.noCommands ||
      access?.noNetwork ||
      access?.noExtensions ||
      access?.noDesktop ||
      webSearch?.localOnly
    ),
    providerId,
    attachmentPaths: [...sessionAuthorizedPaths],
  });
  const permissionPolicy = await rt.configStore.getPermissionPolicy();
  const ask = async (
    permission: import("./ExternalToolPermissions.js").ToolPermission,
    connectorSignal?: AbortSignal
  ) => {
    const started = Date.now();
    try {
      return await requestDirectPermission(rt, sessionId, permission, connectorSignal, approvalCacheKey);
    } finally {
      telemetry?.addApprovalWait(Date.now() - started);
    }
  };
  const task = taskAuthorization({
    root: project.path,
    access,
    managed,
    policy: permissionPolicy,
    current,
    ask,
  });
  const isLoomiTurn =
    project.id.startsWith("loomi:") || sessionId.startsWith("loomi:") || sessionId.startsWith("loomi-scope:");
  const hasSessionDb = typeof rt.db?.getSession === "function" && typeof rt.db?.listSessions === "function";
  const localOnlyTurn = Boolean(webSearch?.localOnly);
  const restrictedTurn = Boolean(
    access?.readOnly ||
      access?.noCommands ||
      access?.noNetwork ||
      access?.noExtensions ||
      access?.noDesktop ||
      localOnlyTurn
  );
  const canMountCrossSession = Boolean(
    hasSessionDb &&
      !isLoomiTurn &&
      !managed &&
      !access?.readOnly &&
      !access?.noExtensions &&
      !access?.noNetwork &&
      !localOnlyTurn &&
      Boolean(project.id?.trim())
  );
  const canMountSubagents = Boolean(!isLoomiTurn && !managed && !restrictedTurn && rt.subagents);
  const canMountTeamBoard = Boolean(
    !isLoomiTurn && !managed && !access?.readOnly && !access?.noCommands && rt.teamBoard
  );
  const canMountGoal = Boolean(!isLoomiTurn && !managed && !restrictedTurn && rt.goalDriver);
  const canMountJobs = Boolean(
    !isLoomiTurn &&
      !managed &&
      !access?.readOnly &&
      !access?.noCommands &&
      !access?.noNetwork &&
      !localOnlyTurn &&
      rt.jobRegistry
  );

  // Propagate parent turn's TaskAccess / localOnly restrictions into SubagentService for the duration
  // of this turn so no subagent launched under this session can escalate privileges.
  const releaseSubagentConstraints = rt.subagents?.bindTurnConstraints?.(
    sessionId,
    access || localOnlyTurn ? { access, localOnly: localOnlyTurn } : null
  );
  const onTurnAbortReleaseConstraints = () => {
    releaseSubagentConstraints?.();
  };
  signal.addEventListener("abort", onTurnAbortReleaseConstraints, { once: true });

  const collab: WorkspaceCollabBindings = {
    ...(canMountCrossSession
      ? {
          crossSession: {
            callerSessionId: sessionId,
            callerTitle: rt.db.getSession?.(sessionId)?.title || "Chat",
            currentProjectId: project.id,
            currentHopDepth: Math.max(
              rt.crossSessionGuard?.getActiveHopDepth(sessionId) ?? 0,
              extractCrossSessionHopDepth(trimmed)
            ),
            getCurrentHopDepth: () =>
              Math.max(
                rt.crossSessionGuard?.getActiveHopDepth(sessionId) ?? 0,
                extractCrossSessionHopDepth(trimmed)
              ),
            isCallerPlanMode: () => Boolean(rt.sessionWorkflows?.getPlanMode(sessionId)),
            isSendAllowed: () =>
              !(
                access?.readOnly ||
                access?.noCommands ||
                Boolean(rt.sessionWorkflows?.getPlanMode(sessionId))
              ),
            guard: rt.crossSessionGuard,
            db: rt.db,
            getInbox: (targetId) => getOrCreateTurnInbox(rt, targetId),
            isSessionActive: (targetId) => rt.activeTurns?.has(targetId) ?? false,
            isSubagentSession: (targetId) => rt.subagents?.isSubagentSessionId(targetId) ?? false,
            dispatchIdleTurn: (targetId) => rt.dispatchIdleSessionTurn?.(targetId),
          },
        }
      : {}),
    ...(canMountSubagents ? { subagents: { sessionId, depth: 0, service: rt.subagents } } : {}),
    ...(canMountTeamBoard ? { teamBoard: { sessionId, board: rt.teamBoard } } : {}),
    ...(canMountGoal ? { goal: { sessionId, driver: rt.goalDriver } } : {}),
  };
  const taintGuard = new TurnTaintGuard();
  const toolExecContext = new AsyncLocalStorage<{ toolName: string; isOutsideProject: boolean }>();
  const resolvedProjectRoot = resolve(project.path);
  const readOnlyMountDirs =
    normalizeMountTable(rt.cachedPreferences.projectReadOnlyMounts, permissionPolicy.protectedFilePatterns)[
      project.id
    ] ?? [];
  if (!isLoomiTurn && rt.dataDir) {
    scheduleBackgroundCatalogRefresh(rt.dataDir, project.path, readOnlyMountDirs);
  }
  const turnReadSources = new Map<string, { revision: string | null; range?: string }>();
  const computeSyncRevision = (targetPath: string): string | null => {
    try {
      const info = statSync(targetPath);
      if (!info.isFile() || info.size > 20 * 1024 * 1024) return null;
      return createHash("sha256").update(readFileSync(targetPath)).digest("hex");
    } catch {
      return null;
    }
  };
  const checkpointRecorder =
    !isLoomiTurn && rt.dataDir && typeof rt.db?.getRawDatabase === "function"
      ? createTurnCheckpointRecorder({
          db: rt.db.getRawDatabase(),
          dataDir: rt.dataDir,
          sessionId,
          turnId: turnId ?? randomUUID(),
          anchorMessageId: anchorMessageId ?? null,
        })
      : null;
  const canvasFilePath = isLoomiTurn ? "" : projectCanvasFile(rt.canvasRuntimeDir, project.path);
  const activeCanvas = canvasFilePath ? await readActiveCanvas(canvasFilePath).catch(() => null) : null;
  let persistedSuites = rt.activatedBuiltinToolSuites?.get(sessionId);
  if (!isLoomiTurn && !managed && rt.activatedBuiltinToolSuites && !persistedSuites) {
    persistedSuites = new Set();
    rt.activatedBuiltinToolSuites.set(sessionId, persistedSuites);
  }
  const rawToolset = await buildApiWorkspaceToolset({
    access,
    current,
    sessionKey: approvalCacheKey ?? sessionId,
    mcpFetch: electronFetch,
    mcpSignal,
    projectRoot: project.path,
    projectName: project.name,
    loom,
    documentScopes,
    authorizedLocalPaths: sessionAuthorizedPaths,
    readOnlyMountDirs,
    dataDir: rt.dataDir,
    canvasFile: canvasFilePath,
    draftsDir: isLoomiTurn ? "" : rt.draftsDir,
    permissionPolicy,
    runtimeEnv: rt.cachedPreferences.runtimeEnv,
    resolveProxyActive: resolveSystemProxyActive,
    webSearch,
    workflow:
      !isLoomiTurn && !managed && rt.sessionWorkflows
        ? { sessionId, manager: rt.sessionWorkflows }
        : undefined,
    jobs: canMountJobs ? { sessionId, registry: rt.jobRegistry } : undefined,
    collab,
    capabilities: {
      sessionId: !isLoomiTurn && !managed ? sessionId : undefined,
      jobRegistry: !isLoomiTurn && !managed ? rt.jobRegistry : undefined,
      portableRuntime:
        !isLoomiTurn &&
        !managed &&
        !access?.readOnly &&
        !access?.noCommands &&
        !access?.noNetwork &&
        !access?.noExtensions &&
        !access?.noDesktop &&
        !webSearch?.localOnly
          ? rt.portableRuntimeService
          : undefined,
      browserBridge:
        !isLoomiTurn &&
        !managed &&
        !access?.readOnly &&
        !access?.noCommands &&
        !access?.noNetwork &&
        !webSearch?.localOnly
          ? rt.browserBridge
          : undefined,
      transcribeAudioFile: (filePath, opts) => rt.speechService.transcribeAudioFile(filePath, opts),
      savePersonalSkill:
        !access?.readOnly && !access?.noExtensions
          ? (args, toolSignal) => executeSavePersonalSkillTool(rt, args, toolSignal)
          : undefined,
    },
    mcpLoadedTools: rt.mcpLoadedTools,
    deferBuiltinToolSuites: !isLoomiTurn && !managed,
    builtinToolHints: {
      text: trimmed,
      filePaths: [...sessionAuthorizedPaths],
      activeCanvasPath: activeCanvas?.filePath ?? null,
      hasActiveBrowserTab: Boolean(rt.browserBridge && rt.browserBridge.getState().tabWebContentsId !== null),
      persistedSuites,
    },
    review:
      access?.preset === "assist" && modelId
        ? createTaskReviewer({
            ...reviewConnection,
            modelId,
            projectRoot: project.path,
            prompt: trimmed,
            signal,
            current,
            verify,
            ask,
          })
        : undefined,
    authorize: async (permission, connectorSignal, reviewed) => {
      const ctx = toolExecContext.getStore();
      const targetFilePath = permission.file?.path;
      const isOutsideProject =
        ctx?.isOutsideProject ||
        Boolean(targetFilePath && !isContainedPathForPlatform(resolve(targetFilePath), resolvedProjectRoot));
      const gated = applyTaintGateToPermission(taintGuard, ctx?.toolName ?? "", permission, isOutsideProject);
      const granted = await task.authorize(gated, connectorSignal, reviewed);
      if (granted) await verify?.();
      return granted && current();
    },
    onMcpConnectDuration: (ms) => telemetry?.addMcpConnect(ms),
    skills: skillContext.skills,
    cliPlugins: skillContext.cli,
    listMcpServers: async () => {
      const configured = await rt.configStore.listMcpServersWithAuth(providerId);
      try {
        const plugins = await rt.configStore.listPlugins();
        const cuaPlugin = plugins.find(
          (p) =>
            p.id === COMPUTER_USE_PLUGIN_ID &&
            p.enabled &&
            isPluginCompatibleWithEngine(p.engineScope, providerId)
        );
        if (
          !access?.noDesktop &&
          cuaPlugin &&
          !configured.some((s) => s.id === "plugin:veloom.tool.computer-use:cua")
        ) {
          const { ensureComputerUseApprovalBridge } = await import("./ComputerUseApprovalBridge.js");
          const bridge = await ensureComputerUseApprovalBridge(rt);
          const visionEnabled = modelId ? modelSupportsVision(modelId) !== false : true;
          const customCliPath =
            typeof cuaPlugin.settings?.cliCommand === "string" ? cuaPlugin.settings.cliCommand : undefined;
          const cuaServer = await buildManagedComputerUseMcpServer({
            rt,
            sessionId: approvalCacheKey ?? sessionId,
            visionEnabled,
            bridgeEndpoint: bridge.endpoint,
            bridgeToken: bridge.token,
            observerToken: bridge.observerToken,
            customCliPath,
          });
          if (cuaServer) return { servers: [...configured, cuaServer], managedComputerUse: true };
        }
      } catch {
        // Ignore CUA probe failures so non-CUA turns are never blocked.
      }
      return configured;
    },
    onDraft: () => syncNewDraftsFromDisk(rt),
    onBeforeWrite: async (targetPath) => {
      if (checkpointRecorder) await checkpointRecorder.captureBeforeWrite(targetPath).catch(() => {});
    },
    onWrite: (writtenPath) => {
      task.record(writtenPath);
      markAppWritten(rt, writtenPath);
      rt.loomCore?.workspaceSaved?.(writtenPath);
      turnWrittenFiles.push(relative(project.path, writtenPath));
      if (!isLoomiTurn && typeof rt.db?.getRawDatabase === "function") {
        try {
          const sources: LineageSourceInput[] = [];
          for (const [srcPath, scope] of documentScopes.entries()) {
            sources.push({
              path: srcPath,
              revision:
                typeof (scope as { revision?: unknown })?.revision === "string"
                  ? String((scope as { revision?: unknown }).revision)
                  : null,
            });
          }
          for (const [srcPath, meta] of turnReadSources.entries()) {
            sources.push({
              path: srcPath,
              revision: meta.revision,
              ...(meta.range ? { range: meta.range } : {}),
            });
          }
          if (sources.length > 0) {
            recordArtifactLineage(rt.db.getRawDatabase(), {
              sessionId,
              turnId: turnId ?? null,
              outputPath: writtenPath,
              outputRevision: computeSyncRevision(writtenPath),
              sources,
            });
          }
        } catch {
          // non-fatal lineage tracking
        }
      }
    },
    signal,
  });
  const isSideEffectTool = (name: string): boolean =>
    name.startsWith("mcp__") ||
    name === "veloom_run_command" ||
    name === "veloom_run_python" ||
    name === "veloom_session_send_message" ||
    name === "veloom_browser_act";
  const wrapExecuteWithTaint = (inner: typeof rawToolset.executeTool): typeof rawToolset.executeTool => {
    return async (toolName, toolArgs, toolSignal) => {
      const rawPathArg =
        typeof toolArgs.path === "string"
          ? toolArgs.path
          : typeof toolArgs.outputPath === "string"
            ? toolArgs.outputPath
            : typeof toolArgs.filePath === "string"
              ? toolArgs.filePath
              : "";
      const isOutsideProject = Boolean(
        rawPathArg.trim() &&
          !isContainedPathForPlatform(resolve(resolvedProjectRoot, rawPathArg), resolvedProjectRoot)
      );
      const recordReceipt = Boolean(checkpointRecorder && isSideEffectTool(toolName));
      const effectKey = recordReceipt
        ? `${toolName}:${createHash("sha256")
            .update(JSON.stringify(toolArgs ?? {}))
            .digest("hex")
            .slice(0, 16)}`
        : null;
      if (recordReceipt && checkpointRecorder) {
        try {
          checkpointRecorder.recordEffectReceipt({ toolName, effectKey, status: "started" });
        } catch {
          // non-fatal receipt logging
        }
      }
      return await toolExecContext.run({ toolName, isOutsideProject }, async () => {
        try {
          const res = await inner(toolName, toolArgs, toolSignal);
          if (recordReceipt && checkpointRecorder) {
            try {
              checkpointRecorder.recordEffectReceipt({
                toolName,
                effectKey,
                status: res.isError ? "failed" : "succeeded",
                summary: res.outputText?.slice(0, 400) ?? null,
              });
            } catch {
              // non-fatal
            }
          }
          if (!res.isError) {
            if (isUntrustedExternalTool(toolName)) {
              taintGuard.markTainted(toolName);
            }
            if (
              rawPathArg.trim() &&
              (toolName === "read_project_file" ||
                toolName === "veloom_read_document" ||
                toolName === "veloom_read_pdf")
            ) {
              const absRead = resolve(resolvedProjectRoot, rawPathArg.trim());
              const rangeParts: string[] = [];
              if (typeof toolArgs.startLine === "number") {
                rangeParts.push(
                  typeof toolArgs.endLine === "number"
                    ? `L${toolArgs.startLine}-L${toolArgs.endLine}`
                    : `L${toolArgs.startLine}`
                );
              }
              if (typeof toolArgs.pages === "string" && toolArgs.pages.trim()) {
                rangeParts.push(`p${toolArgs.pages.trim()}`);
              }
              if (typeof toolArgs.sheet === "string" && toolArgs.sheet.trim()) {
                rangeParts.push(`sheet=${toolArgs.sheet.trim()}`);
              }
              turnReadSources.set(absRead, {
                revision: res.revision ?? computeSyncRevision(absRead),
                ...(rangeParts.length > 0 ? { range: rangeParts.join(",") } : {}),
              });
            }
          }
          return res;
        } catch (err) {
          if (recordReceipt && checkpointRecorder) {
            try {
              checkpointRecorder.recordEffectReceipt({
                toolName,
                effectKey,
                status: "failed",
                summary: err instanceof Error ? err.message.slice(0, 400) : String(err).slice(0, 400),
              });
            } catch {
              // non-fatal
            }
          }
          throw err;
        }
      });
    };
  };
  const wrappedExecuteTool = wrapExecuteWithTaint(rawToolset.executeTool);
  const origActivateFallbackSearch = rawToolset.activateFallbackSearch;
  const toolset = {
    ...rawToolset,
    executeTool: wrappedExecuteTool,
    activateFallbackSearch: async (svc: Parameters<typeof origActivateFallbackSearch>[0]) => {
      const activated = await origActivateFallbackSearch(svc);
      if (!activated) return null;
      return {
        ...activated,
        executeTool: wrapExecuteWithTaint(activated.executeTool),
      };
    },
    get tools() {
      return typeof rawToolset.getTools === "function" ? rawToolset.getTools() : rawToolset.tools;
    },
    dispose: async () => {
      signal.removeEventListener("abort", onTurnAbortReleaseConstraints);
      releaseSubagentConstraints?.();
      await rawToolset.dispose();
    },
  };

  // Keep static system prompt sections first for LLM prompt-prefix cache stability;
  // dynamic per-turn state (Plan Mode, local-only guidance, deferred catalogs) is appended at the tail.
  systemParts.push(
    `你是 Veloom 本地工作台中的 AI 助手。当前项目名称：${project.name}，项目根目录：${project.path}。`,
    `请尽量直接给出结构清晰的 Markdown 回复；需要读取 PDF（含页码范围、目录书签、AcroForm 表单字段与扫描件 OCR 回退）或对 PDF 进行合并、拆分、抽页、重排旋转删页、加水印页眉页脚、填表与标准审阅批注时优先调用 veloom_read_pdf / veloom_edit_pdf；引用本地文件来源时支持精准锚点链接：PDF 用 [描述](file.pdf#p页码&quote=原文)，Excel 用 [描述](file.xlsx#sheet=表名&cell=C10)，Word 用 [描述](file.docx#block=段号)，PPT 用 [描述](file.pptx#slide=页码)，音视频逐字稿用 [描述](file.md#t=02:05)，代码或文本用 [描述](file.ts#L行号)；读取 Word/Excel/PPT 或分页续读长文件时调用 veloom_read_document 或 read_project_file；需要检索、局部修改项目文件、读取公开网页或运行命令时可调用 search_project_files、edit_project_file、web_fetch、veloom_run_command 及外部 MCP 工具；修改用户正在查看的文档时优先调用 veloom_propose_edit 提交可对比采纳的草稿，修改思维导图 (.vmap) 时优先调用 veloom_propose_mindmap_edit 提交可逐项勾选的修订；需要新建正式 Word/Excel/PPT 成品时调用 veloom_generate_docx / veloom_generate_xlsx / veloom_generate_pptx，需要在保留原格式的前提下修改现有 Excel (.xlsx) 或 Word (.docx) 文件时优先调用 veloom_edit_xlsx / veloom_edit_docx。凡是新建文档、表格、演示、脑图、图表或成组文件夹且用户未明确指定存放目录时，默认统一保存至项目内的「${SPACE_INBOX_DIR_NAME}/」目录。`
  );
  systemParts.push(
    "按照本轮工具清单直接调用可用工具。权限由宿主在执行时核对，不要在聊天中重复询问授权。拒绝后停止相同操作，不通过其他工具绕过。"
  );
  systemParts.push(buildDeliverableReferencePrompt());
  if (!isLoomiTurn && !managed && rt.sessionWorkflows) {
    systemParts.push(buildWorkflowToolsPrompt());
  }
  if (canMountJobs) {
    systemParts.push(buildBackgroundJobsPrompt());
  }
  const canUsePortablePy =
    !isLoomiTurn &&
    !managed &&
    !access?.readOnly &&
    !access?.noCommands &&
    !access?.noNetwork &&
    !access?.noExtensions &&
    !access?.noDesktop &&
    !webSearch?.localOnly;
  if (canUsePortablePy && rt.portableRuntimeService) {
    const pyHint = await rt.portableRuntimeService.buildSystemPromptHint().catch(() => null);
    if (pyHint) systemParts.push(pyHint);
  }
  const canUseBrowserBridge =
    !isLoomiTurn &&
    !managed &&
    !access?.readOnly &&
    !access?.noCommands &&
    !access?.noNetwork &&
    !webSearch?.localOnly;
  if (canUseBrowserBridge && rt.browserBridge) {
    systemParts.push(
      `需要操作需要登录态或动态渲染的真实网页（查后台、填表、筛选导出等）时，可调用 veloom_browser_navigate / veloom_browser_snapshot / veloom_browser_act / veloom_browser_scroll_wait / veloom_browser_extract / veloom_browser_screenshot 协同操控右栏内置浏览器（复用已登录会话，下载自动落盘至「${SPACE_INBOX_DIR_NAME}/」）。遇到登录、扫码、二次验证、人机验证码或支付确认时严禁绕过，必须调用 veloom_browser_request_human 交由用户在右栏完成后继续。`
    );
  }
  systemParts.push(...buildCollabSystemPrompts(collab));
  const workspaceInstructions = await loadWorkspaceInstructions({
    projectRoot: project.path,
    focusPaths: [...sessionAuthorizedPaths],
  }).catch(() => ({ prompt: "", sources: [] }));
  if (workspaceInstructions.prompt) {
    systemParts.push(workspaceInstructions.prompt);
  }
  const customInstructions = rt.cachedPreferences.agent?.customInstructions?.trim();
  if (customInstructions) {
    systemParts.push(`<veloom_user_instructions>\n${customInstructions}\n</veloom_user_instructions>`);
  }
  if (skillContext.catalogPrompt) systemParts.push(skillContext.catalogPrompt);
  const guide = buildSurfaceGuide(skillContext.skills);
  if (guide) systemParts.push(guide);
  if (skillContext.selectedSkillPrompt) systemParts.push(skillContext.selectedSkillPrompt);
  // Dynamic per-turn tail (placed last to maximize upstream prompt prefix cache hits)
  if (access?.readOnly) systemParts.push("本轮只读，不执行命令、修改文件或建立持续关注。");
  if (webSearch?.plan.localOnlyGuidance) {
    systemParts.push(webSearch.plan.localOnlyGuidance);
  }
  if (!isLoomiTurn && !managed && rt.sessionWorkflows) {
    const planPrompt = buildPlanModeSystemPrompt(rt.sessionWorkflows.getPlanMode(sessionId));
    if (planPrompt) systemParts.push(planPrompt);
  }
  if (toolset.mcpCatalogPrompt) {
    systemParts.push(toolset.mcpCatalogPrompt);
  }
  if (toolset.builtinToolsPromptHint) {
    systemParts.push(toolset.builtinToolsPromptHint);
  }
  if (!isLoomiTurn && typeof rt.db?.getRawDatabase === "function") {
    try {
      const rawDb = rt.db.getRawDatabase();
      const candidateOutputs = new Set<string>();
      for (const p of sessionAuthorizedPaths) {
        if (isContainedPathForPlatform(resolve(p), resolvedProjectRoot)) candidateOutputs.add(resolve(p));
      }
      for (const rec of listArtifactLineage(rawDb, { sessionId, limit: 15 })) {
        if (isContainedPathForPlatform(rec.outputPath, resolvedProjectRoot)) {
          candidateOutputs.add(rec.outputPath);
        }
        if (candidateOutputs.size >= 5) break;
      }
      const staleLines: string[] = [];
      for (const outPath of [...candidateOutputs].slice(0, 5)) {
        const report = await checkArtifactStaleness(rawDb, outPath).catch(() => null);
        if (!report?.stale) continue;
        const changed = report.sources
          .filter((s) => s.status !== "unchanged")
          .slice(0, 4)
          .map((s) => `${relative(resolvedProjectRoot, s.sourcePath) || s.sourcePath} (${s.status})`)
          .join(", ");
        if (changed) {
          staleLines.push(`- ${relative(resolvedProjectRoot, outPath) || outPath}: 来源已变更 [${changed}]`);
        }
      }
      if (staleLines.length > 0) {
        systemParts.push(
          `<veloom_artifact_staleness>\n以下既有交付产物的上游来源材料已更新或缺失，如需续改请优先重新核对对应来源：\n${staleLines.join("\n")}\n</veloom_artifact_staleness>`
        );
      }
    } catch {
      // non-fatal staleness check
    }
  }

  return {
    toolset,
    systemParts,
    markExternalTainted: (source: string) => taintGuard.markTainted(source),
  };
}

export function apiPrompt(blocks: ContentBlock[]): ApiChatTurnMessage {
  const images = promptImages(blocks);
  return {
    role: "user",
    content: promptText(blocks),
    images: images.length ? images : undefined,
    materials: promptMaterials(blocks),
  };
}

export function executeDirect(
  rt: MainRuntime,
  model: TurnModel,
  profile: ApiProviderProfile,
  params: {
    chatSessionKey: string;
    systemPrompt: string;
    messages: ApiChatTurnMessage[];
    tools?: ApiToolDefinition[];
    getTools?: () => ApiToolDefinition[];
    resolveDeferredTool?: (name: string) => boolean;
    executeTool?: (
      name: string,
      args: Record<string, unknown>,
      signal?: AbortSignal
    ) => Promise<ApiToolExecResult>;
    nativeSearch?: import("@veloom/acp-gateway").ApiNativeSearchTurnOptions;
    signal: AbortSignal;
    callbacks: ApiTurnCallbacks;
    inbox?: import("@veloom/acp-gateway").TurnInbox;
    abortOnMidStreamSteer?: boolean;
    resolveInboxItemsForModel?: (
      items: readonly import("@veloom/shared/Types.js").TurnInboxItem[]
    ) => Promise<ApiChatTurnMessage | null>;
    onBeforeLlmStep?: (info: { round: number; model: string }) => void | Promise<void>;
    onBeforeToolExecute?: (info: {
      round: number;
      calls: ReadonlyArray<{ id: string; name: string }>;
    }) => void | Promise<void>;
    onInboxClaimed?: (items: readonly import("@veloom/shared/Types.js").TurnInboxItem[]) => unknown;
    fetchImpl?: typeof fetch;
    brief?: boolean;
  }
) {
  const { brief, ...options } = params;
  const baseRounds = brief ? 0 : (rt.cachedPreferences.agent?.maxToolRounds ?? 12);
  const maxParallelToolCalls = rt.cachedPreferences.agentRuntime?.maxParallelToolCalls ?? 6;
  return runApiTurn({
    profile,
    modelId: model.modelId,
    thoughtLevel: model.thoughtLevel,
    toolDispatchBudget: baseRounds,
    cuaToolDispatchBudget: brief ? 0 : Math.max(36, baseRounds),
    maxParallelToolCalls,
    defaultToolTimeoutMs: 120_000,
    injectLatestReminder: !brief,
    locale: rt.cachedPreferences.locale,
    breaker: rt.llmCircuitBreaker,
    fetchImpl: electronFetch,
    ...options,
    ...(brief ? { nativeSearch: { enabled: false, forceDisable: true } } : {}),
  });
}

export async function executeNative({
  rt,
  sessionId,
  project,
  trimmed,
  signal,
  sessionAuthorizedPaths,
  documentScopes,
  entry,
  safeAttachments,
  matters,
  prior,
  requireFullHistory,
  verifyAcp,
  onMaterialProgress,
  concurrentPrompts,
  onPromptStarted,
  instructions,
  strictProjectFiles,
}: TurnInput & {
  entry: LiveSessionEntry;
  safeAttachments: PromptAttachment[];
  prior: MessageRecord[];
  requireFullHistory?: boolean;
  matters?: ChatMatterReferences;
  verifyAcp?: () => void | Promise<void>;
  onMaterialProgress?: import("@veloom/acp-gateway").ApiTurnCallbacks["onMaterialProgress"];
  concurrentPrompts?: ConcurrentPromptTracker;
  onPromptStarted?: () => void;
  instructions?: string;
  strictProjectFiles?: boolean;
}) {
  entry.inTurn = false;
  const connectorTurn = new AbortController();
  entry.currentBlocks = [];
  entry.turnWrittenFiles.clear();
  entry.mediaWorkQueue = Promise.resolve();
  entry.turnScreenshotBudget = createTurnScreenshotBudget();
  entry.lastStageKey = null;
  entry.lastTurnUsage = null;
  emitStage(rt, sessionId, entry, "waiting_response", t("rt.stage.waitingResponse"));

  const commandName = /^\/([^\s/]+)/u.exec(trimmed)?.[1].toLowerCase();
  const nativeCommand = Boolean(commandName && entry.nativeCommands.has(commandName));
  entry.loomInjected = true;

  const skillContext = nativeCommand
    ? null
    : await loadSkillContext(rt.configStore, project.path, trimmed, {
        allowCommands: true,
        providerId: entry.providerId,
        native: true,
        hasReadSkillTool: true,
        attachmentPaths: [...sessionAuthorizedPaths],
      });
  const isLoomiSession =
    project.id.startsWith("loomi:") || sessionId.startsWith("loomi:") || sessionId.startsWith("loomi-scope:");
  const planPrompt =
    !nativeCommand && !isLoomiSession && rt.sessionWorkflows
      ? buildPlanModeSystemPrompt(rt.sessionWorkflows.getPlanMode(sessionId))
      : "";
  const workspaceInstructions = await loadWorkspaceInstructions({
    projectRoot: project.path,
    focusPaths: [...sessionAuthorizedPaths],
  }).catch(() => ({ prompt: "", sources: [] }));
  const workspaceInstHash = workspaceInstructions.prompt
    ? createHash("sha256").update(workspaceInstructions.prompt).digest("hex")
    : "";
  const workbenchGuide = nativeCommand
    ? ""
    : buildAcpWorkbenchGuide({
        projectName: project.name,
        projectPath: project.path,
        isLoomi: isLoomiSession,
        skills: skillContext?.skills ?? [],
      });
  const workbenchGuideHash = workbenchGuide ? createHash("sha256").update(workbenchGuide).digest("hex") : "";
  const customInstructions = rt.cachedPreferences.agent?.customInstructions?.trim();
  const customPrefix =
    !nativeCommand && customInstructions && !entry.customInstructionsInjected
      ? `<veloom_user_instructions>\n${customInstructions}\n</veloom_user_instructions>`
      : "";
  const workspacePrefix =
    !nativeCommand && workspaceInstHash && entry.workspaceInstructionsHash !== workspaceInstHash
      ? workspaceInstructions.prompt
      : "";
  const workbenchPrefix =
    !nativeCommand && workbenchGuideHash && entry.workbenchGuideHash !== workbenchGuideHash
      ? workbenchGuide
      : "";
  const injectedLead = [
    planPrompt,
    workbenchPrefix,
    workspacePrefix,
    customPrefix,
    skillContext?.prompt ?? "",
    buildSurfaceGuide(skillContext?.skills ?? []),
  ]
    .filter(Boolean)
    .join("\n\n");
  const contentBlocks = await buildPromptBlocks(rt, {
    text: trimmed,
    assertInsideProject: strictProjectFiles ? (path, root) => resolveProjectPath(root, path) : undefined,
    attachments: safeAttachments,
    matters,
    projectRoot: project.path,
    projectId: project.id,
    model: entry.configState?.currentModelId ?? undefined,
    loomInjection: [instructions, injectedLead].filter(Boolean).join("\n\n"),
    signal,
    authorizedLocalPaths: sessionAuthorizedPaths,
    requireFullHistory,
    history: !nativeCommand && !entry.handoffInjected ? prior : undefined,
  });

  const file = entry.authorizationFile;
  entry.activeDocumentScopes = documentScopes;
  entry.activeAuthorizedPaths = sessionAuthorizedPaths;
  entry.activeTurnSkills = skillContext?.skills;
  if (file)
    await writeStateJson(file, {
      paths: [...sessionAuthorizedPaths],
      turnId: randomUUID(),
      scopes: Object.fromEntries(documentScopes),
    });
  try {
    const result = await promptNative(
      rt,
      sessionId,
      entry,
      contentBlocks,
      signal,
      async () => {
        if (matters) await matters.assertCurrent();
        await verifyAcp?.();
        entry.connectorTurn = connectorTurn;
        entry.inTurn = true;
      },
      onMaterialProgress,
      concurrentPrompts,
      onPromptStarted
    );
    if (!nativeCommand && !signal.aborted && result.stopReason !== "cancelled") {
      entry.handoffInjected = true;
      if (customPrefix) entry.customInstructionsInjected = true;
      if (workspacePrefix && workspaceInstHash) entry.workspaceInstructionsHash = workspaceInstHash;
      if (workbenchPrefix && workbenchGuideHash) entry.workbenchGuideHash = workbenchGuideHash;
    }
    await entry.mediaWorkQueue.catch(() => {});
    await syncNewDraftsFromDisk(rt);

    return result;
  } finally {
    connectorTurn.abort();
    entry.connectorTurn = undefined;
    await entry.mediaWorkQueue.catch(() => {});
    entry.inTurn = false;
    entry.activeDocumentScopes = undefined;
    entry.activeAuthorizedPaths = undefined;
    entry.activeTurnSkills = undefined;
    if (file) await writeStateJson(file, { paths: [], scopes: {} }).catch(() => entry.client.close());
    if (entry.pendingCloseAfterTurn) {
      entry.pendingCloseAfterTurn = false;
      void closeLiveSession(rt, sessionId).catch(() => {});
    }
  }
}
