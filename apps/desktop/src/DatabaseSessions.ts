import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { MessageRecord, ProviderId, SessionRecord, TimelineBlock } from "@veloom/shared/Types.js";
import { deriveInheritedHistoryScope, type HistoryScope, parseHistoryScope } from "./ConversationHistory.js";
import { escapeLikePattern, listMessagesRows } from "./DatabaseMessages.js";
import {
  deleteSessionAuxiliaryRows,
  deleteSessionFts,
  type FtsState,
  indexMessageFts,
  runTransaction,
} from "./DatabaseSchema.js";
import { sanitizeFallbackSessionTitle } from "./SessionAutoTitle.js";

const SESSION_COLUMNS_S = `s.id, s.project_id, s.provider_id, s.model_id, s.thought_level, s.mode_id, s.acp_session_id, s.title,
                  s.group_id, s.pinned, s.archived, s.loom_reference_enabled, s.linked_action_id,
                  s.parent_session_id, s.parent_message_id, s.branch_origin_message_id, s.branch_model_label,
                  s.plan_mode, s.sort_order, s.created_at, s.updated_at`;

export function mapSessionRow(r: Record<string, unknown>): SessionRecord {
  return {
    id: String(r.id),
    projectId: String(r.project_id),
    providerId: String(r.provider_id) as ProviderId,
    modelId: r.model_id ? String(r.model_id) : null,
    thoughtLevel: r.thought_level ? String(r.thought_level) : null,
    modeId: r.mode_id ? String(r.mode_id) : null,
    acpSessionId: r.acp_session_id ? String(r.acp_session_id) : null,
    title: String(r.title),
    groupId: r.group_id ? String(r.group_id) : null,
    pinned: Boolean(Number(r.pinned ?? 0)),
    archived: Boolean(Number(r.archived ?? 0)),
    loomReferenceEnabled: Boolean(Number(r.loom_reference_enabled ?? 0)),
    linkedActionId: r.linked_action_id ? String(r.linked_action_id) : null,
    parentSessionId: r.parent_session_id ? String(r.parent_session_id) : null,
    parentMessageId: r.parent_message_id ? String(r.parent_message_id) : null,
    branchOriginMessageId: r.branch_origin_message_id ? String(r.branch_origin_message_id) : null,
    branchModelLabel: r.branch_model_label ? String(r.branch_model_label) : null,
    planMode: Boolean(Number(r.plan_mode ?? 0)),
    sortOrder: Number(r.sort_order ?? 0),
    ...(r.message_count !== undefined ? { messageCount: Number(r.message_count ?? 0) } : {}),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

export function listSessionsRows(
  db: DatabaseSync,
  projectId: string,
  query?: string,
  fts?: FtsState
): SessionRecord[] {
  const trimmed = (query ?? "").trim();
  if (!trimmed) {
    const rows = db
      .prepare(
        `SELECT ${SESSION_COLUMNS_S},
                  COALESCE(mc.message_count, 0) AS message_count
           FROM sessions s
           LEFT JOIN (
             SELECT session_id, COUNT(*) AS message_count
             FROM messages
             GROUP BY session_id
           ) mc ON mc.session_id = s.id
           WHERE s.project_id = ?
           ORDER BY s.sort_order ASC, s.updated_at DESC`
      )
      .all(projectId) as Array<Record<string, unknown>>;
    return rows.map((r) => mapSessionRow(r));
  }

  const pattern = `%${escapeLikePattern(trimmed)}%`;
  if (fts?.available && fts.usesTrigram && [...trimmed].length >= 3) {
    try {
      const ftsTerm = `"${trimmed.replace(/"/g, '""')}"`;
      const rows = db
        .prepare(
          `SELECT ${SESSION_COLUMNS_S},
                    COALESCE(mc.message_count, 0) AS message_count
             FROM sessions s
             LEFT JOIN (
               SELECT session_id, COUNT(*) AS message_count
               FROM messages
               GROUP BY session_id
             ) mc ON mc.session_id = s.id
             WHERE s.project_id = ?
               AND (
                 s.title LIKE ? ESCAPE '\\'
                 OR s.id IN (
                   SELECT DISTINCT session_id
                   FROM messages_fts
                   WHERE project_id = ? AND messages_fts MATCH ?
                 )
               )
             ORDER BY s.sort_order ASC, s.updated_at DESC`
        )
        .all(projectId, pattern, projectId, ftsTerm) as Array<Record<string, unknown>>;
      return rows.map((r) => mapSessionRow(r));
    } catch {
      // Fall back to literal LIKE when FTS5 table is absent or unavailable.
    }
  }

  const rows = db
    .prepare(
      `SELECT ${SESSION_COLUMNS_S},
                COALESCE(mc.message_count, 0) AS message_count
         FROM sessions s
         LEFT JOIN (
           SELECT session_id, COUNT(*) AS message_count
           FROM messages
           GROUP BY session_id
         ) mc ON mc.session_id = s.id
         WHERE s.project_id = ?
           AND (s.title LIKE ? ESCAPE '\\' OR EXISTS (SELECT 1 FROM messages m WHERE m.session_id = s.id AND m.content LIKE ? ESCAPE '\\'))
         ORDER BY s.sort_order ASC, s.updated_at DESC`
    )
    .all(projectId, pattern, pattern) as Array<Record<string, unknown>>;
  return rows.map((r) => mapSessionRow(r));
}

// Message matches already have excerpts. Only supplement them with distinct title matches.
export function searchSessionTitlesRows(
  db: DatabaseSync,
  projectId: string,
  query: string,
  seen: readonly string[]
) {
  const pattern = "%" + escapeLikePattern(query.trim()) + "%";
  const rows = db
    .prepare(`SELECT s.id,s.title,s.project_id,s.pinned FROM sessions s
 WHERE s.project_id=? AND s.title LIKE ? ESCAPE '\\'
 AND s.id NOT IN (SELECT value FROM json_each(?))
 ORDER BY s.sort_order ASC,s.updated_at DESC LIMIT 8`)
    .all(projectId, pattern, JSON.stringify(seen));
  return rows.map((r) => ({
    id: String(r.id),
    title: String(r.title),
    projectId: String(r.project_id),
    pinned: Boolean(r.pinned),
  }));
}

export function getSessionRow(db: DatabaseSync, sessionId: string): SessionRecord | null {
  const r = db
    .prepare(
      `SELECT ${SESSION_COLUMNS_S},
                (SELECT COUNT(*) FROM messages m WHERE m.session_id = s.id) AS message_count
         FROM sessions s WHERE s.id = ?`
    )
    .get(sessionId) as Record<string, unknown> | undefined;
  if (!r) return null;
  return mapSessionRow(r);
}

export function createSessionRow(
  db: DatabaseSync,
  projectId: string,
  providerId: ProviderId,
  title = "新对话"
): SessionRecord {
  const id = randomUUID();
  const now = new Date().toISOString();
  const minRow = db
    .prepare("SELECT COALESCE(MIN(sort_order), 0) AS min_order FROM sessions WHERE project_id = ?")
    .get(projectId) as { min_order: number };
  const nextOrder = Number(minRow?.min_order ?? 0) - 1;
  db.prepare(
    `INSERT INTO sessions (id, project_id, provider_id, model_id, thought_level, acp_session_id, title,
                               group_id, pinned, archived, sort_order, created_at, updated_at)
         VALUES (?, ?, ?, NULL, NULL, NULL, ?, NULL, 0, 0, ?, ?, ?)`
  ).run(id, projectId, providerId, title, nextOrder, now, now);
  return getSessionRow(db, id)!;
}

function listEmptyDefaultSessionsRows(db: DatabaseSync, projectId: string): SessionRecord[] {
  const rows = db
    .prepare(
      `SELECT ${SESSION_COLUMNS_S}
         FROM sessions s
         WHERE s.project_id = ?
           AND s.archived = 0
           AND s.linked_action_id IS NULL
           AND s.parent_session_id IS NULL
           AND s.title = '新对话'
           AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.session_id = s.id)
         ORDER BY s.pinned DESC, s.sort_order ASC, s.updated_at DESC`
    )
    .all(projectId) as Array<Record<string, unknown>>;
  return rows.map((r) => mapSessionRow(r));
}

export function pruneDuplicateEmptySessionsRows(
  db: DatabaseSync,
  projectId: string,
  excludeIds?: ReadonlySet<string>
): number {
  const candidates = listEmptyDefaultSessionsRows(db, projectId).filter((s) => !excludeIds?.has(s.id));
  if (candidates.length <= 1) return 0;
  const removable = candidates.slice(1).filter((s) => !s.pinned && !s.groupId);
  if (removable.length === 0) return 0;
  runTransaction(db, () => {
    const del = db.prepare("DELETE FROM sessions WHERE id = ?");
    for (const extra of removable) del.run(extra.id);
  });
  return removable.length;
}

export function createOrReuseEmptySessionRow(
  db: DatabaseSync,
  projectId: string,
  providerId: ProviderId,
  excludeIds?: ReadonlySet<string>
): SessionRecord {
  return runTransaction(db, () => {
    const candidates = listEmptyDefaultSessionsRows(db, projectId).filter((s) => !excludeIds?.has(s.id));
    if (candidates.length === 0) {
      return createSessionRow(db, projectId, providerId, "新对话");
    }
    const [reused, ...extras] = candidates;
    const removable = extras.filter((s) => !s.pinned && !s.groupId);
    if (removable.length > 0) {
      const del = db.prepare("DELETE FROM sessions WHERE id = ?");
      for (const extra of removable) del.run(extra.id);
    }
    const now = new Date().toISOString();
    const minRow = db
      .prepare("SELECT COALESCE(MIN(sort_order), 0) AS min_order FROM sessions WHERE project_id = ?")
      .get(projectId) as { min_order: number };
    const minOrder = Number(minRow?.min_order ?? 0);
    const nextOrder = reused.sortOrder <= minOrder ? reused.sortOrder : minOrder - 1;
    db.prepare(
      `UPDATE sessions
           SET provider_id = ?, model_id = NULL, thought_level = NULL, mode_id = NULL, acp_session_id = NULL,
               plan_mode = 0, active_goal_json = NULL, loom_reference_enabled = 0, history_scope_json = NULL,
               sort_order = ?, updated_at = ?
           WHERE id = ?`
    ).run(providerId, nextOrder, now, reused.id);
    return getSessionRow(db, reused.id)!;
  });
}

export function renameSessionRow(db: DatabaseSync, sessionId: string, title: string): SessionRecord {
  const trimmed = title.trim();
  if (!trimmed) throw new Error("对话名称不能为空");
  const now = new Date().toISOString();
  db.prepare("UPDATE sessions SET title = ?, updated_at = ? WHERE id = ?").run(trimmed, now, sessionId);
  const updated = getSessionRow(db, sessionId);
  if (!updated) throw new Error("会话不存在");
  return updated;
}

export function setSessionPinnedRow(db: DatabaseSync, sessionId: string, pinned: boolean): SessionRecord {
  db.prepare("UPDATE sessions SET pinned = ? WHERE id = ?").run(pinned ? 1 : 0, sessionId);
  const updated = getSessionRow(db, sessionId);
  if (!updated) throw new Error("会话不存在");
  return updated;
}

export function setSessionArchivedRow(db: DatabaseSync, sessionId: string, archived: boolean): SessionRecord {
  db.prepare(
    "UPDATE sessions SET archived = ?, pinned = CASE WHEN ? = 1 THEN 0 ELSE pinned END WHERE id = ?"
  ).run(archived ? 1 : 0, archived ? 1 : 0, sessionId);
  const updated = getSessionRow(db, sessionId);
  if (!updated) throw new Error("会话不存在");
  return updated;
}

export function moveSessionToGroupRow(
  db: DatabaseSync,
  sessionId: string,
  groupId: string | null
): SessionRecord {
  db.prepare("UPDATE sessions SET group_id = ? WHERE id = ?").run(groupId, sessionId);
  const updated = getSessionRow(db, sessionId);
  if (!updated) throw new Error("会话不存在");
  return updated;
}

export function reorderSessionsRows(
  db: DatabaseSync,
  projectId: string,
  sourceSessionId: string,
  targetSessionId: string
): SessionRecord[] {
  return runTransaction(db, () => {
    const list = listSessionsRows(db, projectId);
    const fromIdx = list.findIndex((s) => s.id === sourceSessionId);
    const toIdx = list.findIndex((s) => s.id === targetSessionId);
    if (fromIdx === -1 || toIdx === -1 || fromIdx === toIdx) return list;
    const [moved] = list.splice(fromIdx, 1);
    list.splice(toIdx, 0, moved);
    const stmt = db.prepare("UPDATE sessions SET sort_order = ? WHERE id = ?");
    for (const [idx, s] of list.entries()) {
      stmt.run(idx, s.id);
    }
    return listSessionsRows(db, projectId);
  });
}

export function updateSessionConfigRow(
  db: DatabaseSync,
  sessionId: string,
  patch: {
    providerId?: ProviderId;
    modelId?: string | null;
    thoughtLevel?: string | null;
    modeId?: string | null;
    loomReferenceEnabled?: boolean;
    linkedActionId?: string | null;
    resetAcp?: boolean;
  }
): SessionRecord {
  const current = getSessionRow(db, sessionId);
  if (!current) throw new Error("会话不存在");
  const now = new Date().toISOString();
  const nextProvider = patch.providerId ?? current.providerId;
  const providerChanged = patch.providerId !== undefined && patch.providerId !== current.providerId;
  const nextModel = patch.modelId !== undefined ? patch.modelId : providerChanged ? null : current.modelId;
  const nextThought =
    patch.thoughtLevel !== undefined ? patch.thoughtLevel : providerChanged ? null : current.thoughtLevel;
  const nextMode =
    patch.modeId !== undefined ? patch.modeId : providerChanged ? null : (current.modeId ?? null);
  const nextLoomRef =
    patch.loomReferenceEnabled !== undefined
      ? patch.loomReferenceEnabled
      : Boolean(current.loomReferenceEnabled);
  const nextLinkedActionId =
    patch.linkedActionId !== undefined ? patch.linkedActionId : (current.linkedActionId ?? null);
  const nextAcpId = providerChanged || patch.resetAcp ? null : current.acpSessionId;

  db.prepare(
    "UPDATE sessions SET provider_id = ?, model_id = ?, thought_level = ?, mode_id = ?, loom_reference_enabled = ?, linked_action_id = ?, acp_session_id = ?, updated_at = ? WHERE id = ?"
  ).run(
    nextProvider,
    nextModel,
    nextThought,
    nextMode,
    nextLoomRef ? 1 : 0,
    nextLinkedActionId,
    nextAcpId,
    now,
    sessionId
  );
  return getSessionRow(db, sessionId)!;
}

export function updateSessionAcpIdRow(db: DatabaseSync, sessionId: string, acpSessionId: string): void {
  const now = new Date().toISOString();
  db.prepare("UPDATE sessions SET acp_session_id = ?, updated_at = ? WHERE id = ?").run(
    acpSessionId,
    now,
    sessionId
  );
}

export function updateSessionTitleIfDefaultRow(
  db: DatabaseSync,
  sessionId: string,
  text: string
): SessionRecord | null {
  const session = getSessionRow(db, sessionId);
  if (!session || session.title !== "新对话") return null;
  const title = sanitizeFallbackSessionTitle(text);
  if (title === "新对话") return null;
  const now = new Date().toISOString();
  db.prepare("UPDATE sessions SET title = ?, updated_at = ? WHERE id = ?").run(title, now, sessionId);
  return getSessionRow(db, sessionId);
}

export function deleteSessionRow(db: DatabaseSync, fts: FtsState, sessionId: string): void {
  runTransaction(db, () => {
    deleteSessionFts(db, fts, sessionId);
    deleteSessionAuxiliaryRows(db, sessionId);
    db.prepare("DELETE FROM sessions WHERE id = ?").run(sessionId);
  });
}

export function getHistoryScopeRow(db: DatabaseSync, id: string): HistoryScope | null {
  const row = db.prepare("SELECT history_scope_json FROM sessions WHERE id=?").get(id);
  return parseHistoryScope(row?.history_scope_json);
}

export function saveHistoryScopeRow(db: DatabaseSync, id: string, scope: HistoryScope): void {
  db.prepare("UPDATE sessions SET history_scope_json=? WHERE id=?").run(JSON.stringify(scope), id);
}

export function inheritHistoryScopeRow(
  db: DatabaseSync,
  id: string,
  child: string,
  prefix?: MessageRecord[],
  source?: SessionRecord
): void {
  const next = deriveInheritedHistoryScope({
    scope: getHistoryScopeRow(db, id),
    prefix,
    source,
    nextStream: randomUUID(),
  });
  if (next) saveHistoryScopeRow(db, child, next);
}

export function applyScopedCompactionRow(
  db: DatabaseSync,
  fts: FtsState,
  sessionId: string,
  nextScope: HistoryScope,
  summaryContent: string,
  afterCreatedAt?: string | null,
  beforeCreatedAt?: string | null
): { summaryMessage: MessageRecord } {
  return runTransaction(db, () => {
    const afterMs = afterCreatedAt ? Date.parse(afterCreatedAt) : Number.NaN;
    const beforeMs = beforeCreatedAt ? Date.parse(beforeCreatedAt) : Number.NaN;
    const summaryTs =
      Number.isFinite(afterMs) && Number.isFinite(beforeMs) && afterMs + 1 < beforeMs
        ? new Date(afterMs + 1).toISOString()
        : Number.isFinite(beforeMs)
          ? new Date(beforeMs).toISOString()
          : new Date().toISOString();
    const id = randomUUID();
    const compactionId = `compact-${Date.now().toString(36)}`;
    const blocks: TimelineBlock[] = [
      {
        id: `blk-${compactionId}`,
        type: "compaction",
        compactionId,
        status: "completed",
        summary: summaryContent,
      },
    ];
    db.prepare(
      "INSERT INTO messages (id, session_id, role, content, thought, tool_calls_json, blocks_json, attachments_json, provider_id, created_at) VALUES (?, ?, 'system', ?, '', '[]', ?, '[]', NULL, ?)"
    ).run(id, sessionId, summaryContent, JSON.stringify(blocks), summaryTs);
    indexMessageFts(db, fts, id, sessionId, summaryContent);
    const persistedScope = { ...nextScope, exclude: [...new Set([...nextScope.exclude, id])] };
    db.prepare(
      "UPDATE sessions SET history_scope_json = ?, acp_session_id = NULL, updated_at = ? WHERE id = ?"
    ).run(JSON.stringify(persistedScope), new Date().toISOString(), sessionId);
    return {
      summaryMessage: {
        id,
        sessionId,
        role: "system",
        content: summaryContent,
        thought: "",
        toolCalls: [],
        blocks,
        providerId: null,
        createdAt: summaryTs,
      },
    };
  });
}

export function forkSessionFromMessageRow(
  db: DatabaseSync,
  fts: FtsState,
  sessionId: string,
  messageId: string
): SessionRecord {
  const source = getSessionRow(db, sessionId);
  if (!source) throw new Error("原会话不存在");
  const messages = listMessagesRows(db, sessionId);
  const idx = messages.findIndex((m) => m.id === messageId);
  if (idx < 0) throw new Error("找不到目标历史消息");
  const prefix = messages.slice(0, idx + 1);
  const baseTitle = source.title.replace(/（分支\d*）$/, "").trim() || "对话";
  const forkTitle = `${baseTitle.slice(0, 26)}（分支）`;

  return runTransaction(db, () => {
    const forked = createSessionRow(db, source.projectId, source.providerId, forkTitle);
    updateSessionConfigRow(db, forked.id, {
      modelId: source.modelId,
      thoughtLevel: source.thoughtLevel,
      modeId: source.modeId ?? null,
      loomReferenceEnabled: false,
    });
    const insertStmt = db.prepare(
      `INSERT INTO messages (id, session_id, role, content, thought, tool_calls_json, blocks_json, attachments_json, image_payloads_json, has_external_media, provider_id, created_at, origin_message_id)
         SELECT ?, ?, role, content, thought, tool_calls_json, blocks_json, attachments_json, image_payloads_json, has_external_media, provider_id, created_at, COALESCE(origin_message_id, id)
         FROM messages WHERE id = ?`
    );
    for (const msg of prefix) {
      const newMsgId = randomUUID();
      insertStmt.run(newMsgId, forked.id, msg.id);
      indexMessageFts(db, fts, newMsgId, forked.id, msg.content);
    }
    inheritHistoryScopeRow(db, source.id, forked.id, prefix);
    return getSessionRow(db, forked.id)!;
  });
}

export function cloneSessionSnapshotRow(
  db: DatabaseSync,
  fts: FtsState,
  source: SessionRecord,
  title: string,
  messages: MessageRecord[]
): SessionRecord {
  const cloned = createSessionRow(db, source.projectId, source.providerId, title);
  updateSessionConfigRow(db, cloned.id, {
    modelId: source.modelId,
    thoughtLevel: source.thoughtLevel,
    modeId: source.modeId ?? null,
    loomReferenceEnabled: false,
  });
  const insertStmt = db.prepare(
    `INSERT INTO messages (id, session_id, role, content, thought, tool_calls_json, blocks_json, attachments_json, image_payloads_json, has_external_media, provider_id, created_at, origin_message_id)
       SELECT ?, ?, role, content, thought, tool_calls_json, blocks_json, attachments_json, image_payloads_json, has_external_media, provider_id, created_at, COALESCE(origin_message_id, id)
       FROM messages WHERE id = ?`
  );
  for (const msg of messages) {
    const newMsgId = randomUUID();
    insertStmt.run(newMsgId, cloned.id, msg.id);
    indexMessageFts(db, fts, newMsgId, cloned.id, msg.content);
  }
  inheritHistoryScopeRow(db, source.id, cloned.id);
  return getSessionRow(db, cloned.id)!;
}
