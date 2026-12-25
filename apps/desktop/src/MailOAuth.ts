import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import type {
  MailAccountConfig,
  MailAccountUpsertInput,
  MailOAuthLoginInput,
  MailOAuthProvider,
} from "@veloom/shared/OfficeConnectorTypes.js";
import { hasSameMailCredentialBinding } from "@veloom/shared/OfficeConnectorTypes.js";

export const MAIL_OAUTH_REFRESH_LEEWAY_MS = 120_000;
const DEFAULT_LOGIN_TIMEOUT_MS = 180_000;
const TOKEN_HTTP_TIMEOUT_MS = 12_000;
const MAX_TOKEN_RESPONSE_BYTES = 256 * 1024;

export interface MailOAuthProviderEndpoints {
  provider: MailOAuthProvider;
  preset: "gmail" | "outlook";
  label: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  userinfoEndpoint?: string;
  imapHost: string;
  imapPort: number;
  imapTls: boolean;
  smtpHost: string;
  smtpPort: number;
  smtpTls: boolean;
  defaultScopes: string[];
  readOnlyScopes: string[];
  envClientIdKey: string;
  envClientSecretKey?: string;
  extraAuthParams?: Record<string, string>;
}

export const MAIL_OAUTH_PROVIDERS: Record<MailOAuthProvider, MailOAuthProviderEndpoints> = {
  google: {
    provider: "google",
    preset: "gmail",
    label: "Gmail",
    authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenEndpoint: "https://oauth2.googleapis.com/token",
    userinfoEndpoint: "https://openidconnect.googleapis.com/v1/userinfo",
    imapHost: "imap.gmail.com",
    imapPort: 993,
    imapTls: true,
    smtpHost: "smtp.gmail.com",
    smtpPort: 465,
    smtpTls: true,
    defaultScopes: ["https://mail.google.com/", "openid", "email"],
    readOnlyScopes: ["https://mail.google.com/", "openid", "email"],
    envClientIdKey: "VELOOM_GMAIL_OAUTH_CLIENT_ID",
    envClientSecretKey: "VELOOM_GMAIL_OAUTH_CLIENT_SECRET",
    extraAuthParams: {
      access_type: "offline",
      prompt: "consent select_account",
      include_granted_scopes: "true",
    },
  },
  microsoft: {
    provider: "microsoft",
    preset: "outlook",
    label: "Microsoft 365 / Outlook",
    authorizationEndpoint: "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
    tokenEndpoint: "https://login.microsoftonline.com/common/oauth2/v2.0/token",
    imapHost: "outlook.office365.com",
    imapPort: 993,
    imapTls: true,
    smtpHost: "smtp.office365.com",
    smtpPort: 587,
    smtpTls: false,
    defaultScopes: [
      "https://outlook.office.com/IMAP.AccessAsUser.All",
      "https://outlook.office.com/SMTP.Send",
      "offline_access",
      "openid",
      "email",
    ],
    readOnlyScopes: ["https://outlook.office.com/IMAP.AccessAsUser.All", "offline_access", "openid", "email"],
    envClientIdKey: "VELOOM_MICROSOFT_OAUTH_CLIENT_ID",
    extraAuthParams: {
      prompt: "select_account",
    },
  },
};

const PERMANENT_OAUTH_ERRORS = new Set([
  "invalid_grant",
  "invalid_client",
  "unauthorized_client",
  "access_denied",
  "interaction_required",
  "consent_required",
  "login_required",
]);

export interface MailOAuthStore {
  listMailAccountsWithSecrets(): Promise<MailAccountConfig[]>;
  upsertMailAccount(input: MailAccountUpsertInput): Promise<MailAccountConfig>;
  updateMailOAuthTokens(
    id: string,
    patch: {
      oauthAccessToken?: string | null;
      oauthRefreshToken?: string | null;
      oauthExpiresAt?: string | null;
      oauthScopes?: string[];
      oauthNeedsReauth?: boolean;
      capabilities?: MailAccountConfig["capabilities"];
      lastError?: string | null;
    }
  ): Promise<MailAccountConfig | null>;
}

export class MailOAuthError extends Error {
  constructor(
    message: string,
    readonly permanent: boolean,
    readonly oauthCode?: string
  ) {
    super(message);
    this.name = "MailOAuthError";
  }
}

export function presetToMailOAuthProvider(preset: "gmail" | "outlook"): MailOAuthProvider {
  return preset === "gmail" ? "google" : "microsoft";
}

export function resolveMailOAuthClientId(
  provider: MailOAuthProvider,
  explicitClientId?: string,
  env: Record<string, string | undefined> = process.env
): string {
  const custom = explicitClientId?.trim();
  if (custom) return custom;
  const spec = MAIL_OAUTH_PROVIDERS[provider];
  const fromEnv = env[spec.envClientIdKey]?.trim();
  if (fromEnv) return fromEnv;
  throw new MailOAuthError(
    `尚未配置 ${spec.label} 桌面 OAuth Client ID。请展开「高级 OAuth 选项」填入自有桌面应用 Client ID，或改用应用专用密码。`,
    false
  );
}

export function resolveMailOAuthClientSecret(
  provider: MailOAuthProvider,
  env: Record<string, string | undefined> = process.env
): string | undefined {
  const key = MAIL_OAUTH_PROVIDERS[provider].envClientSecretKey;
  if (!key) return undefined;
  const val = env[key]?.trim();
  return val || undefined;
}

function safeStateEquals(expected: string, actual: string | null): boolean {
  if (!actual) return false;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(actual, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Classifies Microsoft Exchange Online / enterprise SMTP AUTH restriction errors so
 * read-only IMAP access can stay usable while explaining clearly why SMTP send is disabled.
 */
export function detectSmtpAuthRestriction(errorMessage: string): string | null {
  const msg = errorMessage || "";
  if (
    /5\.7\.139|SmtpClientAuthentication\s+is\s+disabled/i.test(msg) ||
    /Authentication unsuccessful.*SmtpClientAuthentication/i.test(msg)
  ) {
    return "当前 Microsoft 365 租户或邮箱已禁用 SMTP AUTH 发信，仅保留已获准的收件箱/已发箱只读能力。";
  }
  if (/SMTP\s+AUTH\s+(?:is\s+)?disabled|disabled\s+for\s+the\s+tenant/i.test(msg)) {
    return "当前邮箱服务已禁用 SMTP 发信权限，已保留只读能力。";
  }
  return null;
}

export function createPkcePair(): { verifier: string; challenge: string; method: "S256" } {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier, "ascii").digest("base64url");
  return { verifier, challenge, method: "S256" };
}

export function decodeJwtPayloadEmail(idToken?: string): string | null {
  if (!idToken || typeof idToken !== "string") return null;
  const parts = idToken.split(".");
  if (parts.length < 2) return null;
  try {
    const json = Buffer.from(parts[1], "base64url").toString("utf8");
    const parsed = JSON.parse(json) as Record<string, unknown>;
    for (const field of ["email", "preferred_username", "upn"]) {
      const candidate = parsed[field];
      if (typeof candidate === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(candidate.trim())) {
        return candidate.trim().toLowerCase();
      }
    }
    return null;
  } catch {
    return null;
  }
}

function escapeHtml(raw: string): string {
  return raw
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function renderMailCallbackHtml(title: string, ok: boolean, detail: string): string {
  const heading = escapeHtml(ok ? `已完成「${title}」邮箱授权` : `「${title}」邮箱授权未完成`);
  const safeDetail = escapeHtml(detail);
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${heading}</title></head><body style="font-family:system-ui,-apple-system,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;padding:24px"><main style="max-width:420px;text-align:center"><h1>${heading}</h1><p>${safeDetail}</p></main><script>setTimeout(function(){try{window.close();}catch(e){}},1200);</script></body></html>`;
}

async function readBoundedJson(res: Response): Promise<Record<string, unknown>> {
  const reader = res.body?.getReader();
  let text = "";
  if (!reader) {
    text = await res.text();
  } else {
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_TOKEN_RESPONSE_BYTES) {
          await reader.cancel().catch(() => {});
          throw new MailOAuthError("邮箱授权服务返回体过大", false);
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    text = Buffer.concat(chunks).toString("utf8");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    if (!res.ok) throw new MailOAuthError(`邮箱授权服务返回 HTTP ${res.status}`, false);
    throw new MailOAuthError("邮箱授权响应不是有效的 JSON", false);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new MailOAuthError("邮箱授权响应格式无效", false);
  }
  const obj = parsed as Record<string, unknown>;
  if (!res.ok) {
    const code = typeof obj.error === "string" ? obj.error.trim().toLowerCase() : "";
    const permanent = PERMANENT_OAUTH_ERRORS.has(code);
    throw new MailOAuthError(
      permanent
        ? `邮箱 OAuth 授权已失效或被撤回（${code}），请重新通过浏览器登录`
        : `邮箱 OAuth 令牌请求失败（HTTP ${res.status}${code ? `: ${code}` : ""}）`,
      permanent,
      code || undefined
    );
  }
  return obj;
}

async function oauthPostForm(
  fetchImpl: typeof fetch,
  url: string,
  form: URLSearchParams,
  signal?: AbortSignal
): Promise<Record<string, unknown>> {
  const timeout = AbortSignal.timeout(TOKEN_HTTP_TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const res = await fetchImpl(url, {
    method: "POST",
    redirect: "error",
    credentials: "omit",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: form.toString(),
    signal: combined,
  });
  if (res.redirected || (res.status >= 300 && res.status < 400)) {
    await res.body?.cancel().catch(() => {});
    throw new MailOAuthError(`邮箱授权端点发生重定向（HTTP ${res.status}），已拒绝继续`, false);
  }
  return readBoundedJson(res);
}

export async function listenMailOAuthCallback(options: {
  state: string;
  label: string;
  signal: AbortSignal;
}): Promise<{
  redirectUri: string;
  waitForCode: () => Promise<string>;
  close: () => void;
}> {
  options.signal.throwIfAborted();
  let settle!: (result: { code?: string; error?: string }) => void;
  const resultPromise = new Promise<{ code?: string; error?: string }>((resolve) => {
    settle = resolve;
  });
  let authority = "";
  let consumed = false;

  const server = createServer((req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Connection", "close");
    let url: URL;
    try {
      url = new URL(req.url || "/", "http://127.0.0.1");
    } catch {
      res.writeHead(400).end("Bad Request");
      return;
    }
    if (req.method !== "GET" || req.headers.host !== authority || url.pathname !== "/oauth/callback") {
      res.writeHead(404).end("Not Found");
      return;
    }
    if (consumed || !safeStateEquals(options.state, url.searchParams.get("state"))) {
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" }).end("授权状态不匹配或回调已失效。");
      return;
    }
    const error = url.searchParams.get("error");
    const code = url.searchParams.get("code");
    if (!error && !code) {
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" }).end("缺少授权码。");
      return;
    }
    consumed = true;
    server.close();
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'",
    });
    if (error) {
      res.end(
        renderMailCallbackHtml(options.label, false, "授权已取消或被拒绝，可关闭此页面并返回 Veloom。")
      );
      settle({ error: "用户或邮箱服务取消了浏览器登录授权" });
      return;
    }
    res.end(
      renderMailCallbackHtml(options.label, true, "授权回调已接收，Veloom 正在完成验证，可直接关闭此页。")
    );
    settle({ code: code! });
  });
  server.requestTimeout = 10_000;

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    options.signal.removeEventListener("abort", onAbort);
    try {
      server.close();
      server.closeAllConnections();
    } catch {
      // ignore
    }
  };
  const onAbort = () => {
    close();
    settle({ error: "邮箱浏览器登录已超时或被取消" });
  };
  options.signal.addEventListener("abort", onAbort, { once: true });

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen({ host: "127.0.0.1", port: 0 }, () => {
        server.off("error", reject);
        resolve();
      });
    });
  } catch (err) {
    close();
    throw err;
  }

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    close();
    throw new MailOAuthError("无法启动本机回环 OAuth 回调服务", false);
  }
  authority = `127.0.0.1:${addr.port}`;
  const redirectUri = `http://${authority}/oauth/callback`;

  return {
    redirectUri,
    close,
    waitForCode: async () => {
      try {
        const res = await resultPromise;
        if (res.error || !res.code) {
          throw new MailOAuthError(res.error || "未收到有效授权码", false);
        }
        return res.code;
      } finally {
        close();
      }
    },
  };
}

export interface MailOAuthExchangeResult {
  accessToken: string;
  refreshToken?: string;
  expiresAt: string | null;
  scopes: string[];
  email: string;
}

export async function runMailBrowserOAuthFlow(params: {
  input: MailOAuthLoginInput;
  openExternal: (url: string) => Promise<void>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
  env?: Record<string, string | undefined>;
  endpointsOverride?: Partial<MailOAuthProviderEndpoints>;
}): Promise<{
  provider: MailOAuthProvider;
  clientId: string;
  spec: MailOAuthProviderEndpoints;
  tokens: MailOAuthExchangeResult;
}> {
  const provider = presetToMailOAuthProvider(params.input.preset);
  const spec: MailOAuthProviderEndpoints = {
    ...MAIL_OAUTH_PROVIDERS[provider],
    ...(params.endpointsOverride ?? {}),
  };
  const clientId = resolveMailOAuthClientId(provider, params.input.clientId, params.env);
  const scopes = params.input.includeSmtp === false ? spec.readOnlyScopes : spec.defaultScopes;
  const state = randomBytes(24).toString("base64url");
  const pkce = createPkcePair();
  const fetchImpl = params.fetchImpl ?? fetch;

  const timeoutSignal = AbortSignal.timeout(params.timeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS);
  const combinedSignal = params.signal ? AbortSignal.any([params.signal, timeoutSignal]) : timeoutSignal;

  const listener = await listenMailOAuthCallback({
    state,
    label: spec.label,
    signal: combinedSignal,
  });

  let authUrl: URL;
  try {
    authUrl = new URL(spec.authorizationEndpoint);
    authUrl.searchParams.set("client_id", clientId);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("redirect_uri", listener.redirectUri);
    authUrl.searchParams.set("scope", scopes.join(" "));
    authUrl.searchParams.set("state", state);
    authUrl.searchParams.set("code_challenge", pkce.challenge);
    authUrl.searchParams.set("code_challenge_method", pkce.method);
    if (params.input.emailHint?.trim()) {
      authUrl.searchParams.set("login_hint", params.input.emailHint.trim());
    }
    for (const [k, v] of Object.entries(spec.extraAuthParams ?? {})) {
      authUrl.searchParams.set(k, v);
    }
  } catch (err) {
    listener.close();
    throw err;
  }

  try {
    await params.openExternal(authUrl.href);
  } catch (err) {
    listener.close();
    throw new MailOAuthError(
      `无法打开系统浏览器完成 ${spec.label} 登录：${err instanceof Error ? err.message : String(err)}`,
      false
    );
  }

  const code = await listener.waitForCode();
  const form = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    client_id: clientId,
    redirect_uri: listener.redirectUri,
    code_verifier: pkce.verifier,
  });
  const clientSecret = resolveMailOAuthClientSecret(provider, params.env);
  if (clientSecret) form.set("client_secret", clientSecret);
  const tokenJson = await oauthPostForm(fetchImpl, spec.tokenEndpoint, form, combinedSignal);
  const accessToken = typeof tokenJson.access_token === "string" ? tokenJson.access_token.trim() : "";
  if (!accessToken) {
    throw new MailOAuthError("邮箱授权服务未返回访问令牌", false);
  }
  const refreshToken =
    typeof tokenJson.refresh_token === "string" && tokenJson.refresh_token.trim()
      ? tokenJson.refresh_token.trim()
      : undefined;
  const expiresInSec =
    typeof tokenJson.expires_in === "number" ? tokenJson.expires_in : Number(tokenJson.expires_in);
  const expiresAt =
    Number.isFinite(expiresInSec) && expiresInSec > 0
      ? new Date(Date.now() + expiresInSec * 1000).toISOString()
      : null;
  const grantedScopes =
    typeof tokenJson.scope === "string" && tokenJson.scope.trim()
      ? tokenJson.scope.trim().split(/\s+/).filter(Boolean)
      : [...scopes];

  let email = decodeJwtPayloadEmail(typeof tokenJson.id_token === "string" ? tokenJson.id_token : undefined);
  if (!email && spec.userinfoEndpoint) {
    try {
      const uiRes = await fetchImpl(spec.userinfoEndpoint, {
        method: "GET",
        redirect: "error",
        credentials: "omit",
        headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
        signal: AbortSignal.any([combinedSignal, AbortSignal.timeout(TOKEN_HTTP_TIMEOUT_MS)]),
      });
      if (uiRes.ok) {
        const uiJson = await readBoundedJson(uiRes);
        if (typeof uiJson.email === "string" && uiJson.email.includes("@")) {
          email = uiJson.email.trim().toLowerCase();
        }
      }
    } catch {
      // Fall back to emailHint validation below
    }
  }
  const hintedEmail = params.input.emailHint?.trim().toLowerCase() || "";
  if (!email && hintedEmail && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(hintedEmail)) {
    email = hintedEmail;
  }
  if (!email) {
    throw new MailOAuthError("未能从邮箱 OAuth 授权结果核实邮箱地址，请填写邮箱地址后重试", false);
  }
  if (hintedEmail && email !== hintedEmail) {
    throw new MailOAuthError(
      `浏览器登录的邮箱账号（${email}）与所填账号（${hintedEmail}）不一致，已取消保存授权`,
      false
    );
  }

  return {
    provider,
    clientId,
    spec,
    tokens: {
      accessToken,
      refreshToken,
      expiresAt,
      scopes: grantedScopes,
      email,
    },
  };
}

export class MailOAuthCredentialManager {
  private readonly inFlightRefreshes = new Map<string, Promise<MailAccountConfig>>();

  constructor(
    private readonly store: MailOAuthStore,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
    private readonly tokenEndpointOverride?: Partial<Record<MailOAuthProvider, string>>
  ) {}

  needsRefresh(account: MailAccountConfig): boolean {
    if (account.authType !== "xoauth2") return false;
    if (!account.oauthAccessToken?.trim()) return true;
    if (!account.oauthExpiresAt) return false;
    const expMs = Date.parse(account.oauthExpiresAt);
    if (!Number.isFinite(expMs)) return false;
    return expMs - this.now() <= MAIL_OAUTH_REFRESH_LEEWAY_MS;
  }

  async ensureFreshAccount(
    account: MailAccountConfig,
    options?: { forceRefresh?: boolean; signal?: AbortSignal }
  ): Promise<MailAccountConfig> {
    if (account.authType !== "xoauth2") return account;
    if (account.oauthNeedsReauth) {
      throw new MailOAuthError("邮箱 OAuth 授权已失效，请在设置中重新通过浏览器登录", true);
    }
    if (!options?.forceRefresh && !this.needsRefresh(account)) {
      return account;
    }
    const callerSignal = options?.signal;
    callerSignal?.throwIfAborted();
    let promise = this.inFlightRefreshes.get(account.id);
    if (!promise) {
      // Decouple the shared single-flight HTTP refresh from any single caller's AbortSignal
      // so one cancelled poll never aborts another coalesced caller's token rotation.
      const created = this.performRefresh(account).finally(() => {
        if (this.inFlightRefreshes.get(account.id) === created) {
          this.inFlightRefreshes.delete(account.id);
        }
      });
      this.inFlightRefreshes.set(account.id, created);
      promise = created;
    }
    if (!callerSignal) return promise;
    return await new Promise<MailAccountConfig>((resolve, reject) => {
      if (callerSignal.aborted) {
        reject(callerSignal.reason ?? new Error("操作已取消"));
        return;
      }
      const onAbort = () => reject(callerSignal.reason ?? new Error("操作已取消"));
      callerSignal.addEventListener("abort", onAbort, { once: true });
      void promise!.then(
        (val) => {
          callerSignal.removeEventListener("abort", onAbort);
          resolve(val);
        },
        (err) => {
          callerSignal.removeEventListener("abort", onAbort);
          reject(err);
        }
      );
    });
  }

  private async performRefresh(account: MailAccountConfig): Promise<MailAccountConfig> {
    const accounts = await this.store.listMailAccountsWithSecrets();
    const latest = accounts.find((a) => a.id === account.id);
    if (!latest || !hasSameMailCredentialBinding(latest, account)) {
      throw new MailOAuthError("邮箱账号或服务器绑定已变化，旧授权已失效，请重新登录", true);
    }
    if (latest.oauthNeedsReauth) {
      throw new MailOAuthError("邮箱 OAuth 授权已失效，请在设置中重新通过浏览器登录", true);
    }
    if (!latest.oauthRefreshToken?.trim()) {
      if (latest.oauthAccessToken?.trim() && !this.needsRefresh(latest)) {
        return latest;
      }
      await this.store.updateMailOAuthTokens(latest.id, {
        oauthNeedsReauth: true,
        lastError: "邮箱 OAuth 访问令牌已过期且无刷新令牌，请重新通过浏览器登录",
      });
      throw new MailOAuthError("邮箱 OAuth 访问令牌已过期且无刷新令牌，请重新通过浏览器登录", true);
    }
    const provider: MailOAuthProvider =
      latest.oauthProvider ?? (latest.preset === "outlook" ? "microsoft" : "google");
    const spec = MAIL_OAUTH_PROVIDERS[provider];
    const tokenEndpoint = this.tokenEndpointOverride?.[provider] ?? spec.tokenEndpoint;
    const clientId = resolveMailOAuthClientId(provider, latest.oauthClientId);

    const form = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: latest.oauthRefreshToken.trim(),
      client_id: clientId,
    });
    const clientSecret = resolveMailOAuthClientSecret(provider);
    if (clientSecret) form.set("client_secret", clientSecret);
    if (latest.oauthScopes?.length) {
      form.set("scope", latest.oauthScopes.join(" "));
    }

    try {
      const tokenJson = await oauthPostForm(this.fetchImpl, tokenEndpoint, form);
      const nextAccess = typeof tokenJson.access_token === "string" ? tokenJson.access_token.trim() : "";
      if (!nextAccess) {
        throw new MailOAuthError("刷新令牌成功响应中缺少新的访问令牌", false);
      }
      const rotatedRefresh =
        typeof tokenJson.refresh_token === "string" && tokenJson.refresh_token.trim()
          ? tokenJson.refresh_token.trim()
          : undefined;
      const expiresInSec =
        typeof tokenJson.expires_in === "number" ? tokenJson.expires_in : Number(tokenJson.expires_in);
      const nextExpiresAt =
        Number.isFinite(expiresInSec) && expiresInSec > 0
          ? new Date(this.now() + expiresInSec * 1000).toISOString()
          : (latest.oauthExpiresAt ?? null);
      const nextScopes =
        typeof tokenJson.scope === "string" && tokenJson.scope.trim()
          ? tokenJson.scope.trim().split(/\s+/).filter(Boolean)
          : latest.oauthScopes;

      // Re-verify identity if provider returned an id_token during refresh rotation.
      const refreshedEmail = decodeJwtPayloadEmail(
        typeof tokenJson.id_token === "string" ? tokenJson.id_token : undefined
      );
      if (refreshedEmail && refreshedEmail !== latest.email.trim().toLowerCase()) {
        await this.store.updateMailOAuthTokens(latest.id, {
          oauthAccessToken: null,
          oauthRefreshToken: null,
          oauthNeedsReauth: true,
          lastError: "刷新令牌返回账号身份不匹配，已停用原授权",
        });
        throw new MailOAuthError("刷新令牌返回账号身份不匹配，已停用原授权，请重新登录", true);
      }

      // Re-check binding immediately before persisting rotated tokens so concurrent edits are never overwritten.
      const recheck = (await this.store.listMailAccountsWithSecrets()).find((a) => a.id === latest.id);
      if (!recheck || !hasSameMailCredentialBinding(recheck, latest)) {
        throw new MailOAuthError("邮箱账号在刷新期间已变更，已放弃旧令牌", true);
      }

      await this.store.updateMailOAuthTokens(latest.id, {
        oauthAccessToken: nextAccess,
        ...(rotatedRefresh ? { oauthRefreshToken: rotatedRefresh } : {}),
        oauthExpiresAt: nextExpiresAt,
        ...(nextScopes?.length ? { oauthScopes: nextScopes } : {}),
        oauthNeedsReauth: false,
        lastError: null,
      });

      return {
        ...recheck,
        oauthAccessToken: nextAccess,
        oauthRefreshToken: rotatedRefresh ?? latest.oauthRefreshToken,
        oauthExpiresAt: nextExpiresAt,
        oauthScopes: nextScopes,
        oauthNeedsReauth: false,
        hasPassword: true,
        lastError: null,
      };
    } catch (err) {
      if (err instanceof MailOAuthError && err.permanent) {
        await this.store.updateMailOAuthTokens(latest.id, {
          oauthAccessToken: null,
          oauthRefreshToken: null,
          oauthNeedsReauth: true,
          lastError: err.message,
        });
        throw err;
      }
      // Transient network error: keep refresh token & read cursors intact for next retry.
      throw err;
    }
  }
}

export async function ensureFreshMailAccount(
  host: { mailOAuth?: Pick<MailOAuthCredentialManager, "ensureFreshAccount"> },
  account: MailAccountConfig,
  signal?: AbortSignal
): Promise<MailAccountConfig> {
  if (account.authType !== "xoauth2" || !host.mailOAuth) return account;
  return host.mailOAuth.ensureFreshAccount(account, { signal });
}
