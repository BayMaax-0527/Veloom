import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { check } from "../core/Contracts.js";
import { createVeloomFileDisposalPort } from "../veloom/VeloomStoragePorts.js";
import {
  activateFactTransition,
  correctFactByOwner,
  type FactMutationHost,
  type FactRow,
  invalidateRelatedWork,
  nextFactReview,
  recordFactRow,
  recoverFoldedFactsOnRetire,
  sliceFactRow,
  undoOwnerCorrection,
  withdrawFactById,
} from "./LoomFactMutations.js";
import { liteSchema } from "./LoomLiteSchema.js";
import { normalizeRetirements, resolveVersion, type VersionEvidence } from "./LoomOriginalVersions.js";
import { resolveOutboundFollowUpOnInboundReply } from "./LoomOutboundFollowUp.js";
import {
  backupLite,
  clearOriginals,
  type LiteBackup,
  pruneLite,
  restoreLite,
  storageUsage,
} from "./LoomRetention.js";
import { isVisible, type LiteCitation, prepareShortFts } from "./LoomSearch.js";
import { initTurnCardSearchIndex } from "./LoomTurnSearchIndex.js";

export type { LiteBackup } from "./LoomRetention.js";
export { nextFactReview };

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

export const LOOM_LITE_SCHEMA_VERSION = 3;

export class LoomLiteDb {
  readonly db: DatabaseSync;
  private _mutationVersion = 0;
  private readonly mutationHost: FactMutationHost;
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
    this.mutationHost = {
      db: this.db,
      tx: (fn) => this.tx(fn),
      source: (input) => this.source(input),
      ingest: (input) => this.ingest(input),
      insertFactRow: (row) => this.insert("narrative_facts", row),
      bumpMutationVersion: () => {
        this._mutationVersion += 1;
      },
    };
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
            const fileDisposal = createVeloomFileDisposalPort();
            while (oldBaks.length > 3) {
              const drop = oldBaks.shift()!;
              void fileDisposal.dispose(join(backupDir, drop)).catch(() => {});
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
        if (retired) {
          recoverFoldedFactsOnRetire(this.mutationHost, retired.facts, retired.now);
          invalidateRelatedWork(this.db, retired.facts, retired.originals, retired.now, undefined, true);
        }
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
          "CREATE INDEX IF NOT EXISTS idx_originals_actor_lower ON originals(domain, lower(actor_id), occurred_at DESC) WHERE active=1"
        );
        this.db.exec(
          "INSERT INTO originals_fts(originals_fts,rank) VALUES('secure-delete',1); INSERT INTO facts_fts(facts_fts,rank) VALUES('secure-delete',1);"
        );
        this.db.exec(
          "UPDATE sources_cursor SET category='agent_decision' WHERE source_id LIKE 'owner:%' AND category='owner_override'"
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
    const normalized =
      input.source_id.startsWith("owner:") && input.category === "owner_override"
        ? { ...input, category: "agent_decision" }
        : input;
    if (normalized.plan_cache_json) valid(normalized.plan_cache_json);
    this.insert("sources_cursor", normalized);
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
      if (
        watched &&
        input.origin_class !== "owner" &&
        (!input.channel_kind || input.channel_kind === "human")
      ) {
        resolveOutboundFollowUpOnInboundReply(
          this.db,
          {
            originalId: id,
            domain: source.domain as "work" | "personal",
            sourceId: input.source_id,
            threadKey: input.thread_key ?? "",
            originClass: input.origin_class,
            occurredAt: input.occurred_at,
            actorId: input.actor_id,
            inReplyTo: input.metadata_json ? JSON.parse(input.metadata_json)?.mail?.replyTo : undefined,
            title: input.title,
          },
          input.observed_at
        );
      }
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
      const ids = this.db
        .prepare(`UPDATE narrative_facts SET recorded_until=max(created_at,?),review_at=NULL
        WHERE recorded_until IS NULL AND EXISTS(SELECT 1 FROM json_each(citations_json)
          WHERE json_extract(value,'$.originalId')=?) RETURNING fact_id`)
        .all(now, originalId);
      const retiredFactIds = ids.map((r) => String(r.fact_id));
      recoverFoldedFactsOnRetire(this.mutationHost, retiredFactIds, now);
      invalidateRelatedWork(this.db, retiredFactIds, [originalId], now, undefined, true);
    });
  }
  withdrawFact(id: string, now: number) {
    withdrawFactById(this.mutationHost, id, now);
  }
  activateFact(row: FactRow, now: number) {
    activateFactTransition(this.mutationHost, row, now);
  }
  fact(input: LiteFact, now = input.created_at ?? Date.now(), opts?: { invalidate?: boolean }): string {
    return this.tx(() =>
      recordFactRow(this.mutationHost, input, now, undefined, undefined, opts?.invalidate ?? true)
    );
  }
  sliceFact(row: FactRow, from: number, to: number | null, now = Date.now()): string {
    return this.tx(() => sliceFactRow(this.mutationHost, row, from, to, now));
  }
  correct(factId: string, narrative: string, validFrom?: number, now = Date.now()): string {
    return correctFactByOwner(this.mutationHost, factId, narrative, validFrom, now);
  }
  undoCorrection(factId: string, now = Date.now()): string[] {
    return undoOwnerCorrection(this.mutationHost, factId, now);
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
      invalidateRelatedWork(
        this.db,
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
          true,
          (factIds, removedOrigs, now) =>
            recoverFoldedFactsOnRetire(this.mutationHost, factIds, now, removedOrigs, new Set(factIds))
        );
    });
  }
  clearOriginals(ids: string[], keepMarker = true) {
    if (!ids.length) return;
    this.tx(() => {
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
        keepMarker,
        (factIds, removedOrigs, now) =>
          recoverFoldedFactsOnRetire(this.mutationHost, factIds, now, removedOrigs, new Set(factIds))
      );
    });
  }
  resetClear(sourceId: string) {
    this.db
      .prepare("DELETE FROM originals WHERE source_id=? AND external_object='' AND active=0")
      .run(sourceId);
    this._mutationVersion += 1;
  }
  backup(options?: { includePanels: boolean }): LiteBackup {
    return this.tx(() => backupLite(this.db, options?.includePanels));
  }
  restore(snapshot: unknown) {
    this.tx(() => restoreLite(this.db, snapshot));
  }
  usage() {
    return storageUsage(this.db);
  }
  prune(now = Date.now()) {
    this.tx(() => pruneLite(this.db, now));
    if (!this.db.isTransaction) {
      const autoVacuum = Number(
        (this.db.prepare("PRAGMA auto_vacuum").get() as { auto_vacuum?: number } | undefined)?.auto_vacuum ??
          0
      );
      if (autoVacuum === 0) {
        const pageCount = Number(
          (this.db.prepare("PRAGMA page_count").get() as { page_count?: number } | undefined)?.page_count ?? 0
        );
        const freelistCount = Number(
          (this.db.prepare("PRAGMA freelist_count").get() as { freelist_count?: number } | undefined)
            ?.freelist_count ?? 0
        );
        if (freelistCount >= 64 || pageCount <= 8192) {
          this.db.exec("PRAGMA auto_vacuum = INCREMENTAL; VACUUM;");
          return;
        }
      }
      this.db.exec("PRAGMA incremental_vacuum(512)");
    }
  }
}
