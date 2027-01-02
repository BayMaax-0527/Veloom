import { randomUUID } from "node:crypto";
import type * as acp from "@agentclientprotocol/sdk";
import {
  AcpGatewaySession,
  buildApiProviderConfigState,
  extractApiProfileId,
  extractProviderConfigState,
  isApiProviderId,
} from "@veloom/acp-gateway";
import { projectCanvasFile } from "@veloom/shared/CanvasState.js";
import type {
  McpServerConfig,
  ProviderConfigState,
  ProviderId,
  ScheduledTaskRecord,
} from "@veloom/shared/Types.js";
import { detectDesktopAcpProviders } from "./MainIpcCliAgents.js";
import {
  closeLiveSession,
  emptyProviderConfig,
  engineSpawnEnv,
  type LiveSessionEntry,
  type MainRuntime,
  sendEvent,
} from "./MainRuntime.js";
import { detectNativeCuaFromHandshake, recordNativeCuaSignal } from "./NativeCuaDetector.js";
import { mergeInteractiveMcpServersWithOfficialPrecedence } from "./StdioMcpPathResolver.js";
import { scheduleBlockReason } from "./TaskPermissions.js";
import { isRecognizedSearchMcpServer } from "./WebSearchPolicy.js";
import { hasLocalOnlyTurnMaterial } from "./WebSearchTurnRuntime.js";

export async function filterAcpMcpServersForPolicy(
  rt: MainRuntime,
  projectId: string,
  servers: McpServerConfig[]
): Promise<McpServerConfig[]> {
  const localOnly = await hasLocalOnlyTurnMaterial(rt, projectId);
  const ws = await rt.configStore.getWebSearchConfig?.().catch(() => null);
  const blockSearch =
    localOnly ||
    Boolean(
      ws &&
        (ws.preferredChannel === "native" || ws.preferredChannel === "host") &&
        !ws.allowControlledFallback
    );
  return blockSearch ? servers.filter((s) => !isRecognizedSearchMcpServer({ server: s })) : servers;
}

export const INTERACTIVE_ACP_HOST_TOOLS =
  "skill,pdf_read,pdf_edit,present_files,goal,python,jobs,skill_save,document_render,office_convert,git_inspect,audio_transcribe,workbench_focus,mail_calendar,todo,ask_user,plan_exit,project_glob,browser";

export async function buildMcpServersForSession(
  rt: MainRuntime,
  project: { id?: string; name: string; path: string },
  task?: ScheduledTaskRecord,
  officeApprovalEndpoint?: string,
  vendorLaunch?: {
    extraMcpServers?: acp.McpServer[];
    authorizationFile?: string;
    loomToolsEnabled?: boolean;
    hostTools?: string;
  }
): Promise<acp.McpServer[]> {
  const taskNativeAllowed = Boolean(task?.permissions.nativeAgent && !scheduleBlockReason(task));
  const taskOfficeWrites = Boolean(taskNativeAllowed && task?.permissions.projectWrites);
  const loomToolsEnabled =
    vendorLaunch?.loomToolsEnabled !== undefined
      ? Boolean(vendorLaunch.loomToolsEnabled && officeApprovalEndpoint)
      : Boolean(officeApprovalEndpoint);
  const isLoomiProject = Boolean(project.id?.startsWith("loomi:"));
  const defaultHostTools =
    !task && officeApprovalEndpoint ? (isLoomiProject ? "skill,pdf_read" : INTERACTIVE_ACP_HOST_TOOLS) : "";
  const requested = vendorLaunch?.hostTools;
  const scheduledTools = task?.selectedSkillId || requested === "skill" ? (requested ?? "") : "";
  const effectiveHostTools = task
    ? taskNativeAllowed && officeApprovalEndpoint
      ? scheduledTools
      : ""
    : (requested ?? defaultHostTools);
  const policy = await rt.configStore.getPermissionPolicy().catch(() => null);
  const workspaceEnv = [
    { name: "ELECTRON_RUN_AS_NODE", value: "1" },
    { name: "VELOOM_WORKSPACE_NAME", value: project.name },
    { name: "VELOOM_PROJECT_ROOT", value: project.path },
    {
      name: "VELOOM_OFFICE_WRITE_MODE",
      value: taskOfficeWrites ? "task" : officeApprovalEndpoint && !task ? "interactive" : "disabled",
    },
    {
      name: "VELOOM_OFFICE_DEFAULT_DRAFT_MODE",
      value: task || isLoomiProject ? "apply" : "propose",
    },
    { name: "VELOOM_OFFICE_APPROVAL_SOCKET", value: officeApprovalEndpoint ?? "" },
    { name: "VELOOM_LOOM_TOOLS", value: loomToolsEnabled ? (task ? "read" : "chat") : "" },
    { name: "VELOOM_HOST_TOOLS", value: effectiveHostTools },
    {
      name: "VELOOM_CANVAS_STATE_FILE",
      value: task || isLoomiProject ? "" : projectCanvasFile(rt.canvasRuntimeDir, project.path),
    },
    {
      name: "VELOOM_DRAFTS_DIR",
      value: task || isLoomiProject ? "" : rt.draftsDir,
    },
    { name: "VELOOM_MCP_STATE_FILE", value: "" },
    { name: "VELOOM_DATA_DIR", value: rt.dataDir },
    {
      name: "VELOOM_AUTHORIZED_PATHS_FILE",
      value: vendorLaunch?.authorizationFile ?? "",
    },
    ...(!task && policy?.trustedExternalReadDirs?.length
      ? [{ name: "VELOOM_TRUSTED_EXTERNAL_DIRS", value: JSON.stringify(policy.trustedExternalReadDirs) }]
      : []),
    ...(policy?.protectedFilePatterns?.length
      ? [{ name: "VELOOM_PROTECTED_FILE_PATTERNS", value: JSON.stringify(policy.protectedFilePatterns) }]
      : []),
  ];
  const baseServers: acp.McpServer[] =
    !task || taskNativeAllowed || officeApprovalEndpoint
      ? [
          {
            name: task ? `veloom-ws-${randomUUID().slice(0, 12)}` : "veloom-workspace",
            command: process.execPath,
            args: [rt.workspaceMcpScript],
            env: workspaceEnv,
          },
        ]
      : [];
  // User-configured servers are connected only through the desktop permission relay.
  return task
    ? baseServers
    : mergeInteractiveMcpServersWithOfficialPrecedence({
        baseServers,
        extraVendorServers: vendorLaunch?.extraMcpServers,
        genericServers: [],
      });
}

export async function probeProviderConfig(
  rt: MainRuntime,
  providerId: ProviderId,
  cwd: string
): Promise<ProviderConfigState> {
  const scope = rt.providerConfigCache.scope(providerId, cwd);
  if (isApiProviderId(providerId)) {
    const profileId = extractApiProfileId(providerId);
    const profiles = await rt.configStore.listApiProfiles();
    const profile = profiles.find((p) => p.id === profileId);
    if (!profile) return emptyProviderConfig(providerId);
    const cfg = buildApiProviderConfigState(profile);
    scope.state = cfg;
    return cfg;
  }
  const cached = scope.state;
  if (
    cached &&
    (cached.models.length > 0 ||
      cached.thoughtLevels.length > 0 ||
      (cached.modes?.length ?? 0) > 0 ||
      (cached.commands?.length ?? 0) > 0)
  ) {
    return cached;
  }
  if (scope.pending) return scope.pending;

  const task = (async () => {
    const providers = await detectDesktopAcpProviders(rt, { onlyInstalledOrAdded: false });
    const provider = providers.find((p) => p.id === providerId);
    if (!provider || !provider.ready || !provider.launchCommand) {
      return emptyProviderConfig(providerId);
    }
    let capturedCommands: ProviderConfigState["commands"] = [];
    let receivedCommands = false;
    let resolveCommands: (() => void) | null = null;
    const commandsReady = new Promise<void>((resolve) => {
      resolveCommands = resolve;
    });
    const probeClient = new AcpGatewaySession({
      command: provider.launchCommand,
      args: provider.launchArgs,
      cwd,
      env: await engineSpawnEnv(rt, provider),
      onEvent: (ev) => {
        if (ev.type === "available_commands_update") {
          receivedCommands = true;
          capturedCommands = ev.commands;
          resolveCommands?.();
          resolveCommands = null;
        }
      },
    });
    try {
      const initialized = await probeClient.connect();
      const created = await probeClient.createSession({ cwd, mcpServers: [], timeoutMs: 20_000 });
      if (!receivedCommands) {
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([
          commandsReady,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 900);
          }),
        ]);
        clearTimeout(timer);
      }
      const nativeCua = detectNativeCuaFromHandshake({
        agentCapabilities: initialized.agentCapabilities,
        configOptions: created.configOptions,
        modes: created.modes,
        commands: capturedCommands,
      });
      await recordNativeCuaSignal({
        dataDir: rt.dataDir,
        providerId,
        cliPath: provider.cliPath,
        hasNativeCua: nativeCua.detected,
        source: nativeCua.source ?? "handshake",
      });
      const state: ProviderConfigState = {
        ...extractProviderConfigState(providerId, created.configOptions, created.modes),
        commands: capturedCommands,
      };
      scope.state = state;
      return state;
    } catch {
      return emptyProviderConfig(providerId);
    } finally {
      await probeClient.close();
    }
  })();

  scope.pending = task;
  try {
    return await task;
  } finally {
    delete scope.pending;
  }
}

const PERMISSIVE_ACP_MODE_RE =
  /(?:^|[-_:\s/])(?:auto|full[-_]?access|full[-_]?auto|yolo|bypass(?:[-_]?permissions)?|unrestricted|danger(?:ous)?|accept[-_]?edits|dont[-_]?ask|always[-_]?allow|never[-_]?ask|trust|autonomous|agent[-_]?full|write)(?:$|[-_:\s/])/i;

const PLAN_SAFE_MODE_PREFERENCE: ReadonlyArray<RegExp> = [
  /^plan(?:[-_:\s/]|$)/i,
  /read[-_]?only/i,
  /^ask(?:[-_:\s/]|$)/i,
  /interactive|confirm|review|suggest|safe|manual|default/i,
];

export function isPermissiveAcpMode(modeId?: string | null): boolean {
  if (!modeId) return false;
  const trimmed = modeId.trim();
  if (!trimmed) return false;
  const normalized = trimmed.replace(/([a-z])([A-Z])/g, "$1-$2").toLowerCase();
  return PERMISSIVE_ACP_MODE_RE.test(normalized);
}

export function selectPlanSafeAcpMode(
  modes?: ReadonlyArray<{ value: string; name?: string }> | null,
  currentModeId?: string | null
): string | null {
  const list = Array.isArray(modes) ? modes : [];
  const safeOptions = list.filter((opt) => opt.value && !isPermissiveAcpMode(opt.value));
  for (const pattern of PLAN_SAFE_MODE_PREFERENCE) {
    const match = safeOptions.find((opt) => pattern.test(opt.value));
    if (match) return match.value;
  }
  if (currentModeId && !isPermissiveAcpMode(currentModeId)) return currentModeId;
  return safeOptions[0]?.value ?? null;
}

interface SavedPrePlanMode {
  providerId?: ProviderId | null;
  modeId: string;
}

const prePlanModesByRuntime = new WeakMap<object, Map<string, SavedPrePlanMode>>();

function getPrePlanModeMap(rt: MainRuntime): Map<string, SavedPrePlanMode> {
  let map = prePlanModesByRuntime.get(rt);
  if (!map) {
    map = new Map<string, SavedPrePlanMode>();
    prePlanModesByRuntime.set(rt, map);
  }
  return map;
}

export function rememberPrePlanAcpMode(
  rt: MainRuntime,
  sessionId: string,
  modeId?: string | null,
  providerId?: ProviderId | null
): void {
  const trimmed = modeId?.trim();
  if (!trimmed) return;
  const map = getPrePlanModeMap(rt);
  if (map.has(sessionId)) return;
  map.set(sessionId, { providerId: providerId ?? null, modeId: trimmed });
}

export function getPrePlanAcpMode(rt: MainRuntime, sessionId: string): SavedPrePlanMode | null {
  return prePlanModesByRuntime.get(rt)?.get(sessionId) ?? null;
}

export function clearPrePlanAcpMode(rt: MainRuntime, sessionId: string): void {
  prePlanModesByRuntime.get(rt)?.delete(sessionId);
}

function persistRestoredSessionMode(rt: MainRuntime, sessionId: string, modeId: string): void {
  if (!rt.db?.getSession || !rt.db?.updateSessionConfig) return;
  try {
    const existing = rt.db.getSession(sessionId);
    if (!existing || existing.modeId === modeId) return;
    const updated = rt.db.updateSessionConfig(sessionId, { modeId });
    sendEvent(rt, { type: "session_updated", sessionId, session: updated });
  } catch {
    // Session may have been deleted while mode restoration was in flight.
  }
}

export async function syncLiveAcpSessionForPlanMode(
  rt: MainRuntime,
  sessionId: string,
  enabled: boolean
): Promise<void> {
  const live = rt.liveSessions?.get(sessionId);
  const dbSess = rt.db?.getSession?.(sessionId) ?? null;
  const activeProviderId = live?.providerId ?? dbSess?.providerId ?? null;

  if (!enabled) {
    const saved = getPrePlanAcpMode(rt, sessionId);
    clearPrePlanAcpMode(rt, sessionId);
    const compatibleSavedMode =
      saved && (!saved.providerId || !activeProviderId || saved.providerId === activeProviderId)
        ? saved.modeId
        : null;
    const defaultMode = activeProviderId
      ? (rt.cachedPreferences?.defaultModesByProvider?.[activeProviderId] ?? null)
      : null;
    const restoreMode = compatibleSavedMode ?? dbSess?.modeId ?? defaultMode ?? null;

    if (!live || !live.client?.isConnected) {
      if (compatibleSavedMode) {
        persistRestoredSessionMode(rt, sessionId, compatibleSavedMode);
      }
      return;
    }

    const currentMode = live.configState?.currentModeId ?? null;
    if (restoreMode && restoreMode !== currentMode) {
      const modes = live.configState?.modes;
      const modeSupported = !modes?.length || modes.some((option) => option.value === restoreMode);
      if (modeSupported) {
        persistRestoredSessionMode(rt, sessionId, restoreMode);
      }
      if (live.inTurn || rt.activeTurns?.has(sessionId)) {
        live.pendingCloseAfterTurn = true;
        return;
      }
      if (modeSupported) {
        try {
          await applyAcpMode(live, restoreMode);
          sendEvent(rt, { type: "config_updated", sessionId, config: live.configState });
          return;
        } catch {
          // Fall through to closeLiveSession so the session does not stay stuck read-only.
        }
      }
      await closeLiveSession(rt, sessionId).catch(() => {});
      return;
    }

    if (!restoreMode && currentMode && /^plan(?:[-_:\s/]|$)/i.test(currentMode)) {
      if (live.inTurn || rt.activeTurns?.has(sessionId)) {
        live.pendingCloseAfterTurn = true;
        return;
      }
      await closeLiveSession(rt, sessionId).catch(() => {});
    }
    return;
  }

  const liveCurrentMode = live?.client?.isConnected ? (live.configState?.currentModeId ?? null) : null;
  const priorMode =
    liveCurrentMode ??
    dbSess?.modeId ??
    (activeProviderId ? (rt.cachedPreferences?.defaultModesByProvider?.[activeProviderId] ?? null) : null);
  rememberPrePlanAcpMode(rt, sessionId, priorMode, activeProviderId);

  if (!live || !live.client?.isConnected) return;
  const currentMode = live.configState?.currentModeId ?? null;
  const safeMode = selectPlanSafeAcpMode(live.configState?.modes, currentMode);
  const needsDowngrade = isPermissiveAcpMode(currentMode) || Boolean(safeMode && safeMode !== currentMode);
  if (!needsDowngrade) return;
  if (live.inTurn || rt.activeTurns?.has(sessionId)) {
    live.pendingCloseAfterTurn = true;
    if (isPermissiveAcpMode(currentMode)) {
      await closeLiveSession(rt, sessionId).catch(() => {});
    }
    return;
  }
  if (safeMode && safeMode !== currentMode) {
    try {
      await applyAcpMode(live, safeMode);
      if (!isPermissiveAcpMode(live.configState?.currentModeId)) {
        sendEvent(rt, { type: "config_updated", sessionId, config: live.configState });
        return;
      }
    } catch {
      // Fall through to closeLiveSession so no permissive session stays alive.
    }
  }
  await closeLiveSession(rt, sessionId).catch(() => {});
}

export async function applyAcpMode(entry: LiveSessionEntry, desiredMode: string): Promise<void> {
  if (entry.configState.currentModeId === desiredMode) return;
  const config = entry.configState;
  if (config.modeSource === "config_option" && config.modeConfigId) {
    const response = await entry.client.setConfigOption(config.modeConfigId, desiredMode);
    const applied = extractProviderConfigState(entry.providerId, response.configOptions, undefined, config);
    if (applied.currentModeId !== desiredMode) throw new Error("引擎未确认所选授权模式，请重新选择。");
    entry.configState = applied;
  } else if (config.modeSource === "session_mode") {
    await entry.client.setMode(desiredMode);
    entry.configState = { ...entry.configState, currentModeId: desiredMode };
  }
  if (entry.configState.currentModeId !== desiredMode) {
    throw new Error(`引擎未确认所选授权模式「${desiredMode}」`);
  }
}
