import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type {
  MessageRecord,
  PromptAttachment,
  ProviderId,
  SessionRecord,
  TimelineBlock,
  ToolCallItem,
} from "@veloom/shared";
import { extractPureUserChatTextForLoom } from "@veloom/shared/ChatUserTextFilter.js";
import { splitChatImagePayloads } from "./ChatAttachments.js";
import { parseHistoryScope, scopedHistory } from "./ConversationHistory.js";
import { deleteMessageFtsByIds, type FtsState, indexMessageFts, runTransaction } from "./DatabaseSchema.js";
import { externalizeLargeImagePayloads, hydrateImagePayloads } from "./StorageHygiene.js";

export interface MessageSearchHit {
  messageId: string;
  sessionId: string;
  projectId: string;
  projectName: string;
  sessionTitle: string;
  role: string;
  snippet: string;
  createdAt: string;
}

export interface SearchMessagesOptions {
  projectId?: string | null;
  excludeArchived?: boolean;
}

export interface MessageInput {
  sessionId: string;
  role: MessageRecord["role"];
  content: string;
  thought?: string;
  toolCalls?: ToolCallItem[];
  blocks?: TimelineBlock[];
  attachments?: PromptAttachment[];
  providerId?: ProviderId | null;
}

import { stripInternalProtocolTags } from "./InternalProtocolText.js";

export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

function buildExcerptSnippet(text: string, query: string, maxLen = 110): string {
  const flat = stripInternalProtocolTags(text).replace(/\s+/g, " ").trim();
  if (!flat) return "";
  const lower = flat.toLowerCase();
  const q = query.trim().toLowerCase();
  const idx = q ? lower.indexOf(q) : -1;
  if (idx === -1) {
    return flat.length > maxLen ? `${flat.slice(0, maxLen)}…` : flat;
  }
  const half = Math.floor((maxLen - q.length) / 2);
  const start = Math.max(0, idx - Math.max(20, half));
  const end = Math.min(flat.length, start + maxLen);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < flat.length ? "…" : "";
  return `${prefix}${flat.slice(start, end)}${suffix}`;
}

export function getMessageAttachmentsForPromptRow(
  db: DatabaseSync,
  message: Pick<MessageRecord, "id" | "attachments">,
  dataDir?: string | null
): PromptAttachment[] {
  const items = message.attachments ?? [];
  if (!items.some((item) => item.kind === "image" && !item.dataBase64)) return items;
  const row = db.prepare("SELECT image_payloads_json FROM messages WHERE id = ?").get(message.id);
  if (typeof row?.image_payloads_json !== "string") return items;
  const hydratedJson = hydrateImagePayloads(dataDir, row.image_payloads_json) ?? row.image_payloads_json;
  let large: Record<number, string> = {};
  try {
    const parsed = JSON.parse(hydratedJson) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      large = parsed as Record<number, string>;
    }
  } catch {
    return items;
  }
  return items.map((item, i) => (typeof large[i] === "string" ? { ...item, dataBase64: large[i] } : item));
}

export function listMatterChatOptionsRows(
  db: DatabaseSync
): Array<{ id: string; name: string; projectId: string }> {
  return db
    .prepare(
      "SELECT id, title AS name, project_id AS projectId FROM sessions WHERE archived=0 AND loom_reference_enabled=1 ORDER BY updated_at DESC"
    )
    .all() as Array<{ id: string; name: string; projectId: string }>;
}

export {
  buildConversationHandoff,
  CANCELLED_ASSISTANT_NOTICE_TITLE,
  FAILED_USER_TURN_BLOCK_ID,
  isCancelledAssistantMessage,
  isFailedUserTurnMessage,
} from "./ConversationHistory.js";

import { snapshotConversation } from "./ConversationHistory.js";

export function markMessageBlocksRow(db: DatabaseSync, messageId: string, blocks: TimelineBlock[]): void {
  db.prepare("UPDATE messages SET blocks_json = ? WHERE id = ?").run(JSON.stringify(blocks), messageId);
}

export function listMatterChatRows(
  db: DatabaseSync,
  sessionId: string,
  after: string,
  until: string,
  skip: number
): Array<{ id: string; origin: string | null; at: string; content: string }> {
  const rows = db
    .prepare(
      "SELECT m.id, m.origin_message_id AS origin, m.created_at AS at, m.content FROM messages m JOIN sessions s ON m.session_id=s.id " +
        "WHERE m.session_id=? AND m.role='user' AND s.loom_reference_enabled=1 AND s.archived=0 AND m.created_at>=? AND m.created_at<=? " +
        "AND (m.blocks_json IS NULL OR instr(m.blocks_json, '\"turn-failed\"') = 0) " +
        // A numbered briefing is a user instruction about existing material, never a new independent source.
        "AND (m.attachments_json IS NULL OR CASE WHEN json_valid(m.attachments_json) THEN NOT EXISTS (" +
        "SELECT 1 FROM json_each(m.attachments_json) a WHERE a.type!='object' OR json_type(a.value,'$.brief') IS NOT NULL) ELSE 0 END) " +
        "ORDER BY m.created_at DESC,m.rowid DESC LIMIT 24 OFFSET ?"
    )
    .all(sessionId, after, until, skip) as Array<{
    id: string;
    origin: string | null;
    at: string;
    content: string;
  }>;
  return rows.map((row) => ({
    ...row,
    content: extractPureUserChatTextForLoom(row.content),
  }));
}

const SHORT_CJK_RE = /^[\u3400-\u9fff]{2}$/;
const shortFtsStateMap = new WeakMap<
  DatabaseSync,
  { ready: boolean; version: number; triggersInstalled: boolean }
>();

function encodeCjkBigrams(text: string): string {
  const tokens: string[] = [];
  for (let i = 0; i < text.length - 1; i += 1) {
    const a = text.charCodeAt(i);
    const b = text.charCodeAt(i + 1);
    if (a >= 0x3400 && a <= 0x9fff && b >= 0x3400 && b <= 0x9fff) {
      tokens.push(`${a.toString(36)}_${b.toString(36)}`);
    }
  }
  return tokens.join(" ");
}

function matchShortCjkBigramMessageIds(db: DatabaseSync, twoCharTerm: string): number[] | null {
  if (!SHORT_CJK_RE.test(twoCharTerm)) return null;
  const token = `${twoCharTerm.charCodeAt(0).toString(36)}_${twoCharTerm.charCodeAt(1).toString(36)}`;
  try {
    let state = shortFtsStateMap.get(db);
    if (!state?.triggersInstalled) {
      // Avoid installing TEMP triggers inside an active transaction that may roll back.
      if (db.isTransaction) return null;
      db.exec(`
        CREATE TABLE IF NOT EXISTS temp.messages_bi_fts_meta (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          dirty INTEGER NOT NULL DEFAULT 1
        );
        INSERT OR IGNORE INTO temp.messages_bi_fts_meta(id, dirty) VALUES (1, 1);
        CREATE TEMP TRIGGER IF NOT EXISTS messages_bi_fts_ins AFTER INSERT ON main.messages BEGIN
          UPDATE temp.messages_bi_fts_meta SET dirty = 1 WHERE id = 1;
        END;
        CREATE TEMP TRIGGER IF NOT EXISTS messages_bi_fts_upd AFTER UPDATE ON main.messages BEGIN
          UPDATE temp.messages_bi_fts_meta SET dirty = 1 WHERE id = 1;
        END;
        CREATE TEMP TRIGGER IF NOT EXISTS messages_bi_fts_del AFTER DELETE ON main.messages BEGIN
          UPDATE temp.messages_bi_fts_meta SET dirty = 1 WHERE id = 1;
        END;
      `);
      state = { ready: false, version: -1, triggersInstalled: true };
      shortFtsStateMap.set(db, state);
    }
    const version = Number(db.prepare("PRAGMA main.data_version").get()?.data_version ?? 0);
    const meta = db.prepare("SELECT dirty FROM temp.messages_bi_fts_meta WHERE id = 1").get() as
      | { dirty?: number }
      | undefined;
    const isDirty = Number(meta?.dirty ?? 1) !== 0;
    if (!state.ready || state.version !== version || isDirty) {
      if (db.isTransaction) return null;
      db.exec("DROP TABLE IF EXISTS temp.messages_bi_fts;");
      db.exec(
        "CREATE VIRTUAL TABLE temp.messages_bi_fts USING fts5(tokens, tokenize='unicode61 tokenchars \"_\"');"
      );
      const insert = db.prepare("INSERT INTO temp.messages_bi_fts(rowid, tokens) VALUES (?, ?)");
      for (const row of db.prepare("SELECT rowid, content FROM messages").iterate() as Iterable<{
        rowid: number;
        content: string;
      }>) {
        const encoded = encodeCjkBigrams(row.content ?? "");
        if (encoded) insert.run(row.rowid, encoded);
      }
      db.prepare("UPDATE temp.messages_bi_fts_meta SET dirty = 0 WHERE id = 1").run();
      state.ready = true;
      state.version = version;
    }
    const hits = db
      .prepare("SELECT rowid FROM temp.messages_bi_fts WHERE messages_bi_fts MATCH ?")
      .all(`"${token}"`) as Array<{ rowid: number }>;
    return hits.map((h) => Number(h.rowid));
  } catch {
    return null;
  }
}

export function listMessagesRows(
  db: DatabaseSync,
  sessionId: string,
  skip = 0,
  options?: { tailLimit?: number }
): MessageRecord[] {
  const tailLimit =
    options?.tailLimit !== undefined && Number.isFinite(options.tailLimit) && options.tailLimit > 0
      ? Math.floor(options.tailLimit)
      : null;
  const rows =
    tailLimit !== null && skip === 0
      ? (
          db
            .prepare(
              "SELECT id, origin_message_id, session_id, role, content, thought, tool_calls_json, blocks_json, attachments_json, provider_id, created_at FROM messages WHERE session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?"
            )
            .all(sessionId, tailLimit) as Array<Record<string, string | null>>
        ).reverse()
      : (db
          .prepare(
            "SELECT id, origin_message_id, session_id, role, content, thought, tool_calls_json, blocks_json, attachments_json, provider_id, created_at FROM messages WHERE session_id = ? ORDER BY created_at ASC, rowid ASC LIMIT -1 OFFSET ?"
          )
          .all(sessionId, skip) as Array<Record<string, string | null>>);
  return rows.map((r) => {
    let blocks: TimelineBlock[] | undefined;
    try {
      const parsed = JSON.parse((r.blocks_json as string) || "[]") as TimelineBlock[];
      if (Array.isArray(parsed) && parsed.length > 0) {
        blocks = parsed;
      }
    } catch {
      blocks = undefined;
    }
    let attachments: PromptAttachment[] | undefined;
    try {
      const parsed = JSON.parse((r.attachments_json as string) || "[]") as PromptAttachment[];
      if (Array.isArray(parsed) && parsed.length > 0) {
        attachments = parsed;
      }
    } catch {
      attachments = undefined;
    }
    let toolCalls: ToolCallItem[] = [];
    try {
      const parsed = JSON.parse((r.tool_calls_json as string) || "[]") as ToolCallItem[];
      if (Array.isArray(parsed)) {
        toolCalls = parsed;
      }
    } catch {
      toolCalls = [];
    }
    return {
      id: r.id as string,
      originMessageId: r.origin_message_id ?? undefined,
      sessionId: r.session_id as string,
      role: r.role as MessageRecord["role"],
      content: (r.content as string) ?? "",
      thought: (r.thought as string) ?? "",
      toolCalls,
      blocks,
      attachments,
      providerId: (r.provider_id as ProviderId | null) ?? null,
      createdAt: r.created_at as string,
    };
  });
}

export function addMessageRow(
  db: DatabaseSync,
  fts: FtsState,
  params: MessageInput,
  dataDir?: string | null
): MessageRecord {
  return runTransaction(db, () => {
    const id = randomUUID();
    const now = new Date().toISOString();
    const thought = params.thought ?? "";
    const toolCalls = params.toolCalls ?? [];
    const blocks = params.blocks ?? [];
    const { attachments, payloads } = splitChatImagePayloads(
      (params.attachments ?? []).map((item) => {
        // Writers that only supplied the mention identity still need a fixed snapshot at insert time.
        if (item.kind !== "conversation" || !item.sessionId || item.resolvedReferenceText !== undefined)
          return item;
        const source = db
          .prepare("SELECT title, history_scope_json FROM sessions WHERE id = ?")
          .get(item.sessionId) as { title?: unknown; history_scope_json?: unknown } | undefined;
        return source
          ? snapshotConversation(
              item,
              String(source.title || item.name),
              scopedHistory(
                listMessagesRows(db, item.sessionId),
                parseHistoryScope(source.history_scope_json)
              )
            )
          : item;
      })
    );
    const providerId = params.providerId ?? null;
    const serializedPayloads = externalizeLargeImagePayloads(dataDir, payloads);
    const hasExternalMedia = serializedPayloads?.includes("externalMediaPath") ? 1 : 0;
    db.prepare(
      "INSERT INTO messages (id, session_id, role, content, thought, tool_calls_json, blocks_json, attachments_json, image_payloads_json, has_external_media, provider_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    ).run(
      id,
      params.sessionId,
      params.role,
      params.content,
      thought,
      JSON.stringify(toolCalls),
      JSON.stringify(blocks),
      JSON.stringify(attachments),
      serializedPayloads,
      hasExternalMedia,
      providerId,
      now
    );
    db.prepare("UPDATE sessions SET updated_at = ? WHERE id = ?").run(now, params.sessionId);
    indexMessageFts(db, fts, id, params.sessionId, params.content);
    return {
      id,
      sessionId: params.sessionId,
      role: params.role,
      content: params.content,
      thought,
      toolCalls,
      blocks: blocks.length > 0 ? blocks : undefined,
      attachments: attachments.length > 0 ? attachments : undefined,
      providerId,
      createdAt: now,
    };
  });
}

function stripSuffixLabel(title: string, suffix: string): string {
  return title.endsWith(suffix) ? title.slice(0, title.length - suffix.length).trim() : title.trim();
}

export function replaceTurnFromRows(
  db: DatabaseSync,
  fts: FtsState,
  helpers: {
    getSession: (sessionId: string) => SessionRecord | null;
    updateSessionAcpId: (sessionId: string, acpSessionId: string) => void;
    updateSessionConfig?: (
      sessionId: string,
      patch: {
        providerId?: ProviderId;
        modelId?: string | null;
        thoughtLevel?: string | null;
        modeId?: string | null;
        resetAcp?: boolean;
      }
    ) => SessionRecord;
    cloneBackupSession?: (source: SessionRecord, title: string, messages: MessageRecord[]) => SessionRecord;
  },
  params: {
    expectedIds: string[];
    fromIndex: number;
    expectedProviderId?: ProviderId;
    nextSessionConfig?: {
      providerId: ProviderId;
      modelId: string | null;
      thoughtLevel?: string | null;
      modeId?: string | null;
    };
    user: MessageInput;
    assistant: MessageInput;
    appendToExistingAnchor?: boolean;
    intermediate?: MessageInput[];
    onIntermediateSaved?: (messages: MessageRecord[]) => void;
    acpSessionId?: string;
    onBackupSessionCreated?: (backup: SessionRecord) => void;
    onUserMessageReplaced?: (oldId: string, newId: string) => void;
    dataDir?: string | null;
    retryTurnId?: string | null;
  }
): MessageRecord {
  const {
    expectedIds,
    fromIndex,
    expectedProviderId,
    nextSessionConfig,
    user,
    assistant,
    acpSessionId,
    onBackupSessionCreated,
    onUserMessageReplaced,
    dataDir,
  } = params;
  const { saved, createdBackup, intermediate, replacedUserPair } = runTransaction(db, () => {
    const current = listMessagesRows(db, user.sessionId);
    const sourceSession = helpers.getSession(user.sessionId);
    const requiredProviderId = expectedProviderId ?? user.providerId;
    if (
      current.length !== expectedIds.length ||
      current.some((message, index) => message.id !== expectedIds[index]) ||
      current[fromIndex]?.role !== "user" ||
      sourceSession?.archived ||
      sourceSession?.providerId !== requiredProviderId ||
      (params.appendToExistingAnchor && fromIndex !== current.length - 1)
    ) {
      throw new Error("对话已更新，请重新选择要重试的消息");
    }
    let createdBackup: SessionRecord | null = null;
    let replacedUserPair: { oldId: string; newId: string } | null = null;
    if (params.appendToExistingAnchor) {
      markMessageBlocksRow(db, current[fromIndex].id, []);
    } else {
      const hasSubsequentUserTurns = current.slice(fromIndex + 1).some((m) => m.role === "user");
      if (hasSubsequentUserTurns && sourceSession && helpers.cloneBackupSession) {
        const cleanBase =
          stripSuffixLabel(stripSuffixLabel(sourceSession.title, "（重发前备份）"), "（分支）") || "对话";
        const backupTitle = `${cleanBase.slice(0, 22)}（重发前备份）`;
        createdBackup = helpers.cloneBackupSession(sourceSession, backupTitle, current);
      }
      const replacedUserId = current[fromIndex]?.id;
      const discarded = current.slice(fromIndex).map((message) => message.id);
      const remove = db.prepare("DELETE FROM messages WHERE id = ?");
      for (const id of discarded) remove.run(id);
      deleteMessageFtsByIds(db, fts, discarded);
      if (nextSessionConfig && helpers.updateSessionConfig) {
        helpers.updateSessionConfig(user.sessionId, {
          providerId: nextSessionConfig.providerId,
          modelId: nextSessionConfig.modelId,
          thoughtLevel: nextSessionConfig.thoughtLevel ?? null,
          modeId: nextSessionConfig.modeId ?? null,
          resetAcp: true,
        });
      }
      const insertedUser = addMessageRow(db, fts, user, dataDir);
      if (replacedUserId) {
        replacedUserPair = { oldId: replacedUserId, newId: insertedUser.id };
        db.prepare(
          "UPDATE sessions SET branch_origin_message_id = ? WHERE id = ? AND branch_origin_message_id = ?"
        ).run(insertedUser.id, user.sessionId, replacedUserId);
        db.prepare(
          "UPDATE sessions SET parent_message_id = ? WHERE parent_session_id = ? AND parent_message_id = ?"
        ).run(insertedUser.id, user.sessionId, replacedUserId);
        try {
          const delCp = db.prepare(
            "DELETE FROM turn_checkpoints WHERE session_id = ? AND anchor_message_id = ?"
          );
          for (const discardedId of discarded) {
            if (discardedId !== replacedUserId) delCp.run(user.sessionId, discardedId);
          }
          if (params.retryTurnId) {
            db.prepare(
              "DELETE FROM turn_checkpoints WHERE session_id = ? AND anchor_message_id = ? AND turn_id != ?"
            ).run(user.sessionId, replacedUserId, params.retryTurnId);
            db.prepare(
              "UPDATE turn_checkpoints SET anchor_message_id = ? WHERE session_id = ? AND anchor_message_id = ? AND turn_id = ?"
            ).run(insertedUser.id, user.sessionId, replacedUserId, params.retryTurnId);
          } else {
            db.prepare(
              "UPDATE turn_checkpoints SET anchor_message_id = ? WHERE session_id = ? AND anchor_message_id = ?"
            ).run(insertedUser.id, user.sessionId, replacedUserId);
          }
        } catch (err) {
          if (!String(err).includes("no such table")) throw err;
        }
      }
    }
    const intermediate = (params.intermediate ?? []).map((message) =>
      addMessageRow(db, fts, message, dataDir)
    );
    const saved = addMessageRow(db, fts, assistant, dataDir);
    if (acpSessionId) helpers.updateSessionAcpId(user.sessionId, acpSessionId);
    return { saved, createdBackup, intermediate, replacedUserPair };
  });
  if (replacedUserPair) {
    onUserMessageReplaced?.(replacedUserPair.oldId, replacedUserPair.newId);
  }
  if (intermediate.length) params.onIntermediateSaved?.(intermediate);
  if (createdBackup) {
    onBackupSessionCreated?.(createdBackup);
  }
  return saved;
}

export function searchMessagesRows(
  db: DatabaseSync,
  fts: FtsState,
  query: string,
  preferredProjectId?: string | null,
  limit = 12,
  options?: SearchMessagesOptions
): MessageSearchHit[] {
  const trimmed = query.trim();
  if (!trimmed || limit <= 0) return [];
  const hardProjectId = options?.projectId?.trim() || null;
  const excludeArchived = options?.excludeArchived === true;
  const effectivePreferredProjectId = preferredProjectId ?? hardProjectId ?? "";

  const findMatches = (useFts: boolean): MessageSearchHit[] => {
    const source = useFts ? "JOIN messages_fts ON messages_fts.message_id = m.id" : "";
    const predicate = useFts ? "messages_fts MATCH ?" : "m.content LIKE ? ESCAPE '\\'";
    const term = useFts ? `"${trimmed.replace(/"/g, '""')}"` : `%${escapeLikePattern(trimmed)}%`;
    const filterClauses = ["p.hidden = 0"];
    const filterParams: Array<string | number> = [];
    if (hardProjectId) {
      filterClauses.push("s.project_id = ?");
      filterParams.push(hardProjectId);
    }
    if (excludeArchived) {
      filterClauses.push("s.archived = 0");
    }
    const rows = db
      .prepare(`
        WITH ranked AS (
          SELECT m.rowid AS message_rowid,
                 row_number() OVER (PARTITION BY m.session_id ORDER BY m.created_at DESC, m.rowid DESC) AS position
          FROM messages m
          ${source}
          JOIN sessions s ON s.id = m.session_id
          JOIN projects p ON p.id = s.project_id
          WHERE ${predicate} AND ${filterClauses.join(" AND ")}
        )
        SELECT m.id AS message_id, m.session_id, s.project_id, m.content, m.role, m.created_at,
               s.title AS session_title, p.name AS project_name
        FROM ranked
        JOIN messages m ON m.rowid = ranked.message_rowid
        JOIN sessions s ON s.id = m.session_id
        JOIN projects p ON p.id = s.project_id
        WHERE ranked.position = 1
        ORDER BY CASE WHEN p.id = ? THEN 0 ELSE 1 END, m.created_at DESC, m.rowid DESC
        LIMIT ?
      `)
      .all(term, ...filterParams, effectivePreferredProjectId, limit) as Array<Record<string, string>>;
    return rows.map((r) => ({
      messageId: r.message_id,
      sessionId: r.session_id,
      projectId: r.project_id,
      projectName: r.project_name,
      sessionTitle: r.session_title,
      role: r.role,
      snippet: buildExcerptSnippet(r.content, trimmed),
      createdAt: r.created_at,
    }));
  };

  let hits: MessageSearchHit[] = [];
  let ftsHandled = false;
  const trimmedLen = [...trimmed].length;
  const indexable = trimmedLen >= 3;
  if (fts.available && (!fts.usesTrigram || indexable)) {
    try {
      hits = findMatches(true);
      ftsHandled = fts.usesTrigram && indexable;
    } catch {
      // A database without a working FTS index can still use literal substring matching.
    }
  } else if (trimmedLen === 2 && SHORT_CJK_RE.test(trimmed)) {
    const rowids = matchShortCjkBigramMessageIds(db, trimmed);
    if (rowids !== null) {
      if (rowids.length === 0) return [];
      const filterClauses = ["p.hidden = 0", "m.rowid IN (SELECT value FROM json_each(?))"];
      const filterParams: Array<string | number> = [JSON.stringify(rowids)];
      if (hardProjectId) {
        filterClauses.push("s.project_id = ?");
        filterParams.push(hardProjectId);
      }
      if (excludeArchived) {
        filterClauses.push("s.archived = 0");
      }
      const rows = db
        .prepare(`
          WITH ranked AS (
            SELECT m.rowid AS message_rowid,
                   row_number() OVER (PARTITION BY m.session_id ORDER BY m.created_at DESC, m.rowid DESC) AS position
            FROM messages m
            JOIN sessions s ON s.id = m.session_id
            JOIN projects p ON p.id = s.project_id
            WHERE ${filterClauses.join(" AND ")}
          )
          SELECT m.id AS message_id, m.session_id, s.project_id, m.content, m.role, m.created_at,
                 s.title AS session_title, p.name AS project_name
          FROM ranked
          JOIN messages m ON m.rowid = ranked.message_rowid
          JOIN sessions s ON s.id = m.session_id
          JOIN projects p ON p.id = s.project_id
          WHERE ranked.position = 1
          ORDER BY CASE WHEN p.id = ? THEN 0 ELSE 1 END, m.created_at DESC, m.rowid DESC
          LIMIT ?
        `)
        .all(...filterParams, effectivePreferredProjectId, limit) as Array<Record<string, string>>;
      return rows.map((r) => ({
        messageId: r.message_id,
        sessionId: r.session_id,
        projectId: r.project_id,
        projectName: r.project_name,
        sessionTitle: r.session_title,
        role: r.role,
        snippet: buildExcerptSnippet(r.content, trimmed),
        createdAt: r.created_at,
      }));
    }
  }
  if (ftsHandled || hits.length >= limit) return hits;
  const indexedSessions = new Set(hits.map((hit) => hit.sessionId));
  const additional = findMatches(false).filter((hit) => !indexedSessions.has(hit.sessionId));
  return hits
    .concat(additional)
    .sort(
      (a, b) =>
        Number(b.projectId === effectivePreferredProjectId) -
          Number(a.projectId === effectivePreferredProjectId) || b.createdAt.localeCompare(a.createdAt)
    )
    .slice(0, limit);
}

export function replaceSessionMessagesWithCompactionRows(
  db: DatabaseSync,
  fts: FtsState,
  sessionId: string,
  summaryContent: string,
  keepRecentCount = 4,
  compactedMessageIds?: string[]
): { compactedCount: number; summaryMessage: MessageRecord } {
  return runTransaction(db, () => {
    const all = listMessagesRows(db, sessionId);
    let toRemove: MessageRecord[];
    let kept: MessageRecord[];
    if (compactedMessageIds && compactedMessageIds.length > 0) {
      const targetSet = new Set(compactedMessageIds);
      toRemove = all.filter((m) => targetSet.has(m.id));
      kept = all.filter((m) => !targetSet.has(m.id));
    } else {
      const keepCount = Math.max(0, Math.min(keepRecentCount, Math.max(0, all.length - 2)));
      const splitIdx = Math.max(0, all.length - keepCount);
      toRemove = all.slice(0, splitIdx);
      kept = all.slice(splitIdx);
    }

    if (toRemove.length === 0) {
      return {
        compactedCount: 0,
        summaryMessage: all[0] ?? {
          id: "",
          sessionId,
          role: "system",
          content: "",
          thought: "",
          toolCalls: [],
          providerId: null,
          createdAt: new Date().toISOString(),
        },
      };
    }

    const delStmt = db.prepare("DELETE FROM messages WHERE id = ?");
    for (const m of toRemove) {
      delStmt.run(m.id);
    }
    deleteMessageFtsByIds(
      db,
      fts,
      toRemove.map((m) => m.id)
    );

    const firstKeptTs = kept[0] ? Date.parse(kept[0].createdAt) : Date.now();
    const summaryTs = new Date(
      Math.max(0, (Number.isFinite(firstKeptTs) ? firstKeptTs : Date.now()) - 1000)
    ).toISOString();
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
    db.prepare("UPDATE sessions SET acp_session_id = NULL, updated_at = ? WHERE id = ?").run(
      new Date().toISOString(),
      sessionId
    );

    return {
      compactedCount: toRemove.length,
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

interface TranscriptCursor {
  sessionId: string;
  version: number;
  count: number;
  timestamp: string;
  token: string;
}

const transcriptState = new WeakMap<DatabaseSync, { cursor?: TranscriptCursor }>();

// Keep only a cursor in the main process. Any rewrite, deletion, backdated
// insert, database replacement or external commit forces a complete refresh.
// Trigger invalidations during a rollback merely cause an extra full read.
export function readTranscript(db: DatabaseSync, sessionId: string, token: string | null) {
  let state = transcriptState.get(db);
  if (!state) {
    // Do not create TEMP triggers inside an active transaction that may roll back
    // and leave transcriptState populated without live invalidation triggers.
    if (db.isTransaction) {
      return { rows: listMessagesRows(db, sessionId), append: false, token: randomUUID() };
    }
    const local: { cursor?: TranscriptCursor } = {};
    db.function("veloom_invalidate_history", { directOnly: true }, (session, time) => {
      const cursor = local.cursor;
      if (cursor?.sessionId === session && (time == null || String(time) < cursor.timestamp))
        local.cursor = undefined;
      return null;
    });
    db.exec(`
   CREATE TEMP TRIGGER transcript_updated AFTER UPDATE ON main.messages BEGIN
    SELECT veloom_invalidate_history(old.session_id,NULL),veloom_invalidate_history(new.session_id,NULL);
   END;
   CREATE TEMP TRIGGER transcript_removed AFTER DELETE ON main.messages BEGIN
    SELECT veloom_invalidate_history(old.session_id,NULL);
   END;
   CREATE TEMP TRIGGER transcript_replace BEFORE INSERT ON main.messages BEGIN
    SELECT veloom_invalidate_history(session_id,NULL) FROM messages WHERE id=new.id;
   END;
   CREATE TEMP TRIGGER transcript_inserted AFTER INSERT ON main.messages BEGIN
    SELECT veloom_invalidate_history(new.session_id,
      CASE WHEN EXISTS (SELECT 1 FROM messages WHERE session_id=new.session_id
         AND created_at=new.created_at AND rowid>new.rowid) THEN NULL ELSE new.created_at END);
   END;
  `);
    state = local;
    transcriptState.set(db, state);
  }
  const version = Number(db.prepare("PRAGMA main.data_version").get()?.data_version);
  const prev = state.cursor;
  const append =
    !!prev &&
    prev.token === token &&
    prev.sessionId === sessionId &&
    prev.version === version &&
    !db.isTransaction;
  const skip = append ? prev.count : 0;
  const rows = listMessagesRows(db, sessionId, skip);
  const next = randomUUID();
  // An external writer may commit between reading data_version and reading
  // the suffix. Never concatenate that suffix with an older prefix.
  if (append && version !== Number(db.prepare("PRAGMA main.data_version").get()?.data_version)) {
    state.cursor = undefined;
    return { rows: listMessagesRows(db, sessionId), append: false, token: next };
  }
  state.cursor = db.isTransaction
    ? undefined
    : {
        sessionId,
        version,
        count: skip + rows.length,
        timestamp: rows.at(-1)?.createdAt ?? (append ? prev.timestamp : ""),
        token: next,
      };
  return { rows, append, token: next };
}
