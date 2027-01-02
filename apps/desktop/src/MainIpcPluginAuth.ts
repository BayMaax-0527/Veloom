import { testSingleCliProvider } from "@veloom/acp-gateway";
import { tencentLocationEndpoint } from "@veloom/shared/PluginMarketplaceTypes.js";
import type { PluginAuthProbeResult } from "@veloom/shared/Types.js";
import { mergeProcessEnv, resolveSafeSpawnCommand } from "@veloom/shared/WinFsHelpers.js";
import { safeConnectorCustomEnv } from "./CoreConnectorProcess.js";
import {
  getCliPluginSearchDirs,
  LIBREOFFICE_PLUGIN_ID,
  syncLibreOfficePluginPreference,
} from "./LibreOfficeRuntime.js";
import { getLoginShellPathDirs } from "./LoginShellEnv.js";
import {
  electronFetch,
  engineSpawnEnv,
  execFileAsync,
  type MainRuntime,
  probeLocalCliCommand,
} from "./MainRuntime.js";
import { managedConnectorSearchDirs, withTerminalLoginCommand } from "./ManagedConnectorCli.js";
import { cliPluginArgument, probeHostCliAuthStatus } from "./MarketplaceActions.js";
import { probeHttpMcpAuthState } from "./PluginAuthWindow.js";
import { buildSenseCliEnv, type GenericCliExec, probeDeclarativeCliAuth } from "./PluginCliAuth.js";
import { marketplaceMcpIdentity, runExternalPluginCliAction } from "./PluginMarketplace.js";
import { probeInstalledMcp, probeLocalMcp } from "./PluginMcpProbe.js";
import { formatRuntimePrerequisiteGuidance } from "./PluginRuntimePrerequisites.js";

export interface PluginAuthProbeInput {
  pluginKey: string;
  targetKind: "mcp_oauth" | "codex_plugin" | "agy_plugin" | "cli";
  mcpServerId?: string;
  mcpUrl?: string;
  authOptional?: boolean;
  cliCommand?: string;
  cliVersionArgs?: string[];
  cliProfile?: string;
}

export async function resolveOfficialPluginCli(rt: MainRuntime, id: "codex" | "antigravity") {
  const cliPath = rt.cachedPreferences.cliOverrides[id]?.cliPath?.trim() || null;
  const env = await engineSpawnEnv(rt, { id, cliPath });
  const detected = await testSingleCliProvider(id, rt.appRoot, cliPath, env);
  return { command: detected.cliPath, env };
}

export async function runOfficialPluginAction(
  rt: MainRuntime,
  id: "codex" | "antigravity",
  verb: string,
  value: string,
  confirm: () => Promise<void>
): Promise<void> {
  const argument = cliPluginArgument(value);
  const cli = await resolveOfficialPluginCli(rt, id);
  if (!cli.command) throw new Error(`本机未找到 ${id} CLI`);
  await confirm();
  const result = await runExternalPluginCliAction({
    command: cli.command,
    args: ["plugin", verb, argument],
    env: cli.env,
  });
  if (!result.ok) throw new Error(result.error || "官方 CLI 插件操作失败");
}

export async function probePluginAuthStateForRuntime(
  rt: MainRuntime,
  input: PluginAuthProbeInput
): Promise<PluginAuthProbeResult> {
  if (input.targetKind === "mcp_oauth") {
    const servers = await rt.configStore.listMcpServersWithAuth();
    const identity =
      !input.mcpServerId && input.mcpUrl
        ? marketplaceMcpIdentity({ kind: "mcp_http", url: input.mcpUrl })
        : null;
    const candidates = identity
      ? servers.filter((server) => marketplaceMcpIdentity(server) === identity)
      : [];
    const target = input.mcpServerId
      ? servers.find((server) => server.id === input.mcpServerId)
      : candidates.length === 1
        ? candidates[0]
        : undefined;
    if (!target) {
      return { pluginKey: input.pluginKey, state: "needs_config", detail: "尚未登记该 MCP 服务" };
    }
    if (!target.enabled) {
      return { pluginKey: input.pluginKey, state: "disabled", detail: "已停用" };
    }
    if (target.transport === "http" && target.url) {
      const tencent = tencentLocationEndpoint(target.url);
      if (tencent && !tencent.searchParams.get("key")?.trim()) {
        return {
          pluginKey: input.pluginKey,
          state: "needs_config",
          detail: "请在服务 URL 的 key 参数填写腾讯位置服务 WebService Key",
        };
      }
      const tested = await probeInstalledMcp(target, electronFetch);
      return probeHttpMcpAuthState({
        pluginKey: input.pluginKey,
        target,
        tested,
        fetchImpl: electronFetch,
        authOptional: input.authOptional,
      });
    }
    return probeLocalMcp(input.pluginKey, target, electronFetch);
  }

  if (input.targetKind === "codex_plugin" || input.targetKind === "agy_plugin") {
    const codex = input.targetKind === "codex_plugin";
    const cli = await resolveOfficialPluginCli(rt, codex ? "codex" : "antigravity");
    return probeHostCliAuthStatus({
      pluginKey: input.pluginKey,
      codex,
      command: cli.command,
      env: cli.env,
      runExec: (file, args, opts) => {
        const mergedEnv = mergeProcessEnv(opts.env, {});
        const launch = resolveSafeSpawnCommand(file, args, mergedEnv);
        return execFileAsync(launch.command, launch.args, {
          ...opts,
          env: mergedEnv,
          shell: false,
          windowsHide: true,
        });
      },
    });
  }

  const plugin = (await rt.configStore.listPlugins(true)).find((p) => `veloom:${p.id}` === input.pluginKey);
  if (!plugin) return { pluginKey: input.pluginKey, state: "needs_config", detail: "未找到该已安装插件" };
  if (!plugin.enabled) return { pluginKey: input.pluginKey, state: "disabled", detail: "已停用" };
  if (!plugin.cli) {
    const enabledServers = (plugin.mcpServers ?? []).filter((srv) => srv.enabled !== false);
    if (!enabledServers.length)
      return { pluginKey: input.pluginKey, state: "ready", detail: "技能插件已启用就绪" };
    const details: string[] = [];
    for (const srv of enabledServers) {
      const res =
        srv.transport === "http" && srv.url
          ? await probeHttpMcpAuthState({
              pluginKey: input.pluginKey,
              target: srv,
              tested: await probeInstalledMcp(srv, electronFetch),
              fetchImpl: electronFetch,
              authOptional: input.authOptional,
            })
          : await probeLocalMcp(input.pluginKey, srv, electronFetch);
      if (res.state !== "ready") return res;
      if (res.detail) details.push(res.detail);
    }
    return {
      pluginKey: input.pluginKey,
      state: "ready",
      detail: details.join("；") || "本机插件 MCP 服务已就绪",
    };
  }
  if (plugin.id === LIBREOFFICE_PLUGIN_ID) syncLibreOfficePluginPreference(plugin);
  const cmd = plugin.settings?.cliCommand?.trim() || plugin.cli.command;
  const searchDirs = Array.from(
    new Set([
      ...getCliPluginSearchDirs(cmd, rt.cliAgentInstaller.getSearchDirs()),
      ...managedConnectorSearchDirs(rt.dataDir),
      ...getLoginShellPathDirs(),
    ])
  );
  const probed = await probeLocalCliCommand(cmd, plugin.cli.versionArgs, searchDirs);
  const loginCommand = withTerminalLoginCommand(plugin, rt.dataDir).cli?.loginCommand;
  const loginTip = loginCommand ? ` · 如需登录授权请在终端运行：${loginCommand}` : "";
  const installTip = plugin.cli.installCommand ? `，请在终端执行：${plugin.cli.installCommand}` : "";
  if (!probed.installed) {
    const runtimeHint = formatRuntimePrerequisiteGuidance(cmd, probed.error);
    return {
      pluginKey: input.pluginKey,
      state: "needs_config",
      detail: runtimeHint ?? `${probed.error || `本机未找到 ${cmd} 命令`}${installTip}`,
    };
  }
  if (plugin.cli.authProbe) {
    const customEnv = safeConnectorCustomEnv(
      rt.cachedPreferences?.runtimeEnv?.customVars,
      probed.cliPath ?? cmd,
      plugin.cli.allowedEnvPrefixes
    );
    const makeExec = (extraEnv?: Record<string, string>): GenericCliExec => {
      const spawnEnv = mergeProcessEnv(buildSenseCliEnv(searchDirs), { ...customEnv, ...(extraEnv ?? {}) });
      return async (execCmd, args, signal) => {
        const launch = resolveSafeSpawnCommand(execCmd, args, spawnEnv);
        const { stdout, stderr } = await execFileAsync(launch.command, launch.args, {
          env: spawnEnv,
          signal,
          timeout: 45_000,
          maxBuffer: 6 * 1024 * 1024,
          shell: false,
          windowsHide: true,
        });
        return { stdout: String(stdout ?? ""), stderr: String(stderr ?? "") };
      };
    };
    let auth = await probeDeclarativeCliAuth({
      command: probed.cliPath ?? cmd,
      spec: plugin.cli.authProbe,
      settings: plugin.settings,
      requestedProfile: input.cliProfile,
      execCli: makeExec(),
    });
    if (
      !auth.authenticated &&
      plugin.cli.keychainFallbackEnv &&
      Object.keys(plugin.cli.keychainFallbackEnv).length > 0
    ) {
      const fallbackAuth = await probeDeclarativeCliAuth({
        command: probed.cliPath ?? cmd,
        spec: plugin.cli.authProbe,
        settings: plugin.settings,
        requestedProfile: input.cliProfile,
        execCli: makeExec(plugin.cli.keychainFallbackEnv),
      });
      if (fallbackAuth.authenticated || fallbackAuth.profiles.length > auth.profiles.length) {
        auth = fallbackAuth;
      }
    }
    if (!auth.authenticated) {
      const hasBrowserCliFlow = Boolean(plugin.cli.loginArgs?.length);
      const customError = auth.error && auth.error !== "尚未登录或授权已过期" ? auth.error : "";
      return {
        pluginKey: input.pluginKey,
        state: "needs_login",
        detail:
          customError ||
          (hasBrowserCliFlow
            ? "尚未登录账号，请点击「浏览器登录」拉起系统默认浏览器完成授权"
            : loginCommand
              ? `尚未登录，请在终端执行 ${loginCommand}`
              : "CLI 尚未登录授权"),
        authUrl: plugin.cli.authProbe.loginUrl,
        canOpenLoginWindow: Boolean(hasBrowserCliFlow || plugin.cli.authProbe.loginUrl),
        profiles: auth.profiles,
        activeProfile: auth.activeProfile,
      };
    }
    const matchedLabel =
      auth.profiles.find((p) => p.id === auth.activeProfile)?.label || auth.activeProfile || "默认账号";
    return {
      pluginKey: input.pluginKey,
      state: "ready",
      accountLabel: matchedLabel,
      detail: `已登录 ${probed.cliPath ?? cmd}${probed.version ? ` (${probed.version})` : ""}`,
      profiles: auth.profiles,
      activeProfile: auth.activeProfile,
    };
  }
  return {
    pluginKey: input.pluginKey,
    state: "ready",
    detail: `${probed.cliPath ?? cmd}${probed.version ? ` (${probed.version})` : ""}${loginTip}`,
  };
}
