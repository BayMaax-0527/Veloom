import { Copy, ExternalLink, KeyRound, Loader2, LogIn } from "lucide-react";
import { useEffect, useState } from "react";
import {
  buildStaticOAuthCallbackUrl,
  DEFAULT_STATIC_OAUTH_CALLBACK_PORT,
  normalizeOAuthCallbackPort,
  resolveEnvKeyGuide,
  resolveRemoteMcpTokenGuide,
  type McpServerConfig,
  type PluginAuthProbeResult,
} from "@veloom/shared";

export interface PluginsHttpMcpAuthFieldsProps {
  server: McpServerConfig;
  homepageUrl?: string;
  authProbe?: PluginAuthProbeResult;
  busy: boolean;
  loggingIn?: boolean;
  importingGhCli: boolean;
  inlineMcpUrl: string;
  onChangeUrl: (val: string) => void;
  bearerTokenDraft: string;
  onChangeBearerToken: (val: string) => void;
  inlineOAuthClientId: string;
  onChangeOAuthClientId: (val: string) => void;
  inlineOAuthClientSecret: string;
  onChangeOAuthClientSecret: (val: string) => void;
  inlineOAuthScopes: string;
  onChangeOAuthScopes: (val: string) => void;
  inlineOAuthCallbackPort: string;
  onChangeOAuthCallbackPort: (val: string) => void;
  inlineMcpHeaders: string;
  onChangeHeaders: (val: string) => void;
  onOpenBrowserLogin?: () => void;
  onImportGithubCliToken?: () => void;
  onOpenExternalUrl: (url: string) => void;
  onCopyCallbackUri: (uri: string) => void;
}

export function PluginsHttpMcpAuthFields({
  server,
  homepageUrl,
  authProbe,
  busy,
  loggingIn,
  importingGhCli,
  inlineMcpUrl,
  onChangeUrl,
  bearerTokenDraft,
  onChangeBearerToken,
  inlineOAuthClientId,
  onChangeOAuthClientId,
  inlineOAuthClientSecret,
  onChangeOAuthClientSecret,
  inlineOAuthScopes,
  onChangeOAuthScopes,
  inlineOAuthCallbackPort,
  onChangeOAuthCallbackPort,
  inlineMcpHeaders,
  onChangeHeaders,
  onOpenBrowserLogin,
  onImportGithubCliToken,
  onOpenExternalUrl,
  onCopyCallbackUri,
}: PluginsHttpMcpAuthFieldsProps) {
  const tokenGuide = resolveRemoteMcpTokenGuide(inlineMcpUrl || server.url, homepageUrl);
  const supportsDirectDcrOAuth = Boolean(
    authProbe?.canOpenLoginWindow && !authProbe?.requiresOAuthClientConfig
  );
  const hasSavedStaticOAuth = Boolean(inlineOAuthClientId.trim() || server.oauthClientId?.trim());
  const isGoogleEndpoint = /(?:^|\.)googleapis\.com$/i.test(URL.parse(inlineMcpUrl.trim())?.hostname ?? "");
  const [advancedOpen, setAdvancedOpen] = useState(hasSavedStaticOAuth || isGoogleEndpoint);
  const [lastServerId, setLastServerId] = useState(server.id);

  if (lastServerId !== server.id) {
    setLastServerId(server.id);
    setAdvancedOpen(hasSavedStaticOAuth || isGoogleEndpoint);
  }

  useEffect(() => {
    if (isGoogleEndpoint) setAdvancedOpen(true);
  }, [isGoogleEndpoint]);

  return (
    <>
      {supportsDirectDcrOAuth && onOpenBrowserLogin && (
        <div className="vl-detail-browser-auth-callout">
          <div className="vl-detail-browser-auth-copy">
            <strong>支持系统默认浏览器一键 OAuth 授权</strong>
            <span>直接拉起你的默认浏览器完成账号确认，无需手填密钥或终端命令。</span>
          </div>
          <button
            type="button"
            className="vl-mp-primary-btn"
            disabled={busy || Boolean(loggingIn)}
            onClick={onOpenBrowserLogin}
          >
            {loggingIn ? <Loader2 size={13} className="spin" /> : <LogIn size={13} />}
            <span>
              {loggingIn ? "等待浏览器授权…" : server.hasOAuthToken ? "重新在浏览器登录" : "在默认浏览器登录"}
            </span>
          </button>
        </div>
      )}

      {!supportsDirectDcrOAuth && (
        <div className="vl-detail-browser-auth-box">
          {(tokenGuide.supportsLocalGhCli || tokenGuide.browserTokenUrl) && (
            <div className="vl-detail-config-actions">
              {tokenGuide.supportsLocalGhCli && onImportGithubCliToken && (
                <button
                  type="button"
                  className="vl-mp-primary-btn"
                  disabled={busy || importingGhCli}
                  onClick={onImportGithubCliToken}
                >
                  {importingGhCli ? <Loader2 size={13} className="spin" /> : <LogIn size={13} />}
                  <span>
                    {importingGhCli
                      ? "正在通过浏览器 / GitHub CLI 授权…"
                      : "一键通过 GitHub CLI 拉起浏览器授权"}
                  </span>
                </button>
              )}
              {tokenGuide.browserTokenUrl && tokenGuide.browserButtonLabel && (
                <button
                  type="button"
                  className="vl-mp-secondary-btn"
                  onClick={() => onOpenExternalUrl(tokenGuide.browserTokenUrl!)}
                >
                  <ExternalLink size={13} />
                  <span>{tokenGuide.browserButtonLabel}</span>
                </button>
              )}
            </div>
          )}

          <label className="vl-field">
            <span>
              访问令牌（Bearer Token，加密存储
              {server.hasAuthToken && !server.hasOAuthToken ? " · 已保存令牌" : ""}）
            </span>
            <input
              type="password"
              value={bearerTokenDraft}
              onChange={(e) => onChangeBearerToken(e.target.value)}
              placeholder={
                server.hasAuthToken && !server.hasOAuthToken
                  ? "已保存加密令牌（留空保持不变，粘贴新令牌可覆盖）"
                  : tokenGuide.tokenPlaceholder
              }
            />
          </label>
          {isGoogleEndpoint && (
            <p className="vl-field-hint">
              Google 官方 MCP 服务如需自动续期 OAuth，可展开下方高级选项填入 Google Cloud 桌面客户端 Client ID
              后点击「保存并登录」拉起默认浏览器授权（邮箱快速收发也可直接使用「通用 - 邮箱」连接器）。
            </p>
          )}
        </div>
      )}

      <label className="vl-field">
        <span>Remote MCP URL</span>
        <input
          type="url"
          value={inlineMcpUrl}
          onChange={(e) => onChangeUrl(e.target.value)}
          placeholder="https://mcp.example.com/mcp"
        />
      </label>

      <details
        className="vl-detail-advanced-disclosure"
        open={advancedOpen}
        onToggle={(e) => setAdvancedOpen(e.currentTarget.open)}
      >
        <summary>高级：自定义 OAuth 应用（Client ID / 回调端口）与附加请求头</summary>
        <div className="vl-detail-advanced-body">
          <label className="vl-field">
            <span>OAuth Client ID（未开放动态注册的服务使用自有 OAuth 应用时填写）</span>
            <input
              type="text"
              value={inlineOAuthClientId}
              onChange={(e) => onChangeOAuthClientId(e.target.value)}
              placeholder="填写应用 OAuth Client ID"
            />
          </label>
          <label className="vl-field">
            <span>OAuth Client Secret（可选，服务要求时填写，加密保存）</span>
            <input
              type="password"
              value={inlineOAuthClientSecret}
              onChange={(e) => onChangeOAuthClientSecret(e.target.value)}
              placeholder="保留掩码、填写新值或清空移除"
            />
          </label>
          <label className="vl-field">
            <span>OAuth 回调地址（在对应服务商 OAuth 应用中登记此 Redirect URI）</span>
            <div className="vl-detail-config-row">
              <input
                type="text"
                readOnly
                value={buildStaticOAuthCallbackUrl(normalizeOAuthCallbackPort(inlineOAuthCallbackPort))}
              />
              <button
                type="button"
                className="vl-mp-secondary-btn"
                onClick={() =>
                  onCopyCallbackUri(
                    buildStaticOAuthCallbackUrl(normalizeOAuthCallbackPort(inlineOAuthCallbackPort))
                  )
                }
              >
                <Copy size={13} />
                <span>复制</span>
              </button>
            </div>
          </label>
          <div className="vl-detail-config-grid">
            <label className="vl-field">
              <span>OAuth 回调端口（默认 {DEFAULT_STATIC_OAUTH_CALLBACK_PORT}）</span>
              <input
                type="number"
                min={1024}
                max={65535}
                value={inlineOAuthCallbackPort}
                onChange={(e) => onChangeOAuthCallbackPort(e.target.value)}
                placeholder={String(DEFAULT_STATIC_OAUTH_CALLBACK_PORT)}
              />
            </label>
            <label className="vl-field">
              <span>OAuth Scopes（可选，空格分隔）</span>
              <input
                type="text"
                value={inlineOAuthScopes}
                onChange={(e) => onChangeOAuthScopes(e.target.value)}
                placeholder={
                  authProbe?.oauthScopesSupported?.slice(0, 2).join(" ") || "留空自动使用服务声明的权限范围"
                }
              />
            </label>
          </div>
          <label className="vl-field">
            <span>自定义请求头（每行 Header: Value；保留掩码、填写新值或删除整行）</span>
            <textarea
              rows={2}
              value={inlineMcpHeaders}
              onChange={(e) => onChangeHeaders(e.target.value)}
              placeholder="X-Workspace-Id: your-workspace"
            />
          </label>
        </div>
      </details>
    </>
  );
}

export interface PluginsStdioMcpAuthFieldsProps {
  structuredKeys: readonly string[];
  structuredValues: Readonly<Record<string, string>>;
  onChangeStructuredKey: (key: string, value: string) => void;
  homepageUrl?: string;
  inlineMcpCommand: string;
  onChangeCommand: (val: string) => void;
  inlineMcpArgs: string;
  onChangeArgs: (val: string) => void;
  extraMcpEnv: string;
  onChangeExtraEnv: (val: string) => void;
  onOpenExternalUrl: (url: string) => void;
}

export function PluginsStdioMcpAuthFields({
  structuredKeys,
  structuredValues,
  onChangeStructuredKey,
  homepageUrl,
  inlineMcpCommand,
  onChangeCommand,
  inlineMcpArgs,
  onChangeArgs,
  extraMcpEnv,
  onChangeExtraEnv,
  onOpenExternalUrl,
}: PluginsStdioMcpAuthFieldsProps) {
  if (structuredKeys.length === 0) {
    return (
      <>
        <label className="vl-field">
          <span>启动命令</span>
          <input
            type="text"
            value={inlineMcpCommand}
            onChange={(e) => onChangeCommand(e.target.value)}
            placeholder="npx"
          />
        </label>
        <label className="vl-field">
          <span>参数（JSON 字符串数组）</span>
          <input
            type="text"
            value={inlineMcpArgs}
            onChange={(e) => onChangeArgs(e.target.value)}
            placeholder={'["-y", "@modelcontextprotocol/server-filesystem"]'}
          />
        </label>
        <label className="vl-field">
          <span>环境变量（每行 KEY=VALUE；保留掩码、填写新值或删除整行）</span>
          <textarea
            rows={3}
            value={extraMcpEnv}
            onChange={(e) => onChangeExtraEnv(e.target.value)}
            placeholder="API_KEY=..."
          />
        </label>
      </>
    );
  }

  const firstGuideWithUrl = structuredKeys
    .map((key) => resolveEnvKeyGuide(key, homepageUrl))
    .find((guide) => Boolean(guide.browserUrl));

  return (
    <>
      <div className="vl-detail-browser-auth-box">
        {firstGuideWithUrl?.browserUrl && firstGuideWithUrl.browserLabel && (
          <div className="vl-detail-config-row">
            <span className="vl-detail-token-lead">
              <KeyRound size={13} />
              <span>所需凭据与服务参数（加密保存在本机安全存储）</span>
            </span>
            <button
              type="button"
              className="vl-mp-secondary-btn"
              onClick={() => onOpenExternalUrl(firstGuideWithUrl.browserUrl!)}
            >
              <ExternalLink size={13} />
              <span>{firstGuideWithUrl.browserLabel}</span>
            </button>
          </div>
        )}
        {structuredKeys.map((key) => {
          const guide = resolveEnvKeyGuide(key, homepageUrl);
          return (
            <label className="vl-field" key={key}>
              <span>{guide.label}</span>
              <input
                type={guide.isSecret ? "password" : "text"}
                value={structuredValues[key] ?? ""}
                onChange={(e) => onChangeStructuredKey(key, e.target.value)}
                placeholder={guide.placeholder}
              />
            </label>
          );
        })}
      </div>

      <details className="vl-detail-advanced-disclosure">
        <summary>高级：启动命令与附加环境变量</summary>
        <div className="vl-detail-advanced-body">
          <div className="vl-detail-config-grid">
            <label className="vl-field">
              <span>启动命令</span>
              <input
                type="text"
                value={inlineMcpCommand}
                onChange={(e) => onChangeCommand(e.target.value)}
                placeholder="npx"
              />
            </label>
            <label className="vl-field">
              <span>参数（JSON 字符串数组）</span>
              <input
                type="text"
                value={inlineMcpArgs}
                onChange={(e) => onChangeArgs(e.target.value)}
                placeholder={'["-y", "package-name"]'}
              />
            </label>
          </div>
          <label className="vl-field">
            <span>附加环境变量（每行 KEY=VALUE）</span>
            <textarea
              rows={2}
              value={extraMcpEnv}
              onChange={(e) => onChangeExtraEnv(e.target.value)}
              placeholder="OPTIONAL_VAR=value"
            />
          </label>
        </div>
      </details>
    </>
  );
}
