import { randomUUID } from "node:crypto";
import { DEFAULT_LOCALE, type LocaleCode } from "../ldce/LocalePolicies.js";
import { check, hash } from "../ldce/Primitives.js";
import {
  type ShortFtsOptions,
  syncFactShortTokens,
  syncOriginalShortTokens,
} from "../storage/AdaptiveShortFts.js";
import {
  type AccessTier,
  type BasisKind,
  type CitationRef,
  type CollectionState,
  DEFAULT_NAMESPACE,
  type FactKind,
  type FactRow,
  type Namespace,
  normalizeNamespace,
  PRINCIPAL_BASIS_KIND,
  PRINCIPAL_ORIGIN_CLASS,
} from "../storage/MemoryPrimitives.js";
import type { SyncSqliteDriver } from "../storage/SyncSqliteDriver.js";
import { citedSources, isVisible } from "./EvidenceScope.js";
import { nextFactReview } from "./FactReview.js";
import type { MemoryOriginalInput } from "./OriginalVersions.js";

export interface MemorySourceInput {
  source_id: string;
  category: string;
  domain?: Namespace;
  collection_state?: CollectionState;
  access_tier?: AccessTier;
  project_scope_id?: string | null;
  cursor_token?: string;
  plan_cache_json?: string | null;
  last_synced_at?: number;
  last_gap_note?: string;
}

export interface MemoryFactInput {
  fact_id?: string;
  domain?: Namespace;
  fact_kind: FactKind;
  basis_kind: BasisKind;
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

export interface FactMutationHost {
  readonly driver: SyncSqliteDriver;
  readonly shortFtsOptions?: ShortFtsOptions;
  readonly locale?: LocaleCode;
  tx<T>(fn: () => T): T;
  source(input: MemorySourceInput): void;
  ingest(input: MemoryOriginalInput): string;
  insertFactRow(row: Record<string, unknown>): void;
  bumpMutationVersion(): void;
  onFactsInvalidated?(
    factIds: string[],
    originalIds: string[],
    now: number,
    replacement?: CitationRef,
    allVersions?: boolean
  ): void;
}

export { nextFactReview };

export function sliceFactRow(
  host: FactMutationHost,
  row: FactRow,
  from: number,
  to: number | null,
  now: number
): string {
  const id = randomUUID();
  const review = JSON.parse(row.review_json ?? "{}") as Record<string, unknown>;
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
 * because one of its cited originals retired, recover any folded child facts whose own cited
 * originals all remain active.
 */
export function recoverFoldedFactsOnRetire(
  host: FactMutationHost,
  retiredFactIds: readonly string[],
  now: number,
  excludeOriginalIds?: ReadonlySet<string>,
  excludeFactIds?: ReadonlySet<string>
): void {
  if (!retiredFactIds.length) return;
  const { driver } = host;
  const consolidatedParents = driver
    .prepare(
      `SELECT fact_id FROM narrative_facts
       WHERE fact_id IN (SELECT value FROM json_each(?))
         AND supersession_key LIKE 'consolidated:%'`
    )
    .all<{ fact_id: string }>(JSON.stringify(retiredFactIds));
  if (!consolidatedParents.length) return;

  const hasInactiveOrigStmt = driver.prepare(
    `SELECT 1 FROM json_each(?) j
     JOIN originals o ON o.original_id=json_extract(j.value,'$.originalId')
     WHERE o.active=0 LIMIT 1`
  );
  const childrenStmt = driver.prepare("SELECT * FROM narrative_facts WHERE superseded_by=?");

  for (const parent of consolidatedParents) {
    const children = childrenStmt.all<FactRow>(parent.fact_id);
    for (const child of children) {
      if (excludeFactIds?.has(child.fact_id)) continue;
      if (excludeOriginalIds && excludeOriginalIds.size > 0) {
        const childCites = JSON.parse(child.citations_json) as CitationRef[];
        if (childCites.some((c) => c.originalId && excludeOriginalIds.has(c.originalId))) continue;
      }
      if (hasInactiveOrigStmt.get(child.citations_json)) continue;
      if (!isVisible(driver, child.citations_json, { domain: child.domain })) continue;
      sliceFactRow(host, child, child.valid_from, child.invalid_at, now);
    }
  }
}

export function withdrawFactById(host: FactMutationHost, id: string, now: number): void {
  const row = host.driver
    .prepare(
      "UPDATE narrative_facts SET recorded_until=max(created_at,?),review_at=NULL WHERE fact_id=? AND recorded_until IS NULL RETURNING citations_json"
    )
    .get<{ citations_json: string }>(now, id);
  if (row) {
    host.bumpMutationVersion();
    recoverFoldedFactsOnRetire(host, [id], now);
    const originalIds = (JSON.parse(String(row.citations_json)) as CitationRef[])
      .map((r) => r.originalId)
      .filter((x): x is string => Boolean(x));
    host.onFactsInvalidated?.([id], originalIds, now);
  }
}

export function activateFactTransition(host: FactMutationHost, row: FactRow, now: number): void {
  const prior = host.driver
    .prepare("SELECT fact_id,citations_json FROM narrative_facts WHERE superseded_by=?")
    .all<{ fact_id: string; citations_json: string }>(row.fact_id);
  if (row.invalid_at != null && row.invalid_at <= now) {
    prior.push({ fact_id: row.fact_id, citations_json: row.citations_json });
  }
  if (!prior.length) return;
  const related = prior.flatMap((r) =>
    (JSON.parse(String(r.citations_json)) as CitationRef[]).flatMap((c) =>
      c.originalId ? [c.originalId] : []
    )
  );
  host.onFactsInvalidated?.(
    prior.map((r) => String(r.fact_id)),
    related,
    now
  );
}

export function recordFactRow(
  host: FactMutationHost,
  input: MemoryFactInput,
  now: number,
  replacement?: CitationRef,
  correctedId?: string,
  invalidateRelated = true
): string {
  const { driver } = host;
  const zh = (host.locale ?? DEFAULT_LOCALE) === "zh-CN";
  const domain = normalizeNamespace(input.domain ?? DEFAULT_NAMESPACE);
  const scope = input.scope_target ?? "*";
  const start = input.valid_from;
  const sources = citedSources(driver, input.citations_json ?? "[]", { domain });

  check(sources, zh ? "原件不可用或权限已变化" : "Cited original is unavailable or its permissions changed");
  check(
    input.narrative.trim() && Number.isSafeInteger(start),
    zh ? "事实或生效时间无效" : "Fact narrative or valid_from timestamp is invalid"
  );
  check(
    input.invalid_at == null || (Number.isSafeInteger(input.invalid_at) && input.invalid_at > start),
    zh ? "失效时间必须晚于生效时间" : "invalid_at must be strictly greater than valid_from"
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
  const existing = driver.prepare("SELECT * FROM narrative_facts WHERE fact_id=?").get<FactRow>(id);
  if (existing) {
    check(
      existing.domain === domain &&
        existing.narrative === input.narrative &&
        existing.valid_from === start &&
        existing.citations_json === (input.citations_json ?? "[]"),
      zh ? "记忆编号冲突" : "Fact identifier conflict"
    );
    return id;
  }

  const supKey = input.supersession_key;
  const rows = supKey
    ? driver
        .prepare(
          "SELECT * FROM narrative_facts WHERE domain=? AND supersession_key=? AND scope_target=? AND recorded_until IS NULL AND (invalid_at IS NULL OR invalid_at>?) ORDER BY valid_from"
        )
        .all<FactRow>(domain, supKey, scope, start)
    : [];

  const external =
    sources.length > 0 && sources.every((s) => s.access_tier === "full" && s.collection_state !== "restored");
  const newProjects = new Set(
    sources.map((s) => s.project_scope_id).filter((p): p is string => typeof p === "string" && p.length > 0)
  );
  const newIsGlobal = newProjects.size === 0;
  const current = rows.filter((row) => {
    if (row.fact_id === correctedId) return true;
    const grants = citedSources(driver, row.citations_json, { domain, external: false });
    if (!grants || grants.length === 0) return false;
    const existingIsExternal = grants.every(
      (s) => s.access_tier === "full" && s.collection_state !== "restored"
    );
    // Prevent cross-tier supersession: local_only/restored cannot black out full facts,
    // and full facts cannot retire independent local_only/restored facts.
    if (external !== existingIsExternal) return false;
    const existingProjects = new Set(
      grants.map((s) => s.project_scope_id).filter((p): p is string => typeof p === "string" && p.length > 0)
    );
    const existingIsGlobal = existingProjects.size === 0;
    // Prevent project-scoped facts from superseding global facts
    if (!newIsGlobal && existingIsGlobal) return false;
    if (!newIsGlobal && !existingIsGlobal) {
      if (existingProjects.size !== newProjects.size) return false;
      for (const p of existingProjects) {
        if (!newProjects.has(p)) return false;
      }
    }
    return true;
  });

  const next = current.find((row) => row.valid_from > start)?.valid_from;
  const end = next === undefined ? (input.invalid_at ?? null) : Math.min(input.invalid_at ?? next, next);
  const changed = current.filter((r) => r.valid_from <= start);
  const principalFact = changed.find((r) => r.basis_kind === PRINCIPAL_BASIS_KIND);
  if (principalFact && input.basis_kind === "inferred") return principalFact.fact_id;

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
    driver
      .prepare("UPDATE narrative_facts SET recorded_until=max(created_at,?),superseded_by=? WHERE fact_id=?")
      .run(now, id, prior.fact_id);
    if (prior.valid_from < start) sliceFactRow(host, prior, prior.valid_from, start, now);
    if (end !== null && (prior.invalid_at === null || prior.invalid_at > end)) {
      sliceFactRow(host, prior, end, prior.invalid_at, now);
    }
  }

  if (invalidateRelated && start <= now && (end === null || end > now)) {
    const originals = changed.flatMap((row) =>
      (JSON.parse(row.citations_json) as CitationRef[]).flatMap((r) => (r.originalId ? [r.originalId] : []))
    );
    host.onFactsInvalidated?.(
      changed.map((row) => row.fact_id),
      originals,
      now,
      replacement
    );
  }
  return id;
}

/**
 * Authoritative Principal correction (stored with SQL `origin_class = 'owner'` and `basis_kind = 'owner'`
 * for 100% backward compatibility with existing stores).
 */
export function correctFactByPrincipal(
  host: FactMutationHost,
  factId: string,
  narrative: string,
  validFrom?: number,
  now = Date.now(),
  options?: { title?: string; actorId?: string; actorName?: string }
): string {
  const { driver } = host;
  const zh = (host.locale ?? DEFAULT_LOCALE) === "zh-CN";
  return host.tx(() => {
    const old = driver
      .prepare("SELECT * FROM narrative_facts WHERE fact_id=? AND recorded_until IS NULL")
      .get<FactRow>(factId);
    check(old && narrative.trim(), zh ? "记忆已更改，请重新打开" : "Fact has changed; reload and retry");
    const sources = citedSources(driver, old.citations_json, { domain: old.domain });
    check(
      sources,
      zh ? "原件不可用或权限已变化" : "Cited original is unavailable or its permissions changed"
    );

    const projects = new Set(sources.map((source) => source.project_scope_id ?? null));
    const local =
      !sources.length ||
      projects.size > 1 ||
      sources.some((s) => s.access_tier !== "full" || s.collection_state === "restored");
    const project = projects.size === 1 ? (sources[0]!.project_scope_id ?? null) : null;
    const sourceId = `owner:${old.domain}:${local ? "local" : "shared"}${project ? `:${hash(project)}` : ""}`;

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
      origin_class: PRINCIPAL_ORIGIN_CLASS,
      actor_id: options?.actorId ?? "",
      actor_name: options?.actorName ?? "",
      title: options?.title ?? (zh ? "本人更正" : "Principal correction"),
      locator: id,
      raw_text: narrative,
      observed_at: now,
      occurred_at: now,
      fast_wake: 1,
    });

    const supKey = old.supersession_key || `edit:${factId}`;
    if (!old.supersession_key) {
      driver.prepare("UPDATE narrative_facts SET supersession_key=? WHERE fact_id=?").run(supKey, factId);
      syncFactShortTokens(driver, { fact_id: factId }, host.shortFtsOptions);
    }

    const start = validFrom ?? old.valid_from;
    if (start < old.valid_from) {
      driver
        .prepare(
          "UPDATE narrative_facts SET recorded_until=max(created_at,?),superseded_by=NULL WHERE fact_id=?"
        )
        .run(now, factId);
    }

    const replacement: CitationRef = { originalId, factId: id };
    recordFactRow(
      host,
      {
        fact_id: id,
        domain: old.domain,
        fact_kind: old.fact_kind,
        basis_kind: PRINCIPAL_BASIS_KIND,
        scope_target: old.scope_target,
        topic_key: old.topic_key,
        supersession_key: supKey,
        narrative,
        valid_from: start,
        invalid_at: old.invalid_at,
        correction_note: narrative,
        citations_json: JSON.stringify([{ originalId, quote: narrative }]),
        ...(old.preference_json != null ? { preference_json: old.preference_json } : {}),
      },
      now,
      replacement,
      factId
    );

    if (start < old.valid_from) {
      driver.prepare("UPDATE narrative_facts SET superseded_by=? WHERE fact_id=?").run(id, factId);
      host.onFactsInvalidated?.(
        [factId],
        (JSON.parse(old.citations_json) as CitationRef[]).flatMap((c) =>
          c.originalId ? [c.originalId] : []
        ),
        now,
        replacement
      );
    }
    return id;
  });
}

export const correctFactByOwner = correctFactByPrincipal;

export function undoPrincipalCorrection(host: FactMutationHost, factId: string, now = Date.now()): string[] {
  const { driver } = host;
  const zh = (host.locale ?? DEFAULT_LOCALE) === "zh-CN";
  return host.tx(() => {
    const old = driver
      .prepare("SELECT * FROM narrative_facts WHERE fact_id=? AND correction_note<>'' AND basis_kind=?")
      .get<FactRow>(factId, PRINCIPAL_BASIS_KIND);
    check(old, zh ? "更正已失效或已撤销" : "Correction has expired or was already undone");

    const current = driver
      .prepare(
        "SELECT * FROM narrative_facts WHERE domain=? AND supersession_key=? AND citations_json=? AND recorded_until IS NULL"
      )
      .all<FactRow>(old.domain, old.supersession_key, old.citations_json);
    check(current.length, zh ? "更正已失效或已撤销" : "Correction has expired or was already undone");

    const prev = driver
      .prepare(
        "SELECT * FROM narrative_facts WHERE superseded_by IN (SELECT fact_id FROM narrative_facts WHERE citations_json=? AND domain=?) AND citations_json<>?"
      )
      .all<FactRow>(old.citations_json, old.domain, old.citations_json);

    const restored: string[] = [];
    for (const row of current) {
      driver
        .prepare("UPDATE narrative_facts SET recorded_until=max(created_at,?) WHERE fact_id=?")
        .run(now, row.fact_id);
      for (const r of prev) {
        const start = Math.max(row.valid_from, r.valid_from);
        const end = Math.min(row.invalid_at ?? Infinity, r.invalid_at ?? Infinity);
        if (
          start < end &&
          isVisible(driver, r.citations_json, { domain: r.domain }) &&
          !driver
            .prepare(
              `SELECT 1 FROM json_each(?) j JOIN originals o ON o.original_id=json_extract(j.value,'$.originalId')
               WHERE o.active=0 LIMIT 1`
            )
            .get(r.citations_json)
        ) {
          restored.push(sliceFactRow(host, r, start, Number.isFinite(end) ? end : null, now));
        }
      }
    }

    const originals = (JSON.parse(old.citations_json) as CitationRef[]).flatMap((c) =>
      c.originalId ? [c.originalId] : []
    );
    const source = citedSources(driver, old.citations_json, { domain: old.domain })?.[0];
    driver
      .prepare(
        "UPDATE originals SET active=0,ingest_status='processed',metadata_json=json_set(metadata_json,'$.retiredAt',?,'$.retiredReason','withdrawn') WHERE original_id IN (SELECT value FROM json_each(?))"
      )
      .run(now, JSON.stringify(originals));
    for (const origId of originals) {
      syncOriginalShortTokens(driver, { original_id: origId, active: 0 }, host.shortFtsOptions);
    }

    const undo =
      source?.category === "agent_decision" && source.collection_state === "active"
        ? host.ingest({
            source_id: source.source_id,
            domain: old.domain,
            external_object: `undo:${factId}`,
            version_stamp: String(now),
            locator: factId,
            origin_class: PRINCIPAL_ORIGIN_CLASS,
            title: zh ? "撤销更正" : "Undo correction",
            raw_text: zh ? `已撤销对「${old.topic_key}」的更正` : `Undid correction for "${old.topic_key}"`,
            occurred_at: now,
            observed_at: now,
            fast_wake: 1,
            ingest_status: source.access_tier === "full" ? "pending" : "processed",
          })
        : undefined;

    host.onFactsInvalidated?.(
      current.map((row) => row.fact_id),
      originals,
      now,
      undo ? { originalId: undo } : undefined
    );
    return restored;
  });
}

export const undoOwnerCorrection = undoPrincipalCorrection;
