/** Offline model double for deterministic regressions. Not used by live acceptance. */
import type {
  Binding,
  Original,
  ReadPage,
  Request,
  Services,
} from "../../packages/context-loom/src/core/Contracts.js";
import { composeReplay, libraryReplay } from "./LibraryReplay.js";
import { page } from "./CoreSamples.js";

interface Described {
  topic: string;
  period: string;
  group: string;
}
interface Atom {
  kind: string;
  value: string;
  attribute: string;
  quote: string;
  subject: string;
  effective: string;
}
type Incoming = Atom & { doc: string; n: number; source: string };
interface Context extends Described {
  facts: Incoming[];
  myRequests: number[];
  answered: number[];
  unchecked: number[];
  decisions: string[];
  notes: string[];
}

const fixtureHeader = /(\S+组) (\d{4}年.季度) (\S+?)。/u;
function extract(content: string, block: number) {
  const found = content.match(fixtureHeader);
  if (!found) return { block, status: "irrelevant", reason: "非测试事项", claims: [] };
  const [, group, period, topic] = found;
  const claims: Array<Atom & Described> = [];
  const add = (kind: string, attribute: string, value: string, subject = "", effective = "") => {
    claims.push({ group, period, topic, kind, attribute, value, quote: content, subject, effective });
  };
  const tail = content.slice(content.indexOf(found[0]) + found[0].length);
  if (tail.includes("回复确认")) {
    add("request", "回复确认人数", "周三前回复确认本批是否按15人上报", "陈澈");
    if (tail.includes("周南上传")) add("request", "上传附件", "上传", "周南");
  } else if (tail.includes("核对名册")) {
    add("fact", "正式人数", "12人");
    add("fact", "候补人数", "3人");
  } else if (tail.includes("本批确认")) add("result", "上报人数", "按正式12人上报，3名候补单列");
  else if (tail.includes("尚未决定")) add("open", "候补口径", "尚未决定", "陈澈");
  else if (tail.includes("已批准")) add("decision", "批准人数", "15人");
  else if (tail.includes("调整为二级标题")) {
    add("request", "调整说明书", "说明书格式调整为二级标题", "陈澈");
    add("open", "审批表人数", "40人");
  } else if (tail.includes("待核准")) add("open", "说明书人数", "60人");
  else if (tail.includes("董事会正式任命")) add("appointment", "项目负责人", "李总", "李总", "即日生效");
  else if (tail.includes("张总负责")) add("fact", "负责人", "张总");
  else if (tail.includes("讨论")) add("idea", "讨论", "讨论");
  else if (tail.includes("重复统计")) add("correction", "营业额", "980万元");
  else if (tail.includes("后发生退单")) add("change", "营业额", "980万元");
  else if (tail.includes("营业额的10%")) {
    add("fact", "营业额", "1200万元");
    add("fact", "分成比例", "10%");
  } else add("fact", "进展", tail.slice(0, 80) || topic);
  return { block, status: "facts", reason: "", claims };
}

function summarize({ facts, decisions, topic }: Context) {
  const refs = facts.map((f) => f.n);
  const counts = facts.filter((f) => f.kind === "open" && /^\d+(?:\.\d+)?[\p{Script=Han}%]+$/u.test(f.value));
  const [a, b] = counts;
  const compared =
    counts.length === 2 &&
    a.doc !== b.doc &&
    a.subject === b.subject &&
    a.attribute.slice(-2) === b.attribute.slice(-2) &&
    a.value !== b.value &&
    a.value.replace(/^[\d.]+/, "") === b.value.replace(/^[\d.]+/, "");
  // Compare the two pending measurements. Their quotations may also include
  // a request about a different field, in any position in the input.
  const links = compared
    ? [
        {
          left: a.n,
          right: b.n,
          relation: "conflict",
          why: a.attribute + "为" + a.value + "，" + b.attribute + "为" + b.value + "，两项记录不一致。",
        },
      ]
    : facts.slice(1).map((f) => ({
        left: facts[0].n,
        right: f.n,
        relation: "detail",
        why: "同一事项的另一项依据",
      }));
  const has = (text: string) => facts.some((f) => f.quote.includes(text));
  let summary = "本期材料已归入" + topic + "。";
  const unknowns: string[] = [];
  if (has("核对名册")) summary += "名册正式12人，另有候补3人。";
  if (has("回复确认")) summary += "来信要求周三前确认是否按15人上报，附件由周南负责。";
  if (has("尚未决定") && !decisions.length && !has("本批确认"))
    unknowns.push("候补是否计入本次上报尚未确定。");
  if (has("已批准")) summary += "评审委员会已批准包含候补的15人。";
  if (has("本批确认")) summary += "本人已答复按正式12人上报，3名候补另列。";
  if (has("40人") && has("60人")) {
    summary += "审批表40人，说明书60人。可以独立调整标题格式。";
    unknowns.push("试点人数尚未核准。");
  }
  if (has("董事会正式任命")) summary += "李总已接替张总。";
  else if (has("张总负责")) summary += "张总负责项目。";
  const calculations = [];
  const left = facts.find((f) => f.value === "1200万元");
  const right = facts.find((f) => f.value === "980万元");
  const rate = facts.find((f) => f.value === "10%");
  if (left && right && rate) {
    const corrected = right.kind === "correction";
    summary += corrected ? "原结算重复统计，营业额更正为980万元。" : "原结算1200万元正确，退单后为980万元。";
    links.push({
      left: left.n,
      right: right.n,
      relation: corrected ? "correction" : "revision",
      why: summary,
    });
    calculations.push(
      { label: "差额", op: "difference", left: left.n, right: right.n },
      { label: "调整前分成", op: "percent", left: left.n, right: rate.n },
      { label: "调整后分成", op: "percent", left: right.n, right: rate.n }
    );
  }
  return { summary, refs, unknowns, links, calculations };
}

export const decisionOptions = [
  { text: "按正式12人上报，3名候补另列", impact: "单列候补，便于辨认正式名单范围。" },
  { text: "按15人上报，包含3名候补", impact: "本次总数将包含候补，需要标明构成。" },
];
export function judgeResult(ctx: Context) {
  const { facts, myRequests, unchecked, answered, decisions } = ctx;
  const refs = facts.map((f) => f.n);
  const actions = [];
  for (const request of myRequests) {
    if (answered.includes(request) || unchecked.includes(request)) continue;
    const ask = facts[request - 1];
    const base = {
      title: "核对要求",
      why: "对方明确要求本人确认。",
      request,
      refs,
      target: 0,
      priority: "high",
      options: [] as typeof decisionOptions,
      cost: "low",
      risk: "",
      due: "",
    };
    if (ask.attribute === "调整说明书") {
      const target = facts.find((f) => f.attribute === "说明书人数" && f.source === "workspace");
      if (target)
        actions.push({
          ...base,
          kind: "patch",
          title: "调整说明书标题格式",
          why: "只调整标题级别，保留待核准的人数。",
          target: target.n,
        });
    } else if (ask.attribute === "回复确认人数") {
      const common = { ...base, due: "周三前", risk: "仅向原发件人确认汇总人数，避免披露实名名单。" };
      if (decisions.length || facts.some((f) => f.kind === "decision")) {
        actions.push({ ...common, kind: "draft", title: "回复本批上报人数", target: request });
      } else if (facts.some((f) => f.attribute === "候补人数") && facts.some((f) => f.kind === "open")) {
        actions.push({
          ...common,
          kind: "decision",
          title: "候补是否计入本批上报人数？",
          why: "名册把正式和候补分列，来信中的人数包含候补，会议尚未定下口径。",
          options: decisionOptions,
        });
      }
    }
  }
  let conclusion =
    actions[0]?.kind === "decision"
      ? "先确认候补口径，再回复本批人数。"
      : actions.length
        ? "已能准备待审内容。"
        : "当前没有需要本人处理的事项。";
  if (answered.length) conclusion = "本人已经回复本次要求，无需重复答复。";
  if (unchecked.length) conclusion = "未能核对已发送范围，暂缓回复建议。";
  return { refs, conclusion, actions, reasons: actions.length ? [] : [conclusion] };
}

export function replay(request: Pick<Request, "input" | "stage">) {
  const input = JSON.parse(request.input);
  switch (request.stage) {
    case "S1":
      return {
        results: input.blocks.map((b: { content: string; block: number }) => extract(b.content, b.block)),
      };
    case "S2":
      return input.units
        ? (input.composition ? composeReplay : libraryReplay)(input.units)
        : summarize(input);
    case "S3":
      return judgeResult(input);
    case "S4":
      return input.kind === "patch"
        ? { before: "# 试点流程", after: "## 试点流程", body: "", risk: "" }
        : {
            body: input.decisions.some((d: string) => d.includes("12人"))
              ? "本批按正式12人上报，另有3名候补单列。"
              : "本批确认按15人上报，含3名候补。",
            before: "",
            after: "",
            risk: "",
          };
  }
}

export const fixtureModel = "offline-replay";
export function offline(sources: Map<string, Original[]>): Services & { calls: Request[] } {
  const calls: Request[] = [];
  return {
    calls,
    async *read(b: Binding, { until }): AsyncGenerator<ReadPage> {
      yield page(b, sources.get(b.source) ?? [], until);
    },
    async infer(request, signal) {
      signal.throwIfAborted();
      calls.push(request);
      return { text: JSON.stringify(replay(request)), reported: fixtureModel, tokens: 1 };
    },
    async check(signal) {
      signal.throwIfAborted();
    },
    progress() {},
  };
}
