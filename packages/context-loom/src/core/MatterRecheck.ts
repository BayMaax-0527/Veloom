import { z } from "zod";
import type { CoreDocument, CoreProgress, MatterRecheck } from "../../../shared/src/LoomCoreTypes.js";
import {
  check,
  date,
  hash,
  key,
  originalKey,
  requireItem,
  type StoredOriginal,
  type StoredRevision,
} from "./Contracts.js";
import { libraryReadings } from "./LibraryReadings.js";
import { observations, verifiedBlock } from "./Evidence.js";
import { disposition } from "./FactStatus.js";
import { blockSize, type Journal } from "./Journal.js";
import { pairedTargets } from "./ReadPlan.js";
import { readableRevision } from "./RevisionAccess.js";
import { sourceRead } from "./SourceVerification.js";
import { dayMs, windowState } from "./WindowAging.js";

export const recheckSchema = z.strictObject({
  id: z.string().regex(/^[a-f0-9]{32}$/),
  revision: z.number().int().positive(),
  scope: z.number().int().positive(),
  readAt: z.iso.datetime(),
});
const stale = "本次核对所用的事项、授权或依据已变化，请更新脉络后再看。";
const stage = "recheck";

function seal(journal: Journal, doc: CoreDocument) {
  const { db } = journal;
  const revision = db.sql
    .prepare("SELECT data FROM revisions WHERE matter=? AND revision=?")
    .get(doc.id, doc.revision);
  return hash(
    stage,
    db.meta<number>("generation"),
    db.auth.revision,
    doc.id,
    doc.revision,
    doc.evidence,
    doc.title,
    doc.body,
    doc.createdAt,
    revision?.data
  );
}

/** Only the owner mutation that invalidated a verified head can offer an in-place check.
 * A grant, withdrawal, interrupted read or new generation invalidates the handle. */
export function recheckOffer(journal: Journal, doc: CoreDocument) {
  if (doc.pendingStage || windowState(doc, journal.now()) !== "current") return;
  const item = journal.db.cached<MatterRecheck>(stage, doc.id, seal(journal, doc));
  if (
    item &&
    item.id === doc.id &&
    item.revision === doc.revision &&
    item.scope === journal.db.auth.revision &&
    date(item.readAt) <= journal.now() &&
    date(item.readAt) > journal.now() - 7 * dayMs
  )
    return item;
}

export function readingForEdit(journal: Journal, doc: CoreDocument, state: string) {
  if (state === "pending") return recheckOffer(journal, doc)?.readAt;
  if (state !== "current" || doc.pendingStage || windowState(doc, journal.now()) !== "current") return;
  const read = journal.lastRead();
  if (
    !read ||
    read.scopeRevision !== journal.db.auth.revision ||
    !["completed", "partial"].includes(read.status) ||
    date(read.startedAt) > journal.now() ||
    date(read.startedAt) <= journal.now() - 7 * dayMs
  )
    return;
  const auth = journal.db.auth;
  const relevant = pairedTargets(
    auth.bindings,
    doc.evidence.map((e) => e.source)
  );
  if (
    !relevant.every(
      (id) =>
        read.sources?.some((s) => s.source === id && s.status === "complete") &&
        !auth.selection.paused?.includes(id)
    )
  )
    return;
  return read.startedAt;
}

export function offerAfterEdit(journal: Journal, doc: CoreDocument, readAt?: string) {
  if (!readAt) return;
  journal.db.remember(stage, doc.id, seal(journal, doc), {
    id: doc.id,
    revision: doc.revision,
    scope: journal.db.auth.revision,
    readAt,
  } satisfies MatterRecheck);
}

// Only the originals referenced by this matter are inspected. Include every
// mirror so a missing or mismatched secondary location cannot lend authority.
function checkedDependencies(journal: Journal, doc: CoreDocument, read: CoreProgress) {
  const { db } = journal;
  const rows = db.sql
    .prepare("SELECT o.* FROM originals o JOIN dependencies d ON d.origin=o.id WHERE d.matter=?")
    .all(doc.id);
  const receipts = db.sql.prepare(
    "SELECT r.id AS page, json_extract(r.data,'$.cursor') AS cursor FROM receipts r," +
      "json_each(r.data,'$.ids') i WHERE r.source=? AND json_extract(r.data,'$.source')=? AND " +
      "json_extract(r.data,'$.run')=? AND json_extract(r.data,'$.until')=? AND i.value=?"
  );
  const blocks = db.sql.prepare("SELECT id,offset,result FROM blocks WHERE parent=? ORDER BY offset");
  const origins = new Set(rows.map((row) => row.id));
  check(
    rows.length && doc.evidence.every((e) => e.origin.startsWith("hand:") || origins.has(e.origin)),
    stale
  );
  return rows.map((row) => {
    const b = requireItem(
      db.auth.bindings.find((b) => b.source === row.source && !b.localOnly),
      stale
    );
    const o: StoredOriginal = JSON.parse(String(row.data));
    check(
      row.active === 1 &&
        row.seen === db.meta<number>("generation") &&
        row.id === o.id &&
        o.id === key(b.source, b.fingerprint, o.object, o.version) &&
        row.identity === originalKey(o) &&
        row.object === o.object &&
        row.version === o.version &&
        row.occurred === date(o.when) &&
        o.source === b.source &&
        o.category === b.category &&
        o.domain === b.domain &&
        o.domain === doc.domain &&
        o.account === b.account &&
        date(o.when) <= date(o.collected) &&
        date(o.collected) <= date(read.startedAt) &&
        date(o.when) >= date(read.startedAt) - 30 * dayMs &&
        o.text.trim() &&
        o.text.length <= 256000,
      stale
    );
    const pages = receipts.all(b.source, b.source, read.runId, read.startedAt, o.id);
    check(pages.length === 1 && pages[0].page === key(read.runId, b.source, pages[0].cursor), stale);
    const parts = blocks.all(o.id);
    check(parts.length === Math.ceil(o.text.length / blockSize), stale);
    for (const [index, part] of parts.entries()) {
      const offset = index * blockSize;
      const id = key(o.id, offset);
      check(
        part.offset === offset &&
          part.id === id &&
          part.result &&
          verifiedBlock(
            {
              id,
              offset,
              evidence: o,
              content: o.text.slice(offset, offset + blockSize),
            },
            JSON.parse(String(part.result))
          ),
        stale
      );
    }
    return b.source;
  });
}

/** Verify the last genuine page receipts. Nothing in this code advances a cursor, reports
 * a newer source time, revives an unverified head or consults another matter's originals. */
export function recheckMatter(journal: Journal, input: MatterRecheck, now: string) {
  const { db } = journal;
  const auth = db.auth;
  const read: CoreProgress = requireItem(journal.lastRead(), stale);
  const item = recheckSchema.parse(input);
  const doc = requireItem(
    db.get<CoreDocument>(
      "SELECT data FROM matters WHERE id=? AND revision=? AND state='pending'",
      item.id,
      item.revision
    ),
    stale
  );
  const v = requireItem(
    db.get<StoredRevision>(
      "SELECT data FROM revisions WHERE matter=? AND revision=?",
      item.id,
      item.revision
    ),
    stale
  );
  check(
    item.scope === auth.revision &&
      read.scopeRevision === item.scope &&
      read.startedAt === item.readAt &&
      (read.status === "completed" || read.status === "partial") &&
      v.id === item.id &&
      v.revision === item.revision &&
      doc.id === item.id &&
      doc.revision === item.revision &&
      v.title === doc.title &&
      v.body === doc.body &&
      v.sections.map((s) => s.text).join("\n\n") === v.body &&
      v.createdAt === doc.createdAt &&
      date(doc.createdAt) <= date(now) &&
      readableRevision(db)(v) &&
      hash(recheckOffer(journal, doc)) === hash(item),
    stale
  );
  const sources = pairedTargets(auth.bindings, [...v.sources, ...checkedDependencies(journal, doc, read)]);
  for (const id of sources) {
    const binding = requireItem(
      auth.bindings.find((b) => b.source === id && !b.localOnly),
      stale
    );
    const proof = sourceRead(journal, item.scope, binding);
    check(proof.generation === db.meta<number>("generation") && proof.until === date(item.readAt), stale);
  }
  const current = requireItem(
    libraryReadings(db, observations(db, item.readAt, undefined, item.id), item.id).find(
      (m) => m.id === item.id
    ),
    stale
  );
  check(
    hash(current.facts.map((f) => f.view)) ===
      hash(doc.evidence.filter((e) => !e.origin.startsWith("hand:"))) &&
      current.facts.every((f) => disposition(f, item.readAt) === disposition(f, now)),
    stale
  );
  return current;
}
