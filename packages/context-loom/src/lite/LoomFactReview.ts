import type { DatabaseSync } from "node:sqlite";
import {
  activeEvidence as loomerActiveEvidence,
  dueFacts as loomerDueFacts,
  nextVisibleFactReview as loomerNextVisibleFactReview,
  reviewable as loomerReviewable,
} from "@loomer/core/memory";
import type { LiteDomain } from "@veloom/shared/LoomLite.js";
import { cachedNodeSqliteDriver } from "./LoomShortFts.js";
import type { Fact } from "./LoomWork.js";

export function reviewable(
  db: DatabaseSync,
  row: Pick<Fact, "citations_json" | "domain">,
  sourceIds?: readonly string[]
): boolean {
  return loomerReviewable(cachedNodeSqliteDriver(db), row, sourceIds);
}

export function nextVisibleFactReview(db: DatabaseSync): number {
  return loomerNextVisibleFactReview(cachedNodeSqliteDriver(db));
}

export function dueFacts(db: DatabaseSync, domain: LiteDomain, now: number): Fact[] {
  return loomerDueFacts(cachedNodeSqliteDriver(db), domain, now) as unknown as Fact[];
}

export function activeEvidence(db: DatabaseSync, row: Pick<Fact, "domain" | "citations_json">): boolean {
  return loomerActiveEvidence(cachedNodeSqliteDriver(db), row);
}
