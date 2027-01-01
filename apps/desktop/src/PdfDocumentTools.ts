import { lstat, readFile, stat } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import type { ApiToolExecResult } from "@veloom/acp-gateway";
import { degrees, PDFDocument } from "pdf-lib";
import { SPACE_INBOX_DIR_NAME } from "@veloom/shared/SpaceInbox.js";
import type { PermissionPolicy } from "@veloom/shared/Types.js";
import type { ToolPermission } from "./ExternalToolPermissions.js";
import { computeBufferSha256 } from "./FileSnapshotStore.js";
import { HARDENED_PDFJS_OPTIONS } from "./LocalMediaLimiter.js";
import { resolveAuthorizedOfficePath } from "./OfficeDocumentPaths.js";
import {
  buildDefaultEditedPdfPath,
  PDF_EDIT_TOOL_NAME,
  PDF_READ_TOOL_NAME,
  parsePdfPageSelection,
  type PdfEditAction,
} from "./PdfDocumentToolDefs.js";
import {
  appendStandardPdfAnnotation,
  applyPdfFormFields,
  applyPdfWatermarkHeaderFooter,
  extractPdfAnnotations,
  extractPdfFormFields,
  loadEditablePdfDocument,
  MAX_PDF_READ_BYTES,
  readValidatedPdfBytes,
  withPdfWriteLock,
  writePdfBytesAtomicallyWithTrash,
} from "./PdfLibHelpers.js";
import { resolvePdfJsNodeAssetOptions } from "./PdfJsNodeOptions.js";
import {
  assessPdfTextLayer,
  extractScannedPdfFallback,
  type PdfTextPageSample,
} from "./ScannedPdfFallback.js";

export {
  isPdfDocumentTool,
  PDF_DOCUMENT_TOOL_DEFINITIONS,
  PDF_DOCUMENT_TOOL_NAMES,
  PDF_EDIT_TOOL_NAME,
  PDF_READ_TOOL_NAME,
  parsePdfPageSelection,
} from "./PdfDocumentToolDefs.js";

export interface PdfDocumentToolContext {
  projectRoot: string;
  dataDir?: string | null;
  authorizedLocalPaths?: ReadonlySet<string>;
  readOnlyMountDirs?: readonly string[];
  permissionPolicy?: PermissionPolicy;
  signal?: AbortSignal;
  permit: (permission: ToolPermission) => Promise<boolean>;
  denied: () => ApiToolExecResult;
  onBeforeWrite?: (path: string) => Promise<void>;
  onWrite: (path: string) => void;
}

const MAX_READ_PAGES_PER_CALL = 30;

type PdfJsDocHandle = {
  numPages: number;
  getOutline: () => Promise<Array<{ title?: string }> | null>;
  getPage: (n: number) => Promise<{
    getViewport: (opts: { scale: number }) => { width: number; height: number };
    getTextContent: () => Promise<{
      items: Array<{ str?: string; transform?: number[]; width?: number; height?: number }>;
    }>;
  }>;
  cleanup?: () => Promise<void>;
  destroy?: () => Promise<void>;
};

async function loadPdfJs() {
  const pdfjs = (await import("pdfjs-dist/legacy/build/pdf.mjs")) as unknown as {
    getDocument: (src: {
      data: Uint8Array;
      cMapUrl?: string;
      cMapPacked?: boolean;
      standardFontDataUrl?: string;
      useSystemFonts?: boolean;
      disableFontFace?: boolean;
      verbosity?: number;
    }) => {
      promise: Promise<PdfJsDocHandle>;
      destroy?: () => Promise<void>;
    };
  };
  return pdfjs;
}

async function locateQuoteRectOnLoadedDoc(
  doc: PdfJsDocHandle,
  pageNumber: number,
  quote: string
): Promise<[number, number, number, number] | null> {
  const target = quote.replace(/\s+/g, "").toLowerCase();
  if (!target || pageNumber < 1 || pageNumber > doc.numPages) return null;
  const page = await doc.getPage(pageNumber);
  const tc = await page.getTextContent();
  let compact = "";
  const spans: Array<{ start: number; end: number; x1: number; y1: number; x2: number; y2: number }> = [];
  for (const item of tc.items) {
    if (!item.str || !item.transform) continue;
    const stripped = item.str.replace(/\s+/g, "").toLowerCase();
    if (!stripped) continue;
    const start = compact.length;
    compact += stripped;
    const end = compact.length;
    const x = item.transform[4] ?? 0;
    const y = item.transform[5] ?? 0;
    const h = Math.max(8, Math.abs(item.transform[3] ?? item.height ?? 11));
    const w = Math.max(6, item.width ?? stripped.length * h * 0.55);
    spans.push({ start, end, x1: x, y1: y - h * 0.2, x2: x + w, y2: y + h * 0.95 });
  }
  const idx = compact.indexOf(target);
  if (idx === -1) return null;
  const matchEnd = idx + target.length;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const s of spans) {
    if (s.end <= idx || s.start >= matchEnd) continue;
    minX = Math.min(minX, s.x1);
    minY = Math.min(minY, s.y1);
    maxX = Math.max(maxX, s.x2);
    maxY = Math.max(maxY, s.y2);
  }
  if (!Number.isFinite(minX)) return null;
  return [minX, minY, maxX, maxY];
}

async function readPdfTool(
  args: Record<string, unknown>,
  ctx: PdfDocumentToolContext
): Promise<ApiToolExecResult> {
  const rawPath = typeof args.path === "string" ? args.path : "";
  let resolved: { path: string; relativePath: string; insideProject: boolean };
  try {
    resolved = await resolveAuthorizedOfficePath({
      projectRoot: ctx.projectRoot,
      rawPath,
      mode: "read",
      authorizedLocalPaths: ctx.authorizedLocalPaths,
      readOnlyMountDirs: ctx.readOnlyMountDirs,
      protectedFilePatterns: ctx.permissionPolicy?.protectedFilePatterns,
      dataDir: ctx.dataDir,
    });
  } catch (err) {
    return { isError: true, outputText: err instanceof Error ? err.message : String(err) };
  }
  if (extname(resolved.path).toLowerCase() !== ".pdf") {
    return { isError: true, outputText: `Expected a .pdf file, received "${resolved.relativePath}".` };
  }

  const fileInfo = await stat(resolved.path);
  ctx.signal?.throwIfAborted();
  if (fileInfo.size > MAX_PDF_READ_BYTES) {
    return {
      isError: true,
      outputText: `PDF file exceeds the 120 MB read limit (${Math.round(fileInfo.size / (1024 * 1024))} MB).`,
    };
  }
  const rawBuf = await readFile(resolved.path);
  const revision = computeBufferSha256(rawBuf);
  const libDoc = await PDFDocument.load(rawBuf, { ignoreEncryption: true });
  const totalPages = libDoc.getPageCount();
  if (totalPages === 0) {
    return {
      outputText: JSON.stringify(
        {
          path: resolved.relativePath,
          revision,
          pageCount: 0,
          range: { startPage: 0, endPage: 0 },
          metadata: {
            title: libDoc.getTitle() ?? null,
            author: libDoc.getAuthor() ?? null,
            subject: libDoc.getSubject() ?? null,
          },
          outline: [],
          formFields: [],
          likelyScanned: false,
          pages: [],
        },
        null,
        2
      ),
    };
  }
  const startPage = Math.max(1, Math.min(totalPages, Math.floor(Number(args.startPage) || 1)));
  const reqEnd = Number(args.endPage);
  const endPage = Math.max(
    startPage,
    Math.min(
      totalPages,
      Number.isFinite(reqEnd) && reqEnd >= startPage
        ? Math.min(startPage + MAX_READ_PAGES_PER_CALL - 1, Math.floor(reqEnd))
        : Math.min(totalPages, startPage + 19)
    )
  );

  // AcroForm fields & existing user/AI review annotations
  const fields = args.includeFields !== false ? extractPdfFormFields(libDoc) : [];
  const annotations = extractPdfAnnotations(libDoc).filter(
    (ann) => ann.page >= startPage && ann.page <= endPage
  );

  // Extract page text & outline via pdfjs-dist
  const pdfjs = await loadPdfJs();
  const loadingTask = pdfjs.getDocument({
    data: new Uint8Array(rawBuf),
    ...resolvePdfJsNodeAssetOptions(),
    ...HARDENED_PDFJS_OPTIONS,
  });
  let jsDoc: PdfJsDocHandle | null = null;
  let outlineTitles: string[] = [];
  const pages: Array<{ page: number; text: string }> = [];
  const samples: PdfTextPageSample[] = [];
  try {
    jsDoc = await loadingTask.promise;
    if (args.includeOutline !== false) {
      const rawOutline = await jsDoc.getOutline().catch(() => null);
      if (Array.isArray(rawOutline)) {
        outlineTitles = rawOutline
          .map((item) => (typeof item?.title === "string" ? item.title.trim() : ""))
          .filter(Boolean)
          .slice(0, 60);
      }
    }
    for (let p = startPage; p <= endPage; p += 1) {
      ctx.signal?.throwIfAborted();
      const page = await jsDoc.getPage(p);
      ctx.signal?.throwIfAborted();
      const tc = await page.getTextContent();
      const text = tc.items
        .map((it) => (typeof it.str === "string" ? it.str : ""))
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();
      pages.push({ page: p, text });
      samples.push({ number: p, text, totalPages });
    }
  } finally {
    await jsDoc?.cleanup?.().catch(() => {});
    await (loadingTask.destroy?.() ?? jsDoc?.destroy?.() ?? Promise.resolve()).catch(() => {});
  }

  ctx.signal?.throwIfAborted();
  const assessment = assessPdfTextLayer(samples);
  let scannedFallback: { method: string; ocrText: string | null; note?: string } | undefined;
  if (assessment.isLikelyScanned) {
    try {
      ctx.signal?.throwIfAborted();
      const fb = await extractScannedPdfFallback(resolved.path, {
        maxPages: Math.min(6, endPage - startPage + 1),
        signal: ctx.signal,
      });
      if (fb.method !== "none") {
        scannedFallback = {
          method: fb.method,
          ocrText: fb.ocrText,
          ...(startPage > 1 ? { note: "OCR fallback currently inspects leading pages from page 1." } : {}),
        };
      }
    } catch (err) {
      if (ctx.signal?.aborted || (err instanceof Error && err.name === "AbortError")) {
        throw err;
      }
      // ignore non-abort fallback error
    }
  }

  return {
    outputText: JSON.stringify(
      {
        path: resolved.relativePath,
        revision,
        pageCount: totalPages,
        range: { startPage, endPage },
        metadata: {
          title: libDoc.getTitle() ?? null,
          author: libDoc.getAuthor() ?? null,
          subject: libDoc.getSubject() ?? null,
        },
        outline: outlineTitles,
        formFields: fields,
        annotations,
        likelyScanned: assessment.isLikelyScanned,
        scannedFallback,
        pages,
      },
      null,
      2
    ),
  };
}

function createPdfWriteRecheck(targetPath: string, ctx: PdfDocumentToolContext): () => Promise<void> {
  return async (): Promise<void> => {
    const rawInfo = await lstat(targetPath).catch(() => null);
    if (rawInfo?.isSymbolicLink()) {
      throw new Error(`Refusing to overwrite or trash symlink target: ${targetPath}`);
    }
    if (rawInfo && !rawInfo.isFile()) {
      throw new Error(`Target is not a regular file: ${targetPath}`);
    }
    const verified = await resolveAuthorizedOfficePath({
      projectRoot: ctx.projectRoot,
      rawPath: targetPath,
      mode: "write",
      allowMissing: true,
      authorizedLocalPaths: ctx.authorizedLocalPaths,
      protectedFilePatterns: ctx.permissionPolicy?.protectedFilePatterns,
      dataDir: ctx.dataDir,
    });
    if (extname(verified.path).toLowerCase() !== ".pdf") {
      throw new Error(`Output path must end with .pdf: ${verified.relativePath}`);
    }
  };
}

async function approvePdfWrite(
  targetPath: string,
  ctx: PdfDocumentToolContext,
  summary: string
): Promise<ApiToolExecResult | null> {
  if (ctx.signal?.aborted) {
    return { isError: true, outputText: "PDF operation aborted." };
  }
  if (extname(targetPath).toLowerCase() !== ".pdf") {
    return { isError: true, outputText: `Output path must end with .pdf: ${targetPath}` };
  }
  const preInfo = await lstat(targetPath).catch(() => null);
  if (preInfo?.isSymbolicLink()) {
    return { isError: true, outputText: `Refusing to overwrite or trash symlink target: ${targetPath}` };
  }
  if (preInfo && !preInfo.isFile()) {
    return { isError: true, outputText: `Target is not a regular file: ${targetPath}` };
  }
  const exists = Boolean(preInfo);
  const approved = await ctx.permit({
    title: exists ? `覆盖 PDF 文件：${targetPath}` : `生成 PDF 文件：${targetPath}`,
    kind: "edit",
    summary: exists ? `${summary}（覆盖前旧文件将移入系统废纸篓）` : summary,
    permKey: `pdf:write:${targetPath}`,
    file: { path: targetPath, create: !exists },
  });
  if (!approved) return ctx.denied();
  if (ctx.signal?.aborted) {
    return { isError: true, outputText: "PDF operation aborted." };
  }
  return null;
}

type PreparedPdfEdit =
  | { error: ApiToolExecResult }
  | {
      bytes: Uint8Array;
      summary: string;
      payload: Record<string, unknown>;
    };

async function runLockedPdfEditWrite(params: {
  targetPath: string;
  sourcePath?: string;
  ctx: PdfDocumentToolContext;
  recomputeUnderLock: boolean;
  expectedRevision?: string;
  prepare: () => Promise<PreparedPdfEdit>;
}): Promise<ApiToolExecResult> {
  const initial = await params.prepare();
  if ("error" in initial) return initial.error;

  const denied = await approvePdfWrite(params.targetPath, params.ctx, initial.summary);
  if (denied) return denied;

  const recheck = createPdfWriteRecheck(params.targetPath, params.ctx);
  const finalResult = await withPdfWriteLock(
    params.targetPath,
    async () => {
      if (params.expectedRevision) {
        const revPath = params.sourcePath ?? params.targetPath;
        const currentBytes = await readFile(revPath).catch(() => null);
        if (!currentBytes || computeBufferSha256(currentBytes) !== params.expectedRevision) {
          return {
            isError: true,
            outputText: "PDF file changed on disk since last read (expectedRevision mismatch).",
          } satisfies ApiToolExecResult;
        }
      }
      const committed = params.recomputeUnderLock ? await params.prepare() : initial;
      if ("error" in committed) return committed.error;
      await params.ctx.onBeforeWrite?.(params.targetPath);
      await writePdfBytesAtomicallyWithTrash(params.targetPath, committed.bytes, {
        projectRoot: params.ctx.projectRoot,
        recheck,
        lockHeld: true,
      });
      return {
        outputText: JSON.stringify({
          ...committed.payload,
          revision: computeBufferSha256(committed.bytes),
        }),
      } satisfies ApiToolExecResult;
    },
    { projectRoot: params.ctx.projectRoot, recheck }
  );
  if (!finalResult.isError) {
    params.ctx.onWrite(params.targetPath);
  }
  return finalResult;
}

function defaultPdfOutputForSource(
  src: { path: string; insideProject: boolean },
  projectRoot: string,
  action: PdfEditAction
): string {
  const defaultPath = buildDefaultEditedPdfPath(src.path, action);
  if (src.insideProject) return defaultPath;
  return join(projectRoot, SPACE_INBOX_DIR_NAME, basename(defaultPath));
}

async function editPdfTool(
  args: Record<string, unknown>,
  ctx: PdfDocumentToolContext
): Promise<ApiToolExecResult> {
  const action = String(args.action ?? "") as PdfEditAction;
  const validActions: PdfEditAction[] = [
    "merge",
    "split",
    "extract_pages",
    "reorder_rotate_delete",
    "watermark_header_footer",
    "fill_form",
    "annotate",
  ];
  if (!validActions.includes(action)) {
    return { isError: true, outputText: `Unsupported PDF action "${action}".` };
  }

  const resolveRead = async (p: string) => {
    const resolved = await resolveAuthorizedOfficePath({
      projectRoot: ctx.projectRoot,
      rawPath: p,
      mode: "read",
      authorizedLocalPaths: ctx.authorizedLocalPaths,
      readOnlyMountDirs: ctx.readOnlyMountDirs,
      protectedFilePatterns: ctx.permissionPolicy?.protectedFilePatterns,
      dataDir: ctx.dataDir,
    });
    if (extname(resolved.path).toLowerCase() !== ".pdf") {
      throw new Error(`Expected a .pdf file, received "${resolved.relativePath}".`);
    }
    const info = await stat(resolved.path);
    if (!info.isFile()) {
      throw new Error(`Target is not a regular file: "${resolved.relativePath}".`);
    }
    if (info.size > MAX_PDF_READ_BYTES) {
      throw new Error(
        `PDF file "${resolved.relativePath}" exceeds the 120 MB read limit (${Math.round(info.size / (1024 * 1024))} MB).`
      );
    }
    return resolved;
  };
  const resolveWrite = async (p: string) => {
    const out = await resolveAuthorizedOfficePath({
      projectRoot: ctx.projectRoot,
      rawPath: p,
      mode: "write",
      allowMissing: true,
      authorizedLocalPaths: ctx.authorizedLocalPaths,
      protectedFilePatterns: ctx.permissionPolicy?.protectedFilePatterns,
      dataDir: ctx.dataDir,
    });
    if (extname(out.path).toLowerCase() !== ".pdf") {
      throw new Error(`Output path must use .pdf extension, received "${out.relativePath}".`);
    }
    return out;
  };

  try {
    if (action === "merge") {
      const rawPaths = Array.isArray(args.paths)
        ? args.paths.filter((x): x is string => typeof x === "string")
        : [];
      if (rawPaths.length < 2) {
        return { isError: true, outputText: "merge requires at least 2 source PDF paths in 'paths'." };
      }
      if (rawPaths.length > 50) {
        return { isError: true, outputText: "单次最多合并 50 份 PDF 文件，请分批处理。" };
      }
      const sources = await Promise.all(rawPaths.map((p) => resolveRead(p)));
      const outSpec =
        typeof args.outputPath === "string" && args.outputPath.trim()
          ? args.outputPath.trim()
          : defaultPdfOutputForSource(sources[0]!, ctx.projectRoot, "merge");
      const outResolved = await resolveWrite(outSpec);
      const isInPlace = sources.some((src) => src.path === outResolved.path);

      return await runLockedPdfEditWrite({
        targetPath: outResolved.path,
        ctx,
        recomputeUnderLock: isInPlace,
        expectedRevision: typeof args.expectedRevision === "string" ? args.expectedRevision : undefined,
        prepare: async () => {
          const MAX_MERGE_CUMULATIVE_BYTES = 128 * 1024 * 1024;
          const MAX_MERGE_CUMULATIVE_PAGES = 2_000;
          let cumulativeBytes = 0;
          const merged = await PDFDocument.create();
          for (const src of sources) {
            const bytes = await readValidatedPdfBytes(src.path, src.relativePath);
            cumulativeBytes += bytes.length;
            if (cumulativeBytes > MAX_MERGE_CUMULATIVE_BYTES) {
              throw new Error("合并的 PDF 累计体积超过 128 MB 安全上限，请减少文件数后重试。");
            }
            const loaded = await loadEditablePdfDocument(bytes, src.relativePath);
            if (merged.getPageCount() + loaded.getPageCount() > MAX_MERGE_CUMULATIVE_PAGES) {
              throw new Error("合并后的 PDF 累计页数超过 2000 页安全上限，请分批合并。");
            }
            const copied = await merged.copyPages(loaded, loaded.getPageIndices());
            for (const page of copied) merged.addPage(page);
          }
          const outBytes = await merged.save();
          return {
            bytes: outBytes,
            summary: `合并 ${sources.length} 份 PDF（共 ${merged.getPageCount()} 页）`,
            payload: {
              ok: true,
              action,
              path: outResolved.relativePath,
              pageCount: merged.getPageCount(),
              bytes: outBytes.length,
            },
          };
        },
      });
    }

    const rawPath = typeof args.path === "string" ? args.path : "";
    const src = await resolveRead(rawPath);
    const outSpec =
      typeof args.outputPath === "string" && args.outputPath.trim()
        ? args.outputPath.trim()
        : defaultPdfOutputForSource(src, ctx.projectRoot, action);
    const outResolved = await resolveWrite(outSpec);
    const isInPlace = src.path === outResolved.path;

    if (action === "split" || action === "extract_pages") {
      return await runLockedPdfEditWrite({
        targetPath: outResolved.path,
        sourcePath: src.path,
        ctx,
        recomputeUnderLock: isInPlace,
        expectedRevision: typeof args.expectedRevision === "string" ? args.expectedRevision : undefined,
        prepare: async () => {
          const srcBytes = await readValidatedPdfBytes(src.path, src.relativePath);
          const loaded = await loadEditablePdfDocument(srcBytes, src.relativePath);
          const selected = parsePdfPageSelection(args.pages, loaded.getPageCount());
          if (selected.length === 0) {
            return {
              error: {
                isError: true,
                outputText: `No valid pages selected from total ${loaded.getPageCount()} pages.`,
              },
            };
          }
          const nextDoc = await PDFDocument.create();
          const copied = await nextDoc.copyPages(
            loaded,
            selected.map((p) => p - 1)
          );
          for (const page of copied) nextDoc.addPage(page);
          const outBytes = await nextDoc.save();
          return {
            bytes: outBytes,
            summary: `从 ${src.relativePath} 提取 ${selected.length} 页`,
            payload: {
              ok: true,
              action,
              path: outResolved.relativePath,
              pages: selected,
              pageCount: nextDoc.getPageCount(),
              bytes: outBytes.length,
            },
          };
        },
      });
    }

    if (action === "reorder_rotate_delete") {
      return await runLockedPdfEditWrite({
        targetPath: outResolved.path,
        sourcePath: src.path,
        ctx,
        recomputeUnderLock: isInPlace,
        expectedRevision: typeof args.expectedRevision === "string" ? args.expectedRevision : undefined,
        prepare: async () => {
          const srcBytes = await readValidatedPdfBytes(src.path, src.relativePath);
          const loaded = await loadEditablePdfDocument(srcBytes, src.relativePath);
          const total = loaded.getPageCount();
          const deleteSet = new Set(parsePdfPageSelection(args.deletePages, total));
          const baseOrder =
            Array.isArray(args.order) && args.order.length > 0
              ? parsePdfPageSelection(args.order, total)
              : Array.from({ length: total }, (_, i) => i + 1);
          const finalOrder = baseOrder.filter((p) => !deleteSet.has(p));
          if (finalOrder.length === 0) {
            return { error: { isError: true, outputText: "Cannot delete all pages from PDF." } };
          }
          const rotations =
            args.rotations && typeof args.rotations === "object"
              ? (args.rotations as Record<string, unknown>)
              : {};
          const nextDoc = await PDFDocument.create();
          const copied = await nextDoc.copyPages(
            loaded,
            finalOrder.map((p) => p - 1)
          );
          copied.forEach((page, i) => {
            const origPageNum = finalOrder[i]!;
            const degVal = Number(rotations[String(origPageNum)] ?? 0);
            if (Number.isFinite(degVal) && degVal % 90 === 0 && degVal !== 0) {
              const normalizedAngle = (((page.getRotation().angle + degVal) % 360) + 360) % 360;
              page.setRotation(degrees(normalizedAngle));
            }
            nextDoc.addPage(page);
          });
          const outBytes = await nextDoc.save();
          return {
            bytes: outBytes,
            summary: `重排/旋转/删页（输出 ${finalOrder.length} 页）`,
            payload: {
              ok: true,
              action,
              path: outResolved.relativePath,
              pageCount: finalOrder.length,
              bytes: outBytes.length,
            },
          };
        },
      });
    }

    if (action === "watermark_header_footer") {
      return await runLockedPdfEditWrite({
        targetPath: outResolved.path,
        sourcePath: src.path,
        ctx,
        recomputeUnderLock: isInPlace,
        expectedRevision: typeof args.expectedRevision === "string" ? args.expectedRevision : undefined,
        prepare: async () => {
          const srcBytes = await readValidatedPdfBytes(src.path, src.relativePath);
          const doc = await loadEditablePdfDocument(srcBytes, src.relativePath);
          const { pageCount: total } = await applyPdfWatermarkHeaderFooter(doc, {
            watermark: typeof args.watermark === "string" ? args.watermark : "",
            header: typeof args.header === "string" ? args.header : "",
            footer: typeof args.footer === "string" ? args.footer : "",
            pageNumbers: Boolean(args.pageNumbers),
            opacity: Number(args.opacity) || 0.22,
          });
          const outBytes = await doc.save();
          return {
            bytes: outBytes,
            summary: `添加水印/页眉页脚（${total} 页）`,
            payload: {
              ok: true,
              action,
              path: outResolved.relativePath,
              pageCount: total,
              bytes: outBytes.length,
            },
          };
        },
      });
    }

    if (action === "fill_form") {
      return await runLockedPdfEditWrite({
        targetPath: outResolved.path,
        sourcePath: src.path,
        ctx,
        recomputeUnderLock: isInPlace,
        expectedRevision: typeof args.expectedRevision === "string" ? args.expectedRevision : undefined,
        prepare: async () => {
          const srcBytes = await readValidatedPdfBytes(src.path, src.relativePath);
          const doc = await loadEditablePdfDocument(srcBytes, src.relativePath);
          const fieldsArg =
            args.fields && typeof args.fields === "object" ? (args.fields as Record<string, unknown>) : {};
          const { filled, missing } = await applyPdfFormFields(doc, fieldsArg, Boolean(args.flatten));
          const outBytes = await doc.save();
          return {
            bytes: outBytes,
            summary: `填写 PDF 表单（已填 ${filled.length} 项）`,
            payload: {
              ok: true,
              action,
              path: outResolved.relativePath,
              filled,
              missing,
              flattened: Boolean(args.flatten),
              bytes: outBytes.length,
            },
          };
        },
      });
    }

    // action === "annotate"
    const rawAnnots = Array.isArray(args.annotations) ? args.annotations : [];
    if (rawAnnots.length === 0) {
      return { isError: true, outputText: "annotate requires at least one entry in 'annotations'." };
    }
    return await runLockedPdfEditWrite({
      targetPath: outResolved.path,
      sourcePath: src.path,
      ctx,
      recomputeUnderLock: isInPlace,
      expectedRevision: typeof args.expectedRevision === "string" ? args.expectedRevision : undefined,
      prepare: async () => {
        const srcBytes = await readValidatedPdfBytes(src.path, src.relativePath);
        const doc = await loadEditablePdfDocument(srcBytes, src.relativePath);
        const pages = doc.getPages();
        let addedCount = 0;
        const skippedQuotes: Array<{ page: number; quote: string }> = [];

        const needsQuoteSearch = rawAnnots.some((raw) => {
          if (!raw || typeof raw !== "object") return false;
          const item = raw as { rect?: unknown; quote?: unknown };
          return !Array.isArray(item.rect) && typeof item.quote === "string" && item.quote.trim().length > 0;
        });
        let quoteLoadingTask: { promise: Promise<PdfJsDocHandle>; destroy?: () => Promise<void> } | null =
          null;
        let quoteJsDoc: PdfJsDocHandle | null = null;
        try {
          if (needsQuoteSearch) {
            const pdfjs = await loadPdfJs();
            quoteLoadingTask = pdfjs.getDocument({
              data: new Uint8Array(srcBytes),
              ...resolvePdfJsNodeAssetOptions(),
              ...HARDENED_PDFJS_OPTIONS,
            });
            quoteJsDoc = await quoteLoadingTask.promise;
          }

          for (const raw of rawAnnots) {
            if (!raw || typeof raw !== "object") continue;
            const item = raw as {
              page?: number;
              kind?: "highlight" | "underline" | "strikeout" | "note";
              color?: "yellow" | "green" | "red" | "blue";
              quote?: string;
              note?: string;
              rect?: number[];
              author?: string;
            };
            const pageNum = Math.floor(Number(item.page) || 0);
            if (pageNum < 1 || pageNum > pages.length) continue;
            const page = pages[pageNum - 1]!;
            const { width, height } = page.getSize();
            const kind =
              item.kind === "note" || item.kind === "underline" || item.kind === "strikeout"
                ? item.kind
                : "highlight";
            let rect: [number, number, number, number] | null = null;
            const trimmedQuote = typeof item.quote === "string" ? item.quote.trim() : "";
            if (
              Array.isArray(item.rect) &&
              item.rect.length === 4 &&
              item.rect.every((n) => Number.isFinite(n))
            ) {
              rect = [item.rect[0]!, item.rect[1]!, item.rect[2]!, item.rect[3]!];
            } else if (quoteJsDoc && trimmedQuote) {
              rect = await locateQuoteRectOnLoadedDoc(quoteJsDoc, pageNum, trimmedQuote);
              if (!rect && kind !== "note") {
                skippedQuotes.push({ page: pageNum, quote: trimmedQuote });
                continue;
              }
            }
            if (!rect) {
              rect =
                kind === "note"
                  ? [width - 56, height - 56, width - 32, height - 32]
                  : [48, height - 72, Math.min(width - 48, 320), height - 52];
            }
            const contents =
              typeof item.note === "string" ? item.note : typeof item.quote === "string" ? item.quote : "";
            const author =
              typeof item.author === "string" && item.author.trim() ? item.author.trim() : "Veloom";

            appendStandardPdfAnnotation(doc, page, { kind, color: item.color, rect, contents, author });
            addedCount += 1;
          }
        } finally {
          await quoteJsDoc?.cleanup?.().catch(() => {});
          await (quoteLoadingTask?.destroy?.() ?? quoteJsDoc?.destroy?.() ?? Promise.resolve()).catch(
            () => {}
          );
        }

        if (addedCount === 0) {
          return {
            error: {
              isError: true,
              outputText: `No valid annotations could be applied (document has ${pages.length} pages).`,
            },
          };
        }

        const outBytes = await doc.save();
        return {
          bytes: outBytes,
          summary: `写入 ${addedCount} 条标准 PDF 审阅批注`,
          payload: {
            ok: true,
            action,
            path: outResolved.relativePath,
            addedAnnotations: addedCount,
            ...(skippedQuotes.length > 0 ? { skippedQuotes } : {}),
            bytes: outBytes.length,
          },
        };
      },
    });
  } catch (err) {
    return { isError: true, outputText: err instanceof Error ? err.message : String(err) };
  }
}

export async function executePdfDocumentTool(
  name: string,
  args: Record<string, unknown>,
  ctx: PdfDocumentToolContext
): Promise<ApiToolExecResult> {
  if (name === PDF_READ_TOOL_NAME) return readPdfTool(args, ctx);
  if (name === PDF_EDIT_TOOL_NAME) return editPdfTool(args, ctx);
  return { isError: true, outputText: `Unknown PDF tool "${name}".` };
}
