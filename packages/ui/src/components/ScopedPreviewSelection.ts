import type { FileEntry, PdfRegionRect, PromptAttachment, PromptAttachmentDocScope } from "@veloom/shared";
import {
  hashStableScopeValue,
  expandScopedPageRanges,
  MAX_SCOPED_ATTACHMENT_PAGES,
  MAX_SCOPED_PAGE_INTERVALS,
} from "@veloom/shared/ScopedAttachmentHelpers.js";
import { t } from "@veloom/shared/I18n.js";

export type { PromptAttachmentDocScope } from "@veloom/shared";

export type ScopedPromptAttachment = PromptAttachment & {
  docScope?: PromptAttachmentDocScope;
};

export interface ActivePreviewSelectionScope {
  label: string;
  buildAttachment: () => PromptAttachment;
}

export interface NormalizedPageSelection {
  sorted: number[];
  startPage?: number;
  endPage?: number;
  pages?: number[];
  pageRanges?: [number, number][];
}

export function normalizeSelectedPages(pages: ReadonlyArray<number>): NormalizedPageSelection | null {
  const unique = [...new Set(pages.filter((p) => Number.isInteger(p) && p >= 1))].sort((a, b) => a - b);
  if (unique.length === 0) return null;
  let contiguous = true;
  for (let i = 1; i < unique.length; i += 1) {
    if (unique[i]! !== unique[i - 1]! + 1) {
      contiguous = false;
      break;
    }
  }
  if (contiguous) {
    return {
      sorted: unique,
      startPage: unique[0]!,
      endPage: unique[unique.length - 1]!,
    };
  }
  const pageRanges = expandScopedPageRanges({ pages: unique });
  return unique.length > MAX_SCOPED_ATTACHMENT_PAGES || pageRanges.length > MAX_SCOPED_PAGE_INTERVALS
    ? { sorted: unique, pageRanges }
    : { sorted: unique, pages: unique };
}

export function updateThumbnailPageSelection(params: {
  prev: ReadonlyArray<number>;
  anchorPage: number | null;
  currentPage: number;
  clickedPage: number;
  orderedPages: ReadonlyArray<number>;
  shiftKey?: boolean;
  metaKey?: boolean;
  ctrlKey?: boolean;
}): { nextPages: number[]; nextAnchor: number; multiActive: boolean } {
  const { prev, anchorPage, currentPage, clickedPage, orderedPages, shiftKey, metaKey, ctrlKey } = params;
  if (shiftKey) {
    const startPage = anchorPage ?? currentPage;
    const fromIdx = orderedPages.indexOf(startPage);
    const toIdx = orderedPages.indexOf(clickedPage);
    if (fromIdx >= 0 && toIdx >= 0) {
      const lo = Math.min(fromIdx, toIdx);
      const hi = Math.max(fromIdx, toIdx);
      const slice = orderedPages.slice(lo, hi + 1);
      const sorted = [...new Set(slice)].sort((a, b) => a - b);
      return { nextPages: sorted, nextAnchor: startPage, multiActive: true };
    }
    return { nextPages: [clickedPage], nextAnchor: clickedPage, multiActive: true };
  }

  if (metaKey || ctrlKey) {
    const set = new Set(prev);
    if (set.has(clickedPage)) set.delete(clickedPage);
    else set.add(clickedPage);
    const sorted = [...set].sort((a, b) => a - b);
    return { nextPages: sorted, nextAnchor: clickedPage, multiActive: true };
  }

  return { nextPages: [], nextAnchor: clickedPage, multiActive: false };
}

export function formatDocPagesLabel(kind: "pdf" | "ppt", pages: ReadonlyArray<number>): string {
  const norm = normalizeSelectedPages(pages);
  if (!norm) return "";
  const isPpt = kind === "ppt";
  if (norm.startPage !== undefined && norm.endPage !== undefined) {
    if (norm.startPage === norm.endPage) {
      return t(isPpt ? "cm.scope.slideSingle" : "cm.scope.pageSingle", { page: norm.startPage });
    }
    return t(isPpt ? "cm.scope.slideRange" : "cm.scope.pageRange", {
      start: norm.startPage,
      end: norm.endPage,
    });
  }
  const list = norm.pages ?? norm.sorted;
  if (list.length <= 4) {
    return t(isPpt ? "cm.scope.slideList" : "cm.scope.pageList", { pages: list.join(", ") });
  }
  return t(isPpt ? "cm.scope.slideListMore" : "cm.scope.pageListMore", {
    pages: list.slice(0, 3).join(", "),
    count: list.length,
  });
}

export function buildSpreadsheetDocScope(
  range: string,
  previewText?: string,
  selectedRows?: number[]
): PromptAttachmentDocScope {
  const trimmed = (range || "").trim();
  const bangIdx = trimmed.lastIndexOf("!");
  const sheet = bangIdx > 0 ? trimmed.slice(0, bangIdx) : undefined;
  const cellRange = bangIdx > 0 ? trimmed.slice(bangIdx + 1) : trimmed || undefined;
  const excerpt = previewText?.trim().slice(0, 600) || undefined;
  return {
    kind: "spreadsheet",
    ...(sheet ? { sheet } : {}),
    ...(cellRange ? { range: cellRange } : {}),
    ...(excerpt ? { excerpt } : {}),
    ...(selectedRows?.length ? { selectedRows } : {}),
    label: selectedRows?.length
      ? t("cm.scope.sheetRows", {
          range: trimmed,
          rows: selectedRows.slice(0, 8).join(", ") + (selectedRows.length > 8 ? "…" : ""),
        })
      : trimmed || cellRange || "Selection",
  };
}

export function buildPdfAnchorDocScope(opts: {
  pageNumber: number;
  regionRect?: PdfRegionRect;
  extractedText?: string;
}): PromptAttachmentDocScope {
  const page = Math.max(1, Math.round(opts.pageNumber));
  const excerpt = opts.extractedText?.trim().slice(0, 600) || undefined;
  const label = opts.regionRect ? t("cm.scope.pdfPageRegion", { page }) : t("cm.scope.pageSingle", { page });
  return {
    kind: "pdf",
    startPage: page,
    endPage: page,
    ...(opts.regionRect ? { regionRect: opts.regionRect } : {}),
    ...(excerpt ? { excerpt } : {}),
    label,
  };
}

export function buildPdfPagesDocScope(pages: ReadonlyArray<number>): PromptAttachmentDocScope | null {
  const norm = normalizeSelectedPages(pages);
  if (!norm) return null;
  return {
    kind: "pdf",
    ...(norm.startPage !== undefined ? { startPage: norm.startPage, endPage: norm.endPage } : {}),
    ...(norm.pages ? { pages: norm.pages } : {}),
    ...(norm.pageRanges ? { pageRanges: norm.pageRanges } : {}),
    label: formatDocPagesLabel("pdf", norm.sorted),
  };
}

export function buildWordDocScope(opts: {
  blockIndex?: number;
  endParagraph?: number;
  blockType?: "paragraph" | "heading" | "table" | "list";
  selectedText?: string;
}): PromptAttachmentDocScope {
  const idx =
    typeof opts.blockIndex === "number" && Number.isFinite(opts.blockIndex) && opts.blockIndex >= 1
      ? Math.round(opts.blockIndex)
      : undefined;
  const excerpt = opts.selectedText?.trim().slice(0, 4000) || undefined;
  const end = opts.endParagraph ?? idx;
  const label =
    idx !== undefined
      ? end !== idx
        ? t("cm.scope.wordRange", { start: idx, end: end! })
        : opts.blockType === "table"
          ? t("cm.scope.wordTable", { index: idx })
          : t("cm.scope.wordPara", { index: idx })
      : t("cm.scope.wordSelection");
  return {
    kind: "word",
    ...(idx !== undefined ? { startParagraph: idx, endParagraph: end } : {}),
    ...(excerpt ? { excerpt } : {}),
    label,
  };
}

export function buildPptAnchorDocScope(opts: {
  slideNumber: number;
  regionRect?: PdfRegionRect;
  selectedText?: string;
  isBlock?: boolean;
}): PromptAttachmentDocScope {
  const page = Math.max(1, Math.round(opts.slideNumber));
  const excerpt = opts.selectedText?.trim().slice(0, 600) || undefined;
  const label = opts.isBlock ? t("cm.scope.slideBlock", { page }) : t("cm.scope.slideSingle", { page });
  return {
    kind: "ppt",
    startPage: page,
    endPage: page,
    ...(opts.regionRect ? { regionRect: opts.regionRect } : {}),
    ...(excerpt ? { excerpt } : {}),
    label,
  };
}

export function buildPptSlidesDocScope(slideNumbers: ReadonlyArray<number>): PromptAttachmentDocScope | null {
  const norm = normalizeSelectedPages(slideNumbers);
  if (!norm) return null;
  return {
    kind: "ppt",
    ...(norm.startPage !== undefined ? { startPage: norm.startPage, endPage: norm.endPage } : {}),
    ...(norm.pages ? { pages: norm.pages } : {}),
    ...(norm.pageRanges ? { pageRanges: norm.pageRanges } : {}),
    label: formatDocPagesLabel("ppt", norm.sorted),
  };
}

const MAX_BOUNDED_ATTACHMENT_ID_LEN = 480;

export function buildBoundedFileAttachmentId(
  filePath: string,
  suffixTag?: "scope" | "nodes",
  rawSuffix?: string
): string {
  if (!suffixTag || !rawSuffix) {
    const direct = `file:${filePath}`;
    if (direct.length <= MAX_BOUNDED_ATTACHMENT_ID_LEN) return direct;
    return `file:h:${hashStableScopeValue(filePath)}:${filePath.slice(-120)}`;
  }
  const direct = `file:${filePath}#${suffixTag}:${rawSuffix}`;
  if (direct.length <= MAX_BOUNDED_ATTACHMENT_ID_LEN) return direct;
  const hashedSuffix = `h:${hashStableScopeValue(rawSuffix)}`;
  const withHashedSuffix = `file:${filePath}#${suffixTag}:${hashedSuffix}`;
  if (withHashedSuffix.length <= MAX_BOUNDED_ATTACHMENT_ID_LEN) return withHashedSuffix;
  return `file:h:${hashStableScopeValue(filePath)}#${suffixTag}:${hashedSuffix}`;
}

export function docScopeKey(scope?: PromptAttachmentDocScope): string {
  if (!scope) return "";
  const parts: string[] = [scope.kind];
  let hasLocator = false;
  if (scope.sheet) {
    parts.push(`s:${scope.sheet}`);
    hasLocator = true;
  }
  if (scope.range) {
    parts.push(`r:${scope.range}`);
    hasLocator = true;
  }
  if (scope.selectedRows?.length) parts.push(`rows:${hashStableScopeValue(scope.selectedRows.join(","))}`);
  if (scope.startPage !== undefined || scope.endPage !== undefined) {
    parts.push(`p:${scope.startPage ?? ""}-${scope.endPage ?? ""}`);
    hasLocator = true;
  }
  if (scope.pageRanges?.length) {
    parts.push(`intervals:${hashStableScopeValue(scope.pageRanges.join(";"))}`);
    hasLocator = true;
  }
  if (scope.pages?.length) {
    const sortedPages = [...new Set(scope.pages)].sort((a, b) => a - b);
    const pagesRaw = sortedPages.join(",");
    parts.push(`ps:${pagesRaw.length > 96 ? `h:${hashStableScopeValue(pagesRaw)}` : pagesRaw}`);
    hasLocator = true;
  }
  if (scope.startParagraph !== undefined || scope.endParagraph !== undefined) {
    parts.push(`pa:${scope.startParagraph ?? ""}-${scope.endParagraph ?? ""}`);
    hasLocator = true;
  }
  if (scope.startLine !== undefined || scope.endLine !== undefined) {
    parts.push(`ln:${scope.startLine ?? ""}-${scope.endLine ?? ""}`);
    hasLocator = true;
  }
  if (scope.regionRect) {
    const { x, y, w, h } = scope.regionRect;
    parts.push(`box:${[x, y, w, h].map((n) => n.toFixed(4)).join(",")}`);
    hasLocator = true;
  }
  if ((!hasLocator || scope.kind === "word") && scope.excerpt?.trim()) {
    parts.push(`ex:${hashStableScopeValue(scope.excerpt.trim())}`);
  }
  return parts.join("|");
}

export function getAttachmentDocScope(att: PromptAttachment): PromptAttachmentDocScope | undefined {
  return (att as ScopedPromptAttachment).docScope;
}

export function buildScopedFileAttachment(
  entry: Pick<FileEntry, "name" | "path" | "relativePath">,
  scope: PromptAttachmentDocScope
): ScopedPromptAttachment {
  const key = docScopeKey(scope);
  return {
    id: buildBoundedFileAttachmentId(entry.path, "scope", key),
    kind: "file",
    name: entry.name,
    path: entry.path,
    relativePath: entry.relativePath,
    docScope: scope,
  };
}

export function buildMindMapBranchAttachment(
  entry: Pick<FileEntry, "name" | "path" | "relativePath">,
  nodeIds: ReadonlyArray<string>
): PromptAttachment {
  const uniqueIds = [...new Set(nodeIds.filter((id) => typeof id === "string" && id.trim().length > 0))];
  return {
    id:
      uniqueIds.length > 0
        ? buildBoundedFileAttachmentId(entry.path, "nodes", uniqueIds.join(","))
        : buildBoundedFileAttachmentId(entry.path),
    kind: "file",
    name: entry.name,
    path: entry.path,
    relativePath: entry.relativePath,
    ...(uniqueIds.length > 0 ? { nodeIds: uniqueIds } : {}),
  };
}
