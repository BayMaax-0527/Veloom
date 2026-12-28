import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { resolveProjectPath } from "@veloom/shared/ProjectFiles.js";
import { normalizePathForCompare } from "@veloom/shared/WinFsHelpers.js";
import { capturePreEditSnapshot, restorePreEditSnapshot } from "./FileSnapshotStore.js";

export interface TurnCheckpointRecord {
  id: string;
  sessionId: string;
  turnId: string | null;
  anchorMessageId: string | null;
  filePath: string;
  preBlobSha256: string | null;
  existedBefore: boolean;
  createdAt: string;
}

export interface TurnEffectReceiptRecord {
  id: string;
  sessionId: string;
  turnId: string | null;
  toolCallId: string | null;
  toolName: string;
  effectKey: string | null;
  status: string;
  summary: string | null;
  createdAt: string;
}

export interface RollbackCheckpointsResult {
  restored: string[];
  trashed: string[];
  skipped: Array<{ filePath: string; reason: string }>;
}

export function createTurnCheckpointRecorder(params: {
  db: DatabaseSync;
  dataDir: string;
  sessionId: string;
  turnId: string;
  anchorMessageId?: string | null;
}): {
  captureBeforeWrite: (filePath: string) => Promise<void>;
  setAnchorMessageId: (id: string | null) => void;
  recordEffectReceipt: (receipt: {
    toolCallId?: string | null;
    toolName: string;
    effectKey?: string | null;
    status: "started" | "succeeded" | "failed" | "skipped";
    summary?: string | null;
  }) => void;
} {
  const capturedPaths = new Set<string>();
  const { db, dataDir, sessionId, turnId } = params;
  let anchorMessageId = params.anchorMessageId ?? null;

  return {
    setAnchorMessageId(id: string | null): void {
      const next = id ?? null;
      if (next !== anchorMessageId) {
        anchorMessageId = next;
        capturedPaths.clear();
      }
    },
    async captureBeforeWrite(filePath: string): Promise<void> {
      const normPath = resolve(filePath);
      if (capturedPaths.has(normPath)) return;
      capturedPaths.add(normPath);
      const snap = await capturePreEditSnapshot(dataDir, normPath);
      if (snap.skippedReason && snap.skippedReason !== "exceeds_64mib_limit") {
        capturedPaths.delete(normPath);
        return;
      }
      db.prepare(
        `INSERT INTO turn_checkpoints (
           id, session_id, turn_id, anchor_message_id, file_path, pre_blob_sha256, existed_before, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        randomUUID(),
        sessionId,
        turnId,
        anchorMessageId,
        normPath,
        snap.sha256,
        snap.existed ? 1 : 0,
        new Date().toISOString()
      );
    },
    recordEffectReceipt(receipt): void {
      db.prepare(
        `INSERT INTO turn_effect_receipts (
           id, session_id, turn_id, tool_call_id, tool_name, effect_key, status, summary, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        randomUUID(),
        sessionId,
        turnId,
        receipt.toolCallId ?? null,
        receipt.toolName,
        receipt.effectKey ?? null,
        receipt.status,
        receipt.summary ? receipt.summary.slice(0, 500) : null,
        new Date().toISOString()
      );
    },
  };
}

export function listTurnCheckpoints(
  db: DatabaseSync,
  sessionId: string,
  anchorMessageId?: string | null
): TurnCheckpointRecord[] {
  const rows = anchorMessageId
    ? (db
        .prepare(
          `SELECT id, session_id, turn_id, anchor_message_id, file_path, pre_blob_sha256, existed_before, created_at
           FROM turn_checkpoints
           WHERE session_id = ? AND anchor_message_id = ?
           ORDER BY rowid DESC`
        )
        .all(sessionId, anchorMessageId) as Array<Record<string, unknown>>)
    : (db
        .prepare(
          `SELECT id, session_id, turn_id, anchor_message_id, file_path, pre_blob_sha256, existed_before, created_at
           FROM turn_checkpoints
           WHERE session_id = ?
           ORDER BY rowid DESC`
        )
        .all(sessionId) as Array<Record<string, unknown>>);

  return rows.map((r) => ({
    id: String(r.id),
    sessionId: String(r.session_id),
    turnId: r.turn_id ? String(r.turn_id) : null,
    anchorMessageId: r.anchor_message_id ? String(r.anchor_message_id) : null,
    filePath: String(r.file_path),
    preBlobSha256: r.pre_blob_sha256 ? String(r.pre_blob_sha256) : null,
    existedBefore: Number(r.existed_before) === 1,
    createdAt: String(r.created_at),
  }));
}

export function listTurnEffectReceipts(
  db: DatabaseSync,
  sessionId: string,
  turnId?: string | null
): TurnEffectReceiptRecord[] {
  const rows = turnId
    ? (db
        .prepare(
          `SELECT id, session_id, turn_id, tool_call_id, tool_name, effect_key, status, summary, created_at
           FROM turn_effect_receipts
           WHERE session_id = ? AND turn_id = ?
           ORDER BY rowid ASC`
        )
        .all(sessionId, turnId) as Array<Record<string, unknown>>)
    : (db
        .prepare(
          `SELECT id, session_id, turn_id, tool_call_id, tool_name, effect_key, status, summary, created_at
           FROM turn_effect_receipts
           WHERE session_id = ?
           ORDER BY rowid ASC`
        )
        .all(sessionId) as Array<Record<string, unknown>>);

  return rows.map((r) => ({
    id: String(r.id),
    sessionId: String(r.session_id),
    turnId: r.turn_id ? String(r.turn_id) : null,
    toolCallId: r.tool_call_id ? String(r.tool_call_id) : null,
    toolName: String(r.tool_name),
    effectKey: r.effect_key ? String(r.effect_key) : null,
    status: String(r.status),
    summary: r.summary ? String(r.summary) : null,
    createdAt: String(r.created_at),
  }));
}

/**
 * Rolls back workspace files captured by checkpoints in reverse chronological order.
 * If multiple checkpoints cover the same file across rolled-back turns, the earliest
 * pre-edit state wins so the file returns to its exact state before the first affected turn.
 */
export async function rollbackTurnCheckpoints(params: {
  db: DatabaseSync;
  dataDir: string;
  sessionId: string;
  anchorMessageIds?: readonly string[];
  projectRoot?: string | null;
}): Promise<RollbackCheckpointsResult> {
  const { db, dataDir, sessionId, projectRoot } = params;
  const all = listTurnCheckpoints(db, sessionId);
  const anchorFilter =
    params.anchorMessageIds && params.anchorMessageIds.length > 0 ? new Set(params.anchorMessageIds) : null;

  const selected = anchorFilter
    ? all.filter((c) => c.anchorMessageId !== null && anchorFilter.has(c.anchorMessageId))
    : all;

  // `all` is ordered newest -> oldest (`rowid DESC`), so keeping the last seen entry
  // per canonical path produces the earliest pre-edit snapshot within the rolled-back window.
  const earliestByPath = new Map<string, TurnCheckpointRecord>();
  for (const cp of selected) {
    earliestByPath.set(normalizePathForCompare(cp.filePath), cp);
  }

  const restored: string[] = [];
  const trashed: string[] = [];
  const skipped: Array<{ filePath: string; reason: string }> = [];

  for (const cp of earliestByPath.values()) {
    const filePath = cp.filePath;
    let targetPath = filePath;
    if (projectRoot) {
      try {
        targetPath = await resolveProjectPath(projectRoot, filePath, true);
      } catch {
        skipped.push({ filePath, reason: "outside_project_root" });
        continue;
      }
    }
    const res = await restorePreEditSnapshot(dataDir, targetPath, cp.preBlobSha256, cp.existedBefore);
    if (!res.ok) {
      skipped.push({ filePath, reason: res.error ?? "restore_failed" });
    } else if (cp.existedBefore) {
      restored.push(targetPath);
    } else {
      trashed.push(targetPath);
    }
  }
  return { restored, trashed, skipped };
}

/**
 * Rewinds workspace files to their state right before `anchorMessageId` (inclusive),
 * using persisted conversation message order plus `turn_checkpoints`.
 */
export async function rewindSessionFilesToMessage(params: {
  db: DatabaseSync;
  dataDir: string;
  sessionId: string;
  anchorMessageId: string;
  projectRoot?: string | null;
}): Promise<RollbackCheckpointsResult> {
  const rows = params.db
    .prepare("SELECT id FROM messages WHERE session_id = ? ORDER BY created_at ASC, rowid ASC")
    .all(params.sessionId) as Array<{ id: string }>;
  const idx = rows.findIndex((r) => r.id === params.anchorMessageId);
  if (idx < 0) {
    return { restored: [], trashed: [], skipped: [] };
  }
  const affectedIds = rows.slice(idx).map((r) => r.id);
  return rollbackTurnCheckpoints({
    db: params.db,
    dataDir: params.dataDir,
    sessionId: params.sessionId,
    anchorMessageIds: affectedIds,
    projectRoot: params.projectRoot,
  });
}
