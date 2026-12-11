import type { LoomSenseDeltaItem, LoomSourceCheckpoint } from "../../shared/src/LoomTypes.js";
import { computeMirrorFingerprint, sha256Hex } from "./Guardrails.js";
import type { LoomKernel } from "./Kernel.js";
import { mapEvidenceRow } from "./KernelContext.js";
import type { LoomPhaseExecutionContext } from "./PhaseTools.js";
import { runImmediateTx } from "./Schema.js";

export interface IntakeUnit {
  delta: LoomSenseDeltaItem;
  checkpoint?: LoomSourceCheckpoint;
}

interface CycleRow {
  cycle_id: string;
  status: "pending" | "done";
  stale_docs_json: string;
}

export function receiveCycleInputs(
  kernel: LoomKernel, proposedId: string, units: IntakeUnit[], cursorOnly: LoomSourceCheckpoint[], staleDocs: string[]
) {
  const { db, projectId } = kernel;
  return runImmediateTx(db, () => {
    const open = db.prepare(
      "SELECT cycle_id, stale_docs_json FROM loom_fast_cycles WHERE project_id = ? AND status = 'pending'"
    ).get(projectId) as Pick<CycleRow, "cycle_id" | "stale_docs_json"> | undefined;
    const cycleId = open?.cycle_id ?? proposedId;
    let active = Boolean(open);
    let received = 0;

    function ensureCycle() {
      if (active) return;
      db.prepare("INSERT INTO loom_fast_cycles (project_id, cycle_id, status) VALUES (?, ?, 'pending')")
        .run(projectId, cycleId);
      active = true;
    }
    function checkpoint(item: LoomSourceCheckpoint) {
      if (item.previousCursorValue !== undefined &&
          (kernel.getIngestCursor(item.sourceKey)?.cursorValue ?? null) !== item.previousCursorValue) return;
      kernel.setIngestCursor(item.sourceKey, item.cursorValue, item.contentHash);
    }
    if (staleDocs.length) {
      ensureCycle();
      const docs = new Set<string>(JSON.parse(open?.stale_docs_json ?? "[]"));
      staleDocs.forEach((id) => docs.add(id));
      db.prepare("UPDATE loom_fast_cycles SET stale_docs_json = ? WHERE project_id = ? AND cycle_id = ?")
        .run(JSON.stringify([...docs]), projectId, cycleId);
    }
    for (const { delta, checkpoint: sourceCursor } of units) {
      // Older runners could store a source receipt and crash before advancing its cursor.
      // Match the exact archived source, including event time and case, before adopting its work.
      const legacy = sourceCursor && delta.metadata?.contentRevision ? db.prepare(
        `SELECT * FROM loom_evidence e WHERE project_id = ? AND mirror_fingerprint = ?
         AND source_locator = ? AND event_at = ? AND excerpt = ?`
      ).get(projectId, computeMirrorFingerprint({ ...delta, metadata: undefined }), delta.sourceLocator, delta.eventAt, delta.excerpt)
        : undefined;
      const { record, deduplicated } = legacy
        ? {
            record: mapEvidenceRow(legacy),
            deduplicated: Boolean(db.prepare("SELECT 1 FROM loom_fast_units WHERE project_id = ? AND evidence_id = ?")
              .get(projectId, String(legacy.version_id))),
          }
        : kernel.recordEvidence(delta);
      if (!deduplicated) {
        ensureCycle();
        db.prepare(
          "INSERT INTO loom_fast_units (project_id, cycle_id, evidence_id, source_key) VALUES (?, ?, ?, ?)"
        ).run(projectId, cycleId, record.versionId, delta.sourceKey);
        received++;
      }
      if (sourceCursor) checkpoint(sourceCursor);
      delta.sourceCheckpoints?.forEach(checkpoint);
    }
    cursorOnly.forEach(checkpoint);
    return { cycleId, active, received };
  });
}

export function readCycleUnits(kernel: LoomKernel, cycleId: string) {
  return kernel.db.prepare(
    "SELECT evidence_id, source_key, distilled FROM loom_fast_units WHERE project_id = ? AND cycle_id = ? ORDER BY rowid"
  ).all(kernel.projectId, cycleId) as Array<{ evidence_id: string; source_key: string; distilled: number }>;
}

function readCycleEffects(kernel: LoomKernel, cycleId: string) {
  const rows = kernel.db.prepare(
    "SELECT entity_kind, entity_id, notes_json FROM loom_fast_writes WHERE project_id = ? AND cycle_id = ? ORDER BY rowid"
  ).all(kernel.projectId, cycleId) as Array<{ entity_kind: string | null; entity_id: string | null; notes_json: string }>;
  const touchedDocs = new Set<string>();
  const inferences = new Set<string>();
  const actions = new Set<string>();
  const conflicts = new Set<string>();
  for (const row of rows) {
    if (row.entity_id) {
      if (row.entity_kind === "doc") touchedDocs.add(row.entity_id);
      if (row.entity_kind === "inference") inferences.add(row.entity_id);
      if (row.entity_kind === "action") actions.add(row.entity_id);
    }
    for (const note of JSON.parse(row.notes_json) as string[]) conflicts.add(note);
  }
  return {
    touchedDocIds: [...touchedDocs], touchedInferenceIds: [...inferences],
    submittedActionIds: [...actions], humanEditConflictNotes: [...conflicts],
  };
}

export function readCycleReasonContext(kernel: LoomKernel, cycleId: string) {
  const { stale_docs_json } = kernel.db.prepare(
    "SELECT stale_docs_json FROM loom_fast_cycles WHERE project_id = ? AND cycle_id = ?"
  ).get(kernel.projectId, cycleId) as Pick<CycleRow, "stale_docs_json">;
  const effects = readCycleEffects(kernel, cycleId);
  const staleDocIds = JSON.parse(stale_docs_json) as string[];
  return { ...effects, touchedDocIds: [...new Set([...effects.touchedDocIds, ...staleDocIds])] };
}

export function finishCycle(kernel: LoomKernel, cycleId: string) {
  return runImmediateTx(kernel.db, () => {
    const effects = readCycleEffects(kernel, cycleId);
    kernel.db.prepare("UPDATE loom_fast_cycles SET status = 'done' WHERE project_id = ? AND cycle_id = ?")
      .run(kernel.projectId, cycleId);
    // Exact tool results are only needed while the cycle can resume.
    kernel.db.prepare("UPDATE loom_fast_writes SET result_json = NULL WHERE project_id = ? AND cycle_id = ?")
      .run(kernel.projectId, cycleId);
    return effects;
  });
}

const TRACKED_WRITES = new Set(["loom_upsert_doc", "loom_upsert_inference", "loom_submit_action", "loom_record_evidence"]);

function requestHash(toolName: string, args: Record<string, unknown>): string {
  const canonical = JSON.stringify([toolName, args], (_key, value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
  });
  return sha256Hex(canonical);
}

function cycleEntityKey(tool: string, args: Record<string, unknown>): string | null {
  if (tool === "loom_upsert_doc" && !args.docId && !args.slug) return JSON.stringify(["doc", args.role, args.title]);
  if (tool === "loom_upsert_inference" && !args.id) {
    return JSON.stringify(["inference", args.kind, args.slotKey, args.scopeDomain, args.title]);
  }
  return null;
}

/** The direct runner and the stdio MCP both execute and journal the tool in this transaction. */
export function journalCycleWrite(
  kernel: LoomKernel, tool: string, args: Record<string, unknown>, ctx: LoomPhaseExecutionContext,
  perform: (args: Record<string, unknown>) => unknown
): unknown {
  const cycleId = ctx.cycleRunId;
  if (!cycleId || !TRACKED_WRITES.has(tool) || (ctx.phase !== "distill" && ctx.phase !== "reason")) return perform(args);
  const { db, projectId } = kernel;
  return runImmediateTx(db, () => {
    const cycle = db.prepare("SELECT status FROM loom_fast_cycles WHERE project_id = ? AND cycle_id = ?")
      .get(projectId, cycleId) as Pick<CycleRow, "status"> | undefined;
    if (!cycle) return perform(args);
    if (cycle.status !== "pending") throw new Error("本次脉络巡检已结束");
    const pending = db.prepare(
      `SELECT 1 FROM loom_fast_units u JOIN loom_evidence e ON e.project_id = u.project_id AND e.version_id = u.evidence_id
       WHERE u.project_id = ? AND u.cycle_id = ? AND u.distilled = 0 AND (? IS NULL OR e.isolation_key = ?) LIMIT 1`
    );
    const isolation = ctx.forcedIsolationKey ?? null;
    if (ctx.phase === "distill" && !pending.get(projectId, cycleId, isolation, isolation)) {
      throw new Error("该来源的脉络梳理已结束");
    }
    if (ctx.phase === "reason" && pending.get(projectId, cycleId, null, null)) {
      throw new Error("本轮更新仍有来源待梳理");
    }
    const scope = ctx.phase === "reason" ? "reason" : "distill:" + ctx.forcedIsolationKey;
    const hash = requestHash(tool, args);
    const replay = db.prepare(
      "SELECT result_json FROM loom_fast_writes WHERE project_id = ? AND cycle_id = ? AND scope = ? AND request_hash = ?"
    ).get(projectId, cycleId, scope, hash) as { result_json: string } | undefined;
    if (replay) return JSON.parse(replay.result_json);
    const key = cycleEntityKey(tool, args);
    const prior = key && db.prepare(
      "SELECT entity_id FROM loom_fast_writes WHERE project_id = ? AND cycle_id = ? AND scope = ? AND entity_key = ? LIMIT 1"
    ).get(projectId, cycleId, scope, key) as { entity_id: string } | undefined;
    const result = perform(prior ? { ...args, [tool === "loom_upsert_doc" ? "docId" : "id"]: prior.entity_id } : args);
    let kind: string | null = null;
    let id: string | null = null;
    let notes: string[] = [];
    if (tool === "loom_upsert_doc") {
      const out = result as ReturnType<LoomKernel["upsertDoc"]>;
      kind = "doc";
      id = out.doc.index.docId;
      notes = out.humanEditConflicts.filter((conflict) => !conflict.overridden).map((conflict) => conflict.note);
    } else if (tool === "loom_upsert_inference") {
      kind = "inference";
      id = (result as ReturnType<LoomKernel["upsertInference"]>).inference.id;
    } else if (tool === "loom_submit_action") {
      const action = result as ReturnType<LoomKernel["submitAction"]>;
      if (db.prepare("SELECT 1 FROM loom_actions WHERE project_id = ? AND cycle_run_id = ? AND action_id = ?")
        .get(projectId, cycleId, action.actionId)) {
        kind = "action";
        id = action.actionId;
      }
    }
    db.prepare(
      `INSERT INTO loom_fast_writes (project_id, cycle_id, scope, request_hash, result_json, entity_kind, entity_id, entity_key, notes_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(projectId, cycleId, scope, hash, JSON.stringify(result), kind, id, key, JSON.stringify(notes));
    return result;
  });
}
