import type { CoreDocument, CoreProposal } from "../../../shared/src/LoomCoreTypes.js";
import { confirmedProgress } from "./ArtifactStatus.js";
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
import { directHandover } from "./OwnerIntent.js";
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
  // A newly inserted correction has no prior users of its own. Invalidate the
  // readings that relied on the corrected paragraph, never the whole volume.
  if (affected) update.changes.add(affected);
  invalidateContexts(journal, invalidatedBy(journal.db, id, update.changes), true);
  return update.v;
}

// Only an explicit, uniquely attributable update becomes a visible record.
// A manuscript edit, preference, opinion or guessed completion is not a receipt.
export function writeCorrection(journal: Journal, doc: CoreDocument, item: Entry, proposal?: CoreProposal) {
  const { db } = journal;
  const refs = proposal?.documentRefs ?? doc.documentRefs;
  const text = item.text;
  if (!refs?.length || !currentReferences(db, refs)) return;
  if (!proposal && directHandover(text, doc.topic)) {
    // A single relevant volume is required. Never attach to a similar title
    // from another context or claim this is a verified transfer of authority.
    const requests = doc.evidence.filter((e) => e.type === "request" && !e.origin.startsWith("hand:"));
    const routine = requests.filter((e) => /日常|例行|常规/.test(e.value));
    const scope = routine.length
      ? routine
      : requests.length
        ? requests
        : doc.evidence.filter((e) => e.type === "appointment");
    const matches = refs.filter((r) => r.refs.some((id) => scope.some((e) => e.id === id)));
    if (unique(matches.map((r) => r.id)).length !== 1) return;
    const h = readableHeads(db, matches[0].id, true)[0];
    if (!h || h.state !== "current") return;
    const v = manifest(db, h);
    if (v.domain !== doc.domain) return;
    const parts = loadParts(db, v);
    const parent = parts.find(
      (p) =>
        !p.pattern &&
        !p.text.startsWith("本人更正：") &&
        (!p.period || p.period === doc.period) &&
        matches.some((r) => r.anchor === p.id)
    );
    const proof = scope.find((e) => parent?.refs.includes(e.id));
    if (!parent || !proof) return;
    return appendCorrection(journal, doc, item, h, v, parts, parts.indexOf(parent), proof.id);
  }
  // Allow a single sentence (including benign comma clauses like "研发部已补交月报，请知悉"),
  // while rejecting multi-sentence notes or caveat/uncertainty/contrast clauses.
  const statement = text.trim().replace(/[。.!！]$/, "");
  if (/[。.;；!！?？\r\n]/.test(statement)) return;
  if (
    /[，,]/.test(statement) &&
    /(?:但|不过|然而|只是|猜测|可能|据说|听说|是否|未|没|尚|待|如果|假如|未必|不确定|存疑|待核|待确认|转述|传闻)/.test(
      statement
    )
  )
    return;
  if (
    /上(?:一)?(?:期|批|轮|年度|季度|月|周)|去年|明年|下(?:期|周|季度)/.test(text) ||
    text.match(/20\d{2}年(?:第?[一二三四1-4]季度|\d{1,2}月)?/g)?.some((t) => !doc.period.includes(t))
  )
    return;
  const focused = proposal?.artifact;
  const subjects = unique(
    doc.evidence.map((e) => e.subject.trim()).filter((s) => s.length >= 2 && text.includes(s))
  );
  if (subjects.length !== 1) return;
  const [subject] = subjects;
  const specific = focused && ["催交", "澄清"].includes(focused.purpose);
  if (specific && focused.focus !== subject) return;
  const matches = doc.evidence.filter(
    (e) =>
      e.subject.trim() === subject &&
      e.type !== "request" &&
      (!proposal || proposal.refs.includes(e.id)) &&
      (!specific || e.id === focused.proof)
  );
  if (
    matches.length !== 1 ||
    !confirmedProgress(text, {
      focus: subject,
      topic: doc.topic,
      period: doc.period,
      group: doc.group,
      purpose: focused?.purpose,
      proof: matches[0].quote,
    })
  )
    return;
  const proof = matches[0].id;
  const candidates = refs
    .filter((ref) => ref.refs.includes(proof))
    .flatMap((ref) => {
      const h = readableHeads(db, ref.id, true)[0];
      if (!h || h.state !== "current") return [];
      const v = manifest(db, h);
      if (v.domain !== doc.domain) return [];
      const parts = loadParts(db, v);
      const index = parts.findIndex(
        (p) =>
          p.id === ref.anchor &&
          !p.pattern &&
          !p.text.startsWith("本人更正：") &&
          (!p.period || p.period === doc.period)
      );
      return index < 0 ? [] : [{ h, v, parts, index }];
    });
  if (candidates.length !== 1) return;
  const [{ h, v, parts, index }] = candidates;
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
  // A subsequent edit belongs to the author. Undo may only remove our exact
  // paragraph, never restore an entire older article over independent changes.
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
