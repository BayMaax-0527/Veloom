import { date, key, type StoredOriginal, type StoredRevision } from "./Contracts.js";
import type { Matter, Observation } from "./Evidence.js";
import type { Context } from "./Reasoning.js";

type Ruling = NonNullable<StoredRevision["decision"]>;

type Excerpt = { text: string; start: number; ambiguous?: boolean };
function terms(text: string) {
  const result = new Set<string>();
  for (const word of text.match(/[a-z][a-z0-9]{1,}|[\u3400-\u9fff]{2,}/g) ?? []) {
    if (/^[a-z]/.test(word)) result.add(word);
    else for (let i = 0; i + 1 < word.length; i++) result.add(word.slice(i,i+2));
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
  const matching = candidates.filter((candidate, index) => anchors.some(word =>
    tidy(candidate.text).includes(word) && !candidates.some((other, j) => j !== index && tidy(other.text).includes(word))));
  return matching.length === 1 ? matching[0] : { text: quote, start, ambiguous: true };
}

export function requested(f: Observation) { return part(f).text; }

export function obligation(f: Observation) {
  const { original: o, claim: c } = f;
  const segment = part(f);
  return key(o.domain, o.account, o.origin, o.version, segment.start, segment.start + segment.text.length, c.subject,
    ...(segment.ambiguous ? [f.view.id] : []));
}

export function decisionsFor(ctx: Context, ask: Observation): string[] {
  return ctx.rulings.filter(r => r.request === obligation(ask)).map(r => r.text);
}

export function activeRulings(m: Matter, history: StoredRevision[], owner: string) {
  const evidence = new Set(m.facts.map(f => f.view.id));
  const byRequest = new Map<string, Ruling>();
  for (const v of history) {
    const r = v.decision;
    if (!r || !owner || r.owner !== owner || !r.basis.length || !r.basis.every(ref => evidence.has(ref))) continue;
    if (!m.facts.some(f => f.claim.kind === "request" && obligation(f) === r.request && r.basis.includes(f.view.id))) continue;
    byRequest.set(r.request, r);
  }
  return [...byRequest.values()];
}

const responseMarker = /^(?:>+|\s*[-_]{2,}\s*(?:原始邮件|转发|original message|forwarded message)|(?:发件人|From|On .+wrote|.*写道)\s*[:：]|--\s*$)/im;
const received = /^(?:收到|好的?|知道了|明白|已阅|谢谢|了解|OK|noted|thanks)[。！!.，,\s]*$/i;
const unresolved = /尚未|未定|待定|稍后|再确认|不确定|待核|还没|以后再|我会|将会|拟定|可能|[?？]/;
const tidy = (s: string) => s.normalize("NFKC").toLowerCase().replace(/\s+/g, "");
const quantity = /(\d+(?:\.\d+)?)\s*(万元|亿元|元|人|名|位|个|组|份|台|件|笔|%|套|次|期|家|天|小时)/g;
export const parsedAmounts = (s: string) => [...tidy(s).matchAll(quantity)].map(m =>
  ({ amount: m[1], unit: m[2].replace(/^[位名]$/, "人") }));
export const withoutAmounts = (s: string) => tidy(s).replace(quantity," ");
const generic = /(?:另|也|还|再|同时|另外|并)?请[你您]?|本人|我们|你们|回复|答复|确认|本次|本期|本批|是否|已经|收到|谢谢|关于|安排|反馈|同意|批准|决定|核准|人数|数量|能否|需要|可以|应该|(?:上|下|本)?(?:周|星期)[一二三四五六日天]前?/g;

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

function sameSubject(ask: Observation, text: string) {
  // A common noun or verb does not identify the object of an approval. Keep qualifiers
  // present in the question even when no second request was extracted from the original.
  const target = subjectText(ask, requested(ask));
  const result = subjectText(ask, text);
  const words = [...segmenter.segment(target)].filter(w => w.isWordLike && w.segment.length > 1);
  if (words.length) return words.every(w => result.includes(w.segment));
  return [...terms(target)].some(word => result.includes(word));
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
    if (peer.claim.kind !== "request" || peer.original.id !== ask.original.id ||
        peer.claim.subject !== ask.claim.subject || !replyRequest(peer) || obligation(peer) === id) continue;
    const terms = keywords(peer, requested(peer));
    const labels = [...target].filter(t => !terms.has(t));
    if (labels.some(t => response.has(t))) continue;
    const other = parsedAmounts(requested(peer));
    if ([...terms].some(t => !target.has(t) && response.has(t))) return false;
    const uniqueAmount = amounts.some(a => {
      const peers = other.filter(p => p.unit === a.unit);
      const matches = reply.filter(b => b.unit === a.unit);
      if (!peers.length) return !!matches.length;
      return matches.some(b => b.amount === a.amount) && !peers.some(p => p.amount === a.amount);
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
  if (["idea","open","request"].includes(c.kind) || received.test(c.value.trim())) return false;
  const segment = part(response);
  if (segment.ambiguous) return false;
  const actual = withoutScope(ask, segment.text);
  if (!actual || received.test(actual.replace(/^[。，、.]+/, "")) || unresolved.test(actual)) return false;
  const question = withoutScope(ask, requested(ask));
  const wanted = parsedAmounts(question);
  const answer = parsedAmounts(actual);
  if (!wanted.every(a => answer.some(b => a.unit === b.unit)) || !identifiesRequest(m,ask,actual)) return false;
  if (sameSubject(ask, actual)) return true;
  return wanted.length > 0 && wanted.every(a => answer.some(b => a.unit === b.unit && a.amount === b.amount))
    && /^[。，.]*(?:确认|同意|可按|批准|决定|按)\s*[。，.!]*$/.test(withoutAmounts(actual));
}

export function receiptFor(m: Matter, ask: Observation) {
  const original = ask.original;
  const mail = original.mail;
  if (!replyRequest(ask) || part(ask).ambiguous || !mail?.message || !mail.direct || !original.actor) return;
  return m.facts.find(f => {
    const o = f.original;
    if (o.category !== "sent" || !o.mail?.sentBySelf || o.mail.replyTo !== mail.message ||
      !o.mail.message || o.mail.message === mail.message || o.actor !== o.account ||
      !o.mail.recipient.split(/,\s*/).includes(original.actor) || o.account !== original.account ||
      o.source !== "sent:" + original.source.slice(5) || o.domain !== original.domain ||
      date(o.when) < date(original.when)) return false;
    return substantive(m, ask, f);
  });
}

export function replied(m: Matter, ask: Observation) {
  return !!receiptFor(m,ask);
}

export function replyRequest(ask: Observation) {
  return ask.original.category === "mail" && /回复|回信|回邮|答复|回函|回覆|邮件确认|请.{0,16}(?:确认|反馈|告知|答复)|\b(?:reply|respond|confirm)\b/i.test(requested(ask));
}

export function needsSentCheck(ctx: Context, ask: Observation) {
  return replyRequest(ask) && !sentKnown(ctx, ask.original) && !replied(ctx.matter, ask);
}

export function sentKnown(ctx: Context, original: StoredOriginal) {
  if (original.category !== "mail") return true;
  return ctx.coverage.some(c => c.source === "sent:" + original.source.slice(5) &&
    c.status === "complete" && c.processed === c.blocks && c.until === ctx.at && date(c.from) <= date(original.when));
}

export function resolvedByAuthority(ctx: Context, ask: Observation) {
  return decisionsFor(ctx,ask).length > 0 || !!authorityFor(ctx,ask);
}

// S1 can classify a shorter excerpt of the same request as a separate fact. Independent
// statements elsewhere in the original remain usable, even when the quotes overlap.
function overlapsRequest(m: Matter, f: Observation, excerpt: Excerpt) {
  return m.facts.some(other => {
    if (other.claim.kind !== "request" || other.original.id !== f.original.id) return false;
    const otherPart = part(other);
    return otherPart.start < excerpt.start + excerpt.text.length && excerpt.start < otherPart.start + otherPart.text.length;
  });
}

export function authorityFor(ctx: Context, ask: Observation) {
  if (part(ask).ambiguous) return;
  const numbers = parsedAmounts(requested(ask));
  return ctx.matter.facts.find(f => {
    if (!["decision","result"].includes(f.claim.kind) || f.original.category === "sent") return false;
    const segment = part(f);
    if (segment.ambiguous || overlapsRequest(ctx.matter, f, segment)) return false;
    const { text } = segment;
    if (!/批准|核准|确定|决定|同意|确认采用/.test(text) ||
        /拟|未|没有|待|如果|可能|草案|建议|是否|不予|拒绝|否决|反对|不(?:能|再|会)?(?:批准|核准|确定|决定|同意|确认采用)/.test(text)) return false;
    // A generic S1 attribute such as "数量" is not an independent subject or approval.
    const approved = parsedAmounts(text);
    return numbers.every(a => approved.some(b => b.unit === a.unit && b.amount === a.amount)) &&
      sameSubject(ask, text) && identifiesRequest(ctx.matter, ask, text);
  });
}
/** A request to verify a number is not permission to invent a yes/no business choice. */
export function lacksBasis(ctx: Context, ask: Observation, basis: Observation[] = ctx.matter.facts) {
  if (part(ask).ambiguous) return true;
  const text = requested(ask);
  if (resolvedByAuthority(ctx, ask) || !/确认|核对|核实|回复|答复/.test(text)) return false;
  const amounts = parsedAmounts(text);
  if (!amounts.length || /二选一|选择|还是|二者|决定是否|是否批准|是否同意/.test(text)) return false;
  const alternatives = new Set(amounts.map(a => a.amount + a.unit));
  if (alternatives.size > 1) return false;
  return !basis.some(f => {
    if (f.original.category === "sent" || ["idea","request"].includes(f.claim.kind)) return false;
    const segment = part(f);
    if (segment.ambiguous) return false;
    if (!identifiesRequest(ctx.matter, ask, segment.text)) return false;
    const related = sameSubject(ask, segment.text);
    if (f.claim.kind === "open") return related && f.original.id !== ask.original.id &&
      (f.original.category !== "mail" || !overlapsRequest(ctx.matter, f, segment)) &&
      /决定|取舍|计入|选择|批准|口径/.test(segment.text);
    if (overlapsRequest(ctx.matter, f, segment) || /是否|请.{0,20}(确认|回复|核实)|[?？]/.test(segment.text)) return false;
    const measures = parsedAmounts(segment.text).filter(b => b.unit === amounts[0].unit);
    if (related) return !!measures.length;
    // A breakdown may lack the question's verb. It can support a comparison of scopes,
    // never an authorization. A single unrelated figure in the same unit cannot.
    return f.claim.kind === "fact" && measures.length > 1 && measures[0].unit !== "%" &&
      measures.reduce((sum, n) => sum + Number(n.amount), 0) === Number(amounts[0].amount);
  });
}

/** A secondary record can point to an existing decision, never to unrelated work in the same matter. */
export function supportingRequest(ctx: Context, ask: Observation, basis: Observation[]) {
  if (ask.original.category === "mail" || !/决定|拍板|取舍|选定|选择/.test(ask.claim.quote)) return;
  const wanted = requested(ask);
  return basis.find(f => f.original.category === "mail" && f.original.mail?.direct &&
    f.claim.kind === "request" && (f.claim.subject === ctx.me.name || /^(你|您)$/.test(f.claim.subject)) &&
    !part(f).ambiguous && sameSubject(f,wanted) && identifiesRequest(ctx.matter,f,wanted));
}
