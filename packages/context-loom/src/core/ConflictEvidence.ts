import type { CoreLink, EvidenceView } from "../../../shared/src/LoomCoreTypes.js";
import { parsedAmounts } from "./Obligations.js";

function includesAnyTerm(text: string, terms: readonly string[]): boolean {
  return terms.some((term) => text.includes(term));
}

const clean = (s: string) => s.normalize("NFKC").replace(/\s+/g, "");
const supported = ["fact", "open", "decision", "result"];

// A number anywhere in the shared quotation is not the value of every claim.
// Only an isolated quantity can anchor this narrow check. Leave qualitative
// disagreements, comparisons of ranges and statements about policy alone.
function quantity(f: EvidenceView) {
  const raw = clean(f.value);
  const [measure] = parsedAmounts(raw);
  if (!measure || raw.replace(/[名位]$/, "人") !== measure.amount + measure.unit) return;
  if (!Number.isFinite(Number(measure.amount))) return;
  return measure;
}

function sameQuote(a: EvidenceView, b: EvidenceView) {
  return (
    a.source === b.source &&
    a.origin === b.origin &&
    a.version === b.version &&
    a.start === b.start &&
    a.end === b.end &&
    a.quote === b.quote
  );
}

// Both the extracted attributes and the actual predicate next to each value
// must identify the same measurement. A common unit or a suffix like “金额”
// alone cannot establish that. Strip a document label only if it occurs here.
function metric(a: EvidenceView, b: EvidenceView) {
  if (clean(a.subject) !== clean(b.subject) || clean(a.effective) !== clean(b.effective)) return;
  const left = clean(a.attribute),
    right = clean(b.attribute);
  let n = 0;
  while (n < Math.min(left.length, right.length) && left.at(-n - 1) === right.at(-n - 1)) n++;
  if (n < 2) return;
  const field = left.slice(-n);
  function predicate(f: EvidenceView) {
    const parts = clean(f.quote).split(clean(f.value));
    if (parts.length !== 2 || /[\d.+-]$/.test(parts[0])) return;
    let name = parts[0]
      .split(/[，,。；;！？!?\n]/)
      .at(-1)!
      .replace(/(?:为|是|共|合计|总计|:|=)+$/, "");
    const label = clean(f.attribute).slice(0, -n);
    if (label && name.startsWith(label)) {
      // Do not discard a business unit, person or region as if it were the
      // document name. “东区人数” and “西区人数” need different comparisons.
      if (!/(?:表|书|文件|文档|报告|纪要|清单|台账|名册|记录|单据|手册|附件|邮件)$/.test(label)) return;
      name = name.slice(label.length).replace(/^(?:中|写|显示|记录|列明|的)+/, "");
    }
    return name.endsWith(field) ? name : undefined;
  }
  const name = predicate(a);
  return name && name === predicate(b) ? { name, field } : undefined;
}

// Never move a label onto a different number to rescue a model explanation.
// Accept only a neutral cross-reference or a simple, direction-consistent
// comparison. Extra actors, negation, a third value or an unclear attribution
// require the model to disambiguate rather than rewriting its explanation.
function consistent(
  why: string,
  a: EvidenceView,
  b: EvidenceView,
  { name, field }: { name: string; field: string }
) {
  let rest = clean(why);
  if (/^(?:同一事项的)?(?:另一项|其他|相关|补充)?(?:依据|材料|记录)[。.]?$/.test(rest)) return true;
  if (!includesAnyTerm(rest, ["不同", "不一致", "冲突", "差异", "分歧", "矛盾", "不能同时成立"]))
    return false;
  if (rest.includes(clean(a.value)) !== rest.includes(clean(b.value))) return false;
  for (const f of [a, b]) {
    const attr = clean(f.attribute),
      value = clean(f.value);
    for (const label of [attr, attr.slice(0, -field.length)]) {
      if (!label) continue;
      for (const verb of ["为", "是", ":", "=", ""]) rest = rest.replaceAll(label + verb + value, "");
    }
  }
  rest = rest
    .replaceAll(clean(a.value), "")
    .replaceAll(clean(b.value), "")
    .replaceAll(name, "")
    .replaceAll(field, "");
  return !rest.replace(
    /不能同时成立|不一致|不同|冲突|差异|分歧|矛盾|数值|数量|口径|数字|记录|材料|文件|两份|两项|两个|双方|两者|存在|之间|分别|与|和|有|的|为|[、,。.;:]/g,
    ""
  );
}

function checkPair(
  facts: EvidenceView[],
  selected: Set<string>,
  edge: CoreLink,
  a: EvidenceView,
  b: EvidenceView
) {
  const x = quantity(a),
    y = quantity(b);
  if (!!x === !!y) return edge;
  const anchor = x ? a : b,
    other = x ? b : a;
  const amount = x ?? y!;
  if (
    !supported.includes(anchor.type) ||
    !["request", "open", "fact"].includes(other.type) ||
    parsedAmounts(other.value).length ||
    sameQuote(anchor, other)
  )
    return edge;
  const different = (m: typeof amount) =>
    m.unit === amount.unit && Number(m.amount) !== Number(amount.amount);
  const quoted = parsedAmounts(other.quote).filter((m) => m.unit === amount.unit);
  if (!quoted.some(different)) return edge;
  // A non-numerical fact with the same field may genuinely dispute a value
  // (for instance, “not approved”). Never invent a quantitative replacement.
  if (clean(other.attribute) === clean(anchor.attribute)) return edge;
  if (quoted.length !== 1 || parsedAmounts(anchor.quote).filter((m) => m.unit === amount.unit).length !== 1)
    return;
  const alternatives = facts.filter((f) => {
    if (f.id === other.id || !sameQuote(f, other)) return false;
    const m = quantity(f);
    return m && m.unit === amount.unit;
  });
  if (alternatives.length !== 1 || !selected.has(anchor.id)) return;
  const [candidate] = alternatives;
  if (!supported.includes(candidate.type) || !selected.has(candidate.id) || !different(quantity(candidate)!))
    return;
  const label = metric(candidate, anchor);
  if (!label || !consistent(edge.why, candidate, anchor, label)) return;
  return x ? { ...edge, right: candidate.id } : { ...edge, left: candidate.id };
}

/** Shared by validated S2 output, older in-memory work results and the
 * read-only display of an existing head. Never search beyond these facts. */
export function conflictEvidence(facts: EvidenceView[], support: string[], links: CoreLink[]) {
  if (!links.some((l) => l.relation === "conflict")) return links;
  const selected = new Set(support);
  const byId = new Map(facts.map((f) => [f.id, f]));
  const result: CoreLink[] = [];
  for (const link of links) {
    if (link.relation !== "conflict") {
      result.push(link);
      continue;
    }
    const a = byId.get(link.left),
      b = byId.get(link.right);
    if (!a || !b || a.id === b.id) continue;
    const edge = checkPair(facts, selected, link, a, b);
    if (
      edge &&
      !result.some((e) => e.relation === edge.relation && e.left === edge.left && e.right === edge.right)
    )
      result.push(edge);
  }
  return result;
}
