import type { PdfRegionRect } from "@veloom/shared";
import { X } from "lucide-react";
import type React from "react";
import { useEffect, useRef, useState } from "react";
import { useT } from "../app/UseLocale.js";
import { clamp01 } from "./PdfAnchorHelpers.js";
import type { PdfRedactionUiItem } from "./PdfRedactPanel.js";
import type { PdfStampUiItem } from "./PdfSignaturePanel.js";
import type { PdfFreeTextUiItem } from "./PdfTextInspector.js";
import extras from "./PdfWorkbenchExtras.module.css";
import type { PdfEditPanel } from "./UsePdfWorkbench.js";

export interface PdfInteractiveOverlaysProps {
  pageNumber: number;
  activePanel: PdfEditPanel;
  canvasBoxRef: React.RefObject<HTMLDivElement | null>;
  textItems: PdfFreeTextUiItem[];
  stampItems: PdfStampUiItem[];
  redactions: PdfRedactionUiItem[];
  onPlaceText?: (page: number, x: number, y: number) => void;
  onMoveText?: (id: string, x: number, y: number) => void;
  onRemoveText?: (id: string) => void;
  onMoveStamp?: (id: string, rect: PdfRegionRect) => void;
  onRemoveStamp?: (id: string) => void;
  onAddRedaction?: (page: number, rect: PdfRegionRect) => void;
  onRemoveRedaction?: (id: string) => void;
}

export function PdfInteractiveOverlays({
  pageNumber,
  activePanel,
  canvasBoxRef,
  textItems,
  stampItems,
  redactions,
  onPlaceText,
  onMoveText,
  onRemoveText,
  onMoveStamp,
  onRemoveStamp,
  onAddRedaction,
  onRemoveRedaction,
}: PdfInteractiveOverlaysProps) {
  const { t } = useT();
  const [redactDrag, setRedactDrag] = useState<PdfRegionRect | null>(null);
  const redactStartRef = useRef<{ x: number; y: number } | null>(null);
  const redactRectRef = useRef<PdfRegionRect | null>(null);
  const activeDragCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      activeDragCleanupRef.current?.();
      activeDragCleanupRef.current = null;
    };
  }, []);

  const pageTexts = textItems.filter((item) => item.page === pageNumber);
  const pageStamps = stampItems.filter((item) => item.page === pageNumber);
  const pageRedacts = redactions.filter((item) => item.page === pageNumber);

  const getNormPt = (clientX: number, clientY: number) => {
    const box = canvasBoxRef.current?.getBoundingClientRect();
    if (!box || box.width <= 0 || box.height <= 0) return null;
    return {
      x: clamp01((clientX - box.left) / box.width),
      y: clamp01((clientY - box.top) / box.height),
    };
  };

  const isDraggingRedact = Boolean(redactDrag);

  useEffect(() => {
    if (!isDraggingRedact) return;
    const onMove = (e: MouseEvent) => {
      const start = redactStartRef.current;
      const pt = getNormPt(e.clientX, e.clientY);
      if (!start || !pt) return;
      const next: PdfRegionRect = {
        x: Math.min(start.x, pt.x),
        y: Math.min(start.y, pt.y),
        w: Math.abs(pt.x - start.x),
        h: Math.abs(pt.y - start.y),
      };
      redactRectRef.current = next;
      setRedactDrag(next);
    };
    const onUp = () => {
      const finalRect = redactRectRef.current;
      redactStartRef.current = null;
      redactRectRef.current = null;
      setRedactDrag(null);
      if (finalRect && finalRect.w >= 0.015 && finalRect.h >= 0.012) {
        onAddRedaction?.(pageNumber, finalRect);
      }
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    window.addEventListener("blur", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      window.removeEventListener("blur", onUp);
    };
  }, [isDraggingRedact, pageNumber, onAddRedaction]);

  function startMoveDrag(e: React.MouseEvent, onMove: (dxNorm: number, dyNorm: number) => void) {
    e.stopPropagation();
    e.preventDefault();
    const box = canvasBoxRef.current?.getBoundingClientRect();
    if (!box || box.width <= 0 || box.height <= 0) return;
    activeDragCleanupRef.current?.();
    const startX = e.clientX;
    const startY = e.clientY;
    const handleMove = (ev: MouseEvent) => {
      onMove((ev.clientX - startX) / box.width, (ev.clientY - startY) / box.height);
    };
    const cleanup = () => {
      window.removeEventListener("mousemove", handleMove);
      window.removeEventListener("mouseup", cleanup);
      window.removeEventListener("blur", cleanup);
      if (activeDragCleanupRef.current === cleanup) {
        activeDragCleanupRef.current = null;
      }
    };
    activeDragCleanupRef.current = cleanup;
    window.addEventListener("mousemove", handleMove);
    window.addEventListener("mouseup", cleanup);
    window.addEventListener("blur", cleanup);
  }

  return (
    <>
      {activePanel === "text" && onPlaceText && (
        <div
          className={extras.interactiveCaptureLayer}
          data-pdf-text-capture={pageNumber}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            const pt = getNormPt(e.clientX, e.clientY);
            if (pt) onPlaceText(pageNumber, pt.x, pt.y);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              e.stopPropagation();
              onPlaceText(pageNumber, 0.5, 0.5);
            }
          }}
        />
      )}

      {activePanel === "redact" && onAddRedaction && (
        <div
          className={extras.interactiveCaptureLayer}
          data-pdf-redact-capture={pageNumber}
          onMouseDown={(e) => {
            if (e.button !== 0) return;
            e.stopPropagation();
            const pt = getNormPt(e.clientX, e.clientY);
            if (!pt) return;
            redactStartRef.current = pt;
            const initial: PdfRegionRect = { x: pt.x, y: pt.y, w: 0, h: 0 };
            redactRectRef.current = initial;
            setRedactDrag(initial);
          }}
        />
      )}

      {pageTexts.map((item) => {
        const colorCls =
          item.color === "blue"
            ? extras.freeTextBlue
            : item.color === "red"
              ? extras.freeTextRed
              : extras.freeTextBlack;
        const sizeCls =
          item.fontSizePt === 18
            ? extras.freeTextLg
            : item.fontSizePt === 14
              ? extras.freeTextMd
              : extras.freeTextSm;
        const origX = item.x;
        const origY = item.y;
        return (
          <div
            key={item.id}
            className={`${extras.freeTextPin} ${colorCls} ${sizeCls}`}
            style={{ left: `${item.x * 100}%`, top: `${item.y * 100}%` }}
            onMouseDown={(e) =>
              startMoveDrag(e, (dx, dy) => onMoveText?.(item.id, clamp01(origX + dx), clamp01(origY + dy)))
            }
          >
            <span>{item.text}</span>
            {onRemoveText && (
              <button
                type="button"
                className={extras.overlayDeleteBtn}
                aria-label={t("ah.pdf.removeText")}
                title={t("ah.pdf.removeText")}
                onMouseDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  onRemoveText(item.id);
                }}
              >
                <X size={10} />
              </button>
            )}
          </div>
        );
      })}

      {pageStamps.map((item) => {
        const startRect = item.rect;
        return (
          <div
            key={item.id}
            className={extras.stampBox}
            style={{
              left: `${item.rect.x * 100}%`,
              top: `${item.rect.y * 100}%`,
              width: `${item.rect.w * 100}%`,
              height: `${item.rect.h * 100}%`,
            }}
            onMouseDown={(e) =>
              startMoveDrag(e, (dx, dy) =>
                onMoveStamp?.(item.id, {
                  ...startRect,
                  x: clamp01(Math.min(1 - startRect.w, startRect.x + dx)),
                  y: clamp01(Math.min(1 - startRect.h, startRect.y + dy)),
                })
              )
            }
          >
            <img src={item.dataUrl} alt="" className={extras.stampImg} draggable={false} />
            {onRemoveStamp && (
              <button
                type="button"
                className={extras.overlayDeleteBtn}
                aria-label={t("ah.pdf.removeStamp")}
                title={t("ah.pdf.removeStamp")}
                onMouseDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  onRemoveStamp(item.id);
                }}
              >
                <X size={10} />
              </button>
            )}
            <div
              className={extras.resizeGrip}
              onMouseDown={(e) =>
                startMoveDrag(e, (dx) => {
                  const nextW = Math.max(0.05, Math.min(1 - startRect.x, startRect.w + dx));
                  const nextH = Math.max(0.03, Math.min(1 - startRect.y, nextW / Math.max(0.2, item.aspect)));
                  onMoveStamp?.(item.id, { ...startRect, w: nextW, h: nextH });
                })
              }
            />
          </div>
        );
      })}

      {pageRedacts.map((item) => (
        <div
          key={item.id}
          className={extras.redactDraftBox}
          style={{
            left: `${item.rect.x * 100}%`,
            top: `${item.rect.y * 100}%`,
            width: `${item.rect.w * 100}%`,
            height: `${item.rect.h * 100}%`,
          }}
          onMouseDown={(e) => e.stopPropagation()}
        >
          {onRemoveRedaction && (
            <button
              type="button"
              className={extras.overlayDeleteBtn}
              aria-label={t("ah.pdf.removeRedaction")}
              title={t("ah.pdf.removeRedaction")}
              onClick={(e) => {
                e.stopPropagation();
                onRemoveRedaction(item.id);
              }}
            >
              <X size={10} />
            </button>
          )}
        </div>
      ))}

      {redactDrag && (
        <div
          className={extras.redactDraftBox}
          style={{
            left: `${redactDrag.x * 100}%`,
            top: `${redactDrag.y * 100}%`,
            width: `${redactDrag.w * 100}%`,
            height: `${redactDrag.h * 100}%`,
          }}
        />
      )}
    </>
  );
}
