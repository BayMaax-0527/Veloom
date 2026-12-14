import type { DeliverySelection } from "../../../shared/src/LoomDelivery.js";
import { hash, iso, key, requireItem, type Authorization, type StoredRevision } from "./Contracts.js";
import type { CoreDatabase } from "./Database.js";
import type { DeliveryBasis } from "./DeliveryImpact.js";
import type { DeliveryMaterial } from "./DeliveryMaterial.js";
import { readableRevision } from "./RevisionAccess.js";
import { dayMs } from "./WindowAging.js";

type Unresolved = Pick<DeliveryMaterial, "item" | "action" | "source" | "output" | "destination"> & {
  status: "unknown" | "accepted";
  signedVersion?: string;
  basis?: DeliveryBasis;
};
type Trail = {
  item: Pick<DeliverySelection, "id" | "revision">;
  status: Unresolved["status"];
  copy: string;
  version?: string;
};
const prefix = "deliveryTrail:";
const anchor = (digest: string, source: string, sent?: string) =>
  key("receipt-version", digest, source, sent);
export const receiptCutoff = (now: number) => iso(now - 31 * dayMs);

// Bind the exact local revision and, for a reply, the same sent folder. A claim
// interrupted before permit has no delivery basis, so record this at signing.
export function signedVersion(db: CoreDatabase, m: DeliveryMaterial) {
  const version = db.get<StoredRevision>(
    "SELECT data FROM revisions WHERE matter=? AND revision=?",
    m.item.id,
    m.item.revision
  );
  return anchor(hash(requireItem(version)), m.source, m.mail && key(m.mail.sentSource));
}

function overdue(db: CoreDatabase, cutoff: string, id?: string) {
  return db.items<Unresolved>(
    "SELECT value AS data FROM meta WHERE id GLOB 'delivery:*' " +
      "AND json_extract(value,'$.updatedAt')<? AND json_extract(value,'$.status') IN ('unknown','accepted') " +
      "AND (? IS NULL OR json_extract(value,'$.item.id')=?)",
    cutoff,
    id ?? null,
    id ?? null
  );
}

function summary(e: Unresolved): Trail {
  const { id, revision } = e.item;
  // Older permits already captured the version digest. Without either proof,
  // retain the duplicate guard but never attach the result to a guessed version.
  const prior = e.basis?.index;
  const version = e.signedVersion ?? (prior?.version && anchor(prior.version, e.source, prior.sent));
  return { item: { id, revision }, status: e.status, copy: hash(e.output, e.destination), version };
}

/** Same transaction as retiring the live entries. The action is already a digest.
 * No ticket, nonce, payload, source locator, grant, signature or route can be
 * reconstructed here. Reopening or maintaining the store creates no new rows. */
export function retainUnresolved(db: CoreDatabase, cutoff: string) {
  for (const e of overdue(db, cutoff)) db.set(prefix + e.action, summary(e));
}

/** Preserve both existing duplicate predicates without a reusable request. */
export function unresolvedCopy(db: CoreDatabase, m: DeliveryMaterial) {
  return !!db.sql
    .prepare(
      "SELECT 1 FROM meta WHERE id=? OR (id GLOB 'deliveryTrail:*' " +
        "AND json_extract(value,'$.copy')=?) LIMIT 1"
    )
    .get(prefix + m.action, hash(m.output, m.destination));
}

function matches(v: StoredRevision, auth: Authorization, version: string) {
  if (v.sources.some((s) => auth.selection.paused?.includes(s))) return false;
  const digest = hash(v);
  for (const b of auth.bindings) {
    if (!v.sources.includes(b.source)) continue;
    if (b.category === "workspace" && anchor(digest, b.source) === version) return true;
    if (b.category !== "mail") continue;
    const sent = auth.bindings.filter(
      (s) =>
        s.category === "sent" &&
        s.account === b.account &&
        s.fingerprint === b.fingerprint &&
        s.domain === b.domain
    );
    if (
      sent.length === 1 &&
      !auth.selection.paused?.includes(sent[0].source) &&
      anchor(digest, b.source, key(sent[0].source)) === version
    )
      return true;
  }
  return false;
}

/** Local history label only. No executable or verifiable receipt leaves this lookup. */
export function unresolvedDeliveryRevisions(db: CoreDatabase, id: string, now?: number): Set<number> {
  const found = new Set<number>();
  const rows = db.items<Trail>(
    "SELECT value AS data FROM meta WHERE id GLOB 'deliveryTrail:*' " +
      "AND json_extract(value,'$.item.id')=? AND json_extract(value,'$.status') IN ('unknown','accepted')",
    id
  );
  // History can be opened before the first list refresh on a long-running desktop.
  if (now !== undefined) rows.push(...overdue(db, receiptCutoff(now), id).map(summary));
  if (!rows.length || !db.sql.prepare("SELECT 1 FROM matters WHERE id=? AND state!='restricted'").get(id))
    return found;
  const auth = db.auth;
  const readable = readableRevision(db);
  for (const row of rows) {
    const n = row.item.revision;
    if (!row.version || !Number.isSafeInteger(n) || found.has(n)) continue;
    const v = db.get<StoredRevision>("SELECT data FROM revisions WHERE matter=? AND revision=?", id, n);
    if (
      v &&
      v.id === id &&
      v.revision === n &&
      !("fromSnapshot" in v) &&
      readable(v) &&
      matches(v, auth, row.version)
    )
      found.add(n);
  }
  return found;
}
