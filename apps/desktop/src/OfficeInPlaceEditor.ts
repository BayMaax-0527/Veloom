import { randomUUID } from "node:crypto";
import { readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, extname, join } from "node:path";
import ExcelJS from "exceljs";
import JSZip from "jszip";

export type XlsxCellScalar = string | number | boolean | null;

export type XlsxEditOp =
  | {
      op: "set_cell";
      sheet: string;
      cell: string;
      value?: XlsxCellScalar;
      formula?: string;
    }
  | {
      op: "append_rows";
      sheet: string;
      rows: XlsxCellScalar[][];
    }
  | {
      op: "add_sheet";
      sheet: string;
      headers?: string[];
      rows?: XlsxCellScalar[][];
    }
  | {
      op: "rename_sheet";
      sheet: string;
      newName: string;
    }
  | {
      op: "delete_rows";
      sheet: string;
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

const CELL_ADDR_RE = /^[A-Za-z]{1,3}[1-9]\d{0,6}$/;

function sanitizeSheetName(raw: string): string {
  const cleaned = raw.replace(/[\\/?*[\]:]/g, " ").trim().slice(0, 31);
  return cleaned || "Sheet1";
}

function assignCellValue(cell: ExcelJS.Cell, value?: XlsxCellScalar, formula?: string): void {
  if (typeof formula === "string" && formula.trim()) {
    const cleanFormula = formula.trim().replace(/^=/, "");
    cell.value = { formula: cleanFormula };
    return;
  }
  if (typeof value === "string" && value.startsWith("=") && value.length > 1) {
    cell.value = { formula: value.slice(1) };
    return;
  }
  cell.value = value ?? null;
}

async function writeBufferAtomically(targetPath: string, data: Buffer): Promise<void> {
  const tmpPath = join(dirname(targetPath), `.veloom-tmp-${randomUUID().slice(0, 8)}${extname(targetPath)}`);
  try {
    await writeFile(tmpPath, data);
    await rename(tmpPath, targetPath);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

/**
 * Edits an existing `.xlsx` workbook in place using ExcelJS while preserving
 * existing styles, fonts, column widths, merged cells, formulas, and untouched sheets.
 */
export async function editXlsxInPlace(
  filePath: string,
  ops: XlsxEditOp[]
): Promise<XlsxInPlaceEditResult> {
  if (extname(filePath).toLowerCase() !== ".xlsx") {
    throw new Error("原地修改仅支持 .xlsx 工作簿格式");
  }
  if (!Array.isArray(ops) || ops.length === 0) {
    throw new Error("请至少提供一项 Excel 修改操作 (ops)");
  }

  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(filePath);

  const changedSheets = new Set<string>();
  const summaryParts: string[] = [];
  let appliedOps = 0;

  const requireSheet = (name: string): ExcelJS.Worksheet => {
    const ws = workbook.getWorksheet(name);
    if (!ws) {
      const available = workbook.worksheets.map((s) => s.name).join("、") || "无";
      throw new Error(`未找到工作表「${name}」（当前工作表：${available}）`);
    }
    return ws;
  };

  for (const op of ops) {
    if (!op || typeof op !== "object") continue;

    if (op.op === "set_cell") {
      const ws = requireSheet(String(op.sheet ?? ""));
      const addr = String(op.cell ?? "").trim().toUpperCase();
      if (!CELL_ADDR_RE.test(addr)) {
        throw new Error(`无效的单元格坐标：${op.cell}（示例：B5、AA12）`);
      }
      const cell = ws.getCell(addr);
      assignCellValue(cell, op.value, op.formula);
      changedSheets.add(ws.name);
      appliedOps += 1;
      summaryParts.push(`${ws.name}!${addr}`);
      continue;
    }

    if (op.op === "append_rows") {
      const ws = requireSheet(String(op.sheet ?? ""));
      const rows = Array.isArray(op.rows) ? op.rows : [];
      if (rows.length === 0) continue;
      const templateRowIdx = ws.actualRowCount > 0 ? ws.actualRowCount : ws.rowCount;
      const templateRow = templateRowIdx > 0 ? ws.getRow(templateRowIdx) : null;

      for (const rowVals of rows) {
        const nextRowIdx = ws.rowCount + 1;
        const row = ws.getRow(nextRowIdx);
        for (let c = 0; c < rowVals.length; c += 1) {
          const cell = row.getCell(c + 1);
          assignCellValue(cell, rowVals[c]);
          // Inherit border & alignment from previous data row when present (preserving visual template)
          const tplCell = templateRow?.getCell(c + 1);
          if (tplCell) {
            if (tplCell.border) cell.border = { ...tplCell.border };
            if (tplCell.alignment) cell.alignment = { ...tplCell.alignment };
            if (tplCell.numFmt) cell.numFmt = tplCell.numFmt;
          }
        }
        row.commit();
      }
      changedSheets.add(ws.name);
      appliedOps += 1;
      summaryParts.push(`${ws.name} 追加 ${rows.length} 行`);
      continue;
    }

    if (op.op === "add_sheet") {
      const name = sanitizeSheetName(String(op.sheet ?? ""));
      if (workbook.getWorksheet(name)) {
        throw new Error(`工作表「${name}」已存在`);
      }
      const ws = workbook.addWorksheet(name);
      if (Array.isArray(op.headers) && op.headers.length > 0) {
        const hdr = ws.addRow(op.headers);
        hdr.font = { bold: true };
      }
      for (const rowVals of op.rows ?? []) {
        const nextRowIdx = ws.rowCount + 1;
        const row = ws.getRow(nextRowIdx);
        rowVals.forEach((val, idx) => assignCellValue(row.getCell(idx + 1), val));
        row.commit();
      }
      changedSheets.add(ws.name);
      appliedOps += 1;
      summaryParts.push(`新建工作表「${ws.name}」`);
      continue;
    }

    if (op.op === "rename_sheet") {
      const ws = requireSheet(String(op.sheet ?? ""));
      const nextName = sanitizeSheetName(String(op.newName ?? ""));
      if (!nextName) throw new Error("新工作表名不能为空");
      if (nextName !== ws.name && workbook.getWorksheet(nextName)) {
        throw new Error(`目标工作表名「${nextName}」已存在`);
      }
      const oldName = ws.name;
      ws.name = nextName;
      changedSheets.add(nextName);
      appliedOps += 1;
      summaryParts.push(`重命名「${oldName}」→「${nextName}」`);
      continue;
    }

    if (op.op === "delete_rows") {
      const ws = requireSheet(String(op.sheet ?? ""));
      const startRow = Math.floor(Number(op.startRow));
      const count = Math.max(1, Math.floor(Number(op.count ?? 1)));
      if (!Number.isFinite(startRow) || startRow < 1) {
        throw new Error("delete_rows 需要有效的 1-based startRow");
      }
      ws.spliceRows(startRow, count);
      changedSheets.add(ws.name);
      appliedOps += 1;
      summaryParts.push(`${ws.name} 删除第 ${startRow} 行起共 ${count} 行`);
    }
  }

  const outArrayBuf = await workbook.xlsx.writeBuffer();
  await writeBufferAtomically(filePath, Buffer.from(outArrayBuf));

  return {
    ok: true,
    path: filePath,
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

  const nextXml = xml.replace(/<w:p\b[^>]*>[\s\S]*?<\/w:p>/g, (paraXml) => {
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
    const wtRe = /(<w:t(?:\s[^>]*)?>)([\s\S]*?)<\/w:t>/g;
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
      out += formatWtElement(nodes[i].openTag, nodeTexts[i]);
      lastPos = nodes[i].end;
    }
    out += paraXml.slice(lastPos);
    return out;
  });

  return { xml: nextXml, count: totalCount };
}

function buildWordParagraphXml(text: string, headingLevel?: 1 | 2 | 3): string {
  const pPr = headingLevel
    ? `<w:pPr><w:pStyle w:val="Heading${headingLevel}"/></w:pPr>`
    : "";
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
  ops: DocxEditOp[]
): Promise<DocxInPlaceEditResult> {
  if (extname(filePath).toLowerCase() !== ".docx") {
    throw new Error("原地修改仅支持 .docx Word 文档格式（旧版 .doc 请先转为 .docx）");
  }
  if (!Array.isArray(ops) || ops.length === 0) {
    throw new Error("请至少提供一项 Word 修改操作 (ops)");
  }

  const rawBuf = await readFile(filePath);
  const zip = await JSZip.loadAsync(rawBuf);
  const docEntry = zip.file("word/document.xml");
  if (!docEntry) {
    throw new Error("无法识别的 .docx 文件结构（缺少 word/document.xml）");
  }

  const xmlCache = new Map<string, string>();
  xmlCache.set("word/document.xml", await docEntry.async("text"));

  const headerFooterPaths = Object.keys(zip.files).filter((p) =>
    /^word\/(header|footer)\d*\.xml$/i.test(p)
  );
  for (const hfPath of headerFooterPaths) {
    const f = zip.file(hfPath);
    if (f) xmlCache.set(hfPath, await f.async("text"));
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
      const paraXml = buildWordParagraphXml(text, op.headingLevel);
      const lastSectIdx = docXml.lastIndexOf("<w:sectPr");
      const bodyCloseIdx = docXml.lastIndexOf("</w:body>");
      if (lastSectIdx >= 0 && lastSectIdx < bodyCloseIdx) {
        xmlCache.set(
          "word/document.xml",
          `${docXml.slice(0, lastSectIdx)}${paraXml}${docXml.slice(lastSectIdx)}`
        );
      } else if (bodyCloseIdx >= 0) {
        xmlCache.set(
          "word/document.xml",
          `${docXml.slice(0, bodyCloseIdx)}${paraXml}${docXml.slice(bodyCloseIdx)}`
        );
      } else {
        throw new Error("word/document.xml 缺少 </w:body> 结束标签");
      }
      appendedParagraphs += 1;
    }
  }

  for (const [xmlPath, xmlText] of xmlCache.entries()) {
    zip.file(xmlPath, xmlText);
  }

  const outBuf = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
  await writeBufferAtomically(filePath, outBuf);

  return {
    ok: true,
    path: filePath,
    replacements,
    appendedParagraphs,
    warnings,
  };
}
