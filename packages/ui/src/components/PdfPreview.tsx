import { useEffectEvent } from "react";
import type { SearchLocation } from "../../../shared/src/Types.js";
import type React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  FileCheck2,
  FileText,
  Loader2,
  Search,
  Sparkles,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import * as pdfjsLib from "pdfjs-dist";
import pdfWorkerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import type { PdfRegionRect } from "../../../shared/src/Types.js";
import { ResponsiveToolbarActions, type ToolbarActionItem } from "./EditorTools.js";
import { PdfAnchorSelectionBar, PdfSearchBar } from "./PdfPreviewBars.js";
import { t as translate } from "@veloom/shared/I18n.js";
import { useT } from "../app/UseLocale.js";

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

interface PdfAnchor {
  pageNumber: number;
  regionRect?: PdfRegionRect;
  extractedText: string;
}

interface PdfTextSpan {
  start: number;
  end: number;
  rect: PdfRegionRect;
}

interface CachedPageText {
  fullText: string;
  lowerText: string;
  spans: PdfTextSpan[];
}

interface PdfSearchHit {
  id: string;
  pageNumber: number;
  rects: PdfRegionRect[];
  snippet: string;
}

interface Props {
  relativePath: string;
  fileName?: string;
  filePath?: string;
  pdfBase64: string;
  docKindLabel?: string;
  modeSwitchItem?: ToolbarActionItem;
  location?: Extract<SearchLocation, { kind: "pdf" }>;
  compact?: boolean;
  onBack?: () => void;
  backLabel?: string;
  fileActions?: React.ReactNode;
  extraMenuActions?: React.ReactNode;
  onAnchorChange: (anchor: PdfAnchor | null) => void;
  onAskAi: (promptText: string) => void;
  onAskHere?: () => void;
}

function base64ToUint8Array(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function formatRectPct(rect: PdfRegionRect): string {
  const pct = (n: number) => `${Math.round(n * 100)}%`;
  return `(${pct(rect.x)}, ${pct(rect.y)}, ${pct(rect.w)}×${pct(rect.h)})`;
}

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

async function extractPageSearchIndex(
  doc: pdfjsLib.PDFDocumentProxy,
  pageNo: number
): Promise<CachedPageText> {
  const page = await doc.getPage(pageNo);
  const viewport = page.getViewport({ scale: 1 });
  const textContent = await page.getTextContent();

  let fullText = "";
  const spans: PdfTextSpan[] = [];

  for (const rawItem of textContent.items) {
    if (!("str" in rawItem) || !rawItem.str) continue;
    const str = rawItem.str;
    const start = fullText.length;
    fullText += str;
    const end = fullText.length;

    const tx = pdfjsLib.Util.transform(viewport.transform, rawItem.transform);
    const fontHeight = Math.max(6, Math.hypot(tx[2], tx[3]) || rawItem.height || 10);
    const boxW = Math.max(4, rawItem.width || fontHeight * str.length * 0.55);
    const x = clamp01(tx[4] / viewport.width);
    const y = clamp01((tx[5] - fontHeight * 0.85) / viewport.height);
    const w = clamp01(boxW / viewport.width);
    const h = clamp01((fontHeight * 1.15) / viewport.height);

    spans.push({
      start,
      end,
      rect: { x, y, w: Math.max(0.01, Math.min(1 - x, w)), h: Math.max(0.012, Math.min(1 - y, h)) },
    });

    if ("hasEOL" in rawItem && rawItem.hasEOL) {
      fullText += " ";
    }
  }

  return {
    fullText,
    lowerText: fullText.toLowerCase(),
    spans,
  };
}

function computeMatchRects(pageText: CachedPageText, matchStart: number, matchEnd: number): PdfRegionRect[] {
  const rects: PdfRegionRect[] = [];
  for (const span of pageText.spans) {
    if (span.end <= matchStart) continue;
    if (span.start >= matchEnd) break;
    const spanLen = Math.max(1, span.end - span.start);
    const overlapStart = Math.max(span.start, matchStart);
    const overlapEnd = Math.min(span.end, matchEnd);
    const leftRatio = (overlapStart - span.start) / spanLen;
    const widthRatio = Math.max(0.08, (overlapEnd - overlapStart) / spanLen);
    rects.push({
      x: clamp01(span.rect.x + span.rect.w * leftRatio),
      y: span.rect.y,
      w: Math.max(0.01, Math.min(1, span.rect.w * widthRatio)),
      h: span.rect.h,
    });
  }
  return rects;
}

function buildHitSnippet(fullText: string, start: number, len: number): string {
  const from = Math.max(0, start - 36);
  const to = Math.min(fullText.length, start + len + 48);
  const piece = fullText.slice(from, to).replace(/\s+/g, " ").trim();
  return `${from > 0 ? "…" : ""}${piece}${to < fullText.length ? "…" : ""}`;
}

export function PdfPreview({
  relativePath,
  fileName,
  filePath,
  pdfBase64,
  docKindLabel = "PDF",
  modeSwitchItem,
  location,
  compact = false,
  onBack,
  backLabel,
  fileActions,
  extraMenuActions,
  onAnchorChange,
  onAskAi,
  onAskHere,
}: Props) {
  const { t } = useT();
  const resolvedBackLabel = backLabel ?? t("sf.common.backToFiles");
  const [pdfDoc, setPdfDoc] = useState<pdfjsLib.PDFDocumentProxy | null>(null);
  const [numPages, setNumPages] = useState(0);
  const [pageNumber, setPageNumber] = useState(1);
  const [pageInput, setPageInput] = useState("1");
  const [zoom, setZoom] = useState(1.0);
  const [stageWidth, setStageWidth] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // In-document search state
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [searchHits, setSearchHits] = useState<PdfSearchHit[]>([]);
  const [activeHitIdx, setActiveHitIdx] = useState(0);

  // Box region selection state (normalized 0..1)
  const [dragStart, setDragStart] = useState<{ x: number; y: number } | null>(null);
  const [draftRect, setDraftRect] = useState<PdfRegionRect | null>(null);
  const [anchor, setAnchor] = useState<PdfAnchor | null>(null);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const canvasBoxRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const dragStartRef = useRef<{ x: number; y: number } | null>(null);
  const draftRectRef = useRef<PdfRegionRect | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const renderTaskRef = useRef<pdfjsLib.RenderTask | null>(null);
  const currentViewportRef = useRef<pdfjsLib.PageViewport | null>(null);
  const currentPageRef = useRef<pdfjsLib.PDFPageProxy | null>(null);
  const pageTextCacheRef = useRef<Map<number, CachedPageText>>(new Map());

  useEffect(() => {
    setPageInput(String(pageNumber));
  }, [pageNumber]);

  const notifyAnchor = useEffectEvent(onAnchorChange);
  useEffect(() => {
    let cancelled = false;
    setPdfDoc(null);
    setNumPages(0);
    setLoading(true);
    setError(null);
    setAnchor(null);
    setDraftRect(null);
    setSearchHits([]);
    setActiveHitIdx(0);
    pageTextCacheRef.current.clear();
    notifyAnchor(null);

    let loadingTask: pdfjsLib.PDFDocumentLoadingTask | null = null;
    try {
      const bytes = base64ToUint8Array(pdfBase64);
      loadingTask = pdfjsLib.getDocument({ data: bytes });
    } catch (err) {
      setError(err instanceof Error ? err.message : translate("sf.pdf.decodeFailed"));
      setLoading(false);
      return;
    }
    loadingTask.promise
      .then((doc) => {
        if (cancelled) {
          void doc.cleanup();
          return;
        }
        setPdfDoc(doc);
        setNumPages(doc.numPages);
        setPageNumber(1);
      })
      .catch((err) => {
        if (!cancelled) {
          setPdfDoc(null);
          setError(err instanceof Error ? err.message : translate("sf.pdf.loadFailed"));
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
      void loadingTask?.destroy();
    };
  }, [pdfBase64]);

  useEffect(() => {
    if (pdfDoc && location) setPageNumber(Math.min(pdfDoc.numPages, Math.max(1, location.page)));
  }, [pdfDoc, location]);

  useEffect(() => {
    const el = stageRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let raf = 0;
    const ro = new ResizeObserver((entries) => {
      const nextWidth = Math.round((entries[0]?.contentRect.width ?? el.clientWidth) / 16) * 16;
      if (!raf) {
        raf = window.requestAnimationFrame(() => {
          raf = 0;
          setStageWidth((prev) => (prev === nextWidth ? prev : nextWidth));
        });
      }
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
      if (raf) window.cancelAnimationFrame(raf);
    };
  }, []);

  useEffect(() => {
    if (!pdfDoc) return;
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
        if (cancelled) return;

        const page = await pdfDoc.getPage(pageNumber);
        if (cancelled) return;
        currentPageRef.current = page;

        const baseViewport = page.getViewport({ scale: 1 });
        const pad = compact ? 14 : 34;
        const containerWidth = stageRef.current?.clientWidth
          ? Math.max(240, Math.min(820, stageRef.current.clientWidth - pad))
          : compact
            ? 300
            : 760;
        const fitScale = containerWidth / baseViewport.width;
        const cssScale = Math.max(0.35, Math.min(3, fitScale * zoom));
        const dpr = Math.min(2, window.devicePixelRatio || 1);

        const cssViewport = page.getViewport({ scale: cssScale });
        const renderViewport = page.getViewport({ scale: cssScale * dpr });
        currentViewportRef.current = cssViewport;

        const canvas = canvasRef.current;
        if (!canvas) return;
        const ctx = canvas.getContext("2d");
        if (!ctx) return;

        canvas.dataset.renderedPage = "";
        canvas.width = Math.floor(renderViewport.width);
        canvas.height = Math.floor(renderViewport.height);
        canvas.style.width = `${Math.floor(cssViewport.width)}px`;
        canvas.style.height = `${Math.floor(cssViewport.height)}px`;

        const task = page.render({ canvasContext: ctx, viewport: renderViewport, canvas });
        renderTaskRef.current = task;
        await task.promise;
        if (!cancelled && renderTaskRef.current === task) canvas.dataset.renderedPage = String(pageNumber);
        if (renderTaskRef.current === task) renderTaskRef.current = null;
      } catch (err) {
        if (!cancelled && !(err instanceof Error && err.name === "RenderingCancelledException")) {
          setError(err instanceof Error ? err.message : translate("sf.pdf.renderPageFailed"));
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
  }, [pdfDoc, pageNumber, zoom, compact, stageWidth]);

  // Run full-document PDF search whenever searchQuery changes
  useEffect(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!pdfDoc || !searchOpen || !q) {
      setSearchHits([]);
      setActiveHitIdx(0);
      setSearching(false);
      return;
    }

    let cancelled = false;
    setSearching(true);
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const hits: PdfSearchHit[] = [];
          const MAX_HITS = 250;
          for (let p = 1; p <= pdfDoc.numPages; p += 1) {
            if (cancelled) return;
            let cached = pageTextCacheRef.current.get(p);
            if (!cached) {
              cached = await extractPageSearchIndex(pdfDoc, p);
              pageTextCacheRef.current.set(p, cached);
            }
            let pos = 0;
            let pageHitSeq = 0;
            while (pos <= cached.lowerText.length - q.length) {
              const found = cached.lowerText.indexOf(q, pos);
              if (found === -1) break;
              const rects = computeMatchRects(cached, found, found + q.length);
              hits.push({
                id: `p${p}-h${++pageHitSeq}`,
                pageNumber: p,
                rects,
                snippet: buildHitSnippet(cached.fullText, found, q.length),
              });
              if (hits.length >= MAX_HITS) break;
              pos = found + Math.max(1, q.length);
            }
            if (hits.length >= MAX_HITS) break;
          }
          if (cancelled) return;
          setSearchHits(hits);
          if (hits.length > 0) {
            // Prefer first hit on or after current page
            const firstFromHere = hits.findIndex((h) => h.pageNumber >= pageNumber);
            const nextIdx = firstFromHere >= 0 ? firstFromHere : 0;
            setActiveHitIdx(nextIdx);
            const targetPage = hits[nextIdx].pageNumber;
            if (targetPage !== pageNumber) {
              setPageNumber(targetPage);
            }
          } else {
            setActiveHitIdx(0);
          }
        } finally {
          if (!cancelled) setSearching(false);
        }
      })();
    }, 150);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [pdfDoc, searchOpen, searchQuery]);

  const jumpToSearchHit = useCallback(
    (delta: number) => {
      if (searchHits.length === 0) return;
      const nextIdx = (activeHitIdx + delta + searchHits.length) % searchHits.length;
      setActiveHitIdx(nextIdx);
      const hit = searchHits[nextIdx];
      if (hit && hit.pageNumber !== pageNumber) {
        setPageNumber(hit.pageNumber);
      }
    },
    [searchHits, activeHitIdx, pageNumber]
  );

  const openSearchBar = useCallback(() => {
    setSearchOpen(true);
    requestAnimationFrame(() => {
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    });
  }, []);

  const extractTextInRegion = useCallback(async (rect?: PdfRegionRect): Promise<string> => {
    const page = currentPageRef.current;
    const viewport = currentViewportRef.current;
    if (!page || !viewport) return "";
    try {
      const textContent = await page.getTextContent();
      const parts: string[] = [];
      for (const item of textContent.items) {
        if (!("str" in item) || !item.str) continue;
        if (!rect) {
          parts.push(item.str);
          continue;
        }
        const tx = pdfjsLib.Util.transform(viewport.transform, item.transform);
        const px = tx[4] / viewport.width;
        const py = tx[5] / viewport.height;
        const margin = 0.025;
        if (
          px >= rect.x - margin &&
          px <= rect.x + rect.w + margin &&
          py >= rect.y - margin &&
          py <= rect.y + rect.h + margin
        ) {
          parts.push(item.str);
        }
      }
      return parts.join(" ").replace(/\s+/g, " ").trim();
    } catch {
      return "";
    }
  }, []);

  const getNormalizedClientPointer = useCallback(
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

  const finalizeDragSelection = useCallback(async () => {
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
    const nextAnchor: PdfAnchor = {
      pageNumber,
      regionRect: finalRect,
      extractedText: extracted,
    };
    setAnchor(nextAnchor);
    onAnchorChange(nextAnchor);
  }, [extractTextInRegion, onAnchorChange, pageNumber]);

  useEffect(() => {
    if (!dragStart) return;
    const onWindowMove = (ev: MouseEvent) => {
      const start = dragStartRef.current;
      if (!start) return;
      const pt = getNormalizedClientPointer(ev.clientX, ev.clientY);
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
      void finalizeDragSelection();
    };
    window.addEventListener("mousemove", onWindowMove);
    window.addEventListener("mouseup", onWindowUp);
    return () => {
      window.removeEventListener("mousemove", onWindowMove);
      window.removeEventListener("mouseup", onWindowUp);
    };
  }, [dragStart, finalizeDragSelection, getNormalizedClientPointer]);

  function handleMouseDown(e: React.MouseEvent<HTMLDivElement>) {
    if (e.button !== 0) return;
    const pt = getNormalizedClientPointer(e.clientX, e.clientY);
    if (!pt) return;
    const startRect: PdfRegionRect = { x: pt.x, y: pt.y, w: 0, h: 0 };
    dragStartRef.current = pt;
    draftRectRef.current = startRect;
    setDragStart(pt);
    setDraftRect(startRect);
  }

  async function handleAnchorFullPage() {
    const extracted = await extractTextInRegion(undefined);
    const nextAnchor: PdfAnchor = {
      pageNumber,
      extractedText: extracted.slice(0, 1200),
    };
    setDraftRect(null);
    setAnchor(nextAnchor);
    onAnchorChange(nextAnchor);
  }

  function clearAnchor() {
    setDraftRect(null);
    setAnchor(null);
    onAnchorChange(null);
  }

  function goPage(next: number) {
    if (numPages <= 0) return;
    const clamped = Math.max(1, Math.min(numPages, Math.floor(next)));
    setPageInput(String(clamped));
    if (clamped === pageNumber) return;
    setPageNumber(clamped);
    clearAnchor();
  }

  function commitPageInput() {
    const parsed = Number.parseInt(pageInput.trim(), 10);
    if (Number.isFinite(parsed) && numPages > 0) {
      goPage(parsed);
    } else {
      setPageInput(String(pageNumber));
    }
  }

  const displayRect = draftRect ?? (anchor?.pageNumber === pageNumber ? (anchor.regionRect ?? null) : null);
  const activeHit = searchHits[activeHitIdx] ?? null;
  const pageHighlightRects = useMemo(() => {
    if (!searchOpen || searchHits.length === 0) return [];
    const list: Array<{ key: string; rect: PdfRegionRect; isActive: boolean }> = [];
    searchHits.forEach((hit, idx) => {
      if (hit.pageNumber !== pageNumber) return;
      const isActive = idx === activeHitIdx;
      hit.rects.forEach((rect, rIdx) => {
        list.push({ key: `${hit.id}-${rIdx}`, rect, isActive });
      });
    });
    return list;
  }, [searchOpen, searchHits, pageNumber, activeHitIdx]);

  return (
    <div
      className={compact ? "pdf-wrap compact" : "pdf-wrap"}
      tabIndex={-1}
      onKeyDown={(e) => {
        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f") {
          e.preventDefault();
          openSearchBar();
        }
      }}
    >
      <header
        className="editor-header office-single-header"
        role="toolbar"
        aria-label={t("sf.pdf.toolbarAria")}
      >
        <div className="editor-header-start">
          {onBack && (
            <button
              type="button"
              className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
              title={resolvedBackLabel}
              aria-label={resolvedBackLabel}
              onClick={onBack}
            >
              <ArrowLeft size={15} />
            </button>
          )}
          <span
            className="vl-capsule-pill vl-capsule-identity editor-identity"
            title={filePath || relativePath}
          >
            <FileText size={14} />
            <strong>{fileName || relativePath.split("/").pop() || relativePath}</strong>
          </span>
          <span className="vl-right-header-meta">
            <FileText size={13} />
            <span>PDF</span>
          </span>
        </div>

        <div className="editor-header-actions">
          {(() => {
            const zoomPct = Math.round(zoom * 100);
            const pdfItems: ToolbarActionItem[] = [
              {
                id: "pdf-pages",
                label: t("sf.pdf.pagingLabel", { page: pageNumber, total: numPages || "—" }),
                icon: <ChevronRight size={14} />,
                priority: 5,
                control: (
                  <div
                    className="vl-capsule-view pdf-page-capsule"
                    role="group"
                    aria-label={t("sf.pdf.pagingAria")}
                  >
                    <button
                      type="button"
                      className="vl-capsule-view-btn"
                      disabled={pageNumber <= 1}
                      onClick={() => goPage(pageNumber - 1)}
                      title={t("sf.pdf.prevPage")}
                      aria-label={t("sf.pdf.prevPage")}
                    >
                      <ChevronLeft size={13} />
                    </button>
                    <span className="pdf-page-jump">
                      <input
                        type="text"
                        inputMode="numeric"
                        className="pdf-page-input"
                        aria-label={t("sf.pdf.jumpPageAria")}
                        title={t("sf.pdf.jumpPageTitle")}
                        value={pageInput}
                        disabled={numPages <= 0}
                        onChange={(e) => setPageInput(e.target.value.replace(/[^\d]/g, ""))}
                        onBlur={commitPageInput}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            commitPageInput();
                            e.currentTarget.blur();
                          } else if (e.key === "Escape") {
                            setPageInput(String(pageNumber));
                            e.currentTarget.blur();
                          }
                        }}
                      />
                      <span className="pdf-page-total">/ {numPages || "—"}</span>
                    </span>
                    <button
                      type="button"
                      className="vl-capsule-view-btn"
                      disabled={pageNumber >= numPages}
                      onClick={() => goPage(pageNumber + 1)}
                      title={t("sf.pdf.nextPage")}
                      aria-label={t("sf.pdf.nextPage")}
                    >
                      <ChevronRight size={13} />
                    </button>
                  </div>
                ),
                submenu: [
                  {
                    id: "pdf-prev",
                    label: t("sf.pdf.prevPage"),
                    icon: <ChevronLeft size={14} />,
                    disabled: pageNumber <= 1,
                    onSelect: () => goPage(pageNumber - 1),
                  },
                  {
                    id: "pdf-next",
                    label: t("sf.pdf.nextPage"),
                    icon: <ChevronRight size={14} />,
                    disabled: pageNumber >= numPages,
                    onSelect: () => goPage(pageNumber + 1),
                  },
                ],
              },
              {
                id: "pdf-zoom",
                label: t("sf.common.zoomPct", { pct: zoomPct }),
                icon: <ZoomIn size={14} />,
                priority: 30,
                control: (
                  <div
                    className="vl-capsule-view pdf-zoom-capsule"
                    role="group"
                    aria-label={t("sf.pdf.zoomAria")}
                  >
                    <button
                      type="button"
                      className="vl-capsule-view-btn"
                      onClick={() => setZoom((z) => Math.max(0.5, Number((z - 0.15).toFixed(2))))}
                      title={t("sf.common.zoomOut")}
                      aria-label={t("sf.common.zoomOut")}
                    >
                      <ZoomOut size={13} />
                    </button>
                    <span className="dp-zoom-label">{zoomPct}%</span>
                    <button
                      type="button"
                      className="vl-capsule-view-btn"
                      onClick={() => setZoom((z) => Math.min(2.2, Number((z + 0.15).toFixed(2))))}
                      title={t("sf.common.zoomIn")}
                      aria-label={t("sf.common.zoomIn")}
                    >
                      <ZoomIn size={13} />
                    </button>
                  </div>
                ),
                submenu: [
                  {
                    id: "pdf-zoom-in",
                    label: t("sf.common.zoomInPct", { pct: zoomPct }),
                    icon: <ZoomIn size={14} />,
                    onSelect: () => setZoom((z) => Math.min(2.2, Number((z + 0.15).toFixed(2)))),
                  },
                  {
                    id: "pdf-zoom-out",
                    label: t("sf.common.zoomOut"),
                    icon: <ZoomOut size={14} />,
                    onSelect: () => setZoom((z) => Math.max(0.5, Number((z - 0.15).toFixed(2)))),
                  },
                  {
                    id: "pdf-zoom-reset",
                    label: t("sf.common.zoomReset"),
                    onSelect: () => setZoom(1),
                  },
                ],
              },
              {
                id: "pdf-search",
                label: t("sf.pdf.searchLabel"),
                title: t("sf.pdf.searchTitle"),
                icon: <Search size={13} />,
                priority: 20,
                active: searchOpen,
                activeHint: t("sf.pdf.searchOpenHint"),
                onSelect: () => {
                  if (searchOpen) setSearchOpen(false);
                  else openSearchBar();
                },
              },
              ...(modeSwitchItem ? [modeSwitchItem] : []),
              ...(onAskHere
                ? [
                    {
                      id: "ask-here",
                      label: t("sf.common.askHere"),
                      icon: <Sparkles size={14} />,
                      display: "pill" as const,
                      priority: 10,
                      onSelect: onAskHere,
                    },
                  ]
                : []),
              {
                id: "anchor-full-page",
                label: t("sf.pdf.anchorFullPage"),
                icon: <FileCheck2 size={14} />,
                menuOnly: true,
                onSelect: () => void handleAnchorFullPage(),
              },
            ];

            return (
              <ResponsiveToolbarActions
                items={pdfItems}
                menuLabel={t("sf.pdf.moreActions")}
                extraMenuChildren={
                  extraMenuActions || fileActions ? (
                    <>
                      {extraMenuActions}
                      {fileActions}
                    </>
                  ) : undefined
                }
              />
            );
          })()}
        </div>
      </header>

      {searchOpen && (
        <PdfSearchBar
          relativePath={relativePath}
          searchInputRef={searchInputRef}
          searchQuery={searchQuery}
          searching={searching}
          searchHitsCount={searchHits.length}
          activeHitIdx={activeHitIdx}
          activeHit={activeHit}
          onChangeQuery={setSearchQuery}
          onJumpHit={jumpToSearchHit}
          onClose={() => setSearchOpen(false)}
          onAskAi={onAskAi}
        />
      )}

      <div className="pdf-stage" ref={stageRef}>
        {loading ? (
          <div className="tl-waiting" style={{ margin: "32px auto" }}>
            <Loader2 size={14} className="spin" />
            <span>{t("sf.pdf.rendering")}</span>
          </div>
        ) : error ? (
          <div className="error-banner" style={{ margin: 16 }}>
            {error}
          </div>
        ) : (
          <div ref={canvasBoxRef} className="pdf-canvas-box" onMouseDown={handleMouseDown}>
            <canvas ref={canvasRef} className="pdf-canvas" />
            {pageHighlightRects.map((item) => (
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
          </div>
        )}
      </div>

      {anchor && (
        <PdfAnchorSelectionBar
          relativePath={relativePath}
          anchor={anchor}
          onAskAi={onAskAi}
          onClear={clearAnchor}
        />
      )}

      <footer className="vl-viewer-statusbar">
        <span className="vl-viewer-statusbar-left">
          <FileText size={12} />
          <span>
            {t("sf.pdf.statusBar", {
              kind: docKindLabel,
              page: pageNumber,
              total: numPages || "—",
              zoom: Math.round(zoom * 100),
            })}
          </span>
        </span>
        <span className="vl-viewer-statusbar-right">{t("sf.common.readOnlyPreview")}</span>
      </footer>
    </div>
  );
}
