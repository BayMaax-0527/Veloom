import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { PromptAttachment } from "../../../packages/shared/src/types.js";
import {
  extractLowerExt,
  formatAttachmentKindLabel,
  isMarkdownExt,
  isMindMapFileName,
  isOfficeDocExt,
  isSpreadsheetExt,
  isTextReviewableExt,
} from "../../../packages/shared/src/attachment-types.js";
import {
  collectBranchIds,
  parseMindMapJson,
  serializeMindMapToPlaybook,
  type MindMapDocument,
  type MindMapNode,
} from "../../../packages/shared/src/mindmap.js";
import {
  formatByteSize,
  formatFileAttachmentPromptRef,
  formatHomeShortPath,
  inferImageMimeType,
} from "./chat-attachments.js";
import { extractOfficePlainText } from "./office-preview.js";
import { formatSpreadsheetExcerpt } from "./spreadsheet.js";

export const MAX_ASSET_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_EXTRACTED_DOC_IMAGES = 8;
export const MAX_EXTRACTED_DOC_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_DOC_PROMPT_TEXT_CHARS = 16_000;
const MAX_LINKED_FILE_EXCERPT_CHARS = 2_800;
const MAX_TOTAL_LINKED_EXCERPT_CHARS = 10_000;
const MAX_SOURCE_FILE_BYTES = 25 * 1024 * 1024;

export interface CompiledPromptImage {
  mimeType: string;
  data: string;
  label: string;
}

export interface CompiledPromptAttachment {
  textRef: string;
  images: CompiledPromptImage[];
}

const SAVEABLE_IMAGE_EXT_BY_MIME: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/bmp": ".bmp",
};

const MODEL_VISION_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

export function isMindMapFilePath(filePath: string): boolean {
  return isMindMapFileName(filePath);
}

export function isMarkdownFilePath(filePath: string): boolean {
  return isMarkdownExt(extractLowerExt(filePath));
}

function toPosix(p: string): string {
  return p.replaceAll(sep, "/");
}

function normalizeVisionMime(mime: string): string | null {
  const lower = mime.trim().toLowerCase();
  if (lower === "image/jpg") return "image/jpeg";
  return MODEL_VISION_MIMES.has(lower) ? lower : null;
}

function sanitizeImageStem(fileName: string): string {
  const base = basename(fileName || "image");
  const ext = extname(base);
  const rawStem = ext ? base.slice(0, -ext.length) : base;
  const cleaned = rawStem
    .replace(/[^\p{L}\p{N}_-]+/gu, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40);
  return cleaned || "image";
}

/**
 * Persist an uploaded/pasted image into `<projectRoot>/assets/<stem>-<hash8>.<ext>`
 * using content-addressed deduplication and strict project-root confinement.
 */
export async function saveImageAssetToProject(params: {
  projectRoot: string;
  fileName: string;
  mimeType: string;
  dataBase64: string;
  documentPath?: string | null;
  assertInsideProject: (targetPath: string, projectRoot: string, allowMissing?: boolean) => Promise<string>;
}): Promise<{ path: string; relativePath: string; markdownPath: string }> {
  const safeRoot = await params.assertInsideProject(params.projectRoot, params.projectRoot);
  const normalizedMime = params.mimeType.trim().toLowerCase();
  const extFromMime = SAVEABLE_IMAGE_EXT_BY_MIME[normalizedMime];
  const extFromName = extname(params.fileName || "").toLowerCase();
  const ext =
    extFromMime ??
    (extFromName === ".png" ||
    extFromName === ".jpg" ||
    extFromName === ".jpeg" ||
    extFromName === ".webp" ||
    extFromName === ".gif" ||
    extFromName === ".bmp"
      ? extFromName === ".jpeg"
        ? ".jpg"
        : extFromName
      : null);

  if (!ext) {
    throw new Error("仅支持保存 PNG、JPEG、WebP、GIF 或 BMP 格式图片");
  }

  let rawBase64 = (params.dataBase64 || "").trim();
  const commaIdx = rawBase64.indexOf(",");
  if (rawBase64.startsWith("data:") && commaIdx >= 0) {
    rawBase64 = rawBase64.slice(commaIdx + 1).trim();
  }
  if (!rawBase64) {
    throw new Error("图片数据为空");
  }

  const bytes = Buffer.from(rawBase64, "base64");
  if (bytes.byteLength === 0) {
    throw new Error("图片内容无效");
  }
  if (bytes.byteLength > MAX_ASSET_IMAGE_BYTES) {
    throw new Error("图片超过 10 MB 大小上限");
  }

  const hash8 = createHash("sha256").update(bytes).digest("hex").slice(0, 8);
  const stem = sanitizeImageStem(params.fileName);
  const assetsDir = join(safeRoot, "assets");
  await mkdir(assetsDir, { recursive: true });

  const candidatePath = join(assetsDir, `${stem}-${hash8}${ext}`);
  const safeTarget = await params.assertInsideProject(candidatePath, params.projectRoot, true);

  // Content-addressed write: skip rewriting if identical asset already exists
  try {
    const existing = await stat(safeTarget);
    if (!existing.isFile()) {
      await writeFile(safeTarget, bytes);
    }
  } catch {
    await writeFile(safeTarget, bytes);
  }

  const relativePath = toPosix(relative(safeRoot, safeTarget));
  let markdownPath = `./${relativePath}`;
  if (params.documentPath) {
    try {
      const safeDoc = await params.assertInsideProject(params.documentPath, params.projectRoot, true);
      const relFromDoc = toPosix(relative(dirname(safeDoc), safeTarget));
      if (relFromDoc) {
        markdownPath = relFromDoc.startsWith(".") ? relFromDoc : `./${relFromDoc}`;
      }
    } catch {
      markdownPath = `./${relativePath}`;
    }
  }

  return {
    path: safeTarget,
    relativePath,
    markdownPath,
  };
}

interface ImageCollector {
  images: CompiledPromptImage[];
  addDataUrl(dataUrl: string, label: string): number | null;
  addLocalPath(
    rawTarget: string,
    label: string,
    baseDir: string | null
  ): Promise<number | null>;
}

interface LinkedFileInfo {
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

interface LinkedLoomNoteInfo {
  label: string;
  target: string;
}

interface LinkedUrlInfo {
  label: string;
  url: string;
}

function createImageCollector(params: {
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

function stripUrlQueryAndHash(raw: string): string {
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

async function resolveAuthorizedReadableFile(params: {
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

async function extractLinkedFileExcerpt(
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

async function inspectLinkedFileRef(params: {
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

function formatManifestSections(params: {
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

function collectOrderedMindMapNodes(doc: MindMapDocument, scopedStartIds?: string[]): MindMapNode[] {
  const ordered: MindMapNode[] = [];
  const visited = new Set<string>();

  function visit(nodeId: string) {
    if (visited.has(nodeId)) return;
    visited.add(nodeId);
    const node = doc.nodes[nodeId];
    if (!node) return;
    ordered.push(node);
    for (const cid of node.children ?? []) {
      visit(cid);
    }
  }

  if (scopedStartIds && scopedStartIds.length > 0 && !scopedStartIds.includes(doc.rootId)) {
    const startSet = new Set(scopedStartIds);
    for (const id of scopedStartIds) {
      let parent = doc.nodes[id]?.parentId ?? null;
      let covered = false;
      while (parent) {
        if (startSet.has(parent)) {
          covered = true;
          break;
        }
        parent = doc.nodes[parent]?.parentId ?? null;
      }
      if (!covered) visit(id);
    }
  } else {
    visit(doc.rootId);
  }
  return ordered;
}

async function compileMindMapAttachment(params: {
  attachment: PromptAttachment;
  readablePath: string;
  insideProject: boolean;
  projectRoot: string;
  authorizedLocalPaths: Set<string>;
  assertInsideProject: (targetPath: string, projectRoot: string) => Promise<string>;
  remainingImageBudget: number;
  imageIndexOffset: number;
}): Promise<CompiledPromptAttachment> {
  const { attachment: att, readablePath, projectRoot } = params;
  const info = await stat(readablePath);
  if (info.size > MAX_SOURCE_FILE_BYTES) {
    return {
      textRef: await formatFileAttachmentPromptRef({
        attachment: att,
        projectRoot,
        authorizedLocalPaths: params.authorizedLocalPaths,
        assertInsideProject: params.assertInsideProject,
      }),
      images: [],
    };
  }

  const raw = await readFile(readablePath, "utf8");
  const doc = parseMindMapJson(raw, att.name);
  const validNodeIds = (att.nodeIds ?? []).filter((id) => Boolean(doc.nodes[id]));
  const isBranchScoped = validNodeIds.length > 0 && !validNodeIds.includes(doc.rootId);
  const scopeStartIds = isBranchScoped ? validNodeIds : undefined;
  const scopedNodes = collectOrderedMindMapNodes(doc, scopeStartIds);
  const scopeCount = isBranchScoped
    ? collectBranchIds(doc, validNodeIds).size
    : Object.keys(doc.nodes).length;

  const imageStartIndex = params.imageIndexOffset + 1;
  const collector = createImageCollector({
    budget: Math.max(0, Math.min(params.remainingImageBudget, MAX_EXTRACTED_DOC_IMAGES)),
    startIndex: imageStartIndex,
    projectRoot,
    authorizedLocalPaths: params.authorizedLocalPaths,
    assertInsideProject: params.assertInsideProject,
  });

  const baseDir = dirname(readablePath);
  const nodeImageMarkers = new Map<string, string>();
  const linkedFiles: LinkedFileInfo[] = [];
  const linkedLoomNotes: LinkedLoomNoteInfo[] = [];
  const linkedUrls: LinkedUrlInfo[] = [];
  const seenFiles = new Set<string>();
  const seenLoom = new Set<string>();
  const seenUrls = new Set<string>();
  const excerptBudget = { remaining: MAX_TOTAL_LINKED_EXCERPT_CHARS };

  for (const node of scopedNodes) {
    if (node.image) {
      const imgLabel = `${node.label}${node.imageName ? ` · ${node.imageName}` : ""}`;
      let idx: number | null = null;
      if (/^data:image\//i.test(node.image.trim())) {
        idx = collector.addDataUrl(node.image, imgLabel);
      } else {
        idx = await collector.addLocalPath(node.image, imgLabel, baseDir);
      }
      nodeImageMarkers.set(
        node.id,
        idx !== null
          ? `[视觉图片 #${idx}: ${node.imageName || node.label}]`
          : `[节点图片（未附带原图）: ${node.imageName || node.label}]`
      );
    }

    const rawFileRefs: Array<{ label: string; target: string }> = [];
    const rawUrlRefs: Array<{ label: string; target: string }> = [];

    for (const ref of node.refs ?? []) {
      if (ref.kind === "file") {
        rawFileRefs.push({ label: ref.label || basename(ref.target) || node.label, target: ref.target });
      } else if (ref.kind === "loom_note") {
        if (!seenLoom.has(ref.target)) {
          seenLoom.add(ref.target);
          linkedLoomNotes.push({ label: ref.label || ref.target, target: ref.target });
        }
      } else if (ref.kind === "url") {
        rawUrlRefs.push({ label: ref.label || node.label, target: ref.target });
      }
    }
    if (node.filePath?.trim()) {
      const fp = node.filePath.trim();
      rawFileRefs.push({ label: basename(fp) || node.label, target: fp });
    }
    if (node.url?.trim()) {
      rawUrlRefs.push({ label: node.label, target: node.url.trim() });
    }

    for (const item of rawFileRefs) {
      if (seenFiles.has(item.target)) continue;
      seenFiles.add(item.target);
      linkedFiles.push(
        await inspectLinkedFileRef({
          rawTarget: item.target,
          label: item.label,
          baseDir,
          projectRoot,
          authorizedLocalPaths: params.authorizedLocalPaths,
          assertInsideProject: params.assertInsideProject,
          imageCollector: collector,
          excerptBudget,
        })
      );
    }

    for (const item of rawUrlRefs) {
      if (!/^https?:\/\//i.test(item.target) || seenUrls.has(item.target)) continue;
      seenUrls.add(item.target);
      linkedUrls.push({ label: item.label, url: item.target });
    }
  }

  let outline = serializeMindMapToPlaybook(doc, scopeStartIds, {
    includeImageData: false,
    formatImageMarker: (n) => nodeImageMarkers.get(n.id) ?? null,
  }).trim();

  if (outline.length > MAX_DOC_PROMPT_TEXT_CHARS) {
    outline = `${outline.slice(0, MAX_DOC_PROMPT_TEXT_CHARS)}\n…（大纲超出 ${MAX_DOC_PROMPT_TEXT_CHARS} 字上限，完整内容可读取原思维导图文件）`;
  }

  const displayName = att.relativePath || att.name;
  const scopeLabel = isBranchScoped
    ? `所选分支（${validNodeIds.map((id) => doc.nodes[id]?.label || id).slice(0, 3).join("、")}${validNodeIds.length > 3 ? " 等" : ""}）`
    : "整张导图";
  const imageSuffix = collector.images.length > 0 ? ` · 已提取 ${collector.images.length} 张图片` : "";
  const header = `[思维导图素材: ${displayName} (${att.path}) · 范围: ${scopeLabel} · 共 ${scopeCount} 节点${imageSuffix}]`;

  const blocks: string[] = [header];
  if (att.promptIntent === "create") {
    blocks.push(
      "> 创作模式说明：用户希望以上述思维导图（及其节点批注、附带的视觉图片、关联参考文件与网页链接）作为核心提示词/素材蓝本，自由生成用户请求的目标产物（如办公文档、PPT、Excel、HTML、代码、报告，或借助可用工具与插件生成图片/视频等）。除非用户明确要求修改原导图，否则请勿覆写原思维导图文件；如需读取下方 `<linked_files>` 中的工作区文件，请直接按路径读取。"
    );
  }
  blocks.push(`\`\`\`markdown\n${outline}\n\`\`\``);
  blocks.push(
    ...formatManifestSections({
      linkedFiles,
      linkedLoomNotes,
      linkedUrls,
      images: collector.images,
      imageStartIndex,
    })
  );

  return {
    textRef: blocks.join("\n\n"),
    images: collector.images,
  };
}

interface ParsedMarkdownLinkTarget {
  url: string;
  titlePart: string;
}

function splitMarkdownLinkDestination(rawDest: string): ParsedMarkdownLinkTarget {
  const trimmed = rawDest.trim();
  if (trimmed.startsWith("<")) {
    const close = trimmed.indexOf(">");
    if (close > 1) {
      return {
        url: trimmed.slice(1, close).trim(),
        titlePart: trimmed.slice(close + 1).trim(),
      };
    }
  }
  const spaceIdx = trimmed.search(/\s/);
  if (spaceIdx === -1) return { url: trimmed, titlePart: "" };
  return {
    url: trimmed.slice(0, spaceIdx).trim(),
    titlePart: trimmed.slice(spaceIdx + 1).trim(),
  };
}

async function compileMarkdownContent(params: {
  rawMarkdown: string;
  headerLabel: string;
  displayName: string;
  sourcePath?: string;
  baseDir: string | null;
  projectRoot?: string | null;
  promptIntent?: "create" | "edit";
  authorizedLocalPaths: Set<string>;
  assertInsideProject?: (targetPath: string, projectRoot: string) => Promise<string>;
  remainingImageBudget: number;
  imageIndexOffset: number;
}): Promise<CompiledPromptAttachment> {
  const imageStartIndex = params.imageIndexOffset + 1;
  const collector = createImageCollector({
    budget: Math.max(0, Math.min(params.remainingImageBudget, MAX_EXTRACTED_DOC_IMAGES)),
    startIndex: imageStartIndex,
    projectRoot: params.projectRoot,
    authorizedLocalPaths: params.authorizedLocalPaths,
    assertInsideProject: params.assertInsideProject,
  });

  const linkedFiles: LinkedFileInfo[] = [];
  const linkedUrls: LinkedUrlInfo[] = [];
  const seenFiles = new Set<string>();
  const seenUrls = new Set<string>();
  const excerptBudget = { remaining: MAX_TOTAL_LINKED_EXCERPT_CHARS };

  const lines = params.rawMarkdown.split(/\r?\n/);
  const processedLines: string[] = [];
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;

  for (const line of lines) {
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0];
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen) {
        inFence = false;
      }
      processedLines.push(line);
      continue;
    }

    if (inFence) {
      processedLines.push(line);
      continue;
    }

    // 1) Process Markdown images: ![alt](target "optional title")
    let out = "";
    let cursor = 0;
    const mdImageRe = /!\[([^\]]*)\]\(([^)\n]+)\)/g;
    let m: RegExpExecArray | null;
    while ((m = mdImageRe.exec(line)) !== null) {
      out += line.slice(cursor, m.index);
      cursor = m.index + m[0].length;
      const alt = (m[1] || "").trim();
      const { url } = splitMarkdownLinkDestination(m[2]);
      const label = alt || basename(stripUrlQueryAndHash(url) || "文内图片");

      if (/^data:image\//i.test(url)) {
        const idx = collector.addDataUrl(url, label);
        out += idx !== null ? `[文内图片 #${idx}: ${label}]` : `[文内图片（未附带原图）: ${label}]`;
      } else if (/^https?:\/\//i.test(url)) {
        if (!seenUrls.has(url)) {
          seenUrls.add(url);
          linkedUrls.push({ label: alt || "图片链接", url });
        }
        out += m[0];
      } else {
        const idx = await collector.addLocalPath(url, label, params.baseDir);
        out += idx !== null ? `![${alt}](${url}) [视觉图片 #${idx}]` : m[0];
      }
    }
    out += line.slice(cursor);

    // 2) Process HTML <img ... src="..." ...>
    let htmlOut = "";
    cursor = 0;
    const htmlImgRe = /<img\b[^>]*\bsrc=(["'])([^"']+)\1[^>]*>/gi;
    while ((m = htmlImgRe.exec(out)) !== null) {
      htmlOut += out.slice(cursor, m.index);
      cursor = m.index + m[0].length;
      const tag = m[0];
      const src = m[2].trim();
      const altMatch = /\balt=(["'])([^"']*)\1/i.exec(tag);
      const alt = (altMatch?.[2] || "").trim();
      const label = alt || basename(stripUrlQueryAndHash(src) || "文内图片");

      if (/^data:image\//i.test(src)) {
        const idx = collector.addDataUrl(src, label);
        htmlOut += idx !== null ? `[文内图片 #${idx}: ${label}]` : `[文内图片（未附带原图）: ${label}]`;
      } else if (/^https?:\/\//i.test(src)) {
        if (!seenUrls.has(src)) {
          seenUrls.add(src);
          linkedUrls.push({ label: alt || "图片链接", url: src });
        }
        htmlOut += tag;
      } else {
        const idx = await collector.addLocalPath(src, label, params.baseDir);
        htmlOut += idx !== null ? `${tag} [视觉图片 #${idx}]` : tag;
      }
    }
    htmlOut += out.slice(cursor);

    // 3) Collect non-image Markdown links [label](target)
    const mdLinkRe = /(?<!!)\[([^\]]+)\]\(([^)\n]+)\)/g;
    while ((m = mdLinkRe.exec(htmlOut)) !== null) {
      const label = m[1].trim();
      const { url } = splitMarkdownLinkDestination(m[2]);
      if (!url || url.startsWith("#") || /^(?:mailto:|javascript:|data:)/i.test(url)) continue;
      if (/^https?:\/\//i.test(url)) {
        if (!seenUrls.has(url)) {
          seenUrls.add(url);
          linkedUrls.push({ label, url });
        }
      } else {
        if (seenFiles.has(url)) continue;
        seenFiles.add(url);
        linkedFiles.push(
          await inspectLinkedFileRef({
            rawTarget: url,
            label,
            baseDir: params.baseDir,
            projectRoot: params.projectRoot,
            authorizedLocalPaths: params.authorizedLocalPaths,
            assertInsideProject: params.assertInsideProject,
            imageCollector: collector,
            excerptBudget,
          })
        );
      }
    }

    processedLines.push(htmlOut);
  }

  let body = processedLines.join("\n").trim();
  if (body.length > MAX_DOC_PROMPT_TEXT_CHARS) {
    body = `${body.slice(0, MAX_DOC_PROMPT_TEXT_CHARS)}\n…（正文超出 ${MAX_DOC_PROMPT_TEXT_CHARS} 字上限，完整内容请直接读取原文件）`;
  }

  const pathPart = params.sourcePath ? ` (${params.sourcePath})` : "";
  const imageSuffix = collector.images.length > 0 ? ` · 已提取 ${collector.images.length} 张图片` : "";
  const header = `[${params.headerLabel}: ${params.displayName}${pathPart}${imageSuffix}]`;

  const blocks: string[] = [header];
  if (params.promptIntent === "create") {
    blocks.push(
      "> 创作模式说明：用户希望以上述文档（及其文内视觉图片、关联参考文件与网页链接）作为核心提示词/素材蓝本，自由生成用户请求的目标产物（如办公文件、PPT、Excel、HTML、代码、报告，或借助可用工具与插件生成图片/视频等）。除非用户明确要求修订原文档，否则请勿覆写原文档；如需引用下方 `<linked_files>` 中的工作区文件，请直接按路径读取。"
    );
  }
  if (body) {
    blocks.push(`\`\`\`markdown\n${body}\n\`\`\``);
  }
  blocks.push(
    ...formatManifestSections({
      linkedFiles,
      linkedLoomNotes: [],
      linkedUrls,
      images: collector.images,
      imageStartIndex,
    })
  );

  return {
    textRef: blocks.join("\n\n"),
    images: collector.images,
  };
}

/**
 * Compile a file attachment into rich prompt text + extracted multimodal image blocks.
 * - MindMap files (`.mindmap.json` / `.vmap`): parse structure, respect branch `nodeIds`,
 *   strip raw base64, extract node images, and emit `<linked_files>` / `<linked_urls>`.
 * - Markdown files (`.md` / `.markdown`): strip raw base64 so text isn't truncated,
 *   extract local & inline images as multimodal blocks, and emit linked files/URLs.
 * - All other files & directories: delegate cleanly to `formatFileAttachmentPromptRef`.
 */
export async function compileFileAttachmentForPrompt(params: {
  attachment: PromptAttachment;
  projectRoot: string;
  authorizedLocalPaths: Set<string>;
  assertInsideProject: (targetPath: string, projectRoot: string) => Promise<string>;
  remainingImageBudget?: number;
  imageIndexOffset?: number;
}): Promise<CompiledPromptAttachment> {
  const { attachment: att, projectRoot, authorizedLocalPaths, assertInsideProject } = params;
  const budget = params.remainingImageBudget ?? MAX_EXTRACTED_DOC_IMAGES;
  const imageIndexOffset = params.imageIndexOffset ?? 0;

  if (!att.path || att.isDirectory) {
    return {
      textRef: await formatFileAttachmentPromptRef({
        attachment: att,
        projectRoot,
        authorizedLocalPaths,
        assertInsideProject,
      }),
      images: [],
    };
  }

  let readablePath: string | null = null;
  let insideProject = false;
  try {
    readablePath = await assertInsideProject(att.path, projectRoot);
    insideProject = true;
  } catch {
    try {
      const real = await realpath(att.path);
      if (authorizedLocalPaths.has(real)) {
        readablePath = real;
      }
    } catch {
      readablePath = null;
    }
  }

  if (!readablePath) {
    return {
      textRef: await formatFileAttachmentPromptRef({
        attachment: att,
        projectRoot,
        authorizedLocalPaths,
        assertInsideProject,
      }),
      images: [],
    };
  }

  try {
    const info = await stat(readablePath);
    if (!info.isFile()) {
      return {
        textRef: await formatFileAttachmentPromptRef({
          attachment: att,
          projectRoot,
          authorizedLocalPaths,
          assertInsideProject,
        }),
        images: [],
      };
    }

    if (isMindMapFilePath(readablePath)) {
      return await compileMindMapAttachment({
        attachment: att,
        readablePath,
        insideProject,
        projectRoot,
        authorizedLocalPaths,
        assertInsideProject,
        remainingImageBudget: budget,
        imageIndexOffset,
      });
    }

    if (isMarkdownFilePath(readablePath) && info.size <= MAX_SOURCE_FILE_BYTES) {
      const rawMarkdown = await readFile(readablePath, "utf8");
      return await compileMarkdownContent({
        rawMarkdown,
        headerLabel: insideProject ? "文档素材" : "本地文档素材",
        displayName: att.relativePath || att.name,
        sourcePath: att.path,
        baseDir: dirname(readablePath),
        projectRoot,
        promptIntent: att.promptIntent,
        authorizedLocalPaths,
        assertInsideProject,
        remainingImageBudget: budget,
        imageIndexOffset,
      });
    }
  } catch {
    // fallback cleanly to standard reference formatter
  }

  return {
    textRef: await formatFileAttachmentPromptRef({
      attachment: att,
      projectRoot,
      authorizedLocalPaths,
      assertInsideProject,
    }),
    images: [],
  };
}

/**
 * Compile a Loom Markdown note attachment with the same base64 stripping,
 * image extraction, and link manifest compilation.
 */
export async function compileLoomNoteForPrompt(params: {
  attachment: PromptAttachment;
  content: string;
  projectRoot?: string | null;
  baseDir?: string | null;
  authorizedLocalPaths: Set<string>;
  assertInsideProject?: (targetPath: string, projectRoot: string) => Promise<string>;
  remainingImageBudget?: number;
  imageIndexOffset?: number;
}): Promise<CompiledPromptAttachment> {
  if (!params.content.trim()) {
    return {
      textRef: `[引用脉络笔记: ${params.attachment.name}]`,
      images: [],
    };
  }
  return compileMarkdownContent({
    rawMarkdown: params.content,
    headerLabel: "引用脉络笔记",
    displayName: params.attachment.name,
    sourcePath: params.attachment.relativePath || params.attachment.path,
    baseDir: params.baseDir ?? null,
    projectRoot: params.projectRoot ?? null,
    promptIntent: params.attachment.promptIntent,
    authorizedLocalPaths: params.authorizedLocalPaths,
    assertInsideProject: params.assertInsideProject,
    remainingImageBudget: params.remainingImageBudget ?? MAX_EXTRACTED_DOC_IMAGES,
    imageIndexOffset: params.imageIndexOffset ?? 0,
  });
}
