import type { CoreDocument, CoreProposal } from "../../../shared/src/LoomCoreTypes.js";
import { check, key, requireItem, unique } from "./Contracts.js";
import type { CoreDatabase } from "./Database.js";
import type { Journal } from "./Journal.js";
import { currentReferences, invalidateContexts, invalidatedBy } from "./LibraryLinks.js";
import { reserveLibrary } from "./LibraryRetention.js";
import {
  content,
  loadParts,
  manifest,
  paragraphText,
  readableHeads,
  writeVersion,
  type Content,
  type Entry as Head,
  type Manifest,
} from "./LibraryStorage.js";
import type { Entry } from "./MemoryStore.js";

export function correctionTarget(db: CoreDatabase, doc: CoreDocument, state: string, id: string) {
  const matches = doc.proposals.filter((p) => p.id === id && p.state !== "changed");
  check(
    state === "current" &&
      !doc.pendingStage &&
      matches.length === 1 &&
      currentReferences(db, matches[0].documentRefs),
    "稿件或依据已更新，请重新打开后纠正"
  );
  return matches[0];
}

function save(journal: Journal, h: Head, v: Manifest, parts: Content[], note: string, affected?: string) {
  const { id, topic, title, group, role, domain } = v;
  reserveLibrary(journal.db, h, paragraphText(parts).length, journal.now());
  const update = writeVersion(
    journal.db,
    h,
    { id, topic, title, group, role, domain },
    parts,
    "human",
    journal.now(),
    note
  );
  if (affected) update.changes.add(affected);
  invalidateContexts(journal, invalidatedBy(journal.db, id, update.changes), true);
  return update.v;
}

/**
 * Pin an explicit owner correction into the library when a single referenced
 * paragraph is unambiguously targeted. Even when no single paragraph pin fits,
 * the correction entry itself stays active in memory and is passed natively to S2.
 */
export function writeCorrection(journal: Journal, doc: CoreDocument, item: Entry, proposal?: CoreProposal) {
  const { db } = journal;
  const refs = proposal?.documentRefs ?? doc.documentRefs;
  if (!refs?.length || !currentReferences(db, refs)) return;

  const targetRefs = proposal?.refs?.length
    ? refs.filter((r) => r.refs.some((id) => proposal.refs.includes(id)))
    : refs;
  const uniqueDocIds = unique(targetRefs.map((r) => r.id));
  if (uniqueDocIds.length !== 1) return;

  const h = readableHeads(db, uniqueDocIds[0], true)[0];
  if (!h || h.state !== "current") return;
  const v = manifest(db, h);
  if (v.domain !== doc.domain) return;
  const parts = loadParts(db, v);

  const matchingIndexes = targetRefs.flatMap((ref) => {
    const idx = parts.findIndex(
      (p) =>
        p.id === ref.anchor &&
        !p.pattern &&
        !p.text.startsWith("本人更正：") &&
        (!p.period || !doc.period || p.period === doc.period)
    );
    return idx >= 0 ? [idx] : [];
  });
  const uniqueIndexes = unique(matchingIndexes);
  if (uniqueIndexes.length !== 1) return;

  const index = uniqueIndexes[0]!;
  const proof = parts[index]?.refs[0] ?? doc.evidence[0]?.id;
  if (!proof) return;
  appendCorrection(journal, doc, item, h, v, parts, index, proof);
}

function appendCorrection(
  journal: Journal,
  doc: CoreDocument,
  item: Entry,
  h: Head,
  v: Manifest,
  parts: Content[],
  index: number,
  proof: string
) {
  const text = item.text;
  const anchor = key("owner-correction", h.id, item.id);
  const next = parts.map(content);
  let at = index + 1;
  while (next[at]?.human && next[at].text.startsWith("本人更正：") && next[at].refs.includes(proof)) at++;
  next.splice(at, 0, {
    id: anchor,
    text: "本人更正：" + text,
    human: true,
    refs: [proof],
    period: doc.period,
    topic: doc.topic,
  });
  const updated = save(journal, h, v, next, "本人纠正进展", parts[index].id);
  const pointer = requireItem(updated.parts.find((p) => p.id === anchor));
  item.correctionPin = { document: h.id, anchor, revision: pointer.revision, digest: pointer.digest };
}

export function undoCorrection(journal: Journal, item: Entry) {
  const pin = requireItem(item.correctionPin);
  const h = requireItem(readableHeads(journal.db, pin.document, true)[0], "文档读取范围已变化，请先核对权限");
  check(pin.anchor === key("owner-correction", h.id, item.id), "纠正记录与文档不符");
  const v = manifest(journal.db, h);
  const parts = loadParts(journal.db, v);
  const at = parts.findIndex(
    (p) =>
      p.id === pin.anchor &&
      p.human &&
      p.revision === pin.revision &&
      p.digest === pin.digest &&
      p.text === "本人更正：" + item.text
  );
  if (at < 0) return;
  parts.splice(at, 1);
  save(journal, h, v, parts.map(content), "本人撤销纠正");
}
