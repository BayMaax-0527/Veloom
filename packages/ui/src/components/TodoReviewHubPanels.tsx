import React from "react";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Compass,
  EyeOff,
  FilePenLine,
  FolderOpen,
  ShieldAlert,
  Sparkles,
  Trash2,
  XCircle,
} from "lucide-react";
import type {
  LoomActionItem,
  LoomDispatchAuditRecord,
} from "../../../shared/src/Types.js";

export interface TodoNoticeState {
  text: string;
  docLink?: { docId: string; anchorId?: string };
  actionLinkId?: string;
  spaceFilePath?: string;
}

export function TodoNoProjectEmptyState({ onPickProject }: { onPickProject: () => void }) {
  return (
    <div className="lv2-page">
      <div className="lv2-empty-stage">
        <FolderOpen size={28} />
        <h3>请先打开一个项目空间</h3>
        <p>
          Veloom 的「待办」与「脉络」按空间严格隔离。打开本地项目后，AI 会在后台自动整理本空间的决策建议、预制草稿与人工待办。
        </p>
        <button type="button" className="lv2-btn primary" onClick={onPickProject}>
          打开项目文件夹
        </button>
      </div>
    </div>
  );
}

export function TodoNoActionEmptyState({
  runningCycle,
  cycleFeedback,
  onClearCycleFeedback,
  onRunFastCycle,
  onOpenLoomPanorama,
}: {
  runningCycle: boolean;
  cycleFeedback?: { tone: "info" | "error"; text: string } | null;
  onClearCycleFeedback?: () => void;
  onRunFastCycle: () => Promise<void>;
  onOpenLoomPanorama: () => void;
}) {
  return (
    <div className="lv2-page">
      <div className="vl-catalog-toolbar" role="toolbar" aria-label="待办工作台">
        <div className="vl-catalog-start">
          <div className="vl-capsule-pill vl-capsule-identity">
            <CheckCircle2 size={15} />
            <span className="vl-capsule-title">决策待办</span>
            <span className="vl-capsule-count">0 项待处理</span>
          </div>
        </div>
        <div className="vl-catalog-actions">
          <button type="button" className="vl-capsule-pill vl-capsule-neutral" onClick={onOpenLoomPanorama}>
            <Compass size={15} />
            <span>前往脉络</span>
          </button>
          <button
            type="button"
            className="vl-capsule-pill vl-capsule-primary"
            disabled={runningCycle}
            onClick={() => void onRunFastCycle()}
          >
            <Sparkles size={15} />
            <span>{runningCycle ? "正在检查更新…" : "立即检查更新"}</span>
          </button>
        </div>
      </div>
      {cycleFeedback && (
        <div style={{ padding: "12px 20px 0", flexShrink: 0 }}>
          <div className={cycleFeedback.tone === "error" ? "lv2-callout danger" : "lv2-toast"} role="status">
            <div className="lv2-callout-body">{cycleFeedback.text}</div>
            {onClearCycleFeedback && (
              <button type="button" className="lv2-btn sm subtle" onClick={onClearCycleFeedback}>
                知道了
              </button>
            )}
          </div>
        </div>
      )}
      <div className="lv2-empty-stage">
        <CheckCircle2 size={28} />
        <h3>当前空间没有待审阅事项</h3>
        <p>对话结束或定时整理后，需要你拍板、确认发送或跟进的事项会出现在这里。</p>
        <div className="lv2-action-group">
          <button
            type="button"
            className="lv2-btn primary"
            disabled={runningCycle}
            onClick={() => void onRunFastCycle()}
          >
            <Sparkles size={14} />
            {runningCycle ? "正在检查更新…" : "立即检查更新"}
          </button>
          <button type="button" className="lv2-btn" onClick={onOpenLoomPanorama}>
            <Compass size={14} />
            前往脉络
          </button>
        </div>
      </div>
    </div>
  );
}

interface TodoActionBriefAndAlertsProps {
  action: LoomActionItem;
  busy: boolean;
  cycleFeedback?: { tone: "info" | "error"; text: string } | null;
  onClearCycleFeedback?: () => void;
  notice: TodoNoticeState | null;
  onClearNotice: () => void;
  error: string | null;
  unknownAttempt: LoomDispatchAuditRecord | null;
  reconcileReceiptId: string;
  onChangeReconcileReceiptId: (value: string) => void;
  onReconcile: (resolvedStatus: "dispatched" | "failed") => void;
  onSelectAction?: (actionId: string) => void;
  onOpenLoomDoc: (docId: string, anchorId?: string | null) => void;
  onOpenSpaceFile?: (relOrAbsPath: string) => void;
}

export function TodoActionBriefAndAlerts({
  action,
  busy,
  cycleFeedback,
  onClearCycleFeedback,
  notice,
  onClearNotice,
  error,
  unknownAttempt,
  reconcileReceiptId,
  onChangeReconcileReceiptId,
  onReconcile,
  onSelectAction,
  onOpenLoomDoc,
  onOpenSpaceFile,
}: TodoActionBriefAndAlertsProps) {
  return (
    <>
      {cycleFeedback && (
        <div className={cycleFeedback.tone === "error" ? "lv2-callout danger" : "lv2-toast"} role="status">
          <div className="lv2-callout-body">{cycleFeedback.text}</div>
          {onClearCycleFeedback && (
            <button type="button" className="lv2-btn sm subtle" onClick={onClearCycleFeedback}>
              知道了
            </button>
          )}
        </div>
      )}

      {notice && (
        <div className="lv2-toast" role="status">
          <span>{notice.text}</span>
          <div className="lv2-action-group">
            {notice.spaceFilePath && onOpenSpaceFile && (
              <button
                type="button"
                className="lv2-btn sm accent"
                onClick={() => {
                  const target = notice.spaceFilePath!;
                  onClearNotice();
                  onOpenSpaceFile(target);
                }}
              >
                在空间打开预览
              </button>
            )}
            {notice.actionLinkId && onSelectAction && (
              <button
                type="button"
                className="lv2-btn sm accent"
                onClick={() => {
                  const targetId = notice.actionLinkId!;
                  onClearNotice();
                  onSelectAction(targetId);
                }}
              >
                去查看通知草稿
              </button>
            )}
            {notice.docLink && (
              <button
                type="button"
                className="lv2-btn sm accent"
                onClick={() => onOpenLoomDoc(notice.docLink!.docId, notice.docLink!.anchorId)}
              >
                打开相关脉络文档
              </button>
            )}
            <button type="button" className="lv2-btn sm subtle" onClick={onClearNotice}>
              知道了
            </button>
          </div>
        </div>
      )}

      {error && (
        <div className="lv2-callout danger" role="alert">
          <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: 2 }} />
          <div className="lv2-callout-body">{error}</div>
        </div>
      )}

      <header className="lv2-action-heading">
        <h2 className="lv2-page-h2">{action.title}</h2>
      </header>

      {/* Compact Flat Thought-Chain Brief (no nested cards; keeps primary action above the fold) */}
      <section className="lv2-brief" aria-label="推演脉络说明">
        <div className="lv2-brief-head">
          <span className="lv2-brief-title">起因与目的</span>
          <span className="lv2-brief-provenance">
            采纳 {action.compiledAnchorIds.length} 处文档段落 · {action.evidenceVersionIds.length} 条事实来源
          </span>
        </div>
        <p className="lv2-brief-line">
          {action.reasoningView.origin}
          {action.reasoningView.goal ? ` — ${action.reasoningView.goal}` : ""}
        </p>
        {action.reasoningView.considerations && (
          <p className="lv2-brief-sub">{action.reasoningView.considerations}</p>
        )}
        {(action.reasoningView.appliedRules.length > 0 || action.reasoningView.risks.length > 0) && (
          <div className="lv2-chip-row">
            {action.reasoningView.appliedRules.map((rule, i) => (
              <span key={`r-${i}`} className="lv2-badge tone-blue">
                遵循规则：{rule}
              </span>
            ))}
            {action.reasoningView.risks.map((risk, i) => (
              <span key={`k-${i}`} className="lv2-badge tone-warn">
                风险：{risk}
              </span>
            ))}
          </div>
        )}
        {action.reasoningView.simulationCheck && (
          <details className="lv2-brief-check">
            <summary>生成前自检</summary>
            <p>{action.reasoningView.simulationCheck}</p>
          </details>
        )}
      </section>

      {/* Stale Source Warning */}
      {action.staleNeedsRefresh && (
        <div className="lv2-callout warn">
          <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: 2 }} />
          <div className="lv2-callout-body">
            <strong>依据已变动，原授权摘要已失效</strong>
            <span>{action.staleReason || "关联的脉络文档或推演节点发生过修改，请重新复核内容后再确认或执行。"}</span>
          </div>
        </div>
      )}

      {/* Human-edit Soft Protection Conflict Transparency */}
      {action.reasoningView.humanEditConflictNotes && action.reasoningView.humanEditConflictNotes.length > 0 && (
        <div className="lv2-callout warn">
          <ShieldAlert size={16} style={{ flexShrink: 0, marginTop: 2 }} />
          <div className="lv2-callout-body">
            <strong>注意：本条推演与你之前的文档改写存在冲突</strong>
            {action.reasoningView.humanEditConflictNotes.map((note, idx) => (
              <span key={idx}>{note}</span>
            ))}
          </div>
        </div>
      )}

      {/* Unknown Dispatch Lock Reconciliation */}
      {action.status === "unknown" && (
        <div className="lv2-callout danger">
          <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: 2 }} />
          <div className="lv2-callout-body">
            <strong>执行结果待核验（已锁定，防止重复发送）</strong>
            <span>
              {unknownAttempt?.errorMessage ||
                "上次授权执行因网络中断或通道超时未能收到明确回执。请先到目标位置确认是否已经生效，再选择下方核验结果："}
            </span>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 6, alignItems: "center" }}>
              <input
                className="lv2-input"
                style={{ maxWidth: 240, height: 28, fontSize: 12 }}
                placeholder="可选：填写核实后的回执编号/说明"
                value={reconcileReceiptId}
                onChange={(e) => onChangeReconcileReceiptId(e.target.value)}
              />
              <button
                type="button"
                className="lv2-btn sm primary"
                disabled={busy}
                onClick={() => onReconcile("dispatched")}
              >
                <Check size={13} />
                核实已发出（标记闭环）
              </button>
              <button
                type="button"
                className="lv2-btn sm"
                disabled={busy}
                onClick={() => onReconcile("failed")}
              >
                核实未发出（解锁重发）
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

interface TodoDecisionCardProps {
  action: LoomActionItem;
  isClosed: boolean;
  busy: boolean;
  chosenOptionId: string;
  customSummary: string;
  decisionRationale: string;
  onSelectOption: (optionId: string) => void;
  onChangeCustomSummary: (value: string) => void;
  onChangeRationale: (value: string) => void;
  onDecide: () => void;
}

export function TodoDecisionCard({
  action,
  isClosed,
  busy,
  chosenOptionId,
  customSummary,
  decisionRationale,
  onSelectOption,
  onChangeCustomSummary,
  onChangeRationale,
  onDecide,
}: TodoDecisionCardProps) {
  return (
    <section className="lv2-card" aria-label="拍板选项">
      <div className="lv2-card-title">
        <span>选择或自定义最终拍板结论</span>
      </div>

      {action.decisionOptions.length > 0 && (
        <div className="lv2-options-grid">
          {action.decisionOptions.map((opt) => {
            const selected = !customSummary.trim() && chosenOptionId === opt.optionId;
            return (
              <button
                key={opt.optionId}
                type="button"
                disabled={isClosed}
                className={`lv2-option-card${selected ? " is-selected" : ""}`}
                onClick={() => onSelectOption(opt.optionId)}
              >
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                  <strong style={{ fontSize: 13.5 }}>{opt.label}</strong>
                  {selected && <Check size={14} style={{ color: "var(--vl-accent-blue)" }} />}
                </div>
                <div className="lv2-option-quote">{opt.quote}</div>
                <span style={{ fontSize: 11.5, color: "var(--vl-muted)" }}>依据：{opt.sourceLabel}</span>
              </button>
            );
          })}
        </div>
      )}

      <label className="lv2-field">
        <span>自定义拍板结论（若填写则优先采纳此处口径）</span>
        <input
          className="lv2-input"
          disabled={isClosed}
          placeholder="例如：优先保 Q3 主线，边缘需求排入下一迭代…"
          value={customSummary}
          onChange={(e) => onChangeCustomSummary(e.target.value)}
        />
      </label>

      <label className="lv2-field">
        <span>补充理由（可选，会随拍板记录沉淀进事项文档）</span>
        <input
          className="lv2-input"
          disabled={isClosed}
          placeholder="可留空"
          value={decisionRationale}
          onChange={(e) => onChangeRationale(e.target.value)}
        />
      </label>

      {!isClosed && (
        <div className="lv2-action-bar">
          <span style={{ fontSize: 12, color: "var(--vl-muted)" }}>
            拍板后将自动解决关联冲突，并沉淀为权威决定。
          </span>
          <button type="button" className="lv2-btn primary" disabled={busy} onClick={onDecide}>
            <Check size={14} />
            {busy ? "正在写入…" : "拍板采纳"}
          </button>
        </div>
      )}
    </section>
  );
}

interface TodoManualCardProps {
  isClosed: boolean;
  busy: boolean;
  completionNote: string;
  onChangeCompletionNote: (value: string) => void;
  onCompleteManual: () => void;
}

export function TodoManualCard({
  isClosed,
  busy,
  completionNote,
  onChangeCompletionNote,
  onCompleteManual,
}: TodoManualCardProps) {
  return (
    <section className="lv2-card" aria-label="人工待办完成">
      <div className="lv2-card-title">
        <span>人工跟进闭环</span>
      </div>
      <label className="lv2-field">
        <span>完成备注（可选，会作为事实记录解除下游阻塞）</span>
        <input
          className="lv2-input"
          disabled={isClosed}
          placeholder="例如：已当面与负责人确认完毕"
          value={completionNote}
          onChange={(e) => onChangeCompletionNote(e.target.value)}
        />
      </label>
      {!isClosed && (
        <div className="lv2-action-bar">
          <span style={{ fontSize: 12, color: "var(--vl-muted)" }}>
            标记完成后将自动清理关联阻塞状态，防止重复提醒。
          </span>
          <button type="button" className="lv2-btn primary" disabled={busy} onClick={onCompleteManual}>
            <CheckCircle2 size={14} />
            标记我已完成
          </button>
        </div>
      )}
    </section>
  );
}

interface TodoCalibrationBarProps {
  isClosed: boolean;
  busy: boolean;
  dismissOpen: boolean;
  suppressCategory: boolean;
  suppressStatement: string;
  rejectOpen: boolean;
  rejectReason: string;
  deleteConfirmOpen: boolean;
  onToggleDismiss: () => void;
  onToggleReject: () => void;
  onToggleDelete: () => void;
  onCloseDelete: () => void;
  onCloseDismiss: () => void;
  onCloseReject: () => void;
  onChangeSuppressCategory: (checked: boolean) => void;
  onChangeSuppressStatement: (value: string) => void;
  onChangeRejectReason: (value: string) => void;
  onConfirmDelete: () => void;
  onConfirmDismiss: () => void;
  onConfirmReject: () => void;
}

export function TodoCalibrationBar({
  isClosed,
  busy,
  dismissOpen,
  suppressCategory,
  suppressStatement,
  rejectOpen,
  rejectReason,
  deleteConfirmOpen,
  onToggleDismiss,
  onToggleReject,
  onToggleDelete,
  onCloseDelete,
  onCloseDismiss,
  onCloseReject,
  onChangeSuppressCategory,
  onChangeSuppressStatement,
  onChangeRejectReason,
  onConfirmDelete,
  onConfirmDismiss,
  onConfirmReject,
}: TodoCalibrationBarProps) {
  return (
    <section className="lv2-secondary-bar">
      <div className="lv2-secondary-row">
        <span className="lv2-muted-note">其他操作</span>
        <div className="lv2-action-group">
          {!isClosed && (
            <>
              <button
                type="button"
                className="lv2-btn sm"
                disabled={busy}
                onClick={onToggleDismiss}
              >
                <EyeOff size={13} />
                忽略
              </button>
              <button
                type="button"
                className="lv2-btn sm"
                disabled={busy}
                onClick={onToggleReject}
              >
                <XCircle size={13} />
                推演有误 / 纠偏
              </button>
            </>
          )}
          <button
            type="button"
            className="lv2-btn sm danger"
            disabled={busy}
            onClick={onToggleDelete}
          >
            <Trash2 size={13} />
            删除
          </button>
        </div>
      </div>

      {deleteConfirmOpen && (
        <div className="lv2-inline-confirm">
          <span>确定删除此条待办吗？删除待办不会修改你的脉络文档或规则。</span>
          <div className="lv2-action-group">
            <button type="button" className="lv2-btn sm" onClick={onCloseDelete}>
              取消
            </button>
            <button type="button" className="lv2-btn sm danger" disabled={busy} onClick={onConfirmDelete}>
              确认删除
            </button>
          </div>
        </div>
      )}

      {dismissOpen && (
        <div className="lv2-thought-block" style={{ gap: 8 }}>
          <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12.5, cursor: "pointer" }}>
            <input
              type="checkbox"
              checked={suppressCategory}
              onChange={(e) => onChangeSuppressCategory(e.target.checked)}
            />
            <span>以后此类提醒都不要再推送（写入一条亲定压制规则）</span>
          </label>
          {suppressCategory && (
            <input
              className="lv2-input"
              value={suppressStatement}
              onChange={(e) => onChangeSuppressStatement(e.target.value)}
            />
          )}
          <div className="lv2-action-group" style={{ justifyContent: "flex-end" }}>
            <button type="button" className="lv2-btn sm" onClick={onCloseDismiss}>
              取消
            </button>
            <button type="button" className="lv2-btn sm primary" disabled={busy} onClick={onConfirmDismiss}>
              确认忽略
            </button>
          </div>
        </div>
      )}

      {rejectOpen && (
        <div className="lv2-thought-block" style={{ gap: 8 }}>
          <label className="lv2-field">
            <span>说明哪里推演错了（提交后可一键跳转根因脉络文档修订）</span>
            <input
              className="lv2-input"
              placeholder="例如：该里程碑上周已经延期，原文档内容过时"
              value={rejectReason}
              onChange={(e) => onChangeRejectReason(e.target.value)}
            />
          </label>
          <div className="lv2-action-group" style={{ justifyContent: "flex-end" }}>
            <button type="button" className="lv2-btn sm" onClick={onCloseReject}>
              取消
            </button>
            <button type="button" className="lv2-btn sm danger" disabled={busy} onClick={onConfirmReject}>
              <FilePenLine size={13} />
              确认推演有误
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
