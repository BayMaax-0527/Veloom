import { date, key, type StoredOriginal, type StoredRevision } from "./Contracts.js";
import { canonicalTopicStem, type Matter, type Observation } from "./Evidence.js";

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
