// Compact only ordinary SpreadsheetML value grids. Keep actual rows (with
// styles, cell addresses and shared-string references) for ExcelJS to decode.
// Linked cells, formulas and noncanonical layouts take the full reader.
export type SheetWindow = { rows: number; target?: number } | { cells: number };

export function windowWorksheet(xml: string, view: SheetWindow): string | undefined {
  const start = xml.indexOf("<sheetData>");
  const end = xml.indexOf("</sheetData>");
  if (
    start < 0 ||
    end <= start ||
    end - start < 256 * 1024 ||
    /<!(?:\[CDATA|--)|<(?:mergeCells|hyperlinks|f|extLst|tableParts)\b/.test(xml)
  )
    return;
  const rows: { at: number; number: number }[] = [];
  let widest = 0;
  let widestAt = 0;
  let count = 0;
  let cut = 0;
  let pos = start + "<sheetData>".length;
  const rowStart = /<row r="([1-9]\d*)"[^>]*>/y;
  const cell = /<c r="([A-Z]{1,3})([1-9]\d*)"[^>]*><v>[^<]+<\/v><\/c>/y;
  // Match the entire data section, without relying on dimension/spans hints
  // (often stale after an external edit). Give up on any unknown syntax.
  while (pos < end) {
    rowStart.lastIndex = pos;
    const match = rowStart.exec(xml);
    if (!match) return;
    const number = Number(match[1]);
    if (number > 1_048_576 || number <= (rows.at(-1)?.number ?? 0)) return;
    rows.push({ at: pos, number });
    pos = rowStart.lastIndex;
    let last = 0;
    while (xml.startsWith("<c ", pos)) {
      cell.lastIndex = pos;
      const ref = cell.exec(xml);
      if (!ref || ref[2] !== match[1]) return;
      let column = 0;
      for (let i = 0; i < ref[1].length; i++) column = column * 26 + ref[1].charCodeAt(i) - 64;
      if (column <= last || column > 16_384) return;
      last = column;
      count++;
      pos = cell.lastIndex;
    }
    if (!last || !xml.startsWith("</row>", pos)) return;
    if (last > widest) {
      widest = last;
      widestAt = number;
    }
    pos += "</row>".length;
    if (!cut && "cells" in view && count >= view.cells) cut = pos;
  }
  if (pos !== end) return;
  if ("cells" in view) {
    // Verify ordering through EOF before truncating, even if the first
    // rows already meet the quota. The caller checks the formatted count.
    return cut && cut < end ? xml.slice(0, cut) + xml.slice(end) : undefined;
  }
  if (rows.length <= view.rows) return;
  const total = rows[rows.length - 1].number;
  const target = view.target ?? 1;
  const offset =
    Number.isSafeInteger(target) && target > view.rows
      ? Math.min(total - view.rows, target - Math.ceil(view.rows / 2))
      : 0;
  const parts = [xml.slice(0, rows[0].at)];
  let kept = 0;
  for (const [i, row] of rows.entries()) {
    const r = row.number;
    // Preserve the true bounds, including a widest row outside both windows.
    if (r <= view.rows || r === widestAt || r === total || (r > offset && r <= offset + view.rows)) {
      parts.push(xml.slice(row.at, rows[i + 1]?.at ?? end));
      kept++;
    }
  }
  if (kept === rows.length) return;
  parts.push(xml.slice(end));
  return parts.join("");
}
