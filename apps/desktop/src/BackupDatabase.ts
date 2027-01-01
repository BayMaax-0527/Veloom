import { createHash, randomUUID } from "node:crypto";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { isBlockedCliProviderId, isBlockedModelId } from "@veloom/shared/BlockedProviders.js";
import type { BackupConversationScope } from "@veloom/shared/Types.js";
import { redactSensitiveText } from "./BackupConfig.js";
import { type BackupFileTransaction, existingFile, validateDatabaseLocation } from "./BackupFiles.js";
import { rekeyHistory } from "./BackupIdentity.js";
import {
  type BackupRow,
  type BackupSnapshot,
  type BackupTables,
  type BackupValue,
  exportSupplementaryTables,
  filterScheduledTaskChildren,
  OPTIONAL_WORKSPACE_TABLES,
  prepareProjectSnapshotForRestore,
  REQUIRED_WORKSPACE_TABLES,
  redactField,
  redactJsonField,
  sanitizeMessageRowForBackup,
  serializeBackupRow,
  WORKSPACE_TABLES_ORDERED,
} from "./BackupProjectScope.js";
import { trashFailedDatabase } from "./BackupTrash.js";
import { parseHistoryScope } from "./ConversationHistory.js";
import { migrateDatabase } from "./DatabaseMigrations.js";
import { normalizeProjectPathForCompare } from "./DatabaseSchema.js";
import { externalizeLargeImagePayloads } from "./StorageHygiene.js";
import { storedScheduleBlockReason } from "./TaskPermissions.js";

const requiredWorkspaceTables: readonly string[] = REQUIRED_WORKSPACE_TABLES;
const optionalWorkspaceTables: readonly string[] = OPTIONAL_WORKSPACE_TABLES;
const workspaceTables = WORKSPACE_TABLES_ORDERED;

type Value = BackupValue;
type Row = BackupRow;
type Tables = BackupTables;
type Snapshot = BackupSnapshot;

type ArchiveFiles = Map<string, Buffer>;

function readTables(db: DatabaseSync, names: string[], projectId?: string): Tables {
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
        let rows: Record<string, unknown>[];
        if (projectId) {
          if (table === "projects") {
            rows = db.prepare("SELECT * FROM projects WHERE id = ?").all(projectId) as Record<
              string,
              unknown
            >[];
          } else if (
            table === "scheduled_tasks" ||
            table === "conversation_groups" ||
            table === "project_org_prefs"
          ) {
            rows = db.prepare(`SELECT * FROM ${table} WHERE project_id = ?`).all(projectId) as Record<
              string,
              unknown
            >[];
          } else {
            rows = db.prepare(`SELECT * FROM ${table}`).all() as Record<string, unknown>[];
          }
        } else {
          rows = db.prepare(`SELECT * FROM ${table}`).all() as Record<string, unknown>[];
        }
        return [table, rows.map((row) => serializeBackupRow(row))];
      })
  );
}

function withoutLegacySchedules(snapshot: Snapshot): number {
  const before = snapshot.tables.scheduled_tasks;
  snapshot.tables.scheduled_tasks = before.filter((row) => !storedScheduleBlockReason(row));
  filterScheduledTaskChildren(snapshot.tables);
  return before.length - snapshot.tables.scheduled_tasks.length;
}

const serializeRow = serializeBackupRow;

export function exportDatabase(
  root: string,
  options?: {
    includeAllConversations?: boolean;
    conversationScope?: BackupConversationScope;
    unredacted?: boolean;
    projectId?: string;
  }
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
    const projectId = options?.projectId?.trim() || undefined;
    const unredacted = Boolean(options?.unredacted);
    const baseNames = [
      "projects",
      "scheduled_tasks",
      "conversation_groups",
      "project_org_prefs",
      "scheduled_mcp_read_grants",
    ];
    const tables = readTables(db, baseNames, projectId);
    // Older workspaces can predate scheduling. Never turn a missing projects table into an empty export.
    if (!Array.isArray(tables.projects)) throw new Error("工作区缺少项目数据表");
    if (projectId && tables.projects.length === 0) {
      throw new Error("未找到要备份的项目");
    }
    tables.scheduled_tasks ??= [];
    for (const opt of ["conversation_groups", "project_org_prefs", "scheduled_mcp_read_grants"]) {
      tables[opt] ??= [];
    }
    if (projectId) {
      filterScheduledTaskChildren(tables);
    }
    if (!unredacted) {
      for (const table of ["projects", "conversation_groups", "scheduled_tasks"])
        for (const row of tables[table]) {
          redactField(row, "name");
          if (table === "scheduled_tasks") {
            redactField(row, "prompt");
            for (const name of ["dingtalk_json", "permissions_json", "external_paths_json"])
              redactJsonField(row, name);
          }
        }
    }
    const scope: BackupConversationScope =
      options?.conversationScope ?? (projectId || options?.includeAllConversations ? "all" : "loom_only");
    if (present.has("sessions") && scope !== "none") {
      const sessionRows = projectId
        ? scope === "all"
          ? db.prepare("SELECT * FROM sessions WHERE project_id = ?").all(projectId)
          : db
              .prepare("SELECT * FROM sessions WHERE project_id = ? AND loom_reference_enabled = 1")
              .all(projectId)
        : scope === "all"
          ? db.prepare("SELECT * FROM sessions").all()
          : db.prepare("SELECT * FROM sessions WHERE loom_reference_enabled = 1").all();
      tables.sessions = sessionRows.map((row) => {
        const saved = serializeRow(row as Record<string, unknown>);
        if (typeof saved.running_state === "string") {
          try {
            const rs = JSON.parse(saved.running_state) as { pid?: unknown; turnId?: unknown };
            if (!rs || typeof rs.turnId !== "string" || rs.pid === process.pid) saved.running_state = null;
          } catch {
            saved.running_state = null;
          }
        }
        if (!unredacted) {
          redactField(saved, "title");
          redactJsonField(saved, "active_goal_json");
        }
        let parsedScope: ReturnType<typeof parseHistoryScope> = null;
        try {
          parsedScope = parseHistoryScope(saved.history_scope_json);
        } catch {
          parsedScope = {
            provider: String(saved.provider_id ?? ""),
            model: typeof saved.model_id === "string" ? saved.model_id : null,
            recipient: "unverified",
            stream: "offline",
            exclude: [],
            materials: {},
          };
        }
        if (parsedScope) {
          if (!unredacted && parsedScope.summary) {
            parsedScope.summary.text = redactSensitiveText(parsedScope.summary.text);
          }
          saved.history_scope_json = JSON.stringify({
            ...parsedScope,
            recipient: "unverified",
            salt: undefined,
            stream: "offline",
          });
        }
        return saved;
      });
      if (present.has("messages") && tables.sessions.length > 0) {
        const exportedSessionIds = new Set(
          tables.sessions.map((s) => (typeof s.id === "string" ? s.id : "")).filter(Boolean)
        );
        const msgRows = (
          projectId
            ? db
                .prepare(
                  "SELECT m.* FROM messages m INNER JOIN sessions s ON m.session_id = s.id WHERE s.project_id = ? ORDER BY m.created_at ASC, m.rowid ASC"
                )
                .all(projectId)
            : scope === "all"
              ? db
                  .prepare(
                    "SELECT m.* FROM messages m INNER JOIN sessions s ON m.session_id = s.id ORDER BY m.created_at ASC, m.rowid ASC"
                  )
                  .all()
              : db
                  .prepare(
                    "SELECT m.* FROM messages m INNER JOIN sessions s ON m.session_id = s.id WHERE s.loom_reference_enabled = 1 ORDER BY m.created_at ASC, m.rowid ASC"
                  )
                  .all()
        ).filter((raw) => exportedSessionIds.has(String((raw as Record<string, unknown>).session_id ?? "")));
        tables.messages = msgRows.map((raw) =>
          sanitizeMessageRowForBackup(root, raw as Record<string, unknown>, unredacted)
        );
      } else {
        tables.messages = [];
      }
    } else {
      tables.sessions = [];
      tables.messages = [];
    }
    exportSupplementaryTables(db, present, tables, { scope, unredacted, projectId });
    const projMeta = projectId ? tables.projects[0] : undefined;
    const snapshot: Snapshot = {
      ...(projectId
        ? {
            projectId,
            projectName: typeof projMeta?.name === "string" ? projMeta.name : undefined,
            projectPath: typeof projMeta?.path === "string" ? projMeta.path : undefined,
          }
        : {}),
      tables,
    };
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

function stripBackupBranchSuffix(rawTitle: string): string {
  const suffix = "（备份恢复分支）";
  const trimmed = rawTitle.trim();
  return trimmed.endsWith(suffix) ? trimmed.slice(0, trimmed.length - suffix.length).trim() : trimmed;
}

function isolateDivergedSessionHistories(db: DatabaseSync, tables: Tables): Tables {
  const incomingSessions = Array.isArray(tables.sessions) ? tables.sessions : [];
  const incomingMessages = Array.isArray(tables.messages) ? tables.messages : [];
  if (incomingMessages.length === 0) return tables;

  const hasLocalMessages = Boolean(
    db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'messages'").get()
  );
  const hasLocalSessions = Boolean(
    db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'sessions'").get()
  );
  if (!hasLocalMessages || !hasLocalSessions) return tables;

  const incomingBySession = new Map<string, Row[]>();
  for (const msg of incomingMessages) {
    const sid = typeof msg.session_id === "string" ? msg.session_id : "";
    if (!sid) continue;
    const bucket = incomingBySession.get(sid) ?? [];
    bucket.push(msg);
    incomingBySession.set(sid, bucket);
  }

  const conflicts = new Map<string, Row[]>();
  const hasLocalSurfaces = Boolean(
    tables.surface_states?.length &&
      db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'surface_states'").get()
  );
  const surfaceLookup = hasLocalSurfaces
    ? db.prepare(
        "SELECT revision,digest,changes FROM surface_states WHERE owner_id=? AND block_id=? AND slot=?"
      )
    : null;
  for (const pane of tables.surface_states ?? []) {
    const prior = surfaceLookup?.get(decode(pane.owner_id), decode(pane.block_id), decode(pane.slot));
    if (!prior) continue;
    if (
      prior.digest !== pane.digest ||
      (prior.revision === pane.revision && prior.changes !== pane.changes)
    ) {
      const safe = serializeRow(prior);
      redactJsonField(safe, "changes");
      if (prior.digest !== pane.digest || safe.changes !== pane.changes) {
        const owner = String(pane.owner_id);
        const list = conflicts.get(owner) ?? [];
        list.push(pane);
        conflicts.set(owner, list);
      }
    }
  }
  const divergedSessionMap = new Map<string, string>();
  for (const [sid, rows] of incomingBySession) {
    const localRows = db
      .prepare("SELECT id FROM messages WHERE session_id = ? ORDER BY created_at ASC, rowid ASC")
      .all(sid) as Array<{ id?: string }>;
    if (localRows.length === 0) continue;
    const sortedIncoming = [...rows].sort((a, b) => {
      const ta = String(a.created_at ?? "");
      const tb = String(b.created_at ?? "");
      return ta < tb ? -1 : ta > tb ? 1 : 0;
    });
    const localIds = localRows.map((r) => String(r.id ?? ""));
    const incomingIds = sortedIncoming.map((r) => String(r.id ?? ""));
    const commonPrefixLen = Math.min(localIds.length, incomingIds.length);
    let diverged = incomingIds.some((id) => conflicts.has(id));
    for (let i = 0; i < commonPrefixLen; i += 1) {
      if (localIds[i] !== incomingIds[i]) {
        diverged = true;
        break;
      }
    }
    if (diverged) {
      const digest = createHash("sha256")
        .update(`backup-branch:${sid}:${incomingIds.join(",")}`)
        .update(
          incomingIds
            .filter((id) => conflicts.has(id))
            .map((id) => JSON.stringify(conflicts.get(id)))
            .join("")
        )
        .digest("hex")
        .slice(0, 24);
      divergedSessionMap.set(sid, `backup-${digest}`);
    }
  }

  if (divergedSessionMap.size === 0) return tables;

  const remappedSessions: Row[] = [];
  const handledDivergedSids = new Set<string>();
  for (const sess of incomingSessions) {
    const sid = typeof sess.id === "string" ? sess.id : "";
    const splitSid = divergedSessionMap.get(sid);
    if (!splitSid) {
      remappedSessions.push(sess);
      continue;
    }
    handledDivergedSids.add(sid);
    const baseTitle = stripBackupBranchSuffix(String(sess.title ?? "对话")) || "对话";
    const splitRow: Row = {
      ...sess,
      id: sid,
      title: `${baseTitle.slice(0, 24)}（备份恢复分支）`,
    };
    if (Object.hasOwn(splitRow, "loom_reference_enabled")) splitRow.loom_reference_enabled = 0;
    if (Object.hasOwn(splitRow, "acp_session_id")) splitRow.acp_session_id = null;
    if (Object.hasOwn(splitRow, "pinned")) splitRow.pinned = 0;
    remappedSessions.push(splitRow);
  }

  const sessionTemplateKeys =
    incomingSessions.length > 0 && incomingSessions[0] && typeof incomingSessions[0] === "object"
      ? Object.keys(incomingSessions[0])
      : null;

  for (const sid of divergedSessionMap.keys()) {
    if (handledDivergedSids.has(sid)) continue;
    const localSess = db.prepare("SELECT * FROM sessions WHERE id = ?").get(sid) as
      | Record<string, unknown>
      | undefined;
    if (!localSess) continue;
    const fullSerialized = serializeRow(localSess);
    const baseTitle = stripBackupBranchSuffix(String(fullSerialized.title ?? "对话")) || "对话";
    fullSerialized.id = sid;
    fullSerialized.title = `${baseTitle.slice(0, 24)}（备份恢复分支）`;
    if (Object.hasOwn(fullSerialized, "loom_reference_enabled")) fullSerialized.loom_reference_enabled = 0;
    if (Object.hasOwn(fullSerialized, "acp_session_id")) fullSerialized.acp_session_id = null;
    if (Object.hasOwn(fullSerialized, "pinned")) fullSerialized.pinned = 0;
    if (sessionTemplateKeys) {
      const aligned: Row = {};
      for (const key of sessionTemplateKeys) {
        aligned[key] = Object.hasOwn(fullSerialized, key) ? fullSerialized[key] : null;
      }
      remappedSessions.push(aligned);
    } else {
      remappedSessions.push(fullSerialized);
    }
  }

  const remappedMessageIds = new Map<string, string>();
  for (const msg of incomingMessages) {
    const splitSid = divergedSessionMap.get(String(msg.session_id));
    if (splitSid)
      remappedMessageIds.set(
        String(msg.id),
        createHash("sha256")
          .update(splitSid + ":" + msg.id)
          .digest("hex")
          .slice(0, 32)
      );
  }
  const result: Tables = Object.fromEntries(
    Object.entries(tables).map(([key, rows]) => [key, rows.map((row) => ({ ...row }))])
  );
  result.sessions = remappedSessions;
  rekeyHistory(result, divergedSessionMap, remappedMessageIds);
  return result;
}

function sameStringSet(a?: readonly string[], b?: readonly string[]): boolean {
  const sa = new Set(a ?? []);
  const sb = new Set(b ?? []);
  if (sa.size !== sb.size) return false;
  for (const item of sa) if (!sb.has(item)) return false;
  return true;
}

// A restore may merge two versions of the same timeline. Keep the narrower
// range, drop stale account bindings and never resume a provider's old thread.
function restoredHistoryScope(local: unknown, row: Row) {
  const incoming = parseHistoryScope(row.history_scope_json);
  const prior = parseHistoryScope(local);
  const materials = { ...incoming?.materials };
  for (const [id, indices] of Object.entries(prior?.materials ?? {})) {
    materials[id] = materials[id]?.filter((index) => indices.includes(index)) ?? indices;
  }
  const exclude = [...new Set([...(prior?.exclude ?? []), ...(incoming?.exclude ?? [])])];
  const localIndependentBoundary = Boolean(prior && !prior.summary && prior.exclude.length > 0);
  let summary: ReturnType<typeof parseHistoryScope> extends infer S
    ? S extends { summary?: infer T }
      ? T
      : undefined
    : undefined;
  if (localIndependentBoundary) {
    summary = undefined;
  } else if (!incoming) {
    summary = prior?.summary;
  } else if (!prior) {
    summary = incoming.summary;
  } else if (sameStringSet(prior.exclude, incoming.exclude) && prior.summary && incoming.summary) {
    summary = incoming.summary;
  }
  return JSON.stringify({
    provider: String(row.provider_id),
    model: typeof row.model_id === "string" ? row.model_id : null,
    recipient: "unverified",
    stream: randomUUID(),
    materials,
    exclude,
    summary,
  });
}

// Validate all indexed fields against the final merged rows. Even when no
// messages were inserted, a session may have moved or the index may be stale.
function* matchesMessageIndex(db: DatabaseSync): Generator<void, boolean> {
  const nonBlank = "length(trim(COALESCE(m.content, ''), ' ' || char(9, 10, 13))) > 0";
  const expected = Number(db.prepare(`SELECT count(*) AS n FROM messages m WHERE ${nonBlank}`).get()?.n ?? 0);
  if (expected === 0) return !db.prepare("SELECT 1 FROM messages_fts LIMIT 1").get();
  if (!db.prepare("SELECT 1 FROM messages_fts LIMIT 1").get()) return false;
  const seen = new Set<string>();
  const scan = db.prepare(`SELECT f.message_id,
    m.id IS NOT NULL AND ${nonBlank} AND f.content IS m.content
    AND f.session_id IS m.session_id AND f.project_id IS COALESCE(s.project_id,'') AS matches
    FROM messages_fts f LEFT JOIN messages m ON m.id=f.message_id
    LEFT JOIN sessions s ON s.id=m.session_id`);
  for (const row of scan.iterate()) {
    if (!row.matches || typeof row.message_id !== "string" || seen.has(row.message_id)) return false;
    seen.add(row.message_id);
    if (seen.size % 256 === 0) yield;
  }
  return seen.size === expected;
}

function sanitizeBlockedRowsForRestore(tables: Tables): Tables {
  const next: Tables = { ...tables };
  if (Array.isArray(tables.scheduled_tasks)) {
    next.scheduled_tasks = tables.scheduled_tasks.filter((row) => {
      const providerId = typeof row.provider_id === "string" ? row.provider_id : undefined;
      const modelId = typeof row.model_id === "string" ? row.model_id : undefined;
      return !isBlockedCliProviderId(providerId) && !isBlockedModelId(modelId);
    });
    if (next.scheduled_tasks.length !== tables.scheduled_tasks.length) {
      filterScheduledTaskChildren(next);
    }
  }
  if (Array.isArray(tables.sessions)) {
    next.sessions = tables.sessions.map((row) => {
      const providerId = typeof row.provider_id === "string" ? row.provider_id : undefined;
      const modelId = typeof row.model_id === "string" ? row.model_id : undefined;
      const blockedProvider = isBlockedCliProviderId(providerId);
      const blockedModel = isBlockedModelId(modelId);
      if (!blockedProvider && !blockedModel) return row;
      const sanitized: Row = { ...row };
      if (blockedProvider) sanitized.provider_id = "";
      if (blockedModel && Object.hasOwn(sanitized, "model_id")) sanitized.model_id = null;
      if (Object.hasOwn(sanitized, "acp_session_id")) sanitized.acp_session_id = null;
      if (Object.hasOwn(sanitized, "loom_reference_enabled")) sanitized.loom_reference_enabled = 0;
      if (Object.hasOwn(sanitized, "archived")) sanitized.archived = 1;
      return sanitized;
    });
  }
  if (Array.isArray(tables.messages)) {
    next.messages = tables.messages.map((row) => {
      const providerId = typeof row.provider_id === "string" ? row.provider_id : undefined;
      return isBlockedCliProviderId(providerId) ? { ...row, provider_id: null } : row;
    });
  }
  return next;
}

function sameOptionalValue(a: unknown, b: unknown): boolean {
  return (a ?? null) === (b ?? null);
}

function* applyTables(
  db: DatabaseSync,
  names: string[],
  snapshot: Snapshot,
  dataRoot?: string,
  options?: { targetProjectPath?: string; trustedEncrypted?: boolean }
): Generator<void> {
  let processed = 0;
  const rawTables =
    dataRoot && snapshot.projectId
      ? prepareProjectSnapshotForRestore(db, snapshot, options?.targetProjectPath)
      : snapshot.tables;
  if (Object.keys(rawTables).some((name) => !names.includes(name)))
    throw new Error("备份包含本版本不支持的数据表");
  if (snapshot.projectId && rawTables !== snapshot.tables) snapshot.tables.projects = rawTables.projects;
  const policyTables = dataRoot ? sanitizeBlockedRowsForRestore(rawTables) : rawTables;
  const tables = dataRoot ? isolateDivergedSessionHistories(db, policyTables) : policyTables;
  const defaultPersonalWorkspacePath = dataRoot ? resolve(join(dataRoot, "personal-workspace")) : null;
  const restoreNowIso = dataRoot ? new Date().toISOString() : null;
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
    // An exported message can be redacted or have portable attachment payloads.
    // A matching ID already has its authoritative local row. Diverged branches
    // have been assigned distinct IDs before this merge.
    const preserveLocalMessage = dataRoot && ["messages", "usage_events", "usage_breakdowns"].includes(table);
    if (pk.length && fields.length && !preserveLocalMessage) {
      const update = fields.map((col) => `${col} = excluded.${col}`).join(",");
      const changed = fields.map((col) => `${table}.${col} IS NOT excluded.${col}`).join(" OR ");
      const mergeWhere =
        table === "surface_states"
          ? " AND excluded.digest=surface_states.digest AND excluded.revision>surface_states.revision"
          : table === "scheduled_task_runs"
            ? " AND scheduled_task_runs.status='running' AND excluded.status<>'running'"
            : "";
      query += ` ON CONFLICT (${pk.join(",")}) DO UPDATE SET ${update} WHERE (${changed})${mergeWhere}`;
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
      let effectiveRow = row;
      if (table === "projects") {
        // Support cross-OS backup restore (Windows `C:\...` -> macOS/Linux and POSIX `/...` -> Windows).
        if (
          typeof row.path !== "string" ||
          !(isAbsolute(row.path) || /^[a-zA-Z]:[\\/]/.test(row.path) || row.path.startsWith("/"))
        ) {
          throw new Error("备份项目路径无效");
        }
        const decodedId = decode(row.id);
        const incomingPathKey = normalizeProjectPathForCompare(row.path);
        const local = db.prepare("SELECT path FROM projects WHERE id = ?").get(decodedId) as
          | { path?: string }
          | undefined;
        if (local && normalizeProjectPathForCompare(String(local.path ?? "")) !== incomingPathKey) {
          throw new Error("项目标识已绑定到本机其他目录");
        }
        if (local && typeof local.path === "string" && local.path !== row.path) {
          effectiveRow = { ...row, path: local.path };
        }
        const otherProjects = db
          .prepare("SELECT id, path FROM projects WHERE id != ?")
          .all(decodedId) as Array<{
          id?: string;
          path?: string;
        }>;
        const localByPath = otherProjects.find(
          (proj) => normalizeProjectPathForCompare(String(proj.path ?? "")) === incomingPathKey
        );
        if (localByPath?.id) {
          const isEmptyDefaultWorkspace =
            defaultPersonalWorkspacePath !== null &&
            normalizeProjectPathForCompare(String(localByPath.path ?? "")) ===
              normalizeProjectPathForCompare(defaultPersonalWorkspacePath) &&
            !db.prepare("SELECT 1 FROM sessions WHERE project_id = ? LIMIT 1").get(localByPath.id) &&
            !db.prepare("SELECT 1 FROM scheduled_tasks WHERE project_id = ? LIMIT 1").get(localByPath.id);
          if (isEmptyDefaultWorkspace) {
            db.prepare("DELETE FROM projects WHERE id = ?").run(localByPath.id);
          } else {
            throw new Error("本机已存在绑定到同一路径的其他项目");
          }
        }
      }
      let restoredScope: string | undefined;
      if (table === "sessions") {
        parseHistoryScope(effectiveRow.history_scope_json);
      }
      if (table === "sessions" && dataRoot) {
        const local = db
          .prepare(
            "SELECT title, active_goal_json, updated_at, history_scope_json, loom_reference_enabled, archived FROM sessions WHERE id=?"
          )
          .get(decode(effectiveRow.id)) as
          | {
              title?: string;
              active_goal_json?: string | null;
              updated_at?: string;
              history_scope_json?: string | null;
              loom_reference_enabled?: number;
              archived?: number;
            }
          | undefined;
        restoredScope = restoredHistoryScope(local?.history_scope_json, effectiveRow);
        const sanitizedRunningState = (() => {
          if (local || typeof effectiveRow.running_state !== "string" || !effectiveRow.running_state.trim()) {
            return null;
          }
          try {
            const parsed = JSON.parse(effectiveRow.running_state) as { pid?: unknown; turnId?: unknown };
            if (!parsed || typeof parsed !== "object" || typeof parsed.turnId !== "string") return null;
            if (typeof parsed.pid === "number" && parsed.pid === process.pid) return null;
            return effectiveRow.running_state;
          } catch {
            return null;
          }
        })();
        effectiveRow = {
          ...effectiveRow,
          acp_session_id: null,
          ...(Object.hasOwn(effectiveRow, "running_state") ? { running_state: sanitizedRunningState } : {}),
        };
        if (local) {
          const localIsNewer =
            typeof local.updated_at === "string" &&
            typeof effectiveRow.updated_at === "string" &&
            local.updated_at > effectiveRow.updated_at;
          if (!options?.trustedEncrypted || localIsNewer) {
            if (typeof local.title === "string") effectiveRow.title = local.title;
            if (Object.hasOwn(effectiveRow, "active_goal_json") && local.active_goal_json !== undefined) {
              effectiveRow.active_goal_json = local.active_goal_json;
            }
            if (localIsNewer && Object.hasOwn(effectiveRow, "updated_at")) {
              effectiveRow.updated_at = local.updated_at!;
            }
          }
        }
        // Only a local action can reopen a closed or archived conversation to Loom.
        if (local?.loom_reference_enabled === 0) effectiveRow.loom_reference_enabled = 0;
        if (local?.archived === 1) effectiveRow.archived = 1;
      }
      if (table === "scheduled_tasks") {
        const decodedTaskId = decode(effectiveRow.id);
        const local = (
          dataRoot
            ? db.prepare("SELECT * FROM scheduled_tasks WHERE id = ?").get(decodedTaskId)
            : db.prepare("SELECT project_id FROM scheduled_tasks WHERE id = ?").get(decodedTaskId)
        ) as Record<string, unknown> | undefined;
        if (local && local.project_id !== effectiveRow.project_id) {
          throw new Error("定时规则标识已绑定到其他项目");
        }
        if (restoreNowIso) {
          effectiveRow = { ...effectiveRow };
          if (!options?.trustedEncrypted) {
            const scheduleFieldsChanged =
              !local ||
              !sameOptionalValue(local.prompt, effectiveRow.prompt) ||
              !sameOptionalValue(local.cron, effectiveRow.cron) ||
              !sameOptionalValue(local.permissions_json, effectiveRow.permissions_json) ||
              !sameOptionalValue(local.external_paths_json, effectiveRow.external_paths_json) ||
              !sameOptionalValue(local.provider_id, effectiveRow.provider_id) ||
              !sameOptionalValue(local.model_id, effectiveRow.model_id);
            if (scheduleFieldsChanged) {
              effectiveRow.enabled = 0;
            }
          }
          if (local && Number(local.enabled) === 0) {
            effectiveRow.enabled = 0;
            if (
              Object.hasOwn(effectiveRow, "updated_at") &&
              typeof local.updated_at === "string" &&
              local.updated_at > String(effectiveRow.updated_at ?? "")
            ) {
              effectiveRow.updated_at = local.updated_at;
            }
          }
        }
      }
      if (table === "messages" && dataRoot && typeof effectiveRow.image_payloads_json === "string") {
        const externalized = externalizeLargeImagePayloads(dataRoot, effectiveRow.image_payloads_json);
        if (externalized !== effectiveRow.image_payloads_json) {
          effectiveRow = {
            ...effectiveRow,
            image_payloads_json: externalized,
            ...(columns.includes("has_external_media")
              ? { has_external_media: externalized?.includes("externalMediaPath") ? 1 : 0 }
              : {}),
          };
        }
      }
      insert.run(...columns.map((key) => decode(effectiveRow[key])));
      if (++processed % 256 === 0) yield;
      if (restoredScope)
        db.prepare("UPDATE sessions SET history_scope_json=?, acp_session_id=NULL WHERE id=?").run(
          restoredScope,
          decode(row.id)
        );
    }
  }
  if (restoreNowIso && tables.scheduled_tasks?.length) {
    // Apply the catch-up boundary to imported IDs only, including older archives
    // which predate the schedule_since column.
    const advanceBoundary = db.prepare(
      "UPDATE scheduled_tasks SET schedule_since = ? WHERE id = ? AND enabled = 1 AND (schedule_since IS NULL OR schedule_since < ?)"
    );
    const restoredTask = db.prepare(
      "SELECT id, last_run_at, last_scheduled_at FROM scheduled_tasks WHERE id = ?"
    );
    const latestRunStmt = db.prepare(
      "SELECT status, COALESCE(finished_at, started_at) AS run_at FROM scheduled_task_runs WHERE task_id = ? ORDER BY started_at DESC LIMIT 1"
    );
    const maxScheduledStmt = db.prepare(
      "SELECT MAX(scheduled_at) AS max_scheduled_at FROM scheduled_task_runs WHERE task_id = ? AND scheduled_at IS NOT NULL"
    );
    const syncRunStmt = db.prepare(
      "UPDATE scheduled_tasks SET last_run_at = ?, last_run_status = ? WHERE id = ?"
    );
    const syncScheduledStmt = db.prepare("UPDATE scheduled_tasks SET last_scheduled_at = ? WHERE id = ?");
    for (const row of tables.scheduled_tasks) {
      const id = decode(row.id);
      advanceBoundary.run(restoreNowIso, id, restoreNowIso);
      const t = restoredTask.get(id) as {
        id: string;
        last_run_at: string | null;
        last_scheduled_at: string | null;
      };
      const latest = latestRunStmt.get(t.id) as { status?: string; run_at?: string } | undefined;
      if (
        latest?.run_at &&
        latest.status &&
        (!t.last_run_at || String(latest.run_at) >= String(t.last_run_at))
      ) {
        syncRunStmt.run(latest.run_at, latest.status, t.id);
      }
      const sched = maxScheduledStmt.get(t.id) as { max_scheduled_at?: string | null } | undefined;
      if (
        sched?.max_scheduled_at &&
        (!t.last_scheduled_at || String(sched.max_scheduled_at) > String(t.last_scheduled_at))
      ) {
        syncScheduledStmt.run(sched.max_scheduled_at, t.id);
      }
    }
  }
  const hasMessagesFts = Boolean(
    db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'messages_fts'").get()
  );
  // The validation database is discarded. Only rebuild the live index,
  // in bounded rowid ranges inside the same restore transaction.
  if (dataRoot && hasMessagesFts && tables.messages?.length) {
    try {
      if (yield* matchesMessageIndex(db)) return;
      // Clearing a populated FTS table on a repeat restore can itself block
      // the main thread for longer than an entire insert batch.
      const clear = db.prepare(
        "DELETE FROM messages_fts WHERE rowid IN (SELECT rowid FROM messages_fts LIMIT 256)"
      );
      while (clear.run().changes) yield;
      const next = db.prepare(
        "SELECT max(rowid) AS last FROM (SELECT rowid FROM messages WHERE rowid > ? ORDER BY rowid LIMIT 256)"
      );
      const insert = db.prepare(`INSERT INTO messages_fts(message_id,session_id,project_id,content)
        SELECT m.id,m.session_id,COALESCE(s.project_id,''),m.content FROM messages m
        LEFT JOIN sessions s ON s.id=m.session_id WHERE m.rowid>? AND m.rowid<=? AND length(trim(COALESCE(m.content,''), ' ' || char(9, 10, 13)))>0`);
      let start = Number.MIN_SAFE_INTEGER;
      while (true) {
        const end = next.get(start)?.last;
        if (typeof end !== "number") break;
        insert.run(start, end);
        start = end;
        yield;
      }
    } catch {
      // Ignore corrupted pre-existing FTS index; messages table itself is restored cleanly.
    }
  }
}

export function readBackupDatabases(archive: ArchiveFiles) {
  const projectEntry = archive.get("state/project.json");
  const workspaceEntry = archive.get("state/workspace.json");
  if (projectEntry && workspaceEntry) {
    throw new Error("备份同时包含全局库与单项目库，格式无效");
  }
  const raw = projectEntry ?? workspaceEntry;
  if (!raw) return { snapshot: undefined, skipped: 0, scope: "global" as const };
  const isProjectScope = Boolean(projectEntry);
  const snapshot: Snapshot = JSON.parse(raw.toString("utf8"));
  if (
    (isProjectScope && (typeof snapshot.projectId !== "string" || !snapshot.projectId.trim())) ||
    (!isProjectScope && snapshot.projectId !== undefined) ||
    !requiredWorkspaceTables.every((name) => Array.isArray(snapshot.tables?.[name]))
  ) {
    throw new Error("项目数据库备份格式无效");
  }
  if (isProjectScope && snapshot.tables.projects.length !== 1) {
    throw new Error("单项目备份必须仅包含一个项目记录");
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
    validation.exec("PRAGMA foreign_keys=ON; BEGIN");
    for (const _ of applyTables(validation, workspaceTables, snapshot)) {
      /* Synchronous validation in the worker. */
    }
  } finally {
    validation.close();
  }
  return { snapshot, skipped, scope: isProjectScope ? ("project" as const) : ("global" as const) };
}

export class BackupDatabaseTransaction {
  private pending?: { db: DatabaseSync; path: string; created: boolean };
  constructor(private readonly files: BackupFileTransaction) {}

  prepare(
    root: string,
    inputs: ReturnType<typeof readBackupDatabases>,
    options?: { targetProjectPath?: string; trustedEncrypted?: boolean }
  ): void {
    for (const _ of this.stage(root, inputs, options)) {
      /* Synchronous transaction API. */
    }
  }
  async prepareCooperatively(
    root: string,
    inputs: ReturnType<typeof readBackupDatabases>,
    options?: { targetProjectPath?: string; trustedEncrypted?: boolean }
  ) {
    let start = performance.now();
    for (const _ of this.stage(root, inputs, options)) {
      if (performance.now() - start >= 8) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        start = performance.now();
      }
    }
  }
  private *stage(
    root: string,
    inputs: ReturnType<typeof readBackupDatabases>,
    options?: { targetProjectPath?: string; trustedEncrypted?: boolean }
  ) {
    if (!inputs.snapshot) return;
    const path = validateDatabaseLocation(root, "veloom.sqlite");
    this.files.ensureDirectory(dirname(path));
    const created = !existingFile(path);
    const db = new DatabaseSync(path);
    this.pending = { db, path, created };
    db.exec("PRAGMA busy_timeout=3000; PRAGMA foreign_keys=ON");
    migrateDatabase(db);
    db.exec("BEGIN IMMEDIATE");
    yield* applyTables(db, workspaceTables, inputs.snapshot, root, options);
  }

  commit(): void {
    this.pending?.db.exec("COMMIT");
  }

  async close(failed: boolean): Promise<void> {
    if (!this.pending) return;
    const { db, path, created } = this.pending;
    this.pending = undefined;
    try {
      db.close();
    } catch {
      // ignore close error if already closed
    }
    if (failed && created) await trashFailedDatabase(path);
  }
}
