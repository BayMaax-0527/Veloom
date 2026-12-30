import { check, hash } from "./Contracts.js";
import type { CoreDatabase } from "./Database.js";
import type { DeliveryMaterial } from "./DeliveryPrimitives.js";

const prefix = "deliveryGuard:v1:";
const digest = /^[0-9a-f]{64}$/;
type Action = Pick<DeliveryMaterial, "action" | "output" | "destination">;

// Domain separation keeps opaque receipt identifiers out of recovery.
// Retain both predicates: a revised body for the same action, or the same result
// at the same destination under a newly identified request.
export function deliveryKeys(action: string, copy: string) {
  check(digest.test(action) && digest.test(copy), "执行记录缺少有效的防重依据");
  return [hash("delivery-action-v1", action), hash("delivery-copy-v1", copy)];
}

export function guardedDelivery(db: CoreDatabase, m: Action) {
  const [action, copy] = deliveryKeys(m.action, hash(m.output, m.destination));
  return !!db.sql.prepare("SELECT 1 FROM meta WHERE id IN (?,?) LIMIT 1").get(prefix + action, prefix + copy);
}

/** Snapshot carries denial keys only. No receipt, authorization or source data. */
export function deliveryGuards(db: CoreDatabase): string[] {
  const guards = new Set<string>();
  for (const row of db.sql.prepare("SELECT id FROM meta WHERE id GLOB 'deliveryGuard:v1:*'").iterate()) {
    const key = String(row.id).slice(prefix.length);
    check(digest.test(key), "执行防重标识无效");
    guards.add(key);
  }
  return [...guards].sort();
}

export function restoreDeliveryGuards(db: CoreDatabase, guards: readonly string[]) {
  check(
    db.sql.isTransaction && guards.every((k) => typeof k === "string" && digest.test(k)),
    "执行防重数据无效"
  );
  if (!guards.length) return;
  const insert = db.sql.prepare("INSERT OR IGNORE INTO meta VALUES(?,'1')");
  for (const k of guards) insert.run(prefix + k);
}
