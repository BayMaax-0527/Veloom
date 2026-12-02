import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { BrowserWindow, session, shell } from "electron";
import type {
  PluginAuthProbeResult,
  PluginAuthWindowOpenInput,
} from "../../../packages/shared/src/types.js";
import { buildStandardChromeUserAgent, isAllowedGuestUrl } from "./media-session.js";

export const PLUGIN_AUTH_PARTITION = "persist:veloom-plugin-auth";

interface OAuthDiscoveryResult {
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint?: string;
  scopesSupported?: string[];
  resource?: string;
}

function base64UrlEncode(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function parseWwwAuthenticateResourceMetadata(header: string | null): string | null {
  if (!header) return null;
  const match = /resource_metadata="([^"]+)"/i.exec(header);
  return match?.[1]?.trim() || null;
}

export async function discoverRemoteMcpOAuth(
  mcpUrl: string,
  fetchImpl: typeof fetch
): Promise<{
  requiresAuth: boolean;
  oauth: OAuthDiscoveryResult | null;
  detail?: string;
}> {
  let parsed: URL;
  try {
    parsed = new URL(mcpUrl);
  } catch {
    return { requiresAuth: false, oauth: null, detail: "无效的 Remote MCP URL" };
  }

  let resourceMetadataUrl: string | null = null;
  let requiresAuth = false;

  // 1) Probe the MCP endpoint cleanly with an unauthenticated POST/GET
  try {
    const probeRes = await fetchImpl(mcpUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "veloom-auth-probe", version: "0.1.0" },
        },
      }),
      signal: AbortSignal.timeout(5000),
    });

    if (probeRes.status === 401 || probeRes.status === 403) {
      requiresAuth = true;
      resourceMetadataUrl = parseWwwAuthenticateResourceMetadata(probeRes.headers.get("www-authenticate"));
    } else if (probeRes.ok) {
      return { requiresAuth: false, oauth: null, detail: "远程 MCP 无需额外登录，可直接连接" };
    }
  } catch (err) {
    return {
      requiresAuth: false,
      oauth: null,
      detail: `探活连接失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }

  // 2) Resolve RFC 9728 Protected Resource Metadata
  const prmCandidates = [
    ...(resourceMetadataUrl ? [resourceMetadataUrl] : []),
    `${parsed.origin}/.well-known/oauth-protected-resource${parsed.pathname === "/" ? "" : parsed.pathname}`,
    `${parsed.origin}/.well-known/oauth-protected-resource`,
  ];

  let authServerOrigin: string | null = null;
  let scopesSupported: string[] | undefined;
  let resource: string | undefined;

  for (const prmUrl of prmCandidates) {
    try {
      const res = await fetchImpl(prmUrl, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(4500),
      });
      if (!res.ok) continue;
      const doc = (await res.json()) as {
        authorization_servers?: string[];
        scopes_supported?: string[];
        resource?: string;
      };
      if (Array.isArray(doc.authorization_servers) && doc.authorization_servers[0]) {
        authServerOrigin = doc.authorization_servers[0].replace(/\/+$/, "");
        scopesSupported = Array.isArray(doc.scopes_supported) ? doc.scopes_supported : undefined;
        resource = typeof doc.resource === "string" ? doc.resource : mcpUrl;
        break;
      }
    } catch {
      // try next candidate
    }
  }

  // 3) Resolve RFC 8414 Authorization Server Metadata (or OIDC discovery)
  const asBase = authServerOrigin ?? parsed.origin;
  const asCandidates = [
    `${asBase}/.well-known/oauth-authorization-server`,
    `${asBase}/.well-known/openid-configuration`,
  ];

  for (const asUrl of asCandidates) {
    try {
      const res = await fetchImpl(asUrl, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(4500),
      });
      if (!res.ok) continue;
      const doc = (await res.json()) as {
        authorization_endpoint?: string;
        token_endpoint?: string;
        registration_endpoint?: string;
        scopes_supported?: string[];
      };
      if (doc.authorization_endpoint && doc.token_endpoint) {
        return {
          requiresAuth: true,
          oauth: {
            authorizationEndpoint: doc.authorization_endpoint,
            tokenEndpoint: doc.token_endpoint,
            registrationEndpoint: doc.registration_endpoint,
            scopesSupported: scopesSupported ?? (Array.isArray(doc.scopes_supported) ? doc.scopes_supported : undefined),
            resource,
          },
        };
      }
    } catch {
      // try next candidate
    }
  }

  return {
    requiresAuth,
    oauth: null,
    detail: requiresAuth
      ? "服务要求认证，但未公开 OAuth 2.1 动态发现元数据，请手动填入 Bearer Token 或 Header"
      : undefined,
  };
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderCallbackHtml(ok: boolean, message: string): string {
  return `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>Veloom 授权结果</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, sans-serif; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; background: #f8fafc; color: #0f172a; }
  .card { background: #fff; border: 1px solid #e2e8f0; border-radius: 16px; padding: 28px 32px; max-width: 420px; text-align: center; box-shadow: 0 8px 24px rgba(15,23,42,.06); }
  h2 { margin: 0 0 8px; font-size: 17px; }
  p { margin: 0; font-size: 13px; color: #475569; line-height: 1.5; }
</style></head>
<body><div class="card"><h2>${ok ? "授权已完成" : "授权未完成"}</h2><p>${escapeHtml(message)}</p></div></body>
</html>`;
}

export class PluginAuthWindowManager {
  private activeWindow: BrowserWindow | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private callbackServer: Server | null = null;

  constructor(
    private readonly deps: {
      getParentWindow: () => BrowserWindow | null;
      fetchImpl: typeof fetch;
      saveMcpToken: (mcpServerId: string, token: string) => Promise<void>;
      probeAuth: (input: {
        pluginKey: string;
        targetKind: "mcp_oauth" | "dingtalk" | "codex_plugin" | "agy_plugin" | "cli";
        mcpServerId?: string;
        mcpUrl?: string;
        cliCommand?: string;
        cliProfile?: string;
      }) => Promise<PluginAuthProbeResult>;
      onAuthChanged: (result: PluginAuthProbeResult) => void;
    }
  ) {}

  dispose(): void {
    this.clearTimersAndServer();
    if (this.activeWindow && !this.activeWindow.isDestroyed()) {
      this.activeWindow.close();
    }
    this.activeWindow = null;
  }

  private clearTimersAndServer(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.callbackServer) {
      try {
        this.callbackServer.close();
      } catch {
        // ignore
      }
      this.callbackServer = null;
    }
  }

  private openAuthBrowserWindow(title: string, targetUrl: string): BrowserWindow {
    if (this.activeWindow && !this.activeWindow.isDestroyed()) {
      this.activeWindow.close();
    }
    const authSession = session.fromPartition(PLUGIN_AUTH_PARTITION);
    const chromeUa = buildStandardChromeUserAgent(authSession.getUserAgent());
    authSession.setUserAgent(chromeUa);

    const parent = this.deps.getParentWindow();
    const win = new BrowserWindow({
      width: 560,
      height: 720,
      parent: parent ?? undefined,
      title: `${title} — 登录与授权`,
      autoHideMenuBar: true,
      backgroundColor: "#ffffff",
      webPreferences: {
        partition: PLUGIN_AUTH_PARTITION,
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInWorker: false,
        nodeIntegrationInSubFrames: false,
        sandbox: true,
        webSecurity: true,
        webviewTag: false,
        plugins: false,
      },
    });
    win.webContents.setUserAgent(chromeUa);
    win.webContents.on("will-attach-webview", (e) => e.preventDefault());
    win.webContents.on("will-navigate", (e, url) => {
      if (!isAllowedGuestUrl(url)) e.preventDefault();
    });
    win.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//i.test(url)) {
        return {
          action: "allow",
          overrideBrowserWindowOptions: {
            width: 520,
            height: 680,
            parent: win,
            autoHideMenuBar: true,
            webPreferences: {
              partition: PLUGIN_AUTH_PARTITION,
              contextIsolation: true,
              nodeIntegration: false,
              sandbox: true,
              webviewTag: false,
            },
          },
        };
      }
      return { action: "deny" };
    });

    this.activeWindow = win;
    void win.loadURL(targetUrl);
    return win;
  }

  async openLoginAndMonitor(input: PluginAuthWindowOpenInput): Promise<{
    ok: boolean;
    result?: PluginAuthProbeResult;
    error?: string;
  }> {
    this.clearTimersAndServer();

    if (input.targetKind === "mcp_oauth") {
      return this.runRemoteMcpOAuthFlow(input);
    }

    const fallbackUrl =
      input.authUrl ||
      (input.targetKind === "codex_plugin"
        ? "https://chatgpt.com/"
        : input.targetKind === "dingtalk"
          ? "https://open.dingtalk.com/"
          : "https://accounts.google.com/");

    if (input.openExternal) {
      await shell.openExternal(fallbackUrl);
    } else {
      const win = this.openAuthBrowserWindow(input.title, fallbackUrl);
      win.once("closed", () => {
        if (this.activeWindow === win) this.activeWindow = null;
        this.clearTimersAndServer();
        void this.recheckAndNotify(input);
      });
    }

    // Start lightweight read-only status monitor every 2.5s for automatic continuation
    this.pollTimer = setInterval(() => {
      void this.recheckAndNotify(input, true);
    }, 2500);

    // Also re-check when user returns focus to the main window (for external browser login)
    const parent = this.deps.getParentWindow();
    if (parent && !parent.isDestroyed()) {
      const onFocus = () => {
        void this.recheckAndNotify(input, true);
      };
      parent.once("focus", onFocus);
    }

    const initial = await this.recheckAndNotify(input);
    return { ok: true, result: initial };
  }

  private async recheckAndNotify(
    input: PluginAuthWindowOpenInput,
    autoCloseWhenReady = false
  ): Promise<PluginAuthProbeResult> {
    const probeKind = input.targetKind === "web_url" ? "cli" : input.targetKind;
    const result = await this.deps.probeAuth({
      pluginKey: input.pluginKey,
      targetKind: probeKind,
      mcpServerId: input.mcpServerId,
      mcpUrl: input.mcpUrl,
      cliCommand: input.cliCommand,
      cliProfile: input.cliProfile,
    });
    this.deps.onAuthChanged(result);
    if (autoCloseWhenReady && result.state === "ready") {
      this.clearTimersAndServer();
      if (this.activeWindow && !this.activeWindow.isDestroyed()) {
        this.activeWindow.close();
      }
    }
    return result;
  }

  private async runRemoteMcpOAuthFlow(input: PluginAuthWindowOpenInput): Promise<{
    ok: boolean;
    result?: PluginAuthProbeResult;
    error?: string;
  }> {
    if (!input.mcpUrl || !input.mcpServerId) {
      return { ok: false, error: "缺少 Remote MCP 地址或服务标识" };
    }

    const discovery = await discoverRemoteMcpOAuth(input.mcpUrl, this.deps.fetchImpl);
    if (!discovery.requiresAuth) {
      const ready: PluginAuthProbeResult = {
        pluginKey: input.pluginKey,
        state: "ready",
        detail: discovery.detail || "该服务无需登录，已可直接连接",
      };
      this.deps.onAuthChanged(ready);
      return { ok: true, result: ready };
    }

    if (!discovery.oauth) {
      return {
        ok: false,
        error: discovery.detail || "该服务暂不支持标准 OAuth 2.1 动态注册，请点击「配置」手动填写授权信息",
      };
    }

    const oauth = discovery.oauth;

    // 1) Spin up ephemeral localhost loopback callback server
    const codeVerifier = base64UrlEncode(randomBytes(32));
    const codeChallenge = base64UrlEncode(createHash("sha256").update(codeVerifier).digest());
    const expectedState = base64UrlEncode(randomBytes(16));

    let resolveCallback!: (payload: { code?: string; error?: string }) => void;
    const callbackPromise = new Promise<{ code?: string; error?: string }>((resolve) => {
      resolveCallback = resolve;
    });

    const server = createServer((req, res) => {
      try {
        const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
        if (reqUrl.pathname !== "/oauth/callback") {
          res.writeHead(404);
          res.end("Not Found");
          return;
        }
        const err = reqUrl.searchParams.get("error");
        const errDesc = reqUrl.searchParams.get("error_description");
        const state = reqUrl.searchParams.get("state");
        const code = reqUrl.searchParams.get("code");
        if (err) {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(renderCallbackHtml(false, errDesc || err));
          resolveCallback({ error: errDesc || err });
          return;
        }
        if (!code || state !== expectedState) {
          res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
          res.end(renderCallbackHtml(false, "授权状态校验失败，请返回 Veloom 重试。"));
          resolveCallback({ error: "OAuth state 校验失败" });
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(renderCallbackHtml(true, "登录授权成功，Veloom 正在接续并自动关闭此窗口。"));
        resolveCallback({ code });
      } catch (e) {
        res.writeHead(500);
        res.end("Internal Error");
        resolveCallback({ error: e instanceof Error ? e.message : String(e) });
      }
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    this.callbackServer = server;
    const address = server.address();
    if (!address || typeof address === "string") {
      this.clearTimersAndServer();
      return { ok: false, error: "无法创建本机 OAuth 回调监听端口" };
    }
    const redirectUri = `http://127.0.0.1:${address.port}/oauth/callback`;

    // 2) RFC 7591 Dynamic Client Registration
    let clientId = "";
    if (oauth.registrationEndpoint) {
      try {
        const regRes = await this.deps.fetchImpl(oauth.registrationEndpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({
            client_name: "Veloom Desktop",
            redirect_uris: [redirectUri],
            grant_types: ["authorization_code", "refresh_token"],
            response_types: ["code"],
            token_endpoint_auth_method: "none",
          }),
          signal: AbortSignal.timeout(6000),
        });
        if (regRes.ok) {
          const regDoc = (await regRes.json()) as { client_id?: string };
          clientId = regDoc.client_id?.trim() || "";
        }
      } catch {
        // fall through to clear error below
      }
    }

    if (!clientId) {
      this.clearTimersAndServer();
      return {
        ok: false,
        error: "目标服务未允许动态客户端注册（DCR），请点击「配置」手动填入认证 Token 或 Header",
      };
    }

    // 3) Build PKCE authorization URL and launch login window (or system browser)
    const authUrl = new URL(oauth.authorizationEndpoint);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", clientId);
    authUrl.searchParams.set("redirect_uri", redirectUri);
    authUrl.searchParams.set("state", expectedState);
    authUrl.searchParams.set("code_challenge", codeChallenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    if (oauth.resource) authUrl.searchParams.set("resource", oauth.resource);
    if (oauth.scopesSupported?.length) {
      authUrl.searchParams.set("scope", oauth.scopesSupported.slice(0, 8).join(" "));
    }

    let win: BrowserWindow | null = null;
    if (input.openExternal) {
      await shell.openExternal(authUrl.toString());
    } else {
      win = this.openAuthBrowserWindow(input.title, authUrl.toString());
      win.once("closed", () => {
        if (this.activeWindow === win) this.activeWindow = null;
        resolveCallback({ error: "登录窗口已关闭" });
      });
    }

    // Timeout after 3 minutes so callback server never leaks
    const timeoutId = setTimeout(() => resolveCallback({ error: "等待登录授权超时" }), 180_000);
    const cb = await callbackPromise;
    clearTimeout(timeoutId);
    this.clearTimersAndServer();
    if (win && !win.isDestroyed()) {
      win.close();
    }

    if (!cb.code) {
      return { ok: false, error: cb.error || "授权已取消" };
    }

    // 4) Exchange authorization code for access token
    try {
      const form = new URLSearchParams({
        grant_type: "authorization_code",
        code: cb.code,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: codeVerifier,
      });
      if (oauth.resource) form.set("resource", oauth.resource);

      const tokenRes = await this.deps.fetchImpl(oauth.tokenEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
        body: form.toString(),
        signal: AbortSignal.timeout(8000),
      });
      if (!tokenRes.ok) {
        return { ok: false, error: `换取访问令牌失败（HTTP ${tokenRes.status}）` };
      }
      const tokenDoc = (await tokenRes.json()) as { access_token?: string };
      const accessToken = tokenDoc.access_token?.trim();
      if (!accessToken) {
        return { ok: false, error: "授权响应未返回有效 access_token" };
      }

      await this.deps.saveMcpToken(input.mcpServerId, accessToken);
      const ready: PluginAuthProbeResult = {
        pluginKey: input.pluginKey,
        state: "ready",
        detail: "已完成 OAuth 2.1 授权并安全加密保存令牌，全引擎已就绪",
      };
      this.deps.onAuthChanged(ready);
      return { ok: true, result: ready };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
}
