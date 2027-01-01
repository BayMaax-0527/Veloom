import { extname } from "node:path";
import {
  readStructuredDocument,
  type DocumentReadOptions,
  type StructuredDocumentReadResult,
} from "@veloom/shared/DocumentReader.js";
import {
  expandScopedPageRanges,
  normalizeDocScope,
  MAX_SCOPED_PAGE_INTERVALS,
} from "@veloom/shared/ScopedAttachmentHelpers.js";
import type { PdfRegionRect, PromptAttachmentDocScope } from "@veloom/shared/Types.js";

const SPREADSHEET_EXTS = new Set([".xlsx", ".xlsm", ".xls", ".csv", ".tsv"]);
export { MAX_SCOPED_PAGE_INTERVALS };
export const MAX_SCOPED_AGGREGATE_CHARS = 120_000;
export const MAX_SCOPED_AGGREGATE_IMAGES = 12;
const BINARY_NON_TEXT_EXTS = new Set([
  ".pdf",
  ".pptx",
  ".ppt",
  ".docx",
  ".doc",
  ".xlsx",
  ".xlsm",
  ".xls",
  ".csv",
  ".tsv",
  ".zip",
  ".vmap",
  ".vchart",
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".heic",
  ".heif",
]);

function toReaderRegion(rect: PdfRegionRect): NonNullable<DocumentReadOptions["region"]> | undefined {
  const x = Math.max(0, Math.min(0.999, rect.x));
  const y = Math.max(0, Math.min(0.999, rect.y));
  const maxW = Math.max(0, 1 - x);
  const maxH = Math.max(0, 1 - y);
  const width = Math.min(rect.w, maxW);
  const height = Math.min(rect.h, maxH);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return undefined;
  }
  return { x, y, width, height };
}

function normalizeSpreadsheetSelectors(
  ext: string,
  scope: PromptAttachmentDocScope
): { sheet?: string; range?: string } {
  const rawRange = scope.range?.trim();
  const rawSheet = scope.sheet?.trim();
  if (ext === ".csv" || ext === ".tsv") {
    const validDelimSheet =
      rawSheet && (rawSheet.toUpperCase() === "CSV" || rawSheet.toUpperCase() === "TSV")
        ? rawSheet
        : undefined;
    return {
      ...(validDelimSheet ? { sheet: validDelimSheet } : {}),
      ...(rawRange ? { range: rawRange } : {}),
    };
  }
  if (rawRange?.includes("!")) {
    return { range: rawRange };
  }
  return {
    ...(rawSheet ? { sheet: rawSheet } : {}),
    ...(rawRange ? { range: rawRange } : {}),
  };
}

export interface ReadScopedDocumentParams {
  filePath: string;
  scope: PromptAttachmentDocScope;
  revision?: string;
  imageRevisions?: Record<string, string>;
  authorizeImage?: DocumentReadOptions["authorizeImage"];
  signal?: AbortSignal;
  /** When true, reads text layer only (e.g. `formatFileAttachmentPromptRef`). */
  textOnly?: boolean;
}

/**
 * Pure desktop leaf helper mapping a structured `PromptAttachmentDocScope` directly onto
 * `readStructuredDocument` native selectors (`startPage`/`endPage`, minimal contiguous intervals
 * for non-contiguous `pages`, `sheet`/`range`, `startParagraph`/`endParagraph`, `startLine`/`endLine`,
 * and PDF `region` crop).
 */
export async function readScopedStructuredDocument(
  params: ReadScopedDocumentParams
): Promise<StructuredDocumentReadResult> {
  const scope = normalizeDocScope(params.scope);
  const ext = extname(params.filePath).toLowerCase();
  const baseLayer: DocumentReadOptions["layer"] = params.textOnly ? "text" : "auto";

  if (ext === ".pdf" || ext === ".pptx" || ext === ".ppt") {
    // Read large sparse selections in one parse. Retain original page and
    // image numbers rather than reopening the document for each interval.
    const selectedPages = scope.pageRanges?.flatMap(([start, end]) =>
      Array.from({ length: end - start + 1 }, (_, i) => start + i)
    );
    const allIntervals: [number, number][] = selectedPages?.length
      ? [[selectedPages[0]!, selectedPages[selectedPages.length - 1]!]]
      : expandScopedPageRanges(scope);
    const cappedIntervals =
      allIntervals.length > MAX_SCOPED_PAGE_INTERVALS
        ? allIntervals.slice(0, MAX_SCOPED_PAGE_INTERVALS)
        : allIntervals;
    const omittedIntervals =
      allIntervals.length > MAX_SCOPED_PAGE_INTERVALS ? allIntervals.slice(MAX_SCOPED_PAGE_INTERVALS) : [];
    const effectiveIntervals: Array<[number, number] | null> =
      cappedIntervals.length > 0 ? cappedIntervals : [null];
    const results: StructuredDocumentReadResult[] = [];
    const textChunks: string[] = [];
    const seenImageIds = new Set<string>();
    const mergedImages: StructuredDocumentReadResult["images"] = [];
    const mergedUnavailable: string[] = [];
    const mergedRemaining: string[] = [];
    let accumulatedChars = 0;
    let pinnedRevision = params.revision;

    for (let idx = 0; idx < effectiveIntervals.length; idx += 1) {
      const interval = effectiveIntervals[idx]!;
      if (accumulatedChars >= MAX_SCOPED_AGGREGATE_CHARS) {
        if (interval) {
          mergedRemaining.push(
            interval[0] === interval[1]
              ? `第 ${interval[0]} 页（超出局部引用字符上限，已省略）`
              : `第 ${interval[0]}-${interval[1]} 页（超出局部引用字符上限，已省略）`
          );
        }
        continue;
      }
      const imageBudgetLeft = Math.max(0, MAX_SCOPED_AGGREGATE_IMAGES - mergedImages.length);
      const layerForInterval: DocumentReadOptions["layer"] =
        params.textOnly || (ext === ".pdf" && scope.regionRect) || imageBudgetLeft === 0 ? "text" : baseLayer;
      const res = await readStructuredDocument({
        filePath: params.filePath,
        revision: pinnedRevision,
        imageRevisions: params.imageRevisions,
        ...(interval ? { startPage: interval[0], endPage: interval[1] } : {}),
        layer: layerForInterval,
        selectedPages,
        textRegion: ext === ".pdf" ? scope.regionRect : undefined,
        mode: "read",
        authorizeImage: params.authorizeImage,
        signal: params.signal,
      });
      pinnedRevision = res.revision;
      results.push(res);
      if (res.text) {
        const remainingBudget = MAX_SCOPED_AGGREGATE_CHARS - accumulatedChars;
        if (res.text.length <= remainingBudget) {
          textChunks.push(res.text);
          accumulatedChars += res.text.length;
        } else {
          textChunks.push(res.text.slice(0, remainingBudget));
          accumulatedChars = MAX_SCOPED_AGGREGATE_CHARS;
          mergedRemaining.push("局部引用正文超过安全字符上限，已截断");
        }
      }
      for (const img of res.images) {
        if (seenImageIds.has(img.imageId)) continue;
        if (mergedImages.length >= MAX_SCOPED_AGGREGATE_IMAGES) {
          mergedRemaining.push("局部引用图片数量超过安全上限，已省略其余页图");
          break;
        }
        seenImageIds.add(img.imageId);
        mergedImages.push(img);
      }
      mergedUnavailable.push(...res.unavailable);
      mergedRemaining.push(...res.remaining);
    }

    if (omittedIntervals.length > 0) {
      mergedRemaining.push(
        `已按最多 ${MAX_SCOPED_PAGE_INTERVALS} 个不连续页码区间读取，省略其余 ${omittedIntervals.length} 个区间`
      );
    }

    const first = results[0]!;
    const mergedText = textChunks.filter(Boolean).join("\n\n");

    if (ext === ".pdf" && scope.regionRect && !params.textOnly) {
      const targetPage = scope.startPage ?? scope.pages?.[0] ?? 1;
      const readerRegion = toReaderRegion(scope.regionRect);
      if (readerRegion) {
        try {
          const cropped = await readStructuredDocument({
            filePath: params.filePath,
            revision: first.revision,
            startPage: targetPage,
            endPage: targetPage,
            imageNumbers: [targetPage],
            layer: "image",
            mode: "read",
            region: readerRegion,
            signal: params.signal,
          });
          for (const img of cropped.images) {
            if (!seenImageIds.has(img.imageId)) {
              seenImageIds.add(img.imageId);
              if (mergedImages.length >= MAX_SCOPED_AGGREGATE_IMAGES) {
                mergedImages.pop();
              }
              mergedImages.unshift(img);
            }
          }
        } catch {
          params.signal?.throwIfAborted();
        }
      }
    }

    return {
      ...first,
      text: mergedText,
      returnedChars: mergedText.length,
      totalChars: results.reduce((sum, r) => sum + r.totalChars, 0),
      images: mergedImages,
      unavailable: mergedUnavailable,
      remaining: [...new Set(mergedRemaining)],
      complete: mergedRemaining.length === 0 && mergedUnavailable.length === 0,
    };
  }

  if (SPREADSHEET_EXTS.has(ext)) {
    const selectors = normalizeSpreadsheetSelectors(ext, scope);
    return readStructuredDocument({
      filePath: params.filePath,
      revision: params.revision,
      imageRevisions: params.imageRevisions,
      ...selectors,
      selectedRows: scope.selectedRows,
      layer: baseLayer,
      mode: "read",
      authorizeImage: params.authorizeImage,
      signal: params.signal,
    });
  }

  // A text-only selection in a converted or unlocated Word preview (including
  // LibreOffice PDF-layout mode) has no native paragraph coordinates. Keep its
  // excerpt without silently dumping the whole document.
  if (
    (scope.kind === "word" || (ext === ".docx" && scope.kind === "pdf")) &&
    scope.excerpt &&
    (scope.startParagraph === undefined || ext !== ".docx")
  ) {
    const identity = await readStructuredDocument({
      filePath: params.filePath,
      revision: params.revision,
      mode: "catalog",
      signal: params.signal,
    });
    return { ...identity, text: "", returnedChars: 0, images: [] };
  }
  if (ext === ".docx") {
    return readStructuredDocument({
      filePath: params.filePath,
      revision: params.revision,
      imageRevisions: params.imageRevisions,
      ...(scope.startParagraph !== undefined
        ? {
            startParagraph: scope.startParagraph,
            endParagraph: scope.endParagraph ?? scope.startParagraph,
          }
        : {}),
      layer: baseLayer,
      mode: "read",
      authorizeImage: params.authorizeImage,
      signal: params.signal,
    });
  }

  if (ext === ".vchart" && scope.kind === "text" && scope.excerpt && scope.startLine === undefined) {
    const identity = await readStructuredDocument({
      filePath: params.filePath,
      revision: params.revision,
      mode: "catalog",
      signal: params.signal,
    });
    return { ...identity, text: scope.excerpt, returnedChars: scope.excerpt.length, images: [] };
  }

  const isTextReadable =
    !BINARY_NON_TEXT_EXTS.has(ext) && !params.filePath.toLowerCase().endsWith(".mindmap.json");
  return readStructuredDocument({
    filePath: params.filePath,
    revision: params.revision,
    imageRevisions: params.imageRevisions,
    ...(isTextReadable && scope.startLine !== undefined
      ? {
          startLine: scope.startLine,
          endLine: scope.endLine ?? scope.startLine,
        }
      : {}),
    layer: baseLayer,
    mode: "read",
    authorizeImage: params.authorizeImage,
    signal: params.signal,
  });
}
