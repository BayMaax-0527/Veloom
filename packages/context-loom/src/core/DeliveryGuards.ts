import { check, hash } from "./Contracts.js";
import type { CoreDatabase } from "./Database.js";
import type { DeliveryMaterial } from "./DeliveryMaterial.js";

const prefix = "deliveryGuard:v1:";
const trail = "deliveryTrail:";
const digest = /^[0-9a-f]{64}$/;
type Action = Pick<DeliveryMaterial, "action" | "output" | "destination">;

// Domain separation keeps even the opaque receipt identifiers out of recovery.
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

// The permit is irreversible even if no outcome made it back. An interrupted
// claim is conservatively unknown, as it is on normal writer recovery.
function pendingGuards(db: CoreDatabase, versions?: readonly number[], cutoff?: string, handover = false) {
  const selected = versions
    ? ` AND (json_extract(value,'$.item.id'),json_extract(value,'$.item.revision')) IN
    (SELECT matter,revision FROM revisions WHERE rowid IN (SELECT value FROM json_each(?)))`
    : "";
  const status = cutoff
    ? "id GLOB 'delivery:*' AND json_extract(value,'$.status')='verified' AND json_extract(value,'$.updatedAt')<?"
    : `(id GLOB 'delivery:*' OR id GLOB 'deliveryTrail:*')
     AND json_extract(value,'$.status') IN ('attempting','unknown','accepted','verified')`;
  const values = versions ? [JSON.stringify(versions)] : cutoff ? [cutoff] : [];
  const rows = db.sql.prepare("SELECT id,value FROM meta WHERE " + status + selected).iterate(...values);
  const guards = new Set<string>();
  for (const row of rows) {
    const id = String(row.id);
    const item = JSON.parse(String(row.value));
    const archived = id.startsWith(trail);
    const action = archived ? id.slice(trail.length) : item.action;
    const copy = archived ? item.copy : hash(item.output, item.destination);
    for (const k of deliveryKeys(action, copy)) guards.add(k);
    if (
      handover &&
      !archived &&
      ["attempting", "unknown", "accepted"].includes(item.status) &&
      digest.test(item.destination)
    )
      guards.add(hash("prior-unresolved", item.destination));
  }
  return [...guards];
}

/** Snapshot carries denial keys only. No receipt, authorization or source data. */
export function deliveryGuards(db: CoreDatabase, handover = false): string[] {
  const guards = new Set(pendingGuards(db, undefined, undefined, handover));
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

/** Inside erasure, before deleting the scoped versions and their receipt rows. */
export function retainClearedDeliveries(db: CoreDatabase, versionsToClear: readonly number[]) {
  if (versionsToClear.length) restoreDeliveryGuards(db, pendingGuards(db, versionsToClear));
}

/** Unresolved actions already have their own trail. A verified result loses
 * its history label after 31 days but must still prevent a duplicate. */
export function retainVerifiedDeliveries(db: CoreDatabase, cutoff: string) {
  restoreDeliveryGuards(db, pendingGuards(db, undefined, cutoff));
}
