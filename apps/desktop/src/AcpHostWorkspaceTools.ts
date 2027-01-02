import { relative } from "node:path";
import { evaluatePrivacySignals, isPrivacyModeEnabled } from "@veloom/shared/PrivacyRouting.js";
import { createReversiblePiiShield } from "@veloom/shared/ReversiblePiiShield.js";
import type { ProjectRecord } from "@veloom/shared/Types.js";
import { toProjectRelativePosixPath } from "@veloom/shared/WinFsHelpers.js";
import type { HostWorkspaceToolHandler } from "@veloom/workspace-mcp/OfficeWriteApproval.js";
import { writeAcpTurnAccess } from "./AcpTurnAccess.js";
import { executeAgentWorkflowTool, PRESENT_FILES_TOOL_NAME } from "./AgentWorkflowTools.js";
import { executeAudioTranscribeTool } from "./AudioTranscribeTool.js";
import { executeBrowserBridgeTool } from "./BrowserBridgeTools.js";
import { requestDirectPermission } from "./DirectPermission.js";
import { recordDynamicEgressRead, unmaskToolArgsDeep } from "./EgressLedgerService.js";
import { executeBoundGoalTool, GET_GOAL_TOOL_NAME, UPDATE_GOAL_TOOL_NAME } from "./GoalTools.js";
import { executeJobTool } from "./JobTools.js";
import { isLoomiSessionId } from "./LoomiSessionPool.js";
import { syncLiveAcpSessionForPlanMode } from "./MainAcpConfig.js";
import { type LiveSessionEntry, type MainRuntime, markAppWritten } from "./MainRuntime.js";
import { executeOfficeConnectorTool, resolveTurnOfficeConnectorScope } from "./OfficeConnectorTools.js";
import { resolveAuthorizedOfficePath } from "./OfficeDocumentPaths.js";
import { executeOfficeDocumentTool } from "./OfficeDocumentTools.js";
import { executePdfDocumentTool, PDF_EDIT_TOOL_NAME, PDF_READ_TOOL_NAME } from "./PdfDocumentTools.js";
import { executeSavePersonalSkillTool } from "./PersonalSkillTool.js";
import { hasNativeFileSandbox } from "./OsSandboxRunner.js";
import { executePortablePythonTool } from "./PortableRuntimeTools.js";
import { normalizeMountTable } from "./ProjectMountTable.js";
import { createRehearsal } from "./RehearsalContext.js";
import { replicationPythonArgs } from "./ReplicationPrompt.js";
import { loadSkillContext, readSkillInstructions } from "./SkillContext.js";
import {
  getAcpPiiUnmasker,
  hasSessionPrivacyTainted,
  markSessionPrivacyTainted,
  setAcpPiiUnmasker,
} from "./TurnPrivacyRouter.js";
import { applyTaintGateToPermission } from "./TurnTaintGuard.js";
import { hasLocalOnlyTurnMaterial } from "./WebSearchTurnRuntime.js";
import { executeOpenWorkbenchViewTool } from "./WorkbenchFocusTool.js";
import { executeGlobProjectFilesTool } from "./WorkspaceFileSearch.js";
import { executeGitInspectTool } from "./WorkspaceGitTools.js";

export interface AcpHostWorkspaceToolsInput {
  rt: MainRuntime;
  sessionId: string;
  project: Pick<ProjectRecord, "id" | "name" | "path">;
  entry: LiveSessionEntry;
  isLoomi?: boolean;
}

export function createAcpHostWorkspaceToolHandler(
  input: AcpHostWorkspaceToolsInput
): HostWorkspaceToolHandler {
  const { rt, sessionId, project, entry } = input;

  return async (name, rawArgs, reqSignal) => {
    const eventSessionId = entry.activeEventSessionId ?? sessionId;
    const turn = rt.activeTurns.get(eventSessionId) ?? rt.activeTurns.get(sessionId);
    if (
      !entry.inTurn ||
      !turn ||
      turn.signal.aborted ||
      reqSignal.aborted ||
      rt.liveSessions.get(sessionId) !== entry
    ) {
      return { isError: true, outputText: "当前会话不可用或已停止" };
    }
    const signal = AbortSignal.any([turn.signal, reqSignal]);
    const shield = getAcpPiiUnmasker(entry)?.shield;
    const args = shield ? (unmaskToolArgsDeep(shield, rawArgs, 0, name) as typeof rawArgs) : rawArgs;
    const resolveLocalOnlyTurn = async (): Promise<boolean> =>
      Boolean(getAcpPiiUnmasker(entry)) ||
      hasSessionPrivacyTainted(rt, eventSessionId) ||
      hasSessionPrivacyTainted(rt, sessionId) ||
      (await hasLocalOnlyTurnMaterial(rt, project.id));
    const finalize = (res: Awaited<ReturnType<HostWorkspaceToolHandler>>) => {
      if (
        !res.isError &&
        typeof args.path === "string" &&
        /read_document|pdf_read|document_render/.test(name)
      ) {
        recordDynamicEgressRead(
          typeof rt.db?.getRawDatabase === "function" ? rt.db.getRawDatabase() : null,
          {
            sessionId: eventSessionId,
            turnId: entry.activePythonRunId ?? eventSessionId,
            providerId: entry.providerId,
            modelId: entry.configState?.currentModelId ?? null,
          },
          args.path,
          name
        );
      }
      let activeShield = getAcpPiiUnmasker(entry)?.shield;
      if (
        !activeShield &&
        typeof res.outputText === "string" &&
        res.outputText.length > 0 &&
        isPrivacyModeEnabled(rt.cachedPreferences) &&
        evaluatePrivacySignals({ texts: [res.outputText] }).isPrivate
      ) {
        markSessionPrivacyTainted(rt, eventSessionId);
        if (eventSessionId !== sessionId) markSessionPrivacyTainted(rt, sessionId);
        activeShield = createReversiblePiiShield();
        setAcpPiiUnmasker(entry, {
          shield: activeShield,
          text: activeShield.createStreamUnmasker(),
          thought: activeShield.createStreamUnmasker(),
        });
        void writeAcpTurnAccess(entry).catch(() => {});
      }
      let nextRes = res;
      if ((entry.activeBlockRawCloudImages || Boolean(activeShield)) && nextRes.images?.length) {
        const note = `[隐私保护：已拦截 ${nextRes.images.length} 张动态读取的未脱敏原图发往外部 ACP 模型，请使用本机隐私模型或先手动打码]`;
        nextRes = {
          ...nextRes,
          images: undefined,
          outputText: [nextRes.outputText, note].filter(Boolean).join("\n\n"),
        };
      }
      if (typeof nextRes.outputText !== "string" || nextRes.outputText.length === 0) return nextRes;
      return activeShield ? { ...nextRes, outputText: activeShield.mask(nextRes.outputText).text } : nextRes;
    };
    const isLoomi =
      Boolean(input.isLoomi) ||
      isLoomiSessionId(sessionId) ||
      isLoomiSessionId(eventSessionId) ||
      project.id.startsWith("loomi:");
    const taskAccess = entry.activeTaskAccess;
    const isHardReadOnly = Boolean(taskAccess?.readOnly);
    const isPlanMode =
      isHardReadOnly || (!isLoomi && Boolean(rt.sessionWorkflows?.getPlanMode(eventSessionId)));
    const branchRestricted = Array.from(entry.activeDocumentScopes?.values() ?? []).some(
      (scope) => (scope.allowedNodeIds?.length ?? 0) > 0
    );
    const approvalCacheKey = eventSessionId.startsWith("loomi:") ? eventSessionId : sessionId;
    const requireProjectReadApproval = async (
      policy: { autoApproveProjectReads: boolean },
      title: string,
      summary: string,
      permKey: string
    ): Promise<boolean> => {
      if (policy.autoApproveProjectReads !== false) return true;
      const granted = await requestDirectPermission(
        rt,
        eventSessionId,
        applyTaintGateToPermission(entry.turnTaintGuard, name, {
          kind: "read",
          title,
          summary,
          permKey,
          isReadOnly: true,
        }),
        signal,
        approvalCacheKey
      );
      return Boolean(granted && entry.inTurn && !signal.aborted);
    };
    return finalize(
      await (async () => {
        if (name === "glob_project_files") {
          if (branchRestricted) return { isError: true, outputText: "本轮仅授权导图选区，无法浏览项目。" };
          const permissionPolicy = await rt.configStore.getPermissionPolicy();
          if (
            !(await requireProjectReadApproval(
              permissionPolicy,
              "查找项目文件",
              JSON.stringify(args).slice(0, 400),
              `acp_read::glob_project_files::${project.path}`
            ))
          ) {
            return { isError: true, outputText: "查找项目文件未获用户授权" };
          }
          await entry.foregroundHooks?.verify?.();
          return executeGlobProjectFilesTool(project.path, args, {
            dataDir: rt.dataDir,
            protectedFilePatterns: permissionPolicy.protectedFilePatterns,
            signal,
          });
        }

        if (name === "veloom_open_workbench_view") {
          if (isLoomi) {
            return { isError: true, outputText: "当前会话无主工作台右栏视图" };
          }
          const permissionPolicy = await rt.configStore.getPermissionPolicy();
          return executeOpenWorkbenchViewTool(args, {
            rt,
            sessionId: eventSessionId,
            projectRoot: project.path,
            permissionPolicy,
          });
        }

        if (name === "veloom_git_inspect") {
          if (branchRestricted)
            return { isError: true, outputText: "本轮仅授权导图选区，无法查看 Git 状态。" };
          const permissionPolicy = await rt.configStore.getPermissionPolicy();
          if (
            !(await requireProjectReadApproval(
              permissionPolicy,
              "查看项目 Git 状态与差异",
              JSON.stringify(args).slice(0, 400),
              `acp_read::veloom_git_inspect::${project.path}`
            ))
          ) {
            return { isError: true, outputText: "查看项目 Git 状态未获用户授权" };
          }
          return executeGitInspectTool(project.path, args, {
            dataDir: rt.dataDir,
            protectedFilePatterns: permissionPolicy.protectedFilePatterns,
            signal,
          });
        }

        if (name === "veloom_transcribe_audio") {
          if (branchRestricted)
            return { isError: true, outputText: "本轮仅授权导图选区，无法转写其他文件。" };
          const permissionPolicy = await rt.configStore.getPermissionPolicy();
          if (
            !(await requireProjectReadApproval(
              permissionPolicy,
              "转写音视频文件",
              typeof args.path === "string" ? args.path : JSON.stringify(args).slice(0, 400),
              `acp_read::veloom_transcribe_audio::${String(args.path ?? "")}`
            ))
          ) {
            return { isError: true, outputText: "转写音视频文件未获用户授权" };
          }
          const readOnlyMountDirs =
            normalizeMountTable(
              rt.cachedPreferences.projectReadOnlyMounts,
              permissionPolicy.protectedFilePatterns
            )[project.id] ?? [];
          return executeAudioTranscribeTool(args, {
            projectRoot: project.path,
            dataDir: rt.dataDir,
            authorizedLocalPaths: entry.activeAuthorizedPaths,
            readOnlyMountDirs,
            permissionPolicy,
            signal,
            offlineOnly: Boolean(taskAccess?.noNetwork) || (await resolveLocalOnlyTurn()),
            transcribeAudioFile: (filePath, opts) => rt.speechService.transcribeAudioFile(filePath, opts),
          });
        }

        if (
          name === "veloom_mail_list_accounts" ||
          name === "veloom_mail_search" ||
          name === "veloom_mail_read" ||
          name === "veloom_calendar_list_sources" ||
          name === "veloom_calendar_list_events"
        ) {
          if (branchRestricted)
            return { isError: true, outputText: "本轮仅授权导图选区，无法查询外部来源。" };
          if (taskAccess?.noNetwork || taskAccess?.noExtensions || (await resolveLocalOnlyTurn())) {
            return {
              isError: true,
              outputText: "当前会话处于离线、禁用扩展或仅本地处理状态，禁止查询联网邮件或日历连接器。",
            };
          }
          const isReadDataCall =
            name === "veloom_mail_search" ||
            name === "veloom_mail_read" ||
            name === "veloom_calendar_list_events";
          const permissionPolicy = await rt.configStore.getPermissionPolicy();
          const requiresApproval = isReadDataCall || !permissionPolicy.autoApproveProjectReads;
          if (requiresApproval) {
            const granted = await requestDirectPermission(
              rt,
              eventSessionId,
              applyTaintGateToPermission(entry.turnTaintGuard, name, {
                kind: "read",
                title: name.startsWith("veloom_mail_")
                  ? isReadDataCall
                    ? "读取邮箱内容"
                    : "查看已启用邮箱列表"
                  : isReadDataCall
                    ? "读取日历日程"
                    : "查看已启用日历列表",
                summary: JSON.stringify(args).slice(0, 400),
                permKey: `acp_office_connector::${name}`,
                isReadOnly: true,
                onceOnly: false,
                allowSessionRemember: true,
              }),
              signal,
              approvalCacheKey
            );
            if (!granted || !entry.inTurn || signal.aborted) {
              return { isError: true, outputText: "用户已拒绝访问邮箱/日历连接器。" };
            }
          }
          const scope = await resolveTurnOfficeConnectorScope(rt, {
            sessionKey: eventSessionId,
            projectId: project.id,
          });
          const result = await executeOfficeConnectorTool(
            { configStore: rt.configStore, mailOAuth: rt.mailOAuth, scope },
            name,
            args,
            signal
          );
          if (!result.isError && isReadDataCall) {
            entry.turnTaintGuard?.markTainted(name);
          }
          return result;
        }

        if (name === "veloom_document_convert" || name === "veloom_document_recalculate") {
          if (branchRestricted || isPlanMode) {
            return { isError: true, outputText: "当前受限或计划模式下禁止文档转换或重算落盘。" };
          }
          const permissionPolicy = await rt.configStore.getPermissionPolicy();
          const readOnlyMountDirs =
            normalizeMountTable(
              rt.cachedPreferences.projectReadOnlyMounts,
              permissionPolicy.protectedFilePatterns
            )[project.id] ?? [];
          return executeOfficeDocumentTool(name, args, {
            projectRoot: project.path,
            dataDir: rt.dataDir,
            authorizedLocalPaths: entry.activeAuthorizedPaths,
            readOnlyMountDirs,
            permissionPolicy,
            signal,
            permit: async (permission) => {
              if (isPlanMode) return false;
              const granted = await requestDirectPermission(
                rt,
                eventSessionId,
                applyTaintGateToPermission(entry.turnTaintGuard, name, { ...permission, onceOnly: true }),
                signal,
                approvalCacheKey
              );
              if (granted && permission.file?.path) {
                await entry.activeCheckpointRecorder
                  ?.captureBeforeWrite(permission.file.path)
                  .catch(() => {});
              }
              return granted && entry.inTurn && !signal.aborted;
            },
            denied: () => ({ isError: true, outputText: "操作未获用户授权" }),
            onWrite: (writtenPath) => {
              markAppWritten(rt, writtenPath);
              rt.loomCore?.workspaceSaved?.(writtenPath);
              const rel = toProjectRelativePosixPath(project.path, writtenPath);
              if (rel) entry.turnWrittenFiles.add(rel);
            },
          });
        }

        if (
          name === "veloom_run_python" ||
          name === "veloom_save_personal_skill" ||
          name === "veloom_job_output" ||
          name === "veloom_job_kill" ||
          name === "veloom_job_list"
        ) {
          // A warm Loomi CLI keeps the same catalog across turns. Check the current binding on each call.
          const replica = entry.activeReplication;
          const isPlanSafeJobRead = name === "veloom_job_list" || name === "veloom_job_output";
          if (
            (isLoomi && !replica && name !== "veloom_save_personal_skill") ||
            branchRestricted ||
            (isPlanMode && !isPlanSafeJobRead) ||
            (name === "veloom_save_personal_skill" && taskAccess?.noExtensions) ||
            ((name === "veloom_run_python" || name === "veloom_job_kill") &&
              (taskAccess?.noCommands || taskAccess?.noDesktop))
          )
            return { isError: true, outputText: "当前受限会话不可执行该工具。" };
          const localOnly = await resolveLocalOnlyTurn();
          const localReplicationAllowed =
            !localOnly ||
            Boolean(replica && hasNativeFileSandbox() && (await rt.portableRuntimeService?.isReady()));
          if (localOnly && name !== "veloom_save_personal_skill" && !localReplicationAllowed) {
            return {
              isError: true,
              outputText:
                "当前会话包含仅本地处理的敏感材料或隐私护盾，且缺少原生网络隔离沙箱或就绪的离线 Python 环境，已拒绝执行 Python 工具。",
            };
          }
          await entry.foregroundHooks?.verify?.();
          if (name === "veloom_save_personal_skill")
            return executeSavePersonalSkillTool(rt, args, signal, replica?.binding, replica?.onReviewed, {
              sessionId: eventSessionId,
              runId: replica?.runId ?? entry.activePythonRunId,
              loomi: isLoomi,
              rehearse:
                replica?.binding.mode === "replicate" && localReplicationAllowed
                  ? createRehearsal({
                      rt,
                      replica,
                      sessionId: eventSessionId,
                      projectRoot: project.path,
                      localOnly,
                      signal,
                      shield: getAcpPiiUnmasker(entry)?.shield,
                      policy: await rt.configStore.getPermissionPolicy(),
                      model: {
                        providerId: entry.providerId,
                        modelId: entry.configState?.currentModelId ?? null,
                        thoughtLevel: entry.configState?.currentThoughtLevel ?? null,
                        modeId: entry.configState?.currentModeId ?? null,
                      },
                      permit: (permission) =>
                        requestDirectPermission(
                          rt,
                          eventSessionId,
                          applyTaintGateToPermission(entry.turnTaintGuard, "veloom_run_python", permission),
                          signal,
                          approvalCacheKey
                        ),
                      generate: async (task) => (await import("./RehearsalAcp.js")).runRehearsalAcp(task),
                    })
                  : undefined,
            });
          if (name !== "veloom_run_python")
            return executeJobTool(
              name,
              args,
              { sessionId: eventSessionId, registry: rt.jobRegistry },
              signal
            );
          const permissionPolicy = await rt.configStore.getPermissionPolicy();
          return executePortablePythonTool(
            replicationPythonArgs(args, replica?.paths, getAcpPiiUnmasker(entry)?.shield),
            {
              projectRoot: project.path,
              dataDir: rt.dataDir,
              localOnly: Boolean(taskAccess?.noNetwork) || localOnly,
              isCuaKillSwitchTripped: () =>
                Boolean(
                  rt.cuaKillSwitchTrippedSessions?.has(eventSessionId) ||
                    rt.cuaKillSwitchTrippedSessions?.has(sessionId)
                ),
              sessionId: eventSessionId,
              runId: replica?.runId ?? entry.activePythonRunId,
              authorizedLocalPaths: replica?.paths ?? entry.activeAuthorizedPaths,
              sessionAttachmentPaths: entry.activeAuthorizedPaths,
              readOnlyMountDirs: replica
                ? normalizeMountTable(
                    rt.cachedPreferences.projectReadOnlyMounts,
                    permissionPolicy.protectedFilePatterns
                  )[project.id]
                : undefined,
              replication: Boolean(replica),
              rehearsal: replica?.binding.mode === "replicate",
              jobRegistry: rt.jobRegistry,
              runtimeService: rt.portableRuntimeService,
              permissionPolicy,
              signal,
              permit: (permission) =>
                requestDirectPermission(
                  rt,
                  eventSessionId,
                  applyTaintGateToPermission(entry.turnTaintGuard, name, permission),
                  signal,
                  approvalCacheKey
                ),
              denied: () => ({ isError: true, outputText: "操作未获用户授权" }),
              onWrite: (writtenPath) => {
                markAppWritten(rt, writtenPath);
                rt.loomCore?.workspaceSaved?.(writtenPath);
                const rel = toProjectRelativePosixPath(project.path, writtenPath);
                if (rel) entry.turnWrittenFiles.add(rel);
              },
            }
          );
        }
        if (name === "veloom_read_skill") {
          if (taskAccess?.noExtensions) {
            return { isError: true, outputText: "当前会话已禁用扩展与技能读取。" };
          }
          const skillName = typeof args.name === "string" ? args.name.trim() : "";
          if (!skillName) {
            return { isError: true, outputText: "veloom_read_skill 需要提供技能名称 name" };
          }
          try {
            const skills =
              entry.activeTurnSkills && entry.activeTurnSkills.length > 0
                ? entry.activeTurnSkills
                : (
                    await loadSkillContext(rt.configStore, project.path, "", {
                      allowCommands: !taskAccess?.noCommands,
                      providerId: entry.providerId,
                      native: true,
                      hasReadSkillTool: true,
                      continuation: entry.activeReplication?.binding,
                    })
                  ).skills;
            const content = await readSkillInstructions(skills, skillName, {
              store: rt.configStore,
              selectedSkillId: entry.activeReplication?.binding.skillId,
              shard: args.shard,
            });
            return { outputText: content };
          } catch (err) {
            return { isError: true, outputText: err instanceof Error ? err.message : String(err) };
          }
        }

        if (name === "veloom_present") {
          if (!isLoomi || !entry.foregroundHooks?.present) {
            return {
              isError: true,
              outputText: "当前会话未绑定 Loomi 成果暂存通道（veloom_present 仅限活跃 Loomi 回合调用）",
            };
          }
          try {
            await entry.foregroundHooks.verify?.();
          } catch (err) {
            return { isError: true, outputText: err instanceof Error ? err.message : "会话依据已变化" };
          }
          signal.throwIfAborted();
          try {
            const res = await entry.foregroundHooks.present(args);
            return {
              outputText: res.outputText,
              isError: res.isError ?? !res.ok,
            };
          } catch (err) {
            if (signal.aborted) throw err;
            return { isError: true, outputText: err instanceof Error ? err.message : String(err) };
          }
        }

        if (name === "veloom_loomi_settings") {
          if (isHardReadOnly) {
            return { isError: true, outputText: "当前回合受只读访问策略限制，禁止修改设置。" };
          }
          if (!isLoomi || !entry.foregroundHooks?.settings) {
            return {
              isError: true,
              outputText:
                "当前会话未绑定 Loomi 设置通道（veloom_loomi_settings 仅限活跃独立 Loomi 回合调用）",
            };
          }
          try {
            await entry.foregroundHooks.verify?.();
          } catch (err) {
            return { isError: true, outputText: err instanceof Error ? err.message : "会话依据已变化" };
          }
          signal.throwIfAborted();
          try {
            const res = await entry.foregroundHooks.settings(args);
            return {
              outputText: res.outputText,
              isError: res.isError ?? !res.ok,
            };
          } catch (err) {
            if (signal.aborted) throw err;
            return { isError: true, outputText: err instanceof Error ? err.message : String(err) };
          }
        }

        if (branchRestricted) {
          return {
            isError: true,
            outputText: "本轮仅授权查看指定导图分支，无法用其他工具绕过选区读取或编辑原件",
          };
        }

        if (name === PDF_READ_TOOL_NAME || name === PDF_EDIT_TOOL_NAME || name === "veloom_document_render") {
          if (name === PDF_EDIT_TOOL_NAME && isPlanMode) {
            return {
              isError: true,
              outputText:
                "Plan mode is active (read-only research). Draft your plan before editing PDF files.",
            };
          }
          const permissionPolicy = await rt.configStore.getPermissionPolicy();
          signal.throwIfAborted();
          const readOnlyMountDirs =
            normalizeMountTable(
              rt.cachedPreferences.projectReadOnlyMounts,
              permissionPolicy.protectedFilePatterns
            )[project.id] ?? [];

          const authorizedLocalPaths = entry.activeReplication?.paths ?? entry.activeAuthorizedPaths;
          if (name === "veloom_document_render") {
            if (
              !(await requireProjectReadApproval(
                permissionPolicy,
                "查看文档快照",
                typeof args.path === "string" ? args.path : JSON.stringify(args).slice(0, 400),
                `acp_read::veloom_document_render::${String(args.path ?? "")}`
              ))
            ) {
              return { isError: true, outputText: "查看文档快照未获用户授权" };
            }
            await entry.foregroundHooks?.verify?.();
            const replica = entry.activeReplication;
            const lease = replica
              ? await rt.portableRuntimeService?.scratch.acquire(eventSessionId, replica.runId)
              : undefined;
            try {
              signal.throwIfAborted();
              return await executeOfficeDocumentTool(name, args, {
                projectRoot: project.path,
                dataDir: rt.dataDir,
                // Folder attachments expand to individual file grants for this task.
                authorizedLocalPaths,
                readOnlyMountDirs,
                permissionPolicy,
                signal,
                replication: Boolean(replica),
                scratchDir: lease?.dir,
                permit: async () => false,
                denied: () => ({ isError: true, outputText: "文档快照仅读取已授权文件" }),
                onWrite: () => {},
              });
            } finally {
              lease?.release();
            }
          }

          if (name === PDF_READ_TOOL_NAME) {
            const rawPath = typeof args.path === "string" ? args.path.trim() : "";
            let preResolved: { path: string; relativePath: string; insideProject: boolean };
            try {
              preResolved = await resolveAuthorizedOfficePath({
                projectRoot: project.path,
                rawPath,
                mode: "read",
                authorizedLocalPaths,
                readOnlyMountDirs,
                protectedFilePatterns: permissionPolicy.protectedFilePatterns,
                dataDir: rt.dataDir,
              });
            } catch (err) {
              return { isError: true, outputText: err instanceof Error ? err.message : String(err) };
            }
            const approved = await requestDirectPermission(
              rt,
              eventSessionId,
              {
                kind: "read",
                title: "读取 PDF 文档",
                summary: `读取 PDF：${preResolved.relativePath}`,
                permKey: JSON.stringify(["read", project.path, preResolved.path, PDF_READ_TOOL_NAME]),
                isReadOnly: true,
                ...(preResolved.insideProject ? {} : { onceOnly: true }),
              },
              signal,
              approvalCacheKey
            );
            if (!approved) return { isError: true, outputText: "读取 PDF 未获用户授权" };
            await entry.foregroundHooks?.verify?.();
            signal.throwIfAborted();
          }

          const res = await executePdfDocumentTool(name, args, {
            projectRoot: project.path,
            dataDir: rt.dataDir,
            authorizedLocalPaths,
            readOnlyMountDirs,
            permissionPolicy,
            signal,
            permit: async (permission) => {
              if (isPlanMode) return false;
              const relSummary = permission.file?.path
                ? relative(project.path, permission.file.path) || permission.file.path
                : "";
              const granted = await requestDirectPermission(
                rt,
                eventSessionId,
                {
                  ...permission,
                  onceOnly: true,
                  summary: [relSummary, permission.summary].filter(Boolean).join("\n"),
                },
                signal,
                approvalCacheKey
              );
              if (granted) {
                await entry.foregroundHooks?.verify?.();
                if (permission.file?.path) {
                  await entry.activeCheckpointRecorder
                    ?.captureBeforeWrite(permission.file.path)
                    .catch(() => {});
                }
              }
              return granted && entry.inTurn && !signal.aborted;
            },
            denied: () => ({ isError: true, outputText: "操作未获用户授权" }),
            onWrite: (writtenPath) => {
              markAppWritten(rt, writtenPath);
              rt.loomCore?.workspaceSaved?.(writtenPath);
              const rel = toProjectRelativePosixPath(project.path, writtenPath);
              if (rel) entry.turnWrittenFiles.add(rel);
            },
          });
          return { outputText: res.outputText, isError: res.isError };
        }

        if (name === "veloom_todo_write") {
          if (isHardReadOnly) {
            return { isError: true, outputText: "当前回合受只读访问策略限制，禁止修改待办清单。" };
          }
          if (isLoomi || !rt.sessionWorkflows) {
            return { isError: true, outputText: "当前会话未启用会话待办工具" };
          }
          return executeAgentWorkflowTool(
            "veloom_todo_write",
            args,
            { sessionId: eventSessionId, manager: rt.sessionWorkflows },
            { projectRoot: project.path, signal }
          );
        }

        if (name === "veloom_ask_user") {
          if (!rt.sessionWorkflows || (isLoomi && !entry.activeReplication))
            return { isError: true, outputText: "当前会话未启用问答工具" };
          return executeAgentWorkflowTool(
            name,
            args,
            { sessionId: eventSessionId, manager: rt.sessionWorkflows },
            { projectRoot: project.path, signal }
          );
        }

        if (name === "veloom_exit_plan_mode") {
          if (isHardReadOnly) {
            return {
              isError: true,
              outputText: "当前回合受只读访问策略限制，禁止通过 veloom_exit_plan_mode 解除只读状态。",
            };
          }
          if (isLoomi || !rt.sessionWorkflows) {
            return { isError: true, outputText: "当前会话未启用计划审批退出工具" };
          }
          const res = await executeAgentWorkflowTool(
            "veloom_exit_plan_mode",
            args,
            { sessionId: eventSessionId, manager: rt.sessionWorkflows },
            { projectRoot: project.path, signal }
          );
          if (!res.isError && !rt.sessionWorkflows.getPlanMode(eventSessionId)) {
            entry.activePlanMode = false;
            await writeAcpTurnAccess(entry).catch(() => {});
            await syncLiveAcpSessionForPlanMode(rt, eventSessionId, false);
          }
          return { outputText: res.outputText, isError: res.isError };
        }

        if (name === PRESENT_FILES_TOOL_NAME) {
          if (isPlanMode) {
            return {
              isError: true,
              outputText:
                "Plan mode is active (read-only research). Complete execution before presenting deliverables.",
            };
          }
          if (isLoomi || !rt.sessionWorkflows) {
            return { isError: true, outputText: "当前会话未启用成果交付卡" };
          }
          const permissionPolicy = await rt.configStore.getPermissionPolicy();
          signal.throwIfAborted();
          const res = await executeAgentWorkflowTool(
            PRESENT_FILES_TOOL_NAME,
            args,
            { sessionId: eventSessionId, manager: rt.sessionWorkflows },
            {
              projectRoot: project.path,
              permissionPolicy,
              dataDir: rt.dataDir,
              signal,
            }
          );
          return { outputText: res.outputText, isError: res.isError };
        }

        if (name === GET_GOAL_TOOL_NAME || name === "veloom_create_goal" || name === UPDATE_GOAL_TOOL_NAME) {
          if ((isLoomi && !entry.activeReplication) || !rt.goalDriver) {
            return { isError: true, outputText: "当前会话未启用持续目标工具" };
          }
          if ((name === "veloom_create_goal" || name === UPDATE_GOAL_TOOL_NAME) && isPlanMode) {
            return {
              isError: true,
              outputText:
                "Plan mode is active (read-only research). Approve the plan before creating or updating goal state.",
            };
          }
          const res = await executeBoundGoalTool(name, args, {
            resumeWaiting: entry.activeReplication?.resumeWaiting,
            sessionId: eventSessionId,
            driver: rt.goalDriver,
          });
          if (!res.isError && args.resumeRunId && entry.activeReplication) {
            entry.activePythonRunId = entry.activeReplication.runId;
            try {
              await writeAcpTurnAccess(entry);
            } catch (error) {
              turn.abort();
              const { closeLiveSession } = await import("./MainRuntimeEnv.js");
              void closeLiveSession(rt, sessionId).catch(() => {});
              throw error;
            }
          }
          return { outputText: res.outputText, isError: res.isError };
        }

        if (
          name === "veloom_browser_navigate" ||
          name === "veloom_browser_snapshot" ||
          name === "veloom_browser_act" ||
          name === "veloom_browser_scroll_wait" ||
          name === "veloom_browser_extract" ||
          name === "veloom_browser_screenshot" ||
          name === "veloom_browser_request_human"
        ) {
          if (!rt.browserBridge) {
            return { isError: true, outputText: "当前会话未挂载右栏内置浏览器控制器。" };
          }
          if (
            isHardReadOnly ||
            taskAccess?.noCommands ||
            taskAccess?.noNetwork ||
            (await resolveLocalOnlyTurn())
          ) {
            return {
              isError: true,
              outputText: "当前会话处于只读、禁用命令、离线或仅本地隐私模式，禁止操控内置浏览器。",
            };
          }
          const isBrowserReadOnly =
            name === "veloom_browser_snapshot" ||
            name === "veloom_browser_extract" ||
            name === "veloom_browser_screenshot";
          if (isPlanMode && !isBrowserReadOnly) {
            return {
              isError: true,
              outputText:
                "Plan mode is active (read-only research). Only browser snapshot, extract, and screenshot are allowed before plan approval.",
            };
          }
          await entry.foregroundHooks?.verify?.();
          return executeBrowserBridgeTool(name, args, {
            sessionId: eventSessionId,
            projectRoot: project.path,
            bridge: rt.browserBridge,
            signal,
            permit: async (permission) => {
              const granted = await requestDirectPermission(
                rt,
                eventSessionId,
                applyTaintGateToPermission(entry.turnTaintGuard, name, permission),
                signal,
                approvalCacheKey
              );
              return Boolean(granted && entry.inTurn && !signal.aborted);
            },
            denied: () => ({ isError: true, outputText: "操作未获用户授权" }),
          });
        }

        return { isError: true, outputText: `未知工作台宿主工具：${name}` };
      })()
    );
  };
}
