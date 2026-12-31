import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { BackupConversationScope } from "@veloom/shared/Types.js";
import { redactSensitiveText } from "./BackupConfig.js";
import { copyProjectHistory } from "./BackupIdentity.js";
import { normalizeProjectPathForCompare } from "./DatabaseSchema.js";
import { hydrateImagePayloads } from "./StorageHygiene.js";

export type BackupValue = string | number | null | { base64: string } | { int64: string };
export type BackupRow = Record<string, BackupValue>;
export type BackupTables = Record<string, BackupRow[]>;

export interface BackupSnapshot {
  projectId?: string;
  projectName?: string;
  projectPath?: string;
  tables: BackupTables;
}

export const REQUIRED_WORKSPACE_TABLES = ["projects", "scheduled_tasks"] as const;

export const OPTIONAL_WORKSPACE_TABLES = [
  "conversation_groups",
  "project_org_prefs",
  "scheduled_mcp_read_grants",
  "scheduled_task_runs",
  "sessions",
  "messages",
  "surface_states",
  "usage_events",
  "usage_breakdowns",
  "turn_checkpoints",
  "turn_effect_receipts",
  "egress_ledger",
  "artifact_lineage",
] as const;

/** Strictly ordered in FK dependency order so `PRAGMA foreign_keys=ON` always succeeds. */
export const WORKSPACE_TABLES_ORDERED: string[] = [
  "projects",
  "conversation_groups",
  "project_org_prefs",
  "scheduled_tasks",
  "scheduled_mcp_read_grants",
  "scheduled_task_runs",
  "sessions",
  "messages",
  "surface_states",
  "usage_events",
  "usage_breakdowns",
  "turn_checkpoints",
  "turn_effect_receipts",
  "egress_ledger",
  "artifact_lineage",
];

export function serializeBackupRow(row: Record<string, unknown>): BackupRow {
  return Object.fromEntries(
    Object.entries(row).map(([key, value]) => [
      key,
      value instanceof Uint8Array
        ? { base64: Buffer.from(value).toString("base64") }
        : typeof value === "bigint"
          ? { int64: value.toString() }
          : (value as BackupValue),
    ])
  );
}

const SENSITIVE_JSON_KEY_RE =
  /(?:apikey|password|passwd|token|secret|privatekey|authorization|cookie|codeverifier|clientsecret|xgoogapikey|xapikey)/;

export function redactField(row: BackupRow, field: string): void {
  if (typeof row[field] === "string" && row[field]) {
    row[field] = redactSensitiveText(row[field] as string);
  }
}

function redactJsonValueForBackup(value: unknown, depth = 0): unknown {
  if (depth > 64) return "[REDACTED]";
  if (typeof value === "string") return redactSensitiveText(value);
  if (Array.isArray(value)) return value.map((item) => redactJsonValueForBackup(item, depth + 1));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      const normalized = key.replace(/[_-]/g, "").toLowerCase();
      if (typeof child === "string" && SENSITIVE_JSON_KEY_RE.test(normalized)) {
        out[key] = "[REDACTED]";
      } else {
        out[key] = redactJsonValueForBackup(child, depth + 1);
      }
    }
    return out;
  }
  return value;
}

export function redactJsonField(row: BackupRow, field: string): void {
  const raw = row[field];
  if (typeof raw !== "string" || !raw) return;
  try {
    const parsed: unknown = JSON.parse(raw);
    row[field] = JSON.stringify(redactJsonValueForBackup(parsed));
  } catch {
    row[field] = redactSensitiveText(raw);
  }
}

export function sanitizeMessageRowForBackup(
  root: string,
  raw: Record<string, unknown>,
  unredacted: boolean
): BackupRow {
  const serialized = serializeBackupRow(raw);
  if (!unredacted) {
    redactField(serialized, "content");
    redactField(serialized, "thought");
    redactJsonField(serialized, "attachments_json");
    redactJsonField(serialized, "tool_calls_json");
    redactJsonField(serialized, "blocks_json");
  }
  if (typeof serialized.image_payloads_json === "string") {
    serialized.image_payloads_json = hydrateImagePayloads(root, serialized.image_payloads_json);
  }
  return serialized;
}

export function exportSupplementaryTables(
  db: DatabaseSync,
  present: ReadonlySet<string>,
  tables: BackupTables,
  options: {
    scope: BackupConversationScope;
    unredacted: boolean;
    projectId?: string;
  }
): void {
  const { scope, unredacted, projectId } = options;
  const taskIds = new Set(
    (tables.scheduled_tasks ?? []).map((r) => (typeof r.id === "string" ? r.id : "")).filter(Boolean)
  );
  const sessionIds = new Set(
    (tables.sessions ?? []).map((r) => (typeof r.id === "string" ? r.id : "")).filter(Boolean)
  );
  const messageIds = new Set(
    (tables.messages ?? []).map((r) => (typeof r.id === "string" ? r.id : "")).filter(Boolean)
  );

  // scheduled_task_runs (FK -> scheduled_tasks.id)
  if (present.has("scheduled_task_runs") && taskIds.size > 0) {
    const rawRuns = projectId
      ? db.prepare("SELECT * FROM scheduled_task_runs WHERE project_id = ?").all(projectId)
      : db.prepare("SELECT * FROM scheduled_task_runs").all();
    tables.scheduled_task_runs = rawRuns
      .map((r) => serializeBackupRow(r as Record<string, unknown>))
      .filter((r) => typeof r.task_id === "string" && taskIds.has(r.task_id))
      .map((r) => {
        if (!unredacted) {
          redactField(r, "summary");
          redactField(r, "output");
          redactJsonField(r, "blocks_json");
          redactJsonField(r, "replication_json");
          redactField(r, "error");
        }
        return r;
      });
  } else {
    tables.scheduled_task_runs = [];
  }

  // surface_states (FK -> messages.id)
  if (present.has("surface_states") && messageIds.size > 0) {
    const rawSurfaces = db.prepare("SELECT * FROM surface_states").all();
    tables.surface_states = rawSurfaces
      .map((r) => serializeBackupRow(r as Record<string, unknown>))
      .filter((r) => typeof r.owner_id === "string" && messageIds.has(r.owner_id));
    if (!unredacted) for (const pane of tables.surface_states) redactJsonField(pane, "changes");
  } else {
    tables.surface_states = [];
  }

  // usage_events & usage_breakdowns (FK -> usage_events.id)
  if (present.has("usage_events")) {
    const rawUsage = projectId
      ? db.prepare("SELECT * FROM usage_events WHERE project_id = ?").all(projectId)
      : db.prepare("SELECT * FROM usage_events").all();
    tables.usage_events = rawUsage
      .map((r) => serializeBackupRow(r as Record<string, unknown>))
      .filter((r) => {
        if (!projectId) return true;
        if (r.project_id === projectId && r.session_id == null) return true;
        return typeof r.session_id === "string" && sessionIds.has(r.session_id);
      });
  } else {
    tables.usage_events = [];
  }

  const usageIds = new Set(
    (tables.usage_events ?? []).map((r) => (typeof r.id === "string" ? r.id : "")).filter(Boolean)
  );
  if (present.has("usage_breakdowns") && usageIds.size > 0) {
    tables.usage_breakdowns = db
      .prepare("SELECT * FROM usage_breakdowns")
      .all()
      .map((r) => serializeBackupRow(r as Record<string, unknown>))
      .filter((r) => typeof r.usage_id === "string" && usageIds.has(r.usage_id));
  } else {
    tables.usage_breakdowns = [];
  }

  // Session-linked telemetry / continuity / lineage tables
  const includeRowForSession = (sessionId: unknown): boolean => {
    if (projectId) return typeof sessionId === "string" && sessionIds.has(sessionId);
    if (scope === "all") return true;
    if (scope === "none") return false;
    return (
      sessionId === null ||
      sessionId === undefined ||
      (typeof sessionId === "string" && sessionIds.has(sessionId))
    );
  };

  if (present.has("turn_checkpoints")) {
    tables.turn_checkpoints = db
      .prepare("SELECT * FROM turn_checkpoints")
      .all()
      .map((r) => serializeBackupRow(r as Record<string, unknown>))
      .filter((r) => includeRowForSession(r.session_id));
  } else {
    tables.turn_checkpoints = [];
  }

  if (present.has("turn_effect_receipts")) {
    tables.turn_effect_receipts = db
      .prepare("SELECT * FROM turn_effect_receipts")
      .all()
      .map((r) => serializeBackupRow(r as Record<string, unknown>))
      .filter((r) => includeRowForSession(r.session_id))
      .map((r) => {
        if (!unredacted) redactField(r, "summary");
        return r;
      });
  } else {
    tables.turn_effect_receipts = [];
  }

  if (present.has("egress_ledger")) {
    tables.egress_ledger = db
      .prepare("SELECT * FROM egress_ledger")
      .all()
      .map((r) => serializeBackupRow(r as Record<string, unknown>))
      .filter((r) => includeRowForSession(r.session_id))
      .map((r) => {
        if (!unredacted) redactField(r, "scope_summary");
        return r;
      });
  } else {
    tables.egress_ledger = [];
  }

  if (present.has("artifact_lineage")) {
    tables.artifact_lineage = db
      .prepare("SELECT * FROM artifact_lineage")
      .all()
      .map((r) => serializeBackupRow(r as Record<string, unknown>))
      .filter((r) => includeRowForSession(r.session_id));
  } else {
    tables.artifact_lineage = [];
  }
}

export function filterScheduledTaskChildren(tables: BackupTables): void {
  const keptTaskIds = new Set(
    (tables.scheduled_tasks ?? []).map((row) => (typeof row.id === "string" ? row.id : "")).filter(Boolean)
  );
  if (Array.isArray(tables.scheduled_mcp_read_grants)) {
    tables.scheduled_mcp_read_grants = tables.scheduled_mcp_read_grants.filter(
      (row) => typeof row.task_id === "string" && keptTaskIds.has(row.task_id)
    );
  }
  if (Array.isArray(tables.scheduled_task_runs)) {
    tables.scheduled_task_runs = tables.scheduled_task_runs.filter(
      (row) => typeof row.task_id === "string" && keptTaskIds.has(row.task_id)
    );
  }
}

/**
 * Rewrites a single-project backup snapshot to bind cleanly onto `targetProjectPath`
 * (and, if the destination DB already has a project at that path with a different ID,
 * remaps all child foreign keys to that local project ID so restore merges losslessly).
 */
export function prepareProjectSnapshotForRestore(
  db: DatabaseSync,
  snapshot: BackupSnapshot,
  targetProjectPath?: string
): BackupTables {
  const rawTables = snapshot.tables;
  const projectRows = Array.isArray(rawTables.projects) ? rawTables.projects : [];
  if (projectRows.length !== 1) return rawTables;

  const incomingProj = projectRows[0]!;
  const incomingId = typeof incomingProj.id === "string" ? incomingProj.id : "";
  const effectivePath =
    targetProjectPath && targetProjectPath.trim()
      ? targetProjectPath.trim()
      : String(incomingProj.path ?? "");

  const existingRows = db.prepare("SELECT id, path, name FROM projects").all() as Array<{
    id: string;
    name: string;
    path: string;
  }>;
  const targetKey = normalizeProjectPathForCompare(effectivePath);
  const localByPath = existingRows.find((r) => normalizeProjectPathForCompare(r.path) === targetKey);
  const resolvedPath = localByPath ? localByPath.path : effectivePath;
  const relocated = targetKey !== normalizeProjectPathForCompare(String(incomingProj.path ?? ""));
  const idCollidesOnOtherPath = existingRows.some(
    (r) => r.id === incomingId && normalizeProjectPathForCompare(r.path) !== targetKey
  );
  const targetId = localByPath?.id ?? (relocated || idCollidesOnOtherPath ? randomUUID() : incomingId);

  if (resolvedPath === incomingProj.path && targetId === incomingId) {
    return rawTables;
  }

  const remapField = (rows: BackupRow[] | undefined, field: string): BackupRow[] =>
    (rows ?? []).map((row) => (row[field] === incomingId ? { ...row, [field]: targetId } : row));

  const result: BackupTables = {
    ...rawTables,
    projects: [
      { ...incomingProj, id: targetId, path: resolvedPath, name: localByPath?.name ?? incomingProj.name },
    ],
    conversation_groups: remapField(rawTables.conversation_groups, "project_id"),
    project_org_prefs: remapField(rawTables.project_org_prefs, "project_id"),
    scheduled_tasks: remapField(rawTables.scheduled_tasks, "project_id"),
    scheduled_task_runs: remapField(rawTables.scheduled_task_runs, "project_id"),
    sessions: remapField(rawTables.sessions, "project_id"),
    usage_events: remapField(rawTables.usage_events, "project_id"),
  };
  if (targetId !== incomingId || relocated) {
    for (const table of Object.keys(result)) result[table] = result[table].map((row) => ({ ...row }));
    copyProjectHistory(result, targetId, String(incomingProj.path ?? ""), resolvedPath, localByPath?.name);
  }
  return result;
}
