import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, renameSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  ConversationGroup,
  ConversationOrganization,
  MessageRecord,
  ProjectRecord,
  PromptAttachment,
  ProviderId,
  ScheduledLoomTarget,
  ScheduledTaskInput,
  ScheduledTaskRecord,
  ScheduledTaskRunRecord,
  SessionRecord,
  TimelineBlock,
  ToolCallItem,
  UsageEventInput,
  UsageRange,
  UsageStatsSummary,
} from "../../../packages/shared/src/Types.js";
import {
  deleteMessageFtsByIds,
  deleteSessionFts,
  indexMessageFts,
  runTransaction,
  type FtsState,
} from "./DatabaseSchema.js";
import { migrateDatabase } from "./DatabaseMigrations.js";
import { veloomLogger } from "./VeloomLogger.js";
import { sanitizeFallbackSessionTitle } from "./SessionAutoTitle.js";
import {
  createTaskRun as createTaskRunRow,
  deleteScheduledTask as deleteScheduledTaskRow,
  finishTaskRun as finishTaskRunRow,
  getScheduledTask as getScheduledTaskRow,
  grantScheduledRead as grantScheduledReadRow,
  hasScheduledReadGrant as hasScheduledReadGrantRow,
  listAllEnabledScheduledTasks as listAllEnabledScheduledTasksRows,
  listProjectTaskRuns as listProjectTaskRunsRows,
  listScheduledTasks as listScheduledTasksRows,
  listTaskRuns as listTaskRunsRows,
  recoverInterruptedTaskRuns as recoverInterruptedTaskRunsRows,
  toggleScheduledTask as toggleScheduledTaskRow,
  upsertScheduledTask as upsertScheduledTaskRow,
} from "./DatabaseScheduledTasks.js";
import { getUsageStats as queryUsageStats, recordUsageEvent as insertUsageEvent } from "./DatabaseUsage.js";
import { splitChatImagePayloads } from "./ChatAttachments.js";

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

function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

function buildExcerptSnippet(text: string, query: string, maxLen = 110): string {
  const flat = text.replace(/\s+/g, " ").trim();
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

export function verifyDatabaseIntegrity(db: DatabaseSync): { ok: boolean; detail: string } {
  try {
    const row = db.prepare("PRAGMA quick_check(1);").get() as Record<string, unknown> | undefined;
    const result = row ? String(Object.values(row)[0] ?? "") : "";
    return { ok: result.toLowerCase() === "ok", detail: result || "unknown" };
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
}

/** Moves a corrupted SQLite file (and its WAL/SHM sidecars) into backups/corrupted/ without permanent deletion. */
export function quarantineCorruptedDatabase(dbPath: string): string | null {
  if (!dbPath || dbPath === ":memory:" || !existsSync(dbPath)) return null;
  const quarantineDir = join(dirname(dbPath), "backups", "corrupted");
  mkdirSync(quarantineDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const target = join(quarantineDir, `${basename(dbPath)}.${stamp}.corrupt`);
  renameSync(dbPath, target);
  for (const suffix of ["-wal", "-shm"]) {
    const sidecar = `${dbPath}${suffix}`;
    if (existsSync(sidecar)) {
      try {
        renameSync(sidecar, `${target}${suffix}`);
      } catch {
        // ignore missing or locked sidecar
      }
    }
  }
  veloomLogger.error("db-integrity", "已隔离损坏的 SQLite 数据库文件", { dbPath, target });
  return target;
}

export class VeloomDatabase {
  private readonly db: DatabaseSync;
  private readonly fts: FtsState;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    if (dbPath !== ":memory:") {
      const check = verifyDatabaseIntegrity(this.db);
      if (!check.ok) {
        this.db.close();
        veloomLogger.error("db-integrity", "主数据库完整性自检失败", { dbPath, detail: check.detail });
        throw new Error(`本地数据库完整性校验失败（${check.detail}），请先使用备份恢复或隔离损坏库`);
      }
    }
    this.fts = migrateDatabase(this.db, dbPath);
  }

  private mapSession(r: Record<string, unknown>): SessionRecord {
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
      sortOrder: Number(r.sort_order ?? 0),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  private mapProject(r: Record<string, string>): ProjectRecord {
    return {
      id: r.id,
      name: r.name,
      path: r.path,
      createdAt: r.created_at,
      lastOpenedAt: r.last_opened_at,
    };
  }

  listProjects(options: { includeHidden?: boolean } = {}): ProjectRecord[] {
    const filter = options.includeHidden ? "" : "WHERE hidden = 0";
    const rows = this.db
      .prepare(`SELECT id, name, path, created_at, last_opened_at FROM projects
      ${filter} ORDER BY last_opened_at DESC`)
      .all() as Array<Record<string, string>>;
    return rows.map((r) => this.mapProject(r));
  }

  upsertProject(name: string, folderPath: string): ProjectRecord {
    const now = new Date().toISOString();
    const r = this.db
      .prepare(`
      INSERT INTO projects (id, name, path, created_at, last_opened_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(path) DO UPDATE SET last_opened_at = excluded.last_opened_at, hidden = 0
      RETURNING id, name, path, created_at, last_opened_at
    `)
      .get(randomUUID(), name, folderPath, now, now) as Record<string, string>;
    return this.mapProject(r);
  }

  getProject(projectId: string): ProjectRecord | null {
    const r = this.db
      .prepare("SELECT id, name, path, created_at, last_opened_at FROM projects WHERE id = ?")
      .get(projectId) as Record<string, string> | undefined;
    return r ? this.mapProject(r) : null;
  }

  hideProject(projectId: string): void {
    this.db.prepare("UPDATE projects SET hidden = 1 WHERE id = ?").run(projectId);
  }

  listSessions(projectId: string, query?: string): SessionRecord[] {
    const trimmed = (query ?? "").trim();
    if (!trimmed) {
      const rows = this.db
        .prepare(
          `SELECT id, project_id, provider_id, model_id, thought_level, mode_id, acp_session_id, title,
                  group_id, pinned, archived, loom_reference_enabled, linked_action_id, sort_order, created_at, updated_at
           FROM sessions WHERE project_id = ? ORDER BY sort_order ASC, updated_at DESC`
        )
        .all(projectId) as Array<Record<string, unknown>>;
      return rows.map((r) => this.mapSession(r));
    }

    const pattern = `%${escapeLikePattern(trimmed)}%`;
    const rows = this.db
      .prepare(
        `SELECT DISTINCT s.id, s.project_id, s.provider_id, s.model_id, s.thought_level, s.mode_id, s.acp_session_id, s.title,
                s.group_id, s.pinned, s.archived, s.loom_reference_enabled, s.linked_action_id, s.sort_order, s.created_at, s.updated_at
         FROM sessions s
         LEFT JOIN messages m ON m.session_id = s.id
         WHERE s.project_id = ? AND (s.title LIKE ? ESCAPE '\\' OR m.content LIKE ? ESCAPE '\\')
         ORDER BY s.sort_order ASC, s.updated_at DESC`
      )
      .all(projectId, pattern, pattern) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSession(r));
  }

  getSession(sessionId: string): SessionRecord | null {
    const r = this.db
      .prepare(
        `SELECT id, project_id, provider_id, model_id, thought_level, mode_id, acp_session_id, title,
                group_id, pinned, archived, loom_reference_enabled, linked_action_id, sort_order, created_at, updated_at
         FROM sessions WHERE id = ?`
      )
      .get(sessionId) as Record<string, unknown> | undefined;
    if (!r) return null;
    return this.mapSession(r);
  }

  createSession(projectId: string, providerId: ProviderId, title = "新对话"): SessionRecord {
    const id = randomUUID();
    const now = new Date().toISOString();
    const minRow = this.db
      .prepare("SELECT COALESCE(MIN(sort_order), 0) AS min_order FROM sessions WHERE project_id = ?")
      .get(projectId) as { min_order: number };
    const nextOrder = Number(minRow?.min_order ?? 0) - 1;
    this.db
      .prepare(
        `INSERT INTO sessions (id, project_id, provider_id, model_id, thought_level, acp_session_id, title,
                               group_id, pinned, archived, sort_order, created_at, updated_at)
         VALUES (?, ?, ?, NULL, NULL, NULL, ?, NULL, 0, 0, ?, ?, ?)`
      )
      .run(id, projectId, providerId, title, nextOrder, now, now);
    return this.getSession(id)!;
  }

  private listEmptyDefaultSessions(projectId: string): SessionRecord[] {
    const rows = this.db
      .prepare(
        `SELECT s.id, s.project_id, s.provider_id, s.model_id, s.thought_level, s.mode_id, s.acp_session_id, s.title,
                s.group_id, s.pinned, s.archived, s.loom_reference_enabled, s.linked_action_id, s.sort_order, s.created_at, s.updated_at
         FROM sessions s
         WHERE s.project_id = ?
           AND s.archived = 0
           AND s.linked_action_id IS NULL
           AND s.title = '新对话'
           AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.session_id = s.id)
         ORDER BY s.pinned DESC, s.sort_order ASC, s.updated_at DESC`
      )
      .all(projectId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSession(r));
  }

  pruneDuplicateEmptySessions(projectId: string, excludeIds?: ReadonlySet<string>): number {
    const candidates = this.listEmptyDefaultSessions(projectId).filter((s) => !excludeIds?.has(s.id));
    if (candidates.length <= 1) return 0;
    const removable = candidates.slice(1).filter((s) => !s.pinned && !s.groupId);
    if (removable.length === 0) return 0;
    runTransaction(this.db, () => {
      const del = this.db.prepare("DELETE FROM sessions WHERE id = ?");
      for (const extra of removable) del.run(extra.id);
    });
    return removable.length;
  }

  createOrReuseEmptySession(
    projectId: string,
    providerId: ProviderId,
    excludeIds?: ReadonlySet<string>
  ): SessionRecord {
    return runTransaction(this.db, () => {
      const candidates = this.listEmptyDefaultSessions(projectId).filter((s) => !excludeIds?.has(s.id));
      if (candidates.length === 0) {
        return this.createSession(projectId, providerId, "新对话");
      }
      const [reused, ...extras] = candidates;
      const removable = extras.filter((s) => !s.pinned && !s.groupId);
      if (removable.length > 0) {
        const del = this.db.prepare("DELETE FROM sessions WHERE id = ?");
        for (const extra of removable) del.run(extra.id);
      }
      const now = new Date().toISOString();
      const minRow = this.db
        .prepare("SELECT COALESCE(MIN(sort_order), 0) AS min_order FROM sessions WHERE project_id = ?")
        .get(projectId) as { min_order: number };
      const minOrder = Number(minRow?.min_order ?? 0);
      const nextOrder = reused.sortOrder <= minOrder ? reused.sortOrder : minOrder - 1;
      this.db
        .prepare("UPDATE sessions SET sort_order = ?, updated_at = ? WHERE id = ?")
        .run(nextOrder, now, reused.id);
      return this.getSession(reused.id)!;
    });
  }

  renameSession(sessionId: string, title: string): SessionRecord {
    const trimmed = title.trim();
    if (!trimmed) throw new Error("对话名称不能为空");
    const now = new Date().toISOString();
    this.db
      .prepare("UPDATE sessions SET title = ?, updated_at = ? WHERE id = ?")
      .run(trimmed, now, sessionId);
    const updated = this.getSession(sessionId);
    if (!updated) throw new Error("会话不存在");
    return updated;
  }

  setSessionPinned(sessionId: string, pinned: boolean): SessionRecord {
    this.db.prepare("UPDATE sessions SET pinned = ? WHERE id = ?").run(pinned ? 1 : 0, sessionId);
    const updated = this.getSession(sessionId);
    if (!updated) throw new Error("会话不存在");
    return updated;
  }

  setSessionArchived(sessionId: string, archived: boolean): SessionRecord {
    this.db
      .prepare(
        "UPDATE sessions SET archived = ?, pinned = CASE WHEN ? = 1 THEN 0 ELSE pinned END WHERE id = ?"
      )
      .run(archived ? 1 : 0, archived ? 1 : 0, sessionId);
    const updated = this.getSession(sessionId);
    if (!updated) throw new Error("会话不存在");
    return updated;
  }

  moveSessionToGroup(sessionId: string, groupId: string | null): SessionRecord {
    this.db.prepare("UPDATE sessions SET group_id = ? WHERE id = ?").run(groupId, sessionId);
    const updated = this.getSession(sessionId);
    if (!updated) throw new Error("会话不存在");
    return updated;
  }

  reorderSessions(projectId: string, sourceSessionId: string, targetSessionId: string): SessionRecord[] {
    return runTransaction(this.db, () => {
      const list = this.listSessions(projectId);
      const fromIdx = list.findIndex((s) => s.id === sourceSessionId);
      const toIdx = list.findIndex((s) => s.id === targetSessionId);
      if (fromIdx === -1 || toIdx === -1 || fromIdx === toIdx) return list;
      const [moved] = list.splice(fromIdx, 1);
      list.splice(toIdx, 0, moved);
      const stmt = this.db.prepare("UPDATE sessions SET sort_order = ? WHERE id = ?");
      list.forEach((s, idx) => stmt.run(idx, s.id));
      return this.listSessions(projectId);
    });
  }

  getOrganization(projectId: string): ConversationOrganization {
    const pref = this.db
      .prepare("SELECT grouped, sort_mode, archive_filter FROM project_org_prefs WHERE project_id = ?")
      .get(projectId) as { grouped: number; sort_mode: string; archive_filter: string } | undefined;
    const groupRows = this.db
      .prepare(
        "SELECT id, project_id, name, sort_order FROM conversation_groups WHERE project_id = ? ORDER BY sort_order ASC, created_at ASC"
      )
      .all(projectId) as Array<Record<string, unknown>>;
    const groups: ConversationGroup[] = groupRows.map((g) => ({
      id: String(g.id),
      projectId: String(g.project_id),
      name: String(g.name),
      sortOrder: Number(g.sort_order ?? 0),
    }));
    return {
      grouped: pref ? Boolean(pref.grouped) : true,
      order: pref?.sort_mode === "manual" ? "manual" : "updated",
      archive:
        pref?.archive_filter === "show" || pref?.archive_filter === "only" ? pref.archive_filter : "hide",
      groups,
    };
  }

  updateOrganization(
    projectId: string,
    patch: Partial<Pick<ConversationOrganization, "grouped" | "order" | "archive">>
  ): ConversationOrganization {
    const cur = this.getOrganization(projectId);
    const grouped = patch.grouped ?? cur.grouped;
    const order = patch.order ?? cur.order;
    const archive = patch.archive ?? cur.archive;
    this.db
      .prepare(
        `INSERT INTO project_org_prefs (project_id, grouped, sort_mode, archive_filter)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(project_id) DO UPDATE SET
           grouped = excluded.grouped,
           sort_mode = excluded.sort_mode,
           archive_filter = excluded.archive_filter`
      )
      .run(projectId, grouped ? 1 : 0, order, archive);
    return this.getOrganization(projectId);
  }

  createGroup(projectId: string, name: string): ConversationOrganization {
    const trimmed = name.trim();
    if (!trimmed) throw new Error("分组名称不能为空");
    const id = randomUUID();
    const now = new Date().toISOString();
    const maxRow = this.db
      .prepare(
        "SELECT COALESCE(MAX(sort_order), -1) AS max_order FROM conversation_groups WHERE project_id = ?"
      )
      .get(projectId) as { max_order: number };
    this.db
      .prepare(
        "INSERT INTO conversation_groups (id, project_id, name, sort_order, created_at) VALUES (?, ?, ?, ?, ?)"
      )
      .run(id, projectId, trimmed, Number(maxRow?.max_order ?? -1) + 1, now);
    return this.getOrganization(projectId);
  }

  renameGroup(projectId: string, groupId: string, name: string): ConversationOrganization {
    const trimmed = name.trim();
    if (!trimmed) throw new Error("分组名称不能为空");
    this.db
      .prepare("UPDATE conversation_groups SET name = ? WHERE id = ? AND project_id = ?")
      .run(trimmed, groupId, projectId);
    return this.getOrganization(projectId);
  }

  removeGroup(projectId: string, groupId: string): ConversationOrganization {
    return runTransaction(this.db, () => {
      this.db
        .prepare("UPDATE sessions SET group_id = NULL WHERE project_id = ? AND group_id = ?")
        .run(projectId, groupId);
      this.db
        .prepare("DELETE FROM conversation_groups WHERE id = ? AND project_id = ?")
        .run(groupId, projectId);
      return this.getOrganization(projectId);
    });
  }

  updateSessionConfig(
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
    const current = this.getSession(sessionId);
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

    this.db
      .prepare(
        "UPDATE sessions SET provider_id = ?, model_id = ?, thought_level = ?, mode_id = ?, loom_reference_enabled = ?, linked_action_id = ?, acp_session_id = ?, updated_at = ? WHERE id = ?"
      )
      .run(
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
    return this.getSession(sessionId)!;
  }

  updateSessionAcpId(sessionId: string, acpSessionId: string): void {
    const now = new Date().toISOString();
    this.db
      .prepare("UPDATE sessions SET acp_session_id = ?, updated_at = ? WHERE id = ?")
      .run(acpSessionId, now, sessionId);
  }

  updateSessionTitleIfDefault(sessionId: string, text: string): SessionRecord | null {
    const session = this.getSession(sessionId);
    if (!session || session.title !== "新对话") return null;
    const title = sanitizeFallbackSessionTitle(text);
    if (title === "新对话") return null;
    const now = new Date().toISOString();
    this.db.prepare("UPDATE sessions SET title = ?, updated_at = ? WHERE id = ?").run(title, now, sessionId);
    return this.getSession(sessionId);
  }

  deleteSession(sessionId: string): void {
    runTransaction(this.db, () => {
      deleteSessionFts(this.db, this.fts, sessionId);
      this.db.prepare("DELETE FROM sessions WHERE id = ?").run(sessionId);
    });
  }

  forkSessionFromMessage(sessionId: string, messageId: string): SessionRecord {
    const source = this.getSession(sessionId);
    if (!source) throw new Error("原会话不存在");
    const messages = this.listMessages(sessionId);
    const idx = messages.findIndex((m) => m.id === messageId);
    if (idx < 0) throw new Error("找不到目标历史消息");
    const prefix = messages.slice(0, idx + 1);
    const baseTitle = source.title.replace(/（分支\d*）$/, "").trim() || "对话";
    const forkTitle = `${baseTitle.slice(0, 26)}（分支）`;

    return runTransaction(this.db, () => {
      const forked = this.createSession(source.projectId, source.providerId, forkTitle);
      this.updateSessionConfig(forked.id, {
        modelId: source.modelId,
        thoughtLevel: source.thoughtLevel,
        modeId: source.modeId ?? null,
        loomReferenceEnabled: false,
      });
      const insertStmt = this.db.prepare(
        `INSERT INTO messages (id, session_id, role, content, thought, tool_calls_json, blocks_json, attachments_json, image_payloads_json, provider_id, created_at, origin_message_id)
         SELECT ?, ?, role, content, thought, tool_calls_json, blocks_json, attachments_json, image_payloads_json, provider_id, created_at, COALESCE(origin_message_id, id)
         FROM messages WHERE id = ?`
      );
      for (const msg of prefix) {
        const newMsgId = randomUUID();
        insertStmt.run(newMsgId, forked.id, msg.id);
        indexMessageFts(this.db, this.fts, newMsgId, forked.id, msg.content);
      }
      return this.getSession(forked.id)!;
    });
  }

  getMessageAttachmentsForPrompt(message: Pick<MessageRecord, "id" | "attachments">): PromptAttachment[] {
    const items = message.attachments ?? [];
    if (!items.some((item) => item.kind === "image" && !item.dataBase64)) return items;
    const row = this.db.prepare("SELECT image_payloads_json FROM messages WHERE id = ?").get(message.id);
    if (typeof row?.image_payloads_json !== "string") return items;
    const large: Record<number, string> = JSON.parse(row.image_payloads_json);
    return items.map((item, i) => (typeof large[i] === "string" ? { ...item, dataBase64: large[i] } : item));
  }

  // Only sessions with the foreground switch on are eligible for a second, explicit grant.
  matterChatOptions() {
    return this.db
      .prepare(
        "SELECT id, title AS name, project_id AS projectId FROM sessions WHERE archived=0 AND loom_reference_enabled=1 ORDER BY updated_at DESC"
      )
      .all() as Array<{ id: string; name: string; projectId: string }>;
  }

  // No assistant turns, reasoning, tools, images, or generated attachment bodies enter this view.
  matterChatRows(sessionId: string, after: string, until: string, skip: number) {
    return this.db
      .prepare(
        "SELECT m.id, m.origin_message_id AS origin, m.created_at AS at, m.content FROM messages m JOIN sessions s ON m.session_id=s.id " +
          "WHERE m.session_id=? AND m.role='user' AND s.loom_reference_enabled=1 AND s.archived=0 AND m.created_at>=? AND m.created_at<=? " +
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
  }

  listMessages(sessionId: string): MessageRecord[] {
    const rows = this.db
      .prepare(
        "SELECT id, origin_message_id, session_id, role, content, thought, tool_calls_json, blocks_json, attachments_json, provider_id, created_at FROM messages WHERE session_id = ? ORDER BY created_at ASC, rowid ASC"
      )
      .all(sessionId) as Array<Record<string, string | null>>;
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
      return {
        id: r.id as string,
        originMessageId: r.origin_message_id ?? undefined,
        sessionId: r.session_id as string,
        role: r.role as MessageRecord["role"],
        content: (r.content as string) ?? "",
        thought: (r.thought as string) ?? "",
        toolCalls: JSON.parse((r.tool_calls_json as string) || "[]") as ToolCallItem[],
        blocks,
        attachments,
        providerId: (r.provider_id as ProviderId | null) ?? null,
        createdAt: r.created_at as string,
      };
    });
  }

  replaceTurnFrom(params: {
    expectedIds: string[];
    fromIndex: number;
    user: MessageInput;
    assistant: MessageInput;
    acpSessionId?: string;
  }): MessageRecord {
    const { expectedIds, fromIndex, user, assistant, acpSessionId } = params;
    return runTransaction(this.db, () => {
      const current = this.listMessages(user.sessionId);
      if (
        current.length !== expectedIds.length ||
        current.some((message, index) => message.id !== expectedIds[index]) ||
        current[fromIndex]?.role !== "user" ||
        this.getSession(user.sessionId)?.providerId !== user.providerId
      ) {
        throw new Error("对话已更新，请重新选择要重试的消息");
      }
      const discarded = current.slice(fromIndex).map((message) => message.id);
      const remove = this.db.prepare("DELETE FROM messages WHERE id = ?");
      for (const id of discarded) remove.run(id);
      deleteMessageFtsByIds(this.db, this.fts, discarded);
      this.addMessage(user);
      const saved = this.addMessage(assistant);
      if (acpSessionId) this.updateSessionAcpId(user.sessionId, acpSessionId);
      return saved;
    });
  }

  addMessage(params: MessageInput): MessageRecord {
    return runTransaction(this.db, () => {
      const id = randomUUID();
      const now = new Date().toISOString();
      const thought = params.thought ?? "";
      const toolCalls = params.toolCalls ?? [];
      const blocks = params.blocks ?? [];
      const { attachments, payloads } = splitChatImagePayloads(params.attachments ?? []);
      const providerId = params.providerId ?? null;
      this.db
        .prepare(
          "INSERT INTO messages (id, session_id, role, content, thought, tool_calls_json, blocks_json, attachments_json, image_payloads_json, provider_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
        )
        .run(
          id,
          params.sessionId,
          params.role,
          params.content,
          thought,
          JSON.stringify(toolCalls),
          JSON.stringify(blocks),
          JSON.stringify(attachments),
          payloads,
          providerId,
          now
        );
      this.db.prepare("UPDATE sessions SET updated_at = ? WHERE id = ?").run(now, params.sessionId);
      indexMessageFts(this.db, this.fts, id, params.sessionId, params.content);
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

  searchMessages(query: string, preferredProjectId?: string | null, limit = 12): MessageSearchHit[] {
    const trimmed = query.trim();
    if (!trimmed || limit <= 0) return [];

    const findMatches = (useFts: boolean): MessageSearchHit[] => {
      const source = useFts ? "JOIN messages_fts ON messages_fts.message_id = m.id" : "";
      const predicate = useFts ? "messages_fts MATCH ?" : "m.content LIKE ? ESCAPE '\\'";
      const term = useFts ? `"${trimmed.replace(/"/g, '""')}"` : `%${escapeLikePattern(trimmed)}%`;
      const rows = this.db
        .prepare(`
        WITH ranked AS (
          SELECT m.rowid AS message_rowid,
                 row_number() OVER (PARTITION BY m.session_id ORDER BY m.created_at DESC, m.rowid DESC) AS position
          FROM messages m ${source} WHERE ${predicate}
        )
        SELECT m.id AS message_id, m.session_id, s.project_id, m.content, m.role, m.created_at,
               s.title AS session_title, p.name AS project_name
        FROM ranked
        JOIN messages m ON m.rowid = ranked.message_rowid
        JOIN sessions s ON s.id = m.session_id
        JOIN projects p ON p.id = s.project_id
        WHERE ranked.position = 1 AND p.hidden = 0
        ORDER BY CASE WHEN p.id = ? THEN 0 ELSE 1 END, m.created_at DESC, m.rowid DESC
        LIMIT ?
      `)
        .all(term, preferredProjectId ?? "", limit) as Array<Record<string, string>>;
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
    if (this.fts.available && (!this.fts.usesTrigram || trimmed.length >= 3)) {
      try {
        hits = findMatches(true);
      } catch {
        // A database without a working FTS index can still use literal substring matching.
      }
    }
    if (hits.length >= limit) return hits;
    const indexedSessions = new Set(hits.map((hit) => hit.sessionId));
    const additional = findMatches(false).filter((hit) => !indexedSessions.has(hit.sessionId));
    return hits
      .concat(additional)
      .sort(
        (a, b) =>
          Number(b.projectId === preferredProjectId) - Number(a.projectId === preferredProjectId) ||
          b.createdAt.localeCompare(a.createdAt)
      )
      .slice(0, limit);
  }

  replaceSessionMessagesWithCompaction(
    sessionId: string,
    summaryContent: string,
    keepRecentCount = 4,
    compactedMessageIds?: string[]
  ): { compactedCount: number; summaryMessage: MessageRecord } {
    return runTransaction(this.db, () => {
      const all = this.listMessages(sessionId);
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

      const delStmt = this.db.prepare("DELETE FROM messages WHERE id = ?");
      for (const m of toRemove) {
        delStmt.run(m.id);
      }
      deleteMessageFtsByIds(
        this.db,
        this.fts,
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

      this.db
        .prepare(
          "INSERT INTO messages (id, session_id, role, content, thought, tool_calls_json, blocks_json, attachments_json, provider_id, created_at) VALUES (?, ?, 'system', ?, '', '[]', ?, '[]', NULL, ?)"
        )
        .run(id, sessionId, summaryContent, JSON.stringify(blocks), summaryTs);
      indexMessageFts(this.db, this.fts, id, sessionId, summaryContent);
      this.db
        .prepare("UPDATE sessions SET acp_session_id = NULL, updated_at = ? WHERE id = ?")
        .run(new Date().toISOString(), sessionId);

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

  listScheduledTasks(projectId: string): ScheduledTaskRecord[] {
    return listScheduledTasksRows(this.db, projectId);
  }

  listAllEnabledScheduledTasks(): ScheduledTaskRecord[] {
    return listAllEnabledScheduledTasksRows(this.db);
  }

  getScheduledTask(taskId: string): ScheduledTaskRecord | null {
    return getScheduledTaskRow(this.db, taskId);
  }

  upsertScheduledTask(
    input: ScheduledTaskInput,
    loom: ScheduledLoomTarget | null = null
  ): ScheduledTaskRecord {
    return upsertScheduledTaskRow(this.db, input, loom);
  }

  toggleScheduledTask(taskId: string, enabled: boolean): ScheduledTaskRecord {
    return toggleScheduledTaskRow(this.db, taskId, enabled);
  }

  hasScheduledReadGrant(taskId: string, toolKey: string): boolean {
    return hasScheduledReadGrantRow(this.db, taskId, toolKey);
  }

  grantScheduledRead(taskId: string, toolKey: string): void {
    grantScheduledReadRow(this.db, taskId, toolKey);
  }

  deleteScheduledTask(taskId: string): void {
    deleteScheduledTaskRow(this.db, taskId);
  }

  createTaskRun(
    task: ScheduledTaskRecord,
    scheduledAt: string | null,
    pendingUntil: string | null
  ): ScheduledTaskRunRecord | null {
    return createTaskRunRow(this.db, task, scheduledAt, pendingUntil);
  }

  recoverInterruptedTaskRuns(): void {
    recoverInterruptedTaskRunsRows(this.db);
  }

  finishTaskRun(
    runId: string,
    taskId: string,
    patch: {
      status: "succeeded" | "failed";
      summary: string;
      output: string;
      blocks?: TimelineBlock[];
      error?: string;
      collectionCursor?: string;
    }
  ): ScheduledTaskRunRecord | null {
    return finishTaskRunRow(this.db, runId, taskId, patch);
  }

  listTaskRuns(taskId: string, limit = 20): ScheduledTaskRunRecord[] {
    return listTaskRunsRows(this.db, taskId, limit);
  }

  listProjectTaskRuns(projectId: string, limit = 40): Array<ScheduledTaskRunRecord & { taskName: string }> {
    return listProjectTaskRunsRows(this.db, projectId, limit);
  }

  recordUsageEvent(input: UsageEventInput, createdAtOverride?: string): string {
    return insertUsageEvent(this.db, input, createdAtOverride);
  }

  getUsageStats(range: UsageRange, projectId?: string | null): UsageStatsSummary {
    return queryUsageStats(this.db, range, projectId);
  }

  pruneOldScheduledRuns(olderThanDays = 30): number {
    const cutoff = new Date(Date.now() - Math.max(1, olderThanDays) * 24 * 60 * 60 * 1000).toISOString();
    const res = this.db
      .prepare("DELETE FROM scheduled_task_runs WHERE status != 'running' AND started_at < ?")
      .run(cutoff);
    try {
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } catch {
      // ignore if DB is busy
    }
    return Number(res.changes ?? 0);
  }

  close(): void {
    this.db.close();
  }
}
