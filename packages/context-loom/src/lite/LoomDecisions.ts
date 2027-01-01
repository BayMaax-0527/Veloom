import { commitMemory } from "./LoomMemory.js";

export { repairBatchAssertions, repairMemoryEvidence } from "./LoomMemory.js";

import type { LiteCitation, LiteDomain } from "@veloom/shared/LoomLite.js";
import { z } from "zod";
import { check, key } from "../core/Contracts.js";
import type { LoomEvidenceScope } from "./LoomEvidenceScope.js";
import {
  computeGroupSettlingWindow,
  findTwinActiveWork,
  getSettling,
  nextDigestAnchorMs,
  type SettlingSteps,
  verifyWorkAttribution,
} from "./LoomInterruptibility.js";
import type { LoomLiteDb } from "./LoomLiteDb.js";
import { resolveNotificationTupleFromWorkInput, shouldDowngradeToDigest } from "./LoomPreference.js";
import type { LiteSearchDetailedResult } from "./LoomSearch.js";
import type { LoomTurnSearchCache } from "./LoomSearchQuery.js";
import { setting } from "./LoomSettings.js";
import {
  type Card,
  currentCard,
  type Fact,
  getWork,
  handEdits,
  nextCheck,
  type Original,
  original,
  permitted,
  refreshUnread,
  refsOf,
  scheduleDue,
  sensitivityNotes,
  steps,
  type Work,
} from "./LoomWork.js";
import { scheduleDownstreamRecheck, validateWaitingLink } from "./LoomWorkWaiting.js";
import { researchFields } from "./ResearchContract.js";

const id = z.string().min(1).max(128),
  text = z.string().trim().min(1).max(3000);
const refs = z
  .array(z.object({ originalId: id, quote: z.string().max(1000).nullish() }))
  .max(24)
  .default([]);
const moment = z
  .union([
    z.iso.datetime({ offset: true }),
    z.iso.date().transform((s) => new Date(s + "T09:00:00").toISOString()),
  ])
  .nullish();
const dueMoment = z.union([z.iso.datetime({ offset: true }), z.iso.date()]).nullish();
const effective = z
  .union([
    z.iso.datetime({ offset: true }),
    z.iso.date().transform((s) => new Date(s + "T00:00:00").toISOString()),
  ])
  .nullish();
const bareDateRe = /^\d{4}-\d{2}-\d{2}$/;
function safeTimeZone(candidate?: string | null, fallback?: string | null): string {
  for (const tz of [candidate, fallback, Intl.DateTimeFormat().resolvedOptions().timeZone, "UTC"]) {
    if (!tz) continue;
    try {
      new Intl.DateTimeFormat("zh-CN", { timeZone: tz });
      return tz;
    } catch {
      // Ignore invalid non-IANA timezone labels produced by models.
    }
  }
  return "UTC";
}
const memory = z.object({
  op: z.enum(["add", "update", "correct", "withdraw"]).default("add"),
  factKind: z.enum(["constraint", "decision", "event", "preference", "hypothesis"]),
  basisKind: z.enum(["owner", "evidence", "inferred"]).default("evidence"),
  topicKey: text,
  narrative: text,
  tagsText: z.string().max(500).nullish(),
  scopeTarget: id.nullish(),
  supersessionKey: z.string().max(300).nullish(),
  previousFactId: id.nullish(),
  verifyAt: moment,
  outcome: z.enum(["supported", "mistake", "changed", "prevented", "unknown", "missed"]).nullish(),
  changeNotice: text.nullish(),
  validFrom: effective,
  invalidAt: effective,
  citations: refs,
});
// A boolean flag still carries the model's disclosure decision. Never render
// a bare "true", or let a missing explanation suppress the warning.
export const sensitivity = (limit: number) =>
  z
    .union([
      z.string().trim().max(limit),
      z.boolean().transform((v) => (v ? "可能包含敏感信息，请核对外发范围。" : undefined)),
    ])
    .nullish();
const work = z.object({
  op: z.enum(["upsert", "update", "add"]).default("upsert"),
  existingWorkId: id.nullish(),
  itemKind: z.enum(["owner_todo", "awaiting_other", "standing_watch"]),
  progressState: z.enum(["open", "acknowledged", "in_progress", "done", "cancelled"]),
  topicKey: z.string().max(300).nullish(),
  counterpartyRef: id.nullish(),
  fileRef: id.nullish(),
  title: text,
  progressNote: z.string().max(1600).nullish(),
  dueAt: dueMoment,
  dueText: z.string().max(200).nullish(),
  timeZone: z.string().max(100).nullish(),
  citations: refs,
  factRefs: z.array(id).max(16).nullish(),
  checkAt: moment,
  endAt: moment,
  watch: z
    .object({
      originalId: id,
      by: z.enum(["object", "thread", "source"]),
      until: z.iso.datetime({ offset: true }),
    })
    .nullish(),
  condition: z.string().max(500).nullish(),
  waitingOnWorkId: id.nullish(),
  waitingCondition: z.string().trim().max(300).nullish(),
  attribution: z
    .enum([
      "direct_request",
      "owner_commitment",
      "role_or_project_mandate",
      "deadline_or_impact_risk",
      "info_only",
    ])
    .nullish(),
  sensitive: sensitivity(300),
});
const decision = z.object({
  workIndex: z.number().int().min(0),
  notify: z.object({
    when: z.enum(["now", "next_digest", "later", "never"]),
    at: moment,
    quietOverride: z.boolean().optional(),
    urgency: z.enum(["normal", "urgent"]).default("normal"),
    reason: z.string().max(800).nullish(),
  }),
  prepare: z.object({
    when: z.enum(["now", "later", "never"]),
    at: moment,
    neededFacets: z
      .array(z.enum(["advice", "filePlans", "replyDrafts"]))
      .max(3)
      .default([]),
  }),
});
export const decisions = z.object({
  ...researchFields,
  memoryOps: z.array(memory).max(100).default([]),
  workOps: z.array(work).max(64).default([]),
  workDecisions: z.array(decision).max(64).default([]),
  answer: z.string().max(12000).nullish(),
  setting: setting.nullish(),
  factRefs: z.array(id).max(30).default([]),
  citations: refs,
  lookup: z.array(id).default([]),
  readMore: z.array(z.object({ id, offset: z.number().int().nonnegative().default(0) })).default([]),
  readingNote: z.string().max(2400).nullish(),
  foregroundRefs: z.array(id).optional(),
  challenge: z.string().max(800).nullish(),
  supplement: z.unknown().optional(),
  quietOverride: z.boolean().optional(),
  alertWindow: z.iso.datetime({ offset: true }).nullish(),
  alert: z.string().max(1200).nullish(),
});
export type Outcome = z.infer<typeof decisions>;
export interface Context {
  domain: LiteDomain;
  now: number;
  owner?: string;
  digestTime?: string;
  os: Original[];
  facts: Fact[];
  works: Work[];
  pending: Original[];
  user?: string;
  directory?: Original[];
  partialRead?: boolean;
  reviewIncomplete?: boolean;
  shownWorks?: number;
  shownFacts?: number;
  shownOriginals?: number;
  shownText?: string[][];
  evidenceScope?: LoomEvidenceScope;
  searchCache?: LoomTurnSearchCache<LiteSearchDetailedResult>;
  priorityRuleCount?: number;
  omittedRuleCount?: number;
  omittedRuleTopics?: string[];
  evidenceIssue?: string;
  review?: unknown;
  events?: unknown;
}
export function byRef<T>(items: T[], prefix: string, k: string, shown = items.length) {
  const n = Number(k.slice(1));
  const match = items[n - 1];
  check(k === prefix + n && Number.isInteger(n) && n <= shown && match, "模型引用的编号不在本次材料中");
  return match;
}
export function shownOriginalByRef(ctx: Context, ref: string): Original {
  const o = byRef(ctx.os, "O", ref, ctx.shownOriginals);
  if (ctx.evidenceScope) ctx.evidenceScope.assertOriginalShown(ref, o);
  return o;
}
export function shownFactByRef(ctx: Context, ref: string): Fact {
  const f = byRef(ctx.facts, "F", ref, ctx.shownFacts);
  if (ctx.evidenceScope) ctx.evidenceScope.assertFactShown(ref, f);
  return f;
}
export function shownWorkByRef(ctx: Context, ref: string): Work {
  const w = byRef(ctx.works, "W", ref, ctx.shownWorks);
  if (ctx.evidenceScope) ctx.evidenceScope.assertWorkShown(ref, w);
  return w;
}
export function collectRefs(ctx: Context, list: z.infer<typeof refs>, facts: string[] = []): LiteCitation[] {
  const items: LiteCitation[] = [];
  for (const r of list) {
    const o = shownOriginalByRef(ctx, r.originalId);
    const quote = r.quote?.trim();
    const quoteValid = quote
      ? ctx.evidenceScope
        ? ctx.evidenceScope.isQuoteInShownOriginal(r.originalId, o, quote)
        : o.raw_text.includes(quote) || o.title.includes(quote)
      : false;
    items.push({
      originalId: o.original_id,
      ...(quote && quoteValid ? { quote } : {}),
    });
  }
  for (const ref of facts) {
    const f = shownFactByRef(ctx, ref);
    for (const r of refsOf(f)) items.push({ ...r, factId: f.fact_id });
  }
  return uniqueRefs(items);
}
export function uniqueRefs(items: LiteCitation[]) {
  const map = new Map<string, LiteCitation>();
  for (const ref of items) {
    if (!ref.originalId) continue;
    const id = key(ref.originalId, ref.factId);
    const prior = map.get(id);
    if (!prior || ref.quote || ("use" in prior && !("use" in ref))) map.set(id, ref);
  }
  return [...map.values()];
}
const time = (s?: string | null) => (s == null ? undefined : Date.parse(s));
export function commitDecisions(store: LoomLiteDb, ctx: Context, out: Outcome) {
  const { db } = store;
  const { now, domain } = ctx;
  const external = ctx.evidenceScope?.external ?? true;
  const changes: string[] = [];
  store.tx(() => {
    for (const o of ctx.pending) {
      const live = original(db, o.original_id, domain, external);
      check(
        live &&
          live.active === o.active &&
          live.ingest_status === "pending" &&
          live.version_stamp === o.version_stamp,
        "原件已变化，请刷新"
      );
    }
    for (const o of ctx.os)
      check(original(db, o.original_id, domain, external)?.active === o.active, "原件已变化或读取授权已失效");
    for (const d of out.workDecisions) check(d.workIndex < out.workOps.length, "准备或提醒指向不存在的工作");
    // Snapshot user edits after checking the live revision and before memory
    // changes in this same transaction retire the old work/card.
    const cards = new Map<string, Card>();
    const touchedWorkIds = new Set<string>();
    for (const item of out.workOps) {
      if (!item.existingWorkId) continue;
      const w = shownWorkByRef(ctx, item.existingWorkId);
      check(getWork(db, w.work_id)?.revision === w.revision, "工作在处理时已更新");
      touchedWorkIds.add(w.work_id);
      const card = currentCard(db, w.work_id);
      if (card && card.work_revision === w.revision) cards.set(w.work_id, card);
    }
    commitMemory(store, ctx, out, collectRefs);
    for (const [i, item] of out.workOps.entries()) {
      const referenced = item.existingWorkId ? shownWorkByRef(ctx, item.existingWorkId) : undefined;
      let old = referenced ? getWork(db, referenced.work_id) : undefined;
      check(!referenced || (old && permitted(db, old, external)), "工作已变更或超出本次授权");
      if (old && !ctx.user && ["done", "cancelled"].includes(old.progress_state)) continue;
      const fresh = collectRefs(ctx, item.citations, item.factRefs ?? []);
      check(fresh.length > 0, "工作缺少可核对的依据");
      const cited = ctx.os.filter((o) => fresh.some((r) => r.originalId === o.original_id));
      const citedFacts = (item.factRefs ?? []).map((ref) => shownFactByRef(ctx, ref));
      const point = item.counterpartyRef
        ? shownOriginalByRef(ctx, item.counterpartyRef)
        : cited.find((o) => o.active && o.origin_class !== "owner" && o.category !== "workspace");
      const file = item.fileRef ? shownOriginalByRef(ctx, item.fileRef) : undefined;
      if (file) check(file.active && file.category === "workspace", "文件版本已失效");
      if (item.counterpartyRef) check(point?.active, "沟通对象的依据已失效");
      if (!["done", "cancelled"].includes(item.progressState))
        check(
          fresh.some((ref) => original(db, ref.originalId, domain, external)?.active),
          "不能仅根据失效版本执行工作"
        );
      if (!old && !ctx.user && !["done", "cancelled"].includes(item.progressState)) {
        const attributionVerdict = verifyWorkAttribution({
          db,
          domain,
          attribution: item.attribution,
          itemKind: item.itemKind,
          isExistingWork: false,
          isForegroundUserTurn: false,
          ownerName: ctx.owner,
          citedOriginals: cited,
          citedFacts,
        });
        if (!attributionVerdict.allow) continue;
        const twin = findTwinActiveWork(
          db,
          domain,
          {
            itemKind: item.itemKind,
            title: item.title,
            topicKey: item.topicKey,
            counterpartyId: point?.actor_id,
            threadKey: point?.thread_key,
          },
          touchedWorkIds
        );
        if (twin) {
          old = twin;
          const twinCard = currentCard(db, twin.work_id);
          if (twinCard && twinCard.work_revision === twin.revision) cards.set(twin.work_id, twinCard);
        }
      }
      const prev = (old ? steps(old) : {}) as SettlingSteps;
      const priorRefs = old
        ? refsOf(old).filter((r) => {
            const current = original(db, r.originalId, domain, external);
            if (!current?.active) return false;
            if (!r.factId) return true;
            return !!db
              .prepare(
                "SELECT 1 FROM narrative_facts WHERE fact_id=? AND recorded_until IS NULL AND valid_from<=? AND (invalid_at IS NULL OR invalid_at>?)"
              )
              .get(r.factId, now, now);
          })
        : [];
      const refs = uniqueRefs([
        ...priorRefs,
        ...[file, point].flatMap((o) => (o ? [{ originalId: o.original_id }] : [])),
        ...fresh,
      ]);
      const id = old?.work_id ?? key(domain, "work", fresh.map((r) => r.originalId).sort(), i);
      if (!old && getWork(db, id)) continue;
      touchedWorkIds.add(id);
      if (!old && ctx.pending.some((o) => o.category === "agent_decision" && o.ingest_status === "pending"))
        continue;
      if (!old && ["done", "cancelled"].includes(item.progressState)) continue;
      const bareDueDate = typeof item.dueAt === "string" && bareDateRe.test(item.dueAt) ? item.dueAt : null;
      const due =
        prev.ownerDue && !ctx.user
          ? (old?.due_at ?? null)
          : item.dueAt === undefined && item.dueText === undefined
            ? (old?.due_at ?? null)
            : bareDueDate
              ? null
              : (time(item.dueAt) ?? null);
      const zone = safeTimeZone(item.timeZone, old?.time_zone);
      const title = old && (old.origin === "manual" || prev.ownerTitle) && !ctx.user ? old.title : item.title;
      const change = out.workDecisions.find((d) => d.workIndex === i);
      const endAt =
        !ctx.user && prev.userSchedule && prev.endAt
          ? prev.endAt
          : item.endAt === null
            ? undefined
            : (time(item.endAt) ?? prev.endAt);
      if (
        !ctx.user &&
        old &&
        old.item_kind === "standing_watch" &&
        endAt &&
        endAt <= now &&
        prev.userSchedule
      )
        item.progressState = "done";
      const plan = time(item.checkAt);
      const checkAt = plan && plan > now ? plan : scheduleDue(due, now);
      const s: SettlingSteps = {
        ...prev,
        condition: item.condition ?? prev.condition,
        invalidated: undefined,
        userSchedule: prev.userSchedule || !!ctx.user,
        endAt,
        interim:
          item.itemKind === "standing_watch" && !ctx.user && !prev.userSchedule && old?.origin !== "manual",
        checkAt: endAt && endAt > now ? Math.min(endAt, checkAt ?? Infinity) : checkAt,
        sensitive: sensitivityNotes(prev.sensitive, item.sensitive),
      };
      if (item.waitingOnWorkId === null) {
        // Explicit clearing requires fresh citations in this turn (already verified fresh.length > 0).
        s.waitingOnWorkId = undefined;
        s.waitingCondition = undefined;
        s.waitingRef = undefined;
      } else if (typeof item.waitingOnWorkId === "string") {
        const upstreamRef = shownWorkByRef(ctx, item.waitingOnWorkId);
        const validatedUpstream = validateWaitingLink(db, { work_id: id, domain }, upstreamRef.work_id, true);
        s.waitingOnWorkId = validatedUpstream.work_id;
        s.waitingCondition = item.waitingCondition ?? prev.waitingCondition;
        s.waitingRef = fresh[0];
      } else if (item.waitingCondition !== undefined && s.waitingOnWorkId) {
        s.waitingCondition = item.waitingCondition ?? undefined;
      }
      if (item.watch === null || (s.watch && s.watch.until <= now)) s.watch = undefined;
      if (item.watch) {
        const target = shownOriginalByRef(ctx, item.watch.originalId);
        const until = Math.min(Date.parse(item.watch.until), endAt ?? Infinity);
        if (
          until > now &&
          target.active &&
          target.category !== "agent_decision" &&
          target.category !== "temporary" &&
          (item.watch.by !== "thread" || target.thread_key)
        ) {
          s.watch = {
            source: target.source_id,
            object: item.watch.by === "object" ? target.external_object : undefined,
            thread: item.watch.by === "thread" ? target.thread_key : undefined,
            until,
          };
          s.checkAt = Math.min(s.checkAt ?? Infinity, until);
        }
      }
      const same =
        old &&
        old.progress_state === item.progressState &&
        old.due_at === due &&
        old.item_kind === item.itemKind;
      const terminal = ["done", "cancelled"].includes(item.progressState);
      if (change) {
        const { notify, prepare } = change;
        s.reason = notify.when === "never" ? undefined : notify.reason || undefined;
        s.urgent = notify.urgency === "urgent";
        s.quietOverride = s.urgent && notify.quietOverride === true;
        let effectiveWhen = notify.when;
        if (!ctx.user && !s.urgent && effectiveWhen === "now") {
          const notifTuple = resolveNotificationTupleFromWorkInput(domain, {
            topicKey: item.topicKey || old?.topic_key,
            title,
            counterpartyId: point?.actor_id || old?.counterparty_id,
            threadKey: point?.thread_key || old?.thread_key,
            citedOriginals: cited,
          });
          const downgrade = shouldDowngradeToDigest(db, notifTuple?.tuple, now);
          if (downgrade.downgrade) {
            effectiveWhen = "next_digest";
            s.preference = downgrade.factId;
          }
        }
        s.notifyAt =
          effectiveWhen === "never"
            ? undefined
            : effectiveWhen === "now" || (effectiveWhen === "next_digest" && ctx.digestTime)
              ? now
              : (time(notify.at) ?? (effectiveWhen === "next_digest" ? nextDigestAnchorMs(now) : checkAt));
        s.prepareAt =
          prepare.when === "never" ? undefined : prepare.when === "now" ? now : (time(prepare.at) ?? checkAt);
        s.facets = prepare.neededFacets;
        s.retry = 0;
      }
      const prevSettling = old ? getSettling(old) : undefined;
      if (prevSettling) {
        if (terminal || ctx.user || prevSettling.until <= now) {
          delete s.settling;
        } else if (
          cited.some((o) => o.origin_class === "direct") ||
          s.urgent ||
          (due != null && due - now <= 3 * 3600_000)
        ) {
          // Direct `@` mention, urgent escalation, or near-deadline (<= 3h) during settling immediately clears settling and promotes notification/prep!
          delete s.settling;
          s.notifyAt = now;
          s.prepareAt = now;
        } else {
          s.settling = prevSettling;
          s.checkAt = Math.min(s.checkAt ?? Infinity, prevSettling.until);
          if (s.notifyAt != null && s.notifyAt < prevSettling.until) s.notifyAt = prevSettling.until;
          if (s.prepareAt != null && s.prepareAt < prevSettling.until) s.prepareAt = prevSettling.until;
        }
      } else if (
        !old &&
        !ctx.user &&
        !terminal &&
        !s.condition &&
        !s.watch &&
        change &&
        change.notify.when !== "never"
      ) {
        const settling = computeGroupSettlingWindow({
          db,
          domain,
          now,
          itemKind: item.itemKind,
          isUrgent: Boolean(s.urgent),
          dueAt: due,
          title,
          topicKey: item.topicKey || "",
          citedOriginals: cited,
          contextOriginals: ctx.os,
        });
        if (settling) {
          s.settling = settling;
          s.checkAt = settling.until;
          if (s.notifyAt != null && s.notifyAt < settling.until) s.notifyAt = settling.until;
          if (s.prepareAt != null && s.prepareAt < settling.until) s.prepareAt = settling.until;
        }
      }
      if (s.condition && s.notifyAt !== undefined && s.notifyAt > now) {
        s.checkAt = Math.min(s.checkAt ?? Infinity, s.notifyAt);
        s.notifyAt = undefined;
      }
      if (s.condition && item.condition === null) {
        s.condition = undefined;
        s.checkAt = scheduleDue(due, now);
      }
      if (ctx.user && (change || item.dueAt !== undefined || item.condition !== undefined)) {
        if (!change && s.alarmAt != null && s.notifyAt === s.alarmAt) s.notifyAt = undefined;
        s.alarmAt =
          change?.notify.when === "later" && !s.condition && s.notifyAt != null && s.notifyAt > now
            ? s.notifyAt
            : undefined;
      } else if (!ctx.user && prev.alarmAt != null && !prev.condition && !prev.invalidated) {
        s.alarmAt = s.notifyAt = prev.alarmAt;
        s.condition = undefined;
        s.reason = prev.reason;
      }
      if (ctx.user && s.prepareAt != null) s.requested = ctx.user;
      if (terminal) {
        delete s.settling;
        s.alarmAt = undefined;
        s.watch = undefined;
        s.notifyAt = undefined;
        s.checkAt = undefined;
        s.prepareAt = undefined;
      }
      // No receipt is created by an inference. Each executable version must be reviewed separately.
      const vals = [
        item.itemKind,
        item.progressState,
        title,
        item.topicKey || old?.topic_key || "",
        point?.actor_id || old?.counterparty_id || "",
        point?.actor_name || old?.counterparty_name || "",
        point?.thread_key || old?.thread_key || "",
        file?.locator || old?.target_file_path || "",
        due,
        prev.ownerDue && !ctx.user
          ? (old?.due_text ?? "")
          : (item.dueText ?? bareDueDate ?? (item.dueAt === undefined ? (old?.due_text ?? "") : "")),
        zone,
        nextCheck(s),
        JSON.stringify(s),
        prev.ownerNote && !ctx.user
          ? (old?.progress_note ?? "")
          : (item.progressNote ?? old?.progress_note ?? ""),
        same ? (old?.notify_count ?? 0) : 0,
        same ? (old?.last_notified_at ?? null) : null,
        JSON.stringify(refs),
        fresh[0].originalId,
        now,
      ];
      if (old) {
        const published =
          currentCard(db, id) ??
          cards.get(id) ??
          (prev.invalidated
            ? (db
                .prepare(
                  "SELECT * FROM work_cards WHERE rowid=(SELECT max(rowid) FROM work_cards WHERE work_id=?) AND card_state='superseded'"
                )
                .get(id) as unknown as Card | undefined)
            : undefined);
        const edits =
          published && permitted(db, published, false)
            ? handEdits(JSON.parse(published.facets_json))
            : undefined;
        db.prepare(
          "UPDATE work_items SET revision=revision+1,item_kind=?,progress_state=?,title=?,topic_key=?,counterparty_id=?,counterparty_name=?,thread_key=?,target_file_path=?,due_at=?,due_text=?,time_zone=?,next_check_at=?,next_steps_json=?,progress_note=?,notify_count=?,last_notified_at=?,citations_json=?,evidence_orig_id=?,updated_at=? WHERE work_id=?"
        ).run(...vals, id);
        db.prepare(
          "UPDATE work_cards SET card_state=?,updated_at=? WHERE work_id=? AND card_state IN ('open','prepared')"
        ).run(terminal ? "handled" : "superseded", now, id);
        // Re-open the updated work card when this batch freshly updated the item and cleared invalidation.
        if (
          published &&
          !terminal &&
          ((published.turn_id && !ctx.user && (!prev.invalidated || !s.invalidated)) || edits)
        ) {
          const revision = old.revision + 1;
          store.card(
            {
              work_id: id,
              domain,
              work_revision: revision,
              title,
              status_badge: edits ? "手稿待核对" : "已更新",
              turn_id: published.turn_id,
              card_state: published.turn_id ? "open" : "prepared",
              facets_json: JSON.stringify({
                ...edits,
                sensitive: sensitivityNotes(edits?.sensitive, s.sensitive),
              }),
              initial_snap_json: edits ? published.initial_snap_json : "{}",
              dedupe_key: key(domain, id, revision),
              citations_json: edits ? published.citations_json : JSON.stringify(refs),
              prepared_summary: prev.ownerNote ? old.progress_note || title : item.progressNote || title,
            },
            now
          );
        }
        if (published?.turn_id) refreshUnread(db, String(published.turn_id));
      } else {
        db.prepare(
          "INSERT INTO work_items(item_kind,progress_state,title,topic_key,counterparty_id,counterparty_name,thread_key,target_file_path,due_at,due_text,time_zone,next_check_at,next_steps_json,progress_note,notify_count,last_notified_at,citations_json,evidence_orig_id,updated_at,work_id,domain,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)"
        ).run(...vals, id, domain, now);
      }
      if (old && old.progress_state !== item.progressState) {
        const reopenedOrFailed =
          (old.progress_state === "done" && item.progressState !== "done") ||
          item.progressState === "cancelled";
        scheduleDownstreamRecheck(db, id, domain, now, { invalidated: reopenedOrFailed });
      }
      changes.push(id);
    }
    const done = db.prepare(
      "UPDATE originals SET ingest_status='processed', metadata_json=json_remove(metadata_json,'$.failCount','$.deferredUntil') WHERE original_id=?"
    );
    for (const o of ctx.pending) done.run(o.original_id);
  });
  return changes;
}

// Brief numbering belongs to the snapshot the user saw. Do not retarget a stale
// instruction by position or let it undo successful changes to other items.
export function commitBrief(store: LoomLiteDb, ctx: Context, out: Outcome, cards: Card[]) {
  const workOps: Outcome["workOps"] = [];
  const workDecisions: Outcome["workDecisions"] = [];
  const skipped = new Set<string>();
  const seen = new Set<string>();
  for (const d of out.workDecisions) check(d.workIndex < out.workOps.length, "准备或提醒指向不存在的工作");
  // Validate the numbered snapshot before committing any part of the batch.
  for (const [i, op] of out.workOps.entries()) {
    const ref = op.existingWorkId;
    const work = ref ? byRef(ctx.works, "W", ref) : undefined;
    const card = work && cards.find((c) => c.work_id === work.work_id);
    if (!card || !work || !ref) {
      skipped.add("未匹配的安排");
      continue;
    }
    if (seen.has(ref)) continue;
    seen.add(ref);
    const live = store.db.prepare("SELECT * FROM work_cards WHERE card_id=?").get(card.card_id) as unknown as
      | Card
      | undefined;
    if (
      out.workOps.some((other, j) => i !== j && other.existingWorkId === ref) ||
      live?.card_state !== "open" ||
      card.card_state !== "open" ||
      live.work_id !== work.work_id ||
      live.turn_id !== card.turn_id ||
      live.updated_at !== card.updated_at ||
      live.facets_json !== card.facets_json ||
      work.revision !== card.work_revision ||
      live.work_revision !== work.revision ||
      getWork(store.db, work.work_id)?.revision !== work.revision ||
      !permitted(store.db, live)
    ) {
      skipped.add("「" + card.title + "」");
      continue;
    }
    const workIndex = workOps.length;
    workOps.push(op);
    for (const d of out.workDecisions) if (d.workIndex === i) workDecisions.push({ ...d, workIndex });
  }
  const changed = commitDecisions(store, ctx, { ...out, workOps, workDecisions });
  return {
    changed,
    notice: skipped.size
      ? (changed.length ? "已更新 " + changed.length + " 项。" : "") +
        [...skipped].join("、") +
        "未更新，请核对最新内容后再安排。"
      : undefined,
  };
}
