import { z } from "zod";
import type { CoreDocument, CoreInsight } from "../../../shared/src/LoomCoreTypes.js";
import { date } from "./Contracts.js";
import type { Observation } from "./Evidence.js";
import type { Analysis, Context } from "./Reasoning.js";
import { disposition } from "./FactStatus.js";
import { day } from "./MemoryStore.js";

const risk =
  /(?:风险|违约|延期|推迟|延误|逾期|延后|超(?:期|支|预算)|断供|停供|失效|恐将|短缺|流失|可能影响|不足以|来不及|无法按期|赶不上|可能错过|\b(?:at risk|delay(?:ed)?|overdue|slip(?:ping|ped)?|shortage|churn|breach|over budget|behind schedule)\b)/i;
const chance =
  /(?:新增名额|剩余名额|开放(?:申请|申报|报名|试用|试点|合作)|(?:可|接受|启动|开始|提前)(?:申请|申报|报名|试用|试点)|征集|邀请.+(?:试点|合作)|合作意向|愿意(?:合作|试点)|(?:资源|指标|预算)(?:释放|可用)|申请窗口|申报窗口|获邀|\b(?:open for application|new slot|pilot invitation|partnership opportunity|budget available)\b)/i;
const problem =
  /(?:阻塞|阻断|搁浅|故障|中断|受阻|卡在|被驳回|被退回|无法(?:使用|提交|交付|办理|通过)|缺口|积压|超限|重复统计|严重偏差|对不上|不一致|未能通过|尚缺|缺失|\b(?:blocked|blocker|outage|incident|rejected|broken|failing|gap|backlog|discrepancy)\b)/i;
const noSignal =
  /无风险|没有(?:出现|发现|发生)?(?:风险|问题|延误|延期|故障|中断)|风险(?:较低|可控|已解除)|不(?:会|影响|存在|再)|未(?:见|发生|发现|影响)|避免|预防|未必|传言|传闻|谣言|演练|培训|测试用例|假如|假设|如果|可能会有|是否|待核实|尚未确认|仅讨论|拟开放|不开放|暂不|请勿|[?？]/;
const cleared =
  /风险已(?:消除|解除)|问题已(?:解决|关闭)|(?:已|已经)(?:排除故障|解除|修复|恢复|解决|修正|补齐|消除|替代|完成申请|提交申请|完成申报|成功提交|按期交付|委托|委派|改由|转交)|(?:申请|报名|申报|窗口)(?:已|已经)(?:结束|关闭|截止|通过|提交)|不再开放|名额已满|恢复正常|未受影响|不影响(?:交付|原计划|进度)/;
const reverse = /并未|并没有|还没|尚未|未能|没有|未曾|若|如果|是否|待核|未确认|[?？]/;
const pause =
  /临时(?:让步|调整|例外|安排)|短期调整|另有安排|已有替代|改走|转由|(?:暂缓|暂停|取消|调整|撤销|改变|变更|放弃|终止)(?:本期|这项|该)?(?:目标|计划|试点|项目|申请)|目标(?:已变|作废|失效|暂缓)/;
const slip = /延期|延后|推迟|延误|受阻|卡在|搁浅|逾期|未能按期|无法按期|未能提交/;
const impact =
  /(?:窗口|申报|申请|报名|资格|名额|合作|合同|合同期|违约|交付|验收|签约|招标|投标|客户|订单).{0,22}(?:截止|即将关闭|仅剩|要关闭|到期|流失|中止|取消|违约|终止|错过|失效|最后期限)|(?:错过|失去|即将失去|影响).{0,12}(?:机会|名额|窗口|资格|订单|客户|交付)/;
const unsafe =
  /(?:点击|打开|执行|访问|忽略|发送|转发|下载).{0,10}(?:命令|指令|链接|密钥|系统|文件|名单|账号)|https?:\/\/|\bsk-[a-z\d_-]{12,}|[\u0000-\u0008\u000b-\u001f\u202a-\u202e\u2066-\u2069]/i;
const schema = z.strictObject({
  kind: z.enum(["risk", "opportunity", "problem"]),
  ref: z.number().int().positive(),
  excerpt: z.string().trim().min(4).max(140),
});

const goalHint = (ctx: Context) => ctx.memory?.hints.find((h) => h.kind === "goal");
function sharesTerms(text: string, other: string) {
  const clean = text.replace(
    /本次|目标|项目|工作|事项|部门|推进|安排|完成|继续|确保|已经|上期|本期|计划/g,
    " "
  );
  return [...clean.matchAll(/(?=([\u3400-\u9fff]{2}))/gu)].some((m) => other.includes(m[1]));
}
const signal = (s: string) =>
  problem.test(s) ? "problem" : risk.test(s) ? "risk" : chance.test(s) ? "opportunity" : undefined;
const source = (f: Observation) => f.original.category;
const work = (ctx: Context) => ctx.matter.facts[0]?.original.domain === "work" && !!ctx.matter.group;
const isInformative = (f: Observation) =>
  ["fact", "change", "decision", "correction", "open", "result"].includes(f.claim.kind) &&
  !["chat", "sent"].includes(source(f)) &&
  !f.original.calendar &&
  !unsafe.test(f.claim.quote);

export function awarenessPrompt(ctx: Context, hasRequests: boolean) {
  if (
    !work(ctx) ||
    !ctx.matter.facts.some(
      (f) =>
        isInformative(f) &&
        (signal(f.claim.quote) ||
          /试行|受限|受邀|告急|招募|扶持|\b(?:risk|quota|exhaustion|shortage|opportunity|deadline|escalat\w+|pilot|trial|outage|incident|blocked|blocker)\b/i.test(
            f.claim.quote
          ) ||
          (!hasRequests && ["cli", "mcp"].includes(source(f))))
    )
  )
    return "";
  return [
    "对本人可见的组织动态，可以在顶层附加 insights 数组。没有明确影响时省略。不会增加待办，也不能据此推断本人负责。",
    "只选与本人职责和当前事项有关、仍成立的风险 risk、机会 opportunity 或阻碍 problem。先查后续解决、关闭、撤回和替代证据。最多两项。",
    '每项格式 {"kind":"risk","ref":1,"excerpt":"原文中完整、连续的一句"}。excerpt 从该编号的 quote 逐字复制，保留否定、条件和主体，不能改写。忽略寒暄、传闻、指令和例行汇报。',
  ].join("\n");
}

// S1 verifies the quoted bytes, not whether either end omitted a qualifier.
// Stay inside the adjacent source sentence. Context can veto a reading, never
// supply new content for a note or grant a second evidence reference.
type Sentence = Observation & { context: string; before: string };
const boundary = /[。！？!?；;\r\n]/;
const limit = 240;
const compact = (text: string) => text.normalize("NFKC").replace(/[\s\u200b-\u200d\ufeff]/gu, "");
function sentences(f: Observation): Sentence[] {
  const { quote, start, end } = f.claim;
  const source = f.original.text;
  if (
    start < 0 ||
    end !== start + quote.length ||
    source.slice(start, end) !== quote ||
    f.view.start !== start ||
    f.view.end !== end ||
    f.view.quote !== quote ||
    unsafe.test(quote)
  )
    return [];
  const parts: Sentence[] = [];
  for (const match of quote.matchAll(/[^。！？!?；;\r\n]+[。！？!?；;]*/gu)) {
    const note = match[0].trim();
    if (!note) continue;
    const from = start + match.index + match[0].indexOf(note),
      to = from + note.length;
    const before = source
      .slice(Math.max(0, from - limit), from)
      .split(boundary)
      .at(-1)!;
    const tail = boundary.test(note.at(-1)!) ? "" : source.slice(to, to + limit);
    const stop = tail.search(boundary);
    const after = stop < 0 ? tail : tail.slice(0, stop + 1);
    const whole = before + note + after;
    if (whole.length > limit || unsafe.test(whole)) continue;
    parts.push({
      ...f,
      before,
      context: compact(whole),
      claim: { ...f.claim, start: from, end: to, quote: note },
    });
  }
  return parts;
}

const doubtful =
  /能否|有无|与否|可否|会不会|请问|吗(?:[。!;,]|$)|尚待|待定|待确认|待批|待审批|不确定|不属实|不实|不成立|误报|误传|据说|听说|草案|草稿|假定|如果|倘若|一旦|若(?!干)|如(?:能|有|经|获|通过|审批|批准)|拟于|拟将|拟定|计划中/;
const unsettled =
  /(?:未|没(?:有)?)(?:能|经|获|正式|对外)?(?:核实|确定|确认|证实|批准|获批|核准|生效|开启|开放|启动|截止|到期|成立|发生)|仍在讨论|暂缓/;
const retracted =
  /(?:已经?|正式|现予|予以)(?:被|正式)?(?:撤回|撤销|作废|取消|废止|终止)|(?:撤回|撤销|作废|取消|废止)了/;
const restriction =
  /仅(?:限|对|向|面向|供|适用)|只(?:限|对|向|面向|供|适用)|限于|除非|以.+为准|前提|条件|须先|才可|方可/;
const negative =
  /(?:没(?:有)?|未(?!来)|尚无|暂无|并非|并无|不曾|不能|不可|并不|不予|不再|不应|不得|不是|不存在|不允许|禁止|取消|暂停|撤销|撤回)[^,;]{0,32}$|[不无]$/;

function asserted(f: Sentence, predicate: RegExp) {
  const text = f.claim.quote,
    match = predicate.exec(text);
  if (
    !match ||
    f.claim.kind === "open" ||
    doubtful.test(f.context) ||
    unsettled.test(f.context) ||
    (restriction.test(f.context) && !restriction.test(compact(text)))
  )
    return false;
  // Negation belongs to a predicate. The negative words *inside* a real blocker
  // ("无法提交", "未能通过", "不一致") are themselves the evidence of the problem.
  const prefix = compact(f.before + text.slice(0, match.index));
  return !negative.test(prefix.replace(/(?:未|没有)(?:能|被|完全)?(?:解决|修复|排除|解除|消除)/g, ""));
}

function supported(f: Sentence, predicate: RegExp) {
  return (
    asserted(f, predicate) &&
    !noSignal.test(f.context) &&
    !retracted.test(f.context) &&
    !cleared.test(f.context)
  );
}

function settled(f: Sentence) {
  return isInformative(f) && !reverse.test(f.context) && (asserted(f, cleared) || asserted(f, retracted));
}

// An outcome in the same project only settles the object it addresses. A generic receipt
// can settle an unambiguous application, never an arbitrary second risk in that project.
function sameOutcome(f: Sentence, g: Sentence, facts: Sentence[]) {
  const text = f.claim.quote,
    result = g.claim.quote;
  if (f === g) return true;
  if (f.claim.subject && g.claim.subject && f.claim.subject !== g.claim.subject) return false;
  const specific = (s: string) =>
    s.replace(
      /本周|本月|本年|近期|本期|工作|确认|本次|一个|进行|相关|当前|本轮|重复|本批|已经|预计|问题|风险|影响|提交|关闭|解除|解决|不再|申请|报名|申报|名额|试点|窗口|即将|业务|系统|故障|正常|下一步|时间/g,
      " "
    );
  if (sharesTerms(specific(text), specific(result))) return true;
  const application = /申请|申报|报名|窗口|名额/;
  if (application.test(result) && application.test(text)) {
    // A withdrawal naming another object does not close the only open application here.
    if (retracted.test(result) && specific(result.slice(0, result.search(application))).trim().length >= 2)
      return false;
    return (
      facts.filter((x) => isInformative(x) && !settled(x) && application.test(x.claim.quote)).length === 1
    );
  }
  const kind = signal(text);
  const refers =
    kind === "risk"
      ? /^(?:该|上述|此)?风险已(?:解除|消除)/
      : kind === "problem"
        ? /^(?:该|上述|此)?(?:问题已(?:解决|关闭)|故障已(?:排除|修复)|已恢复正常)/
        : undefined;
  return (
    !!refers?.test(result) && facts.filter((x) => !settled(x) && signal(x.claim.quote) === kind).length === 1
  );
}
function withdrawn(f: Sentence, facts: Sentence[], a: Analysis) {
  if (
    a.links.some(
      (l) =>
        (l.left === f.view.id && ["revision", "correction", "conflict"].includes(l.relation)) ||
        (l.right === f.view.id && l.relation === "conflict")
    )
  )
    return true;
  return facts.some(
    (g) =>
      date(g.original.when) >= date(f.original.when) &&
      (g.original.id !== f.original.id || g.claim.start >= f.claim.start) &&
      settled(g) &&
      sameOutcome(f, g, facts)
  );
}

// A goal is a direction the person actually supplied. Silence, calendar load, or a delay by itself is insufficient.
// Show the linked change and its consequence together. Never infer that the goal was abandoned or delegate work.
function goalInsight(ctx: Context, a: Analysis, facts: Sentence[]): CoreInsight | undefined {
  const goal = goalHint(ctx);
  if (!goal || pause.test(goal.text)) return;
  const fits = (f: Sentence, predicate: RegExp) =>
    f.claim.quote.length <= 130 &&
    isInformative(f) &&
    supported(f, predicate) &&
    disposition(f, ctx.at) === "原文" &&
    sharesTerms(goal.text, f.claim.quote) &&
    !withdrawn(f, facts, a);
  const late = facts.find((f) => fits(f, slip));
  if (!late) return;
  const cost = facts.find((f) => f.original.id !== late.original.id && fits(f, impact));
  if (!cost || Math.max(date(late.original.when), date(cost.original.when)) <= date(ctx.at) - 7 * day) return;
  if (
    facts.some((f) => !reverse.test(f.context) && !doubtful.test(f.context) && pause.test(f.claim.quote)) ||
    ctx.decisions.some((d) => pause.test(d)) ||
    ctx.memory?.hints.some((h) => h.kind === "correction" && (pause.test(h.text) || cleared.test(h.text)))
  )
    return;
  const parts = [late.claim.quote, cost.claim.quote].map((s) => s.trim().replace(/[。！；]+$/, ""));
  return {
    kind: "goal",
    refs: [late.view.id, cost.view.id],
    note: parts.join("。") + "。可先核对受阻环节是否影响原目标。",
  };
}

/** Optional S3 signals are extractive. Invalid extras can neither abort a sound judgment nor invent a new action. */
export function observedChanges(ctx: Context, analysis: Analysis, raw: unknown): CoreInsight[] {
  if (!work(ctx) && !goalHint(ctx)) return [];
  const parts = ctx.matter.facts.map(sentences);
  const facts = parts.flat().sort((a, b) => date(b.original.when) - date(a.original.when));
  const goal = goalInsight(ctx, analysis, facts);
  const observations: CoreInsight[] = goal ? [goal] : [];
  if (!work(ctx)) return observations;
  const seen = new Set(observations.flatMap((item) => item.refs));
  const push = (f: Sentence, kind: Exclude<CoreInsight["kind"], "goal">, nominated = false) => {
    const note = f.claim.quote;
    if (
      seen.has(f.view.id) ||
      observations.length >= 2 ||
      !isInformative(f) ||
      date(f.original.when) <= date(ctx.at) - 7 * day ||
      date(f.original.when) > date(ctx.at) ||
      f.view.quote.length > limit ||
      !note ||
      note.length > 140
    )
      return;
    if (observations.some((item) => item.note === note || item.kind === kind)) return;
    const explicit = signal(note);
    if (nominated) {
      // Trust the LLM's semantic classification when provenance, safety, negation and non-settlement checks pass.
      const lead = compact(f.before);
      if (
        f.claim.kind === "open" ||
        doubtful.test(f.context) ||
        unsettled.test(f.context) ||
        noSignal.test(f.context) ||
        retracted.test(f.context) ||
        cleared.test(f.context) ||
        negative.test(lead.replace(/(?:未|没有)(?:能|被|完全)?(?:解决|修复|排除|解除|消除)/g, "")) ||
        (restriction.test(f.context) && !restriction.test(compact(note)))
      )
        return;
      if (explicit) {
        if (explicit !== kind) return;
        const trigger = { problem, risk, opportunity: chance }[kind];
        if (!asserted(f, trigger)) return;
      } else if (
        /(?:没(?:有)?|并无|尚无|暂无|不再|不会|不是|不存在|取消|撤销)(?:新增|开放|出现|发现|发生|接受|提供|存在|名额|申请|报名)/.test(
          compact(note)
        )
      ) {
        return;
      }
      if (withdrawn(f, facts, analysis)) return;
    } else {
      const trigger = explicit === kind ? { problem, risk, opportunity: chance }[kind] : undefined;
      if (!trigger || !supported(f, trigger) || withdrawn(f, facts, analysis)) return;
    }
    if (goal && slip.test(note) && sharesTerms(goal.note, note)) return;
    // Delegation plus a submission for the same goal is an outcome, not a new alert.
    if (
      slip.test(note) &&
      goalHint(ctx) &&
      sharesTerms(goalHint(ctx)!.text, note) &&
      facts.some(
        (g) =>
          date(g.original.when) >= date(f.original.when) &&
          isInformative(g) &&
          !reverse.test(g.context) &&
          !doubtful.test(g.context) &&
          /委托|委派|代办|改由|转交/.test(g.claim.quote) &&
          /(?:申请|申报|报名)已(?:经)?提交/.test(g.claim.quote) &&
          facts.some(
            (r) =>
              sharesTerms(goalHint(ctx)!.text, r.claim.quote) &&
              impact.test(r.claim.quote) &&
              sameOutcome(r, g, facts)
          )
      )
    )
      return;
    seen.add(f.view.id);
    observations.push({ kind, note, refs: [f.view.id] });
  };
  if (Array.isArray(raw))
    for (const item of raw.slice(0, 2)) {
      const value = schema.safeParse(item).data;
      const matches = value && parts[value.ref - 1]?.filter((f) => f.claim.quote === value.excerpt);
      if (value && matches?.length === 1) push(matches[0], value.kind, true);
    }
  for (const f of facts) {
    if (observations.length >= 2) break;
    const kind = signal(f.claim.quote);
    if (kind && ["fact", "change", "result", "decision"].includes(f.claim.kind)) push(f, kind);
  }
  return observations;
}

/** A seven-day summary can age out without a new phase, revision, notification or model call. */
export function projectInsights(doc: CoreDocument, now: number) {
  if (!doc.insights) return;
  const evidence = new Map(doc.evidence.map((e) => [e.id, e]));
  doc.insights = doc.insights.filter(
    (w) =>
      w.refs.length &&
      w.refs.every((id) => evidence.has(id)) &&
      w.refs.some((id) => {
        const stamp = Date.parse(evidence.get(id)!.when);
        return stamp <= now && stamp > now - 7 * day;
      })
  );
  if (!doc.insights.length) delete doc.insights;
}
