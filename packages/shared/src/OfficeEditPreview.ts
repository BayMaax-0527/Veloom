import { readFile, stat } from "node:fs/promises";
import { extname } from "node:path";
import type { DocxEditOp, PptxEditOp, XlsxEditOp } from "./OfficeInPlaceEditor.js";
import { OfficeWorkbookPackage } from "./OfficeWorkbookPackage.js";
import { WorksheetCells } from "./OfficeWorksheetCells.js";
import { safeSliceUtf16 } from "./OfficeXmlHelpers.js";
import { MAX_OFFICE_ARCHIVE_BYTES } from "./SafeOfficeZip.js";

const clip = (v: unknown) => {
  const s = String(v ?? "");
  return s.length > 120 ? safeSliceUtf16(s, 0, 120) + "…" : s;
};
function scalar(value: unknown, type?: string) {
  if (type === "formula") return "公式 " + clip(value);
  if (value == null) return "空白";
  return typeof value === "string"
    ? "文本 " + JSON.stringify(clip(value))
    : typeof value === "boolean"
      ? "布尔值 " + value
      : "数值 " + value;
}

// Empty append batches have no write to authorize. Inserting blank rows by
// count is a real edit, and a mixed batch still goes to the workbook editor.
export function emptyAppendResult(ops: { op?: unknown; rows?: unknown }[]) {
  if (!ops.length || !ops.every((o) => o?.op === "append_rows" && (!Array.isArray(o.rows) || !o.rows.length)))
    return;
  return {
    ok: false,
    changed: false,
    requestedOps: ops.length,
    appliedOps: 0,
    skippedOps: ops.map((_, index) => index + 1),
    changedSheets: [],
    summary: "工作簿未变更，追加列表中没有数据行",
  };
}

const MAX_PREVIEW_OPS = 40;
const MAX_PREVIEW_CHARS = 12_000;

// Preview is advisory. Transformations still run under the existing lock and version check.
export async function officeEditPreview(path: string, ops: (XlsxEditOp | DocxEditOp | PptxEditOp)[]) {
  const lines: string[] = [];
  const excel = [".xlsx", ".xlsm"].includes(extname(path).toLowerCase());
  let book: OfficeWorkbookPackage | undefined;
  if (excel && ops.some((o) => o?.op === "set_cell")) {
    try {
      if ((await stat(path)).size <= MAX_OFFICE_ARCHIVE_BYTES)
        book = await OfficeWorkbookPackage.load(await readFile(path));
    } catch {
      /* Keep the location and proposed value even if the source cannot be previewed. */
    }
  }
  const sheets = new Map<string, WorksheetCells>();
  const sheetOrigin = new Map<string, string>();
  const shiftedSheets = new Set<string>();
  const deletedSheets = new Set<string>();
  const stagedCells = new Map<string, string>();
  let totalChars = 0;
  let processed = 0;

  for (const op of ops) {
    if (!op || typeof op !== "object") continue;
    if (processed >= MAX_PREVIEW_OPS || totalChars >= MAX_PREVIEW_CHARS) {
      const remaining = ops.length - processed;
      if (remaining > 0) lines.push(`… 另有 ${remaining} 项操作`);
      break;
    }
    processed += 1;
    const defaultSheet = book?.sheets.find((s) => !deletedSheets.has(s.name))?.name || "首个工作表";
    const rawSheet = ("sheet" in op && op.sheet) || defaultSheet;
    const originalSheetName = sheetOrigin.get(rawSheet) ?? rawSheet;
    let line = "";
    switch (op.op) {
      case "set_cell": {
        let previous = "原值未预览",
          address = String(op.cell ?? "")
            .trim()
            .toUpperCase();
        const stageKey = `${rawSheet}!${address}`;
        if (stagedCells.has(stageKey)) {
          previous = stagedCells.get(stageKey)!;
        } else if (shiftedSheets.has(rawSheet)) {
          previous = "受前序行列变更影响，原值未预览";
        } else {
          try {
            const part = book?.sheets.find((s) => s.name === originalSheetName);
            if (book && part) {
              let cells = sheets.get(originalSheetName);
              if (!cells) {
                cells = new WorksheetCells(await book.xml(part.path));
                sheets.set(originalSheetName, cells);
              }
              const before = await cells.inspectCell(address, book);
              previous = scalar(before.value, before.type);
              address = before.cell;
            }
          } catch {
            /* A preview must not block the operation. */
          }
        }
        const formula =
          (typeof op.formula === "string" && op.formula.trim()) ||
          (typeof op.value === "string" &&
          op.value.startsWith("=") &&
          !op.value.startsWith("==") &&
          op.value.slice(1).trim().length > 0
            ? op.value
            : "");
        const proposed = formula ? scalar(formula, "formula") : scalar(op.value);
        stagedCells.set(`${rawSheet}!${address}`, proposed);
        line = `${rawSheet}!${address}　${previous} → ${proposed}`;
        break;
      }
      case "insert_rows": {
        const count = Array.isArray(op.rows) ? op.rows.length : Number(op.count ?? 1);
        shiftedSheets.add(rawSheet);
        for (const key of Array.from(stagedCells.keys())) {
          if (key.startsWith(`${rawSheet}!`)) stagedCells.delete(key);
        }
        line =
          rawSheet +
          " · 第 " +
          (op.beforeRow ?? op.startRow) +
          " 行前插入 " +
          count +
          (Array.isArray(op.rows) && op.rows.length ? " 行" : " 个空白行");
        break;
      }
      case "append_rows":
        line = rawSheet + " · 追加 " + (op.rows?.length ?? 0) + " 行 " + clip(JSON.stringify(op.rows?.[0]));
        break;
      case "delete_rows":
        shiftedSheets.add(rawSheet);
        for (const key of Array.from(stagedCells.keys())) {
          if (key.startsWith(`${rawSheet}!`)) stagedCells.delete(key);
        }
        line = rawSheet + " · 从第 " + op.startRow + " 行删除 " + (op.count ?? 1) + " 行";
        break;
      case "delete_sheet": {
        const targetSheet = String(op.sheet ?? op.name ?? "");
        if (targetSheet) {
          deletedSheets.add(sheetOrigin.get(targetSheet) ?? targetSheet);
          shiftedSheets.delete(targetSheet);
          for (const key of Array.from(stagedCells.keys())) {
            if (key.startsWith(`${targetSheet}!`)) stagedCells.delete(key);
          }
        }
        line = "删除工作表 " + clip(op.sheet ?? op.name);
        break;
      }
      case "insert_cols":
        shiftedSheets.add(rawSheet);
        for (const key of Array.from(stagedCells.keys())) {
          if (key.startsWith(`${rawSheet}!`)) stagedCells.delete(key);
        }
        line = rawSheet + " · 第 " + op.beforeCol + " 列前插入 " + (op.count ?? 1) + " 列";
        break;
      case "delete_cols":
        shiftedSheets.add(rawSheet);
        for (const key of Array.from(stagedCells.keys())) {
          if (key.startsWith(`${rawSheet}!`)) stagedCells.delete(key);
        }
        line = rawSheet + " · 从第 " + op.startCol + " 列删除 " + (op.count ?? 1) + " 列";
        break;
      case "add_sheet":
        line = "新建工作表 " + clip(op.sheet ?? op.name);
        break;
      case "rename_sheet": {
        const fromName = op.sheet ?? op.from ?? rawSheet;
        const toName = String(op.newName ?? op.to ?? "");
        if (toName) {
          sheetOrigin.set(toName, sheetOrigin.get(fromName) ?? fromName);
          if (shiftedSheets.has(fromName)) shiftedSheets.add(toName);
        }
        line = "工作表 " + fromName + " → " + clip(toName);
        break;
      }
      case "replace_text": {
        const findStr = String(op.find ?? "");
        const replaceStr = String(op.replace ?? "");
        const scope =
          extname(path).toLowerCase() === ".pptx"
            ? ("slideNumbers" in op && Array.isArray(op.slideNumbers) && op.slideNumbers.length
                ? "第 " + op.slideNumbers.join("、") + " 页"
                : "slideNumber" in op && op.slideNumber
                  ? "第 " + op.slideNumber + " 页"
                  : "所有幻灯片") + ("includeNotes" in op && op.includeNotes === false ? "" : "（含备注）")
            : "includeHeadersFooters" in op && op.includeHeadersFooters === false
              ? "正文"
              : "正文及页眉页脚";
        line =
          scope +
          (op.replaceAll === false ? " · 首处" : " · 全部") +
          "　" +
          JSON.stringify(clip(findStr)) +
          " → " +
          JSON.stringify(clip(replaceStr)) +
          (Array.from(findStr).length !== Array.from(replaceStr).length
            ? "（跨样式时新增文字沿用替换处样式）"
            : "");
        break;
      }
      case "append_paragraph":
        line = "追加段落 " + clip(op.text);
        break;
      case "replace_block_text": {
        const occ = op.occurrence ? `（第 ${op.occurrence + 1} 处）` : "";
        const lvl =
          op.headingLevel === undefined
            ? ""
            : op.headingLevel === 0
              ? "（转为正文）"
              : `（转为 H${op.headingLevel}）`;
        line = `替换段落${occ}　${JSON.stringify(clip(op.matchText))} → ${JSON.stringify(clip(op.newText))}${lvl}`;
        break;
      }
      case "insert_paragraph_after": {
        const anchor = op.atStart
          ? "文首"
          : typeof op.afterTableIndex === "number"
            ? `表格 #${op.afterTableIndex + 1} 后`
            : `「${clip(op.afterMatchText)}」后${op.occurrence ? `（第 ${op.occurrence + 1} 处）` : ""}`;
        const heading = op.headingLevel ? `[H${op.headingLevel}] ` : "";
        line = `插入段落（${anchor}） ${heading}${clip(op.text)}`;
        break;
      }
      case "delete_paragraph": {
        const occ = op.occurrence ? `（第 ${op.occurrence + 1} 处）` : "";
        line = `删除段落${occ}　${JSON.stringify(clip(op.matchText))}`;
        break;
      }
      case "update_table_cell":
        line =
          "slideNumber" in op
            ? `修改第 ${op.slideNumber} 页表格 #${Number(op.tableIndex) + 1}（第 ${Number(op.rowIndex) + 1} 行第 ${Number(op.colIndex) + 1} 列） → ${JSON.stringify(clip(op.text))}`
            : `修改表格 #${Number(op.tableIndex) + 1}（第 ${Number(op.rowIndex) + 1} 行第 ${Number(op.colIndex) + 1} 列） → ${JSON.stringify(clip(op.text))}`;
        break;
      case "insert_table_row": {
        const pos =
          typeof op.beforeRowIndex === "number"
            ? `第 ${op.beforeRowIndex + 1} 行前`
            : typeof op.afterRowIndex === "number"
              ? `第 ${op.afterRowIndex + 1} 行后`
              : "末尾";
        line = `表格 #${Number(op.tableIndex) + 1} 插入行（${pos}）`;
        break;
      }
      case "delete_table_row":
        line = `删除表格 #${Number(op.tableIndex) + 1} 第 ${Number(op.rowIndex) + 1} 行`;
        break;
      case "move_paragraph":
        line = `${op.direction === "up" ? "上移" : "下移"}段落　${JSON.stringify(clip(op.matchText))}`;
        break;
      case "replace_image":
        line = `替换第 ${op.slideNumber} 页图片 #${Number(op.imageIndex) + 1}（${op.mimeType}）`;
        break;
      case "update_slide": {
        const parts: string[] = [];
        if (op.title != null) parts.push("标题 " + clip(op.title));
        if (op.bullets != null)
          parts.push("要点 " + clip(Array.isArray(op.bullets) ? op.bullets.join("；") : op.bullets));
        if (op.notes != null) parts.push("备注 " + clip(op.notes));
        line = "修改第 " + op.slideNumber + " 页 " + (parts.join(" / ") || "内容");
        break;
      }
      case "add_slide": {
        const parts: string[] = [];
        if (op.title != null) parts.push(clip(op.title));
        if (op.bullets != null)
          parts.push("要点 " + clip(Array.isArray(op.bullets) ? op.bullets.join("；") : op.bullets));
        if (op.notes != null) parts.push("备注 " + clip(op.notes));
        line = "新增幻灯片 " + parts.join(" / ");
        break;
      }
      case "delete_slide":
        line = "删除第 " + op.slideNumber + " 页";
        break;
      case "update_shape_text": {
        const occ = op.occurrence ? `（第 ${op.occurrence + 1} 处）` : "";
        line = `修改第 ${op.slideNumber} 页文本框${occ}　${JSON.stringify(clip(op.matchText))} → ${JSON.stringify(clip(op.newText))}`;
        break;
      }
      case "update_notes":
        line = `修改第 ${op.slideNumber} 页演讲备注　${clip(op.notes) || "（清空备注）"}`;
        break;
      case "move_slide":
        line = `移动幻灯片　第 ${op.fromSlide} 页 → 第 ${op.toSlide} 页`;
        break;
      case "duplicate_slide":
        line = `复制第 ${op.slideNumber} 页幻灯片`;
        break;
    }
    if (line) {
      lines.push(line);
      totalChars += line.length + 1;
    }
  }
  return lines.join("\n");
}
