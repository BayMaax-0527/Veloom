import type { CoreDocument } from "../../../shared/src/LoomCoreTypes.js";
import { authorityMap, check, date, key, type Grant } from "./Contracts.js";
import type { CoreDatabase } from "./Database.js";
import type { Journal } from "./Journal.js";
import { clearLookbacks } from "./Lookback.js";
import { expires } from "./MemoryRecall.js";
import {
  compareLatest,
  day,
  entries,
  fadedPrefix,
  forgetEntry,
  headFor,
  human,
  MAX_AUTOMATIC,
  MAX_BYTES,
  ownerKey,
  precedes,
  protectedIds,
  sameScope,
  storage,
  type Entry,
} from "./MemoryStore.js";
import { memoryEngine } from "./ModelScope.js";

const limits = {
  notices: 128,
  retiredPerRun: 120,
};

/** A withdrawn identity destroys the indexing path. Re-selecting an account cannot re-enable a stale preference. */
export function pruneMemory(db: CoreDatabase) {
  const auth = db.auth;
  const allowed = new Set(authorityMap(auth.bindings).values());
  const owner = ownerKey(auth);
  for (const item of entries(db)) {
    if (
      item.owner !== owner ||
      !item.authorities.every((a) => allowed.has(a)) ||
      (!human(item) && item.engine !== memoryEngine(auth, item.authorities))
    )
      forgetEntry(db, item);
  }
  db.run("DELETE FROM meta WHERE id='memory:v1:barrier'");
}

function compact(db: CoreDatabase, kept: Map<string, Entry>, now: number) {
  db.run("DELETE FROM meta WHERE id GLOB ? AND CAST(value AS INTEGER)<=?", fadedPrefix + "*", now);
  const all = [...kept.values()];
  for (const item of all) {
    if (expires(item, all, now) > now) continue;
    if (item.kind === "idea") {
      db.set(fadedPrefix + key(item.matter), now + 180 * day);
    }
    forgetEntry(db, item);
    kept.delete(item.id);
  }
  db.run(
    "DELETE FROM meta WHERE id IN (SELECT id FROM meta WHERE id GLOB ? ORDER BY rowid DESC LIMIT -1 OFFSET ?)",
    fadedPrefix + "*",
    limits.notices
  );
  const generated = [...kept.values()].filter((v) => !human(v)).sort(compareLatest);
  for (let count = generated.length; count > 0; count--) {
    if (count <= MAX_AUTOMATIC && storage(db).bytes <= MAX_BYTES) break;
    const item = generated[count - 1];
    forgetEntry(db, item);
    kept.delete(item.id);
  }
}

function lowValue(doc: CoreDocument, age: number) {
  if (doc.proposals.length || doc.decisions.length || !doc.evidence.length || doc.pendingStage) return false;
  if (doc.evidence.every((e) => e.type === "idea")) return age >= 90 * day;
  if (
    age < 180 * day ||
    doc.unknowns.length ||
    doc.risk ||
    doc.links.some((e) => e.relation !== "detail" && e.relation !== "support")
  )
    return false;
  return doc.evidence.every((e) => e.type === "fact" && e.quote.length <= 300);
}

/** Only expired, entirely machine-generated records without any human action may be retired.
 * Keep version rowids stable. Never compact a restricted, restored, in-flight or delivered matter. */
function retire(db: CoreDatabase, memory: Entry[], now: number) {
  const retained = protectedIds(db);
  for (const m of memory) retained.add(m.matter);
  const rows = db.sql.prepare(
    "SELECT id,data FROM matters m WHERE state='history' " +
      "AND NOT EXISTS(SELECT 1 FROM requests WHERE matter=m.id) " +
      "AND NOT EXISTS(SELECT 1 FROM revisions v WHERE v.matter=m.id AND (" +
      "json_extract(v.data,'$.author')!='model' OR json_extract(v.data,'$.fromSnapshot')=1 OR " +
      "EXISTS(SELECT 1 FROM json_each(v.data,'$.sections') s WHERE json_extract(s.value,'$.human')=1))) " +
      "AND NOT EXISTS(SELECT 1 FROM meta, json_each(meta.value,'$.entries') s WHERE meta.id='sealed' AND json_extract(s.value,'$.id')=m.id) " +
      "ORDER BY rowid"
  );
  const retired: string[] = [];
  for (const row of rows.iterate()) {
    if (retired.length >= limits.retiredPerRun) break;
    if (retained.has(String(row.id))) continue;
    const doc: CoreDocument = JSON.parse(String(row.data));
    const faded = db.sql.prepare("SELECT 1 FROM meta WHERE id=?").get(fadedPrefix + key(doc.id));
    const age = Math.max(faded ? 90 * day : 0, now - Math.max(...doc.evidence.map((e) => date(e.when))));
    if (!doc.evidence.length || !lowValue(doc, age)) continue;
    if (!headFor(db, String(row.id))) continue;
    retired.push(String(row.id));
  }
  for (const id of retired) {
    db.run("DELETE FROM dependencies WHERE matter=?", id);
    db.run("DELETE FROM work WHERE subject=? AND stage IN ('S2','S3','retry')", id);
    db.run("DELETE FROM revisions WHERE matter=?", id);
    db.run("DELETE FROM matters WHERE id=? AND state='history'", id);
  }
}

/** Invoked from Journal.finish in the SAME transaction, only after reviewed publications.
 * Reads, prompts, views, failed attempts and replay cannot increase the strength of a memory. */
export function maintainMemory(journal: Journal, grant: Grant) {
  journal.assert(grant, "S4");
  const { db } = journal;
  check(db.sql.isTransaction, "记忆维护须与本轮结果在同一事务中提交");
  const now = date(grant.asOf);
  pruneMemory(db);
  const all = new Map(entries(db).map((v) => [v.id, v]));
  compact(db, all, now);
  retire(db, [...all.values()], now);
  journal.assert(grant, "S4");
}

export function clearMemory(db: CoreDatabase) {
  clearLookbacks(db);
  const indexed = entries(db).filter((item) => item.kind !== "adopted" && item.kind !== "sent");
  for (const { id } of db.sql.prepare("SELECT id FROM matters WHERE state='current'").all()) {
    const target = headFor(db, String(id));
    if (
      !target ||
      !indexed.some(
        (item) => sameScope(item, target.scene) && (item.matter === id || precedes(item, target.scene))
      )
    )
      continue;
    db.run("UPDATE matters SET state='pending',basis='' WHERE id=?", id);
  }
  db.run("DELETE FROM meta WHERE id GLOB 'memory:v1:*'");
  db.run("DELETE FROM work WHERE stage IN ('S2','S3','S4')");
}
