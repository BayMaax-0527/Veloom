import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { detectCloudPlaceholder } from "./CloudPlaceholderGuard.js";
import { computeFileRevisionSha256 } from "./FileSnapshotStore.js";

export interface LineageSourceInput {
  path: string;
  revision?: string | null;
  range?: string | null;
}

export interface ArtifactLineageRecord {
  id: string;
  sessionId: string | null;
  turnId: string | null;
  outputPath: string;
  outputRevision: string | null;
  sourcePath: string;
  sourceRevision: string | null;
  sourceRange: string | null;
  createdAt: string;
}

export interface ArtifactStalenessEntry {
  sourcePath: string;
  sourceRange: string | null;
  status: "unchanged" | "modified" | "missing";
  recordedRevision: string | null;
  currentRevision: string | null;
}

export interface ArtifactStalenessReport {
  outputPath: string;
  stale: boolean;
  sources: ArtifactStalenessEntry[];
}

export function recordArtifactLineage(
  db: DatabaseSync,
  params: {
    sessionId?: string | null;
    turnId?: string | null;
    outputPath: string;
    outputRevision?: string | null;
    sources: readonly LineageSourceInput[];
  }
): number {
  if (params.sources.length === 0) return 0;
  const outputPath = resolve(params.outputPath);
  const now = new Date().toISOString();
  const stmt = db.prepare(
    `INSERT INTO artifact_lineage (
       id, session_id, turn_id, output_path, output_revision,
       source_path, source_revision, source_range, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  const seen = new Set<string>();
  let written = 0;
  for (const src of params.sources) {
    if (!src.path?.trim()) continue;
    const sourcePath = resolve(src.path);
    if (sourcePath === outputPath) continue;
    const key = `${sourcePath}::${src.range ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    stmt.run(
      randomUUID(),
      params.sessionId ?? null,
      params.turnId ?? null,
      outputPath,
      params.outputRevision ?? null,
      sourcePath,
      src.revision ?? null,
      src.range ? src.range.slice(0, 240) : null,
      now
    );
    written += 1;
  }
  return written;
}

export function listArtifactLineage(
  db: DatabaseSync,
  filter: { outputPath?: string; sessionId?: string; limit?: number }
): ArtifactLineageRecord[] {
  const limit = Math.max(1, Math.min(200, Math.floor(filter.limit ?? 50)));
  let rows: Array<Record<string, unknown>>;
  if (filter.outputPath) {
    rows = db
      .prepare(
        `SELECT * FROM artifact_lineage WHERE output_path = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`
      )
      .all(resolve(filter.outputPath), limit) as Array<Record<string, unknown>>;
  } else if (filter.sessionId) {
    rows = db
      .prepare(
        `SELECT * FROM artifact_lineage WHERE session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`
      )
      .all(filter.sessionId, limit) as Array<Record<string, unknown>>;
  } else {
    rows = db
      .prepare(`SELECT * FROM artifact_lineage ORDER BY created_at DESC, rowid DESC LIMIT ?`)
      .all(limit) as Array<Record<string, unknown>>;
  }

  return rows.map((r) => ({
    id: String(r.id),
    sessionId: r.session_id ? String(r.session_id) : null,
    turnId: r.turn_id ? String(r.turn_id) : null,
    outputPath: String(r.output_path),
    outputRevision: r.output_revision ? String(r.output_revision) : null,
    sourcePath: String(r.source_path),
    sourceRevision: r.source_revision ? String(r.source_revision) : null,
    sourceRange: r.source_range ? String(r.source_range) : null,
    createdAt: String(r.created_at),
  }));
}

export async function checkArtifactStaleness(
  db: DatabaseSync,
  outputPath: string
): Promise<ArtifactStalenessReport> {
  const resolvedOut = resolve(outputPath);
  const rows = listArtifactLineage(db, { outputPath: resolvedOut, limit: 100 });
  if (rows.length === 0) {
    return { outputPath: resolvedOut, stale: false, sources: [] };
  }
  // Scope staleness check strictly to the latest generation turn / timestamp so
  // superseded sources from earlier regenerations are not falsely flagged.
  const latestTurnId = rows[0]!.turnId;
  const latestCreatedAt = rows[0]!.createdAt;
  const scopedRows = latestTurnId
    ? rows.filter((r) => r.turnId === latestTurnId)
    : rows.filter((r) => r.createdAt === latestCreatedAt);
  const latestBySource = new Map<string, ArtifactLineageRecord>();
  for (const row of scopedRows) {
    if (!latestBySource.has(row.sourcePath)) {
      latestBySource.set(row.sourcePath, row);
    }
  }
  const sources: ArtifactStalenessEntry[] = [];
  let stale = false;
  for (const [sourcePath, row] of latestBySource) {
    const info = await stat(sourcePath).catch(() => null);
    if (!info?.isFile()) {
      stale = true;
      sources.push({
        sourcePath,
        sourceRange: row.sourceRange,
        status: "missing",
        recordedRevision: row.sourceRevision,
        currentRevision: null,
      });
      continue;
    }
    const placeholder = await detectCloudPlaceholder(sourcePath).catch(() => ({ isPlaceholder: false }));
    if (placeholder.isPlaceholder) {
      sources.push({
        sourcePath,
        sourceRange: row.sourceRange,
        status: "unchanged",
        recordedRevision: row.sourceRevision,
        currentRevision: null,
      });
      continue;
    }
    const currentRevision = await computeFileRevisionSha256(sourcePath);
    if (!currentRevision) {
      stale = true;
      sources.push({
        sourcePath,
        sourceRange: row.sourceRange,
        status: "missing",
        recordedRevision: row.sourceRevision,
        currentRevision: null,
      });
    } else if (row.sourceRevision && currentRevision !== row.sourceRevision) {
      stale = true;
      sources.push({
        sourcePath,
        sourceRange: row.sourceRange,
        status: "modified",
        recordedRevision: row.sourceRevision,
        currentRevision,
      });
    } else {
      sources.push({
        sourcePath,
        sourceRange: row.sourceRange,
        status: "unchanged",
        recordedRevision: row.sourceRevision,
        currentRevision,
      });
    }
  }
  return { outputPath: resolvedOut, stale, sources };
}
