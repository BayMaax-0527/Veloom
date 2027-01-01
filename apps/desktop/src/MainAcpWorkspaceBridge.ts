import { readFile, writeFile } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import type * as acp from "@agentclientprotocol/sdk";
import {
  type AcpClientFsBroker,
  type AcpGatewaySession,
  extractProviderConfigState,
} from "@veloom/acp-gateway";
import { loomTools } from "@veloom/shared/LoomTools.js";
import { evaluatePrivacySignals, isPrivacyModeEnabled } from "@veloom/shared/PrivacyRouting.js";
import { resolveProjectPath } from "@veloom/shared/ProjectFiles.js";
import { createReversiblePiiShield } from "@veloom/shared/ReversiblePiiShield.js";
import { isContainedPath } from "@veloom/shared/SensitivePathRules.js";
import type { McpServerConfig, ProjectRecord, ProviderId } from "@veloom/shared/Types.js";
import { toProjectRelativePosixPath } from "@veloom/shared/WinFsHelpers.js";
import {
  HOST_WORKSPACE_LOOMI_TOOL_NAMES,
  HOST_WORKSPACE_READ_TOOL_NAMES,
  HOST_WORKSPACE_WRITE_TOOL_NAMES,
  OFFICE_TOOL_NAMES,
  openOfficeWriteApproval,
} from "@veloom/workspace-mcp/OfficeWriteApproval.js";
import { createAcpHostWorkspaceToolHandler } from "./AcpHostWorkspaceTools.js";
import { canonicalPathForContainment, classifyToolScope } from "./AcpScopePolicy.js";
import { writeAcpTurnAccess } from "./AcpTurnAccess.js";
import { requestDirectPermission } from "./DirectPermission.js";
import { recordDynamicEgressRead, unmaskToolArgsDeep } from "./EgressLedgerService.js";
import { attachInteractiveMcp } from "./InteractiveMcp.js";
import { scopedTools } from "./LiteTools.js";
import { isLoomiSessionId } from "./LoomiSessionPool.js";
import {
  applyAcpMode,
  buildMcpServersForSession,
  INTERACTIVE_ACP_HOST_TOOLS,
  isPermissiveAcpMode,
  rememberPrePlanAcpMode,
  selectPlanSafeAcpMode,
} from "./MainAcpConfig.js";
import { syncInitialAcpModelWithPolicy } from "./MainAcpGuards.js";
import {
  type LiveSessionEntry,
  type MainRuntime,
  markAppWritten,
  sendEvent,
  syncNewDraftsFromDisk,
} from "./MainRuntime.js";
import {
  detectNativeCuaFromHandshake,
  recordNativeCuaSignal,
  resolveAcpExtraMcpServersWithCua,
} from "./NativeCuaDetector.js";
import { stageOfficeEditDraft } from "./OfficeDraftStaging.js";
import type { createScheduledAcpRelayGuard } from "./ScheduledAcpRelay.js";
import { getAcpPiiUnmasker, markSessionPrivacyTainted, setAcpPiiUnmasker } from "./TurnPrivacyRouter.js";
import { evaluateVeloomHardDeny } from "./VeloomHardDenyGuard.js";

export function resolveAcpWorkspaceHostTools(isLoomiAcp: boolean): {
  hostTools: string;
  boundWorkspaceTools: string[];
} {
  if (isLoomiAcp) {
    return {
      hostTools:
        "skill,pdf_read,pdf_edit,loomi_present,loomi_settings,skill_save,python,jobs,document_render,office_convert,git_inspect,audio_transcribe,mail_calendar,ask_user,goal,project_glob,browser",
      boundWorkspaceTools: [
        ...OFFICE_TOOL_NAMES,
        ...loomTools.map((tool) => tool.name),
        ...HOST_WORKSPACE_READ_TOOL_NAMES,
        ...HOST_WORKSPACE_WRITE_TOOL_NAMES,
        ...HOST_WORKSPACE_LOOMI_TOOL_NAMES,
        "veloom_read_document",
        "veloom_get_canvas_selection",
      ],
    };
  }
  return {
    hostTools: INTERACTIVE_ACP_HOST_TOOLS,
    boundWorkspaceTools: [
      ...OFFICE_TOOL_NAMES,
      ...loomTools.map((tool) => tool.name),
      ...HOST_WORKSPACE_READ_TOOL_NAMES,
      ...HOST_WORKSPACE_WRITE_TOOL_NAMES,
      "veloom_read_document",
      "veloom_get_canvas_selection",
      "veloom_propose_edit",
      "veloom_propose_mindmap_edit",
    ],
  };
}

export function matchesWarmAcpSessionBase(input: {
  existing: LiveSessionEntry | undefined;
  deferredReload: boolean;
  providerId: ProviderId;
  projectPath: string;
  modelId: string | null | undefined;
  requestedForegroundMode: string | null;
  isForeground: boolean;
  effectiveWantedMode: string | null | undefined;
  planModeActive: boolean;
  mcpHeaderKey: string;
}): boolean {
  const { existing } = input;
  return Boolean(
    existing &&
      !input.deferredReload &&
      existing.providerId === input.providerId &&
      existing.projectPath === input.projectPath &&
      (!input.modelId ||
        input.modelId === "default" ||
        existing.configState.currentModelId === input.modelId) &&
      (!input.isForeground ||
        (existing.requestedForegroundMode ?? null) === (input.requestedForegroundMode ?? null)) &&
      (!input.effectiveWantedMode || existing.configState.currentModeId === input.effectiveWantedMode) &&
      !(input.planModeActive && isPermissiveAcpMode(existing.configState.currentModeId)) &&
      existing.client.isConnected &&
      existing.mcpHeaderKey === input.mcpHeaderKey &&
      (!existing.mcpRelayAlive || existing.mcpRelayAlive())
  );
}

export interface OpenAcpWorkspaceBridgeInput {
  rt: MainRuntime;
  sessionId: string;
  providerId: ProviderId;
  cliPath?: string | null;
  modelId: string | null | undefined;
  project: { id: string; path: string; name: string };
  entry: LiveSessionEntry;
  client: AcpGatewaySession;
  initialized: acp.InitializeResponse;
  extraMcpServers?: readonly acp.McpServer[];
  env: Record<string, string | undefined>;
  configuredServers: McpServerConfig[];
  extensionSignal: AbortSignal;
  turnSignal?: AbortSignal;
  officeGuard: ReturnType<typeof createScheduledAcpRelayGuard>;
  isForeground: boolean;
  staged: boolean;
  hasSessionOverride: boolean;
  persistedAcpId: string;
}

export interface OpenedAcpWorkspaceSession {
  sessionId: string;
  configOptions?: acp.SessionConfigOption[] | null;
  modes?: acp.SessionModeState | null;
}

export async function openAcpWorkspaceBridge(
  input: OpenAcpWorkspaceBridgeInput
): Promise<OpenedAcpWorkspaceSession> {
  const {
    rt,
    sessionId,
    providerId,
    cliPath,
    modelId,
    project,
    entry,
    client,
    initialized,
    extraMcpServers,
    env,
    configuredServers,
    extensionSignal,
    turnSignal,
    officeGuard,
    isForeground,
    staged,
    hasSessionOverride,
    persistedAcpId,
  } = input;

  const extraMcpWithCua = await resolveAcpExtraMcpServersWithCua({
    rt,
    providerId,
    cliPath,
    sessionId,
    modelId: modelId ?? null,
    agentCapabilities: initialized.agentCapabilities,
    extraMcpServers: extraMcpServers ?? [],
    env,
  });

  const isLoomiAcp = Boolean(isForeground || isLoomiSessionId(sessionId) || project.id.startsWith("loomi:"));
  const maskSessionBridgeOutput = async (rawText: string) => {
    const eventSessionId = entry.activeEventSessionId ?? sessionId;
    let activeShield = getAcpPiiUnmasker(entry)?.shield;
    if (
      !activeShield &&
      rawText &&
      isPrivacyModeEnabled(rt.cachedPreferences) &&
      evaluatePrivacySignals({ texts: [rawText] }).isPrivate
    ) {
      markSessionPrivacyTainted(rt, eventSessionId);
      if (eventSessionId !== sessionId) markSessionPrivacyTainted(rt, sessionId);
      activeShield = createReversiblePiiShield();
      setAcpPiiUnmasker(entry, {
        shield: activeShield,
        text: activeShield.createStreamUnmasker(),
        thought: activeShield.createStreamUnmasker(),
      });
      await writeAcpTurnAccess(entry).catch(() => {});
    }
    return {
      text: activeShield && rawText ? activeShield.mask(rawText).text : rawText,
      shieldActive: Boolean(activeShield),
      blockRawCloudImages: Boolean(entry.activeBlockRawCloudImages || activeShield),
    };
  };
  const approval = await openOfficeWriteApproval(
    async (target, disconnected, summary) => {
      const eventSessionId = entry.activeEventSessionId ?? sessionId;
      if (
        entry.activeTaskAccess?.readOnly ||
        (!isLoomiSessionId(eventSessionId) && rt.sessionWorkflows?.getPlanMode(eventSessionId))
      ) {
        return false;
      }
      const turn = rt.activeTurns.get(eventSessionId) ?? rt.activeTurns.get(sessionId);
      if (!turn || !entry.inTurn || turn.signal.aborted) return false;
      const path = await resolveProjectPath(project.path, target, true);
      const signal = AbortSignal.any([turn.signal, disconnected]);
      const relTarget = relative(project.path, path);
      const granted = await requestDirectPermission(
        rt,
        eventSessionId,
        {
          kind: "edit",
          title: "写入 Office 文件",
          onceOnly: true,
          summary: [relTarget, summary].filter(Boolean).join("\n"),
          permKey: `office_edit::${relTarget}`,
        },
        signal
      );
      if (granted) {
        await entry.foregroundHooks?.verify?.();
        await entry.activeCheckpointRecorder?.captureBeforeWrite(path).catch(() => {});
      }
      return granted;
    },
    (writtenPath) => {
      markAppWritten(rt, writtenPath);
      rt.loomCore?.workspaceSaved?.(writtenPath);
      const rel = toProjectRelativePosixPath(project.path, writtenPath);
      if (rel) entry.turnWrittenFiles.add(rel);
    },
    async (name, query) => {
      const eventSessionId = entry.activeEventSessionId ?? sessionId;
      const turn = rt.activeTurns.get(eventSessionId) ?? rt.activeTurns.get(sessionId);
      if (!entry.inTurn || !turn || rt.liveSessions.get(sessionId) !== entry)
        throw new Error("当前会话不可用");
      if (
        name === "veloom_loom_watch" &&
        (entry.activeTaskAccess?.readOnly ||
          (!isLoomiSessionId(eventSessionId) &&
            !isLoomiSessionId(sessionId) &&
            (rt.sessionWorkflows?.getPlanMode(eventSessionId) ||
              rt.sessionWorkflows?.getPlanMode(sessionId))))
      ) {
        throw new Error("计划模式或只读模式下禁止创建或修改脉络关注（veloom_loom_watch）。");
      }
      const activeShield = getAcpPiiUnmasker(entry)?.shield;
      const cleanQuery = activeShield ? activeShield.unmask(query) : query;
      const rawAnswer = await (
        entry.foregroundHooks?.loom ?? scopedTools(rt, project.id, sessionId, turn.signal)
      )(name, cleanQuery);
      const masked = await maskSessionBridgeOutput(rawAnswer);
      return masked.text;
    },
    createAcpHostWorkspaceToolHandler({ rt, sessionId, project, entry, isLoomi: isLoomiAcp }),
    project.id.startsWith("loomi:")
      ? undefined
      : async (stageReq, reqSignal) => {
          const eventSessionId = entry.activeEventSessionId ?? sessionId;
          const turn = rt.activeTurns.get(eventSessionId) ?? rt.activeTurns.get(sessionId);
          if (!entry.inTurn || !turn || turn.signal.aborted || reqSignal.aborted) {
            return { isError: true, outputText: "当前会话不可用或已停止" };
          }
          if (entry.activeTaskAccess?.readOnly || rt.sessionWorkflows?.getPlanMode(eventSessionId)) {
            return { isError: true, outputText: "计划模式或只读模式下禁止修改 Office 文档。" };
          }
          const activeShield = getAcpPiiUnmasker(entry)?.shield;
          const cleanReq = activeShield
            ? (unmaskToolArgsDeep(activeShield, stageReq, 0, stageReq.tool) as typeof stageReq)
            : stageReq;
          const permissionPolicy = await rt.configStore.getPermissionPolicy();
          const res = await stageOfficeEditDraft({
            tool: cleanReq.tool,
            rawPath: cleanReq.path,
            ops: cleanReq.ops,
            rationale: cleanReq.rationale,
            projectRoot: project.path,
            draftsDir: rt.draftsDir,
            dataDir: rt.dataDir,
            documentScopes: entry.activeDocumentScopes,
            permissionPolicy,
            signal: AbortSignal.any([turn.signal, reqSignal]),
            onDraftProposed: async () => {
              await syncNewDraftsFromDisk(rt);
            },
          });
          return { outputText: res.outputText, isError: Boolean(res.isError) };
        },
    async (shieldReq) => {
      if (shieldReq.op === "mask_output") {
        return maskSessionBridgeOutput(shieldReq.text);
      }
      const activeShield = getAcpPiiUnmasker(entry)?.shield;
      return {
        args: activeShield
          ? unmaskToolArgsDeep(activeShield, shieldReq.args, 0, shieldReq.tool)
          : shieldReq.args,
        shieldActive: Boolean(activeShield),
        blockRawCloudImages: Boolean(entry.activeBlockRawCloudImages || activeShield),
      };
    }
  );
  entry.closeSessionBridges = approval.close;

  const { hostTools, boundWorkspaceTools } = resolveAcpWorkspaceHostTools(isLoomiAcp);
  const loomGlobalEnabled =
    (rt.cachedPreferences as { loomEnabled?: boolean } | undefined)?.loomEnabled !== false;
  const loomToolsEnabled = isLoomiAcp
    ? loomGlobalEnabled
    : Boolean(rt.db?.getSession?.(sessionId)?.loomReferenceEnabled && loomGlobalEnabled);
  const mcpServers = await buildMcpServersForSession(rt, project, undefined, approval.endpoint, {
    authorizationFile: entry.authorizationFile,
    extraMcpServers: extraMcpWithCua,
    loomToolsEnabled,
    hostTools,
  });
  const relay = await attachInteractiveMcp(
    rt,
    sessionId,
    entry,
    configuredServers,
    extensionSignal,
    turnSignal
  );
  if (relay?.toolNames.length) mcpServers.push(relay.definition);

  const installedSkills = await rt.configStore.listSkills(project.path, providerId);
  const canonicalProject = canonicalPathForContainment(project.path) ?? project.path;
  const canonicalDataDir = canonicalPathForContainment(rt.dataDir) ?? rt.dataDir;
  // Never leak rt.dataDir or out-of-workspace skill directories into ACP additionalDirectories.
  // Plugin/global skills are read safely via the veloom_read_skill MCP tool without widening CLI FS scope.
  const additionalDirectories = [
    ...new Set(
      installedSkills
        .filter((skill) => skill.kind !== "replication")
        .map((skill) => dirname(skill.path))
        .filter((dir) => {
          const canonical = canonicalPathForContainment(dir);
          if (!canonical) return false;
          if (isContainedPath(canonical, canonicalDataDir) && !isContainedPath(canonical, canonicalProject)) {
            return false;
          }
          return isContainedPath(canonical, canonicalProject);
        })
    ),
  ];
  const capabilities = initialized.agentCapabilities?.mcpCapabilities;
  const unsupported: string[] = [];
  const supportedServers = mcpServers.filter((server) => {
    if (!("type" in server)) return true;
    if (capabilities?.[server.type]) return true;
    unsupported.push(`${server.name}（${server.type}）`);
    return false;
  });
  if (unsupported.length) {
    sendEvent(rt, {
      type: "notice",
      sessionId,
      severity: "warning",
      title: "引擎不支持部分 MCP 传输方式",
      description: unsupported.join("、"),
    });
  }

  let created: OpenedAcpWorkspaceSession | null = null;
  if (
    !isForeground &&
    !staged &&
    !hasSessionOverride &&
    persistedAcpId &&
    initialized.agentCapabilities?.loadSession === true
  ) {
    try {
      const loaded = await client.loadSession({
        sessionId: persistedAcpId,
        cwd: project.path,
        mcpServers: supportedServers,
      });
      created = {
        sessionId: persistedAcpId,
        configOptions: loaded.configOptions,
        modes: loaded.modes,
      };
      entry.handoffInjected = true;
    } catch {
      created = null;
    }
  }
  if (!created) {
    created = await client.createSession({
      cwd: project.path,
      mcpServers: supportedServers,
      additionalDirectories,
    });
  }

  const sessionCua = detectNativeCuaFromHandshake({
    agentCapabilities: initialized.agentCapabilities,
    configOptions: created.configOptions,
    modes: created.modes,
  });
  if (sessionCua.detected) {
    void recordNativeCuaSignal({
      dataDir: rt.dataDir,
      providerId,
      cliPath,
      hasNativeCua: true,
      source: sessionCua.source ?? "handshake",
    });
  }

  officeGuard.bind(created.sessionId, "veloom-workspace", boundWorkspaceTools);
  if (relay) officeGuard.bind(created.sessionId, relay.definition.name, relay.toolNames);
  return created;
}

export async function syncInitialAcpSessionPreferences(input: {
  rt: MainRuntime;
  sessionId: string;
  providerId: ProviderId;
  modelId: string | null | undefined;
  thoughtLevel: string | null | undefined;
  modeId: string | null | undefined;
  isForeground: boolean;
  planModeActive: boolean;
  initialConfigOptions?: acp.SessionConfigOption[] | null;
  entry: LiveSessionEntry;
  client: AcpGatewaySession;
}): Promise<void> {
  const {
    rt,
    sessionId,
    providerId,
    modelId,
    thoughtLevel,
    modeId,
    isForeground,
    planModeActive,
    entry,
    client,
  } = input;
  await syncInitialAcpModelWithPolicy({
    providerId,
    requestedModelId: modelId,
    initialConfigOptions: input.initialConfigOptions,
    entry,
  });
  if (
    thoughtLevel &&
    entry.configState.thoughtConfigId &&
    thoughtLevel !== entry.configState.currentThoughtLevel
  ) {
    try {
      const updated = await client.setConfigOption(entry.configState.thoughtConfigId, thoughtLevel);
      entry.configState = extractProviderConfigState(
        providerId,
        updated.configOptions,
        undefined,
        entry.configState
      );
    } catch {
      // keep default if thought level not valid for selected model
    }
  }
  const desiredModeId = isForeground
    ? (modeId ?? null)
    : (modeId ?? rt.cachedPreferences.defaultModesByProvider?.[providerId] ?? null);
  if (planModeActive) {
    rememberPrePlanAcpMode(rt, sessionId, desiredModeId ?? entry.configState.currentModeId, providerId);
    const safeMode = selectPlanSafeAcpMode(entry.configState.modes, entry.configState.currentModeId);
    const candidateMode = desiredModeId && !isPermissiveAcpMode(desiredModeId) ? desiredModeId : safeMode;
    if (
      candidateMode &&
      candidateMode !== entry.configState.currentModeId &&
      entry.configState.modes?.some((option) => option.value === candidateMode)
    ) {
      await applyAcpMode(entry, candidateMode);
    }
    if (isPermissiveAcpMode(entry.configState.currentModeId)) {
      throw new Error("计划模式下禁止使用自动或完全访问授权模式，请先关闭计划模式或切换为只读/询问模式。");
    }
  } else if (
    desiredModeId &&
    (modeId || entry.configState.modes?.some((option) => option.value === desiredModeId))
  ) {
    await applyAcpMode(entry, desiredModeId);
  }
}

/**
 * Builds a bounded ACP `fs/read_text_file` & `fs/write_text_file` broker for protocol-compliant
 * ACP CLIs so reads/writes stay inside Veloom's workspace boundary and hard-deny redlines.
 */
export function createAcpFsBroker(input: {
  rt: MainRuntime;
  sessionId: string;
  project: Pick<ProjectRecord, "id" | "name" | "path">;
  entry: LiveSessionEntry;
}): AcpClientFsBroker {
  const { rt, sessionId, project, entry } = input;
  const bindTurn = (eventId: string, signal?: AbortSignal) => {
    const current = () => rt.activeTurns.get(eventId) ?? rt.activeTurns.get(sessionId);
    const turn = current();
    return (path?: string) => {
      signal?.throwIfAborted();
      if (
        !turn ||
        !entry.inTurn ||
        turn.signal.aborted ||
        current() !== turn ||
        (entry.activeEventSessionId ?? sessionId) !== eventId
      )
        throw new Error("当前请求所属的回合已结束");
      if (path) {
        const canonPath = canonicalPathForContainment(path) ?? path;
        const directMatch = entry.activeDocumentScopes?.get(path)?.allowedNodeIds?.length;
        const canonMatch = entry.activeDocumentScopes?.get(canonPath)?.allowedNodeIds?.length;
        if (directMatch || canonMatch) {
          throw new Error("此文档仅授权所选分支，请通过 veloom_read_document 读取选区");
        }
        if (entry.activeDocumentScopes) {
          for (const [scopeKey, scopeVal] of entry.activeDocumentScopes.entries()) {
            if (!scopeVal.allowedNodeIds?.length) continue;
            if ((canonicalPathForContainment(scopeKey) ?? scopeKey) === canonPath) {
              throw new Error("此文档仅授权所选分支，请通过 veloom_read_document 读取选区");
            }
          }
        }
      }
    };
  };
  return {
    readTextFile: async (params, signal) => {
      const eventSessionId = entry.activeEventSessionId ?? sessionId;
      const ensureCurrent = bindTurn(eventSessionId, signal);
      ensureCurrent();
      const policy = await rt.configStore.getPermissionPolicy();
      const hardDeny = evaluateVeloomHardDeny({
        kind: "read",
        changedPaths: [params.path],
        projectRoot: project.path,
        dataDir: rt.dataDir,
        protectedFilePatterns: policy.protectedFilePatterns,
      });
      if (hardDeny.deny) {
        throw new Error(hardDeny.reason);
      }
      const scope = classifyToolScope({
        kind: "read",
        changedPaths: [params.path],
        projectRoot: project.path,
        trustedExternalReadDirs: policy.trustedExternalReadDirs,
      });
      let targetPath = scope.resolvedPaths[0];
      const needsExplicitReadConfirm =
        (scope.scope !== "in_workspace_read" && scope.scope !== "trusted_external_read") ||
        (scope.scope === "in_workspace_read" && policy.autoApproveProjectReads === false);
      if (needsExplicitReadConfirm) {
        const granted = await requestDirectPermission(
          rt,
          eventSessionId,
          {
            kind: "read",
            title: scope.scope === "in_workspace_read" ? "读取工作区文件" : "读取工作区外文件",
            onceOnly: true,
            summary: params.path,
            permKey: `acp_fs_read::${params.path}`,
          },
          signal
        );
        if (!granted) {
          throw new Error("未获授权读取目标文件");
        }
        const resolvedRel = resolve(project.path, params.path);
        targetPath = canonicalPathForContainment(resolvedRel) ?? resolvedRel;
      }
      if (!targetPath) throw new Error("无法解析目标文件路径");
      ensureCurrent(targetPath);
      const raw = await readFile(targetPath, "utf8");
      ensureCurrent(targetPath);
      const sliced =
        params.line != null || params.limit != null
          ? (() => {
              const lines = raw.split(/\r?\n/);
              const startIdx = Math.max(0, Math.trunc(params.line ?? 1) - 1);
              const endIdx =
                params.limit == null ? lines.length : startIdx + Math.max(0, Math.trunc(params.limit));
              return lines.slice(startIdx, endIdx).join("\n");
            })()
          : raw;
      let activeShield = getAcpPiiUnmasker(entry)?.shield;
      if (
        !activeShield &&
        sliced.length > 0 &&
        isPrivacyModeEnabled(rt.cachedPreferences) &&
        evaluatePrivacySignals({ texts: [sliced] }).isPrivate
      ) {
        markSessionPrivacyTainted(rt, eventSessionId);
        if (eventSessionId !== sessionId) markSessionPrivacyTainted(rt, sessionId);
        activeShield = createReversiblePiiShield();
        setAcpPiiUnmasker(entry, {
          shield: activeShield,
          text: activeShield.createStreamUnmasker(),
          thought: activeShield.createStreamUnmasker(),
        });
      }
      recordDynamicEgressRead(
        typeof rt.db?.getRawDatabase === "function" ? rt.db.getRawDatabase() : null,
        {
          sessionId: eventSessionId,
          turnId: entry.activePythonRunId ?? eventSessionId,
          providerId: entry.providerId,
          modelId: entry.configState?.currentModelId ?? null,
        },
        targetPath,
        "acp_fs_read"
      );
      return { content: activeShield && sliced ? activeShield.mask(sliced).text : sliced };
    },
    writeTextFile: async (params, signal) => {
      const eventSessionId = entry.activeEventSessionId ?? sessionId;
      const ensureCurrent = bindTurn(eventSessionId, signal);
      ensureCurrent();
      if (
        entry.activeTaskAccess?.readOnly ||
        (!isLoomiSessionId(eventSessionId) && rt.sessionWorkflows?.getPlanMode(eventSessionId))
      ) {
        throw new Error("计划模式或只读模式下禁止写入文件");
      }
      const policy = await rt.configStore.getPermissionPolicy();
      const hardDeny = evaluateVeloomHardDeny({
        kind: "edit",
        changedPaths: [params.path],
        projectRoot: project.path,
        dataDir: rt.dataDir,
        protectedFilePatterns: policy.protectedFilePatterns,
      });
      if (hardDeny.deny) {
        throw new Error(hardDeny.reason);
      }
      const safePath = await resolveProjectPath(project.path, params.path, true);
      ensureCurrent(safePath);
      const rel = relative(project.path, safePath);
      const granted = await requestDirectPermission(
        rt,
        eventSessionId,
        {
          kind: "edit",
          title: "写入工作区文件",
          onceOnly: true,
          summary: rel,
          permKey: `acp_fs_write::${rel}`,
        },
        signal
      );
      if (!granted) {
        throw new Error("用户拒绝写入文件");
      }
      await entry.activeCheckpointRecorder?.captureBeforeWrite(safePath).catch(() => {});
      ensureCurrent(safePath);
      // Re-resolve right before writing to close symlink TOCTOU between approval and writeFile.
      const verifiedPath = await resolveProjectPath(project.path, params.path, true);
      if (verifiedPath !== safePath) {
        throw new Error("目标路径在授权后发生变化，已中止写入");
      }
      const activeShield = getAcpPiiUnmasker(entry)?.shield;
      const contentToWrite = activeShield ? activeShield.unmask(params.content) : params.content;
      await writeFile(verifiedPath, contentToWrite, "utf8");
      markAppWritten(rt, verifiedPath);
      rt.loomCore?.workspaceSaved?.(verifiedPath);
      const relPosix = toProjectRelativePosixPath(project.path, verifiedPath);
      if (relPosix) entry.turnWrittenFiles.add(relPosix);
      return {};
    },
  };
}
