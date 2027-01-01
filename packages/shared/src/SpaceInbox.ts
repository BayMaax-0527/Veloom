/**
 * Single Source of Truth for the project-level unsorted inbox directory (`待整理文件`)
 * where Veloom-generated deliverables and archives land by default.
 *
 * Pure string/path utilities with zero Node runtime imports so both desktop main
 * process, workspace MCP server, and browser-only UI code share identical rules.
 */
import { sanitizeWindowsSafeFilename } from "./SafeFilename.js";

export const SPACE_INBOX_DIR_NAME = "待整理文件";

export function normalizeProjectRelPath(rawPath: string): string {
  return rawPath
    .trim()
    .replace(/\\/g, "/")
    .replace(/^(?:\.\/)+/, "")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");
}

export function isSpaceInboxRelativePath(relativePath: string): boolean {
  const normalized = normalizeProjectRelPath(relativePath);
  return normalized === SPACE_INBOX_DIR_NAME || normalized.startsWith(`${SPACE_INBOX_DIR_NAME}/`);
}

export function isSpaceInboxRootDir(entry: {
  name: string;
  relativePath: string;
  isDirectory: boolean;
}): boolean {
  return entry.isDirectory && normalizeProjectRelPath(entry.relativePath) === SPACE_INBOX_DIR_NAME;
}

export function isDirectChildOfSpaceInbox(relativePath: string): boolean {
  const normalized = normalizeProjectRelPath(relativePath);
  if (!normalized.startsWith(`${SPACE_INBOX_DIR_NAME}/`)) return false;
  const rest = normalized.slice(SPACE_INBOX_DIR_NAME.length + 1);
  return rest.length > 0 && !rest.includes("/");
}

export function resolveSpaceInboxAbsPath(projectRoot: string): string {
  const sep = projectRoot.includes("\\") && !projectRoot.includes("/") ? "\\" : "/";
  const trimmed = projectRoot.replace(/[\\/]+$/, "");
  return `${trimmed}${sep}${SPACE_INBOX_DIR_NAME}`;
}

function isWindowsLikePath(rawPath: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(rawPath) || rawPath.startsWith("\\\\");
}

export function isPathInsideDir(targetPath: string, dirPath: string): boolean {
  const caseInsensitive = isWindowsLikePath(targetPath) || isWindowsLikePath(dirPath);
  const normTarget = targetPath.replace(/\\/g, "/").replace(/\/+$/, "");
  const normDir = dirPath.replace(/\\/g, "/").replace(/\/+$/, "");
  const t = caseInsensitive ? normTarget.toLowerCase() : normTarget;
  const d = caseInsensitive ? normDir.toLowerCase() : normDir;
  return t === d || t.startsWith(`${d}/`);
}

export function buildSpaceInboxRelativePath(fileName: string): string {
  const clean = normalizeProjectRelPath(fileName);
  if (!clean) return SPACE_INBOX_DIR_NAME;
  if (isSpaceInboxRelativePath(clean)) return clean;
  return `${SPACE_INBOX_DIR_NAME}/${clean}`;
}

export function sanitizeDeliverableStem(rawTitle: string | undefined, fallback: string): string {
  return sanitizeWindowsSafeFilename(rawTitle ?? "", { fallback });
}

/**
 * Resolves a tool output path:
 * - Honors explicit caller-provided paths verbatim (so user-specified folders and tests stay intact).
 * - Falls back to `待整理文件/<stem><ext>` when `rawPath` is omitted or blank.
 */
export function resolveGeneratedDeliverableRelPath(
  rawPath: string | undefined,
  fallbackTitle: string | undefined,
  fallbackStem: string,
  extWithDot: string
): string {
  const trimmed = (rawPath ?? "").trim();
  if (trimmed) {
    return trimmed.toLowerCase().endsWith(extWithDot.toLowerCase()) ? trimmed : `${trimmed}${extWithDot}`;
  }
  const stem = sanitizeDeliverableStem(fallbackTitle, fallbackStem);
  return buildSpaceInboxRelativePath(`${stem}${extWithDot}`);
}
