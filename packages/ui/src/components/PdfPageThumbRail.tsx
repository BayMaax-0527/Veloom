import {
  ArrowDown,
  ArrowUp,
  Check,
  FileOutput,
  FilePlus2,
  GripVertical,
  Loader2,
  RotateCcw,
  RotateCw,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import type * as pdfjsLib from "pdfjs-dist";
import type React from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useT } from "../app/UseLocale.js";
import railStyles from "./DocumentThumbRail.module.css";
import { isPageInSlidingWindow, PDF_THUMB_WINDOW_RADIUS } from "./PdfAnchorHelpers.js";
import extras from "./PdfWorkbenchExtras.module.css";
import { updateThumbnailPageSelection } from "./ScopedPreviewSelection.js";

export interface PdfDraftPageItem {
  origPage: number;
  rotation: number;
}

function PdfThumbCanvas({
  pdfDoc,
  activeDocRef,
  origPage,
  inThumbWindow,
  rotation,
}: {
  pdfDoc: pdfjsLib.PDFDocumentProxy;
  activeDocRef?: React.RefObject<pdfjsLib.PDFDocumentProxy | null>;
  origPage: number;
  inThumbWindow: boolean;
  rotation: number;
}) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const pageRef = useRef<pdfjsLib.PDFPageProxy | null>(null);
  const taskRef = useRef<pdfjsLib.RenderTask | null>(null);
  const [visible, setVisible] = useState(inThumbWindow && origPage <= 6);
  const [rendered, setRendered] = useState(false);

  useEffect(() => {
    if (!inThumbWindow) {
      setVisible(false);
      return;
    }
    const el = wrapRef.current;
    if (!el || typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        setVisible(entries.some((entry) => entry.isIntersecting));
      },
      { rootMargin: "240px 0px" }
    );
    io.observe(el);
    return () => io.disconnect();
  }, [inThumbWindow]);

  const shouldRenderThumb = inThumbWindow && visible;

  useEffect(() => {
    const releaseThumb = () => {
      if (taskRef.current) {
        try {
          taskRef.current.cancel();
        } catch {
          // ignore
        }
        taskRef.current = null;
      }
      const canvas = canvasRef.current;
      if (canvas) {
        canvas.width = 0;
        canvas.height = 0;
      }
      if (pageRef.current) {
        try {
          pageRef.current.cleanup();
        } catch {
          // ignore
        }
        pageRef.current = null;
      }
      setRendered(false);
    };

    if (!shouldRenderThumb) {
      releaseThumb();
      return;
    }
    if (activeDocRef && activeDocRef.current !== pdfDoc) return;
    let cancelled = false;
    setRendered(false);

    void (async () => {
      try {
        const page = await pdfDoc.getPage(origPage);
        if (cancelled || (activeDocRef && activeDocRef.current !== pdfDoc)) {
          try {
            page.cleanup();
          } catch {
            // ignore
          }
          return;
        }
        pageRef.current = page;
        const base = page.getViewport({ scale: 1 });
        const targetCssW = 148;
        const cssScale = Math.max(0.12, Math.min(0.45, targetCssW / Math.max(1, base.width)));
        const dpr = Math.min(2, window.devicePixelRatio || 1);
        const vp = page.getViewport({ scale: cssScale * dpr });
        const canvas = canvasRef.current;
        if (!canvas) return;
        const ctx = canvas.getContext("2d");
        if (!ctx) return;
        canvas.width = Math.max(1, Math.floor(vp.width));
        canvas.height = Math.max(1, Math.floor(vp.height));
        const task = page.render({ canvasContext: ctx, viewport: vp, canvas });
        taskRef.current = task;
        await task.promise;
        if (!cancelled && taskRef.current === task) {
          taskRef.current = null;
          setRendered(true);
        }
      } catch {
        // Non-fatal: placeholder fallback remains visible
      }
    })();

    return () => {
      cancelled = true;
      releaseThumb();
    };
  }, [shouldRenderThumb, pdfDoc, activeDocRef, origPage]);

  const isLandscapeRot = rotation % 180 === 90;
  const rotStyle: React.CSSProperties | undefined =
    rotation !== 0
      ? { transform: `rotate(${rotation}deg)${isLandscapeRot ? " scale(0.76)" : ""}` }
      : undefined;

  return (
    <div
      ref={wrapRef}
      className={`${railStyles.pdfThumbPageBox} ${railStyles.pdfThumbPageBoxCanvas}`}
      data-pdf-real-thumb={rendered ? "true" : "loading"}
    >
      <canvas ref={canvasRef} className={railStyles.pdfThumbCanvas} style={rotStyle} />
      {!rendered && (
        <span className={railStyles.pdfThumbPageNum} style={{ position: "absolute" }}>
          P{origPage}
        </span>
      )}
    </div>
  );
}

export interface PdfPageThumbRailProps {
  numPages: number;
  currentPage: number;
  pdfDoc?: pdfjsLib.PDFDocumentProxy | null;
  activeDocRef?: React.RefObject<pdfjsLib.PDFDocumentProxy | null>;
  compact?: boolean;
  overlay?: boolean;
  editable?: boolean;
  saving?: boolean;
  reloadNonce?: number;
  draft?: PdfDraftPageItem[];
  onDraftChange?: React.Dispatch<React.SetStateAction<PdfDraftPageItem[]>>;
  onDirtyChange?: (hasChanges: boolean) => void;
  onJumpPage: (page: number) => void;
  onApply: (opts: {
    order: number[];
    deletePages: number[];
    rotations: Record<string, number>;
  }) => Promise<boolean>;
  onExtract: (pages: number[]) => Promise<boolean>;
  canMerge?: boolean;
  onMerge: () => Promise<boolean>;
  onReferencePages?: (pages: number[]) => void;
  onSelectedPagesChange?: (pages: number[]) => void;
  onClose: () => void;
}

/**
 * Collapsible left page thumbnail rail for PDF preview and edit modes.
 * In edit mode supports direct HTML5 drag-and-drop reordering alongside hover
 * Up/Down/Rotate/Delete controls, extract checkboxes, and sticky footer actions.
 */
export function PdfPageThumbRail({
  numPages,
  currentPage,
  pdfDoc = null,
  activeDocRef,
  compact = false,
  overlay = false,
  editable = true,
  saving = false,
  reloadNonce = 0,
  draft: controlledDraft,
  onDraftChange,
  onDirtyChange,
  onJumpPage,
  onApply,
  onExtract,
  canMerge = true,
  onMerge,
  onReferencePages,
  onSelectedPagesChange,
  onClose,
}: PdfPageThumbRailProps) {
  const { t } = useT();
  const listRef = useRef<HTMLDivElement | null>(null);
  const isControlled = controlledDraft !== undefined && onDraftChange !== undefined;
  const [internalDraft, setInternalDraft] = useState<PdfDraftPageItem[]>(() =>
    Array.from({ length: numPages }, (_, i) => ({ origPage: i + 1, rotation: 0 }))
  );
  const draft = isControlled ? controlledDraft : internalDraft;
  const setDraft = isControlled ? onDraftChange : setInternalDraft;
  const [selectedSet, setSelectedSet] = useState<Set<number>>(new Set());
  const [multiSelectedPages, setMultiSelectedPages] = useState<number[]>([]);
  const multiAnchorRef = useRef<number | null>(null);
  const onSelectedPagesChangeRef = useRef(onSelectedPagesChange);
  onSelectedPagesChangeRef.current = onSelectedPagesChange;
  const [dragFromIdx, setDragFromIdx] = useState<number | null>(null);
  const [dropTarget, setDropTarget] = useState<{ index: number; pos: "before" | "after" } | null>(null);

  useEffect(() => {
    void reloadNonce;
    if (!isControlled) {
      setInternalDraft(Array.from({ length: numPages }, (_, i) => ({ origPage: i + 1, rotation: 0 })));
    }
    setSelectedSet(new Set());
    setMultiSelectedPages([]);
    multiAnchorRef.current = null;
    onSelectedPagesChangeRef.current?.([]);
    setDragFromIdx(null);
    setDropTarget(null);
  }, [isControlled, numPages, reloadNonce]);

  useEffect(() => {
    if (editable) {
      setMultiSelectedPages([]);
      onSelectedPagesChangeRef.current?.([]);
    }
  }, [editable]);

  const hasChanges = useMemo(() => {
    if (draft.length !== numPages) return true;
    return draft.some((item, idx) => item.origPage !== idx + 1 || item.rotation !== 0);
  }, [draft, numPages]);

  const onDirtyChangeRef = useRef(onDirtyChange);
  onDirtyChangeRef.current = onDirtyChange;
  useEffect(() => {
    if (!isControlled) onDirtyChangeRef.current?.(editable && hasChanges);
  }, [isControlled, editable, hasChanges]);

  useEffect(() => {
    return () => {
      if (!isControlled) onDirtyChangeRef.current?.(false);
    };
  }, [isControlled]);

  // Keep the active page thumbnail scrolled into view smoothly
  useEffect(() => {
    const activeEl = listRef.current?.querySelector<HTMLElement>(`[data-pdf-thumb-page="${currentPage}"]`);
    if (activeEl && typeof activeEl.scrollIntoView === "function") {
      activeEl.scrollIntoView({ block: "nearest" });
    }
  }, [currentPage]);

  function reorderPage(fromIdx: number, toIdx: number) {
    if (fromIdx === toIdx || fromIdx < 0 || toIdx < 0 || fromIdx >= draft.length || toIdx >= draft.length) {
      return;
    }
    setDraft((prev) => {
      const next = [...prev];
      const [moved] = next.splice(fromIdx, 1);
      if (moved) next.splice(toIdx, 0, moved);
      return next;
    });
  }

  function rotatePage(idx: number, delta = 90) {
    setDraft((prev) =>
      prev.map((item, i) => (i === idx ? { ...item, rotation: (item.rotation + delta + 360) % 360 } : item))
    );
  }

  function batchRotateSelected(delta: number) {
    if (selectedSet.size === 0) return;
    setDraft((prev) =>
      prev.map((item) =>
        selectedSet.has(item.origPage) ? { ...item, rotation: (item.rotation + delta + 360) % 360 } : item
      )
    );
  }

  function batchDeleteSelected() {
    if (selectedSet.size === 0 || draft.length <= 1) return;
    setDraft((prev) => {
      const kept = prev.filter((item) => !selectedSet.has(item.origPage));
      return kept.length >= 1 ? kept : [prev[0]!];
    });
    setSelectedSet(new Set());
  }

  function removePage(origPage: number) {
    if (draft.length <= 1) return;
    setDraft((prev) => prev.filter((item) => item.origPage !== origPage));
    setSelectedSet((prev) => {
      const next = new Set(prev);
      next.delete(origPage);
      return next;
    });
  }

  function toggleSelect(origPage: number) {
    setSelectedSet((prev) => {
      const next = new Set(prev);
      if (next.has(origPage)) next.delete(origPage);
      else next.add(origPage);
      return next;
    });
  }

  async function handleApply() {
    const keptSet = new Set(draft.map((d) => d.origPage));
    const deletePages: number[] = [];
    for (let p = 1; p <= numPages; p += 1) {
      if (!keptSet.has(p)) deletePages.push(p);
    }
    const rotations: Record<string, number> = {};
    for (const item of draft) {
      if (item.rotation !== 0) rotations[String(item.origPage)] = item.rotation;
    }
    const nextPageCount = draft.length;
    const ok = await onApply({
      order: draft.map((d) => d.origPage),
      deletePages,
      rotations,
    });
    if (ok) {
      setDraft(Array.from({ length: nextPageCount }, (_, i) => ({ origPage: i + 1, rotation: 0 })));
      setSelectedSet(new Set());
    }
  }

  const selectedOrigPages = draft.map((d) => d.origPage).filter((p) => selectedSet.has(p));
  const canDrag = editable && !saving;

  const useOverlay = compact || overlay;

  return (
    <aside
      className={`${railStyles.thumbRail}${useOverlay ? ` ${railStyles.thumbRailCompact}` : ""}`}
      aria-label={editable ? t("sf.pdf.orgTitle") : t("sf.office.thumbRailTitle")}
    >
      <div className={railStyles.railHeader}>
        <span>
          {editable ? t("sf.pdf.orgTitle") : t("sf.office.thumbRailTitle")} · {draft.length}
        </span>
        <button
          type="button"
          className="icon-btn-sm"
          title={t("sf.pdf.cancelBtn")}
          aria-label={t("sf.pdf.cancelBtn")}
          onClick={onClose}
        >
          <X size={13} />
        </button>
      </div>

      {!editable && multiSelectedPages.length > 0 && (
        <div className={railStyles.thumbMultiBar} role="region" aria-label={t("sf.office.thumbRailTitle")}>
          <button
            type="button"
            className={railStyles.thumbMultiBtn}
            onClick={() => onReferencePages?.(multiSelectedPages)}
          >
            <Sparkles size={12} aria-hidden="true" />
            <span>{t("sf.office.refSelectedPages", { count: multiSelectedPages.length })}</span>
          </button>
          <button
            type="button"
            className={railStyles.thumbMultiClear}
            title={t("sf.office.clearPageSelection")}
            aria-label={t("sf.office.clearPageSelection")}
            onClick={() => {
              setMultiSelectedPages([]);
              onSelectedPagesChange?.([]);
            }}
          >
            <X size={12} aria-hidden="true" />
          </button>
        </div>
      )}

      <div
        ref={listRef}
        className={railStyles.railList}
        role="listbox"
        aria-multiselectable={!editable ? true : undefined}
        aria-label={editable ? t("sf.pdf.orgTitle") : t("sf.office.thumbRailTitle")}
      >
        {draft.map((item, idx) => {
          const isCurrent = item.origPage === currentPage;
          const isMultiSelected = !editable && multiSelectedPages.includes(item.origPage);
          const isChecked = (editable && selectedSet.has(item.origPage)) || isMultiSelected;
          const isDragging = dragFromIdx === idx;
          const isDropBefore =
            dropTarget?.index === idx && dropTarget.pos === "before" && dragFromIdx !== idx;
          const isDropAfter = dropTarget?.index === idx && dropTarget.pos === "after" && dragFromIdx !== idx;
          const cardClasses = [
            railStyles.thumbCard,
            isCurrent ? railStyles.thumbCardActive : "",
            isChecked ? railStyles.thumbCardChecked : "",
            canDrag ? railStyles.thumbCardDraggable : "",
            isDragging ? railStyles.thumbCardDragging : "",
            isDropBefore ? railStyles.thumbCardDropBefore : "",
            isDropAfter ? railStyles.thumbCardDropAfter : "",
          ]
            .filter(Boolean)
            .join(" ");

          return (
            <div
              key={item.origPage}
              role="option"
              aria-selected={isCurrent || isMultiSelected}
              tabIndex={0}
              data-pdf-thumb-page={item.origPage}
              data-pdf-thumb-index={idx}
              data-multi-selected={isMultiSelected ? "true" : undefined}
              draggable={canDrag}
              className={cardClasses}
              title={
                canDrag ? t("sf.office.dragToReorder") : t("sf.pdf.orgPageLabel", { page: item.origPage })
              }
              onClick={(e) => {
                if (!editable && (e.shiftKey || e.metaKey || e.ctrlKey)) {
                  e.preventDefault();
                  const { nextPages, nextAnchor } = updateThumbnailPageSelection({
                    prev: multiSelectedPages,
                    anchorPage: multiAnchorRef.current,
                    currentPage,
                    clickedPage: item.origPage,
                    orderedPages: draft.map((d) => d.origPage),
                    shiftKey: e.shiftKey,
                    metaKey: e.metaKey,
                    ctrlKey: e.ctrlKey,
                  });
                  multiAnchorRef.current = nextAnchor;
                  setMultiSelectedPages(nextPages);
                  onSelectedPagesChange?.(nextPages);
                  return;
                }
                if (multiSelectedPages.length > 0) {
                  setMultiSelectedPages([]);
                  onSelectedPagesChange?.([]);
                }
                multiAnchorRef.current = item.origPage;
                onJumpPage(item.origPage);
              }}
              onKeyDown={(e) => {
                if (e.target !== e.currentTarget) return;
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  onJumpPage(item.origPage);
                }
              }}
              onDragStart={(e) => {
                if (!canDrag) return;
                setDragFromIdx(idx);
                e.dataTransfer.effectAllowed = "move";
                e.dataTransfer.setData("text/plain", String(idx));
              }}
              onDragOver={(e) => {
                if (!canDrag || dragFromIdx === null) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = "move";
                const rect = e.currentTarget.getBoundingClientRect();
                const pos: "before" | "after" = e.clientY < rect.top + rect.height / 2 ? "before" : "after";
                setDropTarget((prev) =>
                  prev && prev.index === idx && prev.pos === pos ? prev : { index: idx, pos }
                );
              }}
              onDragLeave={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                  setDropTarget((prev) => (prev?.index === idx ? null : prev));
                }
              }}
              onDrop={(e) => {
                if (!canDrag) return;
                e.preventDefault();
                const rawFrom = dragFromIdx ?? Number.parseInt(e.dataTransfer.getData("text/plain"), 10);
                const rect = e.currentTarget.getBoundingClientRect();
                const fallbackPos: "before" | "after" =
                  rect.height > 0 && e.clientY < rect.top + rect.height / 2 ? "before" : "after";
                const pos = dropTarget?.index === idx ? dropTarget.pos : fallbackPos;
                setDragFromIdx(null);
                setDropTarget(null);
                if (!Number.isFinite(rawFrom) || rawFrom < 0 || rawFrom >= draft.length) return;
                const rawDest = pos === "before" ? idx : idx + 1;
                const dest = Math.max(
                  0,
                  Math.min(draft.length - 1, rawFrom < rawDest ? rawDest - 1 : rawDest)
                );
                if (dest !== rawFrom) reorderPage(rawFrom, dest);
              }}
              onDragEnd={() => {
                setDragFromIdx(null);
                setDropTarget(null);
              }}
            >
              {editable && (
                <div className={railStyles.thumbHoverOps}>
                  <button
                    type="button"
                    className={railStyles.thumbOpBtn}
                    disabled={saving || idx === 0}
                    title={t("sf.pdf.orgMoveLeft")}
                    aria-label={t("sf.pdf.orgMoveLeft")}
                    onMouseDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation();
                      reorderPage(idx, idx - 1);
                    }}
                  >
                    <ArrowUp size={11} />
                  </button>
                  <button
                    type="button"
                    className={railStyles.thumbOpBtn}
                    disabled={saving || idx === draft.length - 1}
                    title={t("sf.pdf.orgMoveRight")}
                    aria-label={t("sf.pdf.orgMoveRight")}
                    onMouseDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation();
                      reorderPage(idx, idx + 1);
                    }}
                  >
                    <ArrowDown size={11} />
                  </button>
                  <button
                    type="button"
                    className={railStyles.thumbOpBtn}
                    disabled={saving}
                    title={t("sf.pdf.orgRotateCcw")}
                    aria-label={t("sf.pdf.orgRotateCcw")}
                    onMouseDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation();
                      rotatePage(idx, 270);
                    }}
                  >
                    <RotateCcw size={11} />
                  </button>
                  <button
                    type="button"
                    className={railStyles.thumbOpBtn}
                    disabled={saving}
                    title={t("sf.pdf.orgRotateCw")}
                    aria-label={t("sf.pdf.orgRotateCw")}
                    onMouseDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation();
                      rotatePage(idx, 90);
                    }}
                  >
                    <RotateCw size={11} />
                  </button>
                  <button
                    type="button"
                    className={`${railStyles.thumbOpBtn} ${railStyles.thumbOpBtnDanger}`}
                    disabled={saving || draft.length <= 1}
                    title={t("sf.pdf.orgDeletePage")}
                    aria-label={t("sf.pdf.orgDeletePage")}
                    onMouseDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation();
                      removePage(item.origPage);
                    }}
                  >
                    <Trash2 size={11} />
                  </button>
                </div>
              )}

              <div className={railStyles.pdfThumbRow}>
                {editable && (
                  <div className={railStyles.pdfThumbLeftCol}>
                    <input
                      type="checkbox"
                      className="vl-pdf-checkbox"
                      checked={isChecked}
                      aria-label={t("sf.pdf.orgSelectExtract")}
                      onMouseDown={(e) => e.stopPropagation()}
                      onClick={(e) => e.stopPropagation()}
                      onChange={() => toggleSelect(item.origPage)}
                    />
                    <GripVertical size={12} aria-hidden="true" />
                  </div>
                )}

                <div className={railStyles.pdfThumbPageWrap}>
                  {pdfDoc ? (
                    <PdfThumbCanvas
                      pdfDoc={pdfDoc}
                      activeDocRef={activeDocRef}
                      origPage={item.origPage}
                      inThumbWindow={isPageInSlidingWindow(
                        item.origPage,
                        currentPage,
                        PDF_THUMB_WINDOW_RADIUS
                      )}
                      rotation={item.rotation}
                    />
                  ) : (
                    <div
                      className={railStyles.pdfThumbPageBox}
                      style={item.rotation !== 0 ? { transform: `rotate(${item.rotation}deg)` } : undefined}
                    >
                      <span className={railStyles.pdfThumbPageNum}>P{item.origPage}</span>
                      <div className={railStyles.pdfThumbLines} aria-hidden="true">
                        <span className={railStyles.pdfThumbLine} />
                        <span className={railStyles.pdfThumbLine} />
                        <span className={`${railStyles.pdfThumbLine} ${railStyles.pdfThumbLineShort}`} />
                      </div>
                    </div>
                  )}
                  <div className={railStyles.thumbMeta}>
                    <button
                      type="button"
                      className="vl-pdf-page-card-jump"
                      onClick={(e) => {
                        if (!editable && (e.shiftKey || e.metaKey || e.ctrlKey)) return;
                        e.stopPropagation();
                        if (multiSelectedPages.length > 0) {
                          setMultiSelectedPages([]);
                          onSelectedPagesChange?.([]);
                        }
                        multiAnchorRef.current = item.origPage;
                        onJumpPage(item.origPage);
                      }}
                    >
                      <span>{t("sf.pdf.orgPageLabel", { page: item.origPage })}</span>
                      {item.rotation !== 0 && <span className="vl-pdf-rot-badge">+{item.rotation}°</span>}
                    </button>
                  </div>
                </div>
              </div>
            </div>
          );
        })}
      </div>

      {editable && (
        <div className={railStyles.railFooter}>
          {selectedOrigPages.length > 0 && (
            <div className={extras.batchBar}>
              <span>{t("sf.pdf.orgBatchSelected", { count: selectedOrigPages.length })}</span>
              <span style={{ display: "inline-flex", gap: 4 }}>
                <button
                  type="button"
                  className={railStyles.thumbOpBtn}
                  disabled={saving}
                  title={t("sf.pdf.orgRotateCcw")}
                  aria-label={t("sf.pdf.orgRotateCcw")}
                  onClick={() => batchRotateSelected(270)}
                >
                  <RotateCcw size={11} />
                </button>
                <button
                  type="button"
                  className={railStyles.thumbOpBtn}
                  disabled={saving}
                  title={t("sf.pdf.orgRotateCw")}
                  aria-label={t("sf.pdf.orgRotateCw")}
                  onClick={() => batchRotateSelected(90)}
                >
                  <RotateCw size={11} />
                </button>
                <button
                  type="button"
                  className={`${railStyles.thumbOpBtn} ${railStyles.thumbOpBtnDanger}`}
                  disabled={saving || selectedOrigPages.length >= draft.length}
                  title={t("sf.pdf.orgBatchDelete")}
                  aria-label={t("sf.pdf.orgBatchDelete")}
                  onClick={batchDeleteSelected}
                >
                  <Trash2 size={11} />
                </button>
              </span>
            </div>
          )}
          <div className={railStyles.railFooterRow}>
            <button
              type="button"
              className={railStyles.railActionBtn}
              disabled={saving || selectedOrigPages.length === 0}
              onClick={() => void onExtract(selectedOrigPages)}
            >
              <FileOutput size={12} />
              <span>{t("sf.pdf.orgExtractBtn", { count: selectedOrigPages.length })}</span>
            </button>
            {canMerge && (
              <button
                type="button"
                className={railStyles.railActionBtn}
                disabled={saving}
                onClick={() => void onMerge()}
              >
                <FilePlus2 size={12} />
                <span>{t("sf.pdf.orgMergeBtn")}</span>
              </button>
            )}
          </div>
          <div className={railStyles.railFooterRow}>
            {hasChanges && (
              <button
                type="button"
                className={railStyles.railActionBtn}
                disabled={saving}
                onClick={() =>
                  setDraft(Array.from({ length: numPages }, (_, i) => ({ origPage: i + 1, rotation: 0 })))
                }
              >
                <RotateCcw size={12} />
                <span>{t("sf.pdf.orgResetBtn")}</span>
              </button>
            )}
            <button
              type="button"
              className={`${railStyles.railActionBtn} ${railStyles.railPrimaryBtn}`}
              disabled={saving || !hasChanges}
              onClick={() => void handleApply()}
            >
              {saving ? <Loader2 size={12} className="spin" /> : <Check size={12} />}
              <span>{t("sf.pdf.orgApplyBtn")}</span>
            </button>
          </div>
        </div>
      )}
    </aside>
  );
}
