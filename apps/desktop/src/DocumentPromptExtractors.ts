import { constants } from "node:fs";
import { createHash } from "node:crypto";
import { detectImageMime } from "@veloom/shared/DocumentVisual.js";
import { open, stat } from "node:fs/promises";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  extractLowerExt,
  formatAttachmentKindLabel,
  isChartFileName,
  isMarkdownExt,
  isMindMapFileName,
  isOfficeDocExt,
  isSpreadsheetExt,
  isTextReviewableExt,
} from "@veloom/shared/AttachmentTypes.js";
import { readStructuredDocument } from "@veloom/shared/DocumentReader.js";
import { type DocumentVersion, type DocumentAccess, resolveAttachmentPath } from "./DocumentPromptAccess.js";
import { formatByteSize, formatHomeShortPath, inferImageMimeType } from "./ChatAttachments.js";

export const MAX_ASSET_IMAGE_BYTES = 10 * 1024 * 1024;
// Per-image decode guard, independent of the number of images.
export const MAX_EXTRACTED_DOC_IMAGE_BYTES = 10 * 1024 * 1024;

export interface CompiledPromptImage {
  mimeType: string;
  data: string;
  label: string;
  imageNumber: number;
  page?: number;
}

export interface CompiledPromptAttachment {
  textRef: string;
  documentRef?: DocumentVersion;
  totalChars?: number;
  totalPages?: number;
  sheets?: string[];
  remaining?: string[];
  unavailable?: string[];
  images: CompiledPromptImage[];
}

export interface ImageCollector {
  unavailable: string[];
  skip(label: string, reason: string): null;
  images: CompiledPromptImage[];
  addDataUrl(dataUrl: string, label: string): number | null;
  addLocalPath(
    rawTarget: string,
    label: string,
    baseDir: string | null,
    alreadyResolved?: boolean
  ): Promise<number | null>;
}

export interface LinkedFileInfo {
  label: string;
  target: string;
  kindLabel: string;
  resolvedPath?: string;
  displayPath: string;
  status: "inside_project" | "authorized_external" | "missing" | "unauthorized_external";
  size?: number;
  attachedImageIndex?: number;
  excerpt?: string;
}

export interface LinkedLoomNoteInfo {
  label: string;
  target: string;
}

export interface LinkedUrlInfo {
  label: string;
  url: string;
}

const MODEL_VISION_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

export function isMindMapFilePath(filePath: string): boolean {
  return isMindMapFileName(filePath);
}

export function isMarkdownFilePath(filePath: string): boolean {
  return isMarkdownExt(extractLowerExt(filePath));
}

export function toPosix(p: string): string {
  return p.replaceAll(sep, "/");
}

function normalizeVisionMime(mime: string): string | null {
  const lower = mime.trim().toLowerCase();
  if (lower === "image/jpg") return "image/jpeg";
  return MODEL_VISION_MIMES.has(lower) ? lower : null;
}

export function stripUrlQueryAndHash(raw: string): string {
  const trimmed = raw.trim().replace(/^<|>$/g, "");
  const withoutFrag = trimmed.split(/[?#]/)[0] || "";
  if (/^file:\/\//i.test(withoutFrag)) {
    try {
      return fileURLToPath(withoutFrag);
    } catch {
      try {
        return decodeURIComponent(withoutFrag.replace(/^file:\/\//i, ""));
      } catch {
        return withoutFrag.replace(/^file:\/\//i, "");
      }
    }
  }
  try {
    return decodeURIComponent(withoutFrag);
  } catch {
    return withoutFrag;
  }
}

interface LinkAccess
  extends Pick<DocumentAccess, "authorizedLocalPaths" | "protectedFilePatterns" | "dataDir" | "signal"> {
  imageRevisions?: Record<string, string>;
  projectRoot?: string | null;
  assertInsideProject?: DocumentAccess["assertInsideProject"];
}

async function resolveAuthorizedReadableFile(
  params: LinkAccess & {
    rawTarget: string;
    baseDir: string | null;
  }
) {
  const target = params.rawTarget.trim();
  if (!target || /^(?:https?:|mailto:|javascript:|data:|#)/i.test(target)) return null;
  if (!params.projectRoot || !params.assertInsideProject) return null;
  const candidate = resolve(params.baseDir ?? params.projectRoot, target);
  const file = await resolveAttachmentPath(candidate, {
    ...params,
    projectRoot: params.projectRoot,
    assertInsideProject: params.assertInsideProject,
  });
  return file?.info.isFile() ? file : null;
}

export function createImageCollector(params: LinkAccess & { startIndex?: number }): ImageCollector {
  const images: CompiledPromptImage[] = [];
  const unavailable: string[] = [];
  const startIndex = Math.max(1, params.startIndex ?? 1);
  let imageNumber = 0;

  function skip(label: string, reason: string) {
    unavailable.push(`原件图片 #${++imageNumber}（${label}）：${reason}`);
    return null;
  }
  function pushImage(mimeType: string, data: string, label: string) {
    params.signal?.throwIfAborted();
    const index = startIndex + images.length;
    images.push({ mimeType, data, label, imageNumber: ++imageNumber });
    return index;
  }

  return {
    images,
    unavailable,
    skip,
    addDataUrl(dataUrl: string, label: string): number | null {
      const m = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i.exec(dataUrl.trim());
      if (!m) return skip(label, "无法解码");
      const mimeType = normalizeVisionMime(m[1]);
      if (!mimeType) return skip(label, "不支持的图片格式");
      const b64 = m[2].replace(/\s+/g, "");
      if (!b64 || Buffer.byteLength(b64, "base64") > MAX_EXTRACTED_DOC_IMAGE_BYTES)
        return skip(label, "图片为空或超过单图解码安全上限");
      const bytes = Buffer.from(b64, "base64");
      if (bytes.toString("base64").replace(/={1,2}$/, "") !== b64.replace(/={1,2}$/, ""))
        return skip(label, "无法解码");
      try {
        if (detectImageMime(bytes) !== mimeType) return skip(label, "图片格式与声明不符");
      } catch {
        return skip(label, "图片签名无效");
      }
      return pushImage(mimeType, b64, label);
    },
    async addLocalPath(
      rawTarget: string,
      label: string,
      baseDir: string | null,
      alreadyResolved = false
    ): Promise<number | null> {
      const cleaned = alreadyResolved ? rawTarget : stripUrlQueryAndHash(rawTarget);
      const resolved = await resolveAuthorizedReadableFile({ ...params, rawTarget: cleaned, baseDir });
      if (!resolved) return skip(label, "文件不存在或未获授权");
      const mime = inferImageMimeType(resolved.readablePath);
      const visionMime = mime ? normalizeVisionMime(mime) : null;
      if (!visionMime) return skip(label, "不支持的图片格式");
      const file = await open(
        resolved.readablePath,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
      ).catch(() => null);
      if (!file) return skip(label, "图片读取失败");
      try {
        const info = await file.stat();
        if (!info.isFile() || info.dev !== resolved.info.dev || info.ino !== resolved.info.ino)
          return skip(label, "图片已变化");
        if (info.size <= 0 || info.size > MAX_EXTRACTED_DOC_IMAGE_BYTES)
          return skip(label, "图片为空或超过单图解码安全上限");
        const bytes = Buffer.alloc(info.size);
        let offset = 0;
        while (offset < info.size) {
          const { bytesRead } = await file.read(bytes, offset, info.size - offset, offset);
          if (!bytesRead) break;
          offset += bytesRead;
        }
        if (offset !== info.size || (await file.stat()).ctimeMs !== info.ctimeMs)
          return skip(label, "图片已变化");
        if (
          params.imageRevisions &&
          params.imageRevisions[resolved.readablePath] !== createHash("sha256").update(bytes).digest("hex")
        )
          return skip(label, "引用图片版本或授权已变更");
        if (detectImageMime(bytes) !== visionMime) return skip(label, "图片格式与扩展名不符");
        return pushImage(visionMime, bytes.toString("base64"), label);
      } catch {
        params.signal?.throwIfAborted();
        return skip(label, "图片读取失败");
      } finally {
        await file.close();
      }
    },
  };
}

async function linkedContent(filePath: string, signal?: AbortSignal) {
  const ext = extractLowerExt(filePath);
  if (
    !isOfficeDocExt(ext) &&
    !isSpreadsheetExt(ext) &&
    !isTextReviewableExt(ext) &&
    !isChartFileName(filePath)
  )
    return;
  // Linked mind maps never inherit a grant to read other branches.
  if (isMindMapFilePath(filePath)) return;
  try {
    const result = await readStructuredDocument({ filePath, layer: "text", signal });
    return [
      result.text.replace(/data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi, "[内嵌图片]"),
      ...result.remaining,
      ...result.unavailable,
    ].join("\n");
  } catch {
    signal?.throwIfAborted();
    return "未能读取关联文件内容。";
  }
}

export async function inspectLinkedFileRef(
  params: LinkAccess & {
    rawTarget: string;
    label: string;
    baseDir: string | null;
    imageCollector?: ImageCollector;
    includeLinkedContent: boolean;
  }
): Promise<LinkedFileInfo> {
  const cleaned = stripUrlQueryAndHash(params.rawTarget);
  const kindLabel = formatAttachmentKindLabel(cleaned || params.label);
  const resolved = await resolveAuthorizedReadableFile({
    ...params,
    rawTarget: cleaned,
  });

  if (resolved) {
    let size: number | undefined;
    try {
      const info = await stat(resolved.readablePath);
      if (info.isFile()) size = info.size;
    } catch {
      size = undefined;
    }
    const displayPath =
      resolved.insideProject && params.projectRoot
        ? toPosix(relative(params.projectRoot, resolved.readablePath)) || basename(resolved.readablePath)
        : formatHomeShortPath(resolved.readablePath);

    let attachedImageIndex: number | undefined;
    const imgMime = inferImageMimeType(resolved.readablePath);
    if (imgMime && params.imageCollector) {
      const idx = await params.imageCollector.addLocalPath(
        resolved.readablePath,
        params.label || basename(resolved.readablePath),
        params.baseDir,
        true
      );
      if (idx !== null) attachedImageIndex = idx;
    }

    const excerpt =
      !imgMime && params.includeLinkedContent
        ? await linkedContent(resolved.readablePath, params.signal)
        : undefined;

    return {
      label: params.label || basename(resolved.readablePath),
      target: params.rawTarget,
      kindLabel: formatAttachmentKindLabel(resolved.readablePath),
      resolvedPath: resolved.readablePath,
      displayPath,
      status: resolved.insideProject ? "inside_project" : "authorized_external",
      size,
      attachedImageIndex,
      excerpt,
    };
  }

  if (inferImageMimeType(cleaned)) params.imageCollector?.skip(params.label, "文件不存在或未获授权");
  if (isAbsolute(cleaned)) {
    return {
      label: params.label || basename(cleaned) || cleaned,
      target: params.rawTarget,
      kindLabel,
      displayPath: formatHomeShortPath(cleaned),
      status: "unauthorized_external",
    };
  }

  return {
    label: params.label || basename(cleaned) || cleaned,
    target: params.rawTarget,
    kindLabel,
    displayPath: cleaned,
    status: "missing",
  };
}

export function formatManifestSections(params: {
  linkedFiles: LinkedFileInfo[];
  linkedLoomNotes: LinkedLoomNoteInfo[];
  linkedUrls: LinkedUrlInfo[];
  images: CompiledPromptImage[];
  imageStartIndex: number;
}): string[] {
  const sections: string[] = [];

  if (params.images.length > 0) {
    const lines = params.images.map((img, idx) => {
      const num = params.imageStartIndex + idx;
      return `- 视觉图片 #${num}：${img.label}（原件图片 #${img.imageNumber}，以本次实际收到的图像为准）`;
    });
    sections.push(`<attached_visual_images>\n${lines.join("\n")}\n</attached_visual_images>`);
  }

  if (params.linkedFiles.length > 0) {
    const lines = params.linkedFiles.map((f) => {
      const sizeText = typeof f.size === "number" ? ` · ${formatByteSize(f.size)}` : "";
      const imgSuffix = f.attachedImageIndex ? ` · 已附带视觉图片 #${f.attachedImageIndex}` : "";
      const kindTag = f.kindLabel ? ` · ${f.kindLabel}` : "";
      let headerLine: string;
      if (f.status === "inside_project" && f.resolvedPath) {
        headerLine = `- [空间文件${kindTag}] ${f.label}：\`${f.displayPath}\` (${f.resolvedPath}${sizeText}${imgSuffix})`;
      } else if (f.status === "authorized_external" && f.resolvedPath) {
        headerLine = `- [已授权本地文件${kindTag}] ${f.label}：\`${f.displayPath}\` (${f.resolvedPath}${sizeText}${imgSuffix})`;
      } else if (f.status === "unauthorized_external") {
        headerLine = `- [外部路径提示${kindTag}] ${f.label}：\`${f.displayPath}\`（位于当前工作区外，未自动读取内容）`;
      } else {
        headerLine = `- [引用路径${kindTag}] ${f.label}：\`${f.displayPath}\`（未在当前工作区找到对应文件）`;
      }
      if (f.excerpt) {
        return `${headerLine}\n  关联文件正文：\n\`\`\`\n${f.excerpt}\n\`\`\``;
      }
      return headerLine;
    });
    sections.push(`<linked_files>\n${lines.join("\n")}\n</linked_files>`);
  }

  if (params.linkedLoomNotes.length > 0) {
    const lines = params.linkedLoomNotes.map((n) => `- [脉络文档] ${n.label} (\`${n.target}\`)`);
    sections.push(`<linked_loom_notes>\n${lines.join("\n")}\n</linked_loom_notes>`);
  }

  if (params.linkedUrls.length > 0) {
    const lines = params.linkedUrls.map((u) =>
      u.label && u.label !== u.url ? `- ${u.label}：${u.url}` : `- ${u.url}`
    );
    sections.push(`<linked_urls>\n${lines.join("\n")}\n</linked_urls>`);
  }

  return sections;
}
