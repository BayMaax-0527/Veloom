import type { CoreDocument, DocumentReference } from "../../../shared/src/LoomCoreTypes.js";
import { clearDuties } from "./Duties.js";
import { authorityMap, check, hash, unique } from "./Contracts.js";
import type { CoreDatabase } from "./Database.js";
import type { Journal } from "./Journal.js";
import { asReference, type Paragraph, readableHeads, signature } from "./LibraryStorage.js";
import { offerAfterEdit, readingForEdit } from "./MatterRecheck.js";

export function currentReferences(db: CoreDatabase, refs?: DocumentReference[], run?: number) {
  if (!refs?.length) return false;
  const ids = new Set(refs.map((r) => r.id));
  const heads = readableHeads(db, undefined, true, run).filter((h) => h.state === "current" && ids.has(h.id));
  if (heads.length !== ids.size) return false;
  const query = `SELECT n.data FROM library_current p JOIN library_nodes n ON n.document=p.document
    AND n.anchor=p.anchor AND n.revision=p.revision WHERE p.document=? AND p.anchor=? AND p.revision=? AND p.digest=?`;
  return refs.every((r) => {
    const p = db.get<Paragraph>(query, r.id, r.anchor, r.revision, r.digest);
    return (
      p &&
      p.digest === r.digest &&
      signature(p) === r.digest &&
      p.id === r.anchor &&
      p.revision === r.revision &&
      r.refs.every((x) => p.refs.includes(x))
    );
  });
}

export function pinDocumentLinks(db: CoreDatabase, id: string, refs: DocumentReference[]) {
  check(db.sql.isTransaction, "文档引用必须和判断一同提交");
  db.run("DELETE FROM library_uses WHERE context=?", id);
  for (const ref of refs)
    db.run("INSERT INTO library_uses VALUES(?,?,?,?,?)", id, ref.id, ref.anchor, ref.revision, ref.digest);
}

export function invalidatedBy(db: CoreDatabase, doc: string, changed: ReadonlySet<string>) {
  if (!changed.size) return [];
  return db.sql
    .prepare(`SELECT DISTINCT context FROM library_uses WHERE document=?
    AND anchor IN (SELECT value FROM json_each(?))`)
    .all(doc, JSON.stringify([...changed]))
    .map((r) => String(r.context));
}

export function invalidateContexts(journal: Journal, ids: string[], editing = false) {
  const { db } = journal;
  check(db.sql.isTransaction, "失效的判断应随段落一起撤回");
  for (const id of unique(ids)) {
    const row = db.sql
      .prepare("SELECT data,state FROM matters WHERE id=? AND state IN ('current','pending')")
      .get(id);
    if (row) {
      const doc: CoreDocument = JSON.parse(String(row.data));
      const readAt = editing ? readingForEdit(journal, doc, String(row.state)) : undefined;
      db.run("UPDATE matters SET state='pending',basis='' WHERE id=?", id);
      if (readAt) offerAfterEdit(journal, doc, readAt);
    }
    clearDuties(db, id);
    db.run("DELETE FROM work WHERE stage IN ('S2','S3') AND subject=?", id);
  }
}

/** Resolve the actual independently saved nodes which support this reading. No position,
 * article revision, or change to a neighboring paragraph influences this fingerprint. */
export function directNodes(db: CoreDatabase, doc: Pick<CoreDocument, "evidence">, run?: number) {
  const auth = authorityMap(db.auth.bindings);
  const allowed = new Map(doc.evidence.map((e) => [e.id, auth.get(e.source)]));
  const permitted = new Set(
    readableHeads(db, undefined, true, run)
      .filter((h) => h.state === "current")
      .map((h) => h.id)
  );
  const rows = db.sql
    .prepare(`SELECT h.id,h.scope,h.held,n.data FROM library_heads h JOIN library_current p
    ON h.id=p.document JOIN library_nodes n ON n.document=h.id AND n.anchor=p.anchor AND n.revision=p.revision AND n.digest=p.digest
    JOIN library_versions v ON v.document=h.id AND v.revision=h.revision
    JOIN json_each(v.data,'$.parts') j ON json_extract(j.value,'$.id')=p.anchor
      AND json_extract(j.value,'$.revision')=p.revision AND json_extract(j.value,'$.digest')=p.digest
    WHERE (h.id,p.anchor) IN (SELECT document,anchor FROM library_index WHERE ref IN (SELECT value FROM json_each(?)))
    ORDER BY h.id,j.key`)
    .all(JSON.stringify([...allowed.keys()]));
  const nodes: { ref: DocumentReference; part: Paragraph }[] = [];
  for (const row of rows) {
    if (!permitted.has(String(row.id))) continue;
    const p: Paragraph = JSON.parse(String(row.data));
    const refs = p.refs.filter(
      (r) =>
        allowed.get(r) &&
        db.sql
          .prepare(
            "SELECT 1 FROM library_claims WHERE scope=? AND ref=? AND json_extract(data,'$.authority')=?"
          )
          .get(row.scope, r, allowed.get(r)!)
    );
    // Personal judgments and edits depend on every original they qualified. A partial
    // reread must not turn an old decision into a fresh, period-free personal note.
    if (!refs.length || (p.human && refs.length !== p.refs.length)) continue;
    check(signature(p) === p.digest, "文档段落校验失败");
    nodes.push({ ref: asReference(String(row.id), p, refs), part: p });
  }
  const sealed = new Set(nodes.flatMap((n) => n.ref.refs));
  check(
    doc.evidence.length && doc.evidence.every((e) => sealed.has(e.id)),
    "尚有依据未写入文档，已暂停相关判断"
  );
  return nodes;
}
export function sortedReferences(nodes: Array<{ ref: DocumentReference }>) {
  return [...new Map(nodes.map((n) => [hash(n.ref.id, n.ref.anchor), n.ref])).values()].sort(
    (a, b) => a.id.localeCompare(b.id) || a.anchor.localeCompare(b.anchor)
  );
}
