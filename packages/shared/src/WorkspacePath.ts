/**
 * Pure browser-safe cross-platform workspace path utilities.
 *
 * ZERO `node:*` imports so renderer components, shared helpers, and desktop
 * main code can handle POSIX (`/`), Windows (`\` + drive letters `C:\...`),
 * and UNC (`\\server\share\...`) paths consistently without hardcoded `/`
 * string slicing or prefix bugs.
 */

const WINDOWS_DRIVE_RE = /^([A-Za-z]:)(?:([\\/])(.*)|$)/;
const WINDOWS_UNC_RE = /^(?:\\\\|\/\/)([^\\/]+)[\\/]([^\\/]+)(?:[\\/](.*)|$)/;

interface ParsedWorkspacePath {
  /** Canonical POSIX root prefix: `"/"`, `"C:/"`, `"//host/share/"`, or `""` for relative paths. */
  root: string;
  /** Whether comparisons on this path should fold ASCII/Unicode case (Windows drive & UNC paths). */
  caseInsensitive: boolean;
  /** Normalized segments (no `.` entries; `..` only remains at front of relative paths). */
  segments: string[];
  /** True when a `..` segment attempted to traverse above an absolute root. */
  escapedRoot: boolean;
}

export function isWindowsDrivePath(p: string): boolean {
  return WINDOWS_DRIVE_RE.test(p);
}

export function isWindowsUncPath(p: string): boolean {
  return WINDOWS_UNC_RE.test(p);
}

export function isAbsoluteWorkspacePath(p: string): boolean {
  return p.startsWith("/") || isWindowsDrivePath(p) || isWindowsUncPath(p);
}

export function preferredPathSeparator(basePath: string): "/" | "\\" {
  if (basePath.includes("\\")) return "\\";
  if (isWindowsDrivePath(basePath) && !basePath.includes("/")) return "\\";
  return "/";
}

export function toPosixSlashes(p: string): string {
  return p.replaceAll("\\", "/");
}

export function stripTrailingSeparators(p: string): string {
  if (!p) return "";
  if (/^[\\/]+$/.test(p)) return p[0]!;
  const driveRoot = /^([A-Za-z]:)([\\/])+$/.exec(p);
  if (driveRoot) return `${driveRoot[1]}${driveRoot[2]}`;
  const uncRoot = /^(\\\\|\/\/)([^\\/]+)([\\/])([^\\/]+)[\\/]+$/.exec(p);
  if (uncRoot) return `${uncRoot[1]}${uncRoot[2]}${uncRoot[3]}${uncRoot[4]}`;
  return p.replace(/[\\/]+$/, "");
}

function parseWorkspacePath(raw: string): ParsedWorkspacePath {
  const input = raw.trim();
  let root = "";
  let caseInsensitive = false;
  let rest = input;

  const unc = WINDOWS_UNC_RE.exec(input);
  if (unc) {
    root = `//${unc[1]}/${unc[2]}/`;
    caseInsensitive = true;
    rest = unc[3] ?? "";
  } else {
    const drive = WINDOWS_DRIVE_RE.exec(input);
    if (drive) {
      root = `${drive[1]}/`;
      caseInsensitive = true;
      rest = drive[3] ?? "";
    } else if (input.startsWith("/") || input.startsWith("\\")) {
      root = "/";
      rest = input.replace(/^[\\/]+/, "");
    }
  }

  const segments: string[] = [];
  let escapedRoot = false;
  for (const part of rest.split(/[\\/]+/)) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (segments.length > 0 && segments[segments.length - 1] !== "..") {
        segments.pop();
      } else if (root) {
        escapedRoot = true;
      } else {
        segments.push("..");
      }
    } else {
      segments.push(part);
    }
  }

  return { root, caseInsensitive, segments, escapedRoot };
}

function formatParsedPath(parsed: ParsedWorkspacePath, sep: "/" | "\\"): string {
  const body = parsed.segments.join(sep);
  if (!parsed.root) return body;
  if (parsed.root === "/") {
    return sep === "\\" ? `\\${body}` : `/${body}`;
  }
  if (parsed.root.startsWith("//")) {
    const shareRoot = parsed.root.slice(0, -1).replaceAll("/", sep);
    return body ? `${shareRoot}${sep}${body}` : shareRoot;
  }
  // Windows drive root (e.g. "C:/")
  const driveRoot = `${parsed.root.slice(0, 2)}${sep}`;
  return body ? `${driveRoot}${body}` : driveRoot;
}

export function normalizeWorkspacePathPosix(p: string): string {
  return formatParsedPath(parseWorkspacePath(p), "/");
}

export function workspacePathCompareKey(p: string): string {
  const parsed = parseWorkspacePath(p);
  const posix = formatParsedPath(parsed, "/");
  return parsed.caseInsensitive ? posix.toLowerCase() : posix;
}

export function sameWorkspacePath(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  return workspacePathCompareKey(a) === workspacePathCompareKey(b);
}

/**
 * Checks whether `targetPath` is inside `rootPath` (strictly inside by default;
 * pass `allowEqual = true` to also match `targetPath === rootPath`).
 */
export function isPathWithinRoot(
  targetPath: string | null | undefined,
  rootPath: string | null | undefined,
  allowEqual = false
): boolean {
  if (!targetPath || !rootPath) return false;
  const targetKey = workspacePathCompareKey(targetPath);
  const rootKey = workspacePathCompareKey(rootPath);
  if (targetKey === rootKey) return allowEqual;
  const prefix = rootKey.endsWith("/") ? rootKey : `${rootKey}/`;
  return targetKey.startsWith(prefix);
}

export function isPathEqualOrWithinRoot(
  targetPath: string | null | undefined,
  rootPath: string | null | undefined
): boolean {
  return isPathWithinRoot(targetPath, rootPath, true);
}

/**
 * Computes a POSIX-style relative path (using `/`) from `rootPath` to `targetPath`,
 * preserving `targetPath`'s original casing. Returns `""` when equal and `null`
 * when `targetPath` is outside `rootPath`.
 */
export function relativeWorkspacePath(targetPath: string, rootPath: string): string | null {
  if (!targetPath || !rootPath) return null;
  if (sameWorkspacePath(targetPath, rootPath)) return "";
  if (!isPathWithinRoot(targetPath, rootPath, false)) return null;
  const targetParsed = parseWorkspacePath(targetPath);
  const rootParsed = parseWorkspacePath(rootPath);
  return targetParsed.segments.slice(rootParsed.segments.length).join("/");
}

/**
 * Joins `basePath` with one or more relative segments, collapsing `.` and `..`
 * and preserving `basePath`'s native separator style (`\` on Windows, `/` on POSIX).
 */
export function joinWorkspacePath(basePath: string, ...segments: string[]): string {
  const sep = preferredPathSeparator(basePath);
  const tail = segments.filter((seg) => seg.length > 0).join("/");
  const combined = tail ? `${stripTrailingSeparators(basePath)}/${tail}` : basePath;
  return formatParsedPath(parseWorkspacePath(combined), sep);
}

/**
 * Resolves `relOrAbsPath` against `basePath`. If `relOrAbsPath` is already absolute,
 * normalizes it while preserving its own separator style.
 */
export function resolveWorkspacePath(basePath: string, relOrAbsPath: string): string {
  const trimmed = relOrAbsPath.trim();
  if (!trimmed) return formatParsedPath(parseWorkspacePath(basePath), preferredPathSeparator(basePath));
  if (isAbsoluteWorkspacePath(trimmed)) {
    return formatParsedPath(parseWorkspacePath(trimmed), preferredPathSeparator(trimmed));
  }
  return joinWorkspacePath(basePath, trimmed);
}

/**
 * If `targetPath` lies inside (or equals) `rootPath`, aligns its root prefix and
 * path separators to match `rootPath`; otherwise returns `targetPath` unchanged.
 */
export function alignPathToRoot(targetPath: string, rootPath?: string | null): string {
  if (!targetPath || !rootPath) return targetPath;
  const rel = relativeWorkspacePath(targetPath, rootPath);
  if (rel === null) return targetPath;
  return rel ? joinWorkspacePath(rootPath, rel) : stripTrailingSeparators(rootPath);
}

/**
 * Resolves `relOrAbsPath` against `baseDir` and verifies the result stays within
 * `projectRoot` (never escaping above root via `..`). Returns the resolved path
 * aligned with `projectRoot`'s prefix and separator style, or `null` if outside.
 */
export function resolvePathWithinRoot(
  relOrAbsPath: string,
  baseDir: string,
  projectRoot: string,
  allowEqual = true
): string | null {
  const trimmed = relOrAbsPath.trim();
  if (!trimmed || !projectRoot) return null;
  const combined = isAbsoluteWorkspacePath(trimmed)
    ? trimmed
    : `${stripTrailingSeparators(baseDir)}/${trimmed}`;
  const parsed = parseWorkspacePath(combined);
  if (parsed.escapedRoot) return null;
  const resolved = formatParsedPath(parsed, preferredPathSeparator(projectRoot));
  if (!isPathWithinRoot(resolved, projectRoot, allowEqual)) return null;
  return alignPathToRoot(resolved, projectRoot);
}

export function basenameWorkspacePath(p: string): string {
  const parsed = parseWorkspacePath(p);
  return parsed.segments[parsed.segments.length - 1] ?? "";
}

export function dirnameWorkspacePath(p: string): string {
  if (!p) return "";
  const sep = preferredPathSeparator(p);
  const parsed = parseWorkspacePath(p);
  if (parsed.segments.length === 0) {
    return formatParsedPath(parsed, sep);
  }
  return formatParsedPath({ ...parsed, segments: parsed.segments.slice(0, -1) }, sep);
}

/**
 * Lists intermediate ancestor directories strictly between `rootPath` and `filePath`,
 * formatted with `rootPath`'s separator style.
 */
export function ancestorDirsWithinRoot(filePath: string, rootPath: string): string[] {
  const rel = relativeWorkspacePath(filePath, rootPath);
  if (!rel) return [];
  const parts = rel.split("/").filter(Boolean);
  if (parts.length <= 1) return [];
  const dirs: string[] = [];
  let acc = stripTrailingSeparators(rootPath);
  for (let i = 0; i < parts.length - 1; i += 1) {
    acc = joinWorkspacePath(acc, parts[i]!);
    dirs.push(acc);
  }
  return dirs;
}

/**
 * Rebases `targetPath` when `fromPath` is renamed or moved to `toPath`.
 * Supports both single-file renames and directory moves across `/` and `\`.
 */
export function rebaseWorkspacePath(
  targetPath: string,
  fromPath: string,
  toPath: string,
  isDirectory: boolean
): string {
  if (sameWorkspacePath(targetPath, fromPath)) return toPath;
  if (isDirectory && isPathWithinRoot(targetPath, fromPath, false)) {
    const rel = relativeWorkspacePath(targetPath, fromPath);
    if (rel !== null) return joinWorkspacePath(toPath, rel);
  }
  return targetPath;
}

export function splitRelativeSegments(relPath: string): string[] {
  return relPath.split(/[\\/]+/).filter((seg) => seg.length > 0 && seg !== ".");
}

export function isSafeRelativeSubpath(relPath: string): boolean {
  if (!relPath) return true;
  if (isAbsoluteWorkspacePath(relPath)) return false;
  return !relPath.split(/[\\/]+/).includes("..");
}

/**
 * Converts a local POSIX, Windows drive, or UNC path into a valid `file://` URL.
 * Windows drive paths receive the canonical triple slash (`file:///C:/...`).
 */
export function pathToFileUrl(absPath: string): string {
  if (/^file:\/\//i.test(absPath)) return absPath;
  const posix = normalizeWorkspacePathPosix(absPath);
  const encodePath = (value: string) => encodeURI(value).replaceAll("#", "%23").replaceAll("?", "%3F");
  if (isWindowsUncPath(posix)) {
    return `file:${encodePath(posix)}`;
  }
  if (isWindowsDrivePath(posix)) {
    return `file:///${encodePath(posix)}`;
  }
  if (posix.startsWith("/")) {
    return `file://${encodePath(posix)}`;
  }
  return `file://${encodePath(posix)}`;
}

/**
 * Converts a `file://` URL (including `file:///C:/...`, `file://localhost/...`,
 * and UNC `file://host/share/...`) back into a local workspace path.
 * When `preferredRoot` is provided and contains the resolved path, formats the
 * returned path with `preferredRoot`'s separator style.
 */
export function fileUrlToWorkspacePath(fileUrl: string, preferredRoot?: string): string | null {
  if (!/^file:\/\//i.test(fileUrl)) return null;
  let withoutScheme = fileUrl.replace(/^file:\/\//i, "");
  if (/^localhost\//i.test(withoutScheme)) {
    withoutScheme = withoutScheme.slice("localhost".length);
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(withoutScheme);
  } catch {
    decoded = withoutScheme;
  }
  let localPath: string;
  if (/^\/[A-Za-z]:(?:[\\/]|$)/.test(decoded)) {
    localPath = decoded.slice(1);
  } else if (isWindowsDrivePath(decoded)) {
    localPath = decoded;
  } else if (decoded.startsWith("/")) {
    localPath = decoded;
  } else if (/^[^/]+\/[^/]+/.test(decoded)) {
    // Authority + share -> UNC path
    localPath = `//${decoded}`;
  } else {
    localPath = decoded;
  }
  if (preferredRoot && isPathEqualOrWithinRoot(localPath, preferredRoot)) {
    const rel = relativeWorkspacePath(localPath, preferredRoot);
    return rel ? joinWorkspacePath(preferredRoot, rel) : stripTrailingSeparators(preferredRoot);
  }
  return normalizeWorkspacePathPosix(localPath);
}

/**
 * Computes a POSIX relative Markdown href from `baseDirPath` to `targetAbsPath`
 * (case-insensitive on Windows drives). Falls back to a `file://` URL when two
 * Windows paths live on different drives/shares.
 */
export function computeRelativePosixHref(targetAbsPath: string, baseDirPath: string): string {
  if (!baseDirPath) return toPosixSlashes(targetAbsPath);
  const from = parseWorkspacePath(baseDirPath);
  const to = parseWorkspacePath(targetAbsPath);
  const caseFold = from.caseInsensitive || to.caseInsensitive;
  const norm = (s: string) => (caseFold ? s.toLowerCase() : s);
  if (norm(from.root) !== norm(to.root)) {
    return isAbsoluteWorkspacePath(targetAbsPath)
      ? pathToFileUrl(targetAbsPath)
      : toPosixSlashes(targetAbsPath);
  }
  let common = 0;
  while (
    common < from.segments.length &&
    common < to.segments.length &&
    norm(from.segments[common]!) === norm(to.segments[common]!)
  ) {
    common += 1;
  }
  const ups = Array.from({ length: from.segments.length - common }, () => "..");
  const rel = [...ups, ...to.segments.slice(common)].join("/");
  const prefixed = !rel ? "." : rel.startsWith(".") ? rel : `./${rel}`;
  return prefixed.replace(/ /g, "%20");
}
