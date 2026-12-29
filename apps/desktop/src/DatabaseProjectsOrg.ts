import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { ConversationGroup, ConversationOrganization, ProjectRecord } from "@veloom/shared/Types.js";
import { normalizeProjectPathForCompare, runTransaction } from "./DatabaseSchema.js";

function mapProjectRow(r: Record<string, string>): ProjectRecord {
  return {
    id: r.id,
    name: r.name,
    path: r.path,
    createdAt: r.created_at,
    lastOpenedAt: r.last_opened_at,
  };
}

export function listProjectsRows(
  db: DatabaseSync,
  options: { includeHidden?: boolean } = {}
): ProjectRecord[] {
  const filter = options.includeHidden ? "" : "WHERE hidden = 0";
  const rows = db
    .prepare(`SELECT id, name, path, created_at, last_opened_at FROM projects
      ${filter} ORDER BY last_opened_at DESC`)
    .all() as Array<Record<string, string>>;
  return rows.map((r) => mapProjectRow(r));
}

export function upsertProjectRow(db: DatabaseSync, name: string, folderPath: string): ProjectRecord {
  const now = new Date().toISOString();
  const targetKey = normalizeProjectPathForCompare(folderPath);
  return runTransaction(db, () => {
    const existing = db
      .prepare("SELECT id, name, path, created_at, last_opened_at FROM projects")
      .all() as Array<Record<string, string>>;
    const matched = existing.find((row) => normalizeProjectPathForCompare(row.path) === targetKey);
    if (matched) {
      db.prepare("UPDATE projects SET last_opened_at = ?, hidden = 0 WHERE id = ?").run(now, matched.id);
      return mapProjectRow({ ...matched, last_opened_at: now });
    }
    const r = db
      .prepare(`
        INSERT INTO projects (id, name, path, created_at, last_opened_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(path) DO UPDATE SET last_opened_at = excluded.last_opened_at, hidden = 0
        RETURNING id, name, path, created_at, last_opened_at
      `)
      .get(randomUUID(), name, folderPath, now, now) as Record<string, string>;
    return mapProjectRow(r);
  });
}

export function getProjectRow(
  db: DatabaseSync,
  projectId: string,
  options: { includeHidden?: boolean } = {}
): ProjectRecord | null {
  const filter = options.includeHidden ? "" : " AND hidden = 0";
  const r = db
    .prepare(`SELECT id, name, path, created_at, last_opened_at FROM projects WHERE id = ?${filter}`)
    .get(projectId) as Record<string, string> | undefined;
  return r ? mapProjectRow(r) : null;
}

export function hideProjectRow(db: DatabaseSync, projectId: string): void {
  db.prepare("UPDATE projects SET hidden = 1 WHERE id = ?").run(projectId);
}

export function getOrganizationRow(db: DatabaseSync, projectId: string): ConversationOrganization {
  const pref = db
    .prepare("SELECT grouped, sort_mode, archive_filter FROM project_org_prefs WHERE project_id = ?")
    .get(projectId) as { grouped: number; sort_mode: string; archive_filter: string } | undefined;
  const groupRows = db
    .prepare(
      "SELECT id, project_id, name, sort_order FROM conversation_groups WHERE project_id = ? ORDER BY sort_order ASC, created_at ASC"
    )
    .all(projectId) as Array<Record<string, unknown>>;
  const groups: ConversationGroup[] = groupRows.map((g) => ({
    id: String(g.id),
    projectId: String(g.project_id),
    name: String(g.name),
    sortOrder: Number(g.sort_order ?? 0),
  }));
  return {
    grouped: pref ? Boolean(pref.grouped) : true,
    order: pref?.sort_mode === "manual" ? "manual" : "updated",
    archive:
      pref?.archive_filter === "show" || pref?.archive_filter === "only" ? pref.archive_filter : "hide",
    groups,
  };
}

export function updateOrganizationRow(
  db: DatabaseSync,
  projectId: string,
  patch: Partial<Pick<ConversationOrganization, "grouped" | "order" | "archive">>
): ConversationOrganization {
  const cur = getOrganizationRow(db, projectId);
  const grouped = patch.grouped ?? cur.grouped;
  const order = patch.order ?? cur.order;
  const archive = patch.archive ?? cur.archive;
  db.prepare(
    `INSERT INTO project_org_prefs (project_id, grouped, sort_mode, archive_filter)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(project_id) DO UPDATE SET
           grouped = excluded.grouped,
           sort_mode = excluded.sort_mode,
           archive_filter = excluded.archive_filter`
  ).run(projectId, grouped ? 1 : 0, order, archive);
  return getOrganizationRow(db, projectId);
}

export function createGroupRow(db: DatabaseSync, projectId: string, name: string): ConversationOrganization {
  const trimmed = name.trim();
  if (!trimmed) throw new Error("分组名称不能为空");
  const id = randomUUID();
  const now = new Date().toISOString();
  const maxRow = db
    .prepare(
      "SELECT COALESCE(MAX(sort_order), -1) AS max_order FROM conversation_groups WHERE project_id = ?"
    )
    .get(projectId) as { max_order: number };
  db.prepare(
    "INSERT INTO conversation_groups (id, project_id, name, sort_order, created_at) VALUES (?, ?, ?, ?, ?)"
  ).run(id, projectId, trimmed, Number(maxRow?.max_order ?? -1) + 1, now);
  return getOrganizationRow(db, projectId);
}

export function renameGroupRow(
  db: DatabaseSync,
  projectId: string,
  groupId: string,
  name: string
): ConversationOrganization {
  const trimmed = name.trim();
  if (!trimmed) throw new Error("分组名称不能为空");
  db.prepare("UPDATE conversation_groups SET name = ? WHERE id = ? AND project_id = ?").run(
    trimmed,
    groupId,
    projectId
  );
  return getOrganizationRow(db, projectId);
}

export function removeGroupRow(
  db: DatabaseSync,
  projectId: string,
  groupId: string
): ConversationOrganization {
  return runTransaction(db, () => {
    db.prepare("UPDATE sessions SET group_id = NULL WHERE project_id = ? AND group_id = ?").run(
      projectId,
      groupId
    );
    db.prepare("DELETE FROM conversation_groups WHERE id = ? AND project_id = ?").run(groupId, projectId);
    return getOrganizationRow(db, projectId);
  });
}
