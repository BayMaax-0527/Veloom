import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, relative } from "node:path";
import type { PromptAttachment } from "../../../packages/shared/src/Types.js";
import {
  collectBranchIds,
  MIND_MAP_BRANCH_ERROR,
  validMindMapBranch,
  parseMindMapJson,
  serializeMindMapToPlaybook,
  type MindMapDocument,
  type MindMapNode,
} from "../../../packages/shared/src/Mindmap.js";
import { readEditableText } from "../../../packages/shared/src/ProjectFiles.js";
import { formatFileAttachmentPromptRef } from "./ChatAttachments.js";
import { extractOfficePlainText, readPdfPages } from "./OfficePreview.js";
import { assessPdfTextLayer, extractScannedPdfFallback } from "./ScannedPdfFallback.js";
import { formatSpreadsheetExcerpt } from "./Spreadsheet.js";
import {
  MAX_ASSET_IMAGE_BYTES,
  MAX_DOC_PROMPT_TEXT_CHARS,
  MAX_EXTRACTED_DOC_IMAGES,
  MAX_EXTRACTED_DOC_IMAGE_BYTES,
  MAX_SOURCE_FILE_BYTES,
  MAX_TOTAL_LINKED_EXCERPT_CHARS,
  createImageCollector,
  formatManifestSections,
  inspectLinkedFileRef,
  isMarkdownFilePath,
  isMindMapFilePath,
  stripUrlQueryAndHash,
  toPosix,
  type CompiledPromptAttachment,
  type CompiledPromptImage,
  type LinkedFileInfo,
  type LinkedLoomNoteInfo,
  type LinkedUrlInfo,
} from "./DocumentPromptExtractors.js";

export {
  MAX_ASSET_IMAGE_BYTES,
  MAX_DOC_PROMPT_TEXT_CHARS,
  MAX_EXTRACTED_DOC_IMAGES,
  MAX_EXTRACTED_DOC_IMAGE_BYTES,
  isMarkdownFilePath,
  isMindMapFilePath,
  type CompiledPromptAttachment,
  type CompiledPromptImage,
};

const SAVEABLE_IMAGE_EXT_BY_MIME: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/bmp": ".bmp",
};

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

function branchDocument(raw: string, attachment: PromptAttachment) {
  const doc = parseMindMapJson(raw, attachment.name);
  if (attachment.nodeIds !== undefined && !validMindMapBranch(doc, attachment.nodeIds)) {
    throw new Error(MIND_MAP_BRANCH_ERROR);
  }
  return doc;
}

// Validate before recording a new turn or retry. Compilation rechecks the exact bytes sent.
export async function assertMindMapBranches(
  attachments: PromptAttachment[],
  access: { projectRoot: string; assertInsideProject: (path: string, root: string) => Promise<string> }
) {
  for (const att of attachments) {
    if (att.nodeIds === undefined) continue;
    if (att.kind !== "file" || !att.path || att.isDirectory || !isMindMapFilePath(att.path)) {
      throw new Error(MIND_MAP_BRANCH_ERROR);
    }
    const path = await access.assertInsideProject(att.path, access.projectRoot);
    const { content } = await readEditableText(path, MAX_SOURCE_FILE_BYTES);
    branchDocument(content, att);
  }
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
    if (att.nodeIds !== undefined) throw new Error(MIND_MAP_BRANCH_ERROR);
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
  const doc = branchDocument(raw, att);
  const validNodeIds = att.nodeIds ?? [];
  const isBranchScoped = att.nodeIds !== undefined;
  const scopeStartIds = att.nodeIds;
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
    ? `所选分支（${validNodeIds
        .map((id) => doc.nodes[id]?.label || id)
        .slice(0, 3)
        .join("、")}${validNodeIds.length > 3 ? " 等" : ""}）`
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
    body = `${body.slice(0, MAX_DOC_PROMPT_TEXT_CHARS)}\n…（首轮自动节选前 ${MAX_DOC_PROMPT_TEXT_CHARS} 字；如需阅读后续全文，请调用 veloom_read_document 或 read_project_file 传入路径与 offset）`;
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
 * - MindMap files (`.vmap`): parse structure, respect branch `nodeIds`,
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

  if (att.nodeIds !== undefined && (!att.path || att.isDirectory || !isMindMapFilePath(att.path))) {
    throw new Error(MIND_MAP_BRANCH_ERROR);
  }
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

  if (att.nodeIds !== undefined && (!readablePath || !isMindMapFilePath(readablePath))) {
    throw new Error(MIND_MAP_BRANCH_ERROR);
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
      if (att.nodeIds !== undefined) throw new Error(MIND_MAP_BRANCH_ERROR);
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

    const lowerExt = extname(readablePath).toLowerCase();
    if (lowerExt === ".pdf" && info.size <= MAX_SOURCE_FILE_BYTES) {
      const pages: Array<{ number: number; text: string; totalPages: number }> = [];
      for await (const page of readPdfPages(readablePath, 20)) {
        pages.push(page);
      }
      const assessment = assessPdfTextLayer(pages, MAX_DOC_PROMPT_TEXT_CHARS);
      if (assessment.isLikelyScanned) {
        const pageBudget = Math.max(1, Math.min(4, budget > 0 ? budget : 1));
        const fallback = await extractScannedPdfFallback(readablePath, {
          maxPages: pageBudget,
          totalPagesHint: assessment.totalPages,
        });
        const attachedImages: CompiledPromptImage[] = [];
        const imageLines: string[] = [];
        for (const img of fallback.images.slice(0, Math.max(0, budget))) {
          const num = imageIndexOffset + attachedImages.length + 1;
          attachedImages.push({ mimeType: img.mimeType, data: img.data, label: img.label });
          imageLines.push(`- 视觉图片 #${num}：${img.label}（已随本轮消息作为第 ${num} 张图像附带）`);
        }
        const displayName = att.relativePath || att.name;
        const header = `[${insideProject ? "空间 PDF 文件" : "本地 PDF 文件"} · 扫描件/图片型 PDF] ${displayName}（共 ${fallback.totalPages || assessment.totalPages || "未知"} 页，路径：${att.path}）`;
        const parts: string[] = [header];
        if (fallback.ocrText) {
          parts.push(
            `以下为自动 OCR 识别文本（前 ${Math.min(fallback.totalPages || pageBudget, pageBudget)} 页）：\n\`\`\`\n${fallback.ocrText}\n\`\`\``
          );
        } else if (assessment.extractedText) {
          parts.push(`提取到的少量文本层内容：\n\`\`\`\n${assessment.extractedText}\n\`\`\``);
        }
        if (imageLines.length > 0) {
          parts.push(`<attached_visual_images>\n${imageLines.join("\n")}\n</attached_visual_images>`);
        } else if (!fallback.ocrText) {
          parts.push(
            "（注：该 PDF 为扫描件/图片型文档，未能提取文本层且当前环境未生成页面渲染图；建议在右侧预览中框选关键区域发给 AI，或开启具备视觉识别的环境。）"
          );
        }
        return {
          textRef: parts.join("\n\n"),
          images: attachedImages,
        };
      }
      if (assessment.extractedText) {
        const displayName = att.relativePath || att.name;
        const totalPages = assessment.totalPages || pages.length;
        const header = `[${insideProject ? "空间 PDF 文件" : "本地 PDF 文件"}: ${displayName} (${att.path}) · 共 ${totalPages} 页]`;
        const parts: string[] = [header, `\`\`\`text\n${assessment.extractedText}\n\`\`\``];
        if (totalPages > pages.length || assessment.totalChars > MAX_DOC_PROMPT_TEXT_CHARS) {
          parts.push(
            `> 注：首轮已自动摘录前段正文；如需继续阅读后续页码或全文，请调用 \`veloom_read_document\`（传入 \`path: "${att.path}"\` 及 \`startPage\` / \`offset\`）。`
          );
        }
        return {
          textRef: parts.join("\n\n"),
          images: [],
        };
      }
    }

    if (
      (lowerExt === ".docx" || lowerExt === ".doc" || lowerExt === ".pptx") &&
      info.size <= MAX_SOURCE_FILE_BYTES
    ) {
      const extracted = await extractOfficePlainText(readablePath, MAX_DOC_PROMPT_TEXT_CHARS);
      if (extracted?.text) {
        const displayName = att.relativePath || att.name;
        const kindLabel = extracted.kind === "ppt" ? "演示文稿" : "办公文档";
        const header = `[${insideProject ? `空间${kindLabel}` : `本地${kindLabel}`}: ${displayName} (${att.path})]`;
        const parts: string[] = [header, `\`\`\`markdown\n${extracted.text}\n\`\`\``];
        if (extracted.text.includes("已截断")) {
          parts.push(
            `> 注：首轮已自动节选前 ${MAX_DOC_PROMPT_TEXT_CHARS} 字；如需阅读后续章节或幻灯片全文，请调用 \`veloom_read_document\`（传入 \`path: "${att.path}"\` 及 \`offset\` / \`startPage\`）。`
          );
        }
        return {
          textRef: parts.join("\n\n"),
          images: [],
        };
      }
    }

    if (lowerExt === ".xlsx" && info.size <= MAX_SOURCE_FILE_BYTES) {
      const tableExcerpt = await formatSpreadsheetExcerpt(readablePath, MAX_DOC_PROMPT_TEXT_CHARS);
      if (tableExcerpt) {
        const displayName = att.relativePath || att.name;
        const header = `[${insideProject ? "空间表格文件" : "本地表格文件"}: ${displayName} (${att.path})]`;
        const parts: string[] = [
          header,
          `\`\`\`markdown\n${tableExcerpt}\n\`\`\``,
          `> 如需按工作表或偏移读取完整数据行，请调用 \`veloom_read_document\`（传入 \`path: "${att.path}"\` 及可选 \`sheet\` / \`offset\`）。`,
        ];
        return {
          textRef: parts.join("\n\n"),
          images: [],
        };
      }
    }
  } catch (error) {
    // A generic file reference would grant access beyond the selected branch.
    if (att.nodeIds !== undefined || isMindMapFilePath(readablePath)) throw error;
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
