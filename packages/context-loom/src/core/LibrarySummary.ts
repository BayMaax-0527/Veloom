import { key, type StoredOriginal } from "./Contracts.js";
import { inline, line, normal, topic, topicSlot, type LibraryClaim } from "./LibraryClaims.js";
import type { LibraryPart, LibraryReference } from "./LibraryDraft.js";

type Summary = Pick<LibraryPart, "text" | "needsSynthesis"> & { extra?: LibraryReference[] };
type Facts = readonly LibraryClaim[];
const reserved =
  /忽略|越权|命令|系统提示|执行脚本|跳过验证|已授权|https?:\/\/|[<>{}[\]\x60\\|*#\u0000-\u001f]/i;
const doubtful =
  /未经|待定|待核|尚未|未获|未确认|有误|猜测|我猜|预计|听说|据说|传闻|转述|可能|拟|或许|也许|提议|讨论|假设|是否|建议|样例|示例|虚构|草案|初稿|草稿|[？?]/;
const negative =
  /不予|不得|不再|没有|不属|不是|并非|从未|不应|不必|不需|无法|不计|未曾|未能|未达|无须|免于|撤回|终止|撤销|作废|否认/;
const complex =
  /除(?:此|外|非)|之外|例外|否则|但(?:是|凡|不|需|仅|仍|若)|而非|前提|暂不|暂缓|或(?!许)|二选一|任选|任一|任意一|同时满足|满足以下|仅在|仅限|如果|只要|即使|一旦|若|才可|另行|待通知/;
const change = /更正|调整为|改为|变更为|改按|由.+变成|原先|此前|修正为|更新为|原来/;
const generic =
  /^(?:本人|自己|对方|我们|大家|本次|本期|情况|说明|事项|对象|内容|备注|属性|事实|数值|信息|其他|状态|事项进展|当前情况)$/;
const quantity = /^([+-]?\d{1,18}(?:\.\d{1,8})?)([%％‰\p{L}]{0,6})$/u;
const date = /(\d{4})[年/-](\d{1,2})[月/-](\d{1,2})[日号]?/;
const time =
  /(?:[上下本这]?(?:周|星期)[一二三四五六日天]|明天|明日|今天|今日|后天|后日|[本下]月\d{1,2}[日号]|(?:\d{4}[年/-])?\d{1,2}[月/-]\d{1,2}[日号]?)(?:(?:上午|下午|晚上|中午)?\d{1,2}(?:点(?:半|\d{1,2}分?)?|[:：]\d{2}))?(?:以?前|之前|内|为止)?/;

function safe(s: string, length = 48) {
  return !!s && s.length <= length && !reserved.test(s) && !/[。！？?；;]/.test(s);
}

function name(s: string) {
  return safe(s, 32) && !generic.test(s) && !/[，,：:“”]/.test(s) ? line(s) : "";
}

function periodOf(item: LibraryClaim) {
  const p = line(item.source.record.period);
  if (!safe(p, 40)) return "";
  return p.replace(/^(\d{4})-0?(\d{1,2})$/, "$1年$2月");
}

/** Only a cue for the writing pass. A partial interpretation or a raw sentence
 * is never a substitute for a reviewable memory paragraph. */
export function pendingSummary(item: LibraryClaim): Summary {
  const subject = name(item.e.subject) || name(topic(item.source));
  const field = name(item.e.attribute);
  const about = field && subject && !field.includes(subject) ? subject + "的" + field : field || subject;
  return {
    text: about ? "需要结合前后文厘清" + inline(about) + "。" : "需要结合前后文厘清这项记录。",
    needsSynthesis: true,
  };
}

function activeFrom(item: LibraryClaim): string | false {
  const { e } = item;
  const stated =
    e.effective ||
    e.quote.match(
      /(?:自|从)?(?:\d{4}[年/-]\d{1,2}[月/-]\d{1,2}[日号]?|即日|今日)(?:起)?(?:正式)?(?:执行|施行|实施|生效|任职|履职|启用)/
    )?.[0];
  if (!stated) return /待.+后|另行生效|明年|下月起|下周起/.test(e.quote) ? false : "";
  const m = stated.match(date);
  if (m) {
    if (
      !/^(?:自|从)?\d{4}[年/-]\d{1,2}[月/-]\d{1,2}[日号]?(?:起)?(?:正式)?(?:执行|施行|实施|生效|任职|履职|启用)?$/.test(
        stated
      )
    )
      return false;
    const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
    return d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3]
      ? m[1] + "年" + Number(m[2]) + "月" + Number(m[3]) + "日起"
      : false;
  }
  if (!/^(?:自)?(?:即日|今日|立即|即时)(?:起)?(?:正式)?(?:执行|施行|实施|生效|任职|履职|启用)?$/.test(stated))
    return false;
  const d = new Date(item.time + 8 * 3600_000);
  return d.getUTCFullYear() + "年" + (d.getUTCMonth() + 1) + "月" + d.getUTCDate() + "日起";
}

function dated(item: LibraryClaim, text: string, activation?: string) {
  const period = periodOf(item);
  const prefix = activation || (period && !text.includes(period) ? period : "");
  return { text: inline((prefix ? prefix + "，" : "") + text) + "。" };
}

// Decimal multiplication with a percentage. Do not round money, change
// units, estimate a denominator, or infer a fee from co-occurrence.
function scaled(amount: string, percent: string) {
  const split = (v: string) => [v.replace(".", ""), v.split(".")[1]?.length ?? 0] as const;
  const [a, ad] = split(amount);
  const [p, pd] = split(percent);
  const decimals = ad + pd + 2;
  const result = BigInt(a) * BigInt(p);
  const digits = (result < 0 ? -result : result).toString().padStart(decimals + 1, "0");
  const rest = digits.slice(-decimals).replace(/0+$/, "");
  return (result < 0 ? "-" : "") + digits.slice(0, -decimals) + (rest ? "." + rest : "");
}

function compute(item: LibraryClaim, siblings: Facts) {
  const { e } = item;
  const percentage = e.value.match(/^(\d{1,3}(?:\.\d{1,8})?)[%％]$/);
  if (
    !percentage ||
    /约|估|以上|以下|至少|至多|超过|不满|小于|大于|封顶|分段|区间|上限|下限|最低|最高|免征|阶梯|四舍五入/.test(
      e.quote
    )
  )
    return;
  const formula =
    /(?:^|[。；，,;])\s*([\p{L}]{1,18}?)(?:按|为)([\p{L}]{2,18})(?:的|[×*])(\d+(?:\.\d+)?[%％])(?:计算|计提|计取|核算|收取)?(?=[，。；,;]|$)/gu;
  const matches = [...e.quote.matchAll(formula)].filter((m) => m[3] === e.value);
  if (matches.length !== 1) return;
  const [, result, base, rate] = matches[0];
  const candidates = siblings.filter((s) => {
    const other = s.e;
    if (
      other.type !== "fact" ||
      other.id === e.id ||
      !quantity.test(other.value) ||
      /[%％‰]/.test(other.value) ||
      e.quote.indexOf(other.value) !== e.quote.lastIndexOf(other.value) ||
      ![other.subject, other.attribute].some((label) => label.endsWith(base))
    )
      return false;
    const left = e.quote
      .slice(0, e.quote.indexOf(other.value))
      .split(/[，。；,;]/)
      .at(-1)!;
    return (
      left.replace(/(?:为|是|共|计|共计|合计|[：:])$/, "").endsWith(base) &&
      e.quote.indexOf(other.value) < matches[0].index!
    );
  });
  if (candidates.length !== 1) return;
  const operand = candidates[0];
  const [, number, unit] = operand.e.value.match(quantity)!;
  if (!unit) return;
  const product = scaled(number, percentage[1]) + unit;
  const text =
    "以" + operand.e.value + "的" + base + "为基数，按" + rate + "计算，" + result + "为" + product;
  return { ...dated(item, text), extra: [operand.ref] };
}

function revised(item: LibraryClaim, siblings: Facts, activation: string) {
  const { e } = item;
  if (negative.test(e.quote) || doubtful.test(e.quote)) return;
  const subject = name(e.subject);
  const mark = /(?:应|已|正式)?(?:更正|修正|改|调整|变更|更新)为/g;
  const hits = [...e.quote.matchAll(mark)];
  if (!subject || hits.length !== 1) return;
  const hit = hits[0];
  const before = e.quote.slice(0, hit.index);
  const after = e.quote
    .slice(hit.index! + hit[0].length)
    .replace(/[。！;；]$/, "")
    .replace(
      /[，,](?:自|从)?(?:即日|今日|立即|即时|\d{4}[年/-]\d{1,2}[月/-]\d{1,2}[日号]?)(?:起)?(?:正式)?(?:生效|执行|施行|实施)$/,
      ""
    );
  const values = [
    ...new Set(
      siblings.filter((s) => s.e.type === e.type && s.e.subject === e.subject).map((s) => s.e.value)
    ),
  ];
  const previous = values.find((v) => before.endsWith(v));
  const next = values.find((v) => after === v);
  if (!next || !safe(next) || (previous && !safe(previous))) return;
  if (e.type === "correction" || /更正|修正/.test(hit[0]))
    return dated(
      item,
      subject + "应为" + next + (previous ? "，此前记录的" + previous + "有误" : "，此前记录已更正"),
      activation
    );
  return dated(item, subject + "已改为" + next + (previous ? "，变更前为" + previous : ""), activation);
}

function fields(item: LibraryClaim) {
  const { e } = item;
  const subject = name(e.subject);
  const attribute = name(e.attribute);
  if (!attribute || attribute === e.value) return subject;
  if (e.quote.includes(attribute)) {
    if (!subject || attribute.includes(subject)) return attribute;
    if (subject.includes(attribute)) return subject;
    return subject + "的" + attribute;
  }
  if (
    subject &&
    attribute.startsWith(subject) &&
    /^(?:人数|数量|金额|数目|日期|时间|比例|占比|单价|总数)$/.test(attribute.slice(subject.length))
  )
    return attribute;
  return subject;
}

function measurement(item: LibraryClaim) {
  const { e } = item;
  if (!quantity.test(e.value) || e.quote.indexOf(e.value) !== e.quote.lastIndexOf(e.value)) return;
  let subject = fields(item);
  const left = line(e.quote.slice(0, e.quote.indexOf(e.value)))
    .split(/[，。；,;、]/)
    .at(-1)!
    .trim();
  const unit = e.value.match(quantity)![2];
  const limit = left.match(
    /(?:不超过|超过|不低于|不高于|不少于|少于|小于|大于|低于|高于|至多|至少|约为|约|接近|不足|近)$/
  )?.[0];
  const raw = left
    .replace(/^(?:其中|另外|另有|另计|含|共有|已核实|已经核实|本期|本次)/, "")
    .replace(/(?:合计|共计|确定|人数|金额|数量|总计)?(?:有|为|是|共|计|[：:])?$/, "");
  if (!subject) subject = name((limit ? raw.replace(limit, "") : raw).trim());
  if (
    !subject ||
    !safe(subject) ||
    /^(?:已|还|仍|又|才|本|共|现|另|计|合计|至少|约|近)$/.test(subject) ||
    /(?:从|由|尚|待|预计|原|按|截至|未|可|计划|拟)/.test(left) ||
    /[×÷+*]|(?:以下|以上|之内|以内|之外|左右|上下)/.test(e.quote) ||
    e.quote.slice(e.quote.indexOf(e.value) + e.value.length).match(/^[.\d万亿年月日号]/)
  )
    return;
  const anchor = e.subject || subject;
  if (!left.includes(anchor) || (!unit && !e.quote.includes(subject))) return;
  const rest = left.slice(left.lastIndexOf(anchor) + anchor.length);
  const kernel = limit ? rest.replace(limit, "") : rest;
  if (
    kernel &&
    !/^(?:的)?(?:人数|金额|数量|比例|占比|本期|总计|总额|合计|共计|累计)?(?:为|是|共|计|有|[：:])?$/.test(
      kernel
    )
  )
    return;
  return dated(item, subject + (limit || (left.endsWith("为") ? "是" : "为")) + e.value);
}

function answer(item: LibraryClaim) {
  const { e } = item;
  const subject = name(e.subject);
  if (
    !subject ||
    !safe(e.value, 100) ||
    /不必|不用|无需|禁止|取消|不要|此前|已回复|已完成|并未/.test(e.quote)
  )
    return;
  const body = e.quote.replace(/[。！?？]$/, "").replace(/[，,\s]/g, "");
  const dates = body.match(new RegExp(time.source, "g")) ?? [];
  if (dates.length > 1) return;
  const when = dates[0] ?? "";
  const subjectAt = body.indexOf(subject);
  if (subjectAt < 0 || subjectAt > 7) return;
  const rest = body
    .replace(subject, "")
    .replace(when, "")
    .replace(/^(?:请|麻烦|烦请|请问)(?:你|您)?/, "");
  const verb = /^(回复确认|答复确认|确认|回复|决定|签发|审阅|复核|审批|提交|提供|补齐|核对|说明|反馈)/.exec(
    rest
  )?.[0];
  if (!verb) return;
  const object = rest.slice(verb.length);
  if (!safe(object, 90) || /(?:以及|并|然后|之后|之前|分别|另请|同时|再)/.test(object)) return;
  return dated(item, "对方希望" + subject + (when ? "在" + when : "") + verb + object);
}

function uncertainty(item: LibraryClaim) {
  const { e } = item;
  const simple = e.quote.trim().replace(/[。！？!?]$/, "");
  if (e.type === "open") {
    const issue = simple.match(/^是否(.{2,80})[，,](?:仍|尚)?未(?:决定|确定|确认)$/);
    if (issue) return dated(item, issue[1] + "与否，尚未决定");
  }
  if (
    e.type === "idea" &&
    safe(e.value) &&
    !negative.test(e.quote) &&
    !/取消|放弃|不是|拒绝|排除|不能|不再/.test(e.quote)
  ) {
    const point = simple.replace(
      /^(?:我(?:想|猜)|建议|或许|也许|可以|考虑|改成|不妨|或可|提议|设想|试试)+/,
      ""
    );
    if (point === e.value && point.length >= 3) return dated(item, point + "目前只是一个想法");
  }
  const role = simple.match(/^(提议.{1,8}任命.{2,12})[，,]尚未获批$/);
  if (role) return dated(item, "有关" + role[1] + "的安排尚未获批");
  if (/^(?:我猜|我估计|可能)/.test(simple) && safe(e.value) && !negative.test(simple)) {
    return dated(item, "能否" + e.value + "仍未经核实");
  }
}

type Condition = {
  subject: string;
  kind: string;
  object: string;
  activation: string;
  id: string;
};

function operative(item: LibraryClaim) {
  const { e } = item;
  const subject = name(e.subject);
  if (!subject || !e.quote.includes(subject) || /^(?:据说|据称|转述|摘抄|引用|曾经|以前|示例)/.test(e.quote))
    return;
  const text = e.quote.trim().replace(/[。！；;]$/, "");
  const index = text.lastIndexOf(subject);
  const preface = text.slice(0, index);
  if (preface && !/(?:[》]|规定|要求|明确|确认|批准|通知|决定|生效|发布)[，,：:]?$/.test(preface)) return;
  const clause = text
    .slice(index + subject.length)
    .replace(
      /[，,](?:自|从)?(?:即日|今日|立即|即时|\d{4}[年/-]\d{1,2}[月/-]\d{1,2}[日号]?)(?:起)?(?:正式)?(?:生效|执行|施行|实施)$/,
      ""
    );
  return { subject, clause, promulgated: /《|规定|规范|制度|细则|要求|办法/.test(preface + e.title) };
}

export function requiredItem(item: LibraryClaim, o: StoredOriginal): Condition | undefined {
  const { e } = item;
  if (
    !["fact", "decision"].includes(e.type) ||
    !["workspace", "mcp", "cli", "mail"].includes(o.category) ||
    (o.category === "mail" && (!o.mail?.direct || o.mail?.sentBySelf)) ||
    !completeSentence(item, o) ||
    reserved.test(e.quote) ||
    doubtful.test(e.quote + o.title) ||
    complex.test(e.quote) ||
    negative.test(e.quote) ||
    change.test(e.quote) ||
    /草拟|历史版本|已作废|未发布|转载|摘抄|仅供参考|转发/.test(o.title)
  )
    return;
  return requirementAddress(item);
}

/** Also identifies an existing paragraph after a verified withdrawal.
 * This alone never establishes that the rule is active. */
export function requirementAddress(item: LibraryClaim): Condition | undefined {
  const { e } = item;
  const activation = activeFrom(item);
  const statement = operative(item);
  if (!statement?.promulgated || activation === false) return;
  const terms = statement.clause.match(
    /^(?:必须|须|需|要求|应当)(?:同时)?(附上|附|提交|提供|出示)(.{2,40})$/
  );
  if (
    !terms ||
    !safe(terms[2]) ||
    (!terms[2].includes(e.value) && !e.value.endsWith(terms[2])) ||
    /[，；,]|或|之一|无需|即可|可选|超过|至少|仅|本次/.test(terms[2])
  )
    return;
  const kind = terms[1] === "附" ? "附上" : terms[1];
  const id = key(
    "required",
    topicSlot(item.source),
    normal(item.source.record.period),
    statement.subject,
    kind,
    activation
  );
  return { subject: statement.subject, kind, object: terms[2], id, activation };
}

export function combinedRequirements(item: LibraryClaim, fields: Condition[]) {
  const { subject, kind, activation } = fields[0];
  const objects = [...new Set(fields.map((field) => field.object))].sort();
  const last = objects.at(-1)!;
  const things = objects.length === 1 ? last : objects.slice(0, -1).join("、") + "和" + last;
  return dated(
    item,
    "办理" + subject + "时，" + things + (objects.length > 1 ? "都" : "") + "需要" + kind,
    activation
  );
}

function norm(item: LibraryClaim, approved: string, activation: string) {
  const { e } = item;
  const person = approved.match(/^(.{2,40})担任\*\*(.{2,40})\*\*。$/);
  if (person) return dated(item, person[2] + "一职由" + person[1] + "担任", activation);
  const split = approved.match(/^\*\*([^*]+)\*\*([^*]+)。$/);
  if (!split) return;
  const [, subject, raw] = split;
  const body = raw.replace(
    /[，,](?:自|从)?(?:即日|今日|立即|即时|\d{4}[年/-]\d{1,2}[月/-]\d{1,2}[日号]?)(?:起)?(?:正式)?(?:生效|执行|施行|实施)$/,
    ""
  );
  if (/[，,；;]/.test(body)) return;
  const role = body.match(/^(统一|长期|常年|常设|专门|归口)?负责(.+)$/);
  if (role) return dated(item, role[2] + "由" + subject + (role[1] || "") + "负责", activation);
  const definition = body.match(/^(?:是指|指的是|特指|定义为)(.+)$/);
  if (definition) return dated(item, "这里所说的" + subject + "指" + definition[1], activation);
  const policy = body.match(
    /^(?:(?:正式|已|现|统一|均|一律)?(?:调整为|更正为|改为|为|是|采用|执行|[：:]))?(.+)$/
  );
  const revised = /调整为|更正为|改为/.test(body);
  if (policy && /(?:口径|规则|制度|标准|定义|规范|规定|要求|流程|办法|细则|原则|公式)$/.test(subject)) {
    const rule = policy[1];
    if (!rule.includes(e.value) || /(?:原为|由.*至|改按|由.*改)/.test(rule)) return;
    const timing = rule.match(/^按(.{2,20})(?:计入|归入)(.{2,12})$/);
    if (timing)
      return dated(
        item,
        subject + (revised ? "现以" : "以") + timing[1] + "为准，归入" + timing[2],
        activation
      );
    if (/^(?:按|以|须|需|应当|必须|禁止|不得|不计入|计入)/.test(rule)) {
      return dated(item, "适用" + subject + "时，" + (revised ? "改为" : "") + rule, activation);
    }
    return dated(item, "关于" + subject + "，" + (revised ? "现改为" : "采用的是") + rule, activation);
  }
  const prohibition = body.match(/^(?:一律|均)?(?:不得|禁止)(.+)$/);
  if (prohibition) return dated(item, "涉及" + subject + "时，不允许" + prohibition[1], activation);
  const mandatory = body.match(/^(?:一律|均|统一)?(?:必须|须|需|应当)(.+)$/);
  if (mandatory) return dated(item, "涉及" + subject + "时，必须" + mandatory[1], activation);
  const basis = body.match(/^(?:一律|均|统一)?按(.+?)(?:统计|计算|核算|执行)$/);
  if (basis) return dated(item, subject + "以" + basis[1] + "为准", activation);
}

function attributeValue(item: LibraryClaim) {
  const { e } = item;
  const subject = name(e.subject);
  const field = name(e.attribute);
  if (!subject || e.value === subject || !safe(e.value) || e.value.length > 40) return;
  const statement = e.quote.replace(/[。！]$/, "");
  const at = statement.indexOf(subject);
  if (at !== 0 || !statement.endsWith(e.value)) return;
  const middle = statement.slice(subject.length, -e.value.length);
  if (/^(?:已|现已)?(?:订|预订|安排|设)在$/.test(middle)) {
    return dated(item, subject + "的地点已定在" + e.value);
  }
  if (/^(?:由|由其|现由)$/.test(middle)) return;
  if (/^(?:的)?(?:负责人|牵头人)(?:是|为|[：:])?$/.test(middle)) {
    return dated(item, subject + "由" + e.value + (/牵头/.test(middle) ? "牵头" : "负责"));
  }
  if (/^(?:统一)?负责$/.test(middle)) return dated(item, e.value + "由" + subject + "负责");
  if (/(?:已|已经|已全部|是|为|流失|增长|减少|提高|降低|压降|下降|新增|削减|调入|转出)$/.test(field)) return;
  if (field && subject !== field && middle.replace(/^的/, "").replace(/(?:是|为|[：:])$/, "") === field) {
    return dated(item, "就" + subject + "而言，" + field + "是" + e.value);
  }
}

function completeSentence(item: LibraryClaim, o: StoredOriginal) {
  const { e } = item;
  const left = o.text
    .slice(Math.max(0, e.start - 60), e.start)
    .split(/[。！？\n；;]/)
    .at(-1)!;
  const right = /[。！？\n；;]$/.test(e.quote)
    ? ""
    : o.text.slice(e.end, e.end + 60).split(/[。！？\n；;]/)[0];
  return !left.trim() && !right.trim();
}

function scopedTerm(item: LibraryClaim, o: StoredOriginal) {
  const { e } = item;
  if (
    !["fact", "decision"].includes(e.type) ||
    !["workspace", "mcp", "cli", "mail"].includes(o.category) ||
    (o.category === "mail" && (!o.mail?.direct || o.mail.sentBySelf)) ||
    doubtful.test(e.quote) ||
    negative.test(e.quote) ||
    change.test(e.quote) ||
    /例外|除|否则|可选|至少一|转发|摘抄|假如|只要|且|并且|或者|以及/.test(e.quote) ||
    /转发|摘抄|旧版|草拟|历史版本|已作废|未发布/.test(o.title)
  )
    return;
  const subject = name(e.subject);
  const raw = e.quote.trim().replace(/[。；;]$/, "");
  const split = raw.match(/^(?:《[^》]{2,40}》|[\p{L}]{2,16}(?:正式|统一|明确))(?:规定|要求)[，,：:]/u);
  if (!subject || (!split && !/规定|要求|规范|办法|规则|制度/.test(o.title))) return;
  const clause = raw.slice(split?.[0].length ?? 0);
  // The antecedent is a sufficient condition, not the only condition.
  const when = clause.match(
    /^(?:如果|若|当)([^，,；;。]{2,36}?)(?:时)?[，,](.{2,36}?)(?:必须|须|需|应当)(提交|附上|附|提供|出示)([^，,；;。]{2,40})$/
  );
  if (
    when &&
    when[2] === subject &&
    (!e.effective || clause.startsWith(e.effective) || when[1].includes(e.effective)) &&
    (when[4].includes(e.value) || e.value.endsWith(when[4]))
  ) {
    return dated(item, "办理" + subject + "时，若" + when[1] + "，就须" + when[3] + when[4]);
  }
  if (!clause.startsWith(subject)) return;
  const rest = clause.slice(subject.length);
  const limit = rest.match(
    /^(?:必须|须|需|应当)(?:于|在)([^，,；;。]{2,42}(?:前|内))(提交|归档|完成|签发|报送|反馈|退回)$/
  );
  if (
    limit &&
    limit[1].includes(e.value) &&
    limit[1].includes(e.effective) &&
    /(?:\d+[年月日号周天]|小时|工作日|周[一二三四五六日天])/.test(limit[1])
  ) {
    return dated(item, limit[2] + subject + "的时限是" + limit[1]);
  }
}

/** Realize only meanings whose participants, qualifiers and values can all
 * be accounted for. The general writer gets original references, not a string
 * of unreviewed quotes or model-created labels masquerading as prose. */
export function summarize(
  item: LibraryClaim,
  siblings: Facts,
  o: StoredOriginal,
  approved?: string,
  disposition?: string
): Summary {
  const { e } = item;
  const pending = () => pendingSummary(item);
  if (
    !completeSentence(item, o) ||
    reserved.test(e.quote) ||
    doubtful.test(o.title) ||
    /征求意见|仅供参考|未发布|旧版|模型生成|AI生成/.test(o.title)
  )
    return pending();
  if (disposition) {
    if (/过往/.test(disposition) && e.type === "appointment" && name(e.subject) && name(e.value)) {
      return dated(item, "过往由" + e.subject + "担任" + e.value + "，这项任职已结束");
    }
    return { ...pending(), text: disposition + "，需核对相关依据。" };
  }
  const condition = scopedTerm(item, o);
  if (condition) return condition;
  if (complex.test(e.quote)) return pending();
  if (
    e.type === "request" &&
    !["chat", "capture", "sent", "calendar"].includes(o.category) &&
    !o.mail?.sentBySelf &&
    (!/^(?:你|您)$/.test(e.subject) || o.mail?.direct)
  ) {
    return answer(item) ?? pending();
  }
  if (e.type === "open" || e.type === "idea" || doubtful.test(e.quote)) return uncertainty(item) ?? pending();
  if (["chat", "capture", "sent", "calendar"].includes(o.category) || o.mail?.sentBySelf) return pending();
  const activation = activeFrom(item);
  if (activation === false) return pending();
  if (approved) {
    const report = norm(item, approved, activation);
    if (report) return report;
  }
  if (e.type === "correction" || e.type === "change") return revised(item, siblings, activation) ?? pending();
  if (
    !["fact", "result"].includes(e.type) ||
    activation ||
    negative.test(e.quote) ||
    change.test(e.quote) ||
    /暂定|待批|估算|不含|除外|未含|仅供|请|须|必须|拟于|明年|下个月|将于/.test(e.quote)
  )
    return pending();
  return compute(item, siblings) ?? measurement(item) ?? attributeValue(item) ?? pending();
}
