import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { sha256Hex } from "./Guardrails.js";

export type ImportRow = Record<string, SQLInputValue>;
export const identityTables = {
  doc: ["loom_doc_index", "doc_id"], docLink: ["loom_doc_links", "link_id"], inference: ["loom_inferences", "id"], edge: ["loom_inference_edges", "id"],
  evidence: ["loom_evidence", "version_id"], rule: ["loom_user_rules", "rule_id"], action: ["loom_actions", "action_id"],
  feedback: ["loom_feedback_ledger", "feedback_id"], attempt: ["loom_dispatch_audit", "attempt_id"],
  cluster: ["loom_clusters", "cluster_id"], cycle: ["loom_fast_cycles", "cycle_id"],
} as const;
type Kind = keyof typeof identityTables;
type Reference = Kind | "anchor";

const sqlReferences: Record<string, Reference> = {
  doc_id: "doc", source_doc_id: "doc", target_doc_id: "doc", source_anchor_id: "anchor", version_id: "evidence",
  evidence_id: "evidence", evidence_version_id: "evidence", action_id: "action", feedback_id: "feedback",
  source_id: "inference", target_id: "inference", rule_id: "rule", cycle_run_id: "cycle", cycle_id: "cycle",
  attempt_id: "attempt", cluster_id: "cluster",
};
const jsonReferences: Record<string, Reference> = {
  docId: "doc", sourceDocId: "doc", sourceDocIds: "doc", targetDocId: "doc", docIds: "doc", touchedDocIds: "doc",
  evidenceVersionIds: "evidence", evidenceIds: "evidence", versionId: "evidence", evidenceVersionId: "evidence",
  conflictEvidenceIds: "evidence", compiledAnchorIds: "anchor", anchorId: "anchor", sourceAnchorId: "anchor",
  compiledInferenceIds: "inference", inferenceId: "inference", inferenceIds: "inference", sourceId: "inference", targetId: "inference",
  compiledRuleIds: "rule", ruleId: "rule", actionId: "action", actionIds: "action", linkedActionId: "action",
  attemptId: "attempt", feedbackId: "feedback", clusterId: "cluster", cycleRunId: "cycle",
  doc_ids_json: "doc", stale_docs_json: "doc", evidence_ids_json: "evidence", evidence_version_ids_json: "evidence",
  compiled_anchor_ids_json: "anchor", compiled_inference_ids_json: "inference", compiled_rule_ids_json: "rule",
  inference_ids_json: "inference", action_ids_json: "action",
};

/** Identity namespaces are independent. An arbitrary title or mail payload is never treated as an ID. */
export class ProjectImportReferences {
  private readonly ids = new Map<Reference, Map<string, string>>();
  readonly suffix: string;

  constructor(sourceId: string, targetId: string, db: DatabaseSync, rows: (table: string) => ImportRow[]) {
    this.suffix = sha256Hex(sourceId).slice(0, 10);
    for (const [kind, [table, key]] of Object.entries(identityTables)) {
      const occupied = new Set(db.prepare(`SELECT ${key} AS id FROM ${table} WHERE project_id=?`)
        .all(targetId).map((r) => String(r.id)));
      const source = rows(table).map((r) => String(r[key]));
      const reserved = new Set([...occupied, ...source]);
      const aliases = new Map<string, string>();
      for (const id of source) {
        if (!occupied.has(id)) continue;
        const stem = `${id}__${this.suffix}`;
        let alias = stem;
        for (let n = 2; reserved.has(alias); n++) alias = `${stem}_${n}`;
        aliases.set(id, alias);
        reserved.add(alias);
      }
      this.ids.set(kind as Kind, aliases);
    }
  }

  alias(kind: Kind, oldId: string, newId: string) {
    this.ids.get(kind)!.set(oldId, newId);
  }

  get(kind: Reference, id: string): string {
    if (kind === "anchor") {
      const offset = id.indexOf("::");
      return offset < 0 ? id : this.get("doc", id.slice(0, offset)) + id.slice(offset);
    }
    return this.ids.get(kind)?.get(id) ?? id;
  }

  private json(value: unknown, key: string): unknown {
    if (Array.isArray(value)) return value.map((item) => this.json(item, key));
    if (typeof value === "string" && jsonReferences[key]) return this.get(jsonReferences[key], value);
    if (value && typeof value === "object") {
      const obj = value as Record<string, unknown>;
      return Object.fromEntries(Object.entries(obj).map(([childKey, child]) => {
        if (childKey === "id" && key === "inference" && typeof child === "string") return [childKey, this.get("inference", child)];
        return [childKey, this.json(child, childKey)];
      }));
    }
    return value;
  }

  row(table: string, input: ImportRow, targetId: string): ImportRow {
    const copy = { ...input, project_id: targetId } as ImportRow;
    const type = Object.entries(identityTables).find(([, [tableName]]) => table === tableName);
    for (const [key, value] of Object.entries(input)) {
      if (typeof value !== "string") continue;
      if (type && key === type[1][1]) copy[key] = this.get(type[0] as Kind, value);
      else if (key === "entity_id" && typeof input.entity_kind === "string" && Object.hasOwn(identityTables, input.entity_kind)) {
        copy[key] = this.get(input.entity_kind as Kind, value);
      } else if (sqlReferences[key] && table !== "loom_external_sources") {
        copy[key] = this.get(sqlReferences[key], value);
      } else if (jsonReferences[key] || ["section_anchors_json", "anchor_refs_json", "claims_json", "result_json"].includes(key)) {
        copy[key] = JSON.stringify(this.json(JSON.parse(value), key));
      }
    }
    if (table === "loom_evidence" && typeof input.metadata_json === "string" &&
        ["human_decision", "human_marked_done", "plan_completed", "dispatch_receipt"].includes(String(input.source_kind))) {
      const metadata = JSON.parse(input.metadata_json) as Record<string, unknown>;
      for (const [key, kind] of [["actionId", "action"], ["attemptId", "attempt"]] as const) {
        const old = metadata[key];
        if (typeof old !== "string") continue;
        const next = this.get(kind, old);
        if (next === old) continue;
        metadata[key] = next;
        for (const column of ["source_locator", "isolation_key"]) {
          const value = String(input[column]);
          const split = value.indexOf(":");
          if (["action", "decision", "done", "plan", "receipt"].includes(value.slice(0, split)) && value.slice(split + 1) === old) {
            copy[column] = value.slice(0, split + 1) + next;
          }
        }
      }
      copy.metadata_json = JSON.stringify(metadata);
    }
    return copy;
  }
}
