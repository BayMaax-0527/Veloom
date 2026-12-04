import React, { useMemo, useState } from "react";
import { ArrowDown, ArrowUp, Search, Sparkles, X } from "lucide-react";
import type { SpreadsheetPreviewData } from "../../../shared/src/Types.js";

interface Props {
  relativePath: string;
  data: SpreadsheetPreviewData;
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

export function SpreadsheetPreview({
  relativePath,
  data,
  askLabel = "询问 AI",
  onRangeSelected,
  onAskAiForRange,
}: Props) {
  const [sheetIdx, setSheetIdx] = useState(0);
  const [startCell, setStartCell] = useState<{ r: number; c: number } | null>(null);
  const [endCell, setEndCell] = useState<{ r: number; c: number } | null>(null);
  const [filterText, setFilterText] = useState("");
  const [sortCol, setSortCol] = useState<number | null>(null);
  const [sortDir, setSortDir] = useState<"asc" | "desc">("asc");

  const sheet = data.sheets[sheetIdx] ?? data.sheets[0];

  const displayedRows = useMemo(() => {
    if (!sheet) return [] as Array<{ origRow: number; cells: string[] }>;
    const q = filterText.trim().toLowerCase();
    const indexed = sheet.rows.map((cells, origRow) => ({ origRow, cells }));
    // Keep row 0 as header row when sorting/filtering if there are >= 2 rows
    const hasHeader = indexed.length >= 2;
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
    const refStart = `${colIndexToLetter(c1)}${r1 + 1}`;
    const refEnd = `${colIndexToLetter(c2)}${r2 + 1}`;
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
  }, [sheet, startCell, endCell]);

  function handleCellClick(origRow: number, c: number, shiftKey: boolean) {
    if (shiftKey && startCell) {
      setEndCell({ r: origRow, c });
      const r1 = Math.min(startCell.r, origRow);
      const r2 = Math.max(startCell.r, origRow);
      const c1 = Math.min(startCell.c, c);
      const c2 = Math.max(startCell.c, c);
      const range = `${sheet.name}!${colIndexToLetter(c1)}${r1 + 1}:${colIndexToLetter(c2)}${r2 + 1}`;
      const lines: string[] = [];
      for (let ri = r1; ri <= r2 && lines.length < 25; ri += 1) {
        lines.push((sheet.rows[ri] ?? []).slice(c1, c2 + 1).join("\t"));
      }
      onRangeSelected({ range, previewText: lines.join("\n") });
    } else {
      setStartCell({ r: origRow, c });
      setEndCell({ r: origRow, c });
      const range = `${sheet.name}!${colIndexToLetter(c)}${origRow + 1}`;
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
        <table className="sheet-table">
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
                    <span>{colIndexToLetter(c)}</span>
                    {sortCol === c && (sortDir === "asc" ? <ArrowUp size={10} /> : <ArrowDown size={10} />)}
                  </span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {displayedRows.map(({ origRow, cells }) => (
              <tr key={origRow}>
                <td className="sheet-rownum">{origRow + 1}</td>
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
          {data.truncated ? "（前 200 行）" : ""}
        </span>
      </footer>
    </div>
  );
}
