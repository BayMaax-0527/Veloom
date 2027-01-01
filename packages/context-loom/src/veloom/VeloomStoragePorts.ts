import type { ModelPolicyHook } from "@loomer/core/ldce";
import type {
  FileDisposalPort,
  SqlValue,
  StorageExtensionPort,
  SyncSqliteDriver,
} from "@loomer/core/storage";
import { BLOCKED_CLAUDE_POLICY_REASON, isBlockedModelId } from "@veloom/shared/BlockedProviders.js";
import { moveToSystemTrash, type TrashPathFn } from "@veloom/shared/SafeTrash.js";
import { surfaceRequest } from "@veloom/shared/surface/SurfaceStorage.js";

/**
 * Veloom-specific 9th main SQLite table (`surface_states`) for desktop interactive UI panels.
 * Kept strictly outside `@loomer/core` so the open-source engine stays 100% UI-agnostic.
 */
export const VELOOM_SURFACE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS surface_states (
  owner_id TEXT NOT NULL REFERENCES agent_turns(turn_id) ON DELETE CASCADE,
  block_id TEXT NOT NULL, slot INTEGER NOT NULL, digest TEXT NOT NULL,
  revision INTEGER NOT NULL, changes TEXT NOT NULL,
  PRIMARY KEY(owner_id,block_id,slot)
);
`;

export interface VeloomSurfaceStateRow {
  owner_id: string;
  block_id: string;
  slot: number;
  digest: string;
  revision: number;
  changes: string;
}

/**
 * Validate and sanitize a single `surface_states` row against Veloom's `surfaceRequest` schema.
 */
export function validateVeloomSurfaceRow(raw: Record<string, unknown>): VeloomSurfaceStateRow | null {
  if (
    typeof raw.owner_id !== "string" ||
    raw.block_id !== "" ||
    typeof raw.slot !== "number" ||
    !Number.isSafeInteger(raw.slot) ||
    typeof raw.digest !== "string" ||
    typeof raw.revision !== "number" ||
    !Number.isSafeInteger(raw.revision) ||
    raw.revision <= 0 ||
    typeof raw.changes !== "string"
  ) {
    return null;
  }
  let parsedChanges: unknown;
  try {
    parsedChanges = JSON.parse(raw.changes);
  } catch {
    return null;
  }
  const checked = surfaceRequest.safeParse({
    owner: { kind: "loomi", turnId: raw.owner_id, domain: "work" },
    slot: raw.slot,
    digest: raw.digest,
    save: { revision: raw.revision, changes: parsedChanges },
  });
  if (!checked.success) return null;
  return {
    owner_id: raw.owner_id,
    block_id: raw.block_id,
    slot: raw.slot,
    digest: raw.digest,
    revision: raw.revision,
    changes: raw.changes,
  };
}

function isTurnFullAccessOnly(
  driver: SyncSqliteDriver,
  domain: string,
  citationsJson: string,
  visitedFacts = new Set<string>()
): boolean {
  let citations: Array<{ originalId?: string; factId?: string; sourceId?: string }> = [];
  try {
    const parsed = JSON.parse(citationsJson);
    if (!Array.isArray(parsed)) return false;
    citations = parsed;
  } catch {
    return false;
  }
  if (citations.length === 0) return visitedFacts.size === 0;
  const origStmt = driver.prepare(
    `SELECT o.source_id, o.external_object, s.access_tier, s.collection_state
     FROM originals o JOIN sources_cursor s USING(source_id)
     WHERE o.original_id=? AND o.domain=? AND s.domain=o.domain`
  );
  const srcStmt = driver.prepare(
    "SELECT access_tier, collection_state FROM sources_cursor WHERE source_id=? AND domain=?"
  );
  const factStmt = driver.prepare("SELECT citations_json FROM narrative_facts WHERE fact_id=? AND domain=?");
  const isSourceAllowed = (row?: { access_tier?: string; collection_state?: string }): boolean =>
    Boolean(
      row &&
        row.access_tier === "full" &&
        row.collection_state !== "removed" &&
        row.collection_state !== "restored"
    );

  for (const cite of citations) {
    if (!cite || typeof cite !== "object" || (!cite.originalId && !cite.sourceId && !cite.factId)) {
      return false;
    }
    if (cite.originalId) {
      const row = origStmt.get<{
        source_id?: string;
        external_object?: string;
        access_tier?: string;
        collection_state?: string;
      }>(cite.originalId, domain);
      if (!row || !row.external_object || (cite.sourceId && cite.sourceId !== row.source_id)) return false;
      if (!isSourceAllowed(row)) return false;
    } else if (cite.sourceId) {
      const row = srcStmt.get<{ access_tier?: string; collection_state?: string }>(cite.sourceId, domain);
      if (!isSourceAllowed(row)) return false;
    }
    if (cite.factId && !visitedFacts.has(cite.factId)) {
      visitedFacts.add(cite.factId);
      const factRow = factStmt.get<{ citations_json?: string }>(cite.factId, domain);
      if (!factRow?.citations_json) return false;
      if (!isTurnFullAccessOnly(driver, domain, factRow.citations_json, visitedFacts)) return false;
    }
  }
  return true;
}

/**
 * Veloom host `StorageExtensionPort` mounting the 9th main table (`surface_states`)
 * plus privacy-filtered snapshot export and `surfaceRequest`-validated restore.
 */
export function createVeloomSurfaceExtension(
  options: { includePanels?: boolean } = {}
): StorageExtensionPort {
  const includePanels = options.includePanels === true;
  return {
    id: "veloom.host.surface_states",
    initSchema(driver: SyncSqliteDriver): void {
      driver.exec(VELOOM_SURFACE_SCHEMA_SQL);
    },
    snapshotTables(driver: SyncSqliteDriver): Record<string, unknown[]> {
      if (!includePanels) return {};
      const hasAgentTurns = Boolean(
        driver.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agent_turns' LIMIT 1").get()
      );
      if (!hasAgentTurns) return {};
      const allowed = new Set<string>();
      for (const domain of ["personal", "work"] as const) {
        const turns = driver
          .prepare(
            "SELECT turn_id, citations_json FROM agent_turns WHERE role IN ('assistant_reply','assistant_proactive') AND domain=? AND turn_id IN (SELECT owner_id FROM surface_states)"
          )
          .all<{ turn_id: string; citations_json: string }>(domain);
        for (const turn of turns) {
          if (isTurnFullAccessOnly(driver, domain, String(turn.citations_json ?? "[]"))) {
            allowed.add(String(turn.turn_id));
          }
        }
      }
      if (allowed.size === 0) return {};
      const rows = driver
        .prepare("SELECT * FROM surface_states ORDER BY rowid")
        .all<Record<string, unknown>>()
        .filter((row) => allowed.has(String(row.owner_id)))
        .map((row) => validateVeloomSurfaceRow(row))
        .filter((row): row is VeloomSurfaceStateRow => row !== null);
      return rows.length > 0 ? { surface_states: rows } : {};
    },
    restoreTables(driver: SyncSqliteDriver, tables: Record<string, unknown[]>): void {
      const rows = tables.surface_states;
      if (!Array.isArray(rows) || rows.length === 0) return;
      const stmt = driver.prepare(
        `INSERT INTO surface_states(owner_id, block_id, slot, digest, revision, changes)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(owner_id, block_id, slot) DO UPDATE SET
           changes=excluded.changes,
           revision=excluded.revision
         WHERE excluded.digest=surface_states.digest AND excluded.revision>surface_states.revision`
      );
      for (const raw of rows) {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          throw new Error("面板备份无效");
        }
        const validated = validateVeloomSurfaceRow(raw as Record<string, unknown>);
        if (!validated) {
          throw new Error("面板备份无效");
        }
        stmt.run(
          validated.owner_id as SqlValue,
          validated.block_id as SqlValue,
          validated.slot as SqlValue,
          validated.digest as SqlValue,
          validated.revision as SqlValue,
          validated.changes as SqlValue
        );
      }
    },
  };
}

/**
 * Veloom host `ModelPolicyHook` delegating strictly to `@veloom/shared/BlockedProviders.js`
 * (zero Claude CLI / Anthropic API / Claude model policy).
 */
export function createVeloomModelPolicyHook(): ModelPolicyHook {
  return {
    isModelAllowed: (modelId: string) => !isBlockedModelId(modelId),
    blockedReason: () => BLOCKED_CLAUDE_POLICY_REASON,
  };
}

/**
 * Veloom host `FileDisposalPort` delegating strictly to `@veloom/shared/SafeTrash.js`
 * (`moveToSystemTrash`, Veloom Iron Rule #3).
 */
export function createVeloomFileDisposalPort(trashFn?: TrashPathFn): FileDisposalPort {
  return {
    async dispose(targetPath: string): Promise<void> {
      await moveToSystemTrash(targetPath, trashFn);
    },
  };
}
