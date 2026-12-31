import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type {
  DingTalkScheduleSource,
  ProviderId,
  ScheduledLoomTarget,
  ScheduledRunRetry,
  ScheduledTaskInput,
  ScheduledTaskRecord,
  ScheduledTaskRunRecord,
  TimelineBlock,
} from "@veloom/shared";
import { runTransaction } from "./DatabaseSchema.js";
import { scheduleBlockReason, storedSchedulePolicy, taskPermissions } from "./TaskPermissions.js";

function mapScheduledTask(r: Record<string, unknown>): ScheduledTaskRecord {
  const parseStrArr = (raw: unknown): string[] => {
    try {
      const parsed = JSON.parse(String(raw ?? "[]"));
      return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
    } catch {
      return [];
    }
  };
  const parseRecord = <T>(raw: unknown): T | null => {
    try {
      const parsed: unknown = JSON.parse(String(raw ?? "null"));
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as T) : null;
    } catch {
      return null;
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
    selectedSkillId: r.selected_skill_id ? String(r.selected_skill_id) : null,
    mindmapPath: r.mindmap_path ? String(r.mindmap_path) : null,
    docPaths: parseStrArr(r.doc_paths_json),
    externalPaths: parseStrArr(r.external_paths_json),
    ...storedSchedulePolicy(r),
    loom: parseRecord<ScheduledLoomTarget>(r.loom_json),
    dingtalk: parseRecord<DingTalkScheduleSource>(r.dingtalk_json),
    scheduleSince: String(r.schedule_since ?? r.updated_at),
    lastScheduledAt: r.last_scheduled_at ? String(r.last_scheduled_at) : null,
    collectionCursor: r.collection_cursor ? String(r.collection_cursor) : null,
    collectionPendingUntil: r.collection_pending_until ? String(r.collection_pending_until) : null,
    lastRunAt: r.last_run_at ? String(r.last_run_at) : null,
    lastRunStatus:
      lastStatus === "running" ||
      lastStatus === "succeeded" ||
      lastStatus === "failed" ||
      lastStatus === "cancelled" ||
      lastStatus === "partial"
        ? lastStatus
        : null,
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

function mapTaskRun(r: Record<string, unknown>): ScheduledTaskRunRecord {
  let blocks: TimelineBlock[] | undefined;
  try {
    const parsed = JSON.parse(String(r.blocks_json ?? "[]")) as TimelineBlock[];
    if (Array.isArray(parsed) && parsed.length > 0) blocks = parsed;
  } catch {
    blocks = undefined;
  }
  let replication: ScheduledTaskRunRecord["replication"];
  if (typeof r.replication_json === "string") {
    try {
      const value = JSON.parse(r.replication_json);
      if (typeof value?.skillId === "string" && value.skillId) replication = value;
    } catch {
      // Preserve the original result even if its optional continuation is unreadable.
    }
  }
  const status = String(r.status);
  return {
    ...(replication ? { replication } : {}),
    id: String(r.id),
    taskId: String(r.task_id),
    projectId: String(r.project_id),
    providerId: String(r.provider_id) as ProviderId,
    status:
      status === "succeeded" || status === "failed" || status === "cancelled" || status === "partial"
        ? status
        : "running",
    startedAt: String(r.started_at),
    scheduledAt: r.scheduled_at ? String(r.scheduled_at) : null,
    finishedAt: r.finished_at ? String(r.finished_at) : null,
    summary: String(r.summary ?? ""),
    output: String(r.output ?? ""),
    blocks,
    error: r.error ? String(r.error) : null,
  };
}

export function getTaskRun(db: DatabaseSync, id: string): ScheduledTaskRunRecord | null {
  const row = db.prepare("SELECT * FROM scheduled_task_runs WHERE id = ?").get(id) as
    | Record<string, unknown>
    | undefined;
  return row ? mapTaskRun(row) : null;
}

export function listScheduledTasks(db: DatabaseSync, projectId: string): ScheduledTaskRecord[] {
  const rows = db
    .prepare("SELECT * FROM scheduled_tasks WHERE project_id = ? ORDER BY updated_at DESC")
    .all(projectId) as Array<Record<string, unknown>>;
  return rows.map((r) => mapScheduledTask(r));
}

export function listAllEnabledScheduledTasks(db: DatabaseSync): ScheduledTaskRecord[] {
  const rows = db
    .prepare(
      `SELECT t.*
       FROM scheduled_tasks t
       INNER JOIN projects p ON p.id = t.project_id
       WHERE t.enabled = 1 AND p.hidden = 0
       ORDER BY t.updated_at DESC`
    )
    .all() as Array<Record<string, unknown>>;
  return rows.map((r) => mapScheduledTask(r));
}

export function disableProjectScheduledTasks(db: DatabaseSync, projectId: string): number {
  const now = new Date().toISOString();
  const res = db
    .prepare("UPDATE scheduled_tasks SET enabled = 0, updated_at = ? WHERE project_id = ? AND enabled = 1")
    .run(now, projectId);
  return Number(res.changes ?? 0);
}

export function getScheduledTask(db: DatabaseSync, taskId: string): ScheduledTaskRecord | null {
  const r = db.prepare("SELECT * FROM scheduled_tasks WHERE id = ?").get(taskId) as
    | Record<string, unknown>
    | undefined;
  return r ? mapScheduledTask(r) : null;
}

export function upsertScheduledTask(
  db: DatabaseSync,
  input: ScheduledTaskInput,
  loom: ScheduledLoomTarget | null = null
): ScheduledTaskRecord {
  const reason = scheduleBlockReason(loom == null ? input : { ...input, loom });
  if (reason) throw new Error(reason);
  return runTransaction(db, () => saveSchedule(db, input));
}

function saveSchedule(db: DatabaseSync, input: ScheduledTaskInput): ScheduledTaskRecord {
  const now = new Date().toISOString();
  const name = input.name.trim();
  const cron = input.cron.trim();
  const prompt = input.prompt.trim();
  if (!name) throw new Error("定时任务名称不能为空");
  if (!cron) throw new Error("触发时间（Cron）不能为空");
  if (!prompt && !input.selectedSkillId) throw new Error("任务指令不能为空");

  const existing = input.id ? getScheduledTask(db, input.id) : null;
  if (input.id && (!existing || existing.projectId !== input.projectId))
    throw new Error("定时任务不存在于当前项目");
  if (existing?.retiredReason) throw new Error(existing.retiredReason);
  const id = existing?.id ?? randomUUID();
  const since =
    existing && existing.cron === cron && existing.enabled === input.enabled ? existing.scheduleSince : now;
  db.prepare(
    `INSERT INTO scheduled_tasks (
       id, project_id, name, cron, enabled, provider_id, model_id, thought_level, prompt, mindmap_path,
       doc_paths_json, external_paths_json, permissions_json, selected_skill_id, schedule_since, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET name = excluded.name, cron = excluded.cron, enabled = excluded.enabled,
       provider_id = excluded.provider_id, model_id = excluded.model_id, thought_level = excluded.thought_level,
       prompt = excluded.prompt, mindmap_path = excluded.mindmap_path, doc_paths_json = excluded.doc_paths_json,
       external_paths_json = excluded.external_paths_json, permissions_json = excluded.permissions_json,
       selected_skill_id = excluded.selected_skill_id, schedule_since = excluded.schedule_since, updated_at = excluded.updated_at`
  ).run(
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
    JSON.stringify(input.docPaths ?? []),
    JSON.stringify(input.externalPaths ?? []),
    JSON.stringify(taskPermissions(input.permissions)),
    input.selectedSkillId ?? null,
    since,
    existing?.createdAt ?? now,
    now
  );
  return getScheduledTask(db, id)!;
}

export function toggleScheduledTask(db: DatabaseSync, taskId: string, enabled: boolean): ScheduledTaskRecord {
  return runTransaction(db, () => {
    const task = getScheduledTask(db, taskId);
    if (!task) throw new Error("定时任务不存在");
    if (enabled && task.retiredReason) throw new Error(task.retiredReason);
    const now = new Date().toISOString();
    const active = enabled ? 1 : 0;
    db.prepare(
      `UPDATE scheduled_tasks SET enabled = ?, updated_at = ?,
       schedule_since = CASE WHEN enabled <> ? THEN ? ELSE schedule_since END WHERE id = ?`
    ).run(active, now, active, now, taskId);
    return getScheduledTask(db, taskId)!;
  });
}

export function hasScheduledReadGrant(db: DatabaseSync, taskId: string, toolKey: string): boolean {
  return Boolean(
    db
      .prepare("SELECT 1 FROM scheduled_mcp_read_grants WHERE task_id = ? AND tool_key = ?")
      .get(taskId, toolKey)
  );
}

export function grantScheduledRead(db: DatabaseSync, taskId: string, toolKey: string): void {
  db.prepare("INSERT OR IGNORE INTO scheduled_mcp_read_grants(task_id, tool_key) VALUES (?, ?)").run(
    taskId,
    toolKey
  );
}

export function deleteScheduledTask(db: DatabaseSync, taskId: string): void {
  db.prepare("DELETE FROM scheduled_tasks WHERE id = ?").run(taskId);
}

export function createTaskRun(
  db: DatabaseSync,
  task: ScheduledTaskRecord,
  scheduledAt: string | null,
  pendingUntil: string | null,
  retry?: ScheduledRunRetry
): ScheduledTaskRunRecord | null {
  return runTransaction(db, () => {
    const current = getScheduledTask(db, task.id);
    const project = current
      ? (db.prepare("SELECT hidden FROM projects WHERE id = ?").get(current.projectId) as
          | { hidden?: number }
          | undefined)
      : undefined;
    if (
      !current ||
      !project ||
      Number(project.hidden ?? 0) !== 0 ||
      current.retiredReason ||
      scheduleBlockReason(current) ||
      pendingUntil != null ||
      (scheduledAt &&
        (!current.enabled ||
          scheduledAt <= current.scheduleSince ||
          (current.lastScheduledAt && scheduledAt <= current.lastScheduledAt)))
    ) {
      return null;
    }
    if (
      db.prepare("SELECT 1 FROM scheduled_task_runs WHERE task_id = ? AND status = 'running'").get(current.id)
    ) {
      return null;
    }
    if (retry) {
      const run = getTaskRun(db, retry.runId);
      if (
        scheduledAt ||
        !run?.replication ||
        run.taskId !== current.id ||
        run.projectId !== current.projectId ||
        run.replication.skillId !== current.selectedSkillId ||
        (run.status !== "partial" && run.status !== "failed")
      )
        return null;
      const state = run.replication;
      if (retry.answer?.trim())
        (state.answers ??= []).push({ question: state.question, answer: retry.answer.trim() });
      if (retry.paths?.length) state.paths = [...new Set([...(state.paths ?? []), ...retry.paths])];
      // Keep the original slot (also the time anchor for manual runs) and its delivery receipts.
      db.prepare(`UPDATE scheduled_task_runs SET status = 'running', finished_at = NULL,
        summary = '正在接续…', error = NULL, provider_id = ?, replication_json = ? WHERE id = ?`).run(
        current.providerId,
        JSON.stringify(state),
        run.id
      );
      db.prepare("UPDATE scheduled_tasks SET last_run_at = ?, last_run_status = 'running' WHERE id = ?").run(
        new Date().toISOString(),
        current.id
      );
      return getTaskRun(db, run.id);
    }
    if (
      scheduledAt &&
      db
        .prepare("SELECT 1 FROM scheduled_task_runs WHERE task_id = ? AND scheduled_at = ?")
        .get(current.id, scheduledAt)
    ) {
      // Slot was already recorded (e.g. after backup restore rolled back last_scheduled_at); advance watermark safely
      db.prepare(
        `UPDATE scheduled_tasks
         SET last_scheduled_at = CASE
           WHEN last_scheduled_at IS NULL OR last_scheduled_at < ? THEN ?
           ELSE last_scheduled_at
         END
         WHERE id = ?`
      ).run(scheduledAt, scheduledAt, current.id);
      return null;
    }
    const id = randomUUID();
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO scheduled_task_runs
       (id, task_id, project_id, provider_id, status, started_at, scheduled_at, summary, replication_json)
       VALUES (?, ?, ?, ?, 'running', ?, ?, '正在执行…', ?)`
    ).run(
      id,
      current.id,
      current.projectId,
      current.providerId,
      now,
      scheduledAt,
      current.selectedSkillId
        ? JSON.stringify({ skillId: current.selectedSkillId, cron: current.cron, prompt: current.prompt })
        : null
    );
    db.prepare(
      `UPDATE scheduled_tasks SET last_run_at = ?, last_run_status = 'running',
       last_scheduled_at = COALESCE(?, last_scheduled_at)
       WHERE id = ?`
    ).run(now, scheduledAt, current.id);
    return getTaskRun(db, id);
  });
}

export function recoverInterruptedTaskRuns(db: DatabaseSync): void {
  runTransaction(db, () => {
    const error = "应用退出时任务尚未完成";
    const now = new Date().toISOString();
    db.prepare(
      `UPDATE scheduled_tasks SET last_run_status = 'failed', last_run_at = ?
       WHERE last_run_status = 'running' OR id IN
         (SELECT task_id FROM scheduled_task_runs WHERE status = 'running')`
    ).run(now);
    db.prepare(
      `UPDATE scheduled_task_runs SET status = 'failed', finished_at = ?, summary = ?, error = ?
       WHERE status = 'running'`
    ).run(now, error, error);
  });
}

export function finishTaskRun(
  db: DatabaseSync,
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
  return runTransaction(db, () => {
    const finishedAt = new Date().toISOString();
    const result = db
      .prepare(
        `UPDATE scheduled_task_runs
         SET status = ?, finished_at = ?, summary = ?, output = ?, blocks_json = ?, error = ?
         WHERE id = ? AND task_id = ? AND status = 'running'`
      )
      .run(
        patch.status,
        finishedAt,
        patch.summary,
        patch.output,
        JSON.stringify(patch.blocks ?? []),
        patch.error ?? null,
        runId,
        taskId
      );
    if (result.changes === 0) return null;
    db.prepare(
      `UPDATE scheduled_tasks SET last_run_at = ?, last_run_status = ?,
       collection_cursor = COALESCE(?, collection_cursor),
       collection_pending_until = CASE WHEN ? IS NOT NULL THEN NULL ELSE collection_pending_until END
       WHERE id = ?`
    ).run(finishedAt, patch.status, patch.collectionCursor ?? null, patch.collectionCursor ?? null, taskId);
    return getTaskRun(db, runId);
  });
}

export function listTaskRuns(
  db: DatabaseSync,
  taskId: string,
  limit: number | "replication" = 20
): ScheduledTaskRunRecord[] {
  // The UI page size is unrelated to which prior outputs are still in a source folder.
  if (limit === "replication") {
    const rows = db
      .prepare(`SELECT id, task_id, project_id, provider_id, status, started_at, scheduled_at,
      finished_at, output, replication_json FROM scheduled_task_runs
      WHERE task_id = ? AND replication_json IS NOT NULL ORDER BY started_at DESC, rowid DESC`)
      .all(taskId) as Array<Record<string, unknown>>;
    return rows.map(mapTaskRun);
  }
  const safeLimit = Math.max(1, Math.min(500, Math.trunc(limit)));
  const rows = db
    .prepare(
      "SELECT * FROM scheduled_task_runs WHERE task_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?"
    )
    .all(taskId, safeLimit) as Array<Record<string, unknown>>;
  return rows.map((r) => mapTaskRun(r));
}

export function listProjectTaskRuns(
  db: DatabaseSync,
  projectId: string,
  limit = 40
): Array<ScheduledTaskRunRecord & { taskName: string }> {
  const safeLimit = Math.max(1, Math.min(500, Math.trunc(limit)));
  const rows = db
    .prepare(
      `SELECT r.*, t.name AS task_name
       FROM scheduled_task_runs r
       LEFT JOIN scheduled_tasks t ON t.id = r.task_id
       WHERE r.project_id = ?
       ORDER BY r.started_at DESC, r.rowid DESC
       LIMIT ?`
    )
    .all(projectId, safeLimit) as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    ...mapTaskRun(r),
    taskName: r.task_name ? String(r.task_name) : "已删除任务",
  }));
}
