import React from "react";
import { Lock, Plus, Save, ShieldCheck, UserCheck } from "lucide-react";
import type {
  LoomExternalSourceConfig,
  LoomRuleStrength,
  VeloomApi,
} from "../../../shared/src/Types.js";
import { OfficeConnectorsPanel } from "./OfficeConnectorsPanel.js";
import { QuickInboxHistoryCard } from "./QuickInboxHistoryCard.js";

type LoomWorkspaceData = Awaited<ReturnType<VeloomApi["loom2"]["getWorkspaceState"]>>;
type LoomRuleItem = LoomWorkspaceData["rules"][number];
type LoomFeedbackEntry = LoomWorkspaceData["feedbackLedger"][number];

export interface LoomExternalSourceCandidate {
  sourceId: string;
  pluginId: string;
  displayName: string;
  sourceType: "mcp" | "cli";
  saved: LoomExternalSourceConfig | null;
}

const FEEDBACK_KIND_LABEL: Record<string, string> = {
  draft_diff: "改稿调整",
  plan_diff: "方案微调",
  zero_edit_accept: "直接采纳",
  decision: "拍板决定",
  dismiss: "忽略事项",
  rejection: "推演纠偏",
  human_edit: "文档修订",
};

function formatRuleScope(value: string): string {
  const clean = value.trim();
  if (!clean || clean.toLowerCase() === "all") return "全部";
  return clean;
}

export interface LoomWorkbenchV2SituationPanelProps {
  projectId: string;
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
  onSaveSelf: (e: React.FormEvent) => void;
  showAddRule: boolean;
  onShowAddRuleChange: (open: boolean) => void;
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
  onCreateHumanRule: (e: React.FormEvent) => void;
  humanRules: LoomRuleItem[];
  aiRules: LoomRuleItem[];
  onToggleRule: (ruleId: string, enabled: boolean) => void;
  onPromoteAiRule: (rule: LoomRuleItem) => void;
  onSuppressRule: (ruleId: string) => void;
  externalSourceCandidates: LoomExternalSourceCandidate[];
  sourceDrafts: Record<string, { enabled: boolean; scopeInstruction: string }>;
  onSourceDraftChange: (sourceId: string, next: { enabled: boolean; scopeInstruction: string }) => void;
  onSaveExternalSource: (candidate: LoomExternalSourceCandidate) => void;
  feedbackLedger: LoomFeedbackEntry[];
  formatDate: (iso: string | null | undefined) => string;
}

export function LoomWorkbenchV2SituationPanel({
  projectId,
  refreshSignal,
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
  showAddRule,
  onShowAddRuleChange,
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
  externalSourceCandidates,
  sourceDrafts,
  onSourceDraftChange,
  onSaveExternalSource,
  feedbackLedger,
  formatDate,
}: LoomWorkbenchV2SituationPanelProps) {
  return (
    <div className="lv2-scroll-body">
      <div className="lv2-center-column">
        {/* Singleton Self Anchor */}
        <form className="lv2-card" onSubmit={onSaveSelf}>
          <div className="lv2-card-title">
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <UserCheck size={15} />
              本空间自我定位与目标
            </span>
            <button type="submit" className="lv2-btn sm primary" disabled={busy}>
              <Save size={13} />
              保存定位
            </button>
          </div>
          <p style={{ margin: 0, fontSize: 12.5, color: "var(--vl-muted)", lineHeight: 1.5 }}>
            用于帮助 AI 准确区分「哪些发言与拍板来自你本人」，并据此站在你的岗位目标与决策倾向上起草内容。
          </p>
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
              <span>本空间身份标识（账号/工号/邮箱）</span>
              <input
                className="lv2-input"
                placeholder="例如：zhangming@company.com"
                value={ownerPrincipal}
                onChange={(e) => onOwnerPrincipalChange(e.target.value)}
              />
            </label>
            <label className="lv2-field full">
              <span>常见别名或群昵称（逗号分隔）</span>
              <input
                className="lv2-input"
                placeholder="例如：明哥, Ming, ZM"
                value={ownerAliases}
                onChange={(e) => onOwnerAliasesChange(e.target.value)}
              />
            </label>
            <label className="lv2-field">
              <span>在本空间的角色</span>
              <input
                className="lv2-input"
                placeholder="例如：产品负责人 / 技术架构师"
                value={selfRole}
                onChange={(e) => onSelfRoleChange(e.target.value)}
              />
            </label>
            <label className="lv2-field">
              <span>阶段核心目标</span>
              <input
                className="lv2-input"
                placeholder="例如：守住 Q3 交付节点与关键客户体验"
                value={selfGoal}
                onChange={(e) => onSelfGoalChange(e.target.value)}
              />
            </label>
            <label className="lv2-field full">
              <span>决策偏好与沟通口径</span>
              <input
                className="lv2-input"
                placeholder="例如：对高层先给结论再给数据；对跨团队风险提前暴露不粉饰"
                value={selfBias}
                onChange={(e) => onSelfBiasChange(e.target.value)}
              />
            </label>
          </div>
        </form>

        {/* Rules: Human Authored (Immutable) vs AI Learned */}
        <section className="lv2-card">
          <div className="lv2-card-title">
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <ShieldCheck size={15} />
              规则与经验（仅「亲定规则」永远不可被 AI 改写）
            </span>
            <button
              type="button"
              className="lv2-btn sm"
              onClick={() => onShowAddRuleChange(!showAddRule)}
            >
              <Plus size={13} />
              添加亲定规则
            </button>
          </div>

          {showAddRule && (
            <form className="lv2-thought-block" style={{ gap: 10 }} onSubmit={onCreateHumanRule}>
              <div className="lv2-form-grid">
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
                    placeholder="all / 客户 / 研发团队 / 老板"
                    value={ruleAudience}
                    onChange={(e) => onRuleAudienceChange(e.target.value)}
                  />
                </label>
                <label className="lv2-field">
                  <span>适用渠道</span>
                  <input
                    className="lv2-input"
                    placeholder="all / 群聊 / 邮件 / 文档"
                    value={ruleChannel}
                    onChange={(e) => onRuleChannelChange(e.target.value)}
                  />
                </label>
                <label className="lv2-field">
                  <span>文稿或事项类型</span>
                  <input
                    className="lv2-input"
                    placeholder="all / 决策 / 汇报 / 通知"
                    value={ruleDocKind}
                    onChange={(e) => onRuleDocKindChange(e.target.value)}
                  />
                </label>
                <label className="lv2-field full">
                  <span>规则陈述</span>
                  <input
                    className="lv2-input"
                    placeholder="例如：发给外部客户的进度邮件中，严禁直接暴露内部尚未定稿的排期细节"
                    value={ruleStatement}
                    onChange={(e) => onRuleStatementChange(e.target.value)}
                  />
                </label>
              </div>
              <div className="lv2-action-group" style={{ justifyContent: "flex-end" }}>
                <button type="button" className="lv2-btn sm" onClick={() => onShowAddRuleChange(false)}>
                  取消
                </button>
                <button type="submit" className="lv2-btn sm primary" disabled={busy}>
                  保存亲定规则
                </button>
              </div>
            </form>
          )}

          {/* Human-authored rules */}
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <span style={{ fontSize: 12, fontWeight: 600, color: "var(--vl-ink-2)" }}>
              亲定规则（{humanRules.length}）
            </span>
            {humanRules.length === 0 ? (
              <span style={{ fontSize: 12.5, color: "var(--vl-muted)" }}>
                尚未设置亲定规则。点击右上角「添加亲定规则」即可锁定不可逾越的沟通或决策红线。
              </span>
            ) : (
              humanRules.map((rule) => (
                <div key={rule.ruleId} className={`lv2-rule-item${rule.enabled ? "" : " is-disabled"}`}>
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                    <div className="lv2-chip-row">
                      <span className="lv2-badge tone-warn">
                        <Lock size={10} />
                        亲定不可改
                      </span>
                      <span className="lv2-badge">{rule.strength === "hard" ? "硬红线" : "软偏好"}</span>
                      <span className="lv2-badge">对象：{formatRuleScope(rule.audience)}</span>
                      <span className="lv2-badge">渠道：{formatRuleScope(rule.channel)}</span>
                    </div>
                    <button
                      type="button"
                      className="lv2-btn sm"
                      disabled={busy}
                      onClick={() => onToggleRule(rule.ruleId, !rule.enabled)}
                    >
                      {rule.enabled ? "停用" : "启用"}
                    </button>
                  </div>
                  <div style={{ fontSize: 13, lineHeight: 1.55 }}>{rule.statement}</div>
                </div>
              ))
            )}
          </div>

          {/* AI-learned rules */}
          <div style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: 6 }}>
            <span style={{ fontSize: 12, fontWeight: 600, color: "var(--vl-ink-2)" }}>
              AI 从近期审阅中归纳的偏好（{aiRules.length}）
            </span>
            {aiRules.length === 0 ? (
              <span style={{ fontSize: 12.5, color: "var(--vl-muted)" }}>
                暂无 AI 归纳偏好（当同场景审阅样本累积达到阈值时会自动提炼供你把关）。
              </span>
            ) : (
              aiRules.map((rule) => (
                <div key={rule.ruleId} className={`lv2-rule-item${rule.enabled ? "" : " is-disabled"}`}>
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                    <div className="lv2-chip-row">
                      <span className="lv2-badge tone-blue">AI 归纳 · {rule.observationCount} 次样本</span>
                      <span className="lv2-badge">对象：{formatRuleScope(rule.audience)}</span>
                      <span className="lv2-badge">渠道：{formatRuleScope(rule.channel)}</span>
                    </div>
                    <div className="lv2-action-group">
                      <button
                        type="button"
                        className="lv2-btn sm"
                        disabled={busy}
                        onClick={() => onPromoteAiRule(rule)}
                      >
                        升格为亲定
                      </button>
                      <button
                        type="button"
                        className="lv2-btn sm"
                        disabled={busy}
                        onClick={() => onToggleRule(rule.ruleId, !rule.enabled)}
                      >
                        {rule.enabled ? "停用" : "启用"}
                      </button>
                      <button
                        type="button"
                        className="lv2-btn sm danger"
                        disabled={busy}
                        onClick={() => onSuppressRule(rule.ruleId)}
                      >
                        永不提示
                      </button>
                    </div>
                  </div>
                  <div style={{ fontSize: 13, lineHeight: 1.55 }}>{rule.statement}</div>
                </div>
              ))
            )}
          </div>
        </section>

        {/* Space Inbound Read-Only Sources (100% generic plugin/MCP driven) */}
        <section className="lv2-card">
          <div className="lv2-card-title">
            <span>本空间输入源（全自动内置 + 外部只读插件勾选）</span>
          </div>

          <div className="lv2-callout">
            <div className="lv2-callout-body">
              <strong>内置零配置输入源（已自动启用）</strong>
              <span>
                1. 本空间中开启「脉络引用」的对话窗口（会话静默或切换后自动沉淀对话记录，衍生文件留在本空间、仅提炼摘要入脉络）；
              </span>
              <span>
                2. 本空间本地文档与脑图（支持 Markdown、脑图、PDF、Word、Excel、PPT 以及 .vtt/.srt 字幕逐字稿文本增量提取）；
              </span>
              <span>
                3. 独立快速收集浮窗（⌥Space）：文字与截图按天留存在本机收集库、本地文件默认留在原地，后台静默按脉络规则沉淀，不污染项目目录。
              </span>
            </div>
          </div>

          {externalSourceCandidates.length === 0 ? (
            <p style={{ margin: 0, fontSize: 12.5, color: "var(--vl-muted)" }}>
              当前未启用其他外部插件或 MCP 服务。你可以在左侧「插件」市场安装并启用连接器后，回到此处单独勾选只读读取范围。
            </p>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {externalSourceCandidates.map((cand) => {
                const draft = sourceDrafts[cand.sourceId] ?? {
                  enabled: cand.saved?.enabled ?? false,
                  scopeInstruction: cand.saved?.scopeInstruction ?? "",
                };
                return (
                  <div key={cand.sourceId} className="lv2-rule-item">
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                      <label style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer", fontSize: 13 }}>
                        <input
                          type="checkbox"
                          checked={draft.enabled}
                          onChange={(e) =>
                            onSourceDraftChange(cand.sourceId, { ...draft, enabled: e.target.checked })
                          }
                        />
                        <strong>{cand.displayName}</strong>
                        <span className="lv2-badge">{cand.sourceType === "mcp" ? "MCP 只读" : "CLI 只读"}</span>
                      </label>
                      <button
                        type="button"
                        className="lv2-btn sm"
                        disabled={busy}
                        onClick={() => onSaveExternalSource(cand)}
                      >
                        保存配置
                      </button>
                    </div>
                    <input
                      className="lv2-input"
                      placeholder="用自然语言说明读取范围（仅只读），例如：只关注核心项目群的决议和待办更新"
                      value={draft.scopeInstruction}
                      onChange={(e) =>
                        onSourceDraftChange(cand.sourceId, { ...draft, scopeInstruction: e.target.value })
                      }
                    />
                  </div>
                );
              })}
            </div>
          )}
        </section>

        <OfficeConnectorsPanel />

        <QuickInboxHistoryCard projectId={projectId} refreshSignal={refreshSignal} />

        {/* Recent Few-Shot Feedback Ledger */}
        <details className="lv2-card">
          <summary style={{ cursor: "pointer", fontSize: 13.5, fontWeight: 600 }}>
            近期审阅反馈台账（最近 {feedbackLedger.length} 条）
          </summary>
          {feedbackLedger.length === 0 ? (
            <p style={{ margin: "8px 0 0", fontSize: 12.5, color: "var(--vl-muted)" }}>
              暂无审阅反馈记录。你在「待办」中的拍板、改稿授权、忽略与纠偏会自动记录在此。
            </p>
          ) : (
            <table className="lv2-mini-table" style={{ marginTop: 8 }}>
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
                    <td style={{ whiteSpace: "nowrap", color: "var(--vl-muted)" }}>{formatDate(entry.createdAt)}</td>
                    <td style={{ whiteSpace: "nowrap" }}>
                      <span className="lv2-badge">{FEEDBACK_KIND_LABEL[entry.kind] ?? entry.kind}</span>
                      {entry.factOnly && (
                        <span className="lv2-badge" style={{ marginLeft: 4 }}>
                          仅事实调整
                        </span>
                      )}
                    </td>
                    <td>{entry.summary}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </details>
      </div>
    </div>
  );
}
