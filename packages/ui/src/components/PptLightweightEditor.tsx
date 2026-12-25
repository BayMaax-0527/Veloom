import type React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  Check,
  ChevronLeft,
  ChevronRight,
  CopyPlus,
  Loader2,
  MoveLeft,
  MoveRight,
  Plus,
  Presentation,
  Redo2,
  StickyNote,
  Trash2,
  Undo2,
  X,
} from "lucide-react";
import type { PptBlockPreview, PptSlidePreview, PptxEditOp } from "../../../shared/src/Types.js";
import { formatIpcError } from "../app/ErrorMessages.js";
import { useT } from "../app/UseLocale.js";
import { confirmAction } from "./ConfirmDialog.js";
import { ResponsiveToolbarActions, type ToolbarActionItem } from "./EditorTools.js";
import editStyles from "./OfficeLightweightEditor.module.css";
import { PptSlideThumbSwatch } from "./PptSlideCanvas.js";

interface EditablePptBlock {
  id: string;
  kind: PptBlockPreview["kind"];
  text: string;
  baselineText: string;
  rows?: string[][];
  imageDataUrl?: string;
  decorative?: boolean;
  editable?: boolean;
  emittedEmptyOpIndex?: number;
}

function isEditablePptTextKind(kind: PptBlockPreview["kind"]): boolean {
  return kind === "title" || kind === "text";
}

interface EditablePptSlide {
  uid: string;
  slideNumber: number;
  title: string;
  notes: string;
  baselineNotes: string;
  background?: string;
  blocks: EditablePptBlock[];
  addedOpIndex?: number;
}

interface PptEditSnapshot {
  slides: EditablePptSlide[];
  committedOps: PptxEditOp[];
  activeIndex: number;
}

interface PptEditHistory {
  current: PptEditSnapshot;
  undoStack: PptEditSnapshot[];
  redoStack: PptEditSnapshot[];
  lastCoalesceKey: string | null;
}

function normalizeMatch(raw: string): string {
  return raw.replace(/\r\n?/g, "\n").replace(/\s+/g, " ").trim();
}

let pptUidSeq = 0;
function nextPptUid(): string {
  pptUidSeq += 1;
  return `ppt-ed-${pptUidSeq}`;
}

function cloneSnapshot(snap: PptEditSnapshot): PptEditSnapshot {
  return {
    activeIndex: snap.activeIndex,
    committedOps: snap.committedOps.map((op) =>
      op.op === "add_slide" ? { ...op, bullets: op.bullets ? [...op.bullets] : undefined } : { ...op }
    ),
    slides: snap.slides.map((s) => ({
      ...s,
      blocks: s.blocks.map((b) => ({
        ...b,
        rows: b.rows ? b.rows.map((r) => [...r]) : undefined,
      })),
    })),
  };
}

function createInitialPptHistory(slides: PptSlidePreview[], initialIndex: number): PptEditHistory {
  const mapped: EditablePptSlide[] = slides.map((s, idx) => ({
    uid: `slide-orig-${idx}-${s.slideNumber}`,
    slideNumber: idx + 1,
    title: s.title,
    notes: s.notes ?? "",
    baselineNotes: s.notes ?? "",
    background: s.background,
    blocks: s.blocks.map((b) => ({
      id: b.id,
      kind: b.kind,
      text: b.text,
      baselineText: b.text,
      rows: b.rows ? b.rows.map((r) => [...r]) : undefined,
      imageDataUrl: b.imageDataUrl,
      decorative: b.decorative,
      editable: !b.decorative && isEditablePptTextKind(b.kind) && Boolean(b.text.trim()),
    })),
  }));
  return {
    current: {
      slides: mapped,
      committedOps: [],
      activeIndex: Math.max(0, Math.min(mapped.length - 1, initialIndex)),
    },
    undoStack: [],
    redoStack: [],
    lastCoalesceKey: null,
  };
}

function mergeAddedSlideIntoOp(
  op: Extract<PptxEditOp, { op: "add_slide" }>,
  slide: EditablePptSlide
): Extract<PptxEditOp, { op: "add_slide" }> {
  const titleBlock = slide.blocks.find((b) => !b.decorative && b.kind === "title");
  const bodyBlock = slide.blocks.find((b) => !b.decorative && b.kind === "text");
  const nextTitle = titleBlock ? titleBlock.text : slide.title;
  const nextBullets = bodyBlock
    ? bodyBlock.text
        .replace(/\r\n?/g, "\n")
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
    : op.bullets;
  const nextNotes = slide.notes.trim() ? slide.notes : undefined;
  const merged: Extract<PptxEditOp, { op: "add_slide" }> = {
    ...op,
    title: nextTitle,
    bullets: nextBullets,
  };
  if (nextNotes !== undefined) {
    merged.notes = nextNotes;
  } else {
    delete merged.notes;
  }
  return merged;
}

function collectPendingTextAndNotesEntries(
  slides: EditablePptSlide[],
  skipSlideUids?: ReadonlySet<string>,
  baselineOverrides?: ReadonlyMap<EditablePptBlock, string>
): Array<{ op: PptxEditOp; block?: EditablePptBlock }> {
  const entries: Array<{ op: PptxEditOp; block?: EditablePptBlock }> = [];
  for (let sIdx = 0; sIdx < slides.length; sIdx += 1) {
    const slide = slides[sIdx]!;
    if (skipSlideUids?.has(slide.uid)) continue;
    const slideNumber = sIdx + 1;
    const getBase = (b: EditablePptBlock) => baselineOverrides?.get(b) ?? b.baselineText;
    const editableBlocks = slide.blocks.filter(
      (b) => !b.decorative && isEditablePptTextKind(b.kind) && getBase(b).trim()
    );
    const seenCounts = new Map<string, number>();
    const withOcc = editableBlocks.map((b) => {
      const norm = normalizeMatch(getBase(b));
      const occ = seenCounts.get(norm) ?? 0;
      seenCounts.set(norm, occ + 1);
      return { block: b, occ, base: getBase(b) };
    });
    // Emit in reverse order on the same slide so duplicate-text occurrences stay exact
    for (let i = withOcc.length - 1; i >= 0; i -= 1) {
      const { block, occ, base } = withOcc[i]!;
      if (block.text !== base) {
        entries.push({
          block,
          op: { op: "update_shape_text", slideNumber, matchText: base, occurrence: occ, newText: block.text },
        });
      }
    }
    if (slide.notes !== slide.baselineNotes) {
      entries.push({ op: { op: "update_notes", slideNumber, notes: slide.notes } });
    }
  }
  return entries;
}

function compilePptSnapshotOps(snap: PptEditSnapshot): PptxEditOp[] {
  const mergedCommitted: PptxEditOp[] = snap.committedOps.map((op) =>
    op.op === "add_slide" ? { ...op, bullets: op.bullets ? [...op.bullets] : undefined } : { ...op }
  );
  const mergedSlideUids = new Set<string>();
  const baselineOverrides = new Map<EditablePptBlock, string>();
  for (const slide of snap.slides) {
    if (typeof slide.addedOpIndex === "number") {
      const existingOp = mergedCommitted[slide.addedOpIndex];
      if (existingOp?.op === "add_slide") {
        mergedCommitted[slide.addedOpIndex] = mergeAddedSlideIntoOp(existingOp, slide);
        mergedSlideUids.add(slide.uid);
        continue;
      }
    }
    for (const b of slide.blocks) {
      if (typeof b.emittedEmptyOpIndex !== "number") continue;
      const prevOp = mergedCommitted[b.emittedEmptyOpIndex];
      if (prevOp?.op === "update_shape_text" && b.text !== b.baselineText) {
        mergedCommitted[b.emittedEmptyOpIndex] = { ...prevOp, newText: b.text };
        baselineOverrides.set(b, b.text);
      }
    }
  }
  return [
    ...mergedCommitted,
    ...collectPendingTextAndNotesEntries(snap.slides, mergedSlideUids, baselineOverrides).map((e) => e.op),
  ];
}

function flushTextEditsIntoSnapshot(snap: PptEditSnapshot, freezeSlideUid?: string): PptEditSnapshot {
  const next = cloneSnapshot(snap);
  const skipUids = new Set<string>();
  for (const s of next.slides) {
    if (typeof s.addedOpIndex === "number") {
      const existingOp = next.committedOps[s.addedOpIndex];
      if (existingOp?.op === "add_slide") {
        const mergedOp = mergeAddedSlideIntoOp(existingOp, s);
        next.committedOps[s.addedOpIndex] = mergedOp;
        skipUids.add(s.uid);
        if (freezeSlideUid === s.uid) {
          s.baselineNotes = s.notes;
          for (const b of s.blocks) {
            b.baselineText =
              !b.decorative && b.kind === "text" ? (mergedOp.bullets ?? []).join("\n") : b.text;
          }
          s.addedOpIndex = undefined;
        }
        continue;
      }
    }
    for (const b of s.blocks) {
      if (typeof b.emittedEmptyOpIndex !== "number") continue;
      const prevOp = next.committedOps[b.emittedEmptyOpIndex];
      if (prevOp?.op === "update_shape_text" && b.text !== b.baselineText) {
        next.committedOps[b.emittedEmptyOpIndex] = { ...prevOp, newText: b.text };
        b.baselineText = b.text;
        if (b.text.trim()) b.emittedEmptyOpIndex = undefined;
      }
      if (freezeSlideUid === s.uid) b.emittedEmptyOpIndex = undefined;
    }
  }
  const pending = collectPendingTextAndNotesEntries(next.slides, skipUids);
  if (pending.length > 0) {
    for (const item of pending) {
      const opIndex = next.committedOps.length;
      next.committedOps.push(item.op);
      if (item.block && item.op.op === "update_shape_text") {
        item.block.emittedEmptyOpIndex = !item.op.newText.trim() ? opIndex : undefined;
      }
    }
    for (const s of next.slides) {
      if (skipUids.has(s.uid)) continue;
      s.baselineNotes = s.notes;
      for (const b of s.blocks) {
        b.baselineText = b.text;
        if (freezeSlideUid === s.uid) b.emittedEmptyOpIndex = undefined;
      }
    }
  }
  return next;
}

function renumberSlides(slides: EditablePptSlide[]): void {
  slides.forEach((s, idx) => {
    s.slideNumber = idx + 1;
  });
}

export interface PptLightweightEditorProps {
  relativePath: string;
  displayName: string;
  filePath: string;
  projectRoot: string;
  slides: PptSlidePreview[];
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
  slides,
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
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const onDirtyChangeRef = useRef(onDirtyChange);
  onDirtyChangeRef.current = onDirtyChange;

  useEffect(() => {
    setHistory(createInitialPptHistory(slides, initialSlideIndex));
    setSaveError("");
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
      const next = cloneSnapshot(prev.current);
      const s = next.slides[next.activeIndex];
      if (!s) return prev;
      updater(s);
      const recordUndo = prev.lastCoalesceKey !== coalesceKey;
      return {
        current: next,
        undoStack: recordUndo ? [...prev.undoStack.slice(-49), cloneSnapshot(prev.current)] : prev.undoStack,
        redoStack: [],
        lastCoalesceKey: coalesceKey,
      };
    });
    setSaveError("");
  }, []);

  const applyStructuralOp = useCallback(
    (mutator: (next: PptEditSnapshot) => void, freezeSlideUid?: string) => {
      setHistory((prev) => {
        const flushed = flushTextEditsIntoSnapshot(prev.current, freezeSlideUid);
        mutator(flushed);
        renumberSlides(flushed.slides);
        return {
          current: flushed,
          undoStack: [...prev.undoStack.slice(-49), cloneSnapshot(prev.current)],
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

  const handleDuplicateSlide = useCallback(() => {
    if (!currentSlide) return;
    applyStructuralOp((snap) => {
      const targetNo = snap.activeIndex + 1;
      const src = snap.slides[snap.activeIndex];
      if (!src) return;
      snap.committedOps.push({ op: "duplicate_slide", slideNumber: targetNo });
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
      snap.slides.splice(snap.activeIndex + 1, 0, copy);
      snap.activeIndex = snap.activeIndex + 1;
    }, currentSlide.uid);
  }, [applyStructuralOp, currentSlide]);

  const handleMoveSlide = useCallback(
    (delta: -1 | 1) => {
      if (!currentSlide) return;
      const targetIdx = slideIdx + delta;
      if (targetIdx < 0 || targetIdx >= currentSlides.length) return;
      applyStructuralOp((snap) => {
        const fromSlide = snap.activeIndex + 1;
        const toSlide = targetIdx + 1;
        snap.committedOps.push({ op: "move_slide", fromSlide, toSlide });
        const [moved] = snap.slides.splice(snap.activeIndex, 1);
        if (moved) snap.slides.splice(targetIdx, 0, moved);
        snap.activeIndex = targetIdx;
      });
    },
    [applyStructuralOp, currentSlide, currentSlides.length, slideIdx]
  );

  const handleDeleteSlide = useCallback(() => {
    if (!currentSlide || currentSlides.length <= 1) return;
    applyStructuralOp((snap) => {
      if (snap.slides.length <= 1) return;
      const targetNo = snap.activeIndex + 1;
      snap.committedOps.push({ op: "delete_slide", slideNumber: targetNo });
      snap.slides.splice(snap.activeIndex, 1);
      snap.activeIndex = Math.max(0, Math.min(snap.slides.length - 1, snap.activeIndex));
    });
  }, [applyStructuralOp, currentSlide, currentSlides.length]);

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
      });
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

  const slideNavCapsule = (
    <div className="vl-capsule-view pdf-page-capsule" role="group" aria-label={t("sf.office.slideNavAria")}>
      <button
        type="button"
        className="vl-capsule-view-btn"
        disabled={slideIdx <= 0}
        onClick={() => setActiveIndex(slideIdx - 1)}
        title={t("sf.office.prevSlide")}
        aria-label={t("sf.office.prevSlide")}
      >
        <ChevronLeft size={13} />
      </button>
      <span className="dp-zoom-label">
        {currentSlide ? currentSlide.slideNumber : 0} / {currentSlides.length}
      </span>
      <button
        type="button"
        className="vl-capsule-view-btn"
        disabled={slideIdx >= currentSlides.length - 1}
        onClick={() => setActiveIndex(slideIdx + 1)}
        title={t("sf.office.nextSlide")}
        aria-label={t("sf.office.nextSlide")}
      >
        <ChevronRight size={13} />
      </button>
    </div>
  );

  const toolbarItems: ToolbarActionItem[] = [
    ...(!compact
      ? [
          {
            id: "ppt-edit-nav",
            label: t("sf.office.slideProgress", {
              current: currentSlide ? currentSlide.slideNumber : 0,
              total: currentSlides.length,
            }),
            icon: <ChevronRight size={14} />,
            priority: 5,
            control: slideNavCapsule,
            submenu: [
              {
                id: "ppt-edit-prev",
                label: t("sf.office.prevSlide"),
                icon: <ChevronLeft size={14} />,
                disabled: slideIdx <= 0,
                onSelect: () => setActiveIndex(slideIdx - 1),
              },
              {
                id: "ppt-edit-next",
                label: t("sf.office.nextSlide"),
                icon: <ChevronRight size={14} />,
                disabled: slideIdx >= currentSlides.length - 1,
                onSelect: () => setActiveIndex(slideIdx + 1),
              },
            ],
          },
        ]
      : []),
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
          </span>
          {compact && currentSlides.length > 0 && slideNavCapsule}
        </div>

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

      <div
        className={`${editStyles.editSubbar}${compact ? ` ${editStyles.editSubbarCompact}` : ""}`}
        role="toolbar"
        aria-label={t("sf.officeEdit.pptx.slideActionsAria")}
      >
        <div className={editStyles.editGroup}>
          <button
            type="button"
            className={`${editStyles.editBtn} ${editStyles.editBtnIcon}`}
            disabled={history.undoStack.length === 0 || saving}
            title={t("sf.officeEdit.undo")}
            aria-label={t("sf.officeEdit.undo")}
            onClick={handleUndo}
          >
            <Undo2 size={13} />
          </button>
          <button
            type="button"
            className={`${editStyles.editBtn} ${editStyles.editBtnIcon}`}
            disabled={history.redoStack.length === 0 || saving}
            title={t("sf.officeEdit.redo")}
            aria-label={t("sf.officeEdit.redo")}
            onClick={handleRedo}
          >
            <Redo2 size={13} />
          </button>
        </div>

        <span className={editStyles.editDivider} aria-hidden="true" />

        <div className={editStyles.editGroup}>
          <button type="button" className={editStyles.editBtn} disabled={saving} onClick={handleAddSlide}>
            <Plus size={12} />
            <span>{t("sf.officeEdit.pptx.addSlide")}</span>
          </button>
          <button
            type="button"
            className={editStyles.editBtn}
            disabled={!currentSlide || saving}
            onClick={handleDuplicateSlide}
          >
            <CopyPlus size={12} />
            <span>{t("sf.officeEdit.pptx.duplicateSlide")}</span>
          </button>
          <button
            type="button"
            className={editStyles.editBtn}
            disabled={slideIdx <= 0 || saving}
            onClick={() => handleMoveSlide(-1)}
          >
            <MoveLeft size={12} />
            <span>{t("sf.officeEdit.pptx.movePrev")}</span>
          </button>
          <button
            type="button"
            className={editStyles.editBtn}
            disabled={slideIdx >= currentSlides.length - 1 || saving}
            onClick={() => handleMoveSlide(1)}
          >
            <MoveRight size={12} />
            <span>{t("sf.officeEdit.pptx.moveNext")}</span>
          </button>
          <button
            type="button"
            className={`${editStyles.editBtn} ${editStyles.editBtnDanger}`}
            disabled={currentSlides.length <= 1 || saving}
            onClick={handleDeleteSlide}
          >
            <Trash2 size={12} />
            <span>{t("sf.officeEdit.pptx.deleteSlide")}</span>
          </button>
        </div>

        {unsavedCount > 0 && (
          <span className={editStyles.editStatusBadge}>
            {t("sf.officeEdit.unsavedCount", { count: unsavedCount })}
          </span>
        )}
      </div>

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

      {currentSlides.length > 0 && (
        <div className="ppt-filmstrip">
          {currentSlides.map((s, idx) => (
            <button
              type="button"
              key={s.uid}
              className={`ppt-thumb ${idx === slideIdx ? "active" : ""}`}
              onClick={() => setActiveIndex(idx)}
              title={s.title}
            >
              <PptSlideThumbSwatch slide={s} />
              <span className="ppt-thumb-num">{s.slideNumber}</span>
              <span className="ppt-thumb-title">{s.title}</span>
            </button>
          ))}
        </div>
      )}

      <div className="ppt-stage-scroll">
        {!currentSlide ? (
          <div className="space-empty">{t("sf.office.pptEmpty")}</div>
        ) : (
          <div className={editStyles.pptEditCanvas}>
            {visibleBlocks.length === 0 ? (
              <div className="space-empty">{t("sf.office.slideNoTextOrTable")}</div>
            ) : (
              visibleBlocks.map((block, bIdx) => (
                <div key={block.id} className={editStyles.pptEditBlockCard}>
                  <div className={editStyles.pptEditBlockHeader}>
                    <span className={editStyles.wordKindBadge}>
                      #{bIdx + 1} ·{" "}
                      {block.kind === "title"
                        ? t("sf.officeEdit.pptx.titleBadge")
                        : block.kind === "table"
                          ? t("sf.officeEdit.docx.tableBadge")
                          : t("sf.officeEdit.pptx.textBadge")}
                    </span>
                  </div>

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
                      className={`${editStyles.pptEditTextarea}${
                        block.kind === "title" ? ` ${editStyles.pptEditTextareaTitle}` : ""
                      }`}
                      rows={Math.max(2, Math.min(8, block.text.split("\n").length + 1))}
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
              <div className={editStyles.pptReadOnlyHint}>{t("sf.officeEdit.pptx.tableReadOnlyHint")}</div>
            )}

            <div className="ppt-notes-card">
              <div className="ppt-notes-head">
                <StickyNote size={12} />
                <span>{t("sf.office.speakerNotes", { page: currentSlide.slideNumber })}</span>
              </div>
              <textarea
                className={editStyles.pptNotesEditor}
                rows={3}
                value={currentSlide.notes}
                placeholder={t("sf.officeEdit.pptx.notesPlaceholder", { page: currentSlide.slideNumber })}
                onChange={(e) => {
                  const nextNotes = e.target.value;
                  updateTextField((sl) => {
                    sl.notes = nextNotes;
                  }, `notes:${currentSlide.uid}`);
                }}
              />
            </div>
          </div>
        )}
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
            <span className={editStyles.editStatusBadge}>{t("sf.officeEdit.saving")}</span>
          ) : unsavedCount > 0 ? (
            <span className={editStyles.editStatusBadge}>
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
