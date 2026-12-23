import { readFile, stat } from "node:fs/promises";
import { extname } from "node:path";
import { OfficeWorkbookPackage } from "./OfficeWorkbookPackage.js";
import { WorksheetCells } from "./OfficeWorksheetCells.js";
import { MAX_OFFICE_ARCHIVE_BYTES } from "./SafeOfficeZip.js";
import type { DocxEditOp, XlsxEditOp, PptxEditOp } from "./OfficeInPlaceEditor.js";

const clip = (v: unknown) => {
  const s = String(v ?? "");
  return s.length > 120 ? s.slice(0, 120) + "…" : s;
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

// Preview is advisory. Transformations still run under the existing lock and version check.
export async function officeEditPreview(path: string, ops: (XlsxEditOp | DocxEditOp | PptxEditOp)[]) {
  const lines: string[] = [];
  const excel = extname(path).toLowerCase() === ".xlsx";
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
  for (const op of ops) {
    if (!op || typeof op !== "object") continue;
    const sheet = ("sheet" in op && op.sheet) || book?.sheets[0]?.name || "首个工作表";
    switch (op.op) {
      case "set_cell": {
        let previous = "原值未预览",
          address = op.cell;
        try {
          const part = book?.sheets.find((s) => s.name === sheet);
          if (book && part) {
            let cells = sheets.get(sheet);
            if (!cells) {
              cells = new WorksheetCells(await book.xml(part.path));
              sheets.set(sheet, cells);
            }
            const before = await cells.inspectCell(String(op.cell).trim().toUpperCase(), book);
            previous = scalar(before.value, before.type);
            address = before.cell;
          }
        } catch {
          /* A preview must not block the operation. */
        }
        const formula =
          (typeof op.formula === "string" && op.formula.trim()) ||
          (typeof op.value === "string" &&
          op.value.startsWith("=") &&
          !op.value.startsWith("==") &&
          op.value.length > 1
            ? op.value
            : "");
        lines.push(
          sheet +
            "!" +
            address +
            "　" +
            previous +
            " → " +
            (formula ? scalar(formula, "formula") : scalar(op.value))
        );
        break;
      }
      case "insert_rows":
        lines.push(
          sheet +
            " · 第 " +
            (op.beforeRow ?? op.startRow) +
            " 行前插入 " +
            (op.rows?.length || op.count || 1) +
            (op.rows?.length ? " 行" : " 个空白行")
        );
        break;
      case "append_rows":
        lines.push(sheet + " · 追加 " + (op.rows?.length ?? 0) + " 行 " + clip(JSON.stringify(op.rows?.[0])));
        break;
      case "delete_rows":
        lines.push(sheet + " · 从第 " + op.startRow + " 行删除 " + (op.count ?? 1) + " 行");
        break;
      case "add_sheet":
        lines.push("新建工作表 " + clip(op.name ?? op.sheet));
        break;
      case "rename_sheet":
        lines.push("工作表 " + (op.from ?? sheet) + " → " + clip(op.newName ?? op.to));
        break;
      case "replace_text": {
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
        lines.push(
          scope +
            (op.replaceAll === false ? " · 首处" : " · 全部") +
            "　" +
            JSON.stringify(clip(op.find)) +
            " → " +
            JSON.stringify(clip(op.replace)) +
            (Array.from(String(op.find)).length !== Array.from(String(op.replace)).length
              ? "（跨样式时新增文字沿用替换处样式）"
              : "")
        );
        break;
      }
      case "append_paragraph":
        lines.push("追加段落 " + clip(op.text));
        break;
      case "update_slide":
        lines.push("修改第 " + op.slideNumber + " 页 " + clip(op.title ?? op.bullets ?? op.notes));
        break;
      case "add_slide":
        lines.push("新增幻灯片 " + clip(op.title));
        break;
      case "delete_slide":
        lines.push("删除第 " + op.slideNumber + " 页");
        break;
    }
  }
  return lines.join("\n");
}
