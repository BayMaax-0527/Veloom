import type {
  CoreDocument,
  CoreProposal,
  DocumentReference,
  EvidenceView,
} from "../../../shared/src/LoomCoreTypes.js";
import { unique, type StoredRevision } from "./Contracts.js";
import type { CoreDatabase } from "./Database.js";
import type { Matter } from "./Evidence.js";
import { directNodes, sortedReferences } from "./LibraryLinks.js";
import { asReference, loadParts, manifest, readableHeads, type Paragraph } from "./LibraryStorage.js";
import { terminology } from "./LibraryRouting.js";
import { obligation, parsedAmounts, withoutAmounts } from "./Obligations.js";

type Reading = Pick<CoreDocument, "id" | "topic" | "period" | "group" | "evidence">;
const clean = (s: string) => s.normalize("NFKC").replace(/[，「」《》\s。,.！!、*#]/g, "");
const later = /下(?:一)?(?:期|批|轮|周|个月|年度|季度)|未来|明年|今后才|以后再/;
function supportsReading(doc: Reading, p: Paragraph) {
  if (p.refs.length) return p.refs.some((r) => doc.evidence.some((e) => e.id === r));
  if (p.period && doc.period && p.period !== doc.period) return false;
  const text = clean(p.text);
  if (later.test(text) && !doc.period.match(later)) return false;
  const period = text.match(/20\d{2}年(?:第?[一二三四1-4]季度|\d{1,2}月)?/g);
  if (period?.length && !period.some((value) => doc.period.includes(value))) return false;
  if (doc.topic.length >= 2 && text.includes(clean(doc.topic))) return true;
  const words = terminology(text);
  return doc.evidence.some((e) => {
    const supported = clean([e.attribute, e.subject, e.value, e.quote].join("\n"));
    return [...words].some((w) => w.length >= 2 && supported.includes(w));
  });
}

function extras(db: CoreDatabase, doc: Reading, ids: string[], run?: number) {
  const selected: Array<{ ref: DocumentReference; part: Paragraph }> = [];
  for (const id of ids) {
    const h = readableHeads(db, id, true, run)[0];
    if (!h) continue;
    const parts = loadParts(db, manifest(db, h));
    for (const part of parts) {
      if (!part.human || part.refs.length || !part.text.trim() || !supportsReading(doc, part)) continue;
      // A period-free note on a multi-period page needs a unique relevant interval.
      if (
        !part.period &&
        !part.text.includes(doc.period) &&
        new Set(parts.filter((p) => p.topic === doc.topic && p.period).map((p) => p.period)).size > 1
      )
        continue;
      selected.push({ ref: asReference(id, part), part });
    }
  }
  return selected;
}

export function noteDependents(db: CoreDatabase, id: string, parts: Paragraph[]) {
  if (!parts.length) return [];
  const docs = db.items<CoreDocument>(
    `SELECT data FROM matters WHERE state IN ('pending','current')
    AND id IN (SELECT context FROM library_uses WHERE document=?)`,
    id
  );
  return docs.filter((d) => parts.some((p) => supportsReading(d, p))).map((d) => d.id);
}

// Handwriting may be a question, quotation, tentative idea, correction or a decision.
// Adopt a choice only when a concise, affirmative statement uniquely identifies the
// same open question and an already checked option. Never invent an amount or recipient.
const undecided =
  /可能|大概|建议|讨论|听说|据说|草稿|假如|如果|若|是否|不确定|不要|不应|不宜|暂不|尚未|并未|待|未定|[?？“”"「」]|取消|撤回|撤销|作废|比如|例如|拟|暂时|临时|仅当|例外|取决于|除非|前提|或者|或|还是|改为|改成|不再|并非|无效|不成立|否认|上(?:一)?(?:期|批|轮|季度|年度)/;
const scope = /^(?:本批|本次|本期|本轮|这次|这批|此次|当前)/;
const normalizeChoice = (s: string) =>
  s
    .normalize("NFKC")
    .replace(/[\s*#]/g, "")
    .replace(/另列|另计|单独列(?:出|示)?|另行列出|分开列示/g, "单列");
const excluded = /单列|不(?:含|包含|计入|纳入|包括)/;
function quantities(clause: string) {
  return parsedAmounts(clause).map((q) => q.amount + q.unit);
}

// A shorthand exclusion can stand for one previously checked option. The
// relevant subcategory, its count and the treatment must be in the same clause.
function separation(option: string, label: string, basis: EvidenceView[]) {
  if (/不|非|无|勿|别|暂|除|仅|和|及|又|把|将|的|部分/.test(label)) return false;
  const measured = basis.filter(
    (e) =>
      e.type === "fact" &&
      [e.attribute, e.subject].some((s) => s.replace(/(?:人数|数量|总数|金额|个数|数额)$/, "") === label)
  );
  const values = new Set(measured.flatMap((e) => quantities(e.value)));
  if (values.size > 1 || !basis.some((e) => e.quote.includes(label))) return false;
  const other = basis.filter(
    (e) => e.type === "fact" && !measured.includes(e) && quantities(e.value).length === 1
  );
  const clauses = option.split(/[,。;:、()]/).filter(Boolean);
  let matched = false;
  for (const raw of clauses) {
    const clause = raw.replace(scope, "");
    if (!clause.includes(label)) {
      if (
        /纳入|包含|加上|计入|并入|合并|包括/.test(clause) &&
        !/^仅[^,]+(?:计入|纳入)(?:本批|本期|本次)?$/.test(clause)
      )
        return false;
      if (/另|也|仍|其余|除外|须|需|请|发送|转发|承诺|通知|报送给|提交给/.test(clause)) return false;
      const counts = quantities(clause);
      if (counts.length) {
        const named = other.filter((e) => {
          const name = e.attribute.replace(/(?:人数|数量|总数|金额|个数|数额)$/, "");
          return (!!name && clause.includes(name)) || (!!e.subject && clause.includes(e.subject));
        });
        const supported = new Set((named.length ? named : other).flatMap((e) => quantities(e.value)));
        if (counts.length !== 1 || supported.size !== 1 || !supported.has(counts[0])) return false;
      }
      continue;
    }
    const amounts = quantities(clause);
    if (amounts.length > 1 || amounts.some((n) => !values.has(n))) return false;
    const text = withoutAmounts(clause)
      .trim()
      .replace(/\s/g, "")
      .replace(
        /单列(?:且|并|并且)?不(?:计数|计入|纳入|并入)(?:本批|本次|本期|本轮)?(?:上报|统计)?(?:总数|人数|数量)?$/,
        "单列"
      );
    const pieces = text.split(label);
    if (pieces.length !== 2) return false;
    const [before, after] = pieces;
    const head =
      /^(?:将|把|另有)?$/.test(before) &&
      /^(?:的?人员|的?名额|名单|部分)?(?:单列|不计入|不纳入|不包括)(?:本批|本次|本期|本轮)?(?:上报|统计)?(?:总数|人数|数量)?$/.test(
        after
      );
    const tail = /^(?:不含|不计入|不纳入|不包括|不包含|单列)$/.test(before) && /^(?:人员|名单)?$/.test(after);
    if (!head && !tail) return false;
    matched = true;
  }
  return matched;
}
function optionFor(text: string, p: CoreProposal, basis: EvidenceView[]) {
  if (p.kind !== "decision" || !p.options.length || text.length > 160) return;
  const source = normalizeChoice(text).replace(
    /^(?:本人|我)?(?:已)?(?:决定|确认|确定|采用|按以下口径|选用)?[:：]?/,
    ""
  );
  if (!source || undecided.test(source) || later.test(source)) return;
  const words = clean(source).replace(scope, "");
  const separate = scope.test(source) && words.match(/^([\p{Script=Han}]{2,12}?)(?:单列|不计入|不纳入)$/u);
  const matches = p.options.filter((o) => {
    const value = normalizeChoice(o.text);
    if (undecided.test(value) || later.test(value)) return false;
    if (separate) return separation(value, separate[1], basis);
    if (clean(source) !== clean(value) && words !== clean(value)) return false;
    if (!excluded.test(value)) return true;
    // Exact repetition is not a shortcut around contradictions or swapped amounts.
    const labels = unique(
      basis
        .filter((e) => e.type === "fact")
        .flatMap((e) => [e.attribute, e.subject])
        .map((s) => s.replace(/(?:人数|数量|总数|金额|个数|数额)$/, ""))
        .filter((s) => s.length >= 2)
    );
    return labels.some((label) => separation(value, label, basis));
  });
  return matches.length === 1 ? matches[0] : undefined;
}

export function decisionsFromNotes(
  db: CoreDatabase,
  m: Matter,
  prior: CoreDocument | undefined,
  parts: Paragraph[],
  owner: string
) {
  type Ruling = NonNullable<StoredRevision["decision"]>;
  if (!owner || !prior || !parts.length) return [];
  const previous = db.get<{ choices: CoreProposal[]; owner: string }>(
    "SELECT value data FROM meta WHERE id=?",
    "libraryChoices:" + m.id
  );
  const open = prior.proposals.filter((p) => p.kind === "decision" && p.state !== "changed");
  const choices = open.length ? open : previous?.owner === owner ? previous.choices : [];
  const ids = new Set(m.facts.map((f) => f.view.id));
  const results: Ruling[] = [];
  for (const part of parts) {
    const candidates = choices.flatMap((p) => {
      if (
        !p.refs.every((r) => ids.has(r)) ||
        !p.refs.length ||
        !m.facts.some(
          (f) => f.claim.kind === "request" && p.refs.includes(f.view.id) && obligation(f) === p.request
        )
      )
        return [];
      const found = optionFor(
        part.text,
        p,
        m.facts.filter((f) => p.refs.includes(f.view.id)).map((f) => f.view)
      );
      return found ? [{ proposal: p.id, basis: p.refs, text: found.text, owner, request: p.request }] : [];
    });
    if (candidates.length === 1) results.push(candidates[0]);
  }
  return results.filter(
    (r) => !results.some((other) => r.request === other.request && r.text !== other.text)
  );
}

export function adopted(db: CoreDatabase, m: Matter, run?: number) {
  const evidence = m.facts.map((f) => f.view);
  const direct = directNodes(db, { evidence }, run);
  const extra = extras(db, { ...m, evidence }, unique(direct.map((n) => n.ref.id)), run);
  const all = [...direct, ...extra];
  const human = all
    .map((n) => n.part)
    .filter((p) => p.human && p.text.trim() && supportsReading({ ...m, evidence }, p));
  // Read the committed wording even for a single observation. The indexed claims
  // establish provenance, not a substitute for the meaning of the paragraph.
  // Never expose the rest of a mixed paragraph outside its authorized reading.
  const indices = new Map(evidence.map((e, i) => [e.id, i + 1]));
  const readings = direct.flatMap(({ part, ref }) => {
    if (part.human || !part.text.trim() || (!part.pattern && part.refs.length !== ref.refs.length)) return [];
    return [
      {
        text: part.text,
        facts: ref.refs.map((r) => indices.get(r)!).sort((a, b) => a - b),
        aggregate: !!part.pattern,
      },
    ];
  });
  return { refs: sortedReferences(all), human, readings };
}
