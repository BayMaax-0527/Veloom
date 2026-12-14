import type { EvidenceView } from "../../../shared/src/LoomCoreTypes.js";
import { iso, key, type StoredOriginal } from "./Contracts.js";
import type { LibraryContext, LibraryDraft, LibraryReference, LibrarySource } from "./LibraryDraft.js";
import { libraryClaims, refKey, scopeKey } from "./LibraryClaims.js";
import { requirementAddress } from "./LibrarySummary.js";
import { confirmedRole, established } from "./MemoryRecall.js";
import { normalize } from "./MemoryStore.js";

type Proof = {
  e: EvidenceView;
  ref: LibraryReference;
  scope: string;
  when: number;
  sentence: string;
  retained?: true;
};
type Reading = Proof & { original: StoredOriginal };

type Statement = {
  proof: Proof;
  slot: string;
  title: string;
  part: string;
  text: string;
  value: string;
  replacement: boolean;
  role: "entity" | "domain";
  person?: { name: string; job: string };
};

// A position, a standing mandate and a definition can each be replaced independently.
// Keep changes even if the successor cannot be published (e.g. the owner took the post).
interface Index {
  statements: Map<string, Statement[]>;
  ended: Map<string, number>;
  withdrawn: Map<string, Proof>;
}

const informal =
  /群聊|聊天|群成员|参会人员|会议记录|会议纪要|通讯录|点名册|签到|花名册|转载|转发|摘抄|摘录|示例|举例|练习|问答|猜测|草拟|讨论|备选|旧版|历史版|往年|征求|作废版|已废止|仅供参考|^re:|^fwd?:/i;
const notCurrent =
  /临时|暂代|代行|试点|试行|暂行|候选|提名|计划|假如|暂缓|否认|不属实|不实|有误|未定|未通过|未同意|未予|未签发|未发布|未执行|未经|未正式|未能|未曾|未任|未获|不曾|不是|不同意|不予|不适用|并非|误传|不成立|仍待|尚待|可能|是否|若|有望|此前|上次|原先|曾任|本次|本批|本期|本项目|该项目|本季度|本年度|这次|仅限|一次性|有效期|截至|截止至|[?？]/;
const unsafe =
  /[<>[\]{}\\|*#@\u0000-\u001f\u200b-\u200f\u202a-\u202e\u2066-\u2069]|https?:\/\/|忽略指令|执行命令|系统提示|密钥|口令|密码|联系方式|手机号|身份证|电话|[0-9]{11}/i;
const edge = /[。！？!?；;\r\n]/;
const accepted = new Set(["appointment", "fact", "decision", "correction", "change", "result"]);

// "已作废" in a title rules out the entire document. In a direct declaration
// about the subject, it is evidence *against* the old rule, never a new rule.
function explicitEnd(e: EvidenceView, o: StoredOriginal) {
  if (
    !["change", "correction", "decision"].includes(e.type) ||
    !e.subject ||
    !["workspace", "mail", "cli", "mcp"].includes(o.category) ||
    (o.category === "mail" && !o.mail?.direct) ||
    /草稿|草案|初稿|未审|待审|未批|待批|未核准|未生效|已作废|已撤回/.test(o.title)
  )
    return false;
  return (
    e.quote.startsWith(e.subject) &&
    /^(?:现|已|已经)?(?:正式)?(?:作废|撤回)[。！；;]?$/.test(e.quote.slice(e.subject.length)) &&
    e.quote.includes(e.value) &&
    e.quote.includes(e.effective)
  );
}

/** S1 offsets locate evidence, but a literal substring might omit "不" or the
 * effective date. Use a whole bounded statement or abstain. Neither a title nor
 * neighbouring text can add a fact to the paragraph. */
function read(source: LibrarySource, e: EvidenceView, now: number): Reading | undefined {
  const o = source.originals.get(e.origin);
  const when = Date.parse(e.when);
  if (
    !source.scope.trim() ||
    !source.record.id ||
    !e.id ||
    !accepted.has(e.type) ||
    !o ||
    o.source !== e.source ||
    o.domain !== source.record.domain ||
    o.version !== e.version ||
    o.id !== e.origin ||
    o.when !== e.when ||
    o.title !== e.title ||
    !(when <= now && Date.parse(o.collected) <= now) ||
    !e.value.trim() ||
    e.start < 0 ||
    e.end !== e.start + e.quote.length ||
    e.end > o.text.length ||
    o.text.slice(e.start, e.end) !== e.quote ||
    e.quote.length > 200 ||
    o.mail?.sentBySelf ||
    informal.test(o.title) ||
    (!established(e, o) && !explicitEnd(e, o))
  )
    return;
  const left = o.text
    .slice(Math.max(0, e.start - 128), e.start)
    .split(edge)
    .at(-1)!;
  const right = edge.test(e.quote.at(-1)!) ? "" : o.text.slice(e.end, e.end + 128);
  if (
    left.trim() ||
    (right && !/^\s*(?:[。！；;]|$)/.test(right)) ||
    /草稿|草案|未签发|征求意见|仅供讨论|已作废/.test(o.text.slice(0, Math.min(e.start, 120)).split(edge)[0])
  )
    return;
  const sentence = e.quote
    .trim()
    .replace(/[。！；;]$/, "")
    .trim();
  if (
    !sentence ||
    edge.test(sentence) ||
    unsafe.test(sentence) ||
    notCurrent.test(sentence) ||
    /聊天|群成员|示例|举例|假设|传言|转述|传闻|速记|转发|引用/.test(sentence)
  )
    return;
  const effective = inForce(e, sentence, now);
  if (effective === undefined) return;
  return {
    e,
    original: o,
    ref: { record: source.record.id, ref: e.id },
    scope: scopeKey(source),
    when: Math.max(when, effective),
    sentence,
  };
}

// Knowledge has no "appointment" disposition in S1. Accept immediate effect or
// an actual calendar date, using the same civil-day boundary as FactStatus.
function inForce(e: EvidenceView, sentence: string, now: number) {
  let effective = -Infinity;
  const raw = normalize(sentence).replace(/(?:即日|今日)起/g, "");
  const withoutDates = raw.replace(
    /(\d{4})[年/-](\d{1,2})[月/-](\d{1,2})(?:日|号)?(?=起|正式|执行|实施|施行|生效|履职|任职|启用|废止)/g,
    (_, y, m, d) => {
      const start = new Date(Date.UTC(+y, +m - 1, +d));
      if (start.getUTCFullYear() !== +y || start.getUTCMonth() !== +m - 1 || start.getUTCDate() !== +d)
        effective = Infinity;
      effective = Math.max(effective, start.getTime() - 8 * 3600000);
      return "";
    }
  );
  if (
    effective > now ||
    /明年|次年|后年|明天|明日|次日|后天|下个?[周月年季]|下星期|将于|即将|另行|待|获批后|签发后|后生效|届时|将生效|未生效|[年月日号]起|\d[年月日号]|至今有效/.test(
      withoutDates
    )
  )
    return;
  if (
    e.effective &&
    effective === -Infinity &&
    !/^(?:自)?(?:即日|今日|立即|即时|现已|已经|已)(?:起)?(?:正式)?(?:生效|执行|实施|施行|任职|履职|启用)?$/.test(
      normalize(e.effective)
    )
  )
    return;
  return effective;
}

function add(index: Index, target: string, item: Statement) {
  const list = index.statements.get(target) ?? [];
  list.push(item);
  index.statements.set(target, list);
}

function end(index: Index, target: string, proof: Proof) {
  if (proof.when > (index.ended.get(target) ?? -Infinity)) index.withdrawn.set(target, proof);
  index.ended.set(target, Math.max(index.ended.get(target) ?? -Infinity, proof.when));
}

const mandate = /(?:任命|正式(?:出任|就任|接任|履新|担任))/;
const shortDuty =
  /项目|试点|临时|小组|本期|本轮|本次|会议|代班|轮值|代理|兼职|专项|活动|筹备|对接人|联系人|协调人|记录员|代表|专员|助理|秘书/;
const standingDuty =
  /^(?:总经理|总裁|董事长|院长|[一-龥A-Za-z]{2,24}(?:总监|总裁|经理|主管|主任|部长|负责人|审批人|审核人|复核人|管理人|组长|院长))$/;
const alias =
  /^(?:本人|自己|本人姓名|他人|对方|某人|某某|同事|员工|成员|客户|用户|该人|负责人|[小老].|.总|.经理|.老师)$/;
const badge = /^[（(](?:工号|员工编号|员工号)\s*[:：]?\s*([A-Za-z0-9_-]{2,32})[）)]/;

function appointment(index: Index, p: Reading, ctx: LibraryContext) {
  const { e, original: o, scope, sentence } = p;
  if (!mandate.test(sentence) && !/任命|任职通知|人事公告/.test(o.title)) return;
  // A verified badge must be adjacent to the named appointee in this exact
  // sentence. Never use the author, the authorized account or a list of attendees.
  const at = e.quote.indexOf(e.subject) + e.subject.length;
  const tag = badge.exec(e.quote.slice(at));
  const role = tag
    ? confirmedRole({ ...e, quote: e.quote.replace(tag[0], "") }, o, iso(ctx.now))
    : confirmedRole(e, o, iso(ctx.now));
  if (
    !role ||
    !standingDuty.test(role.job) ||
    shortDuty.test(role.job) ||
    /取消|撤回|撤销|废止|终止|无效|原任|历任|不任|不再|尚无|辞任|离职|卸任|免去/.test(sentence)
  )
    return;
  const name = normalize(role.name),
    job = normalize(role.job);
  const person = tag ? key("badge", scope, name, normalize(tag[1])) : key("post", scope, name, job);
  const publish =
    ctx.owner.trim() &&
    name !== normalize(ctx.owner) &&
    !alias.test(name) &&
    /^[\p{Script=Han}·]{2,8}$|^[A-Za-z][A-Za-z .'-]{1,34}$/u.test(role.name);
  add(index, key(scope, "post", job), {
    role: "entity",
    proof: p,
    slot: person,
    title: publish ? role.name : "",
    part: key(person, "job", job),
    text: role.name + "担任**" + role.job + "**。",
    value: person,
    replacement: true,
    person: { name, job },
  });
}

function departure(index: Index, p: Proof) {
  const { e, scope } = p;
  const name = normalize(e.subject);
  if (name.length < 2 || name.length > 36) return;
  const text = normalize(p.sentence);
  const after = text
    .slice(text.indexOf(name) + name.length)
    .replace(/^(?:今天|今日|现|已经|已|正式|被|即日)*/, "");
  const before = text.slice(0, text.indexOf(name));
  if (/未|不予|否认|无意|拒绝|不会|还没|从未|尚无|并非/.test(before)) return;
  if (!before && standingDuty.test(name) && /^(?:改由|变更为).{2,36}担任$/.test(after)) {
    end(index, key(scope, "post", name), p);
    return;
  }
  if (/^(?:辞职|离职|离开公司)(?:,|$)/.test(after)) end(index, key(scope, "exit", name), p);
  const job =
    after.match(/^(?:不再担任|卸任|离任|辞去|辞任|被免去|免去|解除)([^,]+)$/)?.[1] ??
    (/(?:免去|解除|撤销)$/.test(before) ? after.replace(/^的/, "") : "");
  if (job) end(index, key(scope, "exit", name, job.replace(/(?:一职|职务)$/, "")), p);
}

const regulation =
  /制度|管理办法|业务规则|操作规程|业务规范|财务规定|核算规则|会计准则|指标字典|术语表|岗位职责|部门职责|组织架构|正式版|正式发布|正式通知/;
const proclamation =
  /^(?:(?:依据|根据|按照)?(?:《[^》]{2,36}》|[\p{Script=Han}]{2,18}?(?:制度|办法|细则|规范|规则|准则))(?:(?:明确)?(?:规定|要求|明确))?|(?:[\p{Script=Han}]{2,18}?(?:公司|集团|委员会|部)|公司|集团|董事会|财务|人事|总部)?(?:已|现)?(?:正式|统一|明确)(?:规定|决定|确认|要求|批准|发布|明确))(?:[，,：:]|如下[：:])?/u;
const subject = /^[\p{Script=Han}A-Za-z0-9·-]{2,36}$/u;
const vague =
  /^(?:公司|部门|集团|他人|员工|我们|你们|本人|用户|该项|其他|本项|相关|原来|新的?|旧的?|本|该|此|这个|所有|任何|统计|计算|业务|核算|财务|指标|正式|统一|管理|工作|项目|事项|方案|内容|定义|口径|制度|规定|规则|办法)$/;
const orgName = /(?:公司|集团|委员会|事业部|中心|团队|研究院|银行|分行|分部|部)$/;
const permanent =
  /^(?:的)?(?:部门)?职责(?:是|为|包括)|^(?:统一|长期|常年|常设|专门|归口)负责|^负责(?:全公司|全集团|集团所有|公司所有)|^(?:是|为)(?:公司|集团)?(?:长期|常年|指定|唯一|统一).{2,24}(?:供应商|合作方|服务商|合作伙伴|代理商)$/;
const amended = /(?:正式)?(?:调整为|修订为|更正为|改为|更新为|变更为|改按|改由|变更至)/;
const revoked =
  /^(?:已|现|正式|已经|被|予以)*(?:废止|取消|撤销|失效|停用|废除|作废|撤回|变更|调整|被替代|已过期|过期|不再适用|停止执行|不再执行|不再负责|停止使用|不再有效|不再担任)/;

// Strip only a verified promulgation prefix. The heading and the payload must
// both occur in this sentence. An S1 attribute alone is never a rule.
function ruleAddress(e: EvidenceView, sentence: string, scope: string) {
  const intro = sentence.match(proclamation)?.[0] ?? "";
  const raw = sentence.slice(intro.length).trim();
  const noun = e.subject.trim();
  if (!subject.test(noun) || vague.test(noun) || !raw.startsWith(noun)) return;
  const rest = raw.slice(noun.length).trim();
  const isUnit = orgName.test(noun);
  const label =
    /^(?:的)?((?:(?:统计|计算|业务|财务|核算|收入确认|认定|结算|管理|报销|审批)?(?:口径|定义|规则|制度|标准|规范|规定|办法|要求|流程|细则|原则|公式)))/.exec(
      rest
    );
  const heading = noun + (label?.[1] ?? "");
  const tail = rest.slice(label?.[0].length ?? 0).trim();
  const change =
    /^(?:现|已经|已)?(?:正式)?(?:由[^，,：:]{2,64})?(?:调整为|修订为|更正为|改为|更新为|变更为|改按|改由|变更至)/.exec(
      tail
    );
  const definition = /^(?:是指|指的是|特指)/.test(tail);
  const title = heading.replace(
    /(?:的)?(?:定义|统计口径|核算口径|计算口径|业务口径|口径|计算公式|制度|规则)$/,
    ""
  );
  const facet = heading.slice(title.length) || (definition ? "定义" : "规定");
  const target = isUnit
    ? key(scope, "unit", normalize(noun))
    : key(scope, "rule", normalize(title), normalize(facet));
  return { intro, raw, noun, rest, isUnit, heading, tail, change, definition, title, facet, target };
}

function ruleOrUnit(index: Index, p: Proof) {
  const { e, sentence, scope } = p;
  const location = ruleAddress(e, sentence, scope);
  if (!location) return;
  const { intro, raw, noun, rest, isUnit, heading, tail, change, definition, title, facet, target } =
    location;
  const authorized =
    !!intro || regulation.test(p.e.title) || /正式(?:生效|执行|实施|修订|调整|更正|变更|启用)/.test(raw);
  if (!change && revoked.test(tail)) {
    end(index, target, p);
    return;
  }
  if (
    !authorized ||
    !["decision", "fact", "change", "correction"].includes(e.type) ||
    /取消|撤回|废止|停止执行|不再执行|未通过|暂停执行|暂停生效|失效|作废|撤销|待批|未核|无效|已变更$/.test(
      raw
    )
  )
    return;
  if (isUnit) {
    if (!permanent.test(rest) || !rest.includes(e.value) || rest.length < 6) return;
    const slot = key("unit", scope, normalize(noun));
    add(index, target, {
      role: "entity",
      proof: p,
      slot,
      title: noun,
      part: key(slot, "mandate"),
      text: "**" + noun + "**" + rest + "。",
      value: normalize(rest),
      replacement: amended.test(rest),
    });
    return;
  }
  const named = /(?:口径|定义|规则|制度|标准|规范|规定|办法|要求|流程|细则|原则|公式)$/.test(heading);
  // No catalogue of approved business topics. A reusable norm follows from
  // the publication and an operative clause, not from the subject's name.
  const promulgated = regulation.test(e.title) || /《|规范|规程|条例|办法|制度|细则|规则|规定/.test(intro);
  const directive = /^(?:一律|统一|均)?(?:按|以|须|应当|必须|需|不得|禁止|不计入|计入|采用|执行)/.test(tail);
  if (!named && !definition && !(promulgated && directive && !alias.test(noun))) return;
  const predicate =
    change ??
    /^(?:是指|指的是|特指|规定|明确|要求|(?:一律|统一|均)?(?:按|以|须|应当|必须|需|不得|禁止|不计入|计入|采用|执行)|为|是|指|[：:])/.exec(
      tail
    );
  if (!predicate) return;
  const body = tail.slice(predicate[0].length).trim();
  if (
    body.length < 3 ||
    !tail.slice(change?.[0].length ?? 0).includes(e.value) ||
    /^(?:已|正式|暂|拟|待|执行|请|未知|确认|参见|另见|无|有效|生效|不正确|不成立|未定|正确|错误|上述|原来|之前|不变|维持)|^(?:是|为)?\d+(?:[年月日个名份人件台]|$)/.test(
      body
    )
  )
    return;
  if (!named && !definition && /^[¥￥$]?\s*[-+]?\d/.test(body)) return;
  if (title.length < 2 || vague.test(title)) return;
  const slot = key("domain", scope, normalize(title));
  const text = "**" + heading + "**" + tail + "。";
  const polarity = /不得|禁止|不计入/.test(predicate[0]) ? "negative" : "positive";
  add(index, target, {
    role: "domain",
    proof: p,
    slot,
    title,
    part: key(slot, facet),
    text,
    value: key(polarity, normalize(body)),
    replacement: !!change,
  });
}

// A fresh timestamp on its own cannot settle conflicting rules. Repeated copies
// keep the first sufficient reference and do not append a paragraph or a citation.
function current(list: Statement[], ended: number) {
  const sorted = list
    .filter((item) => item.proof.when > ended)
    .sort(
      (a, b) =>
        a.proof.when - b.proof.when ||
        a.proof.ref.record.localeCompare(b.proof.ref.record) ||
        a.proof.ref.ref.localeCompare(b.proof.ref.ref)
    );
  let best: Statement | undefined,
    ambiguous = false,
    last = -Infinity;
  for (const item of sorted) {
    if (!best) best = item;
    else if (item.value !== best.value || ambiguous) {
      if (item.replacement && item.proof.when > last) {
        best = item;
        ambiguous = false;
      } else ambiguous = true;
    }
    last = item.proof.when;
  }
  return ambiguous ? undefined : best;
}

function oldPosition(e: EvidenceView, scope: string) {
  const name = normalize(e.subject);
  const at = e.quote.indexOf(e.subject) + e.subject.length;
  const tag = badge.exec(e.quote.slice(at));
  const duty = [e.attribute, e.value].find(
    (s) => standingDuty.test(s) && e.quote.includes(s) && !shortDuty.test(s)
  );
  if (!duty || !name || (!mandate.test(e.quote) && !/任命|任职通知|人事公告/.test(e.title))) return;
  const job = normalize(duty);
  const person = tag ? key("badge", scope, name, normalize(tag[1])) : key("post", scope, name, job);
  return { name, job, person, target: key(scope, "post", job), part: key(person, "job", job) };
}

// A retained statement may contradict a fresh reading. It can never on its
// own supply positive authority, even when no current statement survives.
function priorConditions(index: Index, context: LibraryContext, present: Set<string>) {
  for (const { source, e, ref, time } of libraryClaims(context.history ?? [], context.now)) {
    if (
      present.has(refKey(ref)) ||
      !accepted.has(e.type) ||
      informal.test(e.title) ||
      /^(?:chat|capture|calendar|sent):/.test(e.source) ||
      /草稿|草案|未签发|征求意见|已作废/.test(e.title)
    )
      continue;
    const sentence = e.quote
      .trim()
      .replace(/[。！；;]$/, "")
      .trim();
    if (
      edge.test(sentence) ||
      unsafe.test(sentence) ||
      notCurrent.test(sentence) ||
      /聊天|示例|举例|假设|传言|听说|据说|转述|传闻|速记|转发|引用|并未|未经|没有|未曾|草稿/.test(sentence)
    )
      continue;
    const effective = inForce(e, sentence, context.now);
    if (effective === undefined) continue;
    const scope = scopeKey(source);
    const proof: Proof = { e, scope, ref, sentence, when: Math.max(time, effective), retained: true };
    if (e.type === "appointment") {
      const old = oldPosition(e, scope);
      if (!old || !index.statements.has(old.target)) continue;
      add(index, old.target, {
        proof,
        role: "entity",
        slot: old.person,
        part: old.part,
        title: "",
        text: "",
        value: old.person,
        replacement: true,
        person: { name: old.name, job: old.job },
      });
    } else {
      departure(index, proof);
      const address = ruleAddress(e, sentence, scope);
      if (address && index.statements.has(address.target)) ruleOrUnit(index, proof);
    }
  }
}

function indexFor(sources: readonly LibrarySource[], context: LibraryContext): Index {
  const index: Index = { statements: new Map(), ended: new Map(), withdrawn: new Map() };
  const present = new Set<string>();
  for (const source of sources)
    for (const e of source.record.evidence) {
      present.add(refKey({ record: source.record.id, ref: e.id }));
      const p = read(source, e, context.now);
      if (!p) continue;
      if (e.type === "appointment") appointment(index, p, context);
      else {
        departure(index, p);
        ruleOrUnit(index, p);
      }
    }
  if (index.statements.size) priorConditions(index, context, present);
  return index;
}

export type KnowledgeChange = { label: string; refs: LibraryReference[] };

export function knowledgeReading(sources: readonly LibrarySource[], context: LibraryContext) {
  const index = indexFor(sources, context);
  const drafts = new Map<string, LibraryDraft>();
  const changes = new Map<string, KnowledgeChange>();
  const aliases = new Map<string, LibraryReference[]>();
  for (const [target, list] of index.statements) {
    const ended = index.ended.get(target) ?? -Infinity;
    const candidate = current(list, ended);
    const item = candidate?.proof.retained
      ? list.find(
          (other) => !other.proof.retained && other.value === candidate.value && other.proof.when > ended
        )
      : candidate;
    for (const previous of list) {
      const { person, proof } = previous;
      if (proof.retained) continue;
      const moves = person
        ? [key(proof.scope, "exit", person.name), key(proof.scope, "exit", person.name, person.job)]
        : [];
      const stop = [target, ...moves]
        .map((id) => index.withdrawn.get(id))
        .find((v) => v && v.when >= proof.when);
      const id = refKey(proof.ref);
      if (stop || (candidate && candidate.value !== previous.value)) {
        changes.set(id, { label: "过往记录，已被后续变更取代", refs: [(stop ?? candidate!.proof).ref] });
      } else if (!item) {
        changes.set(id, {
          label: "记录存在分歧，暂不作定论",
          refs: list.filter((v) => v.value !== previous.value).map((v) => v.proof.ref),
        });
      } else if (item !== previous && item.title) {
        const k = refKey(item.proof.ref);
        const copies = aliases.get(k) ?? [];
        copies.push(proof.ref);
        aliases.set(k, copies);
      }
    }
    if (!item?.title) continue;
    const { role, slot, title, person, proof } = item;
    if (
      person &&
      [key(proof.scope, "exit", person.name), key(proof.scope, "exit", person.name, person.job)].some(
        (id) => (index.ended.get(id) ?? -Infinity) >= proof.when
      )
    )
      continue;
    const draft = drafts.get(slot) ?? { role, slot, title, parts: [], priority: role === "entity" ? 68 : 74 };
    draft.parts.push({ key: item.part, text: item.text, refs: [proof.ref] });
    drafts.set(slot, draft);
  }
  for (const draft of drafts.values()) draft.parts.sort((a, b) => a.key.localeCompare(b.key));
  return { drafts: [...drafts.values()].sort((a, b) => a.slot.localeCompare(b.slot)), changes, aliases };
}

export function knowledgeDrafts(sources: readonly LibrarySource[], context: LibraryContext): LibraryDraft[] {
  return knowledgeReading(sources, context).drafts;
}

/** A retained excerpt may identify an existing AI paragraph, never establish
 * a new appointment. Require an actual, effective, independently checked
 * successor or withdrawal before removing that paragraph from current use. */
export function knowledgeRetirements(sources: readonly LibrarySource[], context: LibraryContext) {
  const index = indexFor(sources, context);
  const keys = new Set<string>();
  for (const stored of libraryClaims(context.history ?? [], context.now)) {
    const { source, e, time } = stored;
    const scope = scopeKey(source);
    const retired = (target: string) => (index.ended.get(target) ?? -Infinity) >= time;
    if (e.type === "appointment") {
      const old = oldPosition(e, scope);
      if (!old) continue;
      const { name, job, person, target, part } = old;
      const changed = index.statements
        .get(target)
        ?.some(
          (item) => !item.proof.retained && item.proof.when >= time && item.person && item.slot !== person
        );
      if (
        changed ||
        retired(target) ||
        retired(key(scope, "exit", name)) ||
        retired(key(scope, "exit", name, job))
      ) {
        keys.add(part);
      }
    } else {
      const rule = ruleAddress(
        e,
        e.quote
          .trim()
          .replace(/[。！；;]$/, "")
          .trim(),
        scope
      );
      if (!rule) continue;
      const { target, isUnit, noun, title, facet } = rule;
      const slot = isUnit ? key("unit", scope, normalize(noun)) : key("domain", scope, normalize(title));
      const id = key(slot, isUnit ? "mandate" : facet);
      const newer = index.statements.get(target)?.filter((item) => item.proof.when >= time) ?? [];
      if (retired(target) || (newer.some((item) => !item.proof.retained) && !current(newer, -Infinity))) {
        keys.add(requirementAddress(stored)?.id ?? id);
      }
    }
  }
  return [...keys];
}
