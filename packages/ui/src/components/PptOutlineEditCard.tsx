import { ImagePlus } from "lucide-react";
import { useT } from "../app/UseLocale.js";
import editStyles from "./OfficeLightweightEditor.module.css";
import type { EditablePptBlock, EditablePptSlide } from "./PptEditHelpers.js";

export interface PptOutlineEditCardProps {
  slide: EditablePptSlide;
  totalSlides: number;
  visibleBlocks: EditablePptBlock[];
  compact: boolean;
  zoom: number;
  onBlockTextChange: (blockId: string, nextVal: string) => void;
  onTableCellChange?: (blockId: string, rowIndex: number, colIndex: number, nextText: string) => void;
  onReplaceImage?: (blockId: string) => void;
}

/**
 * Structured outline editing card for PowerPoint lightweight editing.
 * Paired with PptSlideCanvas in-canvas WYSIWYG mode via the top canvas/outline toggle.
 */
export function PptOutlineEditCard({
  slide,
  totalSlides,
  visibleBlocks,
  compact,
  zoom,
  onBlockTextChange,
  onTableCellChange,
  onReplaceImage,
}: PptOutlineEditCardProps) {
  const { t } = useT();

  return (
    <div
      className={`${editStyles.pptCanvasPaper}${compact ? ` ${editStyles.pptCanvasPaperCompact}` : ""}`}
      style={{
        ...(Math.abs(zoom - 1) > 0.001 ? { transform: `scale(${zoom})`, transformOrigin: "top center" } : {}),
      }}
    >
      <div className={editStyles.pptCanvasMeta}>
        <span>
          #{slide.slideNumber} / {totalSlides}
        </span>
      </div>

      {visibleBlocks.length === 0 ? (
        <div className="space-empty">{t("sf.office.slideNoTextOrTable")}</div>
      ) : (
        visibleBlocks.map((block) => {
          const mergedLookup = block.styledRows
            ? block.styledRows.map((row) => new Set(row.map((cell, ci) => cell.colIndex ?? ci)))
            : null;
          return (
            <div key={block.id} className={editStyles.pptCanvasSlot}>
              {block.kind === "table" && block.rows ? (
                <div className="md-table-wrap" style={{ margin: 0 }}>
                  <table className="md-table">
                    <tbody>
                      {block.rows.map((row, ri) => (
                        <tr key={ri}>
                          {row.map((cell, ci) => {
                            const canEdit =
                              Boolean(onTableCellChange) &&
                              typeof block.tableIndex === "number" &&
                              (!mergedLookup || mergedLookup[ri]?.has(ci));
                            return ri === 0 ? (
                              <th key={ci}>
                                {canEdit ? (
                                  <input
                                    type="text"
                                    className={editStyles.wordTableInput}
                                    value={cell}
                                    aria-label={t("sf.officeEdit.pptx.tableCellAria", {
                                      row: ri + 1,
                                      col: ci + 1,
                                    })}
                                    onChange={(e) => onTableCellChange?.(block.id, ri, ci, e.target.value)}
                                  />
                                ) : (
                                  cell
                                )}
                              </th>
                            ) : (
                              <td key={ci}>
                                {canEdit ? (
                                  <input
                                    type="text"
                                    className={editStyles.wordTableInput}
                                    value={cell}
                                    aria-label={t("sf.officeEdit.pptx.tableCellAria", {
                                      row: ri + 1,
                                      col: ci + 1,
                                    })}
                                    onChange={(e) => onTableCellChange?.(block.id, ri, ci, e.target.value)}
                                  />
                                ) : (
                                  cell
                                )}
                              </td>
                            );
                          })}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : block.kind === "image" && block.imageDataUrl ? (
                <div className={editStyles.pptImageEditWrap}>
                  <img
                    src={block.imageDataUrl}
                    alt={block.text || t("sf.office.slideImageAlt")}
                    style={{ maxWidth: "100%", maxHeight: 200, objectFit: "contain" }}
                  />
                  {typeof block.imageIndex === "number" && onReplaceImage && (
                    <button
                      type="button"
                      className={editStyles.pptReplaceImgBtn}
                      aria-label={t("sf.officeEdit.pptx.replaceImage")}
                      onClick={() => onReplaceImage(block.id)}
                    >
                      <ImagePlus size={12} />
                      <span>{t("sf.officeEdit.pptx.replaceImage")}</span>
                    </button>
                  )}
                </div>
              ) : (
                <textarea
                  className={`${editStyles.pptCanvasTextarea}${
                    block.kind === "title" ? ` ${editStyles.pptCanvasTitle}` : ""
                  }`}
                  rows={Math.max(1, Math.min(8, block.text.split("\n").length))}
                  value={block.text}
                  placeholder={t("sf.officeEdit.pptx.textPlaceholder")}
                  onChange={(e) => onBlockTextChange(block.id, e.target.value)}
                />
              )}
            </div>
          );
        })
      )}
    </div>
  );
}
