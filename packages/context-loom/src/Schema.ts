import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const LOOM_SCHEMA_VERSION = 6;

export interface LoomSpacePaths {
  spaceDir: string;
  docsDir: string;
  archiveDir: string;
  dbPath: string;
}

export function sanitizeProjectDirName(projectId: string): string {
  const cleaned = projectId.trim().replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");
  if (!cleaned) throw new Error("无效的 projectId，无法定位单空间脉络目录");
  return cleaned;
}

export function resolveLoomSpacePaths(dataRoot: string, projectId: string): LoomSpacePaths {
  const spaceDir = join(resolve(dataRoot), "looms", sanitizeProjectDirName(projectId));
  return {
    spaceDir,
    docsDir: join(spaceDir, "docs"),
    archiveDir: join(spaceDir, ".archive"),
    dbPath: join(spaceDir, "loom.sqlite"),
  };
}

export function openLoomDatabase(dataRoot: string, projectId: string): { db: DatabaseSync; paths: LoomSpacePaths } {
  const paths = resolveLoomSpacePaths(dataRoot, projectId);
  mkdirSync(paths.docsDir, { recursive: true });
  mkdirSync(paths.archiveDir, { recursive: true });

  const db = new DatabaseSync(paths.dbPath);
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");

  initializeLoomSchema(db, projectId);
  return { db, paths };
}

export function initializeLoomSchema(db: DatabaseSync, projectId: string): void {
  // Fast path: skip redundant DDL & write-lock churn when schema is already at the current version
  try {
    const existingMeta = db
      .prepare("SELECT schema_version FROM loom_meta WHERE project_id = ?")
      .get(projectId) as { schema_version?: number } | undefined;
    if (existingMeta && Number(existingMeta.schema_version) >= LOOM_SCHEMA_VERSION) {
      const hasV6Col = db.prepare("SELECT 1 FROM pragma_table_info('loom_external_sources') WHERE name = 'last_sync_at'").get();
      const hasFastCycles = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'loom_fast_cycles'").get();
      if (hasV6Col && hasFastCycles) return;
    }
  } catch {
    // Table does not exist yet — run full schema creation below
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS loom_meta (
      project_id TEXT PRIMARY KEY,
      schema_version INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS loom_project_imports (
      project_id TEXT NOT NULL,
      source_project_id TEXT NOT NULL,
      PRIMARY KEY (project_id, source_project_id)
    );

    -- Singleton self-positioning anchor per space (injected with Owner Block)
    CREATE TABLE IF NOT EXISTS loom_self_anchor (
      project_id TEXT PRIMARY KEY,
      owner_principal TEXT NOT NULL,
      owner_name TEXT NOT NULL,
      owner_aliases_json TEXT NOT NULL DEFAULT '[]',
      role TEXT NOT NULL DEFAULT '',
      goal TEXT NOT NULL DEFAULT '',
      bias TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL
    );

    -- Shared ingest cursors between Scheduled Fast Cycle and Post-Chat Auto-Distillation
    CREATE TABLE IF NOT EXISTS loom_ingest_cursors (
      project_id TEXT NOT NULL,
      source_key TEXT NOT NULL,
      cursor_value TEXT NOT NULL,
      content_hash TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (project_id, source_key)
    );

    CREATE TABLE IF NOT EXISTS loom_chat_revisions (
      project_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      revision TEXT NOT NULL,
      PRIMARY KEY (project_id, message_id, revision)
    );

    CREATE TABLE IF NOT EXISTS loom_fast_cycles (
      project_id TEXT NOT NULL,
      cycle_id TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending', 'done')),
      stale_docs_json TEXT NOT NULL DEFAULT '[]',
      PRIMARY KEY (project_id, cycle_id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_loom_open_cycle ON loom_fast_cycles(project_id) WHERE status = 'pending';

    CREATE TABLE IF NOT EXISTS loom_fast_units (
      project_id TEXT NOT NULL,
      cycle_id TEXT NOT NULL,
      evidence_id TEXT NOT NULL,
      source_key TEXT NOT NULL,
      distilled INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (project_id, evidence_id),
      FOREIGN KEY (project_id, cycle_id) REFERENCES loom_fast_cycles(project_id, cycle_id),
      FOREIGN KEY (project_id, evidence_id) REFERENCES loom_evidence(project_id, version_id)
    );
    CREATE INDEX IF NOT EXISTS idx_loom_fast_units_cycle ON loom_fast_units(project_id, cycle_id);

    CREATE TABLE IF NOT EXISTS loom_fast_writes (
      project_id TEXT NOT NULL,
      cycle_id TEXT NOT NULL,
      scope TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      result_json TEXT,
      entity_kind TEXT,
      entity_id TEXT,
      entity_key TEXT,
      notes_json TEXT NOT NULL,
      PRIMARY KEY (project_id, cycle_id, scope, request_hash),
      FOREIGN KEY (project_id, cycle_id) REFERENCES loom_fast_cycles(project_id, cycle_id)
    );

    -- Loom read-only sources (workspace folders, built-in connectors, external MCP/CLI plugins)
    CREATE TABLE IF NOT EXISTS loom_external_sources (
      project_id TEXT NOT NULL,
      source_id TEXT NOT NULL,
      plugin_id TEXT NOT NULL,
      display_name TEXT NOT NULL,
      source_type TEXT NOT NULL CHECK (source_type IN ('mcp', 'cli', 'workspace', 'builtin')),
      enabled INTEGER NOT NULL DEFAULT 0,
      domain_scope TEXT NOT NULL DEFAULT 'work',
      scope_instruction TEXT NOT NULL DEFAULT '',
      allowed_read_tools_json TEXT NOT NULL DEFAULT '[]',
      enhanced_collector_id TEXT,
      last_sync_at TEXT,
      last_error TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (project_id, source_id)
    );

    -- Lightly transparent recent Loom activity log (capped at last 120 events per space)
    CREATE TABLE IF NOT EXISTS loom_activity_log (
      project_id TEXT NOT NULL,
      id TEXT NOT NULL,
      cycle_run_id TEXT,
      trigger_source TEXT NOT NULL DEFAULT 'system',
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      detail TEXT NOT NULL DEFAULT '',
      doc_id TEXT,
      created_at TEXT NOT NULL,
      PRIMARY KEY (project_id, id)
    );
    CREATE INDEX IF NOT EXISTS idx_loom_activity_created ON loom_activity_log(project_id, created_at DESC);

    -- Episodic Memory: immutable raw evidence slices with cross-channel mirror dedup
    CREATE TABLE IF NOT EXISTS loom_evidence (
      project_id TEXT NOT NULL,
      version_id TEXT NOT NULL,
      source_kind TEXT NOT NULL,
      source_locator TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      isolation_key TEXT NOT NULL,
      mirror_fingerprint TEXT NOT NULL,
      event_at TEXT NOT NULL,
      captured_at TEXT NOT NULL,
      actor_principal TEXT,
      is_owner_action INTEGER NOT NULL DEFAULT 0,
      excerpt TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      PRIMARY KEY (project_id, version_id),
      UNIQUE (project_id, mirror_fingerprint)
    );
    CREATE INDEX IF NOT EXISTS idx_loom_evidence_event ON loom_evidence(project_id, event_at DESC);
    CREATE INDEX IF NOT EXISTS idx_loom_evidence_source ON loom_evidence(project_id, source_kind, channel_id);

    -- Episodic Feedback Ledger (recent ~20 Few-Shot samples + generalization source)
    CREATE TABLE IF NOT EXISTS loom_feedback_ledger (
      project_id TEXT NOT NULL,
      feedback_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      audience TEXT NOT NULL,
      channel TEXT NOT NULL,
      doc_kind TEXT NOT NULL,
      summary TEXT NOT NULL,
      fact_only INTEGER NOT NULL DEFAULT 0,
      action_id TEXT,
      evidence_version_id TEXT,
      created_at TEXT NOT NULL,
      PRIMARY KEY (project_id, feedback_id)
    );
    CREATE INDEX IF NOT EXISTS idx_loom_feedback_bucket ON loom_feedback_ledger(project_id, audience, channel, doc_kind, created_at DESC);

    -- Hidden Index Layer for <=300 Loom Docs (<=1,000,000 total chars, 5 orthogonal roles)
    CREATE TABLE IF NOT EXISTS loom_doc_index (
      project_id TEXT NOT NULL,
      doc_id TEXT NOT NULL,
      slug TEXT NOT NULL,
      title TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('entity', 'matter', 'domain', 'case', 'playbook')),
      lifecycle TEXT NOT NULL CHECK (lifecycle IN ('active', 'disputed', 'superseded', 'hypothesis')),
      temperature TEXT NOT NULL CHECK (temperature IN ('hot', 'warm', 'cold')),
      cadence TEXT NOT NULL DEFAULT 'evergreen' CHECK (cadence IN ('evergreen', 'one_off', 'cyclic')),
      rhythm_json TEXT,
      last_triggered_cycle_key TEXT,
      entity_keys_json TEXT NOT NULL DEFAULT '[]',
      tags_json TEXT NOT NULL DEFAULT '[]',
      keywords_text TEXT NOT NULL DEFAULT '',
      event_at TEXT NOT NULL,
      valid_from TEXT,
      valid_until TEXT,
      owner_principal TEXT,
      decider_principal TEXT,
      body_hash TEXT NOT NULL,
      body_char_count INTEGER NOT NULL,
      semantic_stale INTEGER NOT NULL DEFAULT 0,
      salience_score REAL NOT NULL DEFAULT 0.5,
      last_human_edit_at TEXT,
      evidence_ids_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (project_id, doc_id),
      UNIQUE (project_id, slug)
    );
    CREATE INDEX IF NOT EXISTS idx_loom_doc_role_temp ON loom_doc_index(project_id, temperature, role, salience_score DESC);

    -- Explicit Doc-to-Doc Clue Links (forward clue constellation for Star Map & Stage 2 reasoning)
    CREATE TABLE IF NOT EXISTS loom_doc_links (
      project_id TEXT NOT NULL,
      link_id TEXT NOT NULL,
      source_doc_id TEXT NOT NULL,
      target_doc_id TEXT NOT NULL,
      link_kind TEXT NOT NULL,
      label TEXT NOT NULL DEFAULT '',
      strength REAL NOT NULL DEFAULT 0.7,
      evidence_version_ids_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (project_id, link_id),
      UNIQUE (project_id, source_doc_id, target_doc_id, link_kind),
      FOREIGN KEY (project_id, source_doc_id) REFERENCES loom_doc_index(project_id, doc_id) ON DELETE CASCADE,
      FOREIGN KEY (project_id, target_doc_id) REFERENCES loom_doc_index(project_id, doc_id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_loom_doc_links_src ON loom_doc_links(project_id, source_doc_id);
    CREATE INDEX IF NOT EXISTS idx_loom_doc_links_dst ON loom_doc_links(project_id, target_doc_id);

    -- Hidden Semantic Layer (summary, paragraph anchors with 3-hit soft protection, atomic claims)
    CREATE TABLE IF NOT EXISTS loom_doc_semantics (
      project_id TEXT NOT NULL,
      doc_id TEXT NOT NULL,
      semantic_summary TEXT NOT NULL,
      section_anchors_json TEXT NOT NULL DEFAULT '[]',
      claims_json TEXT NOT NULL DEFAULT '[]',
      open_questions_json TEXT NOT NULL DEFAULT '[]',
      audience_scope TEXT NOT NULL DEFAULT 'internal',
      sensitivity TEXT NOT NULL DEFAULT 'internal',
      embedding_blob BLOB,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (project_id, doc_id),
      FOREIGN KEY (project_id, doc_id) REFERENCES loom_doc_index(project_id, doc_id) ON DELETE CASCADE
    );

    -- FTS5 index synchronized atomically with loom_doc_index + loom_doc_semantics (CJK trigram + body preview)
    CREATE VIRTUAL TABLE IF NOT EXISTS loom_doc_fts USING fts5(
      project_id UNINDEXED,
      doc_id UNINDEXED,
      title,
      tags_text,
      entity_keys_text,
      keywords_text,
      semantic_summary,
      body_preview,
      tokenize = 'trigram'
    );

    -- Inference Star Graph Nodes (composite PK prevents cross-space linking)
    CREATE TABLE IF NOT EXISTS loom_inferences (
      project_id TEXT NOT NULL,
      id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('conclusion', 'conflict', 'risk', 'hypothesis')),
      title TEXT NOT NULL,
      summary TEXT NOT NULL,
      lifecycle TEXT NOT NULL CHECK (lifecycle IN ('active', 'disputed', 'superseded', 'hypothesis')),
      slot_key TEXT,
      scope_domain TEXT,
      event_at TEXT NOT NULL,
      confidence REAL NOT NULL DEFAULT 0.7,
      owner_principal TEXT,
      anchor_refs_json TEXT NOT NULL DEFAULT '[]',
      evidence_version_ids_json TEXT NOT NULL DEFAULT '[]',
      human_edit_conflict_note TEXT,
      rejected_by_human INTEGER NOT NULL DEFAULT 0,
      resolved_by_human INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (project_id, id)
    );
    CREATE INDEX IF NOT EXISTS idx_loom_inf_slot ON loom_inferences(project_id, slot_key, scope_domain);

    -- Typed Directed Inference Edges (composite FKs physically block cross-space edges!)
    CREATE TABLE IF NOT EXISTS loom_inference_edges (
      project_id TEXT NOT NULL,
      id TEXT NOT NULL,
      source_id TEXT NOT NULL,
      target_id TEXT NOT NULL,
      edge_kind TEXT NOT NULL CHECK (edge_kind IN (
        'supersedes', 'refines', 'contradicts',
        'precedes',
        'owned_by', 'decided_by', 'involves',
        'parent_of',
        'causes', 'blocks', 'depends_on',
        'governed_by'
      )),
      label TEXT NOT NULL DEFAULT '',
      evidence_version_ids_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      PRIMARY KEY (project_id, id),
      FOREIGN KEY (project_id, source_id) REFERENCES loom_inferences(project_id, id) ON DELETE CASCADE,
      FOREIGN KEY (project_id, target_id) REFERENCES loom_inferences(project_id, id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_loom_edges_src ON loom_inference_edges(project_id, source_id);
    CREATE INDEX IF NOT EXISTS idx_loom_edges_dst ON loom_inference_edges(project_id, target_id);

    -- Dynamic Macro Clusters (5-8 active theme clusters)
    CREATE TABLE IF NOT EXISTS loom_clusters (
      project_id TEXT NOT NULL,
      cluster_id TEXT NOT NULL,
      title TEXT NOT NULL,
      summary TEXT NOT NULL,
      salience_score REAL NOT NULL DEFAULT 0.5,
      doc_ids_json TEXT NOT NULL DEFAULT '[]',
      inference_ids_json TEXT NOT NULL DEFAULT '[]',
      action_ids_json TEXT NOT NULL DEFAULT '[]',
      updated_at TEXT NOT NULL,
      PRIMARY KEY (project_id, cluster_id)
    );

    -- External Procedural Rules (ONLY origin='human_authored' is physically immutable by AI)
    CREATE TABLE IF NOT EXISTS loom_user_rules (
      project_id TEXT NOT NULL,
      rule_id TEXT NOT NULL,
      origin TEXT NOT NULL CHECK (origin IN ('human_authored', 'ai_learned')),
      strength TEXT NOT NULL CHECK (strength IN ('hard', 'soft')),
      audience TEXT NOT NULL,
      channel TEXT NOT NULL,
      doc_kind TEXT NOT NULL,
      statement TEXT NOT NULL,
      source_doc_id TEXT,
      source_anchor_id TEXT,
      enabled INTEGER NOT NULL DEFAULT 0,
      suppressed INTEGER NOT NULL DEFAULT 0,
      observation_count INTEGER NOT NULL DEFAULT 1,
      evidence_version_ids_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (project_id, rule_id)
    );
    CREATE INDEX IF NOT EXISTS idx_loom_rules_bucket ON loom_user_rules(project_id, origin, enabled, suppressed);

    -- Foreground Todo / Decision / Pre-built Draft / Execution Plan Actions (1:1 Star Map Core truth)
    CREATE TABLE IF NOT EXISTS loom_actions (
      project_id TEXT NOT NULL,
      action_id TEXT NOT NULL,
      action_kind TEXT NOT NULL CHECK (action_kind IN ('decision', 'draft', 'plan', 'todo')),
      origin TEXT NOT NULL DEFAULT 'ai',
      domain_scope TEXT NOT NULL DEFAULT 'work',
      status TEXT NOT NULL CHECK (status IN (
        'pending', 'draft_saved', 'plan_saved', 'decided', 'issued', 'dispatched',
        'executing', 'awaiting_review', 'completed',
        'unknown', 'completed_manually', 'dismissed', 'rejected_as_wrong',
        'cancelled_source_deleted', 'deleted'
      )),
      title TEXT NOT NULL,
      short_label TEXT NOT NULL,
      owner_principal TEXT NOT NULL,
      reasoning_view_json TEXT NOT NULL,
      compiled_anchor_ids_json TEXT NOT NULL DEFAULT '[]',
      compiled_inference_ids_json TEXT NOT NULL DEFAULT '[]',
      compiled_rule_ids_json TEXT NOT NULL DEFAULT '[]',
      evidence_version_ids_json TEXT NOT NULL DEFAULT '[]',
      conflict_slot_key TEXT,
      thread_key TEXT,
      fingerprint TEXT NOT NULL,
      cycle_run_id TEXT,
      stale_needs_refresh INTEGER NOT NULL DEFAULT 0,
      stale_reason TEXT,
      approval_hash TEXT,
      ai_draft_text TEXT,
      draft_text TEXT,
      dispatch_preview_json TEXT,
      ai_execution_plan_json TEXT,
      execution_plan_json TEXT,
      linked_session_id TEXT,
      execution_summary TEXT,
      produced_artifacts_json TEXT NOT NULL DEFAULT '[]',
      decision_options_json TEXT NOT NULL DEFAULT '[]',
      chosen_option_id TEXT,
      chosen_summary TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (project_id, action_id)
    );
    CREATE INDEX IF NOT EXISTS idx_loom_actions_status ON loom_actions(project_id, status, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_loom_actions_fp ON loom_actions(project_id, fingerprint);

    -- Sticky Ignore Fingerprints & Deletion Tombstones (prevents re-bothering / immediate recreation)
    CREATE TABLE IF NOT EXISTS loom_sticky_dismissals (
      project_id TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      domain_scope TEXT NOT NULL DEFAULT '',
      reason_kind TEXT NOT NULL CHECK (reason_kind IN ('dismissed', 'deleted_tombstone', 'deleted_doc')),
      created_at TEXT NOT NULL,
      PRIMARY KEY (project_id, fingerprint, domain_scope)
    );

    -- Outbound Dispatch Audit Log (Approval Hash binding + unknown lock anti-double-send)
    CREATE TABLE IF NOT EXISTS loom_dispatch_audit (
      project_id TEXT NOT NULL,
      attempt_id TEXT NOT NULL,
      action_id TEXT NOT NULL,
      approval_hash TEXT NOT NULL,
      adapter_kind TEXT NOT NULL,
      channel_label TEXT NOT NULL,
      preview_json TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('issued', 'dispatched', 'failed', 'unknown', 'reconciled')),
      receipt_id TEXT,
      receipt_json TEXT,
      error_message TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (project_id, attempt_id),
      FOREIGN KEY (project_id, action_id) REFERENCES loom_actions(project_id, action_id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_loom_dispatch_action ON loom_dispatch_audit(project_id, action_id, created_at DESC);
  `);

  const now = new Date().toISOString();
  db.prepare(
    `INSERT OR IGNORE INTO loom_meta (project_id, schema_version, created_at, updated_at) VALUES (?, ?, ?, ?)`
  ).run(projectId, LOOM_SCHEMA_VERSION, now, now);

  // Seamless v1 -> v2 migration for existing single-space Loom databases (adds 'plan' kind & statuses + columns)
  const metaRow = db
    .prepare(`SELECT schema_version FROM loom_meta WHERE project_id = ?`)
    .get(projectId) as { schema_version?: number } | undefined;
  const actionCols = new Set(
    (db.prepare(`PRAGMA table_info(loom_actions)`).all() as Array<{ name: string }>).map((c) => c.name)
  );
  if ((metaRow?.schema_version ?? 1) < 2 || !actionCols.has("execution_plan_json")) {
    db.exec(`PRAGMA foreign_keys = OFF;`);
    try {
      db.exec(`
        BEGIN IMMEDIATE;
        CREATE TABLE loom_actions_v2 (
          project_id TEXT NOT NULL,
          action_id TEXT NOT NULL,
          action_kind TEXT NOT NULL CHECK (action_kind IN ('decision', 'draft', 'plan', 'todo')),
          status TEXT NOT NULL CHECK (status IN (
            'pending', 'draft_saved', 'plan_saved', 'decided', 'issued', 'dispatched',
            'executing', 'awaiting_review', 'completed',
            'unknown', 'completed_manually', 'dismissed', 'rejected_as_wrong',
            'cancelled_source_deleted', 'deleted'
          )),
          title TEXT NOT NULL,
          short_label TEXT NOT NULL,
          owner_principal TEXT NOT NULL,
          reasoning_view_json TEXT NOT NULL,
          compiled_anchor_ids_json TEXT NOT NULL DEFAULT '[]',
          compiled_inference_ids_json TEXT NOT NULL DEFAULT '[]',
          compiled_rule_ids_json TEXT NOT NULL DEFAULT '[]',
          evidence_version_ids_json TEXT NOT NULL DEFAULT '[]',
          conflict_slot_key TEXT,
          thread_key TEXT,
          fingerprint TEXT NOT NULL,
          cycle_run_id TEXT,
          stale_needs_refresh INTEGER NOT NULL DEFAULT 0,
          stale_reason TEXT,
          approval_hash TEXT,
          ai_draft_text TEXT,
          draft_text TEXT,
          dispatch_preview_json TEXT,
          ai_execution_plan_json TEXT,
          execution_plan_json TEXT,
          linked_session_id TEXT,
          execution_summary TEXT,
          produced_artifacts_json TEXT NOT NULL DEFAULT '[]',
          decision_options_json TEXT NOT NULL DEFAULT '[]',
          chosen_option_id TEXT,
          chosen_summary TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (project_id, action_id)
        );
        INSERT INTO loom_actions_v2 (
          project_id, action_id, action_kind, status, title, short_label, owner_principal,
          reasoning_view_json, compiled_anchor_ids_json, compiled_inference_ids_json,
          compiled_rule_ids_json, evidence_version_ids_json, conflict_slot_key, thread_key,
          fingerprint, cycle_run_id, stale_needs_refresh, stale_reason, approval_hash,
          ai_draft_text, draft_text, dispatch_preview_json, decision_options_json,
          chosen_option_id, chosen_summary, created_at, updated_at
        )
        SELECT
          project_id, action_id, action_kind, status, title, short_label, owner_principal,
          reasoning_view_json, compiled_anchor_ids_json, compiled_inference_ids_json,
          compiled_rule_ids_json, evidence_version_ids_json, conflict_slot_key, thread_key,
          fingerprint, cycle_run_id, stale_needs_refresh, stale_reason, approval_hash,
          ai_draft_text, draft_text, dispatch_preview_json, decision_options_json,
          chosen_option_id, chosen_summary, created_at, updated_at
        FROM loom_actions;
        DROP TABLE loom_actions;
        ALTER TABLE loom_actions_v2 RENAME TO loom_actions;
        CREATE INDEX IF NOT EXISTS idx_loom_actions_status ON loom_actions(project_id, status, updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_loom_actions_fp ON loom_actions(project_id, fingerprint);
        UPDATE loom_meta SET schema_version = ${LOOM_SCHEMA_VERSION}, updated_at = '${now}' WHERE project_id = '${projectId.replace(/'/g, "''")}';
        COMMIT;
      `);
    } catch (err) {
      try {
        db.exec("ROLLBACK;");
      } catch {
        // ignore
      }
      throw err;
    } finally {
      db.exec(`PRAGMA foreign_keys = ON;`);
    }
  }

  // Seamless v2 -> v3 migration: work/personal domain_scope on actions & sources + workspace/builtin source types
  const actionColsV3 = new Set(
    (db.prepare(`PRAGMA table_info(loom_actions)`).all() as Array<{ name: string }>).map((c) => c.name)
  );
  if (!actionColsV3.has("domain_scope")) {
    db.exec(`ALTER TABLE loom_actions ADD COLUMN domain_scope TEXT NOT NULL DEFAULT 'work';`);
  }
  if (!actionColsV3.has("due_at")) {
    db.exec(`ALTER TABLE loom_actions ADD COLUMN due_at TEXT;`);
  }
  if (!actionColsV3.has("snoozed_until")) {
    db.exec(`ALTER TABLE loom_actions ADD COLUMN snoozed_until TEXT;`);
  }
  if (!actionColsV3.has("origin")) {
    db.exec(`ALTER TABLE loom_actions ADD COLUMN origin TEXT NOT NULL DEFAULT 'ai';`);
    db.exec(`UPDATE loom_actions SET origin = 'user' WHERE fingerprint LIKE 'manual:%';`);
  }
  const sourceColsV3 = new Set(
    (db.prepare(`PRAGMA table_info(loom_external_sources)`).all() as Array<{ name: string }>).map((c) => c.name)
  );
  if (!sourceColsV3.has("domain_scope")) {
    runImmediateTx(db, () => {
      db.exec(`
        CREATE TABLE loom_external_sources_v3 (
          project_id TEXT NOT NULL,
          source_id TEXT NOT NULL,
          plugin_id TEXT NOT NULL,
          display_name TEXT NOT NULL,
          source_type TEXT NOT NULL CHECK (source_type IN ('mcp', 'cli', 'workspace', 'builtin')),
          enabled INTEGER NOT NULL DEFAULT 0,
          domain_scope TEXT NOT NULL DEFAULT 'work',
          scope_instruction TEXT NOT NULL DEFAULT '',
          allowed_read_tools_json TEXT NOT NULL DEFAULT '[]',
          enhanced_collector_id TEXT,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (project_id, source_id)
        );
        INSERT INTO loom_external_sources_v3 (
          project_id, source_id, plugin_id, display_name, source_type, enabled, domain_scope,
          scope_instruction, allowed_read_tools_json, enhanced_collector_id, updated_at
        )
        SELECT
          project_id, source_id, plugin_id, display_name, source_type, enabled, 'work',
          scope_instruction, allowed_read_tools_json, enhanced_collector_id, updated_at
        FROM loom_external_sources;
        DROP TABLE loom_external_sources;
        ALTER TABLE loom_external_sources_v3 RENAME TO loom_external_sources;
      `);
      db.prepare("UPDATE loom_meta SET schema_version = ?, updated_at = ? WHERE project_id = ?").run(
        LOOM_SCHEMA_VERSION,
        now,
        projectId
      );
    });
  }
  if (!db.prepare("SELECT 1 FROM pragma_table_info('loom_sticky_dismissals') WHERE name = 'domain_scope'").get()) {
    runImmediateTx(db, () => {
      db.exec(`
        ALTER TABLE loom_sticky_dismissals RENAME TO loom_sticky_legacy;
        CREATE TABLE loom_sticky_dismissals (
          project_id TEXT NOT NULL, fingerprint TEXT NOT NULL, domain_scope TEXT NOT NULL DEFAULT '',
          reason_kind TEXT NOT NULL CHECK (reason_kind IN ('dismissed', 'deleted_tombstone', 'deleted_doc')),
          created_at TEXT NOT NULL, PRIMARY KEY (project_id, fingerprint, domain_scope)
        );
        INSERT INTO loom_sticky_dismissals
          SELECT s.project_id, s.fingerprint,
            CASE WHEN s.reason_kind = 'deleted_doc' THEN '' ELSE COALESCE(a.domain_scope, 'work') END,
            s.reason_kind, MAX(s.created_at)
          FROM loom_sticky_legacy s LEFT JOIN loom_actions a
            ON a.project_id=s.project_id AND a.fingerprint=s.fingerprint AND a.status IN ('dismissed','deleted')
          GROUP BY 1,2,3,4;
        DROP TABLE loom_sticky_legacy;
      `);
    });
  }

  // Seamless v3 -> v4 migration: document cadence/rhythm & explicit doc-to-doc clue links
  const docColsV4 = new Set(
    (db.prepare(`PRAGMA table_info(loom_doc_index)`).all() as Array<{ name: string }>).map((c) => c.name)
  );
  if (!docColsV4.has("cadence")) {
    db.exec(`ALTER TABLE loom_doc_index ADD COLUMN cadence TEXT NOT NULL DEFAULT 'evergreen';`);
    db.exec(`UPDATE loom_doc_index SET cadence = 'one_off' WHERE role = 'matter';`);
  }
  if (!docColsV4.has("rhythm_json")) {
    db.exec(`ALTER TABLE loom_doc_index ADD COLUMN rhythm_json TEXT;`);
  }
  if (!docColsV4.has("last_triggered_cycle_key")) {
    db.exec(`ALTER TABLE loom_doc_index ADD COLUMN last_triggered_cycle_key TEXT;`);
  }

  // Seamless v4 -> v5 migration: upgrade loom_doc_fts to CJK-safe trigram tokenizer + body_preview column
  const ftsMeta = db
    .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'loom_doc_fts'`)
    .get() as { sql?: string } | undefined;
  const ftsSql = String(ftsMeta?.sql ?? "");
  if (!ftsSql.includes("trigram") || !ftsSql.includes("body_preview")) {
    runImmediateTx(db, () => {
      db.exec(`DROP TABLE IF EXISTS loom_doc_fts;`);
      db.exec(`
        CREATE VIRTUAL TABLE loom_doc_fts USING fts5(
          project_id UNINDEXED,
          doc_id UNINDEXED,
          title,
          tags_text,
          entity_keys_text,
          keywords_text,
          semantic_summary,
          body_preview,
          tokenize = 'trigram'
        );
      `);
      const rows = db
        .prepare(
          `SELECT i.project_id, i.doc_id, i.title, i.tags_json, i.entity_keys_json, i.keywords_text,
                  s.semantic_summary, s.section_anchors_json
           FROM loom_doc_index i
           LEFT JOIN loom_doc_semantics s ON s.project_id = i.project_id AND s.doc_id = i.doc_id`
        )
        .all() as Array<Record<string, unknown>>;
      const ins = db.prepare(
        `INSERT INTO loom_doc_fts (
           project_id, doc_id, title, tags_text, entity_keys_text, keywords_text, semantic_summary, body_preview
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const r of rows) {
        let tagsText = "";
        let entityKeysText = "";
        let bodyPreview = "";
        try {
          const parsedTags = JSON.parse(String(r.tags_json ?? "[]"));
          if (Array.isArray(parsedTags)) tagsText = parsedTags.map(String).join(" ");
        } catch {
          // ignore
        }
        try {
          const parsedKeys = JSON.parse(String(r.entity_keys_json ?? "[]"));
          if (Array.isArray(parsedKeys)) entityKeysText = parsedKeys.map(String).join(" ");
        } catch {
          // ignore
        }
        try {
          const parsedAnchors = JSON.parse(String(r.section_anchors_json ?? "[]"));
          if (Array.isArray(parsedAnchors)) {
            bodyPreview = parsedAnchors
              .map((a: { sectionHeading?: string; excerpt?: string }) => `${a.sectionHeading ?? ""} ${a.excerpt ?? ""}`.trim())
              .filter(Boolean)
              .join("\n")
              .slice(0, 2400);
          }
        } catch {
          // ignore
        }
        ins.run(
          String(r.project_id),
          String(r.doc_id),
          String(r.title ?? ""),
          tagsText,
          entityKeysText,
          String(r.keywords_text ?? ""),
          String(r.semantic_summary ?? ""),
          bodyPreview
        );
      }
    });
  }

  // Seamless v5 -> v6 migration: unified external source health columns + loom_activity_log
  const sourceColsV6 = new Set(
    (db.prepare(`PRAGMA table_info(loom_external_sources)`).all() as Array<{ name: string }>).map((c) => c.name)
  );
  if (!sourceColsV6.has("last_sync_at")) {
    db.exec(`ALTER TABLE loom_external_sources ADD COLUMN last_sync_at TEXT;`);
  }
  if (!sourceColsV6.has("last_error")) {
    db.exec(`ALTER TABLE loom_external_sources ADD COLUMN last_error TEXT;`);
  }

  db.exec(`UPDATE loom_meta SET schema_version = ${LOOM_SCHEMA_VERSION}, updated_at = '${now}' WHERE project_id = '${projectId.replace(/'/g, "''")}' AND schema_version < ${LOOM_SCHEMA_VERSION};`);
}

export function runImmediateTx<T>(db: DatabaseSync, fn: () => T): T {
  if (db.isTransaction) {
    db.exec("SAVEPOINT loom_nested");
    try {
      const result = fn();
      db.exec("RELEASE loom_nested");
      return result;
    } catch (error) {
      db.exec("ROLLBACK TO loom_nested");
      db.exec("RELEASE loom_nested");
      throw error;
    }
  }
  const maxAttempts = 6;
  const retryableCodes = new Set([5, 6, 261, 517]);
  const waitBuf = new Int32Array(new SharedArrayBuffer(4));
  const deadlineMs = Date.now() + 2500;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      db.exec("BEGIN IMMEDIATE");
      break;
    } catch (error) {
      const code = (error as { errcode?: number }).errcode;
      const isRetryable = typeof code === "number" && retryableCodes.has(code);
      if (!isRetryable || attempt === maxAttempts - 1 || Date.now() >= deadlineMs) throw error;
      Atomics.wait(waitBuf, 0, 0, Math.min(80, 15 * (attempt + 1)));
    }
  }
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // ignore rollback errors
    }
    throw error;
  }
}
