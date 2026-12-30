import type { SyncSqliteDriver } from "./SyncSqliteDriver.js";

/**
 * Authoritative decision-maker / principal for a memory namespace:
 * - Personal agent: the human owner
 * - Engineering repository agent: architecture ADR / tech lead authority
 * - Ops triage agent: runbook owner / incident commander
 * - Customer memory agent: tenant SOP / account owner
 */
export interface Principal {
  id: string;
  displayName?: string;
  role?: string;
  aliases?: readonly string[];
}

/**
 * Arbitrary non-empty partition identifier (for example `"work"`, `"personal"`,
 * `"tenant:acme"`, `"repo:veloom"`, `"service:checkout"`).
 * Stored in the SQLite `domain` column for 100% backward compatibility with existing stores.
 */
export type Namespace = string;

export type DefaultNamespace = "work" | "personal";

export const DEFAULT_NAMESPACE: DefaultNamespace = "work";

export type AccessTier = "full" | "local_only";

export type CollectionState = "active" | "paused" | "removed" | "restored";

/**
 * Provenance classification of an ingested original:
 * - `"owner"`: semantic alias for the authoritative `Principal` of the namespace
 *   (stored as `"owner"` in SQLite for full compatibility with existing personal-agent stores).
 * - `"direct"`: direct counterparty or 1-on-1 message addressed to the principal.
 * - `"group_or_cc"`: shared channel, group chat, mailing list, or CC traffic.
 * - `"system"`: automated notification, log, or system-generated record.
 */
export type OriginClass = "owner" | "direct" | "group_or_cc" | "system";

/** Semantic constant mapping the authoritative `Principal` to the SQL `origin_class` value `"owner"`. */
export const PRINCIPAL_ORIGIN_CLASS: OriginClass = "owner";

export type ChannelKind = "human" | "system_notice" | "bulk_marketing";

export type IngestStatus = "pending" | "processed" | "skipped_marketing" | "system_ignored";

export type FactKind = "constraint" | "decision" | "preference" | "event" | "hypothesis";

/**
 * Epistemic basis of a narrative fact:
 * - `"evidence"`: grounded directly in cited ingested originals.
 * - `"owner"`: semantic alias for an authoritative `Principal` override/rule.
 * - `"inferred"`: synthesized/inferred hypothesis subject to supersession by evidence or principal.
 */
export type BasisKind = "evidence" | "owner" | "inferred";

/** Semantic constant mapping authoritative `Principal` facts to SQL `basis_kind` value `"owner"`. */
export const PRINCIPAL_BASIS_KIND: BasisKind = "owner";

export interface SourceCursorRow {
  source_id: string;
  category: string;
  domain: Namespace;
  collection_state: CollectionState;
  access_tier: AccessTier;
  project_scope_id: string | null;
  cursor_token: string;
  plan_cache_json: string | null;
  last_synced_at: number;
  last_gap_note: string;
}

export interface OriginalRow {
  original_id: string;
  source_id: string;
  domain: Namespace;
  external_object: string;
  version_stamp: string;
  origin_class: OriginClass;
  channel_kind: ChannelKind;
  actor_id: string;
  actor_name: string;
  recipient_scope: string;
  thread_key: string;
  title: string;
  locator: string;
  raw_text: string;
  metadata_json: string;
  est_tokens: number;
  fast_wake: number;
  ingest_status: IngestStatus;
  occurred_at: number;
  observed_at: number;
  active: number;
}

export interface FactRow {
  fact_id: string;
  domain: Namespace;
  fact_kind: FactKind;
  basis_kind: BasisKind;
  confidence: number | null;
  topic_key: string;
  scope_target: string;
  supersession_key: string | null;
  narrative: string;
  tags_text: string;
  valid_from: number;
  invalid_at: number | null;
  superseded_by: string | null;
  correction_note: string;
  citations_json: string;
  created_at: number;
  recorded_until: number | null;
  review_at: number | null;
  review_json: string | null;
  preference_json: string | null;
}

export interface CitationRef {
  originalId?: string;
  factId?: string;
  sourceId?: string;
  quote?: string;
  start?: number;
  end?: number;
  use?: string;
}

export interface AccessScope {
  /** Partition namespace (maps to SQL `domain` column). */
  domain: Namespace;
  /** Optional semantic alias for `domain` in multi-tenant / multi-repo callers. */
  namespace?: Namespace;
  sourceIds?: readonly string[];
  projectId?: string;
  /** When true, enforces zero disclosure of `local_only` or unverified `restored` sources. */
  external?: boolean;
  /** Valid-time evaluation timestamp (bi-temporal valid time). */
  at?: number;
  /** Transaction-time evaluation timestamp (bi-temporal knowledge time). */
  knownAt?: number;
  /** Include historical / superseded records when true. */
  history?: boolean;
  limit?: number;
  checkedSources?: readonly string[];
  /** Enable 1-hop bounded association expansion when supported by the search layer. */
  includeRelated?: boolean;
}

/**
 * Validate and normalize a partition namespace, defaulting to `"work"` when omitted.
 */
export function normalizeNamespace(namespace?: string): Namespace {
  if (namespace === undefined) return DEFAULT_NAMESPACE;
  const trimmed = namespace.trim();
  if (!trimmed || trimmed.includes("\u0000")) {
    throw new Error("Namespace must be a non-empty string without NUL bytes");
  }
  return trimmed;
}

/**
 * Resolve the effective partition namespace from an `AccessScope`.
 */
export function resolveScopeNamespace(scope: Pick<AccessScope, "domain" | "namespace">): Namespace {
  return normalizeNamespace(scope.namespace ?? scope.domain);
}

export const MEMORY_CORE_SCHEMA_VERSION = 3;

export const MEMORY_CORE_TABLES = ["sources_cursor", "originals", "narrative_facts"] as const;

export const MEMORY_CORE_FTS_TABLES = ["originals_fts", "facts_fts"] as const;

/**
 * Pure 3-table bi-temporal evidence memory SQLite DDL (`sources_cursor`, `originals` + `originals_fts`,
 * `narrative_facts` + `facts_fts`).
 *
 * Supports arbitrary multi-tenant namespaces (`CHECK (length(trim(domain)) > 0)`) without locking
 * partitions to `"work" | "personal"`, and contains zero proactive/UI/card tables.
 */
export const MEMORY_CORE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS sources_cursor (
  source_id         TEXT PRIMARY KEY NOT NULL,
  category          TEXT NOT NULL,
  domain            TEXT NOT NULL DEFAULT 'work' CHECK (length(trim(domain)) > 0),
  collection_state  TEXT NOT NULL DEFAULT 'paused' CHECK (collection_state IN ('active', 'paused', 'removed', 'restored')),
  access_tier       TEXT NOT NULL DEFAULT 'local_only' CHECK (access_tier IN ('full', 'local_only')),
  project_scope_id  TEXT,
  cursor_token      TEXT NOT NULL DEFAULT '',
  plan_cache_json   TEXT,
  last_synced_at    INTEGER NOT NULL DEFAULT 0,
  last_gap_note     TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS originals (
  original_id       TEXT PRIMARY KEY NOT NULL,
  source_id         TEXT NOT NULL REFERENCES sources_cursor(source_id) ON DELETE RESTRICT,
  domain            TEXT NOT NULL DEFAULT 'work' CHECK (length(trim(domain)) > 0),
  external_object   TEXT NOT NULL,
  version_stamp     TEXT NOT NULL,
  origin_class      TEXT NOT NULL CHECK (origin_class IN ('owner', 'direct', 'group_or_cc', 'system')),
  channel_kind      TEXT NOT NULL DEFAULT 'human' CHECK (channel_kind IN ('human', 'system_notice', 'bulk_marketing')),
  actor_id          TEXT NOT NULL DEFAULT '',
  actor_name        TEXT NOT NULL DEFAULT '',
  recipient_scope   TEXT NOT NULL DEFAULT '',
  thread_key        TEXT NOT NULL DEFAULT '',
  title             TEXT NOT NULL DEFAULT '',
  locator           TEXT NOT NULL,
  raw_text          TEXT NOT NULL,
  metadata_json     TEXT NOT NULL DEFAULT '{}',
  est_tokens        INTEGER NOT NULL DEFAULT 0,
  fast_wake         INTEGER NOT NULL DEFAULT 0,
  ingest_status     TEXT NOT NULL DEFAULT 'pending' CHECK (ingest_status IN ('pending', 'processed', 'skipped_marketing', 'system_ignored')),
  occurred_at       INTEGER NOT NULL,
  observed_at       INTEGER NOT NULL,
  active            INTEGER NOT NULL DEFAULT 1
);

CREATE INDEX IF NOT EXISTS idx_originals_buffer ON originals(ingest_status, domain, fast_wake DESC, observed_at ASC)
  WHERE ingest_status = 'pending' AND active = 1;
CREATE INDEX IF NOT EXISTS idx_originals_source ON originals(source_id, external_object, active);
CREATE INDEX IF NOT EXISTS idx_originals_occurrence ON originals(source_id, external_object, version_stamp, occurred_at);
CREATE INDEX IF NOT EXISTS idx_originals_thread ON originals(thread_key, occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_originals_voice ON originals(origin_class, recipient_scope, occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_originals_domain_time ON originals(domain, active, occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_originals_research ON originals(json_extract(metadata_json,'$.publicInvestigation.at'))
  WHERE json_extract(metadata_json,'$.publicInvestigation.at') IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_originals_unread_versions ON originals(domain, observed_at)
  WHERE ingest_status = 'pending';
CREATE INDEX IF NOT EXISTS idx_originals_actor_lower ON originals(domain, lower(actor_id), occurred_at DESC)
  WHERE active = 1;

CREATE VIRTUAL TABLE IF NOT EXISTS originals_fts USING fts5(
  title,
  actor_name,
  raw_text,
  content='originals',
  content_rowid='rowid',
  tokenize='trigram'
);

CREATE TRIGGER IF NOT EXISTS originals_ai AFTER INSERT ON originals BEGIN
  INSERT INTO originals_fts(rowid, title, actor_name, raw_text)
  VALUES (new.rowid, new.title, new.actor_name, new.raw_text);
END;
CREATE TRIGGER IF NOT EXISTS originals_ad AFTER DELETE ON originals BEGIN
  INSERT INTO originals_fts(originals_fts, rowid, title, actor_name, raw_text)
  VALUES ('delete', old.rowid, old.title, old.actor_name, old.raw_text);
END;
CREATE TRIGGER IF NOT EXISTS originals_au AFTER UPDATE OF title, actor_name, raw_text ON originals BEGIN
  INSERT INTO originals_fts(originals_fts, rowid, title, actor_name, raw_text)
  VALUES ('delete', old.rowid, old.title, old.actor_name, old.raw_text);
  INSERT INTO originals_fts(rowid, title, actor_name, raw_text)
  VALUES (new.rowid, new.title, new.actor_name, new.raw_text);
END;

CREATE TABLE IF NOT EXISTS narrative_facts (
  fact_id           TEXT PRIMARY KEY NOT NULL,
  domain            TEXT NOT NULL DEFAULT 'work' CHECK (length(trim(domain)) > 0),
  fact_kind         TEXT NOT NULL CHECK (fact_kind IN ('constraint', 'decision', 'preference', 'event', 'hypothesis')),
  basis_kind        TEXT NOT NULL CHECK (basis_kind IN ('evidence', 'owner', 'inferred')),
  confidence        REAL CHECK (confidence IS NULL OR confidence BETWEEN 0 AND 1),
  topic_key         TEXT NOT NULL,
  scope_target      TEXT NOT NULL DEFAULT '*',
  supersession_key  TEXT,
  narrative         TEXT NOT NULL,
  tags_text         TEXT NOT NULL DEFAULT '',
  valid_from        INTEGER NOT NULL,
  invalid_at        INTEGER,
  superseded_by     TEXT REFERENCES narrative_facts(fact_id) ON DELETE SET NULL,
  correction_note   TEXT NOT NULL DEFAULT '',
  citations_json    TEXT NOT NULL DEFAULT '[]',
  created_at        INTEGER NOT NULL,
  recorded_until    INTEGER,
  review_at         INTEGER,
  review_json       TEXT,
  preference_json   TEXT,
  CHECK (invalid_at IS NULL OR valid_from < invalid_at),
  CHECK (recorded_until IS NULL OR created_at <= recorded_until)
);

CREATE INDEX IF NOT EXISTS idx_facts_active_kind ON narrative_facts(domain, invalid_at, fact_kind, topic_key);
CREATE INDEX IF NOT EXISTS idx_facts_supersession ON narrative_facts(domain, supersession_key, invalid_at);
CREATE INDEX IF NOT EXISTS idx_facts_history ON narrative_facts(domain, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_facts_scope ON narrative_facts(fact_kind, scope_target, invalid_at);
CREATE INDEX IF NOT EXISTS idx_facts_review ON narrative_facts(review_at)
  WHERE review_at IS NOT NULL AND recorded_until IS NULL;

CREATE VIRTUAL TABLE IF NOT EXISTS facts_fts USING fts5(
  topic_key,
  tags_text,
  narrative,
  content='narrative_facts',
  content_rowid='rowid',
  tokenize='trigram'
);

CREATE TRIGGER IF NOT EXISTS facts_ai AFTER INSERT ON narrative_facts BEGIN
  INSERT INTO facts_fts(rowid, topic_key, tags_text, narrative)
  VALUES (new.rowid, new.topic_key, new.tags_text, new.narrative);
END;
CREATE TRIGGER IF NOT EXISTS facts_ad AFTER DELETE ON narrative_facts BEGIN
  INSERT INTO facts_fts(facts_fts, rowid, topic_key, tags_text, narrative)
  VALUES ('delete', old.rowid, old.topic_key, old.tags_text, old.narrative);
END;
CREATE TRIGGER IF NOT EXISTS facts_au AFTER UPDATE OF topic_key, tags_text, narrative ON narrative_facts BEGIN
  INSERT INTO facts_fts(facts_fts, rowid, topic_key, tags_text, narrative)
  VALUES ('delete', old.rowid, old.topic_key, old.tags_text, old.narrative);
  INSERT INTO facts_fts(rowid, topic_key, tags_text, narrative)
  VALUES (new.rowid, new.topic_key, new.tags_text, new.narrative);
END;
`;

/**
 * Initialize the 3-table bi-temporal evidence memory schema and enable FTS5 secure-delete.
 */
export function initMemoryCoreSchema(driver: SyncSqliteDriver): void {
  driver.exec(MEMORY_CORE_SCHEMA_SQL);
  driver.exec(
    "INSERT INTO originals_fts(originals_fts, rank) VALUES('secure-delete', 1); INSERT INTO facts_fts(facts_fts, rank) VALUES('secure-delete', 1);"
  );
}
