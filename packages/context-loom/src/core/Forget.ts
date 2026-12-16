import { DatabaseSync } from "node:sqlite";
import { closeSync, openSync } from "node:fs";
import type { CoreDocument } from "../../../shared/src/LoomCoreTypes.js";
import {
  authorityMap,
  check,
  clearIdentity,
  date,
  hash,
  key,
  unique,
  type Authorization,
  type Binding,
  type Original,
  type StoredOriginal,
  type StoredRevision,
} from "./Contracts.js";
import type { CoreDatabase } from "./Database.js";
import { readableRevision, withdrawnScopes } from "./RevisionAccess.js";
import { libraryVersionImpact, sealedItems } from "./Snapshot.js";

import { retainClearedDeliveries } from "./DeliveryGuards.js";
import { archivedImpact } from "./LibraryArchive.js";
import { eraseLibrary, libraryClearSet, packLibrary } from "./LibraryBackup.js";
import { clearDuties } from "./Duties.js";
export type ClearImpact = {
  revision: number;
  sources: string[];
  originals: number;
  matters: number;
  versions: number;
  notes: number;
  withheld: number;
  library: ReturnType<typeof libraryVersionImpact>["counts"];
  seal: string;
};
export interface ForgetWire {
  impact(sources: string[], revision: number, saveTo?: string, expectedSeal?: string): Promise<ClearImpact>;
  forget(authorization: Authorization, impact: ClearImpact): Promise<void>;
  resetClear(source: string, revision: number): Promise<void>;
}

const prefix = "clear:v1:";
const recentCalendar = "clearedCalendarCandidates:";
const day = 86400000;
export function trimWatermarks(db: CoreDatabase, now: number, withdrawn: Binding[] = []) {
  for (const name of [prefix, recentCalendar])
    db.run("DELETE FROM meta WHERE id GLOB ? AND json_extract(value,'$.until')<?", name + "*", now);
  // A mode change revokes the previous grant before the user can choose Clear. Retain
  // only expiry-bounded hashes for that case. These never suppress a read on a plain removal.
  for (const b of withdrawn)
    if (b.category === "calendar") {
      const events = eventMarkers(db, [b], now, calendarCandidates(db, b));
      if (events.length) db.set(recentCalendar + clearIdentity(b), { until: events[0][3], events });
    }
}

const versionRows =
  "SELECT v.rowid AS rid,v.data,m.state,m.revision AS head FROM revisions v " +
  "JOIN matters m ON m.id=v.matter WHERE EXISTS (SELECT 1 FROM json_each(v.data,'$.authorities') a " +
  "WHERE a.value IN (SELECT value FROM json_each(?))) ORDER BY v.matter,v.revision";
const noteRows =
  "SELECT id,value FROM meta WHERE id GLOB 'memory:v1:entry:*' " +
  "AND EXISTS (SELECT 1 FROM json_each(meta.value,'$.authorities') a WHERE a.value IN (SELECT value FROM json_each(?))) ORDER BY id";

function selected(db: CoreDatabase, sources: string[], revision: number) {
  const auth = db.auth;
  const bindings = auth.bindings.filter((b) => sources.includes(b.source));
  check(
    auth.revision === revision && sources.length && bindings.length === sources.length,
    "该来源的授权已改变"
  );
  const scopes = new Set(bindings.map(clearIdentity));
  check(
    scopes.size === 1 &&
      !auth.bindings.some((b) => scopes.has(clearIdentity(b)) && !sources.includes(b.source)),
    "请同时核对同一来源的其他名称和读取范围"
  );
  const tags = new Set(authorityMap(bindings).values());
  for (const [tag, scope] of withdrawnScopes(db)) if (scopes.has(scope)) tags.add(tag);
  const ids = JSON.stringify(sources);
  const labels = JSON.stringify([...tags]);
  const matched = new Set<string>();
  const versionsToClear: number[] = [],
    versionsToCopy: number[] = [];
  const deletedHeads = new Set<string>(),
    readableHeads = new Set<string>();
  const readable = readableRevision(db);
  for (const row of db.sql.prepare(versionRows).iterate(labels)) {
    const item: StoredRevision = JSON.parse(String(row.data));
    matched.add(item.id);
    versionsToClear.push(Number(row.rid));
    if (row.head === item.revision) deletedHeads.add(item.id);
    if (row.state !== "restricted" && readable(item)) {
      versionsToCopy.push(Number(row.rid));
      if (row.head === item.revision) readableHeads.add(item.id);
    }
  }
  const mirrors = db.sql
    .prepare(
      "SELECT DISTINCT d.matter FROM dependencies d " +
        "JOIN originals o ON o.id=d.origin WHERE o.source IN (SELECT value FROM json_each(?)) ORDER BY d.matter"
    )
    .all(ids)
    .map((r) => String(r.matter))
    .filter((id) => !deletedHeads.has(id));
  for (const id of mirrors) matched.add(id);
  // An unverified import can have the same matter id as an independent local head.
  // Never let a sealed entry or its annotations nominate a local row for deletion.
  const sealed = sealedItems(db).filter(
    (item) =>
      item.clearScopes?.some((k) => scopes.has(k)) ||
      item.history.some((v) => v.authorities.some((a) => tags.has(a)))
  );
  const all = JSON.stringify([...matched]);
  const heads = db.sql
    .prepare(
      "SELECT id,revision,basis,state FROM matters WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id"
    )
    .all(all);
  const rows = db.sql
    .prepare("SELECT id FROM originals WHERE source IN (SELECT value FROM json_each(?)) ORDER BY id")
    .all(ids);
  const notes = db.sql.prepare(noteRows).all(labels);
  const authorized = new Set(authorityMap(auth.bindings).values());
  const allowedNotes = notes.filter((r) => {
    const note = JSON.parse(String(r.value)) as { authorities: string[] };
    return note.authorities.every((tag) => authorized.has(tag));
  });
  check(notes.length === allowedNotes.length, "记忆授权已变化，请重新检查");
  const noteIds = JSON.stringify(notes.map((r) => r.id));
  const archive = archivedImpact(db, scopes, tags);
  const past = archive.reduce((n, v) => n + v.item.entry.history.length, 0);
  const versions = past + versionsToClear.length + sealed.reduce((n, e) => n + e.history.length, 0);
  const withheld = versions - versionsToCopy.length - past;
  const matters = archive.length + unique([...matched, ...sealed.map((e) => e.id)]).length;
  // A cancelled reader changes generation, not content. Authorization, version numbers, original
  // IDs and scoped memories identify all the data affected by this operation.
  const library = libraryClearSet(db, bindings);
  const documents = libraryVersionImpact(db, library.copy, {
    local: library.matched.map((h) => h.id),
    sealed: library.sealed.map((r) => String(r.id)),
  });
  const seal = hash(
    auth,
    sources,
    rows,
    heads,
    sealed,
    archive,
    notes,
    versionsToClear,
    versionsToCopy,
    mirrors,
    library,
    documents.seal
  );
  return {
    ids,
    all,
    sealed,
    archive,
    library,
    readableHeads,
    noteIds,
    versionsToClear,
    versionsToCopy,
    deletedHeads,
    mirrors,
    impact: {
      revision,
      sources,
      originals: rows.length,
      matters,
      versions,
      notes: notes.length,
      withheld,
      library: documents.counts,
      seal,
    },
  };
}

/** A detached SQLite recovery record may contain readable user edits. No sealed body,
 * withdrawn history, credentials or grants leave the worker. The host trashes it before
 * requesting the destructive transaction. It is never automatically imported. */
export function sourceImpact(
  db: CoreDatabase,
  sources: string[],
  revision: number,
  saveTo?: string,
  expectedSeal?: string
) {
  const { ids, impact, archive, library, readableHeads, versionsToCopy, noteIds } = selected(
    db,
    sources,
    revision
  );
  if (!saveTo) return impact;
  check(expectedSeal === undefined || expectedSeal === impact.seal, "确认期间资料已有变化，请重新检查");
  closeSync(openSync(saveTo, "wx", 0o600));
  const copy = new DatabaseSync(saveTo);
  try {
    copy.exec("BEGIN; CREATE TABLE records(kind TEXT NOT NULL, data TEXT NOT NULL) STRICT");
    const insert = copy.prepare("INSERT INTO records VALUES(?,?)");
    const collect = (kind: string, sql: string, values: string) => {
      for (const r of db.sql.prepare(sql).iterate(values)) insert.run(kind, r.data);
    };
    const visible = JSON.stringify([...readableHeads]);
    collect(
      "version",
      "SELECT data FROM revisions WHERE rowid IN (SELECT value FROM json_each(?))",
      JSON.stringify(versionsToCopy)
    );
    collect("document", "SELECT data FROM matters WHERE id IN (SELECT value FROM json_each(?))", visible);
    collect("original", "SELECT data FROM originals WHERE source IN (SELECT value FROM json_each(?))", ids);
    collect("note", "SELECT value data FROM meta WHERE id IN (SELECT value FROM json_each(?))", noteIds);
    for (const v of archive) insert.run("historicalJudgment", JSON.stringify(v.item));
    for (const doc of packLibrary(db, new Set(library.copy)))
      insert.run("memoryDocument", JSON.stringify(doc));
    insert.run("selection", JSON.stringify(impact));
    copy.exec("COMMIT");
    check(copy.prepare("PRAGMA quick_check").get()?.quick_check === "ok", "无法核实清除前的恢复副本");
  } finally {
    copy.close();
  }
  return impact;
}

// A recurring or future event can be signed as observed "now" even if it was never edited.
// Compare opaque event properties across reads, including a switch to or from busy-only mode.
// Keep no title, participant, path, URL, credential or original id in the erasure markers.
type EventMarker = [signature: string, content: string, busy: boolean, expires: number];
type Watermark = { at: number; until: number; events?: EventMarker[] };
const watermark = (db: CoreDatabase, b: Binding) =>
  db.get<Watermark>("SELECT value data FROM meta WHERE id=?", prefix + clearIdentity(b));
const busy = (b: Binding) => b.localOnly ?? b.domain === "personal";
const signature = (o: Original) => key(o.object, o.calendar, o.stamp?.split(":")[1]);
const calendarLimit = 4096;
const calendarCandidates = (db: CoreDatabase, b: Binding) =>
  db.get<{ events: EventMarker[] }>(
    "SELECT value data FROM meta WHERE id=?",
    recentCalendar + clearIdentity(b)
  )?.events ?? [];

function eventMarkers(db: CoreDatabase, bindings: Binding[], at: number, prior: EventMarker[]) {
  const events = new Map<string, EventMarker>();
  for (const row of prior) if (row[3] >= at) events.set(row[0], row);
  for (const b of bindings) {
    for (const row of db.sql
      .prepare("SELECT data FROM originals WHERE source=? AND active=1")
      .iterate(b.source)) {
      const o: StoredOriginal = JSON.parse(String(row.data));
      if (!o.calendar) continue;
      const id = signature(o);
      if (busy(b) && events.get(id)?.[2] === false) continue;
      const expires = Math.min(at + 405 * day, Math.max(at, date(o.calendar.end)) + 30 * day);
      events.set(id, [id, key(o.text), busy(b), expires]);
    }
  }
  return [...events.values()].sort((a, b) => b[3] - a[3]).slice(0, calendarLimit);
}

function saveWatermark(db: CoreDatabase, bindings: Binding[], now: number) {
  const first = bindings[0];
  const prior = watermark(db, first);
  const at = Math.max(now, prior?.at ?? now);
  const next: Watermark = { at, until: at + 30 * day };
  if (first.category === "calendar") {
    next.events = eventMarkers(db, bindings, at, [
      ...(prior?.events ?? []),
      ...calendarCandidates(db, first),
    ]);
    db.run("DELETE FROM meta WHERE id=?", recentCalendar + clearIdentity(first));
    next.until = Math.max(at + 37 * day, next.events[0]?.[3] ?? 0);
  }
  if (first.category === "cli" || first.category === "mcp")
    db.set("taskClearedAt:" + clearIdentity(first), at);
  if (first.category === "capture") db.set("captureClearedAt", at);
  db.set(prefix + clearIdentity(first), next);
}

export function clearWatermarkAt(db: CoreDatabase, b: Binding): number | undefined {
  const saved = watermark(db, b);
  if (saved?.at) return saved.at;
  const legacy = db.get<number>(
    "SELECT value AS data FROM meta WHERE id=?",
    "forget:" + key(b.source, b.fingerprint)
  );
  return typeof legacy === "number" && Number.isFinite(legacy) ? legacy : undefined;
}

export function resetClearWatermark(db: CoreDatabase, source: string, revision: number) {
  db.tx(() => {
    const auth = db.auth;
    check(auth.revision === revision, "该来源的授权已改变，请刷新后再试");
    const target = auth.bindings.find((b) => b.source === source);
    check(target, "该来源尚未授权，无法重置清除记录");
    const cid = clearIdentity(target);
    const matched = auth.bindings.filter((b) => clearIdentity(b) === cid);
    db.run("DELETE FROM meta WHERE id=?", prefix + cid);
    db.run("DELETE FROM meta WHERE id=?", recentCalendar + cid);
    db.run("DELETE FROM meta WHERE id=?", "taskClearedAt:" + cid);
    for (const b of matched) {
      db.run("DELETE FROM meta WHERE id=?", "forget:" + key(b.source, b.fingerprint));
      if (b.category === "capture") db.run("DELETE FROM meta WHERE id=?", "captureClearedAt");
      db.run("DELETE FROM coverage WHERE id=?", b.source);
    }
  });
}

/** One lookup per input page. A binding's authorization fingerprint is deliberately
 * narrower than its erasure scope. A new or changed source must still be authorized. */
export function clearedInput(db: CoreDatabase, b: Binding) {
  const saved = watermark(db, b);
  const cutoff =
    saved?.at ??
    db.get<number>("SELECT value AS data FROM meta WHERE id=?", "forget:" + key(b.source, b.fingerprint)) ??
    -Infinity;
  const events = new Map((saved?.events ?? []).map((e) => [e[0], e]));
  const tasks = db.get<number>(
    "SELECT value AS data FROM meta WHERE id=?",
    "taskClearedAt:" + clearIdentity(b)
  );
  return (o: Original) => {
    if (
      date(o.when) <= cutoff ||
      (o.taskState && tasks && (!o.taskState.updated || date(o.taskState.updated) <= tasks))
    )
      return true;
    if (!saved || !o.calendar) return false;
    const earlier = events.get(signature(o));
    if (earlier && (earlier[2] !== busy(b) || earlier[1] === key(o.text))) return true;
    const modified = Number(o.stamp?.match(/^ics2:\d+:(\d+):/)?.[1]);
    return modified > 0 && modified <= cutoff;
  };
}

export function forgetInTransaction(
  db: CoreDatabase,
  removed: Binding[],
  expected: ClearImpact,
  now: number
) {
  check(
    db.sql.isTransaction &&
      expected.sources.length === removed.length &&
      expected.sources.every((s) => removed.some((b) => b.source === s)),
    "清除范围不匹配"
  );
  const { ids, all, impact, sealed, archive, library, versionsToClear, deletedHeads, noteIds, mirrors } =
    selected(db, expected.sources, expected.revision);
  check(impact.seal === expected.seal, "确认期间资料已有变化，请重新检查");
  saveWatermark(db, removed, now);
  for (const id of [...deletedHeads, ...mirrors]) {
    clearDuties(db, id);
    db.run("DELETE FROM library_uses WHERE context=?", id);
    db.run("DELETE FROM meta WHERE id=?", "libraryChoices:" + id);
  }
  eraseLibrary(db, library);
  for (const v of archive) db.run("DELETE FROM meta WHERE id=?", v.id);
  retainClearedDeliveries(db, versionsToClear);
  const versionIds = JSON.stringify(versionsToClear);
  // Remove only attempts for explicitly forgotten versions, before their identity
  // disappears. A later receipt or rollover must not revive a cleared history label.
  db.run(
    "DELETE FROM meta WHERE (id GLOB 'delivery:*' OR id GLOB 'deliveryTrail:*') AND " +
      "(json_extract(value,'$.item.id'),json_extract(value,'$.item.revision')) IN " +
      "(SELECT matter,revision FROM revisions WHERE rowid IN (SELECT value FROM json_each(?)))",
    versionIds
  );
  db.run(
    "DELETE FROM requests WHERE (matter,revision) IN " +
      "(SELECT matter,revision FROM revisions WHERE rowid IN (SELECT value FROM json_each(?)))",
    versionIds
  );
  db.run("DELETE FROM revisions WHERE rowid IN (SELECT value FROM json_each(?))", versionIds);
  db.run("DELETE FROM meta WHERE id IN (SELECT value FROM json_each(?))", noteIds);
  const withdrawn = JSON.stringify([...deletedHeads]);
  db.run(
    "DELETE FROM dependencies WHERE matter IN (SELECT value FROM json_each(?)) OR " +
      "origin IN (SELECT id FROM originals WHERE source IN (SELECT value FROM json_each(?)))",
    withdrawn,
    ids
  );
  db.run(
    "DELETE FROM matters WHERE id IN (SELECT value FROM json_each(?)) AND " +
      "NOT EXISTS(SELECT 1 FROM revisions WHERE matter=matters.id)",
    all
  );
  // Keep unrelated history under the same topic and a non-reusable revision number. With no
  // corresponding head, verifiedPrior cannot reuse a cleared body, title or edited draft.
  db.run(
    "UPDATE matters SET state='restricted',basis='',data=json_object('id',id,'revision',revision) " +
      "WHERE id IN (SELECT value FROM json_each(?))",
    withdrawn
  );
  for (const id of mirrors) {
    const doc = db.get<CoreDocument>("SELECT data FROM matters WHERE id=? AND state!='restricted'", id);
    if (!doc) continue;
    for (const ref of doc.evidence) ref.positions = [ref.locator];
    db.run("UPDATE matters SET state='pending',basis='',data=? WHERE id=?", JSON.stringify(doc), id);
  }
  db.run(
    "DELETE FROM blocks WHERE parent IN (SELECT id FROM originals WHERE source IN (SELECT value FROM json_each(?)))",
    ids
  );
  db.run("DELETE FROM originals WHERE source IN (SELECT value FROM json_each(?))", ids);
  db.run("DELETE FROM receipts WHERE source IN (SELECT value FROM json_each(?))", ids);
  db.run("DELETE FROM coverage WHERE id IN (SELECT value FROM json_each(?))", ids);
  db.run("DELETE FROM work");
  db.run(
    "UPDATE runs SET data=json_set(data,'$.issues',json_array(),'$.sources',json_array(),'$.calls',json_array())"
  );
  if (sealed.length) {
    const prior = db.meta<{ entries: { id: string }[] }>("sealed");
    db.set("sealed", {
      ...prior,
      entries: prior.entries.filter((e) => !sealed.some((removed) => removed.id === e.id)),
    });
  }
}
