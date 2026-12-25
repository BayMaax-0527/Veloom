import React, { useEffect, useEffectEvent, useRef, useState } from "react";
import {
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  FileCheck2,
  FileText,
  Layers,
  Presentation,
  Sparkles,
  StickyNote,
  X,
} from "lucide-react";
import type {
  OfficePreviewData,
  SearchLocation,
  PdfRegionRect,
  PptBlockPreview,
  WordBlockPreview,
} from "../../../shared/src/Types.js";
import type { ComponentProps } from "react";
import { ResponsiveToolbarActions, type ToolbarActionItem } from "./EditorTools.js";
import {
  FloatingSelectionBar,
  getWindowSelectionAnchor,
  rectToFloatingAnchor,
} from "./FloatingSelectionBar.js";
import { PptSlideCanvas, PptSlideThumbSwatch } from "./PptSlideCanvas.js";
import { ViewFilterStrip } from "./ViewFilterStrip.js";
import { useT } from "../app/UseLocale.js";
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
  regionRect?: PdfRegionRect;
  paragraphIndex?: number;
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
  data: OfficePreviewData;
  location?: SearchLocation;
  compact?: boolean;
  onBack?: () => void;
  backLabel?: string;
  fileActions?: React.ReactNode;
  onAnchorChange: (anchor: OfficeAnchorPayload | null) => void;
  onAskAi: (promptText: string) => void;
  onAskHere?: () => void;
}

export function OfficeDocPreview({
  relativePath,
  fileName,
  filePath,
  projectRoot,
  onReloadFromDisk,
  data,
  location,
  compact = false,
  onBack,
  backLabel,
  fileActions,
  onAnchorChange,
  onAskAi,
  onAskHere,
}: Props) {
  const { t } = useT();
  const resolvedBackLabel = backLabel ?? t("sf.common.backToFiles");
  const displayName = fileName || relativePath.split("/").pop() || relativePath;
  const hasPdfLayer = Boolean(data.pdfBase64);
  const canUsePdfLayout = hasPdfLayer && !data.pdfCjkDegraded;
  const defaultNonPdfMode: "canvas" | "structured" =
    data.kind === "ppt" && (data.pptSlides?.length ?? 0) > 0 ? "canvas" : "structured";
  const [viewMode, setViewMode] = useState<"pdf" | "canvas" | "structured">(
    data.kind === "pdf" || canUsePdfLayout ? "pdf" : defaultNonPdfMode
  );

  // Word anchor state
  const [selectedWordBlock, setSelectedWordBlock] = useState<WordBlockPreview | null>(null);
  const [wordPhrase, setWordPhrase] = useState("");

  // PPT anchor state
  const [slideIdx, setSlideIdx] = useState(0);
  const [selectedSlideBlock, setSelectedSlideBlock] = useState<PptBlockPreview | null>(null);
  const [anchorWholeSlide, setAnchorWholeSlide] = useState(false);

  const selectedElement = useRef<HTMLDivElement>(null);
  const wordScrollRef = useRef<HTMLDivElement>(null);
  const pptStageRef = useRef<HTMLDivElement>(null);
  const notifyAnchor = useEffectEvent(onAnchorChange);
  useEffect(() => {
    const word =
      location?.kind === "word" ? data.wordBlocks?.find((b) => b.index === location.block) : undefined;
    const slide =
      location?.kind === "ppt" ? data.pptSlides?.find((s) => s.slideNumber === location.slide) : undefined;
    const block = location?.kind === "ppt" ? slide?.blocks.find((b) => b.id === location.blockId) : undefined;
    setViewMode(
      word
        ? "structured"
        : slide
          ? "canvas"
          : data.kind === "pdf" || (data.pdfBase64 && !data.pdfCjkDegraded)
            ? "pdf"
            : data.kind === "ppt" && (data.pptSlides?.length ?? 0) > 0
              ? "canvas"
              : "structured"
    );
    setSelectedWordBlock(word ?? null);
    setWordPhrase("");
    setSlideIdx(slide ? (data.pptSlides ?? []).indexOf(slide) : 0);
    setSelectedSlideBlock(block ?? null);
    setAnchorWholeSlide(Boolean(slide && !block));
    if (word) notifyAnchor({ kind: "word", paragraphIndex: word.index, selectedText: word.text });
    else if (slide)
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
  if ((data.kind === "pdf" || viewMode === "pdf") && data.pdfBase64) {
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
    return (
      <PdfPreview
        relativePath={relativePath}
        fileName={displayName}
        filePath={filePath}
        projectRoot={projectRoot}
        canEdit={data.kind === "pdf" && Boolean(filePath && projectRoot)}
        onReloadFromDisk={onReloadFromDisk}
        pdfBase64={data.pdfBase64}
        docKindLabel={docKindLabel}
        modeSwitchItem={modeSwitchItem}
        location={location?.kind === "pdf" ? location : undefined}
        compact={compact}
        onBack={onBack}
        backLabel={resolvedBackLabel}
        fileActions={fileActions}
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
        onAskHere={onAskHere}
      />
    );
  }

  if (data.kind === "pdf") {
    return (
      <div className={`office-wrap${compact ? " compact" : ""}`}>
        <div className="space-empty">
          {data.warnings?.length ? data.warnings.join(" ") : t("sf.office.pdfLoadFailed")}
        </div>
      </div>
    );
  }

  // Word (.docx / .doc) Structured Reading Sheet with Paragraph / Table / Phrase Anchor
  if (data.kind === "word") {
    const blocks = data.wordBlocks ?? [];

    function selectWordBlock(block: WordBlockPreview) {
      setSelectedWordBlock(block);
      setWordPhrase("");
      onAnchorChange({
        kind: "word",
        paragraphIndex: block.index,
        selectedText: block.text,
      });
    }

    function handleWordMouseUp() {
      const phrase = window.getSelection()?.toString().trim() ?? "";
      if (phrase) {
        setWordPhrase(phrase);
        onAnchorChange({
          kind: "word",
          paragraphIndex: selectedWordBlock?.index,
          selectedText: phrase,
        });
      }
    }

    const activeText = wordPhrase || selectedWordBlock?.text || "";
    const anchorLabel = wordPhrase
      ? selectedWordBlock
        ? t("sf.office.wordPhraseInBlock", { count: wordPhrase.length, index: selectedWordBlock.index })
        : t("sf.office.wordPhrase", { count: wordPhrase.length })
      : selectedWordBlock
        ? selectedWordBlock.type === "table"
          ? t("sf.office.wordAnchoredTable", { index: selectedWordBlock.index })
          : t("sf.office.wordAnchoredPara", { index: selectedWordBlock.index })
        : "";

    return (
      <div className={`office-wrap${compact ? " compact" : ""}`}>
        <header
          className="editor-header office-single-header"
          role="toolbar"
          aria-label={t("sf.office.wordToolbarAria")}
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
              <strong>{displayName}</strong>
            </span>
            <span className="vl-right-header-meta">
              <FileText size={13} />
              <span>{t("sf.office.wordReadMeta", { count: blocks.length })}</span>
            </span>
          </div>
          <div className="editor-header-actions">
            {(() => {
              const wordItems: ToolbarActionItem[] = [
                ...(hasPdfLayer
                  ? [
                      {
                        id: "word-mode",
                        label: t("sf.office.switchToPdfLayout"),
                        icon: <Layers size={14} />,
                        priority: 15,
                        onSelect: () => setViewMode("pdf"),
                        control: (
                          <ViewFilterStrip
                            ariaLabel={t("sf.common.viewMode")}
                            groupKey={`office-mode:${relativePath}`}
                            items={[
                              {
                                id: "pdf",
                                label: t("sf.office.layout"),
                                title: t("sf.office.renderPdfTitle"),
                                active: false,
                                onSelect: () => setViewMode("pdf"),
                              },
                              {
                                id: "structured",
                                label: t("sf.office.paragraph"),
                                title: t("sf.office.wordOutlineTitle"),
                                active: true,
                                onSelect: () => setViewMode("structured"),
                              },
                            ]}
                          />
                        ),
                      },
                    ]
                  : []),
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
              ];
              return (
                <ResponsiveToolbarActions
                  items={wordItems}
                  menuLabel={t("sf.office.moreDocActions")}
                  extraMenuChildren={fileActions}
                />
              );
            })()}
          </div>
        </header>

        {data.warnings && data.warnings.length > 0 && (
          <div className="draft-feedback">{data.warnings.join(" ")}</div>
        )}

        <div className="word-scroll" ref={wordScrollRef} onMouseUp={handleWordMouseUp}>
          <div className={`word-sheet ${compact ? "compact" : ""}`}>
            {blocks.length === 0 ? (
              <div className="space-empty">{t("sf.office.wordEmpty")}</div>
            ) : (
              blocks.map((block) => {
                const isSelected = selectedWordBlock?.id === block.id;
                return (
                  <div
                    key={block.id}
                    ref={isSelected ? selectedElement : undefined}
                    className={`word-block ${isSelected ? "selected" : ""}`}
                    onClick={() => selectWordBlock(block)}
                  >
                    <span className="word-block-idx">
                      {block.type === "table" ? `T${block.index}` : `P${block.index}`}
                    </span>
                    <div className="word-block-content">
                      {block.type === "heading" ? (
                        <div className={`word-heading level-${block.level ?? 1}`}>{block.text}</div>
                      ) : block.type === "table" && block.rows ? (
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
                      ) : (
                        <div className="word-para">{block.text}</div>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>

        {activeText && (
          <FloatingSelectionBar
            boundaryRef={wordScrollRef}
            repositionKey={`${selectedWordBlock?.id ?? ""}:${wordPhrase.length}`}
            getAnchor={() =>
              (wordPhrase ? getWindowSelectionAnchor() : null) ??
              rectToFloatingAnchor(selectedElement.current?.getBoundingClientRect())
            }
          >
            <span className="vl-doc-selection-float-label" title={anchorLabel}>
              {anchorLabel}
            </span>
            <span className="vl-doc-selection-float-sep" aria-hidden="true" />
            <div className="vl-doc-selection-float-actions">
              <button
                type="button"
                className="btn-primary mm-tool-btn"
                onClick={() => {
                  const loc = selectedWordBlock
                    ? selectedWordBlock.type === "table"
                      ? t("sf.office.wordLocTable", { index: selectedWordBlock.index })
                      : t("sf.office.wordLocPara", { index: selectedWordBlock.index })
                    : t("sf.office.wordLocSelected");
                  onAskAi(
                    t("sf.office.wordAskPrompt", {
                      path: relativePath,
                      location: loc,
                      excerpt: activeText.slice(0, 500),
                    })
                  );
                }}
              >
                <Sparkles size={12} />
                <span>{t("sf.common.askAiTargetedEdit")}</span>
              </button>
              <button
                type="button"
                className="icon-btn-sm"
                onClick={() => {
                  setSelectedWordBlock(null);
                  setWordPhrase("");
                  onAnchorChange(null);
                }}
                title={t("sf.common.clearAnchor")}
              >
                <X size={13} />
              </button>
            </div>
          </FloatingSelectionBar>
        )}

        <footer className="vl-viewer-statusbar">
          <span className="vl-viewer-statusbar-left">
            <FileText size={12} />
            <span>{t("sf.office.wordStatus", { count: blocks.length })}</span>
          </span>
          <span className="vl-viewer-statusbar-right">
            {viewMode === "canvas" && !hasPdfLayer
              ? t("sf.office.builtinLayoutHint")
              : t("sf.common.readOnlyPreview")}
          </span>
        </footer>
      </div>
    );
  }

  // PowerPoint (.pptx) Slide Stage + Block Anchor + Notes
  const slides = data.pptSlides ?? [];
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

  return (
    <div className={`office-wrap${compact ? " compact" : ""}`}>
      <header
        className="editor-header office-single-header"
        role="toolbar"
        aria-label={t("sf.office.slideToolbarAria")}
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
            <Presentation size={14} />
            <strong>{displayName}</strong>
          </span>
          {compact && slides.length > 0 && (
            <div
              className="vl-capsule-view pdf-page-capsule"
              role="group"
              aria-label={t("sf.office.slideNavAria")}
            >
              <button
                type="button"
                className="vl-capsule-view-btn"
                disabled={slideIdx <= 0}
                onClick={() => goSlide(slideIdx - 1)}
                title={t("sf.office.prevSlide")}
                aria-label={t("sf.office.prevSlide")}
              >
                <ChevronLeft size={13} />
              </button>
              <span className="dp-zoom-label">
                {currentSlide ? currentSlide.slideNumber : 0} / {slides.length}
              </span>
              <button
                type="button"
                className="vl-capsule-view-btn"
                disabled={slideIdx >= slides.length - 1}
                onClick={() => goSlide(slideIdx + 1)}
                title={t("sf.office.nextSlide")}
                aria-label={t("sf.office.nextSlide")}
              >
                <ChevronRight size={13} />
              </button>
            </div>
          )}
        </div>

        <div className="editor-header-actions">
          {(() => {
            const pptItems: ToolbarActionItem[] = [
              ...(!compact
                ? [
                    {
                      id: "ppt-nav",
                      label: t("sf.office.slideProgress", {
                        current: currentSlide ? currentSlide.slideNumber : 0,
                        total: slides.length,
                      }),
                      icon: <ChevronRight size={14} />,
                      priority: 5,
                      control: (
                        <div
                          className="vl-capsule-view pdf-page-capsule"
                          role="group"
                          aria-label={t("sf.office.slideNavAria")}
                        >
                          <button
                            type="button"
                            className="vl-capsule-view-btn"
                            disabled={slideIdx <= 0}
                            onClick={() => goSlide(slideIdx - 1)}
                            title={t("sf.office.prevSlide")}
                            aria-label={t("sf.office.prevSlide")}
                          >
                            <ChevronLeft size={13} />
                          </button>
                          <span className="dp-zoom-label">
                            {currentSlide ? currentSlide.slideNumber : 0} / {slides.length}
                          </span>
                          <button
                            type="button"
                            className="vl-capsule-view-btn"
                            disabled={slideIdx >= slides.length - 1}
                            onClick={() => goSlide(slideIdx + 1)}
                            title={t("sf.office.nextSlide")}
                            aria-label={t("sf.office.nextSlide")}
                          >
                            <ChevronRight size={13} />
                          </button>
                        </div>
                      ),
                      submenu: [
                        {
                          id: "ppt-prev",
                          label: t("sf.office.prevSlide"),
                          icon: <ChevronLeft size={14} />,
                          disabled: slideIdx <= 0,
                          onSelect: () => goSlide(slideIdx - 1),
                        },
                        {
                          id: "ppt-next",
                          label: t("sf.office.nextSlide"),
                          icon: <ChevronRight size={14} />,
                          disabled: slideIdx >= slides.length - 1,
                          onSelect: () => goSlide(slideIdx + 1),
                        },
                      ],
                    },
                  ]
                : []),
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
              ...(slides.length > 0
                ? [
                    {
                      id: "ppt-view-mode",
                      label:
                        viewMode === "structured"
                          ? t("sf.office.switchToLayoutPreview")
                          : t("sf.office.switchToStructuredOutline"),
                      icon: <Layers size={14} />,
                      priority: 15,
                      control: (
                        <ViewFilterStrip
                          ariaLabel={t("sf.office.pptViewModeAria")}
                          groupKey={`office-mode:${relativePath}`}
                          items={[
                            {
                              id: canUsePdfLayout ? "pdf" : "canvas",
                              label: t("sf.office.layout"),
                              title: canUsePdfLayout
                                ? t("sf.office.renderLibreOfficePdfTitle")
                                : t("sf.office.renderCanvasTitle"),
                              active: viewMode !== "structured",
                              onSelect: () => setViewMode(canUsePdfLayout ? "pdf" : "canvas"),
                            },
                            {
                              id: "structured",
                              label: t("sf.office.structure"),
                              title: t("sf.office.pptTextOutlineTitle"),
                              active: viewMode === "structured",
                              onSelect: () => setViewMode("structured"),
                            },
                          ]}
                        />
                      ),
                      onSelect: () =>
                        setViewMode(
                          viewMode === "structured" ? (canUsePdfLayout ? "pdf" : "canvas") : "structured"
                        ),
                    },
                  ]
                : []),
              ...(currentSlide
                ? [
                    {
                      id: "ppt-anchor-slide",
                      label: t("sf.office.anchorSlideForAi"),
                      icon: <FileCheck2 size={14} />,
                      menuOnly: true,
                      onSelect: handleAnchorSlide,
                    },
                  ]
                : []),
            ];

            return (
              <ResponsiveToolbarActions
                items={pptItems}
                menuLabel={t("sf.office.moreSlideActions")}
                extraMenuChildren={fileActions}
              />
            );
          })()}
        </div>
      </header>

      {data.warnings && data.warnings.length > 0 && (
        <div className="draft-feedback">{data.warnings.join(" ")}</div>
      )}

      {/* Filmstrip slide picker */}
      {slides.length > 1 && (
        <div className="ppt-filmstrip">
          {slides.map((s, idx) => (
            <button
              type="button"
              key={s.slideNumber}
              className={`ppt-thumb ${idx === slideIdx ? "active" : ""}`}
              onClick={() => goSlide(idx)}
              title={s.title}
            >
              <PptSlideThumbSwatch slide={s} />
              <span className="ppt-thumb-num">{s.slideNumber}</span>
              <span className="ppt-thumb-title">{s.title}</span>
            </button>
          ))}
        </div>
      )}

      <div className="ppt-stage-scroll" ref={pptStageRef}>
        {!currentSlide ? (
          <div className="space-empty">{t("sf.office.pptEmpty")}</div>
        ) : (
          <>
            {viewMode === "canvas" ? (
              <PptSlideCanvas
                slide={currentSlide}
                aspectRatio={data.aspectRatio ?? 16 / 9}
                selectedBlockId={selectedSlideBlock?.id ?? null}
                anchoredWholeSlide={anchorWholeSlide}
                selectedBlockRef={selectedElement}
                onSelectBlock={handleSelectSlideBlock}
              />
            ) : (
              <div
                className={`ppt-slide-card ${anchorWholeSlide ? "anchored" : ""}`}
                style={{ aspectRatio: String(data.aspectRatio ?? 16 / 9) }}
              >
                {(() => {
                  const structuredBlocks = currentSlide.blocks.filter(
                    (b) => !b.decorative && (b.text.trim() || b.kind === "table" || b.kind === "image")
                  );
                  if (structuredBlocks.length === 0) {
                    return <div className="space-empty">{t("sf.office.slideNoTextOrTable")}</div>;
                  }
                  return (
                    <div className="ppt-slide-blocks">
                      {structuredBlocks.map((block, bIdx) => {
                        const isSelected = selectedSlideBlock?.id === block.id;
                        return (
                          <div
                            key={block.id}
                            ref={isSelected ? selectedElement : undefined}
                            className={`ppt-block kind-${block.kind} ${isSelected ? "selected" : ""}`}
                            onClick={() => handleSelectSlideBlock(block)}
                          >
                            <span className="ppt-block-tag">#{bIdx + 1}</span>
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
                                style={{ maxWidth: "100%", maxHeight: 240, objectFit: "contain" }}
                              />
                            ) : (
                              <div className="ppt-block-text">{block.text}</div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  );
                })()}
              </div>
            )}

            {currentSlide.notes && (
              <div className="ppt-notes-card" ref={anchorWholeSlide ? selectedElement : undefined}>
                <div className="ppt-notes-head">
                  <StickyNote size={12} />
                  <span>{t("sf.office.speakerNotes", { page: currentSlide.slideNumber })}</span>
                </div>
                <div className="ppt-notes-body">{currentSlide.notes}</div>
              </div>
            )}
          </>
        )}
      </div>

      {currentSlide && (selectedSlideBlock || anchorWholeSlide) && (
        <FloatingSelectionBar
          boundaryRef={pptStageRef}
          repositionKey={`${currentSlide.slideNumber}:${selectedSlideBlock?.id ?? "whole"}`}
          getAnchor={() =>
            rectToFloatingAnchor(
              selectedElement.current?.getBoundingClientRect() ??
                pptStageRef.current?.firstElementChild?.getBoundingClientRect()
            )
          }
        >
          <span className="vl-doc-selection-float-label">
            {selectedSlideBlock
              ? t("sf.office.slideAnchorBlock", {
                  page: currentSlide.slideNumber,
                  blockId: selectedSlideBlock.id,
                })
              : t("sf.office.slideAnchorWhole", { page: currentSlide.slideNumber })}
          </span>
          <span className="vl-doc-selection-float-sep" aria-hidden="true" />
          <div className="vl-doc-selection-float-actions">
            <button
              type="button"
              className="btn-primary mm-tool-btn"
              onClick={() => {
                const targetDesc = selectedSlideBlock
                  ? t("sf.office.slideTargetBlock", {
                      page: currentSlide.slideNumber,
                      kind:
                        selectedSlideBlock.kind === "title"
                          ? t("sf.office.slideBlockKindTitle")
                          : selectedSlideBlock.kind === "table"
                            ? t("sf.office.slideBlockKindTable")
                            : t("sf.office.slideBlockKindBody"),
                    })
                  : t("sf.office.slideTargetWhole", {
                      page: currentSlide.slideNumber,
                      title: currentSlide.title,
                    });
                const excerpt = selectedSlideBlock
                  ? selectedSlideBlock.text
                  : currentSlide.blocks.map((b) => b.text).join("\n");
                onAskAi(
                  t("sf.office.pptAskPrompt", {
                    path: relativePath,
                    target: targetDesc,
                    excerpt: excerpt.slice(0, 500),
                  })
                );
              }}
            >
              <Sparkles size={12} />
              <span>{t("sf.office.optimizeSlide")}</span>
            </button>
            <button
              type="button"
              className="icon-btn-sm"
              onClick={() => {
                setSelectedSlideBlock(null);
                setAnchorWholeSlide(false);
                onAnchorChange(null);
              }}
              title={t("sf.common.clearAnchor")}
            >
              <X size={13} />
            </button>
          </div>
        </FloatingSelectionBar>
      )}

      <footer className="vl-viewer-statusbar">
        <span className="vl-viewer-statusbar-left">
          <Presentation size={12} />
          <span>
            {compact
              ? t("sf.office.pptCompactStatus", { total: slides.length })
              : t("sf.office.pptStatus", {
                  current: currentSlide ? currentSlide.slideNumber : 0,
                  total: slides.length,
                })}
          </span>
        </span>
        <span className="vl-viewer-statusbar-right">
          {viewMode === "canvas" && !hasPdfLayer && !compact
            ? t("sf.office.builtinLayoutHint")
            : t("sf.common.readOnlyPreview")}
        </span>
      </footer>
    </div>
  );
}
