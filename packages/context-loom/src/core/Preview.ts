import { z } from "zod";
import { disclosure } from "./Disclosure.js";
import type { CoreProposal } from "../../../shared/src/LoomCoreTypes.js";
import { check, key, unique } from "./Contracts.js";
import {
  authorityFor, decisionsFor, lacksBasis, obligation, parsedAmounts, requested, resolvedByAuthority, withoutAmounts,
} from "./Obligations.js";
import { prompt, type Observation } from "./Evidence.js";
import { type Analysis, type Candidate, type Context, type Judgment, cited, fact, grounded, supports } from "./Reasoning.js";

export interface Intent {
  candidate: Candidate;
  proposal: CoreProposal;
  target?: Observation;
}
const weights = { critical: 0, high: 1, normal: 2, low: 3 };
export function prioritize(ctx: Context, analysis: Analysis, judgment: Judgment, busy = false): Intent[] {
  const taken = new Set<string>();
  const intents: Intent[] = [];
  const ordered = judgment.candidates.filter(c => c.priority !== "low").sort((a,b) =>
    weights[a.priority] - weights[b.priority] || a.request - b.request);
  const { matter: m } = ctx;
  for (const c of ordered) {
    if (c.priority === "low" || (busy && c.priority === "normal" && !c.due && c.kind === "plan")) continue;
    const target = c.target ? fact(m,c.target) : undefined;
    const request = fact(m, c.request);
    let kind = c.kind;
    if (c.cost === "high" && (kind === "draft" || kind === "patch")) kind = "plan";
    const requestId = obligation(request);
    if (kind === "draft" && ordered.some(a => a.kind === "decision" && obligation(fact(m, a.request)) === requestId)) continue;
    if (kind === "draft" && lacksBasis(ctx, request, cited(m, c.refs))) continue;
    if (kind === "draft" && !resolvedByAuthority(ctx, request) &&
        (/[?？]|是否/.test(requested(request)) || (analysis.unknowns.length && m.facts.some(f =>
          f.claim.kind === "open" && f.original.id === request.original.id)))) continue;
    const id = key(m.id, kind, requestId, target?.original.origin);
    if (taken.has(requestId)) continue;
    taken.add(requestId);
    const refs = unique([...c.refs, ...(c.target ? [c.target] : [])]).map(i => fact(m,i).view.id);
    if (kind === "draft" && !decisionsFor(ctx,request).length) {
      const ruling = authorityFor(ctx,request);
      if (ruling && !refs.includes(ruling.view.id)) refs.push(ruling.view.id);
    }
    const label = target ? (kind === "draft" ?
      target.original.actor + " · " + target.original.title + " · " + target.original.locator : target.original.locator) : "";
    const material = [m.topic, c.title, c.why, ...c.options.flatMap(o => [o.text, o.impact]),
      ...m.facts.filter(f => refs.includes(f.view.id)).flatMap(f => [f.claim.quote, f.original.title])].join("\n");
    const risk = c.risk.trim() || disclosure(material, ctx.me.rules, kind !== "patch");
    const proposal: CoreProposal = {
      id, kind, request: requestId, title: c.title, why: c.why, due: c.due, priority: c.priority, refs,
      options: c.options, target: label, targetRef: target?.view.id, risk, body: "", edited: false, state: "pending",
    };
    intents.push({ candidate: c, proposal, target });
  }
  return intents;
}
export function needsPreview(p: CoreProposal) {
  return ["patch", "draft", "plan"].includes(p.kind);
}

export function draftRequest(ctx: Context, analysis: Analysis, intent: Intent) {
  const p = intent.proposal;
  const selected = cited(ctx.matter, intent.candidate.refs);
  const request = fact(ctx.matter,intent.candidate.request);
  const decisions = decisionsFor(ctx, request);
  // An approved response requires only the approved scope. Avoid offering unrelated quantities
  // or internal policy to S4 and subsequently rejecting the extra information it repeats.
  const ruling = !decisions.length && p.kind === "draft" ? authorityFor(ctx,request) : undefined;
  const approved = ruling ? requested(ruling) : undefined;
  const chosen = decisions.at(-1) ?? approved;
  const inputs = p.kind === "draft" && chosen ? {
    kind: p.kind, subject: ctx.matter.topic, decisions, approved,
    requiredAmounts: unique(parsedAmounts(chosen).map(q => q.amount + q.unit)),
  } : {
    kind: p.kind, task: p.title, purpose: p.why, subject: ctx.matter.topic, period: ctx.matter.period,
    materials: unique(selected.map(f => f.claim.quote)), decisions,
    conclusion: analysis.summary, unresolved: analysis.unknowns,
    ...(p.kind === "patch" ? { original: intent.target?.original.text } : {}),
  };
  const rules = [
    'S4 仅生成目前可供本人审核的文字。格式 {"body":"","before":"","after":"","risk":""}。不得执行任何动作。',
    "只使用所给材料。敏感信息的披露范围或可能泄密的位置单独写到 risk，禁止混入正文。本人规则和提醒只供内部判断，即使材料中出现也绝不可抄入回信。禁止列出姓名、通讯录、邮件地址、模板占位符、标题、解释、签名，或编造日期和承诺。遵循本人明示规则。",
    "risk 仅在实际涉及敏感信息、个人资料或限制披露的内容时填写。格式变更、未批准、业务分歧和一般注意事项不算泄密风险。无风险填空串。",
    "draft 只写简洁的原邮件答复正文。保留实际采纳的数量、各分项和纳入或排除口径。不得调换各分项与数量，不复述他人任务，不请求重新确认，不添加承诺。before 和 after 填空串。",
    "若有 decisions，它是本人已确认的回复口径。若有 approved，只转述其中已核准的口径，不代替审批者发言，不反推其他明细。优先逐字沿用其中关键短句，仅调整语气。requiredAmounts 中每个数字及单位都必须出现在 body，包括不计入或单列的分项数量。不得省略分项，也不能把数字移到 risk。",
    "patch 只做明确的格式调整。before 必须为原文件中唯一且连续的最小原文，after 为对应替换，不改变任何事实、数字或措辞。调整标题级别时只给已有标题的完整一行，只改开头井号的数量。body 填空串。",
    "plan 在 body 提供极短的目标、路径、未决点与风险，不能试制或写成已经完成。before 和 after 填空串。",
  ].join("\n");
  return prompt("S4", rules, inputs);
}

const content = z.strictObject({
  body: z.string().trim().max(6000), before: z.string().max(4000), after: z.string().max(4000),
  risk: z.string().trim().max(320),
});
const plain = (s: string) => s.replace(/[\s#*_>~\x60]/g, "");
const excluded = /不(?:计|含|包括|纳入|算|进入|在.{0,5}内)|排除|另列|单列|分开|单独|另行列/;

// Membership of the set of numbers is insufficient. Preserve the association with a
// particular subcategory and with separate reporting when the text makes either explicit.
function splitAmounts(text: string) {
  const parts: string[] = [];
  let remaining = parsedAmounts(text).length, begin = 0;
  if (remaining < 2) return [text];
  for (const join of text.matchAll(/以及|并且|另外|另有|其中|加上|且|和|与|加|\+/g)) {
    const left = text.slice(begin, join.index);
    const count = parsedAmounts(left).length;
    if (!count) continue; // A connector character can also belong to a label.
    parts.push(left);
    begin = join.index! + join[0].length;
    remaining -= count;
    if (remaining < 2) break;
  }
  return [...parts, text.slice(begin)];
}

function checkDistribution(chosen: string, body: string) {
  if (chosen.trim() === body.trim()) return;
  function segments(text: string) {
    return text.normalize("NFKC").split(/[,。;:!、()\r\n]/).flatMap(splitAmounts).flatMap(part => {
      const amounts = parsedAmounts(part);
      if (!amounts.length) return [];
      check(amounts.length === 1, "多个数量无法对应具体分项，请分别列明");
      const { amount, unit } = amounts[0];
      const labels = withoutAmounts(part.replace(/^.*(?:已批准|已核准|确认采用)/,""))
        .replace(/同意|确认|本批|本期|这次|本次|另有|只报|仅报|按|上报|提交|合计|总计|包含|包括|计入|排除|另列|单列|不含|不算|纳入|单独|分开|另行|其他|其中/g," ");
      return [{ amount, unit, separate: excluded.test(part), labels }];
    });
  }
  const before = segments(chosen), after = segments(body);
  for (const item of before) {
    const different = (x: typeof item) => x.unit !== item.unit || x.amount !== item.amount;
    const peers = before.filter(different);
    if (!peers.length) continue;
    if (item.separate) check(after.some(x => !different(x) && x.separate), "答复中未列明分项的单列或排除口径");
    const labels: string[] = [];
    for (const word of item.labels.match(/[a-z]{3,}|[\u3400-\u9fff]{2,}/gi) ?? []) {
      for (let i = 0; i + 2 <= word.length; i++) {
        const label = word.slice(i,i+2);
        if (!peers.some(x => x.labels.includes(label))) labels.push(label);
      }
    }
    if (labels.length) check(after.some(x => !different(x) && labels.some(l => x.labels.includes(l))),
      "答复缺少分项名称，请核对" + item.amount + item.unit);
    for (const out of after.filter(different)) {
      const swapped = peers.some(p => p.amount === out.amount && p.unit === out.unit && !p.separate && item.separate && out.separate);
      check(!swapped, "答复中单列或排除的数量与本人决定不一致");
      check(!labels.some(label => out.labels.includes(label)), "答复中分项与数量发生调换，请核对" + item.amount + item.unit);
    }
  }
}

// Only a complete, uniquely targeted Markdown heading can be promoted/demoted. A line
// resembling a heading inside a fenced example belongs to the example, not the outline.
function checkHeading(original: string, operation: string, before: string, after: string, level: number, file: string) {
  const headings: { line: string; depth: number; title: string }[] = [];
  let fence = "";
  for (const line of original.split(/\r\n?|\n/)) {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (fence) {
      if (marker && marker[1].startsWith(fence) && !marker[2].trim()) fence = "";
      continue;
    }
    if (marker) { fence = marker[1]; continue; }
    const m = line.match(/^ {0,3}(#{1,6})[\t ]+(.+)$/);
    if (m && m[2].trim()) headings.push({ line, depth: m[1].length, title: m[2].trim() });
  }
  const quoted = [...operation.matchAll(/[「“『"《]([^」”』"》]+)[」”』"》]/g)].map(m => m[1]).filter(t =>
    t !== file && t !== file.replace(/\.[a-z0-9]+$/i,""));
  const named = headings.filter(h => quoted.length ? quoted.includes(h.title) : operation.includes(h.title));
  const allowed = quoted.length || named.length ? named : headings.length === 1 ? headings : headings.filter(h => h.depth === 1);
  check(allowed.length === 1 && before === allowed[0].line, "必须引用唯一指定的完整标题行");
  check(after === before.replace(/^( {0,3})#+/, "$1" + "#".repeat(level)), "仅允许调整所要求的标题级别");
}

export function validateDraft(ctx: Context, intent: Intent, raw: unknown): CoreProposal {
  const result = content.parse(raw);
  const { proposal: p, candidate: c } = intent;
  let body = result.body;
  const basis = cited(ctx.matter, c.refs);
  const request = fact(ctx.matter, c.request);
  const decisions = decisionsFor(ctx, request);
  const ruling = !decisions.length && p.kind === "draft" ? authorityFor(ctx,request) : undefined;
  if (ruling) {
    check(p.refs.includes(ruling.view.id), "预览缺少批准依据");
    if (!basis.includes(ruling)) basis.push(ruling);
  }
  const sources = supports({ ...ctx, decisions }, basis);
  if (p.kind === "patch") {
    const { before, after } = result;
    const original = intent.target?.original.text;
    check(!body && original && before.trim() && original.includes(before) && original.indexOf(before) === original.lastIndexOf(before),
      "局部修改必须引用文件中唯一的原文");
    check(before !== after && plain(before) === plain(after) && plain(before), "格式预览不能改动文字、数字或事实");
    const operation = requested(request);
    const level = operation.match(/([一二三四五六1-6])级标题/)?.[1];
    if (level) {
      const n = Number(level) || "一二三四五六".indexOf(level) + 1;
      checkHeading(original, operation, before, after, n, intent.target!.original.title);
    }
    body = "− " + before + "\n+ " + after;
  } else {
    check(body && !result.before && !result.after, "缺少可审阅正文");
    grounded(body, sources);
    check(!/已(?:经)?(?:发送|提交|上报|答复|回复|完成|交付|上传|发出|通知|抄送|签发|更新|修改|为您)|确认发送|(?:发送|提交|上报|交付|上传)完毕/.test(body), "预览不能声称已经执行");
    if (p.kind === "draft") {
      check(intent.target?.original.id === request.original.id && request.original.mail?.direct &&
        request.original.mail.message && request.original.actor && p.targetRef === intent.target.view.id,
        "原线程或答复对象已失效");
      check(!/将于|我(?:会|将)|我们(?:会|将)|保证|承诺|按时[提完]|届时|后续将|另行提交|尽快(?:补|安|提|回)|将[在尽按补]|会[在按补]/.test(body), "答复不得添加新的承诺");
      check(!/@|https?:|(?:^|[\s【\[])(?:姓名|称呼|签名|日期|对方|收件人)|[【\[{<]|名单(?:为|如下)|\d{11}/.test(body),
        "请去掉地址、名单与模板占位符");
      const persons = new Set([ctx.me.name, ...ctx.matter.facts.flatMap(f => {
        const named = f.claim.quote.matchAll(/(?:由|转交|交给)([\u3400-\u9fff]{2,4}?)(?:上传|负责|接替|提交|审核|签发)/g);
        const people = [...named].map(m => m[1]);
        if (/^[\u3400-\u9fff]{2,4}$/.test(f.claim.subject) && f.claim.kind === "request" &&
            /负责|由|先生|女士/.test(f.claim.quote) && !/本批|人数|附件|文件|部门|公司|项目|方式/.test(f.claim.subject)) people.push(f.claim.subject);
        return people;
      })].filter(x => x && x !== "本人" && x !== "我们"));
      check(![...persons].some(name => body.includes(name)) && !/[\u3400-\u9fff](?:总|经理|主任|老师|先生|女士)[，。、：\s]/.test(body),
        "答复中不要夹带姓名或他人的任务");
      const chosen = decisions.at(-1) ?? (ruling ? requested(ruling) : undefined);
      // Internal forwarding preferences inform S3 and the disclosure badge. They are not part of the answer.
      const authorized = chosen ?? basis.map(f => f.claim.quote).join("\n");
      for (const rule of ctx.me.rules.split(/[，。；！\n]/)) {
        if (!/保密|实名|敏感|禁止|不发|机密|披露|公开|外发|外传|不准|隐私/.test(rule)) continue;
        for (let i = 0; i + 4 <= rule.length; i++) {
          const phrase = rule.slice(i, i + 4);
          check(!body.includes(phrase) || authorized.includes(phrase), "回信不应包含内部披露规则，请将提醒放在风险栏");
        }
      }
      const dates = /(\d{4}[-年]\d{1,2}[-月]\d{1,2}[日号]?|\d{1,2}月\d{1,2}[日号]|下?周[一二三四五六日天]|(?:明|后)天|下月)/g;
      const allowedDates = new Set([request.claim.quote, ...decisions].flatMap(s => s.match(dates) ?? []));
      check([...(body.match(dates) ?? [])].every(s => allowedDates.has(s)), "答复中不能补入其他日期");
      check(!/(?:前|之前|当天|明天|下周)(?:将|再|一定|务必)?(?:交付|提交|完成|补充|补齐|上传|发送|发给|安排)/.test(body),
        "答复不得添加新的承诺");
      const selected = chosen ? [chosen] : basis.filter(f => ["decision","result"].includes(f.claim.kind)).map(f => f.claim.quote);
      const adopted = selected.flatMap(parsedAmounts);
      const numbers = parsedAmounts(body);
      for (const n of numbers) {
        const relevant = chosen || adopted.some(a => a.unit === n.unit) ? adopted : sources.flatMap(parsedAmounts);
        check(relevant.some(a => a.amount === n.amount && a.unit === n.unit), "答复中不能混入未选择的数量或变更单位");
      }
      if (!chosen) {
        const expected = parsedAmounts(requested(request)).filter(a =>
          adopted.some(n => n.unit === a.unit && n.amount === a.amount));
        check(expected.every(a => numbers.some(n => n.unit === a.unit && n.amount === a.amount)),
          "须明确答复请求中已核准的数量和单位");
      }
      if (chosen) {
        const missing = adopted.filter(a => !numbers.some(n => n.unit === a.unit && n.amount === a.amount));
        check(!missing.length, "答复正文遗漏已确认的分项，需保留 " +
          unique(missing.map(a => a.amount + a.unit)).join("、") + " 及对应口径");
        grounded(body, [chosen, ctx.matter.topic,ctx.matter.period]);
        checkDistribution(chosen,body);
        if (excluded.test(chosen)) check(excluded.test(body), "答复不能改变单列或排除口径");
        if (/含|包括|一并计入|合并计入|纳入本/.test(chosen) && !excluded.test(chosen)) {
          check(!excluded.test(body), "答复不能排除已采纳的部分");
        }
      }
      for (const number of chosen?.match(/\d+(?:\.\d+)?/g) ?? []) {
        check((body.match(/\d+(?:\.\d+)?/g) ?? []).some(n => n === number), "答复须包含已确认的数字");
      }
    }
  }
  return { ...p, risk: unique([p.risk, result.risk].map(s => s.replace(/。+$/, "")).filter(Boolean)).join("。"), body, state: "preview" };
}
