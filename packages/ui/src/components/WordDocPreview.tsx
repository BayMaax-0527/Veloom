import type React from "react";
import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  Check,
  Edit3,
  FileText,
  Heading,
  Layers,
  Loader2,
  Plus,
  Redo2,
  Sparkles,
  Trash2,
  Undo2,
  X,
} from "lucide-react";
import type { WordBlockPreview } from "../../../shared/src/Types.js";
import { formatIpcError } from "../app/ErrorMessages.js";
import { useT } from "../app/UseLocale.js";
import { confirmAction } from "./ConfirmDialog.js";
import { ResponsiveToolbarActions, type ToolbarActionItem } from "./EditorTools.js";
import {
  FloatingSelectionBar,
  type FloatingSelectionAnchor,
  getWindowSelectionAnchor,
} from "./FloatingSelectionBar.js";
import editStyles from "./OfficeLightweightEditor.module.css";
import { ViewFilterStrip } from "./ViewFilterStrip.js";
import {
  buildInitialWordDraft,
  cloneWordDraftState,
  compileWordDraftOps,
  isWordBlockDirty,
  nextWordDraftUid,
  pushWordDraftState,
  redoWordDraft,
  undoWordDraft,
  type WordDraftBlock,
  type WordDraftHistory,
  type WordHeadingLevel,
} from "./WordEditHelpers.js";

export interface WordDocAnchorPayload {
  kind: "word";
  paragraphIndex?: number;
  selectedText?: string;
}

export interface WordDocPreviewProps {
  relativePath: string;
  displayName: string;
  filePath?: string;
  projectRoot?: string;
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
  onAskHere?: () => void;
}

export function WordDocPreview({
  relativePath,
  displayName,
  filePath,
  projectRoot,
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
  onAskHere,
}: WordDocPreviewProps) {
  const { t } = useT();
  const canEditDocx = Boolean(filePath && projectRoot && filePath.toLowerCase().endsWith(".docx"));
  const [editMode, setEditMode] = useState(false);
  const [draftHistory, setDraftHistory] = useState<WordDraftHistory>(() => buildInitialWordDraft(blocks));
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [savedNotice, setSavedNotice] = useState(false);
  const savedTimerRef = useRef<number | null>(null);
  const onDirtyChangeRef = useRef(onDirtyChange);
  onDirtyChangeRef.current = onDirtyChange;
  const onEditModeChangeRef = useRef(onEditModeChange);
  onEditModeChangeRef.current = onEditModeChange;

  const [wordPhrase, setWordPhrase] = useState("");
  const [wordSelectionCtx, setWordSelectionCtx] = useState<{
    index: number;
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

  useEffect(() => {
    setWordPhrase("");
    setWordSelectionCtx(null);
    wordAnchorRectRef.current = null;
    if (!locatedBlockId) return;
    const frame = requestAnimationFrame(() => locatedElRef.current?.scrollIntoView({ block: "center" }));
    return () => cancelAnimationFrame(frame);
  }, [relativePath, blocks, locatedBlockId]);

  useEffect(() => {
    setEditMode(false);
    setSaveError("");
    setSavedNotice(false);
    setDraftHistory(buildInitialWordDraft(blocks));
  }, [relativePath, filePath]);

  useEffect(() => {
    if (!editMode) {
      setDraftHistory(buildInitialWordDraft(blocks));
    }
  }, [blocks, editMode]);

  useEffect(() => {
    if (!initialEditMode || !canEditDocx) return;
    setDraftHistory(buildInitialWordDraft(blocks));
    setSaveError("");
    setSavedNotice(false);
    setWordPhrase("");
    setWordSelectionCtx(null);
    notifyAnchor(null);
    setEditMode(true);
    consumeInitialEdit();
  }, [initialEditMode, canEditDocx, blocks]);

  const compiledOps = useMemo(() => compileWordDraftOps(draftHistory.current), [draftHistory.current]);
  const unsavedCount = compiledOps.length;
  const isDirty = editMode && unsavedCount > 0;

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
    setDraftHistory(buildInitialWordDraft(blocks));
    setSaveError("");
    setSavedNotice(false);
    setEditMode(true);
  }, [blocks, canEditDocx]);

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

  const handleUndo = useCallback(() => {
    setDraftHistory((prev) => undoWordDraft(prev));
    setSaveError("");
  }, []);

  const handleRedo = useCallback(() => {
    setDraftHistory((prev) => redoWordDraft(prev));
    setSaveError("");
  }, []);

  const handleSave = useCallback(async () => {
    if (!canEditDocx || !filePath || !projectRoot || saving) return;
    const ops = compileWordDraftOps(draftHistory.current);
    if (ops.length === 0) return;
    setSaving(true);
    setSaveError("");
    try {
      const res = await window.veloom.files.editOffice({
        kind: "docx",
        filePath,
        projectRoot,
        ops,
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
  }, [canEditDocx, draftHistory.current, filePath, onReloadFromDisk, projectRoot, saving, t]);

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
    const findBlockEl = (node: Node | null): HTMLElement | null => {
      const el = node instanceof HTMLElement ? node : node?.parentElement;
      return el?.closest<HTMLElement>("[data-word-block-index]") ?? null;
    };
    const startBlock = findBlockEl(range.startContainer);
    const endBlock = findBlockEl(range.endContainer);
    let ctx: { index: number; type: WordBlockPreview["type"] } | null = null;
    if (startBlock && startBlock === endBlock) {
      const idx = Number(startBlock.dataset.wordBlockIndex);
      const bType = startBlock.dataset.wordBlockType as WordBlockPreview["type"] | undefined;
      if (Number.isFinite(idx) && bType) ctx = { index: idx, type: bType };
    }
    wordAnchorRectRef.current = getWindowSelectionAnchor();
    setWordSelectionCtx(ctx);
    setWordPhrase(phrase);
    notifyAnchor({
      kind: "word",
      paragraphIndex: ctx?.index,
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

  const levelChoices: Array<{ level: WordHeadingLevel; label: string }> = [
    { level: 0, label: t("sf.officeEdit.docx.levelBody") },
    { level: 1, label: t("sf.officeEdit.docx.levelH1") },
    { level: 2, label: t("sf.officeEdit.docx.levelH2") },
    { level: 3, label: t("sf.officeEdit.docx.levelH3") },
  ];

  return (
    <div
      className={`office-wrap${compact ? " compact" : ""}`}
      onKeyDown={(e) => {
        if (!editMode) return;
        const mod = e.metaKey || e.ctrlKey;
        if (mod && e.key.toLowerCase() === "s") {
          e.preventDefault();
          void handleSave();
        } else if (
          mod &&
          e.key.toLowerCase() === "z" &&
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
          </span>
          <span className="vl-right-header-meta">
            <FileText size={13} />
            <span>{t("sf.office.wordReadMeta", { count: blocks.length })}</span>
          </span>
        </div>
        <div className="editor-header-actions">
          <ResponsiveToolbarActions
            items={wordItems}
            primary={primaryAction}
            menuLabel={t("sf.office.moreDocActions")}
            extraMenuChildren={fileActions}
          />
        </div>
      </header>

      {editMode && (
        <div className={`${editStyles.editSubbar}${compact ? ` ${editStyles.editSubbarCompact}` : ""}`}>
          <div className={editStyles.editGroup}>
            <button
              type="button"
              className={`${editStyles.editBtn} ${editStyles.editBtnIcon}`}
              disabled={draftHistory.undoStack.length === 0 || saving}
              title={t("sf.officeEdit.undo")}
              aria-label={t("sf.officeEdit.undo")}
              onClick={handleUndo}
            >
              <Undo2 size={13} />
            </button>
            <button
              type="button"
              className={`${editStyles.editBtn} ${editStyles.editBtnIcon}`}
              disabled={draftHistory.redoStack.length === 0 || saving}
              title={t("sf.officeEdit.redo")}
              aria-label={t("sf.officeEdit.redo")}
              onClick={handleRedo}
            >
              <Redo2 size={13} />
            </button>
          </div>
          <span className={editStyles.editDivider} aria-hidden="true" />
          <div className={editStyles.editGroup}>
            <button
              type="button"
              className={editStyles.editBtn}
              disabled={saving}
              onClick={() => handleInsertAfter(null, 0)}
            >
              <Plus size={12} />
              <span>{t("sf.officeEdit.docx.addPara")}</span>
            </button>
            <button
              type="button"
              className={editStyles.editBtn}
              disabled={saving}
              onClick={() => handleInsertAfter(null, 2)}
            >
              <Heading size={12} />
              <span>{t("sf.officeEdit.docx.addHeading")}</span>
            </button>
          </div>
          {unsavedCount > 0 && (
            <span className={editStyles.editStatusBadge}>
              {t("sf.officeEdit.unsavedCount", { count: unsavedCount })}
            </span>
          )}
        </div>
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
            draftHistory.current.blocks.length === 0 ? (
              <div className="space-empty">{t("sf.officeEdit.docx.emptyHint")}</div>
            ) : (
              draftHistory.current.blocks.map((block, bIdx) => {
                const dirty = isWordBlockDirty(block);
                const levelClass =
                  block.level === 1
                    ? ` ${editStyles.wordTextareaH1}`
                    : block.level === 2
                      ? ` ${editStyles.wordTextareaH2}`
                      : block.level === 3
                        ? ` ${editStyles.wordTextareaH3}`
                        : "";
                return (
                  <div
                    key={block.uid}
                    className={`${editStyles.wordBlockCard}${dirty ? ` ${editStyles.wordBlockCardDirty}` : ""}`}
                  >
                    <div className={editStyles.wordBlockBar}>
                      {block.type === "table" ? (
                        <span className={editStyles.wordKindBadge}>{t("sf.officeEdit.docx.tableBadge")}</span>
                      ) : block.type === "list" ? (
                        <span className={editStyles.wordKindBadge}>{t("sf.officeEdit.docx.listBadge")}</span>
                      ) : (
                        <div className={editStyles.wordLevelGroup} role="group">
                          {levelChoices.map((opt) => (
                            <button
                              key={opt.level}
                              type="button"
                              className={`${editStyles.wordLevelBtn}${
                                block.level === opt.level ? ` ${editStyles.wordLevelBtnActive}` : ""
                              }`}
                              onClick={() => handleChangeLevel(block.uid, opt.level)}
                            >
                              {opt.label}
                            </button>
                          ))}
                        </div>
                      )}
                      <div className={editStyles.wordBlockActions}>
                        <button
                          type="button"
                          className={editStyles.wordMiniBtn}
                          onClick={() => handleInsertAfter(bIdx, 0)}
                        >
                          <Plus size={11} />
                          <span>{t("sf.officeEdit.docx.insertBelow")}</span>
                        </button>
                        {block.type !== "table" && (
                          <button
                            type="button"
                            className={`${editStyles.wordMiniBtn} ${editStyles.wordMiniBtnDanger}`}
                            aria-label={t("sf.officeEdit.docx.deleteBlock")}
                            title={t("sf.officeEdit.docx.deleteBlock")}
                            onClick={() => handleDeleteBlock(block.uid)}
                          >
                            <Trash2 size={11} />
                          </button>
                        )}
                      </div>
                    </div>

                    {block.type === "table" && block.rows ? (
                      <div className="md-table-wrap" style={{ margin: 0 }}>
                        <table className="md-table">
                          <tbody>
                            {block.rows.map((row, ri) => (
                              <tr key={ri}>
                                {row.map((cell, ci) => {
                                  const CellTag = ri === 0 ? "th" : "td";
                                  return (
                                    <CellTag key={ci}>
                                      <input
                                        type="text"
                                        className={editStyles.wordTableInput}
                                        value={cell}
                                        onChange={(e) =>
                                          handleUpdateTableCell(block.uid, ri, ci, e.target.value)
                                        }
                                      />
                                    </CellTag>
                                  );
                                })}
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    ) : (
                      <textarea
                        className={`${editStyles.wordTextarea}${levelClass}`}
                        rows={Math.max(
                          2,
                          Math.min(10, block.text.split("\n").length + (block.type === "list" ? 1 : 0))
                        )}
                        value={block.text}
                        placeholder={
                          block.type === "list"
                            ? t("sf.officeEdit.docx.listPlaceholder")
                            : t("sf.officeEdit.docx.paraPlaceholder")
                        }
                        onChange={(e) => handleUpdateText(block.uid, e.target.value)}
                      />
                    )}
                  </div>
                );
              })
            )
          ) : blocks.length === 0 ? (
            <div className="space-empty">{t("sf.office.wordEmpty")}</div>
          ) : (
            blocks.map((block) => {
              const isLocated = locatedBlockId === block.id;
              return (
                <div
                  key={block.id}
                  ref={isLocated ? locatedElRef : undefined}
                  data-word-block-index={block.index}
                  data-word-block-type={block.type}
                  className={`word-block${isLocated ? " is-located" : ""}`}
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
          {saving ? (
            <span className={editStyles.editStatusBadge}>{t("sf.officeEdit.saving")}</span>
          ) : editMode && unsavedCount > 0 ? (
            <span className={editStyles.editStatusBadge}>
              {t("sf.officeEdit.unsavedCount", { count: unsavedCount })}
            </span>
          ) : savedNotice ? (
            <span className={`${editStyles.editStatusBadge} ${editStyles.editStatusSaved}`}>
              {t("sf.officeEdit.saved")}
            </span>
          ) : editMode ? (
            t("sf.officeEdit.cleanStatus")
          ) : (
            t("sf.common.readOnlyPreview")
          )}
        </span>
      </footer>
    </div>
  );
}
