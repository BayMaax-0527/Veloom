import type React from "react";
import { ChevronLeft, ChevronRight, FileSpreadsheet, Sparkles, X } from "lucide-react";
import type { SpreadsheetPreviewData } from "../../../shared/src/Types.js";
import { useT } from "../app/UseLocale.js";
import { FloatingSelectionBar } from "./FloatingSelectionBar.js";

export interface SpreadsheetFloatingSelectionProps {
  sheetScrollRef: React.RefObject<HTMLDivElement | null>;
  gridRef: React.RefObject<HTMLTableElement | null>;
  sheetIdx: number;
  relativePath: string;
  resolvedAskLabel: string;
  selection: {
    r1: number;
    r2: number;
    c1: number;
    c2: number;
    range: string;
    previewText: string;
  };
  onAskAiForRange: (promptText: string) => void;
  onClearSelection: () => void;
}

export function SpreadsheetFloatingSelection({
  sheetScrollRef,
  gridRef,
  sheetIdx,
  relativePath,
  resolvedAskLabel,
  selection,
  onAskAiForRange,
  onClearSelection,
}: SpreadsheetFloatingSelectionProps) {
  const { t } = useT();
  return (
    <FloatingSelectionBar
      boundaryRef={sheetScrollRef}
      repositionKey={`${sheetIdx}:${selection.range}`}
      ariaLabel={t("cm.quote.toolbarAria")}
      getAnchor={() => {
        const table = gridRef.current;
        if (!table) return null;
        const c1 = table.querySelector<HTMLElement>(
          `td[data-disp-row="${selection.r1}"][data-col="${selection.c1}"]`
        );
        const c2 = table.querySelector<HTMLElement>(
          `td[data-disp-row="${selection.r2}"][data-col="${selection.c2}"]`
        );
        const r1 = c1?.getBoundingClientRect();
        const r2 = c2?.getBoundingClientRect() ?? r1;
        if (!r1 || !r2) return null;
        return {
          top: Math.min(r1.top, r2.top),
          bottom: Math.max(r1.bottom, r2.bottom),
          left: Math.min(r1.left, r2.left),
          right: Math.max(r1.right, r2.right),
        };
      }}
    >
      <span className="vl-doc-selection-float-label" title={selection.range}>
        {selection.range}
      </span>
      <span className="vl-doc-selection-float-sep" aria-hidden="true" />
      <div className="vl-doc-selection-float-actions">
        <button
          type="button"
          className="btn-primary mm-tool-btn"
          onClick={() => {
            onAskAiForRange(
              t("cm.sheet.askRangePrompt", {
                path: relativePath,
                range: selection.range,
                preview: selection.previewText.slice(0, 2000),
              })
            );
          }}
        >
          <Sparkles size={12} />
          <span>{resolvedAskLabel}</span>
        </button>
        <button
          type="button"
          className="icon-btn-sm"
          onClick={onClearSelection}
          title={t("cm.sheet.clearSelection")}
          aria-label={t("cm.sheet.clearSelection")}
        >
          <X size={13} />
        </button>
      </div>
    </FloatingSelectionBar>
  );
}

export interface SpreadsheetFooterProps {
  sheets: SpreadsheetPreviewData["sheets"];
  sheet: SpreadsheetPreviewData["sheets"][number];
  sheetIdx: number;
  rowOffset: number;
  columnOffset: number;
  filterText: string;
  matchedBodyRows: number;
  totalBodyRows: number;
  editMode: boolean;
  pagingBusy: boolean;
  pagingError: string;
  onSelectSheet: (idx: number) => void;
  onLoadWindow?: (sheetName: string, centerRow: number, centerColumn: number) => void;
}

export function SpreadsheetFooter({
  sheets,
  sheet,
  sheetIdx,
  rowOffset,
  columnOffset,
  filterText,
  matchedBodyRows,
  totalBodyRows,
  editMode,
  pagingBusy,
  pagingError,
  onSelectSheet,
  onLoadWindow,
}: SpreadsheetFooterProps) {
  const { t } = useT();
  return (
    <footer className="sheet-footer">
      {sheets.length > 1 ? (
        <div className="sheet-tabs" role="tablist" aria-label={t("cm.sheet.tabsAria")}>
          {sheets.map((s, idx) => (
            <button
              type="button"
              role="tab"
              aria-selected={idx === sheetIdx}
              key={s.name}
              className={`sheet-tab ${idx === sheetIdx ? "active" : ""}`}
              onClick={() => onSelectSheet(idx)}
            >
              {s.name}
            </button>
          ))}
        </div>
      ) : (
        <span className="vl-viewer-statusbar-left">
          <FileSpreadsheet size={12} />
          <span>{sheet.name}</span>
        </span>
      )}

      <div className="vl-viewer-statusbar-right">
        {pagingError && (
          <span className="sheet-footer-meta" role="alert">
            {pagingError}
          </span>
        )}
        <span className="sheet-footer-meta">
          {editMode
            ? t("sf.officeEdit.xlsx.doubleClickHint")
            : filterText.trim()
              ? t("cm.sheet.matchedRows", { matched: matchedBodyRows, total: totalBodyRows })
              : t("cm.sheet.totalDims", { rows: sheet.totalRows, cols: sheet.totalCols })}
          {!editMode && sheet.totalRows > sheet.rows.length
            ? t("cm.sheet.rowRangeSuffix", {
                start: rowOffset + 1,
                end: rowOffset + sheet.rows.length,
              })
            : ""}
        </span>
        {!editMode && onLoadWindow && sheet.totalRows > sheet.rows.length && (
          <div className="sheet-pager">
            <button
              type="button"
              className="sheet-tab"
              disabled={pagingBusy || rowOffset <= 0}
              title={t("cm.sheet.prevPageTitle")}
              onClick={() => {
                const step = Math.max(1, sheet.rows.length);
                const targetStart = Math.max(0, rowOffset - step);
                const targetRow =
                  targetStart === 0
                    ? 1
                    : Math.min(sheet.totalRows, Math.max(step + 1, targetStart + Math.ceil(step / 2)));
                onLoadWindow(sheet.name, targetRow, columnOffset + 1);
              }}
            >
              <ChevronLeft size={11} />
              {t("cm.sheet.prevPage")}
            </button>
            <button
              type="button"
              className="sheet-tab"
              disabled={pagingBusy || rowOffset + sheet.rows.length >= sheet.totalRows}
              title={t("cm.sheet.nextPageTitle")}
              onClick={() => {
                const step = Math.max(1, sheet.rows.length);
                const targetStart = Math.min(Math.max(0, sheet.totalRows - step), rowOffset + step);
                const targetRow = Math.min(
                  sheet.totalRows,
                  Math.max(step + 1, targetStart + Math.ceil(step / 2))
                );
                onLoadWindow(sheet.name, targetRow, columnOffset + 1);
              }}
            >
              {t("cm.sheet.nextPage")}
              <ChevronRight size={11} />
            </button>
          </div>
        )}
      </div>
    </footer>
  );
}
