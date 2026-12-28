import type React from "react";
import { useState } from "react";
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
import { isImeComposing } from "../../app/ImeGuard.js";
import { useT } from "../../app/UseLocale.js";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../../primitives/Dialog.js";
import { FloatingSelectionBar, type FloatingSelectionAnchor } from "../FloatingSelectionBar.js";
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
  const { t, locale } = useT();
  return (
    <div className="vl-draft-recovery-banner">
      <span>
        {t("mr.overlay.draftRecovery", {
          time: formatLocaleDateTime(savedAt, { hour: "2-digit", minute: "2-digit" }, locale),
        })}
      </span>
      <div style={{ display: "flex", gap: 6 }}>
        <button type="button" className="btn-primary mm-tool-btn" onClick={onRestore}>
          <RotateCcw size={11} />
          <span>{t("mr.overlay.restoreDraft")}</span>
        </button>
        <button type="button" className="btn-ghost mm-tool-btn" onClick={onIgnore}>
          {t("mr.common.ignore")}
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
  const { t } = useT();
  const [replaceExpanded, setReplaceExpanded] = useState(false);
  return (
    <div className="mde-find-bar" role="search">
      <div className="mde-find-row">
        <input
          className="text-input mm-input"
          style={{ flex: 1 }}
          placeholder={t("mr.find.placeholder")}
          aria-label={t("mr.find.placeholder")}
          value={findQuery}
          onChange={(e) => onFindQueryChange(e.target.value)}
          onKeyDown={(e) => {
            if (isImeComposing(e)) return;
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
          title={t("mr.common.prev")}
          aria-label={t("mr.common.prev")}
        >
          <ChevronUp size={13} />
        </button>
        <button
          type="button"
          className="icon-btn-sm"
          disabled={matchCount === 0}
          onClick={() => onJumpMatch(1)}
          title={t("mr.common.next")}
          aria-label={t("mr.common.next")}
        >
          <ChevronDown size={13} />
        </button>
        <button
          type="button"
          className={`icon-btn-sm${replaceExpanded ? " active" : ""}`}
          aria-expanded={replaceExpanded}
          aria-pressed={replaceExpanded}
          onClick={() => setReplaceExpanded((v) => !v)}
          title={t("mr.find.replacePlaceholder")}
          aria-label={t("mr.find.replacePlaceholder")}
        >
          <Replace size={13} />
        </button>
        <button
          type="button"
          className="icon-btn-sm"
          onClick={onClose}
          title={t("mr.common.close")}
          aria-label={t("mr.common.close")}
        >
          <X size={13} />
        </button>
      </div>
      {replaceExpanded && (
        <div className="mde-find-row">
          <input
            className="text-input mm-input"
            style={{ flex: 1 }}
            placeholder={t("mr.find.replacePlaceholder")}
            aria-label={t("mr.find.replacePlaceholder")}
            value={replaceQuery}
            onChange={(e) => onReplaceQueryChange(e.target.value)}
            onKeyDown={(e) => {
              if (isImeComposing(e)) return;
              if (e.key === "Escape") onClose();
            }}
          />
          <button
            type="button"
            className="btn-ghost mm-tool-btn"
            disabled={!findQuery || matchCount === 0}
            onClick={onReplaceCurrent}
          >
            <Replace size={11} />
            <span>{t("mr.common.replace")}</span>
          </button>
          <button
            type="button"
            className="btn-ghost mm-tool-btn"
            disabled={!findQuery || matchCount === 0}
            onClick={onReplaceAll}
          >
            <span>{t("mr.common.all")}</span>
          </button>
        </div>
      )}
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
  const { t } = useT();
  return (
    <aside className="mde-outline">
      <div className="mde-outline-title">{t("mr.overlay.outlineTitle", { count: headings.length })}</div>
      {headings.length === 0 ? (
        <div className="sched-hint" style={{ padding: "6px 8px" }}>
          {t("mr.overlay.noHeadings")}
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
              title={t("mr.overlay.lineNum", { line: h.line })}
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
  const { t } = useT();
  const [beforeCount, afterCount] = t("mr.overlay.exitRevisionBody", { count: "\u0000" }).split("\u0000");
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
    >
      <DialogContent
        size="sm"
        aria-modal="true"
        onEscapeKeyDown={(e) => {
          if (isImeComposing(e)) e.preventDefault();
        }}
      >
        <DialogHeader closeLabel={t("mr.common.close")}>
          <DialogTitle>{t("mr.overlay.exitRevisionTitle")}</DialogTitle>
        </DialogHeader>
        <DialogBody>
          <DialogDescription>
            {beforeCount}
            <strong>{pendingCount}</strong>
            {afterCount}
          </DialogDescription>
        </DialogBody>
        <DialogFooter>
          <button type="button" className="btn-ghost" onClick={onCancel}>
            {t("mr.overlay.continueReview")}
          </button>
          <button type="button" className="btn-primary" onClick={onConfirm}>
            {t("mr.overlay.keepAndExit")}
          </button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export interface MarkdownSelectionBarProps {
  selectedLength: number;
  getAnchor?: () => FloatingSelectionAnchor | null;
  boundaryRef?: React.RefObject<HTMLElement | null>;
  repositionKey?: string | number;
  onSaveAsTodo?: () => void;
  onSendToLoom?: () => void;
  onAskHere?: () => void;
  onAskAiForSelection?: () => void;
  onClear?: () => void;
}

export function MarkdownSelectionBar({
  selectedLength,
  getAnchor,
  boundaryRef,
  repositionKey,
  onSaveAsTodo,
  onSendToLoom,
  onAskHere,
  onAskAiForSelection,
  onClear,
}: MarkdownSelectionBarProps) {
  const { t } = useT();
  return (
    <FloatingSelectionBar
      getAnchor={getAnchor}
      boundaryRef={boundaryRef}
      repositionKey={repositionKey ?? selectedLength}
      ariaLabel={t("mr.selection.toolbarAria")}
    >
      <span className="vl-doc-selection-float-label">
        {t("mr.overlay.selectedChars", { count: selectedLength })}
      </span>
      <span className="vl-doc-selection-float-sep" aria-hidden="true" />
      <div className="vl-doc-selection-float-actions">
        {onSaveAsTodo && (
          <button type="button" className="btn-ghost mm-tool-btn" onClick={onSaveAsTodo}>
            <ListTodo size={12} />
            <span>{t("mr.selection.saveAsTodo")}</span>
          </button>
        )}
        {onSendToLoom && (
          <button type="button" className="btn-ghost mm-tool-btn" onClick={onSendToLoom}>
            <Inbox size={12} />
            <span>{t("mr.selection.sendToLoom")}</span>
          </button>
        )}
        {onAskHere && (
          <button type="button" className="btn-ghost mm-tool-btn" onClick={onAskHere}>
            <MessageCircle size={12} />
            {t("mr.header.askHere")}
          </button>
        )}
        {onAskAiForSelection && (
          <button type="button" className="btn-primary mm-tool-btn" onClick={onAskAiForSelection}>
            <Sparkles size={12} />
            <span>{t("mr.overlay.targetedAiEdit")}</span>
          </button>
        )}
        {onClear && (
          <button
            type="button"
            className="icon-btn-sm"
            onClick={onClear}
            title={t("sf.common.clearAnchor")}
            aria-label={t("sf.common.clearAnchor")}
          >
            <X size={13} />
          </button>
        )}
      </div>
    </FloatingSelectionBar>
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
  const { t } = useT();
  const statusText = saving
    ? t("mr.common.saving")
    : manualSave
      ? dirty
        ? t("mr.status.unsaved")
        : ""
      : dirty
        ? t("mr.status.pendingAutoSave")
        : readOnly
          ? t("mr.status.readOnly")
          : t("mr.status.autoSaved");
  return (
    <div className="mde-statusbar">
      <span>
        {t("mr.status.linesChars", { lines: lineCount, chars: charCount })}
        {isMarkdown && readingMinutes > 0 ? t("mr.status.readingMinutes", { minutes: readingMinutes }) : ""}
      </span>
      <span>
        {revisionActive && pendingRevisionCount > 0
          ? t("mr.status.pendingRevisionsPrefix", { count: pendingRevisionCount })
          : ""}
        {statusText}
      </span>
    </div>
  );
}
