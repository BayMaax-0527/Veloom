import { scheduleBlockReason } from "./TaskPermissions.js";
import { randomUUID } from "node:crypto";

import type * as acp from "@agentclientprotocol/sdk";
import {
  AcpGatewaySession,
  buildApiProviderConfigState,
  extractApiProfileId,
  extractProviderConfigState,
  isApiProviderId,
} from "../../../packages/acp-gateway/src/Index.js";
import { projectCanvasFile } from "../../../packages/shared/src/CanvasState.js";
import { resolvedMcpHttpMode } from "../../../packages/shared/src/PluginMarketplaceTypes.js";
import type {
  McpServerConfig,
  ProviderConfigState,
  ProviderId,
  ScheduledTaskRecord,
} from "../../../packages/shared/src/Types.js";
import { detectDesktopAcpProviders } from "./MainIpcCliAgents.js";
import { detectNativeCuaFromHandshake, recordNativeCuaSignal } from "./NativeCuaDetector.js";
import {
  emptyProviderConfig,
  engineSpawnEnv,
  type MainRuntime,
  type LiveSessionEntry,
} from "./MainRuntime.js";
import { mergeInteractiveMcpServersWithOfficialPrecedence } from "./StdioMcpPathResolver.js";

export async function buildMcpServersForSession(
  rt: MainRuntime,
  project: { id?: string; name: string; path: string },
  task?: ScheduledTaskRecord,
  configuredServers?: McpServerConfig[],
  officeApprovalEndpoint?: string,
  vendorLaunch?: {
    officialToolKeys?: ReadonlySet<string>;
    extraMcpServers?: acp.McpServer[];
    authorizationFile?: string;
  }
): Promise<acp.McpServer[]> {
  const taskOfficeWrites = Boolean(
    task?.permissions.nativeAgent && task.permissions.projectWrites && !scheduleBlockReason(task)
  );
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
    { name: "VELOOM_LOOM_TOOLS", value: officeApprovalEndpoint ? (task ? "read" : "chat") : "" },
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
    !task || taskOfficeWrites || !!officeApprovalEndpoint
      ? [
          {
            name: task ? `veloom-ws-${randomUUID().slice(0, 12)}` : "veloom-workspace",
            command: process.execPath,
            args: [rt.workspaceMcpScript],
            env: workspaceEnv,
          },
        ]
      : [];
  // Scheduled sessions receive the desktop-mediated connector separately.
  if (task) return baseServers;
  const genericServers: Array<{ id?: string; server: acp.McpServer }> = [];
  for (const srv of configuredServers ?? (await rt.configStore.listMcpServersWithAuth())) {
    if (!srv.enabled || srv.name.trim().toLowerCase() === "veloom-workspace") continue;
    const name = srv.source === "plugin" ? srv.name.replace(/[^a-zA-Z0-9_-]+/g, "-") : srv.name;
    if (srv.transport === "stdio" && srv.command) {
      genericServers.push({
        id: srv.id,
        server: {
          name,
          command: srv.command,
          args: srv.args ?? [],
          env: Object.entries({
            ...(srv.source === "plugin" && !srv.env?.VELOOM_PROJECT_ROOT
              ? { VELOOM_PROJECT_ROOT: project.path }
              : {}),
            ...(srv.env ?? {}),
          }).map(([envName, value]) => ({ name: envName, value })),
        },
      });
    } else if (srv.transport === "http" && srv.url) {
      genericServers.push({
        id: srv.id,
        server: {
          type: resolvedMcpHttpMode(srv) === "sse" ? "sse" : "http",
          name,
          url: srv.url,
          headers: Object.entries(srv.headers ?? {}).map(([headerName, value]) => ({
            name: headerName,
            value,
          })),
        },
      });
    }
  }
  return mergeInteractiveMcpServersWithOfficialPrecedence({
    baseServers,
    extraVendorServers: vendorLaunch?.extraMcpServers,
    genericServers,
    officialToolKeys: vendorLaunch?.officialToolKeys,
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

export async function applyAcpMode(entry: LiveSessionEntry, desiredMode: string): Promise<void> {
  if (entry.configState.currentModeId === desiredMode) return;
  const config = entry.configState;
  if (config.modeSource === "config_option" && config.modeConfigId) {
    const response = await entry.client.setConfigOption(config.modeConfigId, desiredMode);
    entry.configState = extractProviderConfigState(
      entry.providerId,
      response.configOptions,
      undefined,
      config
    );
  } else if (config.modeSource === "session_mode") {
    await entry.client.setMode(desiredMode);
    entry.configState = { ...entry.configState, currentModeId: desiredMode };
  }
  if (entry.configState.currentModeId !== desiredMode) {
    throw new Error(`引擎未确认所选授权模式「${desiredMode}」`);
  }
}
