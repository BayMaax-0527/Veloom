import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import { renameSyncWithWinRetry } from "@veloom/shared/WinFsHelpers.js";
import { type Authorization, check, emptySelection, FORMAT, hash } from "./Contracts.js";
import { deliveryKeys } from "./DeliveryGuards.js";

export { FORMAT };

const applicationId = 0x564c4d33;
export const CORE_DIRECTORY = "loom-core";
export const databasePath = (root: string) => join(root, CORE_DIRECTORY, "state.sqlite");

const schema = `
CREATE TABLE meta (id TEXT PRIMARY KEY, value TEXT NOT NULL CHECK(json_valid(value))) STRICT;
`;

const blankAuth: Authorization = { revision: 0, selection: emptySelection, engine: "", bindings: [] };
const ALLOWED_SIBLING_FILE_RE = /^(?:(?:loom-lite|actions)\.sqlite(?:-wal|-shm|-journal)?|\.DS_Store)$/;
const RETAINED_EXACT_META_KEYS = new Set(["instance", "auth", "pulse:v1", "captureClearedAt"]);
const RETAINED_META_PREFIXES = [
  "export:v1:",
  "deliveryGuard:v1:",
  "clear:v1:",
  "clearedCalendarCandidates:",
  "taskClearedAt:",
  "forget:",
] as const;

function isRetainedMetaKey(id: string): boolean {
  return RETAINED_EXACT_META_KEYS.has(id) || RETAINED_META_PREFIXES.some((prefix) => id.startsWith(prefix));
}

function canSeedIntoExistingFolder(folder: string, allowEmpty = false): boolean {
  if (!existsSync(folder) || !lstatSync(folder).isDirectory()) return false;
  const entries = readdirSync(folder);
  const meaningful = entries.filter((name) => name !== ".DS_Store");
  if (meaningful.length === 0) return allowEmpty;
  return entries.every((name) => {
    if (ALLOWED_SIBLING_FILE_RE.test(name)) return true;
    if (name === "backups") {
      try {
        return lstatSync(join(folder, name)).isDirectory();
      } catch {
        return false;
      }
    }
    return false;
  });
}

function writeStagedStateDatabase(
  root: string,
  retainedRows?: ReadonlyArray<readonly [string, string]>
): { stage: string; stagedFile: string } {
  const stage = mkdtempSync(join(root, ".loom-init-"));
  const stagedFile = join(stage, "state.sqlite");
  const db = new DatabaseSync(stagedFile);
  try {
    db.exec("BEGIN IMMEDIATE");
    db.exec(schema);
    db.exec("PRAGMA application_id=" + applicationId);
    const insert = db.prepare("INSERT OR REPLACE INTO meta VALUES(?, ?)");
    const defaults: Record<string, string> = {
      format: JSON.stringify(FORMAT),
      instance: JSON.stringify(randomUUID()),
      auth: JSON.stringify(blankAuth),
      schema: JSON.stringify(hash(schema)),
    };
    for (const [k, v] of Object.entries(defaults)) insert.run(k, v);
    if (retainedRows) {
      for (const [id, rawJson] of retainedRows) {
        insert.run(id, rawJson);
      }
      // Always pin canonical format & schema digest after copying retained keys.
      insert.run("format", defaults.format);
      insert.run("schema", defaults.schema);
    }
    db.exec("COMMIT");
  } finally {
    db.close();
  }
  return { stage, stagedFile };
}

function createCleanDatabase(root: string, allowEmptyFolder = false): string {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const folder = join(root, CORE_DIRECTORY);
  const file = databasePath(root);
  const existedBeforeOpen = existsSync(file);
  const folderExists = existsSync(folder);
  if (!existedBeforeOpen && (!folderExists || canSeedIntoExistingFolder(folder, allowEmptyFolder))) {
    // A crash before the atomic publish leaves an unreferenced staging directory,
    // never a live empty file that could be mistaken for a user's database.
    const { stage, stagedFile } = writeStagedStateDatabase(root);
    if (!existsSync(folder)) {
      renameSyncWithWinRetry(stage, folder);
    } else {
      check(canSeedIntoExistingFolder(folder, allowEmptyFolder), "脉络初始化未完成或数据库缺失，已停止写入");
      check(!existsSync(file), "脉络正在另一窗口初始化");
      renameSyncWithWinRetry(stagedFile, file);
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
  return file;
}

function extractRetainedMetaRows(db: DatabaseSync): Array<[string, string]> {
  const retained = new Map<string, string>();
  const rows = db.prepare("SELECT id, value FROM meta").all();
  for (const row of rows) {
    const id = String(row.id);
    if (!isRetainedMetaKey(id)) continue;
    retained.set(id, String(row.value));
  }
  // If migrating from a pre-retirement database that still held a `deliveries` table,
  // carry forward anti-duplicate guard keys for any submitted/terminal deliveries.
  const hasDeliveriesTable = db
    .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='deliveries'")
    .get();
  if (hasDeliveriesTable) {
    let deliveryRows: Array<Record<string, unknown>> = [];
    try {
      deliveryRows = db.prepare("SELECT data FROM deliveries").all();
    } catch {
      deliveryRows = [];
    }
    for (const row of deliveryRows) {
      try {
        const parsed = JSON.parse(String(row.data)) as {
          submitted?: unknown;
          status?: unknown;
          action?: unknown;
          output?: unknown;
          destination?: unknown;
        };
        const shouldGuard =
          parsed.submitted === true ||
          parsed.status === "accepted" ||
          parsed.status === "verified" ||
          parsed.status === "unknown" ||
          parsed.status === "attempting";
        if (
          shouldGuard &&
          typeof parsed.action === "string" &&
          typeof parsed.output === "string" &&
          typeof parsed.destination === "string"
        ) {
          for (const guardKey of deliveryKeys(parsed.action, hash(parsed.output, parsed.destination))) {
            retained.set("deliveryGuard:v1:" + guardKey, "1");
          }
        }
      } catch {
        // Malformed legacy delivery rows must not block other rows or meta preservation.
      }
    }
  }
  return [...retained.entries()];
}

function replaceOutdatedStateDatabase(
  root: string,
  file: string,
  retainedRows: ReadonlyArray<readonly [string, string]>
): void {
  const { stage, stagedFile } = writeStagedStateDatabase(root, retainedRows);
  const retiredStaging = mkdtempSync(join(root, ".loom-retired-"));
  for (const suffix of ["", "-journal", "-wal", "-shm"]) {
    const src = file + suffix;
    if (!existsSync(src)) continue;
    renameSyncWithWinRetry(src, join(retiredStaging, "state.sqlite" + suffix));
  }
  renameSyncWithWinRetry(stagedFile, file);
  void moveToSystemTrash(stage).catch(() => {});
  void moveToSystemTrash(retiredStaging).catch(() => {});
}

function verifyDatabaseState(db: DatabaseSync): "ok" | "outdated" {
  const one = (sql: string) => Object.values(db.prepare(sql).get() ?? {})[0];
  check(one("PRAGMA application_id") === applicationId, "脉络数据库标识不受支持，已停止写入");
  check(
    one("PRAGMA quick_check") === "ok" && !db.prepare("PRAGMA foreign_key_check").get(),
    "脉络数据库未通过完整性检查"
  );
  const found = db.prepare("SELECT id,value FROM meta").all();
  const meta = new Map(found.map((row) => [row.id, JSON.parse(String(row.value))]));
  check(
    meta.get("format") === FORMAT &&
      typeof meta.get("instance") === "string" &&
      Number.isSafeInteger(meta.get("auth")?.revision),
    "脉络初始化或格式校验失败"
  );
  if (meta.get("schema") !== hash(schema)) {
    return "outdated";
  }
  const expected = new DatabaseSync(":memory:");
  const definitions = (conn: DatabaseSync) =>
    conn.prepare("SELECT name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all();
  try {
    expected.exec(schema);
    check(hash(definitions(db)) === hash(definitions(expected)), "脉络表结构异常，已停止写入");
  } finally {
    expected.close();
  }
  return "ok";
}

function openVerifiedDatabase(root: string, allowRebuild: boolean): DatabaseSync {
  const file = createCleanDatabase(root, !allowRebuild);
  const sql = new DatabaseSync(file, {
    enableForeignKeyConstraints: true,
    enableDoubleQuotedStringLiterals: false,
  });
  try {
    sql.exec("PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=4000; PRAGMA locking_mode=EXCLUSIVE");
    sql.exec("BEGIN EXCLUSIVE");
    const status = verifyDatabaseState(sql);
    const retainedRows = status === "outdated" ? extractRetainedMetaRows(sql) : undefined;
    sql.exec("COMMIT");
    if (status === "outdated") {
      check(allowRebuild, "脉络数据库结构重建失败");
      sql.close();
      replaceOutdatedStateDatabase(root, file, retainedRows ?? []);
      return openVerifiedDatabase(root, false);
    }
    return sql;
  } catch (error) {
    try {
      sql.close();
    } catch {
      /* ignore close after open failure */
    }
    throw error;
  }
}

/** Owned by the desktop host for its lifetime. No renderer or workspace tool receives this handle. */
export class CoreDatabase {
  readonly sql: DatabaseSync;
  constructor(root: string) {
    this.sql = openVerifiedDatabase(root, true);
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

  close() {
    this.sql.close();
  }
}
