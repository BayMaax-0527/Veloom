import type { PdfRegionRect, SearchLocation } from "@veloom/shared";
import { t as translate } from "@veloom/shared/I18n.js";
import { ArrowLeft, Check, Edit3, FileText, Loader2 } from "lucide-react";
import * as pdfjsLib from "pdfjs-dist";
import pdfWorkerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import type React from "react";
import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { useT } from "../app/UseLocale.js";
import { CanvasPageDock } from "./CanvasPageDock.js";
import railStyles from "./DocumentThumbRail.module.css";
import { ResponsiveToolbarActions, type ToolbarActionItem } from "./EditorTools.js";
import {
  PdfAnnotationLayer,
  PdfFormFieldsPanel,
  type PdfWatermarkLivePreview,
  PdfWatermarkOverlay,
  PdfWatermarkPanel,
} from "./PdfEditOverlays.js";
import { PdfPageThumbRail } from "./PdfPageThumbRail.js";
import {
  buildPdfToolbarItems,
  PdfAnchorSelectionBar,
  PdfQuoteAnchorBar,
  PdfSearchBar,
  PdfTopEditTools,
} from "./PdfPreviewBars.js";
import {
  base64ToUint8Array,
  buildHitSnippet,
  type CachedPageText,
  clamp01,
  computeMatchRects,
  extractPageSearchIndex,
  findQuoteMatchRects,
  type PdfAnchor,
  type PdfSearchHit,
} from "./PdfPreviewHelpers.js";
import { usePdfWorkbench } from "./UsePdfWorkbench.js";

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

export function resolveBrowserPdfJsAssetOptions(baseHrefOverride?: string): {
  cMapUrl: string;
  cMapPacked: true;
  standardFontDataUrl: string;
} {
  const baseHref =
    baseHrefOverride ??
    (typeof window !== "undefined" && window.location?.href && window.location.href !== "about:blank"
      ? window.location.href
      : "http://localhost/");
  const resolveDir = (rel: string): string => {
    try {
      const href = new URL(rel, baseHref).href;
      return href.endsWith("/") ? href : `${href}/`;
    } catch {
      return rel.endsWith("/") ? rel : `${rel}/`;
    }
  };
  return {
    cMapUrl: resolveDir("./pdfjs/cmaps/"),
    cMapPacked: true,
    standardFontDataUrl: resolveDir("./pdfjs/standard_fonts/"),
  };
}

interface Props {
  relativePath: string;
  fileName?: string;
  filePath?: string;
  projectRoot?: string;
  canEdit?: boolean;
  onReloadFromDisk?: () => Promise<boolean | void> | void;
  pdfBase64: string;
  docKindLabel?: string;
  modeSwitchItem?: ToolbarActionItem;
  primaryAction?: React.ReactNode;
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

export function PdfPreview({
  relativePath,
  fileName,
  filePath,
  projectRoot,
  canEdit = false,
  onReloadFromDisk,
  pdfBase64,
  docKindLabel = "PDF",
  modeSwitchItem,
  primaryAction,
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
  const isEditable = Boolean(canEdit && filePath && projectRoot);
  const workbench = usePdfWorkbench({
    filePath,
    projectRoot,
    canEdit: isEditable,
    pdfBase64,
    onReloadFromDisk,
  });
  const [pdfDoc, setPdfDoc] = useState<pdfjsLib.PDFDocumentProxy | null>(null);
  const [numPages, setNumPages] = useState(0);
  const [pageNumber, setPageNumber] = useState(1);
  const [railOpen, setRailOpen] = useState(!compact);
  const [wmLivePreview, setWmLivePreview] = useState<PdfWatermarkLivePreview | null>(null);
  const [zoom, setZoom] = useState(1.0);
  const [stageWidth, setStageWidth] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [docLoadNonce, setDocLoadNonce] = useState(0);
  const lastLoadedFileKeyRef = useRef<string | null>(null);
  const activeDocRef = useRef<pdfjsLib.PDFDocumentProxy | null>(null);
  const pageNumberRef = useRef(1);
  pageNumberRef.current = pageNumber;

  useEffect(() => {
    setRailOpen(!compact);
  }, [compact]);

  useEffect(() => {
    if (!workbench.editMode || workbench.activePanel !== "watermark") {
      setWmLivePreview(null);
    }
  }, [workbench.editMode, workbench.activePanel]);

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
  const [quoteAnchor, setQuoteAnchor] = useState<{
    page: number;
    quote: string;
    rects: PdfRegionRect[];
  } | null>(null);
  const [renderedPage, setRenderedPage] = useState(0);
  const firstQuoteRectRef = useRef<HTMLDivElement | null>(null);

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

  const notifyAnchor = useEffectEvent(onAnchorChange);
  const docIdentity = filePath || relativePath;
  useEffect(() => {
    let cancelled = false;
    const isSameFile = lastLoadedFileKeyRef.current === docIdentity;
    lastLoadedFileKeyRef.current = docIdentity;
    if (renderTaskRef.current) {
      try {
        renderTaskRef.current.cancel();
      } catch {
        // ignore
      }
      renderTaskRef.current = null;
    }
    activeDocRef.current = null;
    currentPageRef.current = null;
    currentViewportRef.current = null;
    setPdfDoc(null);
    if (!isSameFile) {
      setNumPages(0);
      setLoading(true);
      setQuoteAnchor(null);
    }
    setError(null);
    setAnchor(null);
    setDraftRect(null);
    setRenderedPage(0);
    setSearchHits([]);
    setActiveHitIdx(0);
    pageTextCacheRef.current.clear();
    notifyAnchor(null);

    let loadingTask: pdfjsLib.PDFDocumentLoadingTask | null = null;
    try {
      const bytes = base64ToUint8Array(pdfBase64);
      loadingTask = pdfjsLib.getDocument({
        data: bytes,
        ...resolveBrowserPdfJsAssetOptions(),
      });
    } catch (err) {
      setPdfDoc(null);
      setNumPages(0);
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
        activeDocRef.current = doc;
        setError(null);
        setPdfDoc(doc);
        setNumPages(doc.numPages);
        setDocLoadNonce((prev) => prev + 1);
        const preservedPage = isSameFile ? Math.max(1, Math.min(doc.numPages, pageNumberRef.current)) : 1;
        setPageNumber(preservedPage);
      })
      .catch((err) => {
        if (!cancelled) {
          activeDocRef.current = null;
          setPdfDoc(null);
          setNumPages(0);
          setError(err instanceof Error ? err.message : translate("sf.pdf.loadFailed"));
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
      activeDocRef.current = null;
      void loadingTask?.destroy();
    };
  }, [pdfBase64, docIdentity]);

  useEffect(() => {
    if (!pdfDoc) return;
    if (!location) {
      setQuoteAnchor(null);
      return;
    }
    const targetPage = Math.min(pdfDoc.numPages, Math.max(1, location.page));
    setPageNumber(targetPage);
    const rawQuote = location.quote?.trim();
    if (!rawQuote) {
      setQuoteAnchor(null);
      return;
    }
    let cancelled = false;
    void (async () => {
      let cached = pageTextCacheRef.current.get(targetPage);
      if (!cached) {
        cached = await extractPageSearchIndex(pdfDoc, targetPage);
        pageTextCacheRef.current.set(targetPage, cached);
      }
      if (cancelled) return;
      const rects = findQuoteMatchRects(cached, rawQuote);
      setQuoteAnchor({ page: targetPage, quote: rawQuote, rects });
    })();
    return () => {
      cancelled = true;
    };
  }, [pdfDoc, location]);

  useEffect(() => {
    if (!quoteAnchor || quoteAnchor.rects.length === 0 || renderedPage !== quoteAnchor.page) return;
    const raf = requestAnimationFrame(() => {
      firstQuoteRectRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
    });
    return () => cancelAnimationFrame(raf);
  }, [quoteAnchor, renderedPage]);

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
        if (cancelled || activeDocRef.current !== pdfDoc) return;

        const page = await pdfDoc.getPage(pageNumber);
        if (cancelled || activeDocRef.current !== pdfDoc) return;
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
        if (!cancelled && renderTaskRef.current === task) {
          canvas.dataset.renderedPage = String(pageNumber);
          setError(null);
          setRenderedPage(pageNumber);
        }
        if (renderTaskRef.current === task) renderTaskRef.current = null;
      } catch (err) {
        if (
          !cancelled &&
          activeDocRef.current === pdfDoc &&
          !(err instanceof Error && err.name === "RenderingCancelledException")
        ) {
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
    if (clamped === pageNumber) return;
    setPageNumber(clamped);
    clearAnchor();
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

        {isEditable && workbench.editMode && (
          <PdfTopEditTools
            railOpen={railOpen}
            activePanel={workbench.activePanel}
            formFieldCount={workbench.formFields.length}
            onTogglePagesRail={() => setRailOpen((v) => !v)}
            onSelectAnnotate={() => workbench.setActivePanel("annotate")}
            onTogglePanel={(panel) => workbench.togglePanel(panel)}
          />
        )}

        <div className="editor-header-actions">
          <ResponsiveToolbarActions
            items={buildPdfToolbarItems({
              t,
              searchOpen,
              editMode: isEditable && workbench.editMode,
              modeSwitchItem,
              onToggleSearch: () => {
                if (searchOpen) setSearchOpen(false);
                else openSearchBar();
              },
              onAskHere,
              onAnchorFullPage: () => void handleAnchorFullPage(),
            })}
            primary={
              primaryAction ??
              (isEditable ? (
                <button
                  type="button"
                  className={`vl-capsule-pill ${workbench.editMode ? "vl-capsule-neutral" : "vl-capsule-primary"}`}
                  title={workbench.editMode ? t("sf.pdf.doneEditBtnTitle") : t("sf.pdf.editBtnTitle")}
                  onClick={workbench.toggleEditMode}
                >
                  {workbench.editMode ? <Check size={14} /> : <Edit3 size={14} />}
                  <span>{workbench.editMode ? t("sf.pdf.doneEditBtn") : t("sf.pdf.editBtn")}</span>
                </button>
              ) : undefined)
            }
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

      {quoteAnchor && (
        <PdfQuoteAnchorBar
          pageNumber={quoteAnchor.page}
          currentPage={pageNumber}
          quote={quoteAnchor.quote}
          matchedCount={quoteAnchor.rects.length}
          onJumpToPage={() => goPage(quoteAnchor.page)}
          onClear={() => setQuoteAnchor(null)}
        />
      )}

      <div className={railStyles.workspaceSplit}>
        {railOpen && numPages > 0 && (
          <PdfPageThumbRail
            numPages={numPages}
            currentPage={pageNumber}
            compact={compact}
            editable={isEditable && workbench.editMode}
            saving={workbench.saving}
            reloadNonce={docLoadNonce + workbench.docRevision}
            onJumpPage={(p) => {
              goPage(p);
              if (compact && !(isEditable && workbench.editMode)) setRailOpen(false);
            }}
            onApply={workbench.applyPageChanges}
            onExtract={workbench.extractPages}
            onMerge={workbench.mergePdfs}
            onClose={() => setRailOpen(false)}
          />
        )}

        <div className={railStyles.stageColumn}>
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
                <PdfAnnotationLayer
                  annotations={workbench.annotations}
                  pageNumber={pageNumber}
                  editMode={isEditable && workbench.editMode}
                  saving={workbench.saving}
                  selectedId={workbench.selectedAnnotationId}
                  onSelect={workbench.setSelectedAnnotationId}
                  onDelete={(item) => void workbench.deleteAnnotation(item)}
                />
                {isEditable &&
                  workbench.editMode &&
                  workbench.activePanel === "watermark" &&
                  wmLivePreview && (
                    <PdfWatermarkOverlay
                      preview={wmLivePreview}
                      pageNumber={pageNumber}
                      totalPages={numPages}
                    />
                  )}
                {quoteAnchor &&
                  quoteAnchor.page === pageNumber &&
                  quoteAnchor.rects.map((rect, idx) => (
                    <div
                      key={`quote-${idx}`}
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
          {!loading && !error && (
            <CanvasPageDock
              currentPage={pageNumber}
              totalPages={numPages}
              compact={compact}
              navAriaLabel={t("sf.pdf.pagingAria")}
              prevLabel={t("sf.pdf.prevPage")}
              nextLabel={t("sf.pdf.nextPage")}
              railOpen={railOpen}
              onToggleRail={() => setRailOpen((v) => !v)}
              onGoPage={goPage}
              zoom={{
                zoom,
                minZoom: 0.5,
                maxZoom: 2.2,
                fitActive: Math.abs(zoom - 1) < 0.001,
                onZoomIn: () => setZoom((z) => Math.min(2.2, Number((z + 0.15).toFixed(2)))),
                onZoomOut: () => setZoom((z) => Math.max(0.5, Number((z - 0.15).toFixed(2)))),
                onReset: () => setZoom(1),
                onFit: () => setZoom(1),
              }}
            />
          )}
        </div>

        {isEditable && workbench.editMode && workbench.activePanel === "forms" && (
          <PdfFormFieldsPanel
            compact={compact}
            fields={workbench.formFields}
            saving={workbench.saving}
            onSave={workbench.saveForm}
            onClose={() => workbench.setActivePanel("none")}
          />
        )}

        {isEditable && workbench.editMode && workbench.activePanel === "watermark" && (
          <PdfWatermarkPanel
            compact={compact}
            saving={workbench.saving}
            onPreviewChange={setWmLivePreview}
            onApply={workbench.applyWatermark}
            onClose={() => workbench.setActivePanel("none")}
          />
        )}
      </div>

      {anchor && (
        <PdfAnchorSelectionBar
          relativePath={relativePath}
          anchor={anchor}
          zoom={zoom}
          boundaryRef={stageRef}
          observeRef={canvasBoxRef}
          getAnchor={() => {
            const box = canvasBoxRef.current?.getBoundingClientRect();
            if (!box || box.width <= 0 || box.height <= 0) return null;
            if (anchor.regionRect) {
              return {
                left: box.left + anchor.regionRect.x * box.width,
                right: box.left + (anchor.regionRect.x + anchor.regionRect.w) * box.width,
                top: box.top + anchor.regionRect.y * box.height,
                bottom: box.top + (anchor.regionRect.y + anchor.regionRect.h) * box.height,
              };
            }
            return { left: box.left, right: box.right, top: box.top + 8, bottom: box.top + 40 };
          }}
          editMode={isEditable && workbench.editMode}
          saving={workbench.saving}
          onHighlight={(rect, note) =>
            workbench.addAnnotation({ page: anchor.pageNumber, kind: "highlight", rect, note })
          }
          onAddNote={(rect, note) =>
            workbench.addAnnotation({ page: anchor.pageNumber, kind: "note", rect, note })
          }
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
          {workbench.annotations.length > 0 && (
            <span className="vl-pdf-annot-count-pill">
              · {t("sf.pdf.annotCountBadge", { count: workbench.annotations.length })}
            </span>
          )}
        </span>
        <span className="vl-viewer-statusbar-right">
          {isEditable && workbench.editMode ? t("sf.pdf.editStatusHint") : t("sf.common.readOnlyPreview")}
        </span>
      </footer>
    </div>
  );
}
