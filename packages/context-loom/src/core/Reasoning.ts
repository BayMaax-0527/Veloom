import { currentText } from "./HistoricalCitation.js";
import { preparation, writingForm, writingReady, writingRules } from "./Writing.js";
import { acceptsArtifact, collectionProgress, completeDescriptor, coordinatedSlots, coordinationRules, artifactRules, artifactSchema, artifactSlots, isMessage, supplementalMessages } from "./Artifacts.js";
import { progressRules } from "./ArtifactStatus.js";
import { applyDeadline, revisedDeadline } from "./RevisedDeadlines.js";
import { isSelfCommitment } from "./SelfCommitments.js";
import { allowedCommitmentResult, inactiveAssignment, reviewOnly } from "./DutyIdentity.js";
import { headingSatisfied, isContentPatchRequest, isFormatPatchRequest } from "./HeadingChange.js";
import { awarenessPrompt, observedChanges } from "./Awareness.js";
import { z } from "zod";
import type { CoreChoice, CoreLink, CoreSelection, SourceCoverage } from "../../../shared/src/LoomCoreTypes.js";
import { check, date, requireItem, unique, type StoredRevision } from "./Contracts.js";
import { canDispatchPluginReply, decisionsFor, lacksBasis, needsSentCheck, obligation, pendingChoice, receiptFor, replied, replyRequest, requested,
  repeatsRoutine, resolvedByAuthority, routineRequest, supportingRequest } from "./Obligations.js";
import { contractNumber, type Matter, type Observation, prompt, responsible } from "./Evidence.js";

import { checkMeasures, completeFormulas, quantity } from "./Calculations.js";
import { conflictEvidence } from "./ConflictEvidence.js";
import { checkAppointment, disposition, uncertain } from "./FactStatus.js";
export { disposition } from "./FactStatus.js";

const short = z.string().trim().min(1).max(260);
const ref = z.number().int().positive();
const refs = z.array(ref).min(1).max(100);
const relation = z.strictObject({
  left: ref, right: ref, relation: z.enum(["support", "detail", "conflict", "revision", "correction", "dependency", "sequence"]),
  why: short,
});
const analysisSchema = z.strictObject({
  summary: z.string().trim().min(1).max(1200), refs,
  links: z.array(relation).max(80), unknowns: z.array(short).max(12),
  calculations: z.array(z.strictObject({
    label: short, op: z.enum(["sum","difference","percent"]), left: ref, right: ref,
  })).max(8),
});
export interface Analysis {
  separate?:true;
  summary: string;
  support: string[];
  links: CoreLink[];
  unknowns: string[];
  calculations: string[];
}
export interface Context {
  matter: Matter;
  readings?:Array<{text:string;facts:number[];aggregate:boolean}>;
  backupHistory?:Array<{asOf:string;recordedAt:string;text:string}>;
  planEdit?:{id:string;body:string;before?:string;basis:string};
  historyCheck?:ReturnType<typeof import("./Lookback.js").reviewHint>;
  documentRefs?: import("../../../shared/src/LoomCoreTypes.js").DocumentReference[];
  me: CoreSelection;
  memory?: import("./Memory.js").MemoryContext;
  decisions: string[];
  rulings: NonNullable<StoredRevision["decision"]>[];
  notes: string[];
  at: string;
  coverage: SourceCoverage[];
}
const linkRules = [
  "S2 从已保存的记忆正文归纳当前状况，核对各条依据与反证，不安排动作。输出结构",
  '{"summary":"简明现状。区分原要求、核实结果及待定问题","refs":[1,2],"links":[{"left":1,"right":2,"relation":"detail","why":"说明两条原话实际关系"}],"unknowns":[],"calculations":[]}',
  "summary 控制在约150字，只列有实际意义的核心关联，通常不超过5条，不要把同一原文拆出的每一对事实都连线。未知项至多保留3条关键问题。",
  "refs 为现状支持与反证的全部事实编号，链接两端只能用本次输入不同的事实编号。有多份原件时必须呈现跨原件实质关联。链接有方向，旧事实在左，新事实在右。",
  "relation 只可为 support 相互印证、detail 补充或口径解释、conflict 同一口径不能并存、revision 事后变化、correction 原来就错、dependency 依赖、sequence 不同节点。未知项放 unknowns 字符串数组。",
  "同一指标若原值在原时点就有误，务必用 correction 从原值连向更正值。若原时点正确，之后因新事件改变，用 revision 从旧值连向当前值。仅仅出现一封较晚的邮件并不表示是事后变化。不可把正确数字连向错误数字。",
  "scope 是在各原件原文中逐字核对到的事项、组织和期次上下文。结合它和 title 理解短引文里的代称。原文已经明确的归属不要重复列成未知，不能用未指明项目的推断覆盖明确归属。",
  "同名不同期、不同责任人或流程节点分别列明，不按来源、最近出现或多数投票定真伪。数字表面相等不意味着口径已批准。后来的正式改期要保留旧日期。猜测与讨论不得充作决定。",
  "status 为待核或尚未生效的内容不能当作已经发生的变化。notes 是有时间背景的本人原文，本人的意见、决定与亲自制定的规则不能改写成别人做出的决定。正式任命须说明主体和生效时间。",
  "回复中确认采用某个口径，仅代表已回复，不代表已经上报、上传、提交、签发或交付。必须有相应动作本身的完成证据。",
  "分工或要求不代表已经完成。‘由某人负责/上传/提交’仅为分工，除非原文有完成记录，绝不加上‘已’或‘已由’。不得根据转述把任务认定为已完成。",
  "当前身份只用于辨认本人。抄送或非本人收件不能作为本人的请求。不要推测本人头衔、代称、项目所属或岗位。",
  "保留本人原意。仅已生效的正式任命可变更现任，明确区分草案与未来生效。手改 notes 仅为本人原话。decisions 是本人已拍板的本次决定，应用于相应问题。不得推断本人承诺。",
  "同一期间同一指标的正式纠错已生效时，不得再把更正本身列为待确认。口径不变的派生量随之复算。事后变化保留原时点，分列变化后复算。对金额更正、事后变化或明确的计算规则，给出差值及按原值和新值分别复算的全部应复算项。每项格式 " +
    '{"label":"说明计算的用途","op":"difference","left":1,"right":2}。left 和 right 只填含单个数值的事实编号。' +
    "difference 为左值减右值，percent 为左值乘右侧百分数，sum 为同单位相加。系统计算，summary 不写未出现的计算结果。无计算填 []。",
  "有权主体已核定原数据有误和正确值时，内部判断直接按更正值，不能把原数字继续当作现实。外部文件是否同步、款项是否调整是另一件事，没有回执不能写成已发生。独立节点并未提及变更时保留原安排，不因别的节点变化猜测需要再确认。",
  "同一数值出现多次，差额与百分比计算必须沿用相同原值、新值与比例的事实编号。涉及原时点和当前值时，务必计算两次百分比和一次原值减新值。",
  "用简洁自然的中文，优先明确谁在何时变更了什么。只列出影响判断的未知。不要把无关的本人规则抄进无关事项，不显示技术时间戳或钟点。正文不用编号引用。不要带入原文没有的数字、期限或人名。证据充分时给清晰结论，避免复述材料清单。",
].join("\n");

function scope(f: Observation) {
  const { topic, period, group, start } = f.claim;
  const prefix = f.original.text.slice(Math.max(0, start - 200), start + 200);
  // Verified labels, not free-form context from another document in the batch.
  return [topic, group, period].filter(s => s && (prefix.includes(s) || f.original.title.includes(s)));
}
const items = (ctx: Context) => ctx.matter.facts.map((f, i) => ({
  n: i + 1, source: f.original.id.startsWith("hand:") ? "记忆正文" : f.original.category, doc: f.original.id.slice(0, 8),
  title: f.original.title.slice(0, 180), scope: scope(f), when: f.original.when, delivery: f.original.mail ? (f.original.category === "sent" ?
    (f.original.mail.sentBySelf ? "本人发出" : "身份未核实") : (f.original.mail.direct ? "直接收件" : "仅抄送或非本人收件")) : undefined,
  kind: f.claim.kind, subject: f.claim.subject, attribute: f.claim.attribute,
  value: f.claim.value, quote: f.claim.quote, status: disposition(f, ctx.at),
}));
function material(ctx: Context) {
  const { topic, period, group } = ctx.matter;
  return { topic, period, group, me: ctx.me.name,
    ...(ctx.readings?.length?{readings:ctx.readings}:{}),
    ...(ctx.backupHistory?.length?{backupHistory:ctx.backupHistory}:{}),
    notes: ctx.notes, decisions: ctx.decisions, facts: items(ctx),
    ...(ctx.historyCheck?{historyCheck:ctx.historyCheck}:{}) };
}
function readingRules(ctx:Context) {
  const history=ctx.historyCheck?"\nhistoryCheck 仅用于 fact 所指的核对问题。matched 表示已核对历史原件，不再要求本人重新查找，应说明上期记录已核对，本期是否适用需独立判断。unavailable 仅表示未核到，不可推断原件不存在。不得猜测上期内容、将历史批准当作本期授权或声称已完成本期行动。":"";
  const background=ctx.backupHistory?.length ? "\nbackupHistory 只提供同场景的历史线索，注意适用时点和记录时间。不得当作当前事实、本人指令、引用依据或执行授权。":"";
  const quote=ctx.historyCheck?.reference ? "\nhistoryCheck.reference 仅是原期次的历史原句。需要引用时只在现状、结论或理由中逐字使用 citation，并在 refs 中列出核对问题的编号。不可用它证明本期批准、收件人、责任、现行数量、时限或外发权限。" : "";
  return history+quote+background+(ctx.readings?.length?
    "\nreadings 是已保存的记忆段落。先按段落理解全貌，逐项对照 facts 与本人修订。段落的 facts 列出所关联的本轮事实编号，不得重复计票。aggregate 是跨期统计，只用于理解背景，不新增独立证人、责任或期限。":"");
}
export function analyzeRequest(ctx: Context) {
  const {facts,group,period,topic}=ctx.matter;
  // A shared document heading and an explicit assignment already frame a
  // concrete comparison. Name-only candidates must be free to remain apart.
  const heading=[group,period,topic].join(" ");
  const assignment=group && period && ctx.readings?.length && facts.some(f=>responsible(f,ctx.me)) &&
    facts.every(f=>!f.original.id.startsWith("hand:") && contractNumber(f)===undefined &&
      (f.original.title.includes(heading) || f.original.text.slice(0,240).includes(heading)));
  const rules=assignment ? linkRules : linkRules.replace("有多份原件时必须呈现跨原件实质关联。",
    "候选可能无关，编号冲突不能相互背书。没有可靠关联时 links 填 []，refs 覆盖各原件，summary 说明无关或关联证据不足，禁止跨原件计算。");
  return prompt("S2", rules+readingRules(ctx), material(ctx));
}

export function fact(m: Matter, index: number) {
  return requireItem(m.facts[index - 1], "引用的事实编号不存在");
}
export function cited(m: Matter, indices: number[]) {
  return unique(indices).map(i => fact(m, i));
}
const literals = (s: string) => s.normalize("NFKC").replace(/(\d),(?=\d{3})/g, "$1")
  .match(/\d{4}-\d{2}-\d{2}|(?:\d{4}年)?\d{1,2}月\d{1,2}[日号]|\d+(?:\.\d+)?|(?:上|下|本|这)?周[一二三四五六日天]|星期[一二三四五六日天]/g) ?? [];
export function grounded(text: string, sources: string[]) {
  const allowed = new Set(sources.flatMap(literals));
  for (const token of literals(text)) check(allowed.has(token), "存在所引材料没有的数字或时间 " + token);
}
// Reuse the same grammar for a claim and its proof. A reply saying how to submit
// something is evidence of the reply alone, even if it contains the exact amount.
const completedAction = /(?:(?:已(?:经)?(?:完成了?)?|完成了?)(?:由([^，。；、！？\s]{1,10}?))?((?:按|依照|以|将|把|于|在)[^，。；、！？\n]{1,24}?)?(上传|提交|发送|上报|交付|签发|复核|发布|答复|回复)|(上传|提交|发送|上报|交付|签发|复核|发布|答复|回复)(?:已(?:经)?完成|过了|成功|完成|完毕|了))/g;
// Bind an explicit subject to the action. An object ("资料已交付") is not an
// actor. A name before a verb and the same name after 由 have equal weight.
function directSubject(prefix: string, names: string[]) {
  const s = prefix.trim().replace(/(?:刚刚|刚才|今日|昨天|此前|早就|随后|也|还|均)$/, "");
  if (!s) return;
  const actor = names.find(n => s.endsWith(n));
  if (actor) return actor;
  if (/本批|本期|本次|此次|本轮|本组|附件|材料|文件|信息|内容|名单|名册|回复|答复|口径|问题|资料|事项|工作|任务|操作|请求|记录|邮件|对方|原信|报告|流程|原件|结果|方案|项目|线程|相关|数据|确认|完成|按照|准备|对话|总数|人数|时间|上报|提交/.test(s)) return;
  return /^(?:[\u3400-\u9fff]{2,4}|[a-zA-Z]{2,24})$/.test(s) ? s : undefined;
}
// Interpret negation in the same clause as the predicate. "缺少上传完成记录"
// neither asserts nor proves an upload. "已上传但缺回执" still asserts an upload.
function completionUncertain(before: string, after: string) {
  if (/未|不|是否|尚|待|无法|确认有无|没有|能否|没见|无证据|还没|如果|拟|有无|并无/.test(before)) return true;
  const evidence = /^(?:附件|材料|文件|手续|工作)?(?:一事)?(?:的)?(?:记录|回执|凭据|依据|证据|证明|凭证|信息|痕迹|确认)/;
  if (/(?:缺少|缺乏|欠缺|缺|并无|暂无|无)[^，。；！？、\n]{0,10}$/.test(before) && evidence.test(after)) return true;
  if (/^(?:与否|了?没有|了?吗)/.test(after)) return true;
  return (evidence.test(after) || /^(?:情况|状态|进度|这一点)/.test(after))
    && /^(?:[^，。；！？、\n]{1,8}?)(?:缺少|欠缺|缺乏|缺失|缺回执|暂无|未见|不明|不详|无法|尚无|待核)/.test(after);
}
function* completions(text: string, names: string[]) {
  // A verified reply can specify how to act without proving the action.
  // Remove only the first completion marker, so a second claim ("已提交")
  // in that same clause still needs its own proof.
  text=text.replace(/已(?:经)?在((?:本人|本次|该|同一)?(?:回复|答复)(?:中|里)(?:明确|说明|写明|表示|告知|选定|同意|确认))/g,"已回复，$1");
  for (const m of text.matchAll(completedAction)) {
    const before = text.slice(Math.max(0,m.index! - 30),m.index).split(/[，,。；;！？\n]|但(?:是(?!否))?|然而|不过|可是|却|仍可认定/).at(-1)!;
    const after = text.slice(m.index! + m[0].length,m.index! + m[0].length + 18).split(/[，,。；;！？\n]|但(?:是(?!否))?|然而|不过|可是|却/)[0];
    if (completionUncertain(before,after)) continue;
    if (/要求|负责|决定|计划|确认|通知|建议|承诺|预计|是否|尚未/.test(m[2] ?? "")) continue;
    const action = m[3] || m[4];
    if (action === "发送" && /^(?:[”」】’]|(?:邮件)?(?:目录|记录|范围|文件夹|箱|覆盖|情况))/.test(after)) continue;
    const byReply=/回复|答复/.test(action) && /^(?:同一(?:次|封)?|该(?:次|封)?|本次|上述)$/.test(m[1] ?? "");
    yield { action, actor: byReply ? undefined : m[1] || directSubject(before, names) };
  }
}
function replyEvidence(ctx: Context) {
  const requests = ctx.matter.facts.filter(f => responsible(f,ctx.me) && replyRequest(f));
  const matches = requests.flatMap(f => {
    const receipt = receiptFor(ctx.matter,f);
    return receipt ? [f,receipt] : [];
  });
  const names = unique([ctx.me.name,"本人","我", ...ctx.matter.facts.map(f => f.claim.subject)])
    .filter(n => !!n && !/^(?:你|您)$/.test(n)).sort((a,b) => b.length - a.length);
  return { requests, matches, name:ctx.me.name, names, at:ctx.at };
}
// A closed record can also be written as "verb + object, closed". Keep
// that proof local to the clause and never infer the person who did it.
function closedRecord(quote: string, action: string) {
  return quote.split(/[。；！？\n]/).some(sentence => {
    const m = sentence.trim().match(/^([^，,；。]+)[，,]\s*已(?:经)?(?:办结|完成|办妥)\s*$/);
    if (!m || !m[1].startsWith(action)) return false;
    const object = m[1].slice(action.length);
    return !!object && !/待|未|计划|可能|拟|如果|要求|将|是否|按|确认|通知|回复|答复|上传|提交|上报|发出|交付/.test(object);
  });
}

function checkCompletion(text: string, facts: Observation[], proof: ReturnType<typeof replyEvidence>) {
  checkAppointment(text, facts, proof.at);
  const who = (name?: string) => name && /^(本人|我)$/.test(name) ? proof.name || name : name;
  for (const { action, actor } of completions(text, proof.names)) {
    if (/答复|回复/.test(action) && (!actor || actor === proof.name || /^(?:本人|我)$/.test(actor))) {
      const sent = facts.filter(f => f.original.mail?.sentBySelf);
      if (proof.requests.length) {
        check(sent.some(f => proof.matches.some(ref => ref.original.id === f.original.id)),
          "回复须有本人在原邮件线程对本次要求的实质答复，不能借用其他已发邮件");
        continue;
      }
      if (sent.length) continue;
    }
    const supported = !actor && facts.some(f => ["fact","result","change"].includes(f.claim.kind) &&
      closedRecord(f.claim.quote, action)) || facts.some(f => f.claim.quote.split(/[，。；！？\n]/).some(part => {
      if (/是否|能否|未|还没|待|没有|如果|尚|负责|要求|请|拟/.test(part)) return false;
      return [...completions(part, proof.names)].some(receipt =>
        receipt.action === action && (!actor || who(receipt.actor) === who(actor)));
    }));
    check(supported, "原文只有分工或要求，不能表示已经" + action);
  }
}

function recordDates(when: string) {
  const record = new Date(date(when) + 8 * 3600000);
  const day = (record.getUTCMonth() + 1) + "月" + record.getUTCDate() + "日";
  return [day, record.getUTCFullYear() + "年" + day, record.toISOString().slice(0, 10), when.slice(0, 10)];
}
export function supports(ctx: Context, facts: Observation[]) {
  return [ctx.matter.topic, ctx.matter.period, ctx.matter.group, ...ctx.decisions,
    ...facts.flatMap(f => [f.claim.quote, f.claim.value, ...recordDates(f.original.when)])];
}

/** A correction concerns the earlier state. A subsequent event must not rewrite that state. */
function validatedTransition(a: Observation, b: Observation, relation: "revision" | "correction", why: string, at: string) {
  const { quote, kind, value } = b.claim;
  check(disposition(b, at) === "原文" && !uncertain.test(quote) && !["open","idea","request"].includes(kind),
    "未定或未生效的依据不能覆盖事实");
  const subsequent = /事后|后发生|后来|退单后|当时正确|结算时正确|原.{0,8}无误/.test(quote);
  const corrected = /更正|纠正|原.{0,10}有误|重复(?:计|统)|漏(?:算|计|报)|误(?:算|报|记|录)/.test(quote);
  check(!(corrected && subsequent), "纠错和后续变化须按不同的生效条件拆分");
  if (subsequent || kind === "change") {
    check(relation !== "correction", "后来的变化不能作为原来错误的证据");
  }
  checkMeasures(a, b, corrected || relation === "correction");
  if (corrected && !subsequent && kind === "correction") {
    const pivot = quote.search(/(?:更正|纠正|修正|改)为/);
    if (pivot >= 0 && /\d/.test(value)) {
      check(quote.slice(pivot).includes(value), "更正关系应指向正确值");
      if (/\d/.test(a.claim.value) && quote.includes(a.claim.value)) {
        check(quote.slice(0, pivot).includes(a.claim.value), "更正关系左端必须是原值");
      }
    }
    check(!/并非(?:纠错|更正)|不是(?:纠错|更正)|原.{0,6}(?:正确|无误)/.test(why), "关系说明和更正原文矛盾");
    // Both the extracted type and verbatim evidence identify an earlier error. A later notice cannot change that.
    return "correction";
  }
  if (relation === "correction") check(corrected || kind === "correction", "原文不能确认是对旧值的纠错");
  return relation;
}

function recompute(m: Matter, specs: z.infer<typeof analysisSchema>["calculations"], sources: string[], links: CoreLink[]) {
  const values = completeFormulas(m, links, specs).map(c => {
    check(c.left !== c.right, "复算不能重复使用同一依据");
    const a = quantity(fact(m, c.left)), b = quantity(fact(m, c.right));
    check(c.op === "percent" ? b.unit === "%" && !!a.unit && a.unit !== "%" : !!a.unit && a.unit === b.unit, "复算单位与口径不匹配");
    const result = c.op === "sum" ? a.value + b.value : c.op === "difference" ? a.value - b.value : a.value * b.value / 100;
    check(Number.isFinite(result) && Math.abs(result) < Number.MAX_SAFE_INTEGER, "复算精度不足");
    const n = Number(result.toFixed(8));
    const op = c.op === "sum" ? "+" : c.op === "difference" ? "−" : "×";
    const formula = a.value + a.unit + " " + op + " " + b.value + b.unit + " = " + n + a.unit;
    grounded(c.label, [...sources, formula]);
    return { c, a, b, n, text: c.label + "　" + formula };
  });
  const rows = values.map(v => v.text);
  const fractions = values.filter(v => v.c.op === "percent");
  // A change in a base amount and the change in its dependent percentage have the same unit but distinct values.
  // Only compare amounts if S2 explicitly linked both operands and both calculations use the same rate evidence.
  for (const change of values.filter(v => v.c.op === "difference")) {
    const compatible = (item: typeof change, index: number) => {
      if (item.c.left === index) return true;
      const input = fact(m, index), used = fact(m, item.c.left);
      return input.claim.value === used.claim.value && (
        (input.original.id === used.original.id && input.claim.start === used.claim.start && input.claim.end === used.claim.end) ||
        links.some(l => ["support","detail"].includes(l.relation) &&
          [l.left,l.right].includes(input.view.id) && [l.left,l.right].includes(used.view.id)));
    };
    for (const old of fractions.filter(x => compatible(x, change.c.left))) {
      const next = fractions.find(x => x.c.right === old.c.right && x.c.left !== old.c.left && compatible(x,change.c.right));
      if (!next || old.a.unit !== next.a.unit || old.a.value === next.a.value) continue;
      const unit = old.a.unit;
      rows.push("按相同比例 " + old.b.value + "% 复算的差额　" + old.n + unit + " − " +
        next.n + unit + " = " + Number((old.n - next.n).toFixed(8)) + unit);
    }
  }
  return unique(rows);
}

function checkedLinks(m:Matter,support:string[],input:CoreLink[],summary:string,unknowns:string[]) {
  const byId=new Map(m.facts.map(f=>[f.view.id,f]));
  const origins=new Map(m.facts.filter(f=>!f.original.id.startsWith("hand:")).map(f=>[f.view.id,f.original.origin]));
  const all=new Set(origins.values());
  if (all.size>1 && !input.length) {
    const covered=new Set(support.filter(id=>origins.has(id)).map(id=>origins.get(id)));
    if (covered.size!==all.size || ![summary,...unknowns].some(s=>
      /无关|互不相关|没有关联|不同(?:的)?(?:合同|项目|对象|主体|批次|事项|业务|任务)|(?:关联|关系|联系).{0,8}(?:不明|待核|未确认|不足)|证据不足|(?:无法|不能|尚无依据|没有依据).{0,12}(?:确认|判断|关联|证明|同一)/.test(s))) return;
    return {links:[],separate:true as const};
  }
  for (const edge of input) {
    const left=byId.get(edge.left),right=byId.get(edge.right);
    if (!left || !right) return;
    const a=contractNumber(left),b=contractNumber(right);
    if (a && b && a!==b || left.original.id!==right.original.id && (a===null || b===null)) return;
  }
  const links = conflictEvidence(m.facts.map(f=>f.view),support,input);
  if (all.size>1 && !links.some(l=>origins.has(l.left) && origins.has(l.right) &&
      origins.get(l.left)!==origins.get(l.right))) return;
  return {links};
}

/** Stored work holds already-parsed links. An unusable prior comparison is
 * a cache miss, never a permanent failure or a substitute for cross-source evidence. */
export function checkedAnalysis(ctx:Context,prior:Analysis) {
  if (!Array.isArray(prior.support) || !Array.isArray(prior.links) ||
      prior.links.some(l=>!l || typeof l.why!=="string")) return;
  if (!Array.isArray(prior.unknowns) || !Array.isArray(prior.calculations)) return;
  const checked = checkedLinks(ctx.matter,prior.support,prior.links,prior.summary,prior.unknowns);
  if (checked && (!checked.separate || !prior.calculations.length)) return {...prior,...checked};
}

export function analyze(ctx: Context, json: unknown): Analysis {
  const m = ctx.matter;
  const output = analysisSchema.parse(json);
  const selected = cited(m, output.refs);
  const present=currentText(ctx,output.summary,selected);
  grounded(present, supports(ctx, selected));
  const proof = replyEvidence(ctx);
  checkCompletion(present, selected, proof);
  const all = supports(ctx, m.facts);
  for (const item of output.unknowns) {
    grounded(currentText(ctx,item,m.facts,false), all);
    checkCompletion(item, m.facts, proof);
  }
  const support = selected.map(f => f.view.id);
  const edges = new Set<string>();
  const proposed = output.links.map(({ left, right, relation, why }) => {
    const a = fact(m, left), b = fact(m, right);
    grounded(currentText(ctx,why,m.facts,false), all);
    checkCompletion(why, m.facts, proof);
    check(left !== right && a.view.id !== b.view.id, "关系两端必须不同");
    if (relation === "revision" || relation === "correction") {
      relation = validatedTransition(a, b, relation, why, ctx.at);
    }
    check(!edges.has([left, right, relation].join("/")), "同一关系重复");
    edges.add([left, right, relation].join("/"));
    return { left: a.view.id, right: b.view.id, relation, why };
  });
  const checked = checkedLinks(m,support,proposed,output.summary,output.unknowns);
  check(checked,"请核对跨原件关系，无关或证据不足时引用各原件、说明原因并留空关系");
  check(!checked.separate || !output.calculations.length,"没有关联依据，不能跨原件复算");
  const calculations = checked.separate ? [] : recompute(m, output.calculations, all, checked.links);
  return { support, ...checked, summary: output.summary, unknowns: output.unknowns, calculations };
}

const choice = z.strictObject({ text: short, impact: short });
const judgmentSchema = z.strictObject({
  insights: z.unknown().optional(),
  messageFacts:z.array(ref).max(4).optional(),
  conclusion: short, refs, reasons: z.array(short).max(12),
  actions: z.array(z.strictObject({
    kind: z.enum(["decision","draft","document","plan","todo","patch"]), title: short, why: short,
    request: ref, refs, target: z.number().int().nonnegative(), due: z.string().max(80),
    priority: z.enum(["critical","high","normal","low"]), options: z.array(choice).max(8),
    cost: z.enum(["low","high"]), risk: z.string().max(320),
    artifact: artifactSchema.optional(),
  })).max(64),
});
export type Candidate = z.infer<typeof judgmentSchema>["actions"][number];
export interface Judgment { insights?: import("../../../shared/src/LoomCoreTypes.js").CoreInsight[]; conclusion: string; reasons: string[]; candidates: Candidate[]; support: string[] }

const actionRules = [
  "S3 推演。先找已办或不必做的理由，再按轻重缓急判断本人本次真正要做什么。输出",
  '{"conclusion":"最重要的判断","refs":[1],"reasons":["已处理或不行动理由"],"actions":[{"kind":"decision","title":"待本人作出的具体选择","why":"为什么现在处理及影响","request":1,"refs":[1,2],"target":0,"due":"","priority":"high","options":[{"text":"完整选项","impact":"选择后的影响"}],"cost":"low","risk":""}]}',
  "myRequests 是实名请求编号。answered 只列已核实回复的请求号，unchecked 表示尚不能核实是否已回复，decided 是本人已经选择过口径的请求号。不得把同线程回复其他事情、仅抄送、原邮件引文或泛泛的收到当成已处理。不要再建议处理已答复的同一义务，独立的新义务分别判断。不要提及无关的个人资料或规则。",
  "answered 只证明本人回复了原请求。准确表述为本人已回复确认的内容。确认打算怎么做，不证明已经按该口径上报、提交、上传或交付。执行结果必须有独立的明确依据。",
  "unchecked 非空时，所列请求是否获答复无法判断，结论和理由中都不要说仍需回复、仍未完成或催促处理。对应请求不能放进 actions。与回复无关的独立义务仍按事实判断。",
  "unchecked 为空说明已完成该范围核对，不要虚构已发送缺口。未列入 answered 的请求不能声称已获答复。缺失目录时只标缺口，不可推断已办、未办。对方问能否按某条件办理并非已经确认，材料不足以支持真实取舍时，请说明缺哪项依据，不创建决策或求证任务。",
  "missing 列出的请求没有可比较的事实依据。明确缺少核实该事实的明细、批准或口径。不要把核实工作推给用户，不建卡，不能把同意对方的数字与暂缓核实当作两个选项。",
  "request 只能填 myRequests 中对应的事实编号，refs 必须含 request 和必要事实。无人交办、抄送、仅供知情、已处理、一般讨论、他人负责、仅需核实或等待条件一律不建行动。无行动 actions=[]，写明原因。我的职责不等于别人也交给我。",
  "当一条邮件要求回复且其他资料要求作出同一决定时，优先用原邮件请求作为 request。若仅有对方问询，尚无可靠依据或本人决定，不得擅自确认或拟定具体答复。已批准的同一口径且有明确请求则直接准备待审回复。",
  "同一业务问题只保留一个行动。已有本人决定时不得再问。真实存在且确需本人决定的口径取舍才是 decision，给至少两个具体且互斥、含数字及口径的选项与影响。未决时不得同时给依赖该决定的草稿。选项只写本人可选的结论，保留每个分项的数量及口径。其他未采用的总数只在影响中作为对照。不能代加承诺。",
  "明确的简单邮件答复用 draft，target 填对应收件的事实编号。对方已收到本次答复时不再要求处理。不了解已发送情况则注明缺口，不催办。本人已拍板时直接预备答复。",
  writingRules,
  "明确的局部文件格式修改用 patch，target 填工作区目标文件中的事实编号，其他待定部分不阻止这项独立修改。高审核成本用 plan，线下必须本人执行才用 todo。非 draft/patch 的 target 一律填 0。非 decision 的 options 一律 []。",
  "due 只原样抄写有依据的最晚期限，无则留空。priority 只能为 critical、high、normal、low，考虑错过代价、准备时间和快速审阅的价值。cost 是审核与返工成本 low 或 high。risk 单列可能泄密的位置、理由与披露范围。只有相关材料涉及敏感信息时才填写，无关的个人规则、内容分歧和业务风险不要填。面向本人使用自然语言，结论和原因不写 JSON 字段名、工具名、内部编号或假设的新数字与期限。顶层 refs 必须覆盖 conclusion 中每一个数值和日期，包括作为对照的旧值。",
].join("\n");

function requestsForOwner(ctx: Context) {
  const policy = ctx.memory?.routine;
  const restrict = policy?.responsible === false || policy?.reminders === false;
  const myRequests: number[] = [], backgroundRequests: number[] = [];
  ctx.matter.facts.forEach((f, i) => {
    if (!responsible(f, ctx.me) || inactiveAssignment(ctx,f)) return;
    const background=restrict && routineRequest(f);
    (background ? backgroundRequests : myRequests).push(i+1);
  });
  return { myRequests, backgroundRequests };
}

export function judgeRequest(ctx: Context, analysis: Analysis) {
  const { matter, me } = ctx;
  const { myRequests:assigned, backgroundRequests } = requestsForOwner(ctx);
  // Only collapse identical sets of collection messages. A deadline and a
  // decision or format restriction in the same sentence remain separate facts.
  const slots=new Map<number,ReturnType<typeof artifactSlots>>();
  const offered=new Set<string>();
  const myRequests=assigned.filter(n=>{
    const ask=fact(matter,n);
    if (isSelfCommitment(ask) || replyRequest(ask)) return true;
    const options=artifactSlots(ctx,analysis,n);
    slots.set(n,options);
    if (!options.length || !options.every(o=>isMessage(o.artifact))) return true;
    const id=JSON.stringify([ask.original.id,obligation(ask),options.map(o=>o.artifact)]);
    if (offered.has(id)) return false;
    offered.add(id);
    return true;
  });
  const selfCommitments=myRequests.filter(n=>isSelfCommitment(fact(matter,n)));
  const promises=selfCommitments.length?
    "selfCommitments 是已核对作者与原句的本人承诺。不得当作本人已经办结。只允许无外发对象的 todo、plan 或 document，target 必须为 0，禁止代发和创建新的承诺。":"";
  const answered = myRequests.filter(n => replied(matter, fact(matter,n)));
  const unchecked = myRequests.filter(n => needsSentCheck(ctx, fact(matter,n)));
  const decided = myRequests.filter(n => decisionsFor(ctx, fact(matter,n)).length);
  const missing = myRequests.filter(n => lacksBasis(ctx, fact(matter,n)));
  const outputs = myRequests.filter(n=>!selfCommitments.includes(n) && !answered.includes(n) && !unchecked.includes(n) && !missing.includes(n))
    .flatMap(n=>slots.get(n) ?? artifactSlots(ctx,analysis,n));
  const single=myRequests.length===1 && !backgroundRequests.length && outputs.length &&
    !decided.length && !missing.length && !answered.length && !unchecked.length ? fact(matter,myRequests[0]) : undefined;
  const collection=single && /分析|评估|测算|核算|对比|研判/.test(requested(single)) &&
    !/批准|审批|回复|签发|二选一|是否|格式|标题|决定|投票/.test(requested(single)) &&
    coordinatedSlots(ctx,single,outputs.map(o=>o.artifact)).length===outputs.length;
  const progress=myRequests.flatMap(request=>collectionProgress(ctx,analysis,fact(matter,request)).map(change=>({request,...change})));
  const deadlines=myRequests.flatMap(request=>{
    const change=revisedDeadline(ctx,analysis,fact(matter,request));
    return change ? [{request,...change}] : [];
  });
  const actions = collection ? coordinationRules : outputs.length ? actionRules.replace("同一业务问题只保留一个行动。",
    "同一业务问题只建一条责任，附属成果可分别列出。")+"\n"+artifactRules : actionRules;
  const rules = myRequests.length ? actions : [
    "S3 仅判断实际现状与变化，解释为何无需本人处理。未查到本人义务，不能新增选择、催办、承诺或任务。",
    '只输出 {"conclusion":"判断","refs":[1,2],"reasons":["不行动的理由"],"actions":[]}，actions 必须为空。',
    "只用原文值表述判断。核算结果和差额已在正文单独列示，结论和理由不要再抄任何计算结果或另算差值。不得把基数变化当作派生金额的变化。",
    "分工与其他人的职责不代表已经完成。不能声称本人赞同了新安排。注意 status 为待核、尚未生效的信息不能改写当前事实。",
    "scope 是在每一份原文或标题中核对到的明确归属。按原文陈述任命范围、时间及决定。不要把无关规则和姓名填进结论。refs 要列明结论中所有数字、日期、口径和依据对应的事实号。用自然语言，不写字段名或内部编号。事实更正引发的复算不需要本人再拍板。事后变化不抹去历史时点。",
  ].join("\n");
  const guidance = backgroundRequests.length ?
    "backgroundRequests 是本人明确免除或不希望提醒的日常执行要求。只作背景，不建行动，不在结论或理由中催办。不能推定已完成、已转交或已更换负责人。保留独立的重大决定。" :
    ctx.memory?.routine ? "本人已更新日常工作的要求。按本次原文和 myRequests 判断，不沿用被本人更改的旧要求。" : "";
  const awareness = awarenessPrompt(ctx,myRequests.length > 0);
  const separate=analysis.separate ? "本组材料无可靠关联。各请求只能引用自身原件，不能借用其他材料安排工作、审批、制稿或催交。":"";
  const timing=deadlines.length && "deadlines 给出各 request 的正式改期。due 沿用其中的当前期限，若有冲突则留空，refs 含该责任与变更，previous 仅供说明沿革，不能放进待办标题。";
  const composition=myRequests.some(n=>{
    const ask=fact(matter,n), form=writingForm(ask);
    return form && (isSelfCommitment(ask) || !["周报","月报","通知"].includes(form) || /对外|公开发布/.test(requested(ask)));
  }) && "文种仅作参考。本人明确要写、或本人已承诺提交的简短内部文稿，材料完整且可逐句核对、审核返工成本低，可给无目标 document。对外发布、关键事实不确定或出错代价高时只给 plan，不能试制。";
  const pluginReply=myRequests.some(n=>{
    const ask=fact(matter,n);
    return canDispatchPluginReply(ask.original) && replyRequest(ask);
  }) && "来自插件或群聊（source 为 cli 或 mcp）且明确要求回复或确认的请求同样可用 draft，target 填该请求所在的插件消息事实编号。";
  const contentPatch=myRequests.some(n=>{
    const ask=fact(matter,n);
    if (isSelfCommitment(ask) || !isContentPatchRequest(requested(ask))) return false;
    return matter.facts.some(f=>{
      if (f.original.category!=="workspace" || !/\.(?:mdx?|txt|csv|tsv|rst|json)$/i.test(f.original.locator)) return false;
      const stem=f.original.title.replace(/\.[a-z0-9]+$/i,"");
      return Boolean(stem) && requested(ask).includes(stem);
    });
  }) && "明确要求将工作区指定纯文本文件的内容或数值更新为已核实口径时，用 patch，target 填工作区目标文件中的事实编号。";
  return prompt("S3", [rules,guidance,awareness,promises,separate,timing,composition,pluginReply,contentPatch,progress.length && progressRules].filter(Boolean).join("\n")+readingRules(ctx), { ...material(ctx),
    ...(awareness && me.role ? { role:me.role } : {}), summary: analysis.summary, unknowns: analysis.unknowns,
    calculations: analysis.calculations.length ? "核算在正文单独展示。判断与理由只写有原文依据的数字，不写运算结果。" : "",
    myRequests, answered, unchecked, decided, missing,
    ...(selfCommitments.length?{selfCommitments}:{}),
    ...(outputs.length ? {outputs} : {}),
    ...(progress.length ? {progress} : {}),
    ...(deadlines.length ? {deadlines} : {}),
    ...(backgroundRequests.length ? { backgroundRequests } : {}),
    rules: myRequests.length ? me.rules : undefined });
}

function blanketDismissal(text: string, name: string) {
  return text.split(/[，,。；;！!\n]/).some(part => {
    const clause = part.replace(/\s+/g,"").replace(/^(?:当前|目前|现阶段|暂时|暂)/,"");
    return [name,"本人","我"].some(owner =>
      ["无需","无须","不需要","没有需要","未见需要"].some(prefix => {
        const start = prefix + owner;
        return clause.startsWith(start) && /^(?:处理|跟进|决定|拍板|行动)(?:的事项|的事情)?$/.test(clause.slice(start.length));
      }));
  });
}

export function judge(ctx: Context, analysis: Analysis, raw: unknown): Judgment {
  // Unknown output metadata must not fall back to an ordinary, potentially
  // addressable action. Reject the malformed sibling without losing the task.
  const provided=raw && typeof raw==="object" && "actions" in raw ? raw.actions : undefined;
  const actions=Array.isArray(provided) && provided.length<=64 ? provided.filter(action=>
    !action || typeof action!=="object" || !("artifact" in action) ||
    judgmentSchema.shape.actions.element.safeParse(action).success) : undefined;
  const output = judgmentSchema.parse(actions ? {...raw as object,actions} : raw);
  const { matter: m } = ctx;
  const { myRequests, backgroundRequests } = requestsForOwner(ctx);
  const background = backgroundRequests.map(n => fact(m, n));
  // A replay can ignore the prompt entirely. Drop the unwanted action before priority,
  // previews and duplicate-decision checks. Never let its imperative survive as prose.
  const value = backgroundRequests.length ? { ...output,
    actions: output.actions.filter(a => !backgroundRequests.includes(a.request) &&
      !repeatsRoutine(a.title, fact(m, a.request), background)),
    conclusion: "日常请求按本人要求仅作背景。", reasons: [],
  } : output;
  const selected = cited(m, value.refs);
  const present=currentText(ctx,value.conclusion,selected);
  grounded(present, supports(ctx, selected));
  const proof = replyEvidence(ctx);
  checkCompletion(present, selected, proof);
  const reasons = [...value.reasons];
  for (const reason of reasons) {
    const reasonText=currentText(ctx,reason,m.facts);
    grounded(reasonText, supports(ctx, m.facts));
    checkCompletion(reasonText, m.facts, proof);
  }
  const pending = !myRequests.length && !background.length ? pendingChoice(ctx,analysis) : undefined;
  const restore = pending && blanketDismissal(value.conclusion,ctx.me.name);
  const candidates: Candidate[] = [];
  const formatted: Observation[] = [];
  for (const entry of value.actions) {
    const candidate=completeDescriptor(ctx,analysis,entry,value.actions);
    if (candidate.artifact && (!candidate.refs.includes(candidate.request) ||
        !candidate.refs.every(n=>m.facts[n-1]) || !myRequests.includes(candidate.request))) continue;
    const ask = fact(m, candidate.request);
    check(candidate.refs.includes(candidate.request) && responsible(ask, ctx.me), "请求者或责任人不明确，不能归给本人");
    const change=revisedDeadline(ctx,analysis,ask);
    const basis=cited(m,candidate.refs);
    if (analysis.separate && basis.some(f=>f.original.id!==ask.original.id)) continue;
    if (ctx.historyCheck?.status==="matched" && ctx.historyCheck.fact===candidate.request &&
        candidate.kind==="todo" && /查找|核对|查证|核实|调阅|回查|复查/.test(candidate.title) &&
        !/本期|本批|本次|比较|差异|回复|说明|报告|提交/.test(candidate.title)) continue;
    if (inactiveAssignment(ctx,ask) || reviewOnly(candidate.title) ||
        !allowedCommitmentResult(ask,candidate.kind,candidate.target,candidate.artifact)) continue;
    if (!acceptsArtifact(ctx,analysis,candidate)) {
      reasons.push("分项依据或对象已变化，未准备该份成果");
      continue;
    }
    const normalized=preparation(candidate,ask,writingReady(analysis,basis,ctx.at));
    const deadline=ask.original.taskState?.deadline;
    const action=change ? applyDeadline(normalized,change) : deadline ? {...normalized,due:deadline} : normalized;
    if (change) for (const f of cited(m,change.refs)) if (!basis.includes(f)) basis.push(f);
    const sources = supports(ctx, basis);
    if (ctx.historyCheck) currentText(ctx,[action.title,action.why,...action.options.flatMap(o=>[o.text,o.impact])].join("。"),basis,false);
    grounded(action.title, sources);
    grounded(action.why, sources);
    checkCompletion(action.title + "。" + action.why, basis, proof);
    if (!change && action.due) check(action.due===deadline || requested(ask).includes(action.due) || basis.some(f =>
      f.claim.kind === "request" && obligation(f) === obligation(ask) && requested(f).includes(action.due)), "期限必须逐字来自同一请求");
    if (action.target) {
      fact(m, action.target);
      check(action.refs.includes(action.target) || basis.some(f => f.original.id === fact(m,action.target).original.id),
        "交付目标须有对应原件依据");
    }
    if (action.kind === "decision") {
      check(action.options.length >= 2 && unique(action.options.map(o => o.text)).length === action.options.length,
        "决策必须有互不相同的选项");
      for (const o of action.options) {
        grounded(o.text, sources);
        grounded(o.impact, sources);
        check(!/承诺|保证|届时|将于|我会|将会/.test(o.text), "选项不能附加本人承诺");
      }
      if (lacksBasis(ctx, ask, basis)) {
        reasons.push("只有核实请求，缺少可比较的明细或明确口径");
        continue;
      }
      const parent = supportingRequest(ctx, ask, basis);
      if (parent && (resolvedByAuthority(ctx, parent) || replied(m, parent) || needsSentCheck(ctx, parent) ||
          value.actions.some(other => other.kind === "decision" && other.request !== action.request &&
            fact(m, other.request).original.id === parent.original.id))) continue;
      if (resolvedByAuthority(ctx, ask)) continue;
    } else check(action.options.length === 0, "非决策不能附带拍板选项");
    if (replied(m, ask)) { reasons.push("已找到本人对这次请求的答复"); continue; }
    if (needsSentCheck(ctx, ask)) {
      reasons.push("已发送范围未核实，暂不催办");
      continue;
    }
    if (action.kind==="document" && !isMessage(action.artifact) &&
        (!writingForm(ask,action.artifact?.purpose) || !writingReady(analysis,basis,ctx.at))) {
      reasons.push("文稿缺少明确写作要求或可核实的本期材料");
      continue;
    }
    if ((action.kind === "todo" || action.kind === "plan") && lacksBasis(ctx, ask)) {
      reasons.push("只有核实请求，缺少可比较的明细或明确口径");
      continue;
    }
    if (action.kind === "draft") {
      check(replyRequest(ask), "原文未明确要求回复，不能准备回信");
      const target = fact(m, action.target);
      check(target.original.id === ask.original.id && obligation(target) === obligation(ask),
        "必须回到本人收到的原邮件和同一请求");
      if (canDispatchPluginReply(target.original)) {
        // Verified CLI/MCP plugin dispatch target attached by S0 connector
      } else if (target.original.mail?.direct) {
        if (target.original.mail.sentBySelf || !target.original.mail.message || !target.original.actor) { reasons.push("原邮件缺少可核实的回复位置"); continue; }
      } else if (target.original.category === "mail") {
        const actor = target.original.actor.trim().toLowerCase();
        if (target.original.mail?.sentBySelf || !actor || actor === target.original.account.trim().toLowerCase()) {
          reasons.push("原邮件缺少可核实的回复位置");
          continue;
        }
      } else {
        throw new Error("必须回到本人收到的原邮件和同一请求");
      }
    } else if (action.kind === "patch") {
      const target = fact(m, action.target).original;
      check(target.category === "workspace" && /\.(?:mdx?|txt|csv|tsv|rst|json)$/i.test(target.locator), "只能预览授权工作区内的纯文本修改");
      const filename = target.title.replace(/\.[a-z0-9]+$/i, "");
      const matches = unique(m.facts.filter(f => f.original.category === "workspace" &&
        f.original.title === target.title).map(f => f.original.id));
      const askText = requested(ask);
      check(filename && askText.includes(filename) && matches.length === 1,
        "无法唯一核对请求中的目标文件");
      const formatOnly = isFormatPatchRequest(askText);
      const contentEdit = isContentPatchRequest(askText);
      check(formatOnly || contentEdit, "没有要求修改格式或更新文件内容的明确依据");
      if (formatOnly && headingSatisfied(target.text,askText,target.title)) {
        formatted.push(ask,fact(m,action.target));
        continue;
      }
    } else check(!action.target, "非回复或文件预览不能绑定交付目标");
    if (action.priority === "low") continue;
    candidates.push(action);
  }
  // Do not silently repair a rejected, low-priority or malformed sibling.
  if (Array.isArray(provided) && provided.length===actions?.length && provided.length===candidates.length) {
    candidates.push(...supplementalMessages(ctx,analysis,candidates));
  }
  // A choice can only narrow the independently verified, task-bound set.
  if (value.messageFacts) {
    const chosen=new Set(value.messageFacts);
    for (let i=candidates.length-1;i>=0;i--) {
      const a=candidates[i].artifact;
      if (a && isMessage(a) && !chosen.has(a.fact)) candidates.splice(i,1);
    }
  }
  // Missing delivery evidence affects the wording too. No card plus an unsupported imperative is still a reminder.
  const unchecked = myRequests.map(n => fact(m, n)).filter(f => needsSentCheck(ctx, f));
  if (unchecked.length || reasons.includes("已发送范围未核实，暂不催办")) {
    const support = unique([...selected, ...unchecked].map(f => f.view.id));
    const conclusion = "已发送邮件未核实，无法确认是否已回复。核实前暂停这项提醒。" +
      (candidates.length ? "另有可独立处理的事项，请查看下方建议。" : "");
    return { conclusion, reasons: ["其他已读材料已整理，可在正文和原件中核对"], candidates, support };
  }
  const receipts = background.length ? myRequests.flatMap(n => {
    const ask = fact(m,n), receipt = receiptFor(m,ask);
    return receipt ? [ask,receipt] : [];
  }) : proof.matches;
  // The user should be able to tell why a draft disappeared even if the model only mentioned
  // the reply in its internal reasons. Keep the evidence for both ends of that exact exchange.
  const formatStatus = "已核对原文件，指定标题的级别符合要求，无需重复修改。";
  const independent = background.length ? candidates[0] : undefined;
  const current = formatted.length && !candidates.length && formatted.length===2*value.actions.length ?
    formatStatus : restore ? pending.note : independent?.title ?? value.conclusion;
  if (formatted.length && candidates.length) reasons.push(formatStatus);
  const summary = receipts.length && !/已.{0,9}(?:回信|回邮|回复|答复|回应|回覆|作答)/.test(current)
    ? "已在原邮件线程核实本人的回复。" + current : current;
  const insights = observedChanges(ctx,analysis,value.insights);
  const proofForTitle = independent ? cited(m, independent.refs) : [];
  const support = [...selected, ...receipts, ...formatted, ...proofForTitle].map(f => f.view.id);
  if (restore) support.push(pending.ref);
  return { ...(insights.length ? { insights } : {}), conclusion: summary, candidates, support: unique(support),
    reasons: unique(pending ? reasons.filter(r => !blanketDismissal(r,ctx.me.name)) : reasons) };
}
