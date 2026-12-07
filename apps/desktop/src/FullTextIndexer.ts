import { readFile, stat } from "node:fs/promises";
import { extname, join, relative } from "node:path";
import { isMindMapFileName, isOfficeDocExt, isSpreadsheetExt } from "../../../packages/shared/src/AttachmentTypes.js";
import { parseMindMapJson, serializeMindMapToPlaybook } from "../../../packages/shared/src/Mindmap.js";
import type { ProjectContentSearchFileGroup } from "../../../packages/shared/src/Types.js";
import { extractOfficePlainText } from "./OfficePreview.js";
import { formatSpreadsheetExcerpt } from "./Spreadsheet.js";
import { walkProjectFiles } from "./WorkspaceTools.js";

export interface RichDocSearchHit {
  filePath: string;
  relativePath: string;
  name: string;
  kindLabel: string;
  locator: string;
  snippet: string;
  line: number;
  column: number;
  matchStart: number;
  matchEnd: number;
}

interface CachedRichDoc {
  mtimeMs: number;
  size: number;
  lines: string[];
  kindLabel: string;
}

const MAX_INDEXABLE_BYTES = 20 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 240;
const textCache = new Map<string, CachedRichDoc>();

function pruneCache(): void {
  if (textCache.size <= MAX_CACHE_ENTRIES) return;
  const excess = textCache.size - MAX_CACHE_ENTRIES;
  let count = 0;
  for (const key of textCache.keys()) {
    textCache.delete(key);
    if (++count >= excess) break;
  }
}

export function isRichIndexableFile(name: string, ext: string): boolean {
  const lower = ext.toLowerCase();
  return (
    isOfficeDocExt(lower) ||
    isSpreadsheetExt(lower) ||
    isMindMapFileName(name) ||
    lower === ".md" ||
    lower === ".markdown" ||
    lower === ".txt"
  );
}

export function isBinaryOfficeOrRichFile(name: string, ext: string): boolean {
  const lower = ext.toLowerCase();
  return isOfficeDocExt(lower) || isSpreadsheetExt(lower) || isMindMapFileName(name);
}

function classifyKindLabel(name: string, ext: string): string {
  const lower = ext.toLowerCase();
  if (lower === ".pdf") return "PDF";
  if (lower === ".docx" || lower === ".doc") return "Word";
  if (lower === ".pptx" || lower === ".ppt") return "PPT";
  if (lower === ".xlsx" || lower === ".xls" || lower === ".csv") return "表格";
  if (isMindMapFileName(name)) return "思维导图";
  if (lower === ".md" || lower === ".markdown") return "Markdown";
  return "文档";
}

async function extractLinesForFile(filePath: string, name: string, ext: string): Promise<CachedRichDoc | null> {
  let info;
  try {
    info = await stat(filePath);
  } catch {
    return null;
  }
  if (!info.isFile() || info.size === 0 || info.size > MAX_INDEXABLE_BYTES) return null;

  const cached = textCache.get(filePath);
  if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
    return cached;
  }

  const lower = ext.toLowerCase();
  const kindLabel = classifyKindLabel(name, lower);
  let text = "";

  try {
    if (isOfficeDocExt(lower)) {
      const extracted = await extractOfficePlainText(filePath, 160_000);
      text = extracted?.text ?? "";
    } else if (isSpreadsheetExt(lower)) {
      text = (await formatSpreadsheetExcerpt(filePath, 120_000)) ?? "";
    } else if (isMindMapFileName(name)) {
      const raw = await readFile(filePath, "utf8");
      const doc = parseMindMapJson(raw);
      text = doc ? serializeMindMapToPlaybook(doc) : raw;
    } else {
      text = (await readFile(filePath, "utf8")).slice(0, 200_000);
    }
  } catch {
    return null;
  }

  const lines = text
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean);

  const entry: CachedRichDoc = { mtimeMs: info.mtimeMs, size: info.size, lines, kindLabel };
  textCache.set(filePath, entry);
  pruneCache();
  return entry;
}

function detectLocator(lines: string[], matchIndex: number, fallbackKind: string): string {
  for (let i = matchIndex; i >= Math.max(0, matchIndex - 25); i--) {
    const line = lines[i];
    if (/^(?:第\s*\d+\s*页|Page\s+\d+|Slide\s+\d+|第\s*\d+\s*张|##\s*工作表|###?\s+)/i.test(line)) {
      return line.replace(/^#+\s*/, "").slice(0, 48);
    }
  }
  return `${fallbackKind} · 第 ${matchIndex + 1} 段`;
}

export async function searchWorkspaceRichDocs(
  projectRoot: string,
  rawQuery: string,
  options: {
    onlyBinaryOffice?: boolean;
    caseSensitive?: boolean;
    maxHits?: number;
    maxHitsPerFile?: number;
  } = {}
): Promise<RichDocSearchHit[]> {
  const query = rawQuery.trim();
  if (!query) return [];

  const maxHits = Math.max(5, Math.min(options.maxHits ?? 24, 120));
  const maxPerFile = Math.max(1, Math.min(options.maxHitsPerFile ?? 4, 20));
  const needle = options.caseSensitive ? query : query.toLowerCase();

  const files = await walkProjectFiles(projectRoot);
  const candidates = files.filter((f) =>
    options.onlyBinaryOffice ? isBinaryOfficeOrRichFile(f.name, f.ext) : isRichIndexableFile(f.name, f.ext)
  );

  const hits: RichDocSearchHit[] = [];

  for (const file of candidates) {
    if (hits.length >= maxHits) break;
    const extracted = await extractLinesForFile(file.path, file.name, file.ext || extname(file.name));
    if (!extracted) continue;

    let fileHits = 0;
    for (let i = 0; i < extracted.lines.length; i++) {
      if (hits.length >= maxHits || fileHits >= maxPerFile) break;
      const line = extracted.lines[i];
      const hay = options.caseSensitive ? line : line.toLowerCase();
      const pos = hay.indexOf(needle);
      if (pos < 0) continue;

      const start = Math.max(0, pos - 48);
      const end = Math.min(line.length, pos + query.length + 110);
      const prefix = start > 0 ? "…" : "";
      const suffix = end < line.length ? "…" : "";
      const snippet = `${prefix}${line.slice(start, end)}${suffix}`;
      const matchStart = prefix.length + (pos - start);
      const matchEnd = matchStart + query.length;

      hits.push({
        filePath: file.path,
        relativePath: file.relativePath || relative(projectRoot, file.path),
        name: file.name,
        kindLabel: extracted.kindLabel,
        locator: detectLocator(extracted.lines, i, extracted.kindLabel),
        snippet,
        line: i + 1,
        column: pos + 1,
        matchStart,
        matchEnd,
      });
      fileHits += 1;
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
    group.matches.push({
      line: hit.line,
      column: hit.column,
      text: `[${hit.locator}] ${hit.snippet}`,
      matchStart: hit.locator.length + 3 + hit.matchStart,
      matchEnd: hit.locator.length + 3 + hit.matchEnd,
    });
  }
  return Array.from(byFile.values());
}

export function clearRichTextSearchCache(): void {
  textCache.clear();
}

export { join };
