import { randomUUID } from "node:crypto";
import type { LoomActivityEntry, LoomActivityKind } from "../../shared/src/LoomTypes.js";
import type { KernelDbContext } from "./KernelContext.js";
import { runImmediateTx } from "./Schema.js";

const MAX_ACTIVITY_ENTRIES = 120;

export function recordActivity(
  ctx: KernelDbContext,
  input: {
    cycleRunId?: string | null;
    triggerSource: string;
    kind: LoomActivityKind;
    title: string;
    detail?: string;
    docId?: string | null;
    createdAt?: string;
  }
): LoomActivityEntry {
  const id = `actlog_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const createdAt = input.createdAt ?? new Date().toISOString();
  const entry: LoomActivityEntry = {
    id,
    projectId: ctx.projectId,
    cycleRunId: input.cycleRunId ?? null,
    triggerSource: input.triggerSource,
    kind: input.kind,
    title: input.title.trim().slice(0, 140),
    detail: (input.detail ?? "").trim().slice(0, 320),
    docId: input.docId ?? null,
    createdAt,
  };

  runImmediateTx(ctx.db, () => {
    ctx.db
      .prepare(
        `INSERT INTO loom_activity_log (
          project_id, id, cycle_run_id, trigger_source, kind, title, detail, doc_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        entry.projectId,
        entry.id,
        entry.cycleRunId,
        entry.triggerSource,
        entry.kind,
        entry.title,
        entry.detail,
        entry.docId,
        entry.createdAt
      );

    // Keep table strictly bounded to the latest MAX_ACTIVITY_ENTRIES entries per space
    ctx.db
      .prepare(
        `DELETE FROM loom_activity_log
         WHERE project_id = ?
           AND id NOT IN (
             SELECT id FROM loom_activity_log
             WHERE project_id = ?
             ORDER BY created_at DESC, rowid DESC
             LIMIT ?
           )`
      )
      .run(ctx.projectId, ctx.projectId, MAX_ACTIVITY_ENTRIES);
  });

  return entry;
}

export function listActivityLog(ctx: KernelDbContext, limit = 30): LoomActivityEntry[] {
  const safeLimit = Math.max(1, Math.min(limit, MAX_ACTIVITY_ENTRIES));
  const rows = ctx.db
    .prepare(
      `SELECT * FROM loom_activity_log
       WHERE project_id = ?
       ORDER BY created_at DESC, rowid DESC
       LIMIT ?`
    )
    .all(ctx.projectId, safeLimit) as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    id: String(r.id),
    projectId: String(r.project_id),
    cycleRunId: r.cycle_run_id ? String(r.cycle_run_id) : null,
    triggerSource: String(r.trigger_source ?? "system"),
    kind: r.kind as LoomActivityKind,
    title: String(r.title ?? ""),
    detail: String(r.detail ?? ""),
    docId: r.doc_id ? String(r.doc_id) : null,
    createdAt: String(r.created_at),
  }));
}

/** Persist unified sync health (`last_sync_at` / `last_error`) for any external source regardless of transport. */
export function recordExternalSourceHealth(
  ctx: KernelDbContext,
  sourceId: string,
  status: { ok: boolean; error?: string | null; nowIso?: string }
): void {
  const now = status.nowIso ?? new Date().toISOString();
  const nextErr = status.ok ? null : (status.error ?? "同步失败").trim().slice(0, 260);
  runImmediateTx(ctx.db, () => {
    ctx.db
      .prepare(
        `UPDATE loom_external_sources
         SET last_sync_at = CASE WHEN ? = 1 THEN ? ELSE last_sync_at END,
             last_error = ?
         WHERE project_id = ? AND source_id = ?`
      )
      .run(status.ok ? 1 : 0, now, nextErr, ctx.projectId, sourceId);
  });
}
