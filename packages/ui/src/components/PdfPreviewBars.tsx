import type { PdfAnnotationColor, PdfMarkupKind, PdfRegionRect } from "@veloom/shared";
import {
  BoxSelect,
  Check,
  ChevronDown,
  ChevronUp,
  ClipboardList,
  Copy,
  FileCheck2,
  Highlighter,
  Layers,
  Loader2,
  MessageSquarePlus,
  PenTool,
  Search,
  ShieldOff,
  Sparkles,
  Stamp,
  Strikethrough,
  TextCursorInput,
  Type,
  Underline,
  Undo2,
  X,
} from "lucide-react";
import type React from "react";
import { useEffect, useState } from "react";
import { isImeComposing } from "../app/ImeGuard.js";
import { useT } from "../app/UseLocale.js";
import { EditorToolStrip, type ToolbarActionItem } from "./EditorTools.js";
import { type FloatingSelectionAnchor, FloatingSelectionBar } from "./FloatingSelectionBar.js";
import type { PdfSelectMode } from "./PdfPageCanvasItem.js";
import extras from "./PdfWorkbenchExtras.module.css";
import { buildPdfAnchorDocScope, type PromptAttachmentDocScope } from "./ScopedPreviewSelection.js";
import type { PdfEditPanel } from "./UsePdfWorkbench.js";

const PDF_EDIT_TOOL_PRIORITY = [
  "undo",
  "select-text",
  "select-region",
  "pages",
  "annotate",
  "text",
  "stamp",
  "redact",
  "forms",
  "watermark",
] as const;

const MARKUP_COLORS = [
  { id: "yellow", cls: extras.swatchYellow!, labelKey: "sf.pdf.markup.yellow" },
  { id: "green", cls: extras.swatchGreen!, labelKey: "sf.pdf.markup.green" },
  { id: "red", cls: extras.swatchRed!, labelKey: "sf.pdf.markup.red" },
  { id: "blue", cls: extras.swatchBlue!, labelKey: "sf.pdf.markup.blue" },
] as const;

export interface PdfSearchHitItem {
  pageNumber: number;
  snippet: string;
}

export interface PdfAnchorBarItem {
  pageNumber: number;
  regionRect?: PdfRegionRect;
  regionRects?: PdfRegionRect[];
  extractedText?: string;
}

function formatRectPct(rect: PdfRegionRect): string {
  return `${Math.round(rect.x * 100)}%,${Math.round(rect.y * 100)}% · ${Math.round(rect.w * 100)}%×${Math.round(rect.h * 100)}%`;
}

export interface PdfTopEditToolsProps {
  railOpen: boolean;
  activePanel: PdfEditPanel;
  formFieldCount: number;
  annotationCount?: number;
  editMode?: boolean;
  canUndo?: boolean;
  saving?: boolean;
  selectMode?: PdfSelectMode;
  onSelectModeChange?: (mode: PdfSelectMode) => void;
  onUndo?: () => void;
  onTogglePagesRail: () => void;
  onSelectAnnotate: () => void;
  onTogglePanel: (panel: "annotations" | "forms" | "watermark" | "text" | "stamp" | "redact") => void;
}

/**
 * Centered header capsule tools for PDF viewing & editing, matching Markdown's
 * unified EditorToolStrip pattern and auto-folding cleanly on compact viewports.
 */
export function PdfTopEditTools({
  railOpen,
  activePanel,
  formFieldCount,
  annotationCount = 0,
  editMode = true,
  canUndo = false,
  saving = false,
  selectMode,
  onSelectModeChange,
  onUndo,
  onTogglePagesRail,
  onSelectAnnotate,
  onTogglePanel,
}: PdfTopEditToolsProps) {
  const { t } = useT();
  const annotationsActive = activePanel === "annotations";
  const annotateLabel =
    annotationCount > 0
      ? t("sf.pdf.annotationsPanelBtnCount", { count: annotationCount })
      : t("sf.pdf.annotationsPanelBtn");
  const formsLabel =
    formFieldCount > 0
      ? t("sf.pdf.formsPanelBtnCount", { count: formFieldCount })
      : t("sf.pdf.formsPanelBtn");

  return (
    <EditorToolStrip
      label={t("sf.pdf.editToolbarAria")}
      priority={PDF_EDIT_TOOL_PRIORITY}
      labeledThreshold={420}
    >
      {selectMode && onSelectModeChange && (
        <>
          <button
            type="button"
            data-tool-id="select-text"
            className={`mde-fmt-btn vl-fmt-pill${selectMode === "text" ? " active" : ""}`}
            aria-pressed={selectMode === "text"}
            title={t("sf.pdf.selectModeTextTitle")}
            aria-label={t("sf.pdf.selectModeText")}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onSelectModeChange("text")}
          >
            <TextCursorInput size={13} />
            <span>{t("sf.pdf.selectModeText")}</span>
          </button>
          <button
            type="button"
            data-tool-id="select-region"
            className={`mde-fmt-btn vl-fmt-pill${selectMode === "region" ? " active" : ""}`}
            aria-pressed={selectMode === "region"}
            title={t("sf.pdf.selectModeRegionTitle")}
            aria-label={t("sf.pdf.selectModeRegion")}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onSelectModeChange("region")}
          >
            <BoxSelect size={13} />
            <span>{t("sf.pdf.selectModeRegion")}</span>
          </button>
        </>
      )}
      {editMode && (
        <>
          {onUndo && (
            <button
              type="button"
              data-tool-id="undo"
              className="mde-fmt-btn"
              disabled={!canUndo || saving}
              title={t("sf.officeEdit.undo")}
              aria-label={t("sf.officeEdit.undo")}
              onMouseDown={(e) => e.preventDefault()}
              onClick={onUndo}
            >
              <Undo2 size={13} />
            </button>
          )}
          <button
            type="button"
            data-tool-id="pages"
            className={`mde-fmt-btn vl-fmt-pill${railOpen ? " active" : ""}`}
            aria-pressed={railOpen}
            title={t("sf.pdf.pagesPanelTitle")}
            aria-label={t("sf.pdf.pagesPanelBtn")}
            onMouseDown={(e) => e.preventDefault()}
            onClick={onTogglePagesRail}
          >
            <Layers size={13} />
            <span>{t("sf.pdf.pagesPanelBtn")}</span>
          </button>
          <button
            type="button"
            data-tool-id="annotate"
            className={`mde-fmt-btn vl-fmt-pill${annotationsActive ? " active" : ""}`}
            aria-pressed={annotationsActive}
            title={t("sf.pdf.annotationsPanelTitle")}
            aria-label={annotateLabel}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              onSelectAnnotate();
              onTogglePanel("annotations");
            }}
          >
            <Highlighter size={13} />
            <span>{annotateLabel}</span>
          </button>
          <button
            type="button"
            data-tool-id="text"
            className={`mde-fmt-btn vl-fmt-pill${activePanel === "text" ? " active" : ""}`}
            aria-pressed={activePanel === "text"}
            title={t("sf.pdf.text.title")}
            aria-label={t("sf.pdf.text.btn")}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onTogglePanel("text")}
          >
            <Type size={13} />
            <span>{t("sf.pdf.text.btn")}</span>
          </button>
          <button
            type="button"
            data-tool-id="stamp"
            className={`mde-fmt-btn vl-fmt-pill${activePanel === "stamp" ? " active" : ""}`}
            aria-pressed={activePanel === "stamp"}
            title={t("sf.pdf.stamp.title")}
            aria-label={t("sf.pdf.stamp.btn")}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onTogglePanel("stamp")}
          >
            <PenTool size={13} />
            <span>{t("sf.pdf.stamp.btn")}</span>
          </button>
          <button
            type="button"
            data-tool-id="redact"
            className={`mde-fmt-btn vl-fmt-pill${activePanel === "redact" ? " active" : ""}`}
            aria-pressed={activePanel === "redact"}
            title={t("sf.pdf.redact.title")}
            aria-label={t("sf.pdf.redact.btn")}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onTogglePanel("redact")}
          >
            <ShieldOff size={13} />
            <span>{t("sf.pdf.redact.btn")}</span>
          </button>
          <button
            type="button"
            data-tool-id="forms"
            className={`mde-fmt-btn vl-fmt-pill${activePanel === "forms" ? " active" : ""}`}
            aria-pressed={activePanel === "forms"}
            title={t("sf.pdf.formsPanelTitle")}
            aria-label={formsLabel}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onTogglePanel("forms")}
          >
            <ClipboardList size={13} />
            <span>{formsLabel}</span>
          </button>
          <button
            type="button"
            data-tool-id="watermark"
            className={`mde-fmt-btn vl-fmt-pill${activePanel === "watermark" ? " active" : ""}`}
            aria-pressed={activePanel === "watermark"}
            title={t("sf.pdf.watermarkPanelTitle")}
            aria-label={t("sf.pdf.watermarkPanelBtn")}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onTogglePanel("watermark")}
          >
            <Stamp size={13} />
            <span>{t("sf.pdf.watermarkPanelBtn")}</span>
          </button>
        </>
      )}
    </EditorToolStrip>
  );
}

export interface PdfSearchBarProps {
  relativePath: string;
  searchInputRef: React.RefObject<HTMLInputElement | null>;
  searchQuery: string;
  searching: boolean;
  searchHitsCount: number;
  activeHitIdx: number;
  activeHit: PdfSearchHitItem | null;
  onChangeQuery: (q: string) => void;
  onJumpHit: (delta: number) => void;
  onClose: () => void;
  onAskAi: (promptText: string) => void;
  onAskAiScoped?: (scope: PromptAttachmentDocScope) => void;
}

export function PdfSearchBar({
  relativePath,
  searchInputRef,
  searchQuery,
  searching,
  searchHitsCount,
  activeHitIdx,
  activeHit,
  onChangeQuery,
  onJumpHit,
  onClose,
  onAskAi,
  onAskAiScoped,
}: PdfSearchBarProps) {
  const { t } = useT();
  return (
    <div className="pdf-search-bar">
      <div className="pdf-search-row">
        <Search size={12} className="pdf-search-ico" />
        <input
          ref={searchInputRef}
          className="pdf-search-input"
          placeholder={t("sf.pdf.searchPlaceholder")}
          value={searchQuery}
          onChange={(e) => onChangeQuery(e.target.value)}
          onKeyDown={(e) => {
            if (isImeComposing(e)) return;
            if (e.key === "Enter") {
              e.preventDefault();
              onJumpHit(e.shiftKey ? -1 : 1);
            } else if (e.key === "Escape") {
              onClose();
            }
          }}
        />
        <span className="pdf-search-count">
          {searching
            ? t("sf.pdf.searching")
            : searchQuery.trim()
              ? searchHitsCount > 0
                ? `${activeHitIdx + 1} / ${searchHitsCount}`
                : "0 / 0"
              : ""}
        </span>
        <button
          type="button"
          className="icon-btn-sm"
          disabled={searchHitsCount === 0}
          title={t("sf.pdf.prevHit")}
          aria-label={t("sf.pdf.prevHit")}
          onClick={() => onJumpHit(-1)}
        >
          <ChevronUp size={13} />
        </button>
        <button
          type="button"
          className="icon-btn-sm"
          disabled={searchHitsCount === 0}
          title={t("sf.pdf.nextHit")}
          aria-label={t("sf.pdf.nextHit")}
          onClick={() => onJumpHit(1)}
        >
          <ChevronDown size={13} />
        </button>
        <button
          type="button"
          className="icon-btn-sm"
          title={t("sf.pdf.closeSearch")}
          aria-label={t("sf.pdf.closeSearch")}
          onClick={onClose}
        >
          <X size={13} />
        </button>
      </div>
      {activeHit && (
        <div className="pdf-search-preview">
          <span className="pdf-search-page-tag">{t("sf.pdf.pageTag", { page: activeHit.pageNumber })}</span>
          <span className="pdf-search-snippet" title={activeHit.snippet}>
            {activeHit.snippet}
          </span>
          <button
            type="button"
            className="mm-status-link"
            title={t("sf.pdf.askSearchHitTitle")}
            onClick={() => {
              if (onAskAiScoped) {
                onAskAiScoped(
                  buildPdfAnchorDocScope({
                    pageNumber: activeHit.pageNumber,
                    extractedText: activeHit.snippet,
                  })
                );
                return;
              }
              onAskAi(
                t("sf.pdf.askSearchHitPrompt", {
                  path: relativePath,
                  page: activeHit.pageNumber,
                  query: searchQuery.trim(),
                  snippet: activeHit.snippet,
                })
              );
            }}
          >
            <Sparkles size={11} />
            <span>{t("sf.pdf.sendToAi")}</span>
          </button>
        </div>
      )}
    </div>
  );
}

export interface PdfAnchorSelectionBarProps {
  relativePath: string;
  anchor: PdfAnchorBarItem;
  zoom?: number;
  getAnchor?: () => FloatingSelectionAnchor | null;
  boundaryRef?: React.RefObject<HTMLElement | null>;
  observeRef?: React.RefObject<HTMLElement | null>;
  editMode?: boolean;
  saving?: boolean;
  onHighlight?: (rect: PdfRegionRect, note?: string) => Promise<boolean>;
  onAddMarkup?: (opts: {
    kind: PdfMarkupKind;
    color: PdfAnnotationColor;
    rect: PdfRegionRect;
    rects?: PdfRegionRect[];
    note?: string;
  }) => Promise<boolean>;
  onAddNote?: (rect: PdfRegionRect, note: string) => Promise<boolean>;
  onCopyText?: (text: string) => void;
  onAskAi: (promptText: string) => void;
  onAskAiScoped?: (scope: PromptAttachmentDocScope) => void;
  onClear: () => void;
}

export function PdfQuoteAnchorBar({
  pageNumber,
  currentPage,
  quote,
  matchedCount,
  onJumpToPage,
  onClear,
}: {
  pageNumber: number;
  currentPage?: number;
  quote: string;
  matchedCount: number;
  onJumpToPage?: () => void;
  onClear: () => void;
}) {
  const { t } = useT();
  const onAnchorPage = currentPage === undefined || currentPage === pageNumber;
  return (
    <div className="pdf-quote-bar" role="status">
      {onJumpToPage && !onAnchorPage ? (
        <button
          type="button"
          className="pdf-quote-page-pill is-clickable"
          onClick={onJumpToPage}
          title={t("sf.pdf.pageTag", { page: pageNumber })}
        >
          {t("sf.pdf.pageTag", { page: pageNumber })}
        </button>
      ) : (
        <span className="pdf-quote-page-pill">{t("sf.pdf.pageTag", { page: pageNumber })}</span>
      )}
      <span className="pdf-quote-bar-label">{t("sf.pdf.reviewQuoteAnchor")}</span>
      <span className="pdf-search-snippet" title={quote}>
        “{quote}”
      </span>
      {matchedCount > 0 && onAnchorPage && (
        <span className="pdf-quote-bar-match">{t("sf.pdf.quoteHighlighted")}</span>
      )}
      <button
        type="button"
        className="icon-btn-sm"
        title={t("sf.pdf.dismissQuoteAnchor")}
        aria-label={t("sf.pdf.dismissQuoteAnchor")}
        onClick={onClear}
      >
        <X size={13} />
      </button>
    </div>
  );
}

export function PdfAnchorSelectionBar({
  relativePath,
  anchor,
  zoom,
  getAnchor,
  boundaryRef,
  observeRef,
  editMode = false,
  saving = false,
  onHighlight,
  onAddMarkup,
  onAddNote,
  onCopyText,
  onAskAi,
  onAskAiScoped,
  onClear,
}: PdfAnchorSelectionBarProps) {
  const { t } = useT();
  const [noteOpen, setNoteOpen] = useState(false);
  const [noteText, setNoteText] = useState("");
  const [markupColor, setMarkupColor] = useState<PdfAnnotationColor>("yellow");
  const regionRect = anchor.regionRect;
  const anchorKey = `${anchor.pageNumber}:${regionRect ? `${regionRect.x.toFixed(4)},${regionRect.y.toFixed(4)},${regionRect.w.toFixed(4)},${regionRect.h.toFixed(4)}` : "full"}`;

  useEffect(() => {
    if (!anchorKey) return;
    setNoteOpen(false);
    setNoteText("");
  }, [anchorKey]);

  async function submitNote() {
    const trimmed = noteText.trim();
    if (!regionRect || !trimmed || !onAddNote) return;
    const ok = await onAddNote(regionRect, trimmed);
    if (ok) {
      setNoteText("");
      setNoteOpen(false);
      onClear();
    }
  }

  const repoKey = `${anchorKey}:${noteOpen}:${zoom ?? ""}`;

  return (
    <FloatingSelectionBar
      getAnchor={getAnchor}
      boundaryRef={boundaryRef}
      observeRef={observeRef}
      repositionKey={repoKey}
      className={noteOpen ? "is-input-open" : ""}
      ariaLabel={t("sf.pdf.toolbarAria")}
    >
      {noteOpen && regionRect ? (
        <div className="vl-pdf-note-inline-row">
          <input
            type="text"
            className="vl-pdf-note-inline-input"
            aria-label={t("sf.pdf.noteInputAria")}
            placeholder={t("sf.pdf.noteInputPlaceholder")}
            value={noteText}
            autoFocus
            disabled={saving}
            onChange={(e) => setNoteText(e.target.value)}
            onKeyDown={(e) => {
              if (isImeComposing(e)) return;
              if (e.key === "Enter") {
                e.preventDefault();
                void submitNote();
              } else if (e.key === "Escape") {
                setNoteOpen(false);
              }
            }}
          />
          <button
            type="button"
            className="vl-pdf-primary-btn"
            disabled={saving || !noteText.trim()}
            onClick={() => void submitNote()}
          >
            {saving ? <Loader2 size={12} className="spin" /> : <Check size={12} />}
            <span>{t("sf.pdf.saveNoteBtn")}</span>
          </button>
          <button
            type="button"
            className="icon-btn-sm"
            title={t("sf.pdf.cancelBtn")}
            aria-label={t("sf.pdf.cancelBtn")}
            onClick={() => setNoteOpen(false)}
          >
            <X size={13} />
          </button>
        </div>
      ) : (
        <>
          <span
            className="vl-doc-selection-float-label"
            title={anchor.extractedText || t("sf.pdf.pageTag", { page: anchor.pageNumber })}
          >
            {regionRect
              ? t("sf.pdf.pageTag", { page: anchor.pageNumber })
              : t("sf.pdf.anchorFull", { page: anchor.pageNumber })}
          </span>
          <span className="vl-doc-selection-float-sep" aria-hidden="true" />
          <div className="vl-doc-selection-float-actions">
            {editMode && regionRect && (onAddMarkup || onHighlight) && (
              <>
                <div className={extras.colorRow} role="group" aria-label={t("sf.pdf.markup.colorAria")}>
                  {MARKUP_COLORS.map((swatch) => (
                    <button
                      key={swatch.id}
                      type="button"
                      className={`${extras.colorDot} ${swatch.cls}${markupColor === swatch.id ? ` ${extras.colorDotActive}` : ""}`}
                      aria-label={t(swatch.labelKey)}
                      aria-pressed={markupColor === swatch.id}
                      onClick={() => setMarkupColor(swatch.id)}
                    />
                  ))}
                </div>
                <button
                  type="button"
                  className="vl-pdf-chip-btn"
                  disabled={saving}
                  title={t("sf.pdf.highlightTitle")}
                  onClick={() => {
                    const p = onAddMarkup
                      ? onAddMarkup({
                          kind: "highlight",
                          color: markupColor,
                          rect: regionRect,
                          rects: anchor.regionRects,
                          note: anchor.extractedText?.slice(0, 300),
                        })
                      : onHighlight!(regionRect, anchor.extractedText?.slice(0, 300));
                    void p.then((ok) => {
                      if (ok) onClear();
                    });
                  }}
                >
                  <Highlighter size={12} />
                  <span>{t("sf.pdf.highlightBtn")}</span>
                </button>
                {onAddMarkup && (
                  <>
                    <button
                      type="button"
                      className="vl-pdf-chip-btn"
                      disabled={saving}
                      title={t("sf.pdf.markup.underlineTitle")}
                      aria-label={t("sf.pdf.markup.underline")}
                      onClick={() => {
                        void onAddMarkup({
                          kind: "underline",
                          color: markupColor,
                          rect: regionRect,
                          rects: anchor.regionRects,
                          note: anchor.extractedText?.slice(0, 300),
                        }).then((ok) => {
                          if (ok) onClear();
                        });
                      }}
                    >
                      <Underline size={12} />
                    </button>
                    <button
                      type="button"
                      className="vl-pdf-chip-btn"
                      disabled={saving}
                      title={t("sf.pdf.markup.strikeTitle")}
                      aria-label={t("sf.pdf.markup.strike")}
                      onClick={() => {
                        void onAddMarkup({
                          kind: "strikeout",
                          color: markupColor,
                          rect: regionRect,
                          rects: anchor.regionRects,
                          note: anchor.extractedText?.slice(0, 300),
                        }).then((ok) => {
                          if (ok) onClear();
                        });
                      }}
                    >
                      <Strikethrough size={12} />
                    </button>
                  </>
                )}
              </>
            )}
            {editMode && regionRect && onAddNote && (
              <button
                type="button"
                className="vl-pdf-chip-btn"
                disabled={saving}
                title={t("sf.pdf.addNoteTitle")}
                onClick={() => setNoteOpen(true)}
              >
                <MessageSquarePlus size={12} />
                <span>{t("sf.pdf.addNoteBtn")}</span>
              </button>
            )}
            {anchor.extractedText && onCopyText && (
              <button
                type="button"
                className="vl-pdf-chip-btn"
                title={t("sf.pdf.copyTextTitle")}
                onClick={() => {
                  onCopyText(anchor.extractedText ?? "");
                  onClear();
                }}
              >
                <Copy size={12} />
                <span>{t("sf.pdf.copyTextBtn")}</span>
              </button>
            )}
            <button
              type="button"
              className="btn-primary mm-tool-btn"
              onClick={() => {
                if (onAskAiScoped) {
                  onAskAiScoped(
                    buildPdfAnchorDocScope({
                      pageNumber: anchor.pageNumber,
                      regionRect,
                      extractedText: anchor.extractedText,
                    })
                  );
                  return;
                }
                const loc = regionRect
                  ? t("sf.pdf.locRegion", { page: anchor.pageNumber, rect: formatRectPct(regionRect) })
                  : t("sf.pdf.pageTag", { page: anchor.pageNumber });
                const snippet = anchor.extractedText ? `\n> ${anchor.extractedText.slice(0, 500)}\n` : "\n";
                onAskAi(t("sf.pdf.askAnchorPrompt", { path: relativePath, location: loc, snippet }));
              }}
            >
              <Sparkles size={12} />
              <span>{t("sf.pdf.askAnchorBtn")}</span>
            </button>
            <button
              type="button"
              className="icon-btn-sm"
              onClick={onClear}
              title={t("sf.common.clearAnchor")}
              aria-label={t("sf.common.clearAnchor")}
            >
              <X size={13} />
            </button>
          </div>
        </>
      )}
    </FloatingSelectionBar>
  );
}

export interface BuildPdfToolbarItemsArgs {
  t: ReturnType<typeof useT>["t"];
  searchOpen: boolean;
  editMode: boolean;
  modeSwitchItem?: ToolbarActionItem;
  onToggleSearch: () => void;
  onAskHere?: () => void;
  onAnchorFullPage: () => void;
}

export function buildPdfToolbarItems({
  t,
  searchOpen,
  editMode,
  modeSwitchItem,
  onToggleSearch,
  onAskHere,
  onAnchorFullPage,
}: BuildPdfToolbarItemsArgs): ToolbarActionItem[] {
  return [
    {
      id: "pdf-search",
      label: t("sf.pdf.searchLabel"),
      title: t("sf.pdf.searchTitle"),
      icon: <Search size={13} />,
      priority: 20,
      active: searchOpen,
      activeHint: t("sf.pdf.searchOpenHint"),
      onSelect: onToggleSearch,
    },
    ...(!editMode && modeSwitchItem ? [modeSwitchItem] : []),
    ...(!editMode && onAskHere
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
      onSelect: onAnchorFullPage,
    },
  ];
}
