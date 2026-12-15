import { findRedactions } from "../../../shared/src/LoomRedaction.js";
import { authoredByOwner } from "./SelfCommitments.js";
import type { Matter } from "./Evidence.js";
import { z } from "zod";
import type { CoreDocument, CoreLookback, EvidenceView } from "../../../shared/src/LoomCoreTypes.js";
import {
  date,
  hash,
  key,
  type Authorization,
  type Binding,
  type Grant,
  type Services,
  type StoredOriginal,
} from "./Contracts.js";
import type { CoreDatabase } from "./Database.js";
import type { Journal } from "./Journal.js";
import { disclosure } from "./Disclosure.js";
import { uncertain } from "./FactStatus.js";
import { day, normalize, ownerKey } from "./MemoryStore.js";
import { reasoningEngine } from "./ModelScope.js";
import { selectedForRun } from "./ReadPlan.js";

const pins = "lookback:v1:pin:";
const outcomes = "lookback:v1:result:";
const maxPins = 256,
  maxResults = 32;
export const lookupLimit = 3;
const horizon = 5 * 366 * day;
const maxQuote = 420;
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const opaque = z.string().regex(/^[0-9a-f]{32}$/);
const iso = z.iso.datetime();
const field = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[^\p{Cc}]+$/u);
export const lookbackTarget = z
  .strictObject({
    source: field,
    object: field,
    version: digest,
    origin: opaque,
    when: iso,
    stamp: field.optional(),
    detailId: field.optional(),
    start: z.number().int().nonnegative(),
    end: z.number().int().positive().max(256000),
    digest,
  })
  .refine((p) => p.end > p.start && p.end - p.start <= maxQuote);
export type LookbackTarget = z.infer<typeof lookbackTarget>;
export type LookbackReply = { origin: string; quote: string } | null;
const anchor = z.strictObject({
  scope: opaque,
  scene: opaque,
  actor: opaque,
  period: z.string().min(1).max(100),
  kind: z.enum(["decision", "appointment", "correction", "result"]),
  target: lookbackTarget,
  risk: z.boolean(),
  last: z
    .strictObject({
      subject: opaque,
      checkedAt: iso,
      attempts: z.number().int().min(1).max(2),
      resolved: z.boolean(),
    })
    .optional(),
});
type Anchor = z.infer<typeof anchor>;
const receipt = z.strictObject({
  matter: opaque,
  request: opaque,
  pin: opaque,
  checkedAt: iso,
  origin: opaque,
  subject: opaque,
  attempts: z.number().int().min(1).max(2),
  quote: z.string().min(1).max(maxQuote).optional(),
});
export type LookbackRecord = z.infer<typeof receipt>;

const scopeOf = (auth: Authorization, b: Binding) =>
  key(
    ownerKey(auth),
    b.source,
    b.fingerprint,
    b.account,
    b.category,
    b.domain,
    reasoningEngine(auth, [b.source])
  );
type ReviewInput = Pick<CoreDocument, "id" | "group" | "period" | "domain" | "topic" | "evidence" | "links">;
const sceneOf = (doc: ReviewInput) => key(doc.domain, normalize(doc.group), normalize(doc.topic));
const pinId = (a: Anchor) => key(a.scope, a.scene, a.kind, a.target.origin, a.target.digest);
const objectKey = (e: EvidenceView) => key(e.source, e.origin, e.id, e.quote);
const supports = (b: Binding) =>
  !b.localOnly && ["mail", "sent", "workspace", "cli", "mcp"].includes(b.category);

export function validTarget(b: Binding, t: LookbackTarget) {
  return (
    t.source === b.source &&
    t.origin === key(b.source, b.fingerprint, t.object, t.version) &&
    (b.category === "workspace"
      ? /\.(?:md|mdx|txt|csv|tsv|rst)$/i.test(t.object)
      : b.category === "mail" || b.category === "sent"
        ? !!t.stamp && /^(?:[a-f0-9]{32}\/)?\d+\/\d+$/.test(t.object)
        : !!t.detailId &&
          t.object === key(b.source, t.detailId) &&
          !!t.stamp &&
          /^[\da-f]{64}\.[\da-f]{64}$/.test(t.stamp))
  );
}

// Retain a bounded locator and an irreversible fingerprint of the relevant sentence, never the old body.
function remember(
  journal: Journal,
  grant: Grant,
  doc: CoreDocument,
  auth: Authorization,
  bindings: Map<string, Binding>
) {
  if (!doc.group || doc.topic.trim().length < 2 || !doc.period || doc.pendingStage || !auth.selection.name)
    return;
  for (const e of doc.evidence) {
    const b = bindings.get(e.source);
    if (
      !b ||
      !journal.verifiedSources().has(e.source) ||
      !supports(b) ||
      !selectedForRun(grant, e.source) ||
      !["decision", "appointment", "correction", "result"].includes(e.type) ||
      uncertain.test(e.quote) ||
      !/批准|审批|通过|核准|核定|任命|决定|签发|结算|验收|正式|更正|交接|签署|生效|同意/.test(e.quote) ||
      /拟议|未曾|并未|不曾|还没有|假如|是否|待核|未通过|未签|未同意/.test(e.quote) ||
      e.quote.length > maxQuote ||
      doc.links.some((l) => l.left === e.id && ["conflict", "correction", "revision"].includes(l.relation))
    )
      continue;
    const o = journal.db.get<StoredOriginal>(
      "SELECT data FROM originals WHERE active=1 AND id=? AND source=? AND seen=?",
      e.origin,
      e.source,
      grant.generation
    );
    if (
      !o ||
      o.domain !== b.domain ||
      o.account !== b.account ||
      o.version !== e.version ||
      o.when !== e.when ||
      o.text.slice(e.start, e.end) !== e.quote ||
      o.actor !== e.actor ||
      o.id !== e.origin ||
      o.locator !== e.locator
    )
      continue;
    const prefix = b.label + " · ";
    const detailId =
      (b.category === "cli" || b.category === "mcp") && o.locator.startsWith(prefix)
        ? o.locator.slice(prefix.length)
        : undefined;
    const a = anchor.safeParse({
      scope: scopeOf(auth, b),
      scene: sceneOf(doc),
      period: doc.period,
      actor: key(e.actor),
      kind: e.type,
      risk: !!doc.risk,
      target: {
        source: b.source,
        origin: o.id,
        object: o.object,
        version: o.version,
        stamp: o.stamp,
        detailId,
        when: o.when,
        start: e.start,
        end: e.end,
        digest: hash(e.quote),
      },
    });
    if (a.success && validTarget(b, a.data.target)) journal.db.set(pins + pinId(a.data), a.data);
  }
}

function entries(db: CoreDatabase, prefix: string) {
  return db.sql.prepare("SELECT id,value FROM meta WHERE id GLOB ? ORDER BY rowid DESC").all(prefix + "*");
}
function readPins(db: CoreDatabase, auth: Authorization, now: number, prune = false) {
  const found = new Map<string, Anchor>();
  const bindings = new Map(auth.bindings.filter(supports).map((b) => [b.source, b]));
  for (const row of entries(db, pins)) {
    const a = anchor.safeParse(JSON.parse(String(row.value))).data;
    const b = a && bindings.get(a.target.source);
    if (
      a &&
      b &&
      row.id === pins + pinId(a) &&
      a.scope === scopeOf(auth, b) &&
      validTarget(b, a.target) &&
      date(a.target.when) >= now - horizon &&
      date(a.target.when) <= now
    )
      found.set(pinId(a), a);
    else if (prune) db.run("DELETE FROM meta WHERE id=?", row.id);
  }
  return found;
}

export function clearLookbacks(db: CoreDatabase) {
  db.run("DELETE FROM meta WHERE id GLOB 'lookback:v1:*'");
}

export function pruneLookbacks(db: CoreDatabase, now: number) {
  const auth = db.auth;
  const index = readPins(db, auth, now, true);
  // Evict by the time of the original, never extend retention by reading it again.
  const ordered = [...index].sort(([, a], [, b]) => date(b.target.when) - date(a.target.when));
  for (const [id] of ordered.slice(maxPins)) {
    index.delete(id);
    db.run("DELETE FROM meta WHERE id=?", pins + id);
  }
  let count = 0;
  for (const row of entries(db, outcomes)) {
    const r = receipt.safeParse(JSON.parse(String(row.value))).data;
    const a = r && index.get(r.pin);
    const doc =
      r &&
      a &&
      db.get<CoreDocument>(
        "SELECT data FROM matters WHERE state IN ('current','pending') AND id=?",
        r.matter
      );
    if (
      !r ||
      !a ||
      !doc ||
      row.id !== outcomes + r.matter ||
      date(r.checkedAt) > now ||
      now - date(r.checkedAt) >= 7 * day ||
      !ongoing(doc, r, a, now, auth) ||
      ++count > maxResults
    )
      db.run("DELETE FROM meta WHERE id=?", row.id);
  }
  for (const [id, a] of index) {
    if (a.last && now - date(a.last.checkedAt) >= 7 * day) db.set(pins + id, { ...a, last: undefined });
  }
}

// The model cannot supply a path, account, object ID or a widened query. A quoted, recent, live
// question must name the subject of the review. A mention of a previous period alone is insufficient.
function wanted(e: EvidenceView) {
  if (
    !["open", "request"].includes(e.type) ||
    !/复查|核实|核对|查证|调阅|查阅|回查|对照|查一下|查明|确认一下|查清|找出|查找|(?:是否|能否|可否|还可不可以|尚不清楚能否)(?:仍然?|还|继续|再|直接)?(?:适用|沿用|延用|执行|参照|套用|援引|生效)/.test(
      e.quote
    ) ||
    /无需|不要|别再|不再|不用|暂缓|禁止|不必|已核对|已查明|已确认|未授权|查遍|全部|所有|全库/.test(e.quote)
  )
    return;
  if (/任命|接替|任职|接任/.test(e.quote)) return "appointment";
  if (/纠错|更正|修正/.test(e.quote)) return "correction";
  if (/验收|结算|交付结果|核算结果/.test(e.quote)) return "result";
  if (/决定|批准|批复|核准|审批|签发|决议|口径|例外条款|特批/.test(e.quote)) return "decision";
}

function needed(doc: ReviewInput, request: EvidenceView, now: number) {
  const kind = wanted(request);
  if (
    !kind ||
    now - date(request.when) >= 7 * day ||
    date(request.when) > now ||
    doc.links.some((l) => l.left === request.id && ["correction", "revision"].includes(l.relation)) ||
    doc.evidence.some(
      (e) =>
        (e.type === kind && !uncertain.test(e.quote)) ||
        (e.id !== request.id &&
          e.actor === request.actor &&
          date(e.when) >= date(request.when) &&
          /(?:无需|不必|不用|不再|停止|取消)(?:继续|再)?(?:复查|核实|核对|查证|调阅|查阅|回查|查找)|已查明|已核对过/.test(
            e.quote
          ))
    )
  )
    return;
  return kind;
}
// A different source is eligible only if the owner named one approved workspace
// and the exact historical period. A shared actor name cannot bridge accounts.
function targetMatches(doc: ReviewInput, request: EvidenceView, a: Anchor, auth: Authorization) {
  if (request.source === a.target.source) return key(request.actor) === a.actor;
  if (
    !/^(?:capture|chat):/.test(request.source) ||
    a.period === doc.period ||
    !request.quote.includes(a.period)
  )
    return false;
  const named = auth.bindings.filter(
    (b) =>
      b.domain === doc.domain &&
      b.category === "workspace" &&
      !b.localOnly &&
      b.label.trim().length >= 2 &&
      request.quote.includes(b.label)
  );
  return named.length === 1 && named[0].source === a.target.source;
}
function ongoing(doc: ReviewInput, r: LookbackRecord, a: Anchor, now: number, auth: Authorization) {
  return (
    sceneOf(doc) === a.scene &&
    r.origin === a.target.origin &&
    doc.evidence.some(
      (e) =>
        e.id === r.request &&
        !auth.selection.paused?.includes(e.source) &&
        targetMatches(doc, e, a, auth) &&
        objectKey(e) === r.subject &&
        needed(doc, e, now) === a.kind
    )
  );
}

function candidate(doc: ReviewInput, index: Map<string, Anchor>, grant: Grant, journal: Journal) {
  if (!doc.group || !doc.period || !doc.topic) return;
  const asOf = date(grant.asOf),
    scene = sceneOf(doc),
    auth = journal.db.auth;
  for (const request of doc.evidence) {
    const kind = needed(doc, request, asOf);
    if (!kind || !selectedForRun(grant, request.source) || !journal.verifiedSources().has(request.source))
      continue;
    const list = [...index].filter(
      ([, a]) =>
        a.scene === scene &&
        a.kind === kind &&
        targetMatches(doc, request, a, auth) &&
        selectedForRun(grant, a.target.source) &&
        journal.verifiedSources().has(a.target.source) &&
        date(a.target.when) < asOf - 30 * day
    );
    const exact = list.filter(([, a]) => a.period !== doc.period && request.quote.includes(a.period));
    const matches = exact.length
      ? exact
      : /此前|以往|上次|上期|之前|当时|原来|原先|原批准|原批复|原决定|原审批/.test(request.quote) &&
          !/\d{4}年|[去前]年|上个?季度|上个?月/.test(request.quote.replace(doc.period, ""))
        ? list
        : [];
    // Multiple prior approvals, even within one project, require disambiguation. Never scan for another.
    if (matches.length !== 1) continue;
    const [pin, a] = matches[0];
    const row = journal.db.get<StoredOriginal>(
      "SELECT data FROM originals WHERE active=1 AND id=? AND source=? AND seen=?",
      request.origin,
      request.source,
      grant.generation
    );
    if (
      !row ||
      row.text.slice(request.start, request.end) !== request.quote ||
      row.version !== request.version ||
      row.when !== request.when ||
      row.actor !== request.actor ||
      row.domain !== doc.domain ||
      (row.category === "mail" && (!row.mail?.direct || !row.actor)) ||
      row.category === "sent" ||
      (request.source !== a.target.source && !authoredByOwner(auth, row))
    )
      continue;
    return { pin, a, request };
  }
}

/** Only current evidence that has a saved, readable paragraph can nominate a check.
 * A lookup is not an additional library paragraph, a new witness or a current approval. */
export function reviewInput(m: Matter): ReviewInput {
  const { id, group, period, topic } = m;
  return {
    id,
    group,
    period,
    topic,
    domain: m.facts[0].original.domain,
    evidence: m.facts.map((f) => f.view),
    links: [],
  };
}

export function reviewHint(journal: Journal, m: Matter, now: number, fresh: LookbackRecord[]) {
  const doc = reviewInput(m);
  const { db } = journal;
  const r =
    fresh.find((r) => r.matter === m.id) ??
    receipt.safeParse(db.get<unknown>("SELECT value data FROM meta WHERE id=?", outcomes + m.id)).data;
  if (!r || r.matter !== m.id || date(r.checkedAt) > now || now - date(r.checkedAt) >= 7 * day) return;
  const auth = db.auth;
  const a = readPins(db, auth, now).get(r.pin);
  if (!a || db.auth.selection.paused?.includes(a.target.source) || !ongoing(doc, r, a, now, auth)) return;
  const index = doc.evidence.findIndex((e) => e.id === r.request);
  if (index < 0) return;
  const matched = !!r.quote && hash(r.quote) === a.target.digest;
  // A historical fragment may influence the reasoning only while its own source
  // is in the verified, current set of paragraph authorities. A separate source
  // can otherwise be shown as a revocable local projection, never baked into a
  // different workspace's answer. Sensitive fragments retain status-only hints.
  const text = matched ? r.quote : undefined;
  const attributed =
    text &&
    !a.risk &&
    !disclosure(text, auth.selection.rules) &&
    !findRedactions(text).length &&
    journal.verifiedSources().has(a.target.source) &&
    doc.evidence.some((e) => e.source === a.target.source);
  const reference = attributed
    ? {
        when: a.target.when,
        period: a.period,
        quote: text,
        citation: "历史记录（" + a.period + "）「" + text + "」",
      }
    : undefined;
  return {
    fact: index + 1,
    kind: a.kind,
    status: matched ? ("matched" as const) : ("unavailable" as const),
    ...(reference ? { reference } : {}),
  };
}

export async function reviewLookbacks(
  journal: Journal,
  grant: Grant,
  services: Services,
  signal: AbortSignal,
  documents: ReviewInput[]
) {
  const updates: LookbackRecord[] = [];
  if (!services.lookback) return updates;
  const { db } = journal;
  const auth = db.auth;
  const index = readPins(db, auth, date(grant.asOf));
  if (!index.size) return updates;
  const used = new Set<string>();
  for (const doc of documents) {
    if (updates.length >= lookupLimit || grant.expires - journal.now() < 2000) break;
    const match = candidate(doc, index, grant, journal);
    if (!match) continue;
    const { pin, a, request } = match;
    const b = auth.bindings.find((b) => b.source === a.target.source);
    if (!b || auth.selection.paused?.includes(b.source) || used.has(a.target.origin)) continue;
    const r = db.get<LookbackRecord>("SELECT value AS data FROM meta WHERE id=?", outcomes + doc.id);
    const subject = objectKey(request);
    const old =
      r && r.subject === subject && r.pin === pin
        ? { ...r, resolved: !!r.quote }
        : a.last?.subject === subject
          ? a.last
          : undefined;
    if (
      old &&
      (old.resolved ||
        old.attempts >= 2 ||
        date(grant.asOf) - date(old.checkedAt) < day ||
        (grant.trigger ?? "manual") !== "manual")
    )
      continue;
    used.add(a.target.origin);
    journal.assert(grant, "S2");
    await services.check(signal);
    journal.assert(grant, "S2");
    const part = AbortSignal.any([
      signal,
      AbortSignal.timeout(Math.min(10000, Math.max(1, grant.expires - journal.now()))),
    ]);
    let reply: LookbackReply;
    try {
      reply = await services.lookback(b, a.target, grant.asOf, part);
    } catch {
      reply = null;
    }
    signal.throwIfAborted();
    await services.check(signal);
    journal.assert(grant, "S2");
    const quote =
      !part.aborted &&
      reply?.origin === a.target.origin &&
      typeof reply.quote === "string" &&
      reply.quote.length === a.target.end - a.target.start &&
      hash(reply.quote) === a.target.digest
        ? reply.quote
        : undefined;
    updates.push({
      matter: doc.id,
      request: request.id,
      pin,
      checkedAt: grant.asOf,
      subject,
      origin: a.target.origin,
      attempts: (old?.attempts ?? 0) + 1,
      quote,
    });
  }
  return updates;
}

export function saveLookbacks(journal: Journal, grant: Grant, updates: LookbackRecord[]) {
  const { db } = journal;
  const auth = db.auth;
  const bindings = new Map(auth.bindings.map((b) => [b.source, b]));
  for (const doc of db.items<CoreDocument>("SELECT data FROM matters WHERE state='current'")) {
    remember(journal, grant, doc, auth, bindings);
    const r = updates.find(
      (r) => r.matter === doc.id && doc.evidence.some((e) => e.id === r.request && objectKey(e) === r.subject)
    );
    if (r) {
      const a = db.get<Anchor>("SELECT value AS data FROM meta WHERE id=?", pins + r.pin);
      if (!a || !ongoing(doc, r, a, date(grant.asOf), auth)) continue;
      db.set(outcomes + doc.id, receipt.parse(r));
      // A receipt can be displaced by another matter before its request ages out.
      // Keep only a short-lived digest on the bounded locator, never another copy of the quote.
      db.set(pins + r.pin, {
        ...a,
        last: { subject: r.subject, checkedAt: r.checkedAt, attempts: r.attempts, resolved: !!r.quote },
      });
    }
  }
  pruneLookbacks(db, date(grant.asOf));
}

export function projectLookbacks(journal: Journal, docs: CoreDocument[]) {
  const { db } = journal;
  const auth = db.auth;
  const now = journal.now();
  const index = readPins(db, auth, now);
  for (const row of entries(db, outcomes)) {
    const r = receipt.safeParse(JSON.parse(String(row.value))).data;
    const a = r && index.get(r.pin);
    if (
      !r ||
      !a ||
      r.origin !== a.target.origin ||
      row.id !== outcomes + r.matter ||
      date(r.checkedAt) > now ||
      auth.selection.paused?.includes(a.target.source) ||
      now - date(r.checkedAt) >= 7 * day
    )
      continue;
    const doc = docs.find((d) => d.id === r.matter && d.status === "current" && !d.pendingStage);
    if (!doc || !ongoing(doc, r, a, now, auth)) continue;
    const quote = r.quote && hash(r.quote) === a.target.digest ? r.quote : undefined;
    const match: CoreLookback = {
      status: quote ? "matched" : "unavailable",
      request: r.request,
      when: a.target.when,
      checkedAt: r.checkedAt,
      source: a.target.source,
    };
    if (quote) {
      match.quote = quote;
      match.risk =
        disclosure(quote, auth.selection.rules) || (a.risk ? "原件可能含敏感内容，转发前请核对范围" : "");
    }
    doc.lookback = match;
    if (match.risk) doc.risk ||= match.risk;
  }
}
