import React, { useMemo, useState } from "react";
import { Sparkles } from "lucide-react";
import type { SpreadsheetPreviewData } from "../../../shared/src/types.js";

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

export function SpreadsheetPreview({ relativePath, data, askLabel = "询问 AI", onRangeSelected, onAskAiForRange }: Props) {
  const [sheetIdx, setSheetIdx] = useState(0);
  const [startCell, setStartCell] = useState<{ r: number; c: number } | null>(null);
  const [endCell, setEndCell] = useState<{ r: number; c: number } | null>(null);

  const sheet = data.sheets[sheetIdx] ?? data.sheets[0];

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

  function handleCellClick(r: number, c: number, shiftKey: boolean) {
    if (shiftKey && startCell) {
      setEndCell({ r, c });
      const r1 = Math.min(startCell.r, r);
      const r2 = Math.max(startCell.r, r);
      const c1 = Math.min(startCell.c, c);
      const c2 = Math.max(startCell.c, c);
      const range = `${sheet.name}!${colIndexToLetter(c1)}${r1 + 1}:${colIndexToLetter(c2)}${r2 + 1}`;
      const lines: string[] = [];
      for (let ri = r1; ri <= r2 && lines.length < 25; ri += 1) {
        lines.push((sheet.rows[ri] ?? []).slice(c1, c2 + 1).join("\t"));
      }
      onRangeSelected({ range, previewText: lines.join("\n") });
    } else {
      setStartCell({ r, c });
      setEndCell({ r, c });
      const range = `${sheet.name}!${colIndexToLetter(c)}${r + 1}`;
      onRangeSelected({ range, previewText: sheet.rows[r]?.[c] ?? "" });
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
                <th key={c}>{colIndexToLetter(c)}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {sheet.rows.map((row, r) => (
              <tr key={r}>
                <td className="sheet-rownum">{r + 1}</td>
                {row.map((cell, c) => {
                  const isSelected = Boolean(
                    selection && r >= selection.r1 && r <= selection.r2 && c >= selection.c1 && c <= selection.c2
                  );
                  return (
                    <td
                      key={c}
                      className={isSelected ? "sheet-cell selected" : "sheet-cell"}
                      onClick={(e) => handleCellClick(r, c, e.shiftKey)}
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
                  onRangeSelected(null);
                }}
              >
                {s.name}
              </button>
            ))}
          </div>
        )}
        <span className="sheet-footer-meta">
          共 {sheet.totalRows} 行 × {sheet.totalCols} 列{data.truncated ? "（预览前 200 行）" : ""}
        </span>
      </footer>
    </div>
  );
}
