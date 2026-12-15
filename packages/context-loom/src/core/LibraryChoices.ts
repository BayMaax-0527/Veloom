import { reserveLibrary } from "./LibraryRetention.js";
import type { CoreDocument, CoreProposal, DocumentReference } from "../../../shared/src/LoomCoreTypes.js";
import { authorityMap, check, clearIdentity, key, requireItem, unique } from "./Contracts.js";
import type { Journal } from "./Journal.js";
import {
  asReference,
  loadParts,
  manifest,
  paragraphText,
  readableHeads,
  writeVersion,
} from "./LibraryStorage.js";

// The owner's selected wording is a decision with its own revision. The generated
// proposal and its alternatives are never themselves treated as observations.
export function saveChoice(
  journal: Journal,
  doc: CoreDocument,
  proposal: CoreProposal,
  text: string,
  requestId: string
) {
  if (!doc.documentRefs?.length) return;
  const { db } = journal;
  const candidates = doc.documentRefs.filter((p) => p.refs.some((ref) => proposal.refs.includes(ref)));
  const targets = unique(candidates.map((p) => p.id));
  const selected = targets
    .map((id) => ({
      id,
      refs: unique(
        candidates
          .filter((p) => p.id === id)
          .flatMap((r) => r.refs)
          .filter((ref) => proposal.refs.includes(ref))
      ),
    }))
    .sort((a, b) => b.refs.length - a.refs.length)[0];
  check(selected?.refs.length, "决定所需的记忆文档已失效，请刷新");
  const h = requireItem(readableHeads(db, selected.id, true)[0], "授权或文档已变化，请重新核对");
  const v = manifest(db, h);
  const paragraphs = loadParts(db, v);
  const { id, topic, title, group, role, domain } = v;
  const anchor = key("owner-decision", doc.id, proposal.request, requestId);
  const decision = {
    id: anchor,
    human: true,
    topic: doc.topic,
    period: doc.period,
    refs: selected.refs,
    text: (doc.period ? doc.period + "，" : "") + "本人决定" + text.replace(/[。！]$/, "") + "。",
  };
  reserveLibrary(db, h, paragraphText([...paragraphs, decision]).length, journal.now());
  const result = writeVersion(
    db,
    h,
    { id, topic, title, group, role, domain },
    [...paragraphs, decision],
    "decision",
    journal.now(),
    "本人确认了处理口径"
  );
  const created = requireItem(loadParts(db, result.v).find((p) => p.id === anchor));
  // A decision made from several sources remains protected by every one of them.
  const allowed = authorityMap(db.auth.bindings);
  for (const source of unique(
    doc.evidence.filter((e) => proposal.refs.includes(e.id)).map((e) => e.source)
  )) {
    const b = requireItem(db.auth.bindings.find((b) => b.source === source));
    db.run(
      "INSERT OR IGNORE INTO library_members VALUES(?,?,?,?)",
      id,
      source,
      requireItem(allowed.get(source)),
      clearIdentity(b)
    );
  }
  return asReference(id, created);
}

export function adoptedChoice(ref: DocumentReference | undefined, refs: DocumentReference[]) {
  return (
    !ref ||
    refs.some(
      (r) =>
        r.id === ref.id && r.anchor === ref.anchor && r.revision === ref.revision && r.digest === ref.digest
    )
  );
}
