import type { CoreDocument, SourceCoverage } from "../../../shared/src/LoomCoreTypes.js";
import { check, date, hash, iso, type StoredOriginal } from "./Contracts.js";
import type { CoreDatabase } from "./Database.js";
import { deadlineBasis, pruneDeadlineReviews } from "./DeadlineReview.js";

export const dayMs = 86400000;
const span = 30 * dayMs;
export const windowStart = (until: string) => iso(date(until) - span);

/** An overdue capture can contribute to memory, never to a present-tense obligation by itself. */
export function historicalCapture(o: StoredOriginal, at: string): boolean {
  return o.category === "capture" && date(o.when) < date(windowStart(at));
}

// This local offset belongs to one specific retained listing. It never changes
// the signed page count or read time and disappears with that coverage row.
export type StoredCoverage = SourceCoverage & { aged?: { count: number; at: number; seal: string } };

/** Only the exact number of originals aged by the writer can be discounted.
 * A proof from another generation, even at the same timestamp, is unusable. */
export function remainingOriginals({ aged, ...read }: StoredCoverage, generation: number, now: number) {
  if (!aged) return read.received;
  const { count, at, seal } = aged;
  if (
    !Number.isSafeInteger(count) ||
    count <= 0 ||
    count > read.received ||
    !(Date.parse(read.until) <= at && at <= now) ||
    seal !== hash("aged", read, generation, count, at)
  )
    return -1;
  return read.received - count;
}

export function recordRetirements(db: CoreDatabase, at: number) {
  const oldest = at - span;
  const affected = db.items<StoredCoverage>(
    "SELECT data FROM coverage WHERE id=json_extract(data,'$.source') AND id IN (" +
      "SELECT DISTINCT source FROM originals WHERE active=1 AND occurred<?)",
    oldest
  );
  for (const stored of affected) {
    const { aged, ...read } = stored;
    if (
      read.status !== "complete" ||
      read.gaps?.length !== 0 ||
      read.next ||
      !read.fingerprint ||
      !(Date.parse(read.until) <= at)
    )
      continue;
    // Never manufacture a credit for a missing row, an unchecked block, a
    // superseded version or a local-only object. Check before releasing data.
    const row = db.sql
      .prepare(
        "SELECT count(*) AS total,min(seen) AS first,max(seen) AS last," +
          "count(*) FILTER (WHERE occurred<?) AS leaving, count(*) FILTER (WHERE " +
          "NOT EXISTS (SELECT 1 FROM blocks b WHERE b.parent=o.id) OR " +
          "EXISTS (SELECT 1 FROM blocks b WHERE b.parent=o.id AND b.result IS NULL)) AS pending " +
          "FROM originals o WHERE active=1 AND source=?"
      )
      .get(oldest, read.source);
    if (
      !row?.leaving ||
      row.pending ||
      row.first !== row.last ||
      row.total !== remainingOriginals(stored, Number(row.first), at)
    )
      continue;
    const count = (aged?.count ?? 0) + Number(row.leaving);
    const seal = hash("aged", read, Number(row.first), count, at);
    db.run(
      "UPDATE coverage SET data=? WHERE id=?",
      JSON.stringify({ ...read, aged: { count, at, seal } }),
      read.source
    );
  }
}

/** Use the same closed interval as S0. A future baseline or an incomplete set
 * of still current citations cannot support the previous judgment. */
export function windowState(doc: Pick<CoreDocument, "evidence" | "createdAt">, now: number) {
  if (!doc.evidence.length || !(Date.parse(doc.createdAt) <= now)) return "pending";
  let older = 0;
  for (const e of doc.evidence) {
    const when = Date.parse(e.when);
    if (!(when <= now)) return "pending";
    if (when < now - span) older++;
  }
  return older === doc.evidence.length ? "history" : older ? "pending" : "current";
}

/** Called inside start() even for a single-source event. Expiry is local knowledge,
 * never a read receipt or a completion. Detach only the aged originals so cancellation,
 * a failed reader and a paused binding cannot keep full messages pinned indefinitely.
 * The version ledger and its locators, hand edits and scoped memory remain independent. */
export function ageWindow(db: CoreDatabase, generation: number, until: string) {
  check(db.sql.isTransaction, "时窗更新须与本轮启动同时提交");
  const at = date(until);
  const oldest = at - span;
  pruneDeadlineReviews(db, until);
  if (!db.sql.prepare("SELECT 1 FROM originals WHERE occurred<? LIMIT 1").get(oldest)) return;
  recordRetirements(db, at);
  const due = db.items<CoreDocument>(
    "SELECT data FROM matters WHERE state IN ('current','pending') AND id IN (" +
      "SELECT d.matter FROM dependencies d JOIN originals o ON o.id=d.origin WHERE o.occurred<?)",
    oldest
  );
  for (const doc of due) {
    const status = windowState(doc, at);
    if (status === "current") continue;
    const basis = status === "history" ? deadlineBasis(db, doc, until) : "";
    db.run("UPDATE matters SET state=?,basis=? WHERE id=?", status, basis, doc.id);
    db.run(
      "DELETE FROM work WHERE subject=? OR (stage='S4' AND subject IN (SELECT value FROM json_each(?)))",
      doc.id,
      JSON.stringify(doc.proposals.map((p) => p.id))
    );
  }
  db.run("DELETE FROM dependencies WHERE origin IN (SELECT id FROM originals WHERE occurred<?)", oldest);
  db.trim(generation, oldest);
}

/** Revisit just the mixed heads which still have sealed, usable observations.
 * This also resumes a prior interrupted pass. An unrelated event must not pull
 * a paused or partially read source into a secondary model call. */
export function mixedHeads(db: CoreDatabase, until: string) {
  const oldest = date(windowStart(until));
  const ids = new Set<string>();
  for (const row of db.sql.prepare("SELECT id,data FROM matters WHERE state='pending'").iterate()) {
    const doc: CoreDocument = JSON.parse(String(row.data));
    if (doc.evidence.some((e) => date(e.when) < oldest)) ids.add(String(row.id));
  }
  return ids;
}
