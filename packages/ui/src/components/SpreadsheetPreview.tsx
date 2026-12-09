import React, { useEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, ArrowUp, ChevronLeft, ChevronRight, Search, Sparkles, X } from "lucide-react";
import type { SpreadsheetPreviewData, SpreadsheetSearchLocation } from "../../../shared/src/Types.js";
import { formatIpcError } from "../app/ErrorMessages.js";

interface Props {
  relativePath: string;
  data: SpreadsheetPreviewData;
  target?: SpreadsheetSearchLocation;
  filePath: string;
  projectRoot: string;
  askLabel?: string;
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
  const { data, target, filePath, projectRoot } = props;
  const sheet = data.sheets.find((item) => item.name === target?.sheet);
  const needsWindow = Boolean(target && sheet &&
    (target.row > sheet.rows.length || target.column > (sheet.rows[0]?.length ?? 0)));
  const [manualWindow, setManualWindow] = useState<{
    source: SpreadsheetPreviewData;
    data: SpreadsheetPreviewData;
  } | null>(null);
  const [pagingBusy, setPagingBusy] = useState(false);
  const [windowResult, setWindowResult] = useState<{
    source: SpreadsheetPreviewData;
    target: SpreadsheetSearchLocation;
    data?: SpreadsheetPreviewData;
    error?: string;
  } | null>(null);

  useEffect(() => {
    if (!target || !needsWindow) return;
    let cancelled = false;
    void window.veloom.files.readSpreadsheet(filePath, projectRoot, target).then((next) => {
      if (!cancelled) setWindowResult({ source: data, target, data: next });
    }, (error) => {
      if (!cancelled) setWindowResult({ source: data, target, error: formatIpcError(error, "读取表格定位失败") });
    });
    return () => { cancelled = true; };
  }, [target, data, needsWindow, filePath, projectRoot]);

  const handleLoadWindow = async (sheetName: string, centerRow: number, centerColumn: number) => {
    setPagingBusy(true);
    try {
      const next = await window.veloom.files.readSpreadsheet(filePath, projectRoot, {
        kind: "spreadsheet",
        sheet: sheetName,
        row: Math.max(1, centerRow),
        column: Math.max(1, centerColumn),
      });
      setManualWindow({ source: data, data: next });
    } catch {
      // ignore transient window load error
    } finally {
      setPagingBusy(false);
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
    if (windowResult?.source !== data || windowResult.target !== target) return <div className="sheet-empty">正在定位单元格…</div>;
    if (!windowResult.data) return <div className="sheet-empty">{windowResult.error}</div>;
  }
  return (
    <SpreadsheetGrid
      {...props}
      data={activeData ?? data}
      pagingBusy={pagingBusy}
      onLoadWindow={handleLoadWindow}
    />
  );
}

function SpreadsheetGrid({
  relativePath,
  data,
  target,
  askLabel = "询问 AI",
  onRangeSelected,
  onAskAiForRange,
  pagingBusy = false,
  onLoadWindow,
}: Props & {
  pagingBusy?: boolean;
  onLoadWindow?: (sheetName: string, centerRow: number, centerColumn: number) => void;
}) {
  const [sheetIdx, setSheetIdx] = useState(0);
  const [startCell, setStartCell] = useState<{ r: number; c: number } | null>(null);
  const [endCell, setEndCell] = useState<{ r: number; c: number } | null>(null);
  const [filterText, setFilterText] = useState("");
  const [sortCol, setSortCol] = useState<number | null>(null);
  const [sortDir, setSortDir] = useState<"asc" | "desc">("asc");

  const sheet = data.sheets[sheetIdx] ?? data.sheets[0];
  const rowOffset = sheet?.rowOffset ?? 0;
  const columnOffset = sheet?.columnOffset ?? 0;
  const grid = useRef<HTMLTableElement>(null);
  const notifyRange = useRef(onRangeSelected);
  useEffect(() => { notifyRange.current = onRangeSelected; }, [onRangeSelected]);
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
    setStartCell({ r, c });
    setEndCell(null);
    notifyRange.current({ range: target.sheet + "!" + colIndexToLetter(target.column - 1) + target.row, previewText: text });
    const frame = requestAnimationFrame(() => {
      grid.current?.querySelector('[data-row="' + r + '"][data-col="' + c + '"]')?.scrollIntoView({ block: "center", inline: "nearest" });
    });
    return () => cancelAnimationFrame(frame);
  }, [data, target]);

  const displayedRows = useMemo(() => {
    if (!sheet) return [] as Array<{ origRow: number; cells: string[] }>;
    const q = filterText.trim().toLowerCase();
    const indexed = sheet.rows.map((cells, origRow) => ({ origRow, cells }));
    // Keep row 0 as header row when sorting/filtering if there are >= 2 rows
    const hasHeader = !sheet.rowOffset && indexed.length >= 2;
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
  }, [sheet, filterText, sortCol, sortDir]);

  const selection = useMemo(() => {
    if (!sheet || !startCell) return null;
    const end = endCell ?? startCell;
    const r1 = Math.min(startCell.r, end.r);
    const r2 = Math.max(startCell.r, end.r);
    const c1 = Math.min(startCell.c, end.c);
    const c2 = Math.max(startCell.c, end.c);
    const refStart = `${colIndexToLetter(c1 + columnOffset)}${r1 + rowOffset + 1}`;
    const refEnd = `${colIndexToLetter(c2 + columnOffset)}${r2 + rowOffset + 1}`;
    const range = refStart === refEnd ? `${sheet.name}!${refStart}` : `${sheet.name}!${refStart}:${refEnd}`;
    const lines: string[] = [];
    for (let r = r1; r <= r2 && lines.length < 25; r += 1) {
      const rowVals: string[] = [];
      for (let c = c1; c <= c2; c += 1) {
        rowVals.push(sheet.rows[r]?.[c] ?? "");
      }
      lines.push(rowVals.join("\t"));
    }
    return { r1, r2, c1, c2, range, previewText: lines.join("\n") };
  }, [sheet, startCell, endCell, columnOffset, rowOffset]);

  function handleCellClick(origRow: number, c: number, shiftKey: boolean) {
    if (shiftKey && startCell) {
      setEndCell({ r: origRow, c });
      const r1 = Math.min(startCell.r, origRow);
      const r2 = Math.max(startCell.r, origRow);
      const c1 = Math.min(startCell.c, c);
      const c2 = Math.max(startCell.c, c);
      const range = `${sheet.name}!${colIndexToLetter(c1 + columnOffset)}${r1 + rowOffset + 1}:${colIndexToLetter(c2 + columnOffset)}${r2 + rowOffset + 1}`;
      const lines: string[] = [];
      for (let ri = r1; ri <= r2 && lines.length < 25; ri += 1) {
        lines.push((sheet.rows[ri] ?? []).slice(c1, c2 + 1).join("\t"));
      }
      onRangeSelected({ range, previewText: lines.join("\n") });
    } else {
      setStartCell({ r: origRow, c });
      setEndCell({ r: origRow, c });
      const range = `${sheet.name}!${colIndexToLetter(c + columnOffset)}${origRow + rowOffset + 1}`;
      onRangeSelected({ range, previewText: sheet.rows[origRow]?.[c] ?? "" });
    }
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

  if (!sheet) {
    return <div className="sheet-empty">空表格文件</div>;
  }

  const colCount = sheet.rows[0]?.length ?? 0;

  return (
    <div className="sheet-wrap">
      <div className="sheet-scroll">
        <table className="sheet-table" ref={grid}>
          <thead>
            <tr>
              <th className="sheet-corner" />
              {Array.from({ length: colCount }).map((_, c) => (
                <th
                  key={c}
                  className={`sheet-col-head${sortCol === c ? " is-sorted" : ""}`}
                  title="点击按此列排序"
                  onClick={() => toggleColumnSort(c)}
                >
                  <span className="sheet-col-head-inner">
                    <span>{colIndexToLetter(c + columnOffset)}</span>
                    {sortCol === c && (sortDir === "asc" ? <ArrowUp size={10} /> : <ArrowDown size={10} />)}
                  </span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {displayedRows.map(({ origRow, cells }) => (
              <tr key={origRow}>
                <td className="sheet-rownum">{origRow + rowOffset + 1}</td>
                {cells.map((cell, c) => {
                  const isSelected = Boolean(
                    selection &&
                      origRow >= selection.r1 &&
                      origRow <= selection.r2 &&
                      c >= selection.c1 &&
                      c <= selection.c2
                  );
                  return (
                    <td
                      key={c}
                      data-row={origRow} data-col={c}
                      className={isSelected ? "sheet-cell selected" : "sheet-cell"}
                      onClick={(e) => handleCellClick(origRow, c, e.shiftKey)}
                      title={cell}
                    >
                      {cell}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {selection && (
        <div className="selection-bar">
          <span className="sheet-sel-label">已选区域：{selection.range}</span>
          <button
            type="button"
            className="btn-primary"
            style={{ height: 26, fontSize: 12, padding: "0 10px" }}
            onClick={() => {
              onAskAiForRange(
                `针对表格 \`${relativePath}\` 的选区 \`${selection.range}\`：\n\`\`\`\n${selection.previewText.slice(0, 600)}\n\`\`\`\n\n请帮我分析或修改该区域数据：`
              );
            }}
          >
            <Sparkles size={12} />
            {askLabel}
          </button>
        </div>
      )}

      <footer className="sheet-footer">
        {data.sheets.length > 1 && (
          <div className="sheet-tabs">
            {data.sheets.map((s, idx) => (
              <button
                type="button"
                key={s.name}
                className={`sheet-tab ${idx === sheetIdx ? "active" : ""}`}
                onClick={() => {
                  setSheetIdx(idx);
                  setStartCell(null);
                  setEndCell(null);
                  setSortCol(null);
                  setFilterText("");
                  onRangeSelected(null);
                }}
              >
                {s.name}
              </button>
            ))}
          </div>
        )}
        <div className="sheet-footer-filter">
          <Search size={11} className="sheet-filter-ico" />
          <input
            type="text"
            value={filterText}
            onChange={(e) => setFilterText(e.target.value)}
            placeholder="筛选行内容…"
            aria-label="筛选表格行"
          />
          {filterText && (
            <button type="button" className="sheet-filter-clear" onClick={() => setFilterText("")} title="清除筛选">
              <X size={10} />
            </button>
          )}
        </div>
        <span className="sheet-footer-meta">
          {filterText.trim()
            ? `匹配 ${Math.max(0, displayedRows.length - (sheet.rows.length >= 2 ? 1 : 0))} / ${sheet.totalRows} 行`
            : `共 ${sheet.totalRows} 行 × ${sheet.totalCols} 列`}
          {sheet.totalRows > sheet.rows.length || sheet.totalCols > colCount
            ? '（第 ' + (rowOffset + 1) + '–' + (rowOffset + sheet.rows.length) + ' 行，' + colIndexToLetter(columnOffset) + '–' + colIndexToLetter(columnOffset + colCount - 1) + ' 列）' : ""}
        </span>
        {onLoadWindow && sheet.totalRows > sheet.rows.length && (
          <div className="sheet-pager" style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
            <button
              type="button"
              className="sheet-tab"
              disabled={pagingBusy || rowOffset <= 0}
              title="查看上一页行"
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
              <ChevronLeft size={12} />
              上页
            </button>
            <button
              type="button"
              className="sheet-tab"
              disabled={pagingBusy || rowOffset + sheet.rows.length >= sheet.totalRows}
              title="查看下一页行"
              onClick={() => {
                const step = Math.max(1, sheet.rows.length);
                const targetStart = Math.min(Math.max(0, sheet.totalRows - step), rowOffset + step);
                const targetRow = Math.min(sheet.totalRows, Math.max(step + 1, targetStart + Math.ceil(step / 2)));
                onLoadWindow(sheet.name, targetRow, columnOffset + 1);
              }}
            >
              下页
              <ChevronRight size={12} />
            </button>
          </div>
        )}
      </footer>
    </div>
  );
}
