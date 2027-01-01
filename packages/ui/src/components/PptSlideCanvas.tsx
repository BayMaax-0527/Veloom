import type { PptBlockPreview, PptSlidePreview } from "@veloom/shared";
import { ImagePlus } from "lucide-react";
import type React from "react";
import { useEffect, useRef, useState } from "react";
import { isImeComposing } from "../app/ImeGuard.js";
import { useT } from "../app/UseLocale.js";
import editStyles from "./OfficeLightweightEditor.module.css";
import styles from "./PptSlideCanvas.module.css";

const PT_TO_PX = 96 / 72;

function ptToPx(pt: number | undefined, fallbackPt: number): number {
  const val = pt !== undefined && Number.isFinite(pt) && pt > 0 ? pt : fallbackPt;
  return Math.round(val * PT_TO_PX * 10) / 10;
}

function buildPadding(paddingPt?: [number, number, number, number]): string {
  if (!paddingPt) return "4px 8px";
  return paddingPt.map((v) => `${Math.max(0, Math.round(v * PT_TO_PX))}px`).join(" ");
}

function mapJustify(vAlign?: "top" | "middle" | "bottom"): React.CSSProperties["justifyContent"] {
  if (vAlign === "middle") return "center";
  if (vAlign === "bottom") return "flex-end";
  return "flex-start";
}

function isCssGradient(value: string | undefined): boolean {
  return Boolean(value && /gradient\(/i.test(value));
}

function parseRgbFromCssColor(value: string | undefined): [number, number, number] | null {
  if (!value) return null;
  const hex6 = /#([0-9a-f]{6})(?:[0-9a-f]{2})?\b/i.exec(value);
  if (hex6?.[1]) {
    const h = hex6[1];
    return [
      Number.parseInt(h.slice(0, 2), 16),
      Number.parseInt(h.slice(2, 4), 16),
      Number.parseInt(h.slice(4, 6), 16),
    ];
  }
  const hex3 = /#([0-9a-f]{3})\b/i.exec(value);
  if (hex3?.[1]) {
    const h = hex3[1];
    return [
      Number.parseInt(h[0]! + h[0]!, 16),
      Number.parseInt(h[1]! + h[1]!, 16),
      Number.parseInt(h[2]! + h[2]!, 16),
    ];
  }
  const rgb = /rgba?\(\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)/i.exec(value);
  if (rgb) {
    return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])];
  }
  return null;
}

export function isDarkSlideSurface(value: string | undefined): boolean | null {
  const rgb = parseRgbFromCssColor(value);
  if (!rgb) return null;
  const toLinear = (c: number) => {
    const s = Math.max(0, Math.min(255, c)) / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  const lum = 0.2126 * toLinear(rgb[0]) + 0.7152 * toLinear(rgb[1]) + 0.0722 * toLinear(rgb[2]);
  return lum < 0.179;
}

function buildSurfaceStyle(
  fill?: string,
  imageDataUrl?: string
): Pick<React.CSSProperties, "backgroundColor" | "backgroundImage"> {
  if (imageDataUrl) {
    return {
      backgroundColor: fill && !isCssGradient(fill) ? fill : undefined,
      backgroundImage: `url("${imageDataUrl}")`,
    };
  }
  if (!fill) return {};
  if (isCssGradient(fill)) return { backgroundImage: fill };
  return { backgroundColor: fill };
}

interface PptSlideCanvasProps {
  slide: PptSlidePreview;
  aspectRatio?: number;
  displayWidth?: number;
  selectedBlockId?: string | null;
  anchoredWholeSlide?: boolean;
  selectedBlockRef?: React.RefObject<HTMLDivElement | null>;
  /** Render a lightweight non-interactive miniature preview (used by PptSlideThumbRail). */
  thumbnail?: boolean;
  /** Enable in-canvas visual WYSIWYG text editing while preserving exact slide layout & theme. */
  editable?: boolean;
  /** Explicit set of editable block IDs (prevents non-editable shapes from becoming textareas). */
  editableBlockIds?: ReadonlySet<string>;
  textPlaceholder?: string;
  onBlockTextChange?: (blockId: string, nextText: string) => void;
  onTableCellChange?: (blockId: string, rowIndex: number, colIndex: number, nextText: string) => void;
  onReplaceImage?: (blockId: string) => void;
  onSelectBlock?: (block: PptBlockPreview) => void;
}

function resolvePrimaryTextStyle(block: PptBlockPreview, boxHeightPx?: number): React.CSSProperties {
  const firstPara = block.paragraphs?.[0];
  const firstRun = firstPara?.runs?.[0];
  const allSizes = (block.paragraphs ?? [])
    .flatMap((p) => p.runs.map((r) => r.fontSizePt))
    .filter((pt): pt is number => typeof pt === "number" && Number.isFinite(pt) && pt > 0);
  const hasMixedSizes = allSizes.length > 1 && Math.max(...allSizes) - Math.min(...allSizes) >= 4;
  let fontSizePx = ptToPx(firstRun?.fontSizePt, block.kind === "title" ? 32 : 18);
  // Prevent mixed title+subtitle blocks from blowing past the shape box while actively editing in a plain textarea
  if (hasMixedSizes) {
    const minPx = ptToPx(Math.min(...allSizes), 14);
    fontSizePx = Math.round(((fontSizePx + minPx) / 2) * 10) / 10;
  }
  const lineCount = Math.max(1, block.text.split("\n").length);
  const lineHeight = firstPara?.lineHeight ?? 1.32;
  if (boxHeightPx && boxHeightPx > 24 && lineCount > 1) {
    const maxFittingPx = (boxHeightPx * 0.9) / (lineCount * lineHeight);
    if (fontSizePx > maxFittingPx) {
      fontSizePx = Math.max(13, Math.round(maxFittingPx * 10) / 10);
    }
  }
  return {
    fontSize: `${fontSizePx}px`,
    fontWeight:
      firstRun?.bold !== undefined ? (firstRun.bold ? 700 : 400) : block.kind === "title" ? 700 : 400,
    fontStyle: firstRun?.italic ? "italic" : undefined,
    fontFamily: firstRun?.fontFamily,
    color: firstRun?.color,
    textAlign: firstPara?.align ?? block.textAlign,
    lineHeight,
  };
}

export function PptSlideCanvas({
  slide,
  aspectRatio = 16 / 9,
  displayWidth,
  selectedBlockId,
  anchoredWholeSlide = false,
  selectedBlockRef,
  thumbnail = false,
  editable = false,
  editableBlockIds,
  textPlaceholder,
  onBlockTextChange,
  onTableCellChange,
  onReplaceImage,
  onSelectBlock,
}: PptSlideCanvasProps) {
  const { t } = useT();
  const frameRef = useRef<HTMLDivElement>(null);
  const baseW = slide.slideWidthPx && slide.slideWidthPx >= 200 ? slide.slideWidthPx : 1280;
  const baseH =
    slide.slideHeightPx && slide.slideHeightPx >= 150
      ? slide.slideHeightPx
      : Math.round(baseW / (aspectRatio > 0 ? aspectRatio : 16 / 9));

  const [measuredWidth, setMeasuredWidth] = useState(0);
  const [editingBlockId, setEditingBlockId] = useState<string | null>(null);

  useEffect(() => {
    setEditingBlockId(null);
  }, [slide.slideNumber, editable]);

  useEffect(() => {
    const el = frameRef.current;
    if (!el) return;
    const sync = () => {
      const w = el.getBoundingClientRect().width;
      if (w > 0) setMeasuredWidth(w);
    };
    sync();
    if (typeof ResizeObserver === "undefined") return;
    let rafId = 0;
    const observer = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width ?? el.getBoundingClientRect().width;
      if (w <= 0) return;
      if (rafId) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        setMeasuredWidth(w);
      });
    });
    observer.observe(el);
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      observer.disconnect();
    };
  }, []);

  const effectiveWidth = displayWidth && displayWidth > 0 ? displayWidth : measuredWidth;
  const scale = effectiveWidth > 0 ? effectiveWidth / baseW : 0.5;
  const minFrameH = thumbnail ? 40 : 120;
  const frameStyle: React.CSSProperties =
    effectiveWidth > 0
      ? {
          height: Math.max(minFrameH, Math.round(baseH * scale)),
          ...(displayWidth && displayWidth > 0 ? { width: displayWidth, maxWidth: "none" } : {}),
        }
      : { aspectRatio: String(baseW / baseH) };

  const slideIsDark = isDarkSlideSurface(slide.background) === true;
  const stageStyle: React.CSSProperties = {
    width: baseW,
    height: baseH,
    transform: `scale(${scale})`,
    ...buildSurfaceStyle(slide.background, slide.backgroundImageDataUrl),
  };

  const hasVisibleBlocks = slide.blocks.some((b) => Boolean(b.box));

  return (
    <div
      ref={frameRef}
      className={`${styles.canvasFrame}${thumbnail ? ` ${styles.canvasFrameThumbnail}` : ""}${anchoredWholeSlide ? ` ${styles.anchored}` : ""}`}
      style={frameStyle}
      aria-hidden={thumbnail || undefined}
      data-ppt-canvas={thumbnail ? "thumb" : "true"}
      data-slide-number={slide.slideNumber}
    >
      <div
        className={`${styles.stage}${slideIsDark ? ` ${styles.stageDark}` : ""}`}
        data-slide-surface={slideIsDark ? "dark" : "light"}
        style={stageStyle}
      >
        {!hasVisibleBlocks && slide.blocks.length === 0 ? (
          <div className={styles.emptySlide}>{t("cc.ppt.emptySlide")}</div>
        ) : (
          slide.blocks.map((block, index) => {
            const box = block.box ?? {
              x: 0.06,
              y: Math.min(0.82, 0.08 + index * 0.14),
              w: 0.88,
              h: block.kind === "title" ? 0.16 : 0.24,
            };
            const isDecorative = Boolean(block.decorative);
            const isTextEditable =
              editable &&
              !thumbnail &&
              !isDecorative &&
              (block.kind === "title" || block.kind === "text") &&
              Boolean(onBlockTextChange) &&
              (editableBlockIds ? editableBlockIds.has(block.id) : true);
            const isSelected = !thumbnail && !editable && !isDecorative && selectedBlockId === block.id;
            const isLine = block.shapeKind === "line";
            const shapeClass =
              block.shapeKind === "ellipse"
                ? styles.blockEllipse
                : block.shapeKind === "roundRect"
                  ? styles.blockRoundRect
                  : isLine
                    ? styles.blockLine
                    : "";

            const fillIsDark = !isLine ? isDarkSlideSurface(block.fill) : null;
            const blockClasses = [
              styles.block,
              shapeClass,
              fillIsDark === true ? styles.blockOnDark : fillIsDark === false ? styles.blockOnLight : "",
              isDecorative || thumbnail
                ? styles.blockDecorative
                : isTextEditable
                  ? styles.blockEditable
                  : !editable && onSelectBlock
                    ? styles.blockInteractive
                    : "",
              isSelected ? styles.blockSelected : "",
            ]
              .filter(Boolean)
              .join(" ");

            const borderW = block.borderColor ? ptToPx(block.borderWidthPt, 1) : undefined;
            const blockStyle: React.CSSProperties = {
              left: `${box.x * 100}%`,
              top: `${box.y * 100}%`,
              width: `${Math.max(box.w * 100, isLine ? 0.5 : 0)}%`,
              height: `${Math.max(box.h * 100, isLine ? 0.5 : 0)}%`,
              transform: block.rotation ? `rotate(${block.rotation}deg)` : undefined,
              justifyContent: mapJustify(block.verticalAlign),
              ...(!isLine ? buildSurfaceStyle(block.fill) : {}),
              ...(!isLine && block.borderColor
                ? {
                    borderStyle: "solid",
                    borderColor: block.borderColor,
                    borderWidth: borderW,
                  }
                : {}),
              padding:
                block.kind === "image" || block.kind === "table" || isLine
                  ? 0
                  : buildPadding(block.paddingPt),
            };

            const isInteractive = !isDecorative && !thumbnail && !editable && Boolean(onSelectBlock);
            return (
              <div
                key={block.id}
                ref={isSelected ? selectedBlockRef : undefined}
                className={blockClasses}
                style={blockStyle}
                role={isInteractive ? "button" : undefined}
                tabIndex={isInteractive ? 0 : undefined}
                aria-hidden={isDecorative || thumbnail || undefined}
                data-ppt-block-id={thumbnail ? undefined : block.id}
                data-ppt-block-kind={thumbnail ? undefined : block.kind}
                onClick={
                  !isInteractive
                    ? undefined
                    : (e) => {
                        e.stopPropagation();
                        onSelectBlock?.(block);
                      }
                }
                onKeyDown={
                  !isInteractive
                    ? undefined
                    : (e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          e.stopPropagation();
                          onSelectBlock?.(block);
                        }
                      }
                }
              >
                {isLine && block.borderColor ? (
                  <div
                    className={styles.lineRule}
                    style={{
                      borderTopColor: block.borderColor,
                      borderTopWidth: Math.max(1, ptToPx(block.borderWidthPt, 1)),
                    }}
                  />
                ) : isTextEditable ? (
                  (() => {
                    const hasRichPreview =
                      Boolean(block.paragraphs && block.paragraphs.length > 0) &&
                      block.text.trim().length > 0 &&
                      editingBlockId !== block.id;
                    const boxHeightPx = box.h * baseH;
                    return (
                      <>
                        {hasRichPreview && block.paragraphs && (
                          <div className={styles.textFlow} aria-hidden="true">
                            {block.paragraphs.map((para, pi) => {
                              const pStyle: React.CSSProperties = {
                                textAlign: para.align ?? block.textAlign,
                                paddingLeft: para.level ? `${para.level * 24}px` : undefined,
                                marginTop: para.spaceBeforePt
                                  ? `${ptToPx(para.spaceBeforePt, 0)}px`
                                  : undefined,
                                marginBottom: para.spaceAfterPt
                                  ? `${ptToPx(para.spaceAfterPt, 0)}px`
                                  : undefined,
                                lineHeight: para.lineHeight,
                              };
                              const bulletColor = para.runs.find((run) => Boolean(run.color))?.color;
                              return (
                                <p key={pi} className={styles.paragraph} style={pStyle}>
                                  {para.bullet && (
                                    <span
                                      className={styles.bullet}
                                      style={bulletColor ? { color: bulletColor } : undefined}
                                    >
                                      {para.bullet}
                                    </span>
                                  )}
                                  {para.runs.map((run, ri) => {
                                    const runPx = ptToPx(run.fontSizePt, block.kind === "title" ? 32 : 16);
                                    const deco = [
                                      run.underline ? "underline" : "",
                                      run.strike ? "line-through" : "",
                                    ]
                                      .filter(Boolean)
                                      .join(" ");
                                    const runStyle: React.CSSProperties = {
                                      color: run.color,
                                      fontWeight: run.bold ? 700 : 400,
                                      fontStyle: run.italic ? "italic" : undefined,
                                      textDecoration: deco || undefined,
                                      fontFamily: run.fontFamily,
                                      fontSize: `${runPx}px`,
                                    };
                                    return (
                                      <span key={ri} style={runStyle}>
                                        {run.text}
                                      </span>
                                    );
                                  })}
                                </p>
                              );
                            })}
                          </div>
                        )}
                        <textarea
                          className={`${styles.editableTextarea}${hasRichPreview ? ` ${styles.editableTextareaOverlay}` : ""}`}
                          style={resolvePrimaryTextStyle(block, boxHeightPx)}
                          value={block.text}
                          placeholder={textPlaceholder}
                          aria-label={
                            block.kind === "title" ? slide.title || "Title" : textPlaceholder || "Text"
                          }
                          onFocus={() => setEditingBlockId(block.id)}
                          onBlur={() => setEditingBlockId((cur) => (cur === block.id ? null : cur))}
                          onKeyDown={(e) => {
                            if (e.key === "Escape" && !isImeComposing(e)) {
                              e.stopPropagation();
                              e.currentTarget.blur();
                            }
                          }}
                          onChange={(e) => onBlockTextChange?.(block.id, e.target.value)}
                        />
                      </>
                    );
                  })()
                ) : block.kind === "image" && block.imageDataUrl ? (
                  editable && !thumbnail && typeof block.imageIndex === "number" && onReplaceImage ? (
                    <div className={editStyles.pptImageEditWrap} style={{ width: "100%", height: "100%" }}>
                      <img
                        src={block.imageDataUrl}
                        alt={block.text || ""}
                        className={styles.blockImage}
                        style={{ objectFit: block.objectFit ?? "contain" }}
                        draggable={false}
                      />
                      <button
                        type="button"
                        className={editStyles.pptReplaceImgBtn}
                        aria-label={t("sf.officeEdit.pptx.replaceImage")}
                        onClick={(e) => {
                          e.stopPropagation();
                          onReplaceImage(block.id);
                        }}
                      >
                        <ImagePlus size={12} />
                        <span>{t("sf.officeEdit.pptx.replaceImage")}</span>
                      </button>
                    </div>
                  ) : (
                    <img
                      src={block.imageDataUrl}
                      alt={thumbnail ? "" : block.text || ""}
                      className={styles.blockImage}
                      style={{ objectFit: block.objectFit ?? "contain" }}
                      draggable={false}
                    />
                  )
                ) : block.kind === "table" && (block.styledRows?.length || block.rows?.length) ? (
                  <div className={styles.tableWrap}>
                    <table className={styles.table}>
                      {block.colWidths && block.colWidths.length > 0 && (
                        <colgroup>
                          {block.colWidths.map((pct, ci) => (
                            <col key={ci} style={{ width: `${pct}%` }} />
                          ))}
                        </colgroup>
                      )}
                      <tbody>
                        {block.styledRows
                          ? block.styledRows.map((row, ri) => (
                              <tr key={ri}>
                                {row.map((cell, ci) => {
                                  const cellFontPx = ptToPx(cell.fontSizePt, 13);
                                  const cellFillDark = !cell.color ? isDarkSlideSurface(cell.fill) : null;
                                  const cellClassName = [
                                    styles.tableCell,
                                    cellFillDark === true
                                      ? styles.blockOnDark
                                      : cellFillDark === false
                                        ? styles.blockOnLight
                                        : "",
                                  ]
                                    .filter(Boolean)
                                    .join(" ");
                                  const cellStyle: React.CSSProperties = {
                                    backgroundColor: cell.fill,
                                    color: cell.color,
                                    fontWeight: cell.bold ? 600 : 400,
                                    textAlign: cell.align,
                                  };
                                  cellStyle.fontSize = `${cellFontPx}px`;
                                  const trueCol = cell.colIndex ?? ci;
                                  const canEditCell =
                                    editable &&
                                    !thumbnail &&
                                    Boolean(onTableCellChange) &&
                                    typeof block.tableIndex === "number";
                                  return (
                                    <td
                                      key={ci}
                                      colSpan={cell.colSpan}
                                      rowSpan={cell.rowSpan}
                                      className={cellClassName}
                                      style={cellStyle}
                                    >
                                      {thumbnail ? (
                                        <span className={styles.thumbText} data-thumb-text={cell.text} />
                                      ) : canEditCell ? (
                                        <input
                                          type="text"
                                          className={styles.tableCellInput}
                                          value={cell.text}
                                          aria-label={t("sf.officeEdit.pptx.tableCellAria", {
                                            row: ri + 1,
                                            col: trueCol + 1,
                                          })}
                                          onChange={(e) =>
                                            onTableCellChange?.(block.id, ri, trueCol, e.target.value)
                                          }
                                        />
                                      ) : (
                                        cell.text
                                      )}
                                    </td>
                                  );
                                })}
                              </tr>
                            ))
                          : block.rows?.map((row, ri) => (
                              <tr key={ri}>
                                {row.map((cell, ci) => {
                                  const canEditCell =
                                    editable &&
                                    !thumbnail &&
                                    Boolean(onTableCellChange) &&
                                    typeof block.tableIndex === "number";
                                  return (
                                    <td key={ci} className={styles.tableCell}>
                                      {thumbnail ? (
                                        <span className={styles.thumbText} data-thumb-text={cell} />
                                      ) : canEditCell ? (
                                        <input
                                          type="text"
                                          className={styles.tableCellInput}
                                          value={cell}
                                          aria-label={t("sf.officeEdit.pptx.tableCellAria", {
                                            row: ri + 1,
                                            col: ci + 1,
                                          })}
                                          onChange={(e) =>
                                            onTableCellChange?.(block.id, ri, ci, e.target.value)
                                          }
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
                ) : block.paragraphs && block.paragraphs.length > 0 ? (
                  <div className={styles.textFlow}>
                    {block.paragraphs.map((para, pi) => {
                      const pStyle: React.CSSProperties = {
                        textAlign: para.align ?? block.textAlign,
                        paddingLeft: para.level ? `${para.level * 24}px` : undefined,
                        marginTop: para.spaceBeforePt ? `${ptToPx(para.spaceBeforePt, 0)}px` : undefined,
                        marginBottom: para.spaceAfterPt ? `${ptToPx(para.spaceAfterPt, 0)}px` : undefined,
                        lineHeight: para.lineHeight,
                      };
                      const bulletColor = para.runs.find((run) => Boolean(run.color))?.color;
                      return (
                        <p key={pi} className={styles.paragraph} style={pStyle}>
                          {para.bullet && (
                            <span
                              className={styles.bullet}
                              style={bulletColor ? { color: bulletColor } : undefined}
                            >
                              {thumbnail ? (
                                <span className={styles.thumbText} data-thumb-text={para.bullet} />
                              ) : (
                                para.bullet
                              )}
                            </span>
                          )}
                          {para.runs.map((run, ri) => {
                            const runPx = ptToPx(run.fontSizePt, block.kind === "title" ? 32 : 16);
                            const deco = [run.underline ? "underline" : "", run.strike ? "line-through" : ""]
                              .filter(Boolean)
                              .join(" ");
                            const runStyle: React.CSSProperties = {
                              color: run.color,
                              fontWeight: run.bold ? 700 : 400,
                              fontStyle: run.italic ? "italic" : undefined,
                              textDecoration: deco || undefined,
                              fontFamily: run.fontFamily,
                            };
                            runStyle.fontSize = `${runPx}px`;
                            return (
                              <span key={ri} style={runStyle}>
                                {thumbnail ? (
                                  <span className={styles.thumbText} data-thumb-text={run.text} />
                                ) : (
                                  run.text
                                )}
                              </span>
                            );
                          })}
                        </p>
                      );
                    })}
                  </div>
                ) : block.text ? (
                  <div className={styles.textFlow}>
                    <p className={styles.paragraph}>
                      {thumbnail ? (
                        <span className={styles.thumbText} data-thumb-text={block.text} />
                      ) : (
                        block.text
                      )}
                    </p>
                  </div>
                ) : null}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}

export function PptSlideThumbSwatch({ slide }: { slide: PptSlidePreview }) {
  const style = buildSurfaceStyle(slide.background, slide.backgroundImageDataUrl);
  return <span className={styles.thumbSwatch} style={style} aria-hidden="true" />;
}
