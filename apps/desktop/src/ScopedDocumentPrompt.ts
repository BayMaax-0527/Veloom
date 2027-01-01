import { formatDocScopeFallbackLabel, normalizeDocScope } from "@veloom/shared/ScopedAttachmentHelpers.js";
import type { PdfRegionRect, PromptAttachment } from "@veloom/shared/Types.js";
import type { LocalRead } from "./CoreCaptureVision.js";
import {
  assertSameDocument,
  isAuthorizedLocalPath,
  resolveAttachmentPath,
  type DocumentAccess,
} from "./DocumentPromptAccess.js";
import { formatManifestSections, type CompiledPromptAttachment } from "./DocumentPromptExtractors.js";
import { readScopedStructuredDocument } from "./ScopedDocumentRead.js";

export { readScopedStructuredDocument, type ReadScopedDocumentParams } from "./ScopedDocumentRead.js";

function formatPct(value: number): string {
  return `${(Math.max(0, Math.min(1, value)) * 100).toFixed(1)}%`;
}

function formatRegionMetadataLine(rect: PdfRegionRect, page: number): string {
  return `[视觉框选区域: page=${page}, x=${formatPct(rect.x)}, y=${formatPct(rect.y)}, w=${formatPct(rect.w)}, h=${formatPct(rect.h)}]`;
}

/**
 * Compiles a scoped file attachment (`att.docScope`) into a concise prompt payload
 * without dumping full-document text outside the user's selected region/range/pages.
 */
export async function compileScopedFileAttachment(
  params: DocumentAccess & {
    attachment: PromptAttachment;
    readablePath: string;
    insideProject: boolean;
    displayName: string;
    heading: string;
    recognizePage?: LocalRead;
    imageIndexOffset: number;
  }
): Promise<CompiledPromptAttachment> {
  const { attachment: att, readablePath, insideProject, displayName, heading, imageIndexOffset } = params;
  const scope = normalizeDocScope(att.docScope!);
  const scopeLabel = formatDocScopeFallbackLabel(scope);

  const result = await readScopedStructuredDocument({
    filePath: readablePath,
    scope,
    revision: att.documentRef?.revision,
    imageRevisions: att.documentRef?.imageRevisions,
    authorizeImage: async (path) => {
      const target = await resolveAttachmentPath(path, params);
      if (
        !target?.info.isFile() ||
        (!insideProject && !isAuthorizedLocalPath(params.authorizedLocalPaths, target.readablePath))
      ) {
        throw new Error("图片未授权");
      }
      return target.readablePath;
    },
    signal: params.signal,
  });
  assertSameDocument(att.documentRef, result);

  const images = result.images.map(({ mimeType, dataBase64, label, imageNumber, page }) => ({
    mimeType,
    data: dataBase64,
    label,
    imageNumber,
    page,
  }));

  const ocr: string[] = [];
  if (result.kind === "pdf" && params.recognizePage) {
    const signal = params.signal ?? new AbortController().signal;
    for (const image of images) {
      signal.throwIfAborted();
      const page = image.page ?? image.imageNumber;
      try {
        const local = await params.recognizePage(Buffer.from(image.data, "base64"), false, signal);
        signal.throwIfAborted();
        if (local.text) ocr.push(`[第 ${page} 页 本机 OCR，需核对]\n${local.text}`);
        if (!local.text || local.partial) {
          result.unavailable.push(`page:${page} 本机 OCR 未识别完整，仍需核对原图`);
        }
      } catch {
        signal.throwIfAborted();
        result.unavailable.push(`page:${page} 本机 OCR 不可用，仍需核对原图`);
      }
    }
  }

  const kindLabel =
    result.kind === "pdf"
      ? "PDF 文件"
      : result.kind === "ppt"
        ? "演示文稿"
        : result.kind === "word"
          ? "办公文档"
          : result.kind === "spreadsheet"
            ? "表格文件"
            : "文件";

  const sections = formatManifestSections({
    linkedFiles: [],
    linkedLoomNotes: [],
    linkedUrls: [],
    images,
    imageStartIndex: imageIndexOffset + 1,
  });

  const targetPage = scope.startPage ?? scope.pages?.[0] ?? 1;
  const regionLine = scope.regionRect ? formatRegionMetadataLine(scope.regionRect, targetPage) : "";
  const excerptBlock = scope.excerpt ? `[用户划选摘录]\n${scope.excerpt}` : "";

  const textRef = [
    `[${heading}${kindLabel}: ${displayName} (${readablePath}) · 局部引用: ${scopeLabel}]`,
    regionLine,
    excerptBlock,
    result.text,
    ...sections,
    ...ocr,
    ...result.unavailable,
    ...result.remaining,
  ]
    .filter(Boolean)
    .join("\n\n");

  return {
    textRef,
    images,
    documentRef: { sourceId: result.sourceId, revision: result.revision },
    totalChars: result.totalChars,
    totalPages: result.totalPages,
    sheets: result.sheets,
    unavailable: result.unavailable,
    remaining: result.remaining,
  };
}
