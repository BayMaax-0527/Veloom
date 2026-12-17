import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { moveToSystemTrash } from "../../../shared/src/SafeTrash.js";
import { sharedLogger } from "../../../shared/src/StructuredLogger.js";
import { check, emptySelection, FORMAT, hash, type Authorization } from "./Contracts.js";
import { dutySchema } from "./DutySchema.js";
import { authoredSchema, librarySchema } from "./LibrarySchema.js";

export { FORMAT };
const applicationId = 0x564c4d33;
export const CORE_DIRECTORY = "loom-core";
export const CORE_BACKUPS_DIRECTORY = "backups";
export const CORE_MIGRATION_META_KEY = "schema_migrations:v1";
export const MAX_CORE_MIGRATION_BACKUPS = 5;
export const databasePath = (root: string) => join(root, CORE_DIRECTORY, "state.sqlite");
export const coreBackupsPath = (root: string) => join(root, CORE_DIRECTORY, CORE_BACKUPS_DIRECTORY);

const CORE_BACKUP_FILE_RE = /^state\.pre-v(\d+)-to-v(\d+)-(\d{4}-\d{2}-\d{2}T[\d-]+Z)\.sqlite\.bak$/;

export interface CoreMigrationRecord {
  fromVersion: number;
  toVersion: number;
  checksum: string;
  appliedAt: string;
  backupFile: string | null;
}

const schema = `
CREATE TABLE meta (id TEXT PRIMARY KEY, value TEXT NOT NULL CHECK(json_valid(value))) STRICT;
CREATE TABLE runs (id TEXT PRIMARY KEY, generation INTEGER NOT NULL UNIQUE, data TEXT NOT NULL) STRICT;
CREATE TABLE receipts (id TEXT PRIMARY KEY, source TEXT NOT NULL, data TEXT NOT NULL) STRICT;
CREATE TABLE coverage (id TEXT PRIMARY KEY, data TEXT NOT NULL) STRICT;
CREATE TABLE originals (
  id TEXT PRIMARY KEY, source TEXT NOT NULL, object TEXT NOT NULL, version TEXT NOT NULL,
  active INTEGER NOT NULL CHECK(active IN (0,1)), seen INTEGER NOT NULL, occurred INTEGER NOT NULL,
  identity TEXT NOT NULL, data TEXT NOT NULL, UNIQUE(source,object,version)
) STRICT;
CREATE INDEX recent_receipts ON originals(source,seen,active);
CREATE INDEX mirror_identity ON originals(identity,active);
CREATE UNIQUE INDEX active_origin ON originals(source,object) WHERE active=1;
CREATE TABLE blocks (
  id TEXT PRIMARY KEY, parent TEXT NOT NULL REFERENCES originals(id), offset INTEGER NOT NULL,
  result TEXT, attempted INTEGER NOT NULL DEFAULT 0, UNIQUE(parent,offset)
) STRICT;
CREATE TABLE matters (
  id TEXT PRIMARY KEY, revision INTEGER NOT NULL, state TEXT NOT NULL,
  basis TEXT NOT NULL, data TEXT NOT NULL
) STRICT;
CREATE TABLE revisions (
  matter TEXT NOT NULL REFERENCES matters(id), revision INTEGER NOT NULL, data TEXT NOT NULL,
  PRIMARY KEY(matter,revision)
) STRICT;
CREATE TABLE dependencies (
  matter TEXT NOT NULL REFERENCES matters(id), origin TEXT NOT NULL REFERENCES originals(id),
  PRIMARY KEY(matter,origin)
) STRICT;
CREATE INDEX reverse_dependency ON dependencies(origin);
CREATE TABLE work (
  stage TEXT NOT NULL, subject TEXT NOT NULL, hash TEXT NOT NULL, result TEXT NOT NULL, generation INTEGER NOT NULL,
  PRIMARY KEY(stage,subject)
) STRICT;
CREATE TABLE requests (
  id TEXT PRIMARY KEY, hash TEXT NOT NULL, matter TEXT NOT NULL, revision INTEGER NOT NULL,
  FOREIGN KEY(matter,revision) REFERENCES revisions(matter,revision)
) STRICT;
CREATE TABLE personal (id TEXT PRIMARY KEY, data TEXT NOT NULL) STRICT;
`;

const extension = librarySchema + dutySchema;
export const LATEST_CORE_SCHEMA_VERSION = 3;

interface CoreSchemaMigration {
  fromVersion: number;
  toVersion: number;
  layoutSql: string;
  upgrade: (db: DatabaseSync) => void;
}

const CORE_SCHEMA_LAYOUTS: Readonly<Record<number, string>> = {
  1: schema,
  2: schema + extension,
  3: schema + extension + authoredSchema,
};

const CORE_SCHEMA_MIGRATIONS: readonly CoreSchemaMigration[] = [
  {
    fromVersion: 1,
    toVersion: 2,
    layoutSql: CORE_SCHEMA_LAYOUTS[2],
    upgrade(db) {
      db.exec(extension);
      // v1 has no paragraph pins. Do not reactivate a proposal or an edit
      // ticket until the original facts have actually reached the library.
      // Keep S1 receipts, personal tasks, authored history and delivery records.
      db.exec(
        "UPDATE matters SET state='pending',basis='' WHERE state IN ('current','pending');" +
          "DELETE FROM work WHERE stage IN ('S2','S3','S4','recheck')"
      );
    },
  },
  {
    fromVersion: 2,
    toVersion: 3,
    layoutSql: CORE_SCHEMA_LAYOUTS[3],
    upgrade(db) {
      db.exec(authoredSchema);
    },
  },
];

const blankAuth: Authorization = { revision: 0, selection: emptySelection, engine: "", bindings: [] };

function canSeedIntoExistingFolder(folder: string): boolean {
  if (!existsSync(folder) || !lstatSync(folder).isDirectory()) return false;
  const entries = readdirSync(folder);
  return (
    entries.length > 0 && entries.every((name) => /^loom-lite\.sqlite(?:-wal|-shm|-journal)?$/.test(name))
  );
}

function prepare(root: string): { file: string; existedBeforeOpen: boolean } {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const folder = join(root, CORE_DIRECTORY);
  const file = databasePath(root);
  const existedBeforeOpen = existsSync(file);
  const folderExists = existsSync(folder);
  if (!existedBeforeOpen && (!folderExists || canSeedIntoExistingFolder(folder))) {
    // A crash before the atomic publish leaves an unreferenced staging directory,
    // never a live empty file that could be mistaken for a user's database.
    const stage = mkdtempSync(join(root, ".loom-init-"));
    const stagedFile = join(stage, "state.sqlite");
    const db = new DatabaseSync(stagedFile);
    try {
      db.exec("BEGIN IMMEDIATE");
      db.exec(schema);
      db.exec("PRAGMA application_id=" + applicationId + "; PRAGMA user_version=1");
      const insert = db.prepare("INSERT INTO meta VALUES(?, ?)");
      for (const [k, v] of Object.entries({
        format: FORMAT,
        instance: randomUUID(),
        auth: blankAuth,
        generation: 0,
        schema: hash(schema),
      }))
        insert.run(k, JSON.stringify(v));
      db.exec("COMMIT");
    } finally {
      db.close();
    }
    if (!existsSync(folder)) {
      renameSync(stage, folder);
    } else {
      check(canSeedIntoExistingFolder(folder), "脉络初始化未完成或数据库缺失，已停止写入");
      check(!existsSync(file), "脉络正在另一窗口初始化");
      renameSync(stagedFile, file);
      void moveToSystemTrash(stage).catch(() => {});
    }
  }
  check(lstatSync(folder).isDirectory() && existsSync(file), "脉络初始化未完成或数据库缺失，已停止写入");
  const stat = lstatSync(file);
  check(stat.isFile() && stat.nlink === 1 && stat.size > 0, "脉络数据库异常，已停止写入");
  for (const suffix of ["-journal", "-wal", "-shm"]) {
    if (!existsSync(file + suffix)) continue;
    const aux = lstatSync(file + suffix);
    check(aux.isFile() && aux.nlink === 1, "脉络数据库辅助文件异常");
  }
  return { file, existedBeforeOpen };
}

export async function pruneCoreMigrationBackups(
  root: string,
  keepCount = MAX_CORE_MIGRATION_BACKUPS
): Promise<string[]> {
  const backupsDir = coreBackupsPath(root);
  if (!existsSync(backupsDir)) return [];
  const entries = readdirSync(backupsDir)
    .map((name) => {
      const m = CORE_BACKUP_FILE_RE.exec(name);
      return m ? { name, stamp: m[3]!, toVersion: Number(m[2]) } : null;
    })
    .filter((item): item is NonNullable<typeof item> => item !== null)
    .sort((a, b) => a.stamp.localeCompare(b.stamp) || a.toVersion - b.toVersion);

  const safeKeep = Math.max(1, keepCount);
  if (entries.length <= safeKeep) {
    return entries.map((e) => e.name);
  }
  const toTrash = entries.slice(0, entries.length - safeKeep);
  for (const item of toTrash) {
    await moveToSystemTrash(join(backupsDir, item.name));
  }
  return entries.slice(entries.length - safeKeep).map((e) => e.name);
}

function createCorePreMigrationBackup(
  root: string,
  db: DatabaseSync,
  fromVersion: number,
  toVersion: number
): string {
  const backupsDir = coreBackupsPath(root);
  mkdirSync(backupsDir, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const fileName = `state.pre-v${fromVersion}-to-v${toVersion}-${stamp}.sqlite.bak`;
  const targetPath = join(backupsDir, fileName);
  db.prepare("VACUUM INTO ?").run(targetPath);
  try {
    chmodSync(targetPath, 0o600);
  } catch {
    // Windows ACLs ignore POSIX mode bits
  }
  sharedLogger.info("loom-db", "已完成脉络状态库升级前热备份", {
    fromVersion,
    toVersion,
    backupFile: fileName,
  });
  void pruneCoreMigrationBackups(root).catch(() => {});
  return fileName;
}

function verifyBaselineState(db: DatabaseSync): number {
  const one = (sql: string) => Object.values(db.prepare(sql).get() ?? {})[0];
  const version = Number(one("PRAGMA user_version"));
  const layout = CORE_SCHEMA_LAYOUTS[version];
  check(
    one("PRAGMA application_id") === applicationId && typeof layout === "string",
    "脉络数据库版本不受支持，已停止写入"
  );
  check(
    one("PRAGMA quick_check") === "ok" && !db.prepare("PRAGMA foreign_key_check").get(),
    "脉络数据库未通过完整性检查"
  );
  const found = db.prepare("SELECT id,value FROM meta").all();
  const meta = new Map(found.map((row) => [row.id, JSON.parse(String(row.value))]));
  check(
    meta.get("format") === FORMAT &&
      meta.get("schema") === hash(layout) &&
      typeof meta.get("instance") === "string" &&
      Number.isSafeInteger(meta.get("generation")) &&
      Number.isSafeInteger(meta.get("auth")?.revision),
    "脉络初始化或格式校验失败"
  );
  const expected = new DatabaseSync(":memory:");
  const definitions = (conn: DatabaseSync) =>
    conn.prepare("SELECT name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all();
  try {
    expected.exec(layout);
    check(hash(definitions(db)) === hash(definitions(expected)), "脉络表结构异常，已停止写入");
  } finally {
    expected.close();
  }
  return version;
}

function applyCoreMigrations(db: DatabaseSync, startVersion: number, backupFile: string | null): void {
  const existingRow = db.prepare("SELECT value FROM meta WHERE id=?").get(CORE_MIGRATION_META_KEY);
  const history: CoreMigrationRecord[] = existingRow
    ? (JSON.parse(String(existingRow.value)) as CoreMigrationRecord[])
    : [];

  let currentVersion = startVersion;
  while (currentVersion < LATEST_CORE_SCHEMA_VERSION) {
    const step = CORE_SCHEMA_MIGRATIONS.find((migration) => migration.fromVersion === currentVersion);
    check(step, "脉络数据库迁移路径缺失，已停止写入");
    const stepChecksum = hash(step.layoutSql);
    step.upgrade(db);
    db.prepare("UPDATE meta SET value=? WHERE id='schema'").run(JSON.stringify(stepChecksum));
    history.push({
      fromVersion: step.fromVersion,
      toVersion: step.toVersion,
      checksum: stepChecksum,
      appliedAt: new Date().toISOString(),
      backupFile,
    });
    db.exec(`PRAGMA user_version=${step.toVersion}`);
    currentVersion = step.toVersion;
  }

  db.prepare("INSERT INTO meta VALUES(?, ?) ON CONFLICT(id) DO UPDATE SET value=excluded.value").run(
    CORE_MIGRATION_META_KEY,
    JSON.stringify(history)
  );
}

/** Owned by the desktop worker for its lifetime. No renderer or workspace tool receives this handle. */
export class CoreDatabase {
  readonly sql: DatabaseSync;
  constructor(root: string) {
    const { file, existedBeforeOpen } = prepare(root);
    this.sql = new DatabaseSync(file, {
      enableForeignKeyConstraints: true,
      enableDoubleQuotedStringLiterals: false,
    });
    try {
      this.sql.exec("PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=4000; PRAGMA locking_mode=EXCLUSIVE");
      this.sql.exec("BEGIN EXCLUSIVE");
      const version = verifyBaselineState(this.sql);
      this.sql.exec("COMMIT");

      if (version < LATEST_CORE_SCHEMA_VERSION) {
        // VACUUM INTO must run outside an active transaction; PRAGMA locking_mode=EXCLUSIVE
        // keeps the exclusive file lock held on this connection across COMMIT.
        const backupFile = existedBeforeOpen
          ? createCorePreMigrationBackup(root, this.sql, version, LATEST_CORE_SCHEMA_VERSION)
          : null;
        this.sql.exec("BEGIN EXCLUSIVE");
        try {
          applyCoreMigrations(this.sql, version, backupFile);
          this.sql.exec("COMMIT");
        } catch (migrationErr) {
          this.sql.exec("ROLLBACK");
          throw migrationErr;
        }
      }
    } catch (e) {
      this.sql.close();
      throw e;
    }
  }

  tx<T>(action: () => T): T {
    this.sql.exec("BEGIN IMMEDIATE");
    try {
      const result = action();
      check(!(result instanceof Promise), "事务中不能等待异步操作");
      this.sql.exec("COMMIT");
      return result;
    } catch (error) {
      this.sql.exec("ROLLBACK");
      throw error;
    }
  }

  run(statement: string, ...params: SQLInputValue[]) {
    return this.sql.prepare(statement).run(...params);
  }

  items<T>(statement: string, ...params: SQLInputValue[]): T[] {
    return this.sql
      .prepare(statement)
      .all(...params)
      .map((row) => JSON.parse(String(row.data)));
  }

  get<T>(statement: string, ...params: SQLInputValue[]): T | undefined {
    const row = this.sql.prepare(statement).get(...params);
    return row ? JSON.parse(String(row.data)) : undefined;
  }

  meta<T>(id: string): T {
    const row = this.sql.prepare("SELECT value FROM meta WHERE id=?").get(id);
    check(row, "脉络元数据缺失");
    return JSON.parse(String(row.value));
  }

  set(id: string, value: unknown) {
    this.run(
      "INSERT INTO meta VALUES(?, ?) ON CONFLICT(id) DO UPDATE SET value=excluded.value",
      id,
      JSON.stringify(value)
    );
  }

  get auth() {
    return this.meta<Authorization>("auth");
  }

  remember(stage: string, subject: string, digest: string, value: unknown) {
    this.run(
      `INSERT INTO work VALUES(?,?,?,?,?) ON CONFLICT(stage,subject)
      DO UPDATE SET hash=excluded.hash,result=excluded.result,generation=excluded.generation`,
      stage,
      subject,
      digest,
      JSON.stringify(value),
      this.meta<number>("generation")
    );
  }

  cached<T>(stage: string, subject: string, digest: string) {
    return this.get<T>(
      "SELECT result AS data FROM work WHERE stage=? AND subject=? AND hash=?",
      stage,
      subject,
      digest
    );
  }

  /** Optional model results must still meet today's full validation contract.
   * A malformed entry is a miss. A storage error still propagates. */
  verifiedCache<T>(stage: string, subject: string, digest: string, verify: (raw: unknown) => T) {
    const row = this.sql
      .prepare("SELECT result FROM work WHERE stage=? AND subject=? AND hash=?")
      .get(stage, subject, digest);
    if (!row) return;
    try {
      return verify(JSON.parse(String(row.result)));
    } catch {
      return;
    }
  }

  /** Retain durable document history separately from rolling raw inputs and transient computations. */
  trim(generation: number, oldest: number) {
    this.run(
      "DELETE FROM work WHERE stage NOT IN ('retry','ai_todo_state','native_s2','proposal_state') AND generation<?",
      generation - 9
    );
    this.run(
      "DELETE FROM dependencies WHERE matter IN (SELECT id FROM matters WHERE state IN ('history','restricted'))"
    );
    // A disconnected source or an endless partial listing must not pin expired raw messages indefinitely.
    this.run(
      "UPDATE originals SET active=0 WHERE occurred<? AND NOT EXISTS (SELECT 1 FROM dependencies WHERE origin=originals.id)",
      oldest
    );
    const expired =
      "SELECT id FROM originals WHERE active=0 AND NOT EXISTS (SELECT 1 FROM dependencies WHERE origin=originals.id)";
    this.run("DELETE FROM blocks WHERE parent IN (" + expired + ")");
    this.run("DELETE FROM originals WHERE id IN (" + expired + ")");
  }

  close() {
    this.sql.close();
  }
}
