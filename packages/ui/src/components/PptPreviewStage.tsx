import {
  ChevronDown,
  ChevronUp,
  Edit3,
  FileCheck2,
  Layers,
  Play,
  Presentation,
  Search,
  Sparkles,
  StickyNote,
  X,
} from "lucide-react";
import type React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PptBlockPreview, PptSlidePreview } from "@veloom/shared";
import { isImeComposing } from "../app/ImeGuard.js";
import { useT } from "../app/UseLocale.js";
import { CanvasPageDock } from "./CanvasPageDock.js";
import zoomStyles from "./CanvasZoomBar.module.css";
import railStyles from "./DocumentThumbRail.module.css";
import { ResponsiveToolbarActions, type ToolbarActionItem } from "./EditorTools.js";
import { FloatingSelectionBar, rectToFloatingAnchor } from "./FloatingSelectionBar.js";
import { OfficeFindReplaceBar } from "./OfficeFindReplaceBar.js";
import editStyles from "./OfficeLightweightEditor.module.css";
import { collectPptFindMatches } from "./PptEditHelpers.js";
import { PptSlideCanvas } from "./PptSlideCanvas.js";
import { PptSlideThumbRail } from "./PptSlideThumbRail.js";
import {
  buildPptAnchorDocScope,
  buildPptSlidesDocScope,
  type PromptAttachmentDocScope,
} from "./ScopedPreviewSelection.js";
import { ViewFilterStrip } from "./ViewFilterStrip.js";

function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}

export interface PptPreviewStageProps {
  relativePath: string;
  displayName: string;
  filePath?: string;
  slides: PptSlidePreview[];
  aspectRatio: number;
  slideIdx: number;
  viewMode: "canvas" | "structured";
  hasPdfLayer: boolean;
  canUsePdfLayout: boolean;
  canEditPptx: boolean;
  compact: boolean;
  warnings?: string[];
  selectedSlideBlock: PptBlockPreview | null;
  anchorWholeSlide: boolean;
  selectedElement: React.RefObject<HTMLDivElement | null>;
  backButton: React.ReactNode;
  fileActions?: React.ReactNode;
  onAskHere?: () => void;
  onAskAi: (promptText: string) => void;
  onAskAiScoped?: (scope: PromptAttachmentDocScope) => void;
  onMultiSlidesChange?: (slideNumbers: number[]) => void;
  onGoSlide: (index: number) => void;
  onSelectBlock: (block: PptBlockPreview) => void;
  onAnchorSlide: () => void;
  onClearSelection: () => void;
  onChangeViewMode: (mode: "pdf" | "canvas" | "structured") => void;
  onEnterEditMode: () => void;
}

/**
 * Full-featured PowerPoint preview stage with:
 * - Real scaled 16:9 slide thumbnails in the left rail (overlay on narrow/medium panes)
 * - Width + height fit-to-stage math clearing the bottom floating dock
 * - Keyboard navigation (←/→/↑/↓/PageUp/PageDown/Home/End) & Ctrl/Cmd+Wheel zoom
 * - Distraction-free Focus presentation mode (Esc to exit)
 * - Dedicated collapsible Speaker Notes rail docked cleanly below the stage
 */
export function PptPreviewStage({
  relativePath,
  displayName,
  filePath,
  slides,
  aspectRatio,
  slideIdx,
  viewMode,
  hasPdfLayer,
  canUsePdfLayout,
  canEditPptx,
  compact,
  warnings,
  selectedSlideBlock,
  anchorWholeSlide,
  selectedElement,
  backButton,
  fileActions,
  onAskHere,
  onAskAi,
  onAskAiScoped,
  onMultiSlidesChange,
  onGoSlide,
  onSelectBlock,
  onAnchorSlide,
  onClearSelection,
  onChangeViewMode,
  onEnterEditMode,
}: PptPreviewStageProps) {
  const { t } = useT();
  const [railOpen, setRailOpen] = useState(!compact);
  const [notesOpen, setNotesOpen] = useState(false);
  const [focusMode, setFocusMode] = useState(false);
  const [findOpen, setFindOpen] = useState(false);
  const [findFocusNonce, setFindFocusNonce] = useState(0);
  const [findQuery, setFindQuery] = useState("");
  const [activeMatchIdx, setActiveMatchIdx] = useState(0);
  const [pptZoom, setPptZoom] = useState(1);
  const [pptFitMode, setPptFitMode] = useState(true);
  const [stageDims, setStageDims] = useState({ w: 0, h: 0 });
  const [wrapWidth, setWrapWidth] = useState(0);

  const wrapRef = useRef<HTMLDivElement>(null);
  const pptStageRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setRailOpen(!compact);
  }, [compact]);

  useEffect(() => {
    const stageEl = pptStageRef.current;
    const wrapEl = wrapRef.current;
    if (!stageEl && !wrapEl) return;
    const sync = () => {
      if (stageEl) setStageDims({ w: stageEl.clientWidth, h: stageEl.clientHeight });
      if (wrapEl) setWrapWidth(wrapEl.clientWidth);
    };
    sync();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(sync);
    if (stageEl) ro.observe(stageEl);
    if (wrapEl) ro.observe(wrapEl);
    return () => ro.disconnect();
  }, [focusMode, notesOpen, viewMode]);

  const currentSlide = slides[slideIdx] ?? slides[0];
  const isNarrowOrMedium = compact || (wrapWidth > 0 && wrapWidth < 920);
  const showRail = !focusMode && railOpen && slides.length > 0;

  const pptBaseW = stageDims.w > 0 ? Math.min(960, Math.max(280, stageDims.w - (compact ? 24 : 44))) : 960;
  // Reserve bottom dock clearance (84px wide / 68px compact) so fit-to-stage never hides bottom slide edge
  const dockClearance = compact ? 68 : 88;
  const pptAvailH = stageDims.h > 0 ? Math.max(160, stageDims.h - dockClearance) : 0;
  const pptFitZoom =
    viewMode === "canvas" && pptAvailH > 0
      ? Math.max(0.38, Math.min(1, Number(((pptAvailH * aspectRatio) / pptBaseW).toFixed(2))))
      : 1;
  const activePptZoom = pptFitMode ? pptFitZoom : pptZoom;
  const pptDisplayWidth =
    viewMode === "canvas" && stageDims.w > 0 && Math.abs(activePptZoom - 1) > 0.001
      ? Math.round(pptBaseW * activePptZoom)
      : undefined;

  const handleWheelZoom = useCallback(
    (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      setPptFitMode(false);
      const delta = e.deltaY < 0 ? 0.12 : -0.12;
      setPptZoom((prev) =>
        Math.max(0.4, Math.min(2.5, Number(((pptFitMode ? pptFitZoom : prev) + delta).toFixed(2))))
      );
    },
    [pptFitMode, pptFitZoom]
  );

  useEffect(() => {
    const el = pptStageRef.current;
    if (!el) return;
    el.addEventListener("wheel", handleWheelZoom, { passive: false });
    return () => el.removeEventListener("wheel", handleWheelZoom);
  }, [handleWheelZoom]);

  const findMatches = useMemo(
    () => (findOpen ? collectPptFindMatches(slides, findQuery, true, false) : []),
    [findOpen, findQuery, slides]
  );

  useEffect(() => {
    setActiveMatchIdx(0);
  }, [findQuery]);

  const slideIdxRef = useRef(slideIdx);
  slideIdxRef.current = slideIdx;

  useEffect(() => {
    if (!findOpen) return;
    const clamped = findMatches.length > 0 ? Math.min(activeMatchIdx, findMatches.length - 1) : 0;
    const hit = findMatches[clamped];
    if (!hit) return;
    if (hit.slideIdx !== slideIdxRef.current) onGoSlide(hit.slideIdx);
    if (hit.target === "notes") setNotesOpen(true);
  }, [activeMatchIdx, findMatches, findOpen, onGoSlide]);

  const pptItems: ToolbarActionItem[] = [
    ...(slides.length > 0
      ? [
          {
            id: "ppt-find",
            label: t("sf.officeEdit.find.toggleLabel"),
            icon: <Search size={14} />,
            display: "icon" as const,
            priority: 12,
            onSelect: () => {
              setFindOpen((v) => !v);
              setFindFocusNonce((n) => n + 1);
            },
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
                    onSelect: () => onChangeViewMode(canUsePdfLayout ? "pdf" : "canvas"),
                  },
                  {
                    id: "structured",
                    label: t("sf.office.structure"),
                    title: t("sf.office.pptTextOutlineTitle"),
                    active: viewMode === "structured",
                    onSelect: () => onChangeViewMode("structured"),
                  },
                ]}
              />
            ),
            onSelect: () =>
              onChangeViewMode(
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
            onSelect: onAnchorSlide,
          },
        ]
      : []),
  ];

  const hasNotes = Boolean(currentSlide?.notes?.trim());

  return (
    <div
      ref={wrapRef}
      className={`office-wrap${compact ? " compact" : ""}`}
      tabIndex={-1}
      onKeyDown={(e) => {
        if (isImeComposing(e)) return;
        const mod = e.metaKey || e.ctrlKey;
        if (mod && e.key.toLowerCase() === "f" && !focusMode) {
          e.preventDefault();
          setFindOpen(true);
          setFindFocusNonce((n) => n + 1);
          return;
        }
        if (e.key === "Escape" && focusMode) {
          e.preventDefault();
          setFocusMode(false);
          return;
        }
        if (isEditableKeyboardTarget(e.target) || slides.length === 0) return;
        if (e.key === "ArrowLeft" || e.key === "ArrowUp" || e.key === "PageUp") {
          if (slideIdx > 0) {
            e.preventDefault();
            onGoSlide(slideIdx - 1);
          }
        } else if (e.key === "ArrowRight" || e.key === "ArrowDown" || e.key === "PageDown") {
          if (slideIdx < slides.length - 1) {
            e.preventDefault();
            onGoSlide(slideIdx + 1);
          }
        } else if (e.key === "Home") {
          e.preventDefault();
          onGoSlide(0);
        } else if (e.key === "End") {
          e.preventDefault();
          onGoSlide(slides.length - 1);
        }
      }}
    >
      {!focusMode && (
        <header
          className="editor-header office-single-header"
          role="toolbar"
          aria-label={t("sf.office.slideToolbarAria")}
        >
          <div className="editor-header-start">
            {backButton}
            <span
              className="vl-capsule-pill vl-capsule-identity editor-identity"
              title={filePath || relativePath}
            >
              <Presentation size={14} />
              <strong>{displayName}</strong>
            </span>
            <span className="vl-right-header-meta">
              <Presentation size={13} />
              <span>{t("sf.office.pptCompactStatus", { total: slides.length })}</span>
            </span>
          </div>

          <div className="editor-header-actions">
            <ResponsiveToolbarActions
              items={pptItems}
              primary={
                canEditPptx ? (
                  <button
                    type="button"
                    className="vl-capsule-pill vl-capsule-primary"
                    title={t("sf.officeEdit.editTitle")}
                    onClick={onEnterEditMode}
                  >
                    <Edit3 size={14} />
                    <span>{t("sf.officeEdit.edit")}</span>
                  </button>
                ) : undefined
              }
              menuLabel={t("sf.office.moreSlideActions")}
              extraMenuChildren={fileActions}
            />
          </div>
        </header>
      )}

      {!focusMode && warnings && warnings.length > 0 && (
        <div className="draft-feedback">{warnings.join(" ")}</div>
      )}

      <div className={railStyles.workspaceSplit}>
        {isNarrowOrMedium && showRail && (
          <button
            type="button"
            className={railStyles.drawerBackdrop}
            aria-label={t("sf.office.toggleThumbRail")}
            onClick={() => setRailOpen(false)}
          />
        )}

        {showRail && (
          <PptSlideThumbRail
            slides={slides.map((s) => ({
              key: String(s.slideNumber),
              slideNumber: s.slideNumber,
              title: s.title,
              snippet: s.blocks.find((b) => !b.decorative && b.kind === "text")?.text.split("\n")[0] ?? "",
              background: s.background,
              slidePreview: s,
            }))}
            activeIndex={slideIdx}
            aspectRatio={aspectRatio}
            compact={compact}
            overlay={isNarrowOrMedium}
            onSelect={(idx) => {
              onGoSlide(idx);
              if (isNarrowOrMedium) setRailOpen(false);
            }}
            onSelectedSlidesChange={onMultiSlidesChange}
            onReferenceSlides={(slideNumbers) => {
              const scope = buildPptSlidesDocScope(slideNumbers);
              if (scope && onAskAiScoped) onAskAiScoped(scope);
            }}
            onClose={() => setRailOpen(false)}
          />
        )}

        <div className={railStyles.stageColumn}>
          {!focusMode && findOpen && (
            <OfficeFindReplaceBar
              compact={compact}
              query={findQuery}
              onQueryChange={setFindQuery}
              matchCount={findMatches.length}
              activeMatchIdx={Math.min(activeMatchIdx, Math.max(0, findMatches.length - 1))}
              onPrev={() =>
                setActiveMatchIdx((i) =>
                  findMatches.length === 0 ? 0 : (i - 1 + findMatches.length) % findMatches.length
                )
              }
              onNext={() =>
                setActiveMatchIdx((i) => (findMatches.length === 0 ? 0 : (i + 1) % findMatches.length))
              }
              onClose={() => setFindOpen(false)}
              showReplace={false}
              focusNonce={findFocusNonce}
            />
          )}
          {focusMode && (
            <button
              type="button"
              className={`vl-capsule-pill vl-capsule-neutral ${editStyles.pptFocusExitBar}`}
              onClick={() => setFocusMode(false)}
            >
              <X size={13} />
              <span>{t("sf.office.exitFocusMode")}</span>
            </button>
          )}

          <div className="ppt-stage-scroll" ref={pptStageRef}>
            {!currentSlide ? (
              <div className="space-empty">{t("sf.office.pptEmpty")}</div>
            ) : viewMode === "canvas" ? (
              <PptSlideCanvas
                slide={currentSlide}
                aspectRatio={aspectRatio}
                displayWidth={pptDisplayWidth}
                selectedBlockId={focusMode ? null : (selectedSlideBlock?.id ?? null)}
                anchoredWholeSlide={!focusMode && anchorWholeSlide}
                selectedBlockRef={selectedElement}
                onSelectBlock={focusMode ? undefined : onSelectBlock}
              />
            ) : (
              <div
                className={`ppt-slide-card ${anchorWholeSlide ? "anchored" : ""}`}
                style={{
                  aspectRatio: String(aspectRatio),
                  ...(Math.abs(activePptZoom - 1) > 0.001
                    ? { transform: `scale(${activePptZoom})`, transformOrigin: "top center" }
                    : {}),
                }}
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
                            role="button"
                            tabIndex={0}
                            aria-pressed={isSelected}
                            className={`ppt-block kind-${block.kind} ${isSelected ? "selected" : ""}`}
                            onClick={() => onSelectBlock(block)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" || e.key === " ") {
                                e.preventDefault();
                                onSelectBlock(block);
                              }
                            }}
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
          </div>

          {slides.length > 0 && (
            <CanvasPageDock
              currentPage={currentSlide ? currentSlide.slideNumber : 0}
              totalPages={slides.length}
              compact={compact}
              navAriaLabel={t("sf.office.slideNavAria")}
              prevLabel={t("sf.office.prevSlide")}
              nextLabel={t("sf.office.nextSlide")}
              railOpen={showRail}
              onToggleRail={focusMode ? undefined : () => setRailOpen((v) => !v)}
              onGoPage={(page) => onGoSlide(page - 1)}
              zoom={
                currentSlide
                  ? {
                      zoom: activePptZoom,
                      minZoom: 0.4,
                      maxZoom: 2.5,
                      fitActive: pptFitMode,
                      extraActions:
                        !compact && viewMode === "canvas" ? (
                          <>
                            <span className={zoomStyles.zoomSep} aria-hidden="true" />
                            <button
                              type="button"
                              className={`${zoomStyles.zoomBtn} ${zoomStyles.zoomBtnLabeled}${focusMode ? ` ${zoomStyles.zoomBtnActive}` : ""}`}
                              title={t("sf.office.focusModeTitle")}
                              aria-label={t("sf.office.focusModeTitle")}
                              aria-pressed={focusMode}
                              onClick={() => setFocusMode((v) => !v)}
                            >
                              <Play size={11} />
                              <span>{t("sf.office.focusMode")}</span>
                            </button>
                          </>
                        ) : undefined,
                      onZoomIn: () => {
                        setPptFitMode(false);
                        setPptZoom(Math.min(2.5, Number((activePptZoom + 0.15).toFixed(2))));
                      },
                      onZoomOut: () => {
                        setPptFitMode(false);
                        setPptZoom(Math.max(0.4, Number((activePptZoom - 0.15).toFixed(2))));
                      },
                      onReset: () => {
                        setPptFitMode(false);
                        setPptZoom(1);
                      },
                      onFit: () => {
                        setPptFitMode(true);
                        setPptZoom(pptFitZoom);
                      },
                    }
                  : undefined
              }
            />
          )}
        </div>
      </div>

      {/* Dedicated Docked Speaker Notes Drawer (Cleanly below stage, zero dock overlap) */}
      {!focusMode && currentSlide && hasNotes && (
        <section
          className={editStyles.pptNotesDock}
          aria-label={t("sf.office.speakerNotes", { page: currentSlide.slideNumber })}
        >
          <button
            type="button"
            className={editStyles.pptNotesDockHead}
            aria-expanded={notesOpen}
            onClick={() => setNotesOpen((v) => !v)}
          >
            <span className={editStyles.pptNotesToggleLeft}>
              <StickyNote size={12} />
              <span>{t("sf.office.speakerNotes", { page: currentSlide.slideNumber })}</span>
              {!notesOpen && <span className={editStyles.pptNotesDockSummary}>— {currentSlide.notes}</span>}
            </span>
            {notesOpen ? <ChevronDown size={13} /> : <ChevronUp size={13} />}
          </button>
          {notesOpen && (
            <div className={editStyles.pptNotesDockBody}>
              <p className={editStyles.pptNotesDockRead}>{currentSlide.notes}</p>
            </div>
          )}
        </section>
      )}

      {!focusMode && currentSlide && (selectedSlideBlock || anchorWholeSlide) && (
        <FloatingSelectionBar
          ariaLabel={t("sf.office.slideToolbarAria")}
          boundaryRef={pptStageRef}
          repositionKey={`${currentSlide.slideNumber}:${selectedSlideBlock?.id ?? "whole"}:${activePptZoom}`}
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
                const excerpt = selectedSlideBlock
                  ? selectedSlideBlock.text
                  : currentSlide.blocks.map((b) => b.text).join("\n");
                if (onAskAiScoped) {
                  onAskAiScoped(
                    buildPptAnchorDocScope({
                      slideNumber: currentSlide.slideNumber,
                      regionRect: selectedSlideBlock?.box,
                      selectedText: excerpt,
                      isBlock: Boolean(selectedSlideBlock),
                    })
                  );
                  return;
                }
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
              onClick={onClearSelection}
              title={t("sf.common.clearAnchor")}
              aria-label={t("sf.common.clearAnchor")}
            >
              <X size={13} />
            </button>
          </div>
        </FloatingSelectionBar>
      )}

      {!focusMode && (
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
      )}
    </div>
  );
}
