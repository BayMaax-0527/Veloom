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
import type { ProviderConfigState, ProviderId, ScheduledTaskRecord } from "@veloom/shared/Types.js";
import { detectDesktopAcpProviders } from "./MainIpcCliAgents.js";
import {
  closeLiveSession,
  emptyProviderConfig,
  engineSpawnEnv,
  type LiveSessionEntry,
  type MainRuntime,
} from "./MainRuntime.js";
import { detectNativeCuaFromHandshake, recordNativeCuaSignal } from "./NativeCuaDetector.js";
import { mergeInteractiveMcpServersWithOfficialPrecedence } from "./StdioMcpPathResolver.js";
import { scheduleBlockReason } from "./TaskPermissions.js";

export async function buildMcpServersForSession(
  rt: MainRuntime,
  project: { id?: string; name: string; path: string },
  task?: ScheduledTaskRecord,
  officeApprovalEndpoint?: string,
  vendorLaunch?: {
    extraMcpServers?: acp.McpServer[];
    authorizationFile?: string;
    loomToolsEnabled?: boolean;
  }
): Promise<acp.McpServer[]> {
  const taskNativeAllowed = Boolean(task?.permissions.nativeAgent && !scheduleBlockReason(task));
  const taskOfficeWrites = Boolean(taskNativeAllowed && task?.permissions.projectWrites);
  const loomToolsEnabled =
    vendorLaunch?.loomToolsEnabled !== undefined
      ? Boolean(vendorLaunch.loomToolsEnabled && officeApprovalEndpoint)
      : Boolean(officeApprovalEndpoint);
  const policy = await rt.configStore.getPermissionPolicy().catch(() => null);
  const workspaceEnv = [
    { name: "ELECTRON_RUN_AS_NODE", value: "1" },
    { name: "VELOOM_WORKSPACE_NAME", value: project.name },
    { name: "VELOOM_PROJECT_ROOT", value: project.path },
    {
      name: "VELOOM_OFFICE_WRITE_MODE",
      value: taskOfficeWrites ? "task" : officeApprovalEndpoint && !task ? "interactive" : "disabled",
    },
    { name: "VELOOM_OFFICE_APPROVAL_SOCKET", value: officeApprovalEndpoint ?? "" },
    { name: "VELOOM_LOOM_TOOLS", value: loomToolsEnabled ? (task ? "read" : "chat") : "" },
    {
      name: "VELOOM_CANVAS_STATE_FILE",
      value:
        task || Boolean(project.id?.startsWith("loomi:"))
          ? ""
          : projectCanvasFile(rt.canvasRuntimeDir, project.path),
    },
    {
      name: "VELOOM_DRAFTS_DIR",
      value: task || Boolean(project.id?.startsWith("loomi:")) ? "" : rt.draftsDir,
    },
    { name: "VELOOM_MCP_STATE_FILE", value: "" },
    { name: "VELOOM_DATA_DIR", value: rt.dataDir },
    {
      name: "VELOOM_AUTHORIZED_PATHS_FILE",
      value: task ? "" : (vendorLaunch?.authorizationFile ?? ""),
    },
    ...(!task && policy?.trustedExternalReadDirs?.length
      ? [{ name: "VELOOM_TRUSTED_EXTERNAL_DIRS", value: JSON.stringify(policy.trustedExternalReadDirs) }]
      : []),
    ...(policy?.protectedFilePatterns?.length
      ? [{ name: "VELOOM_PROTECTED_FILE_PATTERNS", value: JSON.stringify(policy.protectedFilePatterns) }]
      : []),
  ];
  const baseServers: acp.McpServer[] =
    !task || taskNativeAllowed || !!officeApprovalEndpoint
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

export async function syncLiveAcpSessionForPlanMode(
  rt: MainRuntime,
  sessionId: string,
  enabled: boolean
): Promise<void> {
  if (!enabled) return;
  const live = rt.liveSessions?.get(sessionId);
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
      if (!isPermissiveAcpMode(live.configState?.currentModeId)) return;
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
