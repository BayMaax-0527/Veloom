import {
  buildStaticOAuthCallbackUrl,
  DEFAULT_STATIC_OAUTH_CALLBACK_PORT,
  normalizeOAuthCallbackPort,
  resolveEnvKeyGuide,
  resolveRemoteMcpTokenGuide,
  type McpServerConfig,
  type PluginAuthProbeResult,
} from "@veloom/shared";
import { AlertTriangle, Copy, ExternalLink, KeyRound, Loader2, LogIn } from "lucide-react";
import { useEffect, useState } from "react";
import { useT } from "../app/UseLocale.js";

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
  const { t, locale } = useT();
  const tokenGuide = resolveRemoteMcpTokenGuide(inlineMcpUrl || server.url, homepageUrl, locale);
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
      {server.credentialsUnavailable && (
        <div className="tl-notice" data-severity="warning" role="alert">
          <AlertTriangle size={14} aria-hidden="true" />
          <div className="tl-notice-body">
            <div className="tl-notice-desc">{t("pc.mcpAuth.credentialsUnavailableHint")}</div>
          </div>
        </div>
      )}
      {supportsDirectDcrOAuth && onOpenBrowserLogin && (
        <div className="vl-detail-browser-auth-callout">
          <div className="vl-detail-browser-auth-copy">
            <strong>{t("pc.mcpAuth.dcrTitle")}</strong>
            <span>{t("pc.mcpAuth.dcrDesc")}</span>
          </div>
          <button
            type="button"
            className="vl-mp-primary-btn"
            disabled={busy || Boolean(loggingIn)}
            onClick={onOpenBrowserLogin}
          >
            {loggingIn ? <Loader2 size={13} className="spin" /> : <LogIn size={13} />}
            <span>
              {loggingIn
                ? t("pc.auth.waitingBrowser")
                : server.hasOAuthToken
                  ? t("pc.mcpAuth.reloginBrowser")
                  : t("pc.auth.loginInBrowser")}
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
                  <span>{importingGhCli ? t("pc.mcpAuth.ghCliImporting") : t("pc.mcpAuth.ghCliImport")}</span>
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
              {server.hasAuthToken && !server.hasOAuthToken
                ? t("pc.mcpAuth.bearerLabelSaved")
                : t("pc.mcpAuth.bearerLabel")}
            </span>
            <input
              type="password"
              value={bearerTokenDraft}
              onChange={(e) => onChangeBearerToken(e.target.value)}
              placeholder={
                server.hasAuthToken && !server.hasOAuthToken
                  ? t("pc.mcpAuth.bearerSavedPlaceholder")
                  : tokenGuide.tokenPlaceholder
              }
            />
          </label>
          {isGoogleEndpoint && <p className="vl-field-hint">{t("pc.mcpAuth.googleHint")}</p>}
        </div>
      )}

      <label className="vl-field">
        <span>{t("pc.detail.infoEndpoint")}</span>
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
        <summary>{t("pc.mcpAuth.advancedSummary")}</summary>
        <div className="vl-detail-advanced-body">
          <label className="vl-field">
            <span>{t("pc.mcpAuth.clientIdLabel")}</span>
            <input
              type="text"
              value={inlineOAuthClientId}
              onChange={(e) => onChangeOAuthClientId(e.target.value)}
              placeholder={t("pc.mcpAuth.clientIdPlaceholder")}
            />
          </label>
          <label className="vl-field">
            <span>{t("pc.mcpAuth.clientSecretLabel")}</span>
            <input
              type="password"
              value={inlineOAuthClientSecret}
              onChange={(e) => onChangeOAuthClientSecret(e.target.value)}
              placeholder={t("pc.mcpAuth.clientSecretPlaceholder")}
            />
          </label>
          <label className="vl-field">
            <span>{t("pc.mcpAuth.callbackUrlLabel")}</span>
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
                <span>{t("pc.common.copy")}</span>
              </button>
            </div>
          </label>
          <div className="vl-detail-config-grid">
            <label className="vl-field">
              <span>{t("pc.mcpAuth.callbackPortLabel", { port: DEFAULT_STATIC_OAUTH_CALLBACK_PORT })}</span>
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
              <span>{t("pc.mcpAuth.scopesLabel")}</span>
              <input
                type="text"
                value={inlineOAuthScopes}
                onChange={(e) => onChangeOAuthScopes(e.target.value)}
                placeholder={
                  authProbe?.oauthScopesSupported?.slice(0, 2).join(" ") || t("pc.mcpAuth.scopesPlaceholder")
                }
              />
            </label>
          </div>
          <label className="vl-field">
            <span>{t("pc.mcpAuth.headersLabel")}</span>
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
  credentialsUnavailable?: boolean;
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
  credentialsUnavailable,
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
  const { t, locale } = useT();
  const credNotice = credentialsUnavailable ? (
    <div className="tl-notice" data-severity="warning" role="alert">
      <AlertTriangle size={14} aria-hidden="true" />
      <div className="tl-notice-body">
        <div className="tl-notice-desc">{t("pc.mcpAuth.credentialsUnavailableHint")}</div>
      </div>
    </div>
  ) : null;
  if (structuredKeys.length === 0) {
    return (
      <>
        {credNotice}
        <label className="vl-field">
          <span>{t("pc.mcpAuth.commandLabel")}</span>
          <input
            type="text"
            value={inlineMcpCommand}
            onChange={(e) => onChangeCommand(e.target.value)}
            placeholder="npx"
          />
        </label>
        <label className="vl-field">
          <span>{t("pc.mcpAuth.argsLabel")}</span>
          <input
            type="text"
            value={inlineMcpArgs}
            onChange={(e) => onChangeArgs(e.target.value)}
            placeholder={'["-y", "@modelcontextprotocol/server-filesystem"]'}
          />
        </label>
        <label className="vl-field">
          <span>{t("pc.mcpAuth.envLabel")}</span>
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
    .map((key) => resolveEnvKeyGuide(key, homepageUrl, locale))
    .find((guide) => Boolean(guide.browserUrl));

  return (
    <>
      {credNotice}
      <div className="vl-detail-browser-auth-box">
        {firstGuideWithUrl?.browserUrl && firstGuideWithUrl.browserLabel && (
          <div className="vl-detail-config-row">
            <span className="vl-detail-token-lead">
              <KeyRound size={13} />
              <span>{t("pc.mcpAuth.structuredCredsLead")}</span>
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
          const guide = resolveEnvKeyGuide(key, homepageUrl, locale);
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
        <summary>{t("pc.mcpAuth.stdioAdvancedSummary")}</summary>
        <div className="vl-detail-advanced-body">
          <div className="vl-detail-config-grid">
            <label className="vl-field">
              <span>{t("pc.mcpAuth.commandLabel")}</span>
              <input
                type="text"
                value={inlineMcpCommand}
                onChange={(e) => onChangeCommand(e.target.value)}
                placeholder="npx"
              />
            </label>
            <label className="vl-field">
              <span>{t("pc.mcpAuth.argsLabel")}</span>
              <input
                type="text"
                value={inlineMcpArgs}
                onChange={(e) => onChangeArgs(e.target.value)}
                placeholder={'["-y", "package-name"]'}
              />
            </label>
          </div>
          <label className="vl-field">
            <span>{t("pc.mcpAuth.extraEnvLabel")}</span>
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
