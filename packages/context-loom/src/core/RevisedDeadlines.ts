import { check, unique } from "./Contracts.js";
import type { Observation } from "./Evidence.js";
import { disposition, future } from "./FactStatus.js";
import { obligation, requested } from "./Obligations.js";
import type { Analysis, Candidate, Context } from "./Reasoning.js";

const time =
  /(?:(?:本|下|这|上)?(?:周|星期)[一二三四五六日天]|今天|明天|后天|今日|明日|(?:\d{4}年)?\d{1,2}月\d{1,2}[日号]|\d{4}-\d\d-\d\d)(?:[ T]?(?:上午|下午|晚上)?\d{1,2}(?:[:：]\d{2}(?::\d{2})?(?:Z|[+-]\d\d:\d\d)?|点(?:半|\d{1,2}分)?))?/g;
const steps =
  /提交|报送|上报|复核|签发|回复|答复|交付|上传|发布|审核|审批|核对|汇总|确认|反馈|完成|起草|编制|发送|整理|办理/g;
const qualify =
  /拟|猜|据说|听说|转述|是否|能否|预计|打算|暂定|尚无|没有|不再|并未|未确认|撤回|撤销|取消|作废|如若|假如|[?？“”]/;
const transition =
  /^(?:之?前)?(?:已|现已)?(?:正式)?(?:调整|变更|延期|推迟|延后|提前|改期|改|延)(?:到|至|为)$/;

function changeOf(ctx: Context, ask: Observation, update: Observation, old: string) {
  const { claim: c, original: o } = update;
  const { group, period, topic } = ask.claim;
  if (
    !["change", "decision"].includes(c.kind) ||
    disposition(update, ctx.at) !== "原文" ||
    qualify.test(c.quote) ||
    !/正式|已决定|确认|批准|核定/.test(c.quote) ||
    o.domain !== ask.original.domain ||
    group !== c.group ||
    period !== c.period ||
    topic !== c.topic ||
    !(Date.parse(o.when) <= Date.parse(ctx.at)) ||
    c.quote !== o.text.slice(c.start, c.end) ||
    (c.start > 0 && !/[。；;！!\n]/.test(o.text[c.start - 1])) ||
    (c.end < o.text.length && !/[。；;！!\n]$/.test(c.quote) && !/[。；;！!\n]/.test(o.text[c.end]))
  )
    return;
  if (c.effective && /生效|执行|起算/.test(c.quote) && future(update, ctx.at)) return;
  const parts = c.quote.split(/[，,。；;！!\n]/).filter((s) => s.includes(old));
  if (parts.length !== 1) return;
  const [line] = parts;
  const dates = [...line.matchAll(time)];
  if (
    dates.length !== 2 ||
    dates[0][0] !== old ||
    dates[1][0] === old ||
    !c.value.includes(dates[1][0]) ||
    !transition.test(line.slice(dates[0].index + old.length, dates[1].index).trim())
  )
    return;
  const assignment = requested(ask);
  const label = line.slice(0, dates[0].index);
  const matching = unique((label.match(steps) ?? []).filter((s) => assignment.includes(s)));
  // A matching day alone never transfers a deadline between steps. With
  // several owners, the change must also disambiguate the person or team.
  if (matching.length !== 1) return;
  const [step] = matching;
  const actor = c.subject;
  if (
    actor &&
    (label.includes(actor + step) || label.includes(actor + topic) || label.includes(actor + "的" + topic)) &&
    actor !== ask.claim.subject &&
    actor !== ctx.me.name &&
    ![group, period, topic, step].some((s) => s.includes(actor)) &&
    !assignment.includes(actor)
  )
    return;
  const same = (other: Observation) =>
    other.claim.kind === "request" &&
    requested(other).includes(step) &&
    requested(other).includes(old) &&
    obligation(other) !== obligation(ask);
  if (
    ctx.matter.facts.some(
      (f) =>
        same(f) &&
        (f.claim.subject === ask.claim.subject ||
          !label.includes(ask.claim.subject) ||
          label.includes(f.claim.subject))
    )
  )
    return;
  if (!label.includes(topic) && !label.includes(ask.claim.subject) && !/(?:本|同)(?:期|批|次)/.test(label))
    return;
  return dates[1][0];
}

export type DeadlineChange = { due: string; previous: string[]; refs: number[] };

/** A model can nominate a revision. Only a directed, supported path from
 * the exact assignment through literal old/new dates can change its due. */
export function revisedDeadline(
  ctx: Context,
  analysis: Analysis,
  ask: Observation
): DeadlineChange | undefined {
  if (analysis.separate || !analysis.links.some((l) => l.relation === "revision")) return;
  const { facts } = ctx.matter;
  const assignment = requested(ask);
  const matches = assignment.match(time) ?? [];
  if (
    matches.length !== 1 ||
    !ask.claim.quote ||
    ask.original.text.slice(ask.claim.start, ask.claim.end) !== ask.claim.quote
  )
    return;
  const [first] = matches;
  const known = new Map(facts.map((f, i) => [f.view.id, { f, n: i + 1 }]));
  const basis = new Set(analysis.support);
  let active = facts
    .filter((f) => f.claim.kind === "request" && obligation(f) === obligation(ask))
    .map((f) => f.view.id);
  let due = first;
  const previous: string[] = [],
    refs: number[] = [];
  for (let i = 0; i < analysis.links.length; i++) {
    const next = analysis.links.flatMap((edge) => {
      if (
        edge.relation !== "revision" ||
        !active.includes(edge.left) ||
        !basis.has(edge.left) ||
        !basis.has(edge.right)
      )
        return [];
      const a = known.get(edge.left),
        b = known.get(edge.right);
      if (!a || !b || !(Date.parse(b.f.original.when) > Date.parse(a.f.original.when))) return [];
      const value = changeOf(ctx, ask, b.f, due);
      return value ? [{ value, a, b }] : [];
    });
    if (!next.length) break;
    previous.push(due);
    refs.push(...next.flatMap((v) => [v.a.n, v.b.n]));
    active = next.map((v) => v.b.f.view.id);
    if (
      unique(next.map((v) => v.value)).length !== 1 ||
      analysis.links.some(
        (l) => l.relation === "conflict" && (active.includes(l.left) || active.includes(l.right))
      )
    )
      return { due: "", previous, refs: unique(refs) };
    due = next[0].value;
  }
  if (refs.length) return { due, previous: previous.filter((s) => s !== due), refs: unique(refs) };
}

export function checkCurrentDate(text: string, change: DeadlineChange) {
  check(
    !(text.match(time) ?? []).some((s) => change.previous.includes(s)),
    "期限必须采用已生效的改期，不能沿用旧日期"
  );
}

export function applyDeadline(c: Candidate, change: DeadlineChange) {
  check(!c.due || c.due.trim().replace(/之?前$/, "") === change.due, "期限必须采用同一责任的正式改期");
  checkCurrentDate(c.title, change);
  return { ...c, due: change.due, refs: unique([...c.refs, ...change.refs]) };
}
