import { createHash } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, join, resolve } from "node:path";
import { isChartFileName } from "./AttachmentTypes.js";
import { documentIdentity, documentStamp } from "./DocumentIdentity.js";
import { readOffice } from "./DocumentOffice.js";
import {
  type DocumentContent,
  type DocumentImage,
  type DocumentReadOptions,
  type DocumentScope,
  documentReadSchema,
} from "./DocumentReadContract.js";
import { readSpreadsheet } from "./DocumentSpreadsheet.js";
import { readChart, readMap, readText } from "./DocumentText.js";
import { loadImageFile, readPdf, selectImages } from "./DocumentVisual.js";
import { formatEmlForDocumentReader, parseEmlFile } from "./EmlDocumentReader.js";
import { safeSliceUtf16 } from "./OfficeXmlHelpers.js";
import { resolveProjectPath } from "./ProjectFiles.js";
import { MAX_OFFICE_ARCHIVE_BYTES } from "./SafeOfficeZip.js";
import {
  isBlockedSensitiveHostPath,
  isProtectedSensitiveFile,
  resolveTrustedExternalPath,
} from "./SecurityRules.js";
import {
  canonicalPathsEqualSync,
  isContainedPathForPlatform,
  isDirectCanonicalMatchAsync,
  pathsEqual,
  toProjectRelativePosixPath,
} from "./WinFsHelpers.js";
import {
  formatZipManifestForDocumentReader,
  inspectZipBuffer,
  MAX_ZIP_INSPECT_FILE_BYTES,
} from "./ZipArchiveInspect.js";

export { documentIdentity, guardDocumentEdit } from "./DocumentIdentity.js";
export { safeSliceUtf16 } from "./OfficeXmlHelpers.js";
export const MAX_WHOLE_DOCUMENT_BYTES = 40 * 1024 * 1024;
export const MAX_DELIMITED_DOCUMENT_BYTES = 100 * 1024 * 1024;
export const MAX_PDF_DOCUMENT_BYTES = 120 * 1024 * 1024;
export {
  type DocumentReadOptions,
  type DocumentScope,
  documentReadSchema,
  documentToolDescription,
} from "./DocumentReadContract.js";

function expandTildePath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return join(homedir(), trimmed.slice(2));
  }
  return trimmed;
}

function isContainedWithin(targetReal: string, rootReal: string): boolean {
  return isContainedPathForPlatform(targetReal, rootReal);
}

export async function resolveAuthorizedReadTarget(params: {
  rawPath: string;
  projectRoot: string;
  authorizedLocalPaths?: Iterable<string>;
  trustedExternalReadDirs?: string[];
  protectedFilePatterns?: string[];
  dataDir?: string | null;
}): Promise<string> {
  const raw = expandTildePath(String(params.rawPath ?? ""));
  if (!raw) {
    throw new Error("请提供有效的文件路径 path");
  }
  const rawProt = isProtectedSensitiveFile(raw, params.protectedFilePatterns);
  if (rawProt.protected) {
    throw new Error(
      `拒绝读取敏感文件（命中保护规则「${rawProt.matchedRule}」；可在设置 → 权限与安全中调整）`
    );
  }

  let resolvedTarget: string | null = null;
  try {
    resolvedTarget = await resolveProjectPath(params.projectRoot, raw, false);
  } catch (projectErr) {
    const candidate = isAbsolute(raw) ? resolve(raw) : resolve(params.projectRoot, raw);
    const realCandidate = await realpath(candidate).catch(() => null);
    if (realCandidate && params.authorizedLocalPaths) {
      for (const entry of params.authorizedLocalPaths) {
        if (!entry) continue;
        const resolvedEntry = resolve(entry);
        const realAuth = await realpath(resolvedEntry).catch(() => null);
        if (!realAuth || !(await isDirectCanonicalMatchAsync(resolvedEntry, realAuth))) continue;
        if (pathsEqual(realCandidate, realAuth) || isContainedWithin(realCandidate, realAuth)) {
          resolvedTarget = realCandidate;
          break;
        }
      }
    }
    if (!resolvedTarget) {
      resolvedTarget = await resolveTrustedExternalPath(
        raw,
        params.trustedExternalReadDirs,
        params.projectRoot
      );
    }
    if (!resolvedTarget) {
      throw projectErr;
    }
  }

  resolvedTarget = await realpath(resolvedTarget);
  const resolvedProt = isProtectedSensitiveFile(resolvedTarget, params.protectedFilePatterns);
  if (resolvedProt.protected) {
    throw new Error(`拒绝读取敏感文件（命中保护规则「${resolvedProt.matchedRule}」）`);
  }
  const hostBlocked = isBlockedSensitiveHostPath({
    realTargetPath: resolvedTarget,
    dataDir: params.dataDir,
    allowedDataSubdirs: [params.projectRoot],
    protectedFilePatterns: params.protectedFilePatterns,
  });
  if (hostBlocked.blocked) {
    throw new Error(`拒绝读取受保护路径（${hostBlocked.reason}）`);
  }
  return resolvedTarget;
}

export interface StructuredDocumentReadResult {
  path: string;
  kind: DocumentContent["kind"];
  sourceId: string;
  revision: string;
  scope: { nodeIds?: string[] };
  modalities: string[];
  mode: NonNullable<DocumentReadOptions["mode"]>;
  totalChars: number;
  offset: number;
  returnedChars: number;
  nextOffset: number | null;
  nextCursor: string | null;
  hasMore: boolean;
  totalPages?: number;
  totalLines?: number;
  pageRange?: [number, number];
  sheets?: string[];
  text: string;
  requested: string[];
  delivered: string[];
  remaining: string[];
  unavailable: string[];
  complete: boolean;
  images: DocumentImage[];
}

function assertSelectors(
  opts: DocumentReadOptions,
  ext: string,
  map: boolean,
  chart: boolean,
  image: boolean
) {
  if (opts.allowedNodeIds !== undefined && !map) throw new Error("分支授权不能用于其他文件类型");
  if (opts.nodeIds && !map) throw new Error("该文件不支持导图节点选择");
  if ((opts.startPage || opts.endPage) && ![".pdf", ".pptx", ".ppt"].includes(ext))
    throw new Error("该文件不支持页码选择");
  if ((opts.startParagraph || opts.endParagraph || opts.heading || opts.table) && ext !== ".docx")
    throw new Error("仅 .docx 支持段落、标题或表格选择");
  if (
    (opts.sheet || opts.range || opts.filter || opts.mode === "aggregate") &&
    ![".xlsx", ".xlsm", ".xls", ".csv", ".tsv"].includes(ext)
  )
    throw new Error("该文件不支持工作表或单元格操作");
  if (
    (opts.startLine || opts.endLine) &&
    (map ||
      chart ||
      image ||
      [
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
      ].includes(ext))
  )
    throw new Error("仅纯文本支持行号选择");
  if (opts.mode === "search" && !opts.query) throw new Error("请提供检索词 query");
  if (opts.mode !== "search" && opts.query) throw new Error("检索请使用 mode=search");
  if (opts.mode !== "read" && (opts.imageNumbers || opts.region || opts.layer !== "text"))
    throw new Error("读取图片请使用 mode=read");
  if (opts.imageNumbers && opts.layer === "text") throw new Error("读取图片请指定图片层");
  if (opts.region) {
    const { x, y, width, height } = opts.region;
    if (opts.layer !== "image" || x + width > 1 || y + height > 1)
      throw new Error("请使用 layer=image 和图片范围内的归一化坐标");
  }
}

function search(text: string, query: string) {
  const hits: string[] = [];
  let start = 0,
    line = 1;
  while (start < text.length) {
    const hit = text.indexOf(query, start);
    if (hit < 0) break;
    for (let i = start; i < hit; i++) if (text[i] === "\n") line++;
    hits.push(`offset:${hit} line:${line}`);
    start = hit + 1;
  }
  return hits.join("\n");
}

function cursorKey(opts: DocumentReadOptions, sourceId: string, revision: string) {
  const spec = {
    ...documentReadSchema.parse({ ...opts, path: opts.filePath, revision }),
    allowedNodeIds: opts.allowedNodeIds,
    imageRevisions: opts.imageRevisions,
    offset: undefined,
    maxChars: undefined,
    cursor: undefined,
    sourceId,
    revision,
  };
  return createHash("sha256").update(JSON.stringify(spec)).digest("base64url");
}

export async function readStructuredDocument(
  params: DocumentReadOptions
): Promise<StructuredDocumentReadResult> {
  const { filePath, allowedNodeIds, authorizeImage, signal } = params;
  signal?.throwIfAborted();
  const { path, ...selectors } = documentReadSchema.parse({ ...params, path: filePath });
  const ext = extname(path).toLowerCase();
  const map = ext === ".vmap" || path.toLowerCase().endsWith(".mindmap.json");
  const chart = isChartFileName(path);
  const image = [".png", ".jpg", ".jpeg", ".webp", ".gif"].includes(ext);
  const mode = selectors.mode ?? (selectors.query ? "search" : "read");
  const layer =
    mode !== "read" && selectors.layer === "auto"
      ? "text"
      : (selectors.layer ??
        (mode === "read" && (image || selectors.imageNumbers || selectors.region) ? "image" : "text"));
  const opts: DocumentReadOptions = {
    ...selectors,
    filePath: path,
    mode,
    layer,
    allowedNodeIds,
    authorizeImage,
    imageRevisions: params.imageRevisions,
    onImageReference: params.onImageReference,
    signal,
  };
  assertSelectors(opts, ext, map, chart, image);
  const info = await stat(path);
  if (
    [".xlsx", ".xlsm", ".xls", ".docx", ".pptx", ".ppt"].includes(ext) &&
    info.size > MAX_OFFICE_ARCHIVE_BYTES
  )
    throw new Error("Office 文档超出安全解压范围");
  if ((map || chart || ext === ".doc" || ext === ".eml") && info.size > MAX_WHOLE_DOCUMENT_BYTES)
    throw new Error("当前格式需要整体解码，超出安全装载范围");
  if (ext === ".zip" && info.size > MAX_ZIP_INSPECT_FILE_BYTES)
    throw new Error("ZIP 压缩包超出安全读取上限（100 MB）");
  if ([".csv", ".tsv"].includes(ext) && info.size > MAX_DELIMITED_DOCUMENT_BYTES)
    throw new Error("CSV/TSV 表格文件超出安全读取上限（100 MB）");
  if (ext === ".pdf" && info.size > MAX_PDF_DOCUMENT_BYTES)
    throw new Error("PDF 文档超出安全读取上限（120 MB）");
  const { stamp } = await documentStamp(path);
  const identity = await documentIdentity(path, signal);
  if (opts.revision && opts.revision !== identity.revision)
    throw new Error("文件版本已变更，不能继续拼接旧内容");
  const key = cursorKey(opts, identity.sourceId, identity.revision);
  if (opts.cursor) {
    const [token, position, extra] = opts.cursor.split(".");
    const offset = Number(position);
    if (
      token !== key ||
      extra !== undefined ||
      !position ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      (opts.offset !== undefined && offset !== opts.offset)
    ) {
      throw new Error("续读游标无效，文件版本、授权范围或所选内容已变化");
    }
    opts.offset = offset;
  }

  async function consume(content: DocumentContent): Promise<StructuredDocumentReadResult> {
    signal?.throwIfAborted();
    const { kind, location, totalPages, totalLines, pageRange, sheets, unavailable } = content;
    const images = await selectImages(opts, content, identity);
    const modalities = [
      ...(kind !== "image" ? ["text"] : []),
      ...(content.figures.length || kind === "pdf" ? ["image"] : []),
    ];
    if (kind === "image" && layer === "text" && mode !== "catalog")
      unavailable.push("图片无文字层，请用 layer=image");
    let body = content.text;
    if (mode === "catalog")
      body = [...content.catalog, ...content.figures.map((f) => `image:${f.number} ${f.label}`)].join("\n");
    else if (mode === "search" && content.offset === undefined) body = search(body, opts.query!);
    else if (layer === "image") body = "";
    const totalChars = content.totalChars ?? body.length;
    const offset = opts.offset ?? 0;
    if (offset > totalChars) throw new Error(`偏移超出所选内容范围（共 ${totalChars} 字符）`);
    const start = offset - (content.offset ?? 0);
    const requestedEnd = Math.min(body.length, start + (opts.maxChars ?? Infinity));
    const text = safeSliceUtf16(body, start, requestedEnd);
    const after = offset + text.length;
    const nextOffset = after < totalChars ? after : null;
    const nextCursor = nextOffset === null ? null : `${key}.${nextOffset}`;
    const target = `${mode} ${location} ${layer}${opts.region ? " crop=" + JSON.stringify(opts.region) : ""}`;
    const requested = [target];
    if (opts.imageNumbers) requested.push(...opts.imageNumbers.map((n) => `image:${n}`));
    const delivered = images.map((img) => `image:${img.imageNumber} ${img.label} id=${img.imageId}`);
    if (text.length) delivered.unshift(`${target} [${offset},${after})`);
    const remaining = nextOffset !== null ? [`${target} [${after},${totalChars})`] : [];
    signal?.throwIfAborted();
    if ((await documentStamp(path)).stamp !== stamp) throw new Error("原件已变化，请重新读取该范围");
    return {
      path,
      kind,
      ...identity,
      scope: { nodeIds: allowedNodeIds },
      modalities,
      mode,
      totalChars,
      offset,
      returnedChars: text.length,
      nextOffset,
      nextCursor,
      hasMore: nextOffset !== null,
      totalPages,
      totalLines,
      pageRange,
      sheets,
      text,
      requested,
      delivered,
      remaining,
      unavailable,
      complete: !remaining.length && !unavailable.length,
      images,
    };
  }
  if (ext === ".pdf") return readPdf(opts, consume);
  if ([".docx", ".doc", ".pptx", ".ppt"].includes(ext)) return consume(await readOffice(opts, ext));
  if ([".xlsx", ".xlsm", ".xls", ".csv", ".tsv"].includes(ext))
    return consume(await readSpreadsheet(opts, ext));
  if (ext === ".zip") {
    const rawZip = await readFile(path, { signal });
    const preview = inspectZipBuffer(rawZip, basename(path));
    const formatted = formatZipManifestForDocumentReader(preview);
    return consume({
      kind: "text",
      text: formatted.text,
      location: "archive",
      catalog: formatted.catalog,
      unavailable: formatted.unavailable,
      figures: [],
    });
  }
  if (ext === ".eml") {
    const parsed = await parseEmlFile(path, signal);
    const formatted = formatEmlForDocumentReader(parsed.preview);
    return consume({
      kind: "text",
      text: formatted.text,
      location: "email",
      catalog: formatted.catalog,
      unavailable: [],
      figures: [],
    });
  }
  if (map) return consume(await readMap(opts));
  if (chart) return consume(await readChart(opts));
  if (image)
    return consume({
      kind: "image",
      text: "",
      location: "image:1",
      catalog: [],
      figures: [{ number: 1, label: basename(path), load: () => loadImageFile(path, signal) }],
      unavailable: [],
    });
  return consume(await readText(opts, [".md", ".markdown", ".html", ".htm"].includes(ext)));
}

export type DocumentToolAccess = Omit<Parameters<typeof resolveAuthorizedReadTarget>[0], "rawPath"> & {
  documentScratchDir?: string;
  documentScopes?: ReadonlyMap<string, DocumentScope>;
  signal?: AbortSignal;
};
export async function readDocumentTool(args: unknown, access: DocumentToolAccess) {
  // Only host code supplies grants, scope, image resolver and cancellation.
  const { path, ...selection } = documentReadSchema.parse(args);
  // A host-returned rehearsal path belongs to this run. Linked resources keep their original grants.
  const scratch = access.documentScratchDir;
  const primary =
    scratch && isAbsolute(path) && toProjectRelativePosixPath(scratch, path)
      ? { projectRoot: scratch, dataDir: access.dataDir, protectedFilePatterns: access.protectedFilePatterns }
      : access;
  const resolveFile = () => resolveAuthorizedReadTarget({ ...primary, rawPath: path });
  const filePath = await resolveFile();
  const scope = access.documentScopes?.get(filePath);
  if (scope && selection.revision && selection.revision !== scope.revision)
    throw new Error("请求版本不在本轮授权范围内");
  const { images, ...result } = await readStructuredDocument({
    ...selection,
    filePath,
    revision: scope?.revision ?? selection.revision,
    allowedNodeIds: scope?.allowedNodeIds,
    imageRevisions: scope?.imageRevisions,
    signal: access.signal,
    authorizeImage: async (raw) => {
      const target = await resolveAuthorizedReadTarget({ ...access, rawPath: raw });
      const grant = access.documentScopes?.get(target);
      const realRoot = await realpath(access.projectRoot).catch(() => resolve(access.projectRoot));
      const projectAsset = isContainedWithin(filePath, realRoot) && isContainedWithin(target, realRoot);
      const explicit =
        grant ||
        Array.from(access.authorizedLocalPaths ?? []).some((entry) => canonicalPathsEqualSync(entry, target));
      if (!projectAsset && !explicit) throw new Error("文档链接未获独立授权");
      if (
        grant &&
        (grant.allowedNodeIds || (await documentIdentity(target, access.signal)).revision !== grant.revision)
      )
        throw new Error("图片授权失效");
      return target;
    },
  });
  if (scope?.sourceId && scope.sourceId !== result.sourceId) throw new Error("文件身份已变更，请重新授权");
  if (!pathsEqual(await resolveFile(), filePath) || access.documentScopes?.get(filePath) !== scope)
    throw new Error("文件授权已变化");
  return { outputText: JSON.stringify(result), images, locations: [{ path: filePath }] };
}
