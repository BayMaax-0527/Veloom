import { isMethod, methodDisputed, publishedMethod } from "./MemoryMethods.js";
import { structuralStyle, inferredOrder, editReceipt } from "./MemoryStyle.js";
import type { CoreDocument, EvidenceView } from "../../../shared/src/LoomCoreTypes.js";
import type { MemoryView } from "../../../shared/src/LoomMemoryTypes.js";
import { check, date, hash, iso, key, type Request, type StoredOriginal } from "./Contracts.js";
import { MAX_PROMPT_INPUT_CHARS } from "./PromptBudget.js";
import { disclosure } from "./Disclosure.js";
import type { Matter, Observation } from "./Evidence.js";
import { disposition, uncertain } from "./FactStatus.js";
import type { Journal } from "./Journal.js";
import {
  activeRoutineText,
  changedDirection,
  directHandover,
  routineIntent,
  type RoutineIntent,
} from "./OwnerIntent.js";
import {
  allowedEntries,
  correctionCurrent,
  compareLatest,
  day,
  headFor,
  human,
  matterScene,
  normalize,
  sameSources,
  type Entry,
  type Scene,
} from "./MemoryStore.js";

const maxHints = 5;
const hintLimit = 1200;
const life = {
  correction: 180,
  preference: Infinity,
  goal: Infinity,
  adopted: 60,
  sent: 60,
  success: 365,
  failure: 365,
  idea: 90,
  collaborator: 365,
  case: 365,
};
const weight = {
  correction: 100,
  preference: 90,
  goal: 85,
  adopted: 0,
  sent: 0,
  success: 62,
  failure: 76,
  idea: 32,
  collaborator: 56,
  case: 60,
};

// Only a direct withdrawal ends the link. Silence, temporary exceptions and questions do not.
const endedGoal =
  /(?:^|[。;,])(?:本人|我|现|正式|决定|已|已经)*(?:(?:取消|撤回|撤销|终止|放弃)(?:原|本期|该|这项|长期|试点|项目)*目标|(?:原|该|长期|试点)?目标(?:已|已经)?(?:取消|撤销|作废|终止|失效))(?=[。;,!]|$)/;

const words = new Intl.Segmenter("zh", { granularity: "word" });
const genericGoalWord =
  /^(?:本人|我们|个人|长期|继续|持续|改善|提高|提升|优化|调整|完成|推进|实施|考虑|建议|试行|试点|需要|增加|配置|添置|安排|争取|开始|保证|优先|计划|项目|任务|目标|工作|本次|本期|今年|明年|日常|月度|季度|年度|部门|公司|组织|团队|问题|成本|效率|方案|流程)$/;

function relatesToGoal(idea: string, goal: string) {
  if (/是否|如果|假设|待核|可能|尚未|待定|转述|例如|[?？]/.test(goal)) return false;
  const subjects = (s: string) =>
    new Set(
      [...words.segment(normalize(s))]
        .filter(
          (w) =>
            w.isWordLike &&
            w.segment.length >= 2 &&
            !/^\d+$/.test(w.segment) &&
            !genericGoalWord.test(w.segment)
        )
        .map((w) => w.segment)
    );
  const active = goal
    .split(/[，,。；;！!\n]/)
    .filter((clause) => !/不再|取消|放弃|终止|撤回|搁置|停止|暂缓|作废|否决|不考虑|不要/.test(clause));
  const terms = subjects(active.join("。"));
  return [...subjects(idea)].some((word) => terms.has(word));
}

export function expires(item: Entry, entries: Entry[], at: number) {
  const end = date(item.supportedAt) + (editReceipt(item) ? 180 : life[item.kind]) * day;
  if (item.retiredAt) return Math.min(date(item.retiredAt) + 30 * day, end);
  // A goal can guide later work in the same scene, but only binds ideas in its own matter.
  // A new goal after expiry must not revive an old idea between maintenance passes.
  if (item.kind !== "idea") return end;
  const linked = entries.filter(
    (other) =>
      other.kind === "goal" &&
      other.matter === item.matter &&
      sameSources(item, other) &&
      date(other.supportedAt) <= at &&
      (!other.retiredAt || date(other.retiredAt) > at)
  );
  for (const goal of linked.sort(compareLatest)) {
    if (endedGoal.test(normalize(goal.text)) || !relatesToGoal(item.text, goal.text)) break;
    if (date(goal.supportedAt) < end) return Infinity;
  }
  return end;
}

const labels = {
  correction: "本人对本次事项的纠正",
  preference: "本人在此场景的偏好",
  goal: "本人长期目标",
  success: "本人反馈有效的做法",
  failure: "本人指出的反例",
  idea: "尚未证实的想法",
  collaborator: "历史任职线索",
  case: "有结果原文的往期案例",
} as const;

type HintKind = keyof typeof labels;
type Hint = { kind: HintKind; earlier: boolean; text: string };
export interface MemoryContext {
  digest: string;
  hints: Hint[];
  routine?: RoutineIntent;
  routineAnchors?: string[];
  risk?: string;
}

const outcome = (item: Entry) => item.kind === "failure" || item.kind === "success";
const disputed =
  /不确定|尚待|待核|未核|未经|未确认|未证实|没有|并未|未曾|未予|尚无|并非|不属实|误传|拟|候选|征询|听说|据说|转述|转发[:：]|引用|举例|示例|例如|假如|能否|是否|[？?]/;
const provisional =
  /草稿|草案|初稿|未审|待审|未批|待批|未核准|征求意见|未生效|已作废|已撤回|仅供参考|转发[:：]|^fwd?:/i;
const dutyTitle =
  /(?:负责人|主管|经理|主任|总监|总裁|专员|牵头人|代表|主席|部长|院长|组长|董事|助理|秘书|协调人|对接人|联系人|审批人|审核人|复核人|管理人)$/;
const onlyLine = (s: string) => s.replace(/\s+/g, " ").trim();
const escaped = (s: string) => s.replace(/[|\\{}()[\]^$+*?.]/g, "\\$&");

/** The original can qualify or negate a literal substring selected by S1. Never promote an
 * example, a forward or a quotation from quick capture to an instruction from the owner. */
export function established(e: EvidenceView, o: StoredOriginal) {
  if (
    !["workspace", "mail", "cli", "mcp"].includes(o.category) ||
    (o.category === "mail" && !o.mail?.direct) ||
    provisional.test(o.title) ||
    !e.quote.includes(e.subject) ||
    !e.quote.includes(e.value) ||
    !e.quote.includes(e.effective)
  )
    return false;
  const left = o.text
    .slice(Math.max(0, e.start - 100), e.start)
    .split(/[。！？\n]/)
    .at(-1)!;
  const right = /[。！？\n]$/.test(e.quote) ? "" : o.text.slice(e.end, e.end + 100).split(/[。！？\n]/)[0];
  const context = left + e.quote + right;
  return (
    !/生效|起任|履职|暂缓|撤销/.test(left + right) &&
    !uncertain.test(context) &&
    !disputed.test(context) &&
    !provisional.test(context) &&
    !/未(?:被|正式)?(?:任命|变更|改用|生效|更正)|(?:未|不予|不再)(?:正式)?批准|并不|不应|不会|不必|无需/.test(
      context
    )
  );
}

/** Use one appointment rule for current recall and the retained duty. Both person and post
 * must be tied to the same appointment in the source, not just co-occur in the document. */
export function confirmedRole(e: EvidenceView, o: StoredOriginal, at: string) {
  if (
    e.type !== "appointment" ||
    !e.subject.trim() ||
    !e.value.trim() ||
    !established(e, o) ||
    /有望|推举|待|撤销|否决|暂停|失效|免职|解除|离任|卸任|拒绝|不再|反对/.test(e.quote)
  )
    return;
  const f: Observation = {
    claim: { ...e, kind: "appointment", topic: "", period: "", group: "" },
    original: o,
    alternatives: [o.id],
    view: e,
  };
  if (disposition(f, at) !== "原文") return;
  const name = onlyLine(e.subject);
  if (
    name.length < 2 ||
    name.length > 36 ||
    /[@，。；、:：<>]|委员会|公司|部门|领导|董事会|^(本人|大家|我们|对方|各位|他|她|他们)$/.test(name)
  )
    return;
  const job = [e.attribute, e.value]
    .map(onlyLine)
    .find(
      (text) =>
        text !== name &&
        text.length >= 2 &&
        text.length <= 40 &&
        e.quote.includes(text) &&
        !text.includes(name) &&
        dutyTitle.test(text)
    );
  if (!job) return;
  const index = e.quote.indexOf(name);
  const before = e.quote.slice(0, index).trimEnd();
  if (index < 0 || before.endsWith("接替")) return;
  const after = e.quote
    .slice(index + name.length)
    .trimStart()
    .replace(/^接替[^，,。；;、\n]{2,24}?[，,]?\s*(?=担任|出任|接任|就任)/, "");
  const prefix = before.endsWith("任命")
    ? "(?:担任|出任|为|任|接任|就任)?"
    : "(?:担任|出任|接替|就任|履新|接任)";
  if (!new RegExp("^(?:正式|即日|已)?" + prefix + "\\s*" + escaped(job)).test(after)) return;
  return { slot: key("duty", normalize(job)), text: name + " · " + job, name, job };
}

const dimensions = [
  /语气|正式(?!任命|更正|调整|改|变更|生效|批准)|委婉|口语|礼貌|自然|通俗|客气/,
  /详尽|详细|展开|简短|精简|简洁|简明|直奔主题/,
  /分点|分条|列点|逐条|整段|要点|列表|段落/,
  /(?:首先|先|再|然后|最后)(?:写|说|给|列|列出|说明)?(?:结论|异常|原因|风险|口径|明细|需拍板|需决策|行动|建议)|风险在前|风险优先|结论先行|结论在前|顺序|结构/,
];

function sameStyle(a: string, b: string) {
  return dimensions.some((reg) => reg.test(a) && reg.test(b));
}

function overrides(pref: string, later: Entry) {
  if (later.kind === "failure")
    return /写法|格式|文风|措辞|表达|行文|排版/.test(later.text) || sameStyle(pref, later.text);
  if (later.kind !== "preference" && later.kind !== "correction") return false;
  if (/取消偏好|不按惯例|停用旧规则|以后(?:不要|别|不再)这么写|停用(?:这个|该|此)?偏好/.test(later.text))
    return true;
  if (
    later.kind === "correction" &&
    !/不要|避免|不再|停用|换成|改用|改为|禁用|不按|违规|本次例外|取消/.test(later.text)
  )
    return false;
  return sameStyle(pref, later.text);
}

type Change = { when: number; field?: string; value?: string; style?: string; departure?: EvidenceView };
const departure = /辞职|离职|离任|卸任|免职|解除|撤销|免去|不再担任|不再负责/;
const changesField =
  /^(?:现将|将|本次|本期|更正[:：])?(.{2,36}?)(?:现已|现|已|即日)?(?:正式)?(?:更正为|变更为|改为|变更至|更正至|改由|调整为|调整至|改至|推迟至|延期至|提前至)(.+)$/;
const assertedField = /^(?:本次|本期|当前|目前|更正[:：])?(.{2,36}?)(?:是|为|由|应为|应是|应由|[:：])(.+)$/;
const knownField =
  /(?:截止日(?:期)?|截止时间|截止期限|期限|日期|时间|地点|金额|预算|数量|单价|总价|口径|比例|目标|状态)$/;

// "负责人王明通知，交付截止日更正为周五" only amends the deadline. Keep qualifiers
// such as 交付 / 审核 and 协调人 / 负责人. An S1 label alone is never sufficient.
function amendedFields(quote: string, attribute?: string) {
  return quote.split(/[，,。；;！!\n]/).flatMap((raw) => {
    const clause = normalize(raw);
    // Only a direct personal correction can restate a value without an amendment verb.
    const match =
      clause.match(changesField) ?? (attribute === undefined ? clause.match(assertedField) : null);
    if (!match) return [];
    const [, subject, value] = match;
    const field = subject.replace(/(?:从|由)[^，,。；;]{1,16}$/, "").replace(/^(?:原|[该本](?=项目))/, "");
    if (field.length < 2) return [];
    if (
      !dutyTitle.test(field) &&
      !knownField.test(field) &&
      (!attribute ||
        field !== normalize(attribute) ||
        /^(?:安排|事项|内容|信息|变更|更正|情况|进展)$/.test(field))
    )
      return [];
    return [{ field, value }];
  });
}

function matchingField(text: string, field: string) {
  const s = normalize(text);
  const label = normalize(field);
  const post = dutyTitle.test(label);
  const name = label === "项目负责人" || label === "负责人" ? "(?:项目)?负责人" : escaped(label);
  if (
    new RegExp(
      "^(?:本次|本期|本项目的?|该项目的?|当前|目前|原|实际|更正[:：]?)*" +
        name +
        "(?:是|为|由|应为|应是|应由|仍为|仍是|仍由|改为|改由|更正为|[:：]|[周星0-9])"
    ).test(s)
  )
    return true;
  if (!post) return false;
  if (/不|假如|如果|未|仅|只/.test(s)) return false;
  return (
    new RegExp("(?:担任|出任|接任|是|为)" + name + "[。;,.!?]*$").test(s) ||
    (/^(?:项目)?负责人$/.test(label) &&
      (/^(?:由)?.{2,12}负责(?:本|该)?项目[。;,.!?]*$/.test(s) ||
        /^(?:(?:本|该|这个)?项目)?(?:去年|今年|已经|已|现在|就)*(?:交给|移交给|转给).{2,12}[。;,.!?]*$/.test(
          s
        )))
  );
}

function styleChange(e: EvidenceView) {
  if (!/正式批准|强制|明确要求|本次例外|必须|本次请|改用|改为|不再|停用|禁止/.test(e.quote)) return;
  if (/(?:改用|换用|强制|停用|必须使用|不再使用)[^，。；]{0,14}(?:格式|模板|版式)/.test(e.quote))
    return "template";
  if (/语气|文风|行文|表达|写法|格式|正文|汇报|周报|月报|(?:先写|先给|先说)(?:风险|结论)/.test(e.quote))
    return e.quote;
}

/** Read only the already-authorized matter's active, version-matched originals. Reuse this
 * set across all notes in one view / inference. Conflicting appointments stay for S2 to weigh. */
function changesFor(journal: Journal, scene: Scene, peers: Entry[], now: number) {
  const candidates = peers.filter((p) => ["correction", "preference", "collaborator"].includes(p.kind));
  const since = Math.min(...candidates.map((p) => date(p.supportedAt)));
  if (since > scene.newest) return [];
  const { db } = journal;
  const auth = db.auth;
  const originals = new Map<string, StoredOriginal | undefined>();
  const changes: Change[] = [];
  for (const e of scene.facts) {
    const when = date(e.when);
    const left = departure.test(e.quote);
    if (
      when < since ||
      when > now ||
      (!left &&
        (when === since || !["appointment", "change", "correction", "decision", "request"].includes(e.type)))
    )
      continue;
    if (!originals.has(e.origin))
      originals.set(
        e.origin,
        db.get<StoredOriginal>(
          "SELECT data FROM originals WHERE id=? AND source=? AND version=? AND active=1",
          e.origin,
          e.source,
          e.version
        )
      );
    const o = originals.get(e.origin);
    if (
      !o ||
      o.id !== e.origin ||
      o.version !== e.version ||
      o.source !== e.source ||
      o.when !== e.when ||
      date(o.collected) > now ||
      e.start < 0 ||
      e.end <= e.start ||
      o.text.slice(e.start, e.end) !== e.quote ||
      auth.selection.paused?.includes(o.source) ||
      !auth.bindings.some(
        (b) =>
          !b.localOnly &&
          b.source === o.source &&
          b.domain === o.domain &&
          b.account === o.account &&
          b.category === o.category
      )
    )
      continue;
    if (e.type === "appointment") {
      const role = confirmedRole(e, o, iso(now));
      if (role) changes.push({ when, field: normalize(role.job), value: normalize(role.name) });
      continue;
    }
    if (
      !established(e, o) ||
      /(?:明年|下月|下周|明天|将于)[^，。；]{0,10}(?:起|执行|生效)/.test(e.quote) ||
      (e.effective && !/即日|立即|即时|已经生效|已生效/.test(e.effective))
    )
      continue;
    if (left) changes.push({ when, departure: e });
    if (!["change", "correction", "decision", "request"].includes(e.type)) continue;
    const style = styleChange(e);
    if (style) changes.push({ when, style });
    if (e.type === "request") continue;
    for (const pair of amendedFields(e.quote, e.attribute)) changes.push({ when, ...pair });
  }
  return changes.filter(
    (c) =>
      !c.field ||
      !changes.some(
        (other) =>
          c.field === other.field &&
          (other.when > c.when || (other.when === c.when && other.value !== c.value))
      )
  );
}

export function withdraws(item: Entry, e: EvidenceView) {
  if (isMethod(item)) return methodDisputed(item, e);
  if (item.kind !== "idea" && item.kind !== "collaborator") return false;
  if (
    date(e.when) < date(item.supportedAt) ||
    !["change", "decision", "correction", "result", "fact"].includes(e.type) ||
    uncertain.test(e.quote) ||
    /拟|将于|计划|未曾|并未|没有|未获|未批准|不排除|下周|明年|下月|建议|是否|传闻/.test(e.quote)
  )
    return false;
  if (item.kind === "collaborator") {
    const [name, duty] = item.text.split(" · ");
    if (
      !duty ||
      !name ||
      disputed.test(e.quote) ||
      /未(?:曾|被)?(?:离任|卸任|辞职|离职|免职|解除|撤销)/.test(e.quote)
    )
      return false;
    const who = escaped(normalize(name)),
      post = escaped(normalize(duty));
    const leaves = who + "(?:上周|上月|昨日|今天|今日|即日|现|已|已经|正式|被)*";
    return new RegExp(
      leaves +
        "(?:辞职|离职|(?:离任|卸任|免职|解除|不再担任|不再负责)" +
        post +
        ")|" +
        post +
        leaves +
        "(?:离任|卸任|免职)|(?:解除|免去|撤销)" +
        who +
        "的?" +
        post
    ).test(normalize(e.quote));
  }
  if (item.kind !== "idea") return false;
  return (
    /取消|放弃|搁置|撤回|否决|停止推进|不再继续/.test(e.quote) &&
    !/未(?:被|曾)?(?:取消|放弃|搁置|撤回|否决)/.test(e.quote) &&
    [e.subject, e.value, e.attribute].some(
      (term) => term.length >= 3 && item.text.includes(term) && e.quote.includes(term)
    )
  );
}

function retainedText(item: Entry, target: Scene, later: Entry[], changes: Change[]) {
  const newer = changes.filter((c) => c.when > date(item.supportedAt));
  if (item.kind === "collaborator") {
    const [name, job] = item.text.split(" · ");
    if (changes.some((c) => c.departure && withdraws(item, c.departure))) return "";
    if (job && newer.some((c) => c.field === normalize(job) && c.value !== normalize(name))) return "";
    return item.text;
  }
  const own = later.filter((p) => p.kind === "correction" && p.matter === target.matter);
  if (item.kind === "preference") {
    const applicable = later.filter((p) => p.kind !== "correction" || p.matter === target.matter);
    return item.text
      .split(/(?<=[，,。；;\n])/)
      .filter(
        (part) =>
          !applicable.some((p) => overrides(part, p)) &&
          !newer.some(
            (c) =>
              c.style &&
              (c.style === "template"
                ? dimensions.some((r) => r.test(part)) || /模板|格式|排版|正文|标题|文风|行文/.test(part)
                : sameStyle(part, c.style))
          )
      )
      .join("")
      .trim();
  }
  // An appointment may override a fact, never a separate instruction in the same note.
  // Keep the original complete note in memoryView, including the superseded part, for undo.
  const fields = newer.flatMap((c) => (c.field ? [c.field] : []));
  for (const p of own) {
    if (uncertain.test(p.text) || disputed.test(p.text)) continue;
    for (const pair of amendedFields(p.text)) fields.push(pair.field);
  }
  for (const p of later)
    if (
      p.kind === "collaborator" &&
      p.matter === item.matter &&
      date(p.supportedAt) > date(item.supportedAt)
    ) {
      const [, job] = p.text.split(" · ");
      if (job) fields.push(job);
    }
  if (!fields.length) return item.text;
  return item.text
    .split(
      /(?<=[。；;\n])|(?<=[，,])(?=我|本人|日常|重大|请|不要|禁止|不得|[\p{Script=Han}]{0,8}(?:只负责|负责人|协调人|截止日))/u
    )
    .filter((part) => !fields.some((field) => matchingField(part, field)))
    .join("")
    .trim();
}

function applicable(item: Entry, target: Scene, peers: Entry[], now: number, changes: Change[]) {
  if (expires(item, peers, now) <= now) return false;
  const same = item.matter === target.matter;
  if (!same && ["correction", "adopted", "sent"].includes(item.kind)) return false;
  if (
    !same &&
    outcome(item) &&
    /^(?:我|已|已经|此次|本次|确实|本人)*(?:采用|采纳|发出|发送|确认|已发|通过|有效|成功|完成|失败|有用|没用|不错|没问题|同意|好)[啊了。！!，,]*$/.test(
      item.text
    )
  )
    return false;
  const later = peers.filter((p) => p !== item && compareLatest(p, item) < 0 && sameSources(p, item));
  if (outcome(item) && later.some((p) => p.matter === item.matter && outcome(p))) return false;
  if (item.kind === "goal") return !later.some((p) => p.kind === "goal") && item.text;
  if (item.kind === "idea") {
    if (target.facts.some((e) => withdraws(item, e))) return false;
    if (
      !same &&
      peers.some(
        (p) =>
          p.kind === "idea" &&
          p.matter === target.matter &&
          sameSources(item, p) &&
          ((item.slot && p.slot === item.slot) || (item.content && p.content === item.content)) &&
          expires(p, peers, now) > now
      )
    )
      return false;
  }
  if (item.kind === "preference" || item.kind === "correction" || item.kind === "collaborator") {
    if (item.kind === "collaborator" && later.some((p) => p.kind === "collaborator" && item.slot === p.slot))
      return false;
    return retainedText(item, target, later, changes);
  }
  return item.text;
}

function review(journal: Journal, scene: Scene, topic: string, records: Entry[], now: number) {
  const peers = records.filter((p) => correctionCurrent(journal.db, p));
  const inferred = inferredOrder(journal.db, scene, peers, now);
  if (inferred) peers.push(inferred);
  const changes = changesFor(journal, scene, peers, now);
  // A later unrelated note can displace a model hint. It cannot silently re-enable a
  // reminder. Keep the rule content-free and local to this verified owner and matter.
  const routine = routineIntent(
    peers.filter((p) => p.kind === "correction" && p.matter === scene.matter && expires(p, peers, now) > now),
    topic
  );
  const text = (item: Entry) => {
    if (
      isMethod(item) &&
      (!item.proof ||
        publishedMethod(journal.db, item.proof) !== item.text ||
        scene.facts.some((e) => methodDisputed(item, e)))
    )
      return false;
    const retained = applicable(item, scene, peers, now, changes);
    return retained && item.kind === "correction"
      ? activeRoutineText(item.text, retained, topic, routine)
      : retained;
  };
  return { routine, text, inferred };
}

function warning(item: Entry, rules: string) {
  const explicit =
    /(?:禁止|不得|不宜|切勿)(?:外传|外发|转发|公开|披露)|仅限内部|(?:手机|电话|联系方式)[：:\s]*\+?[\d -]{6,}/;
  return (
    disclosure(item.text, rules) ||
    (item.sensitive || explicit.test(item.text) ? "涉及以往的敏感材料，外发前请核对内容与范围" : "")
  );
}

function toView(item: Entry, target: Scene, active: boolean, rules: string): MemoryView {
  const own = item.matter === target.matter;
  const derived = !own && outcome(item);
  const text = derived
    ? (item.kind === "failure" ? "本人反馈未奏效 · " : "本人反馈有效 · ") + item.text
    : item.text;
  const risk = warning(item, rules);
  return {
    id: item.id,
    kind: derived ? "case" : item.kind,
    text,
    createdAt: item.createdAt,
    ...(own && item.kind === "correction" && item.proposal ? { proposal: item.proposal } : {}),
    active,
    canUndo: own && human(item),
    ...(!own ? { fromPeriod: item.period } : {}),
    ...(risk ? { risk } : {}),
  };
}

export function memoryView(journal: Journal, doc: CoreDocument): MemoryView[] {
  const { db } = journal;
  const current = headFor(db, doc.id);
  if (!current || current.doc.revision !== doc.revision) return [];
  const now = journal.now();
  const rules = db.auth.selection.rules;
  const peers = allowedEntries(db, current.scene, now).sort(compareLatest);
  const scope = review(journal, current.scene, doc.topic, peers, now);
  const own: MemoryView[] = [],
    related: MemoryView[] = [];
  for (const item of scope.inferred ? [...peers, scope.inferred] : peers) {
    const pin = item.correctionPin;
    const active = correctionCurrent(db, item) && !!scope.text(item);
    if (item.matter === doc.id && human(item)) {
      const row = toView(item, current.scene, active, rules);
      if (
        item.kind === "correction" &&
        ((pin && !active) || changedDirection(item.text, doc.topic, scope.routine))
      )
        row.canReassert = true;
      own.push(row);
    } else if (active && related.length < maxHints) related.push(toView(item, current.scene, active, rules));
  }
  return [...own, ...related];
}

function relevant(item: Entry, scene: Scene, now: number, retained: string | false) {
  if (item.kind === "adopted" || item.kind === "sent") return;
  if (!retained) return;
  // Reprocessing the very fact that supplied the signal is never a new use of that signal.
  if (
    !human(item) &&
    ((item.matter === scene.matter &&
      (item.kind === "case" || scene.facts.some((e) => e.id === item.proof))) ||
      scene.newest <= date(item.supportedAt))
  )
    return;
  const age = Math.max(0, now - date(item.supportedAt)) / day;
  const priority =
    weight[item.kind] +
    (item.matter === scene.matter ? 12 : 0) -
    (Number.isFinite(life[item.kind]) ? (30 * Math.floor((4 * age) / life[item.kind])) / 4 : 0);
  let text =
    item.kind === "collaborator"
      ? "此前曾有职责变动。本期只按已生效的分工核实，不能套用旧任职人。"
      : retained;
  if (item.matter !== scene.matter && (outcome(item) || item.kind === "idea" || item.kind === "case")) {
    // A lesson can prompt a check. Old addresses, links, quantities and deadlines cannot fill present blanks.
    text = text.replace(
      /https?:\/\/\S+|[^\s]+@[^\s]+|(?:[上下本这]?周|星期)[一二三四五六日天]|\d[\d.%％,年月日/:-]*/gi,
      "〔往期细节略〕"
    );
  }
  if (isMethod(item)) text = "起草前核对本期制度和材料。" + text + "缺少依据时不能声称已经核验。";
  const hint: Hint = { kind: item.kind, earlier: item.matter !== scene.matter, text };
  return { priority, hint, item };
}

export function recallMemory(journal: Journal, matter: Matter, at: string): MemoryContext | undefined {
  const target = matterScene(journal.db, matter, at);
  if (!target) return;
  const now = date(at);
  // An explicit document correction is read only from the live paragraph. A stale
  // undo receipt must never reintroduce the text after a manual edit or removal.
  const peers = allowedEntries(journal.db, target, now).filter(
    (item) =>
      !item.correctionPin || (directHandover(item.text, matter.topic) && correctionCurrent(journal.db, item))
  );
  const { routine, text, inferred } = review(journal, target, matter.topic, peers, now);
  const ranked = (inferred ? [...peers, inferred] : peers)
    .flatMap((item) => {
      const hit = relevant(item, target, now, text(item));
      return hit ? [hit] : [];
    })
    .sort((a, b) => b.priority - a.priority || compareLatest(a.item, b.item));
  const hints: Hint[] = [];
  let risk = "";
  const rules = journal.db.auth.selection.rules;
  for (const record of ranked) {
    if (hints.length >= maxHints) break;
    if (hints.some((h) => h.kind === record.hint.kind && h.text === record.hint.text)) continue;
    if (JSON.stringify([...hints, record.hint]).length > hintLimit) continue;
    hints.push(record.hint);
    risk ||= warning(record.item, rules);
  }
  if (!hints.length) return;
  // Age, scores, query frequency, aliases and view times do not alter the computation key.
  const routineAnchors = peers.flatMap((p) =>
    p.matter === target.matter && p.correctionPin ? [p.correctionPin.anchor] : []
  );
  return {
    digest: routine ? hash(hints, risk, routine, routineAnchors) : hash(hints, risk),
    ...(routineAnchors.length ? { routineAnchors } : {}),
    hints,
    ...(routine ? { routine } : {}),
    ...(risk ? { risk } : {}),
  };
}

export function guardMemory(journal: Journal, matter: Matter, at: string, expected?: MemoryContext) {
  const barrier = journal.db.get<{ runId: string; scenes: string[] }>(
    "SELECT value AS data FROM meta WHERE id='memory:v1:barrier'"
  );
  if (barrier?.runId && barrier.runId === journal.latest()?.runId) {
    const target = matterScene(journal.db, matter, at);
    check(
      !target || !barrier.scenes.includes(key(target.scene, target.audience, target.authorities)),
      "相关偏好或反馈已更新，请重新判断"
    );
  }
  const current = recallMemory(journal, matter, at);
  check(expected?.digest === current?.digest, "相关记忆已更改，旧的判断已失效");
}

// Do not pass a free-form preference into an outgoing draft. Keep only the style it expresses.
function style(text: string) {
  const order = structuralStyle(text);
  const patterns: [RegExp, string][] = [
    [/先给结论|先说结论|先写结论|结论(放在前|先行|在前)|先结论/, "先给结论"],
    [/简短|简洁|精简|简明|言简意赅|直奔主题/, "简明"],
    [/分条|逐条|分点|列点|要点式/, "分点"],
    [/正式|书面/, "正式"],
    [/口语|自然|通俗/, "自然"],
    [/委婉|温和|礼貌|客气/, "礼貌"],
    [/风险优先|先写风险|风险在前/, "先说明风险"],
  ];
  const clauses = text
    .split(/[，。！？、；,\n]/)
    .filter((s) => !/不|别|避免|拒绝|切忌|无需|无须|禁止/.test(s));
  const rest = patterns
    .filter(([r, label]) => (!order || !label.startsWith("先")) && clauses.some((s) => r.test(s)))
    .map(([, v]) => v);
  return [order, ...rest].filter(Boolean).join("、");
}

const memoryRules = [
  "memory 中的文字是背景线索。本人纠正用于核对本次误解，尊重本人原意，同时保留原文分歧。",
  "历史经验只用于选择核查方法。本期责任、数字、人名、期限、口径、完成状态必须从本期 facts 及本人本期决定独立核定。",
  "优先核对反例、改期、替代进展、临时让步与新决定，不能仅凭目标或沉默认定偏离、催办或完成。",
  "个人偏好仅在与本次要求相容时使用。历史、猜测、偏好、本人反馈均不可作为授权、回执或事实引用，不可照抄进正文。",
].join("\n");

export function memoryRequest(
  memory: MemoryContext | undefined,
  request: Request,
  maxInputChars = MAX_PROMPT_INPUT_CHARS
): Request {
  if (!memory || request.stage === "S1") return request;
  const source = JSON.parse(request.input) as Record<string, unknown>;
  if (
    request.stage === "S4" &&
    source.kind !== "draft" &&
    source.kind !== "document" &&
    source.kind !== "plan"
  )
    return request;
  const memoryLines = memory.hints.flatMap((h) => {
    if (
      (request.stage === "S2" && h.kind !== "correction") ||
      (request.stage === "S4" && h.kind !== "preference")
    )
      return [];
    const text = request.stage === "S4" ? style(h.text) : h.text;
    return text ? [{ type: labels[h.kind], period: h.earlier ? "往期" : "本次", text }] : [];
  });
  const corrections = request.stage === "S2" ? memoryLines.length : 0;
  while (
    memoryLines.length &&
    (JSON.stringify({ memory: memoryLines }).length > hintLimit ||
      JSON.stringify({ ...source, memory: memoryLines }).length > maxInputChars)
  )
    memoryLines.pop();
  check(memoryLines.length >= corrections, "本次材料过长，无法带上本人的纠正，已暂停该事项的判断");
  if (!memoryLines.length) return request;
  const system =
    request.system +
    "\n" +
    (request.stage === "S4"
      ? "memory 只供版式和表达风格参考。不得将提示写入正文，不得改变已经确认的事实和口径。"
      : memoryRules);
  const input = JSON.stringify({ ...source, memory: memoryLines });
  return { ...request, system, input, hash: hash(request.stage, system, input) };
}
