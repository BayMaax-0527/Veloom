import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import {
  applyBaselineSchemaAndLegacyColumns,
  applyScheduledTaskTriggersAndCleanup,
  type FtsState,
  initFtsIndex,
  runTransaction,
  SCHEMA_V1_FINGERPRINT,
  SCHEMA_V2_FINGERPRINT,
} from "./DatabaseSchema.js";
import { chatSurfaceSchema } from "./SurfaceStorage.js";
import { veloomLogger } from "./VeloomLogger.js";

export interface DesktopMigrationStep {
  version: number;
  name: string;
  checksumSource: string;
  up: (db: DatabaseSync) => void;
}

export interface AppliedMigrationRecord {
  version: number;
  name: string;
  checksum: string;
  appliedAt: string;
}

export interface MigrationRunOptions {
  dbPath?: string;
  steps?: readonly DesktopMigrationStep[];
  maxBackups?: number;
}

export interface MigrationRunReport {
  fromVersion: number;
  toVersion: number;
  appliedVersions: number[];
  backupPath: string | null;
}

const SCHEMA_MIGRATIONS_DDL = `
  CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    checksum TEXT NOT NULL,
    applied_at TEXT NOT NULL
  );
`;

const PHASE2_BRANCH_AND_SEARCH_SCHEMA_FP =
  "phase2_v4:sessions(parent_session_id,parent_message_id,branch_origin_message_id,branch_model_label)+usage_events(search_count)";

function applyPhase2BranchAndSearchSchema(db: DatabaseSync): void {
  const hasColumn = (table: string, col: string): boolean => {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    return cols.some((c) => c.name === col);
  };
  if (!hasColumn("sessions", "parent_session_id")) {
    db.exec("ALTER TABLE sessions ADD COLUMN parent_session_id TEXT");
  }
  if (!hasColumn("sessions", "parent_message_id")) {
    db.exec("ALTER TABLE sessions ADD COLUMN parent_message_id TEXT");
  }
  if (!hasColumn("sessions", "branch_origin_message_id")) {
    db.exec("ALTER TABLE sessions ADD COLUMN branch_origin_message_id TEXT");
  }
  if (!hasColumn("sessions", "branch_model_label")) {
    db.exec("ALTER TABLE sessions ADD COLUMN branch_model_label TEXT");
  }
  db.exec("CREATE INDEX IF NOT EXISTS idx_sessions_parent_session ON sessions(parent_session_id)");
  if (!hasColumn("usage_events", "search_count")) {
    db.exec("ALTER TABLE usage_events ADD COLUMN search_count INTEGER NOT NULL DEFAULT 0");
  }
}

const conversationScopeSchema = `
  ALTER TABLE sessions ADD COLUMN history_scope_json TEXT;
  UPDATE sessions SET history_scope_json = json_object(
    'stream',lower(hex(randomblob(16))), 'recipient','unverified',
    'provider',provider_id,'model',model_id,'exclude',json_array(),'materials',json_object()
  ) WHERE EXISTS (SELECT 1 FROM messages WHERE session_id=sessions.id);
`;

function applyConversationScopeSchema(db: DatabaseSync): void {
  const cols = db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name?: string }>;
  if (!cols.some((c) => c.name === "history_scope_json")) {
    db.exec("ALTER TABLE sessions ADD COLUMN history_scope_json TEXT");
  }
  db.exec(`
    UPDATE sessions SET history_scope_json = json_object(
      'stream',lower(hex(randomblob(16))), 'recipient','unverified',
      'provider',provider_id,'model',model_id,'exclude',json_array(),'materials',json_object()
    )
    WHERE history_scope_json IS NULL
      AND EXISTS (SELECT 1 FROM messages WHERE session_id=sessions.id);
  `);
}

const usageMultiCurrencySchema = `
  CREATE TABLE IF NOT EXISTS usage_breakdowns (
    usage_id TEXT PRIMARY KEY REFERENCES usage_events(id) ON DELETE CASCADE,
    charges TEXT NOT NULL
  );
`;

const SESSION_RUNTIME_STATE_SCHEMA_FP =
  "session_runtime_state_v7:sessions(plan_mode,running_state,active_goal_json)";

function applySessionRuntimeStateSchema(db: DatabaseSync): void {
  const cols = new Set(
    (db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name?: string }>).map((c) =>
      String(c.name ?? "")
    )
  );
  if (!cols.has("plan_mode")) {
    db.exec("ALTER TABLE sessions ADD COLUMN plan_mode INTEGER NOT NULL DEFAULT 0");
  }
  if (!cols.has("running_state")) {
    db.exec("ALTER TABLE sessions ADD COLUMN running_state TEXT");
  }
  if (!cols.has("active_goal_json")) {
    db.exec("ALTER TABLE sessions ADD COLUMN active_goal_json TEXT");
  }
}

const USAGE_STAGE_TELEMETRY_SCHEMA_FP =
  "usage_stage_telemetry_v8:usage_events(turn_id,actor_kind,cost_estimated,ttft_ms,tool_duration_ms,approval_wait_ms,mcp_connect_ms)";

function applyUsageStageTelemetrySchema(db: DatabaseSync): void {
  const cols = new Set(
    (db.prepare("PRAGMA table_info(usage_events)").all() as Array<{ name?: string }>).map((c) =>
      String(c.name ?? "")
    )
  );
  const addCol = (name: string, ddl: string) => {
    if (!cols.has(name)) db.exec(`ALTER TABLE usage_events ADD COLUMN ${name} ${ddl}`);
  };
  addCol("turn_id", "TEXT");
  addCol("actor_kind", "TEXT");
  addCol("cost_estimated", "INTEGER NOT NULL DEFAULT 0");
  addCol("ttft_ms", "INTEGER");
  addCol("tool_duration_ms", "INTEGER");
  addCol("approval_wait_ms", "INTEGER");
  addCol("mcp_connect_ms", "INTEGER");
}

const TURN_CHECKPOINTS_AND_RECEIPTS_DDL = `
  CREATE TABLE IF NOT EXISTS turn_checkpoints (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    turn_id TEXT,
    anchor_message_id TEXT,
    file_path TEXT NOT NULL,
    pre_blob_sha256 TEXT,
    existed_before INTEGER NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_turn_checkpoints_session_anchor
    ON turn_checkpoints(session_id, anchor_message_id);
  CREATE TABLE IF NOT EXISTS turn_effect_receipts (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    turn_id TEXT,
    tool_call_id TEXT,
    tool_name TEXT NOT NULL,
    effect_key TEXT,
    status TEXT NOT NULL,
    summary TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_turn_effect_receipts_session_turn
    ON turn_effect_receipts(session_id, turn_id);
`;

const EGRESS_AND_LINEAGE_DDL = `
  CREATE TABLE IF NOT EXISTS egress_ledger (
    id TEXT PRIMARY KEY,
    session_id TEXT,
    turn_id TEXT,
    provider_id TEXT,
    model_id TEXT,
    endpoint_origin TEXT,
    local_path TEXT,
    scope_summary TEXT,
    pii_shield_count INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_egress_ledger_session_created
    ON egress_ledger(session_id, created_at);
  CREATE TABLE IF NOT EXISTS artifact_lineage (
    id TEXT PRIMARY KEY,
    session_id TEXT,
    turn_id TEXT,
    output_path TEXT NOT NULL,
    output_revision TEXT,
    source_path TEXT NOT NULL,
    source_revision TEXT,
    source_range TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_artifact_lineage_output
    ON artifact_lineage(output_path);
  CREATE INDEX IF NOT EXISTS idx_artifact_lineage_session
    ON artifact_lineage(session_id);
`;

export const DESKTOP_MIGRATIONS: readonly DesktopMigrationStep[] = [
  {
    version: 1,
    name: "baseline_schema_and_legacy_columns",
    checksumSource: SCHEMA_V1_FINGERPRINT,
    up: applyBaselineSchemaAndLegacyColumns,
  },
  {
    version: 2,
    name: "scheduled_task_triggers_and_cleanup",
    checksumSource: SCHEMA_V2_FINGERPRINT,
    up: applyScheduledTaskTriggersAndCleanup,
  },
  {
    version: 3,
    name: "local_surface_states",
    checksumSource: chatSurfaceSchema,
    up: (db) => db.exec(chatSurfaceSchema),
  },
  {
    version: 4,
    name: "phase2_branch_links_and_search_usage",
    checksumSource: PHASE2_BRANCH_AND_SEARCH_SCHEMA_FP,
    up: applyPhase2BranchAndSearchSchema,
  },
  {
    version: 5,
    name: "conversation_history_scope",
    checksumSource: conversationScopeSchema,
    up: applyConversationScopeSchema,
  },
  {
    version: 6,
    name: "usage_multi_currency_breakdowns",
    checksumSource: usageMultiCurrencySchema,
    up(db) {
      db.exec(usageMultiCurrencySchema);
    },
  },
  {
    version: 7,
    name: "session_runtime_state",
    checksumSource: SESSION_RUNTIME_STATE_SCHEMA_FP,
    up: applySessionRuntimeStateSchema,
  },
  {
    version: 8,
    name: "usage_stage_telemetry_and_estimated_cost",
    checksumSource: USAGE_STAGE_TELEMETRY_SCHEMA_FP,
    up: applyUsageStageTelemetrySchema,
  },
  {
    version: 9,
    name: "turn_checkpoints_and_effect_receipts",
    checksumSource: TURN_CHECKPOINTS_AND_RECEIPTS_DDL,
    up: (db) => db.exec(TURN_CHECKPOINTS_AND_RECEIPTS_DDL),
  },
  {
    version: 10,
    name: "egress_ledger_and_artifact_lineage",
    checksumSource: EGRESS_AND_LINEAGE_DDL,
    up: (db) => db.exec(EGRESS_AND_LINEAGE_DDL),
  },
  {
    version: 11,
    name: "scheduled_replication",
    checksumSource: "scheduled_tasks(selected_skill_id TEXT)+scheduled_task_runs(replication_json TEXT)",
    up: (db) => {
      for (const [table, column] of [
        ["scheduled_tasks", "selected_skill_id"],
        ["scheduled_task_runs", "replication_json"],
      ]) {
        if (
          !db
            .prepare(`PRAGMA table_info(${table})`)
            .all()
            .some((c) => c.name === column)
        )
          db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`);
      }
    },
  },
  {
    version: 12,
    name: "auxiliary_tables_created_at_indexes",
    checksumSource:
      "idx_turn_checkpoints_created+idx_turn_effect_receipts_created+idx_egress_ledger_created+idx_artifact_lineage_created",
    up: (db) => {
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_turn_checkpoints_created ON turn_checkpoints(created_at);
        CREATE INDEX IF NOT EXISTS idx_turn_effect_receipts_created ON turn_effect_receipts(created_at);
        CREATE INDEX IF NOT EXISTS idx_egress_ledger_created ON egress_ledger(created_at);
        CREATE INDEX IF NOT EXISTS idx_artifact_lineage_created ON artifact_lineage(created_at);
      `);
    },
  },
];

export function computeMigrationChecksum(source: string): string {
  return createHash("sha256").update(source, "utf8").digest("hex");
}

function hasExistingUserTables(db: DatabaseSync): boolean {
  const row = db
    .prepare(
      "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' LIMIT 1"
    )
    .get() as { present?: number } | undefined;
  return Boolean(row?.present);
}

function hasMigrationsTable(db: DatabaseSync): boolean {
  const row = db
    .prepare(
      "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations' LIMIT 1"
    )
    .get() as { present?: number } | undefined;
  return Boolean(row?.present);
}

export function getAppliedMigrations(db: DatabaseSync): AppliedMigrationRecord[] {
  if (!hasMigrationsTable(db)) return [];
  const rows = db
    .prepare("SELECT version, name, checksum, applied_at FROM schema_migrations ORDER BY version ASC")
    .all() as Array<{ version: number; name: string; checksum: string; applied_at: string }>;
  return rows.map((row) => ({
    version: Number(row.version),
    name: String(row.name),
    checksum: String(row.checksum),
    appliedAt: String(row.applied_at),
  }));
}

export function getDatabaseUserVersion(db: DatabaseSync): number {
  const row = db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined;
  return Number(row?.user_version ?? 0);
}

export function getMigrationBackupDir(dbPath: string): string {
  return join(dirname(dbPath), "backups", "migrations");
}

function parseBackupSortKey(name: string): { version: number; stamp: string } {
  const m = /^veloom-pre-v(\d+)-(.+)\.sqlite$/.exec(name);
  return { version: m ? Number(m[1]) : 0, stamp: m?.[2] ?? name };
}

export async function pruneMigrationBackups(backupDir: string, maxBackups = 5): Promise<number> {
  if (!existsSync(backupDir) || maxBackups < 1) return 0;
  const entries = readdirSync(backupDir)
    .filter((name) => /^veloom-pre-v\d+-.+\.sqlite$/.test(name))
    .sort((a, b) => {
      const ka = parseBackupSortKey(a);
      const kb = parseBackupSortKey(b);
      return ka.stamp.localeCompare(kb.stamp) || ka.version - kb.version || a.localeCompare(b);
    });
  if (entries.length <= maxBackups) return 0;

  const toPrune = entries.slice(0, entries.length - maxBackups);
  let trashed = 0;
  for (const name of toPrune) {
    const mainFile = join(backupDir, name);
    await moveToSystemTrash(mainFile).catch((error) => {
      veloomLogger.warn("db-migration", "清理过期迁移备份失败", { path: mainFile, error });
    });
    for (const suffix of ["-wal", "-shm"]) {
      const sidecar = `${mainFile}${suffix}`;
      if (existsSync(sidecar)) {
        await moveToSystemTrash(sidecar).catch(() => {});
      }
    }
    trashed += 1;
  }
  return trashed;
}

function backupDatabaseBeforeMigration(
  db: DatabaseSync,
  dbPath: string,
  fromVersion: number,
  toVersion: number,
  maxBackups: number
): string | null {
  if (!dbPath || dbPath === ":memory:" || !existsSync(dbPath)) return null;
  try {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  } catch (error) {
    veloomLogger.warn("db-migration", "迁移前 WAL checkpoint 跳过", { error });
  }

  const backupDir = getMigrationBackupDir(dbPath);
  mkdirSync(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  let candidate = join(backupDir, `veloom-pre-v${toVersion}-${stamp}.sqlite`);
  let seq = 1;
  while (existsSync(candidate)) {
    candidate = join(backupDir, `veloom-pre-v${toVersion}-${stamp}-${seq}.sqlite`);
    seq += 1;
  }

  // Prefer SQLite atomic VACUUM INTO for a self-contained snapshot without separate -wal/-shm files.
  let usedVacuumInto = false;
  try {
    const escaped = candidate.replaceAll("'", "''");
    db.exec(`VACUUM INTO '${escaped}';`);
    usedVacuumInto = existsSync(candidate);
  } catch (error) {
    veloomLogger.warn("db-migration", "VACUUM INTO 不可用，回退到文件复制热备", { error });
  }
  if (!usedVacuumInto) {
    copyFileSync(dbPath, candidate);
    const walPath = `${dbPath}-wal`;
    if (existsSync(walPath)) {
      try {
        if (statSync(walPath).size > 0) {
          copyFileSync(walPath, `${candidate}-wal`);
        }
      } catch {
        // ignore transient wal stat race after truncate checkpoint
      }
    }
  }

  veloomLogger.info("db-migration", "数据库升级前已创建自动热备份", {
    backupPath: candidate,
    fromVersion,
    toVersion,
  });

  void pruneMigrationBackups(backupDir, maxBackups).catch(() => {});
  return candidate;
}

/**
 * Executes pending desktop SQLite schema migrations transactionally with
 * SHA-256 checksums, PRAGMA user_version tracking, and automatic pre-migration
 * hot-backups for existing on-disk databases.
 */
export function runDesktopMigrations(
  db: DatabaseSync,
  options: MigrationRunOptions = {}
): MigrationRunReport {
  const steps = [...(options.steps ?? DESKTOP_MIGRATIONS)].sort((a, b) => a.version - b.version);
  if (steps.length === 0) {
    const ver = getDatabaseUserVersion(db);
    return { fromVersion: ver, toVersion: ver, appliedVersions: [], backupPath: null };
  }

  for (let i = 1; i < steps.length; i += 1) {
    if (steps[i]!.version <= steps[i - 1]!.version) {
      throw new Error(`数据库迁移版本号不合法或重复：v${steps[i]!.version}`);
    }
  }

  const hadUserTables = hasExistingUserTables(db);
  const applied = getAppliedMigrations(db);
  const appliedMap = new Map(applied.map((row) => [row.version, row]));
  const maxAppliedVersion = applied.length > 0 ? applied[applied.length - 1]!.version : 0;
  const latestVersion = steps[steps.length - 1]!.version;

  if (maxAppliedVersion > latestVersion) {
    throw new Error(
      `数据库结构版本（v${maxAppliedVersion}）高于当前应用支持版本（v${latestVersion}），已拒绝打开以保护数据`
    );
  }

  for (const step of steps) {
    const existing = appliedMap.get(step.version);
    if (!existing) continue;
    const expectedChecksum = computeMigrationChecksum(step.checksumSource);
    if (existing.checksum !== expectedChecksum) {
      veloomLogger.warn("db-migration", "已执行迁移校验和与当前定义不一致", {
        version: step.version,
        name: step.name,
        recordedChecksum: existing.checksum,
        expectedChecksum,
      });
    }
  }

  const pending = steps.filter((step) => !appliedMap.has(step.version));
  if (pending.length === 0) {
    if (getDatabaseUserVersion(db) !== latestVersion) {
      db.exec(`PRAGMA user_version = ${latestVersion}`);
    }
    return {
      fromVersion: maxAppliedVersion,
      toVersion: maxAppliedVersion,
      appliedVersions: [],
      backupPath: null,
    };
  }

  let backupPath: string | null = null;
  if (hadUserTables && options.dbPath && options.dbPath !== ":memory:") {
    backupPath = backupDatabaseBeforeMigration(
      db,
      options.dbPath,
      maxAppliedVersion,
      // A batch snapshot precedes the first pending step, even across several upgrades.
      pending[0]!.version,
      options.maxBackups ?? 5
    );
  }

  db.exec(SCHEMA_MIGRATIONS_DDL);

  const insertMigration = db.prepare(
    "INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)"
  );
  const appliedVersions: number[] = [];

  for (const step of pending) {
    const checksum = computeMigrationChecksum(step.checksumSource);
    const appliedAt = new Date().toISOString();
    try {
      runTransaction(db, () => {
        step.up(db);
        insertMigration.run(step.version, step.name, checksum, appliedAt);
        db.exec(`PRAGMA user_version = ${step.version}`);
      });
      appliedVersions.push(step.version);
      veloomLogger.info("db-migration", `已应用数据库迁移 v${step.version}: ${step.name}`, {
        version: step.version,
        name: step.name,
        checksum: checksum.slice(0, 12),
      });
    } catch (error) {
      veloomLogger.error("db-migration", `数据库迁移 v${step.version} (${step.name}) 失败并已回滚`, {
        version: step.version,
        name: step.name,
        backupPath,
        error,
      });
      throw error;
    }
  }

  return {
    fromVersion: maxAppliedVersion,
    toVersion: appliedVersions[appliedVersions.length - 1] ?? maxAppliedVersion,
    appliedVersions,
    backupPath,
  };
}

export function migrateDatabase(db: DatabaseSync, dbPath?: string): FtsState {
  runDesktopMigrations(db, { dbPath });
  return initFtsIndex(db);
}
