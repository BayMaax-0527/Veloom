import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import type { McpAuthBinding, McpOAuthGrant } from "@veloom/config-store";
import {
  DEFAULT_STATIC_OAUTH_CALLBACK_PORT,
  type PluginAuthProbeResult,
  type PluginAuthWindowOpenInput,
} from "@veloom/shared";
import type { BrowserWindow, Session } from "electron";
import { isBlockedBrowserResponseIp, resolveBrowserProxyHostsForUrl } from "./BrowserBridgePolicy.js";
import {
  discoverRemoteMcpOAuth,
  exchangeMcpAuthorization,
  isLoopbackOAuthHost,
  type OAuthDnsLookup,
  oauthUrl,
  registerMcpClient,
  resolveSafeOAuthTarget,
} from "./PluginOAuth.js";
import { isBenchmarkAddress, webTunnelSource } from "./PublicWebTunnel.js";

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
  showWindow?: boolean;
  getParentWindow: () => BrowserWindow | null;
  fetchImpl: typeof fetch;
  lookupImpl?: OAuthDnsLookup;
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
  runCliLogin?: (
    input: PluginAuthWindowOpenInput,
    signal: AbortSignal,
    emitProgress: (partial: Partial<PluginAuthProbeResult>) => void
  ) => Promise<{ handled: boolean; ok?: boolean; error?: string }>;
}

function escapeHtml(raw: string): string {
  return raw
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function focusParentWindow(win: BrowserWindow | null): void {
  if (!win || win.isDestroyed()) return;
  if (typeof win.isMinimized === "function" && win.isMinimized()) {
    win.restore?.();
  }
  win.show?.();
  win.focus?.();
}

function renderOAuthCallbackHtml(pluginTitle: string, ok: boolean, detail: string): string {
  const safeTitle = escapeHtml(pluginTitle || "Veloom 插件");
  const safeDetail = escapeHtml(detail);
  const heading = ok ? `已完成「${safeTitle}」登录授权` : `「${safeTitle}」授权未完成`;
  const badgeColor = ok ? "#10b981" : "#f59e0b";
  const badgeSymbol = ok ? "✓" : "!";
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${heading} — Veloom</title>
<style>
  :root { color-scheme: light dark; }
  body {
    margin: 0; min-height: 100vh; display: grid; place-items: center;
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif;
    background: #f8fafc; color: #0f172a;
  }
  @media (prefers-color-scheme: dark) {
    body { background: #0b0f19; color: #f1f5f9; }
    .card { background: #131a2a !important; border-color: rgba(255,255,255,0.1) !important; }
    .sub { color: #94a3b8 !important; }
  }
  .card {
    max-width: 420px; width: calc(100% - 32px); padding: 32px 28px; border-radius: 18px;
    background: #ffffff; border: 1px solid #e2e8f0; text-align: center;
    box-shadow: 0 12px 32px rgba(15, 23, 42, 0.08);
  }
  .badge {
    width: 48px; height: 48px; margin: 0 auto 16px; border-radius: 999px;
    display: grid; place-items: center; font-size: 22px; font-weight: 700;
    color: #fff; background: ${badgeColor};
  }
  h1 { margin: 0 0 10px; font-size: 18px; font-weight: 600; }
  .sub { margin: 0; font-size: 14px; line-height: 1.6; color: #475569; }
</style>
</head>
<body>
  <main class="card">
    <div class="badge" aria-hidden="true">${badgeSymbol}</div>
    <h1>${heading}</h1>
    <p class="sub">${safeDetail}</p>
  </main>
  <script>setTimeout(function(){try{window.close();}catch(e){}},1200);</script>
</body>
</html>`;
}

function safeStateEquals(expected: string, actual: string | null): boolean {
  if (!actual) return false;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(actual, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

function aborted(signal: AbortSignal): string {
  return signal.reason instanceof Error ? signal.reason.message : "登录已取消";
}

export function browserAuthUrl(raw: string, origin?: URL): URL {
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
  portOptions?: { preferredPort?: number; strictPort?: boolean; pluginTitle?: string; onSettled?: () => void }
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
    if (!safeStateEquals(state, url.searchParams.get("state")) || used) {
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
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'"
    );
    const title = portOptions?.pluginTitle || "Veloom 插件";
    if (error) {
      res.end(
        renderOAuthCallbackHtml(title, false, "授权未完成，可以关闭此浏览器标签页并返回 Veloom 重试。")
      );
      portOptions?.onSettled?.();
      receive({ error: "用户或授权服务取消了授权" });
      return;
    }
    res.end(
      renderOAuthCallbackHtml(
        title,
        true,
        "已收到登录回调，Veloom 正在后台完成令牌交换并自动接续，你可以直接关闭此标签页。"
      )
    );
    portOptions?.onSettled?.();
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
    const flows = [...this.activeFlows.values()];
    this.activeFlows.clear();
    for (const flow of flows) {
      try {
        flow.abort(new Error("登录已取消"));
      } catch {
        // Isolate teardown errors so one failing listener never orphans remaining flows.
      }
    }
  }

  /**
   * Registers an external single-flight auth flow (such as GitHub CLI or Mail OAuth)
   * so repeat invocations preempt the prior flow and `dispose()` cancels all active flows on quit.
   */
  beginExternalFlow(flowKey: string, replaceReason = "已重新发起登录授权"): AbortController {
    const prior = this.activeFlows.get(flowKey);
    if (prior) {
      this.activeFlows.delete(flowKey);
      try {
        prior.abort(new Error(replaceReason));
      } catch {
        // ignore prior listener errors
      }
    }
    const flow = new AbortController();
    this.activeFlows.set(flowKey, flow);
    return flow;
  }

  endExternalFlow(flowKey: string, flow: AbortController): void {
    this.end(flowKey, flow);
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
    redirectUri?: string,
    originResource?: URL
  ) {
    const trusted = browserAuthUrl(url, originResource);
    const signal = flow.signal;
    signal.throwIfAborted();
    const isElectronFetch = Boolean(
      (this.deps.fetchImpl as { __veloomElectronFetch?: boolean } | undefined)?.__veloomElectronFetch
    );
    const isMockFetch = this.deps.fetchImpl !== globalThis.fetch && !isElectronFetch;
    await resolveSafeOAuthTarget(trusted.href, {
      resource: originResource,
      signal,
      lookupImpl: this.deps.lookupImpl,
      allowUnresolvableTestTld: isMockFetch,
    });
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
    const policyOrigin = originResource ?? trusted;
    const allowLoopbackResourceOrigin =
      originResource && isLoopbackOAuthHost(originResource.hostname) ? originResource.origin : null;
    const callbackUrl = redirectUri ? new URL(redirectUri) : null;
    const authDnsCache = new Map<string, number>();
    const preApprovedAuthUrls = new Map<string, number>();
    const isAllowedLocalAuthUrl = (parsed: URL): boolean =>
      Boolean(
        (callbackUrl && parsed.origin === callbackUrl.origin && parsed.pathname === callbackUrl.pathname) ||
          (allowLoopbackResourceOrigin && parsed.origin === allowLoopbackResourceOrigin)
      );
    const abortForSsrf = (reason: string) => {
      if (!signal.aborted) flow.abort(new Error(reason));
    };
    const checkAuthResponseIp = (rawUrl: string, rawIp: string | undefined) => {
      if (!rawIp) return;
      try {
        const parsed = new URL(rawUrl);
        if (isAllowedLocalAuthUrl(parsed)) return;
      } catch {
        abortForSsrf("安全拦截：无效的登录响应地址。");
        return;
      }
      const cleanIp = rawIp
        .trim()
        .toLowerCase()
        .replace(/^\[|\]$/g, "");
      void resolveBrowserProxyHostsForUrl(rawUrl)
        .then(async (proxyInfo) => {
          let tunnelVerified = false;
          if (isBenchmarkAddress(cleanIp) && !proxyInfo.proxyActive) {
            tunnelVerified = Boolean(
              await webTunnelSource(cleanIp, AbortSignal.timeout(1500)).catch(() => undefined)
            );
          }
          const verdict = isBlockedBrowserResponseIp({
            url: rawUrl,
            ip: cleanIp,
            proxyActive: proxyInfo.proxyActive,
            proxyHosts: proxyInfo.proxyHosts,
            tunnelVerified,
          });
          if (verdict.blocked) {
            abortForSsrf(verdict.reason ?? `安全拦截：登录响应来源 IP（${cleanIp}）违规。`);
          }
        })
        .catch(() => {
          abortForSsrf("安全拦截：无法核验登录响应来源 IP。");
        });
    };
    authSession.webRequest.onBeforeRequest((details, callback) => {
      const reqUrl = details.url;
      if (reqUrl === "about:blank" || reqUrl.startsWith("data:") || reqUrl.startsWith("blob:")) {
        callback({ cancel: false });
        return;
      }
      let parsed: URL;
      try {
        parsed = new URL(reqUrl);
        if (isAllowedLocalAuthUrl(parsed)) {
          callback({ cancel: false });
          return;
        }
        browserAuthUrl(reqUrl, policyOrigin);
      } catch {
        callback({ cancel: true });
        return;
      }
      const isFrame = details.resourceType === "mainFrame" || details.resourceType === "subFrame";
      const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
      const cachedUntil = authDnsCache.get(host);
      if (!isFrame && cachedUntil !== undefined && cachedUntil > Date.now()) {
        callback({ cancel: false });
        return;
      }
      void resolveSafeOAuthTarget(reqUrl, {
        resource: policyOrigin,
        signal,
        lookupImpl: this.deps.lookupImpl,
        allowUnresolvableTestTld: isMockFetch,
      })
        .then(() => {
          if (authDnsCache.size >= 256) {
            const oldest = authDnsCache.keys().next().value;
            if (oldest !== undefined) authDnsCache.delete(oldest);
          }
          authDnsCache.set(host, Date.now() + 15_000);
          callback({ cancel: false });
        })
        .catch((err) => {
          if (isFrame) {
            abortForSsrf(
              err instanceof Error ? err.message : `安全拦截：登录目标域名「${host}」DNS 校验失败。`
            );
          }
          callback({ cancel: true });
        });
    });
    authSession.webRequest.onBeforeRedirect?.((details) => {
      if (details.redirectURL) {
        try {
          const nextUrl = new URL(details.redirectURL);
          if (!isAllowedLocalAuthUrl(nextUrl)) {
            browserAuthUrl(details.redirectURL, policyOrigin);
          }
        } catch {
          abortForSsrf("安全拦截：登录重定向目标不安全，已中止授权流程。");
          return;
        }
      }
      checkAuthResponseIp(details.url, details.ip);
    });
    authSession.webRequest.onResponseStarted?.((details) => {
      checkAuthResponseIp(details.url, (details as { ip?: string }).ip);
    });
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
      navigateOnDragDrop: false,
    };
    const showAuthWindow = this.deps.showWindow ?? true;
    const win = new BrowserWindow({
      show: showAuthWindow,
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
        if (callbackUrl && target.origin === callbackUrl.origin && target.pathname === callbackUrl.pathname) {
          return true;
        }
        browserAuthUrl(raw, policyOrigin);
        return true;
      } catch {
        return false;
      }
    }
    const lookupImpl = this.deps.lookupImpl;
    function secure(window: BrowserWindow) {
      windows.add(window);
      window.once("closed", () => windows.delete(window));
      window.webContents.on("will-attach-webview", (e) => e.preventDefault());
      window.webContents.on("will-navigate", (e) => {
        if (!allowed(e.url)) e.preventDefault();
      });
      window.webContents.on("will-redirect", (e) => {
        if (!allowed(e.url)) {
          e.preventDefault();
          return;
        }
        const preApproved = preApprovedAuthUrls.get(e.url);
        if (preApproved !== undefined) {
          preApprovedAuthUrls.delete(e.url);
          if (preApproved > Date.now()) return;
        }
        try {
          const parsed = new URL(e.url);
          if (isAllowedLocalAuthUrl(parsed)) return;
        } catch {
          e.preventDefault();
          return;
        }
        e.preventDefault();
        void resolveSafeOAuthTarget(e.url, {
          resource: policyOrigin,
          signal,
          lookupImpl,
          allowUnresolvableTestTld: isMockFetch,
        })
          .then((target) => {
            if (signal.aborted || window.isDestroyed()) return;
            preApprovedAuthUrls.set(target.url.href, Date.now() + 5_000);
            void window.webContents.loadURL(target.url.href).catch(() => {});
          })
          .catch((err) => {
            abortForSsrf(
              err instanceof Error ? err.message : "安全拦截：登录重定向 DNS 校验失败，已中止授权流程。"
            );
          });
      });
      window.webContents.setWindowOpenHandler(({ url }) =>
        allowed(url)
          ? {
              action: "allow",
              overrideBrowserWindowOptions: {
                show: showAuthWindow,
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
        for (const window of windows) {
          try {
            if (!window.isDestroyed()) window.destroy();
          } catch {
            // ignore already destroyed window
          }
        }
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
    timeout.unref?.();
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
      if (
        this.deps.runCliLogin &&
        (input.targetKind === "cli" ||
          input.targetKind === "codex_plugin" ||
          input.targetKind === "agy_plugin")
      ) {
        const cliOutcome = await this.deps.runCliLogin(input, signal, (partial) => {
          this.deps.onAuthChanged({
            pluginKey: input.pluginKey,
            state: "needs_login",
            ...partial,
          });
        });
        if (cliOutcome.handled) {
          try {
            if (!cliOutcome.ok) {
              return { ok: false, error: cliOutcome.error || "浏览器登录授权未完成" };
            }
            const verified = await this.probe(input, signal);
            if (verified.state === "ready") {
              focusParentWindow(this.deps.getParentWindow());
            }
            return {
              ok: verified.state === "ready",
              result: verified,
              error:
                verified.state === "ready"
                  ? undefined
                  : verified.detail || "登录已完成，但尚未检测到可用授权态",
            };
          } finally {
            this.end(flowKey, flow);
          }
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
              if (result.state === "ready") {
                focusParentWindow(this.deps.getParentWindow());
                this.end(flowKey, flow);
              }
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
          timer.unref?.();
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
        if (parent && !parent.isDestroyed()) {
          parent.on("focus", onFocus);
        }
        signal.addEventListener(
          "abort",
          () => {
            if (timer) clearTimeout(timer);
            if (parent && !parent.isDestroyed()) {
              try {
                parent.off("focus", onFocus);
              } catch {
                // parent BrowserWindow may already be torn down on quit
              }
            }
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
      lookupImpl: this.deps.lookupImpl,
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
    const { redirectUri, callback, received } = await listenForCode(state, signal, {
      ...(configuredClientId
        ? {
            preferredPort: binding.oauthCallbackPort ?? DEFAULT_STATIC_OAUTH_CALLBACK_PORT,
            strictPort: Boolean(binding.oauthCallbackPort),
          }
        : {}),
      pluginTitle: input.title,
      onSettled: () => focusParentWindow(this.deps.getParentWindow()),
    });
    const clientId =
      configuredClientId ||
      (await registerMcpClient(oauth, redirectUri, fetchImpl, signal, {
        lookupImpl: this.deps.lookupImpl,
      }));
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
      redirectUri,
      new URL(binding.url)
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
      binding.oauthClientSecret,
      { lookupImpl: this.deps.lookupImpl }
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
