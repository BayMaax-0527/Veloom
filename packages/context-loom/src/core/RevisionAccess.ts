import { authorityMap, authorizedRevision, type Binding, type Grant, type StoredRevision } from "./Contracts.js";
import type { CoreDatabase } from "./Database.js";

// A source can be selected again under the same identity before any read succeeds.
// Retain one cutoff per withdrawn identity, never a copy of the historical text. Revisions
// are append-only. New work from genuinely read pages must not inherit an old restriction.
const holdKey = "withdrawnRevisions";
function holds(db: CoreDatabase) {
  return new Map(db.get<Array<[string,number]>>("SELECT value AS data FROM meta WHERE id=?",holdKey) ?? []);
}

export function withholdHistory(db: CoreDatabase, withdrawn: Binding[]) {
  if (!withdrawn.length) return;
  const ids = [...authorityMap(withdrawn).values()];
  const rows = db.sql.prepare(`SELECT a.value AS authority, max(v.rowid) AS cutoff
    FROM revisions v, json_each(v.data,'$.authorities') a
    WHERE a.value IN (SELECT value FROM json_each(?)) GROUP BY a.value`).all(JSON.stringify(ids));
  if (!rows.length) return;
  const held = holds(db);
  for (const row of rows) held.set(String(row.authority), Number(row.cutoff));
  db.set(holdKey,[...held]);
}

// An empty final page is valid. No page, an unfinished cursor, or a later reader failure
// must not count. Only accept the final S0 receipt AND the corresponding final coverage row.
export function confirmedSources(db: CoreDatabase, grant: Grant): ReadonlySet<string> {
  const confirmed = db.sql.prepare(`SELECT r.source FROM receipts r JOIN coverage c ON c.id=r.source
    WHERE json_extract(r.data,'$.run')=? AND json_extract(r.data,'$.complete')=1
      AND json_extract(r.data,'$.next')='' AND json_extract(c.data,'$.status')='complete'
      AND json_extract(c.data,'$.until')=?
      AND json_extract(c.data,'$.fingerprint')=json_extract(r.data,'$.fingerprint')`).all(grant.runId,grant.asOf);
  return new Set(confirmed.map(r => String(r.source)));
}

function renewed(db: CoreDatabase, confirmed: ReadonlySet<string>) {
  const held = holds(db);
  if (!held.size || !confirmed.size) return [];
  const current = authorityMap(db.auth.bindings.filter(b => confirmed.has(b.source)));
  return [...current.values()].filter(id => held.has(id));
}

export function releaseHistory(db: CoreDatabase, confirmed: ReadonlySet<string>) {
  const pending = renewed(db,confirmed);
  if (!pending.length) return;
  const held = holds(db);
  for (const id of pending) held.delete(id);
  db.set(holdKey,[...held]);
}

export function dependsOnRenewal(db: CoreDatabase, matter: string, confirmed: ReadonlySet<string>) {
  const ids = renewed(db,confirmed);
  if (!ids.length) return false;
  const related = db.sql.prepare(`SELECT 1 FROM revisions v, json_each(v.data,'$.authorities') a
    WHERE v.matter=? AND a.value IN (SELECT value FROM json_each(?)) LIMIT 1`);
  return !!related.get(matter,JSON.stringify(ids));
}

/** External reads and backups pass no proofs. Only a live run may prepare a new version
 * from just-verified sources before that version and its renewed access commit together. */
export function readableRevision(db: CoreDatabase, confirmed?: ReadonlySet<string>) {
  const current = authorityMap(db.auth.bindings);
  const held = holds(db);
  if (confirmed) {
    for (const [source,authority] of current) if (confirmed.has(source)) held.delete(authority);
  }
  const position = held.size ? db.sql.prepare("SELECT rowid FROM revisions WHERE matter=? AND revision=?") : null;
  return (v: StoredRevision) => {
    if (!authorizedRevision(v,current)) return false;
    if (!position) return true;
    const limit = v.authorities.reduce((max, id) => Math.max(max, held.get(id) ?? 0),0);
    return !limit || Number(position.get(v.id,v.revision)?.rowid) > limit;
  };
}
