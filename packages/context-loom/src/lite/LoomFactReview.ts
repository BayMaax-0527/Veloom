import type { DatabaseSync } from "node:sqlite";
import type { LiteDomain } from "@veloom/shared/LoomLite.js";
import { citedSources } from "./LoomSearch.js";
import type { Fact } from "./LoomWork.js";

export function reviewable(
  db: DatabaseSync,
  row: Pick<Fact, "citations_json" | "domain">,
  sourceIds?: readonly string[]
) {
  return (
    citedSources(db, row.citations_json, { domain: row.domain, external: true, sourceIds })?.every(
      (s) => s.collection_state === "active"
    ) === true
  );
}

// Walk idx_facts_review in due order. Apply the limit only after checking every
// dependency (including indirect fact references), both for wake and for dispatch.
function* visibleReviews(db: DatabaseSync, cutoff: number, domain?: LiteDomain) {
  const rows = db
    .prepare(
      "SELECT * FROM narrative_facts WHERE recorded_until IS NULL AND review_at IS NOT NULL AND review_at<=? AND (? IS NULL OR domain=?) ORDER BY review_at,rowid"
    )
    .iterate(cutoff, domain ?? null, domain ?? null);
  for (const row of rows) {
    const fact = row as unknown as Fact;
    if (reviewable(db, fact)) yield fact;
  }
}

export function nextVisibleFactReview(db: DatabaseSync): number {
  for (const fact of visibleReviews(db, Infinity)) return fact.review_at!;
  return Infinity;
}

export function dueFacts(db: DatabaseSync, domain: LiteDomain, now: number) {
  const facts: Fact[] = [];
  for (const fact of visibleReviews(db, now, domain)) {
    facts.push(fact);
    if (facts.length === 100) break;
  }
  return facts;
}

// Voice samples are dependencies for removal, clearing and access checks, but
// pausing collection of examples does not invalidate independently timed work.
export function activeEvidence(db: DatabaseSync, row: Pick<Fact, "domain" | "citations_json">) {
  const scope = { domain: row.domain };
  const sources = citedSources(db, row.citations_json, scope);
  if (!sources || sources.some((s) => s.collection_state === "restored")) return false;
  if (sources.every((s) => s.collection_state === "active")) return true;
  const evidence = JSON.parse(row.citations_json).filter((r: { use?: string }) => r.use !== "voice");
  return (
    evidence.length > 0 &&
    citedSources(db, JSON.stringify(evidence), scope)?.every((s) => s.collection_state === "active") === true
  );
}
