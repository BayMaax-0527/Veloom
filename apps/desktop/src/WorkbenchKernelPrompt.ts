import { createHash } from "node:crypto";
import { COMPUTER_USE_PLUGIN_ID } from "@veloom/shared/ComputerUseTypes.js";
import { modelSupportsVision } from "@veloom/shared/ModelRegistry.js";
import { SPACE_INBOX_DIR_NAME } from "@veloom/shared/SpaceInbox.js";
import type { TaskAccess } from "@veloom/shared/TaskAccess.js";
import {
  isPluginCompatibleWithEngine,
  type McpServerConfig,
  type ProjectRecord,
  type SkillInfo,
} from "@veloom/shared/Types.js";
import {
  buildDeliverableReferencePrompt,
  buildPlanModeSystemPrompt,
  buildWorkflowToolsPrompt,
} from "./AgentWorkflowTools.js";
import { buildCollabSystemPrompts, type WorkspaceCollabBindings } from "./CollabToolsRegistry.js";
import { buildManagedComputerUseMcpServer } from "./ComputerUseRuntime.js";
import { buildBackgroundJobsPrompt } from "./JobTools.js";
import type { LiveSessionEntry, MainRuntime } from "./MainRuntime.js";
import { buildStaleArtifactPromptSection } from "./SharedTurnLineage.js";
import { buildAcpWorkbenchGuide, buildSurfaceGuide } from "./WorkbenchGuidance.js";
import { buildDirectApiToolVisibilitySupplement } from "./WorkbenchPromptCatalog.js";
import { loadWorkspaceInstructions } from "./WorkspaceInstructionsLoader.js";
import type { WorkspaceWebSearchBinding } from "./WorkspaceTools.js";

export const LOOMI_MANAGED_WORKSPACE_LABEL = "Loomi 临时成果工作区";

type Workspace = Pick<ProjectRecord, "id" | "name" | "path">;

export interface DirectWorkbenchPromptInput {
  rt: MainRuntime;
  sessionId: string;
  project: Workspace;
  resolvedProjectRoot: string;
  sessionAuthorizedPaths: ReadonlySet<string>;
  isLoomiTurn: boolean;
  managed?: boolean;
  canMountJobs: boolean;
  access?: TaskAccess;
  webSearch?: WorkspaceWebSearchBinding;
  collab: WorkspaceCollabBindings;
  skillContext: {
    skills: readonly SkillInfo[];
    catalogPrompt?: string | null;
    selectedSkillPrompt?: string | null;
  };
  mcpCatalogPrompt?: string;
  builtinToolsPromptHint?: string;
  mountedTools?: ReadonlySet<string>;
}

export interface DirectWorkbenchPromptOutput {
  staticSystemParts: string[];
  dynamicTurnParts: string[];
}

/**
 * Assembles the direct-API workbench prompt parts, separating byte-constant
 * static micro-kernel sections (for upstream KV-Cache prefix stability across
 * multi-turn history) from per-turn dynamic hints appended to the final user turn.
 */
export async function assembleDirectWorkbenchSystemParts(
  input: DirectWorkbenchPromptInput
): Promise<DirectWorkbenchPromptOutput> {
  const {
    rt,
    sessionId,
    project,
    resolvedProjectRoot,
    sessionAuthorizedPaths,
    isLoomiTurn,
    managed,
    canMountJobs,
    access,
    webSearch,
    collab,
    skillContext,
    mcpCatalogPrompt,
    builtinToolsPromptHint,
  } = input;

  const isManagedWorkspace = Boolean(managed || project.id.startsWith("loomi:"));
  const staticSystemParts: string[] = [];
  const dynamicTurnParts: string[] = [];

  if (isLoomiTurn) {
    // Byte-constant Loomi workbench header: never embed random managed UUID paths.
    staticSystemParts.push(
      isManagedWorkspace
        ? `当前工作区：${LOOMI_MANAGED_WORKSPACE_LABEL}（应用托管目录，生成的成果不冒充已保存到用户项目）。`
        : `当前工作区：${project.name}（根目录：${project.path}）。`,
      `按本轮工具清单直接调用工作台文件、Office 与 PDF 工具；权限由宿主核对，不要重复询问授权，拒绝后停止不绕过。未指定目录的新建文件默认存至「${SPACE_INBOX_DIR_NAME}/」。`
    );
  } else {
    staticSystemParts.push(
      isManagedWorkspace
        ? `你是 Veloom 本地工作台中的 AI 助手。当前工作区：${LOOMI_MANAGED_WORKSPACE_LABEL}。`
        : `你是 Veloom 本地工作台中的 AI 助手。当前项目名称：${project.name}，项目根目录：${project.path}。`,
      `请尽量直接给出结构清晰的 Markdown 回复；引用本地文件来源时支持精准锚点链接：PDF 用 [描述](file.pdf#p页码&quote=原文)，Excel 用 [描述](file.xlsx#sheet=表名&cell=C10)，Word 用 [描述](file.docx#para=段号)，PPT 用 [描述](file.pptx#slide=页码)，音视频逐字稿用 [描述](file.md#t=02:05)，代码或文本用 [描述](file.ts#L行号)。读取长文档时可分页续读。PDF 阅读支持页码、书签、表单和扫描件 OCR。`,
      "按照本轮工具清单直接调用可用工具。权限由宿主在执行时核对，不要在聊天中重复询问授权。拒绝后停止相同操作，不通过其他工具绕过。",
      ...(!input.mountedTools || input.mountedTools.has("veloom_present_files")
        ? [buildDeliverableReferencePrompt()]
        : [])
    );
  }

  // Loomi mounts tools per turn. Keep its fixed system prefix independent of this selection.
  const catalogParts = isLoomiTurn ? dynamicTurnParts : staticSystemParts;
  catalogParts.push(
    buildDirectApiToolVisibilitySupplement({
      isLoomi: isLoomiTurn,
      managed: isManagedWorkspace,
      mounted: input.mountedTools,
    })
  );
  if (isLoomiTurn && !access?.readOnly) catalogParts.push("需要持续关注事项时调用 veloom_loom_watch。");
  const interactive = (!isLoomiTurn && !managed) || Boolean(collab.goal);
  if (
    interactive &&
    !isLoomiTurn &&
    rt.sessionWorkflows &&
    (!input.mountedTools || input.mountedTools.has("veloom_todo_write"))
  ) {
    staticSystemParts.push(buildWorkflowToolsPrompt());
  }
  if (canMountJobs) {
    staticSystemParts.push(buildBackgroundJobsPrompt());
  }
  const canUsePortablePy =
    input.mountedTools?.has("veloom_run_python") ??
    (interactive &&
      !access?.readOnly &&
      !access?.noCommands &&
      !access?.noNetwork &&
      !access?.noExtensions &&
      !access?.noDesktop &&
      !webSearch?.localOnly);
  if (canUsePortablePy && rt.portableRuntimeService) {
    const pyHint = await rt.portableRuntimeService.buildSystemPromptHint(isLoomiTurn).catch(() => null);
    if (pyHint) staticSystemParts.push(pyHint);
  }
  const canUseBrowserBridge =
    !isLoomiTurn &&
    !managed &&
    !access?.readOnly &&
    !access?.noCommands &&
    !access?.noNetwork &&
    !webSearch?.localOnly;
  if (canUseBrowserBridge && rt.browserBridge) {
    staticSystemParts.push(
      `需要操作需要登录态或动态渲染的真实网页（查后台、填表、筛选导出等）时，可调用 veloom_browser_navigate / veloom_browser_snapshot / veloom_browser_act / veloom_browser_scroll_wait / veloom_browser_extract / veloom_browser_screenshot 协同操控右栏内置浏览器（复用已登录会话，下载自动落盘至「${SPACE_INBOX_DIR_NAME}/」）。遇到登录、扫码、二次验证、人机验证码或支付确认时严禁绕过，必须调用 veloom_browser_request_human 交由用户在右栏完成后继续。`
    );
  }
  staticSystemParts.push(...buildCollabSystemPrompts(collab));

  if (!isManagedWorkspace) {
    const workspaceInstructions = await loadWorkspaceInstructions({
      projectRoot: project.path,
      focusPaths: [...sessionAuthorizedPaths],
    }).catch(() => ({ prompt: "", sources: [] }));
    if (workspaceInstructions.prompt) {
      staticSystemParts.push(workspaceInstructions.prompt);
    }
  }
  const customInstructions = rt.cachedPreferences.agent?.customInstructions?.trim();
  if (customInstructions) {
    staticSystemParts.push(`<veloom_user_instructions>\n${customInstructions}\n</veloom_user_instructions>`);
  }
  if (skillContext.catalogPrompt) staticSystemParts.push(skillContext.catalogPrompt);
  const guide = buildSurfaceGuide(skillContext.skills);
  if (guide) staticSystemParts.push(guide);
  if (skillContext.selectedSkillPrompt) staticSystemParts.push(skillContext.selectedSkillPrompt);

  // Mode & security directives stay in systemPrompt; volatile per-turn hints move to dynamicTurnParts
  // so mid-session tool activation or disk edits never invalidate upstream system + history KV-Cache.
  if (access?.readOnly) staticSystemParts.push("本轮只读，不执行命令、修改文件或建立持续关注。");
  if (webSearch?.plan.localOnlyGuidance) {
    staticSystemParts.push(webSearch.plan.localOnlyGuidance);
  }
  if (!isLoomiTurn && !managed && rt.sessionWorkflows) {
    const planPrompt = buildPlanModeSystemPrompt(rt.sessionWorkflows.getPlanMode(sessionId));
    if (planPrompt) staticSystemParts.push(planPrompt);
  }
  if (mcpCatalogPrompt) {
    staticSystemParts.push(mcpCatalogPrompt);
  }
  if (builtinToolsPromptHint) {
    dynamicTurnParts.push(builtinToolsPromptHint);
  }
  if (!isLoomiTurn && typeof rt.db?.getRawDatabase === "function") {
    const stalePrompt = await buildStaleArtifactPromptSection({
      rawDb: rt.db.getRawDatabase(),
      sessionId,
      resolvedProjectRoot,
      sessionAuthorizedPaths,
    });
    if (stalePrompt) dynamicTurnParts.push(stalePrompt);
  }

  return { staticSystemParts, dynamicTurnParts };
}

export interface AcpPromptLeadResult {
  injectedLead: string;
  customPrefix: string;
  customInstHash: string;
  workspacePrefix: string;
  workspaceInstHash: string;
  workbenchPrefix: string;
  workbenchGuideHash: string;
}

export async function assembleAcpPromptLead(input: {
  rt: MainRuntime;
  sessionId: string;
  entry: LiveSessionEntry;
  project: Workspace;
  sessionAuthorizedPaths: ReadonlySet<string>;
  nativeCommand: boolean;
  isLoomiSession: boolean;
  replication?: boolean;
  skillContext: { prompt?: string | null; skills?: readonly SkillInfo[] } | null;
}): Promise<AcpPromptLeadResult> {
  const {
    rt,
    sessionId,
    entry,
    project,
    sessionAuthorizedPaths,
    nativeCommand,
    isLoomiSession,
    skillContext,
  } = input;
  const isManagedWorkspace = project.id.startsWith("loomi:");
  const planPrompt =
    !nativeCommand && !isLoomiSession && rt.sessionWorkflows
      ? buildPlanModeSystemPrompt(rt.sessionWorkflows.getPlanMode(sessionId), {
          hasExitPlanTool: !entry.activeTaskAccess?.readOnly,
        })
      : "";
  const workspaceInstructions = isManagedWorkspace
    ? { prompt: "", sources: [] }
    : await loadWorkspaceInstructions({
        projectRoot: project.path,
        focusPaths: [...sessionAuthorizedPaths],
      }).catch(() => ({ prompt: "", sources: [] }));
  const workspaceInstHash = workspaceInstructions.prompt
    ? createHash("sha256").update(workspaceInstructions.prompt).digest("hex")
    : "";
  const loomToolsEnabled = isLoomiSession
    ? (rt.cachedPreferences as { loomEnabled?: boolean } | undefined)?.loomEnabled !== false
    : Boolean(
        rt.db?.getSession?.(sessionId)?.loomReferenceEnabled &&
          (rt.cachedPreferences as { loomEnabled?: boolean } | undefined)?.loomEnabled !== false
      );
  const workbenchGuide = nativeCommand
    ? ""
    : buildAcpWorkbenchGuide({
        projectName: isManagedWorkspace ? LOOMI_MANAGED_WORKSPACE_LABEL : project.name,
        projectPath: isManagedWorkspace ? LOOMI_MANAGED_WORKSPACE_LABEL : project.path,
        isLoomi: isLoomiSession,
        managed: isManagedWorkspace,
        replication: input.replication,
        loomToolsEnabled,
        skills: skillContext?.skills ?? [],
      });
  const workbenchGuideHash = workbenchGuide ? createHash("sha256").update(workbenchGuide).digest("hex") : "";
  const customInstructions = rt.cachedPreferences.agent?.customInstructions?.trim();
  const customInstHash = customInstructions
    ? createHash("sha256").update(customInstructions).digest("hex")
    : "";
  const customPrefix =
    !nativeCommand && customInstHash && entry.customInstructionsHash !== customInstHash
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
  return {
    injectedLead,
    customPrefix,
    customInstHash,
    workspacePrefix,
    workspaceInstHash,
    workbenchPrefix,
    workbenchGuideHash,
  };
}

export async function listDirectMcpServersWithCua(input: {
  rt: MainRuntime;
  providerId: string;
  modelId?: string | null;
  sessionKey: string;
  noDesktop?: boolean;
}): Promise<McpServerConfig[] | { servers: McpServerConfig[]; managedComputerUse: true }> {
  const { rt, providerId, modelId, sessionKey, noDesktop } = input;
  const configured = await rt.configStore.listMcpServersWithAuth(providerId);
  try {
    const plugins = await rt.configStore.listPlugins();
    const cuaPlugin = plugins.find(
      (p) =>
        p.id === COMPUTER_USE_PLUGIN_ID &&
        p.enabled &&
        isPluginCompatibleWithEngine(p.engineScope, providerId)
    );
    if (!noDesktop && cuaPlugin && !configured.some((s) => s.id === "plugin:veloom.tool.computer-use:cua")) {
      const { ensureComputerUseApprovalBridge } = await import("./ComputerUseApprovalBridge.js");
      const bridge = await ensureComputerUseApprovalBridge(rt);
      const sessionTokens = bridge.issueSessionTokens(sessionKey);
      const visionEnabled = modelId ? modelSupportsVision(modelId) !== false : true;
      const customCliPath =
        typeof cuaPlugin.settings?.cliCommand === "string" ? cuaPlugin.settings.cliCommand : undefined;
      const cuaServer = await buildManagedComputerUseMcpServer({
        rt,
        sessionId: sessionKey,
        visionEnabled,
        bridgeEndpoint: bridge.endpoint,
        bridgeToken: sessionTokens.controlToken,
        observerToken: sessionTokens.observerToken,
        requireFallbackConfirm: Boolean(rt.cuaKillSwitchTrippedSessions?.has(sessionKey)),
        customCliPath,
      });
      if (cuaServer) return { servers: [...configured, cuaServer], managedComputerUse: true };
    }
  } catch {
    // Ignore CUA probe failures so non-CUA turns are never blocked.
  }
  return configured;
}

export function formatToolReadSourceRange(toolArgs: Record<string, unknown>): string | undefined {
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
  return rangeParts.length > 0 ? rangeParts.join(",") : undefined;
}
