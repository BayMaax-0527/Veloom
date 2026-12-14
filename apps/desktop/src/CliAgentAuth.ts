import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { shell } from "electron";
import {
  AcpGatewaySession,
  getCuratedCliRecipe,
  invalidateCliAuthCache,
  isSafeExternalAuthUrl,
  parseAuthSignals,
  probeCliAuthStatus,
  stripAnsiAndControls,
} from "../../../packages/acp-gateway/src/Index.js";
import type {
  CliAuthEvent,
  CliAuthStartResult,
  CliAuthStatusResult,
  ProviderInfo,
} from "../../../packages/shared/src/Types.js";
import type { MainRuntime } from "./MainRuntime.js";
import { engineSpawnEnv } from "./MainRuntimeEnv.js";
import { syncProviderAfterLifecycleChange } from "./AcpProviderLaunchSync.js";

interface ActiveAuthSession {
  sessionId: string;
  providerId: string;
  child?: ChildProcess;
  acpClient?: AcpGatewaySession;
  openedUrls: Set<string>;
  lastAuthUrl: string | null;
  lastDeviceCode: string | null;
  canceled: boolean;
}

export class CliAgentAuthManager {
  private readonly activeBySession = new Map<string, ActiveAuthSession>();
  private readonly activeSessionByProvider = new Map<string, string>();

  constructor(
    private readonly rt: MainRuntime,
    private readonly onEvent: (event: CliAuthEvent) => void,
    private readonly detectProvidersFn: () => Promise<ProviderInfo[]>,
    private readonly openExternalFn: (url: string) => Promise<void> = (url) => shell.openExternal(url)
  ) {}

  async startAuth(providerId: string): Promise<CliAuthStartResult> {
    const existingSessionId = this.activeSessionByProvider.get(providerId);
    if (existingSessionId) {
      await this.cancelAuth(existingSessionId);
    }

    // Reserve session synchronously before async detection so concurrent clicks cannot leak duplicate auth processes
    const sessionId = randomUUID();
    const session: ActiveAuthSession = {
      sessionId,
      providerId,
      openedUrls: new Set(),
      lastAuthUrl: null,
      lastDeviceCode: null,
      canceled: false,
    };
    this.activeBySession.set(sessionId, session);
    this.activeSessionByProvider.set(providerId, sessionId);

    const providers = await this.detectProvidersFn();
    if (session.canceled) {
      await this.cleanupSession(sessionId);
      return { ok: false, providerId, error: "已取消登录授权" };
    }
    const provider = providers.find((p) => p.id === providerId);
    if (!provider || !provider.cliInstalled || !provider.cliPath) {
      await this.cleanupSession(sessionId);
      return {
        ok: false,
        providerId,
        error: `未检测到 ${providerId}，请先完成安装后再登录授权`,
      };
    }

    const recipe = getCuratedCliRecipe(providerId);
    const env = await engineSpawnEnv(this.rt, provider);
    if (session.canceled) {
      await this.cleanupSession(sessionId);
      return { ok: false, providerId, error: "已取消登录授权" };
    }

    const nonInteractiveLogin = recipe?.loginCommands?.find((c) => !c.interactive);
    const shouldTryAcpFirst =
      Boolean(provider.launchCommand) &&
      (Boolean(recipe?.preferAcpAuthenticate) || (!nonInteractiveLogin && !recipe?.loginCommands?.length));

    if (shouldTryAcpFirst && provider.launchCommand) {
      return this.startAcpAuthenticateFlow(session, provider, env, recipe?.loginCommands?.[0]?.args);
    }

    const loginArgs = nonInteractiveLogin?.args ?? recipe?.loginCommands?.[0]?.args ?? ["login"];
    return this.spawnCliLoginProcess(session, provider, loginArgs, env);
  }

  private async startAcpAuthenticateFlow(
    session: ActiveAuthSession,
    provider: ProviderInfo,
    env: Record<string, string | undefined>,
    fallbackCliArgs?: string[]
  ): Promise<CliAuthStartResult> {
    const { sessionId, providerId } = session;
    this.onEvent({
      sessionId,
      providerId,
      phase: "starting",
      message: `正在连接 ${provider.label} ACP 授权通道…`,
    });

    const cwd = this.rt.db?.listProjects?.()?.[0]?.path ?? this.rt.appRoot;
    const acpClient = new AcpGatewaySession({
      command: provider.launchCommand!,
      args: provider.launchArgs,
      cwd,
      env,
      onStderr: (chunk) => {
        this.handleOutputChunk(session, chunk);
      },
    });
    session.acpClient = acpClient;

    try {
      const initResult = await acpClient.connect();
      const rawMethods = ((initResult as unknown as { authMethods?: unknown[] })?.authMethods ??
        []) as Array<{
        id?: string;
        methodId?: string;
        type?: string;
        name?: string;
        description?: string;
        args?: string[];
      }>;

      const agentMethod = rawMethods.find((m) => m && m.type !== "terminal" && (m.methodId || m.id));
      const terminalMethod = rawMethods.find((m) => m && m.type === "terminal" && Array.isArray(m.args));

      if (agentMethod) {
        const methodId = agentMethod.methodId || agentMethod.id!;
        this.onEvent({
          sessionId,
          providerId,
          phase: "waiting_browser",
          message: `正在发起官方授权 (${agentMethod.name || methodId})，等待浏览器完成登录…`,
        });

        // Run ACP authenticate asynchronously so IPC returns immediately while UI streams events
        void acpClient
          .authenticate(methodId, 180_000)
          .then(async () => {
            if (session.canceled) return;
            this.rt.providerConfigCache.delete(providerId);
            invalidateCliAuthCache();
            syncProviderAfterLifecycleChange(this.rt, providerId);
            this.onEvent({
              sessionId,
              providerId,
              phase: "authenticated",
              message: `${provider.label} 浏览器登录授权已完成`,
            });
          })
          .catch((err) => {
            if (session.canceled) return;
            const msg = err instanceof Error ? err.message : String(err);
            this.onEvent({
              sessionId,
              providerId,
              phase: "error",
              error: `ACP 授权未完成：${msg}`,
            });
          })
          .finally(() => {
            void this.cleanupSession(sessionId);
          });

        return {
          ok: true,
          sessionId,
          providerId,
          status: "started",
          authUrl: session.lastAuthUrl,
          deviceCode: session.lastDeviceCode,
          loginCommandPreview: `${provider.launchCommand} ${provider.launchArgs.join(" ")}`.trim(),
          supportsInput: false,
          message: `已启动 ${provider.label} 官方授权，请留意系统浏览器弹出的登录页面`,
        };
      }

      if (session.canceled) {
        await this.cleanupSession(sessionId);
        return { ok: false, providerId, error: "已取消登录授权" };
      }
      if (terminalMethod && terminalMethod.args && provider.cliPath) {
        await acpClient.close();
        session.acpClient = undefined;
        if (session.canceled) {
          await this.cleanupSession(sessionId);
          return { ok: false, providerId, error: "已取消登录授权" };
        }
        return this.spawnCliLoginProcess(session, provider, terminalMethod.args, env);
      }

      // No authMethods advertised: probe whether already authenticated
      const status = await probeCliAuthStatus(provider, env);
      await acpClient.close();
      session.acpClient = undefined;
      if (session.canceled) {
        await this.cleanupSession(sessionId);
        return { ok: false, providerId, error: "已取消登录授权" };
      }
      if (status.authStatus === "authenticated") {
        await this.cleanupSession(sessionId);
        this.onEvent({
          sessionId,
          providerId,
          phase: "authenticated",
          message: status.detail || `${provider.label} 已完成登录授权`,
        });
        return {
          ok: true,
          sessionId,
          providerId,
          status: "already_authenticated",
          message: status.detail || `${provider.label} 当前已登录，无需重复授权`,
        };
      }

      // Fall back to official CLI login command if available
      if (fallbackCliArgs && provider.cliPath) {
        return this.spawnCliLoginProcess(session, provider, fallbackCliArgs, env);
      }

      await this.cleanupSession(sessionId);
      if (provider.website && isSafeExternalAuthUrl(provider.website)) {
        await this.openExternalFn(provider.website).catch(() => {});
      }
      return {
        ok: true,
        sessionId,
        providerId,
        status: "manual_required",
        authUrl: provider.website ?? null,
        message: `${provider.label} 未暴露独立登录命令，请按官方指引或在终端运行 ${provider.cliPath} 完成登录后点击“检测登录状态”`,
      };
    } catch (err) {
      await acpClient.close().catch(() => {});
      session.acpClient = undefined;
      if (session.canceled) {
        await this.cleanupSession(sessionId);
        return { ok: false, providerId, error: "已取消登录授权" };
      }
      if (fallbackCliArgs && provider.cliPath) {
        return this.spawnCliLoginProcess(session, provider, fallbackCliArgs, env);
      }
      await this.cleanupSession(sessionId);
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        providerId,
        error: `启动 ${provider.label} 授权失败：${msg}`,
      };
    }
  }

  private spawnCliLoginProcess(
    session: ActiveAuthSession,
    provider: ProviderInfo,
    args: string[],
    env: Record<string, string | undefined>
  ): CliAuthStartResult {
    const { sessionId, providerId } = session;
    const cliPath = provider.cliPath!;
    const commandPreview = [cliPath, ...args].join(" ").trim();

    this.onEvent({
      sessionId,
      providerId,
      phase: "starting",
      message: `正在执行 ${commandPreview}，即将打开系统浏览器完成授权…`,
    });

    const childEnv: NodeJS.ProcessEnv = { ...process.env };
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete childEnv[k];
      else childEnv[k] = v;
    }

    const child = spawn(cliPath, args, {
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });
    child.stdin?.on("error", () => {});
    session.child = child;

    child.stdout?.on("data", (buf: Buffer) => this.handleOutputChunk(session, buf.toString("utf8")));
    child.stderr?.on("data", (buf: Buffer) => this.handleOutputChunk(session, buf.toString("utf8")));

    child.on("error", (err) => {
      if (session.canceled) return;
      this.onEvent({
        sessionId,
        providerId,
        phase: "error",
        error: `启动登录命令失败：${err.message}`,
      });
      void this.cleanupSession(sessionId);
    });

    child.once("close", async (code, signal) => {
      if (session.canceled) return;
      this.rt.providerConfigCache.delete(providerId);
      invalidateCliAuthCache();
      if (code === 0) {
        const verified = await probeCliAuthStatus(provider, env, true).catch(() => null);
        syncProviderAfterLifecycleChange(this.rt, providerId);
        this.onEvent({
          sessionId,
          providerId,
          phase: verified?.authStatus === "needs_login" ? "completed" : "authenticated",
          message:
            verified?.detail ||
            `${provider.label} 登录流程已结束${verified?.authStatus === "needs_login" ? "（暂未检测到登录态）" : "，授权已完成"}`,
        });
      } else {
        this.onEvent({
          sessionId,
          providerId,
          phase: "error",
          error: `登录进程已退出（${signal ?? code}），如已在浏览器完成授权请点击“刷新状态”`,
        });
      }
      await this.cleanupSession(sessionId);
    });

    return {
      ok: true,
      sessionId,
      providerId,
      status: "started",
      loginCommandPreview: commandPreview,
      supportsInput: true,
      message: `已启动 ${provider.label} 官方登录流程，浏览器打开后请完成授权`,
    };
  }

  private handleOutputChunk(session: ActiveAuthSession, raw: string): void {
    if (session.canceled) return;
    const cleaned = stripAnsiAndControls(raw);
    if (cleaned) {
      this.onEvent({
        sessionId: session.sessionId,
        providerId: session.providerId,
        phase: "output",
        logChunk: cleaned,
      });
    }

    const { authUrl, deviceCode } = parseAuthSignals(raw);
    if (deviceCode) {
      session.lastDeviceCode = deviceCode;
    }
    if (authUrl && isSafeExternalAuthUrl(authUrl)) {
      session.lastAuthUrl = authUrl;
      if (!session.openedUrls.has(authUrl)) {
        session.openedUrls.add(authUrl);
        void this.openExternalFn(authUrl).catch(() => {});
      }
      this.onEvent({
        sessionId: session.sessionId,
        providerId: session.providerId,
        phase: session.lastDeviceCode ? "device_code" : "waiting_browser",
        authUrl,
        deviceCode: session.lastDeviceCode,
        message: "已在系统浏览器打开官方授权页面，请完成登录",
      });
    } else if (deviceCode) {
      this.onEvent({
        sessionId: session.sessionId,
        providerId: session.providerId,
        phase: "device_code",
        authUrl: session.lastAuthUrl,
        deviceCode,
        message: `检测到设备授权码 ${deviceCode}，请在浏览器中输入完成授权`,
      });
    }
  }

  sendInput(sessionId: string, input: string): { ok: boolean } {
    const session = this.activeBySession.get(sessionId);
    if (!session?.child?.stdin || session.child.stdin.destroyed) {
      return { ok: false };
    }
    try {
      session.child.stdin.write(`${input}\n`);
      return { ok: true };
    } catch {
      return { ok: false };
    }
  }

  async cancelAuth(sessionId: string): Promise<{ ok: boolean }> {
    const session = this.activeBySession.get(sessionId);
    if (!session) return { ok: false };
    session.canceled = true;
    await this.cleanupSession(sessionId);
    this.onEvent({
      sessionId,
      providerId: session.providerId,
      phase: "canceled",
      message: "已取消登录授权",
    });
    return { ok: true };
  }

  private readonly lastCheckedAuthStatus = new Map<string, CliAuthStatusResult["authStatus"]>();

  async checkAuth(providerId: string): Promise<CliAuthStatusResult> {
    const providers = await this.detectProvidersFn();
    const provider = providers.find((p) => p.id === providerId);
    if (!provider || !provider.cliInstalled) {
      return {
        providerId,
        authStatus: "unknown",
        detail: "未检测到该 CLI",
        checkedAt: new Date().toISOString(),
      };
    }
    const env = await engineSpawnEnv(this.rt, provider);
    const result = await probeCliAuthStatus(provider, env, true);
    const prevStatus = this.lastCheckedAuthStatus.get(providerId) ?? provider.authStatus ?? "unknown";
    this.lastCheckedAuthStatus.set(providerId, result.authStatus);
    if (result.authStatus === "authenticated" && prevStatus !== "authenticated") {
      this.rt.providerConfigCache.delete(providerId);
      syncProviderAfterLifecycleChange(this.rt, providerId);
    }
    return result;
  }

  async disposeAll(): Promise<void> {
    const ids = [...this.activeBySession.keys()];
    await Promise.all(ids.map((id) => this.cancelAuth(id)));
  }

  private async cleanupSession(sessionId: string): Promise<void> {
    const session = this.activeBySession.get(sessionId);
    if (!session) return;
    this.activeBySession.delete(sessionId);
    if (this.activeSessionByProvider.get(session.providerId) === sessionId) {
      this.activeSessionByProvider.delete(session.providerId);
    }
    if (session.acpClient) {
      await session.acpClient.close().catch(() => {});
      session.acpClient = undefined;
    }
    const child = session.child;
    session.child = undefined;
    if (child && child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGTERM");
        setTimeout(() => {
          try {
            if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
          } catch {
            // ignore
          }
        }, 600).unref();
      } catch {
        // ignore
      }
    }
  }
}
