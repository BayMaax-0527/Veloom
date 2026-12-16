import { z } from "zod";
import type { CoreDocument, CoreLookback, EvidenceView } from "../../../shared/src/LoomCoreTypes.js";
import { date, hash, key, type Authorization, type Binding, type Grant } from "./Contracts.js";
import type { CoreDatabase } from "./Database.js";
import { disclosure } from "./Disclosure.js";
import type { Journal } from "./Journal.js";
import { day, normalize, ownerKey } from "./MemoryStore.js";
import { reasoningEngine } from "./ModelScope.js";

const pins = "lookback:v1:pin:";
const outcomes = "lookback:v1:result:";
const maxPins = 256;
const maxResults = 32;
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

function ongoing(doc: ReviewInput, r: LookbackRecord, a: Anchor, auth: Authorization) {
  return (
    sceneOf(doc) === a.scene &&
    r.origin === a.target.origin &&
    doc.evidence.some(
      (e) => e.id === r.request && !auth.selection.paused?.includes(e.source) && objectKey(e) === r.subject
    )
  );
}

export function clearLookbacks(db: CoreDatabase) {
  db.run("DELETE FROM meta WHERE id GLOB 'lookback:v1:*'");
}

export function pruneLookbacks(db: CoreDatabase, now: number) {
  const auth = db.auth;
  const index = readPins(db, auth, now, true);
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
      !ongoing(doc, r, a, auth) ||
      ++count > maxResults
    )
      db.run("DELETE FROM meta WHERE id=?", row.id);
  }
  for (const [id, a] of index) {
    if (a.last && now - date(a.last.checkedAt) >= 7 * day) db.set(pins + id, { ...a, last: undefined });
  }
}

export function saveLookbacks(journal: Journal, grant: Grant, updates: LookbackRecord[]) {
  const { db } = journal;
  const auth = db.auth;
  if (updates.length) {
    for (const doc of db.items<CoreDocument>("SELECT data FROM matters WHERE state='current'")) {
      const r = updates.find(
        (item) =>
          item.matter === doc.id &&
          doc.evidence.some((e) => e.id === item.request && objectKey(e) === item.subject)
      );
      if (!r) continue;
      const a = db.get<Anchor>("SELECT value AS data FROM meta WHERE id=?", pins + r.pin);
      if (!a || !ongoing(doc, r, a, auth)) continue;
      db.set(outcomes + doc.id, receipt.parse(r));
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
    if (!doc || !ongoing(doc, r, a, auth)) continue;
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
