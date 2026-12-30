import type { DatabaseSync } from "node:sqlite";
import {
  activateFactTransition as loomerActivateFactTransition,
  correctFactByPrincipal,
  type FactMutationHost as LoomerFactMutationHost,
  nextFactReview,
  recordFactRow as loomerRecordFactRow,
  recoverFoldedFactsOnRetire as loomerRecoverFoldedFactsOnRetire,
  sliceFactRow as loomerSliceFactRow,
  undoPrincipalCorrection,
  withdrawFactById as loomerWithdrawFactById,
} from "@loomer/core/memory";
import type { LiteDomain, LiteFact, LiteOriginal, LiteSource } from "./LoomLiteDb.js";
import { invalidateWaitingDownstreams } from "./LoomRetention.js";
import { citedSources, isVisible, type LiteCitation } from "./LoomSearch.js";
import { cachedNodeSqliteDriver } from "./LoomShortFts.js";
import { refreshUnread } from "./LoomWork.js";

export type FactRow = Required<LiteFact>;

const ACTIVE_CARD_WHERE = "card_state IN ('prepared','open')";

export interface FactMutationHost {
  readonly db: DatabaseSync;
  tx<T>(fn: () => T): T;
  source(input: LiteSource): void;
  ingest(input: LiteOriginal): string;
  insertFactRow(row: object): void;
  bumpMutationVersion(): void;
}

export { nextFactReview };

interface TopicMutationScope {
  localOrRestored: boolean;
  projectScopeIds: ReadonlySet<string>;
}

function resolveFactMutationScope(
  db: DatabaseSync,
  domain: LiteDomain,
  citationsJson: string,
  addSource: { access_tier: string; collection_state: string; project_scope_id: string | null } | undefined
): TopicMutationScope {
  const sources = citedSources(db, citationsJson, { domain });
  const localOrRestored =
    !sources ||
    sources.length === 0 ||
    sources.some((s) => s.access_tier !== "full" || s.collection_state === "restored") ||
    Boolean(addSource && (addSource.access_tier !== "full" || addSource.collection_state === "restored"));
  const projectScopeIds = new Set<string>();
  for (const s of sources ?? []) {
    if (s.project_scope_id != null) projectScopeIds.add(s.project_scope_id);
  }
  if (addSource?.project_scope_id != null) {
    projectScopeIds.add(addSource.project_scope_id);
  }
  return { localOrRestored, projectScopeIds };
}

function canInvalidateTopicOnlyWork(
  db: DatabaseSync,
  workRow: { domain: LiteDomain; citations_json: string },
  scope: TopicMutationScope
): boolean {
  if (scope.localOrRestored) {
    const workExternalVisible = isVisible(db, workRow.citations_json, {
      domain: workRow.domain,
      external: true,
    });
    if (workExternalVisible) return false;
  }
  if (scope.projectScopeIds.size > 0) {
    const workSources = citedSources(db, workRow.citations_json, { domain: workRow.domain });
    if (!workSources || workSources.length === 0) return false;
    const workProjectIds = new Set(
      workSources.map((s) => s.project_scope_id).filter((p): p is string => p != null)
    );
    for (const pid of scope.projectScopeIds) {
      if (!workProjectIds.has(pid)) return false;
    }
  }
  return true;
}

function appendUniqueCitation(citationsJson: string, add: LiteCitation): string {
  const existing = JSON.parse(citationsJson) as LiteCitation[];
  const alreadyPresent = existing.some(
    (c) => c.originalId === add.originalId && (c.factId ?? null) === (add.factId ?? null)
  );
  return alreadyPresent ? citationsJson : JSON.stringify([...existing, add]);
}

export function invalidateRelatedWork(
  db: DatabaseSync,
  factIds: string[],
  originalIds: string[],
  now: number,
  add?: LiteCitation,
  allVersions = false
): void {
  if (!factIds.length && !originalIds.length) return;
  const fallback = factIds.length && !allVersions ? "json_extract(value,'$.factId') IS NULL AND " : "";
  const refs =
    "EXISTS (SELECT 1 FROM json_each(citations_json) WHERE json_extract(value,'$.factId') IN (SELECT value FROM json_each(?)) OR (" +
    fallback +
    "json_extract(value,'$.originalId') IN (SELECT value FROM json_each(?))))";
  const args = [JSON.stringify(factIds), JSON.stringify(originalIds)];
  const directWorks = db
    .prepare(
      "SELECT work_id,domain,citations_json,next_steps_json FROM work_items WHERE progress_state NOT IN ('cancelled','done') AND (" +
        refs +
        " OR (citations_json='[]' AND evidence_orig_id IN (SELECT value FROM json_each(?))))"
    )
    .all(...args, args[1]) as unknown as Array<{
    work_id: string;
    domain: LiteDomain;
    citations_json: string;
    next_steps_json: string;
    matchedByTopicOnly?: boolean;
  }>;

  const workById = new Map<string, (typeof directWorks)[number]>();
  for (const w of directWorks) workById.set(String(w.work_id), w);

  const addSource = add?.originalId
    ? (db
        .prepare(
          `SELECT s.access_tier, s.collection_state, s.project_scope_id
           FROM originals o JOIN sources_cursor s USING(source_id)
           WHERE o.original_id=?`
        )
        .get(add.originalId) as
        | { access_tier: string; collection_state: string; project_scope_id: string | null }
        | undefined)
    : undefined;

  if (factIds.length > 0) {
    const factRows = db
      .prepare(
        `SELECT fact_id, domain, topic_key, citations_json FROM narrative_facts
         WHERE fact_id IN (SELECT value FROM json_each(?)) AND topic_key<>''`
      )
      .all(args[0]) as unknown as Array<{
      fact_id: string;
      domain: LiteDomain;
      topic_key: string;
      citations_json: string;
    }>;
    if (factRows.length > 0) {
      const topicWorkStmt = db.prepare(
        `SELECT work_id, domain, citations_json, next_steps_json
         FROM work_items
         WHERE domain=? AND progress_state NOT IN ('cancelled','done')
           AND origin<>'manual' AND topic_key<>'' AND topic_key=?`
      );
      for (const ft of factRows) {
        const mutScope = resolveFactMutationScope(db, ft.domain, ft.citations_json, addSource);
        const rows = topicWorkStmt.all(ft.domain, ft.topic_key) as unknown as Array<{
          work_id: string;
          domain: LiteDomain;
          citations_json: string;
          next_steps_json: string;
        }>;
        for (const r of rows) {
          const id = String(r.work_id);
          if (workById.has(id)) continue;
          if (!canInvalidateTopicOnlyWork(db, r, mutScope)) continue;
          workById.set(id, { ...r, matchedByTopicOnly: true });
        }
      }
    }
  }

  const work = [...workById.values()];
  const update = db.prepare(
    "UPDATE work_items SET revision=revision+1,next_check_at=?,next_steps_json=json_set(json_remove(next_steps_json,'$.notifyAt','$.prepareAt','$.checkAt','$.reason','$.retry'),'$.checkAt',?,'$.invalidated',1),citations_json=?,updated_at=? WHERE work_id=?"
  );
  for (const row of work) {
    const citations = String(row.citations_json);
    const plan = JSON.parse(String(row.next_steps_json));
    const attachAdd = add;
    if (!attachAdd && plan.invalidated && plan.checkAt != null && plan.checkAt <= now) continue;
    const queued =
      attachAdd &&
      db
        .prepare(`SELECT 1 FROM originals o JOIN sources_cursor s USING(source_id)
        WHERE o.original_id=? AND o.ingest_status='pending' AND s.access_tier='full' AND s.collection_state='active'`)
        .get(attachAdd.originalId!);
    const when = queued ? null : now;
    update.run(
      when,
      when,
      attachAdd ? appendUniqueCitation(citations, attachAdd) : citations,
      now,
      row.work_id
    );
  }

  const affectedUpstreams = db
    .prepare(
      "SELECT work_id FROM work_items WHERE progress_state='done' AND (" +
        refs +
        " OR (citations_json='[]' AND evidence_orig_id IN (SELECT value FROM json_each(?))))"
    )
    .all(...args, args[1])
    .map((r) => String(r.work_id))
    .concat(work.map((r) => String(r.work_id)));
  const downstreamIds = invalidateWaitingDownstreams(db, affectedUpstreams, now);
  const affected = db
    .prepare(
      "UPDATE work_cards SET card_state='superseded',updated_at=? WHERE " +
        ACTIVE_CARD_WHERE +
        " AND (" +
        refs +
        " OR work_id IN (SELECT value FROM json_each(?))) RETURNING turn_id"
    )
    .all(now, ...args, JSON.stringify([...work.map((r) => r.work_id), ...downstreamIds]));
  for (const id of new Set(affected.map((c) => c.turn_id))) if (id) refreshUnread(db, String(id));
}

function adaptMutationHost(host: FactMutationHost): LoomerFactMutationHost {
  return {
    driver: cachedNodeSqliteDriver(host.db),
    shortFtsOptions: { namespace: "veloom" },
    locale: "zh-CN",
    tx: (fn) => host.tx(fn),
    source: (input) => host.source(input as LiteSource),
    ingest: (input) => host.ingest(input as LiteOriginal),
    insertFactRow: (row) => host.insertFactRow(row),
    bumpMutationVersion: () => host.bumpMutationVersion(),
    onFactsInvalidated: (factIds, originalIds, now, replacement, allVersions) =>
      invalidateRelatedWork(host.db, factIds, originalIds, now, replacement, allVersions),
  };
}

export function sliceFactRow(
  host: FactMutationHost,
  row: FactRow,
  from: number,
  to: number | null,
  now: number
): string {
  return loomerSliceFactRow(adaptMutationHost(host), row, from, to, now);
}

export function recoverFoldedFactsOnRetire(
  host: FactMutationHost,
  retiredFactIds: readonly string[],
  now: number,
  excludeOriginalIds?: ReadonlySet<string>,
  excludeFactIds?: ReadonlySet<string>
): void {
  loomerRecoverFoldedFactsOnRetire(
    adaptMutationHost(host),
    retiredFactIds,
    now,
    excludeOriginalIds,
    excludeFactIds
  );
}

export function withdrawFactById(host: FactMutationHost, id: string, now: number): void {
  loomerWithdrawFactById(adaptMutationHost(host), id, now);
}

export function activateFactTransition(host: FactMutationHost, row: FactRow, now: number): void {
  loomerActivateFactTransition(adaptMutationHost(host), row, now);
}

export function recordFactRow(
  host: FactMutationHost,
  input: LiteFact,
  now: number,
  replacement?: LiteCitation,
  correctedId?: string,
  invalidateRelated = true
): string {
  return loomerRecordFactRow(
    adaptMutationHost(host),
    input,
    now,
    replacement,
    correctedId,
    invalidateRelated
  );
}

export function correctFactByOwner(
  host: FactMutationHost,
  factId: string,
  narrative: string,
  validFrom?: number,
  now = Date.now()
): string {
  return correctFactByPrincipal(adaptMutationHost(host), factId, narrative, validFrom, now);
}

export function undoOwnerCorrection(host: FactMutationHost, factId: string, now = Date.now()): string[] {
  return undoPrincipalCorrection(adaptMutationHost(host), factId, now);
}
