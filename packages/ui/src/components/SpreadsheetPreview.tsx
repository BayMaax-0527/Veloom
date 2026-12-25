import type React from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  ArrowUpDown,
  ChevronLeft,
  ChevronRight,
  FileSpreadsheet,
  Search,
  Sparkles,
  X,
} from "lucide-react";
import type { SpreadsheetPreviewData, SpreadsheetSearchLocation } from "../../../shared/src/Types.js";
import { useT } from "../app/UseLocale.js";
import { formatIpcError } from "../app/ErrorMessages.js";
import { ResponsiveToolbarActions, type ToolbarActionItem } from "./EditorTools.js";
import { FloatingSelectionBar } from "./FloatingSelectionBar.js";

interface Props {
  relativePath: string;
  fileName?: string;
  data: SpreadsheetPreviewData;
  target?: SpreadsheetSearchLocation;
  readWindow?: (target: SpreadsheetSearchLocation) => Promise<SpreadsheetPreviewData>;
  filePath: string;
  projectRoot: string;
  compact?: boolean;
  askLabel?: string;
  onBack?: () => void;
  fileActions?: React.ReactNode;
  extraToolbarItems?: ToolbarActionItem[];
  onAskHere?: () => void;
  onRangeSelected: (anchor: { range: string; previewText: string } | null) => void;
  onAskAiForRange: (promptText: string) => void;
}

function colIndexToLetter(idx: number): string {
  let n = idx + 1;
  let letters = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    letters = String.fromCharCode(65 + rem) + letters;
    n = Math.floor((n - 1) / 26);
  }
  return letters;
}

const naturalCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

export function SpreadsheetPreview(props: Props) {
  const { t } = useT();
  const { data, target, filePath, projectRoot, readWindow } = props;
  const sheet = data.sheets.find((item) => item.name === target?.sheet);
  const needsWindow = Boolean(
    target && sheet && (target.row > sheet.rows.length || target.column > (sheet.rows[0]?.length ?? 0))
  );
  const [manualWindow, setManualWindow] = useState<{
    source: SpreadsheetPreviewData;
    data: SpreadsheetPreviewData;
  } | null>(null);
  const [pagingBusy, setPagingBusy] = useState(false);
  const [pagingError, setPagingError] = useState("");
  const loadSeqRef = useRef(0);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadSeqRef.current++;
    };
  }, []);
  const [windowResult, setWindowResult] = useState<{
    source: SpreadsheetPreviewData;
    target: SpreadsheetSearchLocation;
    data?: SpreadsheetPreviewData;
    error?: string;
  } | null>(null);

  useEffect(() => {
    if (!target || !needsWindow) return;
    let cancelled = false;
    void (
      readWindow ? readWindow(target) : window.veloom.files.readSpreadsheet(filePath, projectRoot, target)
    ).then(
      (next) => {
        if (!cancelled) setWindowResult({ source: data, target, data: next });
      },
      (error) => {
        if (!cancelled) {
          setWindowResult({
            source: data,
            target,
            error: formatIpcError(error, t("cm.sheet.locateFailed")),
          });
        }
      }
    );
    return () => {
      cancelled = true;
    };
  }, [target, data, needsWindow, filePath, projectRoot, readWindow, t]);

  const handleLoadWindow = async (sheetName: string, centerRow: number, centerColumn: number) => {
    const seq = ++loadSeqRef.current;
    setPagingBusy(true);
    setPagingError("");
    try {
      const location: SpreadsheetSearchLocation = {
        kind: "spreadsheet",
        sheet: sheetName,
        row: Math.max(1, centerRow),
        column: Math.max(1, centerColumn),
      };
      const next = await (readWindow
        ? readWindow(location)
        : window.veloom.files.readSpreadsheet(filePath, projectRoot, location));
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setManualWindow({ source: data, data: next });
    } catch (err) {
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setPagingError(formatIpcError(err, t("cm.sheet.pagingFailed")));
    } finally {
      if (mountedRef.current && seq === loadSeqRef.current) setPagingBusy(false);
    }
  };

  const activeData =
    manualWindow?.source === data
      ? manualWindow.data
      : needsWindow
        ? windowResult?.source === data && windowResult.target === target
          ? windowResult.data
          : undefined
        : data;

  if (needsWindow && manualWindow?.source !== data) {
    if (windowResult?.source !== data || windowResult.target !== target) {
      return <div className="sheet-empty">{t("cm.sheet.locatingCell")}</div>;
    }
    if (!windowResult.data) return <div className="sheet-empty">{windowResult.error}</div>;
  }
  return (
    <SpreadsheetGrid
      {...props}
      data={activeData ?? data}
      pagingBusy={pagingBusy}
      pagingError={pagingError}
      onLoadWindow={handleLoadWindow}
    />
  );
}

function SpreadsheetGrid({
  relativePath,
  fileName,
  data,
  target,
  compact = false,
  askLabel,
  onBack,
  fileActions,
  extraToolbarItems,
  onAskHere,
  onRangeSelected,
  onAskAiForRange,
  pagingBusy = false,
  pagingError = "",
  onLoadWindow,
}: Props & {
  pagingBusy?: boolean;
  pagingError?: string;
  onLoadWindow?: (sheetName: string, centerRow: number, centerColumn: number) => void;
}) {
  const { t } = useT();
  const resolvedAskLabel = askLabel ?? t("cm.sheet.askAi");
  const [sheetIdx, setSheetIdx] = useState(0);
  const [selMode, setSelMode] = useState<"cells" | "rows" | "cols" | "all">("cells");
  const [startCell, setStartCell] = useState<{ r: number; c: number } | null>(null);
  const [endCell, setEndCell] = useState<{ r: number; c: number } | null>(null);
  const [dragMode, setDragMode] = useState<"cells" | "rows" | "cols" | null>(null);
  const dragModeRef = useRef<"cells" | "rows" | "cols" | null>(null);
  const [filterText, setFilterText] = useState("");
  const [filterExpanded, setFilterExpanded] = useState(false);
  const [sortCol, setSortCol] = useState<number | null>(null);
  const [sortDir, setSortDir] = useState<"asc" | "desc">("asc");

  const filterInputRef = useRef<HTMLInputElement>(null);
  const sheet = data.sheets[sheetIdx] ?? data.sheets[0];
  const rowOffset = sheet?.rowOffset ?? 0;
  const columnOffset = sheet?.columnOffset ?? 0;
  const sheetScrollRef = useRef<HTMLDivElement | null>(null);
  const grid = useRef<HTMLTableElement>(null);
  const notifyRange = useRef(onRangeSelected);
  useEffect(() => {
    notifyRange.current = onRangeSelected;
  }, [onRangeSelected]);

  useEffect(() => {
    const stopDrag = () => {
      if (!dragModeRef.current) return;
      dragModeRef.current = null;
      setDragMode(null);
    };
    window.addEventListener("mouseup", stopDrag);
    window.addEventListener("blur", stopDrag);
    return () => {
      window.removeEventListener("mouseup", stopDrag);
      window.removeEventListener("blur", stopDrag);
    };
  }, []);

  useEffect(() => {
    if (!target) return;
    const index = data.sheets.findIndex((item) => item.name === target.sheet);
    if (index < 0) return;
    const match = data.sheets[index];
    const r = target.row - 1 - (match.rowOffset ?? 0);
    const c = target.column - 1 - (match.columnOffset ?? 0);
    const text = match.rows[r]?.[c];
    if (text === undefined) return;
    setSheetIdx(index);
    setFilterText("");
    setSortCol(null);
    setSelMode("cells");
    setStartCell({ r, c });
    setEndCell({ r, c });
    const frame = requestAnimationFrame(() => {
      grid.current
        ?.querySelector('[data-row="' + r + '"][data-col="' + c + '"]')
        ?.scrollIntoView({ block: "center", inline: "nearest" });
    });
    return () => cancelAnimationFrame(frame);
  }, [data, target]);

  const hasHeader = Boolean(sheet && !sheet.rowOffset && sheet.rows.length >= 2);
  const colCount = useMemo(
    () => (sheet ? sheet.rows.reduce((max, row) => Math.max(max, row.length), 0) : 0),
    [sheet]
  );

  const displayedRows = useMemo(() => {
    if (!sheet) return [] as Array<{ origRow: number; cells: string[] }>;
    const q = filterText.trim().toLowerCase();
    const indexed = sheet.rows.map((cells, origRow) => ({ origRow, cells }));
    const header = hasHeader ? indexed[0] : null;
    let body = hasHeader ? indexed.slice(1) : indexed;

    if (q) {
      body = body.filter(({ cells }) => cells.some((c) => c.toLowerCase().includes(q)));
    }
    if (sortCol !== null) {
      const factor = sortDir === "asc" ? 1 : -1;
      body = [...body].sort((a, b) => {
        const av = a.cells[sortCol] ?? "";
        const bv = b.cells[sortCol] ?? "";
        return naturalCollator.compare(av, bv) * factor;
      });
    }
    return header ? [header, ...body] : body;
  }, [sheet, hasHeader, filterText, sortCol, sortDir]);

  const selection = useMemo(() => {
    if (!sheet || !startCell || displayedRows.length === 0 || colCount === 0) return null;
    const maxR = displayedRows.length - 1;
    const maxC = colCount - 1;
    const end = endCell ?? startCell;
    const clampR = (v: number) => Math.max(0, Math.min(maxR, v));
    const clampC = (v: number) => Math.max(0, Math.min(maxC, v));

    let r1 = clampR(Math.min(startCell.r, end.r));
    let r2 = clampR(Math.max(startCell.r, end.r));
    let c1 = clampC(Math.min(startCell.c, end.c));
    let c2 = clampC(Math.max(startCell.c, end.c));

    if (selMode === "rows") {
      c1 = 0;
      c2 = maxC;
    } else if (selMode === "cols") {
      r1 = 0;
      r2 = maxR;
    } else if (selMode === "all") {
      r1 = 0;
      r2 = maxR;
      c1 = 0;
      c2 = maxC;
    }

    const colStart = colIndexToLetter(c1 + columnOffset);
    const colEnd = colIndexToLetter(c2 + columnOffset);
    const rowStartNum = (displayedRows[r1]?.origRow ?? r1) + rowOffset + 1;
    const rowEndNum = (displayedRows[r2]?.origRow ?? r2) + rowOffset + 1;

    let range: string;
    if (selMode === "cols") {
      range =
        colStart === colEnd ? `${sheet.name}!${colStart}:${colStart}` : `${sheet.name}!${colStart}:${colEnd}`;
    } else if (selMode === "rows") {
      range =
        rowStartNum === rowEndNum
          ? `${sheet.name}!${rowStartNum}:${rowStartNum}`
          : `${sheet.name}!${rowStartNum}:${rowEndNum}`;
    } else {
      const refStart = `${colStart}${rowStartNum}`;
      const refEnd = `${colEnd}${rowEndNum}`;
      range = refStart === refEnd ? `${sheet.name}!${refStart}` : `${sheet.name}!${refStart}:${refEnd}`;
    }

    const lines: string[] = [];
    for (let r = r1; r <= r2 && lines.length < 40; r += 1) {
      const cells = displayedRows[r]?.cells ?? [];
      const rowVals: string[] = [];
      for (let c = c1; c <= c2; c += 1) {
        rowVals.push(cells[c] ?? "");
      }
      lines.push(rowVals.join("\t"));
    }
    return { r1, r2, c1, c2, range, previewText: lines.join("\n") };
  }, [sheet, startCell, endCell, selMode, displayedRows, colCount, columnOffset, rowOffset]);

  useEffect(() => {
    if (dragMode) return;
    notifyRange.current(selection ? { range: selection.range, previewText: selection.previewText } : null);
  }, [selection, dragMode]);

  function beginCellSelection(dispRow: number, c: number, shiftKey: boolean) {
    if (shiftKey && startCell) {
      setSelMode("cells");
      setEndCell({ r: dispRow, c });
      return;
    }
    setSelMode("cells");
    setStartCell({ r: dispRow, c });
    setEndCell({ r: dispRow, c });
    dragModeRef.current = "cells";
    setDragMode("cells");
  }

  function beginRowSelection(dispRow: number, shiftKey: boolean) {
    const maxC = Math.max(0, colCount - 1);
    if (shiftKey && startCell) {
      setSelMode("rows");
      setStartCell({ r: startCell.r, c: 0 });
      setEndCell({ r: dispRow, c: maxC });
      return;
    }
    setSelMode("rows");
    setStartCell({ r: dispRow, c: 0 });
    setEndCell({ r: dispRow, c: maxC });
    dragModeRef.current = "rows";
    setDragMode("rows");
  }

  function beginColSelection(c: number, shiftKey: boolean) {
    const maxR = Math.max(0, displayedRows.length - 1);
    if (shiftKey && startCell) {
      setSelMode("cols");
      setStartCell({ r: 0, c: startCell.c });
      setEndCell({ r: maxR, c });
      return;
    }
    setSelMode("cols");
    setStartCell({ r: 0, c });
    setEndCell({ r: maxR, c });
    dragModeRef.current = "cols";
    setDragMode("cols");
  }

  function selectAllDisplayed() {
    if (displayedRows.length === 0 || colCount === 0) return;
    if (selMode === "all" && startCell) {
      clearSelection();
      return;
    }
    setSelMode("all");
    setStartCell({ r: 0, c: 0 });
    setEndCell({ r: displayedRows.length - 1, c: colCount - 1 });
  }

  function extendDragSelection(dispRow: number, c: number) {
    const active = dragModeRef.current;
    if (!active) return;
    if (active === "cells") {
      setEndCell({ r: dispRow, c });
    } else if (active === "rows") {
      setEndCell({ r: dispRow, c: Math.max(0, colCount - 1) });
    } else if (active === "cols") {
      setEndCell({ r: Math.max(0, displayedRows.length - 1), c });
    }
  }

  function clearSelection() {
    setSelMode("cells");
    setStartCell(null);
    setEndCell(null);
    dragModeRef.current = null;
    setDragMode(null);
  }

  function toggleColumnSort(colIdx: number) {
    if (sortCol !== colIdx) {
      setSortCol(colIdx);
      setSortDir("asc");
    } else if (sortDir === "asc") {
      setSortDir("desc");
    } else {
      setSortCol(null);
      setSortDir("asc");
    }
  }

  const displayName = fileName || relativePath.split(/[\\/]/).pop() || relativePath;
  const showCollapsedFilter = compact && !filterExpanded && !filterText.trim();

  if (!sheet) {
    return <div className="sheet-empty">{t("cm.sheet.emptyFile")}</div>;
  }

  const matchedBodyRows = Math.max(0, displayedRows.length - (hasHeader ? 1 : 0));
  const totalBodyRows = Math.max(0, sheet.totalRows - (hasHeader ? 1 : 0));

  const toolbarItems: ToolbarActionItem[] = [
    ...(extraToolbarItems ?? []),
    ...(onAskHere
      ? [
          {
            id: "ask-here",
            label: t("cm.sheet.askHere"),
            icon: <Sparkles size={14} />,
            display: "pill" as const,
            priority: 10,
            onSelect: onAskHere,
          },
        ]
      : []),
  ];

  return (
    <div className={`sheet-wrap${compact ? " compact" : ""}`}>
      <header className="editor-header office-single-header" aria-label={t("cm.sheet.toolbarAria")}>
        <div className="editor-header-start">
          {onBack && (
            <button
              type="button"
              className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
              title={t("cm.sheet.backToFiles")}
              aria-label={t("cm.sheet.backToFiles")}
              onClick={onBack}
            >
              <ArrowLeft size={15} />
            </button>
          )}
          <span className="vl-capsule-pill vl-capsule-identity editor-identity" title={relativePath}>
            <FileSpreadsheet size={14} />
            <strong>{displayName}</strong>
            <span className="vl-capsule-count">
              {sheet.totalRows} × {sheet.totalCols}
            </span>
          </span>
          <span className="vl-right-header-meta">
            <FileSpreadsheet size={13} />
            <span>
              {sheet.totalRows} × {sheet.totalCols}
            </span>
          </span>
        </div>

        <div className="editor-header-actions">
          {showCollapsedFilter ? (
            <button
              type="button"
              className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
              title={t("cm.sheet.filterRows")}
              aria-label={t("cm.sheet.filterRows")}
              onClick={() => {
                setFilterExpanded(true);
                window.requestAnimationFrame(() => filterInputRef.current?.focus());
              }}
            >
              <Search size={14} />
            </button>
          ) : (
            <div className="vl-capsule-search sheet-header-search">
              <Search size={14} className="vl-capsule-search-icon" aria-hidden="true" />
              <input
                ref={filterInputRef}
                type="search"
                value={filterText}
                onChange={(e) => setFilterText(e.target.value)}
                placeholder={t("cm.sheet.filterPlaceholder")}
                aria-label={t("cm.sheet.filterRows")}
                onBlur={() => {
                  if (!filterText.trim()) setFilterExpanded(false);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    e.preventDefault();
                    setFilterText("");
                    setFilterExpanded(false);
                  }
                }}
              />
              {(filterText || (compact && filterExpanded)) && (
                <button
                  type="button"
                  className="vl-capsule-search-clear"
                  title={filterText ? t("cm.menu.clearFilter") : t("cm.sheet.collapseFilter")}
                  aria-label={filterText ? t("cm.menu.clearFilter") : t("cm.sheet.collapseFilter")}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    setFilterText("");
                    setFilterExpanded(false);
                  }}
                >
                  <X size={12} />
                </button>
              )}
            </div>
          )}

          <ResponsiveToolbarActions
            items={toolbarItems}
            menuLabel={t("cm.sheet.moreActions")}
            extraMenuChildren={fileActions}
          />
        </div>
      </header>

      <div className="sheet-scroll" ref={sheetScrollRef}>
        <table className={`sheet-table${dragMode ? " is-dragging" : ""}`} ref={grid}>
          <thead>
            <tr>
              <th
                className={`sheet-corner${selMode === "all" && selection ? " is-in-selection" : ""}`}
                onMouseDown={(e) => {
                  if (e.button !== 0) return;
                  e.preventDefault();
                  selectAllDisplayed();
                }}
              />
              {Array.from({ length: colCount }).map((_, c) => {
                const colSelected = Boolean(selection && c >= selection.c1 && c <= selection.c2);
                return (
                  <th
                    key={c}
                    data-col-head={c}
                    className={`sheet-col-head${sortCol === c ? " is-sorted" : ""}${colSelected ? " is-in-selection" : ""}`}
                    onMouseDown={(e) => {
                      if (e.button !== 0) return;
                      e.preventDefault();
                      beginColSelection(c, e.shiftKey);
                    }}
                    onMouseEnter={() => extendDragSelection(Math.max(0, displayedRows.length - 1), c)}
                  >
                    <span className="sheet-col-head-inner">
                      <span>{colIndexToLetter(c + columnOffset)}</span>
                      <button
                        type="button"
                        className={`sheet-col-sort-btn${sortCol === c ? " is-active" : ""}`}
                        title={t("cm.sheet.sortByCol")}
                        aria-label={t("cm.sheet.sortByCol")}
                        onMouseDown={(e) => e.stopPropagation()}
                        onClick={(e) => {
                          e.stopPropagation();
                          toggleColumnSort(c);
                        }}
                      >
                        {sortCol === c ? (
                          sortDir === "asc" ? (
                            <ArrowUp size={10} />
                          ) : (
                            <ArrowDown size={10} />
                          )
                        ) : (
                          <ArrowUpDown size={10} />
                        )}
                      </button>
                    </span>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {displayedRows.map(({ origRow, cells }, dispRow) => {
              const rowSelected = Boolean(selection && dispRow >= selection.r1 && dispRow <= selection.r2);
              return (
                <tr key={origRow}>
                  <td
                    data-row-head={dispRow}
                    className={`sheet-rownum${rowSelected ? " is-in-selection" : ""}`}
                    onMouseDown={(e) => {
                      if (e.button !== 0) return;
                      e.preventDefault();
                      beginRowSelection(dispRow, e.shiftKey);
                    }}
                    onMouseEnter={() => extendDragSelection(dispRow, Math.max(0, colCount - 1))}
                  >
                    {origRow + rowOffset + 1}
                  </td>
                  {Array.from({ length: colCount }).map((_, c) => {
                    const cell = cells[c] ?? "";
                    const isSelected = Boolean(
                      selection &&
                        dispRow >= selection.r1 &&
                        dispRow <= selection.r2 &&
                        c >= selection.c1 &&
                        c <= selection.c2
                    );
                    const cellClasses = isSelected
                      ? [
                          "sheet-cell",
                          "selected",
                          dispRow === selection!.r1 ? "sel-top" : "",
                          dispRow === selection!.r2 ? "sel-bottom" : "",
                          c === selection!.c1 ? "sel-left" : "",
                          c === selection!.c2 ? "sel-right" : "",
                        ]
                          .filter(Boolean)
                          .join(" ")
                      : "sheet-cell";
                    return (
                      <td
                        key={c}
                        data-row={origRow}
                        data-disp-row={dispRow}
                        data-col={c}
                        className={cellClasses}
                        onMouseDown={(e) => {
                          if (e.button !== 0) return;
                          e.preventDefault();
                          beginCellSelection(dispRow, c, e.shiftKey);
                        }}
                        onMouseEnter={() => extendDragSelection(dispRow, c)}
                        title={cell}
                      >
                        {cell}
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {selection && !dragMode && (
        <FloatingSelectionBar
          boundaryRef={sheetScrollRef}
          repositionKey={`${sheetIdx}:${selection.range}`}
          getAnchor={() => {
            const table = grid.current;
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
              onClick={clearSelection}
              title={t("cm.sheet.clearSelection")}
              aria-label={t("cm.sheet.clearSelection")}
            >
              <X size={13} />
            </button>
          </div>
        </FloatingSelectionBar>
      )}

      <footer className="sheet-footer">
        {data.sheets.length > 1 ? (
          <div className="sheet-tabs" role="tablist" aria-label={t("cm.sheet.tabsAria")}>
            {data.sheets.map((s, idx) => (
              <button
                type="button"
                role="tab"
                aria-selected={idx === sheetIdx}
                key={s.name}
                className={`sheet-tab ${idx === sheetIdx ? "active" : ""}`}
                onClick={() => {
                  setSheetIdx(idx);
                  clearSelection();
                  setSortCol(null);
                  setFilterText("");
                }}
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
            {filterText.trim()
              ? t("cm.sheet.matchedRows", { matched: matchedBodyRows, total: totalBodyRows })
              : t("cm.sheet.totalDims", { rows: sheet.totalRows, cols: sheet.totalCols })}
            {sheet.totalRows > sheet.rows.length
              ? t("cm.sheet.rowRangeSuffix", {
                  start: rowOffset + 1,
                  end: rowOffset + sheet.rows.length,
                })
              : ""}
          </span>
          {onLoadWindow && sheet.totalRows > sheet.rows.length && (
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
    </div>
  );
}
