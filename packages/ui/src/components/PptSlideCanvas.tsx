import type React from "react";
import { useEffect, useRef, useState } from "react";
import type { PptBlockPreview, PptSlidePreview } from "../../../shared/src/Types.js";
import { useT } from "../app/UseLocale.js";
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
  onSelectBlock: (block: PptBlockPreview) => void;
}

export function PptSlideCanvas({
  slide,
  aspectRatio = 16 / 9,
  displayWidth,
  selectedBlockId,
  anchoredWholeSlide = false,
  selectedBlockRef,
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
  const frameStyle: React.CSSProperties =
    effectiveWidth > 0
      ? {
          height: Math.max(120, Math.round(baseH * scale)),
          ...(displayWidth && displayWidth > 0 ? { width: displayWidth, maxWidth: "none" } : {}),
        }
      : { aspectRatio: String(baseW / baseH) };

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
      className={`${styles.canvasFrame}${anchoredWholeSlide ? ` ${styles.anchored}` : ""}`}
      style={frameStyle}
      data-ppt-canvas="true"
      data-slide-number={slide.slideNumber}
    >
      <div className={styles.stage} style={stageStyle}>
        {!hasVisibleBlocks && slide.blocks.length === 0 ? (
          <div className={styles.emptySlide}>{t("cc.ppt.emptySlide")}</div>
        ) : (
          slide.blocks.map((block, index) => {
            const box = block.box ?? {
              x: 0.06,
              y: Math.min(0.82, 0.08 + index * 0.14),
              w: 0.88,
              h: 0.12,
            };
            const isDecorative = Boolean(block.decorative);
            const isSelected = !isDecorative && selectedBlockId === block.id;
            const isLine = block.shapeKind === "line";
            const shapeClass =
              block.shapeKind === "ellipse"
                ? styles.blockEllipse
                : block.shapeKind === "roundRect"
                  ? styles.blockRoundRect
                  : isLine
                    ? styles.blockLine
                    : "";

            const blockClasses = [
              styles.block,
              shapeClass,
              isDecorative ? styles.blockDecorative : styles.blockInteractive,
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

            return (
              <div
                key={block.id}
                ref={isSelected ? selectedBlockRef : undefined}
                className={blockClasses}
                style={blockStyle}
                aria-hidden={isDecorative || undefined}
                data-ppt-block-id={block.id}
                data-ppt-block-kind={block.kind}
                onClick={
                  isDecorative
                    ? undefined
                    : (e) => {
                        e.stopPropagation();
                        onSelectBlock(block);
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
                ) : block.kind === "image" && block.imageDataUrl ? (
                  <img
                    src={block.imageDataUrl}
                    alt={block.text || ""}
                    className={styles.blockImage}
                    style={{ objectFit: block.objectFit ?? "contain" }}
                    draggable={false}
                  />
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
                                  const cellStyle: React.CSSProperties = {
                                    backgroundColor: cell.fill,
                                    color: cell.color,
                                    fontWeight: cell.bold ? 600 : 400,
                                    textAlign: cell.align,
                                  };
                                  cellStyle.fontSize = `${cellFontPx}px`;
                                  return (
                                    <td
                                      key={ci}
                                      colSpan={cell.colSpan}
                                      rowSpan={cell.rowSpan}
                                      className={styles.tableCell}
                                      style={cellStyle}
                                    >
                                      {cell.text}
                                    </td>
                                  );
                                })}
                              </tr>
                            ))
                          : block.rows?.map((row, ri) => (
                              <tr key={ri}>
                                {row.map((cell, ci) => (
                                  <td key={ci} className={styles.tableCell}>
                                    {cell}
                                  </td>
                                ))}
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
                      return (
                        <p key={pi} className={styles.paragraph} style={pStyle}>
                          {para.bullet && <span className={styles.bullet}>{para.bullet}</span>}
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
                                {run.text}
                              </span>
                            );
                          })}
                        </p>
                      );
                    })}
                  </div>
                ) : block.text ? (
                  <div className={styles.textFlow}>
                    <p className={styles.paragraph}>{block.text}</p>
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
