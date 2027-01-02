import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import type { ApiMaterialImage, ApiToolExecResult } from "@veloom/acp-gateway";
import { withPathWriteLock } from "@veloom/shared/DirectoryWriteLock.js";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import type { PermissionPolicy } from "@veloom/shared/Types.js";
import { renameWithWinRetry } from "@veloom/shared/WinFsHelpers.js";
import type { ToolPermission } from "./ExternalToolPermissions.js";
import {
  ALLOWED_CONVERT_FORMATS,
  DOCUMENT_CONVERT_TOOL_NAME,
  DOCUMENT_RECALCULATE_TOOL_NAME,
  DOCUMENT_RENDER_TOOL_NAME,
  detectPdfPageCount,
  parseRequestedPages,
  RECALCULABLE_EXTS,
  RENDERABLE_EXTS,
  resolveAuthorizedOfficePath,
  scanXlsxCachedFormulaErrors,
} from "./OfficeDocumentPaths.js";
import { findSofficeBinary } from "./OfficePreview.js";
import {
  type ConvertIsolatedParams,
  type ConvertIsolatedResult,
  convertIsolated,
  findMacRasterizerBinary,
  findPdftoppmBinary,
  runProcessIsolated,
} from "./OfficeProcessRunner.js";
import { isContainedPath } from "./SecurityRules.js";

export {
  DOCUMENT_CONVERT_TOOL_NAME,
  DOCUMENT_RECALCULATE_TOOL_NAME,
  DOCUMENT_RENDER_TOOL_NAME,
  isOfficeDocumentTool,
  OFFICE_DOCUMENT_TOOL_DEFINITIONS,
  OFFICE_DOCUMENT_TOOL_NAMES,
  parseRequestedPages,
  resolveAuthorizedOfficePath,
} from "./OfficeDocumentPaths.js";

const DEFAULT_RENDER_DPI = 144;
const MIN_RENDER_DPI = 72;
const MAX_RENDER_DPI = 220;
const MAX_SINGLE_IMAGE_BYTES = 6 * 1024 * 1024;
const MAX_TOTAL_IMAGES_BYTES = 20 * 1024 * 1024;

export interface OfficeDocumentToolDeps {
  findSoffice?: () => Promise<string | null>;
  findPdftoppm?: () => Promise<string | null>;
  findMacRasterizer?: () => Promise<{ kind: "sips" | "qlmanage"; path: string } | null>;
  convert?: (params: ConvertIsolatedParams) => Promise<ConvertIsolatedResult>;
  runProcess?: typeof runProcessIsolated;
}

export interface OfficeDocumentToolContext {
  replication?: boolean;
  scratchDir?: string;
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
  deps?: OfficeDocumentToolDeps;
}

function makePageImage(
  pngBuf: Buffer,
  relativePath: string,
  fileName: string,
  revision: string,
  pageNo: number,
  imageNumber: number
): ApiMaterialImage {
  return {
    mimeType: "image/png",
    dataBase64: pngBuf.toString("base64"),
    source: "document",
    sourceId: relativePath,
    revision,
    page: pageNo,
    imageNumber,
    imageId: `${relativePath}:p${pageNo}:${revision}`,
    label: `${fileName} (page ${pageNo})`,
  };
}

async function assertNoSymlinkDirSegments(baseDir: string, relDir: string): Promise<void> {
  if (!relDir) return;
  let cursor = baseDir;
  for (const seg of relDir.split(sep).filter(Boolean)) {
    cursor = join(cursor, seg);
    const segStat = await lstat(cursor).catch(() => null);
    if (!segStat) break;
    if (segStat.isSymbolicLink()) {
      throw new Error(`Refusing to write through symlinked directory: ${cursor}`);
    }
    if (!segStat.isDirectory()) {
      throw new Error(`Target parent is not a directory: ${cursor}`);
    }
  }
}

async function verifyOfficeWriteTarget(params: {
  projectRoot: string;
  targetPath: string;
  allowMissing: boolean;
  createDirs: boolean;
  allowMissingDir?: boolean;
  protectedFilePatterns?: string[];
  dataDir?: string | null;
}): Promise<{
  realTargetDir: string;
  realTargetPath: string;
  existingRegularFile: boolean;
  existingMode: number;
}> {
  const fileName = basename(params.targetPath);
  if (!fileName || fileName === "." || fileName === "..") {
    throw new Error(`Invalid output document path: ${params.targetPath}`);
  }
  const rawInfo = await lstat(params.targetPath).catch(() => null);
  if (rawInfo?.isSymbolicLink()) {
    throw new Error(`Refusing to overwrite or trash symlink target: ${params.targetPath}`);
  }
  if (rawInfo && !rawInfo.isFile()) {
    throw new Error(`Target is not a regular file: ${params.targetPath}`);
  }
  await resolveAuthorizedOfficePath({
    projectRoot: params.projectRoot,
    rawPath: params.targetPath,
    mode: "write",
    allowMissing: params.allowMissing,
    protectedFilePatterns: params.protectedFilePatterns,
    dataDir: params.dataDir,
  });

  const resolvedRoot = resolve(params.projectRoot);
  const realRoot = await realpath(resolvedRoot);
  const resolvedTargetDir = resolve(dirname(params.targetPath));
  let relDir: string;
  if (isContainedPath(resolvedTargetDir, realRoot)) {
    relDir = relative(realRoot, resolvedTargetDir);
  } else if (isContainedPath(resolvedTargetDir, resolvedRoot)) {
    relDir = relative(resolvedRoot, resolvedTargetDir);
  } else {
    throw new Error(`Target directory escapes authorized workspace: ${params.targetPath}`);
  }

  await assertNoSymlinkDirSegments(realRoot, relDir);
  const canonicalDir = relDir ? join(realRoot, relDir) : realRoot;
  if (params.createDirs) {
    await mkdir(canonicalDir, { recursive: true });
  } else if (params.allowMissingDir) {
    const dirExists = await lstat(canonicalDir)
      .then(() => true)
      .catch(() => false);
    if (!dirExists) {
      const plannedTargetPath = join(canonicalDir, fileName);
      if (!isContainedPath(plannedTargetPath, realRoot) || plannedTargetPath === realRoot) {
        throw new Error(`Target file path escapes authorized workspace: ${params.targetPath}`);
      }
      return {
        realTargetDir: canonicalDir,
        realTargetPath: plannedTargetPath,
        existingRegularFile: false,
        existingMode: 0o600,
      };
    }
  }
  await assertNoSymlinkDirSegments(realRoot, relDir);
  const realTargetDir = await realpath(canonicalDir);
  if (!isContainedPath(realTargetDir, realRoot)) {
    throw new Error(`Target directory escapes authorized workspace: ${params.targetPath}`);
  }
  const realTargetPath = join(realTargetDir, fileName);
  if (!isContainedPath(realTargetPath, realRoot) || realTargetPath === realRoot) {
    throw new Error(`Target file path escapes authorized workspace: ${params.targetPath}`);
  }

  const targetLstat = await lstat(realTargetPath).catch(() => null);
  if (targetLstat) {
    if (targetLstat.isSymbolicLink()) {
      throw new Error(`Refusing to overwrite or trash symlink target: ${params.targetPath}`);
    }
    if (!targetLstat.isFile()) {
      throw new Error(`Target is not a regular file: ${params.targetPath}`);
    }
    const realFile = await realpath(realTargetPath);
    if (!isContainedPath(realFile, realRoot) || realFile === realRoot) {
      throw new Error(`Target file escapes authorized workspace: ${params.targetPath}`);
    }
  } else if (!params.allowMissing) {
    throw new Error(`Document not found: ${params.targetPath}`);
  }

  return {
    realTargetDir,
    realTargetPath,
    existingRegularFile: Boolean(targetLstat),
    existingMode: targetLstat ? targetLstat.mode & 0o777 : 0o600,
  };
}

async function copyFileExclusively(srcPath: string, stagePath: string, mode: number): Promise<void> {
  const outHandle = await open(stagePath, "wx", mode || 0o600);
  try {
    const inHandle = await open(srcPath, "r");
    try {
      const chunk = Buffer.allocUnsafe(256 * 1024);
      let position = 0;
      for (;;) {
        const { bytesRead } = await inHandle.read(chunk, 0, chunk.length, position);
        if (bytesRead === 0) break;
        await outHandle.write(chunk, 0, bytesRead);
        position += bytesRead;
      }
    } finally {
      await inHandle.close();
    }
    await outHandle.sync();
  } finally {
    await outHandle.close();
  }
}

async function stageAndReplaceWorkspaceFile(params: {
  projectRoot: string;
  targetPath: string;
  sourceTempPath: string;
  allowMissing: boolean;
  protectedFilePatterns?: string[];
  stagePrefix: string;
  lockHeld?: boolean;
  dataDir?: string | null;
}): Promise<string> {
  const commit = async (): Promise<string> => {
    const verified = await verifyOfficeWriteTarget({
      projectRoot: params.projectRoot,
      targetPath: params.targetPath,
      allowMissing: params.allowMissing,
      createDirs: params.allowMissing,
      protectedFilePatterns: params.protectedFilePatterns,
      dataDir: params.dataDir,
    });
    const stagePath = join(
      verified.realTargetDir,
      `${params.stagePrefix}-${Date.now()}-${randomUUID().slice(0, 8)}-${basename(verified.realTargetPath)}`
    );
    try {
      await copyFileExclusively(params.sourceTempPath, stagePath, verified.existingMode);
      const preCommit = await verifyOfficeWriteTarget({
        projectRoot: params.projectRoot,
        targetPath: params.targetPath,
        allowMissing: params.allowMissing,
        createDirs: false,
        protectedFilePatterns: params.protectedFilePatterns,
        dataDir: params.dataDir,
      });
      if (preCommit.realTargetPath !== verified.realTargetPath) {
        throw new Error(`Target path changed during Office write: ${params.targetPath}`);
      }
      if (preCommit.existingRegularFile) {
        // Trash a recoverable copy before the single atomic replacement. Moving
        // the live file first would leave its path empty if rename failed.
        const previous = join(
          verified.realTargetDir,
          `.veloom-previous-${randomUUID()}${extname(preCommit.realTargetPath)}`
        );
        await copyFile(
          preCommit.realTargetPath,
          previous,
          constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE
        );
        await moveToSystemTrash(previous);
      }
      await renameWithWinRetry(stagePath, preCommit.realTargetPath);
      return preCommit.realTargetPath;
    } catch (stageErr) {
      await moveToSystemTrash(stagePath).catch(() => {});
      throw stageErr;
    }
  };

  if (params.lockHeld) {
    return await commit();
  }
  const initial = await verifyOfficeWriteTarget({
    projectRoot: params.projectRoot,
    targetPath: params.targetPath,
    allowMissing: params.allowMissing,
    createDirs: params.allowMissing,
    protectedFilePatterns: params.protectedFilePatterns,
    dataDir: params.dataDir,
  });
  return withPathWriteLock(initial.realTargetPath, commit);
}

export async function executeOfficeDocumentTool(
  name: string,
  args: Record<string, unknown>,
  ctx: OfficeDocumentToolContext
): Promise<ApiToolExecResult> {
  const findSoffice = ctx.deps?.findSoffice ?? (() => findSofficeBinary());
  const findPdftoppm = ctx.deps?.findPdftoppm ?? (() => findPdftoppmBinary());
  const findMacRasterizer = ctx.deps?.findMacRasterizer ?? (() => findMacRasterizerBinary());
  const convertDoc = ctx.deps?.convert ?? convertIsolated;
  const runProc = ctx.deps?.runProcess ?? runProcessIsolated;

  if (name === DOCUMENT_RENDER_TOOL_NAME) {
    const rawPath = typeof args.path === "string" ? args.path : "";
    let resolved: { path: string; relativePath: string; insideProject: boolean };
    try {
      resolved = await resolveAuthorizedOfficePath({
        projectRoot: ctx.projectRoot,
        rawPath,
        mode: "read",
        scratchDir: ctx.replication ? ctx.scratchDir : undefined,
        authorizedLocalPaths: ctx.authorizedLocalPaths,
        readOnlyMountDirs: ctx.readOnlyMountDirs,
        protectedFilePatterns: ctx.permissionPolicy?.protectedFilePatterns,
        dataDir: ctx.dataDir,
      });
    } catch (err) {
      return { isError: true, outputText: err instanceof Error ? err.message : String(err) };
    }

    const ext = extname(resolved.path).toLowerCase();
    if (!RENDERABLE_EXTS.has(ext)) {
      return {
        isError: true,
        outputText: `Unsupported document format "${ext || "unknown"}" for visual render. Supported: ${[
          ...RENDERABLE_EXTS,
        ].join(", ")}.`,
      };
    }

    const dpi = Math.min(
      MAX_RENDER_DPI,
      Math.max(
        MIN_RENDER_DPI,
        typeof args.dpi === "number" && Number.isFinite(args.dpi) ? Math.round(args.dpi) : DEFAULT_RENDER_DPI
      )
    );

    if (
      (ctx.replication || args.sheet || args.range || args.chart) &&
      [".pptx", ".docx", ".xlsx", ".xlsm"].includes(ext)
    ) {
      const { renderOfficeSnapshot } = await import("./OfficeSnapshot.js");
      try {
        return await renderOfficeSnapshot(resolved, args, dpi, ctx.signal);
      } catch (error) {
        ctx.signal?.throwIfAborted();
        return { isError: true, outputText: error instanceof Error ? error.message : String(error) };
      }
    }
    const pages = parseRequestedPages(args.pages);
    const workDir = await mkdtemp(join(tmpdir(), "veloom-doc-render-"));
    try {
      let pdfPath = resolved.path;
      let convertedFromOffice = false;

      if (ext !== ".pdf") {
        const soffice = await findSoffice();
        if (!soffice) {
          return {
            outputText: JSON.stringify(
              {
                ok: false,
                degraded: true,
                path: resolved.relativePath,
                requestedPages: pages,
                reason: "libreoffice_not_installed",
                message:
                  "LibreOffice (soffice) is not installed on this machine, so Office-to-PDF rendering is unavailable. Install LibreOffice or inspect text via veloom_read_document.",
              },
              null,
              2
            ),
            locations: [{ path: resolved.path }],
          };
        }
        const converted = await convertDoc({
          sofficePath: soffice,
          inputPath: resolved.path,
          convertTo: "pdf",
          outDir: workDir,
          signal: ctx.signal,
        });
        pdfPath = converted.outputPath;
        convertedFromOffice = true;
      }

      const totalPages = await detectPdfPageCount(pdfPath);
      const effectivePages = totalPages !== null ? pages.filter((p) => p <= totalPages) : pages;
      const targetPages = effectivePages.length > 0 ? effectivePages : totalPages ? [1] : pages;

      const pdftoppm = await findPdftoppm();
      const images: ApiMaterialImage[] = [];
      const renderedPages: Array<{ page: number; bytes: number; renderer: string }> = [];
      const warnings: string[] = [];
      const sourceStat = await stat(resolved.path);
      const fileName = basename(resolved.path);
      const revision = createHash("sha1")
        .update(`${resolved.path}:${sourceStat.mtimeMs}:${sourceStat.size}:${dpi}`)
        .digest("hex")
        .slice(0, 16);
      let totalImageBytes = 0;

      if (pdftoppm) {
        for (const pageNo of targetPages) {
          ctx.signal?.throwIfAborted();
          const prefix = join(workDir, `page-${pageNo}`);
          const res = await runProc(
            pdftoppm,
            ["-png", "-r", String(dpi), "-f", String(pageNo), "-l", String(pageNo), pdfPath, prefix],
            { timeoutMs: 30_000, signal: ctx.signal }
          );
          if (res.aborted) throw ctx.signal?.reason ?? new Error("Document render cancelled");
          if (res.exitCode !== 0) {
            warnings.push(
              `pdftoppm failed for page ${pageNo}: ${(res.stderr || res.stdout).trim().slice(0, 160)}`
            );
            continue;
          }
          const pngName = (await readdir(workDir))
            .filter((f) => f.startsWith(`page-${pageNo}-`) && f.endsWith(".png"))
            .sort()[0];
          if (!pngName) continue;
          const pngBuf = await readFile(join(workDir, pngName));
          if (
            pngBuf.byteLength > MAX_SINGLE_IMAGE_BYTES ||
            totalImageBytes + pngBuf.byteLength > MAX_TOTAL_IMAGES_BYTES
          ) {
            warnings.push(`Page ${pageNo} PNG skipped (size budget exceeded).`);
            continue;
          }
          totalImageBytes += pngBuf.byteLength;
          images.push(
            makePageImage(pngBuf, resolved.relativePath, fileName, revision, pageNo, images.length + 1)
          );
          renderedPages.push({ page: pageNo, bytes: pngBuf.byteLength, renderer: "pdftoppm" });
        }
      } else {
        const macTool = await findMacRasterizer();
        if (macTool?.kind === "sips") {
          const outPng = join(workDir, "page-1.png");
          const res = await runProc(macTool.path, ["-s", "format", "png", pdfPath, "--out", outPng], {
            timeoutMs: 25_000,
            signal: ctx.signal,
          });
          if (res.exitCode === 0) {
            const pngBuf = await readFile(outPng).catch(() => null);
            if (pngBuf && pngBuf.byteLength <= MAX_SINGLE_IMAGE_BYTES) {
              images.push(makePageImage(pngBuf, resolved.relativePath, fileName, revision, 1, 1));
              renderedPages.push({ page: 1, bytes: pngBuf.byteLength, renderer: "sips" });
              if (targetPages.some((p) => p > 1)) {
                warnings.push(
                  "pdftoppm is not installed; macOS sips fallback rendered page 1 only. Install poppler for multi-page rendering."
                );
              }
            }
          }
        } else if (macTool?.kind === "qlmanage") {
          const res = await runProc(
            macTool.path,
            ["-t", "-s", String(Math.min(2048, dpi * 10)), "-o", workDir, pdfPath],
            { timeoutMs: 25_000, signal: ctx.signal }
          );
          if (res.exitCode === 0) {
            const pngName = (await readdir(workDir)).find((f) => f.endsWith(".png"));
            if (pngName) {
              const pngBuf = await readFile(join(workDir, pngName)).catch(() => null);
              if (pngBuf && pngBuf.byteLength <= MAX_SINGLE_IMAGE_BYTES) {
                images.push(makePageImage(pngBuf, resolved.relativePath, fileName, revision, 1, 1));
                renderedPages.push({ page: 1, bytes: pngBuf.byteLength, renderer: "qlmanage" });
              }
            }
          }
        }

        if (images.length === 0) {
          return {
            outputText: JSON.stringify(
              {
                ok: false,
                degraded: true,
                path: resolved.relativePath,
                convertedFromOffice,
                totalPages,
                requestedPages: targetPages,
                reason: "rasterizer_not_installed",
                message:
                  "PDF rasterizer (pdftoppm) is not installed and fallback image rasterization was unavailable. Install poppler (`brew install poppler` or `apt install poppler-utils`) to enable PNG page rendering.",
              },
              null,
              2
            ),
            locations: [{ path: resolved.path }],
          };
        }
      }

      return {
        outputText: JSON.stringify(
          {
            ok: images.length > 0,
            path: resolved.relativePath,
            convertedFromOffice,
            dpi,
            totalPages,
            requestedPages: targetPages,
            renderedPages,
            ...(warnings.length ? { warnings } : {}),
          },
          null,
          2
        ),
        images: images.length > 0 ? images : undefined,
        locations: [{ path: resolved.path }],
      };
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => {}); // iron-rule-3-allow: atomic-temp
    }
  }

  if (name === DOCUMENT_CONVERT_TOOL_NAME) {
    const rawPath = typeof args.path === "string" ? args.path : "";
    const targetFormat =
      typeof args.targetFormat === "string" ? args.targetFormat.trim().toLowerCase().replace(/^\./, "") : "";
    if (!ALLOWED_CONVERT_FORMATS.has(targetFormat)) {
      return {
        isError: true,
        outputText: `Unsupported targetFormat "${targetFormat}". Allowed: ${[...ALLOWED_CONVERT_FORMATS].join(", ")}.`,
      };
    }

    let source: { path: string; relativePath: string; insideProject: boolean };
    let dest: { path: string; relativePath: string; insideProject: boolean };
    try {
      source = await resolveAuthorizedOfficePath({
        projectRoot: ctx.projectRoot,
        rawPath,
        mode: "read",
        authorizedLocalPaths: ctx.authorizedLocalPaths,
        readOnlyMountDirs: ctx.readOnlyMountDirs,
        protectedFilePatterns: ctx.permissionPolicy?.protectedFilePatterns,
        dataDir: ctx.dataDir,
      });
      const rawOut =
        typeof args.outputPath === "string" && args.outputPath.trim()
          ? args.outputPath.trim()
          : source.insideProject
            ? join(
                dirname(source.relativePath),
                `${basename(source.path, extname(source.path))}.${targetFormat}`
              )
            : `${basename(source.path, extname(source.path))}.${targetFormat}`;
      dest = await resolveAuthorizedOfficePath({
        projectRoot: ctx.projectRoot,
        rawPath: rawOut,
        mode: "write",
        allowMissing: true,
        protectedFilePatterns: ctx.permissionPolicy?.protectedFilePatterns,
        dataDir: ctx.dataDir,
      });
    } catch (err) {
      return { isError: true, outputText: err instanceof Error ? err.message : String(err) };
    }

    const soffice = await findSoffice();
    if (!soffice) {
      return {
        outputText: JSON.stringify(
          {
            ok: false,
            degraded: true,
            sourcePath: source.relativePath,
            targetFormat,
            reason: "libreoffice_not_installed",
            message:
              "LibreOffice (soffice) is not installed, so document conversion cannot run. Install LibreOffice to enable veloom_document_convert.",
          },
          null,
          2
        ),
      };
    }

    const preDestInfo = await lstat(dest.path).catch(() => null);
    if (preDestInfo?.isSymbolicLink()) {
      return {
        isError: true,
        outputText: `Refusing to overwrite or trash symlink target: ${dest.relativePath}`,
      };
    }
    if (preDestInfo && !preDestInfo.isFile()) {
      return { isError: true, outputText: `Target is not a regular file: ${dest.relativePath}` };
    }

    if (
      !(await ctx.permit({
        kind: "edit",
        title: `Convert document to .${targetFormat}: ${dest.relativePath}`,
        summary: preDestInfo
          ? `${source.relativePath} -> ${dest.relativePath} (existing file will be moved to Trash)`
          : `${source.relativePath} -> ${dest.relativePath}`,
        file: { path: dest.path, create: !preDestInfo },
        permKey: JSON.stringify([
          "document_convert",
          ctx.projectRoot,
          source.relativePath,
          dest.relativePath,
        ]),
      }))
    ) {
      return ctx.denied();
    }
    ctx.signal?.throwIfAborted();

    const workDir = await mkdtemp(join(tmpdir(), "veloom-doc-convert-"));
    try {
      const verifiedSource = await resolveAuthorizedOfficePath({
        projectRoot: ctx.projectRoot,
        rawPath,
        mode: "read",
        authorizedLocalPaths: ctx.authorizedLocalPaths,
        readOnlyMountDirs: ctx.readOnlyMountDirs,
        protectedFilePatterns: ctx.permissionPolicy?.protectedFilePatterns,
        dataDir: ctx.dataDir,
      });
      await verifyOfficeWriteTarget({
        projectRoot: ctx.projectRoot,
        targetPath: dest.path,
        allowMissing: true,
        createDirs: false,
        allowMissingDir: true,
        protectedFilePatterns: ctx.permissionPolicy?.protectedFilePatterns,
        dataDir: ctx.dataDir,
      });
      const converted = await convertDoc({
        sofficePath: soffice,
        inputPath: verifiedSource.path,
        convertTo: targetFormat,
        outDir: workDir,
        signal: ctx.signal,
      });
      await ctx.onBeforeWrite?.(dest.path);
      const writtenPath = await stageAndReplaceWorkspaceFile({
        projectRoot: ctx.projectRoot,
        targetPath: dest.path,
        sourceTempPath: converted.outputPath,
        allowMissing: true,
        protectedFilePatterns: ctx.permissionPolicy?.protectedFilePatterns,
        stagePrefix: ".veloom-convert",
        dataDir: ctx.dataDir,
      });
      const outStat = await stat(writtenPath);
      ctx.onWrite(writtenPath);
      return {
        outputText: JSON.stringify(
          {
            ok: true,
            sourcePath: source.relativePath,
            outputPath: writtenPath,
            relativePath: dest.relativePath,
            targetFormat,
            bytes: outStat.size,
          },
          null,
          2
        ),
        locations: [{ path: writtenPath }],
      };
    } catch (err) {
      if (ctx.signal?.aborted) throw err;
      return { isError: true, outputText: err instanceof Error ? err.message : String(err) };
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => {}); // iron-rule-3-allow: atomic-temp
    }
  }

  if (name === DOCUMENT_RECALCULATE_TOOL_NAME) {
    const rawPath = typeof args.path === "string" ? args.path : "";
    let target: { path: string; relativePath: string; insideProject: boolean };
    try {
      target = await resolveAuthorizedOfficePath({
        projectRoot: ctx.projectRoot,
        rawPath,
        mode: "write",
        protectedFilePatterns: ctx.permissionPolicy?.protectedFilePatterns,
        dataDir: ctx.dataDir,
      });
    } catch (err) {
      return { isError: true, outputText: err instanceof Error ? err.message : String(err) };
    }

    const ext = extname(target.path).toLowerCase();
    if (!RECALCULABLE_EXTS.has(ext)) {
      return {
        isError: true,
        outputText: `veloom_document_recalculate only supports .xlsx, .xls, or .ods workbooks (got "${ext || "unknown"}").`,
      };
    }

    const soffice = await findSoffice();
    if (!soffice) {
      return {
        outputText: JSON.stringify(
          {
            ok: false,
            degraded: true,
            path: target.relativePath,
            reason: "libreoffice_not_installed",
            message:
              "LibreOffice (soffice) is not installed, so workbook formula recalculation cannot run. Install LibreOffice to recalculate cached formula results.",
          },
          null,
          2
        ),
      };
    }

    if (
      !(await ctx.permit({
        kind: "edit",
        title: `Recalculate workbook formulas: ${target.relativePath}`,
        summary: target.relativePath,
        file: { path: target.path, create: false },
        permKey: `document_recalculate::${target.relativePath}`,
      }))
    ) {
      return ctx.denied();
    }
    ctx.signal?.throwIfAborted();

    const format = ext.slice(1);
    const workDir = await mkdtemp(join(tmpdir(), "veloom-doc-recalc-"));
    try {
      const initialTarget = await verifyOfficeWriteTarget({
        projectRoot: ctx.projectRoot,
        targetPath: target.path,
        allowMissing: false,
        createDirs: false,
        protectedFilePatterns: ctx.permissionPolicy?.protectedFilePatterns,
        dataDir: ctx.dataDir,
      });
      const { writtenPath, outStat, formulaErrors } = await withPathWriteLock(
        initialTarget.realTargetPath,
        async () => {
          const verifiedBeforeConvert = await verifyOfficeWriteTarget({
            projectRoot: ctx.projectRoot,
            targetPath: target.path,
            allowMissing: false,
            createDirs: false,
            protectedFilePatterns: ctx.permissionPolicy?.protectedFilePatterns,
            dataDir: ctx.dataDir,
          });
          const converted = await convertDoc({
            sofficePath: soffice,
            inputPath: verifiedBeforeConvert.realTargetPath,
            convertTo: format,
            outDir: workDir,
            signal: ctx.signal,
          });
          await ctx.onBeforeWrite?.(target.path);
          const replacedPath = await stageAndReplaceWorkspaceFile({
            projectRoot: ctx.projectRoot,
            targetPath: target.path,
            sourceTempPath: converted.outputPath,
            allowMissing: false,
            protectedFilePatterns: ctx.permissionPolicy?.protectedFilePatterns,
            stagePrefix: ".veloom-recalc",
            lockHeld: true,
            dataDir: ctx.dataDir,
          });
          const fileStat = await stat(replacedPath);
          const errors = await scanXlsxCachedFormulaErrors(replacedPath);
          return { writtenPath: replacedPath, outStat: fileStat, formulaErrors: errors };
        }
      );
      ctx.onWrite(writtenPath);
      return {
        outputText: JSON.stringify(
          {
            ok: true,
            path: writtenPath,
            relativePath: target.relativePath,
            format,
            bytes: outStat.size,
            engine: "libreoffice",
            formulaErrors,
          },
          null,
          2
        ),
        locations: [{ path: writtenPath }],
      };
    } catch (err) {
      if (ctx.signal?.aborted) throw err;
      return { isError: true, outputText: err instanceof Error ? err.message : String(err) };
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => {}); // iron-rule-3-allow: atomic-temp
    }
  }

  return { isError: true, outputText: `Unknown Office document tool: ${name}` };
}
