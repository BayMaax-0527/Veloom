import { constants, existsSync, lstatSync, mkdirSync, readlinkSync, realpathSync } from "node:fs";
import { copyFile, lstat, mkdir, readdir } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ProjectRecord } from "@veloom/shared/Types.js";
import type { VeloomDatabase } from "./Database.js";
import { normalizeProjectPathForCompare, runTransaction } from "./DatabaseSchema.js";

export interface DevUserDataIsolationInput {
  isPackaged: boolean;
  appDataDir: string;
  argv: readonly string[];
  env: NodeJS.ProcessEnv;
}

export const DEV_USER_DATA_DIR_NAME = "veloom-dev";

/**
 * Isolates unpackaged `npm start` runs into `<appData>/veloom-dev` so uninstalling
 * a packaged `.app` / installer build never wipes development state, and test builds
 * never pollute a user's production `veloom` data directory.
 *
 * Explicit `--user-data-dir`, `VELOOM_USER_DATA_DIR`, or `VELOOM_USE_SHARED_USER_DATA=1`
 * always takes precedence (preserving E2E, visual baseline, and opt-in shared runs).
 */
export function resolveDevIsolatedUserDataDir(input: DevUserDataIsolationInput): string | null {
  if (input.isPackaged) return null;
  if (input.env.VELOOM_USE_SHARED_USER_DATA === "1") return null;
  const envOverride = input.env.VELOOM_USER_DATA_DIR?.trim();
  if (envOverride && isAbsolute(envOverride)) {
    return resolve(envOverride);
  }
  const hasExplicitArg = input.argv.some(
    (arg) => arg === "--user-data-dir" || arg.startsWith("--user-data-dir=")
  );
  if (hasExplicitArg) return null;
  if (!input.appDataDir?.trim()) return null;
  return join(input.appDataDir, DEV_USER_DATA_DIR_NAME);
}

export function applyDevUserDataIsolation(
  electronApp: {
    isPackaged: boolean;
    getPath: (name: "appData" | "userData") => string;
    setPath: (name: "userData" | "sessionData", value: string) => void;
  },
  argv: readonly string[] = process.argv,
  env: NodeJS.ProcessEnv = process.env
): string | null {
  const target = resolveDevIsolatedUserDataDir({
    isPackaged: electronApp.isPackaged,
    appDataDir: electronApp.getPath("appData"),
    argv,
    env,
  });
  if (!target) return null;
  mkdirSync(target, { recursive: true });
  electronApp.setPath("userData", target);
  electronApp.setPath("sessionData", target);
  return target;
}

function isRelativeChildPath(rel: string): boolean {
  return (
    rel !== "" &&
    rel !== ".." &&
    !rel.startsWith(`..${sep}`) &&
    !rel.startsWith("../") &&
    !rel.startsWith("..\\") &&
    !isAbsolute(rel)
  );
}

function stripWinExtendedPrefix(p: string): string {
  if (process.platform !== "win32") return p;
  if (/^\\\\\?\\UNC\\/i.test(p)) return `\\\\${p.slice(8)}`;
  if (/^\\\\\?\\[A-Za-z]:[\\/]/.test(p)) return p.slice(4);
  return p;
}

function canonicalForCompare(pathStr: string): string {
  const resolved = resolve(stripWinExtendedPrefix(pathStr));
  const resolveDeepestExisting = (candidate: string, depth = 0): string => {
    try {
      return stripWinExtendedPrefix(realpathSync.native(candidate));
    } catch {
      if (depth < 16) {
        try {
          const st = lstatSync(candidate);
          if (st.isSymbolicLink()) {
            const linkTarget = readlinkSync(candidate);
            const nextTarget = isAbsolute(linkTarget) ? linkTarget : resolve(dirname(candidate), linkTarget);
            return resolveDeepestExisting(nextTarget, depth + 1);
          }
        } catch {
          // path truly does not exist yet; walk up to deepest existing ancestor
        }
      }
      const parent = dirname(candidate);
      if (parent === candidate) return candidate;
      const tail = candidate.slice(parent.length).replace(/^[\\/]+/, "");
      return tail ? join(resolveDeepestExisting(parent, depth), tail) : resolveDeepestExisting(parent, depth);
    }
  };
  const real = resolveDeepestExisting(resolved);
  const normalized = real.normalize("NFC");
  return process.platform === "win32" || process.platform === "darwin"
    ? normalized.toLowerCase()
    : normalized;
}

/**
 * Returns true if `targetPath` is equal to or inside Veloom's `userData` directory
 * (`dirname(dataDir)`) or `dataDir` itself. User project folders must live outside
 * application internal data directories so uninstalling the app never deletes user files.
 */
export function isInsideAppDataDir(dataDir: string, targetPath: string): boolean {
  if (!dataDir?.trim() || !targetPath?.trim()) return false;
  const userDataDir = dirname(resolve(dataDir));
  const canonOuter = canonicalForCompare(userDataDir);
  const canonTarget = canonicalForCompare(targetPath);
  if (canonTarget === canonOuter) return true;
  const rel = relative(canonOuter, canonTarget);
  return isRelativeChildPath(rel);
}

/**
 * Rebinds an existing project's on-disk folder path without losing its ID, sessions,
 * messages, groups, surfaces, scheduled tasks, or artifact lineage.
 */
export function rebindProjectPath(
  db: VeloomDatabase,
  projectId: string,
  newFolderPath: string
): ProjectRecord {
  const trimmedPath = newFolderPath.trim();
  if (!trimmedPath || !isAbsolute(trimmedPath)) {
    throw new Error("新的项目目录路径无效");
  }
  const raw = db.getRawDatabase();
  const targetKey = normalizeProjectPathForCompare(trimmedPath);
  const now = new Date().toISOString();

  return runTransaction(raw, () => {
    const current = raw
      .prepare("SELECT id, name, path, created_at, last_opened_at FROM projects WHERE id = ?")
      .get(projectId) as Record<string, string> | undefined;
    if (!current) {
      throw new Error("未找到要重新关联的项目");
    }
    const allProjects = raw.prepare("SELECT id, path FROM projects WHERE id != ?").all(projectId) as Array<{
      id: string;
      path: string;
    }>;
    const conflict = allProjects.find((row) => normalizeProjectPathForCompare(row.path) === targetKey);
    if (conflict) {
      throw new Error("所选文件夹已绑定到另一个项目，请选择其他目录");
    }
    raw
      .prepare("UPDATE projects SET path = ?, last_opened_at = ?, hidden = 0 WHERE id = ?")
      .run(trimmedPath, now, projectId);
    const updated = db.getProject(projectId);
    if (!updated) throw new Error("重新关联项目目录失败");
    return updated;
  });
}

/**
 * Copies user files out of a legacy `personal-workspace` folder under `userData`
 * into an external user-owned directory without overwriting existing destination files.
 */
export async function copyLegacyWorkspaceFiles(
  sourceDir: string,
  destDir: string
): Promise<{ copiedFiles: number; skippedConflicts: number }> {
  if (!existsSync(sourceDir)) return { copiedFiles: 0, skippedConflicts: 0 };
  const canonSrc = canonicalForCompare(sourceDir);
  const canonDst = canonicalForCompare(destDir);
  if (canonSrc === canonDst) return { copiedFiles: 0, skippedConflicts: 0 };
  const relCheck = relative(canonSrc, canonDst);
  if (isRelativeChildPath(relCheck)) {
    throw new Error("目标目录不能位于原目录内部");
  }

  let copiedFiles = 0;
  let skippedConflicts = 0;

  async function walk(src: string, dst: string): Promise<void> {
    try {
      const dstStat = await lstat(dst);
      if (dstStat.isSymbolicLink() || !dstStat.isDirectory()) {
        skippedConflicts++;
        return;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
      await mkdir(dst, { recursive: true });
    }
    const entries = await readdir(src, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const srcPath = join(src, entry.name);
      const dstPath = join(dst, entry.name);
      if (entry.isDirectory()) {
        await walk(srcPath, dstPath);
      } else if (entry.isFile()) {
        try {
          await copyFile(srcPath, dstPath, constants.COPYFILE_EXCL);
          copiedFiles++;
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code === "EEXIST") {
            skippedConflicts++;
          } else {
            throw err;
          }
        }
      }
    }
  }

  await walk(sourceDir, destDir);
  return { copiedFiles, skippedConflicts };
}

export function resolveDefaultPersonalProject(
  db: Pick<VeloomDatabase, "listProjects">
): ProjectRecord | null {
  return db.listProjects()[0] ?? null;
}

export function annotateProjectPathStatus(dataDir: string, project: ProjectRecord): ProjectRecord {
  const pathMissing = !existsSync(project.path);
  const inAppData = isInsideAppDataDir(dataDir, project.path);
  if (!pathMissing && !inAppData) return project;
  return {
    ...project,
    ...(pathMissing ? { pathMissing: true } : {}),
    ...(inAppData ? { inAppData: true } : {}),
  };
}
