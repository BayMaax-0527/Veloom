import { randomUUID } from "node:crypto";
import { DEFAULT_LOCALE, type LocaleCode } from "../ldce/LocalePolicies.js";
import { check, hash, key } from "../ldce/Primitives.js";
import type { ChannelKind, IngestStatus, Namespace, OriginClass } from "../storage/MemoryPrimitives.js";
import type { SyncSqliteDriver } from "../storage/SyncSqliteDriver.js";

export type VersionEvidence = "direct" | "signal" | "current";

export interface SourceBindingLike {
  source: string;
  category: string;
  account: string;
  domain: Namespace;
  fingerprint: string;
}

export interface MemoryOriginalInput {
  original_id?: string;
  source_id: string;
  domain?: Namespace;
  external_object: string;
  version_stamp: string;
  origin_class: OriginClass;
  channel_kind?: ChannelKind;
  actor_id?: string;
  actor_name?: string;
  recipient_scope?: string;
  thread_key?: string;
  title?: string;
  locator: string;
  raw_text: string;
  metadata_json?: string;
  est_tokens?: number;
  fast_wake?: number;
  ingest_status?: IngestStatus;
  occurred_at: number;
  observed_at: number;
  active?: number;
}

export interface VersionResolution {
  id: string;
  insert?: MemoryOriginalInput;
  gap?: string;
  cleared?: boolean;
}

export interface RetiredNormalizationResult {
  facts: string[];
  originals: string[];
  now: number;
}

const VERSION_GAP_MESSAGES: Record<LocaleCode, string> = {
  en: "Original version order or visibility could not be verified; refresh current version before trusting",
  "zh-CN": "原件版本顺序或状态无法确认，待重新读取当前版本",
};

const CONFLICT_MESSAGES: Record<LocaleCode, string> = {
  en: "Original identifier conflict",
  "zh-CN": "原件编号冲突",
};

const EXPIRED_EVENT_MESSAGES: Record<LocaleCode, string> = {
  en: "Event original is no longer active",
  "zh-CN": "事件原件已失效",
};

export function captureFingerprint(account: string, domain: Namespace, mode?: string): string {
  return mode ? hash(account, domain, "attachments", mode) : hash(account, domain);
}

/**
 * Derive a deterministic original ID scoped to a binding's source, fingerprint, object, and version.
 * Attachment consent stays orthogonal to typed capture notes.
 */
export function deriveOriginalId(binding: SourceBindingLike, object: string, version: string): string {
  const fingerprint =
    binding.category === "capture" && !object.startsWith("asset:")
      ? captureFingerprint(binding.account, binding.domain)
      : binding.fingerprint;
  return key(binding.source, fingerprint, object, version);
}

function occurrenceId(base: string, when: number, observed: number, nonce: string): string {
  return key("lite-occurrence-v1", base, when, observed, nonce);
}

export function validOriginalId(binding: SourceBindingLike, row: Record<string, unknown>): boolean {
  const base = deriveOriginalId(binding, String(row.external_object), String(row.version_stamp));
  if (row.original_id === base) return true;
  const occurrenceNonce =
    "occurrenceNonce" in row
      ? row.occurrenceNonce
      : (JSON.parse(String(row.metadata_json ?? "{}")) as { occurrenceNonce?: unknown }).occurrenceNonce;
  return (
    typeof occurrenceNonce === "string" &&
    /^[a-f0-9]{32}$/.test(occurrenceNonce) &&
    row.original_id === occurrenceId(base, Number(row.occurred_at), Number(row.observed_at), occurrenceNonce)
  );
}

/**
 * Return the earliest recorded observation of an active original occurrence so re-listed items
 * prove visibility rather than synthesizing a duplicate arrival event.
 */
export function originalEvent(
  driver: SyncSqliteDriver,
  id: string,
  locale: LocaleCode = DEFAULT_LOCALE
): { id: string; observedAt: number } {
  const first = driver
    .prepare(
      `SELECT prior.original_id, prior.observed_at FROM originals o
       JOIN originals prior ON prior.source_id=o.source_id AND prior.external_object=o.external_object
         AND prior.version_stamp=o.version_stamp AND prior.occurred_at=o.occurred_at
       WHERE o.original_id=? AND o.active=1 AND o.external_object<>''
       ORDER BY prior.observed_at, prior.rowid LIMIT 1`
    )
    .get<{ original_id: string; observed_at: number }>(id);
  check(first, EXPIRED_EVENT_MESSAGES[locale]);
  return { id: String(first.original_id), observedAt: Number(first.observed_at) };
}

/**
 * Mark legacy unattributed retirements (`active = 0` without `retiredReason`) as `"unverified"`
 * and close active facts citing those originals. Safe to run after restore on any schema version.
 */
export function normalizeRetirements(
  driver: SyncSqliteDriver,
  now = Date.now()
): RetiredNormalizationResult | undefined {
  const rows = driver
    .prepare(
      `UPDATE originals SET metadata_json=json_set(metadata_json,
       '$.retiredAt',coalesce(json_extract(metadata_json,'$.retiredAt'),observed_at),
       '$.retiredReason','unverified','$.legacyRetirement',1)
       WHERE active=0 AND external_object<>'' AND json_extract(metadata_json,'$.retiredReason') IS NULL
       AND source_id NOT IN (SELECT source_id FROM sources_cursor WHERE category='agent_decision')
       RETURNING original_id`
    )
    .all<{ original_id: string }>();
  const originals = rows.map((row) => String(row.original_id));
  if (!originals.length) return undefined;
  const facts = driver
    .prepare(
      `UPDATE narrative_facts SET recorded_until=max(created_at,?),review_at=NULL
       WHERE recorded_until IS NULL AND EXISTS(SELECT 1 FROM json_each(citations_json)
         WHERE json_extract(value,'$.originalId') IN (SELECT value FROM json_each(?)))
       RETURNING fact_id`
    )
    .all<{ fact_id: string }>(now, JSON.stringify(originals))
    .map((row) => String(row.fact_id));
  return { facts, originals, now };
}

export function resolveVersion(
  driver: SyncSqliteDriver,
  input: MemoryOriginalInput,
  evidence: VersionEvidence,
  connector: boolean,
  locale: LocaleCode = DEFAULT_LOCALE
): VersionResolution {
  const versionGap = VERSION_GAP_MESSAGES[locale];
  const conflictMsg = CONFLICT_MESSAGES[locale];
  const { source_id: source, external_object: object, version_stamp: version, occurred_at: when } = input;
  const base = input.original_id ?? hash(source, object, version);

  const first = driver
    .prepare(
      "SELECT source_id,external_object,version_stamp,raw_text,json_extract(metadata_json,'$.compacted') compacted FROM originals WHERE original_id=?"
    )
    .get<{
      source_id: string;
      external_object: string;
      version_stamp: string;
      raw_text: string;
      compacted: number | null;
    }>(base);

  if (first) {
    check(first.source_id === source, conflictMsg);
    if (first.external_object === "") return { id: base, cleared: true };
    check(first.external_object === object && first.version_stamp === version, conflictMsg);
  }
  if (input.active === 0) return first ? { id: base } : { id: base, insert: input };

  const head = driver
    .prepare(
      `SELECT original_id,active,occurred_at,observed_at,version_stamp,
       json_extract(metadata_json,'$.legacyRetirement') legacy,
       json_extract(metadata_json,'$.retiredReason') reason,
       json_extract(metadata_json,'$.retiredAt') retired
       FROM originals WHERE source_id=? AND external_object=?
       ORDER BY active DESC,occurred_at DESC,rowid DESC LIMIT 1`
    )
    .get<{
      original_id: string;
      active: number;
      occurred_at: number;
      observed_at: number;
      version_stamp: string;
      legacy: number | null;
      reason: string | null;
      retired: number | null;
    }>(source, object);

  if (!head) return { id: base, insert: input };
  const same = head.version_stamp === version;
  const blocked: VersionResolution = { id: base, gap: versionGap };

  if (
    first &&
    (first.compacted ? !input.raw_text.startsWith(String(first.raw_text)) : first.raw_text !== input.raw_text)
  ) {
    return blocked;
  }

  if (
    driver
      .prepare(
        "SELECT 1 FROM originals WHERE source_id=? AND external_object=? AND version_stamp=? AND json_extract(metadata_json,'$.retiredReason')='withdrawn' LIMIT 1"
      )
      .get(source, object, version)
  ) {
    return blocked;
  }

  const current = evidence === "current";
  if (!head.active && head.legacy && !current) return blocked;
  if (current && Math.max(Number(head.observed_at), Number(head.retired ?? 0)) > input.observed_at) {
    return blocked;
  }

  const older = when < Number(head.occurred_at);
  const tied = when === head.occurred_at;
  if (current && connector && older) return blocked;
  if (same && head.active && (current || tied)) return { id: String(head.original_id) };

  const replay =
    !current &&
    first &&
    driver
      .prepare(
        "SELECT original_id FROM originals WHERE source_id=? AND external_object=? AND version_stamp=? AND occurred_at=? ORDER BY rowid DESC LIMIT 1"
      )
      .get<{ original_id: string }>(source, object, version, when);

  if (replay) return { id: String(replay.original_id), gap: tied ? versionGap : undefined };
  if (
    !head.active &&
    !["unavailable", "unverified", "superseded", "withdrawn"].includes(String(head.reason))
  ) {
    return blocked;
  }
  if (!head.active && head.reason === "withdrawn" && (older || tied)) return blocked;

  const ambiguous = tied && !current && (evidence === "signal" || connector);
  const late = older && !current;
  let row = input;
  if (ambiguous || late) {
    row = {
      ...input,
      active: 0,
      metadata_json: JSON.stringify({
        ...(JSON.parse(input.metadata_json ?? "{}") as Record<string, unknown>),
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
      metadata_json: JSON.stringify({
        ...(JSON.parse(row.metadata_json ?? "{}") as Record<string, unknown>),
        occurrenceNonce,
      }),
    },
    gap,
  };
}
