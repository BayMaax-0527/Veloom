import type React from "react";
import { useEffect, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  ClipboardList,
  FileCheck2,
  Highlighter,
  Layers,
  Loader2,
  MessageSquarePlus,
  Search,
  Sparkles,
  Stamp,
  X,
} from "lucide-react";
import type { PdfRegionRect } from "@veloom/shared";
import { isImeComposing } from "../app/ImeGuard.js";
import { useT } from "../app/UseLocale.js";
import type { ToolbarActionItem } from "./EditorTools.js";
import { FloatingSelectionBar, type FloatingSelectionAnchor } from "./FloatingSelectionBar.js";
import type { PdfEditPanel } from "./UsePdfWorkbench.js";

export interface PdfSearchHitItem {
  pageNumber: number;
  snippet: string;
}

export interface PdfAnchorBarItem {
  pageNumber: number;
  regionRect?: PdfRegionRect;
  extractedText?: string;
}

function formatRectPct(rect: PdfRegionRect): string {
  return `${Math.round(rect.x * 100)}%,${Math.round(rect.y * 100)}% · ${Math.round(rect.w * 100)}%×${Math.round(rect.h * 100)}%`;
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
            onClick={() =>
              onAskAi(
                t("sf.pdf.askSearchHitPrompt", {
                  path: relativePath,
                  page: activeHit.pageNumber,
                  query: searchQuery.trim(),
                  snippet: activeHit.snippet,
                })
              )
            }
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
  onAddNote?: (rect: PdfRegionRect, note: string) => Promise<boolean>;
  onAskAi: (promptText: string) => void;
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
  onAddNote,
  onAskAi,
  onClear,
}: PdfAnchorSelectionBarProps) {
  const { t } = useT();
  const [noteOpen, setNoteOpen] = useState(false);
  const [noteText, setNoteText] = useState("");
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
            {editMode && regionRect && onHighlight && (
              <button
                type="button"
                className="vl-pdf-chip-btn"
                disabled={saving}
                title={t("sf.pdf.highlightTitle")}
                onClick={() => {
                  void onHighlight(regionRect, anchor.extractedText?.slice(0, 300)).then((ok) => {
                    if (ok) onClear();
                  });
                }}
              >
                <Highlighter size={12} />
                <span>{t("sf.pdf.highlightBtn")}</span>
              </button>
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
            <button
              type="button"
              className="btn-primary mm-tool-btn"
              onClick={() => {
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
  pageNumber: number;
  numPages: number;
  pageInput: string;
  searchOpen: boolean;
  canEdit: boolean;
  editMode: boolean;
  activePanel: PdfEditPanel;
  formFieldCount: number;
  modeSwitchItem?: ToolbarActionItem;
  onChangePageInput: (next: string) => void;
  onCommitPageInput: () => void;
  onResetPageInput: () => void;
  onGoPage: (next: number) => void;
  onToggleSearch: () => void;
  onTogglePanel: (panel: Exclude<PdfEditPanel, "none">) => void;
  onAskHere?: () => void;
  onAnchorFullPage: () => void;
}

export function buildPdfToolbarItems({
  t,
  pageNumber,
  numPages,
  pageInput,
  searchOpen,
  canEdit,
  editMode,
  activePanel,
  formFieldCount,
  modeSwitchItem,
  onChangePageInput,
  onCommitPageInput,
  onResetPageInput,
  onGoPage,
  onToggleSearch,
  onTogglePanel,
  onAskHere,
  onAnchorFullPage,
}: BuildPdfToolbarItemsArgs): ToolbarActionItem[] {
  const editTools: ToolbarActionItem[] =
    canEdit && editMode
      ? [
          {
            id: "pdf-pages-org",
            label: t("sf.pdf.pagesPanelBtn"),
            title: t("sf.pdf.pagesPanelTitle"),
            icon: <Layers size={13} />,
            display: "pill",
            priority: 12,
            active: activePanel === "pages",
            onSelect: () => onTogglePanel("pages"),
          },
          {
            id: "pdf-forms",
            label:
              formFieldCount > 0
                ? t("sf.pdf.formsPanelBtnCount", { count: formFieldCount })
                : t("sf.pdf.formsPanelBtn"),
            title: t("sf.pdf.formsPanelTitle"),
            icon: <ClipboardList size={13} />,
            display: "pill",
            priority: 14,
            active: activePanel === "forms",
            onSelect: () => onTogglePanel("forms"),
          },
          {
            id: "pdf-watermark",
            label: t("sf.pdf.watermarkPanelBtn"),
            title: t("sf.pdf.watermarkPanelTitle"),
            icon: <Stamp size={13} />,
            display: "pill",
            priority: 16,
            active: activePanel === "watermark",
            onSelect: () => onTogglePanel("watermark"),
          },
        ]
      : [];

  return [
    {
      id: "pdf-pages",
      label: t("sf.pdf.pagingLabel", { page: pageNumber, total: numPages || "—" }),
      icon: <ChevronRight size={14} />,
      priority: 5,
      control: (
        <div className="vl-capsule-view pdf-page-capsule" role="group" aria-label={t("sf.pdf.pagingAria")}>
          <button
            type="button"
            className="vl-capsule-view-btn"
            disabled={pageNumber <= 1}
            onClick={() => onGoPage(pageNumber - 1)}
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
              onChange={(e) => onChangePageInput(e.target.value.replace(/[^\d]/g, ""))}
              onBlur={onCommitPageInput}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
                if (e.key === "Enter") {
                  e.preventDefault();
                  onCommitPageInput();
                  e.currentTarget.blur();
                } else if (e.key === "Escape") {
                  onResetPageInput();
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
            onClick={() => onGoPage(pageNumber + 1)}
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
          onSelect: () => onGoPage(pageNumber - 1),
        },
        {
          id: "pdf-next",
          label: t("sf.pdf.nextPage"),
          icon: <ChevronRight size={14} />,
          disabled: pageNumber >= numPages,
          onSelect: () => onGoPage(pageNumber + 1),
        },
      ],
    },
    ...editTools,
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
      onSelect: onAnchorFullPage,
    },
  ];
}
