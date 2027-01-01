import type { PdfAnnotationItem, PdfRegionRect } from "@veloom/shared";
import { t as translate } from "@veloom/shared/I18n.js";
import { pdfTextInBox } from "@veloom/shared/ScopedAttachmentHelpers.js";
import * as pdfjsLib from "pdfjs-dist";
import type React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { clamp01, type PdfAnchor } from "./PdfAnchorHelpers.js";
import { PdfAnnotationLayer, type PdfWatermarkLivePreview, PdfWatermarkOverlay } from "./PdfEditOverlays.js";
import { PdfInteractiveOverlays } from "./PdfInteractiveOverlays.js";
import type { PdfRedactionUiItem } from "./PdfRedactPanel.js";
import type { PdfStampUiItem } from "./PdfSignaturePanel.js";
import type { PdfFreeTextUiItem } from "./PdfTextInspector.js";
import type { PdfEditPanel } from "./UsePdfWorkbench.js";

export type PdfSelectMode = "text" | "region";
export type PdfFitMode = "width" | "page";

interface TextLayerItem {
  key: string;
  str: string;
  leftPct: number;
  topPct: number;
  widthPct: number;
  heightPct: number;
  fontSizePx: number;
}

export interface PdfPageCanvasItemProps {
  pdfDoc: pdfjsLib.PDFDocumentProxy;
  activeDocRef: React.RefObject<pdfjsLib.PDFDocumentProxy | null>;
  pageNumber: number;
  numPages: number;
  isCurrentPage: boolean;
  inActiveWindow?: boolean;
  lazy: boolean;
  compact: boolean;
  stageWidth: number;
  stageHeight: number;
  zoom: number;
  fitMode: PdfFitMode;
  selectMode: PdfSelectMode;
  editMode: boolean;
  saving: boolean;
  annotations: PdfAnnotationItem[];
  selectedAnnotationId: string | null;
  onSelectAnnotation: (id: string | null) => void;
  onUpdateAnnotation?: (item: PdfAnnotationItem, nextContents: string) => Promise<boolean>;
  onDeleteAnnotation: (item: PdfAnnotationItem) => void;
  activePanel?: PdfEditPanel;
  draftTextItems?: PdfFreeTextUiItem[];
  draftStampItems?: PdfStampUiItem[];
  draftRedactions?: PdfRedactionUiItem[];
  onPlaceText?: (page: number, x: number, y: number) => void;
  onMoveText?: (id: string, x: number, y: number) => void;
  onRemoveText?: (id: string) => void;
  onMoveStamp?: (id: string, rect: PdfRegionRect) => void;
  onRemoveStamp?: (id: string) => void;
  onAddRedaction?: (page: number, rect: PdfRegionRect) => void;
  onRemoveRedaction?: (id: string) => void;
  watermarkPreview: PdfWatermarkLivePreview | null;
  quoteRects: PdfRegionRect[];
  firstQuoteRectRef?: React.RefObject<HTMLDivElement | null>;
  searchRects: Array<{ key: string; rect: PdfRegionRect; isActive: boolean }>;
  anchor: PdfAnchor | null;
  onRegisterShell: (pageNumber: number, el: HTMLDivElement | null) => void;
  onRegisterCanvasBox: (pageNumber: number, el: HTMLDivElement | null) => void;
  onAnchorSelected: (anchor: PdfAnchor) => void;
  onPageRendered: (pageNumber: number) => void;
  onRenderError: (message: string) => void;
}

export function PdfPageCanvasItem({
  pdfDoc,
  activeDocRef,
  pageNumber,
  numPages,
  isCurrentPage,
  inActiveWindow = true,
  lazy,
  compact,
  stageWidth,
  stageHeight,
  zoom,
  fitMode,
  selectMode,
  editMode,
  saving,
  annotations,
  selectedAnnotationId,
  onSelectAnnotation,
  onUpdateAnnotation,
  onDeleteAnnotation,
  activePanel = "none",
  draftTextItems = [],
  draftStampItems = [],
  draftRedactions = [],
  onPlaceText,
  onMoveText,
  onRemoveText,
  onMoveStamp,
  onRemoveStamp,
  onAddRedaction,
  onRemoveRedaction,
  watermarkPreview,
  quoteRects,
  firstQuoteRectRef,
  searchRects,
  anchor,
  onRegisterShell,
  onRegisterCanvasBox,
  onAnchorSelected,
  onPageRendered,
  onRenderError,
}: PdfPageCanvasItemProps) {
  const shellRef = useRef<HTMLDivElement | null>(null);
  const canvasBoxRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const textLayerRef = useRef<HTMLDivElement | null>(null);
  const renderTaskRef = useRef<pdfjsLib.RenderTask | null>(null);
  const pageRef = useRef<pdfjsLib.PDFPageProxy | null>(null);
  const viewportRef = useRef<pdfjsLib.PageViewport | null>(null);
  const dragStartRef = useRef<{ x: number; y: number } | null>(null);
  const draftRectRef = useRef<PdfRegionRect | null>(null);

  const [inView, setInView] = useState(!lazy || isCurrentPage);
  const [cssSize, setCssSize] = useState<{ w: number; h: number }>({
    w: compact ? 300 : 620,
    h: compact ? 424 : 876,
  });
  const [textItems, setTextItems] = useState<TextLayerItem[]>([]);
  const [dragStart, setDragStart] = useState<{ x: number; y: number } | null>(null);
  const [draftRect, setDraftRect] = useState<PdfRegionRect | null>(null);

  const onPageRenderedRef = useRef(onPageRendered);
  onPageRenderedRef.current = onPageRendered;
  const onRenderErrorRef = useRef(onRenderError);
  onRenderErrorRef.current = onRenderError;

  useEffect(() => {
    if (!lazy || isCurrentPage) {
      setInView(true);
      return;
    }
    if (!inActiveWindow) {
      setInView(false);
      return;
    }
    const el = shellRef.current;
    if (!el || typeof IntersectionObserver === "undefined") {
      setInView(true);
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        setInView(entries.some((entry) => entry.isIntersecting));
      },
      { rootMargin: "420px 0px" }
    );
    io.observe(el);
    return () => io.disconnect();
  }, [lazy, isCurrentPage, inActiveWindow]);

  const shouldRender = !lazy || isCurrentPage || (inActiveWindow && inView);

  const releaseCanvasResources = useCallback(() => {
    const task = renderTaskRef.current;
    if (task) {
      renderTaskRef.current = null;
      try {
        task.cancel();
      } catch {
        // ignore
      }
    }
    const canvas = canvasRef.current;
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
      canvas.dataset.renderedPage = "";
    }
    if (pageRef.current) {
      try {
        pageRef.current.cleanup();
      } catch {
        // ignore
      }
      pageRef.current = null;
    }
    viewportRef.current = null;
    setTextItems((prev) => (prev.length > 0 ? [] : prev));
  }, []);

  useEffect(() => {
    if (!shouldRender) {
      releaseCanvasResources();
      return;
    }
    if (activeDocRef.current !== pdfDoc) return;
    let cancelled = false;

    void (async () => {
      try {
        const prevTask = renderTaskRef.current;
        if (prevTask) {
          try {
            prevTask.cancel();
          } catch {
            // ignore
          }
          await prevTask.promise.catch(() => {});
          if (renderTaskRef.current === prevTask) renderTaskRef.current = null;
        }
        if (cancelled || activeDocRef.current !== pdfDoc) return;

        const page = await pdfDoc.getPage(pageNumber);
        if (cancelled || activeDocRef.current !== pdfDoc) return;
        pageRef.current = page;

        const baseViewport = page.getViewport({ scale: 1 });
        const padX = compact ? 16 : 40;
        const padY = compact ? 72 : 96;
        const availW =
          stageWidth > 0 ? Math.max(240, Math.min(1160, stageWidth - padX)) : compact ? 300 : 760;
        const widthFitScale = availW / baseViewport.width;
        const heightFitScale =
          stageHeight > 0 ? Math.max(0.35, (stageHeight - padY) / baseViewport.height) : widthFitScale;
        const fitScale = fitMode === "page" ? Math.min(widthFitScale, heightFitScale) : widthFitScale;
        const cssScale = Math.max(0.35, Math.min(3, fitScale * zoom));
        const dpr = Math.min(2, window.devicePixelRatio || 1);

        const cssViewport = page.getViewport({ scale: cssScale });
        const renderViewport = page.getViewport({ scale: cssScale * dpr });
        viewportRef.current = cssViewport;

        const nextW = Math.max(120, Math.floor(cssViewport.width));
        const nextH = Math.max(160, Math.floor(cssViewport.height));
        setCssSize((prev) => (prev.w === nextW && prev.h === nextH ? prev : { w: nextW, h: nextH }));

        const canvas = canvasRef.current;
        if (!canvas) return;
        const ctx = canvas.getContext("2d");
        if (!ctx) return;

        canvas.dataset.renderedPage = "";
        canvas.width = Math.floor(renderViewport.width);
        canvas.height = Math.floor(renderViewport.height);
        canvas.style.width = `${nextW}px`;
        canvas.style.height = `${nextH}px`;

        const task = page.render({ canvasContext: ctx, viewport: renderViewport, canvas });
        renderTaskRef.current = task;
        await task.promise;
        if (cancelled || renderTaskRef.current !== task || activeDocRef.current !== pdfDoc) return;

        canvas.dataset.renderedPage = String(pageNumber);
        renderTaskRef.current = null;
        onPageRenderedRef.current(pageNumber);

        // Populate transparent native TextLayer spans for copy & text-selection anchoring
        if (typeof page.getTextContent === "function") {
          try {
            const textContent = await page.getTextContent();
            if (cancelled || activeDocRef.current !== pdfDoc) return;
            const spans: TextLayerItem[] = [];
            let seq = 0;
            for (const rawItem of textContent.items) {
              if (!("str" in rawItem) || !rawItem.str || !rawItem.str.trim()) continue;
              const tx = pdfjsLib.Util.transform(cssViewport.transform, rawItem.transform);
              const fontSizePx = Math.max(7, Math.hypot(tx[2], tx[3]) || (rawItem.height || 10) * cssScale);
              const rawW = (rawItem.width || 0) * cssScale;
              const estW = Math.max(
                fontSizePx * 0.6,
                rawW > 0 ? rawW : fontSizePx * rawItem.str.length * 0.56
              );
              const leftPct = clamp01(tx[4] / cssViewport.width) * 100;
              const topPct = clamp01((tx[5] - fontSizePx * 0.88) / cssViewport.height) * 100;
              const widthPct = Math.min(100 - leftPct, clamp01(estW / cssViewport.width) * 100);
              const heightPct = Math.min(
                100 - topPct,
                clamp01((fontSizePx * 1.18) / cssViewport.height) * 100
              );
              spans.push({
                key: `${pageNumber}-${++seq}`,
                str: rawItem.str,
                leftPct,
                topPct,
                widthPct: Math.max(0.8, widthPct),
                heightPct: Math.max(1.2, heightPct),
                fontSizePx: Math.round(fontSizePx * 10) / 10,
              });
            }
            setTextItems(spans);
          } catch {
            // Non-fatal: canvas still renders cleanly
          }
        }
      } catch (err) {
        if (
          !cancelled &&
          activeDocRef.current === pdfDoc &&
          !(err instanceof Error && err.name === "RenderingCancelledException")
        ) {
          onRenderErrorRef.current(err instanceof Error ? err.message : translate("sf.pdf.renderPageFailed"));
        }
      }
    })();

    return () => {
      cancelled = true;
      if (renderTaskRef.current) {
        try {
          renderTaskRef.current.cancel();
        } catch {
          // ignore
        }
      }
    };
  }, [
    shouldRender,
    pdfDoc,
    activeDocRef,
    pageNumber,
    zoom,
    fitMode,
    compact,
    stageWidth,
    stageHeight,
    releaseCanvasResources,
  ]);

  useEffect(() => releaseCanvasResources, [releaseCanvasResources]);

  const extractTextInRegion = useCallback(async (rect: PdfRegionRect): Promise<string> => {
    const page = pageRef.current;
    const viewport = viewportRef.current;
    if (!page || !viewport || typeof page.getTextContent !== "function") return "";
    try {
      const textContent = await page.getTextContent();
      const parts: string[] = [];
      for (const item of textContent.items) {
        if (!("str" in item) || !item.str) continue;
        const tx = pdfjsLib.Util.transform(viewport.transform, item.transform);
        const text = pdfTextInBox(item, tx, viewport, rect);
        if (text) parts.push(text);
      }
      return parts.join(" ").replace(/\s+/g, " ").trim();
    } catch {
      return "";
    }
  }, []);

  const getNormalizedPointer = useCallback(
    (clientX: number, clientY: number): { x: number; y: number } | null => {
      const bounds = canvasBoxRef.current?.getBoundingClientRect();
      if (!bounds || bounds.width <= 0 || bounds.height <= 0) return null;
      return {
        x: clamp01((clientX - bounds.left) / bounds.width),
        y: clamp01((clientY - bounds.top) / bounds.height),
      };
    },
    []
  );

  const finalizeDrag = useCallback(async () => {
    const start = dragStartRef.current;
    const finalRect = draftRectRef.current;
    dragStartRef.current = null;
    draftRectRef.current = null;
    setDragStart(null);
    if (!start || !finalRect) return;
    if (finalRect.w < 0.02 || finalRect.h < 0.02) {
      setDraftRect(null);
      return;
    }
    const extracted = await extractTextInRegion(finalRect);
    setDraftRect(null);
    onAnchorSelected({ pageNumber, regionRect: finalRect, extractedText: extracted });
  }, [extractTextInRegion, onAnchorSelected, pageNumber]);

  useEffect(() => {
    if (!dragStart) return;
    const onWindowMove = (ev: MouseEvent) => {
      const start = dragStartRef.current;
      if (!start) return;
      const pt = getNormalizedPointer(ev.clientX, ev.clientY);
      if (!pt) return;
      const nextRect: PdfRegionRect = {
        x: Math.min(start.x, pt.x),
        y: Math.min(start.y, pt.y),
        w: Math.abs(pt.x - start.x),
        h: Math.abs(pt.y - start.y),
      };
      draftRectRef.current = nextRect;
      setDraftRect(nextRect);
    };
    const onWindowUp = () => {
      void finalizeDrag();
    };
    window.addEventListener("mousemove", onWindowMove);
    window.addEventListener("mouseup", onWindowUp);
    return () => {
      window.removeEventListener("mousemove", onWindowMove);
      window.removeEventListener("mouseup", onWindowUp);
    };
  }, [dragStart, finalizeDrag, getNormalizedPointer]);

  function handleMouseDown(e: React.MouseEvent<HTMLDivElement>) {
    if (selectMode !== "region" || e.button !== 0) return;
    const pt = getNormalizedPointer(e.clientX, e.clientY);
    if (!pt) return;
    const startRect: PdfRegionRect = { x: pt.x, y: pt.y, w: 0, h: 0 };
    dragStartRef.current = pt;
    draftRectRef.current = startRect;
    setDragStart(pt);
    setDraftRect(startRect);
  }

  function handleTextMouseUp() {
    if (selectMode !== "text") return;
    const layer = textLayerRef.current;
    const box = canvasBoxRef.current?.getBoundingClientRect();
    const sel = window.getSelection();
    if (!layer || !box || !sel || sel.isCollapsed || sel.rangeCount === 0) return;
    const range = sel.getRangeAt(0);
    if (!layer.contains(range.commonAncestorContainer)) return;
    const text = sel.toString().replace(/\s+/g, " ").trim();
    if (!text) return;
    const r = range.getBoundingClientRect();
    if (r.width <= 1 || r.height <= 1 || box.width <= 0 || box.height <= 0) return;
    const x = clamp01((r.left - box.left) / box.width);
    const y = clamp01((r.top - box.top) / box.height);
    const w = Math.max(0.015, Math.min(1 - x, r.width / box.width));
    const h = Math.max(0.014, Math.min(1 - y, r.height / box.height));
    const clientRects = typeof range.getClientRects === "function" ? Array.from(range.getClientRects()) : [];
    const mergedRects: PdfRegionRect[] = [];
    for (const cr of clientRects) {
      if (cr.width <= 1 || cr.height <= 1) continue;
      const nx = clamp01((cr.left - box.left) / box.width);
      const ny = clamp01((cr.top - box.top) / box.height);
      const nw = Math.max(0.01, Math.min(1 - nx, cr.width / box.width));
      const nh = Math.max(0.01, Math.min(1 - ny, cr.height / box.height));
      const prev = mergedRects[mergedRects.length - 1];
      if (prev && Math.abs(prev.y - ny) < 0.008 && Math.abs(prev.h - nh) < 0.012) {
        const right = Math.max(prev.x + prev.w, nx + nw);
        const left = Math.min(prev.x, nx);
        prev.x = left;
        prev.w = Math.min(1 - left, right - left);
        prev.h = Math.max(prev.h, nh);
      } else {
        mergedRects.push({ x: nx, y: ny, w: nw, h: nh });
      }
    }
    onAnchorSelected({
      pageNumber,
      regionRect: { x, y, w, h },
      regionRects: mergedRects.length > 0 ? mergedRects : undefined,
      extractedText: text.slice(0, 1200),
    });
  }

  const displayRect = draftRect ?? (anchor?.pageNumber === pageNumber ? (anchor.regionRect ?? null) : null);

  const shellClass = useMemo(() => `vl-pdf-page-shell${isCurrentPage ? " is-current" : ""}`, [isCurrentPage]);

  return (
    <div
      ref={(el) => {
        shellRef.current = el;
        onRegisterShell(pageNumber, el);
      }}
      className={shellClass}
      data-pdf-page={pageNumber}
    >
      <div
        ref={(el) => {
          canvasBoxRef.current = el;
          onRegisterCanvasBox(pageNumber, el);
        }}
        className={`pdf-canvas-box${selectMode === "text" ? " is-text-mode" : " is-region-mode"}`}
        style={{ width: cssSize.w, height: cssSize.h }}
        onMouseDown={handleMouseDown}
        onMouseUp={handleTextMouseUp}
      >
        <canvas ref={canvasRef} className="pdf-canvas" />

        {selectMode === "text" && textItems.length > 0 && (
          <div ref={textLayerRef} className="vl-pdf-text-layer" data-pdf-text-layer={pageNumber}>
            {textItems.map((item) => (
              <span
                key={item.key}
                className="vl-pdf-text-span"
                style={{
                  left: `${item.leftPct}%`,
                  top: `${item.topPct}%`,
                  width: `${item.widthPct}%`,
                  height: `${item.heightPct}%`,
                  fontSize: `${item.fontSizePx}px`,
                }}
              >
                {item.str}
              </span>
            ))}
          </div>
        )}

        <PdfAnnotationLayer
          annotations={annotations}
          pageNumber={pageNumber}
          editMode={editMode}
          saving={saving}
          selectedId={selectedAnnotationId}
          onSelect={onSelectAnnotation}
          onUpdate={onUpdateAnnotation}
          onDelete={onDeleteAnnotation}
        />

        {watermarkPreview && (
          <PdfWatermarkOverlay preview={watermarkPreview} pageNumber={pageNumber} totalPages={numPages} />
        )}

        {quoteRects.map((rect, idx) => (
          <div
            key={`quote-${pageNumber}-${idx}`}
            ref={idx === 0 ? firstQuoteRectRef : undefined}
            className="pdf-quote-hit"
            style={{
              left: `${rect.x * 100}%`,
              top: `${rect.y * 100}%`,
              width: `${rect.w * 100}%`,
              height: `${rect.h * 100}%`,
            }}
          />
        ))}

        {searchRects.map((item) => (
          <div
            key={item.key}
            className={`pdf-search-hit ${item.isActive ? "active" : ""}`}
            style={{
              left: `${item.rect.x * 100}%`,
              top: `${item.rect.y * 100}%`,
              width: `${item.rect.w * 100}%`,
              height: `${item.rect.h * 100}%`,
            }}
          />
        ))}

        {displayRect && (
          <div
            className="pdf-region-box"
            style={{
              left: `${displayRect.x * 100}%`,
              top: `${displayRect.y * 100}%`,
              width: `${displayRect.w * 100}%`,
              height: `${displayRect.h * 100}%`,
            }}
          />
        )}

        {editMode && (
          <PdfInteractiveOverlays
            pageNumber={pageNumber}
            activePanel={activePanel}
            canvasBoxRef={canvasBoxRef}
            textItems={draftTextItems}
            stampItems={draftStampItems}
            redactions={draftRedactions}
            onPlaceText={onPlaceText}
            onMoveText={onMoveText}
            onRemoveText={onRemoveText}
            onMoveStamp={onMoveStamp}
            onRemoveStamp={onRemoveStamp}
            onAddRedaction={onAddRedaction}
            onRemoveRedaction={onRemoveRedaction}
          />
        )}
      </div>
    </div>
  );
}
