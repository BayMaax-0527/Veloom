import type { WordBlockPreview } from "@veloom/shared";
import {
  ArrowLeft,
  Check,
  CopyPlus,
  Edit3,
  FileText,
  Layers,
  Loader2,
  Search,
  Sparkles,
  X,
} from "lucide-react";
import type React from "react";
import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { formatIpcError } from "../app/ErrorMessages.js";
import { useT } from "../app/UseLocale.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import { confirmAction } from "./ConfirmDialog.js";
import { ResponsiveToolbarActions, type ToolbarActionItem } from "./EditorTools.js";
import {
  type FloatingSelectionAnchor,
  FloatingSelectionBar,
  getWindowSelectionAnchor,
} from "./FloatingSelectionBar.js";
import { useFloatingToast } from "./FloatingToast.js";
import { OfficeFindReplaceBar } from "./OfficeFindReplaceBar.js";
import { buildWordDocScope, type PromptAttachmentDocScope } from "./ScopedPreviewSelection.js";
import editStyles from "./OfficeLightweightEditor.module.css";
import { useWordFindReplace } from "./UseWordFindReplace.js";
import { ViewFilterStrip } from "./ViewFilterStrip.js";
import { WordBlockEditor } from "./WordBlockEditor.js";
import {
  buildInitialWordDraft,
  cloneWordDraftState,
  compileWordDraftOps,
  deleteWordTableRowInDraft,
  insertWordTableRowInDraft,
  moveWordParagraphInDraft,
  nextWordDraftUid,
  pushWordDraftState,
  redoWordDraft,
  undoWordDraft,
  type WordDraftBlock,
  type WordDraftHistory,
  type WordHeadingLevel,
} from "./WordEditHelpers.js";
import { WordEditToolbar } from "./WordEditToolbar.js";

export interface WordDocAnchorPayload {
  kind: "word";
  paragraphIndex?: number;
  endParagraph?: number;
  selectedText?: string;
}

export interface WordDocPreviewProps {
  relativePath: string;
  displayName: string;
  filePath?: string;
  projectRoot?: string;
  revision?: string;
  onReloadFromDisk?: () => Promise<boolean | void> | void;
  onDirtyChange?: (dirty: boolean) => void;
  onEditModeChange?: (editing: boolean) => void;
  initialEditMode?: boolean;
  onConsumeInitialEditMode?: () => void;
  blocks: WordBlockPreview[];
  warnings?: string[];
  hasPdfLayer: boolean;
  compact?: boolean;
  locatedBlockId: string | null;
  onBack?: () => void;
  backLabel: string;
  fileActions?: React.ReactNode;
  onSwitchToPdf: () => void;
  onAnchorChange: (anchor: WordDocAnchorPayload | null) => void;
  onAskAi: (promptText: string) => void;
  onAskAiScoped?: (scope: PromptAttachmentDocScope) => void;
  onAskHere?: () => void;
}

export function WordDocPreview({
  relativePath,
  displayName,
  filePath,
  projectRoot,
  revision,
  onReloadFromDisk,
  onDirtyChange,
  onEditModeChange,
  initialEditMode = false,
  onConsumeInitialEditMode,
  blocks,
  warnings,
  hasPdfLayer,
  compact = false,
  locatedBlockId,
  onBack,
  backLabel,
  fileActions,
  onSwitchToPdf,
  onAnchorChange,
  onAskAi,
  onAskAiScoped,
  onAskHere,
}: WordDocPreviewProps) {
  const { t } = useT();
  const toast = useFloatingToast();
  const canEditDocx = Boolean(filePath && projectRoot && filePath.toLowerCase().endsWith(".docx"));
  const [editMode, setEditMode] = useState(false);
  const [draftHistory, setDraftHistory] = useState<WordDraftHistory>(() => buildInitialWordDraft(blocks));
  const [focusedBlockUid, setFocusedBlockUid] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [savedNotice, setSavedNotice] = useState(false);
  const savedTimerRef = useRef<number | null>(null);
  const revisionRef = useRef<string | null>(revision ?? null);
  // Only a freshly loaded draft may adopt a new base revision. A conflict or
  // partially applied batch must not authorize replaying this draft on top.
  const onDirtyChangeRef = useRef(onDirtyChange);
  onDirtyChangeRef.current = onDirtyChange;
  const onEditModeChangeRef = useRef(onEditModeChange);
  onEditModeChangeRef.current = onEditModeChange;

  const [wordPhrase, setWordPhrase] = useState("");
  const [wordSelectionCtx, setWordSelectionCtx] = useState<{
    index: number;
    end: number;
    type: WordBlockPreview["type"];
  } | null>(null);
  const wordAnchorRectRef = useRef<FloatingSelectionAnchor | null>(null);
  const wordScrollRef = useRef<HTMLDivElement>(null);
  const locatedElRef = useRef<HTMLDivElement>(null);
  const notifyAnchor = useEffectEvent(onAnchorChange);
  const consumeInitialEdit = useEffectEvent(() => onConsumeInitialEditMode?.());

  useEffect(() => {
    return () => {
      if (savedTimerRef.current !== null) window.clearTimeout(savedTimerRef.current);
    };
  }, []);

  const selectionScopeRef = useRef<{ relativePath: string; blocks: WordBlockPreview[] } | null>(null);
  useEffect(() => {
    selectionScopeRef.current = { relativePath, blocks };
    setWordPhrase("");
    setWordSelectionCtx(null);
    wordAnchorRectRef.current = null;
    if (!locatedBlockId) return;
    const frame = requestAnimationFrame(() => locatedElRef.current?.scrollIntoView({ block: "center" }));
    return () => cancelAnimationFrame(frame);
  }, [relativePath, blocks, locatedBlockId]);

  const docSeedRef = useRef({ blocks, revision });
  docSeedRef.current = { blocks, revision };
  const prevDocKeyRef = useRef(`${relativePath}\0${filePath ?? ""}`);
  useEffect(() => {
    const nextKey = `${relativePath}\0${filePath ?? ""}`;
    if (prevDocKeyRef.current === nextKey) return;
    prevDocKeyRef.current = nextKey;
    setEditMode(false);
    setSaveError("");
    setSavedNotice(false);
    revisionRef.current = docSeedRef.current.revision ?? null;
    setDraftHistory(buildInitialWordDraft(docSeedRef.current.blocks));
  }, [relativePath, filePath]);

  useEffect(() => {
    if (!editMode) {
      revisionRef.current = revision ?? null;
      setDraftHistory(buildInitialWordDraft(blocks));
    }
  }, [blocks, editMode, revision]);

  useEffect(() => {
    if (!initialEditMode || !canEditDocx || editMode) return;
    revisionRef.current = revision ?? null;
    setDraftHistory(buildInitialWordDraft(blocks));
    setSaveError("");
    setSavedNotice(false);
    setWordPhrase("");
    setWordSelectionCtx(null);
    notifyAnchor(null);
    setEditMode(true);
    consumeInitialEdit();
  }, [initialEditMode, canEditDocx, blocks, revision, editMode]);

  const compiledOps = useMemo(() => compileWordDraftOps(draftHistory.current), [draftHistory.current]);
  const unsavedCount = compiledOps.length;
  const isDirty = editMode && unsavedCount > 0;

  useEffect(() => {
    if (!editMode || unsavedCount > 0 || !revision || revisionRef.current === revision) return;
    revisionRef.current = revision;
    setDraftHistory(buildInitialWordDraft(blocks));
  }, [blocks, editMode, revision, unsavedCount]);

  useEffect(() => {
    onDirtyChangeRef.current?.(isDirty);
  }, [isDirty]);

  useEffect(() => {
    onEditModeChangeRef.current?.(editMode);
  }, [editMode]);

  useEffect(() => {
    return () => {
      onDirtyChangeRef.current?.(false);
      onEditModeChangeRef.current?.(false);
    };
  }, []);

  const enterEditMode = useCallback(() => {
    if (!canEditDocx) return;
    window.getSelection()?.removeAllRanges();
    setWordPhrase("");
    setWordSelectionCtx(null);
    notifyAnchor(null);
    revisionRef.current = revision ?? null;
    setDraftHistory(buildInitialWordDraft(blocks));
    setSaveError("");
    setSavedNotice(false);
    setEditMode(true);
  }, [blocks, canEditDocx, revision]);

  const exitEditMode = useCallback(() => {
    setEditMode(false);
    setSaveError("");
    setSavedNotice(false);
    setDraftHistory(buildInitialWordDraft(blocks));
  }, [blocks]);

  const handleRequestExitEdit = useCallback(async () => {
    if (saving) return;
    if (unsavedCount > 0) {
      const confirmed = await confirmAction({
        title: t("sf.officeEdit.discardConfirmTitle"),
        description: t("sf.officeEdit.discardConfirm"),
        confirmLabel: t("sf.officeEdit.cancelDiscard"),
        cancelLabel: t("sf.officeEdit.keepEditing"),
        tone: "danger",
      });
      if (!confirmed) return;
    }
    exitEditMode();
  }, [exitEditMode, saving, t, unsavedCount]);

  const handleRequestBack = useCallback(async () => {
    if (!onBack) return;
    if (editMode && unsavedCount > 0) {
      const confirmed = await confirmAction({
        title: t("sf.officeEdit.discardConfirmTitle"),
        description: t("sf.officeEdit.discardBackConfirm", { count: unsavedCount }),
        confirmLabel: t("sf.officeEdit.cancelDiscard"),
        cancelLabel: t("sf.officeEdit.keepEditing"),
        tone: "danger",
      });
      if (!confirmed) return;
    }
    onDirtyChangeRef.current?.(false);
    onEditModeChangeRef.current?.(false);
    onBack();
  }, [editMode, onBack, t, unsavedCount]);

  const mutateDraft = useCallback(
    (updater: (next: ReturnType<typeof cloneWordDraftState>) => void, coalesceKey?: string) => {
      setDraftHistory((prev) => {
        const next = cloneWordDraftState(prev.current);
        updater(next);
        const nextKey = coalesceKey ?? null;
        const recordUndo = !nextKey || prev.lastCoalesceKey !== nextKey;
        return pushWordDraftState(prev, next, recordUndo, nextKey);
      });
      setSavedNotice(false);
      setSaveError("");
    },
    []
  );

  const handleUpdateText = useCallback(
    (uid: string, text: string) => {
      mutateDraft((draft) => {
        const target = draft.blocks.find((b) => b.uid === uid);
        if (target) target.text = text;
      }, `text:${uid}`);
    },
    [mutateDraft]
  );

  const handleChangeLevel = useCallback(
    (uid: string, level: WordHeadingLevel) => {
      mutateDraft((draft) => {
        const target = draft.blocks.find((b) => b.uid === uid);
        if (!target) return;
        target.level = level;
        target.type = level > 0 ? "heading" : "paragraph";
      });
    },
    [mutateDraft]
  );

  const handleUpdateTableCell = useCallback(
    (uid: string, rIdx: number, cIdx: number, val: string) => {
      mutateDraft((draft) => {
        const target = draft.blocks.find((b) => b.uid === uid);
        if (!target?.rows?.[rIdx]) return;
        target.rows[rIdx]![cIdx] = val;
        target.text = target.rows.map((r) => r.join(" | ")).join("\n");
      }, `tbl:${uid}:${rIdx}:${cIdx}`);
    },
    [mutateDraft]
  );

  const handleInsertAfter = useCallback(
    (afterIdx: number | null, level: WordHeadingLevel = 0) => {
      const newBlock: WordDraftBlock = {
        uid: nextWordDraftUid(),
        type: level > 0 ? "heading" : "paragraph",
        level,
        text: "",
        origin: { kind: "inserted" },
      };
      mutateDraft((draft) => {
        if (afterIdx === null || afterIdx >= draft.blocks.length - 1) {
          draft.blocks.push(newBlock);
        } else {
          draft.blocks.splice(afterIdx + 1, 0, newBlock);
        }
      });
      setFocusedBlockUid(newBlock.uid);
    },
    [mutateDraft]
  );

  const handleDeleteBlock = useCallback(
    (uid: string) => {
      mutateDraft((draft) => {
        const idx = draft.blocks.findIndex((b) => b.uid === uid);
        if (idx < 0) return;
        const [removed] = draft.blocks.splice(idx, 1);
        if (!removed) return;
        if (removed.origin.kind === "para") {
          draft.deletedOrigins.push({
            origText: removed.origin.origText,
            origOccurrence: removed.origin.origOccurrence,
            orderIndex: removed.origin.orderIndex,
          });
        } else if (removed.origin.kind === "list") {
          for (const item of removed.origin.items) {
            draft.deletedOrigins.push({
              origText: item.origCleanText,
              origOccurrence: item.origOccurrence,
              orderIndex: item.orderIndex,
            });
          }
        }
      });
    },
    [mutateDraft]
  );

  const handleInsertTableRow = useCallback((uid: string, afterRowIdx?: number) => {
    setDraftHistory((prev) =>
      pushWordDraftState(prev, insertWordTableRowInDraft(prev.current, uid, afterRowIdx), true, null)
    );
    setSavedNotice(false);
    setSaveError("");
  }, []);

  const handleDeleteTableRow = useCallback((uid: string, rowIdx: number) => {
    setDraftHistory((prev) =>
      pushWordDraftState(prev, deleteWordTableRowInDraft(prev.current, uid, rowIdx), true, null)
    );
    setSavedNotice(false);
    setSaveError("");
  }, []);

  const handleMoveParagraph = useCallback((uid: string, direction: "up" | "down") => {
    setDraftHistory((prev) =>
      pushWordDraftState(prev, moveWordParagraphInDraft(prev.current, uid, direction), true, null)
    );
    setSavedNotice(false);
    setSaveError("");
  }, []);

  const clearSaveFlags = useCallback(() => {
    setSavedNotice(false);
    setSaveError("");
  }, []);

  const wordFind = useWordFindReplace({
    editMode,
    blocks,
    draftHistory,
    scrollContainerRef: wordScrollRef,
    mutateDraft,
    setDraftHistory,
    onAfterMutate: clearSaveFlags,
  });

  const handleUndo = useCallback(() => {
    setDraftHistory((prev) => undoWordDraft(prev));
    setSaveError("");
  }, []);

  const handleRedo = useCallback(() => {
    setDraftHistory((prev) => redoWordDraft(prev));
    setSaveError("");
  }, []);

  const handleSave = useCallback(
    async (saveAsCopy = false) => {
      if (!canEditDocx || !filePath || !projectRoot || saving) return;
      const ops = compileWordDraftOps(draftHistory.current);
      if (ops.length === 0) return;
      setSaving(true);
      setSaveError("");
      try {
        const res = await getVeloomClient().files.editOffice({
          kind: "docx",
          filePath,
          projectRoot,
          ops,
          ...(saveAsCopy ? { saveAsCopy: true } : {}),
          ...(revisionRef.current ? { expectedRevision: revisionRef.current } : {}),
        });
        const warnings = (res?.warnings ?? []).map((w) => w.trim()).filter(Boolean);
        const appliedOps = typeof res?.appliedOps === "number" ? res.appliedOps : undefined;
        const detail = warnings.join("; ") || res?.error?.trim() || "";
        if (appliedOps === 0) {
          const base = t("sf.officeEdit.saveNoneApplied");
          setSaveError(detail ? `${base}: ${detail}` : base);
          return;
        }
        if (appliedOps !== undefined && appliedOps < ops.length) {
          const base = t("sf.officeEdit.savePartialWarning", {
            applied: appliedOps,
            total: ops.length,
          });
          setSaveError(detail ? `${base}: ${detail}` : base);
          return;
        }
        if (warnings.length > 0) {
          const base = t("sf.officeEdit.saveCompletedWithWarnings");
          setSaveError(`${base}: ${warnings.join("; ")}`);
          return;
        }
        if (!res?.ok) {
          throw new Error(res?.error || t("sf.officeEdit.saveFailed"));
        }
        if (saveAsCopy) {
          toast.success(t("sf.officeEdit.savedCopy", { path: res.relativePath || res.path || "" }));
          return;
        }
        await onReloadFromDisk?.();
        setSavedNotice(true);
        if (savedTimerRef.current !== null) window.clearTimeout(savedTimerRef.current);
        savedTimerRef.current = window.setTimeout(() => setSavedNotice(false), 3000);
        setEditMode(false);
      } catch (err) {
        setSaveError(formatIpcError(err, t("sf.officeEdit.saveFailed")));
      } finally {
        setSaving(false);
      }
    },
    [canEditDocx, draftHistory.current, filePath, onReloadFromDisk, projectRoot, saving, t, toast]
  );

  const syncWordSelection = useEffectEvent(() => {
    if (editMode) return;
    const host = wordScrollRef.current;
    if (!host) return;
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) {
      wordAnchorRectRef.current = null;
      setWordPhrase((prev) => {
        if (!prev) return prev;
        setWordSelectionCtx(null);
        notifyAnchor(null);
        return "";
      });
      return;
    }
    const range = sel.getRangeAt(0);
    if (!host.contains(range.commonAncestorContainer)) return;
    const phrase = sel.toString().trim();
    if (!phrase) {
      wordAnchorRectRef.current = null;
      setWordPhrase((prev) => {
        if (!prev) return prev;
        setWordSelectionCtx(null);
        notifyAnchor(null);
        return "";
      });
      return;
    }
    const locate = (node: Node) => {
      const el = node instanceof HTMLElement ? node : node.parentElement;
      const host = el?.closest<HTMLElement>("[data-word-block-index]");
      if (!host) return;
      const block = blocks.find((b) => b.index === Number(host.dataset.wordBlockIndex));
      if (!block) return;
      const cell = el?.closest<HTMLTableCellElement>("th,td");
      const bounds =
        cell &&
        block.cellParagraphs?.[(cell.parentElement as HTMLTableRowElement).rowIndex]?.[cell.cellIndex];
      return {
        start: bounds?.[0] ?? block.startParagraph ?? block.index,
        end: bounds?.[1] ?? block.endParagraph ?? block.index,
        type: block.type,
      };
    };
    const start = locate(range.startContainer),
      end = locate(range.endContainer);
    const ctx = start && end ? { index: start.start, end: end.end, type: start.type } : null;
    wordAnchorRectRef.current = getWindowSelectionAnchor();
    setWordSelectionCtx(ctx);
    setWordPhrase(phrase);
    notifyAnchor({
      kind: "word",
      paragraphIndex: ctx?.index,
      endParagraph: ctx?.end,
      selectedText: phrase,
    });
  });

  useEffect(() => {
    const onSelectionChange = () => syncWordSelection();
    document.addEventListener("selectionchange", onSelectionChange);
    return () => document.removeEventListener("selectionchange", onSelectionChange);
  }, []);

  const anchorLabel = wordPhrase
    ? wordSelectionCtx
      ? t("sf.office.wordPhraseInBlock", { count: wordPhrase.length, index: wordSelectionCtx.index })
      : t("sf.office.wordPhrase", { count: wordPhrase.length })
    : "";

  const wordItems: ToolbarActionItem[] = [
    ...(!editMode
      ? [
          {
            id: "word-find",
            label: t("sf.officeEdit.find.toggleLabel"),
            title: t("sf.officeEdit.find.toggleTitle"),
            icon: <Search size={14} />,
            priority: 18,
            active: wordFind.findOpen,
            onSelect: wordFind.toggleFind,
          },
        ]
      : []),
    ...(!editMode && hasPdfLayer
      ? [
          {
            id: "word-mode",
            label: t("sf.office.switchToPdfLayout"),
            icon: <Layers size={14} />,
            priority: 15,
            onSelect: onSwitchToPdf,
            control: (
              <ViewFilterStrip
                ariaLabel={t("sf.common.viewMode")}
                groupKey={`office-mode:${relativePath}`}
                items={[
                  {
                    id: "pdf",
                    label: t("sf.office.layout"),
                    title: t("sf.office.renderPdfTitle"),
                    active: false,
                    onSelect: onSwitchToPdf,
                  },
                  {
                    id: "structured",
                    label: t("sf.office.paragraph"),
                    title: t("sf.office.wordOutlineTitle"),
                    active: true,
                    onSelect: () => {},
                  },
                ]}
              />
            ),
          },
        ]
      : []),
    ...(!editMode && onAskHere
      ? [
          {
            id: "ask-here",
            label: t("sf.common.askHere"),
            icon: <Sparkles size={14} />,
            display: "pill" as const,
            priority: 10,
            onSelect: onAskHere,
          },
        ]
      : []),
    ...(editMode
      ? [
          {
            id: "word-save-copy",
            label: t("sf.officeEdit.saveAsCopy"),
            icon: <CopyPlus size={14} />,
            menuOnly: true,
            disabled: saving || unsavedCount === 0,
            onSelect: () => {
              void handleSave(true);
            },
          },
          {
            id: "word-exit-edit",
            label: unsavedCount > 0 ? t("sf.officeEdit.cancelDiscard") : t("sf.officeEdit.cancel"),
            icon: <X size={14} />,
            display: "pill" as const,
            priority: 8,
            disabled: saving,
            onSelect: () => {
              void handleRequestExitEdit();
            },
          },
        ]
      : []),
  ];

  const primaryAction = canEditDocx ? (
    editMode ? (
      <button
        type="button"
        className="vl-capsule-pill vl-capsule-primary"
        disabled={saving || unsavedCount === 0}
        title={t("sf.officeEdit.saveTitle")}
        onClick={() => void handleSave()}
      >
        {saving ? <Loader2 size={14} className="spin" /> : <Check size={14} />}
        <span>{saving ? t("sf.officeEdit.saving") : t("sf.officeEdit.save")}</span>
      </button>
    ) : (
      <button
        type="button"
        className="vl-capsule-pill vl-capsule-primary"
        title={t("sf.officeEdit.editTitle")}
        onClick={enterEditMode}
      >
        <Edit3 size={14} />
        <span>{t("sf.officeEdit.edit")}</span>
      </button>
    )
  ) : undefined;

  const focusedIdx = draftHistory.current.blocks.findIndex((b) => b.uid === focusedBlockUid);
  const focusedBlock = focusedIdx >= 0 ? (draftHistory.current.blocks[focusedIdx] ?? null) : null;

  return (
    <div
      className={`office-wrap${compact ? " compact" : ""}`}
      tabIndex={-1}
      onKeyDown={(e) => {
        const mod = e.metaKey || e.ctrlKey;
        const lower = e.key.toLowerCase();
        if (mod && (lower === "f" || (editMode && lower === "h"))) {
          e.preventDefault();
          wordFind.openFind(lower === "h");
          return;
        }
        if (!editMode) return;
        if (mod && lower === "s") {
          e.preventDefault();
          void handleSave(false);
        } else if (
          mod &&
          lower === "z" &&
          document.activeElement?.tagName !== "TEXTAREA" &&
          document.activeElement?.tagName !== "INPUT"
        ) {
          e.preventDefault();
          if (e.shiftKey) handleRedo();
          else handleUndo();
        }
      }}
    >
      <header
        className="editor-header office-single-header"
        role="toolbar"
        aria-label={t("sf.office.wordToolbarAria")}
      >
        <div className="editor-header-start">
          {onBack && (
            <button
              type="button"
              className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
              title={backLabel}
              aria-label={backLabel}
              onClick={() => void handleRequestBack()}
            >
              <ArrowLeft size={15} />
            </button>
          )}
          <span
            className="vl-capsule-pill vl-capsule-identity editor-identity"
            title={filePath || relativePath}
          >
            <FileText size={14} />
            <strong>{displayName}</strong>
            {editMode && unsavedCount > 0 && (
              <>
                <span className={editStyles.dirtyDot} aria-hidden="true" />
                <span className={editStyles.dirtyCount}>{unsavedCount}</span>
              </>
            )}
            {savedNotice && !editMode && (
              <span className={editStyles.savedInlineChip}>
                <Check size={12} />
                <span>{t("sf.officeEdit.saved")}</span>
              </span>
            )}
          </span>
          <span className="vl-right-header-meta">
            <FileText size={13} />
            <span>{t("sf.office.wordReadMeta", { count: blocks.length })}</span>
          </span>
        </div>

        {editMode && (
          <WordEditToolbar
            canUndo={draftHistory.undoStack.length > 0}
            canRedo={draftHistory.redoStack.length > 0}
            saving={saving}
            focusedBlock={focusedBlock}
            findOpen={wordFind.findOpen}
            onUndo={handleUndo}
            onRedo={handleRedo}
            onToggleFind={wordFind.toggleFind}
            onChangeLevel={handleChangeLevel}
            onInsertPara={() => handleInsertAfter(null, 0)}
            onInsertHeading={() => handleInsertAfter(null, 2)}
          />
        )}

        <div className="editor-header-actions">
          <ResponsiveToolbarActions
            items={wordItems}
            primary={primaryAction}
            menuLabel={t("sf.office.moreDocActions")}
            extraMenuChildren={fileActions}
          />
        </div>
      </header>

      <div className={editStyles.editorStageHost}>
        {wordFind.findOpen && (
          <OfficeFindReplaceBar
            compact={compact}
            query={wordFind.findQuery}
            onQueryChange={wordFind.setFindQuery}
            matchCount={wordFind.matchCount}
            activeMatchIdx={wordFind.activeMatchIdx}
            onPrev={wordFind.goPrev}
            onNext={wordFind.goNext}
            onClose={() => wordFind.setFindOpen(false)}
            showReplace={editMode}
            defaultExpandReplace={wordFind.replaceOpenByShortcut}
            replaceValue={wordFind.replaceValue}
            onReplaceValueChange={wordFind.setReplaceValue}
            onReplaceCurrent={wordFind.handleReplaceCurrent}
            onReplaceAll={wordFind.handleReplaceAll}
            optionLabel={t("sf.officeEdit.find.includeHeadersFooters")}
            optionChecked={wordFind.includeHeadersFooters}
            onOptionChange={wordFind.setIncludeHeadersFooters}
            busy={saving}
            focusNonce={wordFind.findFocusNonce}
          />
        )}

        {saveError && (
          <div className={editStyles.editErrorBanner} role="alert">
            <span>{saveError}</span>
            <button
              type="button"
              className="icon-btn-sm"
              aria-label={t("sf.officeEdit.cancel")}
              onClick={() => setSaveError("")}
            >
              <X size={13} />
            </button>
          </div>
        )}

        {warnings && warnings.length > 0 && <div className="draft-feedback">{warnings.join(" ")}</div>}

        <div
          className="word-scroll"
          ref={wordScrollRef}
          onMouseUp={syncWordSelection}
          onKeyUp={syncWordSelection}
        >
          <div className={`word-sheet ${compact ? "compact" : ""}`}>
            {editMode ? (
              <WordBlockEditor
                blocks={draftHistory.current.blocks}
                focusedBlockUid={focusedBlockUid}
                activeSearchBlockUid={
                  wordFind.findOpen ? (wordFind.activeSearchEntry?.blockId ?? null) : null
                }
                onFocusBlock={setFocusedBlockUid}
                onUpdateText={handleUpdateText}
                onChangeLevel={handleChangeLevel}
                onUpdateTableCell={handleUpdateTableCell}
                onInsertTableRow={handleInsertTableRow}
                onDeleteTableRow={handleDeleteTableRow}
                onMoveParagraph={handleMoveParagraph}
                onInsertAfter={handleInsertAfter}
                onDeleteBlock={handleDeleteBlock}
              />
            ) : blocks.length === 0 ? (
              <div className="space-empty">{t("sf.office.wordEmpty")}</div>
            ) : (
              blocks.map((block) => {
                const isLocated = locatedBlockId === block.id;
                const isSearchHit = wordFind.findOpen && wordFind.activeSearchEntry?.blockId === block.id;
                return (
                  <div
                    key={block.id}
                    ref={isLocated ? locatedElRef : undefined}
                    data-word-block-id={block.id}
                    data-word-block-index={block.index}
                    data-word-block-type={block.type}
                    className={`word-block${isLocated ? " is-located" : ""}${isSearchHit ? ` ${editStyles.wordBlockSearchHit}` : ""}`}
                  >
                    <div className="word-block-content">
                      {block.type === "heading" ? (
                        <div className={`word-heading level-${block.level ?? 1}`}>{block.text}</div>
                      ) : block.type === "table" && block.rows ? (
                        <div className="md-table-wrap" style={{ margin: 0 }}>
                          <table className="md-table">
                            <tbody>
                              {block.rows.map((row, ri) => (
                                <tr key={ri}>
                                  {row.map((cell, ci) =>
                                    ri === 0 ? <th key={ci}>{cell}</th> : <td key={ci}>{cell}</td>
                                  )}
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      ) : (
                        <div className="word-para">{block.text}</div>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>
      </div>

      {!editMode && wordPhrase && (
        <FloatingSelectionBar
          boundaryRef={wordScrollRef}
          repositionKey={`${wordSelectionCtx?.index ?? "multi"}:${wordPhrase.length}`}
          ariaLabel={t("cm.quote.toolbarAria")}
          getAnchor={() => getWindowSelectionAnchor() ?? wordAnchorRectRef.current}
        >
          <span className="vl-doc-selection-float-label" title={anchorLabel}>
            {anchorLabel}
          </span>
          <span className="vl-doc-selection-float-sep" aria-hidden="true" />
          <div className="vl-doc-selection-float-actions">
            <button
              type="button"
              className="btn-primary mm-tool-btn"
              onClick={() => {
                if (onAskAiScoped) {
                  onAskAiScoped(
                    buildWordDocScope({
                      blockIndex: wordSelectionCtx?.index,
                      endParagraph: wordSelectionCtx?.end,
                      blockType: wordSelectionCtx?.type,
                      selectedText: wordPhrase,
                    })
                  );
                  return;
                }
                const loc = wordSelectionCtx
                  ? wordSelectionCtx.type === "table"
                    ? t("sf.office.wordLocTable", { index: wordSelectionCtx.index })
                    : t("sf.office.wordLocPara", { index: wordSelectionCtx.index })
                  : t("sf.office.wordLocSelected");
                onAskAi(
                  t("sf.office.wordAskPrompt", {
                    path: relativePath,
                    location: loc,
                    excerpt: wordPhrase.slice(0, 500),
                  })
                );
              }}
            >
              <Sparkles size={12} />
              <span>{t("sf.common.askHere")}</span>
            </button>
            <button
              type="button"
              className="icon-btn-sm"
              onClick={() => {
                window.getSelection()?.removeAllRanges();
                wordAnchorRectRef.current = null;
                setWordPhrase("");
                setWordSelectionCtx(null);
                onAnchorChange(null);
              }}
              title={t("sf.common.clearAnchor")}
              aria-label={t("sf.common.clearAnchor")}
            >
              <X size={13} />
            </button>
          </div>
        </FloatingSelectionBar>
      )}

      <footer className="vl-viewer-statusbar">
        <span className="vl-viewer-statusbar-left">
          <FileText size={12} />
          <span>
            {t("sf.office.wordStatus", {
              count: editMode ? draftHistory.current.blocks.length : blocks.length,
            })}
          </span>
        </span>
        <span className="vl-viewer-statusbar-right">
          {saving
            ? t("sf.officeEdit.saving")
            : editMode && unsavedCount > 0
              ? t("sf.officeEdit.unsavedCount", { count: unsavedCount })
              : savedNotice
                ? t("sf.officeEdit.saved")
                : editMode
                  ? t("sf.officeEdit.cleanStatus")
                  : t("sf.common.readOnlyPreview")}
        </span>
      </footer>
    </div>
  );
}
