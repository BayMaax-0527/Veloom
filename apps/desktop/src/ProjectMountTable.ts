import { existsSync, realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import {
  isBlockedSensitiveHostPath,
  isContainedPath,
  isProtectedSensitiveFile,
} from "@veloom/shared/SecurityRules.js";

export interface MountValidationResult {
  ok: boolean;
  realPath?: string;
  error?: string;
}

export function validateMountDir(
  dirPath: string,
  protectedFilePatterns?: string[],
  dataDir?: string | null
): MountValidationResult {
  const trimmed = (dirPath ?? "").trim();
  if (!trimmed || !isAbsolute(trimmed)) {
    return { ok: false, error: "Mount directory must be an absolute path." };
  }
  const abs = resolve(trimmed);
  if (!existsSync(abs)) {
    return { ok: false, error: "Mount directory does not exist." };
  }
  let realPath: string;
  try {
    realPath = realpathSync(abs);
  } catch {
    return { ok: false, error: "Cannot resolve mount directory path." };
  }
  const blocked = isBlockedSensitiveHostPath({
    realTargetPath: realPath,
    dataDir,
    protectedFilePatterns,
  });
  if (blocked.blocked) {
    return { ok: false, error: `Refusing to mount sensitive directory (${blocked.reason}).` };
  }
  const prot = isProtectedSensitiveFile(realPath, protectedFilePatterns);
  if (prot.protected) {
    return { ok: false, error: `Refusing to mount protected directory (${prot.matchedRule}).` };
  }
  return { ok: true, realPath };
}

export function normalizeMountTable(
  raw: Record<string, string[]> | null | undefined,
  protectedFilePatterns?: string[],
  dataDir?: string | null
): Record<string, string[]> {
  if (!raw || typeof raw !== "object") return {};
  const out: Record<string, string[]> = {};
  for (const [projectId, dirs] of Object.entries(raw)) {
    if (!projectId.trim() || !Array.isArray(dirs)) continue;
    const validDirs = new Set<string>();
    for (const d of dirs.slice(0, 32)) {
      if (typeof d !== "string") continue;
      const res = validateMountDir(d, protectedFilePatterns, dataDir);
      if (res.ok && res.realPath) validDirs.add(res.realPath);
    }
    if (validDirs.size > 0) out[projectId.trim()] = Array.from(validDirs);
  }
  return out;
}

export function resolveReadOnlyMountedPath(
  mountDirs: readonly string[] | null | undefined,
  rawPath: string,
  protectedFilePatterns?: string[],
  dataDir?: string | null
): string | null {
  if (!mountDirs?.length || !rawPath?.trim() || !isAbsolute(rawPath.trim())) return null;
  const candidate = resolve(rawPath.trim());
  let realCandidate: string;
  try {
    realCandidate = realpathSync(candidate);
  } catch {
    return null;
  }
  const blocked = isBlockedSensitiveHostPath({
    realTargetPath: realCandidate,
    dataDir,
    protectedFilePatterns,
  });
  if (blocked.blocked) return null;
  if (isProtectedSensitiveFile(realCandidate, protectedFilePatterns).protected) return null;

  for (const dir of mountDirs) {
    if (!dir) continue;
    const resolvedMount = resolve(dir);
    let realMount = resolvedMount;
    try {
      realMount = realpathSync(resolvedMount);
    } catch {
      continue;
    }
    if (isContainedPath(realCandidate, realMount)) {
      return realCandidate;
    }
  }
  return null;
}
