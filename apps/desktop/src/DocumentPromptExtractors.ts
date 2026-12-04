import { createHash } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  extractLowerExt,
  formatAttachmentKindLabel,
  isMarkdownExt,
  isMindMapFileName,
  isOfficeDocExt,
  isSpreadsheetExt,
  isTextReviewableExt,
} from "../../../packages/shared/src/AttachmentTypes.js";
import {
  parseMindMapJson,
  serializeMindMapToPlaybook,
} from "../../../packages/shared/src/Mindmap.js";
import {
  formatByteSize,
  formatHomeShortPath,
  inferImageMimeType,
} from "./ChatAttachments.js";
import { extractOfficePlainText } from "./OfficePreview.js";
import { formatSpreadsheetExcerpt } from "./Spreadsheet.js";

export const MAX_ASSET_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_EXTRACTED_DOC_IMAGES = 8;
export const MAX_EXTRACTED_DOC_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_DOC_PROMPT_TEXT_CHARS = 16_000;
export const MAX_LINKED_FILE_EXCERPT_CHARS = 2_800;
export const MAX_TOTAL_LINKED_EXCERPT_CHARS = 10_000;
export const MAX_SOURCE_FILE_BYTES = 25 * 1024 * 1024;

export interface CompiledPromptImage {
  mimeType: string;
  data: string;
  label: string;
}

export interface CompiledPromptAttachment {
  textRef: string;
  images: CompiledPromptImage[];
}

export interface ImageCollector {
  images: CompiledPromptImage[];
  addDataUrl(dataUrl: string, label: string): number | null;
  addLocalPath(
    rawTarget: string,
    label: string,
    baseDir: string | null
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

export async function resolveAuthorizedReadableFile(params: {
  rawTarget: string;
  baseDir: string | null;
  projectRoot?: string | null;
  authorizedLocalPaths: Set<string>;
  assertInsideProject?: (targetPath: string, projectRoot: string) => Promise<string>;
}): Promise<{ readablePath: string; insideProject: boolean } | null> {
  const target = params.rawTarget.trim();
  if (!target || /^(?:https?:|mailto:|javascript:|data:|#)/i.test(target)) return null;

  const candidates: string[] = [];
  if (isAbsolute(target)) {
    candidates.push(resolve(target));
  } else {
    if (params.baseDir) candidates.push(resolve(params.baseDir, target));
    if (params.projectRoot) candidates.push(resolve(params.projectRoot, target));
  }

  for (const candidate of candidates) {
    if (params.projectRoot && params.assertInsideProject) {
      try {
        const safe = await params.assertInsideProject(candidate, params.projectRoot);
        const info = await stat(safe);
        if (info.isFile()) return { readablePath: safe, insideProject: true };
      } catch {
        // try next or check authorized external paths
      }
    }
    if (isAbsolute(target)) {
      try {
        const real = await realpath(candidate);
        if (params.authorizedLocalPaths.has(real)) {
          const info = await stat(real);
          if (info.isFile()) return { readablePath: real, insideProject: false };
        }
      } catch {
        // unauthorized or missing
      }
    }
  }
  return null;
}

export function createImageCollector(params: {
  budget: number;
  startIndex?: number;
  projectRoot?: string | null;
  authorizedLocalPaths: Set<string>;
  assertInsideProject?: (targetPath: string, projectRoot: string) => Promise<string>;
}): ImageCollector {
  const images: CompiledPromptImage[] = [];
  const keyToIndex = new Map<string, number>();
  const startIndex = Math.max(1, params.startIndex ?? 1);

  function pushImage(mimeType: string, data: string, label: string, dedupeKey: string): number | null {
    const existing = keyToIndex.get(dedupeKey);
    if (existing !== undefined) return existing;
    if (images.length >= params.budget) return null;
    const index = startIndex + images.length;
    images.push({ mimeType, data, label });
    keyToIndex.set(dedupeKey, index);
    return index;
  }

  return {
    images,
    addDataUrl(dataUrl: string, label: string): number | null {
      const m = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i.exec(dataUrl.trim());
      if (!m) return null;
      const mimeType = normalizeVisionMime(m[1]);
      if (!mimeType) return null;
      const b64 = m[2].replace(/\s+/g, "");
      const approxBytes = Math.floor((b64.length * 3) / 4);
      if (approxBytes <= 0 || approxBytes > MAX_EXTRACTED_DOC_IMAGE_BYTES) return null;
      const digest = createHash("sha256").update(b64).digest("hex");
      return pushImage(mimeType, b64, label, `b64:${digest}`);
    },
    async addLocalPath(rawTarget: string, label: string, baseDir: string | null): Promise<number | null> {
      const cleaned = stripUrlQueryAndHash(rawTarget);
      if (!cleaned) return null;
      const resolved = await resolveAuthorizedReadableFile({
        rawTarget: cleaned,
        baseDir,
        projectRoot: params.projectRoot,
        authorizedLocalPaths: params.authorizedLocalPaths,
        assertInsideProject: params.assertInsideProject,
      });
      if (!resolved) return null;
      const mime = inferImageMimeType(resolved.readablePath);
      const visionMime = mime ? normalizeVisionMime(mime) : null;
      if (!visionMime) return null;
      try {
        const info = await stat(resolved.readablePath);
        if (!info.isFile() || info.size <= 0 || info.size > MAX_EXTRACTED_DOC_IMAGE_BYTES) {
          return null;
        }
        const buf = await readFile(resolved.readablePath);
        const digest = createHash("sha256").update(buf).digest("hex");
        return pushImage(visionMime, buf.toString("base64"), label, `file:${digest}`);
      } catch {
        return null;
      }
    },
  };
}

export async function extractLinkedFileExcerpt(
  filePath: string,
  maxChars: number
): Promise<string | undefined> {
  if (maxChars < 120) return undefined;
  try {
    const info = await stat(filePath);
    if (!info.isFile() || info.size <= 0 || info.size > MAX_SOURCE_FILE_BYTES) {
      return undefined;
    }

    if (isMindMapFilePath(filePath)) {
      const raw = await readFile(filePath, "utf8");
      const doc = parseMindMapJson(raw, basename(filePath));
      const outline = serializeMindMapToPlaybook(doc, undefined, { includeImageData: false }).trim();
      if (!outline) return undefined;
      return outline.length > maxChars ? `${outline.slice(0, maxChars)}\n…（已截断）` : outline;
    }

    const ext = extractLowerExt(filePath);
    if (isOfficeDocExt(ext)) {
      const office = await extractOfficePlainText(filePath, maxChars);
      return office?.text || undefined;
    }

    if (isSpreadsheetExt(ext)) {
      return (await formatSpreadsheetExcerpt(filePath, maxChars)) ?? undefined;
    }

    if (ext && isTextReviewableExt(ext)) {
      const raw = await readFile(filePath, "utf8");
      // Strip inline base64 data URIs so HTML/Markdown/SVG excerpts stay crisp and informative
      const cleaned = raw
        .replace(/data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]{80,}/gi, "[内嵌图片已省略]")
        .trim();
      if (!cleaned) return undefined;
      return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars)}\n…（已截断）` : cleaned;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export async function inspectLinkedFileRef(params: {
  rawTarget: string;
  label: string;
  baseDir: string | null;
  projectRoot?: string | null;
  authorizedLocalPaths: Set<string>;
  assertInsideProject?: (targetPath: string, projectRoot: string) => Promise<string>;
  imageCollector?: ImageCollector;
  excerptBudget?: { remaining: number };
}): Promise<LinkedFileInfo> {
  const cleaned = stripUrlQueryAndHash(params.rawTarget);
  const kindLabel = formatAttachmentKindLabel(cleaned || params.label);
  const resolved = await resolveAuthorizedReadableFile({
    rawTarget: cleaned,
    baseDir: params.baseDir,
    projectRoot: params.projectRoot,
    authorizedLocalPaths: params.authorizedLocalPaths,
    assertInsideProject: params.assertInsideProject,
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
        params.baseDir
      );
      if (idx !== null) attachedImageIndex = idx;
    }

    let excerpt: string | undefined;
    if (!imgMime && params.excerptBudget && params.excerptBudget.remaining >= 160) {
      const sliceLimit = Math.min(MAX_LINKED_FILE_EXCERPT_CHARS, params.excerptBudget.remaining);
      excerpt = await extractLinkedFileExcerpt(resolved.readablePath, sliceLimit);
      if (excerpt) {
        params.excerptBudget.remaining = Math.max(0, params.excerptBudget.remaining - excerpt.length);
      }
    }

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
      return `- 视觉图片 #${num}：${img.label}（已随本轮消息按序作为第 ${num} 张图像输入附带）`;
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
        return `${headerLine}\n  内容摘录：\n\`\`\`\n${f.excerpt}\n\`\`\``;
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
