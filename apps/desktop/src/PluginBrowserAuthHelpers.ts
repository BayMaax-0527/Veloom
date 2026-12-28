import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { isSafeExternalAuthUrl, parseAuthSignals, stripAnsiAndControls } from "@veloom/acp-gateway";
import {
  isGitHubRemoteMcpUrl,
  type CliProbeResult,
  type McpServerConfig,
  type PluginAuthProbeResult,
  type PluginAuthWindowOpenInput,
  type PluginManifest,
} from "@veloom/shared";
import { mergeProcessEnv, resolveSafeSpawnCommand } from "@veloom/shared/WinFsHelpers.js";
import { managedConnectorSearchDirs } from "./ManagedConnectorCli.js";
import { killProcessTree } from "./OfficeProcessRunner.js";

const execFileAsync = promisify(execFile);

async function launchDefaultBrowser(url: string): Promise<void> {
  await (await import("electron")).shell.openExternal(url);
}

export interface CliBrowserLoginDeps {
  dataDir: string;
  listPlugins: () => Promise<PluginManifest[]>;
  probeLocalCli: (command: string, versionArgs?: string[], extraDirs?: string[]) => Promise<CliProbeResult>;
  getSearchDirs: () => string[];
  buildSpawnEnv: (extraDirs?: string[]) => NodeJS.ProcessEnv;
  resolveHostCli?: (
    id: "codex" | "antigravity"
  ) => Promise<{ command: string | null; env: NodeJS.ProcessEnv }>;
  startHostProviderAuth?: (id: "antigravity") => Promise<{
    ok: boolean;
    sessionId?: string;
    status?: string;
    authUrl?: string | null;
    deviceCode?: string | null;
    error?: string;
  }>;
  cancelHostProviderAuth?: (sessionId: string) => Promise<unknown>;
  probeAuth: (input: {
    pluginKey: string;
    targetKind: "mcp_oauth" | "codex_plugin" | "agy_plugin" | "cli";
    mcpServerId?: string;
    mcpUrl?: string;
    cliCommand?: string;
    cliProfile?: string;
  }) => Promise<PluginAuthProbeResult>;
  openExternal?: (url: string) => Promise<void>;
}

function cliAlreadyLaunchedBrowser(cleanedChunk: string): boolean {
  if (/\b(?:opening|opened|launching|launched)\b[^\r\n]{0,48}\bbrowser\b/i.test(cleanedChunk)) {
    return true;
  }
  return (
    cleanedChunk.includes("正在打开浏览器") ||
    cleanedChunk.includes("已打开浏览器") ||
    cleanedChunk.includes("已在浏览器中打开")
  );
}

function summarizeCliFailure(output: string, fallback: string): string {
  const lines = stripAnsiAndControls(output)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("at "));
  const picked = lines.at(-1) ?? "";
  return picked ? picked.slice(0, 200) : fallback;
}

export async function runSpawnedCliBrowserFlow(params: {
  cliPath: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
  stdinText?: string;
  allowEarlyReadyPoll?: boolean;
  openExternal: (url: string) => Promise<void>;
  checkReady: () => Promise<boolean>;
  onProgress?: (info: { authUrl?: string; deviceCode?: string }) => void;
}): Promise<{ ok: boolean; error?: string }> {
  const {
    cliPath,
    args,
    env,
    signal,
    stdinText,
    allowEarlyReadyPoll = true,
    openExternal,
    checkReady,
    onProgress,
  } = params;
  signal.throwIfAborted();

  let launch: { command: string; args: string[] };
  try {
    launch = resolveSafeSpawnCommand(cliPath, args, env);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }

  return new Promise((resolve) => {
    let settled = false;
    let combinedOutput = "";
    const openedUrls = new Set<string>();
    let cliLaunchedBrowser = false;
    let lastAuthUrl: string | undefined;
    let lastDeviceCode: string | undefined;

    const child = spawn(launch.command, launch.args, {
      env,
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: [stdinText !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
    });

    if (stdinText !== undefined && child.stdin) {
      child.stdin.on("error", () => {});
      try {
        child.stdin.end(stdinText);
      } catch {
        // ignore broken pipe
      }
    }

    const terminateChild = () => {
      if (child.exitCode === null && child.signalCode === null) {
        killProcessTree(child);
      }
      child.stdout?.destroy();
      child.stderr?.destroy();
    };

    const pollTimer = allowEarlyReadyPoll
      ? setInterval(() => {
          if (settled || signal.aborted) return;
          void checkReady()
            .then((ready) => {
              if (ready && !settled) {
                settled = true;
                if (pollTimer) clearInterval(pollTimer);
                signal.removeEventListener("abort", onAbort);
                terminateChild();
                resolve({ ok: true });
              }
            })
            .catch(() => {});
        }, 2500)
      : null;
    pollTimer?.unref?.();

    const finish = (result: { ok: boolean; error?: string }) => {
      if (settled) return;
      settled = true;
      if (pollTimer) clearInterval(pollTimer);
      signal.removeEventListener("abort", onAbort);
      terminateChild();
      resolve(result);
    };

    const onAbort = () => {
      const reason = signal.reason instanceof Error ? signal.reason.message : "登录已取消";
      finish({ ok: false, error: reason });
    };
    signal.addEventListener("abort", onAbort, { once: true });

    const onChunk = (buf: Buffer) => {
      if (settled || signal.aborted) return;
      const text = buf.toString("utf8");
      combinedOutput = (combinedOutput + text).slice(-8192);
      const cleaned = stripAnsiAndControls(text);
      if (
        cliAlreadyLaunchedBrowser(cleaned) ||
        cliAlreadyLaunchedBrowser(stripAnsiAndControls(combinedOutput))
      ) {
        cliLaunchedBrowser = true;
      }
      const parsed = parseAuthSignals(text);
      let changed = false;
      if (parsed.deviceCode && parsed.deviceCode !== lastDeviceCode) {
        lastDeviceCode = parsed.deviceCode;
        changed = true;
      }
      if (parsed.authUrl && isSafeExternalAuthUrl(parsed.authUrl)) {
        if (parsed.authUrl !== lastAuthUrl) {
          lastAuthUrl = parsed.authUrl;
          changed = true;
        }
        if (!openedUrls.has(parsed.authUrl) && !cliLaunchedBrowser) {
          openedUrls.add(parsed.authUrl);
          void openExternal(parsed.authUrl).catch(() => {});
        }
      }
      if (changed) {
        onProgress?.({ authUrl: lastAuthUrl, deviceCode: lastDeviceCode });
      }
    };

    child.stdout?.on("data", onChunk);
    child.stderr?.on("data", onChunk);

    child.once("error", (err) => {
      finish({ ok: false, error: `启动登录命令失败：${err.message}` });
    });

    child.once("close", async (code) => {
      if (settled) return;
      const ready = await checkReady().catch(() => false);
      if (ready || code === 0) {
        finish({ ok: true });
      } else {
        finish({
          ok: false,
          error: summarizeCliFailure(combinedOutput, `登录进程退出（状态码 ${code ?? "未知"}）`),
        });
      }
    });
  });
}

export async function executePluginCliBrowserLogin(
  deps: CliBrowserLoginDeps,
  input: PluginAuthWindowOpenInput,
  signal: AbortSignal,
  emitProgress: (partial: Partial<PluginAuthProbeResult>) => void
): Promise<{ handled: boolean; ok?: boolean; error?: string }> {
  const openExternal = deps.openExternal ?? launchDefaultBrowser;

  if (input.targetKind === "codex_plugin") {
    const resolved = await deps.resolveHostCli?.("codex");
    if (!resolved?.command) {
      return { handled: true, ok: false, error: "本机未找到 Codex CLI，请先安装后再登录授权" };
    }
    const checkCodexReady = async () => {
      const probed = await deps.probeAuth({ pluginKey: input.pluginKey, targetKind: "codex_plugin" });
      return probed.state === "ready";
    };
    const alreadyReady = await checkCodexReady().catch(() => false);
    const res = await runSpawnedCliBrowserFlow({
      cliPath: resolved.command,
      args: ["login"],
      env: mergeProcessEnv(process.env, resolved.env),
      signal,
      allowEarlyReadyPoll: !alreadyReady,
      openExternal,
      checkReady: checkCodexReady,
      onProgress: ({ authUrl, deviceCode }) => {
        emitProgress({
          state: "needs_login",
          authUrl,
          deviceCode,
          detail: deviceCode
            ? `已在默认浏览器打开授权页，请输入校验码：${deviceCode}`
            : "已在系统默认浏览器发起 Codex 登录授权，请完成确认…",
        });
      },
    });
    return { handled: true, ...res };
  }

  if (input.targetKind === "agy_plugin") {
    if (!deps.startHostProviderAuth) {
      return {
        handled: true,
        ok: false,
        error: "请在「设置 → 模型服务」完成 Antigravity 宿主账号登录，或使用终端执行 agy",
      };
    }
    const started = await deps.startHostProviderAuth("antigravity");
    if (!started.ok) {
      return {
        handled: true,
        ok: false,
        error: started.error || "未能拉起 Antigravity 宿主账号登录，请检查 agy CLI 配置",
      };
    }
    if (started.status === "already_authenticated") {
      return { handled: true, ok: true };
    }
    emitProgress({
      state: "needs_login",
      authUrl: started.authUrl ?? undefined,
      deviceCode: started.deviceCode ?? undefined,
      detail: started.deviceCode
        ? `已在默认浏览器打开 Antigravity 授权页，请输入校验码：${started.deviceCode}`
        : "已通过 Antigravity 官方通道发起浏览器登录授权，请完成确认…",
    });
    const sessionId = started.sessionId;
    const cancelAuth = () => {
      if (sessionId && deps.cancelHostProviderAuth) {
        void deps.cancelHostProviderAuth(sessionId).catch(() => {});
      }
    };
    return await new Promise<{ handled: true; ok: boolean; error?: string }>((resolve) => {
      let done = false;
      const finish = (outcome: { handled: true; ok: boolean; error?: string }) => {
        if (done) return;
        done = true;
        clearInterval(timer);
        signal.removeEventListener("abort", onAbort);
        resolve(outcome);
      };
      const onAbort = () => {
        cancelAuth();
        const reason = signal.reason instanceof Error ? signal.reason.message : "登录已取消";
        finish({ handled: true, ok: false, error: reason });
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      const timer = setInterval(() => {
        if (done || signal.aborted) return;
        void deps
          .probeAuth({ pluginKey: input.pluginKey, targetKind: "agy_plugin" })
          .then((probed) => {
            if (probed.state === "ready") {
              finish({ handled: true, ok: true });
            }
          })
          .catch(() => {});
      }, 2500);
      timer.unref?.();
    });
  }

  if (input.targetKind !== "cli") {
    return { handled: false };
  }

  const plugin = (await deps.listPlugins()).find((p) => `veloom:${p.id}` === input.pluginKey);
  if (!plugin?.cli?.loginArgs?.length) {
    return { handled: false };
  }

  const searchDirs = Array.from(
    new Set([...managedConnectorSearchDirs(deps.dataDir), ...deps.getSearchDirs()])
  );
  const rawCmd = plugin.settings?.cliCommand?.trim() || plugin.cli.command;
  const probedCli = await deps.probeLocalCli(rawCmd, plugin.cli.versionArgs, searchDirs);
  if (!probedCli.installed || !probedCli.cliPath) {
    return {
      handled: true,
      ok: false,
      error: probedCli.error || `本机未找到 ${rawCmd} 命令，请先安装对应官方 CLI`,
    };
  }

  const env = deps.buildSpawnEnv(searchDirs);
  const checkCliReady = async () => {
    const probed = await deps.probeAuth({
      pluginKey: input.pluginKey,
      targetKind: "cli",
      cliCommand: probedCli.cliPath ?? rawCmd,
      cliProfile: input.cliProfile,
    });
    return probed.state === "ready";
  };
  const alreadyReady = await checkCliReady().catch(() => false);
  const res = await runSpawnedCliBrowserFlow({
    cliPath: probedCli.cliPath,
    args: plugin.cli.loginArgs,
    env,
    signal,
    allowEarlyReadyPoll: !alreadyReady,
    openExternal,
    checkReady: checkCliReady,
    onProgress: ({ authUrl, deviceCode }) => {
      emitProgress({
        state: "needs_login",
        authUrl,
        deviceCode,
        detail: deviceCode
          ? `已在默认浏览器打开授权页，请输入校验码：${deviceCode}`
          : "已在系统默认浏览器打开登录页面，完成后将自动接续…",
      });
    },
  });
  return { handled: true, ...res };
}

export async function importLocalGithubCliTokenToMcp(params: {
  mcpServerId: string;
  signal?: AbortSignal;
  listMcpServersWithAuth: () => Promise<McpServerConfig[]>;
  upsertMcpServer: (server: Omit<McpServerConfig, "source">) => Promise<McpServerConfig[]>;
  probeLocalCli: (command: string, versionArgs?: string[], extraDirs?: string[]) => Promise<CliProbeResult>;
  getSearchDirs: () => string[];
  buildSpawnEnv: (extraDirs?: string[]) => NodeJS.ProcessEnv;
  probeMcpAuth: (mcpServerId: string) => Promise<PluginAuthProbeResult>;
  onRevokeConnections: () => Promise<void>;
  openExternal?: (url: string) => Promise<void>;
  onDeviceCode?: (code: string, url?: string) => void;
}): Promise<{ ok: boolean; accountLabel?: string; authProbe?: PluginAuthProbeResult; error?: string }> {
  if (params.signal?.aborted) {
    return {
      ok: false,
      error: params.signal.reason instanceof Error ? params.signal.reason.message : "登录已取消",
    };
  }
  const servers = await params.listMcpServersWithAuth();
  const target = servers.find((s) => s.id === params.mcpServerId);
  if (!target || target.transport !== "http" || !isGitHubRemoteMcpUrl(target.url)) {
    return { ok: false, error: "仅支持对官方 GitHub Remote MCP 端点导入本机 GitHub CLI 凭据" };
  }

  const searchDirs = params.getSearchDirs();
  const ghProbe = await params.probeLocalCli("gh", ["--version"], searchDirs);
  if (!ghProbe.installed || !ghProbe.cliPath) {
    return {
      ok: false,
      error: "本机未检测到 GitHub CLI (gh)，请在上方直接粘贴 GitHub 个人访问令牌后保存连接",
    };
  }

  const env = params.buildSpawnEnv(searchDirs);
  const readGhToken = async (): Promise<string> => {
    const launch = resolveSafeSpawnCommand(ghProbe.cliPath!, ["auth", "token"], env);
    const { stdout } = await execFileAsync(launch.command, launch.args, {
      env,
      timeout: 8000,
      maxBuffer: 64 * 1024,
      signal: params.signal,
      windowsHide: true,
    });
    return String(stdout ?? "").trim();
  };

  let token = await readGhToken().catch(() => "");
  if (params.signal?.aborted) {
    return {
      ok: false,
      error: params.signal.reason instanceof Error ? params.signal.reason.message : "登录已取消",
    };
  }
  if (!token) {
    const openExternal = params.openExternal ?? launchDefaultBrowser;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("等待浏览器 GitHub CLI 登录超时")), 180_000);
    timer.unref();
    const flowSignal = params.signal
      ? AbortSignal.any([params.signal, controller.signal])
      : controller.signal;
    try {
      const loginFlow = await runSpawnedCliBrowserFlow({
        cliPath: ghProbe.cliPath,
        args: ["auth", "login", "--hostname", "github.com", "--git-protocol", "https", "--web"],
        env,
        signal: flowSignal,
        stdinText: "\n",
        openExternal,
        checkReady: async () => Boolean(await readGhToken().catch(() => "")),
        onProgress: ({ authUrl, deviceCode }) => {
          if (deviceCode) params.onDeviceCode?.(deviceCode, authUrl);
        },
      });
      if (!loginFlow.ok) {
        return { ok: false, error: loginFlow.error || "通过默认浏览器登录 GitHub CLI 未完成" };
      }
      token = await readGhToken().catch(() => "");
    } finally {
      clearTimeout(timer);
    }
  }

  if (!token || /\s/.test(token)) {
    return { ok: false, error: "未能从本机 GitHub CLI 获取有效访问令牌" };
  }

  const nextHeaders: Record<string, string> = { ...(target.headers ?? {}) };
  for (const key of Object.keys(nextHeaders)) {
    if (key.toLowerCase() === "authorization") delete nextHeaders[key];
  }
  nextHeaders.Authorization = `Bearer ${token}`;

  const { source: _source, hasAuthToken: _a, hasOAuthToken: _o, hasOAuthClientSecret: _s, ...rest } = target;
  await params.upsertMcpServer({
    ...rest,
    headers: nextHeaders,
  });
  await params.onRevokeConnections();
  const authProbe = await params.probeMcpAuth(target.id);
  return {
    ok: authProbe.state === "ready",
    authProbe,
    error: authProbe.state === "ready" ? undefined : authProbe.detail,
  };
}
