import React, { useEffect, useState } from "react";
import { CalendarPlus, Loader2, RefreshCw, Terminal } from "lucide-react";
import {
  BUILTIN_CALENDAR_PLUGIN_ID,
  BUILTIN_MAIL_PLUGIN_ID,
  type CliProbeResult,
  type DingTalkConnectorStatus,
  type LoomRegistryState,
  type McpTestResult,
  type PluginManifest,
  type ProjectRecord,
  type ProviderId,
  type ProviderInfo,
} from "../../../shared/src/Types.js";
import { OfficeConnectorsPanel } from "./OfficeConnectorsPanel.js";
import type { InstalledPluginEntry, PluginsNavView } from "./PluginsSidebar.js";
import { findDwsSchedule, readArgs } from "./PluginPresentation.js";
import {
  errorMessage,
  formatKeyValueLines,
  parseKeyValueLines,
} from "./PluginsWorkbenchHelpers.js";

export interface PluginsWorkbenchDetailConfigProps {
  open: boolean;
  entry: InstalledPluginEntry;
  plugins: PluginManifest[];
  project: ProjectRecord | null;
  providers: ProviderInfo[];
  busyKeys: ReadonlySet<string>;
  latestViewRef: React.RefObject<PluginsNavView>;
  dingtalkStatus: DingTalkConnectorStatus | null;
  setDingtalkStatus: React.Dispatch<React.SetStateAction<DingTalkConnectorStatus | null>>;
  checkingDws: boolean;
  probeDws: (profile?: string, auto?: boolean, saveSelection?: boolean) => Promise<void>;
  invalidateAuth: (key: string) => void;
  recheckWithSavedConfig: (key: string) => void;
  runAction: (key: string, action: () => Promise<void>) => Promise<void>;
  showNotice: (text: string, kind?: "info" | "error") => void;
  onReloadExtensions: () => Promise<void>;
  onJumpToSchedules: () => void;
}

export function PluginsWorkbenchDetailConfig({
  open,
  entry,
  plugins,
  project,
  providers,
  busyKeys,
  latestViewRef,
  dingtalkStatus,
  setDingtalkStatus,
  checkingDws,
  probeDws,
  invalidateAuth,
  recheckWithSavedConfig,
  runAction,
  showNotice,
  onReloadExtensions,
  onJumpToSchedules,
}: PluginsWorkbenchDetailConfigProps) {
  // MCP live test & inline edit
  const [testingMcpId, setTestingMcpId] = useState<string | null>(null);
  const [mcpTestResult, setMcpTestResult] = useState<McpTestResult | null>(null);
  const [inlineMcpUrl, setInlineMcpUrl] = useState("");
  const [inlineMcpCommand, setInlineMcpCommand] = useState("");
  const [inlineMcpArgs, setInlineMcpArgs] = useState("");
  const [inlineMcpEnv, setInlineMcpEnv] = useState("");
  const [inlineMcpHeaders, setInlineMcpHeaders] = useState("");

  // DingTalk inline config state
  const [dingtalkRegistry, setDingtalkRegistry] = useState<LoomRegistryState | null>(null);
  const [dingtalkLoomId, setDingtalkLoomId] = useState("");
  const [dingtalkGroupId, setDingtalkGroupId] = useState("");
  const [dingtalkProvider, setDingtalkProvider] = useState<ProviderId | "">("");
  const [dingtalkCliDraft, setDingtalkCliDraft] = useState("");
  const [savingDingtalk, setSavingDingtalk] = useState(false);

  // Local CLI probe/edit state
  const [cliProbe, setCliProbe] = useState<CliProbeResult | null>(null);
  const [cliEditCommand, setCliEditCommand] = useState("");
  const [cliEditVersionArgs, setCliEditVersionArgs] = useState('["--version"]');
  const [cliEditDesc, setCliEditDesc] = useState("");
  const [cliEditInstructions, setCliEditInstructions] = useState("");

  useEffect(() => {
    setMcpTestResult(null);
    setCliProbe(null);
  }, [entry.key]);

  useEffect(() => {
    if (entry.mcpServer) {
      setInlineMcpUrl(entry.mcpServer.url ?? "");
      setInlineMcpCommand(entry.mcpServer.command ?? "");
      setInlineMcpArgs(JSON.stringify(entry.mcpServer.args ?? []));
      setInlineMcpEnv(formatKeyValueLines(entry.mcpServer.env, "="));
      setInlineMcpHeaders(formatKeyValueLines(entry.mcpServer.headers, ":"));
    }
    if (entry.manifest?.id === "veloom.connector.dingtalk") {
      setDingtalkCliDraft(entry.manifest.settings?.cliCommand ?? "dws");
      const from = latestViewRef.current;
      void window.veloom.loom
        .listProfiles()
        .then((reg) => {
          if (latestViewRef.current !== from) return;
          setDingtalkRegistry(reg);
          setDingtalkLoomId((cur) =>
            reg.looms.some((l) => l.id === cur) ? cur : reg.activeLoomId || ""
          );
        })
        .catch((err) => showNotice(errorMessage(err), "error"));
      if (entry.enabled) void probeDws(undefined, true);
      else setDingtalkStatus(null);
    }
    if (entry.manifest?.cli && entry.manifest.id !== "veloom.connector.dingtalk") {
      setCliEditCommand(entry.manifest.cli.command);
      setCliEditVersionArgs(JSON.stringify(entry.manifest.cli.versionArgs ?? ["--version"]));
      setCliEditDesc(entry.manifest.description);
      setCliEditInstructions("");
    }
  }, [entry.key, entry.enabled]);

  async function handleSaveInlineMcp() {
    if (!entry.mcpServer) return;
    const srv = entry.mcpServer;
    const args = srv.transport === "stdio" ? readArgs(inlineMcpArgs) : undefined;
    invalidateAuth(entry.key);
    await window.veloom.extensions.upsertMcpServer({
      id: srv.id,
      name: srv.name,
      transport: srv.transport,
      httpMode: srv.httpMode,
      url: srv.transport === "http" ? inlineMcpUrl.trim() : undefined,
      headers: srv.transport === "http" ? (parseKeyValueLines(inlineMcpHeaders, ":") ?? {}) : undefined,
      command: srv.transport === "stdio" ? inlineMcpCommand.trim() : undefined,
      args: srv.transport === "stdio" ? args : undefined,
      env: srv.transport === "stdio" ? (parseKeyValueLines(inlineMcpEnv, "=") ?? {}) : undefined,
      enabled: srv.enabled,
    });
    await onReloadExtensions();
    showNotice(`已保存 MCP「${entry.displayName}」配置，正在复检连接…`);
    recheckWithSavedConfig(entry.key);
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

  async function handleSaveDingtalkConfig() {
    invalidateAuth("veloom:veloom.connector.dingtalk");
    setDingtalkStatus((prev) => (prev ? { ...prev, ready: false } : null));
    setSavingDingtalk(true);
    try {
      await window.veloom.extensions.updatePluginSetting(
        "veloom.connector.dingtalk",
        "cliCommand",
        dingtalkCliDraft.trim() || "dws"
      );
      await onReloadExtensions();
      recheckWithSavedConfig("veloom:veloom.connector.dingtalk");
    } catch (err) {
      showNotice(errorMessage(err), "error");
    } finally {
      setSavingDingtalk(false);
    }
  }

  const readyProviders = providers.filter((p) => p.kind === "api" && p.ready);
  const dwsModel = readyProviders.find((p) => p.id === dingtalkProvider) ?? readyProviders[0];
  const dwsLoom =
    plugins.some((p) => p.id === "veloom.context-loom" && p.enabled) &&
    dingtalkRegistry?.looms.some((l) => l.id === dingtalkLoomId);
  const dwsConnector = plugins.some((p) => p.id === "veloom.connector.dingtalk" && p.enabled);
  const dwsGroup = dingtalkGroupId.trim();
  const dwsGroupValid = !dwsGroup || /^cid[\w+/=-]{1,250}$/.test(dwsGroup);
  const dwsReady =
    project &&
    dwsConnector &&
    dwsModel &&
    dwsLoom &&
    dingtalkStatus?.ready &&
    dingtalkStatus.profile &&
    dwsGroupValid;

  async function handleCreateDingtalkSchedule() {
    if (!dwsReady || !project || !dingtalkStatus?.profile || !dwsModel) return;
    await runAction("dws-schedule", async () => {
      const profile = dingtalkStatus.profile!;
      const groupId = dwsGroup || null;
      const existing = await window.veloom.schedules.list(project.id);
      const prior = findDwsSchedule(existing, project.id, profile, groupId, dingtalkLoomId);
      await window.veloom.schedules.upsert({
        id: prior?.id,
        projectId: project.id,
        name: prior?.name ?? `钉钉动态巡检（${profile}）`,
        cron: prior?.cron ?? "0 9,18 * * 1-5",
        providerId: dwsModel.id,
        loomId: dingtalkLoomId,
        enabled: true,
        dingtalk: { profile, groupId },
        prompt: "整理本区间内的钉钉待办、听记与授权群动态，列出需要跟进的事项和来源。",
        permissions: {
          projectWrites: false,
          commands: false,
          externalMcp: false,
          loomWrites: false,
          nativeAgent: false,
        },
      });
      showNotice(prior ? "已更新现有钉钉定时整理任务。" : "已创建钉钉定时整理任务。");
    });
  }

  if (!open) return null;

  return (
    <div className="vl-detail-config-card">
      {entry.mcpServer && (
        <div className="vl-detail-config-form">
          <h3>MCP 连接配置</h3>
          {entry.mcpServer.transport === "http" ? (
            <>
              <label className="vl-field">
                <span>Remote MCP URL</span>
                <input
                  type="url"
                  value={inlineMcpUrl}
                  onChange={(e) => setInlineMcpUrl(e.target.value)}
                  placeholder="https://mcp.example.com/mcp"
                />
              </label>
              <label className="vl-field">
                <span>请求头（每行 Header: Value；保留掩码、填写新值或删除整行）</span>
                <textarea
                  rows={2}
                  value={inlineMcpHeaders}
                  onChange={(e) => setInlineMcpHeaders(e.target.value)}
                  placeholder="Authorization: Bearer your-token"
                />
              </label>
            </>
          ) : (
            <>
              <label className="vl-field">
                <span>启动命令</span>
                <input
                  type="text"
                  value={inlineMcpCommand}
                  onChange={(e) => setInlineMcpCommand(e.target.value)}
                  placeholder="npx"
                />
              </label>
              <label className="vl-field">
                <span>参数（JSON 字符串数组）</span>
                <input
                  type="text"
                  value={inlineMcpArgs}
                  onChange={(e) => setInlineMcpArgs(e.target.value)}
                  placeholder={'["-y", "@modelcontextprotocol/server-filesystem"]'}
                />
              </label>
              <label className="vl-field">
                <span>环境变量（每行 KEY=VALUE；保留掩码、填写新值或删除整行）</span>
                <textarea
                  rows={3}
                  value={inlineMcpEnv}
                  onChange={(e) => setInlineMcpEnv(e.target.value)}
                  placeholder="API_KEY=..."
                />
              </label>
            </>
          )}
          <div className="vl-detail-config-actions">
            <button
              type="button"
              className="vl-mp-primary-btn"
              disabled={busyKeys.has(entry.key)}
              onClick={() => void runAction(entry.key, handleSaveInlineMcp)}
            >
              保存配置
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
                : `连接失败：${mcpTestResult.error || "未知错误"}`}
            </div>
          )}
        </div>
      )}

      {entry.manifest?.id === "veloom.connector.dingtalk" && (
        <div className="vl-detail-config-form">
          <h3>钉钉官方 CLI（dws）配置与定时巡检</h3>
          <label className="vl-field">
            <span>dws 可执行路径 / 命令</span>
            <div className="vl-field-inline">
              <input
                type="text"
                value={dingtalkCliDraft}
                onChange={(e) => setDingtalkCliDraft(e.target.value)}
                placeholder="dws"
              />
              <button
                type="button"
                className="vl-mp-secondary-btn"
                disabled={savingDingtalk}
                onClick={() => void handleSaveDingtalkConfig()}
              >
                保存并探测
              </button>
            </div>
          </label>
          {(entry.manifest.cli?.installCommand || entry.manifest.cli?.loginCommand) && (
            <div className="vl-detail-config-grid">
              {entry.manifest.cli.installCommand && (
                <label className="vl-field">
                  <span>官方安装命令</span>
                  <input type="text" readOnly value={entry.manifest.cli.installCommand} />
                </label>
              )}
              {entry.manifest.cli.loginCommand && (
                <label className="vl-field">
                  <span>官方登录命令</span>
                  <input type="text" readOnly value={entry.manifest.cli.loginCommand} />
                </label>
              )}
            </div>
          )}
          <label className="vl-field">
            <span>授权账号</span>
            <select
              value={dingtalkStatus?.profile ?? ""}
              disabled={checkingDws || !dwsConnector}
              onChange={(e) => void probeDws(e.target.value, false, true)}
            >
              <option value="" disabled>选择已登录的账号</option>
              {dingtalkStatus?.profiles.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label || p.id}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            className="vl-mp-secondary-btn"
            disabled={!dwsConnector || checkingDws}
            onClick={() => void probeDws(dingtalkStatus?.profile ?? undefined)}
          >
            {checkingDws ? "检测中…" : "重新检测账号"}
          </button>
          {dingtalkStatus?.error && <p role="status">{dingtalkStatus.error}</p>}
          <div className="vl-detail-config-divider" />
          <div className="vl-detail-config-grid">
            <label className="vl-field">
              <span>沉淀目标脉络</span>
              <select
                value={dingtalkLoomId}
                onChange={(e) => setDingtalkLoomId(e.target.value)}
              >
                <option value="">请选择脉络</option>
                {(dingtalkRegistry?.looms ?? []).map((l) => (
                  <option key={l.id} value={l.id}>
                    {l.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="vl-field">
              <span>整理模型（直连 API）</span>
              <select
                value={dwsModel?.id ?? ""}
                onChange={(e) => setDingtalkProvider(e.target.value as ProviderId | "")}
              >
                <option value="">选择已启用的 API 模型</option>
                {providers
                  .filter((p) => p.kind === "api" && p.ready)
                  .map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.label}
                    </option>
                  ))}
              </select>
            </label>
          </div>
          <label className="vl-field">
            <span>授权群 openConversationId（可选，单个 cid…）</span>
            <input
              type="text"
              value={dingtalkGroupId}
              onChange={(e) => setDingtalkGroupId(e.target.value)}
              placeholder="留空则仅采集待办、听记与个人动态"
            />
          </label>
          <div className="vl-detail-config-actions">
            {!dwsReady && (
              <span role="status">
                {!project
                  ? "请先打开项目"
                  : !dwsConnector || !dingtalkStatus?.ready || !dingtalkStatus.profile
                    ? "请先启用并确认钉钉账号"
                    : !dwsLoom
                      ? "请选择已启用的目标脉络"
                      : !dwsModel
                        ? "请先启用直连 API 模型"
                        : "请填写有效的群 openConversationId"}
              </span>
            )}
            <button
              type="button"
              className="vl-mp-primary-btn"
              disabled={!dwsReady || savingDingtalk || checkingDws || busyKeys.has("dws-schedule")}
              onClick={() => void handleCreateDingtalkSchedule()}
            >
              <CalendarPlus size={14} />
              <span>一键创建钉钉定时巡检任务</span>
            </button>
            <button type="button" className="vl-mp-secondary-btn" onClick={onJumpToSchedules}>
              前往定时任务
            </button>
          </div>
        </div>
      )}

      {entry.manifest?.id === BUILTIN_MAIL_PLUGIN_ID && (
        <OfficeConnectorsPanel mode="mail" embedded onChanged={() => void onReloadExtensions()} />
      )}

      {entry.manifest?.id === BUILTIN_CALENDAR_PLUGIN_ID && (
        <OfficeConnectorsPanel mode="calendar" embedded onChanged={() => void onReloadExtensions()} />
      )}

      {entry.manifest?.cli && entry.manifest.id !== "veloom.connector.dingtalk" && (
        entry.manifest.id.startsWith("local.cli.") ? (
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
              <input
                type="text"
                value={cliEditDesc}
                onChange={(e) => setCliEditDesc(e.target.value)}
              />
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
                  className="vl-mp-primary-btn"
                  disabled={busyKeys.has(entry.key)}
                  onClick={() =>
                    void runAction(entry.key, async () => {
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
                  保存并探测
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
                    <span>官方登录 / 授权命令</span>
                    <input type="text" readOnly value={entry.manifest.cli.loginCommand} />
                  </label>
                )}
              </div>
            )}
            <div className="vl-detail-config-actions">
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
        )
      )}
    </div>
  );
}
