import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { check, hash, key, liteOriginalId, type Binding } from "../core/Contracts.js";
import type { LiteOriginal } from "./LoomLiteDb.js";

export type VersionEvidence = "direct" | "signal" | "current";
const versionGap = "原件版本顺序或状态无法确认，待重新读取当前版本";

// The source still signs the same object/version. Each recurrence gets a separate
// local citation, even if a disappearance and a new listing share a clock tick.
function occurrenceId(base: string, when: number, observed: number, nonce: string) {
  return key("lite-occurrence-v1", base, when, observed, nonce);
}

export function validLiteOriginalId(b: Binding, row: Record<string, unknown>) {
  const base = liteOriginalId(b, String(row.external_object), String(row.version_stamp));
  if (row.original_id === base) return true;
  const occurrenceNonce =
    "occurrenceNonce" in row ? row.occurrenceNonce : JSON.parse(String(row.metadata_json)).occurrenceNonce;
  return (
    typeof occurrenceNonce === "string" &&
    /^[a-f0-9]{32}$/.test(occurrenceNonce) &&
    row.original_id === occurrenceId(base, Number(row.occurred_at), Number(row.observed_at), occurrenceNonce)
  );
}

// A re-listed UID proves visibility, not a second arrival. Use the first observation
// for the mandate checkpoint while retaining the current citation for verification.
export function originalEvent(db: DatabaseSync, id: string) {
  const first = db
    .prepare(`SELECT prior.original_id,prior.observed_at FROM originals o
    JOIN originals prior ON prior.source_id=o.source_id AND prior.external_object=o.external_object
      AND prior.version_stamp=o.version_stamp AND prior.occurred_at=o.occurred_at
    WHERE o.original_id=? AND o.active=1 AND o.external_object<>''
    ORDER BY prior.observed_at, prior.rowid LIMIT 1`)
    .get(id);
  check(first, "事件原件已失效");
  return { id: String(first.original_id), observedAt: Number(first.observed_at) };
}

// Old stores did not distinguish loss of visibility from withdrawal. Mark
// these rows as uncertain; only a fresh, authorized read may supersede them.
// This also runs after restore, independently of which schema columns exist.
export function normalizeRetirements(db: DatabaseSync, now = Date.now()) {
  const rows = db
    .prepare(`UPDATE originals SET metadata_json=json_set(metadata_json,
    '$.retiredAt',coalesce(json_extract(metadata_json,'$.retiredAt'),observed_at),
    '$.retiredReason','unverified','$.legacyRetirement',1)
    WHERE active=0 AND external_object<>'' AND json_extract(metadata_json,'$.retiredReason') IS NULL
    AND source_id NOT IN (SELECT source_id FROM sources_cursor WHERE category='agent_decision')
    RETURNING original_id`)
    .all();
  const originals = rows.map((row) => String(row.original_id));
  if (!originals.length) return;
  const facts = db
    .prepare(`UPDATE narrative_facts SET recorded_until=max(created_at,?),review_at=NULL
    WHERE recorded_until IS NULL AND EXISTS(SELECT 1 FROM json_each(citations_json)
      WHERE json_extract(value,'$.originalId') IN (SELECT value FROM json_each(?))) RETURNING fact_id`)
    .all(now, JSON.stringify(originals))
    .map((row) => String(row.fact_id));
  return { facts, originals, now };
}

type Resolution = { id: string; insert?: LiteOriginal; gap?: string; cleared?: boolean };

export function resolveVersion(
  db: DatabaseSync,
  input: LiteOriginal,
  evidence: VersionEvidence,
  connector: boolean
): Resolution {
  const { source_id: source, external_object: object, version_stamp: version, occurred_at: when } = input;
  const base = input.original_id ?? hash(source, object, version);
  const first = db
    .prepare(
      "SELECT source_id,external_object,version_stamp,raw_text,json_extract(metadata_json,'$.compacted') compacted FROM originals WHERE original_id=?"
    )
    .get(base);
  if (first) {
    check(first.source_id === source, "原件编号冲突");
    if (first.external_object === "") return { id: base, cleared: true };
    check(first.external_object === object && first.version_stamp === version, "原件编号冲突");
  }
  if (input.active === 0) return first ? { id: base } : { id: base, insert: input };
  const head = db
    .prepare(
      `SELECT original_id,active,occurred_at,observed_at,version_stamp,
      json_extract(metadata_json,'$.legacyRetirement') legacy, json_extract(metadata_json,'$.retiredReason') reason, json_extract(metadata_json,'$.retiredAt') retired
      FROM originals WHERE source_id=? AND external_object=? ORDER BY active DESC,occurred_at DESC,rowid DESC LIMIT 1`
    )
    .get(source, object);
  if (!head) return { id: base, insert: input };
  const same = head.version_stamp === version;
  const blocked = { id: base, gap: versionGap };
  if (
    first &&
    (first.compacted ? !input.raw_text.startsWith(String(first.raw_text)) : first.raw_text !== input.raw_text)
  )
    return blocked;
  if (
    db
      .prepare(
        "SELECT 1 FROM originals WHERE source_id=? AND external_object=? AND version_stamp=? AND json_extract(metadata_json,'$.retiredReason')='withdrawn' LIMIT 1"
      )
      .get(source, object, version)
  )
    return blocked;

  const current = evidence === "current";
  if (!head.active && head.legacy && !current) return blocked;
  if (current && Math.max(Number(head.observed_at), Number(head.retired ?? 0)) > input.observed_at)
    return blocked;
  const older = when < Number(head.occurred_at);
  const tied = when === head.occurred_at;
  if (current && connector && older) return blocked;
  if (same && head.active && (current || tied)) return { id: String(head.original_id) };
  const replay =
    !current &&
    first &&
    db
      .prepare(
        "SELECT original_id FROM originals WHERE source_id=? AND external_object=? AND version_stamp=? AND occurred_at=? ORDER BY rowid DESC LIMIT 1"
      )
      .get(source, object, version, when);
  // A transport retry or late push cannot establish that a missing or superseded
  // version is current again. Only a fresh item read can resolve a tie.
  if (replay) return { id: String(replay.original_id), gap: tied ? versionGap : undefined };
  if (!head.active && !["unavailable", "unverified", "superseded", "withdrawn"].includes(String(head.reason)))
    return blocked;
  if (!head.active && head.reason === "withdrawn" && (older || tied)) return blocked;
  const ambiguous = tied && !current && (evidence === "signal" || connector);
  const late = older && !current;
  let row = input;
  if (ambiguous || late) {
    row = {
      ...input,
      active: 0,
      metadata_json: JSON.stringify({
        ...JSON.parse(input.metadata_json ?? "{}"),
        retiredAt: input.observed_at,
        retiredReason: ambiguous ? "unverified" : "superseded",
      }),
    };
  }
  const gap = ambiguous ? versionGap : undefined;
  if (!first) return { id: base, insert: row, gap };
  const occurrenceNonce = key(randomUUID());
  return {
    id: occurrenceId(base, when, row.observed_at, occurrenceNonce),
    insert: {
      ...row,
      metadata_json: JSON.stringify({ ...JSON.parse(row.metadata_json ?? "{}"), occurrenceNonce }),
    },
    gap,
  };
}
