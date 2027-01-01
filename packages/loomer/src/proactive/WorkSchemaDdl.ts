import type { LocaleCode } from "../ldce/LocalePolicies.js";
import type { CitationRef, Namespace } from "../storage/MemoryPrimitives.js";
import type { SyncSqliteDriver } from "../storage/SyncSqliteDriver.js";

export const PROACTIVE_TABLES = [
  "work_items",
  "work_cards",
  "work_turns",
  "conversations",
  "conversation_turns",
] as const;

export type ProactiveTableName = (typeof PROACTIVE_TABLES)[number];

export const PROACTIVE_FTS_TABLES = ["work_fts", "cards_fts", "turns_fts", "conversation_turns_fts"] as const;

export type ProactiveFtsTableName = (typeof PROACTIVE_FTS_TABLES)[number];

export type WorkItemKind = "owner_todo" | "awaiting_other" | "standing_watch";
export type WorkProgressState = "open" | "acknowledged" | "in_progress" | "done" | "cancelled";
export type WorkCardState = "prepared" | "open" | "handled" | "superseded" | "dismissed";
export type WorkTurnRole = "assistant_proactive" | "user" | "assistant_reply";
export type ConversationTurnRole = "user" | "assistant" | "system";

export interface SettlingWindow {
  source: string;
  thread?: string;
  until: number;
}

export interface WatchDescriptor {
  source: string;
  object?: string;
  thread?: string;
  until: number;
}

export interface WorkSteps {
  paths?: string[];
  sensitive?: string;
  notifyAt?: number;
  alarmAt?: number;
  prepareAt?: number;
  checkAt?: number;
  condition?: string;
  urgent?: boolean;
  quietOverride?: boolean;
  invalidated?: boolean;
  userSchedule?: boolean;
  endAt?: number;
  interim?: boolean;
  ownerTitle?: boolean;
  ownerDue?: boolean;
  ownerNote?: boolean;
  watch?: WatchDescriptor;
  settling?: SettlingWindow;
  facets?: string[];
  reason?: string;
  requested?: string;
  retry?: number;
  deferred?: number;
  preference?: string;
  pin?: boolean;
  waitingOnWorkId?: string;
  waitingCondition?: string;
  waitingRef?: CitationRef;
}

export interface WorkItemRow {
  work_id: string;
  domain: Namespace;
  item_kind: WorkItemKind;
  origin: "manual" | "inferred";
  revision: number;
  progress_state: WorkProgressState;
  muted: number;
  title: string;
  topic_key: string;
  counterparty_id: string;
  counterparty_name: string;
  thread_key: string;
  target_file_path: string;
  watch_keywords: string;
  due_at: number | null;
  due_text: string;
  time_zone: string | null;
  next_check_at: number | null;
  next_steps_json: string;
  progress_note: string;
  last_notified_at: number | null;
  notify_count: number;
  citations_json: string;
  evidence_orig_id: string | null;
  created_at: number;
  updated_at: number;
}

export interface WorkCardRow {
  card_id: string;
  turn_id: string | null;
  work_id: string | null;
  work_revision: number | null;
  domain: Namespace;
  dedupe_key: string;
  title: string;
  status_badge: string;
  due_label: string;
  prepared_summary: string;
  facets_json: string;
  initial_snap_json: string;
  citations_json: string;
  card_state: WorkCardState;
  created_at: number;
  updated_at: number;
}

export interface WorkTurnRow {
  turn_id: string;
  domain: Namespace;
  role: WorkTurnRole;
  content_md: string;
  focused_card_id: string | null;
  citations_json: string;
  unread: number;
  notified_at: number | null;
  created_at: number;
  execution_json: string | null;
}

export interface ConversationRow {
  conversation_id: string;
  domain: Namespace;
  title: string;
  principal_id: string;
  metadata_json: string;
  created_at: number;
  updated_at: number;
}

export interface ConversationTurnRow {
  turn_id: string;
  conversation_id: string;
  domain: Namespace;
  role: ConversationTurnRole;
  content_md: string;
  citations_json: string;
  tainted: number;
  created_at: number;
}

export interface WorkCardProjectionResult {
  cardId: string;
  dedupeKey: string;
  created: boolean;
  cardState: WorkCardState;
}

export interface ObserveOnlyEvent {
  readonly kind: "ObserveOnly";
  readonly namespace: Namespace;
  readonly workId?: string;
  readonly title: string;
  readonly reason: string;
  readonly details?: Record<string, unknown>;
  readonly citations: readonly CitationRef[];
  readonly decidedAt: number;
}

export interface DeferSettlingEvent {
  readonly kind: "DeferSettling";
  readonly namespace: Namespace;
  readonly workId: string;
  readonly title: string;
  readonly source: string;
  readonly thread?: string;
  readonly until: number;
  readonly reason: string;
  readonly citations: readonly CitationRef[];
  readonly decidedAt: number;
}

export interface ActionProposedEvent {
  readonly kind: "ActionProposed";
  readonly namespace: Namespace;
  readonly workId: string;
  readonly revision: number;
  readonly title: string;
  readonly summary: string;
  readonly itemKind: WorkItemKind;
  readonly urgency: "normal" | "urgent";
  readonly delivery: "immediate" | "next_digest" | "later";
  readonly notifyAt: number;
  readonly quietOverride: boolean;
  readonly dampenedByDismissStrikes: boolean;
  readonly netVoi: number;
  readonly reason?: string;
  readonly facets?: Record<string, unknown>;
  readonly citations: readonly CitationRef[];
  readonly cardProjection?: WorkCardProjectionResult | null;
  readonly decidedAt: number;
}

export type ProactiveDecisionEvent = ObserveOnlyEvent | DeferSettlingEvent | ActionProposedEvent;

export interface WorkCardProjectionPlugin {
  readonly id: string;
  readonly enabled: boolean;
  projectEvent(
    driver: SyncSqliteDriver,
    event: ProactiveDecisionEvent,
    now?: number
  ): WorkCardProjectionResult | null;
  supersedeWorkCards(
    driver: SyncSqliteDriver,
    workId: string,
    now?: number,
    state?: "superseded" | "handled" | "dismissed"
  ): number;
  getOpenCards(
    driver: SyncSqliteDriver,
    namespace: Namespace,
    options?: { external?: boolean }
  ): WorkCardRow[];
}

export interface WorkCardProjectionOptions {
  /** Enable writing card projections into `work_cards`. Defaults to `false` for headless/non-UI agents. */
  enabled?: boolean;
  /** Default badge label applied when projecting a new card. */
  defaultBadge?: string;
  /** Locale for default badge labels (`"en"` default or `"zh-CN"`). */
  locale?: LocaleCode;
}

export interface WorkSchemaExtensionOptions {
  /** Extension ID override (defaults to `"loomer.proactive.work"`). */
  id?: string;
}

/**
 * Exact +5 proactive tables (`work_items`, `work_cards`, `work_turns`, `conversations`,
 * `conversation_turns`) + 4 FTS5 virtual tables (`work_fts`, `cards_fts`, `turns_fts`,
 * `conversation_turns_fts`).
 */
export const PROACTIVE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS work_items (
  work_id           TEXT PRIMARY KEY NOT NULL,
  domain            TEXT NOT NULL DEFAULT 'work' CHECK (length(trim(domain)) > 0),
  item_kind         TEXT NOT NULL CHECK (item_kind IN ('owner_todo', 'awaiting_other', 'standing_watch')),
  origin            TEXT NOT NULL DEFAULT 'inferred' CHECK (origin IN ('manual', 'inferred')),
  revision          INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  progress_state    TEXT NOT NULL DEFAULT 'open'
                    CHECK (progress_state IN ('open', 'acknowledged', 'in_progress', 'done', 'cancelled')),
  muted             INTEGER NOT NULL DEFAULT 0 CHECK (muted IN (0, 1)),
  title             TEXT NOT NULL,
  topic_key         TEXT NOT NULL DEFAULT '',
  counterparty_id   TEXT NOT NULL DEFAULT '',
  counterparty_name TEXT NOT NULL DEFAULT '',
  thread_key        TEXT NOT NULL DEFAULT '',
  target_file_path  TEXT NOT NULL DEFAULT '',
  watch_keywords    TEXT NOT NULL DEFAULT '[]',
  due_at            INTEGER,
  due_text          TEXT NOT NULL DEFAULT '',
  time_zone         TEXT,
  next_check_at     INTEGER,
  next_steps_json   TEXT NOT NULL DEFAULT '{}',
  progress_note     TEXT NOT NULL DEFAULT '',
  last_notified_at  INTEGER,
  notify_count      INTEGER NOT NULL DEFAULT 0,
  citations_json    TEXT NOT NULL DEFAULT '[]',
  evidence_orig_id  TEXT,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_work_active ON work_items(domain, progress_state, item_kind, due_at);
CREATE INDEX IF NOT EXISTS idx_work_wake ON work_items(next_check_at)
  WHERE next_check_at IS NOT NULL AND progress_state IN ('open', 'acknowledged', 'in_progress');
CREATE INDEX IF NOT EXISTS idx_work_lookup ON work_items(thread_key, counterparty_id, progress_state);

CREATE TABLE IF NOT EXISTS work_turns (
  turn_id           TEXT PRIMARY KEY NOT NULL,
  domain            TEXT NOT NULL DEFAULT 'work' CHECK (length(trim(domain)) > 0),
  role              TEXT NOT NULL CHECK (role IN ('assistant_proactive', 'user', 'assistant_reply')),
  content_md        TEXT NOT NULL,
  focused_card_id   TEXT,
  citations_json    TEXT NOT NULL DEFAULT '[]',
  unread            INTEGER NOT NULL DEFAULT 0,
  notified_at       INTEGER,
  created_at        INTEGER NOT NULL,
  execution_json    TEXT
);

CREATE INDEX IF NOT EXISTS idx_work_turns_time ON work_turns(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_work_turns_domain_time ON work_turns(domain, created_at DESC, turn_id DESC);

CREATE TABLE IF NOT EXISTS work_cards (
  card_id           TEXT PRIMARY KEY NOT NULL,
  turn_id           TEXT REFERENCES work_turns(turn_id) ON DELETE SET NULL,
  work_id           TEXT REFERENCES work_items(work_id) ON DELETE RESTRICT,
  work_revision     INTEGER,
  domain            TEXT NOT NULL CHECK (length(trim(domain)) > 0),
  dedupe_key        TEXT NOT NULL UNIQUE,
  title             TEXT NOT NULL,
  status_badge      TEXT NOT NULL DEFAULT 'Pending',
  due_label         TEXT NOT NULL DEFAULT '',
  prepared_summary  TEXT NOT NULL,
  facets_json       TEXT NOT NULL DEFAULT '{}',
  initial_snap_json TEXT NOT NULL DEFAULT '{}',
  citations_json    TEXT NOT NULL DEFAULT '[]',
  card_state        TEXT NOT NULL DEFAULT 'prepared'
                    CHECK (card_state IN ('prepared', 'open', 'handled', 'superseded', 'dismissed')),
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  CHECK ((work_id IS NULL AND work_revision IS NULL) OR (work_id IS NOT NULL AND work_revision IS NOT NULL AND work_revision > 0))
);

CREATE INDEX IF NOT EXISTS idx_cards_work ON work_cards(work_id);
CREATE INDEX IF NOT EXISTS idx_cards_turn ON work_cards(turn_id);
CREATE INDEX IF NOT EXISTS idx_cards_open ON work_cards(card_state, updated_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_cards_one_current ON work_cards(work_id)
  WHERE work_id IS NOT NULL AND card_state IN ('prepared', 'open');

CREATE TABLE IF NOT EXISTS conversations (
  conversation_id   TEXT PRIMARY KEY NOT NULL,
  domain            TEXT NOT NULL DEFAULT 'work' CHECK (length(trim(domain)) > 0),
  title             TEXT NOT NULL DEFAULT '',
  principal_id      TEXT NOT NULL DEFAULT '',
  metadata_json     TEXT NOT NULL DEFAULT '{}',
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_conversations_domain_time ON conversations(domain, updated_at DESC);

CREATE TABLE IF NOT EXISTS conversation_turns (
  turn_id           TEXT PRIMARY KEY NOT NULL,
  conversation_id   TEXT NOT NULL REFERENCES conversations(conversation_id) ON DELETE CASCADE,
  domain            TEXT NOT NULL DEFAULT 'work' CHECK (length(trim(domain)) > 0),
  role              TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
  content_md        TEXT NOT NULL,
  citations_json    TEXT NOT NULL DEFAULT '[]',
  tainted           INTEGER NOT NULL DEFAULT 0 CHECK (tainted IN (0, 1)),
  created_at        INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_conversation_turns_conv ON conversation_turns(conversation_id, created_at ASC, turn_id ASC);
CREATE INDEX IF NOT EXISTS idx_conversation_turns_domain ON conversation_turns(domain, created_at DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS work_fts USING fts5(
  title,
  topic_key,
  progress_note,
  content='work_items',
  content_rowid='rowid',
  tokenize='trigram'
);

CREATE TRIGGER IF NOT EXISTS work_items_ai AFTER INSERT ON work_items BEGIN
  INSERT INTO work_fts(rowid, title, topic_key, progress_note)
  VALUES (new.rowid, new.title, new.topic_key, new.progress_note);
END;
CREATE TRIGGER IF NOT EXISTS work_items_ad AFTER DELETE ON work_items BEGIN
  INSERT INTO work_fts(work_fts, rowid, title, topic_key, progress_note)
  VALUES ('delete', old.rowid, old.title, old.topic_key, old.progress_note);
END;
CREATE TRIGGER IF NOT EXISTS work_items_au AFTER UPDATE OF title, topic_key, progress_note ON work_items BEGIN
  INSERT INTO work_fts(work_fts, rowid, title, topic_key, progress_note)
  VALUES ('delete', old.rowid, old.title, old.topic_key, old.progress_note);
  INSERT INTO work_fts(rowid, title, topic_key, progress_note)
  VALUES (new.rowid, new.title, new.topic_key, new.progress_note);
END;

CREATE VIRTUAL TABLE IF NOT EXISTS cards_fts USING fts5(
  title,
  prepared_summary,
  status_badge,
  content='work_cards',
  content_rowid='rowid',
  tokenize='trigram'
);

CREATE TRIGGER IF NOT EXISTS work_cards_ai AFTER INSERT ON work_cards BEGIN
  INSERT INTO cards_fts(rowid, title, prepared_summary, status_badge)
  VALUES (new.rowid, new.title, new.prepared_summary, new.status_badge);
END;
CREATE TRIGGER IF NOT EXISTS work_cards_ad AFTER DELETE ON work_cards BEGIN
  INSERT INTO cards_fts(cards_fts, rowid, title, prepared_summary, status_badge)
  VALUES ('delete', old.rowid, old.title, old.prepared_summary, old.status_badge);
END;
CREATE TRIGGER IF NOT EXISTS work_cards_au AFTER UPDATE OF title, prepared_summary, status_badge ON work_cards BEGIN
  INSERT INTO cards_fts(cards_fts, rowid, title, prepared_summary, status_badge)
  VALUES ('delete', old.rowid, old.title, old.prepared_summary, old.status_badge);
  INSERT INTO cards_fts(rowid, title, prepared_summary, status_badge)
  VALUES (new.rowid, new.title, new.prepared_summary, new.status_badge);
END;

CREATE VIRTUAL TABLE IF NOT EXISTS turns_fts USING fts5(
  content_md,
  content='work_turns',
  content_rowid='rowid',
  tokenize='trigram'
);

CREATE TRIGGER IF NOT EXISTS work_turns_ai AFTER INSERT ON work_turns BEGIN
  INSERT INTO turns_fts(rowid, content_md) VALUES (new.rowid, new.content_md);
END;
CREATE TRIGGER IF NOT EXISTS work_turns_ad AFTER DELETE ON work_turns BEGIN
  INSERT INTO turns_fts(turns_fts, rowid, content_md) VALUES ('delete', old.rowid, old.content_md);
END;
CREATE TRIGGER IF NOT EXISTS work_turns_au AFTER UPDATE OF content_md ON work_turns BEGIN
  INSERT INTO turns_fts(turns_fts, rowid, content_md) VALUES ('delete', old.rowid, old.content_md);
  INSERT INTO turns_fts(rowid, content_md) VALUES (new.rowid, new.content_md);
END;

CREATE VIRTUAL TABLE IF NOT EXISTS conversation_turns_fts USING fts5(
  content_md,
  content='conversation_turns',
  content_rowid='rowid',
  tokenize='trigram'
);

CREATE TRIGGER IF NOT EXISTS conversation_turns_ai AFTER INSERT ON conversation_turns BEGIN
  INSERT INTO conversation_turns_fts(rowid, content_md) VALUES (new.rowid, new.content_md);
END;
CREATE TRIGGER IF NOT EXISTS conversation_turns_ad AFTER DELETE ON conversation_turns BEGIN
  INSERT INTO conversation_turns_fts(conversation_turns_fts, rowid, content_md)
  VALUES ('delete', old.rowid, old.content_md);
END;
CREATE TRIGGER IF NOT EXISTS conversation_turns_au AFTER UPDATE OF content_md ON conversation_turns BEGIN
  INSERT INTO conversation_turns_fts(conversation_turns_fts, rowid, content_md)
  VALUES ('delete', old.rowid, old.content_md);
  INSERT INTO conversation_turns_fts(rowid, content_md) VALUES (new.rowid, new.content_md);
END;
`;

export function initProactiveSchema(driver: SyncSqliteDriver): void {
  driver.exec(PROACTIVE_SCHEMA_SQL);
  for (const fts of PROACTIVE_FTS_TABLES) {
    driver.exec(`INSERT INTO ${fts}(${fts}, rank) VALUES('secure-delete', 1);`);
  }
}

export function parseWorkSteps(raw: string | WorkSteps | null | undefined): WorkSteps {
  if (!raw) return {};
  if (typeof raw !== "string") return { ...raw };
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as WorkSteps) : {};
  } catch {
    return {};
  }
}

export function computeNextCheckAt(steps: WorkSteps): number | null {
  const times = [steps.notifyAt, steps.prepareAt, steps.checkAt].filter(
    (n): n is number => typeof n === "number" && Number.isFinite(n)
  );
  if (times.length === 0) return null;
  times.sort((a, b) => a - b);
  return times[0]!;
}
