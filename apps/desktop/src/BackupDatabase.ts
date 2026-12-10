import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { computeBodyHash } from "../../../packages/context-loom/src/MarkdownSections.js";
import { initializeLoomSchema, LOOM_SCHEMA_VERSION, sanitizeProjectDirName } from "../../../packages/context-loom/src/Schema.js";
import { BackupFileTransaction, existingFile, safeSegment, validateDatabaseLocation } from "./BackupFiles.js";
import { migrateDatabase } from "./DatabaseSchema.js";

let cachedLoomTables: string[] | undefined;

// Use the application's schema as the allowlist, never table or column names supplied by the archive.
// SQLite's table_list distinguishes FTS virtual tables from their internal shadow tables.
function currentLoomTables(): string[] {
  if (cachedLoomTables) return cachedLoomTables;
  const schema = new DatabaseSync(":memory:");
  try {
    initializeLoomSchema(schema, "backup-schema");
    const rows = schema.prepare(`SELECT name FROM pragma_table_list
      WHERE schema = 'main' AND name GLOB 'loom_*' AND type IN ('table','virtual')`).all() as Array<{ name: string }>;
    const remaining = new Map(rows.map(({ name }) => [
      name, schema.prepare(`PRAGMA foreign_key_list(${name})`).all().map((row) => String(row.table)),
    ]));
    const ordered: string[] = [];
    while (remaining.size) {
      const parentsReady = [...remaining].filter(([, parents]) => parents.every((name) => !remaining.has(name)));
      if (!parentsReady.length) throw new Error("脉络数据库表之间存在循环依赖");
      for (const [name] of parentsReady) {
        ordered.push(name);
        remaining.delete(name);
      }
    }
    cachedLoomTables = ordered;
    return ordered;
  } finally {
    schema.close();
  }
}

const workspaceTables = ["projects", "scheduled_tasks"];

type Value = string | number | null | { base64: string } | { int64: string };
type Row = Record<string, Value>;
type Tables = Record<string, Row[]>;

interface Snapshot {
  projectId?: string;
  tables: Tables;
}

type ArchiveFiles = Map<string, Buffer>;

function readTables(db: DatabaseSync, names: string[], projectId?: string): Tables {
  const present = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all().map((row) => row.name));
  return Object.fromEntries(names.filter((name) => present.has(name)).map((table) => {
    const rows = projectId === undefined
      ? db.prepare(`SELECT * FROM ${table}`).all()
      : db.prepare(`SELECT * FROM ${table} WHERE project_id = ?`).all(projectId);
    return [table, rows.map((row) => Object.fromEntries(Object.entries(row).map(([key, value]) => [
      key, value instanceof Uint8Array ? { base64: Buffer.from(value).toString("base64") }
        : typeof value === "bigint" ? { int64: value.toString() } : value,
    ])))];
  }));
}

export function exportDatabase(root: string, directory?: string): Snapshot | undefined {
  const rel = directory ? `looms/${directory}/loom.sqlite` : "veloom.sqlite";
  const path = validateDatabaseLocation(root, rel);
  if (!existingFile(path)) return undefined;
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 3000;");
    db.exec("BEGIN");
    if (directory) {
      const meta = db.prepare("SELECT project_id FROM loom_meta").all();
      const id = meta[0]?.project_id;
      if (meta.length !== 1 || typeof id !== "string" || sanitizeProjectDirName(id) !== directory) {
        throw new Error(`脉络目录与项目标识不匹配：${directory}`);
      }
      return { projectId: id, tables: readTables(db, currentLoomTables(), id) };
    }
    return { tables: readTables(db, workspaceTables) };
  } finally {
    db.close();
  }
}

export function checkLoomDocuments(directory: string, snapshot: Snapshot, files: ArchiveFiles): void {
  if (typeof snapshot.projectId !== "string" || sanitizeProjectDirName(snapshot.projectId) !== directory) {
    throw new Error("备份的脉络与项目不匹配");
  }
  for (const row of snapshot.tables.loom_doc_index) {
    if (typeof row.slug !== "string" || !safeSegment(row.slug + ".md")) throw new Error("脉络文档标识无效");
    const file = files.get(`looms/${directory}/docs/${row.slug}.md`);
    if (!file || (computeBodyHash(file.toString("utf8")) !== row.body_hash && createHash("sha256").update(file).digest("hex") !== row.body_hash)) {
      throw new Error(`脉络文档与索引版本不一致：${row.slug}`);
    }
  }
}

function decode(value: Value): SQLInputValue {
  if (value === null || typeof value === "string" || typeof value === "number") return value;
  if (value && typeof value === "object") {
    if ("base64" in value && typeof value.base64 === "string") return Buffer.from(value.base64, "base64");
    if ("int64" in value && typeof value.int64 === "string") return BigInt(value.int64);
  }
  throw new Error("数据库备份字段类型无效");
}

function applyTables(db: DatabaseSync, names: string[], snapshot: Snapshot, dataRoot?: string): void {
  const { projectId, tables } = snapshot;
  if (Object.keys(tables).some((name) => !names.includes(name))) throw new Error("备份包含本版本不支持的数据表");
  const defaultPersonalWorkspacePath = dataRoot ? resolve(join(dataRoot, "personal-workspace")) : null;
  for (const table of names) {
    // A space last opened by an older version may predate newer retry and revision journals.
    if (projectId !== undefined && !Object.hasOwn(tables, table)) continue;
    if (!Array.isArray(tables[table])) throw new Error(`备份缺少数据表 ${table}`);
    if (tables[table].length === 0) continue;
    const schema = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string; pk: number }>;
    const first = tables[table][0];
    if (!first || typeof first !== "object" || Object.keys(first).some((key) => !schema.some((col) => col.name === key))) {
      throw new Error(`备份包含不受支持的 ${table} 字段`);
    }
    const columns = schema.map((col) => col.name).filter((key) => Object.hasOwn(first, key));
    const pk = schema.filter((col) => col.pk).sort((a, b) => a.pk - b.pk).map((col) => col.name);
    if (pk.some((col) => !columns.includes(col))) throw new Error(`备份缺少 ${table} 的主键`);
    const fields = columns.filter((col) => !pk.includes(col));
    const values = columns.map(() => "?").join(",");
    let query = `INSERT INTO ${table} (${columns.join(",")}) VALUES (${values})`;
    if (pk.length && fields.length) {
      const update = fields.map((col) => `${col} = excluded.${col}`).join(",");
      const changed = fields.map((col) => `${table}.${col} IS NOT excluded.${col}`).join(" OR ");
      query += ` ON CONFLICT (${pk.join(",")}) DO UPDATE SET ${update} WHERE ${changed}`;
    } else if (pk.length) {
      query += ` ON CONFLICT (${pk.join(",")}) DO NOTHING`;
    }
    const insert = db.prepare(query);
    const deleteFts = table === "loom_doc_fts"
      ? db.prepare("DELETE FROM loom_doc_fts WHERE project_id = ? AND doc_id = ?")
      : undefined;
    for (const row of tables[table]) {
      if (!row || typeof row !== "object" || Object.keys(row).length !== columns.length || columns.some((key) => !Object.hasOwn(row, key))) {
        throw new Error(`备份中的 ${table} 记录缺少字段`);
      }
      if (projectId !== undefined && row.project_id !== projectId) throw new Error("脉络记录的项目标识不匹配");
      if (table === "projects") {
        if (typeof row.path !== "string" || !isAbsolute(row.path)) throw new Error("备份项目路径无效");
        const decodedId = decode(row.id);
        const local = db.prepare("SELECT path FROM projects WHERE id = ?").get(decodedId);
        if (local && local.path !== row.path) throw new Error("项目标识已绑定到本机其他目录");
        const localByPath = db.prepare("SELECT id, path FROM projects WHERE path = ? AND id != ?").get(row.path, decodedId) as
          | { id?: string; path?: string }
          | undefined;
        if (localByPath?.id) {
          const isEmptyDefaultWorkspace =
            defaultPersonalWorkspacePath !== null &&
            resolve(String(localByPath.path ?? "")) === defaultPersonalWorkspacePath &&
            !db.prepare("SELECT 1 FROM sessions WHERE project_id = ? LIMIT 1").get(localByPath.id) &&
            !db.prepare("SELECT 1 FROM scheduled_tasks WHERE project_id = ? LIMIT 1").get(localByPath.id);
          if (isEmptyDefaultWorkspace) {
            db.prepare("DELETE FROM projects WHERE id = ?").run(localByPath.id);
          } else {
            throw new Error("本机已存在绑定到同一路径的其他项目");
          }
        }
      }
      if (table === "scheduled_tasks") {
        const local = db.prepare("SELECT project_id FROM scheduled_tasks WHERE id = ?").get(decode(row.id));
        if (local && local.project_id !== row.project_id) throw new Error("定时规则标识已绑定到其他项目");
      }
      if (table === "loom_meta" && (typeof row.schema_version !== "number" || row.schema_version > LOOM_SCHEMA_VERSION)) {
        throw new Error("备份的脉络数据库版本过高");
      }
      // Reconcile Loom secondary UNIQUE constraints before PK upsert so reinstall/merge restores never crash
      if (table === "loom_fast_cycles" && row.status === "pending") {
        db.prepare("UPDATE loom_fast_cycles SET status = 'done' WHERE project_id = ? AND status = 'pending' AND cycle_id != ?")
          .run(decode(row.project_id), decode(row.cycle_id));
      } else if (table === "loom_evidence" && typeof row.mirror_fingerprint === "string") {
        const conflictEv = db
          .prepare("SELECT version_id FROM loom_evidence WHERE project_id = ? AND mirror_fingerprint = ? AND version_id != ?")
          .get(decode(row.project_id), decode(row.mirror_fingerprint), decode(row.version_id)) as { version_id?: string } | undefined;
        if (conflictEv?.version_id) {
          db.prepare("DELETE FROM loom_fast_units WHERE project_id = ? AND evidence_id = ?").run(decode(row.project_id), conflictEv.version_id);
          db.prepare("DELETE FROM loom_evidence WHERE project_id = ? AND version_id = ?").run(decode(row.project_id), conflictEv.version_id);
        }
      } else if (table === "loom_doc_index" && typeof row.slug === "string") {
        const conflictDoc = db
          .prepare("SELECT doc_id FROM loom_doc_index WHERE project_id = ? AND slug = ? AND doc_id != ?")
          .get(decode(row.project_id), decode(row.slug), decode(row.doc_id)) as { doc_id?: string } | undefined;
        if (conflictDoc?.doc_id) {
          db.prepare("DELETE FROM loom_doc_fts WHERE project_id = ? AND doc_id = ?").run(decode(row.project_id), conflictDoc.doc_id);
          db.prepare("DELETE FROM loom_doc_index WHERE project_id = ? AND doc_id = ?").run(decode(row.project_id), conflictDoc.doc_id);
        }
      } else if (table === "loom_doc_links") {
        db.prepare(
          "DELETE FROM loom_doc_links WHERE project_id = ? AND source_doc_id = ? AND target_doc_id = ? AND link_kind = ? AND link_id != ?"
        ).run(
          decode(row.project_id),
          decode(row.source_doc_id),
          decode(row.target_doc_id),
          decode(row.link_kind),
          decode(row.link_id)
        );
      }
      deleteFts?.run(decode(row.project_id), decode(row.doc_id));
      insert.run(...columns.map((key) => table === "loom_meta" && key === "schema_version" ? LOOM_SCHEMA_VERSION : decode(row[key])));
    }
  }
}

interface PendingDatabase {
  db: DatabaseSync;
  path: string;
  created: boolean;
  committed: boolean;
  undo?: Snapshot;
}

export function readBackupDatabases(archive: ArchiveFiles) {
  const inputs: Array<{ rel: string; snapshot: Snapshot; directory?: string }> = [];
  for (const [name, contents] of archive) {
    if (!/^looms\/[^/]+\/records\.json$/.test(name)) continue;
    const directory = name.split("/")[1];
    const snapshot = JSON.parse(contents.toString("utf8")) as Snapshot;
    checkLoomDocuments(directory, snapshot, archive);
    if (snapshot.tables.loom_meta?.length !== 1) throw new Error("备份缺少脉络元数据");
    inputs.push({ rel: `looms/${directory}/loom.sqlite`, snapshot, directory });
  }
  const workspace = archive.get("state/workspace.json");
  if (workspace) {
    const snapshot: Snapshot = JSON.parse(workspace.toString("utf8"));
    if (snapshot.projectId !== undefined || !workspaceTables.every((name) => Array.isArray(snapshot.tables?.[name]))) {
      throw new Error("项目数据库备份格式无效");
    }
    inputs.push({ rel: "veloom.sqlite", snapshot });
  }
  for (const { directory, snapshot } of inputs) {
    const validation = new DatabaseSync(":memory:");
    try {
      if (directory) initializeLoomSchema(validation, snapshot.projectId!);
      else migrateDatabase(validation);
      // A merge may reference rows already on the destination. Its live transaction
      // checks those foreign keys after the archive's own fields and rows have been accepted.
      validation.exec("PRAGMA foreign_keys = OFF; BEGIN");
      applyTables(validation, directory ? currentLoomTables() : workspaceTables, snapshot);
    } finally {
      validation.close();
    }
  }
  return inputs;
}

export class BackupDatabaseTransaction {
  private readonly pending: PendingDatabase[] = [];
  constructor(private readonly files: BackupFileTransaction) {}

  prepare(root: string, inputs: ReturnType<typeof readBackupDatabases>): void {
    // Last to commit is the main database. Its live connections, unrelated tables,
    // and local approval grants remain in place throughout restore.
    for (const { rel, directory, snapshot } of inputs) {
      const path = validateDatabaseLocation(root, rel);
      this.files.ensureDirectory(dirname(path));
      const created = !existingFile(path);
      const db = new DatabaseSync(path);
      const pending: PendingDatabase = { db, path, created, committed: false };
      this.pending.push(pending);
      db.exec("PRAGMA busy_timeout = 3000; PRAGMA foreign_keys = ON;");
      if (!directory && created) migrateDatabase(db);
      // Always initialize/migrate Loom schema BEFORE BEGIN IMMEDIATE so multi-step migrations never nest transactions
      if (directory) {
        initializeLoomSchema(db, snapshot.projectId!);
      }
      db.exec("BEGIN IMMEDIATE");
      if (directory) {
        const tables = currentLoomTables();
        if (!created) pending.undo = { projectId: snapshot.projectId, tables: readTables(db, tables, snapshot.projectId) };
        applyTables(db, tables, snapshot, root);
      } else {
        applyTables(db, workspaceTables, snapshot, root);
      }
    }
  }

  commit(): void {
    for (const pending of this.pending) {
      pending.db.exec("COMMIT");
      pending.committed = true;
    }
  }

  close(failed: boolean): void {
    let firstError: unknown = null;
    for (const { db, path, created, committed, undo } of this.pending.slice().reverse()) {
      try {
        try {
          if (failed && committed && undo) {
            db.exec("BEGIN IMMEDIATE");
            for (const table of [...currentLoomTables()].reverse()) {
              db.prepare(`DELETE FROM ${table} WHERE project_id = ?`).run(undo.projectId!);
            }
            applyTables(db, currentLoomTables(), undo);
            db.exec("COMMIT");
          }
        } finally {
          // SQLite rolls back open transactions on close; guarantee every handle closes even on undo failure.
          db.close();
          if (created && failed) {
            for (const suffix of ["", "-wal", "-shm", "-journal"]) rmSync(path + suffix, { force: true });
          }
        }
      } catch (err) {
        if (firstError === null) firstError = err;
      }
    }
    if (firstError !== null) {
      console.error("恢复数据库回滚清理失败", firstError);
    }
  }
}
