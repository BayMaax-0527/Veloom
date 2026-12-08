import React from "react";
import {
  ClipboardCopy,
  FileDiff,
  FileText,
  ListChecks,
  MessageSquare,
  Presentation,
  Save,
  Send,
} from "lucide-react";
import type { LoomActionItem } from "../../../shared/src/Types.js";
import { formatMailSender, type MailAccountConfig } from "../../../shared/src/OfficeConnectorTypes.js";

export interface TodoDraftCardLabels {
  stageDraftRevision: string;
  escalateDraftToPlan: string;
}

interface TodoReviewHubDraftCardProps {
  action: LoomActionItem;
  isClosed: boolean;
  busy: boolean;
  draftBuffer: string;
  draftDirty: boolean;
  mail?: { accounts: MailAccountConfig[]; selectedId: string; onSelect: (id: string) => void };
  isLocalWorkspaceDraft: boolean;
  isLocalPatchDraft: boolean;
  patchOriginalText: string;
  labels: TodoDraftCardLabels;
  onChangeDraft: (value: string) => void;
  onCopyDraft: () => void;
  onStageDraftRevision: () => void;
  onOpenQuickChatPrompt: (prompt: string) => void;
  onEscalateDraftToPlan: () => void;
  onSaveDraft: () => void;
  onAuthorizeDispatch: () => void;
  onExportDeliverable?: (format: "markdown" | "docx" | "pptx") => void;
}

export function TodoReviewHubDraftCard({
  action,
  isClosed,
  busy,
  draftBuffer,
  draftDirty,
  mail,
  isLocalWorkspaceDraft,
  isLocalPatchDraft,
  patchOriginalText,
  labels,
  onChangeDraft,
  onCopyDraft,
  onStageDraftRevision,
  onOpenQuickChatPrompt,
  onEscalateDraftToPlan,
  onSaveDraft,
  onAuthorizeDispatch,
  onExportDeliverable,
}: TodoReviewHubDraftCardProps) {
  return (
    <section className="lv2-card" aria-label="预制草稿与授权执行">
      <div className="lv2-card-title">
        <span>{isLocalPatchDraft ? "局部修订对比（可直接微调修订后内容）" : "预制终稿（可直接编辑微调）"}</span>
        {draftDirty && <span className="lv2-badge tone-warn">有未暂存改动</span>}
      </div>

      {isLocalPatchDraft && patchOriginalText ? (
        <div className="lv2-diff-box" aria-label="局部修订对比编辑器">
          <div className="lv2-diff-block is-old">
            <span className="lv2-diff-tag">原文（将被替换）</span>
            <div>{patchOriginalText}</div>
          </div>
          <label className="lv2-diff-block is-new">
            <span className="lv2-diff-tag">修订为（可直接微调）</span>
            <textarea
              className="lv2-diff-textarea"
              disabled={isClosed}
              rows={3}
              value={draftBuffer}
              placeholder="留空表示删除该段原文"
              onChange={(e) => onChangeDraft(e.target.value)}
            />
          </label>
        </div>
      ) : (
        <textarea
          className="lv2-textarea"
          disabled={isClosed}
          value={draftBuffer}
          onChange={(e) => onChangeDraft(e.target.value)}
        />
      )}

      {/* Generic Outbound Channel Preview — driven by action.dispatchPreview */}
      {action.dispatchPreview && (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: 12.5 }}>
            <strong>即将执行的通道预览：{action.dispatchPreview.channelLabel}</strong>
            <span style={{ color: "var(--vl-muted)" }}>目标：{action.dispatchPreview.targetLabel}</span>
          </div>
          {mail && !isClosed && (() => {
            const actionDomain = action.domainScope === "personal" ? "personal" : "work";
            const sortedAccounts = [...mail.accounts].sort((a, b) => {
              const aMatch = (a.domainScope ?? "work") === actionDomain ? 0 : 1;
              const bMatch = (b.domainScope ?? "work") === actionDomain ? 0 : 1;
              return aMatch - bMatch;
            });
            const picked = mail.accounts.find((a) => a.id === mail.selectedId);
            const domainMismatch = Boolean(picked && (picked.domainScope ?? "work") !== actionDomain);
            return (
              <label className="lv2-field">
                <span>发件账号</span>
                <select
                  className="lv2-input"
                  value={mail.selectedId}
                  disabled={busy || action.status === "issued" || action.status === "unknown"}
                  onChange={(event) => mail.onSelect(event.target.value)}
                >
                  <option value="">{mail.accounts.length ? "请选择并审阅发件账号" : "暂无可用发件账号"}</option>
                  {sortedAccounts.map((a) => (
                    <option key={a.id} value={a.id}>
                      [{a.domainScope === "personal" ? "个人" : "工作"}] {formatMailSender(a)}
                    </option>
                  ))}
                </select>
                {domainMismatch && (
                  <span style={{ fontSize: 11.5, color: "var(--vl-warn-label)" }}>
                    提示：当前为{actionDomain === "personal" ? "个人" : "工作"}草稿，你选择的邮箱标记为
                    {picked?.domainScope === "personal" ? "个人" : "工作"}域，请确认避免串发。
                  </span>
                )}
              </label>
            );
          })()}
          {action.dispatchPreview.readableFields.length > 0 && (
            <div className="lv2-preview-table">
              {action.dispatchPreview.readableFields.map((field, idx) => (
                <React.Fragment key={idx}>
                  <span className="lv2-preview-key">{field.label}</span>
                  <span className="lv2-preview-val">{field.value}</span>
                </React.Fragment>
              ))}
            </div>
          )}
        </div>
      )}

      <div className="lv2-action-bar">
        <div className="lv2-action-group">
          <button type="button" className="lv2-btn sm" onClick={onCopyDraft}>
            <ClipboardCopy size={13} />
            一键复制终稿
          </button>
          {onExportDeliverable && (
            <>
              <button
                type="button"
                className="lv2-btn sm"
                disabled={busy}
                title="将此草稿与依据整理生成正式 Word (.docx) 落盘到当前空间"
                onClick={() => onExportDeliverable("docx")}
              >
                <FileText size={13} />
                生成 Word
              </button>
              <button
                type="button"
                className="lv2-btn sm"
                disabled={busy}
                title="将此草稿与依据生成 16:9 汇报 PPT (.pptx) 落盘到当前空间"
                onClick={() => onExportDeliverable("pptx")}
              >
                <Presentation size={13} />
                生成 PPT
              </button>
            </>
          )}
          {isLocalWorkspaceDraft && !isClosed && (
            <button
              type="button"
              className="lv2-btn sm"
              disabled={busy}
              onClick={onStageDraftRevision}
            >
              <FileDiff size={13} />
              {labels.stageDraftRevision}
            </button>
          )}
          <button
            type="button"
            className="lv2-btn sm"
            onClick={() =>
              onOpenQuickChatPrompt(
                `请帮我继续润色下面这份草稿（事项：${action.title}）：\n\n${draftBuffer}`
              )
            }
          >
            <MessageSquare size={13} />
            在右下角对话改稿
          </button>
          {!isClosed && (
            <button
              type="button"
              className="lv2-btn sm"
              disabled={busy}
              title="若这项工作涉及多文件、代码、PPT/Word/Excel 或更复杂步骤，可升级为执行方案"
              onClick={onEscalateDraftToPlan}
            >
              <ListChecks size={13} />
              {labels.escalateDraftToPlan}
            </button>
          )}
        </div>

        {!isClosed && (
          <div className="lv2-action-group">
            <button
              type="button"
              className="lv2-btn"
              disabled={busy || action.status === "issued" || action.status === "unknown" || (mail && !mail.selectedId) || (!draftDirty && Boolean(action.approvalHash) && !action.staleNeedsRefresh)}
              onClick={onSaveDraft}
            >
              <Save size={14} />
              {action.staleNeedsRefresh || !action.approvalHash ? "确认终稿并锁定授权" : "暂存修改"}
            </button>

            {action.dispatchPreview && action.dispatchPreview.adapterKind !== "manual_copy" && (
              <button
                type="button"
                className="lv2-btn accent"
                disabled={
                  busy ||
                  draftDirty ||
                  (mail && !mail.selectedId) ||
                  !action.approvalHash ||
                  action.staleNeedsRefresh ||
                  action.status === "unknown"
                }
                title={
                  draftDirty
                    ? "请先暂存修改以刷新授权校验摘要"
                    : !action.approvalHash || action.staleNeedsRefresh
                    ? "请先点击「确认终稿并锁定授权」"
                    : undefined
                }
                onClick={onAuthorizeDispatch}
              >
                <Send size={14} />
                {busy
                  ? "正在执行…"
                  : isLocalPatchDraft
                  ? "授权应用局部修订"
                  : `授权执行 · ${action.dispatchPreview.channelLabel}`}
              </button>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
