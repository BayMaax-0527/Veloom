import { existsSync, lstatSync, realpathSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AttachableWorkspaceFile } from "@veloom/shared/LoomDelivery.js";
import type { ProjectRecord } from "@veloom/shared/Types.js";
import { projectBinding } from "./CoreSources.js";
import type { MainRuntime } from "./MainRuntime.js";

interface WorkspaceOriginalRow {
  original_id: string;
  source_id: string;
  domain: string;
  locator: string;
  version_stamp: string;
  occurred_at: number;
}

function isInsideRoot(realRoot: string, realTarget: string): boolean {
  const rel = relative(realRoot, realTarget);
  return Boolean(rel) && !rel.startsWith("..") && !isAbsolute(rel);
}

function safeAttachableStat(projectRoot: string, locator: string): number | null {
  if (!locator || locator.includes("\0") || isAbsolute(locator)) return null;
  let realRoot: string;
  try {
    realRoot = realpathSync(projectRoot);
  } catch {
    return null;
  }
  const fullPath = resolve(projectRoot, locator);
  if (!isInsideRoot(resolve(projectRoot), fullPath)) return null;
  try {
    const lst = lstatSync(fullPath);
    if (!lst.isFile() || lst.isSymbolicLink()) return null;
    const realTarget = realpathSync(fullPath);
    if (!isInsideRoot(realRoot, realTarget)) return null;
    return lst.size;
  } catch {
    return null;
  }
}

export async function listAttachableWorkspaceFilesFromDb(params: {
  db: DatabaseSync;
  projects: readonly ProjectRecord[];
  selectedProjectIds: readonly string[];
  officeProjectIds?: readonly string[];
  excludedRoot: string;
  domain?: "work" | "personal";
  limit?: number;
}): Promise<AttachableWorkspaceFile[]> {
  const {
    db,
    projects,
    selectedProjectIds,
    officeProjectIds = [],
    excludedRoot,
    domain,
    limit = 120,
  } = params;
  const selectedSet = new Set(selectedProjectIds);
  const officeSet = new Set(officeProjectIds);
  const sourceToProject = new Map<string, ProjectRecord>();

  for (const project of projects) {
    if (!selectedSet.has(project.id)) continue;
    const domains: Array<"work" | "personal"> = domain ? [domain] : ["work", "personal"];
    for (const d of domains) {
      for (const includeOffice of officeSet.has(project.id) ? [true, false] : [false]) {
        try {
          const binding = await projectBinding(project, d, excludedRoot, includeOffice);
          sourceToProject.set(binding.source, project);
        } catch {
          /* Skip unavailable or disallowed project roots. */
        }
      }
    }
  }
  if (sourceToProject.size === 0) return [];

  const rows = (domain
    ? db
        .prepare(
          "SELECT o.original_id, o.source_id, o.domain, o.locator, o.version_stamp, o.occurred_at FROM originals o JOIN sources_cursor s USING(source_id) WHERE o.active=1 AND o.domain=? AND o.domain=s.domain AND s.category='workspace' AND s.collection_state='active' AND s.access_tier='full' ORDER BY o.occurred_at DESC, o.rowid DESC LIMIT ?"
        )
        .all(domain, limit)
    : db
        .prepare(
          "SELECT o.original_id, o.source_id, o.domain, o.locator, o.version_stamp, o.occurred_at FROM originals o JOIN sources_cursor s USING(source_id) WHERE o.active=1 AND o.domain=s.domain AND s.category='workspace' AND s.collection_state='active' AND s.access_tier='full' ORDER BY o.occurred_at DESC, o.rowid DESC LIMIT ?"
        )
        .all(limit)) as unknown as WorkspaceOriginalRow[];

  const result: AttachableWorkspaceFile[] = [];
  for (const row of rows) {
    const project = sourceToProject.get(row.source_id);
    if (!project) continue;
    const bytes = safeAttachableStat(project.path, row.locator);
    if (bytes === null) continue;
    result.push({
      originalId: row.original_id,
      name: basename(row.locator),
      locator: row.locator,
      bytes,
      version: row.version_stamp,
      projectName: project.name,
      domain: row.domain === "personal" ? "personal" : "work",
    });
  }
  return result;
}

/** Main-process host listing of active authorized workspace files eligible for email attachments. */
export async function listAttachableWorkspaceFiles(
  rt: MainRuntime,
  domain?: "work" | "personal"
): Promise<AttachableWorkspaceFile[]> {
  const dbPath = join(rt.dataDir, "loom-core", "loom-lite.sqlite");
  if (!existsSync(dbPath)) return [];
  const overview = await rt.loomCore.overview().catch(() => null);
  const selection = overview?.options?.selection;
  if (!selection) return [];
  const projects = rt.db.listProjects();
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return await listAttachableWorkspaceFilesFromDb({
      db,
      projects,
      selectedProjectIds: selection.projectIds ?? [],
      officeProjectIds: selection.officeProjectIds ?? [],
      excludedRoot: rt.dataDir,
      domain,
    });
  } finally {
    db.close();
  }
}
