import type { OfficePreviewData, PdfRegionRect, PptBlockPreview, SearchLocation } from "@veloom/shared";
import { basenameWorkspacePath } from "@veloom/shared/WorkspacePath.js";
import { ArrowLeft, Edit3, FileText, Layers, RefreshCw, Sparkles } from "lucide-react";
import type { ComponentProps } from "react";
import React, { useCallback, useEffect, useEffectEvent, useRef, useState } from "react";
import { useT } from "../app/UseLocale.js";
import { ResponsiveToolbarActions, type ToolbarActionItem } from "./EditorTools.js";
import { PptLightweightEditor } from "./PptLightweightEditor.js";
import { PptPreviewStage } from "./PptPreviewStage.js";
import { formatDocPagesLabel, type PromptAttachmentDocScope } from "./ScopedPreviewSelection.js";
import { ViewFilterStrip } from "./ViewFilterStrip.js";
import { WordDocPreview } from "./WordDocPreview.js";

const LazyPdf = React.lazy(async () => ({ default: (await import("./PdfPreview.js")).PdfPreview }));

function PdfPreview(props: ComponentProps<typeof LazyPdf>) {
  const { t } = useT();
  return (
    <React.Suspense
      fallback={
        <div className="dp-placeholder" role="status">
          {t("sf.office.loadingPdf")}
        </div>
      }
    >
      <LazyPdf {...props} />
    </React.Suspense>
  );
}

export interface OfficeAnchorPayload {
  kind: "pdf" | "word" | "ppt";
  pageNumber?: number;
  multiPages?: number[];
  regionRect?: PdfRegionRect;
  paragraphIndex?: number;
  endParagraph?: number;
  slideNumber?: number;
  slideBlockId?: string;
  selectedText?: string;
}

interface Props {
  relativePath: string;
  fileName?: string;
  filePath?: string;
  projectRoot?: string;
  onReloadFromDisk?: () => Promise<boolean | void> | void;
  onDirtyChange?: (dirty: boolean) => void;
  data: OfficePreviewData;
  location?: SearchLocation;
  compact?: boolean;
  onBack?: () => void;
  backLabel?: string;
  fileActions?: React.ReactNode;
  onAnchorChange: (anchor: OfficeAnchorPayload | null) => void;
  onAskAi: (promptText: string) => void;
  onAskAiScoped?: (scope: PromptAttachmentDocScope) => void;
  onAskHere?: () => void;
}

export function OfficeDocPreview({
  relativePath,
  fileName,
  filePath,
  projectRoot,
  onReloadFromDisk,
  onDirtyChange,
  data,
  location,
  compact = false,
  onBack,
  backLabel,
  fileActions,
  onAnchorChange,
  onAskAi,
  onAskAiScoped,
  onAskHere,
}: Props) {
  const { t } = useT();
  const resolvedBackLabel = backLabel ?? t("sf.common.backToFiles");
  const displayName = fileName || basenameWorkspacePath(relativePath) || relativePath;
  const pdfSource = data.pdfBytes ?? data.pdfBase64;
  const hasPdfLayer = Boolean(pdfSource);
  const canUsePdfLayout = hasPdfLayer && !data.pdfCjkDegraded;
  const defaultNonPdfMode: "canvas" | "structured" =
    data.kind === "ppt" && (data.pptSlides?.length ?? 0) > 0 ? "canvas" : "structured";
  const [viewMode, setViewMode] = useState<"pdf" | "canvas" | "structured">(
    data.kind === "pdf" || canUsePdfLayout ? "pdf" : defaultNonPdfMode
  );

  // Passive search-jump target for Word & lightweight edit state
  const [locatedWordBlockId, setLocatedWordBlockId] = useState<string | null>(null);
  const [wordEditPending, setWordEditPending] = useState(false);
  const [pptEditMode, setPptEditMode] = useState(false);
  const canEditDocx = Boolean(
    data.kind === "word" && filePath && projectRoot && filePath.toLowerCase().endsWith(".docx")
  );
  const canEditPptx = Boolean(
    data.kind === "ppt" && filePath && projectRoot && filePath.toLowerCase().endsWith(".pptx")
  );

  // PPT anchor & slide state
  const [slideIdx, setSlideIdx] = useState(0);
  const [selectedSlideBlock, setSelectedSlideBlock] = useState<PptBlockPreview | null>(null);
  const [anchorWholeSlide, setAnchorWholeSlide] = useState(false);

  const selectedElement = useRef<HTMLDivElement>(null);
  const prevPathRef = useRef<string | null>(null);
  const prevLocationRef = useRef<SearchLocation | undefined>(location);
  const onDirtyChangeRef = useRef(onDirtyChange);
  onDirtyChangeRef.current = onDirtyChange;
  const childDirtyRef = useRef(false);
  const wordEditModeRef = useRef(false);
  const pptEditModeRef = useRef(pptEditMode);
  pptEditModeRef.current = pptEditMode;
  const notifyAnchor = useEffectEvent(onAnchorChange);

  const handleChildDirtyChange = useCallback((dirty: boolean) => {
    childDirtyRef.current = dirty;
    onDirtyChangeRef.current?.(dirty);
  }, []);

  const handleWordEditModeChange = useCallback((editing: boolean) => {
    wordEditModeRef.current = editing;
  }, []);

  useEffect(() => {
    return () => {
      childDirtyRef.current = false;
      wordEditModeRef.current = false;
      pptEditModeRef.current = false;
      onDirtyChangeRef.current?.(false);
    };
  }, []);

  useEffect(() => {
    const isSameFile = prevPathRef.current === relativePath;
    const locationChanged = prevLocationRef.current !== location;
    prevPathRef.current = relativePath;
    prevLocationRef.current = location;

    // Never tear down an active/dirty Word/PPT lightweight editing session on same-file reload or location jump
    if (
      isSameFile &&
      (childDirtyRef.current || (!locationChanged && (pptEditModeRef.current || wordEditModeRef.current)))
    ) {
      return;
    }

    if (!isSameFile) {
      childDirtyRef.current = false;
      wordEditModeRef.current = false;
      pptEditModeRef.current = false;
      onDirtyChangeRef.current?.(false);
    }

    const word =
      location?.kind === "word"
        ? data.wordBlocks?.find((b) =>
            location.paragraph && b.startParagraph !== undefined
              ? b.startParagraph <= location.block && (b.endParagraph ?? b.startParagraph) >= location.block
              : b.index === location.block
          )
        : undefined;
    const slide =
      location?.kind === "ppt" ? data.pptSlides?.find((s) => s.slideNumber === location.slide) : undefined;
    const block = location?.kind === "ppt" ? slide?.blocks.find((b) => b.id === location.blockId) : undefined;
    const nextPdfAvailable = Boolean(data.pdfBytes ?? data.pdfBase64);
    const defaultMode: "pdf" | "canvas" | "structured" =
      data.kind === "pdf" || (nextPdfAvailable && !data.pdfCjkDegraded)
        ? "pdf"
        : data.kind === "ppt" && (data.pptSlides?.length ?? 0) > 0
          ? "canvas"
          : "structured";
    setViewMode((prev) => {
      if (word) return "structured";
      if (slide) return "canvas";
      // Preserve the user's chosen viewMode on same-file external reload unless PDF layer disappeared
      if (isSameFile && !locationChanged) {
        if (prev === "pdf" && !nextPdfAvailable) return defaultMode;
        return prev;
      }
      return defaultMode;
    });
    setLocatedWordBlockId(word?.id ?? null);
    setWordEditPending(false);
    setPptEditMode(false);
    const totalSlides = data.pptSlides?.length ?? 0;
    setSlideIdx((prev) =>
      slide
        ? (data.pptSlides ?? []).indexOf(slide)
        : isSameFile && totalSlides > 0
          ? Math.min(prev, totalSlides - 1)
          : 0
    );
    setSelectedSlideBlock(block ?? null);
    setAnchorWholeSlide(Boolean(slide && !block));
    if (slide)
      notifyAnchor({
        kind: "ppt",
        slideNumber: slide.slideNumber,
        slideBlockId: block?.id,
        selectedText: block?.text ?? slide.notes,
      });
    else notifyAnchor(null);
    const frame = requestAnimationFrame(() => selectedElement.current?.scrollIntoView({ block: "center" }));
    return () => cancelAnimationFrame(frame);
  }, [relativePath, data, location]);

  // Pure PDF file or LibreOffice PDF layout mode — single unified capsule header owned by PdfPreview
  if ((data.kind === "pdf" || viewMode === "pdf") && pdfSource) {
    const structuredLabel = data.kind === "word" ? t("sf.office.paragraph") : t("sf.office.structure");
    const docKindLabel =
      data.kind === "word"
        ? t("sf.office.wordLayout")
        : data.kind === "ppt"
          ? t("sf.office.pptLayout")
          : "PDF";
    const modeSwitchItem: ToolbarActionItem | undefined =
      hasPdfLayer && data.kind !== "pdf"
        ? {
            id: `${data.kind}-mode-switch`,
            label:
              data.kind === "word"
                ? t("sf.office.switchToWordStructured")
                : t("sf.office.switchToPptStructured"),
            icon: <Layers size={14} />,
            priority: 15,
            onSelect: () => setViewMode("structured"),
            control: (
              <ViewFilterStrip
                ariaLabel={t("sf.common.viewMode")}
                groupKey={`office-mode:${relativePath}`}
                items={[
                  {
                    id: "pdf",
                    label: t("sf.office.layout"),
                    title: t("sf.office.renderPdfTitle"),
                    active: true,
                    onSelect: () => setViewMode("pdf"),
                  },
                  {
                    id: "structured",
                    label: structuredLabel,
                    title:
                      data.kind === "word" ? t("sf.office.wordOutlineTitle") : t("sf.office.pptOutlineTitle"),
                    active: false,
                    onSelect: () => setViewMode("structured"),
                  },
                ]}
              />
            ),
          }
        : undefined;
    const officeEditFromPdfBtn =
      canEditDocx || canEditPptx ? (
        <button
          type="button"
          className="vl-capsule-pill vl-capsule-primary"
          title={t("sf.officeEdit.editTitle")}
          onClick={() => {
            if (canEditDocx) {
              wordEditModeRef.current = true;
              setWordEditPending(true);
              setViewMode("structured");
            } else if (canEditPptx) {
              pptEditModeRef.current = true;
              setPptEditMode(true);
              setViewMode("canvas");
            }
          }}
        >
          <Edit3 size={14} />
          <span>{t("sf.officeEdit.edit")}</span>
        </button>
      ) : undefined;
    return (
      <PdfPreview
        relativePath={relativePath}
        fileName={displayName}
        filePath={filePath}
        projectRoot={projectRoot}
        canEdit={data.kind === "pdf" && Boolean(filePath && projectRoot)}
        primaryAction={officeEditFromPdfBtn}
        onReloadFromDisk={onReloadFromDisk}
        onDirtyChange={handleChildDirtyChange}
        pdfBase64={pdfSource}
        docKindLabel={docKindLabel}
        modeSwitchItem={modeSwitchItem}
        location={location?.kind === "pdf" ? location : undefined}
        compact={compact}
        onBack={onBack}
        backLabel={resolvedBackLabel}
        fileActions={fileActions}
        onPageChange={
          data.kind === "ppt"
            ? (pageNo) => {
                const total = data.pptSlides?.length ?? 0;
                if (total > 0) setSlideIdx(Math.max(0, Math.min(total - 1, pageNo - 1)));
              }
            : undefined
        }
        onAnchorChange={(a) =>
          onAnchorChange(
            a
              ? {
                  kind: data.kind,
                  pageNumber: a.pageNumber,
                  regionRect: a.regionRect,
                  selectedText: a.extractedText,
                }
              : null
          )
        }
        onAskAi={onAskAi}
        onAskAiScoped={
          onAskAiScoped
            ? (scope) => {
                if (data.kind === "ppt") {
                  const slidePages = scope.pages?.length
                    ? scope.pages
                    : scope.startPage !== undefined
                      ? Array.from(
                          { length: Math.max(1, (scope.endPage ?? scope.startPage) - scope.startPage + 1) },
                          (_, idx) => scope.startPage! + idx
                        )
                      : [];
                  const pptLabel =
                    slidePages.length > 0 ? formatDocPagesLabel("ppt", slidePages) : scope.label;
                  onAskAiScoped({ ...scope, kind: "ppt", label: pptLabel });
                  return;
                }
                if (data.kind === "word") {
                  onAskAiScoped({ ...scope, kind: "word" });
                  return;
                }
                onAskAiScoped(scope);
              }
            : undefined
        }
        onMultiPagesChange={(pages) =>
          onAnchorChange(pages.length > 0 ? { kind: data.kind, multiPages: pages } : null)
        }
        onAskHere={onAskHere}
      />
    );
  }

  const backButton = onBack ? (
    <button
      type="button"
      className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
      title={resolvedBackLabel}
      aria-label={resolvedBackLabel}
      onClick={onBack}
    >
      <ArrowLeft size={15} />
    </button>
  ) : null;

  if (data.kind === "pdf") {
    const fallbackItems: ToolbarActionItem[] = [
      ...(onReloadFromDisk
        ? [
            {
              id: "pdf-fallback-reload",
              label: t("cm.doc.reloadFile"),
              icon: <RefreshCw size={14} />,
              display: "pill" as const,
              priority: 5,
              onSelect: () => void onReloadFromDisk(),
            },
          ]
        : []),
      ...(onAskHere
        ? [
            {
              id: "pdf-fallback-ask",
              label: t("sf.common.askHere"),
              icon: <Sparkles size={14} />,
              display: "pill" as const,
              priority: 10,
              onSelect: onAskHere,
            },
          ]
        : []),
    ];
    return (
      <div className={`office-wrap${compact ? " compact" : ""}`}>
        <header
          className="editor-header office-single-header"
          role="toolbar"
          aria-label={t("sf.pdf.toolbarAria")}
        >
          <div className="editor-header-start">
            {backButton}
            <span
              className="vl-capsule-pill vl-capsule-identity editor-identity"
              title={filePath || relativePath}
            >
              <FileText size={14} />
              <strong>{displayName}</strong>
            </span>
          </div>
          <div className="editor-header-actions">
            <ResponsiveToolbarActions
              items={fallbackItems}
              menuLabel={t("sf.pdf.moreActions")}
              extraMenuChildren={fileActions}
            />
          </div>
        </header>
        <div className="space-empty">
          <span>{data.warnings?.length ? data.warnings.join(" ") : t("sf.office.pdfLoadFailed")}</span>
          {onReloadFromDisk && (
            <button type="button" className="btn-ghost mm-tool-btn" onClick={() => void onReloadFromDisk()}>
              <RefreshCw size={13} />
              <span>{t("cm.doc.reloadFile")}</span>
            </button>
          )}
        </div>
      </div>
    );
  }

  // Word (.docx / .doc) Reading Sheet with Pure Text Selection ("划词") + Lightweight Edit Mode
  if (data.kind === "word") {
    return (
      <WordDocPreview
        relativePath={relativePath}
        displayName={displayName}
        filePath={filePath}
        projectRoot={projectRoot}
        revision={data.revision}
        onReloadFromDisk={onReloadFromDisk}
        onDirtyChange={handleChildDirtyChange}
        onEditModeChange={handleWordEditModeChange}
        initialEditMode={wordEditPending}
        onConsumeInitialEditMode={() => setWordEditPending(false)}
        blocks={data.wordBlocks ?? []}
        warnings={data.warnings}
        hasPdfLayer={hasPdfLayer}
        compact={compact}
        locatedBlockId={locatedWordBlockId}
        onBack={onBack}
        backLabel={resolvedBackLabel}
        fileActions={fileActions}
        onSwitchToPdf={() => setViewMode("pdf")}
        onAnchorChange={onAnchorChange}
        onAskAi={onAskAi}
        onAskAiScoped={onAskAiScoped}
        onAskHere={onAskHere}
      />
    );
  }

  // PowerPoint (.pptx) Slide Stage + Block Anchor + Notes + Lightweight Edit Mode
  const slides = data.pptSlides ?? [];
  if (pptEditMode && canEditPptx && filePath && projectRoot) {
    return (
      <PptLightweightEditor
        relativePath={relativePath}
        displayName={displayName}
        filePath={filePath}
        projectRoot={projectRoot}
        revision={data.revision}
        slides={slides}
        aspectRatio={data.aspectRatio && data.aspectRatio > 0 ? data.aspectRatio : 16 / 9}
        initialSlideIndex={slideIdx}
        compact={compact}
        onBack={onBack}
        backLabel={resolvedBackLabel}
        fileActions={fileActions}
        onDirtyChange={handleChildDirtyChange}
        onExitEditMode={(finalIdx) => {
          pptEditModeRef.current = false;
          childDirtyRef.current = false;
          onDirtyChangeRef.current?.(false);
          setSlideIdx(finalIdx);
          setPptEditMode(false);
        }}
        onSaved={async (finalIdx) => {
          pptEditModeRef.current = false;
          childDirtyRef.current = false;
          onDirtyChangeRef.current?.(false);
          setSlideIdx(finalIdx);
          setPptEditMode(false);
          await onReloadFromDisk?.();
        }}
      />
    );
  }
  const currentSlide = slides[slideIdx] ?? slides[0];

  function goSlide(next: number) {
    const clamped = Math.max(0, Math.min(slides.length - 1, next));
    setSlideIdx(clamped);
    setSelectedSlideBlock(null);
    setAnchorWholeSlide(false);
    onAnchorChange(null);
  }

  function handleSelectSlideBlock(block: PptBlockPreview) {
    if (!currentSlide) return;
    setSelectedSlideBlock(block);
    setAnchorWholeSlide(false);
    onAnchorChange({
      kind: "ppt",
      slideNumber: currentSlide.slideNumber,
      slideBlockId: block.id,
      regionRect: block.box,
      selectedText: block.text,
    });
  }

  function handleAnchorSlide() {
    if (!currentSlide) return;
    setSelectedSlideBlock(null);
    setAnchorWholeSlide(true);
    const fullText = currentSlide.blocks.map((b) => b.text).join("\n\n");
    onAnchorChange({
      kind: "ppt",
      slideNumber: currentSlide.slideNumber,
      selectedText: fullText,
    });
  }

  const pptAspect = data.aspectRatio && data.aspectRatio > 0 ? data.aspectRatio : 16 / 9;

  return (
    <PptPreviewStage
      relativePath={relativePath}
      displayName={displayName}
      filePath={filePath}
      slides={slides}
      aspectRatio={pptAspect}
      slideIdx={slideIdx}
      viewMode={viewMode === "structured" ? "structured" : "canvas"}
      hasPdfLayer={hasPdfLayer}
      canUsePdfLayout={canUsePdfLayout}
      canEditPptx={canEditPptx}
      compact={compact}
      warnings={data.warnings}
      selectedSlideBlock={selectedSlideBlock}
      anchorWholeSlide={anchorWholeSlide}
      selectedElement={selectedElement}
      backButton={backButton}
      fileActions={fileActions}
      onAskHere={onAskHere}
      onAskAi={onAskAi}
      onAskAiScoped={onAskAiScoped}
      onMultiSlidesChange={(pages) =>
        onAnchorChange(pages.length > 0 ? { kind: "ppt", multiPages: pages } : null)
      }
      onGoSlide={goSlide}
      onSelectBlock={handleSelectSlideBlock}
      onAnchorSlide={handleAnchorSlide}
      onClearSelection={() => {
        setSelectedSlideBlock(null);
        setAnchorWholeSlide(false);
        onAnchorChange(null);
      }}
      onChangeViewMode={(nextMode) => setViewMode(nextMode)}
      onEnterEditMode={() => {
        setSelectedSlideBlock(null);
        setAnchorWholeSlide(false);
        onAnchorChange(null);
        pptEditModeRef.current = true;
        setPptEditMode(true);
      }}
    />
  );
}
