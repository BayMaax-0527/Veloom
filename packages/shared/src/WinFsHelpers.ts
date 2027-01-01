import { closeSync, existsSync, lstatSync, openSync, readSync, realpathSync, renameSync } from "node:fs";
import { lstat, rename } from "node:fs/promises";
import * as nodePath from "node:path";

export const WIN_CMD_META_RE = /[\r\n\0&|<>^%!"]/;

const WIN_TRANSIENT_RENAME_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const MAC_SYSTEM_SYMLINK_RE = /^\/(?:tmp|var|etc)(?:\/|$)/i;
const WIN_EXTENDED_UNC_PREFIX_RE = /^\\\\\?\\UNC\\/i;
const WIN_EXTENDED_DRIVE_PREFIX_RE = /^\\\\\?\\(?=[A-Za-z]:[\\/])/;

export {
  assertValidFilenameSegment,
  isWindowsReservedDeviceName,
  sanitizeWindowsSafeFilename,
  WIN_INVALID_FILENAME_CHARS_RE,
  WIN_RESERVED_DEVICE_NAME_RE,
} from "./SafeFilename.js";

/**
 * Strips Windows extended-length path prefixes:
 * - `\\?\UNC\server\share\...` -> `\\server\share\...`
 * - `\\?\C:\...` -> `C:\...`
 */
export function stripWinExtendedPrefix(rawPath: string): string {
  if (WIN_EXTENDED_UNC_PREFIX_RE.test(rawPath)) {
    return `\\\\${rawPath.slice(8)}`;
  }
  return rawPath.replace(WIN_EXTENDED_DRIVE_PREFIX_RE, "");
}

function pathOps(platform: NodeJS.Platform): typeof nodePath.posix | typeof nodePath.win32 {
  if (platform === "win32") return nodePath.win32;
  if (platform === process.platform) return nodePath;
  return nodePath.posix;
}

export function isCaseInsensitivePlatform(platform: NodeJS.Platform = process.platform): boolean {
  return platform === "win32" || platform === "darwin";
}

export function isWindowsBatchFile(
  executable: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  return platform === "win32" && /\.(?:cmd|bat)$/i.test(executable.trim());
}

function readShebangLineSync(executable: string): string | null {
  let fd: number | null = null;
  try {
    const st = lstatSync(executable);
    if (!st.isFile()) return null;
    fd = openSync(executable, "r");
    const buf = Buffer.allocUnsafe(256);
    const bytesRead = readSync(fd, buf, 0, buf.length, 0);
    if (bytesRead < 2 || buf[0] !== 0x23 || buf[1] !== 0x21) return null;
    const text = buf.subarray(2, bytesRead).toString("utf8");
    return text.split(/\r?\n/, 1)[0]?.trim() ?? null;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore close errors
      }
    }
  }
}

function findExecutableInPathSync(names: readonly string[], env: NodeJS.ProcessEnv): string | null {
  const pathVal = readEnvPath(env, "win32");
  for (const dir of pathVal.split(";")) {
    const cleanDir = dir.trim();
    if (!cleanDir) continue;
    for (const name of names) {
      const candidate = nodePath.win32.join(cleanDir, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * Resolves POSIX shebang scripts (`#!/usr/bin/env node`, `#!/usr/bin/env sh`, `#!/path/to/node`)
 * on Windows so `spawn`/`execFile` invokes the target interpreter directly instead of throwing `EFTYPE`.
 */
export function resolveWindowsShebangCommand(
  executable: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): { command: string; args: string[]; isWinBatch: boolean } | null {
  if (platform !== "win32") return null;
  const line = readShebangLineSync(executable);
  if (!line) return null;
  const trimmedLine = line.trim();
  if (!trimmedLine) return null;
  if (/^"?[^"]*?(?:^|[\\/])node(?:\.exe)?"?$/i.test(trimmedLine)) {
    const nodeBin = !process.versions.electron
      ? process.execPath
      : (findExecutableInPathSync(["node.exe"], env) ?? "node.exe");
    return { command: nodeBin, args: [executable, ...args], isWinBatch: false };
  }
  const tokens = trimmedLine.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return null;
  let interp = tokens[0]!;
  if (/(?:^|[\\/])env(?:\.exe)?$/i.test(interp)) {
    const next = tokens.slice(1).find((t) => !t.startsWith("-"));
    if (!next) return null;
    interp = next;
  }
  if (/(?:^|[\\/])node(?:\.exe)?$/i.test(interp)) {
    const nodeBin = !process.versions.electron
      ? process.execPath
      : (findExecutableInPathSync(["node.exe"], env) ?? "node.exe");
    return { command: nodeBin, args: [executable, ...args], isWinBatch: false };
  }
  if (/(?:^|[\\/])(?:sh|bash)(?:\.exe)?$/i.test(interp)) {
    const shBin =
      findExecutableInPathSync(["sh.exe", "bash.exe"], env) ??
      [
        "C:\\Program Files\\Git\\bin\\sh.exe",
        "C:\\Program Files\\Git\\usr\\bin\\sh.exe",
        "C:\\Program Files\\Git\\bin\\bash.exe",
      ].find((p) => existsSync(p)) ??
      null;
    if (shBin) return { command: shBin, args: [executable, ...args], isWinBatch: false };
  }
  return null;
}

/**
 * Safely resolves process spawn command + argv across platforms.
 * On Windows, Node 20.12+/24 rejects direct `spawn`/`execFile` on `.cmd`/`.bat` with `EINVAL`.
 * This validates both executable path and all arguments against cmd.exe metacharacters
 * and wraps execution via `ComSpec /d /c` WITHOUT enabling `shell: true`.
 */
export function resolveSafeSpawnCommand(
  executable: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): { command: string; args: string[]; isWinBatch: boolean } {
  const shebang = resolveWindowsShebangCommand(executable, args, env, platform);
  if (shebang) return shebang;
  if (!isWindowsBatchFile(executable, platform)) {
    return { command: executable, args: [...args], isWinBatch: false };
  }
  if (WIN_CMD_META_RE.test(executable) || args.some((arg) => WIN_CMD_META_RE.test(arg))) {
    throw new Error("Windows 批处理命令或参数包含不安全的命令元字符，已拒绝启动");
  }
  const comspec = env.ComSpec || env.COMSPEC || process.env.ComSpec || process.env.COMSPEC || "cmd.exe";
  return {
    command: comspec,
    args: ["/d", "/c", executable, ...args],
    isWinBatch: true,
  };
}

/**
 * Reads the effective PATH value from an env record regardless of key casing (`PATH`/`Path`/`path`).
 */
export function readEnvPath(
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform = process.platform
): string {
  if (platform !== "win32") return env.PATH ?? "";
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === "path" && typeof value === "string" && value.length > 0) {
      return value;
    }
  }
  return env.PATH ?? env.Path ?? "";
}

/**
 * Finds the canonical PATH key name for the target platform.
 * On Windows, preserves the existing key spelling in `baseEnv` (defaulting to `"Path"`).
 */
export function findCanonicalPathKey(
  baseEnv: Record<string, string | undefined>,
  platform: NodeJS.Platform = process.platform
): string {
  if (platform !== "win32") return "PATH";
  return Object.keys(baseEnv).find((k) => k.toLowerCase() === "path") ?? "Path";
}

/**
 * Sets a single PATH key on `env` and removes any duplicate case variants on Windows
 * so `CreateProcessW` never falls back to a stale `Path` entry.
 */
export function setSingleEnvPath(
  env: Record<string, string | undefined>,
  value: string,
  platform: NodeJS.Platform = process.platform,
  preferredKey?: string
): string {
  if (platform !== "win32") {
    env.PATH = value;
    return "PATH";
  }
  const targetKey = preferredKey ?? findCanonicalPathKey(env, platform);
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === "path" && key !== targetKey) {
      delete env[key];
    }
  }
  env[targetKey] = value;
  return targetKey;
}

/**
 * Merges `overrides` onto `baseEnv` while collapsing case-insensitive key duplicates on Windows
 * (especially `Path`/`PATH`, `ComSpec`/`COMSPEC`).
 */
export function mergeProcessEnv(
  baseEnv: Record<string, string | undefined>,
  overrides: Record<string, string | undefined> = {},
  platform: NodeJS.Platform = process.platform
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...baseEnv };
  if (platform !== "win32") {
    for (const [k, v] of Object.entries(overrides)) {
      if (v === undefined) delete out[k];
      else out[k] = v;
    }
    return out;
  }
  const keyByLower = new Map<string, string>();
  for (const k of Object.keys(out)) {
    const lower = k.toLowerCase();
    const existing = keyByLower.get(lower);
    if (existing && existing !== k) {
      if (out[k] !== undefined && out[k] !== "") {
        out[existing] = out[k];
      }
      delete out[k];
    } else {
      keyByLower.set(lower, k);
    }
  }
  const definedOverrideLowers = new Set<string>();
  for (const [k, v] of Object.entries(overrides)) {
    if (v !== undefined) definedOverrideLowers.add(k.toLowerCase());
  }
  for (const [k, v] of Object.entries(overrides)) {
    const lower = k.toLowerCase();
    const existing = keyByLower.get(lower);
    if (v === undefined) {
      if (definedOverrideLowers.has(lower)) {
        if (existing && existing !== k) delete out[k];
        continue;
      }
      if (existing) {
        delete out[existing];
        keyByLower.delete(lower);
      }
      delete out[k];
    } else {
      const targetKey = existing ?? k;
      if (existing && existing !== k) {
        delete out[k];
      }
      out[targetKey] = v;
      keyByLower.set(lower, targetKey);
    }
  }
  return out;
}

/**
 * Joins path directory segments using the platform delimiter and deduplicates entries
 * (case-insensitively on Windows).
 */
export function joinUniquePathDirs(
  parts: ReadonlyArray<string | undefined | null>,
  platform: NodeJS.Platform = process.platform
): string {
  const sepChar = platform === "win32" ? ";" : ":";
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of parts) {
    if (!raw) continue;
    for (const seg of raw.split(sepChar)) {
      const clean = seg.trim();
      if (!clean) continue;
      const key = platform === "win32" ? clean.toLowerCase() : clean;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(clean);
    }
  }
  return out.join(sepChar);
}

function stripTrailingSeparators(value: string, platform: NodeJS.Platform): string {
  if (platform === "win32") {
    const stripped = stripWinExtendedPrefix(value).replace(/\//g, "\\");
    if (/^[A-Za-z]:\\+$/.test(stripped)) return `${stripped.slice(0, 2)}\\`;
    if (/^\\\\[^\\]+\\[^\\]+\\+$/.test(stripped)) return stripped.replace(/\\+$/, "\\");
    return stripped.replace(/\\+$/, "");
  }
  if (value === "/") return "/";
  return value.replace(/\/+$/, "");
}

export function normalizePathForCompare(
  rawPath: string,
  platform: NodeJS.Platform = process.platform
): string {
  const ops = pathOps(platform);
  const cleaned = platform === "win32" ? stripWinExtendedPrefix(rawPath.trim()) : rawPath.trim();
  const resolved = stripTrailingSeparators(ops.resolve(cleaned), platform);
  if (platform === "win32") return resolved.toLowerCase();
  if (platform === "darwin") return resolved.normalize("NFC").toLowerCase();
  return resolved;
}

export function pathsEqual(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
  return normalizePathForCompare(a, platform) === normalizePathForCompare(b, platform);
}

export function isContainedPathForPlatform(
  target: string,
  root: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  const ops = pathOps(platform);
  const normTarget = normalizePathForCompare(target, platform);
  const normRoot = normalizePathForCompare(root, platform);
  const rel = ops.relative(normRoot, normTarget);
  return rel === "" || (!ops.isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${ops.sep}`));
}

/**
 * Returns the relative path from `root` to `target` if `target` is contained within `root`
 * (case-insensitively on win32/darwin, rejecting cross-drive and `..` traversal), preserving
 * the original casing of `target`'s trailing segments. Returns `""` when equal, `null` when outside.
 */
export function safeRelativeInsideRoot(
  root: string,
  target: string,
  platform: NodeJS.Platform = process.platform
): string | null {
  const ops = pathOps(platform);
  const cleanRoot = platform === "win32" ? stripWinExtendedPrefix(root) : root;
  const cleanTarget = platform === "win32" ? stripWinExtendedPrefix(target) : target;
  const resolvedRoot = stripTrailingSeparators(ops.resolve(cleanRoot), platform);
  const resolvedTarget = stripTrailingSeparators(ops.resolve(cleanTarget), platform);
  const normRoot = normalizePathForCompare(resolvedRoot, platform);
  const normTarget = normalizePathForCompare(resolvedTarget, platform);
  const normRel = ops.relative(normRoot, normTarget);
  if (normRel === "") return "";
  if (ops.isAbsolute(normRel) || normRel === ".." || normRel.startsWith(`..${ops.sep}`)) {
    return null;
  }
  const directRel = ops.relative(resolvedRoot, resolvedTarget);
  if (
    directRel !== "" &&
    !ops.isAbsolute(directRel) &&
    directRel !== ".." &&
    !directRel.startsWith(`..${ops.sep}`)
  ) {
    return directRel;
  }
  const segCount = normRel.split(ops.sep).filter(Boolean).length;
  const targetSegs = resolvedTarget.split(ops.sep).filter(Boolean);
  if (segCount > 0 && targetSegs.length >= segCount) {
    return targetSegs.slice(targetSegs.length - segCount).join(ops.sep);
  }
  return normRel;
}

/**
 * Converts a candidate file path inside `projectRoot` into a POSIX-normalized relative path
 * (`/` separators), rejecting cross-drive Windows paths, `..` escapes, and the root itself.
 */
export function toProjectRelativePosixPath(
  projectRoot: string,
  candidatePath: string,
  platform: NodeJS.Platform = process.platform
): string | null {
  let rel = safeRelativeInsideRoot(projectRoot, candidatePath, platform);
  if (rel === null && platform === "darwin") {
    const ops = pathOps(platform);
    const rRoot = ops.resolve(projectRoot);
    const rCand = ops.resolve(candidatePath);
    if (MAC_SYSTEM_SYMLINK_RE.test(rCand) && !MAC_SYSTEM_SYMLINK_RE.test(rRoot)) {
      rel = safeRelativeInsideRoot(rRoot, `/private${rCand}`, platform);
    } else if (MAC_SYSTEM_SYMLINK_RE.test(rRoot) && !MAC_SYSTEM_SYMLINK_RE.test(rCand)) {
      rel = safeRelativeInsideRoot(`/private${rRoot}`, rCand, platform);
    }
  }
  if (!rel) return null;
  return rel.replace(/\\/g, "/");
}

export interface DirectCanonicalOptions {
  platform?: NodeJS.Platform;
  lstatSyncImpl?: (p: string) => { isSymbolicLink(): boolean };
}

export interface DirectCanonicalAsyncOptions {
  platform?: NodeJS.Platform;
  lstatImpl?: (p: string) => Promise<{ isSymbolicLink(): boolean }>;
}

function prepareWinCanonicalCursor(
  resolved: string,
  canonical: string
): { cursorStart: string; startIndex: number; partsR: string[]; partsC: string[] } | null {
  const isUncR = resolved.startsWith("\\\\");
  const isUncC = canonical.startsWith("\\\\");
  if (isUncR !== isUncC) return null;
  const partsR = resolved.split("\\").filter(Boolean);
  const partsC = canonical.split("\\").filter(Boolean);
  if (partsR.length !== partsC.length || partsR.length === 0) return null;
  if (isUncR) {
    if (partsR.length < 2) return null;
    if (
      partsR[0]!.toLowerCase() !== partsC[0]!.toLowerCase() ||
      partsR[1]!.toLowerCase() !== partsC[1]!.toLowerCase()
    ) {
      return null;
    }
    return { cursorStart: `\\\\${partsR[0]}\\${partsR[1]}`, startIndex: 2, partsR, partsC };
  }
  if (partsR[0]!.toLowerCase() !== partsC[0]!.toLowerCase()) return null;
  return { cursorStart: partsR[0]!, startIndex: 1, partsR, partsC };
}

/**
 * Verifies that `rawPath` and its `realpath` refer to the exact same non-symlink entry,
 * allowing only legitimate OS-level path aliasing:
 * - Case differences on Windows/macOS (`c:\Repo` vs `C:\Repo`, APFS case-insensitivity)
 * - macOS OS system root symlinks (`/tmp`, `/var`, `/etc` -> `/private/...`) with zero user symlinks below
 * - Windows 8.3 short paths (`RUNNER~1` -> `runneradmin`) with zero symlink/junction segments
 * Any user-created symlink or directory swap is strictly rejected.
 */
export function isDirectCanonicalMatch(
  rawPath: string,
  realPath: string,
  options?: DirectCanonicalOptions
): boolean {
  const platform = options?.platform ?? process.platform;
  const ops = pathOps(platform);
  const resolved = stripTrailingSeparators(
    ops.resolve(platform === "win32" ? stripWinExtendedPrefix(rawPath) : rawPath),
    platform
  );
  const canonical = stripTrailingSeparators(
    ops.resolve(platform === "win32" ? stripWinExtendedPrefix(realPath) : realPath),
    platform
  );
  const lstatFn =
    options?.lstatSyncImpl ?? (platform === process.platform ? (p: string) => lstatSync(p) : undefined);

  const isSym = (p: string): boolean => {
    if (!lstatFn) return false;
    try {
      return lstatFn(p).isSymbolicLink();
    } catch {
      return true;
    }
  };

  if (pathsEqual(resolved, canonical, platform)) {
    return !isSym(resolved);
  }

  if (platform === "darwin" && MAC_SYSTEM_SYMLINK_RE.test(resolved)) {
    if (!pathsEqual(`/private${resolved}`, canonical, "darwin")) return false;
    const parts = resolved.split("/").filter(Boolean);
    // Index 0 is the OS-managed root link ("tmp" | "var" | "etc"); check every segment beneath it.
    let cursor = `/${parts[0] ?? ""}`;
    for (let i = 1; i < parts.length; i += 1) {
      cursor = `${cursor}/${parts[i]}`;
      if (isSym(cursor)) return false;
    }
    return true;
  }

  if (platform === "win32") {
    const prepared = prepareWinCanonicalCursor(resolved, canonical);
    if (!prepared) return false;
    let cursor = prepared.cursorStart;
    for (let i = prepared.startIndex; i < prepared.partsR.length; i += 1) {
      const segR = prepared.partsR[i]!;
      const segC = prepared.partsC[i]!;
      cursor = `${cursor}\\${segR}`;
      if (segR.toLowerCase() !== segC.toLowerCase() && !segR.includes("~")) {
        return false;
      }
      if (isSym(cursor)) return false;
    }
    return true;
  }

  return false;
}

/**
 * Async variant of `isDirectCanonicalMatch` using `node:fs/promises` `lstat`.
 */
export async function isDirectCanonicalMatchAsync(
  rawPath: string,
  realPath: string,
  options?: DirectCanonicalAsyncOptions
): Promise<boolean> {
  const platform = options?.platform ?? process.platform;
  const ops = pathOps(platform);
  const resolved = stripTrailingSeparators(
    ops.resolve(platform === "win32" ? stripWinExtendedPrefix(rawPath) : rawPath),
    platform
  );
  const canonical = stripTrailingSeparators(
    ops.resolve(platform === "win32" ? stripWinExtendedPrefix(realPath) : realPath),
    platform
  );
  const lstatFn = options?.lstatImpl ?? (platform === process.platform ? (p: string) => lstat(p) : undefined);

  const isSym = async (p: string): Promise<boolean> => {
    if (!lstatFn) return false;
    try {
      return (await lstatFn(p)).isSymbolicLink();
    } catch {
      return true;
    }
  };

  if (pathsEqual(resolved, canonical, platform)) {
    return !(await isSym(resolved));
  }

  if (platform === "darwin" && MAC_SYSTEM_SYMLINK_RE.test(resolved)) {
    if (!pathsEqual(`/private${resolved}`, canonical, "darwin")) return false;
    const parts = resolved.split("/").filter(Boolean);
    let cursor = `/${parts[0] ?? ""}`;
    for (let i = 1; i < parts.length; i += 1) {
      cursor = `${cursor}/${parts[i]}`;
      if (await isSym(cursor)) return false;
    }
    return true;
  }

  if (platform === "win32") {
    const prepared = prepareWinCanonicalCursor(resolved, canonical);
    if (!prepared) return false;
    let cursor = prepared.cursorStart;
    for (let i = prepared.startIndex; i < prepared.partsR.length; i += 1) {
      const segR = prepared.partsR[i]!;
      const segC = prepared.partsC[i]!;
      cursor = `${cursor}\\${segR}`;
      if (segR.toLowerCase() !== segC.toLowerCase() && !segR.includes("~")) {
        return false;
      }
      if (await isSym(cursor)) return false;
    }
    return true;
  }

  return false;
}

/**
 * Compares two paths accounting for platform case-insensitivity and OS-level canonical aliases
 * (e.g., macOS `/tmp` vs `/private/tmp`, Windows drive case & 8.3 short paths, or identical realpaths).
 */
export function canonicalPathsEqualSync(
  a: string,
  b: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  if (pathsEqual(a, b, platform)) return true;
  if (platform !== process.platform) {
    if (platform === "darwin") {
      const ops = pathOps(platform);
      const ra = ops.resolve(a);
      const rb = ops.resolve(b);
      if (MAC_SYSTEM_SYMLINK_RE.test(ra) && pathsEqual(`/private${ra}`, rb, "darwin")) return true;
      if (MAC_SYSTEM_SYMLINK_RE.test(rb) && pathsEqual(ra, `/private${rb}`, "darwin")) return true;
    }
    return false;
  }
  try {
    const resolveReal = (p: string): string => {
      const abs = nodePath.resolve(p);
      try {
        return (realpathSync.native ?? realpathSync)(abs);
      } catch {
        return realpathSync(abs);
      }
    };
    return pathsEqual(resolveReal(a), resolveReal(b), platform);
  } catch {
    return false;
  }
}

export interface WinRenameRetryOptions {
  maxAttempts?: number;
  baseDelayMs?: number;
  platform?: NodeJS.Platform;
  renameImpl?: (src: string, dest: string) => Promise<void>;
}

export interface WinRenameSyncRetryOptions {
  maxAttempts?: number;
  baseDelayMs?: number;
  platform?: NodeJS.Platform;
  renameSyncImpl?: (src: string, dest: string) => void;
}

function sleepSync(ms: number): void {
  if (ms <= 0) return;
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // bounded fallback
    }
  }
}

/**
 * Atomic async rename with bounded backoff retries on Windows transient file-lock errors
 * (`EPERM` / `EBUSY` / `EACCES`, e.g., Explorer preview, Defender AV, OneDrive sync).
 */
export async function renameWithWinRetry(
  src: string,
  dest: string,
  options?: WinRenameRetryOptions
): Promise<void> {
  const platform = options?.platform ?? process.platform;
  const doRename = options?.renameImpl ?? rename;
  if (platform !== "win32") {
    await doRename(src, dest);
    return;
  }
  const maxAttempts = Math.max(1, Math.min(12, Math.floor(options?.maxAttempts ?? 6)));
  const baseDelayMs = Math.max(1, Math.min(500, Math.floor(options?.baseDelayMs ?? 25)));
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await doRename(src, dest);
      return;
    } catch (err) {
      lastError = err;
      const code = (err as NodeJS.ErrnoException | null)?.code ?? "";
      if (!WIN_TRANSIENT_RENAME_CODES.has(code) || attempt === maxAttempts) {
        throw err;
      }
      await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, baseDelayMs * attempt));
    }
  }
  throw lastError;
}

/**
 * Atomic synchronous rename with bounded backoff retries on Windows transient file-lock errors
 * (`EPERM` / `EBUSY` / `EACCES`).
 */
export function renameSyncWithWinRetry(src: string, dest: string, options?: WinRenameSyncRetryOptions): void {
  const platform = options?.platform ?? process.platform;
  const doRename = options?.renameSyncImpl ?? renameSync;
  if (platform !== "win32") {
    doRename(src, dest);
    return;
  }
  const maxAttempts = Math.max(1, Math.min(12, Math.floor(options?.maxAttempts ?? 6)));
  const baseDelayMs = Math.max(1, Math.min(500, Math.floor(options?.baseDelayMs ?? 20)));
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      doRename(src, dest);
      return;
    } catch (err) {
      lastError = err;
      const code = (err as NodeJS.ErrnoException | null)?.code ?? "";
      if (!WIN_TRANSIENT_RENAME_CODES.has(code) || attempt === maxAttempts) {
        throw err;
      }
      sleepSync(baseDelayMs * attempt);
    }
  }
  throw lastError;
}
