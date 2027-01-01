import type { PptSlidePreview } from "@veloom/shared";
import {
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Loader2,
  Presentation,
  StickyNote,
  X,
} from "lucide-react";
import type React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatIpcError } from "../app/ErrorMessages.js";
import { isImeComposing } from "../app/ImeGuard.js";
import { useT } from "../app/UseLocale.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import { CanvasPageDock } from "./CanvasPageDock.js";
import { confirmAction } from "./ConfirmDialog.js";
import railStyles from "./DocumentThumbRail.module.css";
import { ResponsiveToolbarActions, type ToolbarActionItem } from "./EditorTools.js";
import { useFloatingToast } from "./FloatingToast.js";
import { OfficeFindReplaceBar } from "./OfficeFindReplaceBar.js";
import editStyles from "./OfficeLightweightEditor.module.css";
import {
  applyPptTableCellChange,
  clonePptSnapshot,
  compilePptSnapshotOps,
  createInitialPptHistory,
  type EditablePptSlide,
  editableSlideToPreview,
  flushPptTextEditsIntoSnapshot,
  nextPptUid,
  type PptEditHistory,
  type PptEditSnapshot,
  renumberPptSlides,
} from "./PptEditHelpers.js";
import { PptEditToolbar } from "./PptEditToolbar.js";
import { PptOutlineEditCard } from "./PptOutlineEditCard.js";
import { PptSlideCanvas } from "./PptSlideCanvas.js";
import { PptSlideThumbRail } from "./PptSlideThumbRail.js";
import { usePptFindReplace } from "./UsePptFindReplace.js";

const MAX_PPT_IMAGE_BYTES = 8 * 1024 * 1024;
const ALLOWED_PPT_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp"]);

function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}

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
  const toast = useFloatingToast();
  const [history, setHistory] = useState<PptEditHistory>(() =>
    createInitialPptHistory(slides, initialSlideIndex)
  );
  const [railOpen, setRailOpen] = useState(!compact);
  const [notesOpen, setNotesOpen] = useState(!compact);
  const [editSurface, setEditSurface] = useState<"canvas" | "outline">("canvas");
  const [canvasZoom, setCanvasZoom] = useState(1);
  const [canvasFitMode, setCanvasFitMode] = useState(true);
  const [stageDims, setStageDims] = useState({ w: 0, h: 0 });
  const [wrapWidth, setWrapWidth] = useState(0);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const pendingImageBlockIdRef = useRef<string | null>(null);
  const revisionRef = useRef<string | null>(revision ?? null);
  // Only a freshly loaded draft may adopt a new base revision. A conflict or
  // partially applied batch must not authorize replaying this draft on top.
  const onDirtyChangeRef = useRef(onDirtyChange);
  onDirtyChangeRef.current = onDirtyChange;

  useEffect(() => {
    setRailOpen(!compact);
  }, [compact]);

  useEffect(() => {
    const stageEl = stageRef.current;
    const wrapEl = wrapRef.current;
    if (!stageEl && !wrapEl) return;
    const sync = () => {
      if (stageEl) setStageDims({ w: stageEl.clientWidth, h: stageEl.clientHeight });
      if (wrapEl) setWrapWidth(wrapEl.clientWidth);
    };
    sync();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(sync);
    if (stageEl) ro.observe(stageEl);
    if (wrapEl) ro.observe(wrapEl);
    return () => ro.disconnect();
  }, []);

  const initSeedRef = useRef({ slides, initialSlideIndex, revision });
  initSeedRef.current = { slides, initialSlideIndex, revision };
  const prevFilePathRef = useRef(filePath);
  useEffect(() => {
    if (prevFilePathRef.current === filePath) return;
    prevFilePathRef.current = filePath;
    const seed = initSeedRef.current;
    setHistory(createInitialPptHistory(seed.slides, seed.initialSlideIndex));
    setSaveError("");
    revisionRef.current = seed.revision ?? null;
  }, [filePath]);

  const currentSlides = history.current.slides;
  const slideIdx = Math.max(0, Math.min(currentSlides.length - 1, history.current.activeIndex));
  const currentSlide = currentSlides[slideIdx];

  const allOps = useMemo(() => compilePptSnapshotOps(history.current), [history.current]);
  const unsavedCount = allOps.length;
  const isDirty = unsavedCount > 0;

  useEffect(() => {
    if (isDirty || !revision || revisionRef.current === revision) return;
    revisionRef.current = revision;
    setHistory(createInitialPptHistory(slides, slideIdx));
  }, [isDirty, revision, slideIdx, slides]);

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
            box: { x: 0.07, y: 0.09, w: 0.86, h: 0.16 },
            editable: true,
          },
          {
            id: `${nextPptUid()}-body`,
            kind: "text",
            text: newBody,
            baselineText: newBody,
            box: { x: 0.07, y: 0.29, w: 0.86, h: 0.56 },
            editable: true,
          },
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

  const handleSave = useCallback(
    async (saveAsCopy = false) => {
      if (saving || allOps.length === 0) return;
      setSaving(true);
      setSaveError("");
      try {
        const res = await getVeloomClient().files.editOffice({
          kind: "pptx",
          filePath,
          projectRoot,
          ops: allOps,
          ...(saveAsCopy ? { saveAsCopy: true } : {}),
          ...(revisionRef.current ? { expectedRevision: revisionRef.current } : {}),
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
        if (saveAsCopy) {
          toast.success(t("sf.officeEdit.savedCopy", { path: res.relativePath || res.path || "" }));
          return;
        }
        onDirtyChangeRef.current?.(false);
        await onSaved(slideIdx);
      } catch (err) {
        setSaveError(formatIpcError(err, t("sf.officeEdit.saveFailed")));
      } finally {
        setSaving(false);
      }
    },
    [allOps, filePath, onSaved, projectRoot, saving, slideIdx, t, toast]
  );

  const find = usePptFindReplace({
    currentSnapshot: history.current,
    currentSlides,
    slideIdx,
    setActiveIndex,
    setNotesOpen,
    setHistory,
    onClearError: () => setSaveError(""),
  });

  const handleRequestReplaceImage = useCallback((blockId: string) => {
    pendingImageBlockIdRef.current = blockId;
    if (imageInputRef.current) {
      imageInputRef.current.value = "";
      imageInputRef.current.click();
    }
  }, []);

  const handleImageFilePicked = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      const blockId = pendingImageBlockIdRef.current;
      pendingImageBlockIdRef.current = null;
      if (!file || !blockId || !currentSlide) return;
      if (!ALLOWED_PPT_IMAGE_MIMES.has(file.type)) {
        setSaveError(t("sf.officeEdit.pptx.invalidImageType"));
        return;
      }
      if (file.size > MAX_PPT_IMAGE_BYTES) {
        setSaveError(t("sf.officeEdit.pptx.imageTooLarge"));
        return;
      }
      const targetSlideUid = currentSlide.uid;
      const reader = new FileReader();
      reader.onload = () => {
        const result = typeof reader.result === "string" ? reader.result : "";
        const comma = result.indexOf(",");
        if (comma < 0) return;
        const dataBase64 = result.slice(comma + 1);
        const mimeType = file.type as "image/png" | "image/jpeg" | "image/webp";
        const coalesceKey = `img:${targetSlideUid}:${blockId}:${Date.now()}`;
        setHistory((prev) => {
          const next = clonePptSnapshot(prev.current);
          const sl = next.slides.find((s) => s.uid === targetSlideUid);
          if (!sl) return prev;
          const target = sl.blocks.find((b) => b.id === blockId);
          if (!target || target.kind !== "image") return prev;
          target.imageDataUrl = result;
          target.pendingImageReplace = { dataBase64, mimeType };
          return {
            current: next,
            undoStack: [...prev.undoStack.slice(-49), clonePptSnapshot(prev.current)],
            redoStack: [],
            lastCoalesceKey: coalesceKey,
          };
        });
        setSaveError("");
      };
      reader.readAsDataURL(file);
    },
    [currentSlide, t]
  );

  const handleTableCellChange = useCallback(
    (blockId: string, rowIndex: number, colIndex: number, nextVal: string) => {
      if (!currentSlide) return;
      updateTextField((sl) => {
        applyPptTableCellChange(sl, blockId, rowIndex, colIndex, nextVal);
      }, `tbl:${currentSlide.uid}:${blockId}:${rowIndex}:${colIndex}`);
    },
    [currentSlide, updateTextField]
  );

  const toolbarItems: ToolbarActionItem[] = [
    {
      id: "ppt-save-copy",
      label: t("sf.officeEdit.saveAsCopy"),
      icon: <Copy size={14} />,
      menuOnly: true,
      disabled: saving || unsavedCount === 0,
      onSelect: () => {
        void handleSave(true);
      },
    },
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
  const editableBlockIds = useMemo(() => {
    const ids = new Set<string>();
    if (!currentSlide) return ids;
    for (const b of currentSlide.blocks) {
      if (b.editable) ids.add(b.id);
    }
    return ids;
  }, [currentSlide]);

  const currentSlidePreview = useMemo(
    () => (currentSlide ? editableSlideToPreview(currentSlide) : null),
    [currentSlide]
  );

  const isNarrowOrMedium = compact || (wrapWidth > 0 && wrapWidth < 920);
  const stageBaseW = stageDims.w > 0 ? Math.min(960, Math.max(280, stageDims.w - (compact ? 24 : 44))) : 880;
  const dockClearance = compact ? 68 : 88;
  const stageAvailH = stageDims.h > 0 ? Math.max(160, stageDims.h - dockClearance) : 0;
  const fitZoom =
    editSurface === "canvas" && stageAvailH > 0
      ? Math.max(0.38, Math.min(1, Number(((stageAvailH * aspectRatio) / stageBaseW).toFixed(2))))
      : 1;
  const activeZoom = canvasFitMode ? fitZoom : canvasZoom;
  const canvasDisplayWidth =
    editSurface === "canvas" && stageDims.w > 0 ? Math.round(stageBaseW * activeZoom) : undefined;

  const handleCanvasBlockTextChange = useCallback(
    (blockId: string, nextVal: string) => {
      if (!currentSlide) return;
      updateTextField((sl) => {
        const target = sl.blocks.find((b) => b.id === blockId);
        if (!target) return;
        target.text = nextVal;
        if (target.kind === "title") {
          sl.title = nextVal.split("\n")[0]?.trim() || sl.title;
        }
      }, `blk:${currentSlide.uid}:${blockId}`);
    },
    [currentSlide, updateTextField]
  );

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      setCanvasFitMode(false);
      const delta = e.deltaY < 0 ? 0.12 : -0.12;
      setCanvasZoom((prev) =>
        Math.max(0.45, Math.min(2, Number(((canvasFitMode ? fitZoom : prev) + delta).toFixed(2))))
      );
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [canvasFitMode, fitZoom]);

  return (
    <div
      ref={wrapRef}
      className={`office-wrap${compact ? " compact" : ""}`}
      tabIndex={-1}
      onKeyDown={(e) => {
        if (isImeComposing(e)) return;
        const mod = e.metaKey || e.ctrlKey;
        const lower = e.key.toLowerCase();
        if (mod && (lower === "f" || lower === "h")) {
          e.preventDefault();
          find.openFind();
          return;
        }
        if (mod && lower === "s") {
          e.preventDefault();
          void handleSave(false);
          return;
        }
        if (
          mod &&
          lower === "z" &&
          document.activeElement?.tagName !== "TEXTAREA" &&
          document.activeElement?.tagName !== "INPUT"
        ) {
          e.preventDefault();
          if (e.shiftKey) handleRedo();
          else handleUndo();
          return;
        }
        if (isEditableKeyboardTarget(e.target) || currentSlides.length === 0) return;
        if (e.key === "ArrowLeft" || e.key === "PageUp") {
          if (slideIdx > 0) {
            e.preventDefault();
            setActiveIndex(slideIdx - 1);
          }
        } else if (e.key === "ArrowRight" || e.key === "PageDown") {
          if (slideIdx < currentSlides.length - 1) {
            e.preventDefault();
            setActiveIndex(slideIdx + 1);
          }
        } else if (e.key === "Home") {
          e.preventDefault();
          setActiveIndex(0);
        } else if (e.key === "End") {
          e.preventDefault();
          setActiveIndex(currentSlides.length - 1);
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

        <PptEditToolbar
          canUndo={history.undoStack.length > 0}
          canRedo={history.redoStack.length > 0}
          hasCurrentSlide={Boolean(currentSlide)}
          canDeleteSlide={currentSlides.length > 1}
          saving={saving}
          findOpen={find.findOpen}
          editSurface={editSurface}
          notesOpen={notesOpen}
          onUndo={handleUndo}
          onRedo={handleRedo}
          onToggleFind={find.toggleFind}
          onAddSlide={handleAddSlide}
          onDuplicateSlide={handleDuplicateSlide}
          onDeleteSlide={handleDeleteSlide}
          onToggleSurface={() => setEditSurface((s) => (s === "canvas" ? "outline" : "canvas"))}
          onToggleNotes={() => setNotesOpen((v) => !v)}
        />

        <div className="editor-header-actions">
          <ResponsiveToolbarActions
            items={toolbarItems}
            primary={
              <button
                type="button"
                className="vl-capsule-pill vl-capsule-primary"
                disabled={saving || unsavedCount === 0}
                title={t("sf.officeEdit.saveTitle")}
                onClick={() => void handleSave(false)}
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

      <input
        ref={imageInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp"
        hidden
        onChange={handleImageFilePicked}
      />

      <div className={railStyles.workspaceSplit}>
        {isNarrowOrMedium && railOpen && currentSlides.length > 0 && (
          <button
            type="button"
            className={railStyles.drawerBackdrop}
            aria-label={t("sf.office.toggleThumbRail")}
            onClick={() => setRailOpen(false)}
          />
        )}

        {railOpen && currentSlides.length > 0 && (
          <PptSlideThumbRail
            slides={currentSlides.map((s) => ({
              key: s.uid,
              slideNumber: s.slideNumber,
              title: s.title,
              snippet: s.blocks.find((b) => !b.decorative && b.kind === "text")?.text.split("\n")[0] ?? "",
              background: s.background,
              slidePreview: editableSlideToPreview(s),
            }))}
            activeIndex={slideIdx}
            aspectRatio={aspectRatio}
            compact={compact}
            overlay={isNarrowOrMedium}
            editable
            saving={saving}
            onSelect={(idx) => {
              setActiveIndex(idx);
              if (isNarrowOrMedium) setRailOpen(false);
            }}
            onClose={() => setRailOpen(false)}
            onReorder={handleReorderSlide}
            onDuplicate={handleDuplicateSlideAt}
            onDelete={handleDeleteSlideAt}
            onAddSlide={handleAddSlide}
          />
        )}

        <div className={railStyles.stageColumn}>
          {find.findOpen && (
            <OfficeFindReplaceBar
              compact={compact}
              query={find.findQuery}
              onQueryChange={find.setFindQuery}
              matchCount={find.matchCount}
              activeMatchIdx={find.activeMatchIdx}
              onPrev={find.prevMatch}
              onNext={find.nextMatch}
              onClose={() => find.setFindOpen(false)}
              showReplace
              replaceValue={find.replaceValue}
              onReplaceValueChange={find.setReplaceValue}
              onReplaceCurrent={find.handleReplaceCurrent}
              onReplaceAll={find.handleReplaceAll}
              optionLabel={t("sf.officeEdit.pptx.includeNotesSearch")}
              optionChecked={find.includeNotesSearch}
              onOptionChange={find.setIncludeNotesSearch}
              busy={saving}
              focusNonce={find.findFocusNonce}
            />
          )}

          {saveError && (
            <div
              className={`${editStyles.editErrorBanner}${currentSlides.length > 0 ? ` ${editStyles.editErrorBannerAboveDock}` : ""}`}
              role="alert"
            >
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

          <div className="ppt-stage-scroll" ref={stageRef}>
            {!currentSlide || !currentSlidePreview ? (
              <div className="space-empty">{t("sf.office.pptEmpty")}</div>
            ) : editSurface === "canvas" ? (
              <PptSlideCanvas
                slide={currentSlidePreview}
                aspectRatio={aspectRatio}
                displayWidth={canvasDisplayWidth}
                editable
                editableBlockIds={editableBlockIds}
                textPlaceholder={t("sf.officeEdit.pptx.textPlaceholder")}
                onBlockTextChange={handleCanvasBlockTextChange}
                onTableCellChange={handleTableCellChange}
                onReplaceImage={handleRequestReplaceImage}
              />
            ) : (
              <PptOutlineEditCard
                slide={currentSlide}
                totalSlides={currentSlides.length}
                visibleBlocks={visibleBlocks}
                compact={compact}
                zoom={activeZoom}
                onBlockTextChange={handleCanvasBlockTextChange}
                onTableCellChange={handleTableCellChange}
                onReplaceImage={handleRequestReplaceImage}
              />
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
                zoom: activeZoom,
                minZoom: 0.45,
                maxZoom: 2,
                fitActive: canvasFitMode,
                onZoomIn: () => {
                  setCanvasFitMode(false);
                  setCanvasZoom(Math.min(2, Number((activeZoom + 0.15).toFixed(2))));
                },
                onZoomOut: () => {
                  setCanvasFitMode(false);
                  setCanvasZoom(Math.max(0.45, Number((activeZoom - 0.15).toFixed(2))));
                },
                onReset: () => {
                  setCanvasFitMode(false);
                  setCanvasZoom(1);
                },
                onFit: () => {
                  setCanvasFitMode(true);
                  setCanvasZoom(fitZoom);
                },
              }}
            />
          )}
        </div>
      </div>

      {/* Dedicated Docked Speaker Notes Drawer (Cleanly below stage, zero dock overlap) */}
      {currentSlide && (
        <section
          className={editStyles.pptNotesDock}
          aria-label={t("sf.office.speakerNotes", { page: currentSlide.slideNumber })}
        >
          <button
            type="button"
            className={editStyles.pptNotesDockHead}
            aria-expanded={notesOpen}
            onClick={() => setNotesOpen((v) => !v)}
          >
            <span className={editStyles.pptNotesToggleLeft}>
              <StickyNote size={12} />
              <span>{t("sf.office.speakerNotes", { page: currentSlide.slideNumber })}</span>
              {!notesOpen && currentSlide.notes.trim() && (
                <span className={editStyles.pptNotesDockSummary}>— {currentSlide.notes}</span>
              )}
            </span>
            {notesOpen ? <ChevronDown size={13} /> : <ChevronUp size={13} />}
          </button>
          {notesOpen && (
            <div className={editStyles.pptNotesDockBody}>
              <textarea
                className={editStyles.pptNotesEditor}
                rows={2}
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
        </section>
      )}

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
          ) : editSurface === "canvas" && !compact ? (
            t("sf.officeEdit.pptx.inCanvasHint")
          ) : (
            t("sf.officeEdit.cleanStatus")
          )}
        </span>
      </footer>
    </div>
  );
}
