import type { DatabaseSync } from "node:sqlite";
import {
  type CandidateAliasEntry,
  type EntityAliasIndex,
  isValidSingleEmail,
  normalizeEntityKey,
  queryVerifiedVoiceSamples as loomerQueryVerifiedVoiceSamples,
  resolveEntityAliases as loomerResolveEntityAliases,
  type VerifiedAliasGroup,
} from "@loomer/core/memory";
import type { LiteDomain } from "@veloom/shared/LoomLite.js";
import { cachedNodeSqliteDriver } from "./LoomShortFts.js";
import type { Original } from "./LoomWork.js";

export {
  type CandidateAliasEntry,
  type EntityAliasIndex,
  isValidSingleEmail,
  normalizeEntityKey,
  type VerifiedAliasGroup,
};

export interface AliasResolutionScope {
  domain: LiteDomain;
  external?: boolean;
  sourceIds?: readonly string[];
  projectId?: string;
  activeSourcesOnly?: boolean;
  now?: number;
}

export function resolveEntityAliases(db: DatabaseSync, scope: AliasResolutionScope): EntityAliasIndex {
  return loomerResolveEntityAliases(cachedNodeSqliteDriver(db), scope);
}

export function queryVerifiedVoiceSamples(
  db: DatabaseSync,
  domain: LiteDomain,
  people: readonly string[],
  options?: {
    sourceIds?: readonly string[];
    maxSamples?: number;
    aliasIndex?: EntityAliasIndex;
    external?: boolean;
    now?: number;
  }
): Original[] {
  return loomerQueryVerifiedVoiceSamples(
    cachedNodeSqliteDriver(db),
    domain,
    people,
    options
  ) as unknown as Original[];
}
