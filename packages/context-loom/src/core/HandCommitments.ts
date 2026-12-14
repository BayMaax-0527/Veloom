import type { DocumentReference, EvidenceView } from "../../../shared/src/LoomCoreTypes.js";
import { hash, key, type StoredOriginal } from "./Contracts.js";
import type { CoreDatabase } from "./Database.js";
import type { Matter, Observation } from "./Evidence.js";
import { type Paragraph, signature, readableHeads } from "./LibraryStorage.js";
import { ownerKey } from "./MemoryStore.js";
import { localPromises } from "./SelfCommitments.js";

type Reading = Pick<Matter, "topic" | "period" | "group">;
type Pin = { owner: string; authored: string; sentences: string };
const sentenceKey = (s: string) => hash(s.normalize("NFKC").replace(/[\s。！；;!]/g, ""));
const history = /回顾|历史|复盘|示例|引述|引语|原文|范例|拟稿|模板|草稿|原话|转述|假设|如果|假如|举例|[:：]$/;
const body = (p: Paragraph) => p.text.trim();
const lines = (s: string) => s.split(/[。！？；;!?\r\n]/).map(sentenceKey);
function contextSafe(parts: Paragraph[], index: number) {
  const prior = parts[index - 1]?.text.trim() ?? "";
  const following = parts[index + 1]?.text.trim() ?? "";
  if (
    /^(?:但|不过|现|目前|此事|这件事|该承诺|上面这句|上述承诺|以上内容|这只?是|以上只?是)*(?:已(?:经)?|决定|暂时)?(?:撤销|取消|作废|撤回|暂缓|转交|改由|不再需要|仅供|举例|假设|示例|原话|引语|条件是|前提是)/.test(
      following
    )
  )
    return false;
  const prefix = parts.slice(0, index).map(body).join("\n");
  return (
    !history.test(prior) &&
    !/^(?:>|＞|[ \t]{4})/.test(parts[index].text) &&
    (prefix.match(/\x60{3}/g)?.length ?? 0) % 2 === 0 &&
    !/[“「『][^”」』]*$/.test(prefix) &&
    !history.test(prefix.match(/(?:^|\n)#+[^\n]*/g)?.at(-1) ?? "")
  );
}

// Only hashes of newly authored sentences are stored. Keep the original time
// when a neighbouring sentence changes. Never bless a machine-written sentence.
export function recordPromises(
  db: CoreDatabase,
  document: string,
  before: Paragraph[],
  after: Paragraph[],
  changed: Set<string>,
  at: string,
  restoring: boolean
) {
  const owner = ownerKey(db.auth);
  const existing = new Set(before.flatMap((p) => lines(p.text)));
  // A new quotation heading or cancellation can invalidate an otherwise
  // byte-identical paragraph. Removing the heading is not a new promise.
  const existingPins = db.sql.prepare("SELECT anchor FROM hand_commitments WHERE document=?").all(document);
  for (const { anchor } of existingPins) {
    const index = after.findIndex((p) => p.id === anchor);
    if (index < 0 || !contextSafe(after, index)) changed.add(String(anchor));
  }
  for (const anchor of changed) {
    const old = before.find((p) => p.id === anchor);
    const prior = old && pin(db, document, old);
    db.run("DELETE FROM hand_commitments WHERE document=? AND anchor=?", document, anchor);
    const index = after.findIndex((p) => p.id === anchor);
    const p = after[index];
    if (
      restoring ||
      !p?.human ||
      !contextSafe(after, index) ||
      !/(?:(?:我|本人)(?:答应|会|将|来|负责|承诺|保证|去)|(?:^|\b)I(?:'ll|\s+will|\s+promise\s+to|\s+am\s+going\s+to)\b)/i.test(
        p.text
      )
    )
      continue;
    const allowed: Record<string, string> = prior?.owner === owner ? JSON.parse(prior.sentences) : {};
    const sentences = Object.fromEntries(
      lines(p.text)
        .filter((k) => allowed[k] || !existing.has(k))
        .map((k) => [k, allowed[k] ?? at])
    );
    if (Object.keys(sentences).length)
      db.run(
        "INSERT INTO hand_commitments VALUES(?,?,?,?,?,?,?)",
        document,
        p.id,
        p.revision,
        p.digest,
        owner,
        at,
        JSON.stringify(sentences)
      );
  }
}
function pin(db: CoreDatabase, doc: string, p: Paragraph) {
  return db.sql
    .prepare(
      "SELECT owner,authored,sentences FROM hand_commitments WHERE document=? AND anchor=? AND revision=? AND digest=?"
    )
    .get(doc, p.id, p.revision, p.digest) as Pin | undefined;
}

// The binding scopes access only. These statements have no external address,
// attachment, raw-source identity, delivery target or S1 extraction record.
export function handwritten(
  db: CoreDatabase,
  m: Reading,
  refs: DocumentReference[],
  human: Paragraph[],
  external: EvidenceView[]
) {
  const result: Observation[] = [];
  const owner = ownerKey(db.auth);
  const seen = new Set<string>();
  for (const p of human) {
    const ref = refs.find((r) => r.anchor === p.id && r.digest === p.digest);
    if (!ref || !p.human || signature(p) !== p.digest) continue;
    const proof = pin(db, ref.id, p);
    if (!proof || proof.owner !== owner) continue;
    const direct = refs.filter((r) => r.id === ref.id).flatMap((r) => r.refs);
    const base = external.find(
      (e) => !e.origin.startsWith("hand:") && (p.refs.length ? p.refs : direct).includes(e.id)
    );
    const fallbackBinding = db.auth.bindings.find(
      (b) => !b.localOnly && !db.auth.selection.paused?.includes(b.source)
    );
    const b =
      (base &&
        db.auth.bindings.find(
          (b) => b.source === base.source && !b.localOnly && !db.auth.selection.paused?.includes(b.source)
        )) ??
      fallbackBinding;
    const scopeSource = b?.source ?? "local:hand";
    const scopeCategory = b?.category ?? "capture";
    const scopeAccount = b?.account ?? owner;
    const scopeDomain = b?.domain ?? "work";
    const allowed: Record<string, string> = JSON.parse(proof.sentences);
    const origin = key("local", owner, ref.id, p.id);
    const version = hash(origin, p.revision, p.digest);
    const original: StoredOriginal = {
      id: "hand:" + key(origin, version),
      source: scopeSource,
      category: scopeCategory,
      account: scopeAccount,
      domain: scopeDomain,
      object: origin,
      origin,
      version,
      title: "记忆正文",
      actor: "本人编辑",
      locator: "记忆正文 · 第" + p.revision + "版段落",
      text: p.text,
      when: proof.authored,
      collected: proof.authored,
    };
    for (const f of localPromises(original, m)) {
      const since = allowed[sentenceKey(f.claim.quote)];
      if (
        !since ||
        seen.has(f.claim.value) ||
        external.some((e) => e.attribute === "本人承诺" && e.value === f.claim.value)
      )
        continue;
      f.localParagraph = { document: ref.id, anchor: p.id };
      f.original = { ...original, when: since };
      f.view.when = since;
      seen.add(f.claim.value);
      result.push(f);
    }
  }
  return result;
}
export function localCitation(
  db: CoreDatabase,
  doc: Reading & { documentRefs?: DocumentReference[]; evidence: EvidenceView[] },
  e: EvidenceView
) {
  const refs = doc.documentRefs ?? [];
  for (const r of refs) {
    if (!readableHeads(db, r.id, true).some((h) => h.state === "current")) continue;
    const p = db.get<Paragraph>(
      `SELECT n.data FROM library_current c JOIN library_nodes n
      ON n.document=c.document AND n.anchor=c.anchor AND n.revision=c.revision AND n.digest=c.digest
      WHERE c.document=? AND c.anchor=? AND c.revision=? AND c.digest=?`,
      r.id,
      r.anchor,
      r.revision,
      r.digest
    );
    if (
      p &&
      handwritten(
        db,
        doc,
        refs,
        [p],
        doc.evidence.filter((x) => !x.origin.startsWith("hand:"))
      ).some((f) => hash(f.view) === hash(e))
    )
      return p.text;
  }
}
