import React, { useLayoutEffect, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import * as Switch from "@radix-ui/react-switch";
import {
  Blocks,
  ChevronDown,
  ChevronUp,
  Inbox,
  Layers,
  Lock,
  Pencil,
  Plus,
  Save,
  UserCheck,
  X,
} from "lucide-react";
import {
  GLOBAL_LOOM_ID,
  type LoomExternalSourceConfig,
  type LoomRuleStrength,
  type VeloomApi,
} from "../../../shared/src/Types.js";
import {
  LoomConfigSourcesSection,
  type LoomSourcePluginCandidate,
  type LoomWorkspaceFolderItem,
} from "./LoomConfigSourcesSection.js";
import { QuickInboxHistoryCard } from "./QuickInboxHistoryCard.js";

export type LoomConfigSectionId = "identity" | "sources" | "records";

type LoomWorkspaceData = Awaited<ReturnType<VeloomApi["loom2"]["getWorkspaceState"]>>;
type LoomRuleItem = LoomWorkspaceData["rules"][number];
type LoomFeedbackEntry = LoomWorkspaceData["feedbackLedger"][number];

const FEEDBACK_KIND_LABEL: Record<string, string> = {
  draft_diff: "改稿调整",
  plan_diff: "方案微调",
  zero_edit_accept: "直接采纳",
  decision: "拍板决定",
  dismiss: "忽略事项",
  rejection: "推演纠偏",
  human_edit: "文档修订",
};

function formatScope(value: string): string {
  const clean = value.trim();
  if (!clean || clean.toLowerCase() === "all") return "全部";
  return clean;
}

const NAV_ITEMS: ReadonlyArray<{ id: LoomConfigSectionId; label: string; Icon: typeof UserCheck }> = [
  { id: "identity", label: "身份与规则", Icon: UserCheck },
  { id: "sources", label: "信息来源", Icon: Layers },
  { id: "records", label: "收集与记录", Icon: Inbox },
];

export interface LoomConfigModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => Promise<boolean | void> | boolean | void;
  inboxDate?: string | null;
  initialSection?: LoomConfigSectionId;
  activeWorkspaceId: string | null;
  refreshSignal?: number;
  busy: boolean;
  ownerName: string;
  onOwnerNameChange: (value: string) => void;
  ownerPrincipal: string;
  onOwnerPrincipalChange: (value: string) => void;
  ownerAliases: string;
  onOwnerAliasesChange: (value: string) => void;
  selfRole: string;
  onSelfRoleChange: (value: string) => void;
  selfGoal: string;
  onSelfGoalChange: (value: string) => void;
  selfBias: string;
  onSelfBiasChange: (value: string) => void;
  onSaveSelf: (e: React.FormEvent) => Promise<boolean | void> | boolean | void;
  ruleStrength: LoomRuleStrength;
  onRuleStrengthChange: (value: LoomRuleStrength) => void;
  ruleAudience: string;
  onRuleAudienceChange: (value: string) => void;
  ruleChannel: string;
  onRuleChannelChange: (value: string) => void;
  ruleDocKind: string;
  onRuleDocKindChange: (value: string) => void;
  ruleStatement: string;
  onRuleStatementChange: (value: string) => void;
  onCreateHumanRule: (e: React.FormEvent) => Promise<void> | void;
  humanRules: LoomRuleItem[];
  aiRules: LoomRuleItem[];
  onToggleRule: (ruleId: string, enabled: boolean) => void;
  onPromoteAiRule: (rule: LoomRuleItem) => void;
  onSuppressRule: (ruleId: string) => void;
  workspaces: LoomWorkspaceFolderItem[];
  savedSources: LoomExternalSourceConfig[];
  pluginCandidates: LoomSourcePluginCandidate[];
  onSaveSource: (input: Omit<LoomExternalSourceConfig, "projectId" | "updatedAt">) => Promise<void>;
  onPickProject: () => void;
  onOpenPlugins?: () => void;
  feedbackLedger: LoomFeedbackEntry[];
  formatDate: (iso: string | null | undefined) => string;
}

export function LoomConfigModal({
  open,
  onOpenChange,
  initialSection = "identity",
  inboxDate,
  activeWorkspaceId,
  refreshSignal = 0,
  busy,
  ownerName,
  onOwnerNameChange,
  ownerPrincipal,
  onOwnerPrincipalChange,
  ownerAliases,
  onOwnerAliasesChange,
  selfRole,
  onSelfRoleChange,
  selfGoal,
  onSelfGoalChange,
  selfBias,
  onSelfBiasChange,
  onSaveSelf,
  ruleStrength,
  onRuleStrengthChange,
  ruleAudience,
  onRuleAudienceChange,
  ruleChannel,
  onRuleChannelChange,
  ruleDocKind,
  onRuleDocKindChange,
  ruleStatement,
  onRuleStatementChange,
  onCreateHumanRule,
  humanRules,
  aiRules,
  onToggleRule,
  onPromoteAiRule,
  onSuppressRule,
  workspaces,
  savedSources,
  pluginCandidates,
  onSaveSource,
  onPickProject,
  onOpenPlugins,
  feedbackLedger,
  formatDate,
}: LoomConfigModalProps) {
  const [section, setSection] = useState<LoomConfigSectionId>(initialSection);
  const [editingIdentity, setEditingIdentity] = useState(false);
  const [showRuleScope, setShowRuleScope] = useState(false);
  const optionsRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (open) setSection(initialSection);
  }, [open, initialSection]);

  useLayoutEffect(() => {
    optionsRef.current?.scrollTo({ top: 0 });
  }, [section]);

  const hasIdentity = Boolean(ownerName.trim() || ownerPrincipal.trim() || selfRole.trim() || selfGoal.trim());
  const aliasesList = ownerAliases
    .split(/[,，、\n]/)
    .map((s) => s.trim())
    .filter(Boolean);

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="vl-settings-mask" />
        <Dialog.Content
          ref={panelRef}
          tabIndex={-1}
          className="vl-settings-panel"
          aria-describedby={undefined}
          onOpenAutoFocus={(e) => {
            if (panelRef.current) {
              e.preventDefault();
              panelRef.current.focus({ preventScroll: true });
            }
          }}
        >
          <Dialog.Title className="vl-settings-nav-title">脉络配置</Dialog.Title>

          <div className="vl-settings-header">
            <Dialog.Close asChild>
              <button type="button" className="vl-settings-close" aria-label="关闭脉络配置" title="关闭 (Esc)">
                <X size={16} />
              </button>
            </Dialog.Close>
          </div>

          <nav className="vl-settings-nav" aria-label="脉络配置导航">
            <div className="vl-settings-nav-list">
              {NAV_ITEMS.map(({ id, label, Icon }) => {
                const active = section === id;
                return (
                  <button
                    key={id}
                    type="button"
                    className={`vl-settings-nav-cell ${active ? "active" : ""}`}
                    aria-current={active ? "page" : undefined}
                    onClick={() => setSection(id)}
                  >
                    <span className="vl-settings-nav-icon">
                      <Icon size={16} />
                    </span>
                    <span className="vl-settings-nav-label">{label}</span>
                  </button>
                );
              })}
            </div>
            {onOpenPlugins && (
              <button
                type="button"
                className="vl-settings-nav-cell vl-settings-nav-shortcut"
                onClick={async () => {
                  if ((await onOpenChange(false)) !== false) onOpenPlugins();
                }}
              >
                <span className="vl-settings-nav-icon">
                  <Blocks size={16} />
                </span>
                <span className="vl-settings-nav-label">插件与连接器</span>
              </button>
            )}
          </nav>

          <div ref={optionsRef} className="vl-settings-options">
            {section === "identity" && (
              <div className="vl-settings-stack">
                <header className="vl-settings-page-head">
                  <h2>身份与规则</h2>
                </header>

                {/* Compact Self Identity Card */}
                <section className="vl-settings-section">
                  <header>
                    <h3>个人身份定位</h3>
                  </header>
                  <div className="vl-settings-list">
                    <div className="vl-settings-row">
                      <div className="vl-loom-src-info">
                        {hasIdentity ? (
                          <>
                            <div className="vl-setting-label">
                              <span>{ownerName.trim() || "未填写称呼"}</span>
                              {selfRole.trim() && <span className="lv2-badge">{selfRole.trim()}</span>}
                              {ownerPrincipal.trim() && (
                                <span style={{ fontSize: 12, color: "var(--vl-muted)", fontWeight: 400 }}>
                                  {ownerPrincipal.trim()}
                                </span>
                              )}
                            </div>
                            <p>
                              {[
                                selfGoal.trim() ? `核心目标：${selfGoal.trim()}` : "",
                                selfBias.trim() ? `沟通口径：${selfBias.trim()}` : "",
                                aliasesList.length > 0 ? `别名：${aliasesList.join(" / ")}` : "",
                              ]
                                .filter(Boolean)
                                .join(" · ") || "点击右侧补充阶段目标、沟通口径与常见群昵称。"}
                            </p>
                          </>
                        ) : (
                          <>
                            <div className="vl-setting-label">尚未设定个人身份</div>
                            <p>用于准确区分你的本人发言与拍板立场，并按你的目标与口径起草内容。</p>
                          </>
                        )}
                      </div>
                      <button
                        type="button"
                        className="lv2-btn sm"
                        onClick={() => setEditingIdentity((v) => !v)}
                      >
                        <Pencil size={12} />
                        <span>{editingIdentity ? "收起" : hasIdentity ? "编辑" : "设定身份"}</span>
                      </button>
                    </div>

                    {editingIdentity && (
                      <form
                        className="vl-loom-inline-form"
                        onSubmit={async (e) => {
                          if ((await onSaveSelf(e)) !== false) setEditingIdentity(false);
                        }}
                      >
                        <div className="lv2-form-grid">
                          <label className="lv2-field">
                            <span>你的称呼</span>
                            <input
                              className="lv2-input"
                              placeholder="例如：张明"
                              value={ownerName}
                              onChange={(e) => onOwnerNameChange(e.target.value)}
                            />
                          </label>
                          <label className="lv2-field">
                            <span>身份标识（账号/邮箱）</span>
                            <input
                              className="lv2-input"
                              placeholder="例如：zhangming@company.com"
                              value={ownerPrincipal}
                              onChange={(e) => onOwnerPrincipalChange(e.target.value)}
                            />
                          </label>
                          <label className="lv2-field">
                            <span>角色定位</span>
                            <input
                              className="lv2-input"
                              placeholder="例如：产品负责人 / 独立开发者"
                              value={selfRole}
                              onChange={(e) => onSelfRoleChange(e.target.value)}
                            />
                          </label>
                          <label className="lv2-field">
                            <span>常见别名或昵称（逗号分隔）</span>
                            <input
                              className="lv2-input"
                              placeholder="例如：明哥, Ming"
                              value={ownerAliases}
                              onChange={(e) => onOwnerAliasesChange(e.target.value)}
                            />
                          </label>
                          <label className="lv2-field full">
                            <span>阶段核心目标</span>
                            <input
                              className="lv2-input"
                              placeholder="例如：稳住 Q4 客户交付节点与关键体验"
                              value={selfGoal}
                              onChange={(e) => onSelfGoalChange(e.target.value)}
                            />
                          </label>
                          <label className="lv2-field full">
                            <span>决策偏好与沟通口径</span>
                            <input
                              className="lv2-input"
                              placeholder="例如：对外严谨克制，对高层先结论后数据"
                              value={selfBias}
                              onChange={(e) => onSelfBiasChange(e.target.value)}
                            />
                          </label>
                        </div>
                        <div className="lv2-action-group" style={{ justifyContent: "space-between", width: "100%", alignItems: "center" }}>
                          <span style={{ fontSize: 12, color: "var(--vl-muted)" }}>
                            {!ownerName.trim() || !ownerPrincipal.trim()
                              ? "填写称呼与身份标识后自动保存"
                              : "修改后自动保存"}
                          </span>
                          <button type="submit" className="lv2-btn sm" disabled={busy}>
                            完成
                          </button>
                        </div>
                      </form>
                    )}
                  </div>
                </section>

                {/* One-line Quick Rule Entry + Immutable Human Rules */}
                <section className="vl-settings-section">
                  <header>
                    <h3>亲定规则（AI 永远不可改写 · {humanRules.length}）</h3>
                  </header>
                  <div className="vl-settings-list">
                    <form
                      className="vl-loom-quick-rule"
                      onSubmit={(e) => {
                        void onCreateHumanRule(e);
                      }}
                    >
                      <div className="vl-loom-quick-rule-bar">
                        <input
                          className="lv2-input"
                          placeholder="输入一条不可逾越的沟通或决策铁则，回车直接添加…"
                          value={ruleStatement}
                          onChange={(e) => onRuleStatementChange(e.target.value)}
                        />
                        <button
                          type="button"
                          className="lv2-btn sm"
                          onClick={() => setShowRuleScope((v) => !v)}
                        >
                          <span>范围</span>
                          {showRuleScope ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
                        </button>
                        <button
                          type="submit"
                          className="lv2-btn sm primary"
                          disabled={busy || !ruleStatement.trim()}
                        >
                          <Plus size={13} />
                          添加
                        </button>
                      </div>
                      {showRuleScope && (
                        <div className="lv2-form-grid" style={{ marginTop: 8 }}>
                          <label className="lv2-field">
                            <span>约束强度</span>
                            <select
                              className="lv2-input"
                              value={ruleStrength}
                              onChange={(e) => onRuleStrengthChange(e.target.value as LoomRuleStrength)}
                            >
                              <option value="hard">硬红线（必须严格遵守）</option>
                              <option value="soft">软偏好（优先参考）</option>
                            </select>
                          </label>
                          <label className="lv2-field">
                            <span>适用对象</span>
                            <input
                              className="lv2-input"
                              placeholder="all / 客户 / 团队"
                              value={ruleAudience}
                              onChange={(e) => onRuleAudienceChange(e.target.value)}
                            />
                          </label>
                          <label className="lv2-field">
                            <span>适用渠道</span>
                            <input
                              className="lv2-input"
                              placeholder="all / 邮件 / 群聊 / 文档"
                              value={ruleChannel}
                              onChange={(e) => onRuleChannelChange(e.target.value)}
                            />
                          </label>
                          <label className="lv2-field">
                            <span>事项类型</span>
                            <input
                              className="lv2-input"
                              placeholder="all / 汇报 / 决策"
                              value={ruleDocKind}
                              onChange={(e) => onRuleDocKindChange(e.target.value)}
                            />
                          </label>
                        </div>
                      )}
                    </form>

                    {humanRules.length === 0 ? (
                      <div className="vl-settings-row">
                        <div className="vl-loom-src-info">
                          <p style={{ margin: 0 }}>暂无亲定规则。上方输入一句话即可锁定长期口径或红线。</p>
                        </div>
                      </div>
                    ) : (
                      humanRules.map((rule) => (
                        <div key={rule.ruleId} className={`vl-settings-row${rule.enabled ? "" : " is-muted"}`}>
                          <div className="vl-loom-src-info">
                            <div className="vl-setting-label" style={{ fontWeight: 500 }}>
                              {rule.statement}
                            </div>
                            <p>
                              <Lock size={10} style={{ verticalAlign: "middle", marginRight: 4 }} />
                              {rule.strength === "hard" ? "硬红线" : "软偏好"} · 对象：{formatScope(rule.audience)} · 渠道：
                              {formatScope(rule.channel)}
                            </p>
                          </div>
                          <Switch.Root
                            className="vl-switch"
                            checked={rule.enabled}
                            disabled={busy}
                            aria-label="切换亲定规则状态"
                            onCheckedChange={(checked) => onToggleRule(rule.ruleId, checked)}
                          >
                            <Switch.Thumb className="vl-switch-thumb" />
                          </Switch.Root>
                        </div>
                      ))
                    )}
                  </div>
                </section>

                {/* AI Learned Preferences */}
                <section className="vl-settings-section">
                  <header>
                    <h3>AI 从审阅中归纳的偏好（{aiRules.length}）</h3>
                  </header>
                  <div className="vl-settings-list">
                    {aiRules.length === 0 ? (
                      <div className="vl-settings-row">
                        <div className="vl-loom-src-info">
                          <p style={{ margin: 0 }}>暂无归纳偏好。当你在「待办」中累积同场景审阅样本后会自动提炼供你把关。</p>
                        </div>
                      </div>
                    ) : (
                      aiRules.map((rule) => (
                        <div key={rule.ruleId} className={`vl-settings-row${rule.enabled ? "" : " is-muted"}`}>
                          <div className="vl-loom-src-info">
                            <div className="vl-setting-label" style={{ fontWeight: 500 }}>
                              {rule.statement}
                            </div>
                            <p>
                              {rule.observationCount} 次样本 · 对象：{formatScope(rule.audience)} · 渠道：
                              {formatScope(rule.channel)}
                            </p>
                          </div>
                          <div className="vl-loom-src-controls">
                            <button
                              type="button"
                              className="lv2-btn sm"
                              disabled={busy}
                              onClick={() => onPromoteAiRule(rule)}
                            >
                              升格亲定
                            </button>
                            <button
                              type="button"
                              className="lv2-btn sm danger"
                              disabled={busy}
                              onClick={() => onSuppressRule(rule.ruleId)}
                            >
                              屏蔽
                            </button>
                            <Switch.Root
                              className="vl-switch"
                              checked={rule.enabled}
                              disabled={busy}
                              aria-label="切换 AI 归纳偏好状态"
                              onCheckedChange={(checked) => onToggleRule(rule.ruleId, checked)}
                            >
                              <Switch.Thumb className="vl-switch-thumb" />
                            </Switch.Root>
                          </div>
                        </div>
                      ))
                    )}
                  </div>
                </section>
              </div>
            )}

            {section === "sources" && (
              <LoomConfigSourcesSection
                busy={busy}
                workspaces={workspaces}
                savedSources={savedSources}
                pluginCandidates={pluginCandidates}
                onSaveSource={onSaveSource}
                onPickProject={onPickProject}
                onOpenPlugins={
                  onOpenPlugins
                    ? async () => {
                        if ((await onOpenChange(false)) !== false) onOpenPlugins();
                      }
                    : undefined
                }
              />
            )}

            {section === "records" && (
              <div className="vl-settings-stack">
                <header className="vl-settings-page-head">
                  <h2>收集与记录</h2>
                </header>

                <QuickInboxHistoryCard
                  requestedDate={inboxDate}
                  projectId={activeWorkspaceId ?? GLOBAL_LOOM_ID}
                  refreshSignal={refreshSignal}
                />

                <section className="vl-settings-section">
                  <header>
                    <h3>近期审阅学习台账（{feedbackLedger.length}）</h3>
                  </header>
                  <div className="vl-settings-list">
                    {feedbackLedger.length === 0 ? (
                      <div className="vl-settings-row">
                        <div className="vl-loom-src-info">
                          <p style={{ margin: 0 }}>暂无审阅记录。你在「待办」中的拍板、改稿授权、忽略与纠偏会自动记录在此。</p>
                        </div>
                      </div>
                    ) : (
                      <div style={{ padding: "8px 12px" }}>
                        <table className="lv2-mini-table">
                          <thead>
                            <tr>
                              <th>时间</th>
                              <th>类型</th>
                              <th>反馈摘要</th>
                            </tr>
                          </thead>
                          <tbody>
                            {feedbackLedger.map((entry) => (
                              <tr key={entry.feedbackId}>
                                <td style={{ whiteSpace: "nowrap", color: "var(--vl-muted)" }}>
                                  {formatDate(entry.createdAt)}
                                </td>
                                <td style={{ whiteSpace: "nowrap" }}>
                                  <span className="lv2-badge">{FEEDBACK_KIND_LABEL[entry.kind] ?? entry.kind}</span>
                                </td>
                                <td>{entry.summary}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                </section>
              </div>
            )}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
