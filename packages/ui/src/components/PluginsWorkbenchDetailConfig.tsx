import {
  BUILTIN_CALENDAR_PLUGIN_ID,
  BUILTIN_MAIL_PLUGIN_ID,
  type CliProbeResult,
  COMPUTER_USE_PLUGIN_ID,
  type McpTestResult,
  normalizeOAuthCallbackPort,
  type PluginAuthProbeResult,
} from "@veloom/shared";
import { isImeComposing } from "../app/ImeGuard.js";
import { Loader2, LogIn, RefreshCw, Terminal } from "lucide-react";
import type React from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useT } from "../app/UseLocale.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import { ComputerUsePanel } from "./ComputerUsePanel.js";
import { saveBeforeLoomScopeChange } from "./LoomEditorSaves.js";
import { OfficeConnectorsPanel } from "./OfficeConnectorsPanel.js";
import { PluginGroupPicker } from "./PluginGroupPicker.js";
import { readArgs } from "./PluginPresentation.js";
import { PluginsHttpMcpAuthFields, PluginsStdioMcpAuthFields } from "./PluginsMcpAuthFields.js";
import type { InstalledPluginEntry, PluginsNavView } from "./PluginsSidebar.js";
import { errorMessage, formatKeyValueLines, parseKeyValueLines } from "./PluginsWorkbenchHelpers.js";

export interface PluginsWorkbenchDetailConfigProps {
  open: boolean;
  entry: InstalledPluginEntry;
  authProbe?: PluginAuthProbeResult;
  checkingAuth?: boolean;
  loggingIn?: boolean;
  busyKeys: ReadonlySet<string>;
  latestViewRef: React.RefObject<PluginsNavView>;
  onRunAuthProbe: () => void;
  onOpenLogin?: (openExternal?: boolean) => Promise<void>;
  invalidateAuth: (key: string) => void;
  recheckWithSavedConfig: (key: string) => void;
  runAction: (key: string, action: () => Promise<void>) => Promise<void>;
  showNotice: (text: string, kind?: "info" | "error") => void;
  onReloadExtensions: () => Promise<void>;
}

export function PluginsWorkbenchDetailConfig({
  open,
  entry,
  authProbe,
  checkingAuth,
  loggingIn,
  busyKeys,
  latestViewRef,
  onRunAuthProbe,
  onOpenLogin,
  invalidateAuth,
  recheckWithSavedConfig,
  runAction,
  showNotice,
  onReloadExtensions,
}: PluginsWorkbenchDetailConfigProps) {
  const { t } = useT();
  const loomReadHint = t("pc.detailConfig.loomReadHint");
  const [testingMcpId, setTestingMcpId] = useState<string | null>(null);
  const [importingGhCli, setImportingGhCli] = useState(false);
  const [mcpTestResult, setMcpTestResult] = useState<McpTestResult | null>(null);
  const [inlineMcpUrl, setInlineMcpUrl] = useState("");
  const [bearerTokenDraft, setBearerTokenDraft] = useState("");
  const [inlineMcpCommand, setInlineMcpCommand] = useState("");
  const [inlineMcpArgs, setInlineMcpArgs] = useState("");
  const [structuredEnvValues, setStructuredEnvValues] = useState<Record<string, string>>({});
  const [extraMcpEnv, setExtraMcpEnv] = useState("");
  const [inlineMcpHeaders, setInlineMcpHeaders] = useState("");
  const [inlineOAuthClientId, setInlineOAuthClientId] = useState("");
  const [inlineOAuthClientSecret, setInlineOAuthClientSecret] = useState("");
  const [inlineOAuthScopes, setInlineOAuthScopes] = useState("");
  const [inlineOAuthCallbackPort, setInlineOAuthCallbackPort] = useState("");

  const [cliProbe, setCliProbe] = useState<CliProbeResult | null>(null);
  const [cliEditCommand, setCliEditCommand] = useState("");
  const [cliEditVersionArgs, setCliEditVersionArgs] = useState('["--version"]');
  const [cliEditDesc, setCliEditDesc] = useState("");
  const [cliEditInstructions, setCliEditInstructions] = useState("");
  const [settingDrafts, setSettingDrafts] = useState<Record<string, string>>({});
  const settingDraftsRef = useRef<Record<string, string>>({});
  settingDraftsRef.current = settingDrafts;
  const dirtyFieldsRef = useRef<Set<string>>(new Set());
  const hydratedEntryKeyRef = useRef<string | null>(null);
  const [syncNonce, setSyncNonce] = useState(0);
  const hasCliBrowserLogin = Boolean(entry.manifest?.cli?.loginArgs?.length);
  const [cliAdvancedOpen, setCliAdvancedOpen] = useState(!hasCliBrowserLogin);
  const [lastCliEntryKey, setLastCliEntryKey] = useState(entry.key);

  function markDirty(field: string) {
    dirtyFieldsRef.current.add(field);
  }

  function clearDirtyFields(predicate: (field: string) => boolean) {
    for (const field of Array.from(dirtyFieldsRef.current)) {
      if (predicate(field)) dirtyFieldsRef.current.delete(field);
    }
  }

  if (lastCliEntryKey !== entry.key) {
    setLastCliEntryKey(entry.key);
    setCliAdvancedOpen(!hasCliBrowserLogin);
  }

  const structuredEnvKeys = useMemo<string[]>(() => {
    if (entry.mcpServer?.transport !== "stdio") return [];
    const specKeys =
      entry.marketplaceItem?.installSpec.kind === "mcp_stdio"
        ? (entry.marketplaceItem.installSpec.envKeys ?? [])
        : [];
    const missingKeys = authProbe?.missingConfigKeys ?? [];
    const merged = Array.from(new Set([...specKeys, ...missingKeys])).filter(Boolean);
    return merged;
  }, [entry.mcpServer?.transport, entry.marketplaceItem, authProbe?.missingConfigKeys]);

  const structuredEnvSignature = structuredEnvKeys.join("|");

  const prevEntryKeyRef = useRef(entry.key);
  useEffect(() => {
    if (prevEntryKeyRef.current === entry.key) return;
    prevEntryKeyRef.current = entry.key;
    setMcpTestResult(null);
    setCliProbe(null);
    setBearerTokenDraft("");
  }, [entry.key]);

  const settingsSignature = JSON.stringify(entry.manifest?.settings ?? {});
  const mcpOAuthClientId = entry.mcpServer?.oauthClientId ?? "";
  const mcpOAuthClientSecret = entry.mcpServer?.oauthClientSecret ?? "";
  const mcpOAuthScopes = entry.mcpServer?.oauthScopes ?? "";
  const mcpOAuthCallbackPort = entry.mcpServer?.oauthCallbackPort
    ? String(entry.mcpServer.oauthCallbackPort)
    : "";
  const lastHydrateMetaRef = useRef({ settingsSignature, syncNonce });

  useEffect(() => {
    lastHydrateMetaRef.current = { settingsSignature, syncNonce };
    const entryChanged = hydratedEntryKeyRef.current !== entry.key;
    if (entryChanged) {
      hydratedEntryKeyRef.current = entry.key;
      dirtyFieldsRef.current.clear();
    }
    const isDirty = (field: string) => !entryChanged && dirtyFieldsRef.current.has(field);

    if (!isDirty("oauthClientId")) setInlineOAuthClientId(mcpOAuthClientId);
    if (!isDirty("oauthClientSecret")) setInlineOAuthClientSecret(mcpOAuthClientSecret);
    if (!isDirty("oauthScopes")) setInlineOAuthScopes(mcpOAuthScopes);
    if (!isDirty("oauthCallbackPort")) setInlineOAuthCallbackPort(mcpOAuthCallbackPort);

    const keys = structuredEnvSignature ? structuredEnvSignature.split("|") : [];
    if (entry.mcpServer) {
      if (!isDirty("mcpUrl")) setInlineMcpUrl(entry.mcpServer.url ?? "");
      if (!isDirty("mcpCommand")) setInlineMcpCommand(entry.mcpServer.command ?? "");
      if (!isDirty("mcpArgs")) setInlineMcpArgs(JSON.stringify(entry.mcpServer.args ?? []));
      const rawEnv = entry.mcpServer.env ?? {};
      if (keys.length > 0) {
        const keySet = new Set(keys);
        const leftover: Record<string, string> = {};
        for (const [k, v] of Object.entries(rawEnv)) {
          if (!keySet.has(k)) leftover[k] = v;
        }
        setStructuredEnvValues((prev) => {
          const next: Record<string, string> = {};
          for (const k of keys) {
            next[k] = isDirty(`env:${k}`) ? (prev[k] ?? "") : (rawEnv[k] ?? "");
          }
          return next;
        });
        if (!isDirty("extraMcpEnv")) setExtraMcpEnv(formatKeyValueLines(leftover, "="));
      } else {
        if (entryChanged) setStructuredEnvValues({});
        if (!isDirty("extraMcpEnv")) setExtraMcpEnv(formatKeyValueLines(rawEnv, "="));
      }
      if (!isDirty("mcpHeaders")) setInlineMcpHeaders(formatKeyValueLines(entry.mcpServer.headers, ":"));
    }
    if (entry.manifest?.cli) {
      if (!isDirty("cliCommand")) {
        setCliEditCommand(entry.manifest.settings?.cliCommand?.trim() || entry.manifest.cli.command);
      }
      if (!isDirty("cliVersionArgs")) {
        setCliEditVersionArgs(JSON.stringify(entry.manifest.cli.versionArgs ?? ["--version"]));
      }
      if (!isDirty("cliDesc")) setCliEditDesc(entry.manifest.description);
      if (entryChanged || !isDirty("cliInstructions")) setCliEditInstructions("");
    }
    const nextSettings = entry.manifest?.settings ?? {};
    setSettingDrafts((prev) => {
      if (entryChanged) return { ...nextSettings };
      const merged: Record<string, string> = { ...nextSettings };
      for (const field of dirtyFieldsRef.current) {
        if (field.startsWith("setting:")) {
          const k = field.slice("setting:".length);
          if (Object.hasOwn(prev, k)) merged[k] = prev[k]!;
        }
      }
      return merged;
    });
  }, [
    entry.key,
    entry.mcpServer,
    entry.manifest,
    settingsSignature,
    structuredEnvSignature,
    mcpOAuthClientId,
    mcpOAuthClientSecret,
    mcpOAuthScopes,
    mcpOAuthCallbackPort,
    syncNonce,
  ]);

  async function preserveLoomEdits() {
    if (await saveBeforeLoomScopeChange()) return true;
    showNotice(t("pc.detailConfig.unsavedLoom"), "error");
    return false;
  }

  async function persistInlineMcp(): Promise<boolean> {
    if (!entry.mcpServer) return false;
    if (!(await preserveLoomEdits())) return false;
    const srv = entry.mcpServer;
    const args = srv.transport === "stdio" ? readArgs(inlineMcpArgs) : undefined;
    const trimmedPort = inlineOAuthCallbackPort.trim();
    const parsedPort = trimmedPort ? normalizeOAuthCallbackPort(trimmedPort) : undefined;
    if (srv.transport === "http" && trimmedPort && !parsedPort) {
      throw new Error(t("pc.detailConfig.invalidOAuthPort"));
    }

    let finalHeaders: Record<string, string> | undefined;
    if (srv.transport === "http") {
      finalHeaders = { ...(parseKeyValueLines(inlineMcpHeaders, ":") ?? {}) };
      const rawBearer = bearerTokenDraft.trim();
      if (rawBearer) {
        if (/[\r\n]/.test(rawBearer)) {
          throw new Error(t("pc.detailConfig.tokenNewline"));
        }
        for (const k of Object.keys(finalHeaders)) {
          if (k.toLowerCase() === "authorization") delete finalHeaders[k];
        }
        const tokenBody = rawBearer.replace(/^bearer\s+/i, "").trim();
        if (!tokenBody) {
          throw new Error(t("pc.detailConfig.tokenEmpty"));
        }
        finalHeaders.Authorization = `Bearer ${tokenBody}`;
      }
    }

    let finalEnv: Record<string, string> | undefined;
    if (srv.transport === "stdio") {
      const parsedExtra = parseKeyValueLines(extraMcpEnv, "=") ?? {};
      if (structuredEnvKeys.length > 0) {
        finalEnv = { ...parsedExtra };
        for (const key of structuredEnvKeys) {
          finalEnv[key] = (structuredEnvValues[key] ?? "").trim();
        }
      } else {
        finalEnv = parsedExtra;
      }
    }

    invalidateAuth(entry.key);
    await getVeloomClient().extensions.upsertMcpServer({
      id: srv.id,
      name: srv.name,
      transport: srv.transport,
      httpMode: srv.httpMode,
      url: srv.transport === "http" ? inlineMcpUrl.trim() : undefined,
      headers: finalHeaders,
      oauthClientId: srv.transport === "http" ? inlineOAuthClientId.trim() : undefined,
      oauthClientSecret: srv.transport === "http" ? inlineOAuthClientSecret.trim() : undefined,
      oauthScopes: srv.transport === "http" ? inlineOAuthScopes.trim() : undefined,
      oauthCallbackPort: srv.transport === "http" ? (parsedPort ?? null) : undefined,
      command: srv.transport === "stdio" ? inlineMcpCommand.trim() : undefined,
      args: srv.transport === "stdio" ? args : undefined,
      env: finalEnv,
      enabled: srv.enabled,
    });
    setBearerTokenDraft("");
    clearDirtyFields(
      (field) =>
        field.startsWith("mcp") ||
        field.startsWith("oauth") ||
        field === "extraMcpEnv" ||
        field.startsWith("env:")
    );
    await onReloadExtensions();
    setSyncNonce((n) => n + 1);
    return true;
  }

  async function handleSaveInlineMcp() {
    if (!(await persistInlineMcp())) return;
    showNotice(t("pc.detailConfig.mcpSavedNotice", { name: entry.displayName }));
    recheckWithSavedConfig(entry.key);
  }

  async function handleSaveAndLoginMcp() {
    if (!(await persistInlineMcp())) return;
    if (onOpenLogin) {
      await onOpenLogin(true);
    } else {
      recheckWithSavedConfig(entry.key);
    }
  }

  async function handleImportGithubCliToken() {
    if (!entry.mcpServer) return;
    if (!(await preserveLoomEdits())) return;
    setImportingGhCli(true);
    try {
      invalidateAuth(entry.key);
      const res = await getVeloomClient().extensions.importLocalCliTokenToMcp(entry.mcpServer.id);
      if (!res.ok) {
        showNotice(res.error || t("pc.detailConfig.ghCliImportFailed"), "error");
        return;
      }
      dirtyFieldsRef.current.delete("mcpHeaders");
      await onReloadExtensions();
      setSyncNonce((n) => n + 1);
      recheckWithSavedConfig(entry.key);
      showNotice(t("pc.detailConfig.ghCliImportSuccess", { name: entry.displayName }));
    } catch (err) {
      showNotice(errorMessage(err), "error");
    } finally {
      setImportingGhCli(false);
    }
  }

  async function handleTestInlineMcp(mcpId: string) {
    const from = latestViewRef.current;
    setTestingMcpId(mcpId);
    setMcpTestResult(null);
    try {
      const res = await getVeloomClient().extensions.testMcpServer(mcpId);
      if (latestViewRef.current === from) setMcpTestResult(res);
    } catch (err) {
      if (latestViewRef.current === from) showNotice(errorMessage(err), "error");
    } finally {
      setTestingMcpId((current) => (current === mcpId ? null : current));
    }
  }

  async function handleSaveDeclarativeSetting(fieldKey: string, value: string, label: string) {
    if (!entry.manifest) return;
    await runAction(`${entry.key}:setting:${fieldKey}`, async () => {
      if (entry.manifest?.senseSources?.length && !(await preserveLoomEdits())) {
        if (
          entry.manifest.settingsSchema?.some(
            (field) => field.key === fieldKey && field.kind === "profile_select"
          )
        ) {
          setSettingDrafts((prev) =>
            prev[fieldKey] !== value
              ? prev
              : { ...prev, [fieldKey]: entry.manifest?.settings?.[fieldKey] ?? "" }
          );
        }
        return;
      }
      invalidateAuth(entry.key);
      await getVeloomClient().extensions.updatePluginSetting(entry.manifest!.id, fieldKey, value.trim());
      if (settingDraftsRef.current[fieldKey] === value) {
        dirtyFieldsRef.current.delete(`setting:${fieldKey}`);
      }
      await onReloadExtensions();
      setSyncNonce((n) => n + 1);
      recheckWithSavedConfig(entry.key);
      showNotice(
        entry.manifest?.senseSources?.length
          ? t("pc.detailConfig.settingSavedSense", { label })
          : t("pc.detailConfig.settingSaved", { label })
      );
    });
  }

  const hasRenderableConfig = Boolean(
    entry.mcpServer ||
      entry.manifest?.id === BUILTIN_MAIL_PLUGIN_ID ||
      entry.manifest?.id === BUILTIN_CALENDAR_PLUGIN_ID ||
      entry.manifest?.cli
  );
  if (!open || !hasRenderableConfig) return null;

  const settingsSchema = entry.manifest?.settingsSchema ?? [];
  const senseSources = entry.manifest?.senseSources ?? [];
  const canSaveAndOAuthLogin = Boolean(
    entry.mcpServer?.transport === "http" &&
      onOpenLogin &&
      !bearerTokenDraft.trim() &&
      (Boolean(inlineOAuthClientId.trim()) ||
        Boolean(authProbe?.canOpenLoginWindow) ||
        Boolean(entry.mcpServer.hasOAuthToken))
  );

  return (
    <div className="vl-detail-config-card">
      {entry.mcpServer && (
        <div className="vl-detail-config-form">
          <h3>{t("pc.detailConfig.mcpHeading")}</h3>
          <p className="vl-field-hint">{t("pc.detailConfig.mcpLoomHint", { hint: loomReadHint })}</p>
          {entry.mcpServer.transport === "http" ? (
            <PluginsHttpMcpAuthFields
              server={entry.mcpServer}
              homepageUrl={entry.homepageUrl ?? entry.marketplaceItem?.homepageUrl}
              authProbe={authProbe}
              busy={busyKeys.has(entry.key)}
              loggingIn={loggingIn}
              importingGhCli={importingGhCli}
              inlineMcpUrl={inlineMcpUrl}
              onChangeUrl={(val) => {
                markDirty("mcpUrl");
                setInlineMcpUrl(val);
              }}
              bearerTokenDraft={bearerTokenDraft}
              onChangeBearerToken={setBearerTokenDraft}
              inlineOAuthClientId={inlineOAuthClientId}
              onChangeOAuthClientId={(val) => {
                markDirty("oauthClientId");
                setInlineOAuthClientId(val);
              }}
              inlineOAuthClientSecret={inlineOAuthClientSecret}
              onChangeOAuthClientSecret={(val) => {
                markDirty("oauthClientSecret");
                setInlineOAuthClientSecret(val);
              }}
              inlineOAuthScopes={inlineOAuthScopes}
              onChangeOAuthScopes={(val) => {
                markDirty("oauthScopes");
                setInlineOAuthScopes(val);
              }}
              inlineOAuthCallbackPort={inlineOAuthCallbackPort}
              onChangeOAuthCallbackPort={(val) => {
                markDirty("oauthCallbackPort");
                setInlineOAuthCallbackPort(val);
              }}
              inlineMcpHeaders={inlineMcpHeaders}
              onChangeHeaders={(val) => {
                markDirty("mcpHeaders");
                setInlineMcpHeaders(val);
              }}
              onOpenBrowserLogin={
                onOpenLogin ? () => void runAction(entry.key, () => onOpenLogin(true)) : undefined
              }
              onImportGithubCliToken={() => void runAction(entry.key, handleImportGithubCliToken)}
              onOpenExternalUrl={(url) => void getVeloomClient().files.openExternalUrl(url)}
              onCopyCallbackUri={(uri) => {
                void navigator.clipboard
                  .writeText(uri)
                  .then(() => showNotice(t("pc.detailConfig.callbackCopied", { uri })))
                  .catch(() => showNotice(t("pc.detailConfig.callbackCopyFailed"), "error"));
              }}
            />
          ) : (
            <PluginsStdioMcpAuthFields
              credentialsUnavailable={entry.mcpServer.credentialsUnavailable}
              structuredKeys={structuredEnvKeys}
              structuredValues={structuredEnvValues}
              onChangeStructuredKey={(key, val) => {
                markDirty(`env:${key}`);
                setStructuredEnvValues((prev) => ({ ...prev, [key]: val }));
              }}
              homepageUrl={entry.homepageUrl ?? entry.marketplaceItem?.homepageUrl}
              inlineMcpCommand={inlineMcpCommand}
              onChangeCommand={(val) => {
                markDirty("mcpCommand");
                setInlineMcpCommand(val);
              }}
              inlineMcpArgs={inlineMcpArgs}
              onChangeArgs={(val) => {
                markDirty("mcpArgs");
                setInlineMcpArgs(val);
              }}
              extraMcpEnv={extraMcpEnv}
              onChangeExtraEnv={(val) => {
                markDirty("extraMcpEnv");
                setExtraMcpEnv(val);
              }}
              onOpenExternalUrl={(url) => void getVeloomClient().files.openExternalUrl(url)}
            />
          )}
          <div className="vl-detail-config-actions">
            {canSaveAndOAuthLogin && (
              <button
                type="button"
                className="vl-mp-primary-btn"
                disabled={busyKeys.has(entry.key) || loggingIn}
                onClick={() => void runAction(entry.key, handleSaveAndLoginMcp)}
              >
                {loggingIn ? <Loader2 size={13} className="spin" /> : <LogIn size={13} />}
                <span>
                  {loggingIn ? t("pc.auth.waitingBrowser") : t("pc.detailConfig.saveAndBrowserLogin")}
                </span>
              </button>
            )}
            <button
              type="button"
              className={canSaveAndOAuthLogin ? "vl-mp-secondary-btn" : "vl-mp-primary-btn"}
              disabled={busyKeys.has(entry.key)}
              onClick={() => void runAction(entry.key, handleSaveInlineMcp)}
            >
              {bearerTokenDraft.trim()
                ? t("pc.detailConfig.saveTokenConnect")
                : t("pc.detailConfig.saveConfig")}
            </button>
            <button
              type="button"
              className="vl-mp-secondary-btn"
              disabled={testingMcpId === entry.mcpServer.id}
              onClick={() => void handleTestInlineMcp(entry.mcpServer!.id)}
            >
              {testingMcpId === entry.mcpServer.id ? (
                <Loader2 size={13} className="spin" />
              ) : (
                <RefreshCw size={13} />
              )}
              <span>{t("pc.common.testConnection")}</span>
            </button>
          </div>
          {mcpTestResult && (
            <div className={`vl-detail-test-out ${mcpTestResult.ok ? "ok" : "err"}`}>
              {mcpTestResult.ok
                ? t("pc.detailConfig.mcpTestSuccess", {
                    latencyMs: mcpTestResult.latencyMs,
                    count: mcpTestResult.tools.length,
                    tools: mcpTestResult.tools
                      .slice(0, 6)
                      .map((tool) => tool.name)
                      .join(t("pc.sep.list")),
                  })
                : mcpTestResult.error || t("pc.detailConfig.connectFailed")}
            </div>
          )}
        </div>
      )}

      {entry.manifest?.id === BUILTIN_MAIL_PLUGIN_ID && (
        <OfficeConnectorsPanel mode="mail" embedded onChanged={() => void onReloadExtensions()} />
      )}

      {entry.manifest?.id === BUILTIN_CALENDAR_PLUGIN_ID && (
        <OfficeConnectorsPanel mode="calendar" embedded onChanged={() => void onReloadExtensions()} />
      )}

      {entry.manifest?.cli &&
        (entry.manifest.id.startsWith("local.cli.") ? (
          <div className="vl-detail-config-form">
            <h3>{t("pc.detailConfig.localCliHeading")}</h3>
            <div className="vl-detail-config-grid">
              <label className="vl-field">
                <span>{t("pc.detailConfig.cliCommandLabel")}</span>
                <input
                  type="text"
                  value={cliEditCommand}
                  onChange={(e) => {
                    markDirty("cliCommand");
                    setCliEditCommand(e.target.value);
                  }}
                />
              </label>
              <label className="vl-field">
                <span>{t("pc.detailConfig.cliVersionArgsLabel")}</span>
                <input
                  type="text"
                  value={cliEditVersionArgs}
                  onChange={(e) => {
                    markDirty("cliVersionArgs");
                    setCliEditVersionArgs(e.target.value);
                  }}
                />
              </label>
            </div>
            <label className="vl-field">
              <span>{t("pc.cli.descLabel")}</span>
              <input
                type="text"
                value={cliEditDesc}
                onChange={(e) => {
                  markDirty("cliDesc");
                  setCliEditDesc(e.target.value);
                }}
              />
            </label>
            <label className="vl-field">
              <span>{t("pc.detailConfig.cliInstructionsLabel")}</span>
              <textarea
                rows={3}
                value={cliEditInstructions}
                onChange={(e) => {
                  markDirty("cliInstructions");
                  setCliEditInstructions(e.target.value);
                }}
                placeholder={t("pc.detailConfig.cliInstructionsPlaceholder")}
              />
            </label>
            <div className="vl-detail-config-actions">
              <button
                type="button"
                className="vl-mp-primary-btn"
                disabled={busyKeys.has(entry.key)}
                onClick={() =>
                  void runAction(entry.key, async () => {
                    invalidateAuth(entry.key);
                    const res = await getVeloomClient().extensions.createCliPlugin({
                      id: entry.manifest!.id,
                      name: entry.manifest!.name,
                      command: cliEditCommand.trim(),
                      versionArgs: readArgs(cliEditVersionArgs),
                      description: cliEditDesc.trim() || entry.manifest!.description,
                      instructions: cliEditInstructions.trim() || undefined,
                    });
                    if (!res.ok) {
                      showNotice(res.error || t("error.saveFailed"), "error");
                      return;
                    }
                    clearDirtyFields((field) => field.startsWith("cli"));
                    await onReloadExtensions();
                    setSyncNonce((n) => n + 1);
                    recheckWithSavedConfig(entry.key);
                    showNotice(t("pc.detailConfig.localCliSaved"));
                  })
                }
              >
                {t("pc.common.saveChanges")}
              </button>
              <button
                type="button"
                className="vl-mp-secondary-btn"
                disabled={busyKeys.has("probe-cli")}
                onClick={() =>
                  void runAction("probe-cli", async () => {
                    const started = latestViewRef.current;
                    const res = await getVeloomClient().extensions.probeCli(
                      cliEditCommand.trim(),
                      readArgs(cliEditVersionArgs)
                    );
                    if (latestViewRef.current === started) setCliProbe(res);
                  })
                }
              >
                <Terminal size={13} />
                <span>{t("pc.detailConfig.probeCommand")}</span>
              </button>
            </div>
            {cliProbe && (
              <div className={`vl-detail-test-out ${cliProbe.installed ? "ok" : "err"}`}>
                {cliProbe.installed
                  ? t("pc.cli.found", {
                      path: cliProbe.cliPath ?? "",
                      version: cliProbe.version ? ` (${cliProbe.version})` : "",
                    })
                  : cliProbe.error || t("pc.detailConfig.cliNotFoundLocal")}
              </div>
            )}
          </div>
        ) : (
          <div className="vl-detail-config-form">
            <h3>{entry.manifest.cli.hint || t("pc.detailConfig.officialCliHeading")}</h3>

            {Boolean(entry.manifest.cli.loginArgs?.length) && onOpenLogin && (
              <div className="vl-detail-browser-auth-callout">
                <div className="vl-detail-browser-auth-copy">
                  <strong>{t("pc.detailConfig.cliBrowserAuthTitle")}</strong>
                  <span>{t("pc.detailConfig.cliBrowserAuthDesc")}</span>
                </div>
                <button
                  type="button"
                  className="vl-mp-primary-btn"
                  disabled={!entry.enabled || busyKeys.has(entry.key) || Boolean(loggingIn)}
                  onClick={() => void runAction(entry.key, () => onOpenLogin(true))}
                >
                  {loggingIn ? <Loader2 size={13} className="spin" /> : <LogIn size={13} />}
                  <span>
                    {loggingIn
                      ? t("pc.auth.waitingBrowser")
                      : authProbe?.state === "ready"
                        ? t("pc.detailConfig.cliRelogin")
                        : t("pc.detailConfig.cliLogin")}
                  </span>
                </button>
              </div>
            )}

            {settingsSchema.map((field) => {
              const currentValue = settingDrafts[field.key] ?? "";
              if (field.kind === "profile_select") {
                const profiles = authProbe?.profiles ?? [];
                const selectedVal = currentValue || authProbe?.activeProfile || "";
                const hasCustomValue = Boolean(selectedVal) && !profiles.some((p) => p.id === selectedVal);
                return (
                  <label className="vl-field" key={field.key}>
                    <span>{field.label}</span>
                    <div className="vl-field-inline">
                      <select
                        value={selectedVal}
                        disabled={!entry.enabled || Boolean(checkingAuth)}
                        onChange={(e) => {
                          const nextVal = e.target.value;
                          markDirty(`setting:${field.key}`);
                          setSettingDrafts((prev) => ({ ...prev, [field.key]: nextVal }));
                          void handleSaveDeclarativeSetting(field.key, nextVal, field.label);
                        }}
                      >
                        <option value="">{field.placeholder || t("pc.detailConfig.defaultProfile")}</option>
                        {hasCustomValue && <option value={selectedVal}>{selectedVal}</option>}
                        {profiles.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.label || p.id}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        className="vl-mp-secondary-btn"
                        disabled={!entry.enabled || Boolean(checkingAuth)}
                        onClick={onRunAuthProbe}
                      >
                        {checkingAuth ? <Loader2 size={13} className="spin" /> : <RefreshCw size={13} />}
                        <span>
                          {checkingAuth ? t("pc.common.checking") : t("pc.detailConfig.checkAccount")}
                        </span>
                      </button>
                    </div>
                    {field.description && <small className="vl-field-hint">{field.description}</small>}
                  </label>
                );
              }

              const savedSettingVal = entry.manifest?.settings?.[field.key] ?? "";
              if (field.kind === "multi_select" && entry.manifest) {
                const profileField = settingsSchema.find((s) => s.kind === "profile_select");
                const activeProfileVal = profileField
                  ? settingDrafts[profileField.key] || authProbe?.activeProfile || ""
                  : authProbe?.activeProfile || "";
                return (
                  <PluginGroupPicker
                    key={field.key}
                    pluginId={entry.manifest.id}
                    field={field}
                    value={currentValue}
                    savedValue={savedSettingVal}
                    activeProfile={activeProfileVal}
                    disabled={!entry.enabled}
                    saving={busyKeys.has(`${entry.key}:setting:${field.key}`)}
                    onChange={(nextVal) => {
                      markDirty(`setting:${field.key}`);
                      setSettingDrafts((prev) => ({ ...prev, [field.key]: nextVal }));
                    }}
                    onSave={(nextVal) => handleSaveDeclarativeSetting(field.key, nextVal, field.label)}
                  />
                );
              }
              const isSettingDirty = currentValue !== savedSettingVal;
              return (
                <label className="vl-field" key={field.key}>
                  <span>{field.label}</span>
                  <div className="vl-field-inline">
                    <input
                      type="text"
                      value={currentValue}
                      placeholder={field.placeholder}
                      onChange={(e) => {
                        markDirty(`setting:${field.key}`);
                        setSettingDrafts((prev) => ({ ...prev, [field.key]: e.target.value }));
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && !isImeComposing(e)) {
                          e.preventDefault();
                          void handleSaveDeclarativeSetting(field.key, currentValue, field.label);
                        }
                      }}
                    />
                    <button
                      type="button"
                      className={isSettingDirty ? "vl-mp-primary-btn" : "vl-mp-secondary-btn"}
                      disabled={busyKeys.has(`${entry.key}:setting:${field.key}`)}
                      onClick={() => void handleSaveDeclarativeSetting(field.key, currentValue, field.label)}
                    >
                      {isSettingDirty ? t("pc.detailConfig.saveDirty") : t("common.save")}
                    </button>
                  </div>
                  {isSettingDirty && (
                    <small className="vl-field-hint">{t("pc.detailConfig.dirtySettingHint")}</small>
                  )}
                  {field.description && <small className="vl-field-hint">{field.description}</small>}
                </label>
              );
            })}

            {senseSources.length > 0 ? (
              <>
                <div className="vl-detail-config-divider" />
                <p className="vl-field-hint" role="status">
                  {t("pc.detailConfig.senseSourcesHint", {
                    count: senseSources.length,
                    labels: senseSources.map((s) => s.label).join(t("pc.sep.list")),
                    hint: loomReadHint,
                  })}
                </p>
              </>
            ) : (
              <p className="vl-field-hint">{t("pc.detailConfig.noSenseSources")}</p>
            )}

            <details
              className="vl-detail-advanced-disclosure"
              open={cliAdvancedOpen}
              onToggle={(e) => setCliAdvancedOpen(e.currentTarget.open)}
            >
              <summary>{t("pc.detailConfig.cliAdvancedSummary")}</summary>
              <div className="vl-detail-advanced-body">
                <label className="vl-field">
                  <span>{t("pc.detailConfig.cliPathLabel")}</span>
                  <div className="vl-field-inline">
                    <input
                      type="text"
                      value={cliEditCommand}
                      onChange={(e) => {
                        markDirty("cliCommand");
                        setCliEditCommand(e.target.value);
                      }}
                      placeholder={entry.manifest.cli.command}
                    />
                    <button
                      type="button"
                      className="vl-mp-secondary-btn"
                      disabled={busyKeys.has(entry.key)}
                      onClick={() =>
                        void runAction(entry.key, async () => {
                          if (senseSources.length && !(await preserveLoomEdits())) return;
                          invalidateAuth(entry.key);
                          await getVeloomClient().extensions.updatePluginSetting(
                            entry.manifest!.id,
                            "cliCommand",
                            cliEditCommand.trim() || entry.manifest!.cli!.command
                          );
                          dirtyFieldsRef.current.delete("cliCommand");
                          await onReloadExtensions();
                          setSyncNonce((n) => n + 1);
                          recheckWithSavedConfig(entry.key);
                          showNotice(t("pc.detailConfig.cliPathSaved", { name: entry.displayName }));
                        })
                      }
                    >
                      {t("pc.detailConfig.savePath")}
                    </button>
                  </div>
                </label>
                {(entry.manifest.cli.installCommand || entry.manifest.cli.loginCommand) && (
                  <div className="vl-detail-config-grid">
                    {entry.manifest.cli.installCommand && (
                      <label className="vl-field">
                        <span>{t("pc.detailConfig.installCommandLabel")}</span>
                        <input type="text" readOnly value={entry.manifest.cli.installCommand} />
                      </label>
                    )}
                    {entry.manifest.cli.loginCommand && (
                      <label className="vl-field">
                        <span>{t("pc.detailConfig.loginCommandLabel")}</span>
                        <input type="text" readOnly value={entry.manifest.cli.loginCommand} />
                      </label>
                    )}
                  </div>
                )}
                <div className="vl-detail-config-actions">
                  {entry.marketplaceItem?.installSpec.kind === "cli_connector" &&
                    authProbe?.state === "needs_config" && (
                      <button
                        type="button"
                        className="vl-mp-primary-btn"
                        disabled={busyKeys.has("reinstall-cli")}
                        onClick={() =>
                          void runAction("reinstall-cli", async () => {
                            showNotice(t("pc.detailConfig.autoInstallStart", { name: entry.displayName }));
                            const res = await getVeloomClient().extensions.installMarketplaceItem(
                              entry.marketplaceItem!
                            );
                            if (!res.ok) {
                              showNotice(res.error || t("pc.detailConfig.autoInstallFailed"), "error");
                              return;
                            }
                            await onReloadExtensions();
                            if (res.authProbe?.state === "ready") {
                              recheckWithSavedConfig(entry.key);
                              showNotice(t("pc.detailConfig.autoInstallReady", { name: entry.displayName }));
                            } else {
                              showNotice(
                                res.authProbe?.detail || t("pc.detailConfig.autoInstallNotDetected"),
                                "error"
                              );
                            }
                          })
                        }
                      >
                        {busyKeys.has("reinstall-cli") ? (
                          <Loader2 size={13} className="spin" />
                        ) : (
                          <RefreshCw size={13} />
                        )}
                        <span>
                          {busyKeys.has("reinstall-cli")
                            ? t("pc.detailConfig.autoInstalling")
                            : t("pc.detailConfig.autoInstallBtn")}
                        </span>
                      </button>
                    )}
                  <button
                    type="button"
                    className="vl-mp-secondary-btn"
                    disabled={busyKeys.has("probe-cli")}
                    onClick={() =>
                      void runAction("probe-cli", async () => {
                        const started = latestViewRef.current;
                        const res = await getVeloomClient().extensions.probeCli(
                          cliEditCommand.trim() || entry.manifest!.cli!.command,
                          entry.manifest!.cli!.versionArgs ?? ["--version"]
                        );
                        if (latestViewRef.current === started) setCliProbe(res);
                      })
                    }
                  >
                    <Terminal size={13} />
                    <span>{t("pc.detailConfig.probeCommand")}</span>
                  </button>
                </div>
                {cliProbe && (
                  <div className={`vl-detail-test-out ${cliProbe.installed ? "ok" : "err"}`}>
                    {cliProbe.installed
                      ? t("pc.cli.found", {
                          path: cliProbe.cliPath ?? "",
                          version: cliProbe.version ? ` (${cliProbe.version})` : "",
                        })
                      : cliProbe.error || t("pc.detailConfig.cliNotFoundLocal")}
                  </div>
                )}
              </div>
            </details>
            {entry.manifest?.id === COMPUTER_USE_PLUGIN_ID && (
              <ComputerUsePanel mode="plugin" onNotice={showNotice} />
            )}
          </div>
        ))}
    </div>
  );
}
