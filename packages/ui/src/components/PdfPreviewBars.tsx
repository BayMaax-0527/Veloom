import type React from "react";
import { ChevronDown, ChevronUp, Search, Sparkles, X } from "lucide-react";
import type { PdfRegionRect } from "../../../shared/src/Types.js";
import { useT } from "../app/UseLocale.js";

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
            if (e.nativeEvent.isComposing) return;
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
          onClick={() => onJumpHit(-1)}
        >
          <ChevronUp size={13} />
        </button>
        <button
          type="button"
          className="icon-btn-sm"
          disabled={searchHitsCount === 0}
          title={t("sf.pdf.nextHit")}
          onClick={() => onJumpHit(1)}
        >
          <ChevronDown size={13} />
        </button>
        <button type="button" className="icon-btn-sm" title={t("sf.pdf.closeSearch")} onClick={onClose}>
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
  onAskAi,
  onClear,
}: PdfAnchorSelectionBarProps) {
  const { t } = useT();
  return (
    <div className="selection-bar">
      <div className="pdf-anchor-summary">
        <strong>
          {anchor.regionRect
            ? t("sf.pdf.anchorRegion", { page: anchor.pageNumber, rect: formatRectPct(anchor.regionRect) })
            : t("sf.pdf.anchorFull", { page: anchor.pageNumber })}
        </strong>
        {anchor.extractedText && (
          <span className="pdf-anchor-excerpt">{anchor.extractedText.slice(0, 120)}</span>
        )}
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: 5, flexShrink: 0 }}>
        <button
          type="button"
          className="btn-primary mm-tool-btn"
          onClick={() => {
            const loc = anchor.regionRect
              ? t("sf.pdf.locRegion", { page: anchor.pageNumber, rect: formatRectPct(anchor.regionRect) })
              : t("sf.pdf.pageTag", { page: anchor.pageNumber });
            const snippet = anchor.extractedText ? `\n> ${anchor.extractedText.slice(0, 500)}\n` : "\n";
            onAskAi(t("sf.pdf.askAnchorPrompt", { path: relativePath, location: loc, snippet }));
          }}
        >
          <Sparkles size={12} />
          <span>{t("sf.pdf.askAnchorBtn")}</span>
        </button>
        <button type="button" className="icon-btn-sm" onClick={onClear} title={t("sf.common.clearAnchor")}>
          <X size={13} />
        </button>
      </div>
    </div>
  );
}
