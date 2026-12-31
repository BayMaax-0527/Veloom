import { randomUUID } from "node:crypto";
import { mkdir, open, realpath } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import type { BrowserWindow, SaveDialogOptions, SaveDialogReturnValue } from "electron";
import ExcelJS from "exceljs";
import type { ExportMarkdownTableXlsxInput, ExportMarkdownTableXlsxResult } from "@veloom/shared";
import { resolveProjectPath } from "@veloom/shared/ProjectFiles.js";
import { isBlockedSensitiveHostPath } from "@veloom/shared/SecurityRules.js";
import { SPACE_INBOX_DIR_NAME } from "@veloom/shared/SpaceInbox.js";
import { renameWithWinRetry, safeRelativeInsideRoot } from "@veloom/shared/WinFsHelpers.js";
import { trashBackupPath } from "./BackupTrash.js";
import { exportFolder, sanitizeExportStem, writeExportBinary } from "./CoreExportFiles.js";
import { exportOrigin, type RecordExport, retainExportOrigin } from "./CoreExportOrigins.js";
import type { MainRuntime } from "./MainRuntime.js";
import { markAppWritten, registeredRoot } from "./MainRuntimeWorkspace.js";

const EXCEL_MAX_CELL_CHARS = 32_000;
const MIN_COLUMN_WIDTH = 10;
const MAX_COLUMN_WIDTH = 48;
const PURE_SIGNED_NUMBER_RE = /^[+-](?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?%?$/;
const ILLEGAL_XML_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const INVALID_SHEET_CHARS_RE = /[\\/*?:[\]\x00-\x1f\x7f]+/g;

/**
 * Sanitizes a single Markdown table cell into a safe plain string for ExcelJS:
 * - Strips illegal XML 1.0 control characters and normalizes CRLF/CR to LF.
 * - Neutralizes Excel/CSV formula-injection triggers (`=`, `@`, leading tab/CR,
 *   or `+`/`-` expressions such as `+cmd|...`, `-2+3`, `+1+1`) with a
 *   leading apostrophe while preserving legitimate signed numbers (`-1,234.50`, `+12.5%`, `-`).
 * - Bounds cell length below Excel's 32,767-character hard limit.
 */
export function sanitizeSpreadsheetCellText(raw: unknown): string {
  const normalized = String(raw ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(ILLEGAL_XML_CONTROL_RE, "");
  if (!normalized) return "";
  const trimmedStart = normalized.trimStart();
  const firstNonSpace = trimmedStart[0] ?? "";
  // ExcelJS stores a string, not a formula. Don't prefix ordinary mentions,
  // signed quantities with units, or international phone numbers with a literal quote.
  const expression = trimmedStart.slice(1);
  const startsWithDangerousPrefix =
    normalized[0] === "\t" ||
    firstNonSpace === "=" ||
    (firstNonSpace === "@" && /[()|!]/.test(expression)) ||
    ((firstNonSpace === "+" || firstNonSpace === "-") &&
      /[=+*/^()|!&<>:-]/.test(expression) &&
      !PURE_SIGNED_NUMBER_RE.test(trimmedStart.trim()));
  const safe = startsWithDangerousPrefix ? `'${normalized}` : normalized;
  return safe.length > EXCEL_MAX_CELL_CHARS ? safe.slice(0, EXCEL_MAX_CELL_CHARS) : safe;
}

function truncateUtf16Safe(input: string, maxCodeUnits: number): string {
  if (input.length <= maxCodeUnits) return input;
  let cut = maxCodeUnits;
  const lastCode = input.charCodeAt(cut - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    cut -= 1;
  }
  return input.slice(0, cut);
}

/**
 * Sanitizes an optional table title into a valid Excel worksheet name (<= 31 chars,
 * no Excel-forbidden punctuation, never the reserved name "History", and never bisecting UTF-16 surrogate pairs).
 */
export function sanitizeWorksheetTitle(raw?: string): string {
  const normalized = String(raw ?? "")
    .normalize("NFC")
    .replace(INVALID_SHEET_CHARS_RE, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^'+|'+$/g, "")
    .trim();
  const cleaned = truncateUtf16Safe(normalized, 31).replace(/'+$/g, "").trim();
  if (!cleaned || cleaned.toLowerCase() === "history") {
    return "Sheet1";
  }
  return cleaned;
}

/**
 * Estimates visual column display width for auto-fitting, treating wide
 * full-width/CJK code points as width 2 and taking the longest line in multi-line text.
 */
export function estimateCellDisplayWidth(text: string): number {
  let maxLineWidth = 0;
  for (const line of text.split("\n")) {
    let width = 0;
    for (const ch of line) {
      const code = ch.codePointAt(0) ?? 0;
      width += code > 0xff ? 2 : 1;
    }
    if (width > maxLineWidth) maxLineWidth = width;
  }
  return maxLineWidth;
}

/**
 * Generates an `.xlsx` workbook buffer from a Markdown table's `{ headers, rows, title }`
 * with bold styled header row, frozen top row, bounded auto-fitted column widths,
 * auto-filter, and formula-injection-safe plain string cells.
 */
export async function buildMarkdownTableXlsxBuffer(input: {
  headers: readonly string[];
  rows: readonly (readonly string[])[];
  title?: string;
}): Promise<Buffer> {
  const colCount = Math.max(input.headers.length, ...input.rows.map((row) => row.length), 1);
  const safeHeaders = Array.from({ length: colCount }, (_, idx) =>
    sanitizeSpreadsheetCellText(input.headers[idx] ?? "")
  );
  const safeRows = input.rows.map((row) =>
    Array.from({ length: colCount }, (_, idx) => sanitizeSpreadsheetCellText(row[idx] ?? ""))
  );

  const workbook = new ExcelJS.Workbook();
  workbook.creator = "Veloom";
  workbook.created = new Date();
  const cleanTitle = input.title?.trim();
  if (cleanTitle) {
    workbook.title = cleanTitle.slice(0, 256);
  }

  const sheetName = sanitizeWorksheetTitle(cleanTitle);
  const ws = workbook.addWorksheet(sheetName, {
    views: [{ state: "frozen", ySplit: 1 }],
  });

  for (let c = 0; c < colCount; c += 1) {
    let maxW = estimateCellDisplayWidth(safeHeaders[c] ?? "");
    const sampleLimit = Math.min(safeRows.length, 500);
    for (let r = 0; r < sampleLimit; r += 1) {
      const cellW = estimateCellDisplayWidth(safeRows[r]?.[c] ?? "");
      if (cellW > maxW) maxW = cellW;
    }
    ws.getColumn(c + 1).width = Math.min(MAX_COLUMN_WIDTH, Math.max(MIN_COLUMN_WIDTH, maxW + 4));
  }

  const headerRow = ws.addRow(safeHeaders);
  headerRow.height = 24;
  headerRow.font = { bold: true, color: { argb: "FF0F172A" }, size: 11 };
  headerRow.eachCell({ includeEmpty: true }, (cell) => {
    cell.font = { bold: true, color: { argb: "FF0F172A" }, size: 11 };
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFEFF6FF" } };
    cell.alignment = { vertical: "middle", horizontal: "left", wrapText: true };
    cell.border = {
      top: { style: "thin", color: { argb: "FFCBD5E1" } },
      bottom: { style: "medium", color: { argb: "FF94A3B8" } },
      left: { style: "thin", color: { argb: "FFE2E8F0" } },
      right: { style: "thin", color: { argb: "FFE2E8F0" } },
    };
  });

  if (safeRows.length > 0) {
    ws.autoFilter = {
      from: { row: 1, column: 1 },
      to: { row: safeRows.length + 1, column: colCount },
    };
  }

  const stripeStyles: [Partial<ExcelJS.Style>, Partial<ExcelJS.Style>] = [
    {
      font: { color: { argb: "FF1E293B" }, size: 10.5 },
      alignment: { vertical: "middle", horizontal: "left", wrapText: true },
      border: {
        top: { style: "thin", color: { argb: "FFE2E8F0" } },
        bottom: { style: "thin", color: { argb: "FFE2E8F0" } },
        left: { style: "thin", color: { argb: "FFE2E8F0" } },
        right: { style: "thin", color: { argb: "FFE2E8F0" } },
      },
    },
    {
      font: { color: { argb: "FF1E293B" }, size: 10.5 },
      fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFF8FAFC" } },
      alignment: { vertical: "middle", horizontal: "left", wrapText: true },
      border: {
        top: { style: "thin", color: { argb: "FFE2E8F0" } },
        bottom: { style: "thin", color: { argb: "FFE2E8F0" } },
        left: { style: "thin", color: { argb: "FFE2E8F0" } },
        right: { style: "thin", color: { argb: "FFE2E8F0" } },
      },
    },
  ];

  safeRows.forEach((rowValues, rIdx) => {
    const row = ws.addRow(rowValues);
    row.height = 21;
    const style = stripeStyles[rIdx % 2]!;
    row.eachCell({ includeEmpty: true }, (cell) => {
      cell.style = style;
    });
  });

  const arrBuf = await workbook.xlsx.writeBuffer();
  return Buffer.from(arrBuf);
}

export interface TableExportOriginHooks {
  recordOrigin?: RecordExport;
  originIndex?: Set<string>;
}

async function trackExportOrigin(digest: string, hooks?: TableExportOriginHooks): Promise<void> {
  if (hooks?.originIndex) {
    retainExportOrigin(hooks.originIndex, digest);
  }
  if (hooks?.recordOrigin) {
    await hooks.recordOrigin(digest);
  }
}

export interface SaveTableToSpaceParams {
  projectRoot: string;
  bytes: Buffer;
  title?: string;
  targetSubdir?: string;
  dataDir?: string | null;
  allowedDataSubdirs?: string[];
  protectedFilePatterns?: string[];
  originHooks?: TableExportOriginHooks;
}

/**
 * Exclusively writes an `.xlsx` workbook inside a validated project space directory
 * using `CoreExportFiles.ts` (O_CREAT|O_EXCL|O_NOFOLLOW + automatic unique numbering)
 * and registers the exported file identity via `CoreExportOrigins.ts` before publishing bytes.
 */
export async function saveMarkdownTableXlsxToSpace(
  params: SaveTableToSpaceParams
): Promise<ExportMarkdownTableXlsxResult> {
  const safeRoot = await realpath(resolve(params.projectRoot));
  const rootBlocked = isBlockedSensitiveHostPath({
    realTargetPath: safeRoot,
    dataDir: params.dataDir,
    allowedDataSubdirs: params.allowedDataSubdirs,
    protectedFilePatterns: params.protectedFilePatterns,
  });
  if (rootBlocked.blocked) {
    return { ok: false, error: `拒绝写入受保护目录：${rootBlocked.reason ?? "敏感路径"}` };
  }

  const subdir = params.targetSubdir?.trim() || SPACE_INBOX_DIR_NAME;
  const targetDirCandidate = await resolveProjectPath(safeRoot, subdir, true);
  await mkdir(targetDirCandidate, { recursive: true });
  const verifiedTargetDir = await resolveProjectPath(safeRoot, subdir, false);
  const dirBlocked = isBlockedSensitiveHostPath({
    realTargetPath: verifiedTargetDir,
    dataDir: params.dataDir,
    allowedDataSubdirs: params.allowedDataSubdirs,
    protectedFilePatterns: params.protectedFilePatterns,
  });
  if (dirBlocked.blocked) {
    return { ok: false, error: `拒绝写入受保护目录：${dirBlocked.reason ?? "敏感路径"}` };
  }

  const dir = await exportFolder(verifiedTargetDir);
  const stem = sanitizeExportFileStem(params.title);
  const written = await writeExportBinary(
    dir,
    {
      title: stem,
      ext: ".xlsx",
      bytes: params.bytes,
      includePrefix: false,
    },
    () => true,
    (digest) => trackExportOrigin(digest, params.originHooks)
  );
  if (written.status !== "written") {
    return {
      ok: false,
      error: `无法安全写入导出表格（${written.issue}）`,
    };
  }
  const absPath = join(dir.folder, written.file);
  const relPath = relative(safeRoot, absPath).replaceAll("\\", "/");
  return {
    ok: true,
    path: absPath,
    relativePath: relPath,
  };
}

export interface SaveTableToDialogPathParams {
  filePath: string;
  bytes: Buffer;
  workspaceRoots?: readonly string[];
  dataDir?: string | null;
  allowedDataSubdirs?: string[];
  protectedFilePatterns?: string[];
  originHooks?: TableExportOriginHooks;
}

async function resolveContainingWorkspaceRoot(
  targetPath: string,
  workspaceRoots: readonly string[]
): Promise<{ root: string; relativePath: string } | null> {
  if (workspaceRoots.length === 0) return null;
  const resolvedTarget = resolve(targetPath);
  const realTarget = await realpath(resolvedTarget).catch(async () => {
    const parentReal = await realpath(dirname(resolvedTarget)).catch(() => dirname(resolvedTarget));
    return join(parentReal, basename(resolvedTarget));
  });
  let best: { root: string; relativePath: string } | null = null;
  for (const rawRoot of workspaceRoots) {
    if (!rawRoot?.trim()) continue;
    const realRoot = await realpath(rawRoot).catch(() => resolve(rawRoot));
    const rel = safeRelativeInsideRoot(realRoot, realTarget);
    if (rel !== null && (!best || realRoot.length > best.root.length)) {
      best = { root: realRoot, relativePath: rel.replaceAll("\\", "/") };
    }
  }
  return best;
}

export function sanitizeExportFileStem(rawTitle?: string): string {
  const withoutDotRuns = String(rawTitle ?? "").replace(/\.{2,}/g, " ");
  return sanitizeExportStem(withoutDotRuns.trim() || "表格导出", false);
}

/**
 * Atomically writes an `.xlsx` workbook to a user-selected Save Dialog path after
 * sensitive-path verification, and registers export origin before atomic rename if the
 * saved file lands inside any registered workspace to prevent Loomi re-ingest loops.
 */
async function resolveCanonicalSavePath(rawTargetPath: string): Promise<string> {
  const resolvedTarget = resolve(rawTargetPath);
  return realpath(resolvedTarget).catch(async () => {
    // Walk up until an existing ancestor can be resolved via realpath so symlink parents cannot bypass guards.
    let cur = dirname(resolvedTarget);
    const tailParts: string[] = [basename(resolvedTarget)];
    for (let depth = 0; depth < 64; depth += 1) {
      const resolvedAncestor = await realpath(cur).catch(() => null);
      if (resolvedAncestor) {
        return join(resolvedAncestor, ...tailParts.reverse());
      }
      const parent = dirname(cur);
      if (parent === cur) break;
      tailParts.push(basename(cur));
      cur = parent;
    }
    return resolvedTarget;
  });
}

export async function saveMarkdownTableXlsxToDialogPath(
  params: SaveTableToDialogPathParams
): Promise<ExportMarkdownTableXlsxResult> {
  const canonicalTargetPath = await resolveCanonicalSavePath(params.filePath);
  const blocked = isBlockedSensitiveHostPath({
    realTargetPath: canonicalTargetPath,
    dataDir: params.dataDir,
    allowedDataSubdirs: params.allowedDataSubdirs,
    protectedFilePatterns: params.protectedFilePatterns,
  });
  if (blocked.blocked) {
    return { ok: false, error: `拒绝写入受保护路径：${blocked.reason ?? "敏感路径"}` };
  }

  const targetDir = dirname(canonicalTargetPath);
  await mkdir(targetDir, { recursive: true });
  const verifiedTargetDir = await realpath(targetDir);
  const verifiedTargetPath = join(verifiedTargetDir, basename(canonicalTargetPath));
  const rechecked = isBlockedSensitiveHostPath({
    realTargetPath: verifiedTargetPath,
    dataDir: params.dataDir,
    allowedDataSubdirs: params.allowedDataSubdirs,
    protectedFilePatterns: params.protectedFilePatterns,
  });
  if (rechecked.blocked) {
    return { ok: false, error: `拒绝写入受保护路径：${rechecked.reason ?? "敏感路径"}` };
  }

  const containing = await resolveContainingWorkspaceRoot(verifiedTargetPath, params.workspaceRoots ?? []);
  const tmpPath = join(verifiedTargetDir, `.veloom-xlsx-${randomUUID().slice(0, 8)}.tmp`);
  let renamed = false;
  try {
    const handle = await open(tmpPath, "wx", 0o600);
    try {
      if (containing) {
        await trackExportOrigin(exportOrigin(await handle.stat()), params.originHooks);
      }
      await handle.writeFile(params.bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await renameWithWinRetry(tmpPath, verifiedTargetPath);
    renamed = true;
  } finally {
    if (!renamed) {
      await trashBackupPath(tmpPath).catch(() => {});
    }
  }
  return {
    ok: true,
    path: params.filePath,
    ...(containing ? { relativePath: containing.relativePath } : {}),
  };
}

export type ShowSaveDialogFn = (
  options: SaveDialogOptions,
  owner?: BrowserWindow | null
) => Promise<SaveDialogReturnValue>;

async function defaultShowSaveDialog(
  options: SaveDialogOptions,
  owner?: BrowserWindow | null
): Promise<SaveDialogReturnValue> {
  const { dialog } = await import("electron");
  if (owner && !owner.isDestroyed()) {
    return dialog.showSaveDialog(owner, options);
  }
  return dialog.showSaveDialog(options);
}

export interface ExportMarkdownTableRuntimeDeps {
  showSaveDialog?: ShowSaveDialogFn;
  originIndex?: Set<string>;
}

/**
 * Desktop IPC entrypoint for `veloom:files:exportMarkdownTableXlsx`.
 * - Mode (a): `saveToSpace && projectRoot` validates registered project root + sensitive path
 *   blocklist, writes exclusively without overwriting, and registers Loom export origin.
 * - Mode (b): opens native `.xlsx` Save Dialog (defaulting to validated projectRoot if provided)
 *   and writes atomically, registering export origin if saved inside any registered workspace.
 */
export async function exportMarkdownTableXlsx(
  rt: MainRuntime,
  input: ExportMarkdownTableXlsxInput,
  deps?: ExportMarkdownTableRuntimeDeps
): Promise<ExportMarkdownTableXlsxResult> {
  try {
    if (!Array.isArray(input.headers) || input.headers.length === 0) {
      return { ok: false, error: "表格缺少表头，无法导出 .xlsx" };
    }
    const workbookBytes = await buildMarkdownTableXlsxBuffer({
      headers: input.headers,
      rows: input.rows ?? [],
      title: input.title,
    });
    const policy = await rt.configStore?.getPermissionPolicy().catch(() => null);
    const projectRoots = rt.db?.listProjects().map((p) => p.path) ?? [];
    const originHooks: TableExportOriginHooks = {
      originIndex: deps?.originIndex,
      recordOrigin: async (digest) => {
        if (rt.loomCore?.recordExportOrigin) {
          await rt.loomCore.recordExportOrigin(digest).catch(() => {});
        }
      },
    };

    const rawProjectRoot = input.projectRoot?.trim() || "";
    if (input.saveToSpace && rawProjectRoot) {
      const safeRoot = registeredRoot(rt, rawProjectRoot);
      const saved = await saveMarkdownTableXlsxToSpace({
        projectRoot: safeRoot,
        bytes: workbookBytes,
        title: input.title,
        dataDir: rt.dataDir,
        allowedDataSubdirs: projectRoots,
        protectedFilePatterns: policy?.protectedFilePatterns,
        originHooks,
      });
      if (saved.ok && saved.path) {
        markAppWritten(rt, saved.path);
      }
      return saved;
    }

    let safeDefaultRoot: string | null = null;
    if (rawProjectRoot) {
      try {
        safeDefaultRoot = registeredRoot(rt, rawProjectRoot);
      } catch {
        safeDefaultRoot = null;
      }
    }
    const defaultFileName = `${sanitizeExportFileStem(input.title)}.xlsx`;
    const dialogFn = deps?.showSaveDialog ?? defaultShowSaveDialog;
    const dialogRes = await dialogFn(
      {
        title: "导出 Excel 表格 (.xlsx)",
        defaultPath: safeDefaultRoot ? join(safeDefaultRoot, defaultFileName) : defaultFileName,
        filters: [{ name: "Excel Workbook (*.xlsx)", extensions: ["xlsx"] }],
      },
      rt.mainWindow
    );
    if (dialogRes.canceled || !dialogRes.filePath) {
      return { ok: false, canceled: true };
    }

    const saved = await saveMarkdownTableXlsxToDialogPath({
      filePath: dialogRes.filePath,
      bytes: workbookBytes,
      workspaceRoots: projectRoots,
      dataDir: rt.dataDir,
      allowedDataSubdirs: projectRoots,
      protectedFilePatterns: policy?.protectedFilePatterns,
      originHooks,
    });
    if (saved.ok && saved.path && saved.relativePath) {
      markAppWritten(rt, saved.path);
    }
    return saved;
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
