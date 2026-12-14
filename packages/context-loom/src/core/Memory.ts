import { z } from "zod";
import type { MemoryInput } from "../../../shared/src/LoomMemoryTypes.js";
import { check, hash, iso, key, requireItem, type StoredRevision } from "./Contracts.js";
import type { CoreDatabase } from "./Database.js";
import { writeCorrection, undoCorrection, correctionTarget } from "./LibraryCorrections.js";
import { offerAfterEdit, readingForEdit, recheckOffer } from "./MatterRecheck.js";
import { reassertsRoutine } from "./OwnerIntent.js";
import { disclosure } from "./Disclosure.js";
import type { Journal } from "./Journal.js";
import {
  assertCapacity,
  correctionCurrent,
  entries,
  forgetEntry,
  headFor,
  human,
  normalize,
  noteKind,
  ownerKey,
  precedes,
  sameScope,
  scopeOf,
  writeEntry,
  type Entry,
} from "./MemoryStore.js";
import { checkStoredRevision } from "./Snapshot.js";
import { readableRevision } from "./RevisionAccess.js";

export { guardMemory, memoryRequest, memoryView, recallMemory, type MemoryContext } from "./MemoryRecall.js";
export { clearMemory, maintainMemory, pruneMemory } from "./MemoryRetention.js";

const id = z.string().trim().min(1).max(256);
const base = { requestId: id, id, revision: z.number().int().positive() };
const command = z.discriminatedUnion("kind", [
  z.strictObject({
    ...base,
    kind: noteKind,
    proposal: id.optional(),
    text: z
      .string()
      .trim()
      .min(1)
      .max(240)
      .regex(/^[^\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+$/u),
  }),
  z.strictObject({ ...base, kind: z.literal("undo"), entry: z.string().regex(/^[a-f0-9]{32}$/) }),
]);
const notes = {
  correction: "本人补充了本次纠正",
  preference: "本人设定了同类事项偏好",
  goal: "本人标明了长期目标",
  adopted: "本人记录已采纳",
  sent: "本人记录已发出",
  success: "本人反馈有效",
  failure: "本人反馈未奏效",
  undo: "本人撤销了一条记录",
};

function receipt(db: CoreDatabase, request: string, digest: string, matter: string, revision: number) {
  db.run("INSERT INTO requests VALUES(?,?,?,?)", request, digest, matter, revision);
}

function changedScene(journal: Journal, item: Entry) {
  if (item.kind === "correction" || !item.shared) return;
  const { db } = journal;
  // Stop a calculation already in progress for this audience, including a first publication that
  // has no row/revision yet. Local checks share a read generation but have independent run IDs.
  const run = journal.latest();
  if (run?.status === "running") {
    const { runId } = run;
    const previous = db.get<{ runId: string; scenes: string[] }>(
      "SELECT value AS data FROM meta WHERE id='memory:v1:barrier'"
    );
    const scenes = new Set(previous?.runId === runId ? previous.scenes : []);
    scenes.add(key(item.scene, item.audience, item.authorities));
    db.set("memory:v1:barrier", { runId, scenes: [...scenes] });
  }
  const doc = requireItem(
    db.sql
      .prepare(
        "SELECT json_extract(data,'$.group') AS team, " +
          "json_extract(data,'$.topic') AS topic FROM matters WHERE id=?"
      )
      .get(item.matter)
  );
  const candidates = db.sql
    .prepare(
      "SELECT id,json_extract(data,'$.group') AS team," +
        "json_extract(data,'$.topic') AS topic FROM matters WHERE state='current' AND id!=?"
    )
    .all(item.matter);
  for (const row of candidates) {
    if (
      normalize(String(doc.team)) !== normalize(String(row.team)) ||
      normalize(String(doc.topic)) !== normalize(String(row.topic))
    )
      continue;
    const target = headFor(db, String(row.id));
    if (target && sameScope(item, target.scene) && precedes(item, target.scene)) {
      db.run("UPDATE matters SET state='pending',basis='' WHERE id=? AND state='current'", String(row.id));
    }
  }
}

/** A manual assertion is a separate piece of context. Never splice it into a source, approval,
 * decision, receipt or subsequent human paragraph. Undo removes exactly the selected entry. */
export function changeMemory(journal: Journal, value: MemoryInput, affected?: Set<string>) {
  const input = command.parse(value);
  const { db } = journal;
  return db.tx(() => {
    const now = iso(journal.now());
    const current = requireItem(headFor(db, input.id), "事项已撤回或来源未重新核实");
    const { head, doc, scene, state } = current;
    const digest = hash("memory", ownerKey(db.auth), input);
    const past = db.sql.prepare("SELECT hash,matter,revision FROM requests WHERE id=?").get(input.requestId);
    if (past) {
      check(past.hash === digest && past.matter === doc.id, "请求编号已被其他内容使用");
      const prior = requireItem(
        db.get<StoredRevision>(
          "SELECT data FROM revisions WHERE matter=? AND revision=?",
          doc.id,
          past.revision
        )
      );
      check(readableRevision(db)(prior), "原记录的授权已撤回");
      return;
    }
    check(input.revision === head.revision, "事项版本已变化，核对后再保存");
    const records = entries(db, scene.scene).filter(
      (e) => e.matter === doc.id && sameScope(e, scene) && human(e)
    );
    let item: Entry;
    if (input.kind === "undo") {
      item = requireItem(
        records.find((e) => e.id === input.entry),
        "只能撤销本事项中本人记录且尚未撤回的内容"
      );
      if (item.correctionPin) undoCorrection(journal, item);
      forgetEntry(db, item);
    } else {
      check(!input.proposal || input.kind === "correction", "只有本次纠正可以指定稿件");
      const proposal = input.proposal ? correctionTarget(db, doc, state, input.proposal) : undefined;
      // Replaying a request was handled above. A later report of the same event
      // is new if the author has changed or removed the original assertion.
      const current = records.filter((e) => correctionCurrent(db, e));
      const duplicate = current.find(
        (e) => e.kind === input.kind && e.text === input.text && e.proposal === input.proposal
      );
      if (duplicate && !(input.kind === "correction" && reassertsRoutine(input.text, doc.topic, current))) {
        receipt(db, input.requestId, digest, doc.id, head.revision);
        return;
      }
      const sensitive = !!(
        doc.risk ||
        doc.proposals.some((p) => !!p.risk) ||
        disclosure(
          [input.text, head.title, ...doc.evidence.map((e) => e.quote)].join("\n"),
          db.auth.selection.rules
        )
      );
      item = {
        ...scopeOf(scene),
        id: key("memory", doc.id, input.requestId),
        kind: input.kind,
        text: input.text,
        createdAt: now,
        supportedAt: now,
        sensitive,
        sequence: Number(db.sql.prepare("SELECT coalesce(max(rowid),0)+1 AS n FROM requests").get()!.n),
      };
      if (proposal) item.proposal = proposal.id;
      if (input.kind === "correction" && state === "current") writeCorrection(journal, doc, item, proposal);
      writeEntry(db, item);
      assertCapacity(db);
    }
    // A self-report is neither a verified outcome nor an edit to an approved document. Store the
    // receipt against the existing version, without copying its body or restarting the pipeline.
    if (item.kind === "adopted" || item.kind === "sent") {
      receipt(db, input.requestId, digest, doc.id, head.revision);
      return;
    }
    const readAt = readingForEdit(journal, doc, state);
    changedScene(journal, item);
    // A new revision also invalidates any approval tied to the previous baseline. A separate
    // request hash ensures a replay after undo cannot silently re-enable an earlier preference.
    const revision: StoredRevision = {
      id: doc.id,
      revision: head.revision + 1,
      author: "human",
      title: head.title,
      body: head.body,
      createdAt: now,
      note: notes[input.kind],
      sections: head.sections,
      sources: head.sources,
      authorities: head.authorities,
    };
    checkStoredRevision(revision);
    const nextState = state === "current" ? "pending" : state;
    if (item.kind === "correction") {
      for (const proposal of doc.proposals) if (proposal.edited) proposal.state = "changed";
    }
    Object.assign(doc, {
      revision: revision.revision,
      author: revision.author,
      note: revision.note,
      status: nextState,
      createdAt: revision.createdAt,
    });
    db.run("INSERT INTO revisions VALUES(?,?,?)", doc.id, revision.revision, JSON.stringify(revision));
    db.run(
      "UPDATE matters SET revision=?,state=?,basis='',data=? WHERE id=?",
      doc.revision,
      nextState,
      JSON.stringify(doc),
      doc.id
    );
    offerAfterEdit(journal, doc, readAt);
    receipt(db, input.requestId, digest, doc.id, doc.revision);
    if (item.kind === "correction") {
      affected?.add(doc.id);
      return recheckOffer(journal, doc);
    }
  });
}
