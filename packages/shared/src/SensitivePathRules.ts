import { realpathSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { stripWinExtendedPrefix } from "./WinFsHelpers.js";

export const DEFAULT_SENSITIVE_PATTERNS =
  ".env .env.* *.pem *.key id_rsa id_ed25519 id_ecdsa credentials.json .netrc .npmrc .pypirc .pgpass .git-credentials".split(
    " "
  );

/**
 * Linear-time glob matcher supporting `*` and `?` without regex ReDoS risk.
 */
export function matchGlobPattern(input: string, pattern: string, caseInsensitive = false): boolean {
  const s = caseInsensitive ? input.toLowerCase() : input;
  const p = caseInsensitive ? pattern.toLowerCase() : pattern;
  let si = 0;
  let pi = 0;
  let starIdx = -1;
  let matchIdx = 0;

  while (si < s.length) {
    if (pi < p.length && (p[pi] === "?" || p[pi] === s[si])) {
      si += 1;
      pi += 1;
    } else if (pi < p.length && p[pi] === "*") {
      starIdx = pi;
      matchIdx = si;
      pi += 1;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx += 1;
      si = matchIdx;
    } else {
      return false;
    }
  }

  while (pi < p.length && p[pi] === "*") pi += 1;
  return pi === p.length;
}

export function isContainedPath(target: string, root: string): boolean {
  const caseInsensitive = process.platform === "darwin" || process.platform === "win32";
  const cleanTarget = stripWinExtendedPrefix(target);
  const cleanRoot = stripWinExtendedPrefix(root);
  const normTarget = caseInsensitive ? cleanTarget.toLowerCase() : cleanTarget;
  const normRoot = caseInsensitive ? cleanRoot.toLowerCase() : cleanRoot;
  const rel = relative(normRoot, normTarget);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}

export function canonicalizeHostPath(rawPath: string): string {
  const resolved = stripWinExtendedPrefix(resolve(stripWinExtendedPrefix(rawPath)));
  try {
    return stripWinExtendedPrefix((realpathSync.native ?? realpathSync)(resolved));
  } catch {
    const tail: string[] = [];
    let current = resolved;
    while (true) {
      const parent = resolve(current, "..");
      if (parent === current) return resolved;
      tail.unshift(basename(current));
      current = parent;
      try {
        const realAncestor = stripWinExtendedPrefix((realpathSync.native ?? realpathSync)(current));
        return join(realAncestor, ...tail);
      } catch {
        // continue walking upward
      }
    }
  }
}

async function canonicalizeHostPathAsync(rawPath: string): Promise<string> {
  const resolved = stripWinExtendedPrefix(resolve(stripWinExtendedPrefix(rawPath)));
  try {
    return stripWinExtendedPrefix(await realpath(resolved));
  } catch {
    const tail: string[] = [];
    let current = resolved;
    while (true) {
      const parent = resolve(current, "..");
      if (parent === current) return resolved;
      tail.unshift(basename(current));
      current = parent;
      try {
        const realAncestor = stripWinExtendedPrefix(await realpath(current));
        return join(realAncestor, ...tail);
      } catch {
        // continue walking upward
      }
    }
  }
}

export function isProtectedSensitiveFile(
  filePath: string,
  patterns: string[] | undefined
): { protected: boolean; matchedRule?: string } {
  const list = patterns ?? [];
  if (list.length === 0 || !filePath.trim()) return { protected: false };
  const normalized = filePath.replaceAll("\\", "/");
  const base = basename(normalized);
  const segments = normalized.split("/").filter(Boolean);

  for (const raw of list) {
    const rule = raw.trim();
    if (!rule) continue;
    // Only the template filename is exempt from the default wildcard. Still check
    // every parent directory, the canonical target and explicit protection rules.
    if (
      rule === ".env.*" &&
      base.toLowerCase() === ".env.example" &&
      !segments.slice(0, -1).some((seg) => matchGlobPattern(seg, rule, true))
    )
      continue;
    if (
      matchGlobPattern(base, rule, true) ||
      matchGlobPattern(normalized, rule, true) ||
      segments.some((seg) => matchGlobPattern(seg, rule, true))
    ) {
      return { protected: true, matchedRule: rule };
    }
  }
  return { protected: false };
}

export async function resolveTrustedExternalPath(
  targetPath: string,
  trustedDirs: string[] | undefined,
  baseDir?: string
): Promise<string | null> {
  const dirs = (trustedDirs ?? []).map((d) => d.trim()).filter(Boolean);
  if (dirs.length === 0 || !targetPath.trim()) return null;

  const candidate = baseDir && !isAbsolute(targetPath) ? resolve(baseDir, targetPath) : resolve(targetPath);
  const resolvedTarget = await canonicalizeHostPathAsync(candidate);
  for (const dir of dirs) {
    const resolvedDir = await canonicalizeHostPathAsync(resolve(dir));
    if (isContainedPath(resolvedTarget, resolvedDir)) {
      return resolvedTarget;
    }
  }
  return null;
}

export async function isPathInsideTrustedExternalDirs(
  targetPath: string,
  trustedDirs: string[] | undefined,
  baseDir?: string
): Promise<boolean> {
  return (await resolveTrustedExternalPath(targetPath, trustedDirs, baseDir)) !== null;
}

export function isBlockedSensitiveHostPath(params: {
  realTargetPath: string;
  dataDir?: string | null;
  allowedDataSubdirs?: string[];
  protectedFilePatterns?: string[];
}): { blocked: boolean; reason?: string } {
  const target = canonicalizeHostPath(params.realTargetPath);
  const home = homedir();
  const sensitiveDirs = [
    join(home, ".ssh"),
    join(home, ".aws"),
    join(home, ".gnupg"),
    join(home, ".kube"),
    join(home, ".config", "gh"),
    join(home, "Library", "Keychains"),
    join(home, ".local", "share", "keyrings"),
    join(home, ".local", "share", "kwalletd"),
    join(home, ".password-store"),
  ];
  const winAppData =
    process.env.APPDATA?.trim() || (process.platform === "win32" ? join(home, "AppData", "Roaming") : "");
  const winLocalAppData =
    process.env.LOCALAPPDATA?.trim() || (process.platform === "win32" ? join(home, "AppData", "Local") : "");
  if (winAppData) {
    sensitiveDirs.push(
      join(winAppData, "Microsoft", "Credentials"),
      join(winAppData, "Microsoft", "Protect"),
      join(winAppData, "GitHub CLI"),
      join(winAppData, "gnupg")
    );
  }
  if (winLocalAppData) {
    sensitiveDirs.push(join(winLocalAppData, "Microsoft", "Credentials"));
  }
  for (const dir of sensitiveDirs) {
    if (isContainedPath(target, canonicalizeHostPath(dir))) {
      return { blocked: true, reason: `受保护凭据目录（${basename(dir)}）` };
    }
  }
  if (params.dataDir) {
    const resolvedData = canonicalizeHostPath(params.dataDir);
    const allowedSub = (params.allowedDataSubdirs ?? []).some((sub) =>
      isContainedPath(target, canonicalizeHostPath(sub))
    );
    if (isContainedPath(target, resolvedData) && !allowedSub) {
      return { blocked: true, reason: "Veloom 内部数据目录" };
    }
  }
  const mergedPatterns = Array.from(
    new Set([...DEFAULT_SENSITIVE_PATTERNS, ...(params.protectedFilePatterns ?? [])])
  );
  const prot = isProtectedSensitiveFile(target, mergedPatterns);
  if (prot.protected) {
    return { blocked: true, reason: `受保护敏感文件规则（${prot.matchedRule}）` };
  }
  return { blocked: false };
}
