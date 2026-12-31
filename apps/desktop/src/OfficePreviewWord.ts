import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { promisify } from "node:util";
import { decodeXmlEntities } from "@veloom/shared/OfficeXmlHelpers.js";
import {
  loadBoundedOfficeZip,
  MAX_OFFICE_ARCHIVE_BYTES,
  readBoundedZipBuffer,
  readBoundedZipText,
  type ZipByteTracker,
} from "@veloom/shared/SafeOfficeZip.js";
import type { WordBlockPreview } from "@veloom/shared/Types.js";
import mammoth from "mammoth";

const execFileAsync = promisify(execFile);

function stripHtmlTags(html: string): string {
  return decodeXmlEntities(
    html
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(p|div|li|tr)>/gi, "\n")
      .replace(/<[^>]+>/g, "")
  )
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function extractBalancedElements(
  html: string,
  tagNames: ReadonlySet<string>
): Array<{ tag: string; openTag: string; inner: string }> {
  const results: Array<{ tag: string; openTag: string; inner: string }> = [];
  const tagRe = /<(\/?)([a-z][a-z0-9]*)\b[^>]*>/gi;
  let pos = 0;
  while (pos < html.length) {
    tagRe.lastIndex = pos;
    const openMatch = tagRe.exec(html);
    if (!openMatch) break;
    const isClose = openMatch[1] === "/";
    const tag = openMatch[2]!.toLowerCase();
    if (isClose || !tagNames.has(tag)) {
      pos = tagRe.lastIndex;
      continue;
    }
    const openTag = openMatch[0];
    const innerStart = tagRe.lastIndex;
    let depth = 1;
    let endIdx = -1;
    let innerEnd = innerStart;
    while (depth > 0) {
      const next = tagRe.exec(html);
      if (!next) break;
      const nextTag = next[2]!.toLowerCase();
      if (nextTag !== tag) continue;
      if (next[1] === "/") {
        depth -= 1;
        if (depth === 0) {
          innerEnd = next.index;
          endIdx = tagRe.lastIndex;
        }
      } else if (!next[0].endsWith("/>")) {
        depth += 1;
      }
    }
    if (endIdx < 0) {
      pos = innerStart;
      continue;
    }
    results.push({ tag, openTag, inner: html.slice(innerStart, innerEnd) });
    pos = endIdx;
  }
  return results;
}

function collectListItemsRecursive(listHtml: string, ordered: boolean, depth = 0): string[] {
  const items: string[] = [];
  const indent = depth > 0 ? "  ".repeat(depth) : "";
  const liElements = extractBalancedElements(listHtml, new Set(["li"]));
  let directIndex = 0;
  for (const li of liElements) {
    const nestedLists = extractBalancedElements(li.inner, new Set(["ul", "ol"]));
    // Strip top-level balanced nested lists without corrupting multi-level same-tag nesting.
    let ownHtml = "";
    let cursor = 0;
    const openRe = /<(ul|ol)\b[^>]*>/gi;
    while (cursor < li.inner.length) {
      openRe.lastIndex = cursor;
      const m = openRe.exec(li.inner);
      if (!m) {
        ownHtml += li.inner.slice(cursor);
        break;
      }
      ownHtml += li.inner.slice(cursor, m.index);
      const tag = m[1].toLowerCase();
      let nesting = 1;
      const scanRe = new RegExp(`<(\\/)?${tag}\\b[^>]*>`, "gi");
      scanRe.lastIndex = openRe.lastIndex;
      let endPos = li.inner.length;
      while (nesting > 0) {
        const next = scanRe.exec(li.inner);
        if (!next) break;
        if (next[1]) nesting -= 1;
        else if (!next[0].endsWith("/>")) nesting += 1;
        if (nesting === 0) endPos = scanRe.lastIndex;
      }
      cursor = endPos;
    }
    const ownText = stripHtmlTags(ownHtml);
    if (ownText) {
      directIndex += 1;
      items.push(ordered ? `${indent}${directIndex}. ${ownText}` : `${indent}• ${ownText}`);
    }
    for (const nested of nestedLists) {
      items.push(...collectListItemsRecursive(nested.inner, nested.tag === "ol", depth + 1));
    }
  }
  return items;
}

function parseSpanAttr(openTag: string, attrName: "rowspan" | "colspan", maxSpan: number): number {
  const re = new RegExp(`\\b${attrName}\\s*=\\s*(?:"(\\d+)"|'(\\d+)'|(\\d+))`, "i");
  const m = re.exec(openTag);
  const raw = Number(m?.[1] ?? m?.[2] ?? m?.[3] ?? 1);
  if (!Number.isFinite(raw) || raw < 1) return 1;
  return Math.min(maxSpan, Math.floor(raw));
}

// Mammoth can collapse many source paragraphs into a list or a table and
// omit empty paragraphs. Carry their ordinals through its HTML conversion
// with in-memory bookmarks, which stripHtmlTags removes from display text.
interface PreviewElement {
  type: string;
  children?: PreviewElement[];
  name?: string;
}
function markParagraphs(root: PreviewElement) {
  let index = 0;
  function visit(node: PreviewElement) {
    if (node.type === "paragraph" && node.children) {
      node.children.unshift({ type: "bookmarkStart", name: `vl-native-p-${++index}` });
    }
    node.children?.forEach(visit);
  }
  visit(root);
  return root;
}

function paragraphBounds(html: string): [number, number] | null {
  const indices = Array.from(html.matchAll(/<a id="vl-native-p-(\d+)"/g), (m) => Number(m[1]));
  return indices.length ? [indices[0]!, indices[indices.length - 1]!] : null;
}

export function parseMammothHtmlToBlocks(html: string): WordBlockPreview[] {
  const blocks: WordBlockPreview[] = [];
  let seq = 0;

  const topTags = new Set(["h1", "h2", "h3", "h4", "h5", "h6", "p", "ul", "ol", "table"]);
  for (const { tag, inner } of extractBalancedElements(html, topTags)) {
    const bounds = paragraphBounds(inner);
    const locator = bounds ? { startParagraph: bounds[0], endParagraph: bounds[1] } : {};
    if (tag.startsWith("h")) {
      const text = stripHtmlTags(inner);
      if (!text) continue;
      seq += 1;
      blocks.push({
        id: `wb-${seq}`,
        index: seq,
        ...locator,
        type: "heading",
        level: Math.min(4, Math.max(1, Number(tag.slice(1)) || 1)),
        text,
      });
    } else if (tag === "p") {
      const text = stripHtmlTags(inner);
      if (!text) continue;
      seq += 1;
      blocks.push({
        id: `wb-${seq}`,
        index: seq,
        ...locator,
        type: "paragraph",
        text,
      });
    } else if (tag === "ul" || tag === "ol") {
      const items = collectListItemsRecursive(inner, tag === "ol", 0);
      if (items.length === 0) continue;
      seq += 1;
      blocks.push({
        id: `wb-${seq}`,
        index: seq,
        ...locator,
        type: "list",
        text: items.join("\n"),
      });
    } else if (tag === "table") {
      const rows: string[][] = [];
      const cellParagraphs: NonNullable<WordBlockPreview["cellParagraphs"]> = [];
      const activeRowSpans: number[] = [];
      for (const tr of extractBalancedElements(inner, new Set(["tr"]))) {
        const rowCells: string[] = [];
        const cells: ([number, number] | null)[] = [];
        let col = 0;
        const fillSpannedColumns = () => {
          while ((activeRowSpans[col] ?? 0) > 0) {
            rowCells.push("");
            activeRowSpans[col] -= 1;
            col += 1;
          }
        };
        for (const cell of extractBalancedElements(tr.inner, new Set(["td", "th"]))) {
          fillSpannedColumns();
          const colSpan = parseSpanAttr(cell.openTag, "colspan", 64);
          const rowSpan = parseSpanAttr(cell.openTag, "rowspan", 1000);
          cells[rowCells.length] = paragraphBounds(cell.inner);
          rowCells.push(stripHtmlTags(cell.inner));
          for (let offset = 1; offset < colSpan; offset += 1) {
            rowCells.push("");
          }
          if (rowSpan > 1) {
            for (let offset = 0; offset < colSpan; offset += 1) {
              activeRowSpans[col + offset] = Math.max(activeRowSpans[col + offset] ?? 0, rowSpan - 1);
            }
          }
          col += colSpan;
        }
        fillSpannedColumns();
        if (rowCells.length > 0) {
          rows.push(rowCells);
          cellParagraphs.push(cells);
        }
      }
      if (rows.length === 0) continue;
      seq += 1;
      blocks.push({
        id: `wb-${seq}`,
        index: seq,
        ...locator,
        type: "table",
        ...(bounds ? { cellParagraphs } : {}),
        text: rows.map((r) => r.join(" | ")).join("\n"),
        rows,
      });
    }
  }

  return blocks;
}

export function buildParagraphWordBlocks(rawText: string): WordBlockPreview[] {
  const paras = rawText
    .split(/\r?\n+/)
    .map((s) => s.trim())
    .filter(Boolean);
  return paras.map((text, idx) => ({
    id: `wb-${idx + 1}`,
    index: idx + 1,
    type: "paragraph",
    text,
  }));
}

export async function openWordArchive(filePath: string, signal?: AbortSignal) {
  const info = await stat(filePath);
  if (info.size > MAX_OFFICE_ARCHIVE_BYTES) {
    throw new Error("Word 文档体积超出 32 MB 预览安全上限");
  }
  const rawBuf = await readFile(filePath, { signal });
  return { rawBuf, docxZip: await loadBoundedOfficeZip(rawBuf) };
}

export async function readDocxBlocksFromPath(
  filePath: string
): Promise<{ blocks: WordBlockPreview[]; warnings: string[] }> {
  const warnings: string[] = [];
  const { rawBuf, docxZip } = await openWordArchive(filePath);
  const docxTracker: ZipByteTracker = { totalUncompressedBytes: 0 };
  for (const name of Object.keys(docxZip.files)) {
    const f = docxZip.file(name);
    if (!f || f.dir) continue;
    if (name.endsWith(".xml") || name.endsWith(".rels")) {
      await readBoundedZipText(f, docxTracker);
    } else if (name.startsWith("word/media/")) {
      const mediaBuf = await readBoundedZipBuffer(f, docxTracker);
      if (mediaBuf.byteLength > 16 * 1024 * 1024) {
        throw new Error(`Word 内嵌媒体体积超过安全上限：${name}`);
      }
    }
  }
  const result = await mammoth.convertToHtml({ buffer: rawBuf }, { transformDocument: markParagraphs });
  const blocks = parseMammothHtmlToBlocks(result.value);
  if (blocks.length === 0) {
    const raw = await mammoth.extractRawText({ buffer: rawBuf });
    return { blocks: buildParagraphWordBlocks(raw.value), warnings };
  }
  return { blocks, warnings };
}

export async function readLegacyDocBlocksViaMacTextutil(
  filePath: string
): Promise<{ blocks: WordBlockPreview[]; warnings: string[] } | null> {
  if (process.platform !== "darwin") return null;
  try {
    const { stdout } = await execFileAsync(
      "/usr/bin/textutil",
      ["-convert", "txt", "-stdout", "-noload", "-nostore", "--", filePath],
      {
        timeout: 10_000,
        maxBuffer: 8 * 1024 * 1024,
      }
    );
    return { blocks: buildParagraphWordBlocks(stdout), warnings: [] };
  } catch {
    return null;
  }
}
