import { date, key, type StoredOriginal, type StoredRevision } from "./Contracts.js";
import { canonicalTopicStem, matchesOwnerIdentity, type Matter, type Observation } from "./Evidence.js";
import type { Analysis, Context } from "./Reasoning.js";

type Ruling = NonNullable<StoredRevision["decision"]>;

type Excerpt = { text: string; start: number; ambiguous?: boolean };
function terms(text: string) {
  const result = new Set<string>();
  for (const word of text.match(/[a-z][a-z0-9]{1,}|[\u3400-\u9fff]{2,}/g) ?? []) {
    if (/^[a-z]/.test(word)) result.add(word);
    else for (let i = 0; i + 1 < word.length; i++) result.add(word.slice(i, i + 2));
  }
  return result;
}

// A model may have to quote several sentences to keep the addressee. Use the sentence
// containing the verbatim value. Deadline and quantity for that request retain the same key.
function part(f: Observation): Excerpt {
  const { value, quote, start } = f.claim;
  const breaks = /[；。！？;!?\n]|[，,](?=\s*(?:另请|还请|也请|再请|请另外|同时请|另外请|并请))/g;
  const candidates: Excerpt[] = [];
  let begin = 0;
  function consider(end: number) {
    const text = quote.slice(begin, end);
    if (text.includes(value)) candidates.push({ text, start: start + begin });
    begin = end;
  }
  for (const m of quote.matchAll(breaks)) consider(m.index! + 1);
  consider(quote.length);
  if (candidates.length === 1) return candidates[0];
  if (!candidates.length) return { text: quote, start, ambiguous: true };

  // Repeated amounts or deadlines are not unique anchors. Only use the attribute to locate
  // words actually present in one of the source clauses. Never guess based on clause order.
  const anchors = [...keywords(f, f.claim.attribute)];
  const matching = candidates.filter((candidate, index) =>
    anchors.some(
      (word) =>
        tidy(candidate.text).includes(word) &&
        !candidates.some((other, j) => j !== index && tidy(other.text).includes(word))
    )
  );
  return matching.length === 1 ? matching[0] : { text: quote, start, ambiguous: true };
}

export function requested(f: Observation) {
  return part(f).text;
}

// Only an unambiguous, verbatim request for routine execution qualifies. A title, a
// model-provided attribute or an action type is not evidence that something is routine.
const consequential =
  /重大|重要|关键|紧急|异常|应急|事故|风险|合规|决策|决定|拍板|裁定|审批|批准|核准|签批|签发|签署|签订|付款|授权|同意|选择|取舍|是否|能否|[？?]/;
const qualified = /假如|如果|除|以外|之外|例外|非|不|无需|超常规|临时|并|而且|同时|以及|另外|还要|[、和与及]/;
const routineWork = /日常|例行|常规/;
const execution =
  /整理|记录|登记|维护|更新|归档|提交|汇总|填写|填报|报送|上报|上传|发送|回复|分发|跟进|处理|执行|落实|办理|收集|统计|同步/;
const boundary = (text: string, index: number) =>
  index === 0 ||
  index === text.length ||
  /[；。！？;!?\n]/.test(text[index - 1]) ||
  /^[，,]\s*(?:另请|还请|也请|再请|请另外|同时请|另外请|并请)/.test(text.slice(index - 1, index + 12));

// An open, explicitly assigned choice is not itself a request. Keep it visible
// only when the original sentence and the current analysis agree on owner and issue.
export function pendingChoice(ctx: Context, analysis: Analysis) {
  const { name } = ctx.me;
  if (
    !name ||
    ctx.decisions.length ||
    !analysis.unknowns.length ||
    ctx.matter.facts.some((f) => ["decision", "result", "correction", "change"].includes(f.claim.kind))
  )
    return;
  const person = tidy(name);
  const choices = new Map<string, string>();
  for (const f of ctx.matter.facts) {
    const { claim: c, original: o } = f;
    if (
      c.kind !== "open" ||
      !matchesOwnerIdentity(c.subject, name) ||
      !analysis.support.includes(f.view.id) ||
      o.category === "sent" ||
      o.category === "chat" ||
      (o.category === "mail" && !o.mail?.direct) ||
      o.calendar?.cancelled ||
      o.calendar?.tentative ||
      c.quote !== o.text.slice(c.start, c.end)
    )
      continue;
    const { text, start, ambiguous } = part(f);
    const end = start + text.length;
    if (
      ambiguous ||
      !boundary(o.text, start) ||
      (!boundary(o.text, end) && !/[；。！;!\n]/.test(o.text[end]))
    )
      continue;
    const line = tidy(text).replace(/[。;!]$/, "");
    if (/如果|假设|假如|可能|建议|据说|传闻|拟由|暂不|撤回|取消|不再|[?？]/.test(line)) continue;
    const assignment = line.split(/[,:]/).at(-1)!;
    const subjectLabel = tidy(c.subject.replace(/^[@＠]+/, ""));
    const candidateNames = [...new Set([person, subjectLabel].filter(Boolean))];
    if (
      !candidateNames.some(
        (lbl) =>
          assignment.startsWith("由" + lbl) &&
          /^(?:最终)?(?:决定|拍板|判定|裁定|定夺)$/.test(assignment.slice(lbl.length + 1))
      )
    )
      continue;
    // Only lift an already verified open question. The issue and its unresolved
    // status must be verbatim, and neither a longer name nor a new request may follow.
    for (const note of analysis.unknowns) {
      for (const lbl of candidateNames) {
        const parts = tidy(note)
          .replace(/。$/, "")
          .split(",待" + lbl);
        if (parts.length !== 2 || !/^(?:明确|确认|决定|拍板|判定|裁定|定夺)$/.test(parts[1])) continue;
        if (
          c.attribute.length >= 2 &&
          parts[0].includes(tidy(c.attribute)) &&
          /尚未|未定|待定|待决|待确认/.test(parts[0]) &&
          line.endsWith(parts[0] + "," + assignment)
        )
          choices.set(note, f.view.id);
      }
    }
  }
  if (choices.size !== 1) return;
  const [note, ref] = [...choices][0];
  return { note, ref };
}

export function routineRequest(f: Observation) {
  const { original: o, claim: c } = f;
  if (
    c.kind !== "request" ||
    c.quote !== o.text.slice(c.start, c.end) ||
    !c.value ||
    c.quote.indexOf(c.value) !== c.quote.lastIndexOf(c.value)
  )
    return false;
  const segment = part(f);
  if (segment.ambiguous) return false;
  const { text, start } = segment;
  const end = start + text.length;
  // A clipped quote must not omit a condition, another actor or an important decision
  // attached to this very sentence. Separate "另请…" requests retain independent spans.
  if (!boundary(o.text, start) || (!boundary(o.text, end) && !/[；。！;!\n]/.test(o.text[end]))) return false;
  const body = text.trim();
  const addressed =
    c.subject && body.startsWith(c.subject) ? body.slice(c.subject.length).replace(/^[,，:：\s]+/, "") : body;
  const task = addressed.replace(/^(?:另|还|再|同时|另外|并)?请(?:你|您)?/, "");
  if (consequential.test(task) || qualified.test(task)) return false;
  return routineWork.test(task) && execution.test(task);
}

// Replaying the literal routine action under a sibling's request number must not
// displace a genuine decision in the one-action-per-request priority pass.
export function repeatsRoutine(title: string, ask: Observation, background: Observation[]) {
  const task = tidy(title)
    .replace(/^(?:请)?(?:本人)?(?:立即|及时|尽快)?/, "")
    .replace(/[。!]+$/, "");
  return (
    task.length >= 4 &&
    routineWork.test(task) &&
    execution.test(task) &&
    !tidy(requested(ask)).includes(task) &&
    background.some((f) => tidy(requested(f)).includes(task))
  );
}

export function obligation(f: Observation) {
  const { original: o, claim: c } = f;
  const segment = part(f);
  return key(
    o.domain,
    o.account,
    o.origin,
    o.version,
    segment.start,
    segment.start + segment.text.length,
    c.subject,
    ...(segment.ambiguous ? [f.view.id] : [])
  );
}

export function decisionsFor(ctx: Context, ask: Observation): string[] {
  return ctx.rulings.filter((r) => r.request === obligation(ask)).map((r) => r.text);
}

export function activeRulings(m: Matter, history: StoredRevision[], owner: string) {
  const evidence = new Set(m.facts.map((f) => f.view.id));
  const byRequest = new Map<string, Ruling>();
  for (const v of history) {
    const r = v.decision;
    if (!r || !owner || r.owner !== owner || !r.basis.length || !r.basis.every((ref) => evidence.has(ref)))
      continue;
    if (
      !m.facts.some(
        (f) => f.claim.kind === "request" && obligation(f) === r.request && r.basis.includes(f.view.id)
      )
    )
      continue;
    byRequest.set(r.request, r);
  }
  return [...byRequest.values()];
}

const responseMarker =
  /^(?:>+|\s*[-_]{2,}\s*(?:原始邮件|转发|original message|forwarded message)|(?:发件人|From|On .+wrote|.*写道)\s*[:：]|--\s*$)/im;
const received = /^(?:收到|好的?|知道了|明白|已阅|谢谢|了解|OK|noted|thanks)[。！!.，,\s]*$/i;
const unresolved =
  /尚未|未定|待定|稍后|再确认|不确定|待核|还没|以后再|(?:我|本人)(?:会|将|承诺|来|负责)|将会|拟定|可能|[?？]/;
const tidy = (s: string) => s.normalize("NFKC").toLowerCase().replace(/\s+/g, "");
const quantity =
  /(\d+(?:\.\d+)?)\s*(万元|亿元|元|人|名|位|个|组|份|台|件|笔|%|套|项|吨|单|次|期|家|天|小时)/g;
export const parsedAmounts = (s: string) =>
  [...tidy(s).matchAll(quantity)].map((m) => ({ amount: m[1], unit: m[2].replace(/^[位名]$/, "人") }));
export const withoutAmounts = (s: string) => tidy(s).replace(quantity, " ");
const generic =
  /(?:另|也|还|再|同时|另外|并)?请[你您]?|本人|我们|你们|回复|答复|确认|本次|本期|本批|是否|已经|收到|谢谢|关于|安排|反馈|同意|批准|决定|核准|人数|数量|能否|需要|可以|应该|(?:上|下|本)?(?:周|星期)[一二三四五六日天]前?/g;

function withoutScope(ask: Observation, s: string) {
  for (const label of [ask.claim.topic, ask.claim.period, ask.claim.group, ask.claim.subject]) {
    if (label) s = s.split(label).join("");
  }
  return tidy(s);
}

function subjectText(ask: Observation, text: string) {
  return withoutScope(ask, text).replace(quantity, " ").replace(generic, " ");
}
const keywords = (ask: Observation, text: string) => terms(subjectText(ask, text));
const segmenter = new Intl.Segmenter("zh", { granularity: "word" });

const EPISTOLARY_NOISE = ["邮件", "回信", "回邮", "回函", "来信", "无误", "收到后", "签收后"];

function stripEpistolaryNoise(s: string): string {
  let out = s;
  for (const w of EPISTOLARY_NOISE) {
    out = out.split(w).join(" ");
  }
  return out;
}

function sharesExplicitTopic(ask: Observation, other: Observation): boolean {
  const stemA = canonicalTopicStem(tidy(ask.claim.topic));
  const stemB = canonicalTopicStem(tidy(other.claim.topic));
  if (stemA.length < 4 || stemA !== stemB) return false;
  return tidy(requested(ask)).includes(stemA) && tidy(other.claim.quote).includes(stemA);
}

function sameSubject(ask: Observation, text: string, other?: Observation) {
  // A common noun or verb does not identify the object of an approval. Keep qualifiers
  // present in the question even when no second request was extracted from the original.
  const target = stripEpistolaryNoise(subjectText(ask, requested(ask)));
  const result = stripEpistolaryNoise(subjectText(ask, text));
  const words = [...segmenter.segment(target)].filter((w) => w.isWordLike && w.segment.length > 1);
  if (words.length) return words.every((w) => result.includes(w.segment));
  const t = [...terms(target)];
  if (t.length) return t.some((word) => result.includes(word));
  return other ? sharesExplicitTopic(ask, other) : false;
}

/** Generic shared wording ("采购", "地址", etc.) cannot decide which of two related requests
 * was answered. Require a distinguishing term, or an exact quantity unique to the request
 * when the clauses otherwise have identical wording. */
function identifiesRequest(m: Matter, ask: Observation, text: string) {
  const target = keywords(ask, requested(ask));
  const response = keywords(ask, text);
  const amounts = parsedAmounts(requested(ask));
  const reply = parsedAmounts(text);
  const id = obligation(ask);
  for (const peer of m.facts) {
    if (
      peer.claim.kind !== "request" ||
      peer.original.id !== ask.original.id ||
      peer.claim.subject !== ask.claim.subject ||
      !replyRequest(peer) ||
      obligation(peer) === id
    )
      continue;
    const terms = keywords(peer, requested(peer));
    const labels = [...target].filter((t) => !terms.has(t));
    if (labels.some((t) => response.has(t))) continue;
    const other = parsedAmounts(requested(peer));
    if ([...terms].some((t) => !target.has(t) && response.has(t))) return false;
    const uniqueAmount = amounts.some((a) => {
      const peers = other.filter((p) => p.unit === a.unit);
      const matches = reply.filter((b) => b.unit === a.unit);
      if (!peers.length) return !!matches.length;
      return matches.some((b) => b.amount === a.amount) && !peers.some((p) => p.amount === a.amount);
    });
    if (!uniqueAmount) return false;
  }
  return true;
}

/** Do not use the message subject, signatures, a quoted question or an arbitrary digit as completion. */
function substantive(m: Matter, ask: Observation, response: Observation) {
  const o = response.original;
  const boundary = o.text.search(responseMarker);
  const body = boundary < 0 ? o.text : o.text.slice(0, boundary);
  const c = response.claim;
  if (c.start >= body.length || !body.slice(c.start, c.end).includes(c.value)) return false;
  if (["idea", "open", "request"].includes(c.kind) || received.test(c.value.trim())) return false;
  const segment = part(response);
  if (segment.ambiguous) return false;
  // A quote beginning after “我将…” must not turn a promise into a delivered answer.
  const lead = body
    .slice(Math.max(0, segment.start - 160), segment.start)
    .split(/[；。！？;!?\n]/)
    .at(-1)!;
  if (unresolved.test(tidy(lead + segment.text))) return false;
  const actual = withoutScope(ask, segment.text);
  if (!actual || received.test(actual.replace(/^[。，、.]+/, "")) || unresolved.test(actual)) return false;
  const question = withoutScope(ask, requested(ask));
  const wanted = parsedAmounts(question);
  const answer = parsedAmounts(actual);
  if (!wanted.every((a) => answer.some((b) => a.unit === b.unit)) || !identifiesRequest(m, ask, actual))
    return false;
  if (sameSubject(ask, actual)) return true;
  return (
    wanted.length > 0 &&
    wanted.every((a) => answer.some((b) => a.unit === b.unit && a.amount === b.amount)) &&
    /^[。，.]*(?:确认|同意|可按|批准|决定|按)\s*[。，.!]*$/.test(withoutAmounts(actual))
  );
}

export function receiptFor(m: Matter, ask: Observation) {
  const original = ask.original;
  const mail = original.mail;
  if (!replyRequest(ask) || part(ask).ambiguous || !mail?.message || !mail.direct || !original.actor) return;
  return m.facts.find((f) => {
    const o = f.original;
    if (
      o.category !== "sent" ||
      !o.mail?.sentBySelf ||
      o.mail.replyTo !== mail.message ||
      !o.mail.message ||
      o.mail.message === mail.message ||
      o.actor !== o.account ||
      !o.mail.recipient.split(/,\s*/).includes(original.actor) ||
      o.account !== original.account ||
      o.source !== "sent:" + original.source.slice(5) ||
      o.domain !== original.domain ||
      date(o.when) < date(original.when)
    )
      return false;
    return substantive(m, ask, f);
  });
}

export function replied(m: Matter, ask: Observation) {
  return !!receiptFor(m, ask);
}

export function canDispatchPluginReply(original: StoredOriginal): boolean {
  return (
    (original.category === "cli" || original.category === "mcp") &&
    Boolean(original.dispatch?.pluginId?.trim() && original.dispatch?.actionName?.trim())
  );
}

export function replyRequest(ask: Observation) {
  if (ask.original.id.startsWith("hand:")) return false;
  if (ask.original.category === "mail") {
    return /回复|回信|回邮|答复|回函|回覆|邮件确认|请.{0,16}(?:确认|反馈|告知|答复)|\b(?:reply|respond|confirm)\b/i.test(
      requested(ask)
    );
  }
  if (canDispatchPluginReply(ask.original)) {
    return /回复|回信|答复|回覆|群里回|群内回|同步|告知|反馈|请.{0,20}(?:确认|反馈|告知|答复|回复|同步)|\b(?:reply|respond|confirm|acknowledge)\b/i.test(
      requested(ask)
    );
  }
  return false;
}

export function needsSentCheck(ctx: Context, ask: Observation) {
  return replyRequest(ask) && !sentKnown(ctx, ask.original) && !replied(ctx.matter, ask);
}

export function sentKnown(ctx: Context, original: StoredOriginal) {
  if (original.category !== "mail") return true;
  return ctx.coverage.some(
    (c) =>
      c.source === "sent:" + original.source.slice(5) &&
      !c.retained &&
      c.status === "complete" &&
      c.processed === c.blocks &&
      c.until === ctx.at &&
      date(c.from) <= date(original.when)
  );
}

export function resolvedByAuthority(ctx: Context, ask: Observation) {
  return decisionsFor(ctx, ask).length > 0 || !!authorityFor(ctx, ask);
}

// S1 can classify a shorter excerpt of the same request as a separate fact. Independent
// statements elsewhere in the original remain usable, even when the quotes overlap.
function overlapsRequest(m: Matter, f: Observation, excerpt: Excerpt) {
  return m.facts.some((other) => {
    if (other.claim.kind !== "request" || other.original.id !== f.original.id) return false;
    const otherPart = part(other);
    return (
      otherPart.start < excerpt.start + excerpt.text.length &&
      excerpt.start < otherPart.start + otherPart.text.length
    );
  });
}

export function authorityFor(ctx: Context, ask: Observation) {
  if (part(ask).ambiguous) return;
  const numbers = parsedAmounts(requested(ask));
  return ctx.matter.facts.find((f) => {
    if (!["decision", "result"].includes(f.claim.kind) || f.original.category === "sent") return false;
    const segment = part(f);
    if (segment.ambiguous || overlapsRequest(ctx.matter, f, segment)) return false;
    const { text } = segment;
    if (
      !/批准|核准|确定|决定|同意|确认采用/.test(text) ||
      /拟|未|没有|待|如果|可能|草案|建议|是否|不予|拒绝|否决|反对|不(?:能|再|会)?(?:批准|核准|确定|决定|同意|确认采用)/.test(
        text
      )
    )
      return false;
    // A generic S1 attribute such as "数量" is not an independent subject or approval.
    const approved = parsedAmounts(text);
    return (
      numbers.every((a) => approved.some((b) => b.unit === a.unit && b.amount === a.amount)) &&
      sameSubject(ask, text, f) &&
      identifiesRequest(ctx.matter, ask, text)
    );
  });
}
/** A request to verify a number is not permission to invent a yes/no business choice. */
export function lacksBasis(ctx: Context, ask: Observation, basis: Observation[] = ctx.matter.facts) {
  if (part(ask).ambiguous) return true;
  const text = requested(ask);
  if (resolvedByAuthority(ctx, ask) || !/确认|核对|核实|回复|答复/.test(text)) return false;
  const amounts = parsedAmounts(text);
  if (!amounts.length || /二选一|选择|还是|二者|决定是否|是否批准|是否同意/.test(text)) return false;
  const alternatives = new Set(amounts.map((a) => a.amount + a.unit));
  if (alternatives.size > 1) return false;
  return !basis.some((f) => {
    if (f.original.category === "sent" || ["idea", "request"].includes(f.claim.kind)) return false;
    const segment = part(f);
    if (segment.ambiguous) return false;
    if (!identifiesRequest(ctx.matter, ask, segment.text)) return false;
    const related = sameSubject(ask, segment.text, f);
    if (f.claim.kind === "open")
      return (
        related &&
        f.original.id !== ask.original.id &&
        (f.original.category !== "mail" || !overlapsRequest(ctx.matter, f, segment)) &&
        /决定|取舍|计入|选择|批准|口径/.test(segment.text)
      );
    if (overlapsRequest(ctx.matter, f, segment) || /是否|请.{0,20}(确认|回复|核实)|[?？]/.test(segment.text))
      return false;
    const measures = parsedAmounts(segment.text).filter((b) => b.unit === amounts[0].unit);
    if (related) return !!measures.length;
    // A breakdown may lack the question's verb. It can support a comparison of scopes,
    // never an authorization. A single unrelated figure in the same unit cannot.
    return (
      f.claim.kind === "fact" &&
      measures.length > 1 &&
      measures[0].unit !== "%" &&
      measures.reduce((sum, n) => sum + Number(n.amount), 0) === Number(amounts[0].amount)
    );
  });
}

/** A secondary record can point to an existing decision, never to unrelated work in the same matter. */
export function supportingRequest(ctx: Context, ask: Observation, basis: Observation[]) {
  if (ask.original.category === "mail" || !/决定|拍板|取舍|选定|选择/.test(ask.claim.quote)) return;
  const wanted = requested(ask);
  return basis.find(
    (f) =>
      f.original.category === "mail" &&
      f.original.mail?.direct &&
      f.claim.kind === "request" &&
      (matchesOwnerIdentity(f.claim.subject, ctx.me.name) || /^(你|您|you)$/i.test(f.claim.subject.trim())) &&
      !part(f).ambiguous &&
      sameSubject(f, wanted) &&
      identifiesRequest(ctx.matter, f, wanted)
  );
}
