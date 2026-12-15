import { measureClause } from "./LibraryLanguage.js";
import type { CoreLink } from "../../../shared/src/LoomCoreTypes.js";
import { check } from "./Contracts.js";
import type { Matter, Observation } from "./Evidence.js";

interface Formula {
  label: string;
  op: "sum" | "difference" | "percent";
  left: number;
  right: number;
}
type Measure = { value: number; unit: string };

const normalize = (s: string) =>
  s
    .normalize("NFKC")
    .replace(/(\d),(?=\d{3}(?!\d))/g, "$1")
    .replace(/\s+/g, "");
const magnitude =
  /(-?\d+(?:\.\d+)?)([万亿千]?(?:元|人|名|位|件|单|个|户|吨|%|小时|天|分|台|套|份|家|笔|万|亿))/g;
const amounts = (s: string): Measure[] =>
  [...normalize(s).matchAll(magnitude)].map((m) => ({
    value: Number(m[1]),
    unit: m[2].replace(/[名位]$/, "人"),
  }));

function measurable(f: Observation) {
  const text = normalize(f.claim.value);
  const values = amounts(text);
  if (values.length !== 1 || text.match(/-?\d+(?:\.\d+)?/g)?.length !== 1) return;
  const amount = values[0];
  check(Number.isFinite(amount.value) && Math.abs(amount.value) < 1e12, "无法安全核算该数值");
  return amount;
}

export function quantity(f: Observation): Measure {
  const amount = measurable(f);
  check(amount, "复算需要只含单一数值与单位的依据");
  return amount;
}

// Only strip markers of time or amendment. Distinct metrics with the same unit
// or value must not become interchangeable (e.g. cost and revenue).
function metricName(label: string) {
  const key = label
    .replace(/\((?:(?:更正|修正|调整|变动|变化|变更|纠正)[前后]|原值|新值|现值|旧值)\)$/, "")
    .replace(
      /^(?:原始|原有|原先|原|目前|当前|现有|现|最新|结算时|结算|(?:更正|修正|调整|变动|变化|变更|纠正)[前后])/,
      ""
    )
    .replace(/(?:更正|修正|调整|变动|变化|变更|纠正)[前后]$/, "");
  return key.length >= 2 ? key : label;
}

const generic = /^(?:金额|数额|数值|数量|数目|原值|新值|现值|值)$/;

// Some readers put the actual measure in the verbatim subject and use a
// generic attribute such as “更正后金额”. Require a single named clause with
// this value directly attached to its subject, or a simple old → new pair.
// Never borrow a name from another clause or use a currency as the metric.
function namedAmount(f: Observation) {
  const subject = normalize(f.claim.subject).toLowerCase();
  const name = metricName(subject);
  if (name.length < 2 || generic.test(name) || /[\d,。;、!?]/.test(name)) return;
  const clauses = normalize(f.claim.quote)
    .toLowerCase()
    .split(/[,。;!?]/)
    .filter((s) => s.startsWith(subject));
  if (clauses.length !== 1) return;
  const tail = clauses[0].slice(subject.length);
  const values = [...tail.matchAll(magnitude)].map((m) => m[0]);
  const value = normalize(f.claim.value);
  if (values.filter((v) => v === value).length !== 1) return;
  if (
    !/^(?:为|是|:|=)?#(?:(?:应|现|需)?(?:更正|修正|纠正|改|调整|变更)为#)?$/.test(
      tail.replace(magnitude, "#")
    )
  )
    return;
  if (values.length === 2 && f.claim.kind === "correction" && values[1] !== value) return;
  return name;
}

function metric(f: Observation) {
  const label = metricName(normalize(f.claim.attribute).toLowerCase());
  return generic.test(label)
    ? { name: namedAmount(f), fromSubject: true }
    : { name: label, fromSubject: false };
}

function compatible(a: Observation, b: Observation) {
  // A reader may put the scope and rate in different fields across editions.
  // When both complete clauses carry a limit, use the named object and the
  // actual rate (per day, per night, etc.), even if their short labels agree.
  const before = measureClause(a.claim.quote),
    after = measureClause(b.claim.quote);
  if (before && after?.previous) {
    const name = (s: string) => normalize(s).replaceAll("的", "");
    const old = before.previous && a.claim.quote === b.claim.quote ? before.previous : before.amount;
    return (
      name(before.subject) === name(after.subject) &&
      normalize(old) === normalize(after.previous) &&
      normalize(after.previous).replace(/[\d.]/g, "") === normalize(after.amount).replace(/[\d.]/g, "") &&
      normalize(old).endsWith(normalize(a.claim.value)) &&
      normalize(after.amount).endsWith(normalize(b.claim.value))
    );
  }
  const x = metric(a),
    y = metric(b);
  if (!x.name || !y.name) return false;
  if (x.fromSubject || y.fromSubject) {
    return x.name === y.name && [a, b].every((f) => namedAmount(f) === x.name);
  }
  return (
    x.name === y.name ||
    (x.name.length >= 2 && y.name.length >= 2 && (x.name.endsWith(y.name) || y.name.endsWith(x.name)))
  );
}

// A request and its answer, or an open question and its resolution, express
// different commitments even when both happen to contain a count.
function quantitativeChange(a: Observation, b: Observation) {
  return (
    !["open", "request", "idea"].includes(a.claim.kind) &&
    (b.claim.kind === "change" || b.claim.kind === "correction" || compatible(a, b))
  );
}

/** Quantity-bearing transitions are directional. Dates, appointments and other
 * nonquantitative changes continue to use their own evidence rules. */
export function checkMeasures(a: Observation, b: Observation, correction: boolean) {
  if (!correction && !quantitativeChange(a, b)) return;
  const to = measurable(b),
    from = measurable(a);
  if (!to && !from) return;
  check(from && to && from.unit === to.unit, "原值与现值必须是同单位的指标");
  check(compatible(a, b), "变更前后必须对应同一指标");
  const quote = normalize(b.claim.quote);
  const pivot = quote.search(
    correction ? /(?:更正|纠正|修正|改)为/ : /(?:后发生|后调整|现为|变为|调整为|改为)/
  );
  if (pivot < 0) return;
  const matches = (s: string, value: Measure) =>
    amounts(s).some((x) => x.unit === value.unit && x.value === value.value);
  check(matches(quote.slice(pivot), to), "更正关系应指向正确值");
  const prior = quote.slice(0, pivot);
  if (amounts(prior).some((x) => x.unit === from.unit)) {
    check(matches(prior, from), "变更左端与原文指明的原值不符");
  }
}

function basis(rate: Observation) {
  const left = normalize(rate.claim.quote).split(normalize(rate.claim.value));
  if (left.length !== 2) return;
  return left[0].match(/(?:按(?:照)?|以|基于|占)([^，。；、:\d%]{2,24}?)的?$/)?.[1];
}

function sameBasis(amount: Observation, name: string) {
  const { name: key, fromSubject } = metric(amount);
  return !!key && (key === name || (!fromSubject && key.length >= 2 && name.endsWith(key)));
}

/** Fill omitted arithmetic only when a verified transition supplies both operands.
 * A percentage is eligible for automatic use only if its original names this base
 * explicitly and there is no competing rate. Never multiply by a nearby percentage. */
export function completeFormulas(m: Matter, links: CoreLink[], input: Formula[]) {
  const facts = m.facts;
  const formulas = input.slice();
  const at = (i: number) => {
    const f = facts[i - 1];
    check(f, "引用的事实编号不存在");
    return f;
  };
  for (const c of input) {
    if (c.op !== "percent") continue;
    const rate = at(c.right);
    const name = basis(rate);
    check(!name || sameBasis(at(c.left), name), "比例原文给出的计算基数与指标不符");
  }
  const indices = new Map(facts.map((f, i) => [f.view.id, i + 1]));
  const identical = (x: number, y: number) => {
    if (x === y) return true;
    const a = at(x),
      b = at(y);
    return normalize(a.claim.value) === normalize(b.claim.value) && compatible(a, b);
  };
  const add = (op: Formula["op"], left: number, right: number, label: string) => {
    const found = formulas.find((c) => c.op === op && identical(c.left, left) && identical(c.right, right));
    if (found) return found;
    const c = { op, left, right, label };
    check(formulas.length < 24, "需复算的项目过多，请拆分指标");
    formulas.push(c);
    return c;
  };
  for (const edge of links) {
    if (edge.relation !== "revision" && edge.relation !== "correction") continue;
    const left = indices.get(edge.left)!,
      right = indices.get(edge.right)!;
    const a = at(left),
      b = at(right);
    if (!quantitativeChange(a, b)) continue;
    const old = measurable(a),
      current = measurable(b);
    if (!old || !current || old.value === current.value || old.unit === "%") continue;
    const change = add("difference", left, right, "原值与变更后数值的差额");
    const rates = facts.flatMap((f, i) => {
      if (!/[%％]/.test(f.claim.value) || !["fact", "decision", "result"].includes(f.claim.kind)) return [];
      const name = basis(f);
      if (!name || !sameBasis(a, name) || !sameBasis(b, name)) return [];
      if (/拟|如果|可能|暂未|草案|待定|建议|讨论|假设|未批准|尚未/.test(f.claim.quote)) return [];
      return measurable(f)?.unit === "%" ? [i + 1] : [];
    });
    if (!rates.length || rates.some((id) => !identical(id, rates[0]))) continue;
    add("percent", change.left, rates[0], "按原值复算");
    add("percent", change.right, rates[0], "按变更后数值复算");
  }
  return formulas;
}
