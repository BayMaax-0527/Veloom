import type { DatabaseSync } from "node:sqlite";
import {
  createNodeSqliteDriver,
  ensureShortFts as loomerEnsureShortFts,
  type NodeDatabaseSyncLike,
  prepareShortFts as loomerPrepareShortFts,
  type SyncSqliteDriver,
  syncFactShortTokens as loomerSyncFactShortTokens,
  twoCharQueryToken,
} from "@loomer/core/storage";

const VELOOM_SHORT_FTS_OPTIONS = { namespace: "veloom" } as const;
const cachedDrivers = new WeakMap<DatabaseSync, SyncSqliteDriver>();

/**
 * Return a WeakMap-cached `SyncSqliteDriver` for a raw `node:sqlite` `DatabaseSync`
 * so repeated adapter calls preserve connection-local short-token FTS state.
 */
export function cachedNodeSqliteDriver(db: DatabaseSync): SyncSqliteDriver {
  let driver = cachedDrivers.get(db);
  if (!driver) {
    driver = createNodeSqliteDriver(db as unknown as NodeDatabaseSyncLike);
    cachedDrivers.set(db, driver);
  }
  return driver;
}

export { twoCharQueryToken };

export function prepareShortFts(db: DatabaseSync): boolean {
  return loomerPrepareShortFts(cachedNodeSqliteDriver(db), VELOOM_SHORT_FTS_OPTIONS);
}

export function ensureShortFts(db: DatabaseSync, terms: readonly string[]): boolean {
  return loomerEnsureShortFts(cachedNodeSqliteDriver(db), terms, VELOOM_SHORT_FTS_OPTIONS);
}

export function syncLiteFactShortTokens(db: DatabaseSync, factId: string): void {
  loomerSyncFactShortTokens(cachedNodeSqliteDriver(db), { fact_id: factId }, VELOOM_SHORT_FTS_OPTIONS);
}
