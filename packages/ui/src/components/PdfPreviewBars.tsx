import type React from "react";
import { ChevronDown, ChevronUp, Search, Sparkles, X } from "lucide-react";
import type { PdfRegionRect } from "../../../shared/src/Types.js";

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
  return (
    <div className="pdf-search-bar">
      <div className="pdf-search-row">
        <Search size={12} className="pdf-search-ico" />
        <input
          ref={searchInputRef}
          className="pdf-search-input"
          placeholder="在 PDF 全文中搜索关键词…"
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
            ? "检索中…"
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
          title="上一处 (Shift+Enter)"
          onClick={() => onJumpHit(-1)}
        >
          <ChevronUp size={13} />
        </button>
        <button
          type="button"
          className="icon-btn-sm"
          disabled={searchHitsCount === 0}
          title="下一处 (Enter)"
          onClick={() => onJumpHit(1)}
        >
          <ChevronDown size={13} />
        </button>
        <button type="button" className="icon-btn-sm" title="关闭搜索" onClick={onClose}>
          <X size={13} />
        </button>
      </div>
      {activeHit && (
        <div className="pdf-search-preview">
          <span className="pdf-search-page-tag">第 {activeHit.pageNumber} 页</span>
          <span className="pdf-search-snippet" title={activeHit.snippet}>
            {activeHit.snippet}
          </span>
          <button
            type="button"
            className="mm-status-link"
            title="引用该搜索命中位置向 AI 提问"
            onClick={() =>
              onAskAi(
                `针对 PDF 文件 \`${relativePath}\` 第 ${activeHit.pageNumber} 页中匹配「${searchQuery.trim()}」的片段：\n> ${activeHit.snippet}\n\n请结合上下文帮我解析或提炼要点：`
              )
            }
          >
            <Sparkles size={11} />
            <span>带入 AI</span>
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

export function PdfAnchorSelectionBar({
  relativePath,
  anchor,
  onAskAi,
  onClear,
}: PdfAnchorSelectionBarProps) {
  return (
    <div className="selection-bar">
      <div className="pdf-anchor-summary">
        <strong>
          第 {anchor.pageNumber} 页
          {anchor.regionRect ? ` · 区域 ${formatRectPct(anchor.regionRect)}` : "（整页）"}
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
              ? `第 ${anchor.pageNumber} 页的框选区域 ${formatRectPct(anchor.regionRect)}`
              : `第 ${anchor.pageNumber} 页`;
            const snippet = anchor.extractedText ? `\n> ${anchor.extractedText.slice(0, 500)}\n` : "\n";
            onAskAi(
              `针对文件 \`${relativePath}\` 的 ${loc}：${snippet}\n请帮我分析、提炼或针对该位置给出修改建议：`
            );
          }}
        >
          <Sparkles size={12} />
          <span>定点问 AI</span>
        </button>
        <button type="button" className="icon-btn-sm" onClick={onClear} title="清除锚点">
          <X size={13} />
        </button>
      </div>
    </div>
  );
}
