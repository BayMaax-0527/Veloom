import { formatLocaleDateTime } from "@veloom/shared/I18n.js";
import {
  ChevronDown,
  ChevronUp,
  Inbox,
  ListTodo,
  MessageCircle,
  Replace,
  RotateCcw,
  Sparkles,
  X,
} from "lucide-react";
import type { HeadingItem } from "./MarkdownEditorHelpers.js";

export interface MarkdownDraftRecoveryBannerProps {
  savedAt: number;
  onRestore: () => void;
  onIgnore: () => void;
}

export function MarkdownDraftRecoveryBanner({
  savedAt,
  onRestore,
  onIgnore,
}: MarkdownDraftRecoveryBannerProps) {
  return (
    <div className="vl-draft-recovery-banner">
      <span>
        检测到上次未保存的本地草稿（
        {formatLocaleDateTime(savedAt, { hour: "2-digit", minute: "2-digit" })}）
      </span>
      <div style={{ display: "flex", gap: 6 }}>
        <button type="button" className="btn-primary mm-tool-btn" onClick={onRestore}>
          <RotateCcw size={11} />
          <span>恢复草稿</span>
        </button>
        <button type="button" className="btn-ghost mm-tool-btn" onClick={onIgnore}>
          忽略
        </button>
      </div>
    </div>
  );
}

export interface MarkdownFindReplaceBarProps {
  findQuery: string;
  replaceQuery: string;
  matchCount: number;
  activeMatchIdx: number;
  onFindQueryChange: (value: string) => void;
  onReplaceQueryChange: (value: string) => void;
  onJumpMatch: (delta: number) => void;
  onReplaceCurrent: () => void;
  onReplaceAll: () => void;
  onClose: () => void;
}

export function MarkdownFindReplaceBar({
  findQuery,
  replaceQuery,
  matchCount,
  activeMatchIdx,
  onFindQueryChange,
  onReplaceQueryChange,
  onJumpMatch,
  onReplaceCurrent,
  onReplaceAll,
  onClose,
}: MarkdownFindReplaceBarProps) {
  return (
    <div className="mde-find-bar">
      <div className="mde-find-row">
        <input
          className="text-input mm-input"
          style={{ flex: 1 }}
          placeholder="查找内容…"
          value={findQuery}
          onChange={(e) => onFindQueryChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") onJumpMatch(e.shiftKey ? -1 : 1);
            if (e.key === "Escape") onClose();
          }}
          autoFocus
        />
        <span className="mde-find-count">
          {findQuery ? (matchCount > 0 ? `${activeMatchIdx + 1} / ${matchCount}` : "0 / 0") : ""}
        </span>
        <button
          type="button"
          className="icon-btn-sm"
          disabled={matchCount === 0}
          onClick={() => onJumpMatch(-1)}
          title="上一个"
        >
          <ChevronUp size={13} />
        </button>
        <button
          type="button"
          className="icon-btn-sm"
          disabled={matchCount === 0}
          onClick={() => onJumpMatch(1)}
          title="下一个"
        >
          <ChevronDown size={13} />
        </button>
        <button type="button" className="icon-btn-sm" onClick={onClose} title="关闭">
          <X size={13} />
        </button>
      </div>
      <div className="mde-find-row">
        <input
          className="text-input mm-input"
          style={{ flex: 1 }}
          placeholder="替换为…"
          value={replaceQuery}
          onChange={(e) => onReplaceQueryChange(e.target.value)}
        />
        <button
          type="button"
          className="btn-ghost mm-tool-btn"
          disabled={!findQuery || matchCount === 0}
          onClick={onReplaceCurrent}
        >
          <Replace size={11} />
          <span>替换</span>
        </button>
        <button
          type="button"
          className="btn-ghost mm-tool-btn"
          disabled={!findQuery || matchCount === 0}
          onClick={onReplaceAll}
        >
          <span>全部</span>
        </button>
      </div>
    </div>
  );
}

export interface MarkdownOutlineSidebarProps {
  headings: HeadingItem[];
  minHeadingLevel: number;
  onJumpToHeading: (index: number, item: HeadingItem) => void;
}

export function MarkdownOutlineSidebar({
  headings,
  minHeadingLevel,
  onJumpToHeading,
}: MarkdownOutlineSidebarProps) {
  return (
    <aside className="mde-outline">
      <div className="mde-outline-title">标题大纲 ({headings.length})</div>
      {headings.length === 0 ? (
        <div className="sched-hint" style={{ padding: "6px 8px" }}>
          暂无 Markdown 标题
        </div>
      ) : (
        <div className="mde-outline-list">
          {headings.map((h, i) => (
            <button
              type="button"
              key={`${h.line}-${i}`}
              className="mde-outline-item"
              style={{ paddingLeft: `${8 + Math.max(0, h.level - minHeadingLevel) * 10}px` }}
              onClick={() => onJumpToHeading(i, h)}
              title={`第 ${h.line} 行`}
            >
              {h.text}
            </button>
          ))}
        </div>
      )}
    </aside>
  );
}

export interface MarkdownRevisionExitModalProps {
  pendingCount: number;
  onCancel: () => void;
  onConfirm: () => void;
}

export function MarkdownRevisionExitModal({
  pendingCount,
  onCancel,
  onConfirm,
}: MarkdownRevisionExitModalProps) {
  return (
    <div
      className="mm-modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onCancel();
      }}
    >
      <div className="mm-modal-box" role="dialog" aria-modal="true" aria-label="关闭修订模式">
        <div className="mm-modal-head">
          <span>关闭修订模式</span>
          <button type="button" className="icon-btn-sm" title="关闭" aria-label="关闭" onClick={onCancel}>
            <X size={14} />
          </button>
        </div>
        <div className="mm-modal-body">
          当前仍有 <strong>{pendingCount}</strong>{" "}
          处尚未逐条处理的修订。关闭修订模式后，当前正文修改会保留在草稿中，仅清除修订标记。
        </div>
        <div className="mm-modal-foot">
          <button type="button" className="btn-ghost" onClick={onCancel}>
            继续审阅
          </button>
          <button type="button" className="btn-primary" onClick={onConfirm}>
            保留修改并关闭
          </button>
        </div>
      </div>
    </div>
  );
}

export interface MarkdownSelectionBarProps {
  selectedLength: number;
  onSaveAsTodo?: () => void;
  onSendToLoom?: () => void;
  onAskHere?: () => void;
  onAskAiForSelection?: () => void;
}

export function MarkdownSelectionBar({
  selectedLength,
  onSaveAsTodo,
  onSendToLoom,
  onAskHere,
  onAskAiForSelection,
}: MarkdownSelectionBarProps) {
  return (
    <div className="selection-bar">
      <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
        已选中 {selectedLength} 字
      </span>
      <div className="selection-bar-actions">
        {onSaveAsTodo && (
          <button
            type="button"
            className="btn-ghost mm-tool-btn"
            onMouseDown={(e) => e.preventDefault()}
            onClick={onSaveAsTodo}
          >
            <ListTodo size={12} />
            <span>存为待办</span>
          </button>
        )}
        {onSendToLoom && (
          <button
            type="button"
            className="btn-ghost mm-tool-btn"
            onMouseDown={(e) => e.preventDefault()}
            onClick={onSendToLoom}
          >
            <Inbox size={12} />
            <span>投入脉络</span>
          </button>
        )}
        {onAskHere && (
          <button
            type="button"
            className="btn-ghost mm-tool-btn"
            onMouseDown={(e) => e.preventDefault()}
            onClick={onAskHere}
          >
            <MessageCircle size={12} />
            在此询问
          </button>
        )}
        {onAskAiForSelection && (
          <button type="button" className="btn-primary mm-tool-btn" onClick={onAskAiForSelection}>
            <Sparkles size={12} />
            <span>定点让 AI 修改</span>
          </button>
        )}
      </div>
    </div>
  );
}

export interface MarkdownStatusBarProps {
  lineCount: number;
  charCount: number;
  isMarkdown: boolean;
  readingMinutes: number;
  revisionActive: boolean;
  pendingRevisionCount: number;
  readOnly?: boolean;
  dirty: boolean;
  saving?: boolean;
  manualSave?: boolean;
}

export function MarkdownStatusBar({
  lineCount,
  charCount,
  isMarkdown,
  readingMinutes,
  revisionActive,
  pendingRevisionCount,
  readOnly = false,
  dirty,
  saving = false,
  manualSave,
}: MarkdownStatusBarProps) {
  const statusText = saving
    ? "保存中…"
    : manualSave
      ? dirty
        ? "尚未保存"
        : ""
      : dirty
        ? "待自动保存…"
        : readOnly
          ? "只读预览"
          : "已自动保存";
  return (
    <div className="mde-statusbar">
      <span>
        {lineCount} 行 · {charCount} 字
        {isMarkdown && readingMinutes > 0 ? ` · 约 ${readingMinutes} 分钟阅读` : ""}
      </span>
      <span>
        {revisionActive && pendingRevisionCount > 0 ? `${pendingRevisionCount} 处修订待审 · ` : ""}
        {statusText}
      </span>
    </div>
  );
}
