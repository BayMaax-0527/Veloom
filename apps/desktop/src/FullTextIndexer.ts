import { readFile, stat } from "node:fs/promises";
import type {
  ProjectContentSearchFileGroup,
  ProjectContentSearchOptions,
  SearchLocation,
} from "@veloom/shared";
import {
  isChartFileName,
  isMindMapFileName,
  isOfficeDocExt,
  isSpreadsheetExt,
} from "@veloom/shared/AttachmentTypes.js";
import { parseVeloomChartBlock, summarizeVeloomChartText } from "@veloom/shared/ChartEngine.js";
import { parseMindMapJson } from "@veloom/shared/Mindmap.js";
import { detectCloudPlaceholder } from "./CloudPlaceholderGuard.js";
import {
  createGlobFilter,
  createSearchPattern,
  listSearchFiles,
  matchExcerpt,
  type SearchFile,
} from "./DocumentSearch.js";
import { runFileJob } from "./FileJob.js";
import { officeWorkerSemaphore } from "./LocalMediaLimiter.js";
import { readPdfPages, readPptxSlides, readWordBlocks } from "./OfficePreview.js";
import { readSpreadsheetCells } from "./Spreadsheet.js";

export interface RichDocSearchHit {
  filePath: string;
  relativePath: string;
  name: string;
  kindLabel: string;
  locator: string;
  location: SearchLocation;
  snippet: string;
  line: number;
  column: number;
  matchStart: number;
  matchEnd: number;
}

interface SearchBlock {
  text: string;
  location: SearchLocation;
}

interface CachedRichDoc {
  ctimeMs: number;
  ino: number;
  mtimeMs: number;
  size: number;
  blocks: SearchBlock[];
  weight: number;
}

const MAX_INDEXABLE_BYTES = 20 * 1024 * 1024;
const MAX_INDEXED_PDF_PAGES = 120;
const MAX_BLOCKS_PER_FILE = 12_000;
const CACHE_BUDGET = 32 * 1024 * 1024;
const textCache = new Map<string, CachedRichDoc>();
let cacheWeight = 0;

export function isBinaryOfficeOrRichFile(name: string, ext: string): boolean {
  return isOfficeDocExt(ext) || isSpreadsheetExt(ext) || isMindMapFileName(name) || isChartFileName(name);
}

export function isRichIndexableFile(name: string, ext: string): boolean {
  return (
    isBinaryOfficeOrRichFile(name, ext) ||
    [".md", ".markdown", ".txt", ".vtt", ".srt"].includes(ext.toLowerCase())
  );
}

async function readBlocks(file: SearchFile): Promise<SearchBlock[]> {
  if (isSpreadsheetExt(file.ext)) return readSpreadsheetCells(file.path, MAX_BLOCKS_PER_FILE);
  const blocks: SearchBlock[] = [];
  if (file.ext === ".pdf") {
    try {
      const pdfBytes = Uint8Array.from(await readFile(file.path));
      const pages = await officeWorkerSemaphore.run(() =>
        runFileJob({ type: "pdfPages", bytes: pdfBytes, maxPages: MAX_INDEXED_PDF_PAGES })
      );
      for (const page of pages) {
        if (page.text) blocks.push({ text: page.text, location: { kind: "pdf", page: page.number } });
      }
    } catch {
      let pageCount = 0;
      for await (const page of readPdfPages(file.path)) {
        pageCount += 1;
        if (pageCount > MAX_INDEXED_PDF_PAGES) break;
        if (page.text) blocks.push({ text: page.text, location: { kind: "pdf", page: page.number } });
      }
    }
  } else if (file.ext === ".docx" || file.ext === ".doc") {
    const doc = await readWordBlocks(file.path);
    for (const block of doc.blocks) {
      if (blocks.length >= MAX_BLOCKS_PER_FILE) break;
      blocks.push({ text: block.text, location: { kind: "word", block: block.index } });
    }
  } else if (file.ext === ".pptx") {
    const doc = await readPptxSlides(file.path);
    for (const slide of doc.slides) {
      for (const block of slide.blocks) {
        if (blocks.length >= MAX_BLOCKS_PER_FILE) break;
        blocks.push({
          text: block.text,
          location: { kind: "ppt", slide: slide.slideNumber, blockId: block.id },
        });
      }
      if (blocks.length >= MAX_BLOCKS_PER_FILE) break;
      if (slide.notes)
        blocks.push({ text: slide.notes, location: { kind: "ppt", slide: slide.slideNumber } });
    }
  } else if (isMindMapFileName(file.name)) {
    const raw = await readFile(file.path, "utf8");
    let hasValidStructure = false;
    try {
      const parsed = JSON.parse(raw) as { nodes?: unknown };
      hasValidStructure = Boolean(
        parsed && typeof parsed === "object" && parsed.nodes && typeof parsed.nodes === "object"
      );
    } catch {
      hasValidStructure = false;
    }
    const doc = hasValidStructure ? parseMindMapJson(raw) : null;
    if (doc) {
      for (const node of Object.values(doc.nodes)) {
        const values = [node.label, node.note, node.branchLabel, node.url, node.filePath, node.imageName];
        for (const ref of node.refs ?? []) values.push(ref.label, ref.target);
        for (const text of new Set(values)) {
          if (blocks.length >= MAX_BLOCKS_PER_FILE) break;
          if (text) blocks.push({ text, location: { kind: "mindmap", nodeId: node.id } });
        }
        if (blocks.length >= MAX_BLOCKS_PER_FILE) break;
      }
    }
  } else if (isChartFileName(file.name)) {
    const raw = await readFile(file.path, "utf8");
    const chart = parseVeloomChartBlock(raw);
    const summaryLines = (chart ? summarizeVeloomChartText(chart) : raw)
      .split(/\r?\n/)
      .slice(0, MAX_BLOCKS_PER_FILE);
    summaryLines.forEach((text, i) => {
      if (text.trim()) blocks.push({ text, location: { kind: "line", line: i + 1, column: 1 } });
    });
  } else if (!isOfficeDocExt(file.ext)) {
    const lines = (await readFile(file.path, "utf8")).split(/\r?\n/).slice(0, MAX_BLOCKS_PER_FILE);
    lines.forEach((text, i) => {
      blocks.push({ text, location: { kind: "line", line: i + 1, column: 1 } });
    });
  }
  return blocks;
}

async function cachedBlocks(file: SearchFile): Promise<SearchBlock[]> {
  try {
    const placeholder = await detectCloudPlaceholder(file.path, file.name);
    if (placeholder.isPlaceholder) return [];
    const info = await stat(file.path);
    if (!info.isFile() || !info.size || info.size > MAX_INDEXABLE_BYTES) return [];
    const existing = textCache.get(file.path);
    if (
      existing?.mtimeMs === info.mtimeMs &&
      existing.size === info.size &&
      existing.ctimeMs === info.ctimeMs &&
      existing.ino === info.ino
    ) {
      // Refresh insertion order for true LRU eviction.
      textCache.delete(file.path);
      textCache.set(file.path, existing);
      return existing.blocks;
    }
    const blocks = await readBlocks(file);
    const weight =
      512 + 2 * file.path.length + blocks.reduce((sum, block) => sum + 160 + block.text.length * 2, 0);
    const replaced = textCache.get(file.path);
    if (replaced) {
      textCache.delete(file.path);
      cacheWeight -= replaced.weight;
    }
    if (weight <= CACHE_BUDGET) {
      textCache.set(file.path, {
        ctimeMs: info.ctimeMs,
        ino: info.ino,
        mtimeMs: info.mtimeMs,
        size: info.size,
        blocks,
        weight,
      });
      cacheWeight += weight;
      for (const [path, old] of textCache) {
        if (cacheWeight <= CACHE_BUDGET) break;
        textCache.delete(path);
        cacheWeight -= old.weight;
      }
    }
    return blocks;
  } catch {
    return [];
  }
}

function describeLocation(
  location: SearchLocation,
  file: SearchFile,
  blockNumber: number
): [string, string, number] {
  switch (location.kind) {
    case "spreadsheet": {
      let column = "";
      for (let n = location.column; n > 0; n = Math.floor((n - 1) / 26))
        column = String.fromCharCode(65 + ((n - 1) % 26)) + column;
      return ["表格", location.sheet + "!" + column + location.row, location.row];
    }
    case "pdf":
      return ["PDF", `第 ${location.page} 页`, location.page];
    case "word":
      return ["Word", `第 ${location.block} 段`, location.block];
    case "ppt":
      return ["PPT", `第 ${location.slide} 页`, location.slide];
    case "mindmap":
      return ["思维导图", `节点 ${location.nodeId}`, blockNumber];
    case "audio":
      return ["音视频", `${Math.floor(location.seconds)}s`, Math.floor(location.seconds)];
    case "line":
      return [
        isChartFileName(file.name)
          ? "图表"
          : file.ext === ".vtt" || file.ext === ".srt"
            ? "字幕稿"
            : file.ext === ".txt"
              ? "文档"
              : "Markdown",
        `第 ${location.line} 行`,
        location.line,
      ];
  }
}

export async function searchWorkspaceRichDocs(
  projectRoot: string,
  rawQuery: string,
  options: Pick<ProjectContentSearchOptions, "regex" | "glob" | "caseSensitive"> & {
    onlyBinaryOffice?: boolean;
    maxHits?: number;
    maxHitsPerFile?: number;
    files?: SearchFile[];
    signal?: AbortSignal;
  } = {}
): Promise<RichDocSearchHit[]> {
  const query = rawQuery.trim();
  const limit = options.maxHits ?? 24;
  const perFile = options.maxHitsPerFile ?? limit;
  if (!query || limit <= 0 || perFile <= 0) return [];
  const matcher = createSearchPattern(query, options);
  const glob = createGlobFilter(options.glob);

  const hits: RichDocSearchHit[] = [];
  const isCandidate = options.onlyBinaryOffice ? isBinaryOfficeOrRichFile : isRichIndexableFile;
  const files =
    options.files ?? (await listSearchFiles(projectRoot, { accept: isCandidate, signal: options.signal }));
  for (const file of files) {
    if (options.signal?.aborted) return [];
    if (!isCandidate(file.name, file.ext) || !glob(file)) continue;
    let fileHits = 0;
    const blocks = await cachedBlocks(file);
    for (const [index, block] of blocks.entries()) {
      if (fileHits >= perFile) break;
      for (const hit of block.text.matchAll(matcher)) {
        const location =
          block.location.kind === "line"
            ? { ...block.location, column: hit.index + 1, length: hit[0].length }
            : block.location;
        const [kindLabel, locator, line] = describeLocation(location, file, index + 1);
        const excerpt = matchExcerpt(block.text, hit.index, hit.index + hit[0].length);
        hits.push({
          name: file.name,
          filePath: file.path,
          relativePath: file.relativePath,
          kindLabel,
          locator,
          location,
          line,
          column: hit.index + 1,
          snippet: excerpt.text,
          matchStart: excerpt.matchStart,
          matchEnd: excerpt.matchEnd,
        });
        if (hits.length >= limit) return hits;
        if (++fileHits >= perFile) break;
      }
    }
  }
  return hits;
}

export function groupRichHitsForProjectSearch(hits: RichDocSearchHit[]): ProjectContentSearchFileGroup[] {
  const byFile = new Map<string, ProjectContentSearchFileGroup>();
  for (const hit of hits) {
    let group = byFile.get(hit.filePath);
    if (!group) {
      group = { filePath: hit.filePath, relativePath: hit.relativePath, matches: [] };
      byFile.set(hit.filePath, group);
    }
    const prefix = "[" + hit.locator + "] ";
    group.matches.push({
      line: hit.line,
      column: hit.column,
      text: prefix + hit.snippet,
      location: hit.location,
      matchStart: prefix.length + hit.matchStart,
      matchEnd: prefix.length + hit.matchEnd,
    });
  }
  return [...byFile.values()];
}

export function clearRichTextSearchCache(): void {
  textCache.clear();
  cacheWeight = 0;
}

export { join } from "node:path";
