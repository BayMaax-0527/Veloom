import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, join, posix as posixPath, resolve, win32 as win32Path } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import { renameSyncWithWinRetry } from "@veloom/shared/WinFsHelpers.js";
import { veloomLogger } from "./VeloomLogger.js";

export function verifyDatabaseIntegrity(db: DatabaseSync): { ok: boolean; detail: string } {
  try {
    const row = db.prepare("PRAGMA quick_check(1);").get() as Record<string, unknown> | undefined;
    const result = row ? String(Object.values(row)[0] ?? "") : "";
    return { ok: result.toLowerCase() === "ok", detail: result || "unknown" };
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
}

export interface StartupRecoveryNotice {
  kind: "db_corrupted_quarantined";
  dbPath: string;
  quarantinedPath: string | null;
  backupDir: string;
  error: string;
  occurredAt: string;
}

export function getStartupRecoveryNoticePath(dataDir: string): string {
  return join(dataDir, "startup-recovery-notice.json");
}

export function writeStartupRecoveryNotice(dataDir: string, notice: StartupRecoveryNotice): string {
  mkdirSync(dataDir, { recursive: true });
  const target = getStartupRecoveryNoticePath(dataDir);
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(notice, null, 2), { mode: 0o600 });
  renameSyncWithWinRetry(tmp, target);
  return target;
}

export function readStartupRecoveryNotice(dataDir: string): StartupRecoveryNotice | null {
  const target = getStartupRecoveryNoticePath(dataDir);
  if (!existsSync(target)) return null;
  try {
    const parsed = JSON.parse(readFileSync(target, "utf8")) as Partial<StartupRecoveryNotice>;
    if (parsed && parsed.kind === "db_corrupted_quarantined" && typeof parsed.occurredAt === "string") {
      return {
        kind: "db_corrupted_quarantined",
        dbPath: String(parsed.dbPath ?? ""),
        quarantinedPath: typeof parsed.quarantinedPath === "string" ? parsed.quarantinedPath : null,
        backupDir: String(parsed.backupDir ?? ""),
        error: String(parsed.error ?? ""),
        occurredAt: parsed.occurredAt,
      };
    }
    return null;
  } catch {
    return null;
  }
}

export async function dismissStartupRecoveryNotice(dataDir: string): Promise<boolean> {
  const target = getStartupRecoveryNoticePath(dataDir);
  if (!existsSync(target)) return false;
  try {
    await moveToSystemTrash(target);
    return true;
  } catch {
    return false;
  }
}

/** Moves a corrupted SQLite file (and its WAL/SHM sidecars) into backups/corrupted/ without permanent deletion. */
export function quarantineCorruptedDatabase(dbPath: string): string | null {
  if (!dbPath || dbPath === ":memory:" || !existsSync(dbPath)) return null;
  const quarantineDir = join(dirname(dbPath), "backups", "corrupted");
  mkdirSync(quarantineDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const target = join(quarantineDir, `${basename(dbPath)}.${stamp}.corrupt`);
  renameSyncWithWinRetry(dbPath, target);
  for (const suffix of ["-wal", "-shm"]) {
    const sidecar = `${dbPath}${suffix}`;
    if (existsSync(sidecar)) {
      try {
        renameSyncWithWinRetry(sidecar, `${target}${suffix}`);
      } catch {
        // ignore missing or locked sidecar
      }
    }
  }
  veloomLogger.error("db-integrity", "已隔离损坏的 SQLite 数据库文件", { dbPath, target });
  return target;
}

/**
 * Normalizes a filesystem path for cross-platform project identity comparison:
 * - Resolves lexical segments and (when on the current host and present on disk) symlinks.
 * - Strips redundant trailing separators while preserving root paths (`/` and `C:\`).
 * - Applies case-insensitive folding on case-insensitive platforms (`win32` and `darwin`).
 */
export function normalizeProjectPathForCompare(
  targetPath: string,
  platform: NodeJS.Platform = process.platform
): string {
  const trimmed = targetPath.trim();
  if (!trimmed) return "";
  let candidate = trimmed;
  if (platform === process.platform) {
    candidate = resolve(candidate);
    try {
      candidate = (realpathSync.native ?? realpathSync)(candidate);
    } catch {
      // Directory may not exist yet (e.g. unit tests or unmounted volume); fall back to lexical path.
    }
  }
  if (platform === "win32") {
    let winCandidate = candidate.replace(/\//g, "\\");
    if (/^\\\\\?\\UNC\\/i.test(winCandidate)) winCandidate = `\\\\${winCandidate.slice(8)}`;
    else if (/^\\\\\?\\[A-Za-z]:\\/.test(winCandidate)) winCandidate = winCandidate.slice(4);
    const normalized = win32Path.normalize(winCandidate);
    const stripped = /^[A-Za-z]:\\+$/.test(normalized)
      ? `${normalized.slice(0, 2)}\\`
      : normalized.replace(/\\+$/, "");
    return stripped.toLowerCase();
  }
  const normalized = posixPath.normalize(candidate);
  const stripped = normalized.length > 1 ? normalized.replace(/\/+$/, "") : normalized;
  return platform === "darwin" ? stripped.toLowerCase() : stripped;
}

/**
 * Idempotently creates composite and partial SQLite scale indexes across fresh,
 * migrated, and backup-restored desktop databases.
 */
export function ensureScaleIndexes(db: DatabaseSync): void {
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_usage_events_session
      ON usage_events(session_id, created_at ASC);
    CREATE INDEX IF NOT EXISTS idx_task_runs_project
      ON scheduled_task_runs(project_id, started_at ASC);
    CREATE INDEX IF NOT EXISTS idx_sessions_project_order
      ON sessions(project_id, sort_order ASC, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_messages_created
      ON messages(created_at DESC, role);
  `);
  const hasRunningState = Boolean(
    db.prepare("SELECT 1 FROM pragma_table_info('sessions') WHERE name = 'running_state'").get()
  );
  if (hasRunningState) {
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_sessions_running
        ON sessions(updated_at DESC)
        WHERE running_state IS NOT NULL AND archived = 0;
    `);
  }
  const hasExternalMedia = Boolean(
    db.prepare("SELECT 1 FROM pragma_table_info('messages') WHERE name = 'has_external_media'").get()
  );
  if (hasExternalMedia) {
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_messages_external_media
        ON messages(id)
        WHERE has_external_media = 1;
    `);
  }
}

export interface FtsState {
  available: boolean;
  usesTrigram: boolean;
}

const txDepthMap = new WeakMap<DatabaseSync, number>();

export function runTransaction<T>(db: DatabaseSync, fn: () => T): T {
  const depth = txDepthMap.get(db) ?? 0;
  const savepoint = depth > 0 ? `veloom_sp_${depth}` : null;
  if (savepoint) {
    db.exec(`SAVEPOINT ${savepoint}`);
  } else {
    db.exec("BEGIN IMMEDIATE");
  }
  txDepthMap.set(db, depth + 1);
  try {
    const result = fn();
    if (savepoint) {
      db.exec(`RELEASE SAVEPOINT ${savepoint}`);
    } else {
      db.exec("COMMIT");
    }
    return result;
  } catch (error) {
    try {
      if (savepoint) {
        db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        db.exec(`RELEASE SAVEPOINT ${savepoint}`);
      } else {
        db.exec("ROLLBACK");
      }
    } catch {
      // Preserve root error if SQLite already auto-rolled back the transaction
    }
    throw error;
  } finally {
    if (depth === 0) txDepthMap.delete(db);
    else txDepthMap.set(db, depth);
  }
}

export function initFtsIndex(db: DatabaseSync): FtsState {
  ensureScaleIndexes(db);
  const state: FtsState = { available: false, usesTrigram: false };
  try {
    const existing = db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'messages_fts'")
      .get() as { sql?: string } | undefined;
    if (!existing) {
      try {
        db.exec(`
          CREATE VIRTUAL TABLE messages_fts USING fts5(
            message_id UNINDEXED,
            session_id UNINDEXED,
            project_id UNINDEXED,
            content,
            tokenize='trigram'
          );
        `);
        state.usesTrigram = true;
      } catch {
        db.exec(`
          CREATE VIRTUAL TABLE messages_fts USING fts5(
            message_id UNINDEXED,
            session_id UNINDEXED,
            project_id UNINDEXED,
            content,
            tokenize='unicode61'
          );
        `);
        state.usesTrigram = false;
      }
    } else {
      state.usesTrigram = Boolean(existing.sql && existing.sql.toLowerCase().includes("trigram"));
    }
    state.available = true;

    // One-time backfill if messages exist but FTS index is empty
    const ftsCountRow = db.prepare("SELECT COUNT(*) AS cnt FROM messages_fts").get() as { cnt: number };
    const msgCountRow = db.prepare("SELECT COUNT(*) AS cnt FROM messages").get() as { cnt: number };
    if (Number(ftsCountRow?.cnt ?? 0) === 0 && Number(msgCountRow?.cnt ?? 0) > 0) {
      db.exec(`
        INSERT INTO messages_fts (message_id, session_id, project_id, content)
        SELECT m.id, m.session_id, s.project_id, m.content
        FROM messages m
        JOIN sessions s ON s.id = m.session_id
        WHERE length(trim(COALESCE(m.content, ''), ' ' || char(9, 10, 13))) > 0;
      `);
    }
  } catch {
    state.available = false;
  }
  return state;
}

export const SCHEMA_V1_FINGERPRINT = "veloom-desktop-v1-baseline-and-legacy-columns";
export const SCHEMA_V2_FINGERPRINT = "veloom-desktop-v2-scheduled-triggers-and-cleanup";

export function applyBaselineSchemaAndLegacyColumns(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      path TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      last_opened_at TEXT NOT NULL,
      hidden INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS conversation_groups (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS project_org_prefs (
      project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
      grouped INTEGER NOT NULL DEFAULT 1,
      sort_mode TEXT NOT NULL DEFAULT 'updated',
      archive_filter TEXT NOT NULL DEFAULT 'hide'
    );

    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      provider_id TEXT NOT NULL,
      model_id TEXT,
      thought_level TEXT,
      mode_id TEXT,
      acp_session_id TEXT,
      title TEXT NOT NULL,
      group_id TEXT,
      pinned INTEGER NOT NULL DEFAULT 0,
      archived INTEGER NOT NULL DEFAULT 0,
      loom_reference_enabled INTEGER NOT NULL DEFAULT 0,
      linked_action_id TEXT,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      origin_message_id TEXT,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      thought TEXT NOT NULL DEFAULT '',
      tool_calls_json TEXT NOT NULL DEFAULT '[]',
      blocks_json TEXT NOT NULL DEFAULT '[]',
      has_external_media INTEGER NOT NULL DEFAULT 0,
      provider_id TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(project_id, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, created_at ASC);
    CREATE INDEX IF NOT EXISTS idx_groups_project ON conversation_groups(project_id, sort_order ASC);

    CREATE TABLE IF NOT EXISTS scheduled_tasks (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      cron TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      provider_id TEXT NOT NULL,
      model_id TEXT,
      thought_level TEXT,
      prompt TEXT NOT NULL,
      mindmap_path TEXT,
      doc_paths_json TEXT NOT NULL DEFAULT '[]',
      external_paths_json TEXT NOT NULL DEFAULT '[]',
      last_run_at TEXT,
      last_run_status TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS scheduled_mcp_read_grants (
      task_id TEXT NOT NULL REFERENCES scheduled_tasks(id) ON DELETE CASCADE,
      tool_key TEXT NOT NULL,
      PRIMARY KEY (task_id, tool_key)
    );

    CREATE TABLE IF NOT EXISTS scheduled_task_runs (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES scheduled_tasks(id) ON DELETE CASCADE,
      project_id TEXT NOT NULL,
      provider_id TEXT NOT NULL,
      status TEXT NOT NULL,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      summary TEXT NOT NULL DEFAULT '',
      output TEXT NOT NULL DEFAULT '',
      blocks_json TEXT NOT NULL DEFAULT '[]',
      error TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_tasks_project ON scheduled_tasks(project_id, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_task_runs_task ON scheduled_task_runs(task_id, started_at DESC);

    CREATE TABLE IF NOT EXISTS usage_events (
      id TEXT PRIMARY KEY,
      session_id TEXT,
      project_id TEXT,
      source TEXT NOT NULL DEFAULT 'chat',
      provider_id TEXT NOT NULL,
      model_id TEXT,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      thought_tokens INTEGER NOT NULL DEFAULT 0,
      cached_tokens INTEGER NOT NULL DEFAULT 0,
      total_tokens INTEGER NOT NULL DEFAULT 0,
      context_used INTEGER NOT NULL DEFAULT 0,
      context_size INTEGER NOT NULL DEFAULT 0,
      cost_amount REAL,
      cost_currency TEXT,
      cumulative_cost_session_id TEXT,
      cumulative_cost_amount REAL,
      tokens_reported INTEGER,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_usage_events_created ON usage_events(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_usage_events_project ON usage_events(project_id, created_at DESC);
  `);

  if (!db.prepare("SELECT 1 FROM pragma_table_info('projects') WHERE name = 'hidden'").get()) {
    db.exec("ALTER TABLE projects ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0");
  }

  const usageColumns = new Set(
    (db.prepare("PRAGMA table_info(usage_events)").all() as Array<{ name: string }>).map((col) => col.name)
  );
  if (!usageColumns.has("tokens_reported"))
    db.exec("ALTER TABLE usage_events ADD COLUMN tokens_reported INTEGER");
  if (!usageColumns.has("cumulative_cost_session_id")) {
    db.exec("ALTER TABLE usage_events ADD COLUMN cumulative_cost_session_id TEXT");
  }
  if (!usageColumns.has("cumulative_cost_amount")) {
    db.exec("ALTER TABLE usage_events ADD COLUMN cumulative_cost_amount REAL");
  }

  const cols = db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>;
  const colNames = new Set(cols.map((c) => c.name));
  if (!colNames.has("model_id")) db.exec("ALTER TABLE sessions ADD COLUMN model_id TEXT;");
  if (!colNames.has("thought_level")) db.exec("ALTER TABLE sessions ADD COLUMN thought_level TEXT;");
  if (!colNames.has("mode_id")) db.exec("ALTER TABLE sessions ADD COLUMN mode_id TEXT;");
  if (!colNames.has("group_id")) db.exec("ALTER TABLE sessions ADD COLUMN group_id TEXT;");
  if (!colNames.has("pinned")) db.exec("ALTER TABLE sessions ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;");
  if (!colNames.has("archived"))
    db.exec("ALTER TABLE sessions ADD COLUMN archived INTEGER NOT NULL DEFAULT 0;");
  if (!colNames.has("loom_reference_enabled")) {
    db.exec("ALTER TABLE sessions ADD COLUMN loom_reference_enabled INTEGER NOT NULL DEFAULT 0;");
  }
  if (!colNames.has("linked_action_id")) {
    db.exec("ALTER TABLE sessions ADD COLUMN linked_action_id TEXT;");
  }
  if (!colNames.has("sort_order")) {
    db.exec("ALTER TABLE sessions ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0;");
  }

  const msgCols = db.prepare("PRAGMA table_info(messages)").all() as Array<{ name: string }>;
  const msgColNames = new Set(msgCols.map((c) => c.name));
  if (!msgColNames.has("blocks_json")) {
    db.exec("ALTER TABLE messages ADD COLUMN blocks_json TEXT NOT NULL DEFAULT '[]';");
  }
  if (!msgColNames.has("attachments_json")) {
    db.exec("ALTER TABLE messages ADD COLUMN attachments_json TEXT NOT NULL DEFAULT '[]';");
  }
  if (!msgColNames.has("image_payloads_json")) {
    db.exec("ALTER TABLE messages ADD COLUMN image_payloads_json TEXT;");
  }
  if (!msgColNames.has("has_external_media")) {
    db.exec("ALTER TABLE messages ADD COLUMN has_external_media INTEGER NOT NULL DEFAULT 0;");
    db.exec(
      "UPDATE messages SET has_external_media = 1 WHERE image_payloads_json LIKE '%externalMediaPath%';"
    );
  }

  if (!msgColNames.has("origin_message_id")) {
    runTransaction(db, () => {
      db.exec(`
        ALTER TABLE messages ADD COLUMN origin_message_id TEXT;
        CREATE INDEX idx_message_origin_migration ON messages(created_at, role);
        WITH matched AS MATERIALIZED (
          SELECT copy.id AS copy_id, min(original.id) AS origin_id
          FROM messages copy
          JOIN sessions branch ON branch.id = copy.session_id
          JOIN messages original ON original.created_at = copy.created_at AND original.role = copy.role
              AND original.rowid < copy.rowid AND original.session_id <> copy.session_id
              AND original.content = copy.content AND original.thought = copy.thought
              AND original.tool_calls_json = copy.tool_calls_json AND original.blocks_json = copy.blocks_json
              AND original.attachments_json = copy.attachments_json AND original.image_payloads_json IS copy.image_payloads_json
              AND original.provider_id IS copy.provider_id
          JOIN sessions parent ON parent.id = original.session_id AND parent.project_id = branch.project_id
          WHERE original.created_at >= parent.created_at AND parent.created_at <= branch.created_at
            AND (copy.created_at < branch.created_at
                 OR (copy.created_at = branch.created_at AND branch.title LIKE '%（分支）'))
          GROUP BY copy.id HAVING count(*) = 1
        )
        UPDATE messages SET origin_message_id = matched.origin_id FROM matched WHERE messages.id = matched.copy_id;
        DROP INDEX idx_message_origin_migration;
      `);
    });
  }

  const taskColumns = new Set(
    (db.prepare("PRAGMA table_info(scheduled_tasks)").all() as Array<{ name: string }>).map((col) => col.name)
  );
  for (const column of [
    "permissions_json",
    "loom_json",
    "dingtalk_json",
    "schedule_since",
    "last_scheduled_at",
    "collection_cursor",
    "collection_pending_until",
  ]) {
    if (!taskColumns.has(column)) db.exec(`ALTER TABLE scheduled_tasks ADD COLUMN ${column} TEXT`);
  }

  const runColumns = db.prepare("PRAGMA table_info(scheduled_task_runs)").all() as Array<{ name: string }>;
  if (!runColumns.some((col) => col.name === "scheduled_at")) {
    db.exec("ALTER TABLE scheduled_task_runs ADD COLUMN scheduled_at TEXT");
  }
}

export function applyScheduledTaskTriggersAndCleanup(db: DatabaseSync): void {
  db.exec(`CREATE INDEX IF NOT EXISTS idx_usage_session_cost
    ON usage_events(provider_id, cumulative_cost_session_id, cost_currency, cumulative_cost_amount)
    WHERE cumulative_cost_session_id IS NOT NULL`);
  // Saving a task's configuration or disabling it revokes its connector grants in the same transaction.
  db.exec(`CREATE TRIGGER IF NOT EXISTS revoke_scheduled_read_grants
    AFTER UPDATE OF prompt, permissions_json, enabled ON scheduled_tasks
    BEGIN DELETE FROM scheduled_mcp_read_grants WHERE task_id = NEW.id; END`);
  db.exec(
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_task_run_slot ON scheduled_task_runs(task_id, scheduled_at)"
  );
  db.prepare(`UPDATE scheduled_tasks SET enabled = 0
    WHERE dingtalk_json IS NULL AND prompt LIKE '使用本机 dws CLI（结合 dingtalk-* 技能）汇总我今天的重点待办、AI 听记摘要与关键群聊结论%'`).run();
}

export function indexMessageFts(
  db: DatabaseSync,
  fts: FtsState,
  messageId: string,
  sessionId: string,
  content: string
): void {
  if (!fts.available || !content.trim()) return;
  try {
    const sess = db.prepare("SELECT project_id FROM sessions WHERE id = ?").get(sessionId) as
      | { project_id?: string }
      | undefined;
    if (!sess?.project_id) return;
    db.prepare(
      "INSERT INTO messages_fts (message_id, session_id, project_id, content) VALUES (?, ?, ?, ?)"
    ).run(messageId, sessionId, sess.project_id, content);
  } catch (error) {
    veloomLogger.warn("db-fts", "FTS 索引写入失败", { messageId, sessionId, error });
  }
}

export function deleteMessageFtsByIds(db: DatabaseSync, fts: FtsState, messageIds: string[]): void {
  if (!fts.available || messageIds.length === 0) return;
  try {
    const stmt = db.prepare("DELETE FROM messages_fts WHERE message_id = ?");
    for (const id of messageIds) stmt.run(id);
  } catch (error) {
    veloomLogger.warn("db-fts", "FTS 按消息批量删除失败", { count: messageIds.length, error });
  }
}

export function deleteSessionFts(db: DatabaseSync, fts: FtsState, sessionId: string): void {
  if (!fts.available) return;
  try {
    db.prepare("DELETE FROM messages_fts WHERE session_id = ?").run(sessionId);
  } catch (error) {
    veloomLogger.warn("db-fts", "FTS 按会话清理失败", { sessionId, error });
  }
}

export function deleteSessionAuxiliaryRows(db: DatabaseSync, sessionId: string): void {
  for (const tbl of ["turn_checkpoints", "turn_effect_receipts", "artifact_lineage", "egress_ledger"]) {
    db.prepare(`DELETE FROM ${tbl} WHERE session_id = ?`).run(sessionId);
  }
}

export function pruneOldScheduledTaskRuns(db: DatabaseSync, olderThanDays = 30): number {
  const cutoff = new Date(Date.now() - Math.max(1, olderThanDays) * 24 * 60 * 60 * 1000).toISOString();
  const res = db
    .prepare(`DELETE FROM scheduled_task_runs WHERE status != 'running' AND started_at < ?
      AND NOT (status = 'partial' AND replication_json IS NOT NULL)`)
    .run(cutoff);
  try {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } catch {
    // ignore if DB is busy
  }
  return Number(res.changes ?? 0);
}
