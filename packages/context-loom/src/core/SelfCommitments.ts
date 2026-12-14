import { GLOBAL_LOOM_ID } from "../../../shared/src/LoomTypes.js";
import type { CoreSelection, EvidenceView } from "../../../shared/src/LoomCoreTypes.js";
import {
  type Authorization,
  type Block,
  captureFingerprint,
  date,
  hash,
  key,
  type StoredOriginal,
} from "./Contracts.js";
import type { Claim, Matter, Observation } from "./Evidence.js";

const label = "本人承诺";
const digest = /^[a-f0-9]{64}$/;

export function ownerSourceSelected(me: CoreSelection, o: StoredOriginal) {
  if (me.paused?.includes(o.source)) return false;
  if (o.category === "capture") return me.captures;
  if (o.category === "chat")
    return (
      !!me.chatIds?.includes(o.account) &&
      o.domain === (me.personalChatIds?.includes(o.account) ? "personal" : "work")
    );
  return o.category === "sent" && me.mailIds.length > 0 && !me.paused?.includes("mail:" + o.source.slice(5));
}

/** The host, never S1, identifies the author. A matching display name, a document
 * copied from a chat, or a message merely addressed to the user is insufficient. */
export function authoredByOwner(auth: Authorization, o: StoredOriginal): boolean {
  const { selection: me, bindings } = auth;
  if (!ownerSourceSelected(me, o)) return false;
  const b = bindings.find((v) => v.source === o.source);
  if (
    !b ||
    b.localOnly ||
    b.domain !== o.domain ||
    b.account !== o.account ||
    b.category !== o.category ||
    !digest.test(b.fingerprint) ||
    !digest.test(o.version) ||
    o.id !== key(b.source, b.fingerprint, o.object, o.version) ||
    o.calendar
  )
    return false;
  if (o.category === "capture") {
    const day = o.locator.slice(0, 10);
    return (
      !o.mail &&
      o.source === "capture:" + o.domain &&
      b.account === GLOBAL_LOOM_ID &&
      b.fingerprint === captureFingerprint(GLOBAL_LOOM_ID, o.domain, me.captureAttachments) &&
      o.actor === "本人记录" &&
      o.origin === key(o.source, o.object) &&
      o.version === hash(o.text, o.when) &&
      /^\d{4}-\d\d-\d\d$/.test(day) &&
      o.locator === day + "#" + o.object &&
      o.title === day + " 速记"
    );
  }
  if (o.category === "chat") {
    // A copied session may legitimately retain the original message ID.
    return (
      !o.mail &&
      o.source === "chat:" + key(b.fingerprint) &&
      o.actor === "本人输入，未经事实核验" &&
      o.title === "本人对话记录" &&
      o.locator === "本人对话 · " + o.when &&
      /^[a-f0-9]{32}$/.test(o.origin) &&
      o.version === hash(o.when, o.text)
    );
  }
  const mail = o.mail;
  if (
    o.category !== "sent" ||
    !mail?.sentBySelf ||
    mail.direct ||
    !mail.recipient ||
    o.actor !== o.account ||
    !/^[^@\s]+@[^@\s]+$/.test(o.actor) ||
    !/^<[^<>\s@]+@[^<>\s@]+>$/.test(mail.message) ||
    o.origin !== key(o.account, mail.message) ||
    o.source !== "sent:" + key(b.fingerprint) ||
    !o.locator.endsWith(" · " + mail.message) ||
    !/^mime-v\d+$/.test(o.stamp ?? "")
  )
    return false;
  return bindings.some(
    (v) =>
      v.category === "mail" &&
      !v.localOnly &&
      v.source === "mail:" + key(b.fingerprint) &&
      v.account === b.account &&
      v.fingerprint === b.fingerprint &&
      v.domain === b.domain
  );
}

const quoted =
  /(?:^|(?<=[。！？；;!?]))[ \t]*(?:[>＞]|[-_]{2,}[ \t]*(?:原始邮件|转发|original message|forwarded message)|(?:发件人|from|on .+wrote|.{0,80}写道)\s*[:：]|--[ \t]*$)/im;
const frame =
  /转述|转发|引用|原话|聊天记录|原始邮件|以下是|原文|示例|举例|例句|样例|模板|假设|模拟|假如|比如|代写|代拟|翻译|润色|改写|拟写|(?:帮我|替我|代我|请你?|给我)(?:写|回复|起草|生成|拟|编辑|扮演)|写一(?:封|段)|草稿|拟稿|草案|角色扮演|提醒我|请记录|这(?:句|段)话|(?:说|回复|答复|承诺|表示|提到)(?:道|过)?[：:]|(?:fw|fwd)\s*[:：]|\bdraft\b/i;
const fence = /['"“”‘’「」『』\u0060]/;
const conditional =
  /如果|如若|倘若|若是|只要|前提(?:是|为|下|条件|[，,：:]|$)|有条件|等到|看情况|取决于|才会|除非|可能|或许|暂定|争取|试着|尽量|考虑|设想|打算|计划中|尚未|还没|能否|是否|不一定|(?:需要|还要|要|先|需)等|以.+为准|待.+批准|一旦|获批后/;
const withdrawn =
  /撤回|撤销|取消|改由|转交|作废|暂停|暂缓|不用|无需|不再|已(?:经)?(?:办结|完成|提交|发出|处理|交付)/;
const stop = /[。！？；;!?\r\n]/;
const compact = (s: string) =>
  s
    .normalize("NFKC")
    .replace(/\s+/g, "")
    .replace(/[。.!;]+$/, "");

// Compute the authored portion once per original, including material outside the
// model's chunk. A clipped quote must not hide the sender, condition or instruction.
const bodies = new WeakMap<StoredOriginal, string>();
function bodyOf(o: StoredOriginal) {
  const cached = bodies.get(o);
  if (cached !== undefined) return cached;
  const cut = o.text.search(quoted);
  const body = cut < 0 ? o.text : o.text.slice(0, cut);
  const eligible = frame.test(o.title) || frame.test(body) || fence.test(body) ? "" : body;
  bodies.set(o, eligible);
  return eligible;
}

type Span = Pick<Claim, "quote" | "value" | "start" | "end">;
function sentence(o: StoredOriginal, c: Span) {
  const text = bodyOf(o);
  if (
    !c.value ||
    c.start < 0 ||
    c.end > text.length ||
    text.slice(c.start, c.end) !== c.quote ||
    c.quote.indexOf(c.value) < 0 ||
    c.quote.indexOf(c.value) !== c.quote.lastIndexOf(c.value)
  )
    return;
  const anchor = c.start + c.quote.indexOf(c.value);
  let start = anchor,
    end = anchor;
  while (start > 0 && !stop.test(text[start - 1]) && anchor - start < 800) start--;
  while (end < text.length && !stop.test(text[end]) && end - start < 800) end++;
  if (end - start >= 800 || /[?？]/.test(text[end] ?? "")) return;
  if (end < text.length && !/[\r\n]/.test(text[end])) end++;
  let quote = text.slice(start, end);
  // If a leading clause before a comma is NOT a short acknowledgement (e.g. a document header
  // like "2026年12月 运营组 营收复核，我会..."), trim start to right after that comma while still
  // keeping commas inside the commitment body itself.
  const commaTrim = quote.match(
    /^([^，,]+)[，,]\s*((?:我|本人)(?:答应|承诺|保证|将会|会|将|来|负责)|I(?:'ll|\s+will|\s+promise\s+to|\s+commit\s+to))/i
  );
  if (commaTrim && !/^(?:收到|好的?|明白|了解|OK|okay|got it|noted|sure)$/i.test(commaTrim[1].trim())) {
    const shift = quote.indexOf(commaTrim[2]);
    if (shift > 0 && start + shift <= anchor) {
      start += shift;
      quote = text.slice(start, end);
    }
  }
  if (!quote.includes(c.value) || !c.quote.includes(quote.trim().replace(/[。！；;!]$/, ""))) return;
  const before = text.slice(Math.max(0, start - 240), start).trimEnd();
  if (
    /[:：]$/.test(before) ||
    conditional.test(
      before
        .split(/[。！？;；!?\r\n]/)
        .filter(Boolean)
        .at(-1) ?? ""
    )
  )
    return;
  return { quote, start, end };
}

const promiseZh =
  /^(?:(?:收到|好的?|明白|了解|OK)[，,\s]*)?(我|本人)(?:(?:答应|承诺|保证)(?:会|将)?|将会|会|将|来|负责)\s*(.+)$/i;
const promiseEn =
  /^(?:(?:ok|okay|got it|noted|sure)[,\s]+)?(I)(?:'ll|\s+will|\s+promise\s+to|\s+commit\s+to)\s+(.+)$/i;
const time =
  /^(?:(?:最迟|最晚|务必|按时|尽快|马上|立即|在|于)\s*){0,2}(?:(?:(?:本|下|这)?(?:周|星期)[一二三四五六日天]|今天|明天|后天|今日|明日|月底|本周|下周|(?:\d{4}年)?\d{1,2}月\d{1,2}[日号]|\d{4}-\d\d-\d\d)\s*)?(?:早上|上午|中午|下午|傍晚|晚上|下班)?(?:\d{1,2}(?:点(?:半|\d{1,2}分)?|[:：]\d{2}))?(?:之?前|内)?\s*/;
const workZh =
  /^(提交|上传|发送给|发送|发给|汇报|补交|补齐|整理|汇总|编制|起草|撰写|编写|制作|设计|核对|复核|核实|确认|更新|跟进|处理|完成|安排|发出|寄出|回复|答复|提供|出具|修改|调整|梳理|推进|交付|同步|联系|沟通|对接|审查|审核|验收|评估|调研|制定|拟定|修复|解决|排查|部署|上线|发布|测试|归档|登记|报送|填报|交给|转交|送交|[\p{Script=Han}]{2})(.{2,160})$/u;
const workEn = /^([a-zA-Z]{2,20})\s+(.{2,160})$/;
function action(quote: string) {
  const line = quote.trim().replace(/[。！；;!.]$/, "");
  const zh = promiseZh.exec(line);
  const en = zh ? null : promiseEn.exec(line);
  const match = zh ?? en;
  if (!match) return;
  const [, subject, value] = match;
  if (
    value.length > 260 ||
    conditional.test(value) ||
    withdrawn.test(value) ||
    /[:：](?!\d)|[。；;！!？?\r\n]|不|没|尚|暂|待定|再说|已经|过了|吗|呢|吧|的话|可以|建议|希望|提醒|请|但|否则|届时再|收到|知道了|确认了|他会|我们|由.+负责/.test(
      value
    )
  )
    return;
  const stripped = value.replace(time, "").replace(/^[，,\s]+/, "");
  const found = zh ? workZh.exec(stripped) : workEn.exec(stripped);
  if (!found) return;
  const [, verb, object] = found;
  const cleanObj = object.trim();
  if (
    !/[\p{L}\d].*[\p{L}\d]/u.test(cleanObj) ||
    /^(一下|一下子|一些|了|好的|一下吧|这件事|此事|这个|对方|本人|收到|it|that|this)$/i.test(cleanObj)
  )
    return;
  return { subject, value, verb, object: cleanObj };
}

function commitmentAt(o: StoredOriginal, c: Span) {
  const line = sentence(o, c);
  const task = line && action(line.quote);
  if (!line || !task) return;
  const after = bodyOf(o)
    .slice(line.end, line.end + 240)
    .trimStart()
    .split(/[。！？;；!?\r\n]/)[0];
  if (conditional.test(after) || withdrawn.test(after) || /^(?:但|不过|前提|只是|这是|以上|仅供)/.test(after))
    return;
  return { line, task };
}

/** Keep the normal S1 prompt and cache key for ordinary correspondence. This is
 * a reading hint only. Authorship is verified separately after S1 returns. */
export function commitmentHint({ evidence: o, content, offset }: Block) {
  if (
    o.category !== "capture" &&
    o.category !== "chat" &&
    !(o.category === "sent" && o.mail?.sentBySelf && o.actor === o.account)
  )
    return false;
  if (
    !/(?:(?:我|本人)(?:会|将|来|负责|承诺|答应|保证)|(?:^|\b)I(?:'ll|\s+will|\s+promise\s+to|\s+commit\s+to)\b)/i.test(
      content
    )
  )
    return false;
  for (const part of content.matchAll(/[^。！？；;!?\r\n]+/g)) {
    const quote = part[0],
      start = offset + part.index;
    if (
      quote.length <= 800 &&
      (promiseZh.test(quote.trim()) || promiseEn.test(quote.trim())) &&
      commitmentAt(o, { quote, value: quote, start, end: start + quote.length })
    )
      return true;
  }
  return false;
}

/** Preserve S1's edition unchanged. Only an existing, anchored claim, belonging
 * to this exact sentence, can acquire the reserved meaning on the memory path. */
export function normalizeCommitment(o: StoredOriginal, raw: Claim, ownerAuthored: boolean): Claim {
  const c = raw.attribute === label ? { ...raw, attribute: "承诺表述" } : raw;
  if (!ownerAuthored || !["request", "fact"].includes(c.kind) || !/^(我|本人|I)?$/i.test(c.subject)) return c;
  const match = commitmentAt(o, c);
  if (!match || (c.subject && c.subject !== match.task.subject)) return c;
  const { line, task } = match;
  const anchored =
    c.value.includes(task.verb + task.object) ||
    (task.value.includes(c.value) && c.value.includes(task.verb)) ||
    (c.subject === task.subject && c.value === task.object && /\p{L}{2}/u.test(c.value));
  if (!anchored) return c;
  return {
    ...c,
    ...line,
    kind: "request",
    subject: task.subject,
    value: task.value,
    attribute: label,
    effective: line.quote.includes(c.effective) ? c.effective : "",
  };
}

/** For presentation only. A stored paragraph never establishes authorship. */
export function isCommitmentEvidence(e: EvidenceView) {
  if (
    e.type !== "request" ||
    e.attribute !== label ||
    (!(e.origin.startsWith("hand:") && e.actor === "本人编辑") && !/^(sent|chat|capture):/.test(e.source))
  )
    return false;
  const task = action(e.quote);
  return !!task && task.subject === e.subject && task.value === e.value;
}

export function isSelfCommitment(f: Observation) {
  if (f.original.id.startsWith("hand:") && !issued.has(f)) return false;
  const { claim: c, original: o, view: e } = f;
  return (
    f.ownerAuthored === true &&
    isCommitmentEvidence(e) &&
    e.origin === o.id &&
    e.source === o.source &&
    e.version === o.version &&
    e.actor === o.actor &&
    e.type === c.kind &&
    e.attribute === c.attribute &&
    e.subject === c.subject &&
    e.value === c.value &&
    e.quote === c.quote &&
    e.start === c.start &&
    e.end === c.end &&
    bodyOf(o).slice(c.start, c.end) === c.quote
  );
}

// Resolving a commitment requires a later owner statement about the same action
// and object. A receipt, similar noun or someone else's report cannot close it.
export function inactiveSelfCommitment(m: Matter, ask: Observation) {
  if (!isSelfCommitment(ask)) return false;
  const { verb, object } = action(ask.claim.quote)!;
  const target = compact(object),
    task = verb + target;
  return m.facts.some((f) => {
    if (
      !f.ownerAuthored ||
      f.original.domain !== ask.original.domain ||
      !["result", "fact", "change", "correction"].includes(f.claim.kind)
    )
      return false;
    const line = sentence(f.original, f.claim);
    if (
      !line ||
      (f.original.id === ask.original.id
        ? line.start < ask.claim.end
        : date(f.original.when) <= date(ask.original.when))
    )
      return false;
    const text = compact(line.quote)
      .replace(/^(?:我|本人)/, "")
      .replace(/^已经/, "已");
    if (conditional.test(text)) return false;
    if (
      [
        "已" + task,
        "已" + verb + "了" + target,
        task + "完毕",
        task + "已完成",
        target + "已" + verb,
        target + "已经" + verb,
        target + verb + "完毕",
        "不再" + task,
        "取消" + task,
        "取消了" + task,
        "已取消" + task,
        task + "已取消",
        "已撤回" + task + "的承诺",
        "撤回" + task + "的承诺",
        "撤回了" + task + "的承诺",
        "已撤回了" + task + "的承诺",
        "已完成" + task,
        "已办结" + task,
        "已搞定" + task,
        target + "已完成",
        target + "已办结",
        target + "已搞定",
        target + "已取消",
        target + "不再需要",
      ].includes(text)
    )
      return true;
    // Allow natural English completion/cancellation strictly matching the exact target object
    const lowerText = text.toLowerCase();
    const lowerTarget = target.toLowerCase();
    if (
      /^[a-z0-9 ]+$/.test(lowerTarget) &&
      lowerTarget.length >= 3 &&
      (lowerText === `done ${lowerTarget}` ||
        lowerText === `completed ${lowerTarget}` ||
        lowerText === `${lowerTarget} done` ||
        lowerText === `${lowerTarget} completed` ||
        lowerText === `cancelled ${lowerTarget}` ||
        lowerText === `canceled ${lowerTarget}`)
    ) {
      return true;
    }
    return false;
  });
}

const issued = new WeakSet<Observation>();
const sentenceHistory =
  /历史|曾经|回顾|回忆|当时|那时|去年|上周|此前|过去|当年|复盘|举例|范文|转述|原先|已作废|已办结/;
const paragraphRetroHeader = /^(?:历史回顾|复盘|回顾|历史记录|往期回顾|示例|样例|范文|演练|原话|引述|转述)$/;

/** Issue local observations only from the checked, current edition. */
export function localPromises(o: StoredOriginal, m: Pick<Matter, "topic" | "period" | "group">) {
  if (!o.id.startsWith("hand:") || o.actor !== "本人编辑" || o.mail || o.calendar) return [];
  const sentences = [...o.text.matchAll(/[^。！？；;!?\r\n]+/g)];
  if (sentences.length > 0 && paragraphRetroHeader.test(sentences[0][0].trim())) return [];
  const facts: Observation[] = [];
  for (const part of sentences) {
    const quote = part[0],
      start = part.index;
    if (sentenceHistory.test(quote)) continue;
    const match = commitmentAt(o, { quote, start, end: start + quote.length, value: quote });
    if (!match) continue;
    const { line, task } = match;
    const claim: Claim = {
      topic: m.topic,
      group: m.group,
      period: m.period,
      ...line,
      kind: "request",
      subject: task.subject,
      value: task.value,
      attribute: label,
      effective: "",
    };
    const { source, locator, version, when, actor, title } = o;
    const view: EvidenceView = {
      source,
      locator,
      version,
      when,
      actor,
      title,
      origin: o.id,
      positions: [locator],
      id: key(o.id, line.start, line.end),
      ...line,
      type: claim.kind,
      subject: task.subject,
      attribute: label,
      value: task.value,
      effective: "",
    };
    const f: Observation = { original: o, claim, view, alternatives: [], ownerAuthored: true };
    issued.add(f);
    facts.push(f);
  }
  return facts;
}
