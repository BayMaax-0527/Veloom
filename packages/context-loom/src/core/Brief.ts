import { z } from "zod";
import type {
  BriefChange,
  BriefCommand,
  BriefItem,
  BriefReference,
  BriefReply,
  CoreBrief,
} from "../../../shared/src/LoomBrief.js";
import type { CoreDocument } from "../../../shared/src/LoomCoreTypes.js";
import { amendedRevision, type AmendmentAttempt } from "./DeliveryAmendment.js";
import { currentDeliveryPreview } from "./DeliveryMaterial.js";
import { check, date, iso, key, type StoredOriginal } from "./Contracts.js";
import { briefAside, type AsideMark } from "./BriefAside.js";
import { briefSignal } from "./BriefSignal.js";
import { dutyGroups, dutyTitle, manualMatches } from "./DutyIdentity.js";
import { deadlineReviews } from "./DeadlineReview.js";
import { calendarConflicts } from "./Conflicts.js";
import { compareTiming, proposalTiming } from "./DutyTiming.js";
import { backgroundAllowed } from "./Pulse.js";
import { windowStart, windowState } from "./WindowAging.js";
import type { Journal } from "./Journal.js";

function includesAnyTerm(text: string, terms: readonly string[]): boolean {
  return terms.some((term) => text.includes(term));
}

const day = 86400000;
const meta = "brief:v1";
type Marker = { at: number; read?: boolean; alert?: boolean; hold?: "later" | "ignore"; until?: number };
type Inbox = {
  alerts: number[];
  index: Record<string, Marker>;
  retryAfter?: number;
  pending?: { token: string; at: number; items: string[] };
  asides?: AsideMark[];
};

export interface BriefWire {
  arrange(input: BriefCommand, stale: string[]): Promise<BriefReply>;
  claimNotice(version: string, stale: string[], token?: string): Promise<number>;
  noticeFailed(token: string): Promise<void>;
}

function read(journal: Journal): Inbox {
  return (
    journal.db.get<Inbox>("SELECT value AS data FROM meta WHERE id=?", meta) ?? { alerts: [], index: {} }
  );
}
function write(journal: Journal, state: Inbox, now: number) {
  const valid = Object.entries(state.index)
    .filter(([, m]) => m.at >= now - (m.hold === "ignore" ? 366 : 45) * day)
    .sort(([, a], [, b]) => Number(!!b.hold) - Number(!!a.hold) || b.at - a.at)
    .slice(0, 2048);
  journal.db.set(meta, {
    index: Object.fromEntries(valid),
    alerts: state.alerts.filter((t) => t > now - day).slice(-2),
    ...(state.asides?.length
      ? { asides: state.asides.filter((a) => a.at > now - 90 * day).slice(0, 14) }
      : {}),
    ...(state.pending && now - state.pending.at < 60000 ? { pending: state.pending } : {}),
    ...(state.retryAfter && state.retryAfter > now ? { retryAfter: state.retryAfter } : {}),
  });
}
function waiting(m: Marker | undefined, now: number) {
  return m && (m.hold === "ignore" || (m.hold === "later" && (m.until ?? 0) > now));
}
const compact = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, 170);
const handle = (item: BriefReference) => [item.id, item.matter, item.revision];
const snapshot = (scope: number, items: BriefReference[]) => key("snapshot", scope, items.map(handle));
function schedules(journal: Journal, at: string) {
  const auth = journal.db.auth;
  const coverage = journal.coverage();
  const permitted = auth.bindings.filter(
    (b) =>
      b.category === "calendar" &&
      !auth.selection.paused?.includes(b.source) &&
      coverage.some(
        (c) =>
          c.source === b.source &&
          c.status === "complete" &&
          !c.next &&
          !c.gaps.length &&
          Date.parse(c.until) <= date(at) &&
          Date.parse(c.until) > date(at) - day * 7
      )
  );
  if (!permitted.length) return [];
  const busyOnly = new Set(
    permitted
      .filter((b) => b.localOnly || auth.selection.busyCalendarIds?.includes(b.account))
      .map((b) => b.source)
  );
  return journal.db
    .items<StoredOriginal>(
      "SELECT data FROM originals WHERE active=1 AND " +
        "source IN (SELECT value FROM json_each(?)) AND occurred BETWEEN ? AND ?",
      JSON.stringify(permitted.map((b) => b.source)),
      date(windowStart(at)),
      date(at)
    )
    .map((o) => (busyOnly.has(o.source) ? { ...o, title: "忙碌", text: "" } : o));
}

// Only local time constraints enter the conflict check. Never project owner
// task identifiers, domains, titles or notes into a brief or its read markers.
function manualDeadlines(journal: Journal, now: number) {
  const due: string[] = [];
  const rows = journal.db.sql.prepare(`SELECT json_extract(data,'$.dueAt') due,
    json_extract(data,'$.snooze') snooze, json_extract(data,'$.createdAt') created,
    json_extract(data,'$.updatedAt') updated FROM personal
    WHERE json_extract(data,'$.status')='pending' AND json_type(data,'$.dueAt')='text'`);
  for (const row of rows.iterate()) {
    if (
      typeof row.due === "string" &&
      Date.parse(String(row.created)) <= now &&
      Date.parse(String(row.updated)) <= now &&
      (row.snooze === null || Date.parse(String(row.snooze)) <= now)
    )
      due.push(row.due);
  }
  return due;
}

export function occupiedProposals(journal: Journal) {
  const pending = journal.db.items<AmendmentAttempt & { grant: number; expiresAt: string; seal: string }>(
    "SELECT value AS data FROM meta WHERE id GLOB 'delivery:*' AND (json_extract(value,'$.nonce') IS NOT NULL OR " +
      "json_extract(value,'$.status') IN ('authorized','attempting','accepted','unknown','verified'))"
  );
  const revision = journal.db.auth.revision;
  // Reads of the brief can precede the next receipt-list refresh. An old, unused
  // signature cannot hide a newer edit. A claim survives across revisions except
  // for a separately authored reply after the writer confirmed no submission.
  return new Set(
    pending
      .filter((r) =>
        r.nonce
          ? !amendedRevision(journal, r)
          : r.status !== "authorized" ||
            (r.grant === revision &&
              Date.parse(r.expiresAt) > journal.now() &&
              currentDeliveryPreview(journal, r.item, r.seal))
      )
      .map((r) => key(r.item.id, r.item.proposal))
  );
}
export function briefProjection(journal: Journal, documents: CoreDocument[], at: string) {
  const auth = journal.db.auth;
  const state = read(journal);
  const now = date(at);
  const itemId = briefSignal(auth);
  const unread = (id: string) => !state.index[id]?.read;
  const alerts: string[] = [];
  const occupied = occupiedProposals(journal);
  const manual = manualMatches(journal.db, documents);
  const items: BriefItem[] = [],
    later: CoreBrief["later"] = [],
    changes: BriefChange[] = [];
  const active: CoreDocument[] = [];
  const timing = new Map<BriefItem, ReturnType<typeof proposalTiming>>();
  const withheld = new Set<string>();
  for (const doc of documents) {
    if (
      doc.status !== "current" ||
      windowState(doc, now) !== "current" ||
      doc.evidence.some(
        (e) =>
          auth.selection.paused?.includes(e.source) ||
          !auth.bindings.some(
            (b) =>
              b.source === e.source &&
              b.domain === doc.domain &&
              !b.localOnly &&
              !(b.category === "calendar" && auth.selection.busyCalendarIds?.includes(b.account))
          )
      )
    )
      continue;
    const { revision, domain, title } = doc;
    const risk = !!doc.risk || doc.proposals.some((p) => !!p.risk);
    const proposals = doc.proposals.filter((p) => {
      if (p.state === "changed") return false;
      if (!manual.has(p.id) && !occupied.has(key(doc.id, p.id))) return true;
      withheld.add(p.id);
      return false;
    });
    if (!proposals.length) {
      if (doc.proposals.length || !doc.conclusion || doc.pendingStage || date(doc.createdAt) < now - 7 * day)
        continue;
      const facts = doc.evidence.filter((e) =>
        ["correction", "change", "result", "decision", "appointment"].includes(e.type)
      );
      if (!facts.length) continue;
      const id = key("change", doc.id, facts.map((f) => key(f.quote, f.effective)).sort());
      changes.push({
        id,
        matter: doc.id,
        revision,
        title,
        detail: compact(doc.conclusion),
        domain,
        risk,
        unread: unread(id),
      });
      continue;
    }
    for (const group of dutyGroups(proposals)) {
      const [lead] = group;
      const id = itemId(doc, group);
      const marker = state.index[id];
      const item: BriefItem = {
        id,
        matter: doc.id,
        revision,
        title,
        domain,
        priority: lead.priority,
        risk,
        proposal: lead.id,
        due: lead.due,
        detail: compact(dutyTitle(doc, group) || lead.why),
        unread: unread(id),
      };
      if (waiting(marker, now)) {
        later.push({ ...item, until: marker?.until ? iso(marker.until) : undefined });
        group.forEach((p) => withheld.add(p.id));
        continue;
      }
      // Share the duty's attention marker across its previews. The actual IDs
      // remain on actionable items and hold lists, never on a conflict marker.
      active.push({ ...doc, proposals: group.map((p) => ({ ...p, id })) });
      const slot = proposalTiming(doc, lead);
      timing.set(item, slot);
      items.push(item);
      // A long lead time changes when to start, never the actual deadline. Surface the
      // duty in the brief immediately, but leave its single alert until preparation is due.
      const planned = slot.lead > 0 && Number.isFinite(slot.start);
      const timely = planned
        ? slot.start <= now + day && slot.due > now
        : date(doc.createdAt) > now - 7 * day;
      if (
        item.priority !== "normal" &&
        item.unread &&
        !marker?.alert &&
        !doc.pendingStage &&
        doc.author === "model" &&
        timely
      )
        alerts.push(id);
    }
  }
  // Do not drop a review as soon as the panel marks it read. Its read ID stays
  // stable while open. It leaves on expiry or when the underlying proof changes.
  for (const review of deadlineReviews(journal, at, itemId, (id) => !!waiting(state.index[id], now))) {
    changes.push({ ...review, unread: unread(review.id) });
  }
  items.sort((a, b) => compareTiming(timing.get(a)!, timing.get(b)!) || a.matter.localeCompare(b.matter));
  const calendar = schedules(journal, at);
  const conflicts = calendarConflicts(calendar, active, at, manualDeadlines(journal, now)).map(
    ({ proposalIds: _, quiet, ...issue }) => {
      if (!quiet && issue.priority !== "normal" && unread(issue.id) && !state.index[issue.id]?.alert)
        alerts.push(issue.id);
      return { ...issue, unread: unread(issue.id) };
    }
  );
  const recent = state.alerts.filter((time) => time > now - day);
  const notify =
    !!auth.selection.automation?.notifications &&
    backgroundAllowed(auth) &&
    !!alerts.length &&
    (state.retryAfter ?? 0) <= now &&
    recent.length < 2 &&
    recent.every((time) => now - time >= 3 * 3600000) &&
    journal.latest()?.status !== "running";
  const id = snapshot(auth.revision, items);
  const readId = key(
    id,
    changes.map(handle),
    conflicts.map((c) => [c.id, c.priority])
  );
  const brief: CoreBrief = { id, readId, scope: auth.revision, items, later, changes, conflicts, notify };
  const aside =
    !conflicts.some((c) => c.priority !== "normal") &&
    briefAside(journal, documents, items, calendar, state.asides ?? [], now);
  if (aside) brief.aside = aside;
  return { brief, alerts, withheld };
}

export function buildBrief(journal: Journal, documents: CoreDocument[], at: string): CoreBrief {
  return briefProjection(journal, documents, at).brief;
}

export function claimNotice(journal: Journal, documents: CoreDocument[], version: string, token?: string) {
  return journal.db.tx(() => {
    const now = journal.now();
    const { brief, alerts } = briefProjection(journal, documents, iso(now));
    if (brief.readId !== version || !brief.notify) return 0;
    const state = read(journal);
    state.alerts.push(now);
    state.pending = token ? { token, at: now, items: alerts } : undefined;
    for (const id of alerts) state.index[id] = { ...state.index[id], alert: true, at: now };
    write(journal, state, now);
    return alerts.length;
  });
}

/** Release only a known display failure. No acknowledgement or a process crash is
 * ambiguous: keep the cooldown. A late failure cannot unlock a newer reservation. */
export function noticeFailed(journal: Journal, token: string) {
  journal.db.tx(() => {
    const now = journal.now(),
      state = read(journal),
      pending = state.pending;
    if (
      !pending ||
      token !== pending.token ||
      state.alerts.at(-1) !== pending.at ||
      now < pending.at ||
      now - pending.at >= 60000
    )
      return;
    state.alerts.pop();
    for (const id of pending.items) {
      const entry = state.index[id];
      if (entry) delete entry.alert;
    }
    delete state.pending;
    state.retryAfter = now + 15 * 60000;
    write(journal, state, now);
  });
}

const id = z.string().min(1).max(256);
const reference = z.strictObject({ id, matter: id, revision: z.number().int().positive() });
const command = z.discriminatedUnion("op", [
  z.strictObject({
    op: z.literal("seen"),
    id,
    section: z.enum(["visible", "changes"]).optional(),
    aside: id.optional(),
  }),
  z.strictObject({ op: z.literal("restore"), item: reference }),
  z.strictObject({
    op: z.literal("arrange"),
    instruction: z.string().trim().min(1).max(4000),
    snapshot: z.strictObject({
      id,
      scope: z.number().int().nonnegative(),
      items: z.array(reference).min(1).max(2000),
    }),
  }),
]);

function position(text: string) {
  if (/^\d+$/.test(text)) return Number(text);
  const digits = "零一二三四五六七八九";
  if (!text.includes("十")) return digits.indexOf(text);
  const [ten, one] = text.split("十");
  return (ten ? digits.indexOf(ten) : 1) * 10 + (one ? digits.indexOf(one) : 0);
}
type Intent = "later" | "ignore" | "review";
function parseInstruction(text: string, size: number) {
  // Only unambiguous, reversible changes affect this local view. Everything else remains a draft.
  const choices = new Map<number, Intent>();
  let rest: Intent | undefined;
  const unclear: number[] = [];
  const parts = text
    .trim()
    .replace(/[。.!！]+$/, "")
    .split(/[,，;；。\n]/)
    .map((v) => v.replace(/\s/g, ""))
    .filter(Boolean);
  if (!parts.length) return;
  for (const part of parts) {
    const match =
      /^(?:把|将)?(全部|所有|其余|其他|剩下的|第?(?:[1-9]\d{0,3}|[一二三四五六七八九]?十[一二三四五六七八九]?|[一二三四五六七八九]))(?:的)?(?:事项|项|条|件)?(?:都)?(?:先)?(暂缓(?:一天)?|搁置(?:一天)?|延后一天|忽略|按建议处理|按建议准备|交给AI|帮我准备)$/.exec(
        part
      );
    if (!match) {
      // A clause with a single explicit ordinal can travel to review on its own.
      // Unscoped conditions, lists and cross-references must never apply a partial command.
      const single =
        /^第([1-9]\d{0,3}|[一二三四五六七八九]?十[一二三四五六七八九]?|[一二三四五六七八九])(?:事项|项|条|件)(.+)$/.exec(
          part
        );
      if (
        !single ||
        /第|、|其余|其他|全部|所有|剩下|如果|假如|除非|否则|要是|只要|一旦|[“”"「」『』]|(?:\d|[一二三四五六七八九十])(?:项|条|件)/.test(
          single[2]
        )
      )
        return;
      const i = position(single[1]);
      check(i >= 1 && i <= size && !choices.has(i), "编号不在本次简报中或安排重复，请核对");
      unclear.push(i);
      choices.set(i, "review");
      continue;
    }
    const intent: Intent =
      match[2] === "忽略"
        ? "ignore"
        : includesAnyTerm(match[2], ["暂缓", "搁置", "延后"])
          ? "later"
          : "review";
    if (/^全|^所有|^其|^剩/.test(match[1])) {
      check(!rest, "请确认其余事项只安排一次");
      rest = intent;
    } else {
      const i = position(match[1].replace(/^第/, ""));
      check(i >= 1 && i <= size && !choices.has(i), "编号不在本次简报中或安排重复，请核对");
      choices.set(i, intent);
    }
  }
  if (rest) for (let i = 1; i <= size; i++) if (!choices.has(i)) choices.set(i, rest);
  return { choices, unclear };
}

export function arrangeBrief(journal: Journal, documents: CoreDocument[], value: BriefCommand): BriefReply {
  const input = command.parse(value);
  return journal.db.tx(() => {
    const now = journal.now();
    const state = read(journal);
    const brief = buildBrief(journal, documents, iso(now));
    const reply: BriefReply = { held: [], skipped: [], references: [] };
    if (input.op === "seen") {
      // A card opened while an update is landing never marks newly arrived items as read.
      if (brief.readId !== input.id) return reply;
      // Claim once in the same transaction as the existing foreground read. A
      // passive refresh, a second window or a stale panel cannot create a prompt.
      if (
        input.section === "visible" &&
        input.aside &&
        brief.aside?.id === input.aside &&
        brief.items.some((i) => i.id === brief.aside?.item && i.unread) &&
        !(state.asides ?? []).some(
          (a) => (a.id === input.aside && now - a.at < 90 * day) || now - a.at < 7 * day
        )
      ) {
        state.asides = [{ id: input.aside, at: now }, ...(state.asides ?? [])];
        reply.offered = input.aside;
      }
      const displayed = input.section === "changes" ? brief.changes : [...brief.items, ...brief.conflicts];
      for (const { id } of displayed) state.index[id] = { ...state.index[id], read: true, at: now };
    } else if (input.op === "restore") {
      const item = brief.later.find(
        (i) => i.id === input.item.id && i.matter === input.item.matter && i.revision === input.item.revision
      );
      check(item, "该事项已改变，请刷新简报");
      state.index[item.id] = { read: true, at: now };
    } else {
      const original = input.snapshot;
      check(
        original.scope === brief.scope && original.id === snapshot(original.scope, original.items),
        "简报的范围或顺序已改变，请重新核对"
      );
      const parsed = parseInstruction(input.instruction, original.items.length);
      if (!parsed) reply.note = "保留原指令供对话理解，未更改待办";
      else if (parsed.unclear.length)
        reply.note = "第 " + parsed.unclear.join("、") + " 项保留原话供对话理解";
      for (const [index, item] of original.items.entries()) {
        const position = index + 1;
        const choice = parsed ? parsed.choices.get(position) : "review";
        if (!choice) continue;
        const current = brief.items.find(
          (c) => c.matter === item.matter && c.id === item.id && c.revision === item.revision
        );
        if (!current) {
          reply.skipped.push(position);
          continue;
        }
        if (choice === "review") reply.references.push({ ...item, position });
        else {
          state.index[item.id] = {
            hold: choice,
            at: now,
            read: true,
            until: choice === "later" ? now + day : undefined,
          };
          reply.held.push(position);
        }
      }
    }
    write(journal, state, now);
    return reply;
  });
}
