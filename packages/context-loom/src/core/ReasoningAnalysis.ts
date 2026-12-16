import { currentText } from "./HistoricalCitation.js";
import { z } from "zod";
import type { CoreLink, CoreSelection, SourceCoverage } from "../../../shared/src/LoomCoreTypes.js";
import { check, date, requireItem, unique, type StoredRevision } from "./Contracts.js";
import { receiptFor, replyRequest } from "./Obligations.js";
import { contractNumber, type Matter, type Observation, prompt, responsible } from "./Evidence.js";

import { checkMeasures, completeFormulas, quantity } from "./Calculations.js";
import { conflictEvidence } from "./ConflictEvidence.js";
import { checkAppointment, disposition, uncertain } from "./FactStatus.js";
import {
  COMPACTION_NOTICE,
  compactMatterMaterial,
  MAX_PROMPT_INPUT_CHARS,
  MEMORY_CORRECTION_HEADROOM_CHARS,
} from "./PromptBudget.js";
export { disposition } from "./FactStatus.js";

export const short = z.string().trim().min(1).max(260);
export const ref = z.number().int().positive();
export const refs = z.array(ref).min(1).max(100);
const relation = z.strictObject({
  left: ref,
  right: ref,
  relation: z.enum(["support", "detail", "conflict", "revision", "correction", "dependency", "sequence"]),
  why: short,
});
const analysisSchema = z.strictObject({
  summary: z.string().trim().min(1).max(1200),
  refs,
  links: z.array(relation).max(80),
  unknowns: z.array(short).max(12),
  calculations: z
    .array(
      z.strictObject({
        label: short,
        op: z.enum(["sum", "difference", "percent"]),
        left: ref,
        right: ref,
      })
    )
    .max(8),
});
export interface Analysis {
  separate?: true;
  summary: string;
  support: string[];
  links: CoreLink[];
  unknowns: string[];
  calculations: string[];
}
export interface Context {
  matter: Matter;
  readings?: Array<{ text: string; facts: number[]; aggregate: boolean }>;
  backupHistory?: Array<{ asOf: string; recordedAt: string; text: string }>;
  planEdit?: { id: string; body: string; before?: string; basis: string };
  historyCheck?: ReturnType<typeof import("./Lookback.js").reviewHint>;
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

export function scope(f: Observation) {
  const { topic, period, group, start } = f.claim;
  const prefix = f.original.text.slice(Math.max(0, start - 200), start + 200);
  // Verified labels, not free-form context from another document in the batch.
  return [topic, group, period].filter((s) => s && (prefix.includes(s) || f.original.title.includes(s)));
}
const items = (ctx: Context) =>
  ctx.matter.facts.map((f, i) => ({
    n: i + 1,
    source: f.original.id.startsWith("hand:") ? "记忆正文" : f.original.category,
    doc: f.original.id.slice(0, 8),
    title: f.original.title.slice(0, 180),
    scope: scope(f),
    when: f.original.when,
    delivery: f.original.mail
      ? f.original.category === "sent"
        ? f.original.mail.sentBySelf
          ? "本人发出"
          : "身份未核实"
        : f.original.mail.direct
          ? "直接收件"
          : "仅抄送或非本人收件"
      : undefined,
    kind: f.claim.kind,
    subject: f.claim.subject,
    attribute: f.claim.attribute,
    value: f.claim.value,
    quote: f.claim.quote,
    status: disposition(f, ctx.at),
  }));
export function material(ctx: Context) {
  const { topic, period, group } = ctx.matter;
  return {
    topic,
    period,
    group,
    me: ctx.me.name,
    ...(ctx.readings?.length ? { readings: ctx.readings } : {}),
    ...(ctx.backupHistory?.length ? { backupHistory: ctx.backupHistory } : {}),
    notes: ctx.notes,
    decisions: ctx.decisions,
    facts: items(ctx),
    ...(ctx.historyCheck ? { historyCheck: ctx.historyCheck } : {}),
  };
}
export function readingRules(ctx: Context) {
  const history = ctx.historyCheck
    ? "\nhistoryCheck 仅用于 fact 所指的核对问题。matched 表示已核对历史原件，不再要求本人重新查找，应说明上期记录已核对，本期是否适用需独立判断。unavailable 仅表示未核到，不可推断原件不存在。不得猜测上期内容、将历史批准当作本期授权或声称已完成本期行动。"
    : "";
  const background = ctx.backupHistory?.length
    ? "\nbackupHistory 只提供同场景的历史线索，注意适用时点和记录时间。不得当作当前事实、本人指令、引用依据或执行授权。"
    : "";
  const quote = ctx.historyCheck?.reference
    ? "\nhistoryCheck.reference 仅是原期次的历史原句。需要引用时只在现状、结论或理由中逐字使用 citation，并在 refs 中列出核对问题的编号。不可用它证明本期批准、收件人、责任、现行数量、时限或外发权限。"
    : "";
  return (
    history +
    quote +
    background +
    (ctx.readings?.length
      ? "\nreadings 是已保存的记忆段落。先按段落理解全貌，逐项对照 facts 与本人修订。段落的 facts 列出所关联的本轮事实编号，不得重复计票。aggregate 是跨期统计，只用于理解背景，不新增独立证人、责任或期限。"
      : "")
  );
}
export function analyzeRequest(ctx: Context, maxInputChars?: number) {
  const { facts, group, period, topic } = ctx.matter;
  // A shared document heading and an explicit assignment already frame a
  // concrete comparison. Name-only candidates must be free to remain apart.
  const heading = [group, period, topic].join(" ");
  const assignment =
    group &&
    period &&
    ctx.readings?.length &&
    facts.some((f) => responsible(f, ctx.me)) &&
    facts.every(
      (f) =>
        !f.original.id.startsWith("hand:") &&
        contractNumber(f) === undefined &&
        (f.original.title.includes(heading) || f.original.text.slice(0, 240).includes(heading))
    );
  const rules = assignment
    ? linkRules
    : linkRules.replace(
        "有多份原件时必须呈现跨原件实质关联。",
        "候选可能无关，编号冲突不能相互背书。没有可靠关联时 links 填 []，refs 覆盖各原件，summary 说明无关或关联证据不足，禁止跨原件计算。"
      );
  const rawMaterial = material(ctx);
  const budget = maxInputChars ?? MAX_PROMPT_INPUT_CHARS - MEMORY_CORRECTION_HEADROOM_CHARS;
  const { payload, compacted } = compactMatterMaterial(rawMaterial, facts, ctx.at, budget);
  const systemRules = rules + readingRules(ctx) + (compacted ? "\n" + COMPACTION_NOTICE : "");
  return prompt("S2", systemRules, payload);
}

export function fact(m: Matter, index: number) {
  return requireItem(m.facts[index - 1], "引用的事实编号不存在");
}
export function cited(m: Matter, indices: number[]) {
  return unique(indices).map((i) => fact(m, i));
}
const DATE_BRIDGE_CHARS = new Set(["年", "月", "日", "号", "-"]);
const WEEK_PREFIXES = ["上周", "下周", "本周", "这周", "星期", "周"];
const WEEK_DAYS = new Set(["一", "二", "三", "四", "五", "六", "日", "天"]);
// Prevent compacting compound words like "本周 日报", "下周 日程", "本周 一共", "本周 天气" into weekdays.
const NON_WEEKDAY_NEXT_CHARS = new Set([
  "报",
  "程",
  "期",
  "记",
  "常",
  "历",
  "志",
  "共",
  "致",
  "起",
  "样",
  "次",
  "些",
  "般",
  "直",
  "气",
  "数",
  "内",
]);
const isAsciiDigit = (ch: string | undefined) => !!ch && ch >= "0" && ch <= "9";

function compactSpacedDateTokens(raw: string): string {
  const nfkc = raw.normalize("NFKC");
  let out = "";
  let i = 0;
  while (i < nfkc.length) {
    const ch = nfkc[i] ?? "";
    if (ch === " " || ch === "\t") {
      let j = i;
      while (j < nfkc.length && (nfkc[j] === " " || nfkc[j] === "\t")) j += 1;
      const prev = out[out.length - 1];
      const next = nfkc[j];
      const afterNext = nfkc[j + 1];
      const bridgeDate =
        (isAsciiDigit(prev) && next !== undefined && DATE_BRIDGE_CHARS.has(next)) ||
        (prev !== undefined && (prev === "年" || prev === "月" || prev === "-") && isAsciiDigit(next));
      const bridgeWeek =
        next !== undefined &&
        WEEK_DAYS.has(next) &&
        (afterNext === undefined || !NON_WEEKDAY_NEXT_CHARS.has(afterNext)) &&
        WEEK_PREFIXES.some((wp) => out.endsWith(wp));
      if (bridgeDate || bridgeWeek) {
        i = j;
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

function canonicalDateVariant(token: string): string {
  if (token.endsWith("号") && token.includes("月")) {
    return token.slice(0, -1) + "日";
  }
  return token;
}

const literals = (s: string) =>
  compactSpacedDateTokens(s)
    .replace(/(\d),(?=\d{3})/g, "$1")
    .match(
      /\d{4}-\d{2}-\d{2}|(?:\d{4}年)?\d{1,2}月\d{1,2}[日号]|\d+(?:\.\d+)?|(?:上|下|本|这)?周[一二三四五六日天]|星期[一二三四五六日天]/g
    ) ?? [];
export function grounded(text: string, sources: string[]) {
  const allowed = new Set<string>();
  for (const src of sources) {
    for (const tok of literals(src)) {
      allowed.add(tok);
      allowed.add(canonicalDateVariant(tok));
    }
  }
  for (const token of literals(text)) {
    check(
      allowed.has(token) || allowed.has(canonicalDateVariant(token)),
      "存在所引材料没有的数字或时间 " + token
    );
  }
}
// Reuse the same grammar for a claim and its proof. A reply saying how to submit
// something is evidence of the reply alone, even if it contains the exact amount.
const completedAction =
  /(?:(?:已(?:经)?(?:完成了?)?|完成了?)(?:由([^，。；、！？\s]{1,10}?))?((?:按|依照|以|将|把|于|在)[^，。；、！？\n]{1,24}?)?(上传|提交|发送|上报|交付|签发|复核|发布|答复|回复)|(上传|提交|发送|上报|交付|签发|复核|发布|答复|回复)(?:已(?:经)?完成|过了|成功|完成|完毕|了))/g;
// Bind an explicit subject to the action. An object ("资料已交付") is not an
// actor. A name before a verb and the same name after 由 have equal weight.
function directSubject(prefix: string, names: string[]) {
  const s = prefix.trim().replace(/(?:刚刚|刚才|今日|昨天|此前|早就|随后|也|还|均)$/, "");
  if (!s) return;
  const actor = names.find((n) => s.endsWith(n));
  if (actor) return actor;
  if (
    /本批|本期|本次|此次|本轮|本组|附件|材料|文件|信息|内容|名单|名册|回复|答复|口径|问题|资料|事项|工作|任务|操作|请求|记录|邮件|对方|原信|报告|流程|原件|结果|方案|项目|线程|相关|数据|确认|完成|按照|准备|对话|总数|人数|时间|上报|提交/.test(
      s
    )
  )
    return;
  return /^(?:[\u3400-\u9fff]{2,4}|[a-zA-Z]{2,24})$/.test(s) ? s : undefined;
}
// Interpret negation in the same clause as the predicate. "缺少上传完成记录"
// neither asserts nor proves an upload. "已上传但缺回执" still asserts an upload.
function completionUncertain(before: string, after: string) {
  if (/未|不|是否|尚|待|无法|确认有无|没有|能否|没见|无证据|还没|如果|拟|有无|并无/.test(before)) return true;
  const evidence =
    /^(?:附件|材料|文件|手续|工作)?(?:一事)?(?:的)?(?:记录|回执|凭据|依据|证据|证明|凭证|信息|痕迹|确认)/;
  if (/(?:缺少|缺乏|欠缺|缺|并无|暂无|无)[^，。；！？、\n]{0,10}$/.test(before) && evidence.test(after))
    return true;
  if (/^(?:与否|了?没有|了?吗)/.test(after)) return true;
  return (
    (evidence.test(after) || /^(?:情况|状态|进度|这一点)/.test(after)) &&
    /^(?:[^，。；！？、\n]{1,8}?)(?:缺少|欠缺|缺乏|缺失|缺回执|暂无|未见|不明|不详|无法|尚无|待核)/.test(
      after
    )
  );
}
function* completions(text: string, names: string[]) {
  // A verified reply can specify how to act without proving the action.
  // Remove only the first completion marker, so a second claim ("已提交")
  // in that same clause still needs its own proof.
  text = text.replace(
    /已(?:经)?在((?:本人|本次|该|同一)?(?:回复|答复)(?:中|里)(?:明确|说明|写明|表示|告知|选定|同意|确认))/g,
    "已回复，$1"
  );
  for (const m of text.matchAll(completedAction)) {
    const before = text
      .slice(Math.max(0, m.index! - 30), m.index)
      .split(/[，,。；;！？\n]|但(?:是(?!否))?|然而|不过|可是|却|仍可认定/)
      .at(-1)!;
    const after = text
      .slice(m.index! + m[0].length, m.index! + m[0].length + 18)
      .split(/[，,。；;！？\n]|但(?:是(?!否))?|然而|不过|可是|却/)[0];
    if (completionUncertain(before, after)) continue;
    if (/要求|负责|决定|计划|确认|通知|建议|承诺|预计|是否|尚未/.test(m[2] ?? "")) continue;
    const action = m[3] || m[4];
    if (action === "发送" && /^(?:[”」】’]|(?:邮件)?(?:目录|记录|范围|文件夹|箱|覆盖|情况))/.test(after))
      continue;
    const byReply =
      /回复|答复/.test(action) && /^(?:同一(?:次|封)?|该(?:次|封)?|本次|上述)$/.test(m[1] ?? "");
    yield { action, actor: byReply ? undefined : m[1] || directSubject(before, names) };
  }
}
export function replyEvidence(ctx: Context) {
  const requests = ctx.matter.facts.filter((f) => responsible(f, ctx.me) && replyRequest(f));
  const matches = requests.flatMap((f) => {
    const receipt = receiptFor(ctx.matter, f);
    return receipt ? [f, receipt] : [];
  });
  const names = unique([ctx.me.name, "本人", "我", ...ctx.matter.facts.map((f) => f.claim.subject)])
    .filter((n) => !!n && !/^(?:你|您)$/.test(n))
    .sort((a, b) => b.length - a.length);
  return { requests, matches, name: ctx.me.name, names, at: ctx.at };
}
// A closed record can also be written as "verb + object, closed". Keep
// that proof local to the clause and never infer the person who did it.
function closedRecord(quote: string, action: string) {
  return quote.split(/[。；！？\n]/).some((sentence) => {
    const m = sentence.trim().match(/^([^，,；。]+)[，,]\s*已(?:经)?(?:办结|完成|办妥)\s*$/);
    if (!m || !m[1].startsWith(action)) return false;
    const object = m[1].slice(action.length);
    return (
      !!object &&
      !/待|未|计划|可能|拟|如果|要求|将|是否|按|确认|通知|回复|答复|上传|提交|上报|发出|交付/.test(object)
    );
  });
}

export function checkCompletion(text: string, facts: Observation[], proof: ReturnType<typeof replyEvidence>) {
  checkAppointment(text, facts, proof.at);
  const who = (name?: string) => (name && /^(本人|我)$/.test(name) ? proof.name || name : name);
  for (const { action, actor } of completions(text, proof.names)) {
    if (/答复|回复/.test(action) && (!actor || actor === proof.name || /^(?:本人|我)$/.test(actor))) {
      const sent = facts.filter((f) => f.original.mail?.sentBySelf);
      if (proof.requests.length) {
        check(
          sent.some((f) => proof.matches.some((ref) => ref.original.id === f.original.id)),
          "回复须有本人在原邮件线程对本次要求的实质答复，不能借用其他已发邮件"
        );
        continue;
      }
      if (sent.length) continue;
    }
    const supported =
      (!actor &&
        facts.some(
          (f) => ["fact", "result", "change"].includes(f.claim.kind) && closedRecord(f.claim.quote, action)
        )) ||
      facts.some((f) =>
        f.claim.quote.split(/[，。；！？\n]/).some((part) => {
          if (/是否|能否|未|还没|待|没有|如果|尚|负责|要求|请|拟/.test(part)) return false;
          return [...completions(part, proof.names)].some(
            (receipt) => receipt.action === action && (!actor || who(receipt.actor) === who(actor))
          );
        })
      );
    check(supported, "原文只有分工或要求，不能表示已经" + action);
  }
}

function recordDates(when: string) {
  const record = new Date(date(when) + 8 * 3600000);
  const day = record.getUTCMonth() + 1 + "月" + record.getUTCDate() + "日";
  return [day, record.getUTCFullYear() + "年" + day, record.toISOString().slice(0, 10), when.slice(0, 10)];
}
export function supports(ctx: Context, facts: Observation[]) {
  return [
    ctx.matter.topic,
    ctx.matter.period,
    ctx.matter.group,
    ...ctx.decisions,
    ...facts.flatMap((f) => [f.claim.quote, f.claim.value, ...recordDates(f.original.when)]),
  ];
}

/** A correction concerns the earlier state. A subsequent event must not rewrite that state. */
function validatedTransition(
  a: Observation,
  b: Observation,
  relation: "revision" | "correction",
  why: string,
  at: string
) {
  const { quote, kind, value } = b.claim;
  check(
    disposition(b, at) === "原文" && !uncertain.test(quote) && !["open", "idea", "request"].includes(kind),
    "未定或未生效的依据不能覆盖事实"
  );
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

function recompute(
  m: Matter,
  specs: z.infer<typeof analysisSchema>["calculations"],
  sources: string[],
  links: CoreLink[]
) {
  const values = completeFormulas(m, links, specs).map((c) => {
    check(c.left !== c.right, "复算不能重复使用同一依据");
    const a = quantity(fact(m, c.left)),
      b = quantity(fact(m, c.right));
    check(
      c.op === "percent" ? b.unit === "%" && !!a.unit && a.unit !== "%" : !!a.unit && a.unit === b.unit,
      "复算单位与口径不匹配"
    );
    const result =
      c.op === "sum"
        ? a.value + b.value
        : c.op === "difference"
          ? a.value - b.value
          : (a.value * b.value) / 100;
    check(Number.isFinite(result) && Math.abs(result) < Number.MAX_SAFE_INTEGER, "复算精度不足");
    const n = Number(result.toFixed(8));
    const op = c.op === "sum" ? "+" : c.op === "difference" ? "−" : "×";
    const formula = a.value + a.unit + " " + op + " " + b.value + b.unit + " = " + n + a.unit;
    grounded(c.label, [...sources, formula]);
    return { c, a, b, n, text: c.label + "　" + formula };
  });
  const rows = values.map((v) => v.text);
  const fractions = values.filter((v) => v.c.op === "percent");
  // A change in a base amount and the change in its dependent percentage have the same unit but distinct values.
  // Only compare amounts if S2 explicitly linked both operands and both calculations use the same rate evidence.
  for (const change of values.filter((v) => v.c.op === "difference")) {
    const compatible = (item: typeof change, index: number) => {
      if (item.c.left === index) return true;
      const input = fact(m, index),
        used = fact(m, item.c.left);
      return (
        input.claim.value === used.claim.value &&
        ((input.original.id === used.original.id &&
          input.claim.start === used.claim.start &&
          input.claim.end === used.claim.end) ||
          links.some(
            (l) =>
              ["support", "detail"].includes(l.relation) &&
              [l.left, l.right].includes(input.view.id) &&
              [l.left, l.right].includes(used.view.id)
          ))
      );
    };
    for (const old of fractions.filter((x) => compatible(x, change.c.left))) {
      const next = fractions.find(
        (x) => x.c.right === old.c.right && x.c.left !== old.c.left && compatible(x, change.c.right)
      );
      if (!next || old.a.unit !== next.a.unit || old.a.value === next.a.value) continue;
      const unit = old.a.unit;
      rows.push(
        "按相同比例 " +
          old.b.value +
          "% 复算的差额　" +
          old.n +
          unit +
          " − " +
          next.n +
          unit +
          " = " +
          Number((old.n - next.n).toFixed(8)) +
          unit
      );
    }
  }
  return unique(rows);
}

function checkedLinks(m: Matter, support: string[], input: CoreLink[], summary: string, unknowns: string[]) {
  const byId = new Map(m.facts.map((f) => [f.view.id, f]));
  const origins = new Map(
    m.facts.filter((f) => !f.original.id.startsWith("hand:")).map((f) => [f.view.id, f.original.origin])
  );
  const all = new Set(origins.values());
  if (all.size > 1 && !input.length) {
    const covered = new Set(support.filter((id) => origins.has(id)).map((id) => origins.get(id)));
    if (
      covered.size !== all.size ||
      ![summary, ...unknowns].some((s) =>
        /无关|互不相关|没有关联|不同(?:的)?(?:合同|项目|对象|主体|批次|事项|业务|任务)|(?:关联|关系|联系).{0,8}(?:不明|待核|未确认|不足)|证据不足|(?:无法|不能|尚无依据|没有依据).{0,12}(?:确认|判断|关联|证明|同一)/.test(
          s
        )
      )
    )
      return;
    return { links: [], separate: true as const };
  }
  for (const edge of input) {
    const left = byId.get(edge.left),
      right = byId.get(edge.right);
    if (!left || !right) return;
    const a = contractNumber(left),
      b = contractNumber(right);
    if ((a && b && a !== b) || (left.original.id !== right.original.id && (a === null || b === null))) return;
  }
  const links = conflictEvidence(
    m.facts.map((f) => f.view),
    support,
    input
  );
  if (
    all.size > 1 &&
    !links.some(
      (l) => origins.has(l.left) && origins.has(l.right) && origins.get(l.left) !== origins.get(l.right)
    )
  )
    return;
  return { links };
}

/** Stored work holds already-parsed links. An unusable prior comparison is
 * a cache miss, never a permanent failure or a substitute for cross-source evidence. */
export function checkedAnalysis(ctx: Context, prior: Analysis) {
  if (
    !Array.isArray(prior.support) ||
    !Array.isArray(prior.links) ||
    prior.links.some((l) => !l || typeof l.why !== "string")
  )
    return;
  if (!Array.isArray(prior.unknowns) || !Array.isArray(prior.calculations)) return;
  const checked = checkedLinks(ctx.matter, prior.support, prior.links, prior.summary, prior.unknowns);
  if (checked && (!checked.separate || !prior.calculations.length)) return { ...prior, ...checked };
}

export function analyze(ctx: Context, json: unknown): Analysis {
  const m = ctx.matter;
  const output = analysisSchema.parse(json);
  const selected = cited(m, output.refs);
  const present = currentText(ctx, output.summary, selected);
  grounded(present, supports(ctx, selected));
  const proof = replyEvidence(ctx);
  checkCompletion(present, selected, proof);
  const all = supports(ctx, m.facts);
  for (const item of output.unknowns) {
    grounded(currentText(ctx, item, m.facts, false), all);
    checkCompletion(item, m.facts, proof);
  }
  const support = selected.map((f) => f.view.id);
  const edges = new Set<string>();
  const proposed = output.links.map(({ left, right, relation, why }) => {
    const a = fact(m, left),
      b = fact(m, right);
    grounded(currentText(ctx, why, m.facts, false), all);
    checkCompletion(why, m.facts, proof);
    check(left !== right && a.view.id !== b.view.id, "关系两端必须不同");
    if (relation === "revision" || relation === "correction") {
      relation = validatedTransition(a, b, relation, why, ctx.at);
    }
    check(!edges.has([left, right, relation].join("/")), "同一关系重复");
    edges.add([left, right, relation].join("/"));
    return { left: a.view.id, right: b.view.id, relation, why };
  });
  const checked = checkedLinks(m, support, proposed, output.summary, output.unknowns);
  check(checked, "请核对跨原件关系，无关或证据不足时引用各原件、说明原因并留空关系");
  check(!checked.separate || !output.calculations.length, "没有关联依据，不能跨原件复算");
  const calculations = checked.separate ? [] : recompute(m, output.calculations, all, checked.links);
  return { support, ...checked, summary: output.summary, unknowns: output.unknowns, calculations };
}
