import { createHash } from "node:crypto";
import { basename, join, posix, win32 } from "node:path";
import type { BackupTables } from "./BackupProjectScope.js";
import { parseHistoryScope } from "./ConversationHistory.js";

function isWindowsStylePath(targetPath: string): boolean {
  return /^[a-zA-Z]:[\\/]|^\\\\/.test(targetPath);
}

/**
 * Relocates a path recorded on a source OS (POSIX or Windows) into `destination` on the host OS.
 * Returns `null` if `source` or `filePath` is not absolute in the detected flavor or escapes `source`.
 */
export function relocateProjectPath(source: string, destination: string, filePath: string): string | null {
  const sourceIsWin = isWindowsStylePath(source);
  const pathMod = sourceIsWin ? win32 : posix;
  if (!pathMod.isAbsolute(source)) return null;
  if (isWindowsStylePath(filePath) !== sourceIsWin || !pathMod.isAbsolute(filePath)) return null;
  if (sourceIsWin) {
    const srcRoot = pathMod.parse(source).root.toLowerCase();
    const fileRoot = pathMod.parse(filePath).root.toLowerCase();
    if (srcRoot !== fileRoot) return null;
  }
  const rel = pathMod.relative(source, filePath);
  if (rel === "" || rel === ".." || rel.startsWith(`..${pathMod.sep}`) || pathMod.isAbsolute(rel)) {
    return null;
  }
  const segments = rel.split(/[\\/]+/).filter(Boolean);
  if (segments.length === 0) return null;
  return join(destination, ...segments);
}

function copyId(scope: string, table: string, id: unknown) {
  return createHash("sha256")
    .update(JSON.stringify([scope, table, id]))
    .digest("hex")
    .slice(0, 32);
}

// Keep every imported child in its own identity space. Repeat restores use the
// destination's stable ID. Branch recovery uses exactly the same dependent keys.
export function rekeyHistory(
  tables: BackupTables,
  sessions: Map<string, string>,
  messages: Map<string, string>,
  projectCopyScope?: string
) {
  const remap = (map: Map<string, string>, id: string) => map.get(id) ?? id;
  for (const row of tables.sessions) {
    if (!sessions.has(String(row.id))) continue;
    row.id = sessions.get(String(row.id))!;
    if (typeof row.parent_session_id === "string")
      row.parent_session_id = remap(sessions, row.parent_session_id);
    for (const field of ["parent_message_id", "branch_origin_message_id"]) {
      if (typeof row[field] === "string") row[field] = remap(messages, row[field]);
    }
    const scope = parseHistoryScope(row.history_scope_json);
    if (scope) {
      scope.exclude = scope.exclude.map((id) => remap(messages, id));
      scope.materials = Object.fromEntries(
        Object.entries(scope.materials).map(([id, v]) => [remap(messages, id), v])
      );
      if (scope.summary) scope.summary.through = remap(messages, scope.summary.through);
      row.history_scope_json = JSON.stringify(scope);
    }
  }
  for (const row of tables.messages) {
    const sid = sessions.get(String(row.session_id));
    if (!sid) continue;
    const original = String(row.id);
    row.id = messages.get(original)!;
    row.session_id = sid;
    if (Object.hasOwn(row, "origin_message_id")) row.origin_message_id ??= original;
    if (
      typeof row.attachments_json === "string" &&
      row.attachments_json.trim() &&
      row.attachments_json !== "[]"
    ) {
      try {
        const items = JSON.parse(row.attachments_json);
        if (Array.isArray(items)) {
          for (const item of items)
            if (item && typeof item === "object") {
              if (typeof item.sessionId === "string") item.sessionId = remap(sessions, item.sessionId);
              if (typeof item.referenceThroughId === "string")
                item.referenceThroughId = remap(messages, item.referenceThroughId);
            }
          row.attachments_json = JSON.stringify(items);
        }
      } catch {
        // Keep malformed legacy JSON untouched rather than aborting the entire restore.
      }
    }
  }
  for (const row of tables.surface_states ?? [])
    if (typeof row.owner_id === "string") row.owner_id = remap(messages, row.owner_id);
  for (const table of ["turn_checkpoints", "turn_effect_receipts", "egress_ledger", "artifact_lineage"]) {
    for (const row of tables[table] ?? []) {
      const sid = sessions.get(String(row.session_id));
      if (!sid) continue;
      row.id = copyId(sid, table, row.id);
      row.session_id = sid;
      if (typeof row.anchor_message_id === "string")
        row.anchor_message_id = remap(messages, row.anchor_message_id);
      if (typeof row.turn_id === "string") row.turn_id = remap(messages, row.turn_id);
    }
  }
  const usageIdMap = new Map<string, string>();
  for (const row of tables.usage_events ?? []) {
    const mappedSid = typeof row.session_id === "string" ? sessions.get(row.session_id) : undefined;
    if (mappedSid) row.session_id = mappedSid;
    const scope = mappedSid ?? projectCopyScope;
    if (scope && row.id !== undefined && row.id !== null) {
      const oldUsageId = String(row.id);
      const nextUsageId = copyId(scope, "usage_events", oldUsageId);
      usageIdMap.set(oldUsageId, nextUsageId);
      row.id = nextUsageId;
    }
  }
  if (usageIdMap.size > 0) {
    for (const row of tables.usage_breakdowns ?? []) {
      if (typeof row.usage_id === "string" && usageIdMap.has(row.usage_id)) {
        row.usage_id = usageIdMap.get(row.usage_id)!;
      }
    }
  }
}

export function copyProjectHistory(
  tables: BackupTables,
  targetId: string,
  source: string,
  destination: string,
  localName?: string
) {
  const ids = (table: string) =>
    new Map((tables[table] ?? []).map((row) => [String(row.id), copyId(targetId, table, row.id)]));
  const tasks = ids("scheduled_tasks"),
    groups = ids("conversation_groups");
  const sessions = ids("sessions"),
    messages = ids("messages");
  tables.projects[0]!.name = localName ?? (basename(destination) || tables.projects[0]!.name);
  for (const row of tables.conversation_groups) row.id = groups.get(String(row.id))!;
  for (const row of tables.sessions) {
    if (row.parent_session_id && !sessions.has(String(row.parent_session_id))) {
      row.parent_session_id = null;
      if (Object.hasOwn(row, "parent_message_id")) row.parent_message_id = null;
    }
    if (row.group_id) row.group_id = groups.get(String(row.group_id)) ?? null;
    if (Object.hasOwn(row, "linked_action_id")) row.linked_action_id = null;
  }
  for (const row of tables.scheduled_tasks) row.id = tasks.get(String(row.id))!;
  for (const row of tables.scheduled_task_runs) {
    row.task_id = tasks.get(String(row.task_id))!;
    row.id = copyId(targetId, "scheduled_task_runs", row.id);
  }
  // A grant on one project never authorizes reading from another.
  tables.scheduled_mcp_read_grants = [];
  rekeyHistory(tables, sessions, messages, targetId);
  // Never direct an undo or staleness check in the new project back into a different project.
  const keptCheckpoints: typeof tables.turn_checkpoints = [];
  for (const row of tables.turn_checkpoints ?? []) {
    if (typeof row.file_path !== "string") continue;
    const relocatedPath = relocateProjectPath(source, destination, row.file_path);
    if (!relocatedPath) continue;
    row.file_path = relocatedPath;
    keptCheckpoints.push(row);
  }
  tables.turn_checkpoints = keptCheckpoints;
  for (const row of tables.artifact_lineage ?? []) {
    if (typeof row.output_path === "string") {
      const nextOut = relocateProjectPath(source, destination, row.output_path);
      if (nextOut) row.output_path = nextOut;
    }
    if (typeof row.source_path === "string") {
      const nextSrc = relocateProjectPath(source, destination, row.source_path);
      if (nextSrc) row.source_path = nextSrc;
    }
  }
  for (const row of tables.egress_ledger ?? []) {
    if (typeof row.local_path === "string") {
      const nextLocal = relocateProjectPath(source, destination, row.local_path);
      if (nextLocal) row.local_path = nextLocal;
    }
  }
}
