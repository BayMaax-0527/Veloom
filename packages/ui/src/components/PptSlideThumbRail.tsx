import { ArrowDown, ArrowUp, CopyPlus, GripVertical, Plus, Sparkles, Trash2, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { PptSlidePreview } from "@veloom/shared";
import { useT } from "../app/UseLocale.js";
import railStyles from "./DocumentThumbRail.module.css";
import { PptSlideCanvas, PptSlideThumbSwatch } from "./PptSlideCanvas.js";
import { updateThumbnailPageSelection } from "./ScopedPreviewSelection.js";

export interface PptSlideThumbItem {
  key: string;
  slideNumber: number;
  title: string;
  snippet?: string;
  background?: string;
  slidePreview?: PptSlidePreview;
}

export interface PptSlideThumbRailProps {
  slides: PptSlideThumbItem[];
  activeIndex: number;
  aspectRatio?: number;
  compact?: boolean;
  overlay?: boolean;
  editable?: boolean;
  saving?: boolean;
  onSelect: (index: number) => void;
  onClose: () => void;
  onReorder?: (fromIndex: number, toIndex: number) => void;
  onDuplicate?: (index: number) => void;
  onDelete?: (index: number) => void;
  onAddSlide?: () => void;
  onReferenceSlides?: (slideNumbers: number[]) => void;
  onSelectedSlidesChange?: (slideNumbers: number[]) => void;
}

/**
 * Collapsible left 16:9 slide thumbnail rail for PPT preview and edit modes.
 * Renders real scaled miniature PptSlideCanvas thumbnails when slidePreview is
 * provided, supports direct HTML5 drag-and-drop reordering, auto-scrolls the
 * active slide into view, and surfaces Up/Down/Duplicate/Delete controls on hover.
 */
export function PptSlideThumbRail({
  slides,
  activeIndex,
  aspectRatio = 16 / 9,
  compact = false,
  overlay = false,
  editable = false,
  saving = false,
  onSelect,
  onClose,
  onReorder,
  onDuplicate,
  onDelete,
  onAddSlide,
  onReferenceSlides,
  onSelectedSlidesChange,
}: PptSlideThumbRailProps) {
  const { t } = useT();
  const listRef = useRef<HTMLDivElement | null>(null);
  const [dragFromIdx, setDragFromIdx] = useState<number | null>(null);
  const [dropTarget, setDropTarget] = useState<{ index: number; pos: "before" | "after" } | null>(null);
  const [multiSelectedSlides, setMultiSelectedSlides] = useState<number[]>([]);
  const multiAnchorRef = useRef<number | null>(null);
  const onSelectedSlidesChangeRef = useRef(onSelectedSlidesChange);
  onSelectedSlidesChangeRef.current = onSelectedSlidesChange;

  useEffect(() => {
    if (editable) {
      setMultiSelectedSlides([]);
      onSelectedSlidesChangeRef.current?.([]);
    }
  }, [editable]);

  useEffect(() => {
    if (slides.length < 0) return;
    setMultiSelectedSlides([]);
    multiAnchorRef.current = null;
    onSelectedSlidesChangeRef.current?.([]);
  }, [slides.length]);

  useEffect(() => {
    const activeEl = listRef.current?.querySelector<HTMLElement>(`[data-slide-thumb-index="${activeIndex}"]`);
    if (activeEl && typeof activeEl.scrollIntoView === "function") {
      activeEl.scrollIntoView({ block: "nearest" });
    }
  }, [activeIndex]);

  const canDrag = editable && !saving && Boolean(onReorder);
  const useOverlay = compact || overlay;

  return (
    <aside
      className={`${railStyles.thumbRail}${useOverlay ? ` ${railStyles.thumbRailCompact}` : ""}`}
      aria-label={t("sf.office.slidesRailTitle", { count: slides.length })}
    >
      <div className={railStyles.railHeader}>
        <span>{t("sf.office.slidesRailTitle", { count: slides.length })}</span>
        <button
          type="button"
          className="icon-btn-sm"
          title={t("sf.office.toggleThumbRail")}
          aria-label={t("sf.office.toggleThumbRail")}
          onClick={onClose}
        >
          <X size={13} />
        </button>
      </div>

      {!editable && multiSelectedSlides.length > 0 && (
        <div
          className={railStyles.thumbMultiBar}
          role="region"
          aria-label={t("sf.office.slidesRailTitle", { count: slides.length })}
        >
          <button
            type="button"
            className={railStyles.thumbMultiBtn}
            onClick={() => onReferenceSlides?.(multiSelectedSlides)}
          >
            <Sparkles size={12} aria-hidden="true" />
            <span>{t("sf.office.refSelectedPages", { count: multiSelectedSlides.length })}</span>
          </button>
          <button
            type="button"
            className={railStyles.thumbMultiClear}
            title={t("sf.office.clearPageSelection")}
            aria-label={t("sf.office.clearPageSelection")}
            onClick={() => {
              setMultiSelectedSlides([]);
              onSelectedSlidesChange?.([]);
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
        aria-label={t("sf.office.slidesRailTitle", { count: slides.length })}
      >
        {slides.map((s, idx) => {
          const isActive = idx === activeIndex;
          const isMultiSelected = !editable && multiSelectedSlides.includes(s.slideNumber);
          const isDragging = dragFromIdx === idx;
          const isDropBefore =
            dropTarget?.index === idx && dropTarget.pos === "before" && dragFromIdx !== idx;
          const isDropAfter = dropTarget?.index === idx && dropTarget.pos === "after" && dragFromIdx !== idx;
          const cardClasses = [
            railStyles.thumbCard,
            isActive ? railStyles.thumbCardActive : "",
            isMultiSelected ? railStyles.thumbCardChecked : "",
            canDrag ? railStyles.thumbCardDraggable : "",
            isDragging ? railStyles.thumbCardDragging : "",
            isDropBefore ? railStyles.thumbCardDropBefore : "",
            isDropAfter ? railStyles.thumbCardDropAfter : "",
          ]
            .filter(Boolean)
            .join(" ");

          return (
            <div
              key={s.key}
              role="option"
              aria-selected={isActive || isMultiSelected}
              tabIndex={0}
              data-slide-thumb-index={idx}
              data-slide-thumb-number={s.slideNumber}
              data-multi-selected={isMultiSelected ? "true" : undefined}
              draggable={canDrag}
              className={cardClasses}
              title={canDrag ? t("sf.office.dragToReorder") : s.title}
              onClick={(e) => {
                if (!editable && (e.shiftKey || e.metaKey || e.ctrlKey)) {
                  e.preventDefault();
                  const activeSlideNum = slides[activeIndex]?.slideNumber ?? s.slideNumber;
                  const { nextPages, nextAnchor } = updateThumbnailPageSelection({
                    prev: multiSelectedSlides,
                    anchorPage: multiAnchorRef.current,
                    currentPage: activeSlideNum,
                    clickedPage: s.slideNumber,
                    orderedPages: slides.map((item) => item.slideNumber),
                    shiftKey: e.shiftKey,
                    metaKey: e.metaKey,
                    ctrlKey: e.ctrlKey,
                  });
                  multiAnchorRef.current = nextAnchor;
                  setMultiSelectedSlides(nextPages);
                  onSelectedSlidesChange?.(nextPages);
                  return;
                }
                if (multiSelectedSlides.length > 0) {
                  setMultiSelectedSlides([]);
                  onSelectedSlidesChange?.([]);
                }
                multiAnchorRef.current = s.slideNumber;
                onSelect(idx);
              }}
              onKeyDown={(e) => {
                if (e.target !== e.currentTarget) return;
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  onSelect(idx);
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
                if (!Number.isFinite(rawFrom) || rawFrom < 0 || rawFrom >= slides.length) return;
                const rawDest = pos === "before" ? idx : idx + 1;
                const dest = Math.max(
                  0,
                  Math.min(slides.length - 1, rawFrom < rawDest ? rawDest - 1 : rawDest)
                );
                if (dest !== rawFrom) onReorder?.(rawFrom, dest);
              }}
              onDragEnd={() => {
                setDragFromIdx(null);
                setDropTarget(null);
              }}
            >
              {canDrag && (
                <span className={railStyles.thumbDragGrip} aria-hidden="true">
                  <GripVertical size={11} />
                </span>
              )}

              {editable && (
                <div className={railStyles.thumbHoverOps}>
                  {onReorder && (
                    <>
                      <button
                        type="button"
                        className={railStyles.thumbOpBtn}
                        disabled={idx === 0 || saving}
                        title={t("sf.officeEdit.pptx.movePrev")}
                        aria-label={`${t("sf.officeEdit.pptx.movePrev")} #${s.slideNumber}`}
                        onMouseDown={(e) => e.stopPropagation()}
                        onClick={(e) => {
                          e.stopPropagation();
                          onReorder(idx, idx - 1);
                        }}
                      >
                        <ArrowUp size={11} />
                      </button>
                      <button
                        type="button"
                        className={railStyles.thumbOpBtn}
                        disabled={idx >= slides.length - 1 || saving}
                        title={t("sf.officeEdit.pptx.moveNext")}
                        aria-label={`${t("sf.officeEdit.pptx.moveNext")} #${s.slideNumber}`}
                        onMouseDown={(e) => e.stopPropagation()}
                        onClick={(e) => {
                          e.stopPropagation();
                          onReorder(idx, idx + 1);
                        }}
                      >
                        <ArrowDown size={11} />
                      </button>
                    </>
                  )}
                  {onDuplicate && (
                    <button
                      type="button"
                      className={railStyles.thumbOpBtn}
                      disabled={saving}
                      title={t("sf.officeEdit.pptx.duplicateSlide")}
                      aria-label={`${t("sf.officeEdit.pptx.duplicateSlide")} #${s.slideNumber}`}
                      onMouseDown={(e) => e.stopPropagation()}
                      onClick={(e) => {
                        e.stopPropagation();
                        onDuplicate(idx);
                      }}
                    >
                      <CopyPlus size={11} />
                    </button>
                  )}
                  {onDelete && (
                    <button
                      type="button"
                      className={`${railStyles.thumbOpBtn} ${railStyles.thumbOpBtnDanger}`}
                      disabled={slides.length <= 1 || saving}
                      title={t("sf.officeEdit.pptx.deleteSlide")}
                      aria-label={`${t("sf.officeEdit.pptx.deleteSlide")} #${s.slideNumber}`}
                      onMouseDown={(e) => e.stopPropagation()}
                      onClick={(e) => {
                        e.stopPropagation();
                        onDelete(idx);
                      }}
                    >
                      <Trash2 size={11} />
                    </button>
                  )}
                </div>
              )}

              {s.slidePreview ? (
                <div
                  className={railStyles.slideMiniCanvasBox}
                  style={aspectRatio > 0 ? { aspectRatio: String(aspectRatio) } : undefined}
                >
                  <PptSlideCanvas
                    slide={s.slidePreview}
                    aspectRatio={aspectRatio}
                    displayWidth={168}
                    thumbnail
                  />
                </div>
              ) : (
                <div className={railStyles.slidePreviewFrame}>
                  <div className={railStyles.slidePreviewTitle}>{s.title || `#${s.slideNumber}`}</div>
                  {s.snippet && <div className={railStyles.slidePreviewSnippet}>{s.snippet}</div>}
                  <PptSlideThumbSwatch
                    slide={{
                      slideNumber: s.slideNumber,
                      title: s.title,
                      notes: "",
                      background: s.background,
                      blocks: [],
                    }}
                  />
                </div>
              )}

              <div className={railStyles.thumbMeta}>
                <span className={railStyles.thumbNum}>{s.slideNumber}</span>
                <span className={railStyles.thumbTitle}>{s.title}</span>
              </div>
            </div>
          );
        })}
      </div>

      {editable && onAddSlide && (
        <div className={railStyles.railFooter}>
          <button type="button" className={railStyles.railActionBtn} disabled={saving} onClick={onAddSlide}>
            <Plus size={13} />
            <span>{t("sf.officeEdit.pptx.addSlide")}</span>
          </button>
        </div>
      )}
    </aside>
  );
}
