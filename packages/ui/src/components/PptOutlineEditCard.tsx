import { useT } from "../app/UseLocale.js";
import editStyles from "./OfficeLightweightEditor.module.css";
import type { EditablePptBlock, EditablePptSlide } from "./PptEditHelpers.js";

export interface PptOutlineEditCardProps {
  slide: EditablePptSlide;
  totalSlides: number;
  visibleBlocks: EditablePptBlock[];
  hasTableOnSlide: boolean;
  compact: boolean;
  zoom: number;
  onBlockTextChange: (blockId: string, nextVal: string) => void;
}

/**
 * Structured outline editing card for PowerPoint lightweight editing.
 * Paired with PptSlideCanvas in-canvas WYSIWYG mode via the top canvas/outline toggle.
 */
export function PptOutlineEditCard({
  slide,
  totalSlides,
  visibleBlocks,
  hasTableOnSlide,
  compact,
  zoom,
  onBlockTextChange,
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
                onChange={(e) => onBlockTextChange(block.id, e.target.value)}
              />
            )}
          </div>
        ))
      )}

      {hasTableOnSlide && (
        <div className={editStyles.pptReadOnlyHint}>{t("sf.officeEdit.pptx.tableReadOnlyHint")}</div>
      )}
    </div>
  );
}
