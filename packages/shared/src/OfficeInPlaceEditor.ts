import { randomUUID } from "node:crypto";
import { open, readFile, realpath, rename, stat, unlink } from "node:fs/promises";
import { dirname, extname, join } from "node:path";
import { withPathWriteLock } from "./DirectoryWriteLock.js";
import { elements, OfficeWorkbookPackage, type SheetPart } from "./OfficeWorkbookPackage.js";
import {
  loadBoundedOfficeZip,
  MAX_OFFICE_ARCHIVE_BYTES,
  readBoundedZipText,
  type ZipByteTracker,
} from "./SafeOfficeZip.js";
import { WorkbookStyles, WorksheetCells } from "./OfficeWorksheetCells.js";
import { deleteRows, insertRows, updateStructuralFormulas } from "./OfficeWorksheetStructure.js";
export {
  editPptxInPlace,
  editPptxBuffer,
  replaceTextInDrawingXml,
  type PptxEditOp,
  type PptxInPlaceEditResult,
} from "./PptxInPlaceEditor.js";

export type XlsxCellScalar = string | number | boolean | null;

export type XlsxEditOp =
  | {
      op: "set_cell";
      sheet?: string;
      cell: string;
      value?: XlsxCellScalar;
      formula?: string;
    }
  | {
      op: "append_rows";
      sheet?: string;
      rows: XlsxCellScalar[][];
    }
  | {
      op: "insert_rows";
      sheet?: string;
      beforeRow?: number;
      startRow?: number;
      rows: XlsxCellScalar[][];
    }
  | {
      op: "add_sheet";
      sheet?: string;
      name?: string;
      headers?: string[];
      rows?: XlsxCellScalar[][];
    }
  | {
      op: "rename_sheet";
      sheet?: string;
      from?: string;
      newName?: string;
      to?: string;
    }
  | {
      op: "delete_rows";
      sheet?: string;
      startRow: number;
      count?: number;
    };

export interface XlsxInPlaceEditResult {
  ok: true;
  path: string;
  appliedOps: number;
  changedSheets: string[];
  summary: string;
}

function sanitizeSheetName(raw: string): string {
  const cleaned = raw
    .replace(/[\\/?*[\]:]/g, " ")
    .trim()
    .slice(0, 31);
  return cleaned || "Sheet1";
}

async function writeBufferAtomically(
  targetPath: string,
  data: Buffer,
  recheck?: () => Promise<void>
): Promise<void> {
  const existingMode = await stat(targetPath)
    .then((s) => s.mode & 0o777)
    .catch(() => 0o600);
  const tmpPath = join(dirname(targetPath), `.veloom-tmp-${randomUUID().slice(0, 8)}${extname(targetPath)}`);
  try {
    const fh = await open(tmpPath, "wx", existingMode);
    try {
      await fh.writeFile(data);
      await fh.sync();
    } finally {
      await fh.close();
    }
    await recheck?.();
    await rename(tmpPath, targetPath);
  } catch (err) {
    await unlink(tmpPath).catch(() => {}); // iron-rule-3-allow: atomic-temp
    throw err;
  }
}

/**
 * Edits existing worksheet parts while preserving the workbook package and its relationships.
 */
export async function editXlsxInPlace(
  filePath: string,
  ops: XlsxEditOp[],
  recheck?: () => Promise<void>
): Promise<XlsxInPlaceEditResult> {
  if (extname(filePath).toLowerCase() !== ".xlsx") {
    throw new Error("原地修改仅支持 .xlsx 工作簿格式");
  }
  if (!Array.isArray(ops) || ops.length === 0) {
    throw new Error("请至少提供一项 Excel 修改操作 (ops)");
  }

  return withPathWriteLock(await realpath(filePath), () => editXlsxLocked(filePath, ops, recheck));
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
  if (result.appliedOps) await writeBufferAtomically(filePath, buffer, recheck);
  return { path: filePath, ...result };
}

/** Shares the exact Office transformation between an in-memory preview and a file edit. */
export async function editXlsxBuffer(
  rawBuf: Buffer,
  ops: XlsxEditOp[]
): Promise<Omit<XlsxInPlaceEditResult, "path"> & { buffer: Buffer }> {
  const workbook = await OfficeWorkbookPackage.load(rawBuf);
  const catalog = await workbook.xml(workbook.path);
  const styles = new WorkbookStyles(workbook);
  const sheets = new Map<SheetPart, WorksheetCells>();
  const cellsOf = async (sheet: SheetPart) => {
    let cells = sheets.get(sheet);
    if (!cells) {
      cells = new WorksheetCells(await workbook.xml(sheet.path));
      sheets.set(sheet, cells);
    }
    return cells;
  };
  const changedSheets = new Set<string>();
  const summaryParts: string[] = [];

  const validateName = (name: string, current?: Element) => {
    if (
      elements(catalog, "sheet").some(
        (s) => s !== current && s.getAttribute("name")?.toLowerCase() === name.toLowerCase()
      )
    ) {
      throw new Error(`工作表「${name}」已存在`);
    }
    if (/^'|'$/.test(name) || name.toLowerCase() === "history") throw new Error(`无效的工作表名：${name}`);
  };

  for (const op of ops) {
    if (!op || typeof op !== "object") continue;
    if (op.op === "add_sheet") {
      const rawSheetName = op.sheet ?? op.name ?? "";
      const name = sanitizeSheetName(String(rawSheetName));
      validateName(name);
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
      cells.updateDimension();
      changedSheets.add(name);
      summaryParts.push(`新建工作表「${name}」`);
      continue;
    }

    const requestedSheetName =
      op.op === "rename_sheet"
        ? (op.sheet ?? op.from ?? workbook.sheets[0]?.name ?? "")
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
        cells.setCell(addr, op.value, op.formula);
        summaryParts.push(`${sheet.name}!${addr}`);
      } else {
        if (!Array.isArray(op.rows) || !op.rows.length) continue;
        await cells.addRows(op.rows, styles, true);
        summaryParts.push(`${sheet.name} 追加 ${op.rows.length} 行`);
      }
      cells.updateDimension();
      workbook.changed(sheet.path);
    } else if (op.op === "insert_rows") {
      if (!Array.isArray(op.rows) || !op.rows.length) continue;
      const beforeRow = Math.floor(Number(op.beforeRow ?? op.startRow));
      if (!Number.isSafeInteger(beforeRow) || beforeRow < 1) {
        throw new Error("insert_rows 需要有效的 1-based beforeRow");
      }
      const count = op.rows.length;
      await updateStructuralFormulas(workbook, sheet, { insertBeforeRow: beforeRow, count });
      await insertRows(workbook, sheet, { insertBeforeRow: beforeRow, count });
      sheets.delete(sheet);
      const cells = await cellsOf(sheet);
      await cells.writeRowsAt(beforeRow, op.rows, styles);
      cells.updateDimension();
      workbook.changed(sheet.path);
      summaryParts.push(`${sheet.name} 在第 ${beforeRow} 行前插入 ${count} 行`);
    } else if (op.op === "rename_sheet") {
      const rawNewName = op.newName ?? op.to ?? "";
      const name = sanitizeSheetName(String(rawNewName));
      validateName(name, sheet.entry);
      summaryParts.push(`重命名「${sheet.name}」→「${name}」`);
      if (sheet.name !== name) {
        await updateStructuralFormulas(workbook, sheet, { newName: name });
        await workbook.renameSheet(sheet, name);
      }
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
    } else {
      throw new Error(`不支持的 Excel 修改操作类型：${String((op as { op?: unknown }).op ?? "unknown")}`);
    }
    changedSheets.add(sheet.name);
  }

  const appliedOps = summaryParts.length;
  if (appliedOps) {
    await workbook.invalidateCalculationChain();
  }

  return {
    ok: true,
    buffer: appliedOps ? await workbook.buffer() : rawBuf,
    appliedOps,
    changedSheets: Array.from(changedSheets),
    summary: summaryParts.join("；") || "已完成工作簿更新",
  };
}

export type DocxEditOp =
  | {
      op: "replace_text";
      find: string;
      replace: string;
      replaceAll?: boolean;
      includeHeadersFooters?: boolean;
    }
  | {
      op: "append_paragraph";
      text: string;
      headingLevel?: 1 | 2 | 3;
      heading?: 1 | 2 | 3 | "h1" | "h2" | "h3" | "H1" | "H2" | "H3" | "Heading1" | "Heading2" | "Heading3";
    };

export interface DocxInPlaceEditResult {
  ok: true;
  path: string;
  replacements: number;
  appendedParagraphs: number;
  warnings: string[];
}

function safeFromCodePoint(code: number, fallback: string): string {
  if (!Number.isInteger(code) || code < 0 || code > 0x10ffff) return fallback;
  return String.fromCodePoint(code);
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-fA-F]+);/g, (m, hex) => safeFromCodePoint(parseInt(hex, 16), m))
    .replace(/&#(\d+);/g, (m, dec) => safeFromCodePoint(parseInt(dec, 10), m))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function encodeXmlText(text: string): string {
  return text
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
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
    const nodeTexts = nodes.map((n) => n.text);
    for (let r = matchRanges.length - 1; r >= 0; r -= 1) {
      const { start: mStart, end: mEnd } = matchRanges[r];
      let inserted = false;
      for (let i = 0; i < nodes.length; i += 1) {
        const node = nodes[i];
        if (node.textEnd <= mStart || node.textStart >= mEnd) continue;
        const localStart = Math.max(0, mStart - node.textStart);
        const localEnd = Math.min(node.textEnd - node.textStart, mEnd - node.textStart);
        const cur = nodeTexts[i];
        const prefix = cur.slice(0, localStart);
        const suffix = cur.slice(localEnd);
        if (!inserted) {
          nodeTexts[i] = `${prefix}${replace}${suffix}`;
          inserted = true;
        } else {
          nodeTexts[i] = `${prefix}${suffix}`;
        }
      }
    }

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

function buildWordParagraphXml(text: string, headingLevel?: 1 | 2 | 3): string {
  const pPr = headingLevel ? `<w:pPr><w:pStyle w:val="Heading${headingLevel}"/></w:pPr>` : "";
  const lines = text.split(/\r?\n/);
  const runs = lines
    .map((line, idx) => {
      const br = idx > 0 ? "<w:br/>" : "";
      const encoded = encodeXmlText(line);
      return `<w:r>${br}<w:t xml:space="preserve">${encoded}</w:t></w:r>`;
    })
    .join("");
  return `<w:p>${pPr}${runs}</w:p>`;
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

  return withPathWriteLock(await realpath(filePath), () => editDocxLocked(filePath, ops, recheck));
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
  if (result.replacements > 0 || result.appendedParagraphs > 0) {
    await writeBufferAtomically(filePath, buffer, recheck);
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
      if (opCount === 0) {
        warnings.push(`未找到待替换文本：「${find.slice(0, 48)}」`);
      }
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
      const paraXml = buildWordParagraphXml(text, resolvedHeading);
      const bodyCloseIdx = docXml.lastIndexOf("</w:body>");
      if (bodyCloseIdx < 0) {
        throw new Error("word/document.xml 缺少 </w:body> 结束标签");
      }
      // Only insert before a direct body-level trailing <w:sectPr> (never an inline <w:pPr><w:sectPr>)
      const beforeBodyClose = docXml.slice(0, bodyCloseIdx);
      const lastBlockClose = Math.max(
        beforeBodyClose.lastIndexOf("</w:p>"),
        beforeBodyClose.lastIndexOf("</w:tbl>"),
        beforeBodyClose.lastIndexOf("</w:sdt>")
      );
      const trailingSectIdx = beforeBodyClose.indexOf("<w:sectPr", Math.max(0, lastBlockClose));
      const insertAt = trailingSectIdx >= 0 ? trailingSectIdx : bodyCloseIdx;
      xmlCache.set("word/document.xml", `${docXml.slice(0, insertAt)}${paraXml}${docXml.slice(insertAt)}`);
      appendedParagraphs += 1;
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
    warnings,
  };
}
