import React, { useLayoutEffect, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import * as Switch from "@radix-ui/react-switch";
import {
  ArrowUpRight,
  ChevronDown,
  ChevronUp,
  Lock,
  Plus,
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
  decision: "确认决策",
  dismiss: "忽略事项",
  rejection: "纠正判断",
  human_edit: "文档修订",
};

function feedbackDotClass(kind: string): string {
  switch (kind) {
    case "zero_edit_accept":
      return "is-green";
    case "decision":
    case "human_edit":
      return "is-blue";
    case "draft_diff":
    case "plan_diff":
    case "rejection":
      return "is-amber";
    default:
      return "is-muted";
  }
}

function formatScope(value: string): string {
  const clean = value.trim();
  if (!clean || clean.toLowerCase() === "all") return "全部";
  return clean;
}

const TAB_ITEMS: ReadonlyArray<{ id: LoomConfigSectionId; label: string }> = [
  { id: "identity", label: "身份与规则" },
  { id: "sources", label: "信息来源" },
  { id: "records", label: "收集与记录" },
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

  const trimmedName = ownerName.trim();
  const trimmedRole = selfRole.trim();
  const trimmedPrincipal = ownerPrincipal.trim();
  const trimmedGoal = selfGoal.trim();
  const trimmedBias = selfBias.trim();
  const hasIdentity = Boolean(trimmedName || trimmedPrincipal || trimmedRole || trimmedGoal);
  const avatarChar = trimmedName ? Array.from(trimmedName)[0] : null;
  const identityMetaParts = [trimmedRole, trimmedPrincipal].filter(Boolean);
  const aliasesList = ownerAliases
    .split(/[,，、\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
  const enabledHumanRuleCount = humanRules.filter((r) => r.enabled).length;

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="vl-settings-mask" />
        <Dialog.Content
          ref={panelRef}
          tabIndex={-1}
          className="vl-loom-cfg-panel"
          aria-describedby={undefined}
          onOpenAutoFocus={(e) => {
            if (panelRef.current) {
              e.preventDefault();
              panelRef.current.focus({ preventScroll: true });
            }
          }}
        >
          <div className="vl-loom-cfg-top">
            <Dialog.Title className="vl-loom-cfg-title">脉络配置</Dialog.Title>

            <div className="vl-loom-cfg-tabs" role="tablist" aria-label="脉络配置分组">
              {TAB_ITEMS.map(({ id, label }) => {
                const active = section === id;
                return (
                  <button
                    key={id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    className={`vl-loom-cfg-tab${active ? " active" : ""}`}
                    onClick={() => setSection(id)}
                  >
                    {label}
                  </button>
                );
              })}
            </div>

            <div className="vl-loom-cfg-right">
              {onOpenPlugins && (
                <>
                  <button
                    type="button"
                    className="vl-modal-text-btn"
                    onClick={async () => {
                      if ((await onOpenChange(false)) !== false) onOpenPlugins();
                    }}
                  >
                    <span>插件中心</span>
                    <ArrowUpRight size={12} />
                  </button>
                  <span className="cmdk-head-sep" aria-hidden="true" />
                </>
              )}
              <Dialog.Close asChild>
                <button type="button" className="vl-settings-close" aria-label="关闭脉络配置" title="关闭 (Esc)">
                  <X size={16} />
                </button>
              </Dialog.Close>
            </div>
          </div>

          <div ref={optionsRef} className="vl-loom-cfg-scroll">
            {section === "identity" && (
              <>
                {/* Flat Identity Profile Surface */}
                <section className="vl-settings-section">
                  <header>
                    <h3>个人信息</h3>
                  </header>
                  <div className="vl-settings-list">
                    <div className="vl-id-header">
                      <div className="vl-id-person">
                        <div className="vl-id-avatar" aria-hidden="true">
                          {avatarChar ?? <UserCheck size={16} />}
                        </div>
                        <div className="vl-loom-src-info">
                          <div className="vl-id-name">
                            {hasIdentity ? trimmedName || "未填写称呼" : "尚未填写个人信息"}
                          </div>
                          <div className="vl-id-meta">
                            {hasIdentity ? (
                              identityMetaParts.length > 0 ? (
                                identityMetaParts.map((part, idx) => (
                                  <React.Fragment key={`${part}-${idx}`}>
                                    {idx > 0 && <span className="vl-middot">·</span>}
                                    <span>{part}</span>
                                  </React.Fragment>
                                ))
                              ) : (
                                "点击右侧补充角色、阶段目标与沟通风格"
                              )
                            ) : (
                              "帮助 AI 识别你的身份与常用表达风格，让整理与草稿更贴合你的习惯。"
                            )}
                          </div>
                        </div>
                      </div>

                      <button
                        type="button"
                        className="vl-modal-pill-btn"
                        onClick={() => setEditingIdentity((v) => !v)}
                      >
                        {editingIdentity ? "收起" : hasIdentity ? "编辑" : "填写信息"}
                      </button>
                    </div>

                    {hasIdentity && !editingIdentity && (
                      <>
                        {trimmedGoal && (
                          <div className="vl-id-kv-row">
                            <span className="vl-id-k">核心目标</span>
                            <span className="vl-id-v">{trimmedGoal}</span>
                          </div>
                        )}
                        {trimmedBias && (
                          <div className="vl-id-kv-row">
                            <span className="vl-id-k">沟通风格</span>
                            <span className="vl-id-v">{trimmedBias}</span>
                          </div>
                        )}
                        {aliasesList.length > 0 && (
                          <div className="vl-id-kv-row">
                            <span className="vl-id-k">常用别名</span>
                            <span className="vl-id-v">
                              {aliasesList.map((alias, idx) => (
                                <React.Fragment key={`${alias}-${idx}`}>
                                  {idx > 0 && <span className="vl-middot">·</span>}
                                  <span>{alias}</span>
                                </React.Fragment>
                              ))}
                            </span>
                          </div>
                        )}
                      </>
                    )}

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
                            <span>账号或邮箱</span>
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
                            <span>常用别名或昵称（逗号分隔）</span>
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
                            <span>决策偏好与沟通风格</span>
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
                            {!trimmedName || !trimmedPrincipal
                              ? "填写称呼与账号后自动保存"
                              : "修改后自动保存"}
                          </span>
                          <button type="submit" className="vl-modal-pill-btn is-primary" disabled={busy}>
                            完成
                          </button>
                        </div>
                      </form>
                    )}
                  </div>
                </section>

                {/* Concentric Rule Entry + Immutable User Rules */}
                <section className="vl-settings-section">
                  <header>
                    <h3>个人规则 · AI 不可改写</h3>
                    <span className="vl-loom-section-meta">{enabledHumanRuleCount} 条生效</span>
                  </header>

                  <form
                    className="vl-loom-rule-form"
                    onSubmit={(e) => {
                      void onCreateHumanRule(e);
                    }}
                  >
                    <div className="vl-loom-rule-bar">
                      <input
                        className="vl-loom-rule-input"
                        placeholder="输入一条希望 AI 始终遵守的沟通或做事规则，回车添加…"
                        value={ruleStatement}
                        onChange={(e) => onRuleStatementChange(e.target.value)}
                      />
                      <select
                        className="vl-loom-rule-select"
                        aria-label="规则约束强度"
                        value={ruleStrength}
                        onChange={(e) => onRuleStrengthChange(e.target.value as LoomRuleStrength)}
                      >
                        <option value="hard">必须遵守</option>
                        <option value="soft">优先参考</option>
                      </select>
                      <span className="cmdk-head-sep" aria-hidden="true" />
                      <button
                        type="button"
                        className="vl-modal-text-btn"
                        onClick={() => setShowRuleScope((v) => !v)}
                      >
                        <span>适用范围</span>
                        {showRuleScope ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
                      </button>
                      <button
                        type="submit"
                        className="vl-modal-pill-btn is-primary is-concentric"
                        disabled={busy || !ruleStatement.trim()}
                      >
                        <Plus size={13} />
                        <span>添加</span>
                      </button>
                    </div>

                    {showRuleScope && (
                      <div className="vl-loom-rule-scope-drawer">
                        <div className="lv2-form-grid">
                          <label className="lv2-field">
                            <span>适用对象</span>
                            <input
                              className="lv2-input"
                              placeholder="全部 / 客户 / 团队"
                              value={ruleAudience}
                              onChange={(e) => onRuleAudienceChange(e.target.value)}
                            />
                          </label>
                          <label className="lv2-field">
                            <span>适用渠道</span>
                            <input
                              className="lv2-input"
                              placeholder="全部 / 邮件 / 群聊 / 文档"
                              value={ruleChannel}
                              onChange={(e) => onRuleChannelChange(e.target.value)}
                            />
                          </label>
                          <label className="lv2-field full">
                            <span>事项类型</span>
                            <input
                              className="lv2-input"
                              placeholder="全部 / 汇报 / 决策"
                              value={ruleDocKind}
                              onChange={(e) => onRuleDocKindChange(e.target.value)}
                            />
                          </label>
                        </div>
                      </div>
                    )}
                  </form>

                  <div className="vl-settings-list">
                    {humanRules.length === 0 ? (
                      <div className="vl-settings-row-empty">
                        暂无个人规则。在上方输入一句话，AI 整理脉络与起草内容时都会严格遵循。
                      </div>
                    ) : (
                      humanRules.map((rule) => (
                        <div key={rule.ruleId} className={`vl-settings-row${rule.enabled ? "" : " is-muted"}`}>
                          <div className="vl-loom-rule-row-left">
                            <Lock size={14} className="vl-loom-rule-lock" />
                            <div className="vl-loom-src-info">
                              <div className="vl-setting-label">{rule.statement}</div>
                              <p className="vl-loom-rule-meta">
                                <span
                                  className={`vl-dot ${rule.strength === "hard" ? "is-amber" : "is-muted"}`}
                                  aria-hidden="true"
                                />
                                <span>{rule.strength === "hard" ? "必须遵守" : "优先参考"}</span>
                                <span className="vl-middot">·</span>
                                <span>对象：{formatScope(rule.audience)}</span>
                                <span className="vl-middot">·</span>
                                <span>渠道：{formatScope(rule.channel)}</span>
                                {formatScope(rule.docKind) !== "全部" && (
                                  <>
                                    <span className="vl-middot">·</span>
                                    <span>类型：{formatScope(rule.docKind)}</span>
                                  </>
                                )}
                              </p>
                            </div>
                          </div>
                          <Switch.Root
                            className="vl-switch"
                            checked={rule.enabled}
                            disabled={busy}
                            aria-label="切换个人规则状态"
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
                    <h3>AI 总结的习惯偏好</h3>
                    <span className="vl-loom-section-meta">{aiRules.length} 条候选</span>
                  </header>
                  <div className="vl-settings-list">
                    {aiRules.length === 0 ? (
                      <div className="vl-settings-row-empty">
                        暂无总结出的偏好。你在「待办」中采纳、修改或忽略建议后，AI 会逐步总结你的习惯供你确认。
                      </div>
                    ) : (
                      aiRules.map((rule) => (
                        <div key={rule.ruleId} className={`vl-settings-row${rule.enabled ? "" : " is-muted"}`}>
                          <div className="vl-loom-src-info">
                            <div className="vl-setting-label">{rule.statement}</div>
                            <p>
                              基于 {rule.observationCount} 次互动总结 · 对象：{formatScope(rule.audience)} · 渠道：
                              {formatScope(rule.channel)}
                            </p>
                          </div>
                          <div className="vl-loom-src-controls">
                            <button
                              type="button"
                              className="vl-modal-pill-btn"
                              disabled={busy}
                              onClick={() => onPromoteAiRule(rule)}
                            >
                              设为固定规则
                            </button>
                            <button
                              type="button"
                              className="vl-modal-text-btn is-danger"
                              disabled={busy}
                              onClick={() => onSuppressRule(rule.ruleId)}
                            >
                              屏蔽
                            </button>
                            <Switch.Root
                              className="vl-switch"
                              checked={rule.enabled}
                              disabled={busy}
                              aria-label="切换习惯偏好状态"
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
              </>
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
              <>
                <QuickInboxHistoryCard
                  requestedDate={inboxDate}
                  projectId={activeWorkspaceId ?? GLOBAL_LOOM_ID}
                  refreshSignal={refreshSignal}
                />

                <section className="vl-settings-section">
                  <header>
                    <h3>近期反馈记录</h3>
                    <span className="vl-loom-section-meta">共 {feedbackLedger.length} 条</span>
                  </header>
                  <div className="vl-settings-list">
                    {feedbackLedger.length === 0 ? (
                      <div className="vl-settings-row-empty">
                        暂无反馈记录。你在「待办」中的确认、改稿、忽略与纠正都会记录在这里。
                      </div>
                    ) : (
                      feedbackLedger.map((entry) => (
                        <div key={entry.feedbackId} className="vl-ledger-row">
                          <span className="vl-ledger-time">{formatDate(entry.createdAt)}</span>
                          <span className="vl-ledger-kind">
                            <span className={`vl-dot ${feedbackDotClass(entry.kind)}`} aria-hidden="true" />
                            <span>{FEEDBACK_KIND_LABEL[entry.kind] ?? entry.kind}</span>
                          </span>
                          <span className="vl-ledger-sum">{entry.summary}</span>
                        </div>
                      ))
                    )}
                  </div>
                </section>
              </>
            )}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
