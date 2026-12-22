import type React from "react";
import { useEffect, useMemo, useState } from "react";
import { Loader2, LogIn, RefreshCw, Terminal } from "lucide-react";
import {
  BUILTIN_CALENDAR_PLUGIN_ID,
  BUILTIN_MAIL_PLUGIN_ID,
  COMPUTER_USE_PLUGIN_ID,
  normalizeOAuthCallbackPort,
  type CliProbeResult,
  type McpTestResult,
  type PluginAuthProbeResult,
} from "@veloom/shared";
import { ComputerUsePanel } from "./ComputerUsePanel.js";
import { OfficeConnectorsPanel } from "./OfficeConnectorsPanel.js";
import { PluginGroupPicker } from "./PluginGroupPicker.js";
import { saveBeforeLoomScopeChange } from "./LoomEditorSaves.js";
import { PluginsHttpMcpAuthFields, PluginsStdioMcpAuthFields } from "./PluginsMcpAuthFields.js";
import type { InstalledPluginEntry, PluginsNavView } from "./PluginsSidebar.js";
import { readArgs } from "./PluginPresentation.js";
import { errorMessage, formatKeyValueLines, parseKeyValueLines } from "./PluginsWorkbenchHelpers.js";

const loomReadHint = "脉络默认不采集。在「Loomi → 视野」检查账户与工具，核实并勾选只读来源后保存授权。";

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
  const hasCliBrowserLogin = Boolean(entry.manifest?.cli?.loginArgs?.length);
  const [cliAdvancedOpen, setCliAdvancedOpen] = useState(!hasCliBrowserLogin);
  const [lastCliEntryKey, setLastCliEntryKey] = useState(entry.key);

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

  useEffect(() => {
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

  useEffect(() => {
    setInlineOAuthClientId(mcpOAuthClientId);
    setInlineOAuthClientSecret(mcpOAuthClientSecret);
    setInlineOAuthScopes(mcpOAuthScopes);
    setInlineOAuthCallbackPort(mcpOAuthCallbackPort);
  }, [mcpOAuthClientId, mcpOAuthClientSecret, mcpOAuthScopes, mcpOAuthCallbackPort]);

  useEffect(() => {
    const keys = structuredEnvSignature ? structuredEnvSignature.split("|") : [];
    if (entry.mcpServer) {
      setInlineMcpUrl(entry.mcpServer.url ?? "");
      setInlineMcpCommand(entry.mcpServer.command ?? "");
      setInlineMcpArgs(JSON.stringify(entry.mcpServer.args ?? []));
      const rawEnv = entry.mcpServer.env ?? {};
      if (keys.length > 0) {
        const keySet = new Set(keys);
        const structured: Record<string, string> = {};
        const leftover: Record<string, string> = {};
        for (const k of keys) structured[k] = rawEnv[k] ?? "";
        for (const [k, v] of Object.entries(rawEnv)) {
          if (!keySet.has(k)) leftover[k] = v;
        }
        setStructuredEnvValues(structured);
        setExtraMcpEnv(formatKeyValueLines(leftover, "="));
      } else {
        setStructuredEnvValues({});
        setExtraMcpEnv(formatKeyValueLines(rawEnv, "="));
      }
      setInlineMcpHeaders(formatKeyValueLines(entry.mcpServer.headers, ":"));
    }
    if (entry.manifest?.cli) {
      setCliEditCommand(entry.manifest.settings?.cliCommand?.trim() || entry.manifest.cli.command);
      setCliEditVersionArgs(JSON.stringify(entry.manifest.cli.versionArgs ?? ["--version"]));
      setCliEditDesc(entry.manifest.description);
      setCliEditInstructions("");
    }
    setSettingDrafts({ ...(entry.manifest?.settings ?? {}) });
  }, [entry.key, entry.enabled, entry.mcpServer, entry.manifest, settingsSignature, structuredEnvSignature]);

  async function preserveLoomEdits() {
    if (await saveBeforeLoomScopeChange()) return true;
    showNotice("脉络中还有未保存的内容，请核对后再更改连接。", "error");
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
      throw new Error("OAuth 回调端口必须为 1024–65535 之间的整数。");
    }

    let finalHeaders: Record<string, string> | undefined;
    if (srv.transport === "http") {
      finalHeaders = { ...(parseKeyValueLines(inlineMcpHeaders, ":") ?? {}) };
      const rawBearer = bearerTokenDraft.trim();
      if (rawBearer) {
        if (/[\r\n]/.test(rawBearer)) {
          throw new Error("访问令牌不能包含换行符，请粘贴单行有效令牌。");
        }
        for (const k of Object.keys(finalHeaders)) {
          if (k.toLowerCase() === "authorization") delete finalHeaders[k];
        }
        const tokenBody = rawBearer.replace(/^bearer\s+/i, "").trim();
        if (!tokenBody) {
          throw new Error("访问令牌不能为空。");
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
    await window.veloom.extensions.upsertMcpServer({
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
    await onReloadExtensions();
    return true;
  }

  async function handleSaveInlineMcp() {
    if (!(await persistInlineMcp())) return;
    showNotice(
      `已保存「${entry.displayName}」连接配置，正在复检连接… 如已在脉络启用此来源，请前往「Loomi → 视野」重新检查账户与工具。`
    );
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
      const res = await window.veloom.extensions.importLocalCliTokenToMcp(entry.mcpServer.id);
      if (!res.ok) {
        showNotice(res.error || "未能从本机 GitHub CLI 导入授权凭据", "error");
        return;
      }
      await onReloadExtensions();
      recheckWithSavedConfig(entry.key);
      showNotice(`已同步本机 GitHub CLI 登录态，「${entry.displayName}」已保存凭据，请检测连接。`);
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
      const res = await window.veloom.extensions.testMcpServer(mcpId);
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
      await window.veloom.extensions.updatePluginSetting(entry.manifest!.id, fieldKey, value.trim());
      await onReloadExtensions();
      recheckWithSavedConfig(entry.key);
      showNotice(
        entry.manifest?.senseSources?.length
          ? `已保存「${label}」并重新探测状态；请前往「Loomi → 视野」重新检查读取范围。`
          : `已保存「${label}」并重新探测状态。`
      );
    });
  }

  if (!open) return null;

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
          <h3>MCP 连接与授权</h3>
          <p className="vl-field-hint">连接成功不代表工具适用于脉络。{loomReadHint}</p>
          {entry.mcpServer.transport === "http" ? (
            <PluginsHttpMcpAuthFields
              server={entry.mcpServer}
              homepageUrl={entry.homepageUrl ?? entry.marketplaceItem?.homepageUrl}
              authProbe={authProbe}
              busy={busyKeys.has(entry.key)}
              loggingIn={loggingIn}
              importingGhCli={importingGhCli}
              inlineMcpUrl={inlineMcpUrl}
              onChangeUrl={setInlineMcpUrl}
              bearerTokenDraft={bearerTokenDraft}
              onChangeBearerToken={setBearerTokenDraft}
              inlineOAuthClientId={inlineOAuthClientId}
              onChangeOAuthClientId={setInlineOAuthClientId}
              inlineOAuthClientSecret={inlineOAuthClientSecret}
              onChangeOAuthClientSecret={setInlineOAuthClientSecret}
              inlineOAuthScopes={inlineOAuthScopes}
              onChangeOAuthScopes={setInlineOAuthScopes}
              inlineOAuthCallbackPort={inlineOAuthCallbackPort}
              onChangeOAuthCallbackPort={setInlineOAuthCallbackPort}
              inlineMcpHeaders={inlineMcpHeaders}
              onChangeHeaders={setInlineMcpHeaders}
              onOpenBrowserLogin={
                onOpenLogin ? () => void runAction(entry.key, () => onOpenLogin(true)) : undefined
              }
              onImportGithubCliToken={() => void runAction(entry.key, handleImportGithubCliToken)}
              onOpenExternalUrl={(url) => void window.veloom.files.openExternalUrl(url)}
              onCopyCallbackUri={(uri) => {
                void navigator.clipboard
                  .writeText(uri)
                  .then(() => showNotice(`已复制回调地址：${uri}`))
                  .catch(() => showNotice("复制失败，请手动复制回调地址", "error"));
              }}
            />
          ) : (
            <PluginsStdioMcpAuthFields
              structuredKeys={structuredEnvKeys}
              structuredValues={structuredEnvValues}
              onChangeStructuredKey={(key, val) =>
                setStructuredEnvValues((prev) => ({ ...prev, [key]: val }))
              }
              homepageUrl={entry.homepageUrl ?? entry.marketplaceItem?.homepageUrl}
              inlineMcpCommand={inlineMcpCommand}
              onChangeCommand={setInlineMcpCommand}
              inlineMcpArgs={inlineMcpArgs}
              onChangeArgs={setInlineMcpArgs}
              extraMcpEnv={extraMcpEnv}
              onChangeExtraEnv={setExtraMcpEnv}
              onOpenExternalUrl={(url) => void window.veloom.files.openExternalUrl(url)}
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
                <span>{loggingIn ? "等待浏览器授权…" : "保存并在默认浏览器登录"}</span>
              </button>
            )}
            <button
              type="button"
              className={canSaveAndOAuthLogin ? "vl-mp-secondary-btn" : "vl-mp-primary-btn"}
              disabled={busyKeys.has(entry.key)}
              onClick={() => void runAction(entry.key, handleSaveInlineMcp)}
            >
              {bearerTokenDraft.trim() ? "保存令牌并连接" : "保存配置"}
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
              <span>测试连接</span>
            </button>
          </div>
          {mcpTestResult && (
            <div className={`vl-detail-test-out ${mcpTestResult.ok ? "ok" : "err"}`}>
              {mcpTestResult.ok
                ? `连接成功（${mcpTestResult.latencyMs}ms），发现 ${mcpTestResult.tools.length} 个工具：${mcpTestResult.tools
                    .slice(0, 6)
                    .map((t) => t.name)
                    .join("、")}`
                : mcpTestResult.error || "连接失败"}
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
            <h3>本机 CLI 插件配置</h3>
            <div className="vl-detail-config-grid">
              <label className="vl-field">
                <span>CLI 命令</span>
                <input
                  type="text"
                  value={cliEditCommand}
                  onChange={(e) => setCliEditCommand(e.target.value)}
                />
              </label>
              <label className="vl-field">
                <span>版本检测参数（JSON 数组）</span>
                <input
                  type="text"
                  value={cliEditVersionArgs}
                  onChange={(e) => setCliEditVersionArgs(e.target.value)}
                />
              </label>
            </div>
            <label className="vl-field">
              <span>简介</span>
              <input type="text" value={cliEditDesc} onChange={(e) => setCliEditDesc(e.target.value)} />
            </label>
            <label className="vl-field">
              <span>AI 调用规范说明（可选，留空保持原 SKILL.md）</span>
              <textarea
                rows={3}
                value={cliEditInstructions}
                onChange={(e) => setCliEditInstructions(e.target.value)}
                placeholder="填写常用命令示例与安全注意事项…"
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
                    const res = await window.veloom.extensions.createCliPlugin({
                      id: entry.manifest!.id,
                      name: entry.manifest!.name,
                      command: cliEditCommand.trim(),
                      versionArgs: readArgs(cliEditVersionArgs),
                      description: cliEditDesc.trim() || entry.manifest!.description,
                      instructions: cliEditInstructions.trim() || undefined,
                    });
                    if (!res.ok) {
                      showNotice(res.error || "保存失败", "error");
                      return;
                    }
                    await onReloadExtensions();
                    recheckWithSavedConfig(entry.key);
                    showNotice("已保存本机 CLI 插件配置。");
                  })
                }
              >
                保存修改
              </button>
              <button
                type="button"
                className="vl-mp-secondary-btn"
                disabled={busyKeys.has("probe-cli")}
                onClick={() =>
                  void runAction("probe-cli", async () => {
                    const started = latestViewRef.current;
                    const res = await window.veloom.extensions.probeCli(
                      cliEditCommand.trim(),
                      readArgs(cliEditVersionArgs)
                    );
                    if (latestViewRef.current === started) setCliProbe(res);
                  })
                }
              >
                <Terminal size={13} />
                <span>探测命令</span>
              </button>
            </div>
            {cliProbe && (
              <div className={`vl-detail-test-out ${cliProbe.installed ? "ok" : "err"}`}>
                {cliProbe.installed
                  ? `已找到：${cliProbe.cliPath}${cliProbe.version ? ` (${cliProbe.version})` : ""}`
                  : cliProbe.error || "本机未找到该命令"}
              </div>
            )}
          </div>
        ) : (
          <div className="vl-detail-config-form">
            <h3>{entry.manifest.cli.hint || "官方 CLI 连接器配置"}</h3>

            {Boolean(entry.manifest.cli.loginArgs?.length) && onOpenLogin && (
              <div className="vl-detail-browser-auth-callout">
                <div className="vl-detail-browser-auth-copy">
                  <strong>默认浏览器扫码 / 账号授权</strong>
                  <span>点击右侧按钮将自动调用官方 CLI 拉起你的系统默认浏览器完成登录或切换组织账号。</span>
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
                      ? "等待浏览器授权…"
                      : authProbe?.state === "ready"
                        ? "重新在浏览器登录 / 切换账号"
                        : "拉起默认浏览器登录"}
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
                          setSettingDrafts((prev) => ({ ...prev, [field.key]: nextVal }));
                          void handleSaveDeclarativeSetting(field.key, nextVal, field.label);
                        }}
                      >
                        <option value="">{field.placeholder || "自动使用当前默认账号"}</option>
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
                        <span>{checkingAuth ? "检测中…" : "检测账号"}</span>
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
                    onChange={(nextVal) => setSettingDrafts((prev) => ({ ...prev, [field.key]: nextVal }))}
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
                      onChange={(e) => setSettingDrafts((prev) => ({ ...prev, [field.key]: e.target.value }))}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && !e.nativeEvent.isComposing) {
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
                      {isSettingDirty ? "保存更改" : "保存"}
                    </button>
                  </div>
                  {isSettingDirty && (
                    <small className="vl-field-hint">修改尚未保存，按回车或点击「保存更改」生效。</small>
                  )}
                  {field.description && <small className="vl-field-hint">{field.description}</small>}
                </label>
              );
            })}

            {senseSources.length > 0 ? (
              <>
                <div className="vl-detail-config-divider" />
                <p className="vl-field-hint" role="status">
                  插件声明了 {senseSources.length} 项只读来源（{senseSources.map((s) => s.label).join("、")}
                  ）， 实际可用范围以检查结果为准。{loomReadHint}
                </p>
              </>
            ) : (
              <p className="vl-field-hint">此插件未声明脉络可检查的只读来源。</p>
            )}

            <details
              className="vl-detail-advanced-disclosure"
              open={cliAdvancedOpen}
              onToggle={(e) => setCliAdvancedOpen(e.currentTarget.open)}
            >
              <summary>高级：CLI 可执行路径与终端备用命令</summary>
              <div className="vl-detail-advanced-body">
                <label className="vl-field">
                  <span>可执行路径 / 命令</span>
                  <div className="vl-field-inline">
                    <input
                      type="text"
                      value={cliEditCommand}
                      onChange={(e) => setCliEditCommand(e.target.value)}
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
                          await window.veloom.extensions.updatePluginSetting(
                            entry.manifest!.id,
                            "cliCommand",
                            cliEditCommand.trim() || entry.manifest!.cli!.command
                          );
                          await onReloadExtensions();
                          recheckWithSavedConfig(entry.key);
                          showNotice(`已保存「${entry.displayName}」CLI 路径并重新探测。`);
                        })
                      }
                    >
                      保存路径
                    </button>
                  </div>
                </label>
                {(entry.manifest.cli.installCommand || entry.manifest.cli.loginCommand) && (
                  <div className="vl-detail-config-grid">
                    {entry.manifest.cli.installCommand && (
                      <label className="vl-field">
                        <span>官方安装命令</span>
                        <input type="text" readOnly value={entry.manifest.cli.installCommand} />
                      </label>
                    )}
                    {entry.manifest.cli.loginCommand && (
                      <label className="vl-field">
                        <span>终端备用登录命令</span>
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
                            showNotice(`正在自动获取并安装「${entry.displayName}」官方程序，请稍候…`);
                            const res = await window.veloom.extensions.installMarketplaceItem(
                              entry.marketplaceItem!
                            );
                            if (!res.ok) {
                              showNotice(res.error || "自动安装失败", "error");
                              return;
                            }
                            await onReloadExtensions();
                            if (res.authProbe?.state === "ready") {
                              recheckWithSavedConfig(entry.key);
                              showNotice(`「${entry.displayName}」已完成安装并就绪。`);
                            } else {
                              showNotice(
                                res.authProbe?.detail || "未检测到本机程序，请查看下方官方安装说明。",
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
                        <span>{busyKeys.has("reinstall-cli") ? "正在下载并安装…" : "自动安装官方程序"}</span>
                      </button>
                    )}
                  <button
                    type="button"
                    className="vl-mp-secondary-btn"
                    disabled={busyKeys.has("probe-cli")}
                    onClick={() =>
                      void runAction("probe-cli", async () => {
                        const started = latestViewRef.current;
                        const res = await window.veloom.extensions.probeCli(
                          cliEditCommand.trim() || entry.manifest!.cli!.command,
                          entry.manifest!.cli!.versionArgs ?? ["--version"]
                        );
                        if (latestViewRef.current === started) setCliProbe(res);
                      })
                    }
                  >
                    <Terminal size={13} />
                    <span>探测命令</span>
                  </button>
                </div>
                {cliProbe && (
                  <div className={`vl-detail-test-out ${cliProbe.installed ? "ok" : "err"}`}>
                    {cliProbe.installed
                      ? `已找到：${cliProbe.cliPath}${cliProbe.version ? ` (${cliProbe.version})` : ""}`
                      : cliProbe.error || "本机未找到该命令"}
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
