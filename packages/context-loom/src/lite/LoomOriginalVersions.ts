import type { DatabaseSync } from "node:sqlite";
import {
  normalizeRetirements as loomerNormalizeRetirements,
  originalEvent as loomerOriginalEvent,
  resolveVersion as loomerResolveVersion,
  type VersionEvidence,
  validOriginalId,
} from "@loomer/core/memory";
import type { Binding } from "../core/Contracts.js";
import type { LiteOriginal } from "./LoomLiteDb.js";
import { cachedNodeSqliteDriver } from "./LoomShortFts.js";

export type { VersionEvidence };

export function validLiteOriginalId(b: Binding, row: Record<string, unknown>): boolean {
  return validOriginalId(b, row);
}

export function originalEvent(db: DatabaseSync, id: string): { id: string; observedAt: number } {
  return loomerOriginalEvent(cachedNodeSqliteDriver(db), id, "zh-CN");
}

export function normalizeRetirements(db: DatabaseSync, now = Date.now()) {
  return loomerNormalizeRetirements(cachedNodeSqliteDriver(db), now);
}

type Resolution = { id: string; insert?: LiteOriginal; gap?: string; cleared?: boolean };

export function resolveVersion(
  db: DatabaseSync,
  input: LiteOriginal,
  evidence: VersionEvidence,
  connector: boolean
): Resolution {
  return loomerResolveVersion(cachedNodeSqliteDriver(db), input, evidence, connector, "zh-CN") as Resolution;
}
