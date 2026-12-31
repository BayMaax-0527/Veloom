import { readFile, realpath, stat } from "node:fs/promises";
import { extname } from "node:path";
import { withPathWriteLock } from "./DirectoryWriteLock.js";
import {
  appendDocxParagraphXml,
  buildDocxParagraphXml,
  deleteDocxParagraph,
  insertDocxParagraphAfter,
  replaceDocxBlockText,
  updateDocxTableCell,
} from "./DocxBlockOps.js";
import { deleteDocxTableRow, insertDocxTableRow, moveDocxParagraph } from "./DocxTableAndMoveOps.js";
import { clearDependentCaches } from "./OfficeFormulaCaches.js";
import { deleteCols, insertCols } from "./OfficeWorksheetColOps.js";

export {
  type DelimitedInPlaceEditResult,
  editDelimitedBuffer,
  editDelimitedInPlace,
  serializeDelimitedRows,
} from "./DelimitedInPlaceEditor.js";

import type { DocxEditOp, XlsxCellScalar, XlsxEditOp } from "./OfficeEditTypes.js";
import { elements, OfficeWorkbookPackage, type SheetPart } from "./OfficeWorkbookPackage.js";
import { WorkbookStyles, WorksheetCells } from "./OfficeWorksheetCells.js";
import { deleteRows, insertRows, updateStructuralFormulas } from "./OfficeWorksheetStructure.js";
import {
  decodeXmlEntities,
  encodeXmlText,
  type OfficeWrite,
  replaceRunText,
  writeBufferAtomically,
} from "./OfficeXmlHelpers.js";
import {
  loadBoundedOfficeZip,
  MAX_OFFICE_ARCHIVE_BYTES,
  readBoundedZipText,
  type ZipByteTracker,
} from "./SafeOfficeZip.js";

export {
  editPptxBuffer,
  editPptxInPlace,
  type PptxEditOp,
  type PptxInPlaceEditResult,
  replaceTextInDrawingXml,
} from "./PptxInPlaceEditor.js";
export type { DocxEditOp, XlsxCellScalar, XlsxEditOp };

export interface XlsxInPlaceEditResult {
  written?: OfficeWrite;
  ok: boolean;
  path: string;
  appliedOps: number;
  requestedOps: number;
  skippedOps: number[];
  changedSheets: string[];
  invalidatedCaches?: number;
  cells?: { sheet: string; cell: string; value: XlsxCellScalar; type: string }[];
  summary: string;
}

export type ExcelSheetNameValidationErrorCode =
  "empty" | "too_long" | "invalid_chars" | "leading_or_trailing_quote" | "reserved_history" | "duplicate";

export type ExcelSheetNameValidationResult =
  { ok: true; name: string } | { ok: false; code: ExcelSheetNameValidationErrorCode; error: string };

const EXCEL_INVALID_SHEET_NAME_CHARS_RE = /[\\/?*[\]:\u0000-\u001f\u007f]/;

/**
 * Validates an Excel worksheet name against OOXML / Microsoft Excel rules without
 * silently mutating invalid characters (preventing op-batch name mismatch crashes).
 */
export function validateExcelSheetName(
  raw: string,
  existingNames: readonly string[] = [],
  currentName?: string
): ExcelSheetNameValidationResult {
  const name = String(raw ?? "").trim();
  if (!name) {
    return { ok: false, code: "empty", error: "工作表名称不能为空" };
  }
  if (name.length > 31) {
    return { ok: false, code: "too_long", error: `工作表名称不能超过 31 个字符：${name}` };
  }
  if (EXCEL_INVALID_SHEET_NAME_CHARS_RE.test(name)) {
    return {
      ok: false,
      code: "invalid_chars",
      error: `工作表名称「${name}」包含 Excel 禁止字符（\\ / ? * [ ] : 或控制字符）`,
    };
  }
  if (/^'|'$/.test(name)) {
    return {
      ok: false,
      code: "leading_or_trailing_quote",
      error: `工作表名称「${name}」不能以单引号开头或结尾`,
    };
  }
  if (name.toLowerCase() === "history") {
    return { ok: false, code: "reserved_history", error: `工作表名称不能使用保留名：${name}` };
  }
  const lowered = name.toLowerCase();
  const currentLowered = currentName?.toLowerCase();
  if (
    existingNames.some((existing) => {
      const candidate = existing.toLowerCase();
      if (currentLowered !== undefined && existing === currentName) return false;
      return candidate === lowered;
    })
  ) {
    return { ok: false, code: "duplicate", error: `工作表「${name}」已存在` };
  }
  return { ok: true, name };
}

/**
 * Edits existing worksheet parts while preserving the workbook package and its relationships.
 */
export async function editXlsxInPlace(
  filePath: string,
  ops: XlsxEditOp[],
  recheck?: () => Promise<void>
): Promise<XlsxInPlaceEditResult> {
  if (![".xlsx", ".xlsm"].includes(extname(filePath).toLowerCase())) {
    throw new Error("原地修改仅支持 .xlsx 或 .xlsm 工作簿格式");
  }
  if (!Array.isArray(ops) || ops.length === 0) {
    throw new Error("请至少提供一项 Excel 修改操作 (ops)");
  }

  const resolved = await realpath(filePath);
  return withPathWriteLock(resolved, () => editXlsxLocked(resolved, ops, recheck));
}

async function editXlsxLocked(
  filePath: string,
  ops: XlsxEditOp[],
  recheck?: () => Promise<void>
): Promise<XlsxInPlaceEditResult> {
  await recheck?.();
  const info = await stat(filePath);
  if (info.size > MAX_OFFICE_ARCHIVE_BYTES) {
    throw new Error(
      `Excel 文件体积过大（${Math.round(info.size / (1024 * 1024))} MB），超出 32 MB 原地编辑安全上限`
    );
  }
  const { buffer, ...result } = await editXlsxBuffer(await readFile(filePath), ops);
  if (result.appliedOps) result.written = await writeBufferAtomically(filePath, buffer, recheck);
  return { path: filePath, ...result };
}

/** Shares the exact Office transformation between an in-memory preview and a file edit. */
export async function editXlsxBuffer(
  rawBuf: Buffer,
  ops: XlsxEditOp[]
): Promise<Omit<XlsxInPlaceEditResult, "path"> & { buffer: Buffer }> {
  const workbook = await OfficeWorkbookPackage.load(rawBuf);
  const catalog = await workbook.xml(workbook.path);
  const originalCells = new Map<Element, Awaited<ReturnType<WorksheetCells["inspectCell"]>>>();
  const styles = new WorkbookStyles(workbook);
  const sheets = new Map<SheetPart, WorksheetCells>();
  const cellsOf = async (sheet: SheetPart) => {
    let cells = sheets.get(sheet);
    if (!cells) {
      cells = new WorksheetCells(await workbook.xml(sheet.path), workbook.changedCells);
      sheets.set(sheet, cells);
    }
    return cells;
  };
  const changedSheets = new Set<string>();
  const updates: NonNullable<XlsxInPlaceEditResult["cells"]> = [];
  const sampleRows = async (
    cells: WorksheetCells,
    sheet: string,
    rows: XlsxCellScalar[][],
    start: number
  ) => {
    for (const entry of await cells.sampleRows(rows, start, workbook)) updates.push({ sheet, ...entry });
  };
  const summaryParts: string[] = [];
  const skippedOps: number[] = [];

  const validateName = (rawName: string, current?: Element): string => {
    const existingNames = elements(catalog, "sheet")
      .filter((s) => s !== current)
      .map((s) => s.getAttribute("name") ?? "")
      .filter(Boolean);
    const checked = validateExcelSheetName(rawName, existingNames);
    if (!checked.ok) {
      throw new Error(checked.error);
    }
    return checked.name;
  };

  for (const [index, op] of ops.entries()) {
    if (!op || typeof op !== "object") {
      skippedOps.push(index + 1);
      continue;
    }
    if (op.op === "add_sheet") {
      const rawSheetName = op.sheet ?? op.name ?? "";
      const name = validateName(String(rawSheetName));
      const sheet = await workbook.addSheet(name);
      const cells = await cellsOf(sheet);
      if (op.headers?.length) {
        const row = cells.row(1);
        const bold = await styles.bold();
        row.setAttribute("s", bold);
        row.setAttribute("customFormat", "1");
        op.headers.forEach((title, i) => {
          cells.setHeader(row, i + 1, title, bold);
        });
      }
      await cells.addRows(op.rows ?? [], styles, false);
      if (op.rows) await sampleRows(cells, name, op.rows, cells.lastRow - op.rows.length + 1);
      cells.updateDimension();
      changedSheets.add(name);
      summaryParts.push(`新建工作表「${name}」`);
      continue;
    }

    const requestedSheetName =
      op.op === "rename_sheet"
        ? (op.sheet ?? op.from ?? workbook.sheets[0]?.name ?? "")
        : op.op === "delete_sheet"
          ? (op.sheet ?? op.name ?? workbook.sheets[0]?.name ?? "")
          : (op.sheet ?? workbook.sheets[0]?.name ?? "");
    const sheet = workbook.sheets.find((s) => s.name === requestedSheetName);
    if (!sheet)
      throw new Error(
        `未找到工作表「${requestedSheetName}」（当前工作表：${workbook.sheets.map((s) => s.name).join("、") || "无"}）`
      );
    if (op.op === "set_cell" || op.op === "append_rows") {
      const cells = await cellsOf(sheet);
      if (op.op === "set_cell") {
        const addr = String(op.cell ?? "")
          .trim()
          .toUpperCase();
        const before = await cells.inspectCell(addr, workbook);
        const target = cells.setCell(addr, op.value, op.formula);
        const after = await cells.inspectCell(addr, workbook);
        if (!originalCells.has(target)) originalCells.set(target, before);
        const original = originalCells.get(target)!;
        if (original.value !== after.value || original.type !== after.type) workbook.changedCells.add(target);
        else workbook.changedCells.delete(target);
        updates.push({ sheet: sheet.name, ...after });
        summaryParts.push(`${sheet.name}!${addr}`);
      } else {
        if (!Array.isArray(op.rows) || !op.rows.length) {
          skippedOps.push(index + 1);
          continue;
        }
        await cells.addRows(op.rows, styles, true);
        await sampleRows(cells, sheet.name, op.rows, cells.lastRow - op.rows.length + 1);
        summaryParts.push(`${sheet.name} 追加 ${op.rows.length} 行`);
      }
      cells.updateDimension();
      workbook.changed(sheet.path);
    } else if (op.op === "insert_rows") {
      const beforeRow = Math.floor(Number(op.beforeRow ?? op.startRow));
      if (!Number.isSafeInteger(beforeRow) || beforeRow < 1) {
        throw new Error("insert_rows 需要有效的 1-based beforeRow");
      }
      if (Array.isArray(op.rows) && op.rows.length === 0) {
        skippedOps.push(index + 1);
        continue;
      }
      const count = Array.isArray(op.rows) ? op.rows.length : Number(op.count ?? 1);
      if (!Number.isSafeInteger(count) || count < 1 || beforeRow + count - 1 > 1048576)
        throw new Error("插入行数超出 Excel 工作表范围");
      await updateStructuralFormulas(workbook, sheet, { insertBeforeRow: beforeRow, count });
      await insertRows(workbook, sheet, { insertBeforeRow: beforeRow, count });
      sheets.delete(sheet);
      const cells = await cellsOf(sheet);
      if (op.rows?.length) {
        await cells.writeRowsAt(beforeRow, op.rows, styles);
        await sampleRows(cells, sheet.name, op.rows, beforeRow);
      } else cells.row(beforeRow + count - 1);
      cells.updateDimension();
      workbook.changed(sheet.path);
      summaryParts.push(`${sheet.name} 在第 ${beforeRow} 行前插入 ${count} 行`);
    } else if (op.op === "rename_sheet") {
      const rawNewName = op.newName ?? op.to ?? "";
      const name = validateName(String(rawNewName), sheet.entry);
      if (name === sheet.name) {
        skippedOps.push(index + 1);
        continue;
      }
      summaryParts.push(`重命名「${sheet.name}」→「${name}」`);
      await updateStructuralFormulas(workbook, sheet, { newName: name });
      await workbook.renameSheet(sheet, name);
    } else if (op.op === "delete_rows") {
      const startRow = Math.floor(Number(op.startRow));
      const count = Math.floor(Number(op.count ?? 1));
      if (!Number.isSafeInteger(startRow) || startRow < 1)
        throw new Error("delete_rows 需要有效的 1-based startRow");
      if (!Number.isSafeInteger(count) || count < 1) throw new Error("delete_rows 需要有效的行数");
      await updateStructuralFormulas(workbook, sheet, { startRow, count });
      await deleteRows(workbook, sheet, { startRow, count });
      sheets.delete(sheet);
      summaryParts.push(`${sheet.name} 删除第 ${startRow} 行起共 ${count} 行`);
    } else if (op.op === "delete_sheet") {
      await updateStructuralFormulas(workbook, sheet, { deleteSheet: true });
      await workbook.deleteSheet(sheet);
      sheets.delete(sheet);
      summaryParts.push(`删除工作表「${sheet.name}」`);
      changedSheets.add(sheet.name);
      continue;
    } else if (op.op === "insert_cols") {
      const beforeCol = Math.floor(Number(op.beforeCol));
      const count = Math.floor(Number(op.count ?? 1));
      if (!Number.isSafeInteger(beforeCol) || beforeCol < 1 || !Number.isSafeInteger(count) || count < 1) {
        throw new Error("insert_cols 需要有效的 1-based beforeCol 和 count");
      }
      await updateStructuralFormulas(workbook, sheet, { insertBeforeCol: beforeCol, count });
      await insertCols(workbook, sheet, { insertBeforeCol: beforeCol, count });
      sheets.delete(sheet);
      summaryParts.push(`${sheet.name} 在第 ${beforeCol} 列前插入 ${count} 列`);
    } else if (op.op === "delete_cols") {
      const startCol = Math.floor(Number(op.startCol));
      const count = Math.floor(Number(op.count ?? 1));
      if (!Number.isSafeInteger(startCol) || startCol < 1 || !Number.isSafeInteger(count) || count < 1) {
        throw new Error("delete_cols 需要有效的 1-based startCol 和 count");
      }
      await updateStructuralFormulas(workbook, sheet, { startCol, count });
      await deleteCols(workbook, sheet, { startCol, count });
      sheets.delete(sheet);
      summaryParts.push(`${sheet.name} 删除第 ${startCol} 列起共 ${count} 列`);
    } else {
      throw new Error(`不支持的 Excel 修改操作类型：${String((op as { op?: unknown }).op ?? "unknown")}`);
    }
    changedSheets.add(sheet.name);
  }

  if (originalCells.size && !workbook.changedCells.size && ops.every((op) => op?.op === "set_cell")) {
    return {
      ok: true,
      buffer: rawBuf,
      appliedOps: 0,
      requestedOps: ops.length,
      skippedOps,
      changedSheets: [],
      summary: "工作簿内容未变化",
    };
  }
  const appliedOps = summaryParts.length;
  const invalidatedCaches = await clearDependentCaches(workbook);
  if (appliedOps) {
    await workbook.invalidateCalculationChain();
  }

  return {
    ok: appliedOps > 0,
    buffer: appliedOps ? await workbook.buffer() : rawBuf,
    appliedOps,
    requestedOps: ops.length,
    skippedOps,
    changedSheets: Array.from(changedSheets),
    ...(invalidatedCaches ? { invalidatedCaches } : {}),
    ...(updates.length ? { cells: updates } : {}),
    summary:
      (summaryParts.join("；") || "工作簿未变更") +
      (skippedOps.length ? "；未执行第 " + skippedOps.join("、") + " 项" : ""),
  };
}

export interface DocxInPlaceEditResult {
  written?: OfficeWrite;
  ok: true;
  path: string;
  replacements: number;
  appendedParagraphs: number;
  appliedOps?: number;
  warnings: string[];
}

function formatWtElement(openTag: string, nextText: string): string {
  const needsPreserve = /^\s|\s$/.test(nextText) || /\s{2,}/.test(nextText);
  let tag = openTag;
  if (needsPreserve && !/xml:space\s*=/.test(tag)) {
    tag = tag.replace(/>$/, ' xml:space="preserve">');
  }
  return `${tag}${encodeXmlText(nextText)}</w:t>`;
}

/**
 * Replaces target text inside Word OOXML while transparently handling text
 * split across multiple `<w:t>` runs inside the same `<w:p>` paragraph.
 * Preserves original `<w:rPr>` run formatting, styles, tables, and images.
 */
export function replaceTextInWordXml(
  xml: string,
  find: string,
  replace: string,
  replaceAll = true
): { xml: string; count: number } {
  if (!find) return { xml, count: 0 };
  let totalCount = 0;

  function replaceRunGroup(paraXml: string): string {
    if (!replaceAll && totalCount >= 1) return paraXml;

    interface WtNode {
      start: number;
      end: number;
      openTag: string;
      text: string;
      textStart: number;
      textEnd: number;
    }

    const nodes: WtNode[] = [];
    const wtRe = /(<w:t(?:\s[^>]*)?(?<!\/)>)([\s\S]*?)<\/w:t>/g;
    let m: RegExpExecArray | null;
    let cursor = 0;

    while ((m = wtRe.exec(paraXml)) !== null) {
      const decoded = decodeXmlEntities(m[2]);
      nodes.push({
        start: m.index,
        end: m.index + m[0].length,
        openTag: m[1],
        text: decoded,
        textStart: cursor,
        textEnd: cursor + decoded.length,
      });
      cursor += decoded.length;
    }

    if (nodes.length === 0) return paraXml;
    const fullText = nodes.map((n) => n.text).join("");
    if (!fullText.includes(find)) return paraXml;

    // Collect non-overlapping match ranges in paragraph plain text
    const matchRanges: Array<{ start: number; end: number }> = [];
    let searchFrom = 0;
    while (searchFrom <= fullText.length) {
      const idx = fullText.indexOf(find, searchFrom);
      if (idx < 0) break;
      matchRanges.push({ start: idx, end: idx + find.length });
      totalCount += 1;
      searchFrom = idx + find.length;
      if (!replaceAll) break;
    }

    if (matchRanges.length === 0) return paraXml;

    // Apply replacements from right to left so node text offsets remain stable
    const nodeTexts = replaceRunText(nodes, matchRanges, find, replace);

    // Reassemble paragraph XML substituting updated <w:t> elements
    let out = "";
    let lastPos = 0;
    for (let i = 0; i < nodes.length; i += 1) {
      out += paraXml.slice(lastPos, nodes[i].start);
      out +=
        nodeTexts[i] === nodes[i].text
          ? paraXml.slice(nodes[i].start, nodes[i].end)
          : formatWtElement(nodes[i].openTag, nodeTexts[i]);
      lastPos = nodes[i].end;
    }
    out += paraXml.slice(lastPos);
    return out;
  }

  // These runs occupy a position in the visible document even without a w:t child.
  const boundary =
    /(<w:(?:tab|ptab|br|cr|sym|drawing|pict|object|fldChar|instrText|footnoteReference|endnoteReference|noBreakHyphen|softHyphen)\b[^>]*>)/g;
  const processBalancedParagraphs = (source: string): string => {
    const tagRe = /<(\/?)w:p(?:\s[^>]*)?>/g;
    let out = "";
    let cursor = 0;
    while (cursor < source.length) {
      tagRe.lastIndex = cursor;
      const open = tagRe.exec(source);
      if (!open) {
        out += source.slice(cursor);
        break;
      }
      if (open[1] === "/" || open[0].endsWith("/>")) {
        out += source.slice(cursor, tagRe.lastIndex);
        cursor = tagRe.lastIndex;
        continue;
      }
      out += source.slice(cursor, open.index);
      const innerStart = tagRe.lastIndex;
      let depth = 1;
      let endTagStart = -1;
      let endTagEnd = -1;
      while (depth > 0) {
        const next = tagRe.exec(source);
        if (!next) break;
        if (next[0].endsWith("/>")) continue;
        if (next[1] === "/") {
          depth -= 1;
          if (depth === 0) {
            endTagStart = next.index;
            endTagEnd = tagRe.lastIndex;
          }
        } else {
          depth += 1;
        }
      }
      if (endTagEnd < 0) {
        out += source.slice(open.index);
        break;
      }
      const openTag = open[0];
      const innerXml = source.slice(innerStart, endTagStart);
      const closeTag = source.slice(endTagStart, endTagEnd);
      // Protect nested <w:txbxContent>...</w:txbxContent> blocks (recursing inside them independently)
      // so outer paragraph runs after a drawing/textbox are never truncated or merged across textboxes.
      const placeholders: string[] = [];
      const masked = innerXml.replace(/<w:txbxContent\b[^>]*>[\s\S]*?<\/w:txbxContent>/g, (box) => {
        const idx = placeholders.length;
        placeholders.push(processBalancedParagraphs(box));
        return `<w:drawing data-veloom-txbx="${idx}"/>`;
      });
      let replaced = masked
        .split(boundary)
        .map((part, i) => (i % 2 ? part : replaceRunGroup(part)))
        .join("");
      if (placeholders.length > 0) {
        replaced = replaced.replace(
          /<w:drawing data-veloom-txbx="(\d+)"\/>/g,
          (_m, i) => placeholders[Number(i)] ?? ""
        );
      }
      out += `${openTag}${replaced}${closeTag}`;
      cursor = endTagEnd;
    }
    return out;
  };
  const nextXml = processBalancedParagraphs(xml);
  return { xml: nextXml, count: totalCount };
}

/**
 * Edits an existing `.docx` document in place while preserving original
 * styles, templates, headers/footers, embedded images, and tables.
 */
export async function editDocxInPlace(
  filePath: string,
  ops: DocxEditOp[],
  recheck?: () => Promise<void>
): Promise<DocxInPlaceEditResult> {
  if (extname(filePath).toLowerCase() !== ".docx") {
    throw new Error("原地修改仅支持 .docx Word 文档格式（旧版 .doc 请先转为 .docx）");
  }
  if (!Array.isArray(ops) || ops.length === 0) {
    throw new Error("请至少提供一项 Word 修改操作 (ops)");
  }

  const resolved = await realpath(filePath);
  return withPathWriteLock(resolved, () => editDocxLocked(resolved, ops, recheck));
}

async function editDocxLocked(
  filePath: string,
  ops: DocxEditOp[],
  recheck?: () => Promise<void>
): Promise<DocxInPlaceEditResult> {
  await recheck?.();
  const info = await stat(filePath);
  if (info.size > MAX_OFFICE_ARCHIVE_BYTES) {
    throw new Error(
      `Word 文档体积过大（${Math.round(info.size / (1024 * 1024))} MB），超出 32 MB 原地编辑安全上限`
    );
  }
  const { buffer, ...result } = await editDocxBuffer(await readFile(filePath), ops);
  if (result.replacements > 0 || result.appendedParagraphs > 0 || (result.appliedOps ?? 0) > 0) {
    result.written = await writeBufferAtomically(filePath, buffer, recheck);
  }
  return { path: filePath, ...result };
}

/** Shares the exact Office transformation between an in-memory preview and a file edit. */
export async function editDocxBuffer(
  rawBuf: Buffer,
  ops: DocxEditOp[]
): Promise<Omit<DocxInPlaceEditResult, "path"> & { buffer: Buffer }> {
  const zip = await loadBoundedOfficeZip(rawBuf);
  const docEntry = zip.file("word/document.xml");
  if (!docEntry) {
    throw new Error("无法识别的 .docx 文件结构（缺少 word/document.xml）");
  }

  const tracker: ZipByteTracker = { totalUncompressedBytes: 0 };
  const xmlCache = new Map<string, string>();
  xmlCache.set("word/document.xml", await readBoundedZipText(docEntry, tracker));

  const headerFooterPaths = Object.keys(zip.files).filter((p) => /^word\/(header|footer)\d*\.xml$/i.test(p));
  for (const hfPath of headerFooterPaths) {
    const f = zip.file(hfPath);
    if (f) xmlCache.set(hfPath, await readBoundedZipText(f, tracker));
  }

  let replacements = 0;
  let appendedParagraphs = 0;
  let appliedOps = 0;
  const warnings: string[] = [];

  for (const op of ops) {
    if (!op || typeof op !== "object") continue;

    if (op.op === "replace_text") {
      const find = String(op.find ?? "");
      const replace = String(op.replace ?? "");
      if (!find) continue;
      const replaceAll = op.replaceAll !== false;
      const targets =
        op.includeHeadersFooters === false
          ? ["word/document.xml"]
          : ["word/document.xml", ...headerFooterPaths];

      let opCount = 0;
      for (const xmlPath of targets) {
        const xml = xmlCache.get(xmlPath);
        if (!xml) continue;
        const res = replaceTextInWordXml(xml, find, replace, replaceAll);
        if (res.count > 0) {
          xmlCache.set(xmlPath, res.xml);
          opCount += res.count;
          if (!replaceAll) break;
        }
      }
      replacements += opCount;
      if (opCount > 0) appliedOps += 1;
      else warnings.push(`未找到待替换文本：「${find.slice(0, 48)}」`);
      continue;
    }

    if (op.op === "append_paragraph") {
      const text = String(op.text ?? "");
      if (!text.trim()) continue;
      const docXml = xmlCache.get("word/document.xml")!;
      const resolvedHeading = (() => {
        if (op.headingLevel === 1 || op.headingLevel === 2 || op.headingLevel === 3) return op.headingLevel;
        const rawH = op.heading;
        if (rawH === 1 || rawH === 2 || rawH === 3) return rawH;
        if (typeof rawH === "string") {
          const m = /^(?:h|heading\s*)([123])$/i.exec(rawH.trim());
          if (m) return Number(m[1]) as 1 | 2 | 3;
        }
        return undefined;
      })();
      const paraXml = buildDocxParagraphXml(text, resolvedHeading);
      xmlCache.set("word/document.xml", appendDocxParagraphXml(docXml, paraXml));
      appendedParagraphs += 1;
      appliedOps += 1;
      continue;
    }

    if (op.op === "replace_block_text") {
      const docXml = xmlCache.get("word/document.xml")!;
      const res = replaceDocxBlockText(
        docXml,
        String(op.matchText ?? ""),
        String(op.newText ?? ""),
        op.occurrence ?? 0,
        op.headingLevel
      );
      if (res.changed) {
        xmlCache.set("word/document.xml", res.xml);
        replacements += 1;
        appliedOps += 1;
      } else {
        warnings.push(res.warning ?? `未找到待更新段落：「${String(op.matchText ?? "").slice(0, 48)}」`);
      }
      continue;
    }

    if (op.op === "insert_paragraph_after") {
      const text = String(op.text ?? "");
      const docXml = xmlCache.get("word/document.xml")!;
      const res = insertDocxParagraphAfter(docXml, text, {
        afterMatchText: op.afterMatchText,
        occurrence: op.occurrence,
        afterTableIndex: op.afterTableIndex,
        atStart: op.atStart,
        headingLevel: op.headingLevel,
      });
      if (res.inserted) {
        xmlCache.set("word/document.xml", res.xml);
        appendedParagraphs += 1;
        appliedOps += 1;
        if (!res.matchedAnchor && (op.afterMatchText || op.afterTableIndex !== undefined)) {
          warnings.push(`未精确匹配插入锚点，已追加到文档末尾`);
        }
      }
      continue;
    }

    if (op.op === "delete_paragraph") {
      const docXml = xmlCache.get("word/document.xml")!;
      const res = deleteDocxParagraph(docXml, String(op.matchText ?? ""), op.occurrence ?? 0);
      if (res.deleted) {
        xmlCache.set("word/document.xml", res.xml);
        appliedOps += 1;
      } else {
        warnings.push(`未找到待删除段落：「${String(op.matchText ?? "").slice(0, 48)}」`);
      }
      continue;
    }

    if (op.op === "update_table_cell") {
      const docXml = xmlCache.get("word/document.xml")!;
      const res = updateDocxTableCell(
        docXml,
        Math.max(0, Math.floor(Number(op.tableIndex))),
        Math.max(0, Math.floor(Number(op.rowIndex))),
        Math.max(0, Math.floor(Number(op.colIndex))),
        String(op.text ?? "")
      );
      if (res.changed) {
        xmlCache.set("word/document.xml", res.xml);
        replacements += 1;
        appliedOps += 1;
      } else {
        warnings.push(
          res.warning ??
            `未定位到目标单元格：表格 #${op.tableIndex + 1} (${op.rowIndex + 1}, ${op.colIndex + 1})`
        );
      }
      continue;
    }

    if (op.op === "insert_table_row") {
      const docXml = xmlCache.get("word/document.xml")!;
      const res = insertDocxTableRow(docXml, Math.max(0, Math.floor(Number(op.tableIndex))), {
        afterRowIndex: op.afterRowIndex,
        beforeRowIndex: op.beforeRowIndex,
        cells: Array.isArray(op.cells) ? op.cells.map(String) : undefined,
      });
      if (res.changed) {
        xmlCache.set("word/document.xml", res.xml);
        appliedOps += 1;
      } else {
        warnings.push(res.warning ?? `无法在表格 #${op.tableIndex + 1} 中插入行`);
      }
      continue;
    }

    if (op.op === "delete_table_row") {
      const docXml = xmlCache.get("word/document.xml")!;
      const res = deleteDocxTableRow(
        docXml,
        Math.max(0, Math.floor(Number(op.tableIndex))),
        Math.max(0, Math.floor(Number(op.rowIndex)))
      );
      if (res.changed) {
        xmlCache.set("word/document.xml", res.xml);
        appliedOps += 1;
      } else {
        warnings.push(res.warning ?? `无法删除表格 #${op.tableIndex + 1} 第 ${op.rowIndex + 1} 行`);
      }
      continue;
    }

    if (op.op === "move_paragraph") {
      const docXml = xmlCache.get("word/document.xml")!;
      const dir = op.direction === "up" ? "up" : "down";
      const res = moveDocxParagraph(docXml, String(op.matchText ?? ""), dir, op.occurrence ?? 0);
      if (res.changed) {
        xmlCache.set("word/document.xml", res.xml);
        appliedOps += 1;
      } else {
        warnings.push(res.warning ?? `未能移动段落：「${String(op.matchText ?? "").slice(0, 48)}」`);
      }
      continue;
    }

    throw new Error(`不支持的 Word 修改操作类型：${String((op as { op?: unknown }).op ?? "unknown")}`);
  }

  for (const [xmlPath, xmlText] of xmlCache.entries()) {
    zip.file(xmlPath, xmlText);
  }

  const outBuf = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });

  return {
    ok: true,
    buffer: outBuf,
    replacements,
    appendedParagraphs,
    appliedOps,
    warnings,
  };
}
