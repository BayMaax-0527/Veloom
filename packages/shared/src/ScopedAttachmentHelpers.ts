import type { PromptAttachment, PromptAttachmentDocScope } from "./CoreTypes.js";
import type { PdfRegionRect } from "./WorkspaceTypes.js";

export const MAX_SCOPED_ATTACHMENT_PAGES = 64;
export const MAX_SCOPED_PAGE_INTERVALS = 8;
export const MAX_SCOPED_ATTACHMENT_EXCERPT_CHARS = 4_000;
export const MAX_SCOPED_ATTACHMENT_LABEL_CHARS = 256;
export const MAX_SCOPED_ATTACHMENT_SHEET_CHARS = 256;
export const MAX_SCOPED_ATTACHMENT_RANGE_CHARS = 128;

export interface NormalizedScopedPages {
  startPage?: number;
  endPage?: number;
  pages?: number[];
}

/**
 * Normalizes an arbitrary list of 1-based page/slide numbers:
 * - Filters to positive safe integers, deduplicates, sorts ascending, and caps at 64 entries.
 * - Contiguous sequences (e.g. `[12, 13, 14]`) collapse to `{ startPage: 12, endPage: 14 }`.
 * - Single pages (`[7]`) collapse to `{ startPage: 7, endPage: 7 }`.
 * - Non-contiguous sets (e.g. `[2, 5, 6]`) remain `{ pages: [2, 5, 6] }`.
 */
export function normalizeScopedPages(rawPages: readonly number[]): NormalizedScopedPages {
  const unique = Array.from(
    new Set(rawPages.map((n) => Math.trunc(n)).filter((n) => Number.isSafeInteger(n) && n >= 1))
  )
    .sort((a, b) => a - b)
    .slice(0, MAX_SCOPED_ATTACHMENT_PAGES);

  if (unique.length === 0) return {};
  const first = unique[0]!;
  const last = unique[unique.length - 1]!;
  if (last - first + 1 === unique.length) {
    return { startPage: first, endPage: last };
  }
  return { pages: unique };
}

/**
 * Expands a `PromptAttachmentDocScope`'s page selection (`pages` or `startPage`/`endPage`)
 * into minimal sorted contiguous `[from, to]` intervals (1-based, inclusive).
 */
export function expandScopedPageRanges(
  scope: Pick<PromptAttachmentDocScope, "startPage" | "endPage" | "pages" | "pageRanges">
): Array<[number, number]> {
  if (scope.pageRanges?.length) return scope.pageRanges;
  if (Array.isArray(scope.pages) && scope.pages.length > 0) {
    const sorted = Array.from(
      new Set(scope.pages.map((n) => Math.trunc(n)).filter((n) => Number.isSafeInteger(n) && n >= 1))
    ).sort((a, b) => a - b);
    if (sorted.length === 0) return [];
    const intervals: Array<[number, number]> = [];
    let start = sorted[0]!;
    let prev = start;
    for (let i = 1; i < sorted.length; i += 1) {
      const cur = sorted[i]!;
      if (cur === prev + 1) {
        prev = cur;
      } else {
        intervals.push([start, prev]);
        start = cur;
        prev = cur;
      }
    }
    intervals.push([start, prev]);
    return intervals;
  }
  const hasStart =
    typeof scope.startPage === "number" && Number.isSafeInteger(scope.startPage) && scope.startPage >= 1;
  const hasEnd =
    typeof scope.endPage === "number" && Number.isSafeInteger(scope.endPage) && scope.endPage >= 1;
  if (!hasStart && !hasEnd) return [];
  const rawStart = hasStart ? scope.startPage! : scope.endPage!;
  const rawEnd = hasEnd ? scope.endPage! : scope.startPage!;
  const from = Math.min(rawStart, rawEnd);
  const to = Math.max(rawStart, rawEnd);
  return [[from, to]];
}

export function validPageRanges(ranges: [number, number][]) {
  return ranges.every(
    ([start, end], index) =>
      Number.isSafeInteger(start) &&
      start >= 1 &&
      Number.isSafeInteger(end) &&
      end >= 1 &&
      start <= end &&
      (index === 0 || start > ranges[index - 1]![1])
  );
}

// PDF.js may combine words on a single line into one text item. Sample
// the glyph centres in viewport coordinates instead of returning an entire
// line whose origin lies inside a small selection.
export function pdfTextInBox(
  item: { str: string; width: number; dir: string },
  transform: number[],
  viewport: { width: number; height: number; scale: number },
  rect: PdfRegionRect
) {
  const [a, b, c, d, x, y] = transform as [number, number, number, number, number, number];
  const advance = (item.width * viewport.scale) / (Math.hypot(a, b) || 1);
  const chars = Array.from(item.str);
  return chars
    .filter((_, index) => {
      const p = (index + 0.5) / chars.length;
      const delta = advance * (item.dir === "rtl" ? 1 - p : p);
      const px = (x + c * 0.35 + a * delta) / viewport.width;
      const py = (y + d * 0.35 + b * delta) / viewport.height;
      return px >= rect.x && px <= rect.x + rect.w && py >= rect.y && py <= rect.y + rect.h;
    })
    .join("");
}

export function hashStableScopeValue(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch + i;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

function clampRectCoord(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(1, Math.round(v * 10_000) / 10_000));
}

function normalizeRegionRect(rect?: PdfRegionRect): PdfRegionRect | undefined {
  if (!rect) return undefined;
  const x = clampRectCoord(rect.x);
  const y = clampRectCoord(rect.y);
  const w = clampRectCoord(Math.min(rect.w, 1 - x));
  const h = clampRectCoord(Math.min(rect.h, 1 - y));
  if (w <= 0 || h <= 0) return undefined;
  return { x, y, w, h };
}

function normalizePositivePair(start?: number, end?: number): { start?: number; end?: number } {
  const validStart =
    typeof start === "number" && Number.isSafeInteger(start) && start >= 1 ? start : undefined;
  const validEnd = typeof end === "number" && Number.isSafeInteger(end) && end >= 1 ? end : undefined;
  if (validStart === undefined && validEnd === undefined) return {};
  const lo = Math.min(validStart ?? validEnd!, validEnd ?? validStart!);
  const hi = Math.max(validStart ?? validEnd!, validEnd ?? validStart!);
  return { start: lo, end: hi };
}

/**
 * Produces a clean canonical `PromptAttachmentDocScope` with contiguous page folding,
 * ordered bounds, clamped `regionRect`, and trimmed bounded strings.
 */
export function normalizeDocScope(scope: PromptAttachmentDocScope): PromptAttachmentDocScope {
  const out: PromptAttachmentDocScope = {
    kind: scope.kind,
    label: scope.label.trim().slice(0, MAX_SCOPED_ATTACHMENT_LABEL_CHARS) || scope.kind.toUpperCase(),
  };

  if (scope.pageRanges?.length) out.pageRanges = scope.pageRanges;
  else if (scope.pages && scope.pages.length > MAX_SCOPED_ATTACHMENT_PAGES)
    out.pageRanges = expandScopedPageRanges(scope);
  else if (Array.isArray(scope.pages) && scope.pages.length > 0) {
    const folded = normalizeScopedPages(scope.pages);
    if (folded.startPage !== undefined) out.startPage = folded.startPage;
    if (folded.endPage !== undefined) out.endPage = folded.endPage;
    if (folded.pages !== undefined) out.pages = folded.pages;
  } else {
    const pagePair = normalizePositivePair(scope.startPage, scope.endPage);
    if (pagePair.start !== undefined) out.startPage = pagePair.start;
    if (pagePair.end !== undefined) out.endPage = pagePair.end;
  }

  const cleanSheet = scope.sheet?.trim().slice(0, MAX_SCOPED_ATTACHMENT_SHEET_CHARS);
  if (cleanSheet) out.sheet = cleanSheet;
  const cleanRange = scope.range?.trim().slice(0, MAX_SCOPED_ATTACHMENT_RANGE_CHARS);
  if (cleanRange) out.range = cleanRange;
  if (scope.selectedRows?.length) {
    const normalizedRows = [
      ...new Set(scope.selectedRows.filter((r) => Number.isSafeInteger(r) && r >= 1)),
    ].sort((a, b) => a - b);
    if (normalizedRows.length > 0) out.selectedRows = normalizedRows;
  }

  const paraPair = normalizePositivePair(scope.startParagraph, scope.endParagraph);
  if (paraPair.start !== undefined) out.startParagraph = paraPair.start;
  if (paraPair.end !== undefined) out.endParagraph = paraPair.end;

  const linePair = normalizePositivePair(scope.startLine, scope.endLine);
  if (linePair.start !== undefined) out.startLine = linePair.start;
  if (linePair.end !== undefined) out.endLine = linePair.end;

  const cleanRect = normalizeRegionRect(scope.regionRect);
  if (cleanRect) out.regionRect = cleanRect;

  const cleanExcerpt = scope.excerpt?.trim().slice(0, MAX_SCOPED_ATTACHMENT_EXCERPT_CHARS);
  if (cleanExcerpt) out.excerpt = cleanExcerpt;

  return out;
}

/**
 * Deterministic canonical key for a `PromptAttachmentDocScope` used for attachment IDs and deduplication.
 */
export function buildDocScopeKey(rawScope: PromptAttachmentDocScope): string {
  const scope = normalizeDocScope(rawScope);
  const parts: string[] = [scope.kind];
  if (scope.pageRanges?.length === 1) {
    const [start, end] = scope.pageRanges[0]!;
    parts.push(end !== start ? `p=${start}-${end}` : `p=${start}`);
  } else if (scope.pageRanges?.length) parts.push(`intervals=${scope.pageRanges.join(";")}`);
  else if (scope.pages?.length) {
    parts.push(`pages=${scope.pages.join(",")}`);
  } else if (scope.startPage !== undefined) {
    parts.push(
      scope.endPage !== undefined && scope.endPage !== scope.startPage
        ? `p=${scope.startPage}-${scope.endPage}`
        : `p=${scope.startPage}`
    );
  }
  if (scope.sheet) parts.push(`sheet=${scope.sheet}`);
  if (scope.range) parts.push(`range=${scope.range.toUpperCase()}`);
  if (scope.selectedRows?.length) parts.push(`rows=${scope.selectedRows.join(",")}`);
  if (scope.startParagraph !== undefined) {
    parts.push(
      scope.endParagraph !== undefined && scope.endParagraph !== scope.startParagraph
        ? `para=${scope.startParagraph}-${scope.endParagraph}`
        : `para=${scope.startParagraph}`
    );
  }
  if (scope.startLine !== undefined) {
    parts.push(
      scope.endLine !== undefined && scope.endLine !== scope.startLine
        ? `line=${scope.startLine}-${scope.endLine}`
        : `line=${scope.startLine}`
    );
  }
  if (scope.regionRect) {
    const r = scope.regionRect;
    parts.push(`rect=${r.x.toFixed(4)},${r.y.toFixed(4)},${r.w.toFixed(4)},${r.h.toFixed(4)}`);
  }
  if ((parts.length === 1 || scope.kind === "word") && scope.excerpt) {
    parts.push(`excerpt=${hashStableScopeValue(scope.excerpt)}`);
  }
  return parts.join("|");
}

/**
 * Builds a stable deduplication key for any `PromptAttachment`, distinguishing:
 * - Different `docScope` selections on the same file
 * - Different MindMap `nodeIds` selections on the same `.vmap` file
 * - Whole-file vs scoped references on the same file
 */
export function buildScopedAttachmentKey(
  att: Pick<PromptAttachment, "id" | "kind" | "path" | "nodeIds" | "docScope">
): string {
  if (att.kind === "file" && att.path) {
    if (att.docScope) {
      return `file:${att.path}::scope:${buildDocScopeKey(att.docScope)}`;
    }
    if (att.nodeIds && att.nodeIds.length > 0) {
      const sortedNodes = Array.from(new Set(att.nodeIds)).sort();
      return `file:${att.path}::nodes:${sortedNodes.join(",")}`;
    }
    return `file:${att.path}`;
  }
  return att.id;
}

export interface BuildScopedFileAttachmentInput {
  filePath: string;
  name: string;
  relativePath?: string;
  size?: number;
  isExternal?: boolean;
  fileIdentity?: string;
  docScope: PromptAttachmentDocScope;
}

/**
 * Constructs a structured scoped file `PromptAttachment` with normalized `docScope`
 * and deterministic scope-aware `id`.
 */
export function buildScopedFileAttachment(input: BuildScopedFileAttachmentInput): PromptAttachment {
  const normalizedScope = normalizeDocScope(input.docScope);
  const direct = `file:${input.filePath}::scope:${buildDocScopeKey(normalizedScope)}`;
  const id = direct.length <= 480 ? direct : `file:h:${hashStableScopeValue(direct)}`;
  return {
    id,
    kind: "file",
    name: input.name,
    path: input.filePath,
    ...(input.relativePath !== undefined ? { relativePath: input.relativePath } : {}),
    ...(input.size !== undefined ? { size: input.size } : {}),
    ...(input.isExternal !== undefined ? { isExternal: input.isExternal } : {}),
    ...(input.fileIdentity !== undefined ? { fileIdentity: input.fileIdentity } : {}),
    docScope: normalizedScope,
  };
}

/**
 * Deduplicates attachments using `buildScopedAttachmentKey` while preserving first-seen order.
 * Identical scoped references collapse to a single chip, whereas distinct scopes on the same file
 * (e.g. PDF p.3 and PDF p.10-12) remain distinct chips.
 */
export function dedupeScopedAttachments(items: readonly PromptAttachment[]): PromptAttachment[] {
  const seen = new Set<string>();
  const out: PromptAttachment[] = [];
  for (const item of items) {
    const key = buildScopedAttachmentKey(item);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

/**
 * Formats a concise human-readable scope tag fallback when `docScope.label` is absent or empty.
 */
export function formatDocScopeFallbackLabel(scope: PromptAttachmentDocScope): string {
  if (scope.label?.trim()) return scope.label.trim();
  const normalized = normalizeDocScope(scope);
  if (normalized.kind === "spreadsheet") {
    if (normalized.sheet && normalized.range) return `${normalized.sheet}!${normalized.range}`;
    return normalized.range || normalized.sheet || "Sheet";
  }
  if (normalized.kind === "pdf" || normalized.kind === "ppt") {
    if (normalized.pageRanges?.length)
      return `p.${normalized.pageRanges.map(([a, b]) => (a === b ? a : a + "–" + b)).join(",")}`;
    if (normalized.pages?.length) return `p.${normalized.pages.join(",")}`;
    if (normalized.startPage !== undefined) {
      return normalized.endPage && normalized.endPage !== normalized.startPage
        ? `p.${normalized.startPage}-${normalized.endPage}`
        : `p.${normalized.startPage}`;
    }
  }
  if (normalized.kind === "word" && normalized.startParagraph !== undefined) {
    return normalized.endParagraph && normalized.endParagraph !== normalized.startParagraph
      ? `P${normalized.startParagraph}-${normalized.endParagraph}`
      : `P${normalized.startParagraph}`;
  }
  if (normalized.kind === "text" && normalized.startLine !== undefined) {
    return normalized.endLine && normalized.endLine !== normalized.startLine
      ? `L${normalized.startLine}-${normalized.endLine}`
      : `L${normalized.startLine}`;
  }
  return normalized.kind.toUpperCase();
}
