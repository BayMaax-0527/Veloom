import {
  type CitationRef,
  type FactRow,
  type Namespace,
  normalizeNamespace,
} from "../storage/MemoryPrimitives.js";
import type { SyncSqliteDriver } from "../storage/SyncSqliteDriver.js";
import { citedSources } from "./EvidenceScope.js";

/**
 * Compute the next review timestamp for a fact from its valid-time boundaries and optional `review_json.verifyAt`.
 */
export function nextFactReview(
  from: number,
  until: number | null,
  now: number,
  reviewJson?: string | null
): number | null {
  let verifyAt: unknown = null;
  if (reviewJson) {
    try {
      verifyAt = (JSON.parse(reviewJson) as { verifyAt?: unknown }).verifyAt;
    } catch {
      verifyAt = null;
    }
  }
  return (
    [from, until, verifyAt]
      .filter(
        (t): t is number =>
          typeof t === "number" && Number.isSafeInteger(t) && t > now && (until === null || t <= until)
      )
      .sort((a, b) => a - b)[0] ?? null
  );
}

/**
 * Check whether every cited source of a fact is externally visible and currently `"active"`.
 */
export function reviewable(
  driver: SyncSqliteDriver,
  row: Pick<FactRow, "citations_json" | "domain">,
  sourceIds?: readonly string[]
): boolean {
  return (
    citedSources(driver, row.citations_json, { domain: row.domain, external: true, sourceIds })?.every(
      (s) => s.collection_state === "active"
    ) === true
  );
}

function* visibleReviews(
  driver: SyncSqliteDriver,
  cutoff: number,
  domain?: Namespace
): IterableIterator<FactRow> {
  const ns = domain !== undefined ? normalizeNamespace(domain) : null;
  const rows = driver
    .prepare(
      "SELECT * FROM narrative_facts WHERE recorded_until IS NULL AND review_at IS NOT NULL AND review_at<=? AND (? IS NULL OR domain=?) ORDER BY review_at,rowid"
    )
    .iterate<FactRow>(cutoff, ns, ns);
  for (const fact of rows) {
    if (reviewable(driver, fact)) yield fact;
  }
}

export function nextVisibleFactReview(driver: SyncSqliteDriver, domain?: Namespace): number {
  for (const fact of visibleReviews(driver, Infinity, domain)) {
    return fact.review_at!;
  }
  return Infinity;
}

export function dueFacts(driver: SyncSqliteDriver, domain: Namespace, now: number, limit = 100): FactRow[] {
  const facts: FactRow[] = [];
  for (const fact of visibleReviews(driver, now, domain)) {
    facts.push(fact);
    if (facts.length >= limit) break;
  }
  return facts;
}

/**
 * Check whether a row's non-voice evidence sources are active (not paused, removed, or unverified restored).
 * Voice samples are dependencies for removal, clearing, and access checks, but pausing example collection
 * does not invalidate independently timed records.
 */
export function activeEvidence(
  driver: SyncSqliteDriver,
  row: Pick<FactRow, "domain" | "citations_json">
): boolean {
  const scope = { domain: row.domain };
  const sources = citedSources(driver, row.citations_json, scope);
  if (!sources || sources.some((s) => s.collection_state === "restored")) return false;
  if (sources.every((s) => s.collection_state === "active")) return true;
  let refs: CitationRef[];
  try {
    refs = JSON.parse(row.citations_json) as CitationRef[];
  } catch {
    return false;
  }
  const evidence = refs.filter((r) => r.use !== "voice");
  return (
    evidence.length > 0 &&
    citedSources(driver, JSON.stringify(evidence), scope)?.every((s) => s.collection_state === "active") ===
      true
  );
}
