import {
  authorityMap,
  authorizedRevision,
  clearIdentity,
  type Binding,
  type Grant,
  type StoredRevision,
} from "./Contracts.js";
import type { CoreDatabase } from "./Database.js";

// A source can be selected again under the same identity before any read succeeds.
// Retain one cutoff per withdrawn identity, never a copy of the historical text. Revisions
// are append-only. New work from genuinely read pages must not inherit an old restriction.
const holdKey = "withdrawnRevisions";
const scopeKey = "withdrawnScopes";
export const withdrawnScopes = (db: CoreDatabase) =>
  new Map(db.get<[string, string][]>("SELECT value data FROM meta WHERE id=?", scopeKey) ?? []);
function holds(db: CoreDatabase) {
  return new Map(db.get<Array<[string, number]>>("SELECT value AS data FROM meta WHERE id=?", holdKey) ?? []);
}

export function withholdHistory(db: CoreDatabase, withdrawn: Binding[]) {
  if (!withdrawn.length) return;
  const tags = authorityMap(withdrawn);
  const added = new Set(tags.values());
  const held = holds(db);
  const scopes = withdrawnScopes(db);
  for (const b of withdrawn) scopes.set(tags.get(b.source)!, clearIdentity(b));
  const ids = [...new Set([...added, ...held.keys(), ...scopes.keys()])];
  const rows = db.sql
    .prepare(`SELECT a.value AS authority, max(v.rowid) AS cutoff
    FROM revisions v, json_each(v.data,'$.authorities') a
    WHERE a.value IN (SELECT value FROM json_each(?)) GROUP BY a.value`)
    .all(JSON.stringify(ids));
  // Explicit clears can remove the last version under an earlier name. Prune its markers in
  // the same transaction. Do not extend a hold on unrelated or already renewed versions.
  const used = new Map(rows.map((r) => [String(r.authority), Number(r.cutoff)]));
  for (const [tag, cutoff] of used) if (added.has(tag)) held.set(tag, cutoff);
  for (const [id, values] of [
    [holdKey, [...held]],
    [scopeKey, [...scopes]],
  ] as const) {
    const keep = values.filter(([tag]) => used.has(tag));
    if (keep.length) db.set(id, keep);
    else db.run("DELETE FROM meta WHERE id=?", id);
  }
}

// An empty final page is valid. No page, an unfinished cursor, or a later reader failure
// must not count. Only accept the final S0 receipt AND the corresponding final coverage row.
export function confirmedSources(db: CoreDatabase, grant: Grant): ReadonlySet<string> {
  const confirmed = db.sql
    .prepare(`SELECT r.source FROM receipts r JOIN coverage c ON c.id=r.source
    WHERE json_extract(r.data,'$.run')=? AND json_extract(r.data,'$.complete')=1
      AND json_extract(r.data,'$.next')='' AND json_extract(c.data,'$.status')='complete'
      AND json_extract(c.data,'$.until')=?
      AND json_extract(c.data,'$.fingerprint')=json_extract(r.data,'$.fingerprint')`)
    .all(grant.runId, grant.asOf);
  return new Set(confirmed.map((r) => String(r.source)));
}

function renewed(db: CoreDatabase, confirmed: ReadonlySet<string>) {
  const held = holds(db);
  if (!held.size || !confirmed.size) return [];
  const current = authorityMap(db.auth.bindings.filter((b) => confirmed.has(b.source)));
  return [...current.values()].filter((id) => held.has(id));
}

export function releaseHistory(db: CoreDatabase, confirmed: ReadonlySet<string>) {
  const pending = renewed(db, confirmed);
  if (!pending.length) return;
  const held = holds(db);
  for (const id of pending) held.delete(id);
  db.set(holdKey, [...held]);
}

export function dependsOnRenewal(db: CoreDatabase, matter: string, confirmed: ReadonlySet<string>) {
  const ids = renewed(db, confirmed);
  if (!ids.length) return false;
  const related = db.sql.prepare(`SELECT 1 FROM revisions v, json_each(v.data,'$.authorities') a
    WHERE v.matter=? AND a.value IN (SELECT value FROM json_each(?)) LIMIT 1`);
  return !!related.get(matter, JSON.stringify(ids));
}

/** External reads and backups pass no proofs. Only a live run may prepare a new version
 * from just-verified sources before that version and its renewed access commit together. */
export function readableRevision(db: CoreDatabase, confirmed?: ReadonlySet<string>) {
  const auth = db.auth;
  // Pausing keeps local history readable. Only a live analysis must exclude its notes and rulings.
  const current = authorityMap(
    auth.bindings.filter((b) => !confirmed || !auth.selection.paused?.includes(b.source))
  );
  const held = holds(db);
  if (confirmed) {
    for (const [source, authority] of current) if (confirmed.has(source)) held.delete(authority);
  }
  const position = held.size
    ? db.sql.prepare("SELECT rowid FROM revisions WHERE matter=? AND revision=?")
    : null;
  return (v: StoredRevision) => {
    if (!authorizedRevision(v, current)) return false;
    if (!position) return true;
    const limit = v.authorities.reduce((max, id) => Math.max(max, held.get(id) ?? 0), 0);
    return !limit || Number(position.get(v.id, v.revision)?.rowid) > limit;
  };
}
