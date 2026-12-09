import React, { useEffect, useState } from "react";
import {
  ClipboardCopy,
  FileDiff,
  FileText,
  ListChecks,
  Lock,
  MessageSquare,
  Presentation,
  Save,
  Send,
} from "lucide-react";
import { GLOBAL_LOOM_ID, type LoomActionItem } from "../../../shared/src/Types.js";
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
  const [confidentialDocTitles, setConfidentialDocTitles] = useState<string[]>([]);

  useEffect(() => {
    if (isLocalWorkspaceDraft || isClosed || !action.compiledAnchorIds.length || !window.veloom?.loom2?.getWorkspaceState) {
      setConfidentialDocTitles([]);
      return;
    }
    const referencedDocIds = new Set(
      action.compiledAnchorIds.map((aid) => aid.split("::")[0]?.trim()).filter(Boolean) as string[]
    );
    if (referencedDocIds.size === 0) {
      setConfidentialDocTitles([]);
      return;
    }
    let cancelled = false;
    void window.veloom.loom2
      .getWorkspaceState(GLOBAL_LOOM_ID)
      .then((state) => {
        if (cancelled) return;
        const titles = state.docs
          .filter((d) => d.sensitivity === "confidential" && referencedDocIds.has(d.docId))
          .map((d) => d.title);
        setConfidentialDocTitles(titles);
      })
      .catch(() => {
        if (!cancelled) setConfidentialDocTitles([]);
      });
    return () => {
      cancelled = true;
    };
  }, [action.actionId, action.compiledAnchorIds, isClosed, isLocalWorkspaceDraft]);

  return (
    <section className="lv2-card" aria-label="预制草稿与授权执行">
      <div className="lv2-card-title">
        <span>{isLocalPatchDraft ? "局部修订对比（可直接微调修订后内容）" : "预制终稿（可直接编辑微调）"}</span>
        {draftDirty && <span className="lv2-badge tone-warn">有未暂存改动</span>}
      </div>

      {confidentialDocTitles.length > 0 && (
        <div className="lv2-callout warn" role="status">
          <Lock size={14} style={{ flexShrink: 0, marginTop: 2 }} />
          <div className="lv2-callout-body">
            高敏参考核对：此对外草稿推理关联了高敏脉络（{confidentialDocTitles.map((t) => `《${t}》`).join("、")}），发送前请确认正文未带出敏感信息。
          </div>
        </div>
      )}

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
              disabled={isClosed || busy}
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
          disabled={isClosed || busy}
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
          {mail && !isClosed && (
            <label className="lv2-field">
              <span>发件账号</span>
              <select
                className="lv2-input"
                value={mail.selectedId}
                disabled={busy || action.status === "issued" || action.status === "unknown" || !mail.accounts.length}
                onChange={(event) => mail.onSelect(event.target.value)}
              >
                <option value="">
                  {mail.accounts.length
                    ? "请选择并审阅发件账号"
                    : `暂无可用的${action.domainScope === "personal" ? "个人" : "工作"}发件账号`}
                </option>
                {mail.accounts.map((account) => (
                  <option key={account.id} value={account.id}>
                    [{account.domainScope === "personal" ? "个人" : "工作"}] {formatMailSender(account)}
                  </option>
                ))}
              </select>
            </label>
          )}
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
            {(action.staleNeedsRefresh || !action.approvalHash) && (
              <button
                type="button"
                className="lv2-btn"
                disabled={busy || action.status === "issued" || action.status === "unknown" || (mail && !mail.selectedId)}
                onClick={onSaveDraft}
              >
                <Save size={14} />
                确认终稿并锁定授权
              </button>
            )}

            {action.dispatchPreview && action.dispatchPreview.adapterKind !== "manual_copy" && (
              <button
                type="button"
                className="lv2-btn accent"
                disabled={
                  busy ||
                  (mail && !mail.selectedId) ||
                  action.status === "unknown"
                }
                title={
                  draftDirty
                    ? "草稿修改自动保存中，点击将先落盘再授权执行"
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
