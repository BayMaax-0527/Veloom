import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { BrowserWindow, Session } from "electron";
import {
  DEFAULT_STATIC_OAUTH_CALLBACK_PORT,
  type PluginAuthProbeResult,
  type PluginAuthWindowOpenInput,
} from "../../../packages/shared/src/Types.js";
import type { McpAuthBinding, McpOAuthGrant } from "../../../packages/config-store/src/Store.js";
import {
  discoverRemoteMcpOAuth,
  exchangeMcpAuthorization,
  oauthUrl,
  registerMcpClient,
} from "./PluginOAuth.js";
export {
  discoverRemoteMcpOAuth,
  findMissingStdioEnvKeys,
  probeHttpMcpAuthState,
  refreshRemoteMcpGrant,
} from "./PluginOAuth.js";

const EMBEDDED_WEBVIEW_BLOCKED_AUTH_HOSTS = new Set(["accounts.google.com", "appleid.apple.com"]);

export const PLUGIN_AUTH_PARTITION = "veloom-plugin-auth";

type Result = { ok: boolean; result?: PluginAuthProbeResult; error?: string };
interface Dependencies {
  getParentWindow: () => BrowserWindow | null;
  fetchImpl: typeof fetch;
  saveMcpToken: (id: string, grant: McpOAuthGrant, binding: McpAuthBinding) => Promise<void>;
  probeAuth: (input: {
    pluginKey: string;
    targetKind: "mcp_oauth" | "codex_plugin" | "agy_plugin" | "cli";
    mcpServerId?: string;
    mcpUrl?: string;
    cliCommand?: string;
    cliProfile?: string;
  }) => Promise<PluginAuthProbeResult>;
  onAuthChanged: (result: PluginAuthProbeResult) => void;
  openExternal?: (url: string) => Promise<void>;
  configureAuthSession?: (authSession: Session) => Promise<void>;
}

function aborted(signal: AbortSignal): string {
  return signal.reason instanceof Error ? signal.reason.message : "登录已取消";
}

function browserAuthUrl(raw: string, origin?: URL): URL {
  const url = new URL(raw);
  const endpoint = new URL(url);
  endpoint.hash = "";
  oauthUrl(endpoint.href, origin);
  return url;
}

function interruptible<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new Error(aborted(signal)));
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

async function listenForCode(
  state: string,
  signal: AbortSignal,
  portOptions?: { preferredPort?: number; strictPort?: boolean }
) {
  signal.throwIfAborted();
  let receive!: (value: { code?: string; error?: string }) => void;
  const callback = new Promise<{ code?: string; error?: string }>((resolve) => {
    receive = resolve;
  });
  let authority = "";
  let used = false;
  const server = createServer((req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.setHeader("Connection", "close");
    let url: URL;
    try {
      url = new URL(req.url || "/", "http://127.0.0.1");
    } catch {
      res.writeHead(400).end();
      return;
    }
    if (req.method !== "GET" || req.headers.host !== authority || url.pathname !== "/oauth/callback") {
      res.writeHead(404).end();
      return;
    }
    if (url.searchParams.get("state") !== state || used) {
      res.writeHead(400).end("授权请求无效，当前登录仍在等待有效回调。");
      return;
    }
    const code = url.searchParams.get("code");
    const error = url.searchParams.get("error");
    if (!code && !error) {
      res.writeHead(400).end("缺少授权结果。");
      return;
    }
    used = true;
    server.close();
    if (error) {
      res.end("授权未完成，可以返回 Veloom。");
      receive({ error: "用户或授权服务取消了授权" });
      return;
    }
    res.end("已收到登录回调，请返回 Veloom 查看最终连接状态。");
    receive({ code: code! });
  });
  server.requestTimeout = 10_000;
  const cleanup = () => {
    server.close();
    server.closeAllConnections();
    receive({ error: aborted(signal) });
  };
  signal.addEventListener("abort", cleanup, { once: true });
  const tryListen = (port: number) =>
    interruptible(
      new Promise<void>((resolve, reject) => {
        const onError = (err: Error) => {
          server.off("listening", onListening);
          reject(err);
        };
        const onListening = () => {
          server.off("error", onError);
          resolve();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen({ host: "127.0.0.1", port, signal });
      }),
      signal
    );
  try {
    const requestedPort = portOptions?.preferredPort ?? 0;
    try {
      await tryListen(requestedPort);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (requestedPort > 0 && code === "EADDRINUSE") {
        if (portOptions?.strictPort) {
          throw new Error(
            `本地 OAuth 回调端口 ${requestedPort} 已被占用，请在配置中更换回调端口或关闭占用进程后重试`
          );
        }
        await tryListen(0);
      } else {
        throw err;
      }
    }
    signal.throwIfAborted();
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("无法创建本机登录回调");
    authority = `127.0.0.1:${address.port}`;
    return { redirectUri: `http://${authority}/oauth/callback`, callback, received: () => used };
  } catch (error) {
    cleanup();
    throw error;
  }
}

export class PluginAuthWindowManager {
  private readonly activeFlows = new Map<string, AbortController>();

  constructor(private readonly deps: Dependencies) {}

  dispose(): void {
    for (const flow of this.activeFlows.values()) {
      flow.abort(new Error("登录已取消"));
    }
    this.activeFlows.clear();
  }

  private flowKeyFor(input: PluginAuthWindowOpenInput): string {
    return `${input.targetKind}:${input.mcpServerId || input.pluginKey || input.authUrl || "default"}`;
  }

  private end(flowKey: string, flow: AbortController) {
    if (this.activeFlows.get(flowKey) === flow) this.activeFlows.delete(flowKey);
    if (!flow.signal.aborted) flow.abort(new Error("登录流程已结束"));
  }

  private async openPage(
    input: PluginAuthWindowOpenInput,
    url: string,
    flow: AbortController,
    closed: () => void,
    redirectUri?: string
  ) {
    const trusted = browserAuthUrl(url);
    const signal = flow.signal;
    signal.throwIfAborted();
    if (input.openExternal) {
      const launch =
        this.deps.openExternal ??
        (async (target: string) => {
          await (await import("electron")).shell.openExternal(target);
        });
      await interruptible(launch(trusted.href), signal);
      return;
    }
    const [{ BrowserWindow, session }, { buildStandardChromeUserAgent }] = await Promise.all([
      import("electron"),
      import("./MediaSession.js"),
    ]);
    signal.throwIfAborted();
    const partition = `${PLUGIN_AUTH_PARTITION}-${randomUUID()}`;
    const authSession = session.fromPartition(partition, { cache: false });
    await this.deps.configureAuthSession?.(authSession);
    signal.throwIfAborted();
    authSession.setPermissionRequestHandler((_wc, _permission, allow) => allow(false));
    authSession.setPermissionCheckHandler(() => false);
    authSession.setDevicePermissionHandler(() => false);
    authSession.on("will-download", (e) => e.preventDefault());
    authSession.setUserAgent(buildStandardChromeUserAgent(authSession.getUserAgent()));
    const prefs = {
      partition,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      sandbox: true,
      webSecurity: true,
      webviewTag: false,
      plugins: false,
    };
    const win = new BrowserWindow({
      width: 560,
      height: 720,
      parent: this.deps.getParentWindow() ?? undefined,
      title: `${input.title} — 登录与授权`,
      autoHideMenuBar: true,
      backgroundColor: "#ffffff",
      webPreferences: prefs,
    });
    const windows = new Set<BrowserWindow>();
    function allowed(raw: string) {
      try {
        const target = new URL(raw);
        if (redirectUri) {
          const callback = new URL(redirectUri);
          if (target.origin === callback.origin && target.pathname === callback.pathname) return true;
        }
        browserAuthUrl(raw, trusted);
        return true;
      } catch {
        return false;
      }
    }
    function secure(window: BrowserWindow) {
      windows.add(window);
      window.once("closed", () => windows.delete(window));
      window.webContents.on("will-attach-webview", (e) => e.preventDefault());
      window.webContents.on("will-navigate", (e) => {
        if (!allowed(e.url)) e.preventDefault();
      });
      window.webContents.on("will-redirect", (e) => {
        if (!allowed(e.url)) e.preventDefault();
      });
      window.webContents.setWindowOpenHandler(({ url }) =>
        allowed(url)
          ? {
              action: "allow",
              overrideBrowserWindowOptions: {
                width: 520,
                height: 680,
                parent: window,
                autoHideMenuBar: true,
                webPreferences: prefs,
              },
            }
          : { action: "deny" }
      );
      window.webContents.on("did-create-window", secure);
    }
    secure(win);
    signal.addEventListener(
      "abort",
      () => {
        for (const window of windows) if (!window.isDestroyed()) window.destroy();
        void authSession.clearStorageData().catch(() => {});
      },
      { once: true }
    );
    win.once("closed", () => {
      if (!signal.aborted) closed();
    });
    win.webContents.on("did-fail-load", (_e, errorCode, errorDescription, _url, isMainFrame) => {
      if (isMainFrame && !signal.aborted && errorCode !== -3) {
        flow.abort(new Error(`登录页面加载失败：${errorDescription || errorCode}`));
      }
    });
    void win.loadURL(trusted.href).catch((error) => {
      if (!signal.aborted && error?.code !== "ERR_ABORTED") flow.abort(new Error("登录页面加载失败"));
    });
  }

  async openLoginAndMonitor(input: PluginAuthWindowOpenInput, binding?: McpAuthBinding): Promise<Result> {
    const flowKey = this.flowKeyFor(input);
    const prior = this.activeFlows.get(flowKey);
    if (prior) {
      prior.abort(new Error("已重新打开该插件登录窗口"));
      this.activeFlows.delete(flowKey);
    }
    const flow = new AbortController();
    this.activeFlows.set(flowKey, flow);
    const signal = flow.signal;
    const timeout = setTimeout(() => flow.abort(new Error("等待登录授权超时")), 180_000);
    signal.addEventListener("abort", () => clearTimeout(timeout), { once: true });
    try {
      if (input.targetKind === "mcp_oauth") {
        if (!input.mcpServerId || !binding || !input.mcpUrl || oauthUrl(input.mcpUrl).href !== binding.url) {
          throw new Error("请重新打开已登记的 HTTP MCP 服务");
        }
        try {
          return await this.remote(input, binding, flow);
        } finally {
          this.end(flowKey, flow);
        }
      }
      const url =
        input.authUrl ||
        (
          {
            codex_plugin: "https://chatgpt.com/",
            cli: "",
            agy_plugin: "https://accounts.google.com/",
            web_url: "",
          } as const
        )[input.targetKind];
      if (!url) throw new Error("该插件未提供登录地址");
      let pending: Promise<PluginAuthProbeResult> | undefined;
      const check = () => {
        if (!pending)
          pending = this.probe(input, signal)
            .then((result) => {
              if (result.state === "ready") this.end(flowKey, flow);
              return result;
            })
            .finally(() => {
              pending = undefined;
            });
        return pending;
      };
      const finalCheck = () => {
        void check()
          .catch(() => {})
          .finally(() => this.end(flowKey, flow));
      };
      await this.openPage(input, url, flow, finalCheck);
      const result = await check();
      if (!signal.aborted) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        let delayMs = 4000;
        const scheduleNext = () => {
          if (signal.aborted) return;
          if (timer) clearTimeout(timer);
          timer = setTimeout(() => {
            if (signal.aborted) return;
            void check()
              .catch(() => {})
              .finally(() => {
                delayMs = Math.min(15_000, Math.round(delayMs * 1.5));
                scheduleNext();
              });
          }, delayMs);
        };
        const onFocus = () => {
          if (signal.aborted) return;
          delayMs = 4000;
          void check()
            .catch(() => {})
            .finally(scheduleNext);
        };
        scheduleNext();
        const parent = this.deps.getParentWindow();
        parent?.on("focus", onFocus);
        signal.addEventListener(
          "abort",
          () => {
            if (timer) clearTimeout(timer);
            parent?.off("focus", onFocus);
          },
          { once: true }
        );
      }
      return { ok: true, result };
    } catch (error) {
      this.end(flowKey, flow);
      return { ok: false, error: error instanceof Error ? error.message : "登录未完成" };
    }
  }

  private async probe(input: PluginAuthWindowOpenInput, signal: AbortSignal) {
    signal.throwIfAborted();
    const result = await interruptible(
      this.deps.probeAuth({
        ...input,
        targetKind: input.targetKind === "web_url" ? "cli" : input.targetKind,
      }),
      signal
    );
    signal.throwIfAborted();
    this.deps.onAuthChanged(result);
    return result;
  }

  private async remote(
    input: PluginAuthWindowOpenInput,
    binding: McpAuthBinding,
    flow: AbortController
  ): Promise<Result> {
    const signal = flow.signal;
    const { fetchImpl } = this.deps;
    const discovery = await discoverRemoteMcpOAuth(binding.url, fetchImpl, signal, binding.resourceHeaders, {
      checkProtectedResourceOnOk: true,
      staticClientId: binding.oauthClientId,
    });
    signal.throwIfAborted();
    if (discovery.unavailable) throw new Error(discovery.detail);
    if (!discovery.requiresAuth) {
      const result = await this.probe(input, signal);
      return {
        ok: result.state === "ready",
        result,
        error: result.state === "ready" ? undefined : result.detail,
      };
    }
    const oauth = discovery.oauth;
    if (!oauth) throw new Error(discovery.detail || "该服务未提供标准 OAuth 配置");
    const verifier = randomBytes(32).toString("base64url");
    const state = randomBytes(24).toString("base64url");
    const configuredClientId = binding.oauthClientId?.trim();
    const { redirectUri, callback, received } = await listenForCode(
      state,
      signal,
      configuredClientId
        ? {
            preferredPort: binding.oauthCallbackPort ?? DEFAULT_STATIC_OAUTH_CALLBACK_PORT,
            strictPort: Boolean(binding.oauthCallbackPort),
          }
        : undefined
    );
    const clientId = configuredClientId || (await registerMcpClient(oauth, redirectUri, fetchImpl, signal));
    const authUrl = new URL(oauth.authorizationEndpoint);
    const params = {
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      state,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      resource: oauth.resource,
    };
    for (const [name, value] of Object.entries(params)) authUrl.searchParams.set(name, value);
    const requestedScopes = binding.oauthScopes?.trim() || oauth.scopesSupported.join(" ");
    if (requestedScopes) authUrl.searchParams.set("scope", requestedScopes);
    const isGoogleAuth = authUrl.hostname === "accounts.google.com";
    if (isGoogleAuth) {
      // Request offline refresh_token on Google OAuth.
      authUrl.searchParams.set("access_type", "offline");
      authUrl.searchParams.set("prompt", "consent");
    }
    const forceExternalBrowser = EMBEDDED_WEBVIEW_BLOCKED_AUTH_HOSTS.has(authUrl.hostname);
    await this.openPage(
      forceExternalBrowser ? { ...input, openExternal: true } : input,
      authUrl.href,
      flow,
      () => {
        if (!received()) flow.abort(new Error("登录窗口已关闭"));
      },
      redirectUri
    );
    const result = await interruptible(callback, signal);
    if (!result.code) throw new Error(result.error || "授权已取消");
    const grant = await exchangeMcpAuthorization(
      oauth,
      clientId,
      result.code,
      redirectUri,
      verifier,
      fetchImpl,
      signal,
      binding.oauthClientSecret
    );
    signal.throwIfAborted();
    await this.deps.saveMcpToken(input.mcpServerId!, grant, binding);
    const checked = await this.probe(input, signal);
    return {
      ok: checked.state === "ready",
      result: checked,
      error: checked.state === "ready" ? undefined : checked.detail || "已保存授权，连接尚未就绪",
    };
  }
}
