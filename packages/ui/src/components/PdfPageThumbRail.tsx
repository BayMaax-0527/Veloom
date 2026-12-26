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
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useT } from "../app/UseLocale.js";
import railStyles from "./DocumentThumbRail.module.css";

interface DraftPageItem {
  origPage: number;
  rotation: number;
}

export interface PdfPageThumbRailProps {
  numPages: number;
  currentPage: number;
  compact?: boolean;
  editable?: boolean;
  saving?: boolean;
  reloadNonce?: number;
  onJumpPage: (page: number) => void;
  onApply: (opts: {
    order: number[];
    deletePages: number[];
    rotations: Record<string, number>;
  }) => Promise<boolean>;
  onExtract: (pages: number[]) => Promise<boolean>;
  onMerge: () => Promise<boolean>;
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
  compact = false,
  editable = true,
  saving = false,
  reloadNonce = 0,
  onJumpPage,
  onApply,
  onExtract,
  onMerge,
  onClose,
}: PdfPageThumbRailProps) {
  const { t } = useT();
  const [draft, setDraft] = useState<DraftPageItem[]>(() =>
    Array.from({ length: numPages }, (_, i) => ({ origPage: i + 1, rotation: 0 }))
  );
  const [selectedSet, setSelectedSet] = useState<Set<number>>(new Set());
  const [dragFromIdx, setDragFromIdx] = useState<number | null>(null);
  const [dropTarget, setDropTarget] = useState<{ index: number; pos: "before" | "after" } | null>(null);

  useEffect(() => {
    void reloadNonce;
    setDraft(Array.from({ length: numPages }, (_, i) => ({ origPage: i + 1, rotation: 0 })));
    setSelectedSet(new Set());
    setDragFromIdx(null);
    setDropTarget(null);
  }, [numPages, reloadNonce]);

  const hasChanges = useMemo(() => {
    if (draft.length !== numPages) return true;
    return draft.some((item, idx) => item.origPage !== idx + 1 || item.rotation !== 0);
  }, [draft, numPages]);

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

  function rotatePage(idx: number) {
    setDraft((prev) =>
      prev.map((item, i) => (i === idx ? { ...item, rotation: (item.rotation + 90) % 360 } : item))
    );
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

  return (
    <aside
      className={`${railStyles.thumbRail}${compact ? ` ${railStyles.thumbRailCompact}` : ""}`}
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

      <div
        className={railStyles.railList}
        role="listbox"
        aria-label={editable ? t("sf.pdf.orgTitle") : t("sf.office.thumbRailTitle")}
      >
        {draft.map((item, idx) => {
          const isCurrent = item.origPage === currentPage;
          const isChecked = editable && selectedSet.has(item.origPage);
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
              aria-selected={isCurrent}
              tabIndex={0}
              data-pdf-thumb-page={item.origPage}
              data-pdf-thumb-index={idx}
              draggable={canDrag}
              className={cardClasses}
              title={
                canDrag ? t("sf.office.dragToReorder") : t("sf.pdf.orgPageLabel", { page: item.origPage })
              }
              onClick={() => onJumpPage(item.origPage)}
              onKeyDown={(e) => {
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
                    title={t("sf.pdf.orgRotateCw")}
                    aria-label={t("sf.pdf.orgRotateCw")}
                    onMouseDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation();
                      rotatePage(idx);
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
                  <div className={railStyles.thumbMeta}>
                    <button
                      type="button"
                      className="vl-pdf-page-card-jump"
                      onClick={(e) => {
                        e.stopPropagation();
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
            <button
              type="button"
              className={railStyles.railActionBtn}
              disabled={saving}
              onClick={() => void onMerge()}
            >
              <FilePlus2 size={12} />
              <span>{t("sf.pdf.orgMergeBtn")}</span>
            </button>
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
