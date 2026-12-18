import { z } from "zod";
import { setting } from "./LoomSettings.js";
import { check, key } from "../core/Contracts.js";
import type { LiteCitation, LiteDomain } from "@veloom/shared/LoomLite.js";
import type { LoomLiteDb } from "./LoomLiteDb.js";
import {
  getWork,
  nextCheck,
  original,
  permitted,
  refsOf,
  scheduleDue,
  steps,
  type Fact,
  type Original,
  type Steps,
  type Work,
  type Card,
} from "./LoomWork.js";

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
  validFrom: effective,
  invalidAt: effective,
  citations: refs,
});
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
  condition: z.string().max(500).nullish(),
  sensitive: z.string().max(300).nullish(),
});
const decision = z.object({
  workIndex: z.number().int().min(0),
  notify: z.object({
    when: z.enum(["now", "next_digest", "later", "never"]),
    at: moment,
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
  memoryOps: z.array(memory).max(100).default([]),
  workOps: z.array(work).max(64).default([]),
  workDecisions: z.array(decision).max(64).default([]),
  answer: z.string().max(12000).nullish(),
  setting: setting.nullish(),
  factRefs: z.array(id).max(30).default([]),
  citations: refs,
  lookup: z.array(id).max(3).default([]),
  alert: z.string().max(1200).nullish(),
});
export type Outcome = z.infer<typeof decisions>;
export interface Context {
  domain: LiteDomain;
  now: number;
  digestTime?: string;
  os: Original[];
  facts: Fact[];
  works: Work[];
  pending: Original[];
  user?: string;
}
export function byRef<T>(items: T[], prefix: string, k: string) {
  const n = Number(k.slice(1));
  const match = items[n - 1];
  check(k === prefix + n && Number.isInteger(n) && match, "模型引用的编号不在本次材料中");
  return match;
}
export function collectRefs(ctx: Context, list: z.infer<typeof refs>, facts: string[] = []): LiteCitation[] {
  const items: LiteCitation[] = [];
  for (const r of list) {
    const o = byRef(ctx.os, "O", r.originalId);
    const quote = r.quote?.trim();
    items.push({
      originalId: o.original_id,
      ...(quote && (o.raw_text.includes(quote) || o.title.includes(quote)) ? { quote } : {}),
    });
  }
  for (const ref of facts) {
    const f = byRef(ctx.facts, "F", ref);
    for (const r of refsOf(f)) items.push({ ...r, factId: f.fact_id });
  }
  return uniqueRefs(items);
}
export function uniqueRefs(items: LiteCitation[]) {
  const map = new Map<string, LiteCitation>();
  for (const ref of items) {
    if (!ref.originalId) continue;
    const id = key(ref.originalId, ref.factId);
    if (!map.has(id) || ref.quote) map.set(id, ref);
  }
  return [...map.values()];
}
const time = (s?: string | null) => (s == null ? undefined : Date.parse(s));
const day = 86400000;
export function commitDecisions(store: LoomLiteDb, ctx: Context, out: Outcome) {
  const { db } = store;
  const { now, domain } = ctx;
  const changes: string[] = [];
  store.tx(() => {
    for (const o of ctx.pending) {
      const live = original(db, o.original_id, domain);
      check(
        live?.active && live.ingest_status === "pending" && live.version_stamp === o.version_stamp,
        "原件已变化，请刷新"
      );
    }
    for (const o of ctx.os)
      check(original(db, o.original_id, domain)?.active === o.active, "原件已变化或读取授权已失效");
    for (const d of out.workDecisions) check(d.workIndex < out.workOps.length, "准备或提醒指向不存在的工作");
    for (const w of ctx.works) {
      if (out.workOps.some((item) => item.existingWorkId === "W" + (ctx.works.indexOf(w) + 1)))
        check(getWork(db, w.work_id)?.revision === w.revision, "工作在处理时已更新");
    }
    for (const f of out.memoryOps) {
      const citations = collectRefs(ctx, f.citations);
      check(citations.length, "缺少记忆原件");
      const prev = f.previousFactId ? byRef(ctx.facts, "F", f.previousFactId) : undefined;
      const basis = ctx.os.filter((o) => citations.some((r) => r.originalId === o.original_id));
      const owner = basis.some((o) => o.origin_class === "owner");
      const since = time(f.validFrom) ?? Math.max(...basis.map((o) => o.occurred_at));
      const rawUntil = time(f.invalidAt);
      const until = rawUntil !== undefined && rawUntil > since ? rawUntil : undefined;
      if (f.op === "withdraw") {
        check(prev && prev.recorded_until == null, "待撤回的记忆版本无效");
        if (prev.basis_kind === "owner" && !owner) continue;
        if (prev.fact_kind === "hypothesis" || prev.basis_kind === "inferred") {
          db.prepare(
            "UPDATE narrative_facts SET recorded_until=? WHERE fact_id=? AND recorded_until IS NULL"
          ).run(now, prev.fact_id);
          for (const row of db
            .prepare(
              "SELECT card_id,citations_json FROM work_cards WHERE domain=? AND work_id IS NULL AND card_state IN ('open','prepared')"
            )
            .all(domain)) {
            if (parseRefs(row.citations_json).some((r) => r.factId === prev.fact_id))
              db.prepare("UPDATE work_cards SET card_state='superseded',updated_at=? WHERE card_id=?").run(
                now,
                String(row.card_id)
              );
          }
        }
        continue;
      }
      const inferred =
        f.factKind === "hypothesis" || f.basisKind === "inferred" || (f.factKind === "preference" && !owner);
      const dimension =
        prev?.supersession_key || f.supersessionKey || (prev ? key("replaces", prev.fact_id) : null);
      if (prev && !prev.supersession_key && dimension && !inferred && prev.fact_kind === f.factKind)
        db.prepare(
          "UPDATE narrative_facts SET supersession_key=? WHERE fact_id=? AND recorded_until IS NULL"
        ).run(dimension, prev.fact_id);
      const previousScope = dimension
        ? db
            .prepare(
              "SELECT scope_target FROM narrative_facts WHERE domain=? AND fact_kind=? AND supersession_key=? AND topic_key=? AND valid_from=? AND recorded_until IS NULL AND EXISTS (SELECT 1 FROM json_each(citations_json) WHERE json_extract(value,'$.originalId')=?) LIMIT 1"
            )
            .get(domain, f.factKind, dimension, f.topicKey, since, citations[0].originalId)
        : undefined;
      const scope = prev?.scope_target || String(previousScope?.scope_target || f.scopeTarget || "*");
      if (
        inferred &&
        dimension &&
        db
          .prepare(
            "SELECT 1 FROM narrative_facts WHERE domain=? AND supersession_key=? AND scope_target=? AND basis_kind='owner' AND recorded_until IS NULL AND (invalid_at IS NULL OR invalid_at>?)"
          )
          .get(domain, dimension, scope, now)
      )
        continue;
      const factId = key(domain, f.factKind, f.narrative, since, citations);
      if (db.prepare("SELECT 1 FROM narrative_facts WHERE fact_id=?").get(factId)) continue;
      if (f.op === "correct" && prev && ctx.user && owner) {
        store.correct(prev.fact_id, f.narrative, since, now);
      } else {
        store.fact(
          {
            fact_id: factId,
            domain,
            fact_kind: f.factKind,
            basis_kind: inferred ? "inferred" : owner && f.basisKind === "owner" ? "owner" : "evidence",
            topic_key: f.topicKey,
            scope_target: scope,
            supersession_key: dimension,
            narrative: f.narrative,
            tags_text: f.tagsText ?? "",
            valid_from: since,
            invalid_at: until,
            citations_json: JSON.stringify(citations),
          },
          now
        );
      }
    }
    for (const [i, item] of out.workOps.entries()) {
      const referenced = item.existingWorkId ? byRef(ctx.works, "W", item.existingWorkId) : undefined;
      const old = referenced ? getWork(db, referenced.work_id) : undefined;
      check(!referenced || (old && permitted(db, old)), "工作已变更或超出本次授权");
      const fresh = collectRefs(ctx, item.citations, item.factRefs ?? []);
      check(fresh.length > 0, "工作缺少可核对的依据");
      const cited = ctx.os.filter((o) => fresh.some((r) => r.originalId === o.original_id));
      const point = item.counterpartyRef
        ? byRef(ctx.os, "O", item.counterpartyRef)
        : cited.find((o) => o.origin_class !== "owner" && o.category !== "workspace");
      const file = item.fileRef ? byRef(ctx.os, "O", item.fileRef) : undefined;
      const priorRefs = old
        ? refsOf(old).filter((r) => {
            const current = original(db, r.originalId, domain);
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
      if (!old && ctx.pending.some((o) => o.category === "agent_decision" && o.ingest_status === "pending"))
        continue;
      if (!old && ["done", "cancelled"].includes(item.progressState)) continue;
      const bareDueDate = typeof item.dueAt === "string" && bareDateRe.test(item.dueAt) ? item.dueAt : null;
      const due =
        item.dueAt === undefined && item.dueText === undefined
          ? (old?.due_at ?? null)
          : bareDueDate
            ? null
            : (time(item.dueAt) ?? null);
      const zone = safeTimeZone(item.timeZone, old?.time_zone);
      const title = old?.origin === "manual" && !ctx.user ? old.title : item.title;
      const change = out.workDecisions.find((d) => d.workIndex === i);
      const prev = old ? steps(old) : {};
      const checkAt = time(item.checkAt) ?? scheduleDue(due, now);
      const s: Steps = {
        ...prev,
        condition: item.condition ?? prev.condition,
        checkAt,
        sensitive: item.sensitive || prev.sensitive || undefined,
      };
      const same =
        old &&
        old.progress_state === item.progressState &&
        old.due_at === due &&
        old.item_kind === item.itemKind;
      const terminal = ["done", "cancelled"].includes(item.progressState);
      if (change) {
        const { notify, prepare } = change;
        s.reason = notify.reason || undefined;
        s.urgent = notify.urgency === "urgent";
        s.notifyAt =
          notify.when === "never"
            ? undefined
            : notify.when === "now" || (notify.when === "next_digest" && ctx.digestTime)
              ? now
              : (time(notify.at) ?? (notify.when === "next_digest" ? now + 3600000 : checkAt));
        s.prepareAt =
          prepare.when === "never" ? undefined : prepare.when === "now" ? now : (time(prepare.at) ?? checkAt);
        s.facets = prepare.neededFacets;
        s.retry = 0;
      }
      if (s.condition && item.condition === null) {
        s.condition = undefined;
        s.checkAt = scheduleDue(due, now);
      }
      if (ctx.user && s.prepareAt != null) s.requested = ctx.user;
      if (terminal) {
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
        item.dueText ?? bareDueDate ?? (item.dueAt === undefined ? (old?.due_text ?? "") : ""),
        zone,
        nextCheck(s),
        JSON.stringify(s),
        item.progressNote ?? old?.progress_note ?? "",
        same ? old.notify_count : 0,
        same ? old.last_notified_at : null,
        JSON.stringify(refs),
        fresh[0].originalId,
        now,
      ];
      if (old) {
        const published = db
          .prepare("SELECT turn_id FROM work_cards WHERE work_id=? AND card_state='open'")
          .get(id);
        db.prepare(
          "UPDATE work_items SET revision=revision+1,item_kind=?,progress_state=?,title=?,topic_key=?,counterparty_id=?,counterparty_name=?,thread_key=?,target_file_path=?,due_at=?,due_text=?,time_zone=?,next_check_at=?,next_steps_json=?,progress_note=?,notify_count=?,last_notified_at=?,citations_json=?,evidence_orig_id=?,updated_at=? WHERE work_id=?"
        ).run(...vals, id);
        db.prepare(
          "UPDATE work_cards SET card_state=?,updated_at=? WHERE work_id=? AND card_state IN ('open','prepared')"
        ).run(terminal ? "handled" : "superseded", now, id);
        if (published?.turn_id && !terminal && !ctx.user) {
          const revision = old.revision + 1;
          store.card(
            {
              work_id: id,
              domain,
              work_revision: revision,
              title,
              status_badge: "已更新",
              turn_id: String(published.turn_id),
              card_state: "open",
              dedupe_key: key(domain, id, revision),
              citations_json: JSON.stringify(refs),
              prepared_summary: item.progressNote || title,
            },
            now
          );
        }
      } else {
        db.prepare(
          "INSERT INTO work_items(item_kind,progress_state,title,topic_key,counterparty_id,counterparty_name,thread_key,target_file_path,due_at,due_text,time_zone,next_check_at,next_steps_json,progress_note,notify_count,last_notified_at,citations_json,evidence_orig_id,updated_at,work_id,domain,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)"
        ).run(...vals, id, domain, now);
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
function parseRefs(value: unknown) {
  return JSON.parse(String(value)) as LiteCitation[];
}

// Brief numbering belongs to the snapshot the user saw. Do not retarget a stale
// instruction by position or let it undo successful changes to other items.
export function commitBrief(store: LoomLiteDb, ctx: Context, out: Outcome, cards: Card[]) {
  const changed: string[] = [];
  const skipped = new Set<string>();
  const seen = new Set<string>();
  for (const d of out.workDecisions) check(d.workIndex < out.workOps.length, "准备或提醒指向不存在的工作");
  commitDecisions(store, ctx, { ...out, workOps: [], workDecisions: [] });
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
    const workDecisions = out.workDecisions
      .filter((d) => d.workIndex === i)
      .map((d) => ({ ...d, workIndex: 0 }));
    changed.push(...commitDecisions(store, ctx, { ...out, memoryOps: [], workOps: [op], workDecisions }));
  }
  return {
    changed,
    notice: skipped.size
      ? (changed.length ? "已更新 " + changed.length + " 项。" : "") +
        [...skipped].join("、") +
        "未更新，请核对最新内容后再安排。"
      : undefined,
  };
}
