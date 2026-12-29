import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { check, hash } from "../core/Contracts.js";
import type { LiteDomain, LiteFact, LiteOriginal, LiteSource } from "./LoomLiteDb.js";
import { invalidateWaitingDownstreams } from "./LoomRetention.js";
import { citedSources, isVisible, type LiteCitation } from "./LoomSearch.js";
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

export function nextFactReview(from: number, until: number | null, now: number, json?: string | null) {
  const at = json ? JSON.parse(json).verifyAt : null;
  return (
    [from, until, at]
      .filter((t): t is number => Number.isSafeInteger(t) && t > now && (until === null || t <= until))
      .sort((a, b) => a - b)[0] ?? null
  );
}

export function sliceFactRow(
  host: FactMutationHost,
  row: FactRow,
  from: number,
  to: number | null,
  now: number
): string {
  const id = randomUUID();
  const review = JSON.parse(row.review_json ?? "{}");
  if (row.fact_kind === "hypothesis") review.since ??= row.created_at;
  host.insertFactRow({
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

/**
 * When a consolidated stage-summary fact (`supersession_key LIKE 'consolidated:%'`) is retired
 * because one of its cited originals retired, safely recover any folded child facts whose own
 * cited originals all remain active.
 */
export function recoverFoldedFactsOnRetire(
  host: FactMutationHost,
  retiredFactIds: readonly string[],
  now: number,
  excludeOriginalIds?: ReadonlySet<string>,
  excludeFactIds?: ReadonlySet<string>
): void {
  if (!retiredFactIds.length) return;
  const { db } = host;
  const consolidatedParents = db
    .prepare(
      `SELECT fact_id FROM narrative_facts
       WHERE fact_id IN (SELECT value FROM json_each(?))
         AND supersession_key LIKE 'consolidated:%'`
    )
    .all(JSON.stringify(retiredFactIds)) as Array<{ fact_id: string }>;
  if (!consolidatedParents.length) return;

  const hasInactiveOrigStmt = db.prepare(
    `SELECT 1 FROM json_each(?) j
     JOIN originals o ON o.original_id=json_extract(j.value,'$.originalId')
     WHERE o.active=0 LIMIT 1`
  );
  const childrenStmt = db.prepare("SELECT * FROM narrative_facts WHERE superseded_by=?");

  for (const parent of consolidatedParents) {
    const children = childrenStmt.all(parent.fact_id) as unknown as FactRow[];
    for (const child of children) {
      if (excludeFactIds?.has(child.fact_id)) continue;
      if (excludeOriginalIds && excludeOriginalIds.size > 0) {
        const childCites = JSON.parse(child.citations_json) as LiteCitation[];
        if (childCites.some((c) => c.originalId && excludeOriginalIds.has(c.originalId))) continue;
      }
      if (hasInactiveOrigStmt.get(child.citations_json)) continue;
      if (!isVisible(db, child.citations_json, { domain: child.domain })) continue;
      sliceFactRow(host, child, child.valid_from, child.invalid_at, now);
    }
  }
}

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

  // Also cover same-domain active non-manual work items sharing a non-empty `topic_key` with any invalidated fact,
  // strictly respecting local_only/restored isolation and exact project_scope_id boundaries.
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

export function withdrawFactById(host: FactMutationHost, id: string, now: number): void {
  const row = host.db
    .prepare(
      "UPDATE narrative_facts SET recorded_until=max(created_at,?),review_at=NULL WHERE fact_id=? AND recorded_until IS NULL RETURNING citations_json"
    )
    .get(now, id);
  if (row) {
    host.bumpMutationVersion();
    recoverFoldedFactsOnRetire(host, [id], now);
    invalidateRelatedWork(
      host.db,
      [id],
      JSON.parse(String(row.citations_json))
        .map((r: LiteCitation) => r.originalId)
        .filter(Boolean),
      now
    );
  }
}

export function activateFactTransition(host: FactMutationHost, row: FactRow, now: number): void {
  const prior = host.db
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
  invalidateRelatedWork(
    host.db,
    prior.map((r) => String(r.fact_id)),
    related,
    now
  );
}

export function recordFactRow(
  host: FactMutationHost,
  input: LiteFact,
  now: number,
  replacement?: LiteCitation,
  correctedId?: string,
  invalidateRelated = true
): string {
  const { db } = host;
  const domain = input.domain ?? "work",
    scope = input.scope_target ?? "*",
    start = input.valid_from;
  const sources = citedSources(db, input.citations_json ?? "[]", { domain });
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
  const existing = db.prepare("SELECT * FROM narrative_facts WHERE fact_id=?").get(id);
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
  const supKey = input.supersession_key;
  const rows = supKey
    ? (db
        .prepare(
          "SELECT * FROM narrative_facts WHERE domain=? AND supersession_key=? AND scope_target=? AND recorded_until IS NULL AND (invalid_at IS NULL OR invalid_at>?) ORDER BY valid_from"
        )
        .all(domain, supKey, scope, start) as unknown as FactRow[])
    : [];
  const external =
    sources.length > 0 && sources.every((s) => s.access_tier === "full" && s.collection_state !== "restored");
  const projects = new Set(sources.map((s) => s.project_scope_id ?? null));
  const current = rows.filter((row) => {
    if (row.fact_id === correctedId) return true;
    const grants = citedSources(db, row.citations_json, { domain, external });
    return (
      grants && grants.every((s) => !s.project_scope_id || !projects.size || projects.has(s.project_scope_id))
    );
  });
  const next = current.find((row) => row.valid_from > start)?.valid_from;
  const end = next === undefined ? (input.invalid_at ?? null) : Math.min(input.invalid_at ?? next, next);
  const changed = current.filter((r) => r.valid_from <= start);
  const owner = changed.find((r) => r.basis_kind === "owner");
  if (owner && input.basis_kind === "inferred") return owner.fact_id;
  host.insertFactRow({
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
    db.prepare(
      "UPDATE narrative_facts SET recorded_until=max(created_at,?),superseded_by=? WHERE fact_id=?"
    ).run(now, id, prior.fact_id);
    if (prior.valid_from < start) sliceFactRow(host, prior, prior.valid_from, start, now);
    if (end !== null && (prior.invalid_at === null || prior.invalid_at > end))
      sliceFactRow(host, prior, end, prior.invalid_at, now);
  }
  if (invalidateRelated && start <= now && (end === null || end > now)) {
    const originals = changed.flatMap((row) =>
      (JSON.parse(row.citations_json) as LiteCitation[]).flatMap((r) => (r.originalId ? [r.originalId] : []))
    );
    invalidateRelatedWork(
      db,
      changed.map((row) => row.fact_id),
      originals,
      now,
      replacement
    );
  }
  return id;
}

export function correctFactByOwner(
  host: FactMutationHost,
  factId: string,
  narrative: string,
  validFrom?: number,
  now = Date.now()
): string {
  const { db } = host;
  return host.tx(() => {
    const old = db
      .prepare("SELECT * FROM narrative_facts WHERE fact_id=? AND recorded_until IS NULL")
      .get(factId) as unknown as FactRow | undefined;
    check(old && narrative.trim(), "记忆已更改，请重新打开");
    const sources = citedSources(db, old.citations_json, { domain: old.domain });
    check(sources, "原件不可用或权限已变化");
    const projects = new Set(sources.map((source) => source.project_scope_id ?? null));
    const local =
      !sources.length ||
      projects.size > 1 ||
      sources.some((s) => s.access_tier !== "full" || s.collection_state === "restored");
    const project = projects.size === 1 ? (sources[0].project_scope_id ?? null) : null;
    const sourceId =
      "owner:" + old.domain + ":" + (local ? "local" : "shared") + (project ? ":" + hash(project) : "");
    host.source({
      source_id: sourceId,
      category: "agent_decision",
      domain: old.domain,
      collection_state: "active",
      access_tier: local ? "local_only" : "full",
      project_scope_id: project,
    });
    const id = randomUUID();
    const originalId = host.ingest({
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
    const supKey = old.supersession_key || "edit:" + factId;
    if (!old.supersession_key)
      db.prepare("UPDATE narrative_facts SET supersession_key=? WHERE fact_id=?").run(supKey, factId);
    const start = validFrom ?? old.valid_from;
    if (start < old.valid_from) {
      db.prepare(
        "UPDATE narrative_facts SET recorded_until=max(created_at,?),superseded_by=NULL WHERE fact_id=?"
      ).run(now, factId);
    }
    const replacement = { originalId, factId: id };
    recordFactRow(
      host,
      {
        fact_id: id,
        domain: old.domain,
        fact_kind: old.fact_kind,
        basis_kind: "owner",
        scope_target: old.scope_target,
        topic_key: old.topic_key,
        supersession_key: supKey,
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
      db.prepare("UPDATE narrative_facts SET superseded_by=? WHERE fact_id=?").run(id, factId);
      invalidateRelatedWork(
        db,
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

export function undoOwnerCorrection(host: FactMutationHost, factId: string, now = Date.now()): string[] {
  const { db } = host;
  return host.tx(() => {
    const old = db
      .prepare("SELECT * FROM narrative_facts WHERE fact_id=? AND correction_note<>'' AND basis_kind='owner'")
      .get(factId) as unknown as FactRow | undefined;
    check(old, "更正已失效或已撤销");
    const current = db
      .prepare(
        "SELECT * FROM narrative_facts WHERE domain=? AND supersession_key=? AND citations_json=? AND recorded_until IS NULL"
      )
      .all(old.domain, old.supersession_key, old.citations_json) as unknown as FactRow[];
    check(current.length, "更正已失效或已撤销");
    const prev = db
      .prepare(
        "SELECT * FROM narrative_facts WHERE superseded_by IN (SELECT fact_id FROM narrative_facts WHERE citations_json=? AND domain=?) AND citations_json<>?"
      )
      .all(old.citations_json, old.domain, old.citations_json) as unknown as FactRow[];
    const restored: string[] = [];
    for (const row of current) {
      db.prepare("UPDATE narrative_facts SET recorded_until=max(created_at,?) WHERE fact_id=?").run(
        now,
        row.fact_id
      );
      for (const r of prev) {
        const start = Math.max(row.valid_from, r.valid_from);
        const end = Math.min(row.invalid_at ?? Infinity, r.invalid_at ?? Infinity);
        if (
          start < end &&
          isVisible(db, r.citations_json, { domain: r.domain }) &&
          !db
            .prepare(`SELECT 1 FROM json_each(?) j JOIN originals o ON o.original_id=json_extract(j.value,'$.originalId')
              WHERE o.active=0 LIMIT 1`)
            .get(r.citations_json)
        )
          restored.push(sliceFactRow(host, r, start, Number.isFinite(end) ? end : null, now));
      }
    }
    const originals = (JSON.parse(old.citations_json) as LiteCitation[]).flatMap((c) =>
      c.originalId ? [c.originalId] : []
    );
    const source = citedSources(db, old.citations_json, { domain: old.domain })?.[0];
    db.prepare(
      "UPDATE originals SET active=0,ingest_status='processed' WHERE original_id IN (SELECT value FROM json_each(?))"
    ).run(JSON.stringify(originals));
    const undo =
      source?.category === "agent_decision" && source.collection_state === "active"
        ? host.ingest({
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
    invalidateRelatedWork(
      db,
      current.map((row) => row.fact_id),
      originals,
      now,
      undo ? { originalId: undo } : undefined
    );
    return restored;
  });
}
