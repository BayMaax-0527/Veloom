import { extname } from "node:path";
import {
  readStructuredDocument,
  type DocumentReadOptions,
  type StructuredDocumentReadResult,
} from "@veloom/shared/DocumentReader.js";
import { expandScopedPageRanges, normalizeDocScope } from "@veloom/shared/ScopedAttachmentHelpers.js";
import type { PdfRegionRect, PromptAttachmentDocScope } from "@veloom/shared/Types.js";

const SPREADSHEET_EXTS = new Set([".xlsx", ".xlsm", ".xls", ".csv", ".tsv"]);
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
  ".eml",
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
    const intervals = expandScopedPageRanges(scope);
    const effectiveIntervals: Array<[number, number] | null> = intervals.length > 0 ? intervals : [null];
    const results: StructuredDocumentReadResult[] = [];
    let pinnedRevision = params.revision;

    for (const interval of effectiveIntervals) {
      const layerForInterval: DocumentReadOptions["layer"] =
        params.textOnly || (ext === ".pdf" && scope.regionRect) ? "text" : baseLayer;
      const res = await readStructuredDocument({
        filePath: params.filePath,
        revision: pinnedRevision,
        imageRevisions: params.imageRevisions,
        ...(interval ? { startPage: interval[0], endPage: interval[1] } : {}),
        layer: layerForInterval,
        mode: "read",
        authorizeImage: params.authorizeImage,
        signal: params.signal,
      });
      pinnedRevision = res.revision;
      results.push(res);
    }

    const first = results[0]!;
    const mergedText = results
      .map((r) => r.text)
      .filter(Boolean)
      .join("\n\n");
    const seenImageIds = new Set<string>();
    const mergedImages = results.flatMap((r) =>
      r.images.filter((img) => {
        if (seenImageIds.has(img.imageId)) return false;
        seenImageIds.add(img.imageId);
        return true;
      })
    );
    const mergedUnavailable = results.flatMap((r) => r.unavailable);
    const mergedRemaining = results.flatMap((r) => r.remaining);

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
      remaining: mergedRemaining,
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
      layer: baseLayer,
      mode: "read",
      authorizeImage: params.authorizeImage,
      signal: params.signal,
    });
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
