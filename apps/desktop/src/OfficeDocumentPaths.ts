import { lstat, readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ApiToolDefinition } from "@veloom/acp-gateway";
import { DOCUMENT_CONVERT_TARGET_FORMATS } from "@veloom/shared/OfficeEditTypes.js";
import {
  loadBoundedOfficeZip,
  readBoundedZipText,
  type ZipByteTracker,
} from "@veloom/shared/SafeOfficeZip.js";
import { resolvePdfJsNodeAssetOptions } from "./PdfJsNodeOptions.js";
import { resolveReadOnlyMountedPath } from "./ProjectMountTable.js";
import { isBlockedSensitiveHostPath, isContainedPath, isProtectedSensitiveFile } from "./SecurityRules.js";
import { computeAllowedDataSubdirs } from "./WorkspaceToolsWriteOps.js";

export const DOCUMENT_RENDER_TOOL_NAME = "veloom_document_render";
export const DOCUMENT_CONVERT_TOOL_NAME = "veloom_document_convert";
export const DOCUMENT_RECALCULATE_TOOL_NAME = "veloom_document_recalculate";

export const OFFICE_DOCUMENT_TOOL_NAMES = new Set([
  DOCUMENT_RENDER_TOOL_NAME,
  DOCUMENT_CONVERT_TOOL_NAME,
  DOCUMENT_RECALCULATE_TOOL_NAME,
]);

export const RENDERABLE_EXTS = new Set([
  ".pdf",
  ".docx",
  ".doc",
  ".xlsx",
  ".xlsm",
  ".xls",
  ".pptx",
  ".ppt",
  ".odt",
  ".ods",
  ".odp",
  ".rtf",
]);

export const RECALCULABLE_EXTS = new Set([".xlsx", ".xls", ".ods"]);

export const ALLOWED_CONVERT_FORMATS = new Set<string>(DOCUMENT_CONVERT_TARGET_FORMATS);

const MAX_RENDER_PAGES = 8;
const DEFAULT_RENDER_PAGES = [1, 2, 3, 4];
const EXCEL_ERROR_TOKENS = new Set([
  "#REF!",
  "#DIV/0!",
  "#VALUE!",
  "#NAME?",
  "#N/A",
  "#NUM!",
  "#NULL!",
  "Err:",
]);

export const OFFICE_DOCUMENT_TOOL_DEFINITIONS: readonly ApiToolDefinition[] = [
  {
    name: DOCUMENT_RENDER_TOOL_NAME,
    kind: "read",
    concurrencySafe: true,
    timeoutMs: 90_000,
    description:
      "Render pages of any authorized PDF or Office document (.docx, .xlsx, .xlsm, .pptx, .odt, .ods, .odp, .pdf) inside the workspace to PNG images for visual layout inspection. For replication inspect the current draft or reference. Presentations and Word default to pages 1..3, fetched in batches of up to 4. Excel accepts sheet, range or chart. Ordinary rendering defaults to 1..4 (max 8).",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Relative project path or authorized absolute file path",
        },
        pages: {
          anyOf: [{ type: "array", items: { type: "number" } }, { type: "string" }, { type: "number" }],
          description: "Optional 1-based page numbers (e.g. [1, 2, 3], '1-4', or 1)",
        },
        sheet: {
          anyOf: [{ type: "string" }, { type: "number" }],
          description: "Worksheet name or 1-based number",
        },
        range: { type: "string", description: "Excel A1 range, optionally qualified with the sheet name" },
        chart: {
          anyOf: [{ type: "string" }, { type: "number" }],
          description: "Excel chart name, title or 1-based number",
        },
        dpi: {
          type: "number",
          description: "Rasterization DPI (72..220, default 144)",
        },
      },
      required: ["path"],
    },
  },
  {
    name: DOCUMENT_CONVERT_TOOL_NAME,
    kind: "edit",
    concurrencySafe: false,
    timeoutMs: 90_000,
    description:
      "Convert any authorized Office document inside the workspace to another format (pdf, docx, xlsx, pptx, html, txt, odt, ods, odp, csv) via headless LibreOffice.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Source file path inside the workspace" },
        targetFormat: {
          type: "string",
          enum: ["pdf", "docx", "xlsx", "pptx", "html", "txt", "odt", "ods", "odp", "csv"],
          description: "Target output format",
        },
        outputPath: {
          type: "string",
          description: "Optional destination file path inside the workspace",
        },
      },
      required: ["path", "targetFormat"],
    },
  },
  {
    name: DOCUMENT_RECALCULATE_TOOL_NAME,
    kind: "edit",
    concurrencySafe: false,
    timeoutMs: 90_000,
    description:
      "Recalculate and refresh cached formula values (including IF, VLOOKUP, INDEX, MATCH, SUMIFS, XLOOKUP, etc.) for any .xlsx, .xls, or .ods workbook inside the workspace via headless LibreOffice. This rewrites the file in place and can change chart styling and calculation settings. For independent verification, pass a working copy.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Workbook path (.xlsx, .xls, .ods) inside the workspace",
        },
      },
      required: ["path"],
    },
  },
];

export function isOfficeDocumentTool(name: string): boolean {
  return OFFICE_DOCUMENT_TOOL_NAMES.has(name);
}

function assertNotSensitivePath(
  targetPath: string,
  patterns?: string[],
  dataDir?: string | null,
  projectRoot?: string
): void {
  const blocked = isBlockedSensitiveHostPath({
    realTargetPath: targetPath,
    dataDir,
    allowedDataSubdirs: projectRoot ? computeAllowedDataSubdirs(projectRoot, dataDir) : [],
    protectedFilePatterns: patterns,
  });
  if (blocked.blocked) {
    throw new Error(`Access blocked for protected sensitive file (${blocked.reason}).`);
  }
  const prot = isProtectedSensitiveFile(targetPath, patterns);
  if (prot.protected) {
    throw new Error(`Access blocked for protected sensitive file (${prot.matchedRule}).`);
  }
}

/**
 * Resolves and validates a document path inside `projectRoot` (or an explicitly
 * authorized local attachment path for read-only inspection), strictly blocking
 * `..` traversal, escaping symlinks, and protected sensitive files.
 */
export async function resolveAuthorizedOfficePath(params: {
  projectRoot: string;
  rawPath: string;
  scratchDir?: string;
  mode: "read" | "write";
  allowMissing?: boolean;
  authorizedLocalPaths?: ReadonlySet<string>;
  readOnlyMountDirs?: readonly string[];
  protectedFilePatterns?: string[];
  dataDir?: string | null;
}): Promise<{ path: string; relativePath: string; insideProject: boolean }> {
  const cleaned = params.rawPath.trim();
  if (!cleaned) throw new Error("Document path must not be empty.");

  const resolvedRoot = resolve(params.projectRoot);
  const realRoot = await realpath(resolvedRoot);
  const candidate = isAbsolute(cleaned) ? resolve(cleaned) : resolve(realRoot, cleaned);

  if (params.mode === "read" && params.scratchDir) {
    const scratch = await realpath(params.scratchDir);
    const draft = resolve(scratch, cleaned);
    if (
      isContainedPath(draft, scratch) &&
      (isAbsolute(cleaned) ||
        (!(await lstat(candidate).catch(() => null)) && (await lstat(draft).catch(() => null))?.isFile()))
    ) {
      const resolved = await resolveAuthorizedOfficePath({
        projectRoot: scratch,
        rawPath: draft,
        mode: "read",
        protectedFilePatterns: params.protectedFilePatterns,
        dataDir: params.dataDir,
      });
      return { ...resolved, insideProject: false };
    }
  }
  const insideByResolved = isContainedPath(candidate, resolvedRoot);
  const insideByReal = isContainedPath(candidate, realRoot);

  // Check explicitly authorized external attachments ONLY when the path is outside the project
  // (or when containment check fails), so workspace files always report `insideProject: true`.
  if (!insideByResolved && !insideByReal && params.mode === "read" && params.authorizedLocalPaths?.size) {
    const resolvedAuthSet = new Set<string>();
    for (const allowed of params.authorizedLocalPaths) {
      resolvedAuthSet.add(resolve(allowed));
      const realAllowed = await realpath(allowed).catch(() => null);
      if (realAllowed) resolvedAuthSet.add(realAllowed);
    }
    const candidateReal = await realpath(candidate).catch(() => null);
    if (resolvedAuthSet.has(candidate) || (candidateReal && resolvedAuthSet.has(candidateReal))) {
      const target = candidateReal ?? candidate;
      const info = await stat(target);
      if (!info.isFile()) throw new Error(`Target is not a regular file: ${cleaned}`);
      assertNotSensitivePath(target, params.protectedFilePatterns, params.dataDir);
      return { path: target, relativePath: basename(target), insideProject: false };
    }
  }

  if (!insideByResolved && !insideByReal && params.mode === "read" && params.readOnlyMountDirs?.length) {
    const mounted = resolveReadOnlyMountedPath(
      params.readOnlyMountDirs,
      candidate,
      params.protectedFilePatterns,
      params.dataDir
    );
    if (mounted) {
      const info = await stat(mounted);
      if (!info.isFile()) throw new Error(`Target is not a regular file: ${cleaned}`);
      return { path: mounted, relativePath: basename(mounted), insideProject: false };
    }
  }

  if (!insideByResolved && !insideByReal) {
    throw new Error(`Path "${cleaned}" escapes the authorized project workspace.`);
  }

  if (params.allowMissing) {
    let existing = false;
    try {
      await lstat(candidate);
      existing = true;
    } catch {
      existing = false;
    }
    if (!existing) {
      let ancestor = dirname(candidate);
      while (true) {
        try {
          const realAncestor = await realpath(ancestor);
          if (!isContainedPath(realAncestor, realRoot)) {
            throw new Error(`Path "${cleaned}" escapes the workspace via symlinked parent directory.`);
          }
          const finalPath = join(realAncestor, relative(ancestor, candidate));
          if (!isContainedPath(finalPath, realRoot) || finalPath === realRoot) {
            throw new Error(`Path "${cleaned}" escapes the authorized project workspace.`);
          }
          const normalizedRel = relative(realRoot, finalPath).split(sep).join("/");
          assertNotSensitivePath(finalPath, params.protectedFilePatterns, params.dataDir, realRoot);
          assertNotSensitivePath(normalizedRel, params.protectedFilePatterns, params.dataDir, realRoot);
          return { path: finalPath, relativePath: normalizedRel, insideProject: true };
        } catch (err) {
          if (err instanceof Error && /escapes|protected/i.test(err.message)) throw err;
          const parent = dirname(ancestor);
          if (parent === ancestor) {
            throw new Error(`Parent directory for "${cleaned}" cannot be resolved inside workspace.`);
          }
          ancestor = parent;
        }
      }
    }
  }

  let lstatInfo: Awaited<ReturnType<typeof lstat>>;
  try {
    lstatInfo = await lstat(candidate);
  } catch {
    throw new Error(`Document not found: ${cleaned}`);
  }

  let realTarget: string;
  try {
    realTarget = await realpath(candidate);
  } catch {
    throw new Error(`Document target cannot be resolved: ${cleaned}`);
  }

  if (!isContainedPath(realTarget, realRoot) || realTarget === realRoot) {
    throw new Error(
      lstatInfo.isSymbolicLink()
        ? `Symlink "${cleaned}" escapes the authorized project workspace.`
        : `Path "${cleaned}" escapes the authorized project workspace.`
    );
  }

  const targetStat = await stat(realTarget);
  if (!targetStat.isFile()) {
    throw new Error(`Target "${cleaned}" is not a regular file.`);
  }

  const normalizedRel = relative(realRoot, realTarget).split(sep).join("/");
  assertNotSensitivePath(realTarget, params.protectedFilePatterns, params.dataDir, realRoot);
  assertNotSensitivePath(normalizedRel, params.protectedFilePatterns, params.dataDir, realRoot);

  return { path: realTarget, relativePath: normalizedRel, insideProject: true };
}

export function parseRequestedPages(raw: unknown, limit = MAX_RENDER_PAGES): number[] {
  const picked: number[] = [];
  const pushPage = (n: number) => {
    const int = Math.floor(n);
    if (!Number.isFinite(int) || int < 1 || int > 9999) return;
    if (!picked.includes(int) && picked.length < limit) {
      picked.push(int);
    }
  };

  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === "number") pushPage(item);
      else if (typeof item === "string" && /^\d+$/.test(item.trim())) pushPage(Number(item.trim()));
    }
  } else if (typeof raw === "string" && raw.trim()) {
    for (const part of raw.split(/[,\s]+/)) {
      const range = /^(\d+)\s*[-–:]\s*(\d+)$/.exec(part.trim());
      if (range) {
        const lo = Math.max(1, Number(range[1]));
        const hi = Math.min(9999, Number(range[2]));
        for (let p = lo; p <= hi && picked.length < limit; p += 1) {
          pushPage(p);
        }
      } else if (/^\d+$/.test(part.trim())) {
        pushPage(Number(part.trim()));
      }
    }
  } else if (typeof raw === "number") {
    pushPage(raw);
  }

  if (picked.length === 0) return [...DEFAULT_RENDER_PAGES];
  return picked.sort((a, b) => a - b);
}

export async function detectPdfPageCount(pdfPath: string): Promise<number | null> {
  try {
    const buf = await readFile(pdfPath);
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const task = pdfjs.getDocument({
      data: new Uint8Array(buf),
      ...resolvePdfJsNodeAssetOptions(),
      useSystemFonts: true,
      verbosity: 0,
    });
    try {
      const doc = await task.promise;
      return doc.numPages;
    } finally {
      await task.destroy();
    }
  } catch {
    return null;
  }
}

export async function scanXlsxCachedFormulaErrors(
  xlsxPath: string
): Promise<Array<{ sheet: string; cell: string; value: string }>> {
  if (extname(xlsxPath).toLowerCase() !== ".xlsx") return [];
  const findings: Array<{ sheet: string; cell: string; value: string }> = [];
  try {
    const raw = await readFile(xlsxPath);
    const zip = await loadBoundedOfficeZip(raw);
    const tracker: ZipByteTracker = { totalUncompressedBytes: 0 };
    const sheetNames = Object.keys(zip.files)
      .filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(n))
      .sort();
    const cellRe = /<c\b([^>]*?)(?<!\/)>([\s\S]*?)<\/c>/g;
    for (const sheetFile of sheetNames) {
      const entry = zip.file(sheetFile);
      if (!entry || entry.dir) continue;
      const xml = await readBoundedZipText(entry, tracker);
      let match = cellRe.exec(xml);
      while (match !== null) {
        const attrs = match[1] ?? "";
        const inner = match[2] ?? "";
        const valMatch = /<v(?:\s[^>]*)?(?<!\/)>([^<]+)<\/v>/.exec(inner);
        const val = valMatch?.[1]?.trim() ?? "";
        if (val && (EXCEL_ERROR_TOKENS.has(val) || val.startsWith("Err:"))) {
          const refMatch = /\br=(?:"([A-Z]+\d+)"|'([A-Z]+\d+)')/.exec(attrs);
          findings.push({
            sheet: basename(sheetFile, ".xml"),
            cell: refMatch?.[1] ?? refMatch?.[2] ?? "unknown",
            value: val,
          });
          if (findings.length >= 25) return findings;
        }
        match = cellRe.exec(xml);
      }
      cellRe.lastIndex = 0;
    }
  } catch {
    // Diagnostic scan is strictly best-effort and never blocks recalculation.
  }
  return findings;
}
