// Mirrors docs/LoomProactiveArchitecture.md §2. Structural origin metadata stays out of the text index.
export const liteSchema = `
CREATE TABLE IF NOT EXISTS sources_cursor (
  source_id         TEXT PRIMARY KEY NOT NULL,
  category          TEXT NOT NULL,
  domain            TEXT NOT NULL DEFAULT 'work' CHECK (domain IN ('work', 'personal')),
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
  domain            TEXT NOT NULL DEFAULT 'work' CHECK (domain IN ('work', 'personal')),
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

CREATE INDEX IF NOT EXISTS idx_originals_research ON originals(json_extract(metadata_json,'$.publicInvestigation.at')) WHERE json_extract(metadata_json,'$.publicInvestigation.at') IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_originals_unread_versions ON originals(domain,observed_at) WHERE ingest_status='pending';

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
CREATE TRIGGER IF NOT EXISTS originals_au AFTER UPDATE OF title,actor_name,raw_text ON originals BEGIN
  INSERT INTO originals_fts(originals_fts, rowid, title, actor_name, raw_text)
  VALUES ('delete', old.rowid, old.title, old.actor_name, old.raw_text);
  INSERT INTO originals_fts(rowid, title, actor_name, raw_text)
  VALUES (new.rowid, new.title, new.actor_name, new.raw_text);
END;

CREATE TABLE IF NOT EXISTS narrative_facts (
  fact_id           TEXT PRIMARY KEY NOT NULL,
  domain            TEXT NOT NULL DEFAULT 'work' CHECK (domain IN ('work', 'personal')),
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
CREATE TRIGGER IF NOT EXISTS facts_au AFTER UPDATE OF topic_key,tags_text,narrative ON narrative_facts BEGIN
  INSERT INTO facts_fts(facts_fts, rowid, topic_key, tags_text, narrative)
  VALUES ('delete', old.rowid, old.topic_key, old.tags_text, old.narrative);
  INSERT INTO facts_fts(rowid, topic_key, tags_text, narrative)
  VALUES (new.rowid, new.topic_key, new.tags_text, new.narrative);
END;

CREATE TABLE IF NOT EXISTS work_items (
  work_id           TEXT PRIMARY KEY NOT NULL,
  domain            TEXT NOT NULL DEFAULT 'work' CHECK (domain IN ('work', 'personal')),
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

CREATE TABLE IF NOT EXISTS agent_turns (
  turn_id           TEXT PRIMARY KEY NOT NULL,
  domain            TEXT NOT NULL DEFAULT 'work' CHECK (domain IN ('work', 'personal')),
  role              TEXT NOT NULL CHECK (role IN ('assistant_proactive', 'user', 'assistant_reply')),
  content_md        TEXT NOT NULL,
  focused_card_id   TEXT,
  citations_json    TEXT NOT NULL DEFAULT '[]',
  unread            INTEGER NOT NULL DEFAULT 0,
  desktop_at        INTEGER,
  created_at        INTEGER NOT NULL,
  execution_json    TEXT
);

CREATE TABLE IF NOT EXISTS surface_states (
  owner_id TEXT NOT NULL REFERENCES agent_turns(turn_id) ON DELETE CASCADE,
  block_id TEXT NOT NULL, slot INTEGER NOT NULL, digest TEXT NOT NULL,
  revision INTEGER NOT NULL, changes TEXT NOT NULL,
  PRIMARY KEY(owner_id,block_id,slot)
);

CREATE INDEX IF NOT EXISTS idx_agent_turns_time ON agent_turns(created_at DESC);

CREATE TABLE IF NOT EXISTS work_cards (
  card_id           TEXT PRIMARY KEY NOT NULL,
  turn_id           TEXT REFERENCES agent_turns(turn_id) ON DELETE SET NULL,
  work_id           TEXT REFERENCES work_items(work_id) ON DELETE RESTRICT,
  work_revision     INTEGER,
  domain            TEXT NOT NULL CHECK (domain IN ('work', 'personal')),
  dedupe_key        TEXT NOT NULL UNIQUE,
  title             TEXT NOT NULL,
  status_badge      TEXT NOT NULL DEFAULT '待决定',
  due_label         TEXT NOT NULL DEFAULT '',
  prepared_summary  TEXT NOT NULL,
  facets_json       TEXT NOT NULL DEFAULT '{}',
  initial_snap_json TEXT NOT NULL DEFAULT '{}',
  citations_json    TEXT NOT NULL DEFAULT '[]',
  card_state        TEXT NOT NULL DEFAULT 'prepared' CHECK (card_state IN ('prepared', 'open', 'handled', 'superseded', 'dismissed')),
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  CHECK ((work_id IS NULL AND work_revision IS NULL) OR (work_id IS NOT NULL AND work_revision IS NOT NULL AND work_revision > 0))
);

CREATE INDEX IF NOT EXISTS idx_cards_work ON work_cards(work_id);
CREATE INDEX IF NOT EXISTS idx_cards_turn ON work_cards(turn_id);
CREATE INDEX IF NOT EXISTS idx_cards_open ON work_cards(card_state, updated_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_cards_one_current ON work_cards(work_id)
  WHERE work_id IS NOT NULL AND card_state IN ('prepared', 'open');

CREATE INDEX IF NOT EXISTS idx_agent_turns_domain_time ON agent_turns(domain, created_at DESC, turn_id DESC);

CREATE TABLE IF NOT EXISTS lite_search_meta (
  key   TEXT PRIMARY KEY NOT NULL,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS lite_search_dirty (
  kind   TEXT NOT NULL CHECK (kind IN ('turn', 'card')),
  row_id INTEGER NOT NULL,
  PRIMARY KEY (kind, row_id)
) WITHOUT ROWID;

CREATE VIRTUAL TABLE IF NOT EXISTS turns_fts USING fts5(
  content_md,
  tokenize='trigram'
);

CREATE VIRTUAL TABLE IF NOT EXISTS cards_fts USING fts5(
  title,
  summary,
  display_text,
  tokenize='trigram'
);

CREATE VIRTUAL TABLE IF NOT EXISTS turns_short_fts USING fts5(
  tokens,
  tokenize='unicode61'
);

CREATE VIRTUAL TABLE IF NOT EXISTS cards_short_fts USING fts5(
  tokens,
  tokenize='unicode61'
);

CREATE TRIGGER IF NOT EXISTS turns_search_ai AFTER INSERT ON agent_turns BEGIN
  INSERT OR IGNORE INTO lite_search_dirty(kind, row_id) VALUES ('turn', new.rowid);
END;
CREATE TRIGGER IF NOT EXISTS turns_search_au AFTER UPDATE OF content_md, domain, citations_json ON agent_turns BEGIN
  INSERT OR IGNORE INTO lite_search_dirty(kind, row_id) VALUES ('turn', new.rowid);
END;
CREATE TRIGGER IF NOT EXISTS turns_search_ad AFTER DELETE ON agent_turns BEGIN
  INSERT OR IGNORE INTO lite_search_dirty(kind, row_id) VALUES ('turn', old.rowid);
END;

CREATE TRIGGER IF NOT EXISTS cards_search_ai AFTER INSERT ON work_cards BEGIN
  INSERT OR IGNORE INTO lite_search_dirty(kind, row_id) VALUES ('card', new.rowid);
END;
CREATE TRIGGER IF NOT EXISTS cards_search_au AFTER UPDATE OF title, prepared_summary, due_label, status_badge, facets_json, card_state, domain, citations_json, turn_id ON work_cards BEGIN
  INSERT OR IGNORE INTO lite_search_dirty(kind, row_id) VALUES ('card', new.rowid);
END;
CREATE TRIGGER IF NOT EXISTS cards_search_ad AFTER DELETE ON work_cards BEGIN
  INSERT OR IGNORE INTO lite_search_dirty(kind, row_id) VALUES ('card', old.rowid);
END;
`;
