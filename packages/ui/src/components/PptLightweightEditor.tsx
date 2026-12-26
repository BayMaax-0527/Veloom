import {
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronUp,
  CopyPlus,
  Loader2,
  Plus,
  Presentation,
  Redo2,
  StickyNote,
  Trash2,
  Undo2,
  X,
} from "lucide-react";
import type React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PptSlidePreview } from "../../../shared/src/Types.js";
import { formatIpcError } from "../app/ErrorMessages.js";
import { useT } from "../app/UseLocale.js";
import { CanvasPageDock } from "./CanvasPageDock.js";
import { confirmAction } from "./ConfirmDialog.js";
import railStyles from "./DocumentThumbRail.module.css";
import { EditorToolStrip, ResponsiveToolbarActions, type ToolbarActionItem } from "./EditorTools.js";
import editStyles from "./OfficeLightweightEditor.module.css";
import {
  clonePptSnapshot,
  compilePptSnapshotOps,
  createInitialPptHistory,
  type EditablePptSlide,
  flushPptTextEditsIntoSnapshot,
  nextPptUid,
  type PptEditHistory,
  type PptEditSnapshot,
  renumberPptSlides,
} from "./PptEditHelpers.js";
import { PptSlideThumbRail } from "./PptSlideThumbRail.js";

const PPT_TOOL_PRIORITY = ["undo", "redo", "add-slide", "dup-slide", "del-slide", "notes"] as const;

export interface PptLightweightEditorProps {
  relativePath: string;
  displayName: string;
  filePath: string;
  projectRoot: string;
  revision?: string;
  slides: PptSlidePreview[];
  aspectRatio?: number;
  initialSlideIndex: number;
  compact?: boolean;
  onBack?: () => void;
  backLabel: string;
  fileActions?: React.ReactNode;
  onDirtyChange?: (dirty: boolean) => void;
  onExitEditMode: (finalSlideIndex: number) => void;
  onSaved: (finalSlideIndex: number) => Promise<void> | void;
}

export function PptLightweightEditor({
  relativePath,
  displayName,
  filePath,
  projectRoot,
  revision,
  slides,
  aspectRatio = 16 / 9,
  initialSlideIndex,
  compact = false,
  onBack,
  backLabel,
  fileActions,
  onDirtyChange,
  onExitEditMode,
  onSaved,
}: PptLightweightEditorProps) {
  const { t } = useT();
  const [history, setHistory] = useState<PptEditHistory>(() =>
    createInitialPptHistory(slides, initialSlideIndex)
  );
  const [railOpen, setRailOpen] = useState(!compact);
  const [notesOpen, setNotesOpen] = useState(!compact);
  const [canvasZoom, setCanvasZoom] = useState(1);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const revisionRef = useRef<string | null>(revision ?? null);
  useEffect(() => {
    if (revision) revisionRef.current = revision;
  }, [revision]);
  const onDirtyChangeRef = useRef(onDirtyChange);
  onDirtyChangeRef.current = onDirtyChange;

  useEffect(() => {
    setRailOpen(!compact);
  }, [compact]);

  useEffect(() => {
    setHistory(createInitialPptHistory(slides, initialSlideIndex));
    setSaveError("");
    revisionRef.current = revision ?? null;
  }, [filePath]);

  const currentSlides = history.current.slides;
  const slideIdx = Math.max(0, Math.min(currentSlides.length - 1, history.current.activeIndex));
  const currentSlide = currentSlides[slideIdx];

  const allOps = useMemo(() => compilePptSnapshotOps(history.current), [history.current]);
  const unsavedCount = allOps.length;
  const isDirty = unsavedCount > 0;

  useEffect(() => {
    onDirtyChangeRef.current?.(isDirty);
  }, [isDirty]);

  useEffect(() => {
    return () => {
      onDirtyChangeRef.current?.(false);
    };
  }, []);

  const setActiveIndex = useCallback((idx: number) => {
    setHistory((prev) => ({
      ...prev,
      current: {
        ...prev.current,
        activeIndex: Math.max(0, Math.min(prev.current.slides.length - 1, idx)),
      },
      lastCoalesceKey: null,
    }));
  }, []);

  const updateTextField = useCallback((updater: (slide: EditablePptSlide) => void, coalesceKey: string) => {
    setHistory((prev) => {
      const next = clonePptSnapshot(prev.current);
      const s = next.slides[next.activeIndex];
      if (!s) return prev;
      updater(s);
      const recordUndo = prev.lastCoalesceKey !== coalesceKey;
      return {
        current: next,
        undoStack: recordUndo
          ? [...prev.undoStack.slice(-49), clonePptSnapshot(prev.current)]
          : prev.undoStack,
        redoStack: [],
        lastCoalesceKey: coalesceKey,
      };
    });
    setSaveError("");
  }, []);

  const applyStructuralOp = useCallback(
    (mutator: (next: PptEditSnapshot) => void, freezeSlideUid?: string) => {
      setHistory((prev) => {
        const flushed = flushPptTextEditsIntoSnapshot(prev.current, freezeSlideUid);
        mutator(flushed);
        renumberPptSlides(flushed.slides);
        return {
          current: flushed,
          undoStack: [...prev.undoStack.slice(-49), clonePptSnapshot(prev.current)],
          redoStack: [],
          lastCoalesceKey: null,
        };
      });
      setSaveError("");
    },
    []
  );

  const handleAddSlide = useCallback(() => {
    const newTitle = t("sf.officeEdit.pptx.newSlideTitle");
    const newBody = t("sf.officeEdit.pptx.newSlideBody");
    applyStructuralOp((snap) => {
      const insertAfter = snap.slides.length > 0 ? snap.activeIndex + 1 : 0;
      const addedOpIndex = snap.committedOps.length;
      snap.committedOps.push({
        op: "add_slide",
        title: newTitle,
        bullets: [newBody],
        afterSlide: insertAfter,
      });
      const created: EditablePptSlide = {
        uid: nextPptUid(),
        slideNumber: insertAfter + 1,
        title: newTitle,
        notes: "",
        baselineNotes: "",
        addedOpIndex,
        blocks: [
          {
            id: `${nextPptUid()}-title`,
            kind: "title",
            text: newTitle,
            baselineText: newTitle,
            editable: true,
          },
          { id: `${nextPptUid()}-body`, kind: "text", text: newBody, baselineText: newBody, editable: true },
        ],
      };
      snap.slides.splice(insertAfter, 0, created);
      snap.activeIndex = insertAfter;
    });
  }, [applyStructuralOp, t]);

  const handleDuplicateSlideAt = useCallback(
    (targetIdx: number) => {
      const targetSlide = currentSlides[targetIdx];
      if (!targetSlide) return;
      applyStructuralOp((snap) => {
        const src = snap.slides[targetIdx];
        if (!src) return;
        snap.committedOps.push({ op: "duplicate_slide", slideNumber: targetIdx + 1 });
        const copy: EditablePptSlide = {
          ...src,
          uid: nextPptUid(),
          addedOpIndex: undefined,
          blocks: src.blocks.map((b) => ({
            ...b,
            emittedEmptyOpIndex: undefined,
            rows: b.rows ? b.rows.map((r) => [...r]) : undefined,
          })),
        };
        snap.slides.splice(targetIdx + 1, 0, copy);
        snap.activeIndex = targetIdx + 1;
      }, targetSlide.uid);
    },
    [applyStructuralOp, currentSlides]
  );

  const handleDuplicateSlide = useCallback(() => {
    handleDuplicateSlideAt(slideIdx);
  }, [handleDuplicateSlideAt, slideIdx]);

  const handleReorderSlide = useCallback(
    (fromIdx: number, toIdx: number) => {
      if (
        fromIdx === toIdx ||
        fromIdx < 0 ||
        toIdx < 0 ||
        fromIdx >= currentSlides.length ||
        toIdx >= currentSlides.length
      ) {
        return;
      }
      applyStructuralOp((snap) => {
        snap.committedOps.push({ op: "move_slide", fromSlide: fromIdx + 1, toSlide: toIdx + 1 });
        const [moved] = snap.slides.splice(fromIdx, 1);
        if (moved) snap.slides.splice(toIdx, 0, moved);
        if (snap.activeIndex === fromIdx) {
          snap.activeIndex = toIdx;
        } else if (fromIdx < snap.activeIndex && toIdx >= snap.activeIndex) {
          snap.activeIndex -= 1;
        } else if (fromIdx > snap.activeIndex && toIdx <= snap.activeIndex) {
          snap.activeIndex += 1;
        }
      });
    },
    [applyStructuralOp, currentSlides.length]
  );

  const handleDeleteSlideAt = useCallback(
    (targetIdx: number) => {
      if (currentSlides.length <= 1 || targetIdx < 0 || targetIdx >= currentSlides.length) return;
      applyStructuralOp((snap) => {
        if (snap.slides.length <= 1) return;
        snap.committedOps.push({ op: "delete_slide", slideNumber: targetIdx + 1 });
        snap.slides.splice(targetIdx, 1);
        if (snap.activeIndex > targetIdx) {
          snap.activeIndex -= 1;
        }
        snap.activeIndex = Math.max(0, Math.min(snap.slides.length - 1, snap.activeIndex));
      });
    },
    [applyStructuralOp, currentSlides.length]
  );

  const handleDeleteSlide = useCallback(() => {
    handleDeleteSlideAt(slideIdx);
  }, [handleDeleteSlideAt, slideIdx]);

  const handleUndo = useCallback(() => {
    setHistory((prev) => {
      if (prev.undoStack.length === 0) return prev;
      const previous = prev.undoStack[prev.undoStack.length - 1]!;
      return {
        current: previous,
        undoStack: prev.undoStack.slice(0, -1),
        redoStack: [...prev.redoStack, prev.current],
        lastCoalesceKey: null,
      };
    });
    setSaveError("");
  }, []);

  const handleRedo = useCallback(() => {
    setHistory((prev) => {
      if (prev.redoStack.length === 0) return prev;
      const next = prev.redoStack[prev.redoStack.length - 1]!;
      return {
        current: next,
        undoStack: [...prev.undoStack, prev.current],
        redoStack: prev.redoStack.slice(0, -1),
        lastCoalesceKey: null,
      };
    });
    setSaveError("");
  }, []);

  const confirmDiscardEdit = useCallback(
    (description: string) =>
      confirmAction({
        title: t("sf.officeEdit.discardConfirmTitle"),
        description,
        confirmLabel: t("sf.officeEdit.cancelDiscard"),
        cancelLabel: t("sf.officeEdit.keepEditing"),
        tone: "danger",
      }),
    [t]
  );

  const handleRequestExitEdit = useCallback(async () => {
    if (saving) return;
    if (unsavedCount > 0 && !(await confirmDiscardEdit(t("sf.officeEdit.discardConfirm")))) return;
    onDirtyChangeRef.current?.(false);
    onExitEditMode(slideIdx);
  }, [confirmDiscardEdit, onExitEditMode, saving, slideIdx, t, unsavedCount]);

  const handleRequestBack = useCallback(async () => {
    if (!onBack) return;
    if (
      unsavedCount > 0 &&
      !(await confirmDiscardEdit(t("sf.officeEdit.discardBackConfirm", { count: unsavedCount })))
    ) {
      return;
    }
    onDirtyChangeRef.current?.(false);
    onBack();
  }, [confirmDiscardEdit, onBack, t, unsavedCount]);

  const handleSave = useCallback(async () => {
    if (saving || allOps.length === 0) return;
    setSaving(true);
    setSaveError("");
    try {
      const res = await window.veloom.files.editOffice({
        kind: "pptx",
        filePath,
        projectRoot,
        ops: allOps,
        ...(revisionRef.current ? { expectedRevision: revisionRef.current } : {}),
      });
      if (res?.revision) revisionRef.current = res.revision;
      const warnings = (res?.warnings ?? []).map((w) => w.trim()).filter(Boolean);
      const appliedOps = typeof res?.appliedOps === "number" ? res.appliedOps : undefined;
      const detail = warnings.join("; ") || res?.error?.trim() || "";
      if (appliedOps === 0) {
        const base = t("sf.officeEdit.saveNoneApplied");
        return setSaveError(detail ? `${base}: ${detail}` : base);
      }
      if (appliedOps !== undefined && appliedOps < allOps.length) {
        const base = t("sf.officeEdit.savePartialWarning", { applied: appliedOps, total: allOps.length });
        return setSaveError(detail ? `${base}: ${detail}` : base);
      }
      if (warnings.length > 0) {
        return setSaveError(`${t("sf.officeEdit.saveCompletedWithWarnings")}: ${warnings.join("; ")}`);
      }
      if (!res?.ok) throw new Error(res?.error || t("sf.officeEdit.saveFailed"));
      onDirtyChangeRef.current?.(false);
      await onSaved(slideIdx);
    } catch (err) {
      setSaveError(formatIpcError(err, t("sf.officeEdit.saveFailed")));
    } finally {
      setSaving(false);
    }
  }, [allOps, filePath, onSaved, projectRoot, saving, slideIdx, t]);

  const toolbarItems: ToolbarActionItem[] = [
    {
      id: "ppt-exit-edit",
      label: unsavedCount > 0 ? t("sf.officeEdit.cancelDiscard") : t("sf.officeEdit.cancel"),
      icon: <X size={14} />,
      display: "pill",
      priority: 8,
      disabled: saving,
      onSelect: () => {
        void handleRequestExitEdit();
      },
    },
  ];

  const visibleBlocks = currentSlide
    ? currentSlide.blocks.filter(
        (b) => !b.decorative && (b.editable || b.kind === "table" || b.kind === "image")
      )
    : [];
  const hasTableOnSlide = visibleBlocks.some((b) => b.kind === "table");

  return (
    <div
      className={`office-wrap${compact ? " compact" : ""}`}
      onKeyDown={(e) => {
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
        aria-label={t("sf.office.slideToolbarAria")}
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
            <Presentation size={14} />
            <strong>{displayName}</strong>
            {unsavedCount > 0 && (
              <>
                <span className={editStyles.dirtyDot} aria-hidden="true" />
                <span className={editStyles.dirtyCount}>{unsavedCount}</span>
              </>
            )}
          </span>
        </div>

        <EditorToolStrip
          label={t("sf.officeEdit.pptx.slideActionsAria")}
          priority={PPT_TOOL_PRIORITY}
          labeledThreshold={400}
        >
          <button
            type="button"
            data-tool-id="undo"
            className="mde-fmt-btn"
            disabled={history.undoStack.length === 0 || saving}
            title={t("sf.officeEdit.undo")}
            aria-label={t("sf.officeEdit.undo")}
            onMouseDown={(e) => e.preventDefault()}
            onClick={handleUndo}
          >
            <Undo2 size={13} />
          </button>
          <button
            type="button"
            data-tool-id="redo"
            className="mde-fmt-btn"
            disabled={history.redoStack.length === 0 || saving}
            title={t("sf.officeEdit.redo")}
            aria-label={t("sf.officeEdit.redo")}
            onMouseDown={(e) => e.preventDefault()}
            onClick={handleRedo}
          >
            <Redo2 size={13} />
          </button>
          <button
            type="button"
            data-tool-id="add-slide"
            className="mde-fmt-btn vl-fmt-pill"
            disabled={saving}
            title={t("sf.officeEdit.pptx.addSlide")}
            aria-label={t("sf.officeEdit.pptx.addSlide")}
            onMouseDown={(e) => e.preventDefault()}
            onClick={handleAddSlide}
          >
            <Plus size={12} />
            <span>{t("sf.officeEdit.pptx.addSlide")}</span>
          </button>
          <button
            type="button"
            data-tool-id="dup-slide"
            className="mde-fmt-btn vl-fmt-pill"
            disabled={!currentSlide || saving}
            title={t("sf.officeEdit.pptx.duplicateSlide")}
            aria-label={t("sf.officeEdit.pptx.duplicateSlide")}
            onMouseDown={(e) => e.preventDefault()}
            onClick={handleDuplicateSlide}
          >
            <CopyPlus size={12} />
            <span>{t("sf.officeEdit.pptx.duplicateSlide")}</span>
          </button>
          <button
            type="button"
            data-tool-id="del-slide"
            className="mde-fmt-btn vl-fmt-pill vl-fmt-danger"
            disabled={currentSlides.length <= 1 || saving}
            title={t("sf.officeEdit.pptx.deleteSlide")}
            aria-label={t("sf.officeEdit.pptx.deleteSlide")}
            onMouseDown={(e) => e.preventDefault()}
            onClick={handleDeleteSlide}
          >
            <Trash2 size={12} />
            <span>{t("sf.officeEdit.pptx.deleteSlide")}</span>
          </button>
          <button
            type="button"
            data-tool-id="notes"
            className={`mde-fmt-btn vl-fmt-pill${notesOpen ? " active" : ""}`}
            aria-pressed={notesOpen}
            title={t("sf.officeEdit.pptx.notesToggle")}
            aria-label={t("sf.officeEdit.pptx.notesToggle")}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setNotesOpen((v) => !v)}
          >
            <StickyNote size={12} />
            <span>{t("sf.officeEdit.pptx.notesToggle")}</span>
          </button>
        </EditorToolStrip>

        <div className="editor-header-actions">
          <ResponsiveToolbarActions
            items={toolbarItems}
            primary={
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
            }
            menuLabel={t("sf.office.moreSlideActions")}
            extraMenuChildren={fileActions}
          />
        </div>
      </header>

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

      <div className={railStyles.workspaceSplit}>
        {railOpen && currentSlides.length > 0 && (
          <PptSlideThumbRail
            slides={currentSlides.map((s) => ({
              key: s.uid,
              slideNumber: s.slideNumber,
              title: s.title,
              snippet: s.blocks.find((b) => !b.decorative && b.kind === "text")?.text.split("\n")[0] ?? "",
              background: s.background,
            }))}
            activeIndex={slideIdx}
            compact={compact}
            editable
            saving={saving}
            onSelect={(idx) => {
              setActiveIndex(idx);
              if (compact) setRailOpen(false);
            }}
            onClose={() => setRailOpen(false)}
            onReorder={handleReorderSlide}
            onDuplicate={handleDuplicateSlideAt}
            onDelete={handleDeleteSlideAt}
            onAddSlide={handleAddSlide}
          />
        )}

        <div className={railStyles.stageColumn}>
          <div className="ppt-stage-scroll">
            {!currentSlide ? (
              <div className="space-empty">{t("sf.office.pptEmpty")}</div>
            ) : (
              <>
                <div
                  className={`${editStyles.pptCanvasPaper}${compact ? ` ${editStyles.pptCanvasPaperCompact}` : ""}`}
                  style={{
                    aspectRatio: String(aspectRatio),
                    ...(Math.abs(canvasZoom - 1) > 0.001 ? { zoom: canvasZoom } : {}),
                  }}
                >
                  <div className={editStyles.pptCanvasMeta}>
                    <span>
                      #{currentSlide.slideNumber} / {currentSlides.length}
                    </span>
                  </div>

                  {visibleBlocks.length === 0 ? (
                    <div className="space-empty">{t("sf.office.slideNoTextOrTable")}</div>
                  ) : (
                    visibleBlocks.map((block) => (
                      <div key={block.id} className={editStyles.pptCanvasSlot}>
                        {block.kind === "table" && block.rows ? (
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
                        ) : block.kind === "image" && block.imageDataUrl ? (
                          <img
                            src={block.imageDataUrl}
                            alt={block.text || t("sf.office.slideImageAlt")}
                            style={{ maxWidth: "100%", maxHeight: 200, objectFit: "contain" }}
                          />
                        ) : (
                          <textarea
                            className={`${editStyles.pptCanvasTextarea}${
                              block.kind === "title" ? ` ${editStyles.pptCanvasTitle}` : ""
                            }`}
                            rows={Math.max(1, Math.min(8, block.text.split("\n").length))}
                            value={block.text}
                            placeholder={t("sf.officeEdit.pptx.textPlaceholder")}
                            onChange={(e) => {
                              const nextVal = e.target.value;
                              updateTextField((sl) => {
                                const target = sl.blocks.find((b) => b.id === block.id);
                                if (!target) return;
                                target.text = nextVal;
                                if (target.kind === "title") {
                                  sl.title = nextVal.split("\n")[0]?.trim() || sl.title;
                                }
                              }, `blk:${currentSlide.uid}:${block.id}`);
                            }}
                          />
                        )}
                      </div>
                    ))
                  )}

                  {hasTableOnSlide && (
                    <div className={editStyles.pptReadOnlyHint}>
                      {t("sf.officeEdit.pptx.tableReadOnlyHint")}
                    </div>
                  )}
                </div>

                <div className={editStyles.pptNotesAccordion}>
                  <button
                    type="button"
                    className={editStyles.pptNotesToggle}
                    aria-expanded={notesOpen}
                    onClick={() => setNotesOpen((v) => !v)}
                  >
                    <span className={editStyles.pptNotesToggleLeft}>
                      <StickyNote size={12} />
                      <span>{t("sf.office.speakerNotes", { page: currentSlide.slideNumber })}</span>
                    </span>
                    {notesOpen ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                  </button>
                  {notesOpen && (
                    <div className={editStyles.pptNotesBody}>
                      <textarea
                        className={editStyles.pptNotesEditor}
                        rows={3}
                        value={currentSlide.notes}
                        placeholder={t("sf.officeEdit.pptx.notesPlaceholder", {
                          page: currentSlide.slideNumber,
                        })}
                        onChange={(e) => {
                          const nextNotes = e.target.value;
                          updateTextField((sl) => {
                            sl.notes = nextNotes;
                          }, `notes:${currentSlide.uid}`);
                        }}
                      />
                    </div>
                  )}
                </div>
              </>
            )}
          </div>

          {currentSlides.length > 0 && (
            <CanvasPageDock
              currentPage={currentSlide ? currentSlide.slideNumber : 0}
              totalPages={currentSlides.length}
              compact={compact}
              navAriaLabel={t("sf.office.slideNavAria")}
              prevLabel={t("sf.office.prevSlide")}
              nextLabel={t("sf.office.nextSlide")}
              railOpen={railOpen}
              onToggleRail={() => setRailOpen((v) => !v)}
              onGoPage={(page) => setActiveIndex(page - 1)}
              zoom={{
                zoom: canvasZoom,
                minZoom: 0.5,
                maxZoom: 2,
                fitActive: Math.abs(canvasZoom - 1) < 0.001,
                onZoomIn: () => setCanvasZoom((z) => Math.min(2, Number((z + 0.15).toFixed(2)))),
                onZoomOut: () => setCanvasZoom((z) => Math.max(0.5, Number((z - 0.15).toFixed(2)))),
                onReset: () => setCanvasZoom(1),
                onFit: () => setCanvasZoom(1),
              }}
            />
          )}
        </div>
      </div>

      <footer className="vl-viewer-statusbar">
        <span className="vl-viewer-statusbar-left">
          <Presentation size={12} />
          <span>
            {t("sf.office.pptStatus", {
              current: currentSlide ? currentSlide.slideNumber : 0,
              total: currentSlides.length,
            })}
          </span>
        </span>
        <span className="vl-viewer-statusbar-right">
          {saving ? (
            <span>{t("sf.officeEdit.saving")}</span>
          ) : unsavedCount > 0 ? (
            <span className={editStyles.dirtyCount}>
              {t("sf.officeEdit.unsavedCount", { count: unsavedCount })}
            </span>
          ) : (
            t("sf.officeEdit.cleanStatus")
          )}
        </span>
      </footer>
    </div>
  );
}
