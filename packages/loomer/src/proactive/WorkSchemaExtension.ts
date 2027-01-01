import { randomUUID } from "node:crypto";
import { DEFAULT_LOCALE } from "../ldce/LocalePolicies.js";
import { check, key } from "../ldce/Primitives.js";
import { isVisible } from "../memory/EvidenceScope.js";
import { type CitationRef, type Namespace, normalizeNamespace } from "../storage/MemoryPrimitives.js";
import type {
  OriginalMutationEvent,
  SqlValue,
  StorageExtensionPort,
  SyncSqliteDriver,
} from "../storage/SyncSqliteDriver.js";
import {
  type ActionProposedEvent,
  type ConversationRow,
  type ConversationTurnRole,
  type ConversationTurnRow,
  computeNextCheckAt,
  type DeferSettlingEvent,
  initProactiveSchema,
  type ObserveOnlyEvent,
  PROACTIVE_FTS_TABLES,
  PROACTIVE_SCHEMA_SQL,
  PROACTIVE_TABLES,
  type ProactiveDecisionEvent,
  type ProactiveFtsTableName,
  type ProactiveTableName,
  parseWorkSteps,
  type SettlingWindow,
  type WatchDescriptor,
  type WorkCardProjectionOptions,
  type WorkCardProjectionPlugin,
  type WorkCardProjectionResult,
  type WorkCardRow,
  type WorkCardState,
  type WorkItemKind,
  type WorkItemRow,
  type WorkProgressState,
  type WorkSchemaExtensionOptions,
  type WorkSteps,
  type WorkTurnRole,
  type WorkTurnRow,
} from "./WorkSchemaDdl.js";

export {
  type ActionProposedEvent,
  type ConversationRow,
  type ConversationTurnRole,
  type ConversationTurnRow,
  computeNextCheckAt,
  type DeferSettlingEvent,
  initProactiveSchema,
  type ObserveOnlyEvent,
  PROACTIVE_FTS_TABLES,
  PROACTIVE_SCHEMA_SQL,
  PROACTIVE_TABLES,
  type ProactiveDecisionEvent,
  type ProactiveFtsTableName,
  type ProactiveTableName,
  parseWorkSteps,
  type SettlingWindow,
  type WatchDescriptor,
  type WorkCardProjectionOptions,
  type WorkCardProjectionPlugin,
  type WorkCardProjectionResult,
  type WorkCardRow,
  type WorkCardState,
  type WorkItemKind,
  type WorkItemRow,
  type WorkProgressState,
  type WorkSchemaExtensionOptions,
  type WorkSteps,
  type WorkTurnRole,
  type WorkTurnRow,
};

const STRIPPED_CARD_RUNTIME_KEYS = new Set([
  "seal",
  "verified",
  "dispatch",
  "nonce",
  "grant",
  "ticket",
  "permit",
  "deliveryTicket",
  "delivery",
  "scope",
  "workspace",
]);

function sanitizeProactiveRow(
  table: ProactiveTableName,
  row: Record<string, unknown>
): Record<string, unknown> {
  const copy = { ...row };
  if (table === "work_items") {
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(String(copy.next_steps_json ?? "{}")) as Record<string, unknown>;
    } catch {
      parsed = {};
    }
    copy.next_steps_json = JSON.stringify({
      ...(parsed.paths !== undefined ? { paths: parsed.paths } : {}),
      ...(parsed.sensitive !== undefined ? { sensitive: parsed.sensitive } : {}),
      ...(typeof parsed.waitingOnWorkId === "string" && parsed.waitingOnWorkId
        ? { waitingOnWorkId: parsed.waitingOnWorkId }
        : {}),
      ...(typeof parsed.waitingCondition === "string" && parsed.waitingCondition
        ? { waitingCondition: parsed.waitingCondition }
        : {}),
    });
    copy.next_check_at = null;
  } else if (table === "work_turns") {
    copy.unread = 0;
    if (typeof copy.execution_json === "string" && copy.execution_json) {
      try {
        const exec = JSON.parse(copy.execution_json) as Record<string, unknown>;
        copy.execution_json = JSON.stringify({
          requestId: exec.requestId,
          attachments: exec.attachments,
          replyId: exec.replyId,
          fingerprint: exec.fingerprint,
          status: exec.status === "running" ? "interrupted" : exec.status,
        });
      } catch {
        copy.execution_json = null;
      }
    }
  } else if (table === "work_cards") {
    if (copy.card_state === "prepared" || copy.card_state === "open") {
      copy.card_state = "superseded";
    }
    for (const field of ["facets_json", "initial_snap_json"] as const) {
      try {
        copy[field] = JSON.stringify(JSON.parse(String(copy[field] ?? "{}")), (k, v) =>
          STRIPPED_CARD_RUNTIME_KEYS.has(k) ? undefined : v
        );
      } catch {
        copy[field] = "{}";
      }
    }
  }
  return copy;
}

/**
 * Create the `StorageExtensionPort` mounting the exact +5 proactive tables and +4 FTS5 tables
 * onto `MemoryDb`, plus backup sanitization, watch fast-wake promotion, and fact invalidation hooks.
 */
export function createWorkSchemaExtension(options: WorkSchemaExtensionOptions = {}): StorageExtensionPort {
  const id = options.id?.trim() || "loomer.proactive.work";

  return {
    id,
    initSchema(driver: SyncSqliteDriver): void {
      initProactiveSchema(driver);
    },
    snapshotTables(driver: SyncSqliteDriver): Record<string, unknown[]> {
      const out: Record<string, unknown[]> = {};
      for (const table of PROACTIVE_TABLES) {
        out[table] = driver
          .prepare(`SELECT * FROM ${table} ORDER BY rowid`)
          .all<Record<string, unknown>>()
          .map((row) => sanitizeProactiveRow(table, row));
      }
      return out;
    },
    restoreTables(
      driver: SyncSqliteDriver,
      tables: Record<string, unknown[]>,
      restoreOptions?: { merging?: boolean }
    ): void {
      const merging = Boolean(restoreOptions?.merging);
      const restoreOrder: readonly ProactiveTableName[] = [
        "work_items",
        "work_turns",
        "work_cards",
        "conversations",
        "conversation_turns",
      ];
      if (!merging) {
        for (const table of [...restoreOrder].reverse()) {
          driver.exec(`DELETE FROM ${table}`);
        }
      }
      for (const table of restoreOrder) {
        const rows = tables[table];
        if (!Array.isArray(rows) || rows.length === 0) continue;
        const columns = driver.prepare(`PRAGMA table_info(${table})`).all<{
          name: string;
          type: string;
          notnull: number;
          pk: number;
        }>();
        const colNames = columns.map((c) => String(c.name));
        const colSet = new Set(colNames);
        const pkCols = columns.filter((c) => c.pk).map((c) => String(c.name));
        const conflict = !merging
          ? ""
          : table === "work_cards"
            ? " ON CONFLICT DO NOTHING"
            : pkCols.length > 0
              ? ` ON CONFLICT(${pkCols.join(",")}) DO NOTHING`
              : " ON CONFLICT DO NOTHING";
        const stmt = driver.prepare(
          `INSERT INTO ${table}(${colNames.join(",")}) VALUES(${colNames.map(() => "?").join(",")})${conflict}`
        );
        for (const raw of rows) {
          check(
            raw &&
              typeof raw === "object" &&
              !Array.isArray(raw) &&
              Object.keys(raw as Record<string, unknown>).every((k) => colSet.has(k)),
            `Invalid proactive backup row in ${table}`
          );
          const rawObj = raw as Record<string, unknown>;
          for (const c of columns) {
            const val = c.name in rawObj ? rawObj[c.name] : null;
            check(
              val === null
                ? !c.notnull
                : c.type === "TEXT"
                  ? typeof val === "string"
                  : typeof val === "number" && Number.isFinite(val),
              `Invalid column value for ${table}.${c.name}`
            );
          }
          const sanitized = sanitizeProactiveRow(table, rawObj);
          if (merging && table === "work_cards" && sanitized.dedupe_key != null) {
            const dup = driver
              .prepare("SELECT 1 FROM work_cards WHERE dedupe_key=? LIMIT 1")
              .get(String(sanitized.dedupe_key));
            if (dup) continue;
          }
          stmt.run(...colNames.map((col) => (sanitized[col] ?? null) as SqlValue));
        }
      }
      for (const fts of PROACTIVE_FTS_TABLES) {
        driver.exec(
          `INSERT INTO ${fts}(${fts}) VALUES('rebuild'); INSERT INTO ${fts}(${fts}, rank) VALUES('integrity-check', 1);`
        );
      }
    },
    onOriginalMutated(
      driver: SyncSqliteDriver,
      originalId: string,
      event: OriginalMutationEvent,
      now: number
    ): void {
      if (event === "retire" || event === "delete") {
        this.onFactsInvalidated?.(driver, [], [originalId], now);
        return;
      }
      if (event !== "insert") return;
      const orig = driver
        .prepare(
          "SELECT domain, source_id, external_object, thread_key, observed_at, ingest_status FROM originals WHERE original_id=?"
        )
        .get<{
          domain: string;
          source_id: string;
          external_object: string;
          thread_key: string;
          observed_at: number;
          ingest_status: string;
        }>(originalId);
      if (!orig || orig.ingest_status !== "pending") return;
      const watched = driver
        .prepare(
          `SELECT 1 FROM work_items
           WHERE domain=? AND progress_state NOT IN ('done','cancelled') AND muted=0
             AND json_extract(next_steps_json,'$.watch.source')=?
             AND json_extract(next_steps_json,'$.watch.until')>?
             AND coalesce(json_extract(next_steps_json,'$.watch.object'),?)=?
             AND coalesce(json_extract(next_steps_json,'$.watch.thread'),?)=?
           LIMIT 1`
        )
        .get(
          orig.domain,
          orig.source_id,
          Math.max(now, orig.observed_at),
          orig.external_object,
          orig.external_object,
          orig.thread_key ?? "",
          orig.thread_key ?? ""
        );
      if (watched) {
        driver.prepare("UPDATE originals SET fast_wake=1 WHERE original_id=?").run(originalId);
      }
    },
    onFactsInvalidated(
      driver: SyncSqliteDriver,
      factIds: string[],
      originalIds: string[],
      now: number
    ): void {
      if (factIds.length === 0 && originalIds.length === 0) return;
      const factSet = new Set(factIds);
      const origSet = new Set(originalIds);
      const invalidatedTopics: Array<{ domain: string; topic_key: string }> = [];
      if (factIds.length > 0) {
        const factRows = driver
          .prepare(
            "SELECT domain, topic_key FROM narrative_facts WHERE fact_id IN (SELECT value FROM json_each(?)) AND topic_key<>''"
          )
          .all<{ domain: string; topic_key: string }>(JSON.stringify(factIds));
        invalidatedTopics.push(...factRows);
      }
      const candidates = driver
        .prepare("SELECT * FROM work_items WHERE progress_state IN ('open','acknowledged','in_progress')")
        .all<WorkItemRow>();
      const invalidatedIds: string[] = [];
      for (const work of candidates) {
        let citations: CitationRef[] = [];
        try {
          citations = JSON.parse(work.citations_json) as CitationRef[];
        } catch {
          citations = [];
        }
        const directHit =
          (work.evidence_orig_id != null && origSet.has(work.evidence_orig_id)) ||
          citations.some(
            (c) => (c.factId && factSet.has(c.factId)) || (c.originalId && origSet.has(c.originalId))
          );
        const topicHit =
          work.origin !== "manual" &&
          work.topic_key !== "" &&
          invalidatedTopics.some((t) => t.domain === work.domain && t.topic_key === work.topic_key);
        if (!directHit && !topicHit) continue;
        const prev = parseWorkSteps(work.next_steps_json);
        const keepAlarm = prev.alarmAt != null && prev.notifyAt === prev.alarmAt ? prev.alarmAt : undefined;
        const next: WorkSteps = {
          ...prev,
          invalidated: true,
          prepareAt: undefined,
          notifyAt: keepAlarm,
          checkAt: prev.checkAt != null ? Math.min(prev.checkAt, now) : now,
        };
        driver
          .prepare(
            "UPDATE work_items SET revision=revision+1, next_steps_json=?, next_check_at=?, updated_at=? WHERE work_id=?"
          )
          .run(JSON.stringify(next), computeNextCheckAt(next), now, work.work_id);
        driver
          .prepare(
            "UPDATE work_cards SET card_state='superseded', updated_at=? WHERE work_id=? AND card_state IN ('prepared','open')"
          )
          .run(now, work.work_id);
        invalidatedIds.push(work.work_id);
      }

      // Include done upstreams whose cited originals/facts were invalidated so waiting downstreams recheck.
      const doneUpstreams = driver
        .prepare(
          "SELECT work_id, evidence_orig_id, citations_json FROM work_items WHERE progress_state='done'"
        )
        .all<{ work_id: string; evidence_orig_id: string | null; citations_json: string }>();
      for (const dw of doneUpstreams) {
        let citations: CitationRef[] = [];
        try {
          citations = JSON.parse(dw.citations_json) as CitationRef[];
        } catch {
          citations = [];
        }
        const hit =
          (dw.evidence_orig_id != null && origSet.has(dw.evidence_orig_id)) ||
          citations.some(
            (c) => (c.factId && factSet.has(c.factId)) || (c.originalId && origSet.has(c.originalId))
          );
        if (hit && !invalidatedIds.includes(dw.work_id)) invalidatedIds.push(dw.work_id);
      }

      if (invalidatedIds.length > 0) {
        const downstreams = driver
          .prepare(
            `SELECT * FROM work_items
             WHERE progress_state IN ('open','acknowledged','in_progress')
               AND json_extract(next_steps_json,'$.waitingOnWorkId') IN (SELECT value FROM json_each(?))`
          )
          .all<WorkItemRow>(JSON.stringify(invalidatedIds));
        for (const ds of downstreams) {
          const prev = parseWorkSteps(ds.next_steps_json);
          const next: WorkSteps = {
            ...prev,
            invalidated: true,
            prepareAt: undefined,
            checkAt: prev.checkAt != null ? Math.min(prev.checkAt, now) : now,
          };
          driver
            .prepare(
              "UPDATE work_items SET revision=revision+1, next_steps_json=?, next_check_at=?, updated_at=? WHERE work_id=?"
            )
            .run(JSON.stringify(next), computeNextCheckAt(next), now, ds.work_id);
          driver
            .prepare(
              "UPDATE work_cards SET card_state='superseded', updated_at=? WHERE work_id=? AND card_state IN ('prepared','open')"
            )
            .run(now, ds.work_id);
        }
      }
    },
    onOriginalsCleared(
      driver: SyncSqliteDriver,
      originalIds: string[],
      factIds: string[],
      _now: number
    ): void {
      if (originalIds.length === 0 && factIds.length === 0) return;
      const origSet = new Set(originalIds);
      const factSet = new Set(factIds);
      const matches = (citationsJson: string, evidenceOrigId?: string | null): boolean => {
        if (evidenceOrigId && origSet.has(evidenceOrigId)) return true;
        try {
          const refs = JSON.parse(citationsJson) as CitationRef[];
          return (
            Array.isArray(refs) &&
            refs.some(
              (c) =>
                Boolean(c?.originalId && origSet.has(c.originalId)) ||
                Boolean(c?.factId && factSet.has(c.factId))
            )
          );
        } catch {
          return false;
        }
      };

      const cardsToDelete = driver
        .prepare("SELECT card_id, citations_json FROM work_cards")
        .all<{ card_id: string; citations_json: string }>()
        .filter((r) => matches(r.citations_json))
        .map((r) => r.card_id);
      if (cardsToDelete.length > 0) {
        driver
          .prepare("DELETE FROM work_cards WHERE card_id IN (SELECT value FROM json_each(?))")
          .run(JSON.stringify(cardsToDelete));
      }

      const workTurnsToDelete = driver
        .prepare("SELECT turn_id, citations_json FROM work_turns")
        .all<{ turn_id: string; citations_json: string }>()
        .filter((r) => matches(r.citations_json))
        .map((r) => r.turn_id);
      if (workTurnsToDelete.length > 0) {
        driver
          .prepare("DELETE FROM work_turns WHERE turn_id IN (SELECT value FROM json_each(?))")
          .run(JSON.stringify(workTurnsToDelete));
      }

      const convTurnsToDelete = driver
        .prepare("SELECT turn_id, citations_json FROM conversation_turns")
        .all<{ turn_id: string; citations_json: string }>()
        .filter((r) => matches(r.citations_json))
        .map((r) => r.turn_id);
      if (convTurnsToDelete.length > 0) {
        driver
          .prepare("DELETE FROM conversation_turns WHERE turn_id IN (SELECT value FROM json_each(?))")
          .run(JSON.stringify(convTurnsToDelete));
      }

      const worksToDelete = driver
        .prepare("SELECT work_id, citations_json, evidence_orig_id FROM work_items")
        .all<{ work_id: string; citations_json: string; evidence_orig_id: string | null }>()
        .filter((r) => matches(r.citations_json, r.evidence_orig_id))
        .map((r) => r.work_id);
      if (worksToDelete.length > 0) {
        driver
          .prepare("DELETE FROM work_cards WHERE work_id IN (SELECT value FROM json_each(?))")
          .run(JSON.stringify(worksToDelete));
        driver
          .prepare("DELETE FROM work_items WHERE work_id IN (SELECT value FROM json_each(?))")
          .run(JSON.stringify(worksToDelete));
      }

      for (const fts of PROACTIVE_FTS_TABLES) {
        driver.exec(`INSERT INTO ${fts}(${fts}) VALUES('rebuild');`);
      }
    },
    getProtectedOriginalIds(driver: SyncSqliteDriver): string[] {
      const ids = new Set<string>();
      const collect = (citationsJson: string): void => {
        try {
          const refs = JSON.parse(citationsJson) as CitationRef[];
          if (!Array.isArray(refs)) return;
          for (const ref of refs) {
            if (typeof ref?.originalId === "string" && ref.originalId) ids.add(ref.originalId);
          }
        } catch {
          // ignore malformed JSON
        }
      };
      for (const row of driver
        .prepare("SELECT citations_json, evidence_orig_id FROM work_items")
        .all<{ citations_json: string; evidence_orig_id: string | null }>()) {
        if (row.evidence_orig_id) ids.add(row.evidence_orig_id);
        collect(row.citations_json);
      }
      for (const table of ["work_cards", "work_turns", "conversation_turns"] as const) {
        for (const row of driver
          .prepare(`SELECT citations_json FROM ${table}`)
          .all<{ citations_json: string }>()) {
          collect(row.citations_json);
        }
      }
      return [...ids];
    },
  };
}

/**
 * Optional card projection plugin.
 * Headless agents (SRE, coding, API workers) keep `enabled: false` (default) so zero rows
 * are written to `work_cards`. Personal-assistant/desktop hosts pass `enabled: true`.
 */
export function createWorkCardProjectionPlugin(
  options: WorkCardProjectionOptions = {}
): WorkCardProjectionPlugin {
  const enabled = options.enabled === true;
  const locale = options.locale ?? DEFAULT_LOCALE;
  const defaultBadge = options.defaultBadge ?? (locale === "zh-CN" ? "待决定" : "Pending");

  return {
    id: "loomer.proactive.card_projection",
    enabled,
    projectEvent(
      driver: SyncSqliteDriver,
      event: ProactiveDecisionEvent,
      now = event.decidedAt
    ): WorkCardProjectionResult | null {
      if (!enabled || event.kind !== "ActionProposed") {
        return null;
      }
      const ns = normalizeNamespace(event.namespace);
      const citationsJson = JSON.stringify(event.citations);
      const workRow = driver
        .prepare("SELECT origin FROM work_items WHERE work_id=? LIMIT 1")
        .get<{ origin: string }>(event.workId);
      const allowEmptyManual = event.citations.length === 0 && workRow?.origin === "manual";
      check(
        allowEmptyManual || isVisible(driver, citationsJson, { domain: ns, external: false }),
        "Cannot project work card with invisible or unauthorized citations"
      );
      const dedupeKey = key("card", ns, event.workId, event.revision);
      const existing = driver
        .prepare("SELECT card_id, card_state FROM work_cards WHERE dedupe_key=?")
        .get<{ card_id: string; card_state: WorkCardState }>(dedupeKey);
      if (existing) {
        return {
          cardId: existing.card_id,
          dedupeKey,
          created: false,
          cardState: existing.card_state,
        };
      }

      driver
        .prepare(
          "UPDATE work_cards SET card_state='superseded', updated_at=? WHERE work_id=? AND card_state IN ('prepared','open')"
        )
        .run(now, event.workId);

      const cardId = randomUUID();
      const cardState: WorkCardState = event.delivery === "immediate" ? "open" : "prepared";
      const facetsJson = JSON.stringify(event.facets ?? {});
      driver
        .prepare(
          `INSERT INTO work_cards(
            card_id, turn_id, work_id, work_revision, domain, dedupe_key, title,
            status_badge, due_label, prepared_summary, facets_json, initial_snap_json,
            citations_json, card_state, created_at, updated_at
          ) VALUES (?, NULL, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          cardId,
          event.workId,
          event.revision,
          ns,
          dedupeKey,
          event.title,
          defaultBadge,
          event.summary || event.reason || event.title,
          facetsJson,
          facetsJson,
          citationsJson,
          cardState,
          now,
          now
        );

      return {
        cardId,
        dedupeKey,
        created: true,
        cardState,
      };
    },
    supersedeWorkCards(
      driver: SyncSqliteDriver,
      workId: string,
      now = Date.now(),
      state: "superseded" | "handled" | "dismissed" = "superseded"
    ): number {
      const res = driver
        .prepare(
          "UPDATE work_cards SET card_state=?, updated_at=? WHERE work_id=? AND card_state IN ('prepared','open')"
        )
        .run(state, now, workId);
      return Number(res.changes);
    },
    getOpenCards(
      driver: SyncSqliteDriver,
      namespace: Namespace,
      options?: { external?: boolean }
    ): WorkCardRow[] {
      const ns = normalizeNamespace(namespace);
      const external = Boolean(options?.external);
      return driver
        .prepare(
          "SELECT * FROM work_cards WHERE domain=? AND card_state IN ('prepared','open') ORDER BY updated_at DESC"
        )
        .all<WorkCardRow>(ns)
        .filter((card) => {
          if (card.citations_json === "[]") {
            if (external) return false;
            if (!card.work_id) return false;
            const w = driver
              .prepare("SELECT origin FROM work_items WHERE work_id=? LIMIT 1")
              .get<{ origin: string }>(card.work_id);
            return w?.origin === "manual";
          }
          return isVisible(driver, card.citations_json, { domain: ns, external });
        });
    },
  };
}

export function createConversation(
  driver: SyncSqliteDriver,
  input: {
    conversationId?: string;
    namespace: Namespace;
    title?: string;
    principalId?: string;
    metadata?: Record<string, unknown>;
    now?: number;
  }
): ConversationRow {
  const ns = normalizeNamespace(input.namespace);
  const now = input.now ?? Date.now();
  const id = input.conversationId?.trim() || randomUUID();
  const title = input.title ?? "";
  const principalId = input.principalId ?? "";
  const metadataJson = JSON.stringify(input.metadata ?? {});
  driver
    .prepare(
      `INSERT INTO conversations(conversation_id, domain, title, principal_id, metadata_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(conversation_id) DO UPDATE SET title=excluded.title, metadata_json=excluded.metadata_json, updated_at=excluded.updated_at`
    )
    .run(id, ns, title, principalId, metadataJson, now, now);
  return driver.prepare("SELECT * FROM conversations WHERE conversation_id=?").get<ConversationRow>(id)!;
}

export function appendConversationTurn(
  driver: SyncSqliteDriver,
  input: {
    turnId?: string;
    conversationId: string;
    namespace: Namespace;
    role: ConversationTurnRole;
    content: string;
    citations?: readonly CitationRef[];
    tainted?: boolean;
    now?: number;
  }
): ConversationTurnRow {
  const ns = normalizeNamespace(input.namespace);
  const now = input.now ?? Date.now();
  const id = input.turnId?.trim() || randomUUID();
  driver
    .prepare(
      `INSERT INTO conversation_turns(turn_id, conversation_id, domain, role, content_md, citations_json, tainted, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      input.conversationId,
      ns,
      input.role,
      input.content,
      JSON.stringify(input.citations ?? []),
      input.tainted ? 1 : 0,
      now
    );
  driver
    .prepare("UPDATE conversations SET updated_at=? WHERE conversation_id=?")
    .run(now, input.conversationId);
  return driver.prepare("SELECT * FROM conversation_turns WHERE turn_id=?").get<ConversationTurnRow>(id)!;
}

export function listConversationTurns(
  driver: SyncSqliteDriver,
  conversationId: string,
  limit = 40,
  options?: { namespace?: Namespace; domain?: Namespace; externalModel?: boolean; external?: boolean }
): ConversationTurnRow[] {
  const safeLimit = Math.max(1, limit);
  const nsRaw = options?.namespace ?? options?.domain;
  const ns = nsRaw !== undefined ? normalizeNamespace(nsRaw) : undefined;
  const external = Boolean(options?.externalModel ?? options?.external);
  const whereParts = ["conversation_id=?"];
  const params: SqlValue[] = [conversationId];
  if (ns !== undefined) {
    whereParts.push("domain=?");
    params.push(ns);
  }
  if (external) {
    whereParts.push("tainted=0");
  }
  const rows = driver
    .prepare(
      `SELECT * FROM conversation_turns
       WHERE ${whereParts.join(" AND ")}
       ORDER BY created_at DESC, rowid DESC
       LIMIT ?`
    )
    .all<ConversationTurnRow>(...params, safeLimit);
  const filtered = external
    ? rows.filter((t) => {
        if (!t.citations_json || t.citations_json === "[]") return true;
        return isVisible(driver, t.citations_json, {
          domain: ns ?? t.domain,
          external: true,
        });
      })
    : rows;
  return filtered.reverse();
}

export function recordWorkTurn(
  driver: SyncSqliteDriver,
  input: {
    turnId?: string;
    namespace: Namespace;
    role: WorkTurnRole;
    content: string;
    focusedCardId?: string | null;
    citations?: readonly CitationRef[];
    unread?: boolean;
    now?: number;
    execution?: Record<string, unknown>;
  }
): WorkTurnRow {
  const ns = normalizeNamespace(input.namespace);
  const now = input.now ?? Date.now();
  const id = input.turnId?.trim() || randomUUID();
  driver
    .prepare(
      `INSERT INTO work_turns(turn_id, domain, role, content_md, focused_card_id, citations_json, unread, notified_at, created_at, execution_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      ns,
      input.role,
      input.content,
      input.focusedCardId ?? null,
      JSON.stringify(input.citations ?? []),
      (input.unread ?? input.role === "assistant_proactive") ? 1 : 0,
      input.role === "assistant_proactive" ? now : null,
      now,
      input.execution ? JSON.stringify(input.execution) : null
    );
  return driver.prepare("SELECT * FROM work_turns WHERE turn_id=?").get<WorkTurnRow>(id)!;
}
