import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import { DatabaseSync } from "node:sqlite";
import { check, hash } from "../core/Contracts.js";
import { refreshUnread } from "./LoomWork.js";
import { normalizeRetirements, resolveVersion, type VersionEvidence } from "./LoomOriginalVersions.js";
import { liteSchema } from "./LoomLiteSchema.js";
import { citedSources, isVisible, prepareShortFts, type LiteCitation } from "./LoomSearch.js";
import { initTurnCardSearchIndex } from "./LoomTurnSearchIndex.js";
import {
  backupLite,
  restoreLite,
  clearOriginals,
  invalidateWaitingDownstreams,
  pruneLite,
  storageUsage,
  type LiteBackup,
} from "./LoomRetention.js";
export type { LiteBackup } from "./LoomRetention.js";

export type LiteDomain = "work" | "personal";
export interface LiteSource {
  source_id: string;
  category: string;
  domain?: LiteDomain;
  collection_state?: "active" | "paused" | "removed" | "restored";
  access_tier?: "full" | "local_only";
  project_scope_id?: string | null;
  cursor_token?: string;
  plan_cache_json?: string | null;
  last_synced_at?: number;
  last_gap_note?: string;
}
export interface LiteOriginal {
  original_id?: string;
  source_id: string;
  domain?: LiteDomain;
  external_object: string;
  version_stamp: string;
  origin_class: "owner" | "direct" | "group_or_cc" | "system";
  channel_kind?: "human" | "system_notice" | "bulk_marketing";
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
  ingest_status?: "pending" | "processed" | "skipped_marketing" | "system_ignored";
  occurred_at: number;
  observed_at: number;
  active?: number;
}
export interface LiteFact {
  fact_id?: string;
  domain?: LiteDomain;
  fact_kind: "constraint" | "decision" | "preference" | "event" | "hypothesis";
  basis_kind: "evidence" | "owner" | "inferred";
  confidence?: number | null;
  topic_key: string;
  scope_target?: string;
  supersession_key?: string | null;
  narrative: string;
  tags_text?: string;
  valid_from: number;
  invalid_at?: number | null;
  superseded_by?: string | null;
  correction_note?: string;
  citations_json?: string;
  created_at?: number;
  recorded_until?: number | null;
  review_at?: number | null;
  review_json?: string | null;
  preference_json?: string | null;
}
export interface LiteCard {
  card_id?: string;
  turn_id?: string | null;
  work_id?: string | null;
  work_revision?: number | null;
  domain: LiteDomain;
  dedupe_key: string;
  title: string;
  status_badge?: string;
  due_label?: string;
  prepared_summary: string;
  facets_json?: string;
  initial_snap_json?: string;
  citations_json?: string;
  card_state?: "prepared" | "open" | "handled" | "superseded" | "dismissed";
  created_at?: number;
  updated_at?: number;
}

const valid = (s?: string) => {
  if (s != null) JSON.parse(s);
};
const activeCard = "card_state IN ('prepared','open')";
function mergedRefs(left: string, right: string) {
  const all: LiteCitation[] = [...JSON.parse(left), ...JSON.parse(right)];
  return JSON.stringify([
    ...new Map(
      all.map((c) => [JSON.stringify([c.originalId, c.factId, c.sourceId, "use" in c ? c.use : null]), c])
    ).values(),
  ]);
}
type FactRow = Required<LiteFact>;

export function nextFactReview(from: number, until: number | null, now: number, json?: string | null) {
  const at = json ? JSON.parse(json).verifyAt : null;
  return (
    [from, until, at]
      .filter((t): t is number => Number.isSafeInteger(t) && t > now && (until === null || t <= until))
      .sort((a, b) => a - b)[0] ?? null
  );
}

export const LOOM_LITE_SCHEMA_VERSION = 3;

export class LoomLiteDb {
  readonly db: DatabaseSync;
  private _mutationVersion = 0;
  get mutationVersion(): number {
    return this._mutationVersion;
  }
  constructor(file: string) {
    const memory = file === ":memory:";
    if (!memory) {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      check(lstatSync(dirname(file)).isDirectory(), "脉络数据库目录不安全");
      for (const suffix of ["", "-wal", "-shm", "-journal"]) {
        const info = lstatSync(file + suffix, { throwIfNoEntry: false });
        check(!info || (info.isFile() && info.nlink === 1), "脉络数据库文件不安全");
      }
    }
    this.db = new DatabaseSync(file);
    try {
      if (!memory) chmodSync(file, 0o600);
      this.db.exec(
        "PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=4000; PRAGMA foreign_keys=ON; PRAGMA auto_vacuum=INCREMENTAL; PRAGMA journal_mode=WAL; PRAGMA journal_size_limit=33554432; PRAGMA synchronous=NORMAL; PRAGMA secure_delete=ON;"
      );
      if (!memory) {
        const qc = this.db.prepare("PRAGMA quick_check(1)").get() as Record<string, unknown> | undefined;
        const status = String(Object.values(qc ?? {})[0] ?? "ok").toLowerCase();
        check(status === "ok", `脉络数据库完整性异常: ${status}`);
        const curVer = Number(
          (this.db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined)
            ?.user_version ?? 0
        );
        const hasTables = Boolean(
          this.db
            .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' LIMIT 1")
            .get()
        );
        if (hasTables && curVer < LOOM_LITE_SCHEMA_VERSION && existsSync(file)) {
          try {
            const backupDir = join(dirname(file), "backups");
            mkdirSync(backupDir, { recursive: true, mode: 0o700 });
            const stamp = new Date().toISOString().replace(/[:.]/g, "-");
            const bakPath = join(backupDir, `loom-lite-pre-v${LOOM_LITE_SCHEMA_VERSION}-${stamp}.sqlite`);
            this.db.exec(`VACUUM INTO '${bakPath.replaceAll("'", "''")}';`);
            const oldBaks = readdirSync(backupDir)
              .filter((n) => /^loom-lite-pre-v\d+-.+\.sqlite$/.test(n))
              .sort();
            while (oldBaks.length > 3) {
              const drop = oldBaks.shift()!;
              void moveToSystemTrash(join(backupDir, drop)).catch(() => {});
            }
          } catch {
            // Non-fatal if VACUUM INTO unavailable
          }
        }
      }
      this.tx(() => {
        const hadTurnsFts = Boolean(
          this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='turns_fts'").get()
        );
        this.db.exec(liteSchema);
        if (
          !this.db.prepare("SELECT 1 FROM pragma_table_info('agent_turns') WHERE name='execution_json'").get()
        )
          this.db.exec("ALTER TABLE agent_turns ADD COLUMN execution_json TEXT");
        if (!this.db.prepare("SELECT 1 FROM pragma_table_info('agent_turns') WHERE name='desktop_at'").get())
          this.db.exec("ALTER TABLE agent_turns ADD COLUMN desktop_at INTEGER");
        if (
          !this.db.prepare("SELECT 1 FROM pragma_table_info('narrative_facts') WHERE name='review_at'").get()
        ) {
          this.db.exec(`
            ALTER TABLE narrative_facts ADD COLUMN review_at INTEGER;
            ALTER TABLE narrative_facts ADD COLUMN review_json TEXT;
            UPDATE narrative_facts SET review_at=CASE WHEN valid_from>created_at THEN valid_from ELSE invalid_at END WHERE recorded_until IS NULL;
            UPDATE originals SET ingest_status='pending' WHERE ingest_status='skipped_marketing' AND active=1;
            UPDATE work_items SET
              next_check_at=min(coalesce(next_check_at,json_extract(next_steps_json,'$.notifyAt')),json_extract(next_steps_json,'$.notifyAt')),
              next_steps_json=json_set(json_remove(next_steps_json,'$.notifyAt'),'$.checkAt',
                min(coalesce(json_extract(next_steps_json,'$.checkAt'),json_extract(next_steps_json,'$.notifyAt')),json_extract(next_steps_json,'$.notifyAt')))
              WHERE json_extract(next_steps_json,'$.condition') IS NOT NULL
                AND json_extract(next_steps_json,'$.notifyAt') IS NOT NULL AND progress_state NOT IN ('done','cancelled');
          `);
          this.db
            .prepare(`UPDATE narrative_facts SET recorded_until=max(created_at,?) WHERE recorded_until IS NULL AND EXISTS
            (SELECT 1 FROM json_each(citations_json) j JOIN originals o ON o.original_id=json_extract(j.value,'$.originalId') WHERE o.active=0)`)
            .run(Date.now());
        }
        if (
          !this.db
            .prepare("SELECT 1 FROM pragma_table_info('narrative_facts') WHERE name='preference_json'")
            .get()
        )
          this.db.exec("ALTER TABLE narrative_facts ADD COLUMN preference_json TEXT");
        const retired = normalizeRetirements(this.db);
        if (retired) this.invalidate(retired.facts, retired.originals, retired.now, undefined, true);
        // Earlier builds could consume the review marker on an empty decision.
        // Restore only an existing future checkpoint; restored backups have
        // neither invalidation metadata nor live schedules.
        this.db
          .prepare(`UPDATE work_items SET next_check_at=due_at,
          next_steps_json=json_set(next_steps_json,'$.checkAt',due_at)
          WHERE next_check_at IS NULL AND due_at>? AND muted=0 AND progress_state NOT IN ('done','cancelled')
          AND json_extract(next_steps_json,'$.invalidated')=1
          AND json_extract(next_steps_json,'$.checkAt') IS NULL`)
          .run(Date.now());
        this.db.exec(
          "CREATE INDEX IF NOT EXISTS idx_facts_review ON narrative_facts(review_at) WHERE review_at IS NOT NULL AND recorded_until IS NULL"
        );
        this.db.exec(
          "INSERT INTO originals_fts(originals_fts,rank) VALUES('secure-delete',1); INSERT INTO facts_fts(facts_fts,rank) VALUES('secure-delete',1);"
        );
        initTurnCardSearchIndex(this.db, hadTurnsFts);
        this.db.exec(`PRAGMA user_version = ${LOOM_LITE_SCHEMA_VERSION};`);
      });
      prepareShortFts(this.db);
    } catch (err) {
      this.db.close();
      throw err;
    }
  }
  close() {
    if (this.db.isOpen) {
      try {
        this.db.exec("PRAGMA wal_checkpoint(PASSIVE);");
      } catch {
        // ignore if closing in read-only or busy state
      }
      this.db.close();
    }
  }
  tx<T>(fn: () => T): T {
    const nested = this.db.isTransaction;
    this.db.exec(nested ? "SAVEPOINT lite" : "BEGIN IMMEDIATE");
    try {
      const result = fn();
      check(!(result instanceof Promise), "事务内不能等待异步任务");
      this.db.exec(nested ? "RELEASE lite" : "COMMIT");
      if (!nested) this._mutationVersion += 1;
      return result;
    } catch (err) {
      if (this.db.isTransaction) this.db.exec(nested ? "ROLLBACK TO lite; RELEASE lite" : "ROLLBACK");
      throw err;
    }
  }
  // Column names come from typed rows. Never interpolate input values.
  private insert(table: "sources_cursor" | "originals" | "narrative_facts" | "work_cards", row: object) {
    const entries = Object.entries(row).filter(([, value]) => value !== undefined);
    const columns = entries.map(([key]) => key);
    check(
      columns.every((k) => /^[a-z_]+$/.test(k)),
      "字段名无效"
    );
    const update =
      table === "sources_cursor"
        ? " ON CONFLICT(source_id) DO UPDATE SET " +
          columns
            .filter((c) => c !== "source_id")
            .map((c) => c + "=excluded." + c)
            .join(",")
        : "";
    this.db
      .prepare(
        "INSERT INTO " +
          table +
          "(" +
          columns.join(",") +
          ") VALUES (" +
          columns.map(() => "?").join(",") +
          ")" +
          update
      )
      .run(...entries.map(([, v]) => v));
  }
  source(input: LiteSource) {
    check(input.source_id && input.category, "来源无效");
    if (input.plan_cache_json) valid(input.plan_cache_json);
    this.insert("sources_cursor", input);
    this._mutationVersion += 1;
  }
  ingest(input: LiteOriginal): string {
    return this.ingestVersion(input, "direct").id;
  }
  ingestVersion(original: LiteOriginal, evidence: VersionEvidence) {
    return this.tx(() => {
      const source = this.db
        .prepare("SELECT * FROM sources_cursor WHERE source_id=?")
        .get(original.source_id);
      check(
        source?.collection_state === "active" && (!original.domain || original.domain === source.domain),
        "来源已暂停或未获授权"
      );
      check(original.external_object && original.version_stamp, "原件身份不完整");
      valid(original.metadata_json);
      const {
        id,
        insert: input,
        gap,
        cleared,
      } = resolveVersion(this.db, original, evidence, source.category === "cli" || source.category === "mcp");
      if (gap && evidence !== "current" && !String(source.last_gap_note).split("\n").includes(gap)) {
        this.db
          .prepare("UPDATE sources_cursor SET last_gap_note=? WHERE source_id=?")
          .run([source.last_gap_note, gap].filter(Boolean).join("\n"), original.source_id);
      }
      const result = { id, added: !!input, gap, cleared };
      if (!input) return result;
      if (input.active !== 0) {
        for (const old of this.db
          .prepare("SELECT original_id FROM originals WHERE source_id=? AND external_object=? AND active=1")
          .all(input.source_id, input.external_object)) {
          this.retire(String(old.original_id), input.observed_at, "superseded");
        }
      }
      const ingest_status =
        input.ingest_status === "system_ignored" || input.ingest_status === "processed"
          ? input.ingest_status
          : "pending";
      // Use only the exact object, thread or source selected by the model. The match
      // advances the wake time, never a decision, priority or permission.
      const watched =
        ingest_status === "pending" &&
        !!this.db
          .prepare(`SELECT 1 FROM work_items
          WHERE domain=? AND progress_state NOT IN ('done','cancelled') AND muted=0
            AND json_extract(next_steps_json,'$.watch.source')=?
            AND json_extract(next_steps_json,'$.watch.until')>?
            AND coalesce(json_extract(next_steps_json,'$.watch.object'),?)=?
            AND coalesce(json_extract(next_steps_json,'$.watch.thread'),?)=? LIMIT 1`)
          .get(
            source.domain,
            input.source_id,
            input.observed_at,
            input.external_object,
            input.external_object,
            input.thread_key ?? "",
            input.thread_key ?? ""
          );
      this.insert("originals", {
        ...input,
        original_id: id,
        domain: source.domain,
        ingest_status,
        fast_wake: watched ? 1 : input.fast_wake,
      });
      return result;
    });
  }
  retire(
    originalId: string,
    now = Date.now(),
    reason: "unavailable" | "withdrawn" | "superseded" = "unavailable"
  ) {
    this.tx(() => {
      const changed = this.db
        .prepare(`UPDATE originals SET active=0,
        metadata_json=json_set(metadata_json,'$.queuedAt',CASE WHEN ingest_status='pending' THEN observed_at ELSE ? END,'$.retiredAt',?,'$.retiredReason',?),
        ingest_status=CASE WHEN ingest_status='system_ignored' THEN ingest_status ELSE 'pending' END
        WHERE original_id=? AND active=1`)
        .run(now, now, reason, originalId).changes;
      if (!changed) return;
      // Withdraw a derived claim as a current answer until the model checks the surviving evidence.
      // The original and its historical claims remain readable at their previous knowledge time.
      const ids = this.db
        .prepare(`UPDATE narrative_facts SET recorded_until=max(created_at,?),review_at=NULL
        WHERE recorded_until IS NULL AND EXISTS(SELECT 1 FROM json_each(citations_json)
          WHERE json_extract(value,'$.originalId')=?) RETURNING fact_id`)
        .all(now, originalId);
      this.invalidate(
        ids.map((r) => String(r.fact_id)),
        [originalId],
        now,
        undefined,
        true
      );
    });
  }
  withdrawFact(id: string, now: number) {
    const row = this.db
      .prepare(
        "UPDATE narrative_facts SET recorded_until=max(created_at,?),review_at=NULL WHERE fact_id=? AND recorded_until IS NULL RETURNING citations_json"
      )
      .get(now, id);
    if (row) {
      this._mutationVersion += 1;
      this.invalidate(
        [id],
        JSON.parse(String(row.citations_json))
          .map((r: LiteCitation) => r.originalId)
          .filter(Boolean),
        now
      );
    }
  }
  // A change in applicability has to reach existing work even when a source is silent.
  activateFact(row: FactRow, now: number) {
    const prior = this.db
      .prepare("SELECT fact_id,citations_json FROM narrative_facts WHERE superseded_by=?")
      .all(row.fact_id);
    if (row.invalid_at != null && row.invalid_at <= now)
      prior.push({ fact_id: row.fact_id, citations_json: row.citations_json });
    if (!prior.length) return;
    const related = prior.flatMap((r) =>
      (JSON.parse(String(r.citations_json)) as LiteCitation[]).flatMap((c) =>
        c.originalId ? [c.originalId] : []
      )
    );
    this.invalidate(
      prior.map((r) => String(r.fact_id)),
      related,
      now
    );
  }
  private invalidate(
    factIds: string[],
    originalIds: string[],
    now: number,
    add?: LiteCitation,
    allVersions = false
  ) {
    if (!factIds.length && !originalIds.length) return;
    // When a work cites a specific fact, sibling facts from the same document remain independent.
    const fallback = factIds.length && !allVersions ? "json_extract(value,'$.factId') IS NULL AND " : "";
    const refs =
      "EXISTS (SELECT 1 FROM json_each(citations_json) WHERE json_extract(value,'$.factId') IN (SELECT value FROM json_each(?)) OR (" +
      fallback +
      "json_extract(value,'$.originalId') IN (SELECT value FROM json_each(?))))";
    const args = [JSON.stringify(factIds), JSON.stringify(originalIds)];
    const work = this.db
      .prepare(
        "SELECT work_id,citations_json,next_steps_json FROM work_items WHERE progress_state NOT IN ('cancelled','done') AND (" +
          refs +
          " OR (citations_json='[]' AND evidence_orig_id IN (SELECT value FROM json_each(?))))"
      )
      .all(...args, args[1]);
    const update = this.db.prepare(
      "UPDATE work_items SET revision=revision+1,next_check_at=?,next_steps_json=json_set(json_remove(next_steps_json,'$.notifyAt','$.prepareAt','$.checkAt','$.reason','$.retry'),'$.checkAt',?,'$.invalidated',1),citations_json=?,updated_at=? WHERE work_id=?"
    );
    for (const row of work) {
      const citations = String(row.citations_json);
      const plan = JSON.parse(String(row.next_steps_json));
      if (!add && plan.invalidated && plan.checkAt != null && plan.checkAt <= now) continue;
      // Full-access owner decisions already have a pending review. Local-only
      // decisions must retain a checkpoint without waking an external model.
      const queued =
        add &&
        this.db
          .prepare(`SELECT 1 FROM originals o JOIN sources_cursor s USING(source_id)
        WHERE o.original_id=? AND o.ingest_status='pending' AND s.access_tier='full' AND s.collection_state='active'`)
          .get(add.originalId!);
      const when = queued ? null : now;
      update.run(
        when,
        when,
        add ? JSON.stringify([...JSON.parse(citations), add]) : citations,
        now,
        row.work_id
      );
    }
    const affectedUpstreams = this.db
      .prepare(
        "SELECT work_id FROM work_items WHERE progress_state='done' AND (" +
          refs +
          " OR (citations_json='[]' AND evidence_orig_id IN (SELECT value FROM json_each(?))))"
      )
      .all(...args, args[1])
      .map((r) => String(r.work_id))
      .concat(work.map((r) => String(r.work_id)));
    const downstreamIds = invalidateWaitingDownstreams(this.db, affectedUpstreams, now);
    const affected = this.db
      .prepare(
        "UPDATE work_cards SET card_state='superseded',updated_at=? WHERE " +
          activeCard +
          " AND (" +
          refs +
          " OR work_id IN (SELECT value FROM json_each(?))) RETURNING turn_id"
      )
      .all(now, ...args, JSON.stringify([...work.map((r) => r.work_id), ...downstreamIds]));
    for (const id of new Set(affected.map((c) => c.turn_id))) if (id) refreshUnread(this.db, String(id));
  }

  fact(input: LiteFact, now = input.created_at ?? Date.now(), opts?: { invalidate?: boolean }): string {
    return this.tx(() => this.recordFact(input, now, undefined, undefined, opts?.invalidate ?? true));
  }
  private recordFact(
    input: LiteFact,
    now: number,
    replacement?: LiteCitation,
    correctedId?: string,
    invalidateRelated = true
  ): string {
    const domain = input.domain ?? "work",
      scope = input.scope_target ?? "*",
      start = input.valid_from;
    const sources = citedSources(this.db, input.citations_json ?? "[]", { domain });
    check(sources, "原件不可用或权限已变化");
    check(input.narrative.trim() && Number.isSafeInteger(start), "事实或生效时间无效");
    check(
      input.invalid_at == null || (Number.isSafeInteger(input.invalid_at) && input.invalid_at > start),
      "失效时间必须晚于生效时间"
    );
    const id =
      input.fact_id ??
      hash(
        domain,
        scope,
        input.fact_kind,
        input.basis_kind,
        input.supersession_key,
        start,
        input.invalid_at,
        input.narrative,
        input.citations_json
      );
    const existing = this.db.prepare("SELECT * FROM narrative_facts WHERE fact_id=?").get(id);
    if (existing) {
      check(
        existing.domain === domain &&
          existing.narrative === input.narrative &&
          existing.valid_from === start &&
          existing.citations_json === (input.citations_json ?? "[]"),
        "记忆编号冲突"
      );
      return id;
    }
    const key = input.supersession_key;
    const rows = key
      ? (this.db
          .prepare(
            "SELECT * FROM narrative_facts WHERE domain=? AND supersession_key=? AND scope_target=? AND recorded_until IS NULL AND (invalid_at IS NULL OR invalid_at>?) ORDER BY valid_from"
          )
          .all(domain, key, scope, start) as unknown as FactRow[])
      : [];
    // A model cannot supersede a same-named fact held behind a different permission boundary.
    const external =
      sources.length > 0 &&
      sources.every((s) => s.access_tier === "full" && s.collection_state !== "restored");
    const projects = new Set(sources.map((s) => s.project_scope_id ?? null));
    const current = rows.filter((row) => {
      if (row.fact_id === correctedId) return true;
      const grants = citedSources(this.db, row.citations_json, { domain, external });
      return (
        grants &&
        grants.every((s) => !s.project_scope_id || !projects.size || projects.has(s.project_scope_id))
      );
    });
    // A late report can fill an older period, never silently cancel a later appointment.
    const next = current.find((row) => row.valid_from > start)?.valid_from;
    const end = next === undefined ? (input.invalid_at ?? null) : Math.min(input.invalid_at ?? next, next);
    const changed = current.filter((r) => r.valid_from <= start);
    const owner = changed.find((r) => r.basis_kind === "owner");
    if (owner && input.basis_kind === "inferred") return owner.fact_id;
    this.insert("narrative_facts", {
      ...input,
      domain,
      fact_id: id,
      scope_target: scope,
      created_at: now,
      invalid_at: end,
      review_at: nextFactReview(start, end, now, input.review_json),
      recorded_until: null,
      superseded_by: null,
    });
    for (const prior of changed) {
      this.db
        .prepare(
          "UPDATE narrative_facts SET recorded_until=max(created_at,?),superseded_by=? WHERE fact_id=?"
        )
        .run(now, id, prior.fact_id);
      if (prior.valid_from < start) this.slice(prior, prior.valid_from, start, now);
      if (end !== null && (prior.invalid_at === null || prior.invalid_at > end))
        this.slice(prior, end, prior.invalid_at, now);
    }
    if (invalidateRelated && start <= now && (end === null || end > now)) {
      const originals = changed.flatMap((row) =>
        (JSON.parse(row.citations_json) as LiteCitation[]).flatMap((r) =>
          r.originalId ? [r.originalId] : []
        )
      );
      this.invalidate(
        changed.map((row) => row.fact_id),
        originals,
        now,
        replacement
      );
    }
    return id;
  }
  private slice(row: FactRow, from: number, to: number | null, now: number) {
    const id = randomUUID();
    const review = JSON.parse(row.review_json ?? "{}");
    if (row.fact_kind === "hypothesis") review.since ??= row.created_at;
    this.insert("narrative_facts", {
      ...row,
      fact_id: id,
      valid_from: from,
      invalid_at: to,
      review_at: nextFactReview(from, to, now, row.review_json),
      review_json: row.fact_kind === "hypothesis" ? JSON.stringify(review) : row.review_json,
      created_at: now,
      recorded_until: null,
      superseded_by: null,
    });
    return id;
  }

  correct(factId: string, narrative: string, validFrom?: number, now = Date.now()): string {
    return this.tx(() => {
      const old = this.db
        .prepare("SELECT * FROM narrative_facts WHERE fact_id=? AND recorded_until IS NULL")
        .get(factId) as unknown as FactRow | undefined;
      check(old && narrative.trim(), "记忆已更改，请重新打开");
      const sources = citedSources(this.db, old.citations_json, { domain: old.domain });
      check(sources, "原件不可用或权限已变化");
      const projects = new Set(sources.map((source) => source.project_scope_id ?? null));
      const local =
        !sources.length ||
        projects.size > 1 ||
        sources.some((s) => s.access_tier !== "full" || s.collection_state === "restored");
      const project = projects.size === 1 ? (sources[0].project_scope_id ?? null) : null;
      const sourceId =
        "owner:" + old.domain + ":" + (local ? "local" : "shared") + (project ? ":" + hash(project) : "");
      this.source({
        source_id: sourceId,
        category: "agent_decision",
        domain: old.domain,
        collection_state: "active",
        access_tier: local ? "local_only" : "full",
        project_scope_id: project,
      });
      const id = randomUUID();
      const originalId = this.ingest({
        source_id: sourceId,
        external_object: id,
        version_stamp: String(now),
        domain: old.domain,
        origin_class: "owner",
        title: "本人更正",
        locator: id,
        raw_text: narrative,
        observed_at: now,
        occurred_at: now,
        fast_wake: 1,
      });
      const key = old.supersession_key || "edit:" + factId;
      if (!old.supersession_key)
        this.db.prepare("UPDATE narrative_facts SET supersession_key=? WHERE fact_id=?").run(key, factId);
      const start = validFrom ?? old.valid_from;
      // Extending a correction back before the originally known start is valid. Keep the original
      // version's business interval intact for historical reads and for undo.
      if (start < old.valid_from) {
        this.db
          .prepare(
            "UPDATE narrative_facts SET recorded_until=max(created_at,?),superseded_by=NULL WHERE fact_id=?"
          )
          .run(now, factId);
      }
      const replacement = { originalId, factId: id };
      this.recordFact(
        {
          fact_id: id,
          domain: old.domain,
          fact_kind: old.fact_kind,
          basis_kind: "owner",
          scope_target: old.scope_target,
          topic_key: old.topic_key,
          supersession_key: key,
          narrative,
          valid_from: start,
          invalid_at: old.invalid_at,
          correction_note: narrative,
          citations_json: JSON.stringify([{ originalId, quote: narrative }]),
        },
        now,
        replacement,
        factId
      );
      if (start < old.valid_from) {
        this.db.prepare("UPDATE narrative_facts SET superseded_by=? WHERE fact_id=?").run(id, factId);
        this.invalidate(
          [factId],
          (JSON.parse(old.citations_json) as LiteCitation[]).flatMap((c) =>
            c.originalId ? [c.originalId] : []
          ),
          now,
          replacement
        );
      }
      return id;
    });
  }
  undoCorrection(factId: string, now = Date.now()): string[] {
    return this.tx(() => {
      const old = this.db
        .prepare(
          "SELECT * FROM narrative_facts WHERE fact_id=? AND correction_note<>'' AND basis_kind='owner'"
        )
        .get(factId) as unknown as FactRow | undefined;
      check(old, "更正已失效或已撤销");
      const current = this.db
        .prepare(
          "SELECT * FROM narrative_facts WHERE domain=? AND supersession_key=? AND citations_json=? AND recorded_until IS NULL"
        )
        .all(old.domain, old.supersession_key, old.citations_json) as unknown as FactRow[];
      check(current.length, "更正已失效或已撤销");
      const prev = this.db
        .prepare(
          "SELECT * FROM narrative_facts WHERE superseded_by IN (SELECT fact_id FROM narrative_facts WHERE citations_json=? AND domain=?) AND citations_json<>?"
        )
        .all(old.citations_json, old.domain, old.citations_json) as unknown as FactRow[];
      const restored: string[] = [];
      for (const row of current) {
        this.db
          .prepare("UPDATE narrative_facts SET recorded_until=max(created_at,?) WHERE fact_id=?")
          .run(now, row.fact_id);
        for (const r of prev) {
          const start = Math.max(row.valid_from, r.valid_from);
          const end = Math.min(row.invalid_at ?? Infinity, r.invalid_at ?? Infinity);
          if (
            start < end &&
            isVisible(this.db, r.citations_json, { domain: r.domain }) &&
            !this.db
              .prepare(`SELECT 1 FROM json_each(?) j JOIN originals o ON o.original_id=json_extract(j.value,'$.originalId')
              WHERE o.active=0 LIMIT 1`)
              .get(r.citations_json)
          )
            restored.push(this.slice(r, start, Number.isFinite(end) ? end : null, now));
        }
      }
      const originals = (JSON.parse(old.citations_json) as LiteCitation[]).flatMap((c) =>
        c.originalId ? [c.originalId] : []
      );
      const source = citedSources(this.db, old.citations_json, { domain: old.domain })?.[0];
      this.db
        .prepare(
          "UPDATE originals SET active=0,ingest_status='processed' WHERE original_id IN (SELECT value FROM json_each(?))"
        )
        .run(JSON.stringify(originals));
      // Track the owner's undo separately. Never put the withdrawn statement back in the model context.
      const undo =
        source?.category === "agent_decision" && source.collection_state === "active"
          ? this.ingest({
              source_id: source.source_id,
              domain: old.domain,
              external_object: "undo:" + factId,
              version_stamp: String(now),
              locator: factId,
              origin_class: "owner",
              title: "撤销更正",
              raw_text: "已撤销对「" + old.topic_key + "」的更正",
              occurred_at: now,
              observed_at: now,
              fast_wake: 1,
              ingest_status: source.access_tier === "full" ? "pending" : "processed",
            })
          : undefined;
      this.invalidate(
        current.map((row) => row.fact_id),
        originals,
        now,
        undo ? { originalId: undo } : undefined
      );
      return restored;
    });
  }
  card(input: LiteCard, now = input.created_at ?? Date.now()): string {
    return this.tx(() => {
      check(
        input.dedupe_key && isVisible(this.db, input.citations_json ?? "[]", { domain: input.domain }),
        "原件不可用或权限已变化"
      );
      valid(input.facets_json);
      valid(input.initial_snap_json);
      if (input.turn_id)
        check(
          this.db
            .prepare("SELECT 1 FROM agent_turns WHERE turn_id=? AND domain=?")
            .get(input.turn_id, input.domain),
          "消息已不存在"
        );
      let citations = input.citations_json ?? "[]";
      if (input.work_id) {
        const work = this.db
          .prepare("SELECT revision,citations_json FROM work_items WHERE work_id=? AND domain=?")
          .get(input.work_id, input.domain);
        check(
          work &&
            work.revision === input.work_revision &&
            isVisible(this.db, String(work.citations_json), { domain: input.domain }),
          "工作已更新，请重新打开"
        );
        citations = mergedRefs(String(work.citations_json), citations);
      }
      const prior = this.db.prepare("SELECT * FROM work_cards WHERE dedupe_key=?").get(input.dedupe_key);
      if (prior) {
        check(
          prior.domain === input.domain &&
            prior.work_id === (input.work_id ?? null) &&
            prior.work_revision === (input.work_revision ?? null),
          "工作已更新，请重新打开"
        );
        // A retry cannot reopen a dismissed historical card or overwrite an edited draft.
        if (prior.card_state === "prepared" || prior.card_state === "open") {
          const facets = JSON.parse(String(prior.facets_json));
          const added = JSON.parse(input.facets_json ?? "{}");
          const missing = Object.keys(added).filter((key) => !(key in facets));
          const publish = prior.card_state === "prepared" && input.card_state === "open";
          if (missing.length || publish) {
            const snap = JSON.parse(String(prior.initial_snap_json));
            const nextSnap = JSON.parse(input.initial_snap_json ?? "{}");
            this.db
              .prepare(
                "UPDATE work_cards SET turn_id=coalesce(turn_id,?),card_state=?,prepared_summary=?,facets_json=?,initial_snap_json=?,citations_json=?,updated_at=? WHERE card_id=?"
              )
              .run(
                input.turn_id ?? null,
                publish ? "open" : prior.card_state,
                input.prepared_summary,
                JSON.stringify({ ...added, ...facets }),
                JSON.stringify({ ...nextSnap, ...snap }),
                mergedRefs(String(prior.citations_json), citations),
                now,
                prior.card_id
              );
          }
        }
        return String(prior.card_id);
      }
      if (input.work_id && (!input.card_state || ["prepared", "open"].includes(input.card_state))) {
        this.db
          .prepare(
            "UPDATE work_cards SET card_state='superseded',updated_at=? WHERE work_id=? AND " + activeCard
          )
          .run(now, input.work_id);
      }
      const id = input.card_id ?? randomUUID();
      this.insert("work_cards", {
        ...input,
        citations_json: citations,
        card_id: id,
        created_at: now,
        updated_at: input.updated_at ?? now,
      });
      return id;
    });
  }
  remove(sourceId: string) {
    this.tx(() => {
      this.db
        .prepare(
          "UPDATE sources_cursor SET collection_state='removed',cursor_token='',last_gap_note='',plan_cache_json=NULL,last_synced_at=0 WHERE source_id=?"
        )
        .run(sourceId);
      const ids = this.db
        .prepare("SELECT original_id FROM originals WHERE source_id=? AND external_object<>''")
        .all(sourceId);
      this.invalidate(
        [],
        ids.map((row) => String(row.original_id)),
        Date.now()
      );
    });
  }
  clear(sourceId: string) {
    this.tx(() => {
      this.remove(sourceId);
      const ids = this.db
        .prepare("SELECT original_id FROM originals WHERE source_id=? AND external_object<>''")
        .all(sourceId);
      if (ids.length)
        clearOriginals(
          this.db,
          ids.map((row) => String(row.original_id)),
          true
        );
    });
  }
  clearOriginals(ids: string[], keepMarker = true) {
    if (!ids.length) return;
    this.tx(() => {
      // Clearing one citation must also erase copies of that source version. The
      // canonical blank marker prevents a later listing from recreating any copy.
      const copies = keepMarker
        ? this.db
            .prepare(`SELECT DISTINCT copy.original_id FROM json_each(?) j
        JOIN originals o ON o.original_id=j.value JOIN originals copy ON copy.source_id=o.source_id
          AND copy.external_object=o.external_object AND copy.version_stamp=o.version_stamp
        WHERE o.external_object<>''`)
            .all(JSON.stringify(ids))
        : [];
      clearOriginals(
        this.db,
        [...new Set([...ids, ...copies.map((r) => String(r.original_id))])],
        keepMarker
      );
    });
  }
  resetClear(sourceId: string) {
    this.db
      .prepare("DELETE FROM originals WHERE source_id=? AND external_object='' AND active=0")
      .run(sourceId);
    this._mutationVersion += 1;
  }
  backup(): LiteBackup {
    return this.tx(() => backupLite(this.db));
  }
  restore(snapshot: unknown) {
    this.tx(() => restoreLite(this.db, snapshot));
  }
  usage() {
    return storageUsage(this.db);
  }
  prune(now = Date.now()) {
    this.tx(() => pruneLite(this.db, now));
    if (!this.db.isTransaction) this.db.exec("PRAGMA incremental_vacuum(512)");
  }
}
