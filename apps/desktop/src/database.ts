import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  ConversationGroup,
  ConversationOrganization,
  MessageRecord,
  ProjectRecord,
  PromptAttachment,
  ProviderId,
  ScheduledTaskInput,
  ScheduledTaskRecord,
  ScheduledTaskRunRecord,
  SessionRecord,
  TimelineBlock,
  ToolCallItem,
} from "../../../packages/shared/src/types.js";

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

export class VeloomDatabase {
  private readonly db: DatabaseSync;
  private ftsAvailable = false;
  private ftsUsesTrigram = false;

  constructor(dbPath: string) {
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        path TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        last_opened_at TEXT NOT NULL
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
        acp_session_id TEXT,
        title TEXT NOT NULL,
        group_id TEXT,
        pinned INTEGER NOT NULL DEFAULT 0,
        archived INTEGER NOT NULL DEFAULT 0,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        thought TEXT NOT NULL DEFAULT '',
        tool_calls_json TEXT NOT NULL DEFAULT '[]',
        blocks_json TEXT NOT NULL DEFAULT '[]',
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
    `);

    const cols = this.db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>;
    const colNames = new Set(cols.map((c) => c.name));
    if (!colNames.has("model_id")) this.db.exec("ALTER TABLE sessions ADD COLUMN model_id TEXT;");
    if (!colNames.has("thought_level")) this.db.exec("ALTER TABLE sessions ADD COLUMN thought_level TEXT;");
    if (!colNames.has("group_id")) this.db.exec("ALTER TABLE sessions ADD COLUMN group_id TEXT;");
    if (!colNames.has("pinned")) this.db.exec("ALTER TABLE sessions ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;");
    if (!colNames.has("archived")) this.db.exec("ALTER TABLE sessions ADD COLUMN archived INTEGER NOT NULL DEFAULT 0;");
    if (!colNames.has("sort_order")) {
      this.db.exec("ALTER TABLE sessions ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0;");
    }

    const msgCols = this.db.prepare("PRAGMA table_info(messages)").all() as Array<{ name: string }>;
    const msgColNames = new Set(msgCols.map((c) => c.name));
    if (!msgColNames.has("blocks_json")) {
      this.db.exec("ALTER TABLE messages ADD COLUMN blocks_json TEXT NOT NULL DEFAULT '[]';");
    }
    if (!msgColNames.has("attachments_json")) {
      this.db.exec("ALTER TABLE messages ADD COLUMN attachments_json TEXT NOT NULL DEFAULT '[]';");
    }

    this.initFtsIndex();
  }

  private initFtsIndex(): void {
    try {
      const existing = this.db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'messages_fts'")
        .get() as { sql?: string } | undefined;
      if (!existing) {
        try {
          this.db.exec(`
            CREATE VIRTUAL TABLE messages_fts USING fts5(
              message_id UNINDEXED,
              session_id UNINDEXED,
              project_id UNINDEXED,
              content,
              tokenize='trigram'
            );
          `);
          this.ftsUsesTrigram = true;
        } catch {
          this.db.exec(`
            CREATE VIRTUAL TABLE messages_fts USING fts5(
              message_id UNINDEXED,
              session_id UNINDEXED,
              project_id UNINDEXED,
              content,
              tokenize='unicode61'
            );
          `);
          this.ftsUsesTrigram = false;
        }
      } else {
        this.ftsUsesTrigram = Boolean(existing.sql && existing.sql.toLowerCase().includes("trigram"));
      }
      this.ftsAvailable = true;

      // One-time backfill if messages exist but FTS index is empty
      const ftsCountRow = this.db.prepare("SELECT COUNT(*) AS cnt FROM messages_fts").get() as { cnt: number };
      const msgCountRow = this.db.prepare("SELECT COUNT(*) AS cnt FROM messages").get() as { cnt: number };
      if (Number(ftsCountRow?.cnt ?? 0) === 0 && Number(msgCountRow?.cnt ?? 0) > 0) {
        this.db.exec(`
          INSERT INTO messages_fts (message_id, session_id, project_id, content)
          SELECT m.id, m.session_id, s.project_id, m.content
          FROM messages m
          JOIN sessions s ON s.id = m.session_id
          WHERE length(trim(m.content)) > 0;
        `);
      }
    } catch {
      this.ftsAvailable = false;
    }
  }

  private indexMessageFts(messageId: string, sessionId: string, content: string): void {
    if (!this.ftsAvailable || !content.trim()) return;
    try {
      const sess = this.db.prepare("SELECT project_id FROM sessions WHERE id = ?").get(sessionId) as
        | { project_id?: string }
        | undefined;
      if (!sess?.project_id) return;
      this.db
        .prepare("INSERT INTO messages_fts (message_id, session_id, project_id, content) VALUES (?, ?, ?, ?)")
        .run(messageId, sessionId, sess.project_id, content);
    } catch {
      // ignore FTS sync failure
    }
  }

  private deleteMessageFtsByIds(messageIds: string[]): void {
    if (!this.ftsAvailable || messageIds.length === 0) return;
    try {
      const stmt = this.db.prepare("DELETE FROM messages_fts WHERE message_id = ?");
      for (const id of messageIds) stmt.run(id);
    } catch {
      // ignore FTS delete failure
    }
  }

  private deleteSessionFts(sessionId: string): void {
    if (!this.ftsAvailable) return;
    try {
      this.db.prepare("DELETE FROM messages_fts WHERE session_id = ?").run(sessionId);
    } catch {
      // ignore
    }
  }

  private deleteProjectFts(projectId: string): void {
    if (!this.ftsAvailable) return;
    try {
      this.db.prepare("DELETE FROM messages_fts WHERE project_id = ?").run(projectId);
    } catch {
      // ignore
    }
  }

  private mapSession(r: Record<string, unknown>): SessionRecord {
    return {
      id: String(r.id),
      projectId: String(r.project_id),
      providerId: String(r.provider_id) as ProviderId,
      modelId: r.model_id ? String(r.model_id) : null,
      thoughtLevel: r.thought_level ? String(r.thought_level) : null,
      acpSessionId: r.acp_session_id ? String(r.acp_session_id) : null,
      title: String(r.title),
      groupId: r.group_id ? String(r.group_id) : null,
      pinned: Boolean(Number(r.pinned ?? 0)),
      archived: Boolean(Number(r.archived ?? 0)),
      sortOrder: Number(r.sort_order ?? 0),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  listProjects(): ProjectRecord[] {
    const rows = this.db
      .prepare("SELECT id, name, path, created_at, last_opened_at FROM projects ORDER BY last_opened_at DESC")
      .all() as Array<Record<string, string>>;
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      path: r.path,
      createdAt: r.created_at,
      lastOpenedAt: r.last_opened_at,
    }));
  }

  upsertProject(name: string, folderPath: string): ProjectRecord {
    const now = new Date().toISOString();
    const existing = this.db
      .prepare("SELECT id, name, path, created_at FROM projects WHERE path = ?")
      .get(folderPath) as Record<string, string> | undefined;

    if (existing) {
      this.db.prepare("UPDATE projects SET last_opened_at = ? WHERE id = ?").run(now, existing.id);
      return {
        id: existing.id,
        name: existing.name,
        path: existing.path,
        createdAt: existing.created_at,
        lastOpenedAt: now,
      };
    }

    const id = randomUUID();
    this.db
      .prepare("INSERT INTO projects (id, name, path, created_at, last_opened_at) VALUES (?, ?, ?, ?, ?)")
      .run(id, name, folderPath, now, now);
    return { id, name, path: folderPath, createdAt: now, lastOpenedAt: now };
  }

  getProject(projectId: string): ProjectRecord | null {
    const r = this.db
      .prepare("SELECT id, name, path, created_at, last_opened_at FROM projects WHERE id = ?")
      .get(projectId) as Record<string, string> | undefined;
    if (!r) return null;
    return {
      id: r.id,
      name: r.name,
      path: r.path,
      createdAt: r.created_at,
      lastOpenedAt: r.last_opened_at,
    };
  }

  removeProject(projectId: string): void {
    this.deleteProjectFts(projectId);
    this.db.prepare("DELETE FROM projects WHERE id = ?").run(projectId);
  }

  listSessions(projectId: string, query?: string): SessionRecord[] {
    const trimmed = (query ?? "").trim();
    if (!trimmed) {
      const rows = this.db
        .prepare(
          `SELECT id, project_id, provider_id, model_id, thought_level, acp_session_id, title,
                  group_id, pinned, archived, sort_order, created_at, updated_at
           FROM sessions WHERE project_id = ? ORDER BY sort_order ASC, updated_at DESC`
        )
        .all(projectId) as Array<Record<string, unknown>>;
      return rows.map((r) => this.mapSession(r));
    }

    const pattern = `%${trimmed}%`;
    const rows = this.db
      .prepare(
        `SELECT DISTINCT s.id, s.project_id, s.provider_id, s.model_id, s.thought_level, s.acp_session_id, s.title,
                s.group_id, s.pinned, s.archived, s.sort_order, s.created_at, s.updated_at
         FROM sessions s
         LEFT JOIN messages m ON m.session_id = s.id
         WHERE s.project_id = ? AND (s.title LIKE ? OR m.content LIKE ?)
         ORDER BY s.sort_order ASC, s.updated_at DESC`
      )
      .all(projectId, pattern, pattern) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSession(r));
  }

  getSession(sessionId: string): SessionRecord | null {
    const r = this.db
      .prepare(
        `SELECT id, project_id, provider_id, model_id, thought_level, acp_session_id, title,
                group_id, pinned, archived, sort_order, created_at, updated_at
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

  renameSession(sessionId: string, title: string): SessionRecord {
    const trimmed = title.trim();
    if (!trimmed) throw new Error("对话名称不能为空");
    const now = new Date().toISOString();
    this.db.prepare("UPDATE sessions SET title = ?, updated_at = ? WHERE id = ?").run(trimmed, now, sessionId);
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
      .prepare("UPDATE sessions SET archived = ?, pinned = CASE WHEN ? = 1 THEN 0 ELSE pinned END WHERE id = ?")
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
    const list = this.listSessions(projectId);
    const fromIdx = list.findIndex((s) => s.id === sourceSessionId);
    const toIdx = list.findIndex((s) => s.id === targetSessionId);
    if (fromIdx === -1 || toIdx === -1 || fromIdx === toIdx) return list;
    const [moved] = list.splice(fromIdx, 1);
    list.splice(toIdx, 0, moved);
    const stmt = this.db.prepare("UPDATE sessions SET sort_order = ? WHERE id = ?");
    list.forEach((s, idx) => stmt.run(idx, s.id));
    return this.listSessions(projectId);
  }

  getOrganization(projectId: string): ConversationOrganization {
    const pref = this.db
      .prepare("SELECT grouped, sort_mode, archive_filter FROM project_org_prefs WHERE project_id = ?")
      .get(projectId) as { grouped: number; sort_mode: string; archive_filter: string } | undefined;
    const groupRows = this.db
      .prepare("SELECT id, project_id, name, sort_order FROM conversation_groups WHERE project_id = ? ORDER BY sort_order ASC, created_at ASC")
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
      archive: pref?.archive_filter === "show" || pref?.archive_filter === "only" ? pref.archive_filter : "hide",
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
      .prepare("SELECT COALESCE(MAX(sort_order), -1) AS max_order FROM conversation_groups WHERE project_id = ?")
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
    this.db
      .prepare("UPDATE sessions SET group_id = NULL WHERE project_id = ? AND group_id = ?")
      .run(projectId, groupId);
    this.db
      .prepare("DELETE FROM conversation_groups WHERE id = ? AND project_id = ?")
      .run(groupId, projectId);
    return this.getOrganization(projectId);
  }

  updateSessionConfig(
    sessionId: string,
    patch: { providerId?: ProviderId; modelId?: string | null; thoughtLevel?: string | null; resetAcp?: boolean }
  ): SessionRecord {
    const current = this.getSession(sessionId);
    if (!current) throw new Error("会话不存在");
    const now = new Date().toISOString();
    const nextProvider = patch.providerId ?? current.providerId;
    const providerChanged = patch.providerId !== undefined && patch.providerId !== current.providerId;
    const nextModel = patch.modelId !== undefined ? patch.modelId : providerChanged ? null : current.modelId;
    const nextThought =
      patch.thoughtLevel !== undefined ? patch.thoughtLevel : providerChanged ? null : current.thoughtLevel;
    const nextAcpId = providerChanged || patch.resetAcp ? null : current.acpSessionId;

    this.db
      .prepare(
        "UPDATE sessions SET provider_id = ?, model_id = ?, thought_level = ?, acp_session_id = ?, updated_at = ? WHERE id = ?"
      )
      .run(nextProvider, nextModel, nextThought, nextAcpId, now, sessionId);
    return this.getSession(sessionId)!;
  }

  updateSessionAcpId(sessionId: string, acpSessionId: string): void {
    const now = new Date().toISOString();
    this.db.prepare("UPDATE sessions SET acp_session_id = ?, updated_at = ? WHERE id = ?").run(acpSessionId, now, sessionId);
  }

  updateSessionTitleIfDefault(sessionId: string, text: string): void {
    const session = this.getSession(sessionId);
    if (!session || session.title !== "新对话") return;
    const title = text.replace(/\s+/g, " ").trim().slice(0, 28) || "新对话";
    const now = new Date().toISOString();
    this.db.prepare("UPDATE sessions SET title = ?, updated_at = ? WHERE id = ?").run(title, now, sessionId);
  }

  deleteSession(sessionId: string): void {
    this.deleteSessionFts(sessionId);
    this.db.prepare("DELETE FROM sessions WHERE id = ?").run(sessionId);
  }

  listMessages(sessionId: string): MessageRecord[] {
    const rows = this.db
      .prepare(
        "SELECT id, session_id, role, content, thought, tool_calls_json, blocks_json, attachments_json, provider_id, created_at FROM messages WHERE session_id = ? ORDER BY created_at ASC"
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

  deleteMessagesFrom(sessionId: string, messageId: string): MessageRecord | null {
    const messages = this.listMessages(sessionId);
    const idx = messages.findIndex((m) => m.id === messageId);
    if (idx === -1) return null;
    const toRemove = messages.slice(idx);
    const delStmt = this.db.prepare("DELETE FROM messages WHERE id = ?");
    for (const m of toRemove) {
      delStmt.run(m.id);
    }
    this.deleteMessageFtsByIds(toRemove.map((m) => m.id));
    return messages[idx];
  }

  addMessage(params: {
    sessionId: string;
    role: MessageRecord["role"];
    content: string;
    thought?: string;
    toolCalls?: ToolCallItem[];
    blocks?: TimelineBlock[];
    attachments?: PromptAttachment[];
    providerId?: ProviderId | null;
  }): MessageRecord {
    const id = randomUUID();
    const now = new Date().toISOString();
    const thought = params.thought ?? "";
    const toolCalls = params.toolCalls ?? [];
    const blocks = params.blocks ?? [];
    // Persist lightweight attachment metadata (avoid bloating SQLite with huge base64 strings if large)
    const attachments = (params.attachments ?? []).map((a) => ({
      ...a,
      dataBase64: a.dataBase64 && a.dataBase64.length <= 160_000 ? a.dataBase64 : undefined,
    }));
    const providerId = params.providerId ?? null;
    this.db
      .prepare(
        "INSERT INTO messages (id, session_id, role, content, thought, tool_calls_json, blocks_json, attachments_json, provider_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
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
        providerId,
        now
      );
    this.db.prepare("UPDATE sessions SET updated_at = ? WHERE id = ?").run(now, params.sessionId);
    this.indexMessageFts(id, params.sessionId, params.content);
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
  }

  searchMessages(query: string, preferredProjectId?: string | null, limit = 12): MessageSearchHit[] {
    const trimmed = query.trim();
    if (!trimmed) return [];

    const hits: MessageSearchHit[] = [];
    const seenSessions = new Set<string>();
    const canUseFts = this.ftsAvailable && (!this.ftsUsesTrigram || trimmed.length >= 3);

    if (canUseFts) {
      try {
        const escaped = `"${trimmed.replace(/"/g, '""')}"`;
        const rows = this.db
          .prepare(
            `SELECT f.message_id, f.session_id, f.project_id, m.content, m.role, m.created_at,
                    s.title AS session_title, p.name AS project_name
             FROM messages_fts f
             JOIN messages m ON m.id = f.message_id
             JOIN sessions s ON s.id = f.session_id
             JOIN projects p ON p.id = f.project_id
             WHERE messages_fts MATCH ?
             ORDER BY CASE WHEN f.project_id = ? THEN 0 ELSE 1 END, m.created_at DESC
             LIMIT ?`
          )
          .all(escaped, preferredProjectId ?? "", limit * 3) as Array<Record<string, unknown>>;

        for (const r of rows) {
          const sid = String(r.session_id);
          if (seenSessions.has(sid)) continue;
          seenSessions.add(sid);
          hits.push({
            messageId: String(r.message_id),
            sessionId: sid,
            projectId: String(r.project_id),
            projectName: String(r.project_name),
            sessionTitle: String(r.session_title),
            role: String(r.role),
            snippet: buildExcerptSnippet(String(r.content ?? ""), trimmed),
            createdAt: String(r.created_at),
          });
          if (hits.length >= limit) break;
        }
      } catch {
        // fall through to LIKE fallback
      }
    }

    if (hits.length < limit) {
      const pattern = `%${trimmed}%`;
      const rows = this.db
        .prepare(
          `SELECT m.id AS message_id, m.session_id, s.project_id, m.content, m.role, m.created_at,
                  s.title AS session_title, p.name AS project_name
           FROM messages m
           JOIN sessions s ON s.id = m.session_id
           JOIN projects p ON p.id = s.project_id
           WHERE m.content LIKE ?
           ORDER BY CASE WHEN s.project_id = ? THEN 0 ELSE 1 END, m.created_at DESC
           LIMIT ?`
        )
        .all(pattern, preferredProjectId ?? "", limit * 3) as Array<Record<string, unknown>>;

      for (const r of rows) {
        const sid = String(r.session_id);
        if (seenSessions.has(sid)) continue;
        seenSessions.add(sid);
        hits.push({
          messageId: String(r.message_id),
          sessionId: sid,
          projectId: String(r.project_id),
          projectName: String(r.project_name),
          sessionTitle: String(r.session_title),
          role: String(r.role),
          snippet: buildExcerptSnippet(String(r.content ?? ""), trimmed),
          createdAt: String(r.created_at),
        });
        if (hits.length >= limit) break;
      }
    }

    return hits;
  }

  replaceSessionMessagesWithCompaction(
    sessionId: string,
    summaryContent: string,
    keepRecentCount = 4
  ): { compactedCount: number; summaryMessage: MessageRecord } {
    const all = this.listMessages(sessionId);
    const keepCount = Math.max(0, Math.min(keepRecentCount, Math.max(0, all.length - 2)));
    const splitIdx = Math.max(0, all.length - keepCount);
    const toRemove = all.slice(0, splitIdx);
    const kept = all.slice(splitIdx);

    const delStmt = this.db.prepare("DELETE FROM messages WHERE id = ?");
    for (const m of toRemove) {
      delStmt.run(m.id);
    }
    this.deleteMessageFtsByIds(toRemove.map((m) => m.id));

    const firstKeptTs = kept[0] ? Date.parse(kept[0].createdAt) : Date.now();
    const summaryTs = new Date(Math.max(0, (Number.isFinite(firstKeptTs) ? firstKeptTs : Date.now()) - 1000)).toISOString();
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
    this.indexMessageFts(id, sessionId, summaryContent);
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
  }

  private mapScheduledTask(r: Record<string, unknown>): ScheduledTaskRecord {
    const parseStrArr = (raw: unknown): string[] => {
      try {
        const parsed = JSON.parse(String(raw ?? "[]"));
        return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
      } catch {
        return [];
      }
    };
    const lastStatus = r.last_run_status ? String(r.last_run_status) : null;
    return {
      id: String(r.id),
      projectId: String(r.project_id),
      name: String(r.name),
      cron: String(r.cron),
      enabled: Boolean(Number(r.enabled ?? 0)),
      providerId: String(r.provider_id) as ProviderId,
      modelId: r.model_id ? String(r.model_id) : null,
      thoughtLevel: r.thought_level ? String(r.thought_level) : null,
      prompt: String(r.prompt),
      mindmapPath: r.mindmap_path ? String(r.mindmap_path) : null,
      docPaths: parseStrArr(r.doc_paths_json),
      externalPaths: parseStrArr(r.external_paths_json),
      lastRunAt: r.last_run_at ? String(r.last_run_at) : null,
      lastRunStatus:
        lastStatus === "running" || lastStatus === "succeeded" || lastStatus === "failed" ? lastStatus : null,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  private mapTaskRun(r: Record<string, unknown>): ScheduledTaskRunRecord {
    let blocks: TimelineBlock[] | undefined;
    try {
      const parsed = JSON.parse(String(r.blocks_json ?? "[]")) as TimelineBlock[];
      if (Array.isArray(parsed) && parsed.length > 0) blocks = parsed;
    } catch {
      blocks = undefined;
    }
    const status = String(r.status);
    return {
      id: String(r.id),
      taskId: String(r.task_id),
      projectId: String(r.project_id),
      providerId: String(r.provider_id) as ProviderId,
      status: status === "succeeded" || status === "failed" ? status : "running",
      startedAt: String(r.started_at),
      finishedAt: r.finished_at ? String(r.finished_at) : null,
      summary: String(r.summary ?? ""),
      output: String(r.output ?? ""),
      blocks,
      error: r.error ? String(r.error) : null,
    };
  }

  listScheduledTasks(projectId: string): ScheduledTaskRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM scheduled_tasks WHERE project_id = ? ORDER BY updated_at DESC")
      .all(projectId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapScheduledTask(r));
  }

  listAllEnabledScheduledTasks(): ScheduledTaskRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM scheduled_tasks WHERE enabled = 1 ORDER BY updated_at DESC")
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapScheduledTask(r));
  }

  getScheduledTask(taskId: string): ScheduledTaskRecord | null {
    const r = this.db
      .prepare("SELECT * FROM scheduled_tasks WHERE id = ?")
      .get(taskId) as Record<string, unknown> | undefined;
    return r ? this.mapScheduledTask(r) : null;
  }

  upsertScheduledTask(input: ScheduledTaskInput): ScheduledTaskRecord {
    const now = new Date().toISOString();
    const name = input.name.trim();
    const cron = input.cron.trim();
    const prompt = input.prompt.trim();
    if (!name) throw new Error("定时任务名称不能为空");
    if (!cron) throw new Error("触发时间（Cron）不能为空");
    if (!prompt) throw new Error("任务指令不能为空");

    const docPathsJson = JSON.stringify(input.docPaths ?? []);
    const externalPathsJson = JSON.stringify(input.externalPaths ?? []);
    const existing = input.id ? this.getScheduledTask(input.id) : null;

    if (existing) {
      this.db
        .prepare(
          `UPDATE scheduled_tasks
           SET name = ?, cron = ?, enabled = ?, provider_id = ?, model_id = ?, thought_level = ?,
               prompt = ?, mindmap_path = ?, doc_paths_json = ?, external_paths_json = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(
          name,
          cron,
          input.enabled ? 1 : 0,
          input.providerId,
          input.modelId ?? null,
          input.thoughtLevel ?? null,
          prompt,
          input.mindmapPath ?? null,
          docPathsJson,
          externalPathsJson,
          now,
          existing.id
        );
      return this.getScheduledTask(existing.id)!;
    }

    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO scheduled_tasks (
           id, project_id, name, cron, enabled, provider_id, model_id, thought_level,
           prompt, mindmap_path, doc_paths_json, external_paths_json, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.projectId,
        name,
        cron,
        input.enabled ? 1 : 0,
        input.providerId,
        input.modelId ?? null,
        input.thoughtLevel ?? null,
        prompt,
        input.mindmapPath ?? null,
        docPathsJson,
        externalPathsJson,
        now,
        now
      );
    return this.getScheduledTask(id)!;
  }

  toggleScheduledTask(taskId: string, enabled: boolean): ScheduledTaskRecord {
    const now = new Date().toISOString();
    this.db
      .prepare("UPDATE scheduled_tasks SET enabled = ?, updated_at = ? WHERE id = ?")
      .run(enabled ? 1 : 0, now, taskId);
    const updated = this.getScheduledTask(taskId);
    if (!updated) throw new Error("定时任务不存在");
    return updated;
  }

  deleteScheduledTask(taskId: string): void {
    this.db.prepare("DELETE FROM scheduled_tasks WHERE id = ?").run(taskId);
  }

  createTaskRun(task: ScheduledTaskRecord): ScheduledTaskRunRecord {
    const id = randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO scheduled_task_runs (id, task_id, project_id, provider_id, status, started_at, summary, output, blocks_json)
         VALUES (?, ?, ?, ?, 'running', ?, '正在执行…', '', '[]')`
      )
      .run(id, task.id, task.projectId, task.providerId, now);
    this.db
      .prepare("UPDATE scheduled_tasks SET last_run_at = ?, last_run_status = 'running' WHERE id = ?")
      .run(now, task.id);
    const row = this.db.prepare("SELECT * FROM scheduled_task_runs WHERE id = ?").get(id) as Record<string, unknown>;
    return this.mapTaskRun(row);
  }

  finishTaskRun(
    runId: string,
    taskId: string,
    patch: { status: "succeeded" | "failed"; summary: string; output: string; blocks?: TimelineBlock[]; error?: string | null }
  ): ScheduledTaskRunRecord {
    const finishedAt = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE scheduled_task_runs
         SET status = ?, finished_at = ?, summary = ?, output = ?, blocks_json = ?, error = ?
         WHERE id = ?`
      )
      .run(
        patch.status,
        finishedAt,
        patch.summary,
        patch.output,
        JSON.stringify(patch.blocks ?? []),
        patch.error ?? null,
        runId
      );
    this.db
      .prepare("UPDATE scheduled_tasks SET last_run_at = ?, last_run_status = ? WHERE id = ?")
      .run(finishedAt, patch.status, taskId);
    const row = this.db.prepare("SELECT * FROM scheduled_task_runs WHERE id = ?").get(runId) as Record<string, unknown>;
    return this.mapTaskRun(row);
  }

  listTaskRuns(taskId: string, limit = 20): ScheduledTaskRunRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM scheduled_task_runs WHERE task_id = ? ORDER BY started_at DESC LIMIT ?")
      .all(taskId, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapTaskRun(r));
  }

  listProjectTaskRuns(projectId: string, limit = 40): Array<ScheduledTaskRunRecord & { taskName: string }> {
    const rows = this.db
      .prepare(
        `SELECT r.*, t.name AS task_name
         FROM scheduled_task_runs r
         LEFT JOIN scheduled_tasks t ON t.id = r.task_id
         WHERE r.project_id = ?
         ORDER BY r.started_at DESC
         LIMIT ?`
      )
      .all(projectId, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      ...this.mapTaskRun(r),
      taskName: r.task_name ? String(r.task_name) : "已删除任务",
    }));
  }

  close(): void {
    this.db.close();
  }
}
