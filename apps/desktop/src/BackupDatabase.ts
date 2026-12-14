import { storedScheduleBlockReason } from "./TaskPermissions.js";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { redactSensitiveText } from "./BackupConfig.js";
import { type BackupFileTransaction, existingFile, validateDatabaseLocation } from "./BackupFiles.js";
import { migrateDatabase } from "./DatabaseMigrations.js";
import { trashFailedDatabase } from "./BackupTrash.js";

const requiredWorkspaceTables = ["projects", "scheduled_tasks"];
const optionalWorkspaceTables = [
  "conversation_groups",
  "project_org_prefs",
  "scheduled_mcp_read_grants",
  "sessions",
  "messages",
];
const workspaceTables = [...requiredWorkspaceTables, ...optionalWorkspaceTables];

type Value = string | number | null | { base64: string } | { int64: string };
type Row = Record<string, Value>;
type Tables = Record<string, Row[]>;

interface Snapshot {
  projectId?: string;
  tables: Tables;
}

type ArchiveFiles = Map<string, Buffer>;

function readTables(db: DatabaseSync, names: string[]): Tables {
  const present = new Set(
    db
      .prepare("SELECT name FROM sqlite_schema WHERE type = 'table'")
      .all()
      .map((row) => row.name)
  );
  return Object.fromEntries(
    names
      .filter((name) => present.has(name))
      .map((table) => {
        const rows = db.prepare(`SELECT * FROM ${table}`).all();
        return [
          table,
          rows.map((row) =>
            Object.fromEntries(
              Object.entries(row).map(([key, value]) => [
                key,
                value instanceof Uint8Array
                  ? { base64: Buffer.from(value).toString("base64") }
                  : typeof value === "bigint"
                    ? { int64: value.toString() }
                    : value,
              ])
            )
          ),
        ];
      })
  );
}

function withoutLegacySchedules(snapshot: Snapshot): number {
  const before = snapshot.tables.scheduled_tasks;
  snapshot.tables.scheduled_tasks = before.filter((row) => !storedScheduleBlockReason(row));
  return before.length - snapshot.tables.scheduled_tasks.length;
}

function serializeRow(row: Record<string, unknown>): Row {
  return Object.fromEntries(
    Object.entries(row).map(([key, value]) => [
      key,
      value instanceof Uint8Array
        ? { base64: Buffer.from(value).toString("base64") }
        : typeof value === "bigint"
          ? { int64: value.toString() }
          : (value as Value),
    ])
  );
}

export function exportDatabase(
  root: string,
  options?: { includeAllConversations?: boolean }
): Snapshot | undefined {
  const path = validateDatabaseLocation(root, "veloom.sqlite");
  if (!existingFile(path)) return undefined;
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout=3000; BEGIN");
    const present = new Set(
      db
        .prepare("SELECT name FROM sqlite_schema WHERE type = 'table'")
        .all()
        .map((row) => String(row.name))
    );
    const baseNames = [
      "projects",
      "scheduled_tasks",
      "conversation_groups",
      "project_org_prefs",
      "scheduled_mcp_read_grants",
    ];
    const tables = readTables(db, baseNames);
    // Older workspaces can predate scheduling. Never turn a missing projects table into an empty export.
    if (!Array.isArray(tables.projects)) throw new Error("工作区缺少项目数据表");
    tables.scheduled_tasks ??= [];
    for (const opt of ["conversation_groups", "project_org_prefs", "scheduled_mcp_read_grants"]) {
      tables[opt] ??= [];
    }
    if (present.has("sessions")) {
      const sessionRows = options?.includeAllConversations
        ? db.prepare("SELECT * FROM sessions").all()
        : db.prepare("SELECT * FROM sessions WHERE loom_reference_enabled = 1").all();
      tables.sessions = sessionRows.map((row) => serializeRow(row as Record<string, unknown>));
      const sessionIds = new Set(tables.sessions.map((row) => String(row.id ?? "")).filter(Boolean));
      if (present.has("messages") && sessionIds.size > 0) {
        const placeholders = Array.from(sessionIds, () => "?").join(",");
        const msgRows = db
          .prepare(`SELECT * FROM messages WHERE session_id IN (${placeholders})`)
          .all(...sessionIds);
        tables.messages = msgRows.map((raw) => {
          const serialized = serializeRow(raw as Record<string, unknown>);
          if (typeof serialized.content === "string")
            serialized.content = redactSensitiveText(serialized.content);
          if (typeof serialized.thought === "string")
            serialized.thought = redactSensitiveText(serialized.thought);
          if (typeof serialized.attachments_json === "string")
            serialized.attachments_json = redactSensitiveText(serialized.attachments_json);
          return serialized;
        });
      } else {
        tables.messages = [];
      }
    } else {
      tables.sessions = [];
      tables.messages = [];
    }
    const snapshot = { tables };
    withoutLegacySchedules(snapshot);
    return snapshot;
  } finally {
    db.close();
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
  const { tables } = snapshot;
  if (Object.keys(tables).some((name) => !names.includes(name)))
    throw new Error("备份包含本版本不支持的数据表");
  const defaultPersonalWorkspacePath = dataRoot ? resolve(join(dataRoot, "personal-workspace")) : null;
  for (const table of names) {
    if (!Array.isArray(tables[table])) throw new Error(`备份缺少数据表 ${table}`);
    if (tables[table].length === 0) continue;
    const schema = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string; pk: number }>;
    const first = tables[table][0];
    if (
      !first ||
      typeof first !== "object" ||
      Object.keys(first).some((key) => !schema.some((col) => col.name === key))
    ) {
      throw new Error(`备份包含不受支持的 ${table} 字段`);
    }
    const columns = schema.map((col) => col.name).filter((key) => Object.hasOwn(first, key));
    const pk = schema
      .filter((col) => col.pk)
      .sort((a, b) => a.pk - b.pk)
      .map((col) => col.name);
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
    for (const row of tables[table]) {
      if (
        !row ||
        typeof row !== "object" ||
        Object.keys(row).length !== columns.length ||
        columns.some((key) => !Object.hasOwn(row, key))
      ) {
        throw new Error(`备份中的 ${table} 记录缺少字段`);
      }
      if (table === "projects") {
        if (typeof row.path !== "string" || !isAbsolute(row.path)) throw new Error("备份项目路径无效");
        const decodedId = decode(row.id);
        const local = db.prepare("SELECT path FROM projects WHERE id = ?").get(decodedId);
        if (local && local.path !== row.path) throw new Error("项目标识已绑定到本机其他目录");
        const localByPath = db
          .prepare("SELECT id, path FROM projects WHERE path = ? AND id != ?")
          .get(row.path, decodedId) as { id?: string; path?: string } | undefined;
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
      insert.run(...columns.map((key) => decode(row[key])));
    }
  }
}

export function readBackupDatabases(archive: ArchiveFiles) {
  const workspace = archive.get("state/workspace.json");
  if (!workspace) return { snapshot: undefined, skipped: 0 };
  const snapshot: Snapshot = JSON.parse(workspace.toString("utf8"));
  if (
    snapshot.projectId !== undefined ||
    !requiredWorkspaceTables.every((name) => Array.isArray(snapshot.tables?.[name]))
  ) {
    throw new Error("项目数据库备份格式无效");
  }
  // Normalize legacy snapshots written with the misspelled "scheduled_task_read_grants" key.
  if (Object.hasOwn(snapshot.tables, "scheduled_task_read_grants")) {
    const legacy = snapshot.tables.scheduled_task_read_grants;
    if (snapshot.tables.scheduled_mcp_read_grants === undefined && Array.isArray(legacy)) {
      snapshot.tables.scheduled_mcp_read_grants = legacy;
    }
    delete snapshot.tables.scheduled_task_read_grants;
  }
  for (const opt of optionalWorkspaceTables) {
    if (snapshot.tables[opt] === undefined) snapshot.tables[opt] = [];
    else if (!Array.isArray(snapshot.tables[opt])) throw new Error("项目数据库备份格式无效");
  }
  const skipped = withoutLegacySchedules(snapshot);
  const validation = new DatabaseSync(":memory:");
  try {
    migrateDatabase(validation);
    validation.exec("PRAGMA foreign_keys=OFF; BEGIN");
    applyTables(validation, workspaceTables, snapshot);
  } finally {
    validation.close();
  }
  return { snapshot, skipped };
}

export class BackupDatabaseTransaction {
  private pending?: { db: DatabaseSync; path: string; created: boolean };
  constructor(private readonly files: BackupFileTransaction) {}

  prepare(root: string, inputs: ReturnType<typeof readBackupDatabases>): void {
    if (!inputs.snapshot) return;
    const path = validateDatabaseLocation(root, "veloom.sqlite");
    this.files.ensureDirectory(dirname(path));
    const created = !existingFile(path);
    const db = new DatabaseSync(path);
    this.pending = { db, path, created };
    db.exec("PRAGMA busy_timeout=3000; PRAGMA foreign_keys=ON");
    if (created) migrateDatabase(db);
    db.exec("BEGIN IMMEDIATE");
    applyTables(db, workspaceTables, inputs.snapshot, root);
  }

  commit(): void {
    this.pending?.db.exec("COMMIT");
  }

  async close(failed: boolean): Promise<void> {
    if (!this.pending) return;
    const { db, path, created } = this.pending;
    db.close();
    if (failed && created) await trashFailedDatabase(path);
  }
}
