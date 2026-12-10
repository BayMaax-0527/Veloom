import React, { useEffect, useState } from "react";
import * as Switch from "@radix-ui/react-switch";
import {
  ArrowUpRight,
  Calendar,
  ChevronDown,
  ChevronUp,
  FolderOpen,
  Inbox,
  Mail,
  MessageSquare,
  Plug,
  Plus,
} from "lucide-react";
import {
  BUILTIN_CALENDAR_PLUGIN_ID,
  BUILTIN_MAIL_PLUGIN_ID,
  GLOBAL_LOOM_ID,
  type LoomDomainScope,
  type LoomExternalSourceConfig,
  type LoomExternalSourceType,
} from "../../../shared/src/Types.js";
import { LoomAutoCadenceCard } from "./LoomAutoCadenceCard.js";
import { OfficeConnectorsPanel } from "./OfficeConnectorsPanel.js";

export interface LoomWorkspaceFolderItem {
  id: string;
  name: string;
  path: string;
}

export interface LoomSourcePluginCandidate {
  sourceId: string;
  pluginId: string;
  displayName: string;
  sourceType: LoomExternalSourceType;
  bundled?: boolean;
  builtinConnector?: "mail" | "calendar" | null;
  saved: LoomExternalSourceConfig | null;
}

export interface LoomConfigSourcesSectionProps {
  busy: boolean;
  workspaces: LoomWorkspaceFolderItem[];
  savedSources: LoomExternalSourceConfig[];
  pluginCandidates: LoomSourcePluginCandidate[];
  onSaveSource: (input: Omit<LoomExternalSourceConfig, "projectId" | "updatedAt">) => Promise<void>;
  onPickProject: () => void;
  onOpenPlugins?: () => void;
}

function DomainInlineSelect({
  value,
  disabled,
  onChange,
}: {
  value: LoomDomainScope;
  disabled?: boolean;
  onChange: (next: LoomDomainScope) => void;
}) {
  return (
    <select
      className="vl-loom-domain-select"
      aria-label="归属分类"
      disabled={disabled}
      value={value}
      onChange={(e) => onChange(e.target.value as LoomDomainScope)}
    >
      <option value="work">工作</option>
      <option value="personal">个人</option>
    </select>
  );
}

export function LoomConfigSourcesSection({
  busy,
  workspaces,
  savedSources,
  pluginCandidates,
  onSaveSource,
  onPickProject,
  onOpenPlugins,
}: LoomConfigSourcesSectionProps) {
  const [expandedConnector, setExpandedConnector] = useState<"mail" | "calendar" | null>(null);
  const [mailCount, setMailCount] = useState(0);
  const [calCount, setCalCount] = useState(0);
  const [scopeDrafts, setScopeDrafts] = useState<Record<string, string>>({});

  const refreshCounts = () => {
    void Promise.all([
      window.veloom.extensions.listMailAccounts().catch(() => []),
      window.veloom.extensions.listCalendarFeeds().catch(() => []),
    ]).then(([mails, cals]) => {
      setMailCount(mails.filter((m) => m.enabled).length);
      setCalCount(cals.filter((c) => c.enabled).length);
    });
  };

  useEffect(() => {
    refreshCounts();
  }, []);

  useEffect(() => {
    const next: Record<string, string> = {};
    for (const s of savedSources) {
      next[s.sourceId] = s.scopeInstruction;
    }
    setScopeDrafts(next);
  }, [savedSources]);

  const savedById = new Map(savedSources.map((s) => [s.sourceId, s]));
  const mailCandidate = pluginCandidates.find((c) => c.pluginId === BUILTIN_MAIL_PLUGIN_ID) ?? null;
  const calCandidate = pluginCandidates.find((c) => c.pluginId === BUILTIN_CALENDAR_PLUGIN_ID) ?? null;
  const otherPlugins = pluginCandidates.filter(
    (c) => c.pluginId !== BUILTIN_MAIL_PLUGIN_ID && c.pluginId !== BUILTIN_CALENDAR_PLUGIN_ID
  );

  const toggleWorkspace = (ws: LoomWorkspaceFolderItem, enabled: boolean, domainScope?: LoomDomainScope) => {
    const sourceId = `workspace:${ws.id}`;
    const prev = savedById.get(sourceId);
    void onSaveSource({
      sourceId,
      pluginId: ws.path,
      displayName: ws.name,
      sourceType: "workspace",
      enabled,
      domainScope: domainScope ?? prev?.domainScope ?? "work",
      scopeInstruction: prev?.scopeInstruction ?? "",
      allowedReadTools: [],
      enhancedCollectorId: null,
    });
  };

  const toggleBuiltinPlugin = (
    cand: LoomSourcePluginCandidate,
    enabled: boolean
  ) => {
    const prev = savedById.get(cand.sourceId);
    void onSaveSource({
      sourceId: cand.sourceId,
      pluginId: cand.pluginId,
      displayName: cand.displayName,
      sourceType: "builtin",
      enabled,
      domainScope: prev?.domainScope ?? "work",
      scopeInstruction: prev?.scopeInstruction ?? "",
      allowedReadTools: [],
      enhancedCollectorId: null,
    });
  };

  const saveExternalPlugin = (
    cand: LoomSourcePluginCandidate,
    patch: { enabled?: boolean; domainScope?: LoomDomainScope; scopeInstruction?: string }
  ) => {
    const prev = savedById.get(cand.sourceId);
    void onSaveSource({
      sourceId: cand.sourceId,
      pluginId: cand.pluginId,
      displayName: cand.displayName,
      sourceType: cand.sourceType,
      enabled: patch.enabled ?? prev?.enabled ?? false,
      domainScope: patch.domainScope ?? prev?.domainScope ?? "work",
      scopeInstruction: patch.scopeInstruction ?? scopeDrafts[cand.sourceId] ?? prev?.scopeInstruction ?? "",
      allowedReadTools: prev?.allowedReadTools ?? [],
      enhancedCollectorId: prev?.enhancedCollectorId ?? null,
    });
  };

  return (
    <div className="vl-settings-stack">
      <LoomAutoCadenceCard />

      {/* 1. Always-on automatic collection */}
      <section className="vl-settings-section">
        <header>
          <h3>自动收集</h3>
        </header>
        <div className="vl-settings-list">
          <div className="vl-settings-row">
            <div className="vl-loom-src-left">
              <span className="vl-loom-src-ico" aria-hidden="true">
                <MessageSquare size={16} />
              </span>
              <div className="vl-loom-src-info">
                <div className="vl-setting-label">已开启「脉络」的对话</div>
                <p>任意工作区中开启「脉络」开关的对话，结束后会自动提炼要点。</p>
              </div>
            </div>
            <span className="vl-loom-status-inline">
              <span className="vl-dot is-green" aria-hidden="true" />
              <span>已自动开启</span>
            </span>
          </div>

          <div className="vl-settings-row">
            <div className="vl-loom-src-left">
              <span className="vl-loom-src-ico" aria-hidden="true">
                <Inbox size={16} />
              </span>
              <div className="vl-loom-src-info">
                <div className="vl-setting-label">快速收集浮窗（⌥Space）</div>
                <p>随时唤起记录文字、截图或本地文件；原件按天留在本机，后台自动归类整理。</p>
              </div>
            </div>
            <button
              type="button"
              className="vl-modal-pill-btn"
              onClick={() => void window.veloom.quickInbox.openWindow(GLOBAL_LOOM_ID)}
            >
              打开浮窗
            </button>
          </div>
        </div>
      </section>

      {/* 2. Workspace folders — opt-in per folder */}
      <section className="vl-settings-section">
        <header>
          <h3>工作区文件夹</h3>
          <button type="button" className="vl-modal-pill-btn" onClick={onPickProject}>
            <Plus size={12} />
            <span>添加文件夹</span>
          </button>
        </header>
        <div className="vl-settings-list">
          {workspaces.length === 0 ? (
            <div className="vl-settings-row-empty">
              尚未添加工作区文件夹。添加常用本地文件夹后，可按需开启同步，将其中的资料纳入脉络整理。
            </div>
          ) : (
            workspaces.map((ws) => {
              const saved = savedById.get(`workspace:${ws.id}`);
              const enabled = Boolean(saved?.enabled);
              const domain: LoomDomainScope = saved?.domainScope === "personal" ? "personal" : "work";
              return (
                <div className="vl-settings-row" key={ws.id}>
                  <div className="vl-loom-src-left">
                    <span className="vl-loom-src-ico" aria-hidden="true">
                      <FolderOpen size={16} />
                    </span>
                    <div className="vl-loom-src-info">
                      <div className="vl-setting-label">{ws.name}</div>
                      <p title={ws.path}>{ws.path}</p>
                    </div>
                  </div>
                  <div className="vl-loom-src-controls">
                    <DomainInlineSelect
                      value={domain}
                      disabled={busy}
                      onChange={(next) => toggleWorkspace(ws, enabled, next)}
                    />
                    <Switch.Root
                      className="vl-switch"
                      checked={enabled}
                      disabled={busy}
                      aria-label={`将工作区 ${ws.name} 纳入脉络`}
                      onCheckedChange={(checked) => toggleWorkspace(ws, checked, domain)}
                    >
                      <Switch.Thumb className="vl-switch-thumb" />
                    </Switch.Root>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </section>

      {/* 3. Built-in & External Read-Only Sources */}
      <section className="vl-settings-section">
        <header>
          <h3>内置与外部信息源（只读）</h3>
          {onOpenPlugins && (
            <button type="button" className="vl-modal-text-btn" onClick={onOpenPlugins}>
              <span>管理插件</span>
              <ArrowUpRight size={12} />
            </button>
          )}
        </header>
        <div className="vl-settings-list">
          {mailCandidate && (
            <div className="vl-loom-src-group">
              <div className="vl-settings-row">
                <div className="vl-loom-src-left">
                  <span className="vl-loom-src-ico" aria-hidden="true">
                    <Mail size={16} />
                  </span>
                  <div className="vl-loom-src-info">
                    <div className="vl-setting-label">
                      <span>{mailCandidate.displayName}</span>
                      <span className="lv2-badge">内置</span>
                    </div>
                    <p>
                      {mailCount > 0
                        ? `已启用 ${mailCount} 个邮箱账号（按账号自动区分工作与个人发信）`
                        : "未配置邮箱账号；支持添加工作与个人邮箱，也可在插件中心改用其他邮箱插件。"}
                    </p>
                  </div>
                </div>
                <div className="vl-loom-src-controls">
                  <button
                    type="button"
                    className="vl-modal-text-btn"
                    onClick={() => setExpandedConnector((cur) => (cur === "mail" ? null : "mail"))}
                  >
                    <span>配置账号</span>
                    {expandedConnector === "mail" ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
                  </button>
                  <Switch.Root
                    className="vl-switch"
                    checked={savedById.get(mailCandidate.sourceId)?.enabled ?? true}
                    disabled={busy}
                    aria-label="启用内置邮箱同步"
                    onCheckedChange={(checked) => toggleBuiltinPlugin(mailCandidate, checked)}
                  >
                    <Switch.Thumb className="vl-switch-thumb" />
                  </Switch.Root>
                </div>
              </div>
              {expandedConnector === "mail" && (
                <div className="vl-loom-src-drawer">
                  <OfficeConnectorsPanel mode="mail" embedded onChanged={refreshCounts} />
                </div>
              )}
            </div>
          )}

          {calCandidate && (
            <div className="vl-loom-src-group">
              <div className="vl-settings-row">
                <div className="vl-loom-src-left">
                  <span className="vl-loom-src-ico" aria-hidden="true">
                    <Calendar size={16} />
                  </span>
                  <div className="vl-loom-src-info">
                    <div className="vl-setting-label">
                      <span>{calCandidate.displayName}</span>
                      <span className="lv2-badge">内置</span>
                    </div>
                    <p>
                      {calCount > 0
                        ? `已启用 ${calCount} 个日程源（按日历区分工作与个人行程）`
                        : "未配置日程源；支持 .ics 订阅、本地文件与系统日历。"}
                    </p>
                  </div>
                </div>
                <div className="vl-loom-src-controls">
                  <button
                    type="button"
                    className="vl-modal-text-btn"
                    onClick={() => setExpandedConnector((cur) => (cur === "calendar" ? null : "calendar"))}
                  >
                    <span>配置日程</span>
                    {expandedConnector === "calendar" ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
                  </button>
                  <Switch.Root
                    className="vl-switch"
                    checked={savedById.get(calCandidate.sourceId)?.enabled ?? true}
                    disabled={busy}
                    aria-label="启用内置日历同步"
                    onCheckedChange={(checked) => toggleBuiltinPlugin(calCandidate, checked)}
                  >
                    <Switch.Thumb className="vl-switch-thumb" />
                  </Switch.Root>
                </div>
              </div>
              {expandedConnector === "calendar" && (
                <div className="vl-loom-src-drawer">
                  <OfficeConnectorsPanel mode="calendar" embedded onChanged={refreshCounts} />
                </div>
              )}
            </div>
          )}

          {otherPlugins.map((cand) => {
            const saved = savedById.get(cand.sourceId);
            const enabled = Boolean(saved?.enabled);
            const domain: LoomDomainScope = saved?.domainScope === "personal" ? "personal" : "work";
            const draftScope = scopeDrafts[cand.sourceId] ?? saved?.scopeInstruction ?? "";
            const scopeDirty = draftScope.trim() !== (saved?.scopeInstruction ?? "").trim();
            return (
              <div className="vl-loom-src-group" key={cand.sourceId}>
                <div className="vl-settings-row">
                  <div className="vl-loom-src-left">
                    <span className="vl-loom-src-ico" aria-hidden="true">
                      <Plug size={16} />
                    </span>
                    <div className="vl-loom-src-info">
                      <div className="vl-setting-label">
                        <span>{cand.displayName}</span>
                        <span className="lv2-badge">{cand.sourceType === "cli" ? "CLI 只读" : "MCP 只读"}</span>
                        {enabled && saved?.lastError && (
                          <span className="lv2-badge tone-danger" title={saved.lastError}>
                            同步异常
                          </span>
                        )}
                      </div>
                      <p>
                        {enabled && saved?.lastError
                          ? `上次同步失败：${saved.lastError}`
                          : saved?.scopeInstruction || "仅以只读方式同步新增内容，不会代发任何消息。"}
                      </p>
                    </div>
                  </div>
                  <div className="vl-loom-src-controls">
                    <DomainInlineSelect
                      value={domain}
                      disabled={busy}
                      onChange={(next) => saveExternalPlugin(cand, { domainScope: next })}
                    />
                    <Switch.Root
                      className="vl-switch"
                      checked={enabled}
                      disabled={busy}
                      aria-label={`启用信息源 ${cand.displayName}`}
                      onCheckedChange={(checked) => saveExternalPlugin(cand, { enabled: checked })}
                    >
                      <Switch.Thumb className="vl-switch-thumb" />
                    </Switch.Root>
                  </div>
                </div>
                {enabled && (
                  <div className="vl-loom-src-scope-row">
                    <div className="vl-loom-scope-box">
                      <span className="vl-loom-scope-k">读取范围</span>
                      <input
                        className="vl-loom-scope-input"
                        placeholder="可选：用自然语言限定内容，例如「只关注核心项目群的决议和待办」"
                        value={draftScope}
                        onChange={(e) => setScopeDrafts((prev) => ({ ...prev, [cand.sourceId]: e.target.value }))}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" && scopeDirty) {
                            e.preventDefault();
                            saveExternalPlugin(cand, { scopeInstruction: draftScope });
                          }
                        }}
                      />
                    </div>
                    {scopeDirty && (
                      <button
                        type="button"
                        className="vl-modal-pill-btn is-primary"
                        disabled={busy}
                        onClick={() => saveExternalPlugin(cand, { scopeInstruction: draftScope })}
                      >
                        保存
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })}

          {!mailCandidate && !calCandidate && otherPlugins.length === 0 && (
            <div className="vl-settings-row-empty">
              暂无已启用的外部信息源。可在插件中心开启内置邮箱与日历，或安装第三方只读插件。
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
