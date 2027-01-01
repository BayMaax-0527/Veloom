// Runs in its own bounded thread with execArgv: [] (native Node TS stripping in dev, bundled JS in prod).
// Keep zero local `./` imports so Node's native type-stripping loader works without tsx.
// No file names, URLs, model input or private environment are supplied.
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, posix } from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import { crc32, inflateRawSync } from "node:zlib";
import { DOMParser } from "@xmldom/xmldom";

function resolvePdfJsWorkerAssets(): {
  cMapUrl?: string;
  cMapPacked?: true;
  standardFontDataUrl?: string;
} {
  const candidates: string[] = [];
  const resPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (resPath) {
    candidates.push(
      join(resPath, "pdfjs"),
      join(resPath, "app.asar.unpacked", "node_modules", "pdfjs-dist"),
      join(resPath, "app", "node_modules", "pdfjs-dist")
    );
  }
  try {
    const req = createRequire(import.meta.url);
    const pkgDir = dirname(req.resolve("pdfjs-dist/package.json"));
    const unpackedPkgDir = pkgDir.replace(/(^|[\\/])app\.asar(?=$|[\\/])/, "$1app.asar.unpacked");
    if (unpackedPkgDir !== pkgDir) candidates.push(unpackedPkgDir);
    candidates.push(pkgDir);
  } catch {
    // pdfjs-dist resolution unavailable
  }
  let cMapUrl: string | undefined;
  let standardFontDataUrl: string | undefined;
  for (const dir of candidates) {
    if (!cMapUrl) {
      const cmapsDir = join(dir, "cmaps");
      if (existsSync(cmapsDir)) cMapUrl = `${cmapsDir.replace(/[\\/]+$/, "")}/`;
    }
    if (!standardFontDataUrl) {
      const fontsDir = join(dir, "standard_fonts");
      if (existsSync(fontsDir)) standardFontDataUrl = `${fontsDir.replace(/[\\/]+$/, "")}/`;
    }
    if (cMapUrl && standardFontDataUrl) break;
  }
  return {
    ...(cMapUrl ? { cMapUrl, cMapPacked: true as const } : {}),
    ...(standardFontDataUrl ? { standardFontDataUrl } : {}),
  };
}

const decoder = new TextDecoder("utf-8", { fatal: true });
const limit = 128000;
function valid(ok: unknown): asserts ok {
  if (!ok) throw new Error("不能确认文档结构");
}

class Text {
  text = "";
  partial = false;
  get full() {
    return this.text.length >= limit;
  }
  add(raw: string) {
    if (!raw.trim()) return;
    const value = (this.text ? "\n" : "") + raw.trimEnd();
    if (this.text.length + value.length > limit) this.partial = true;
    this.text += value.slice(0, limit - this.text.length);
  }
  result() {
    return { text: this.text.replace(/[\uD800-\uDBFF]$/, ""), partial: this.partial };
  }
}

interface Entry {
  size: number;
  compressed: number;
  offset: number;
  method: number;
  check: number;
}

/** Select only specific OOXML parts. No temporary files, external links, general ZIP expansion or ZIP64.
 * Validate both ZIP headers and the real inflated size/CRC before attempting XML decoding. */
class Parts {
  entries = new Map<string, Entry>();
  budget = 32 * 1024 * 1024;
  data: Buffer;
  constructor(data: Buffer) {
    this.data = data;
    const end = data.lastIndexOf(Buffer.from("PK\x05\x06", "binary"));
    valid(
      end >= 0 && end + 22 + data.readUInt16LE(end + 20) === data.length && data.readUInt32LE(end + 4) === 0
    );
    const count = data.readUInt16LE(end + 10);
    let pos = data.readUInt32LE(end + 16);
    valid(
      count > 0 &&
        count <= 2048 &&
        count === data.readUInt16LE(end + 8) &&
        pos + data.readUInt32LE(end + 12) === end
    );
    const boundary = pos;
    for (let n = 0; n < count; n++) {
      valid(data.readUInt32LE(pos) === 0x02014b50);
      const method = data.readUInt16LE(pos + 10),
        flags = data.readUInt16LE(pos + 8);
      valid((method === 0 || method === 8) && !(flags & 0x41) && data.readUInt16LE(pos + 34) === 0);
      const length = data.readUInt16LE(pos + 28);
      const nameBytes = data.subarray(pos + 46, pos + 46 + length);
      const name = decoder.decode(nameBytes);
      valid(
        name &&
          !name.startsWith("/") &&
          !/[\\\0]/.test(name) &&
          !name.split("/").some((p) => p === "." || p === "..") &&
          !this.entries.has(name)
      );
      const size = data.readUInt32LE(pos + 24),
        compressed = data.readUInt32LE(pos + 20);
      const header = data.readUInt32LE(pos + 42);
      valid(
        data.readUInt32LE(header) === 0x04034b50 &&
          data.readUInt16LE(header + 8) === method &&
          data.readUInt16LE(header + 6) === flags &&
          length === data.readUInt16LE(header + 26) &&
          nameBytes.equals(data.subarray(header + 30, header + 30 + length))
      );
      const offset = header + 30 + length + data.readUInt16LE(header + 28);
      valid(offset + compressed <= boundary && offset >= 30);
      this.entries.set(name, { size, compressed, offset, method, check: data.readUInt32LE(pos + 16) });
      pos += 46 + length + data.readUInt16LE(pos + 30) + data.readUInt16LE(pos + 32);
    }
    valid(pos === end && this.entries.has("[Content_Types].xml"));
  }
  xml(name: string, root: string) {
    const entry = this.entries.get(name);
    const maxPartBytes = name.startsWith("xl/") ? 12 * 1024 * 1024 : 3 * 1024 * 1024;
    valid(entry && entry.size && entry.size <= maxPartBytes && entry.size <= this.budget);
    this.budget -= entry.size;
    const bytes = this.data.subarray(entry.offset, entry.offset + entry.compressed);
    const raw = entry.method === 8 ? inflateRawSync(bytes, { maxOutputLength: entry.size }) : bytes;
    valid(raw.length === entry.size && crc32(raw) === entry.check);
    const xml = decoder.decode(raw);
    valid(!/<!(?:DOCTYPE|ENTITY)|\0/i.test(xml));
    let problem = false;
    const doc = new DOMParser({
      errorHandler: () => {
        problem = true;
      },
    }).parseFromString(xml, "application/xml");
    valid(!problem && doc.documentElement.localName === root);
    return doc.documentElement;
  }
}

function elements(node: Element, tag: string) {
  return Array.from(node.getElementsByTagNameNS("*", tag));
}
function has(node: Element, tag: string) {
  return node.getElementsByTagNameNS("*", tag).length > 0;
}

function word(parts: Parts, out: Text) {
  const doc = parts.xml("word/document.xml", "document");
  valid(has(doc, "body"));
  const visit = (el: Element, depth: number, paragraph: string[]) => {
    valid(depth < 80);
    const tag = el.localName;
    if (
      ["del", "moveFrom", "instrText", "drawing", "pict", "object", "altChunk", "AlternateContent"].includes(
        tag
      ) ||
      (tag === "r" && (has(el, "vanish") || has(el, "webHidden")))
    ) {
      out.partial = true;
      return;
    }
    if (tag === "t") paragraph.push(el.textContent ?? "");
    else if (tag === "tab") paragraph.push("\t");
    else if (tag === "br" || tag === "cr") paragraph.push("\n");
    else {
      const target = tag === "p" ? [] : paragraph;
      for (let node = el.firstChild; node; node = node.nextSibling) {
        if (out.full) {
          out.partial = true;
          return;
        }
        if (node.nodeType === 1) visit(node as Element, depth + 1, target);
      }
      if (tag === "p") out.add(target.join(""));
    }
  };
  visit(doc, 0, []);
  // Extract headers, footers, footnotes, endnotes, and comments instead of dropping them as :partial
  const extraParts = [...parts.entries.keys()]
    .filter((k) => /^word\/(?:header\d+|footer\d+|footnotes|endnotes|comments)\.xml$/i.test(k))
    .sort();
  for (const partName of extraParts) {
    if (out.full) {
      out.partial = true;
      break;
    }
    try {
      const rootTag = partName.includes("header")
        ? "hdr"
        : partName.includes("footer")
          ? "ftr"
          : partName.includes("footnotes")
            ? "footnotes"
            : partName.includes("endnotes")
              ? "endnotes"
              : "comments";
      const extraDoc = parts.xml(partName, rootTag);
      visit(extraDoc, 0, []);
    } catch {
      out.partial = true;
    }
  }
  if ([...parts.entries.keys()].some((k) => /^word\/(?:media|charts|embeddings)\//.test(k)))
    out.partial = true;
}

function relationships(parts: Parts, base: string, name: string, allowed: RegExp) {
  const rels = parts.xml(base + "/_rels/" + name + ".rels", "Relationships");
  const index = new Map<string, string>();
  for (const item of elements(rels, "Relationship")) {
    const id = item.getAttribute("Id"),
      target = item.getAttribute("Target") ?? "";
    if (!id || item.getAttribute("TargetMode") === "External") continue;
    const raw = target.startsWith("/") ? target.slice(1) : posix.normalize(base + "/" + target);
    const full = raw.replace(/^\.\//, "");
    if (!allowed.test(full)) continue;
    valid(!index.has(id));
    index.set(id, full);
  }
  return (el: Element, optional = false) => {
    const path = index.get(el.getAttribute("r:id") ?? "");
    if (!optional) valid(path);
    return path ?? "";
  };
}

function colNumberToLetters(col: number): string {
  let n = col;
  let out = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out || "A";
}

function richString(el: Element) {
  return elements(el, "t")
    .filter((t) => (t.parentNode as Element)?.localName !== "rPh")
    .map((t) => t.textContent)
    .join("");
}
function isExcelDateNumFmt(numFmtId: number, code?: string): boolean {
  if (
    (numFmtId >= 14 && numFmtId <= 22) ||
    (numFmtId >= 27 && numFmtId <= 36) ||
    (numFmtId >= 45 && numFmtId <= 47) ||
    (numFmtId >= 50 && numFmtId <= 58)
  )
    return true;
  if (!code) return false;
  const cleaned = code
    .replace(/"[^"]*"/g, "")
    .replace(/\\./g, "")
    .replace(/\[[^\]]*\]/g, "")
    .toLowerCase();
  return /[ymd]/.test(cleaned) && !/[#0?]/.test(cleaned.replace(/[ymdhsa/\-:.\s,]/g, ""));
}

function formatExcelDateSerial(raw: string): string | null {
  const serial = Number(raw);
  if (!Number.isFinite(serial) || serial < 1 || serial > 2958465) return null;
  const wholeDays = Math.floor(serial);
  const adjustedDays = wholeDays >= 60 ? wholeDays - 1 : wholeDays;
  const dayMs = 86_400_000;
  const baseUtc = Date.UTC(1899, 11, 31);
  const fracMs = Math.round((serial - wholeDays) * dayMs);
  const dt = new Date(baseUtc + adjustedDays * dayMs + fracMs);
  if (!Number.isFinite(dt.getTime())) return null;
  const iso = dt.toISOString();
  return fracMs >= 60_000 ? `${iso.slice(0, 10)} ${iso.slice(11, 16)}` : iso.slice(0, 10);
}

function parseDateStyleIndexes(parts: Parts): Set<number> {
  const dateStyles = new Set<number>();
  if (!parts.entries.has("xl/styles.xml")) return dateStyles;
  try {
    const styles = parts.xml("xl/styles.xml", "styleSheet");
    const customFmts = new Map<number, string>();
    for (const fmt of elements(styles, "numFmt")) {
      const id = Number(fmt.getAttribute("numFmtId"));
      const code = fmt.getAttribute("formatCode") ?? "";
      if (Number.isInteger(id)) customFmts.set(id, code);
    }
    const cellXfs = elements(styles, "cellXfs")[0];
    if (cellXfs) {
      elements(cellXfs, "xf").forEach((xf, idx) => {
        const numFmtId = Number(xf.getAttribute("numFmtId"));
        if (Number.isInteger(numFmtId) && isExcelDateNumFmt(numFmtId, customFmts.get(numFmtId))) {
          dateStyles.add(idx);
        }
      });
    }
  } catch {
    // ignore optional style parsing issues
  }
  return dateStyles;
}

function sheet(parts: Parts, out: Text) {
  const book = parts.xml("xl/workbook.xml", "workbook");
  const get = relationships(parts, "xl", "workbook.xml", /^xl\/worksheets\/[^/]+\.xml$/i);
  const dateStyles = parseDateStyleIndexes(parts);
  const strings = parts.entries.has("xl/sharedStrings.xml")
    ? elements(parts.xml("xl/sharedStrings.xml", "sst"), "si").map(richString)
    : [];
  for (const tab of elements(book, "sheet")) {
    if (out.full) {
      out.partial = true;
      break;
    }
    if ((tab.getAttribute("state") || "visible") !== "visible") {
      out.partial = true;
      continue;
    }
    const sheetPath = get(tab, true);
    if (!sheetPath || !parts.entries.has(sheetPath)) {
      out.partial = true;
      continue;
    }
    const root = parts.xml(sheetPath, "worksheet");
    const hidden: [number, number][] = [];
    for (const col of elements(root, "col")) {
      if (!/^(1|true)$/.test(col.getAttribute("hidden") || "")) continue;
      const low = Number(col.getAttribute("min")),
        high = Number(col.getAttribute("max"));
      valid(low >= 1 && high >= low && hidden.length < 1000);
      hidden.push([low, high]);
      out.partial = true;
    }
    if (has(root, "drawing")) out.partial = true;
    let header = true;
    let rowIdx = 0;
    for (const row of elements(root, "row")) {
      if (out.full) {
        out.partial = true;
        break;
      }
      const rowNumAttr = Number(row.getAttribute("r"));
      rowIdx = Number.isInteger(rowNumAttr) && rowNumAttr > 0 ? rowNumAttr : rowIdx + 1;
      if (/^(1|true)$/.test(row.getAttribute("hidden") || "")) {
        out.partial = true;
        continue;
      }
      const values: string[] = [];
      let colIdx = 0;
      for (const cell of elements(row, "c")) {
        const rawId = cell.getAttribute("r") ?? "";
        const letters = rawId.match(/^([A-Z]{1,3})[1-9]\d{0,6}$/)?.[1];
        const column = letters ? [...letters].reduce((n, l) => n * 26 + l.charCodeAt(0) - 64, 0) : colIdx + 1;
        colIdx = column;
        const id = letters ? rawId : colNumberToLetters(column) + rowIdx;
        if (hidden.some(([lo, hi]) => column >= lo && column <= hi)) continue;
        const type = cell.getAttribute("t") || "n";
        let value = elements(cell, "v")[0]?.textContent ?? "";
        if (has(cell, "f")) {
          if (!value) {
            out.partial = true;
            continue;
          }
          value += "（公式缓存，未复算）";
        } else if (type === "s") {
          const trimmed = value.trim();
          if (!trimmed) {
            value = "";
          } else {
            valid(/^\d+$/.test(trimmed) && typeof strings[Number(trimmed)] === "string");
            value = strings[Number(trimmed)];
          }
        } else if (type === "inlineStr") value = richString(cell);
        else if (type === "b") value = value === "1" ? "TRUE" : "FALSE";
        else if (type === "n") {
          const styleIdx = Number(cell.getAttribute("s"));
          if (Number.isInteger(styleIdx) && dateStyles.has(styleIdx)) {
            const formattedDate = formatExcelDateSerial(value);
            if (formattedDate) value = formattedDate;
          }
        } else if (!["str", "d"].includes(type)) {
          out.partial = true;
          continue;
        }
        if (value.trim()) values.push(id + "=" + value);
      }
      if (!values.length) continue;
      if (header) out.add("工作表 " + tab.getAttribute("name"));
      header = false;
      out.add(values.join("\t"));
    }
  }
}

function presentation(parts: Parts, out: Text) {
  if ([...parts.entries.keys()].some((k) => /^ppt\/(?:media|charts|embeddings)\//.test(k)))
    out.partial = true;
  const deck = parts.xml("ppt/presentation.xml", "presentation");
  const get = relationships(parts, "ppt", "presentation.xml", /^ppt\/slides\/slide\d+\.xml$/);
  for (const [index, slide] of elements(deck, "sldId").entries()) {
    if (out.full) {
      out.partial = true;
      break;
    }
    const slidePath = get(slide);
    const root = parts.xml(slidePath, "sld");
    if (/^(0|false)$/.test(root.getAttribute("show") || "")) {
      out.partial = true;
      continue;
    }
    if (has(root, "pic") || has(root, "AlternateContent")) out.partial = true;
    const lines: string[] = [];
    for (const shape of elements(root, "sp")) {
      if (/^(1|true)$/.test(elements(shape, "cNvPr")[0]?.getAttribute("hidden") ?? "")) {
        out.partial = true;
        continue;
      }
      for (const p of elements(shape, "p")) {
        const text = richString(p);
        if (text.trim()) lines.push(text);
      }
    }
    // Extract slide tables (<a:tbl>) inside <p:graphicFrame>.
    // Speaker notes (ppt/notesSlides/) are intentionally excluded because presenters often store private remarks there.
    for (const tbl of elements(root, "tbl")) {
      for (const tr of elements(tbl, "tr")) {
        const cells = elements(tr, "tc").map((tc) =>
          elements(tc, "p")
            .map((p) => richString(p).trim())
            .filter(Boolean)
            .join(" ")
        );
        if (cells.some(Boolean)) lines.push(cells.join("\t"));
      }
    }
    if (lines.length) out.add("第 " + (index + 1) + " 页\n" + lines.join("\n"));
  }
}

async function pdf(bytes: Uint8Array, out: Text) {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const assets = resolvePdfJsWorkerAssets();
  const job = pdfjs.getDocument({
    data: bytes,
    ...assets,
    stopAtErrors: true,
    disableFontFace: true,
    useSystemFonts: false,
    useWorkerFetch: false,
    useWasm: false,
    disableAutoFetch: true,
    disableStream: true,
    verbosity: 0,
    enableXfa: false,
  });
  try {
    const doc = await job.promise;
    const maxPages = 80;
    if (doc.numPages > maxPages) out.partial = true;
    let emptyPages = 0;
    for (let i = 1; i <= Math.min(doc.numPages, maxPages) && !out.full; i++) {
      const page = await doc.getPage(i);
      try {
        const content = await page.getTextContent();
        const text = content.items
          .map((it) => ("str" in it ? it.str + (it.hasEOL ? "\n" : " ") : ""))
          .join("")
          .trim();
        if (text) out.add("第 " + i + " 页\n" + text);
        else emptyPages++;
      } finally {
        page.cleanup();
      }
    }
    if (emptyPages > 0) out.partial = true;
  } finally {
    await job.destroy();
  }
}

async function extract(type: string, bytes: Uint8Array) {
  const out = new Text();
  if (type === ".pdf") await pdf(bytes, out);
  else {
    const packageParts = new Parts(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    if (type === ".docx") word(packageParts, out);
    else if (type === ".xlsx" || type === ".xlsm") sheet(packageParts, out);
    else if (type === ".pptx") presentation(packageParts, out);
    else throw new Error("格式不适用");
  }
  return out.result();
}
if (parentPort) {
  try {
    parentPort.postMessage(await extract(workerData.type, workerData.bytes));
  } catch {
    parentPort.postMessage(null);
  }
}
