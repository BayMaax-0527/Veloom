import type { PdfAnnotationItem, PdfRegionRect, SearchLocation } from "@veloom/shared";
import { t as translate } from "@veloom/shared/I18n.js";
import { basenameWorkspacePath } from "@veloom/shared/WorkspacePath.js";
import { ArrowLeft, Check, Edit3, FileText, GalleryVertical, Loader2, Square } from "lucide-react";
import * as pdfjsLib from "pdfjs-dist";
import pdfWorkerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import type React from "react";
import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { useT } from "../app/UseLocale.js";
import type { AutoSaveScope } from "./AutoSaveRegistry.js";
import { CanvasPageDock } from "./CanvasPageDock.js";
import dockStyles from "./CanvasPageDock.module.css";
import { confirmAction } from "./ConfirmDialog.js";
import railStyles from "./DocumentThumbRail.module.css";
import { ResponsiveToolbarActions, type ToolbarActionItem } from "./EditorTools.js";
import { useFloatingToast } from "./FloatingToast.js";
import { isPageInSlidingWindow, PDF_MAIN_WINDOW_RADIUS } from "./PdfAnchorHelpers.js";
import type { PdfWatermarkLivePreview } from "./PdfEditOverlays.js";
import { type PdfFitMode, PdfPageCanvasItem, type PdfSelectMode } from "./PdfPageCanvasItem.js";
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
  type CachedPageText,
  extractPageSearchIndex,
  findQuoteMatchRects,
  isEditablePdfKeyboardTarget,
  type PdfAnchor,
  resolveBrowserPdfJsAssetOptions,
} from "./PdfPreviewHelpers.js";
import { PdfRightInspectorHost } from "./PdfRightInspectorHost.js";
import { buildPdfPagesDocScope, type PromptAttachmentDocScope } from "./ScopedPreviewSelection.js";
import { usePdfDraftOverlays } from "./UsePdfDraftOverlays.js";
import { usePdfSearch } from "./UsePdfSearch.js";
import { type PdfEditPanel, usePdfWorkbench } from "./UsePdfWorkbench.js";

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

export { resolveBrowserPdfJsAssetOptions };

interface Props {
  relativePath: string;
  fileName?: string;
  filePath?: string;
  projectRoot?: string;
  canEdit?: boolean;
  onReloadFromDisk?: () => Promise<boolean | void> | void;
  onDirtyChange?: (dirty: boolean) => void;
  autoSaveScope?: AutoSaveScope;
  pdfBase64: string | ArrayBuffer;
  docKindLabel?: string;
  modeSwitchItem?: ToolbarActionItem;
  primaryAction?: React.ReactNode;
  location?: Extract<SearchLocation, { kind: "pdf" }>;
  compact?: boolean;
  onBack?: () => void;
  backLabel?: string;
  fileActions?: React.ReactNode;
  extraMenuActions?: React.ReactNode;
  onPageChange?: (pageNumber: number) => void;
  onAnchorChange: (anchor: PdfAnchor | null) => void;
  onAskAi: (promptText: string) => void;
  onAskAiScoped?: (scope: PromptAttachmentDocScope) => void;
  onMultiPagesChange?: (pages: number[]) => void;
  onAskHere?: () => void;
}

export function PdfPreview({
  relativePath,
  fileName,
  filePath,
  projectRoot,
  canEdit = false,
  onReloadFromDisk,
  onDirtyChange,
  autoSaveScope,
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
  onPageChange,
  onAnchorChange,
  onAskAi,
  onAskAiScoped,
  onMultiPagesChange,
  onAskHere,
}: Props) {
  const { t } = useT();
  const toast = useFloatingToast();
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
  const [readFlow, setReadFlow] = useState<"continuous" | "single">("continuous");
  const [selectMode, setSelectMode] = useState<PdfSelectMode>("text");
  const [fitMode, setFitMode] = useState<PdfFitMode>("width");
  const [wmLivePreview, setWmLivePreview] = useState<PdfWatermarkLivePreview | null>(null);
  const [zoom, setZoom] = useState(1.0);
  const [stageDims, setStageDims] = useState({ w: 0, h: 0 });
  const [wrapWidth, setWrapWidth] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [docLoadNonce, setDocLoadNonce] = useState(0);

  const lastLoadedFileKeyRef = useRef<string | null>(null);
  const activeDocRef = useRef<pdfjsLib.PDFDocumentProxy | null>(null);
  const pageNumberRef = useRef(1);
  pageNumberRef.current = pageNumber;
  const programmaticScrollUntilRef = useRef(0);

  const wrapRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const pageShellsRef = useRef<Map<number, HTMLDivElement>>(new Map());
  const canvasBoxesRef = useRef<Map<number, HTMLDivElement>>(new Map());
  const activeAnchorBoxRef = useRef<HTMLDivElement | null>(null);
  const pageTextCacheRef = useRef<Map<number, CachedPageText>>(new Map());
  const firstQuoteRectRef = useRef<HTMLDivElement | null>(null);

  // Selection & quote state
  const [anchor, setAnchor] = useState<PdfAnchor | null>(null);
  const [quoteAnchor, setQuoteAnchor] = useState<{
    page: number;
    quote: string;
    rects: PdfRegionRect[];
  } | null>(null);
  const [renderedPage, setRenderedPage] = useState(0);

  const scrollToPageInStage = useCallback((targetPage: number) => {
    const shell = pageShellsRef.current.get(targetPage);
    if (!shell || typeof shell.scrollIntoView !== "function") return;
    programmaticScrollUntilRef.current = Date.now() + 500;
    shell.scrollIntoView({ behavior: "smooth", block: "start" });
  }, []);

  const search = usePdfSearch({
    pdfDoc,
    pageTextCacheRef,
    pageNumberRef,
    onJumpToPage: (targetPage) => {
      setPageNumber(targetPage);
      if (readFlow === "continuous") {
        requestAnimationFrame(() => scrollToPageInStage(targetPage));
      }
    },
  });
  const resetSearchHitsEvent = useEffectEvent(() => search.resetSearchHits());

  const drafts = usePdfDraftOverlays({
    pdfDoc,
    numPages,
    reloadNonce: docLoadNonce + workbench.docRevision,
    currentPage: pageNumber,
    workbench,
    isEditable,
    compact,
    filePath,
    autoSaveScope,
    onDirtyChange,
    onError: (msg) => toast.error(t("sf.pdf.editFailed", { error: msg })),
  });

  const isNarrowOrMedium = compact || (wrapWidth > 0 && wrapWidth < 960);
  const hasRightInspector =
    isEditable &&
    workbench.editMode &&
    (workbench.activePanel === "annotations" ||
      workbench.activePanel === "forms" ||
      workbench.activePanel === "watermark" ||
      workbench.activePanel === "text" ||
      workbench.activePanel === "stamp" ||
      workbench.activePanel === "redact");

  const notifyPageChange = useEffectEvent((p: number) => {
    onPageChange?.(p);
  });
  useEffect(() => {
    notifyPageChange(pageNumber);
  }, [pageNumber]);

  useEffect(() => {
    setRailOpen(!compact);
  }, [compact]);

  useEffect(() => {
    if (!workbench.editMode || workbench.activePanel !== "watermark") {
      setWmLivePreview(null);
    }
    if (!workbench.editMode) {
      drafts.clearAllDrafts();
    }
  }, [workbench.editMode, workbench.activePanel]);

  const notifyAnchor = useEffectEvent(onAnchorChange);
  const docIdentity = filePath || relativePath;
  useEffect(() => {
    let cancelled = false;
    const isSameFile = lastLoadedFileKeyRef.current === docIdentity;
    lastLoadedFileKeyRef.current = docIdentity;
    activeDocRef.current = null;
    setPdfDoc(null);
    if (!isSameFile) {
      setNumPages(0);
      setLoading(true);
      setQuoteAnchor(null);
    }
    setError(null);
    setAnchor(null);
    setRenderedPage(0);
    resetSearchHitsEvent();
    pageTextCacheRef.current.clear();
    notifyAnchor(null);

    let loadingTask: pdfjsLib.PDFDocumentLoadingTask | null = null;
    try {
      const bytes = base64ToUint8Array(pdfBase64);
      if (bytes.byteLength === 0) {
        setPdfDoc(null);
        setNumPages(0);
        setError(translate("sf.pdf.emptyFileError"));
        setLoading(false);
        return;
      }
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

  // Measure outer wrap width & stage dimensions for responsive fit & anti-squeeze rules
  useEffect(() => {
    const stageEl = stageRef.current;
    const wrapEl = wrapRef.current;
    if (typeof ResizeObserver === "undefined") return;
    let raf = 0;
    const sync = () => {
      if (stageEl) {
        const w = Math.round(stageEl.clientWidth / 16) * 16;
        const h = Math.round(stageEl.clientHeight / 16) * 16;
        setStageDims((prev) => (prev.w === w && prev.h === h ? prev : { w, h }));
      }
      if (wrapEl) {
        const ww = Math.round(wrapEl.clientWidth / 16) * 16;
        setWrapWidth((prev) => (prev === ww ? prev : ww));
      }
    };
    sync();
    const ro = new ResizeObserver(() => {
      if (!raf) {
        raf = window.requestAnimationFrame(() => {
          raf = 0;
          sync();
        });
      }
    });
    if (stageEl) ro.observe(stageEl);
    if (wrapEl) ro.observe(wrapEl);
    return () => {
      ro.disconnect();
      if (raf) window.cancelAnimationFrame(raf);
    };
  }, []);

  const clearAnchor = useCallback(() => {
    setAnchor(null);
    onAnchorChange(null);
  }, [onAnchorChange]);

  const goPage = useCallback(
    (next: number) => {
      if (numPages <= 0) return;
      const clamped = Math.max(1, Math.min(numPages, Math.floor(next)));
      setPageNumber(clamped);
      clearAnchor();
      if (readFlow === "continuous") {
        requestAnimationFrame(() => scrollToPageInStage(clamped));
      }
    },
    [numPages, clearAnchor, readFlow, scrollToPageInStage]
  );

  useEffect(() => {
    if (!pdfDoc) return;
    if (!location) {
      setQuoteAnchor(null);
      return;
    }
    const targetPage = Math.min(pdfDoc.numPages, Math.max(1, location.page));
    setPageNumber(targetPage);
    if (readFlow === "continuous") {
      requestAnimationFrame(() => scrollToPageInStage(targetPage));
    }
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
  }, [pdfDoc, location, readFlow, scrollToPageInStage]);

  useEffect(() => {
    if (!quoteAnchor || quoteAnchor.rects.length === 0 || renderedPage !== quoteAnchor.page) return;
    const raf = requestAnimationFrame(() => {
      firstQuoteRectRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
    });
    return () => cancelAnimationFrame(raf);
  }, [quoteAnchor, renderedPage]);

  // Continuous scroll position -> active pageNumber sync
  const scrollRafRef = useRef(0);
  const handleStageScroll = useCallback(() => {
    if (readFlow !== "continuous" || Date.now() < programmaticScrollUntilRef.current) return;
    if (scrollRafRef.current) return;
    scrollRafRef.current = window.requestAnimationFrame(() => {
      scrollRafRef.current = 0;
      const stageEl = stageRef.current;
      if (!stageEl) return;
      const stageTop = stageEl.getBoundingClientRect().top + 28;
      let bestPage = pageNumberRef.current;
      let bestDist = Number.POSITIVE_INFINITY;
      for (const [pNo, shell] of pageShellsRef.current.entries()) {
        const dist = Math.abs(shell.getBoundingClientRect().top - stageTop);
        if (dist < bestDist) {
          bestDist = dist;
          bestPage = pNo;
        }
      }
      if (bestPage !== pageNumberRef.current) {
        setPageNumber(bestPage);
      }
    });
  }, [readFlow]);

  useEffect(() => {
    return () => {
      if (scrollRafRef.current) window.cancelAnimationFrame(scrollRafRef.current);
    };
  }, []);

  // Ctrl/Cmd + Wheel zoom on stage
  useEffect(() => {
    const stageEl = stageRef.current;
    if (!stageEl) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const delta = e.deltaY < 0 ? 0.12 : -0.12;
      setZoom((z) => Math.max(0.5, Math.min(2.2, Number((z + delta).toFixed(2)))));
    };
    stageEl.addEventListener("wheel", onWheel, { passive: false });
    return () => stageEl.removeEventListener("wheel", onWheel);
  }, []);

  const handleAnchorFullPage = useCallback(async () => {
    if (!pdfDoc) return;
    let cached = pageTextCacheRef.current.get(pageNumber);
    if (!cached) {
      try {
        cached = await extractPageSearchIndex(pdfDoc, pageNumber);
        pageTextCacheRef.current.set(pageNumber, cached);
      } catch {
        cached = undefined;
      }
    }
    const nextAnchor: PdfAnchor = {
      pageNumber,
      extractedText: (cached?.fullText ?? "").slice(0, 1200),
    };
    setAnchor(nextAnchor);
    onAnchorChange(nextAnchor);
  }, [pdfDoc, pageNumber, onAnchorChange]);

  const handleToggleRail = useCallback(() => {
    setRailOpen((prev) => {
      const next = !prev;
      if (next && isNarrowOrMedium && hasRightInspector) {
        workbench.setActivePanel("none");
      }
      return next;
    });
  }, [isNarrowOrMedium, hasRightInspector, workbench]);

  const handleToggleInspector = useCallback(
    (panel: Extract<PdfEditPanel, "annotations" | "forms" | "watermark" | "text" | "stamp" | "redact">) => {
      const willOpen = workbench.activePanel !== panel;
      workbench.togglePanel(panel);
      if (willOpen) {
        search.setSearchOpen(false);
        if (isNarrowOrMedium) {
          setRailOpen(false);
        }
      }
    },
    [workbench, search, isNarrowOrMedium]
  );

  const confirmDiscardPdfDrafts = useCallback(async () => {
    if (!drafts.hasUnsavedDrafts) return true;
    const ok = await confirmAction({
      title: t("sf.pdf.unsavedPagesTitle"),
      description: t("sf.pdf.unsavedPagesConfirm"),
      confirmLabel: t("sf.pdf.unsavedPagesDiscard"),
      cancelLabel: t("sf.officeEdit.keepEditing"),
      tone: "danger",
    });
    if (ok) drafts.clearAllDrafts();
    return ok;
  }, [drafts, t]);

  const handleToggleEditMode = useCallback(async () => {
    if (workbench.editMode && !(await confirmDiscardPdfDrafts())) return;
    workbench.toggleEditMode();
  }, [workbench, confirmDiscardPdfDrafts]);

  const handleRequestBack = useCallback(async () => {
    if (!onBack || !(await confirmDiscardPdfDrafts())) return;
    onBack();
  }, [confirmDiscardPdfDrafts, onBack]);

  const handleJumpSelectAnnotation = useCallback(
    (item: PdfAnnotationItem) => {
      workbench.setSelectedAnnotationId(item.id);
      setPageNumber(item.page);
      if (readFlow === "continuous") {
        requestAnimationFrame(() => scrollToPageInStage(item.page));
      }
      if (isNarrowOrMedium) {
        workbench.setActivePanel("none");
      }
    },
    [workbench, readFlow, scrollToPageInStage, isNarrowOrMedium]
  );

  const handleRegisterShell = useCallback((pNo: number, el: HTMLDivElement | null) => {
    if (el) pageShellsRef.current.set(pNo, el);
    else pageShellsRef.current.delete(pNo);
  }, []);

  const handleRegisterCanvasBox = useCallback((pNo: number, el: HTMLDivElement | null) => {
    if (el) canvasBoxesRef.current.set(pNo, el);
    else canvasBoxesRef.current.delete(pNo);
  }, []);

  const handleAnchorSelected = useCallback(
    (next: PdfAnchor) => {
      setPageNumber(next.pageNumber);
      setAnchor(next);
      onAnchorChange(next);
    },
    [onAnchorChange]
  );

  const handlePageRendered = useCallback((pNo: number) => {
    setError(null);
    setRenderedPage(pNo);
  }, []);

  const handleRenderError = useCallback((message: string) => {
    setError(message);
  }, []);

  const handleCopyText = useCallback(
    (text: string) => {
      if (!text) return;
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        void navigator.clipboard.writeText(text).catch(() => {});
      }
      toast.success(t("sf.pdf.copiedText"));
    },
    [toast, t]
  );

  const pagesToRender = useMemo(() => {
    if (!pdfDoc || numPages <= 0) return [];
    if (readFlow === "continuous") {
      return Array.from({ length: numPages }, (_, i) => i + 1);
    }
    return [pageNumber];
  }, [pdfDoc, numPages, readFlow, pageNumber]);

  activeAnchorBoxRef.current = anchor ? (canvasBoxesRef.current.get(anchor.pageNumber) ?? null) : null;
  const showOverlayBackdrop = isNarrowOrMedium && railOpen;
  const mergeDockZoom = compact;

  return (
    <div
      ref={wrapRef}
      className={compact ? "pdf-wrap compact" : "pdf-wrap"}
      tabIndex={-1}
      onKeyDown={(e) => {
        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f") {
          e.preventDefault();
          if (workbench.activePanel !== "none") workbench.setActivePanel("none");
          search.openSearchBar();
          return;
        }
        if (e.key === "Escape" && workbench.activePanel !== "none") {
          e.preventDefault();
          workbench.setActivePanel("none");
          return;
        }
        if (isEditablePdfKeyboardTarget(e.target) || numPages <= 0) return;
        if (e.key === "ArrowLeft" || e.key === "PageUp") {
          if (pageNumber > 1) {
            e.preventDefault();
            goPage(pageNumber - 1);
          }
        } else if (e.key === "ArrowRight" || e.key === "PageDown") {
          if (pageNumber < numPages) {
            e.preventDefault();
            goPage(pageNumber + 1);
          }
        } else if (e.key === "Home") {
          e.preventDefault();
          goPage(1);
        } else if (e.key === "End") {
          e.preventDefault();
          goPage(numPages);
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
              onClick={() => void handleRequestBack()}
            >
              <ArrowLeft size={15} />
            </button>
          )}
          <span
            className="vl-capsule-pill vl-capsule-identity editor-identity"
            title={filePath || relativePath}
          >
            <FileText size={14} />
            <strong>{fileName || basenameWorkspacePath(relativePath) || relativePath}</strong>
          </span>
          <span className="vl-right-header-meta">
            <FileText size={13} />
            <span>{docKindLabel}</span>
          </span>
        </div>

        <PdfTopEditTools
          railOpen={railOpen}
          activePanel={workbench.activePanel}
          formFieldCount={workbench.formFields.length}
          annotationCount={workbench.annotations.length}
          editMode={isEditable && workbench.editMode}
          canUndo={workbench.canUndo}
          saving={workbench.saving}
          selectMode={selectMode}
          onSelectModeChange={(mode) => {
            setSelectMode(mode);
            clearAnchor();
          }}
          onUndo={() => void workbench.undoLastEdit()}
          onTogglePagesRail={handleToggleRail}
          onSelectAnnotate={() => {}}
          onTogglePanel={handleToggleInspector}
        />

        <div className="editor-header-actions">
          <ResponsiveToolbarActions
            items={buildPdfToolbarItems({
              t,
              searchOpen: search.searchOpen,
              editMode: isEditable && workbench.editMode,
              modeSwitchItem,
              onToggleSearch: () => {
                if (search.searchOpen) {
                  search.setSearchOpen(false);
                } else {
                  if (workbench.activePanel !== "none") workbench.setActivePanel("none");
                  search.openSearchBar();
                }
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
                  disabled={!workbench.editMode && (Boolean(error) || loading || numPages === 0)}
                  title={workbench.editMode ? t("sf.pdf.doneEditBtnTitle") : t("sf.pdf.editBtnTitle")}
                  onClick={() => void handleToggleEditMode()}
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
        {showOverlayBackdrop && (
          <button
            type="button"
            className={railStyles.drawerBackdrop}
            aria-label={t("sf.pdf.cancelBtn")}
            onClick={() => setRailOpen(false)}
          />
        )}

        {railOpen && numPages > 0 && (
          <PdfPageThumbRail
            numPages={numPages}
            currentPage={pageNumber}
            pdfDoc={pdfDoc}
            activeDocRef={activeDocRef}
            compact={compact}
            overlay={isNarrowOrMedium}
            editable={isEditable && workbench.editMode}
            saving={workbench.saving}
            reloadNonce={docLoadNonce + workbench.docRevision}
            draft={drafts.pageDraft}
            onDraftChange={drafts.setPageDraft}
            onJumpPage={(p) => {
              goPage(p);
              if (isNarrowOrMedium && !(isEditable && workbench.editMode)) setRailOpen(false);
            }}
            onApply={workbench.applyPageChanges}
            onExtract={workbench.extractPages}
            canMerge={workbench.canMergePdf}
            onMerge={workbench.mergePdfs}
            onSelectedPagesChange={onMultiPagesChange}
            onReferencePages={(pages) => {
              const scope = buildPdfPagesDocScope(pages);
              if (scope && onAskAiScoped) onAskAiScoped(scope);
            }}
            onClose={() => setRailOpen(false)}
          />
        )}

        <div className={railStyles.stageColumn}>
          {search.searchOpen && (
            <PdfSearchBar
              relativePath={relativePath}
              searchInputRef={search.searchInputRef}
              searchQuery={search.searchQuery}
              searching={search.searching}
              searchHitsCount={search.searchHits.length}
              activeHitIdx={search.activeHitIdx}
              activeHit={search.activeHit}
              onChangeQuery={search.setSearchQuery}
              onJumpHit={search.jumpToSearchHit}
              onClose={() => search.setSearchOpen(false)}
              onAskAi={onAskAi}
              onAskAiScoped={onAskAiScoped}
            />
          )}

          {isEditable && workbench.editMode && hasRightInspector && (
            <PdfRightInspectorHost
              compact={compact}
              overlay={isNarrowOrMedium}
              workbench={workbench}
              drafts={drafts}
              onJumpSelectAnnotation={handleJumpSelectAnnotation}
              onWatermarkPreviewChange={setWmLivePreview}
            />
          )}

          <div className="pdf-stage" ref={stageRef} onScroll={handleStageScroll}>
            {loading ? (
              <div className="tl-waiting" style={{ margin: "32px auto" }}>
                <Loader2 size={14} className="spin" />
                <span>{t("sf.pdf.rendering")}</span>
              </div>
            ) : error ? (
              <div className="error-banner" role="alert" style={{ margin: 16 }}>
                {error}
              </div>
            ) : pdfDoc ? (
              pagesToRender.map((pNo) => (
                <PdfPageCanvasItem
                  key={`${docLoadNonce}-${pNo}`}
                  pdfDoc={pdfDoc}
                  activeDocRef={activeDocRef}
                  pageNumber={pNo}
                  numPages={numPages}
                  isCurrentPage={pNo === pageNumber}
                  inActiveWindow={
                    readFlow !== "continuous" ||
                    isPageInSlidingWindow(pNo, pageNumber, PDF_MAIN_WINDOW_RADIUS)
                  }
                  lazy={readFlow === "continuous" && numPages > 2}
                  compact={compact}
                  stageWidth={stageDims.w}
                  stageHeight={stageDims.h}
                  zoom={zoom}
                  fitMode={fitMode}
                  selectMode={selectMode}
                  editMode={isEditable && workbench.editMode}
                  saving={workbench.saving}
                  annotations={workbench.annotations}
                  selectedAnnotationId={workbench.selectedAnnotationId}
                  onSelectAnnotation={workbench.setSelectedAnnotationId}
                  onUpdateAnnotation={workbench.updateAnnotation}
                  onDeleteAnnotation={(item) => void workbench.deleteAnnotation(item)}
                  activePanel={workbench.activePanel}
                  draftTextItems={drafts.textItems}
                  draftStampItems={drafts.stampItems}
                  draftRedactions={drafts.redactions}
                  onPlaceText={drafts.placeText}
                  onMoveText={drafts.moveText}
                  onRemoveText={drafts.removeText}
                  onMoveStamp={drafts.moveStamp}
                  onRemoveStamp={drafts.removeStamp}
                  onAddRedaction={drafts.addRedaction}
                  onRemoveRedaction={drafts.removeRedaction}
                  watermarkPreview={
                    isEditable && workbench.editMode && workbench.activePanel === "watermark"
                      ? wmLivePreview
                      : null
                  }
                  quoteRects={quoteAnchor && quoteAnchor.page === pNo ? quoteAnchor.rects : []}
                  firstQuoteRectRef={quoteAnchor?.page === pNo ? firstQuoteRectRef : undefined}
                  searchRects={search.searchRectsByPage.get(pNo) ?? []}
                  anchor={anchor}
                  onRegisterShell={handleRegisterShell}
                  onRegisterCanvasBox={handleRegisterCanvasBox}
                  onAnchorSelected={handleAnchorSelected}
                  onPageRendered={handlePageRendered}
                  onRenderError={handleRenderError}
                />
              ))
            ) : null}
          </div>

          {!loading && !error && (
            <CanvasPageDock
              currentPage={pageNumber}
              totalPages={numPages}
              compact={compact}
              mergeZoom={mergeDockZoom}
              navAriaLabel={t("sf.pdf.pagingAria")}
              prevLabel={t("sf.pdf.prevPage")}
              nextLabel={t("sf.pdf.nextPage")}
              railOpen={railOpen}
              onToggleRail={handleToggleRail}
              extraLeading={
                <button
                  type="button"
                  className={`${dockStyles.dockBtn}${readFlow === "continuous" ? ` ${dockStyles.dockBtnActive}` : ""}`}
                  title={t("sf.pdf.flowToggleTitle")}
                  aria-label={t("sf.pdf.flowToggleTitle")}
                  aria-pressed={readFlow === "continuous"}
                  onClick={() => setReadFlow((f) => (f === "continuous" ? "single" : "continuous"))}
                >
                  {readFlow === "continuous" ? <GalleryVertical size={13} /> : <Square size={12} />}
                </button>
              }
              onGoPage={goPage}
              zoom={{
                zoom,
                minZoom: 0.5,
                maxZoom: 2.2,
                fitActive: Math.abs(zoom - 1) < 0.001,
                fitLabel: fitMode === "width" ? t("sf.pdf.fitWidth") : t("sf.pdf.fitPage"),
                fitTitle: t("sf.pdf.fitModeToggleTitle"),
                onZoomIn: () => setZoom((z) => Math.min(2.2, Number((z + 0.15).toFixed(2)))),
                onZoomOut: () => setZoom((z) => Math.max(0.5, Number((z - 0.15).toFixed(2)))),
                onReset: () => setZoom(1),
                onFit: () => {
                  setFitMode((m) => (m === "width" ? "page" : "width"));
                  setZoom(1);
                },
              }}
            />
          )}
        </div>
      </div>

      {anchor && (
        <PdfAnchorSelectionBar
          relativePath={relativePath}
          anchor={anchor}
          zoom={zoom}
          boundaryRef={stageRef}
          observeRef={activeAnchorBoxRef}
          getAnchor={() => {
            const box = canvasBoxesRef.current.get(anchor.pageNumber)?.getBoundingClientRect();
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
          onAddMarkup={(opts) => workbench.addAnnotation({ page: anchor.pageNumber, ...opts })}
          onAddNote={(rect, note) =>
            workbench.addAnnotation({ page: anchor.pageNumber, kind: "note", rect, note })
          }
          onCopyText={handleCopyText}
          onAskAi={onAskAi}
          onAskAiScoped={onAskAiScoped}
          onClear={clearAnchor}
        />
      )}

      <footer className="vl-viewer-statusbar">
        <span className="vl-viewer-statusbar-left">
          <FileText size={12} />
          <span>
            {t("sf.pdf.statusBarFlow", {
              kind: docKindLabel,
              page: pageNumber,
              total: numPages || "—",
              zoom: Math.round(zoom * 100),
              flow: readFlow === "continuous" ? t("sf.pdf.flowContinuous") : t("sf.pdf.flowSingle"),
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
