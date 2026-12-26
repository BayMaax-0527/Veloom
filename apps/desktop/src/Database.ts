import { deriveInheritedHistoryScope, parseHistoryScope } from "./ConversationHistory.js";
import type { SurfaceRequest } from "@veloom/shared/surface/SurfaceStorage.js";
import { surfaceRecord } from "./SurfaceStorage.js";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  ConversationGroup,
  ConversationOrganization,
  MessageRecord,
  ModelRetryTarget,
  ProjectRecord,
  PromptAttachment,
  ProviderId,
  ScheduledLoomTarget,
  ScheduledTaskInput,
  ScheduledTaskRecord,
  ScheduledTaskRunRecord,
  SessionBranchLink,
  SessionRecord,
  SessionRunningState,
  TimelineBlock,
  ToolCallItem,
  UsageEventInput,
  UsageRange,
  UsageStatsSummary,
} from "@veloom/shared/Types.js";
import {
  deleteSessionFts,
  indexMessageFts,
  normalizeProjectPathForCompare,
  runTransaction,
  verifyDatabaseIntegrity,
  type FtsState,
} from "./DatabaseSchema.js";
import { migrateDatabase } from "./DatabaseMigrations.js";
import { veloomLogger } from "./VeloomLogger.js";
import { sanitizeFallbackSessionTitle } from "./SessionAutoTitle.js";
import {
  createTaskRun as createTaskRunRow,
  deleteScheduledTask as deleteScheduledTaskRow,
  disableProjectScheduledTasks as disableProjectScheduledTasksRow,
  finishTaskRun as finishTaskRunRow,
  getScheduledTask as getScheduledTaskRow,
  getTaskRun as getTaskRunRow,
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
import {
  getUsageStats as queryUsageStats,
  listSessionUsageRows,
  recordUsageEvent as insertUsageEvent,
  type SessionUsageEventRow,
} from "./DatabaseUsage.js";
import { forkSessionForModelRetryRow, listChildBranchesRows } from "./DatabaseSessionBranches.js";
import {
  clearSessionRunningStateRow,
  getSessionActiveGoalRow,
  getSessionPlanModeRow,
  getSessionRunningStateRow,
  listInterruptedSessionRows,
  setSessionActiveGoalRow,
  setSessionPlanModeRow,
  setSessionRunningStateRow,
  updateMessageToolStateRow,
  type InterruptedSessionRow,
} from "./DatabaseSessionRuntime.js";
import {
  addMessageRow,
  escapeLikePattern,
  getMessageAttachmentsForPromptRow,
  listMatterChatOptionsRows,
  listMatterChatRows,
  listMessagesRows,
  markMessageBlocksRow,
  type MessageInput,
  type MessageSearchHit,
  type SearchMessagesOptions,
  replaceSessionMessagesWithCompactionRows,
  replaceTurnFromRows,
  searchMessagesRows,
} from "./DatabaseMessages.js";

export type { MessageInput, MessageSearchHit, SearchMessagesOptions } from "./DatabaseMessages.js";
export type { InterruptedSessionRow } from "./DatabaseSessionRuntime.js";
export { quarantineCorruptedDatabase, verifyDatabaseIntegrity } from "./DatabaseSchema.js";

export class VeloomDatabase {
  private readonly db: DatabaseSync;
  private readonly fts: FtsState;
  private readonly dataDir: string | null;

  constructor(dbPath: string) {
    this.dataDir = dbPath !== ":memory:" ? dirname(dbPath) : null;
    if (this.dataDir) {
      mkdirSync(this.dataDir, { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    try {
      this.db.exec("PRAGMA busy_timeout = 5000;");
      this.db.exec("PRAGMA auto_vacuum = INCREMENTAL;");
      this.db.exec("PRAGMA journal_mode = WAL;");
      this.db.exec("PRAGMA journal_size_limit = 67108864;");
      this.db.exec("PRAGMA synchronous = NORMAL;");
      this.db.exec("PRAGMA foreign_keys = ON;");
      if (dbPath !== ":memory:") {
        const check = verifyDatabaseIntegrity(this.db);
        if (!check.ok) {
          veloomLogger.error("db-integrity", "主数据库完整性自检失败", { dbPath, detail: check.detail });
          throw new Error(`本地数据库完整性校验失败（${check.detail}），请先使用备份恢复或隔离损坏库`);
        }
      }
      this.fts = migrateDatabase(this.db, dbPath);
    } catch (err) {
      try {
        this.db.close();
      } catch {
        // ignore secondary close error
      }
      throw err;
    }
  }

  private static readonly SESSION_COLUMNS =
    `id, project_id, provider_id, model_id, thought_level, mode_id, acp_session_id, title,
                  group_id, pinned, archived, loom_reference_enabled, linked_action_id,
                  parent_session_id, parent_message_id, branch_origin_message_id, branch_model_label,
                  plan_mode, sort_order, created_at, updated_at`;

  private static readonly SESSION_COLUMNS_S =
    `s.id, s.project_id, s.provider_id, s.model_id, s.thought_level, s.mode_id, s.acp_session_id, s.title,
                  s.group_id, s.pinned, s.archived, s.loom_reference_enabled, s.linked_action_id,
                  s.parent_session_id, s.parent_message_id, s.branch_origin_message_id, s.branch_model_label,
                  s.plan_mode, s.sort_order, s.created_at, s.updated_at`;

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
    const targetKey = normalizeProjectPathForCompare(folderPath);
    return runTransaction(this.db, () => {
      const existing = this.db
        .prepare("SELECT id, name, path, created_at, last_opened_at FROM projects")
        .all() as Array<Record<string, string>>;
      const matched = existing.find((row) => normalizeProjectPathForCompare(row.path) === targetKey);
      if (matched) {
        this.db
          .prepare("UPDATE projects SET last_opened_at = ?, hidden = 0 WHERE id = ?")
          .run(now, matched.id);
        return this.mapProject({ ...matched, last_opened_at: now });
      }
      const r = this.db
        .prepare(`
        INSERT INTO projects (id, name, path, created_at, last_opened_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(path) DO UPDATE SET last_opened_at = excluded.last_opened_at, hidden = 0
        RETURNING id, name, path, created_at, last_opened_at
      `)
        .get(randomUUID(), name, folderPath, now, now) as Record<string, string>;
      return this.mapProject(r);
    });
  }

  getProject(projectId: string, options: { includeHidden?: boolean } = {}): ProjectRecord | null {
    const filter = options.includeHidden ? "" : " AND hidden = 0";
    const r = this.db
      .prepare(`SELECT id, name, path, created_at, last_opened_at FROM projects WHERE id = ?${filter}`)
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
          `SELECT ${VeloomDatabase.SESSION_COLUMNS_S},
                  (SELECT COUNT(*) FROM messages m WHERE m.session_id = s.id) AS message_count
           FROM sessions s WHERE s.project_id = ? ORDER BY s.sort_order ASC, s.updated_at DESC`
        )
        .all(projectId) as Array<Record<string, unknown>>;
      return rows.map((r) => this.mapSession(r));
    }

    const pattern = `%${escapeLikePattern(trimmed)}%`;
    const rows = this.db
      .prepare(
        `SELECT ${VeloomDatabase.SESSION_COLUMNS_S},
                (SELECT COUNT(*) FROM messages m2 WHERE m2.session_id = s.id) AS message_count
         FROM sessions s
         WHERE s.project_id = ?
           AND (s.title LIKE ? ESCAPE '\\' OR EXISTS (SELECT 1 FROM messages m WHERE m.session_id = s.id AND m.content LIKE ? ESCAPE '\\'))
         ORDER BY s.sort_order ASC, s.updated_at DESC`
      )
      .all(projectId, pattern, pattern) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSession(r));
  }

  getSession(sessionId: string): SessionRecord | null {
    const r = this.db
      .prepare(
        `SELECT ${VeloomDatabase.SESSION_COLUMNS_S},
                (SELECT COUNT(*) FROM messages m WHERE m.session_id = s.id) AS message_count
         FROM sessions s WHERE s.id = ?`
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
        `SELECT ${VeloomDatabase.SESSION_COLUMNS_S}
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
        .prepare(
          `UPDATE sessions
           SET provider_id = ?, model_id = NULL, thought_level = NULL, mode_id = NULL, acp_session_id = NULL,
               plan_mode = 0, active_goal_json = NULL, loom_reference_enabled = 0, history_scope_json = NULL,
               sort_order = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(providerId, nextOrder, now, reused.id);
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
      for (const [idx, s] of list.entries()) {
        stmt.run(idx, s.id);
      }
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

  surface(request: SurfaceRequest) {
    return surfaceRecord(this.db, request, "chat");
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
      this.inheritScope(source.id, forked.id, prefix);
      return this.getSession(forked.id)!;
    });
  }

  listChildBranches(parentSessionId: string): SessionBranchLink[] {
    return listChildBranchesRows(this.db, parentSessionId);
  }

  forkSessionForModelRetry(params: {
    sessionId: string;
    messageId: string;
    target: ModelRetryTarget;
    targetLabel: string;
  }): {
    session: SessionRecord;
    anchorUserMessageId: string;
    originalUserMessageId: string;
    copiedCount: number;
  } {
    return forkSessionForModelRetryRow(
      this.db,
      this.fts,
      {
        getSession: (id) => this.getSession(id),
        listMessages: (id) => this.listMessages(id),
        inheritScope: (sourceId, childId, prefix, source) =>
          this.inheritScope(sourceId, childId, prefix, source),
      },
      params
    );
  }

  getSessionPlanMode(sessionId: string): boolean {
    return getSessionPlanModeRow(this.db, sessionId);
  }

  setSessionPlanMode(sessionId: string, enabled: boolean): void {
    setSessionPlanModeRow(this.db, sessionId, enabled);
  }

  getSessionRunningState(sessionId: string): SessionRunningState | null {
    return getSessionRunningStateRow(this.db, sessionId);
  }

  setSessionRunningState(sessionId: string, state: SessionRunningState): void {
    setSessionRunningStateRow(this.db, sessionId, state);
  }

  clearSessionRunningState(sessionId: string): void {
    clearSessionRunningStateRow(this.db, sessionId);
  }

  getSessionActiveGoal(sessionId: string): Record<string, unknown> | null {
    return getSessionActiveGoalRow(this.db, sessionId);
  }

  setSessionActiveGoal(sessionId: string, goal: Record<string, unknown> | null): void {
    setSessionActiveGoalRow(this.db, sessionId, goal);
  }

  listInterruptedSessions(): InterruptedSessionRow[] {
    return listInterruptedSessionRows(this.db);
  }

  updateMessageToolState(
    messageId: string,
    toolCalls: readonly ToolCallItem[],
    blocks: readonly TimelineBlock[]
  ): void {
    updateMessageToolStateRow(this.db, messageId, toolCalls, blocks);
  }

  getMessageAttachmentsForPrompt(message: Pick<MessageRecord, "id" | "attachments">): PromptAttachment[] {
    return getMessageAttachmentsForPromptRow(this.db, message, this.dataDir);
  }

  matterChatOptions() {
    return listMatterChatOptionsRows(this.db);
  }

  matterChatRows(sessionId: string, after: string, until: string, skip: number) {
    return listMatterChatRows(this.db, sessionId, after, until, skip);
  }

  historyScope(id: string): import("./ConversationHistory.js").HistoryScope | null {
    const row = this.db.prepare("SELECT history_scope_json FROM sessions WHERE id=?").get(id);
    return parseHistoryScope(row?.history_scope_json);
  }

  saveHistoryScope(id: string, scope: import("./ConversationHistory.js").HistoryScope) {
    this.db.prepare("UPDATE sessions SET history_scope_json=? WHERE id=?").run(JSON.stringify(scope), id);
  }

  applyScopedCompaction(
    sessionId: string,
    nextScope: import("./ConversationHistory.js").HistoryScope,
    summaryContent: string,
    afterCreatedAt?: string | null,
    beforeCreatedAt?: string | null
  ): { summaryMessage: MessageRecord } {
    return runTransaction(this.db, () => {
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
      this.db
        .prepare(
          "INSERT INTO messages (id, session_id, role, content, thought, tool_calls_json, blocks_json, attachments_json, provider_id, created_at) VALUES (?, ?, 'system', ?, '', '[]', ?, '[]', NULL, ?)"
        )
        .run(id, sessionId, summaryContent, JSON.stringify(blocks), summaryTs);
      indexMessageFts(this.db, this.fts, id, sessionId, summaryContent);
      const persistedScope = { ...nextScope, exclude: [...new Set([...nextScope.exclude, id])] };
      this.db
        .prepare(
          "UPDATE sessions SET history_scope_json = ?, acp_session_id = NULL, updated_at = ? WHERE id = ?"
        )
        .run(JSON.stringify(persistedScope), new Date().toISOString(), sessionId);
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

  private inheritScope(id: string, child: string, prefix?: MessageRecord[], source?: SessionRecord) {
    const next = deriveInheritedHistoryScope({
      scope: this.historyScope(id),
      prefix,
      source,
      nextStream: randomUUID(),
    });
    if (next) this.saveHistoryScope(child, next);
  }

  listMessages(sessionId: string): MessageRecord[] {
    return listMessagesRows(this.db, sessionId);
  }

  private cloneSessionSnapshot(
    source: SessionRecord,
    title: string,
    messages: MessageRecord[]
  ): SessionRecord {
    const cloned = this.createSession(source.projectId, source.providerId, title);
    this.updateSessionConfig(cloned.id, {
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
    for (const msg of messages) {
      const newMsgId = randomUUID();
      insertStmt.run(newMsgId, cloned.id, msg.id);
      indexMessageFts(this.db, this.fts, newMsgId, cloned.id, msg.content);
    }
    this.inheritScope(source.id, cloned.id);
    return this.getSession(cloned.id)!;
  }

  replaceTurnFrom(params: {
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
    acpSessionId?: string;
    onBackupSessionCreated?: (backup: SessionRecord) => void;
  }): MessageRecord {
    return replaceTurnFromRows(
      this.db,
      this.fts,
      {
        getSession: (id) => this.getSession(id),
        updateSessionAcpId: (id, acpId) => this.updateSessionAcpId(id, acpId),
        updateSessionConfig: (id, patch) => this.updateSessionConfig(id, patch),
        cloneBackupSession: (source, title, messages) => this.cloneSessionSnapshot(source, title, messages),
      },
      { ...params, dataDir: this.dataDir }
    );
  }

  markMessageBlocks(messageId: string, blocks: TimelineBlock[]): void {
    markMessageBlocksRow(this.db, messageId, blocks);
  }

  addMessage(params: MessageInput): MessageRecord {
    return addMessageRow(this.db, this.fts, params, this.dataDir);
  }

  searchMessages(
    query: string,
    preferredProjectId?: string | null,
    limit = 12,
    options?: SearchMessagesOptions
  ): MessageSearchHit[] {
    return searchMessagesRows(this.db, this.fts, query, preferredProjectId, limit, options);
  }

  replaceSessionMessagesWithCompaction(
    sessionId: string,
    summaryContent: string,
    keepRecentCount = 4,
    compactedMessageIds?: string[]
  ): { compactedCount: number; summaryMessage: MessageRecord } {
    return replaceSessionMessagesWithCompactionRows(
      this.db,
      this.fts,
      sessionId,
      summaryContent,
      keepRecentCount,
      compactedMessageIds
    );
  }

  listScheduledTasks(projectId: string): ScheduledTaskRecord[] {
    return listScheduledTasksRows(this.db, projectId);
  }

  listAllEnabledScheduledTasks(): ScheduledTaskRecord[] {
    return listAllEnabledScheduledTasksRows(this.db);
  }

  getTaskRun(runId: string): ScheduledTaskRunRecord | null {
    return getTaskRunRow(this.db, runId);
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

  disableProjectScheduledTasks(projectId: string): number {
    return disableProjectScheduledTasksRow(this.db, projectId);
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
      status: Exclude<ScheduledTaskRunRecord["status"], "running">;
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

  listSessionUsageEvents(sessionId: string): SessionUsageEventRow[] {
    return listSessionUsageRows(this.db, sessionId);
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

  getRawDatabase(): DatabaseSync {
    return this.db;
  }

  close(): void {
    this.db.close();
  }
}
