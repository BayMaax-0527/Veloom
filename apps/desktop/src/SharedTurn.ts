import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { relative, resolve } from "node:path";
import { executeDirect } from "./DirectModelTurn.js";

export { apiPrompt, executeDirect } from "./DirectModelTurn.js";

import { projectCanvasFile, readActiveCanvas } from "@veloom/shared/CanvasState.js";
import type { DocumentScope } from "@veloom/shared/DocumentReader.js";
import { t } from "@veloom/shared/I18nRuntime.js";
import type { LoomToolCall } from "@veloom/shared/LoomTools";
import { evaluatePrivacySignals, isPrivacyModeEnabled } from "@veloom/shared/PrivacyRouting.js";
import { resolveProjectPath } from "@veloom/shared/ProjectFiles.js";
import { createReversiblePiiShield } from "@veloom/shared/ReversiblePiiShield.js";
import { writeStateJson } from "@veloom/shared/StateFiles.js";
import { applyStreamEventToBlocks } from "@veloom/shared/Timeline.js";
import type { MessageRecord, ProjectRecord, PromptAttachment, SessionRecord } from "@veloom/shared/Types.js";
import { isContainedPathForPlatform } from "@veloom/shared/WinFsHelpers.js";
import { writeAcpTurnAccess } from "./AcpTurnAccess.js";
import type { ConcurrentPromptTracker } from "./AcpTurnSteer.js";
import { registerActiveTurnTaintGuard } from "./ActiveTaintRegistry.js";
import type { BuiltinToolSuiteId } from "./BuiltinToolCatalog.js";
import type { ChatMatterReferences } from "./ChatMatterReferences.js";
import { createTurnScreenshotBudget } from "./CliToolMediaStore.js";
import type { WorkspaceCollabBindings } from "./CollabToolsRegistry.js";
import { extractCrossSessionHopDepth } from "./CrossSessionTools.js";
import { requestDirectPermission } from "./DirectPermission.js";
import type { TurnTelemetryTracker } from "./DirectUsageCounter.js";
import { buildPromptBlocks } from "./MainPromptBuilder.js";
import {
  closeLiveSession,
  electronFetch,
  emitStage,
  getOrCreateTurnInbox,
  type LiveSessionEntry,
  type MainRuntime,
  markAppWritten,
  sendEvent,
  syncNewDraftsFromDisk,
} from "./MainRuntime.js";
import { resolveSystemProxyActive } from "./MainRuntimeSystem.js";
import { promptNative } from "./NativeMaterials.js";
import { hasNativeFileSandbox } from "./OsSandboxRunner.js";
import { executeSavePersonalSkillTool } from "./PersonalSkillTool.js";
import { normalizeMountTable } from "./ProjectMountTable.js";
import { createRehearsal } from "./RehearsalContext.js";
import { continuingReplication, currentReplicationInputs } from "./ReplicationPrompt.js";
import { prepareReplicationTurn } from "./ReplicationTurn.js";
import { computeSyncFileRevision, recordDirectTurnArtifactLineage } from "./SharedTurnLineage.js";
import { loadSkillContext } from "./SkillContext.js";
import { taskAuthorization } from "./TaskAuthorization.js";
import { createTaskReviewer, type ReviewConnection } from "./TaskAutoReview.js";
import { createTurnCheckpointRecorder } from "./TurnCheckpointService.js";
import {
  type AcpPiiUnmasker,
  getAcpPiiUnmasker,
  markSessionPrivacyTainted,
  setAcpPiiUnmasker,
} from "./TurnPrivacyRouter.js";
import {
  applyTaintGateToPermission,
  isUntrustedExternalTool,
  runWithActiveTaintGuard,
  TurnTaintGuard,
} from "./TurnTaintGuard.js";
import { executeOpenWorkbenchViewTool } from "./WorkbenchFocusTool.js";
import {
  assembleAcpPromptLead,
  assembleDirectWorkbenchSystemParts,
  formatToolReadSourceRange,
  listDirectMcpServersWithCua,
} from "./WorkbenchKernelPrompt.js";
import { scheduleBackgroundCatalogRefresh } from "./WorkspaceCatalogDb.js";
import { hasTaskRestrictions } from "./WorkspaceCollabGuard.js";
import { buildApiWorkspaceToolset, type WorkspaceWebSearchBinding } from "./WorkspaceTools.js";

type Workspace = Pick<ProjectRecord, "id" | "name" | "path">;
export type TurnModel = Pick<SessionRecord, "providerId" | "modelId" | "thoughtLevel" | "modeId">;
type TurnInput = {
  materialHistory?: readonly MessageRecord[];
  replicationInputs?: (
    inputMessageId?: string,
    supplements?: string[],
    currentOnly?: boolean
  ) => ReadonlyMap<string, PromptAttachment>;
  selectedSkillId?: string;
  rt: MainRuntime;
  sessionId: string;
  project: Workspace;
  trimmed: string;
  signal: AbortSignal;
  sessionAuthorizedPaths: Set<string>;
  documentScopes: ReadonlyMap<string, DocumentScope>;
};
export type OpenDirectWorkspaceParams = TurnInput & {
  providerId: string;
  connectorScope?: import("./OfficeConnectorTools.js").OfficeConnectorToolRuntime["scope"];
  approvalCacheKey?: string;
  reviewConnection: ReviewConnection;
  turnModel?: TurnModel;
  currentShield?: () => ReturnType<typeof createReversiblePiiShield> | null;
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
  persistedSuites?: Set<BuiltinToolSuiteId>;
  deferBuiltinToolSuites?: boolean;
};

export async function openDirectWorkspace(params: OpenDirectWorkspaceParams) {
  const {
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
    persistedSuites: explicitPersistedSuites,
    deferBuiltinToolSuites,
  } = params;
  const revision = rt.liveSessionRevision;
  const localRevision = rt.sessionRevisions?.get(sessionId);
  const current = () =>
    !signal.aborted &&
    rt.liveSessionRevision === revision &&
    rt.sessionRevisions?.get(sessionId) === localRevision;
  const mcpSignal = rt.extensionConnections.signal;
  const localOnlyTurn = Boolean(webSearch?.localOnly);
  const taskRestricted = hasTaskRestrictions(access);
  const restrictedTurn = taskRestricted || localOnlyTurn;
  const canStartReplication = !access?.readOnly && !access?.noCommands && !access?.noNetwork;
  const skillContext = await loadSkillContext(rt.configStore, project.path, trimmed, {
    canStartReplication,
    selectedSkillId: params.selectedSkillId,
    allowCommands: !restrictedTurn,
    continuation: continuingReplication(rt.goalDriver?.getGoal?.(sessionId)),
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
  const replication = !rt.sessionWorkflows?.getPlanMode?.(sessionId) ? skillContext.replication : undefined;
  // Keep the learning binding for draft validation even when execution cannot start.
  const replica =
    replication && canStartReplication && current()
      ? await prepareReplicationTurn(
          rt,
          sessionId,
          project.path,
          trimmed,
          replication,
          params.replicationInputs ?? (() => new Map()),
          permissionPolicy.protectedFilePatterns,
          signal,
          anchorMessageId,
          params.materialHistory
        )
      : undefined;
  let releaseBindings: (() => void) | null = null;
  let rawToolsetToDispose: Awaited<ReturnType<typeof buildApiWorkspaceToolset>> | null = null;
  try {
    const pythonRunId = replica?.runId ?? turnId ?? randomUUID();
    const localReplication = Boolean(localOnlyTurn && replica);
    const localPython =
      localReplication && hasNativeFileSandbox() && (await rt.portableRuntimeService?.isReady());
    const hasSessionDb = typeof rt.db?.getSession === "function" && typeof rt.db?.listSessions === "function";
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
    const interactive = Boolean((!isLoomiTurn && !managed) || replica);
    const canMountGoal = Boolean(interactive && (!restrictedTurn || replica) && rt.goalDriver);
    const canMountJobs = Boolean(
      interactive &&
        !access?.readOnly &&
        !access?.noCommands &&
        !access?.noNetwork &&
        (!localOnlyTurn || localReplication) &&
        rt.jobRegistry
    );

    // Propagate parent turn's TaskAccess / localOnly restrictions and taint state into SubagentService
    // for the duration of this turn so no subagent launched under this session can escalate privileges.
    const taintGuard = new TurnTaintGuard();
    const activeTaintKeys = [
      sessionId,
      ...(approvalCacheKey && approvalCacheKey !== sessionId ? [approvalCacheKey] : []),
    ];
    const releaseActiveTaintGuard = registerActiveTurnTaintGuard(rt, activeTaintKeys, taintGuard);
    const releaseSubagentConstraints = rt.subagents?.bindTurnConstraints?.(sessionId, {
      ...(access ? { access } : {}),
      ...(localOnlyTurn ? { localOnly: true } : {}),
      preferredProviderId: providerId,
      preferredModelId: modelId ?? params.turnModel?.modelId ?? null,
    });
    const releaseSubagentTaint = rt.subagents?.bindTurnTaintGuard?.(sessionId, taintGuard);
    const onTurnAbortReleaseConstraints = () => {
      releaseBindings?.();
    };
    releaseBindings = () => {
      signal.removeEventListener("abort", onTurnAbortReleaseConstraints);
      releaseActiveTaintGuard();
      releaseSubagentConstraints?.();
      releaseSubagentTaint?.();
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
      ...(canMountGoal
        ? { goal: { sessionId, driver: rt.goalDriver, resumeWaiting: replica?.resumeWaiting } }
        : {}),
    };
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
    let persistedSuites = explicitPersistedSuites ?? rt.activatedBuiltinToolSuites?.get(sessionId);
    if (!isLoomiTurn && !managed && rt.activatedBuiltinToolSuites && !persistedSuites) {
      persistedSuites = new Set();
      rt.activatedBuiltinToolSuites.set(sessionId, persistedSuites);
    }
    const shouldDeferBuiltinSuites =
      deferBuiltinToolSuites ?? (Boolean(explicitPersistedSuites) || (!isLoomiTurn && !managed));
    const rawToolset = await buildApiWorkspaceToolset({
      access,
      current,
      sessionKey: approvalCacheKey ?? sessionId,
      mcpFetch: electronFetch,
      mcpSignal,
      projectRoot: project.path,
      projectName: project.name,
      isCuaKillSwitchTripped: () =>
        Boolean(
          rt.cuaKillSwitchTrippedSessions?.has(sessionId) ||
            (approvalCacheKey && rt.cuaKillSwitchTrippedSessions?.has(approvalCacheKey))
        ),
      loom,
      documentScopes,
      authorizedLocalPaths: sessionAuthorizedPaths,
      readOnlyMountDirs,
      dataDir: rt.dataDir,
      canvasFile: canvasFilePath,
      draftsDir: project.id.startsWith("loomi:") ? "" : rt.draftsDir,
      defaultOfficeDraftMode: project.id.startsWith("loomi:") ? "apply" : undefined,
      permissionPolicy,
      runtimeEnv: rt.cachedPreferences.runtimeEnv,
      resolveProxyActive: resolveSystemProxyActive,
      webSearch,
      workflow:
        interactive && rt.sessionWorkflows
          ? { sessionId, manager: rt.sessionWorkflows, questionsOnly: isLoomiTurn }
          : undefined,
      jobs: canMountJobs ? { sessionId, registry: rt.jobRegistry } : undefined,
      collab,
      capabilities: {
        sessionId: interactive ? sessionId : undefined,
        jobRegistry: canMountJobs ? rt.jobRegistry : undefined,
        get pythonRunId() {
          return replica?.runId ?? pythonRunId;
        },
        pythonInputPaths: replica?.paths,
        replication: replica ? replication?.mode : undefined,
        portableRuntime:
          interactive && (!restrictedTurn || localPython || (replica && !localOnlyTurn))
            ? rt.portableRuntimeService
            : undefined,
        browserBridge:
          !isLoomiTurn &&
          !managed &&
          !access?.readOnly &&
          !access?.noCommands &&
          !access?.noNetwork &&
          !localOnlyTurn
            ? rt.browserBridge
            : undefined,
        transcribeAudioFile: (filePath, opts) => rt.speechService.transcribeAudioFile(filePath, opts),
        officeConnectorRt:
          !access?.noExtensions && !localOnlyTurn && !access?.noNetwork
            ? { configStore: rt.configStore, mailOAuth: rt.mailOAuth, scope: params.connectorScope }
            : undefined,
        openWorkbenchView:
          !isLoomiTurn && !managed
            ? (args) =>
                executeOpenWorkbenchViewTool(args, {
                  rt,
                  sessionId,
                  projectRoot: project.path,
                  permissionPolicy,
                })
            : undefined,
        savePersonalSkill:
          !access?.readOnly && !access?.noExtensions
            ? (args, toolSignal) =>
                executeSavePersonalSkillTool(rt, args, toolSignal, replication, replica?.onReviewed, {
                  sessionId,
                  runId: replica?.runId ?? pythonRunId,
                  loomi: isLoomiTurn,
                  rehearse:
                    replica &&
                    replication?.mode === "replicate" &&
                    params.turnModel &&
                    (!restrictedTurn || localPython || (replica && !localOnlyTurn))
                      ? createRehearsal({
                          rt,
                          replica,
                          sessionId,
                          projectRoot: project.path,
                          localOnly: localOnlyTurn,
                          policy: permissionPolicy,
                          signal: toolSignal ?? signal,
                          model: params.turnModel,
                          shield: params.currentShield?.(),
                          permit: async (permission) => {
                            const ok = await task.authorize(
                              applyTaintGateToPermission(taintGuard, "veloom_run_python", permission),
                              toolSignal ?? signal
                            );
                            if (ok) await verify?.();
                            return ok && current();
                          },
                          async generate(input) {
                            let text = "";
                            await executeDirect(rt, input.model, reviewConnection.profile, {
                              chatSessionKey: input.sessionId,
                              signal: input.signal,
                              tools: input.tools,
                              executeTool: input.execute,
                              systemPrompt:
                                "你在独立的临时工作目录中用内置复刻方法验证候选参数对照表。按原始材料独立计算并实际生成办公成品。用工具核对落盘文件，说明未解决的差异。",
                              messages: [{ role: "user", content: input.prompt }],
                              fetchImpl: reviewConnection.fetchImpl,
                              callbacks: {
                                onTextDelta: (piece) => {
                                  text += piece;
                                },
                                onUsage: reviewConnection.onUsage,
                              },
                            });
                            return text;
                          },
                        })
                      : undefined,
                })
            : undefined,
      },
      mcpLoadedTools: rt.mcpLoadedTools,
      deferBuiltinToolSuites: shouldDeferBuiltinSuites,
      builtinToolHints: {
        text: trimmed,
        filePaths: [...sessionAuthorizedPaths],
        activeCanvasPath: activeCanvas?.filePath ?? null,
        hasActiveBrowserTab: Boolean(
          rt.browserBridge && rt.browserBridge.getState().tabWebContentsId !== null
        ),
        persistedSuites,
        replication: Boolean(replication),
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
          Boolean(
            targetFilePath && !isContainedPathForPlatform(resolve(targetFilePath), resolvedProjectRoot)
          );
        const gated = applyTaintGateToPermission(
          taintGuard,
          ctx?.toolName ?? "",
          permission,
          isOutsideProject
        );
        const granted = await task.authorize(gated, connectorSignal, reviewed);
        if (granted) await verify?.();
        return granted && current();
      },
      onMcpConnectDuration: (ms) => telemetry?.addMcpConnect(ms),
      skills: skillContext.skills,
      skillStore: rt.configStore,
      selectedSkillId: skillContext.replication?.skillId,
      cliPlugins: skillContext.cli,
      listMcpServers: () =>
        listDirectMcpServersWithCua({
          rt,
          providerId,
          modelId,
          sessionKey: approvalCacheKey ?? sessionId,
          noDesktop: access?.noDesktop,
        }),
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
          recordDirectTurnArtifactLineage({
            rawDb: rt.db.getRawDatabase(),
            sessionId,
            turnId,
            writtenPath,
            documentScopes,
            turnReadSources,
          });
        }
      },
      signal,
    });
    rawToolsetToDispose = rawToolset;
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
        const logReceipt = (status: "started" | "succeeded" | "failed", summary?: string | null) => {
          if (!recordReceipt || !checkpointRecorder) return;
          try {
            checkpointRecorder.recordEffectReceipt({ toolName, effectKey, status, summary });
          } catch {
            // non-fatal receipt logging
          }
        };
        logReceipt("started");
        return await runWithActiveTaintGuard(taintGuard, () =>
          toolExecContext.run({ toolName, isOutsideProject }, async () => {
            try {
              const res = await inner(toolName, toolArgs, toolSignal);
              logReceipt(res.isError ? "failed" : "succeeded", res.outputText?.slice(0, 400) ?? null);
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
                  const range = formatToolReadSourceRange(toolArgs);
                  turnReadSources.set(absRead, {
                    revision: res.revision ?? computeSyncFileRevision(absRead),
                    ...(range ? { range } : {}),
                  });
                }
              }
              return res;
            } catch (err) {
              logReceipt(
                "failed",
                err instanceof Error ? err.message.slice(0, 400) : String(err).slice(0, 400)
              );
              throw err;
            }
          })
        );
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
        releaseBindings?.();
        await rawToolset.dispose();
        if (replica) await replica.finish();
        else await rt.portableRuntimeService?.scratch?.finish(sessionId, pythonRunId).catch(() => {});
      },
    };

    const { staticSystemParts: systemParts, dynamicTurnParts } = await assembleDirectWorkbenchSystemParts({
      rt,
      sessionId,
      project,
      resolvedProjectRoot,
      sessionAuthorizedPaths,
      isLoomiTurn,
      managed,
      canMountJobs: canMountJobs && !localOnlyTurn,
      access,
      webSearch,
      // Keep the task instructions and state inside the shielded turn message.
      collab: localReplication ? { ...collab, goal: undefined } : collab,
      skillContext,
      mcpCatalogPrompt: toolset.mcpCatalogPrompt,
      builtinToolsPromptHint: toolset.builtinToolsPromptHint,
      mountedTools: toolset.mountedTools,
    });

    if (replica) dynamicTurnParts.push(replica.prompt);
    if (localReplication)
      dynamicTurnParts.push(
        localPython
          ? "本轮只用已安装的 Python 环境和本期材料，不能联网或装包。长作业用 veloom_job_output 取回。"
          : "本轮禁止联网。便携 Python 环境尚未就绪或本机没有可用的网络隔离，无法执行脚本。请用可用工具继续核对，明确说明未完成的部分。"
      );
    return {
      toolset,
      systemParts,
      dynamicTurnParts,
      replicationPaths: replica?.paths,
      supplement: replica?.supplement,
      taintGuard,
      markExternalTainted: (source: string) => taintGuard.markTainted(source),
      checkpointRecorder,
    };
  } catch (err) {
    releaseBindings?.();
    if (rawToolsetToDispose) await rawToolsetToDispose.dispose().catch(() => {});
    if (replica) await replica.finish().catch(() => {});
    throw err;
  }
}

export async function executeNative({
  materialHistory,
  selectedSkillId,
  replicationInputs,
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
  anchorMessageId,
  prior,
  requireFullHistory,
  verifyAcp,
  onMaterialProgress,
  concurrentPrompts,
  onPromptStarted,
  instructions,
  strictProjectFiles,
  liveSessionKey,
  initialTaintSources,
  enablePiiShield,
  blockRawCloudImages,
}: TurnInput & {
  entry: LiveSessionEntry;
  safeAttachments: PromptAttachment[];
  anchorMessageId?: string | null;
  prior: MessageRecord[];
  requireFullHistory?: boolean;
  matters?: ChatMatterReferences;
  verifyAcp?: () => void | Promise<void>;
  onMaterialProgress?: import("@veloom/acp-gateway").ApiTurnCallbacks["onMaterialProgress"];
  concurrentPrompts?: ConcurrentPromptTracker;
  onPromptStarted?: () => void;
  instructions?: string;
  strictProjectFiles?: boolean;
  liveSessionKey?: string;
  initialTaintSources?: readonly string[];
  enablePiiShield?: boolean;
  blockRawCloudImages?: boolean;
}) {
  entry.inTurn = false;
  entry.turnTaintGuard = new TurnTaintGuard(initialTaintSources);
  const nativeTaintKeys = [
    sessionId,
    ...(liveSessionKey && liveSessionKey !== sessionId ? [liveSessionKey] : []),
    ...(entry.activeEventSessionId ? [entry.activeEventSessionId] : []),
  ];
  const releaseActiveTaintGuard = registerActiveTurnTaintGuard(rt, nativeTaintKeys, entry.turnTaintGuard);
  const connectorTurn = new AbortController();
  entry.currentBlocks = [];
  entry.turnWrittenFiles.clear();
  entry.mediaWorkQueue = Promise.resolve();
  entry.turnScreenshotBudget = createTurnScreenshotBudget();
  entry.lastStageKey = null;
  entry.lastTurnUsage = null;
  emitStage(rt, sessionId, entry, "waiting_response", t("rt.stage.waitingResponse"));

  const commandName = /^\/([^\s/]+)/u.exec(trimmed)?.[1].toLowerCase();
  const nativeCommand = Boolean(
    commandName &&
      commandName !== "replicate" &&
      commandName !== "replay" &&
      entry.nativeCommands.has(commandName)
  );
  entry.loomInjected = true;

  const skillContext = nativeCommand
    ? null
    : await loadSkillContext(rt.configStore, project.path, trimmed, {
        selectedSkillId,
        allowCommands: true,
        providerId: entry.providerId,
        native: true,
        hasReadSkillTool: true,
        continuation: continuingReplication(rt.goalDriver?.getGoal?.(sessionId)),
        attachmentPaths: [...sessionAuthorizedPaths],
      });
  const isLoomiSession =
    project.id.startsWith("loomi:") || sessionId.startsWith("loomi:") || sessionId.startsWith("loomi-scope:");
  const replica =
    skillContext?.replication && !rt.sessionWorkflows?.getPlanMode(sessionId)
      ? await prepareReplicationTurn(
          rt,
          sessionId,
          project.path,
          trimmed,
          skillContext.replication,
          replicationInputs ??
            ((id, supplements, currentOnly) =>
              currentReplicationInputs(
                trimmed,
                safeAttachments,
                prior,
                sessionAuthorizedPaths,
                id,
                supplements,
                currentOnly
              )),
          (await rt.configStore.getPermissionPolicy()).protectedFilePatterns,
          signal,
          anchorMessageId,
          materialHistory
        )
      : undefined;
  let injectedLead = "";
  let customPrefix = "";
  let customInstHash = "";
  let workspacePrefix = "";
  let workspaceInstHash = "";
  let workbenchPrefix = "";
  let workbenchGuideHash = "";
  let outboundBlocks: Awaited<ReturnType<typeof buildPromptBlocks>> = [];
  let acpPiiUnmasker: AcpPiiUnmasker | undefined;
  try {
    ({
      injectedLead,
      customPrefix,
      customInstHash,
      workspacePrefix,
      workspaceInstHash,
      workbenchPrefix,
      workbenchGuideHash,
    } = await assembleAcpPromptLead({
      rt,
      sessionId,
      entry,
      project,
      sessionAuthorizedPaths,
      nativeCommand,
      isLoomiSession,
      replication: Boolean(replica),
      skillContext,
    }));
    const contentBlocks = await buildPromptBlocks(rt, {
      text: trimmed,
      assertInsideProject: strictProjectFiles ? (path, root) => resolveProjectPath(root, path) : undefined,
      attachments: safeAttachments,
      matters,
      projectRoot: project.path,
      projectId: project.id,
      model: entry.configState?.currentModelId ?? undefined,
      loomInjection: [instructions, injectedLead, replica?.prompt].filter(Boolean).join("\n\n"),
      signal,
      authorizedLocalPaths: sessionAuthorizedPaths,
      requireFullHistory,
      history: !nativeCommand && !entry.handoffInjected ? prior : undefined,
    });

    let effectivePiiShield = Boolean(enablePiiShield);
    if (!effectivePiiShield && isPrivacyModeEnabled(rt.cachedPreferences)) {
      const compiledTexts = contentBlocks
        .filter(
          (b): b is Extract<typeof b, { type: "text" }> => b.type === "text" && typeof b.text === "string"
        )
        .map((b) => b.text);
      if (evaluatePrivacySignals({ texts: compiledTexts }).isPrivate) {
        markSessionPrivacyTainted(rt, sessionId);
        effectivePiiShield = true;
      }
    }
    const effectiveBlockImages = Boolean(blockRawCloudImages || effectivePiiShield);
    outboundBlocks = effectiveBlockImages
      ? contentBlocks.map((block) =>
          block.type === "image"
            ? ({
                type: "text",
                text: "[隐私保护：已拦截未脱敏原图发往外部 ACP 模型，请使用本机隐私模型或先手动打码]",
              } as const)
            : block
        )
      : contentBlocks;
    if (effectivePiiShield) {
      const shield = createReversiblePiiShield();
      outboundBlocks = outboundBlocks.map((block) => {
        if (block.type === "text" && typeof block.text === "string" && block.text.length > 0) {
          const res = shield.mask(block.text);
          return res.replacedCount > 0 ? { ...block, text: res.text } : block;
        }
        return block;
      });
      acpPiiUnmasker = {
        shield,
        text: shield.createStreamUnmasker(),
        thought: shield.createStreamUnmasker(),
      };
    }
    setAcpPiiUnmasker(entry, acpPiiUnmasker);
    entry.activeBlockRawCloudImages = effectiveBlockImages;
  } catch (err) {
    releaseActiveTaintGuard();
    setAcpPiiUnmasker(entry, undefined);
    entry.activeBlockRawCloudImages = undefined;
    await replica?.finish().catch(() => {});
    throw err;
  }

  const file = entry.authorizationFile;
  entry.activeDocumentScopes = documentScopes;
  entry.activeAuthorizedPaths = sessionAuthorizedPaths;
  entry.activeTurnSkills = skillContext?.skills;
  entry.activeReplication = replica;
  entry.activePythonRunId = replica?.runId ?? randomUUID();
  try {
    await writeAcpTurnAccess(entry);
    const result = await promptNative(
      rt,
      sessionId,
      entry,
      outboundBlocks,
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
    const finalUnmasker = getAcpPiiUnmasker(entry) ?? acpPiiUnmasker;
    if (finalUnmasker) {
      const tailThought = finalUnmasker.thought.flush();
      if (tailThought) {
        const ev = { type: "thought_delta" as const, sessionId, text: tailThought };
        entry.currentBlocks = applyStreamEventToBlocks(entry.currentBlocks, ev);
        sendEvent(rt, ev);
      }
      const tailText = finalUnmasker.text.flush();
      if (tailText) {
        const ev = { type: "text_delta" as const, sessionId, text: tailText };
        entry.currentBlocks = applyStreamEventToBlocks(entry.currentBlocks, ev);
        sendEvent(rt, ev);
      }
    }
    if (!nativeCommand && !signal.aborted && result.stopReason !== "cancelled") {
      entry.handoffInjected = true;
      if (customPrefix) {
        entry.customInstructionsInjected = true;
        if (customInstHash) entry.customInstructionsHash = customInstHash;
      }
      if (workspacePrefix && workspaceInstHash) entry.workspaceInstructionsHash = workspaceInstHash;
      if (workbenchPrefix && workbenchGuideHash) entry.workbenchGuideHash = workbenchGuideHash;
    }
    await entry.mediaWorkQueue.catch(() => {});
    await syncNewDraftsFromDisk(rt);

    return result;
  } finally {
    connectorTurn.abort();
    releaseActiveTaintGuard();
    entry.connectorTurn = undefined;
    await entry.mediaWorkQueue.catch(() => {});
    entry.inTurn = false;
    setAcpPiiUnmasker(entry, undefined);
    entry.activeBlockRawCloudImages = undefined;
    entry.turnTaintGuard = undefined;
    entry.activeDocumentScopes = undefined;
    entry.activeAuthorizedPaths = undefined;
    entry.activeTurnSkills = undefined;
    entry.activeReplication = undefined;
    if (replica) await replica.finish();
    else if (entry.activePythonRunId)
      await rt.portableRuntimeService?.scratch?.finish(sessionId, entry.activePythonRunId).catch(() => {});
    entry.activePythonRunId = undefined;
    if (file) await writeStateJson(file, { paths: [], scopes: {} }).catch(() => entry.client.close());
    if (entry.pendingCloseAfterTurn) {
      entry.pendingCloseAfterTurn = false;
      void closeLiveSession(rt, liveSessionKey ?? sessionId).catch(() => {});
    }
  }
}
