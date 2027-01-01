import type { LiteDomain } from "@veloom/shared/LoomLite.js";
import { check, key } from "../core/Contracts.js";
import type { Context, Outcome } from "./LoomDecisions.js";
import { collectRefs, commitDecisions } from "./LoomDecisions.js";
import { dueFacts, reviewable } from "./LoomFactReview.js";
import { getSettling, type SettlingSteps } from "./LoomInterruptibility.js";
import { type LoomLiteDb, nextFactReview } from "./LoomLiteDb.js";
import { dueWork, publishObservation } from "./LoomSchedule.js";
import { citedSources } from "./LoomSearch.js";
import { withSupplement } from "./LoomTemporary.js";
import {
  type Fact,
  getWork,
  type LiteIO,
  materials,
  type Original,
  original,
  refsOf,
  saveSteps,
  scheduleDue,
  steps,
  type Work,
} from "./LoomWork.js";
import { consumeBlockedWorkSchedule, isWaitingBlocked } from "./LoomWorkWaiting.js";

export interface ScheduledReviewMeta {
  hasSettling: boolean;
  hasEvents: boolean;
  hasPeriodic: boolean;
}

// UTF-16 offsets match readMore. This is a literal range comparison, never a
// classification of the meaning of a change.
export function versionChanges(rows: Original[]) {
  const last = new Map<string, number>();
  const ranges = rows.flatMap((o, i) => {
    const id = key(o.source_id, o.external_object);
    const index = last.get(id);
    last.set(id, i);
    if (index === undefined) return [];
    const a = rows[index].raw_text,
      b = o.raw_text;
    let start = 0,
      end = 0;
    while (start < Math.min(a.length, b.length) && a.charCodeAt(start) === b.charCodeAt(start)) start++;
    while (
      end < Math.min(a.length, b.length) - start &&
      a.charCodeAt(a.length - 1 - end) === b.charCodeAt(b.length - 1 - end)
    )
      end++;
    const range = (text: string) => ({
      offset: start,
      until: text.length - end,
      excerpt: text.slice(start, Math.min(text.length - end, start + 600)),
      truncated: text.length - end - start > 600,
    });
    return [{ from: "O" + (index + 1), to: "O" + (i + 1), before: range(a), after: range(b) }];
  });
  return ranges.length ? ranges : undefined;
}

export const pendingWhere = ` FROM originals o JOIN sources_cursor s USING(source_id)
 WHERE o.domain=? AND o.domain=s.domain AND (o.active=1 OR json_extract(o.metadata_json,'$.retiredAt') IS NOT NULL)
 AND o.ingest_status='pending' AND o.observed_at<=? AND s.collection_state='active' AND s.access_tier='full' AND o.external_object<>''`;

export function pendingDirectory(
  store: LoomLiteDb,
  ctx: Context,
  io: LiteIO,
  dedicated?: string | ReadonlySet<string> | readonly string[]
) {
  const omitted = new Set(ctx.os.map((o) => o.original_id));
  const dedicatedList =
    dedicated == null ? null : typeof dedicated === "string" ? [dedicated] : [...dedicated];
  const dedicatedJson = dedicatedList && dedicatedList.length > 0 ? JSON.stringify(dedicatedList) : null;
  const rows = store.db
    .prepare(
      "SELECT o.*,s.category" +
        pendingWhere +
        " AND (coalesce(json_extract(o.metadata_json,'$.failCount'),0)=0 OR coalesce(json_extract(o.metadata_json,'$.deferredUntil'),0)<=?) AND (? IS NULL OR o.source_id IN (SELECT value FROM json_each(?))) ORDER BY o.observed_at,o.rowid LIMIT 256"
    )
    .all(ctx.domain, io.now, io.now, dedicatedJson, dedicatedJson) as unknown as Original[];
  ctx.directory = rows.filter(
    (o) =>
      !omitted.has(o.original_id) &&
      o.category !== "agent_decision" &&
      (io.batched || !io.focus || io.focus.includes(o.source_id))
  );
  return ctx.directory.map((o, i) => ({
    id: "D" + (i + 1),
    title: o.title,
    kind: o.category,
    object: key(o.source_id, o.external_object),
    at: o.observed_at,
    active: !!o.active,
  }));
}
export function commitEvaluation(store: LoomLiteDb, ctx: Context, io: LiteIO, out: Outcome) {
  ctx.owner ??= io.owner;
  // A brief may cite the latest version while the accompanying alert cites
  // the intermediate versions of that same object. Keep all version IDs for
  // traceability, and compare their shared identity only for notification grouping.
  const objects = new Map(ctx.pending.map((o) => [o.original_id, key(o.source_id, o.external_object)]));
  const group = ({ originalId }: { originalId: string }) => objects.get(originalId) ?? originalId;
  // Coalesce only an exact match. An exception for one alert must not lift
  // quiet hours for unrelated work in the same response.
  if (out.alert && out.quietOverride) {
    const evidence = new Set(collectRefs(ctx, out.citations, out.factRefs).map(group));
    const matches = out.workDecisions.filter(({ workIndex, notify }) => {
      const item = out.workOps[workIndex];
      if (!item || notify.when !== "now" || notify.quietOverride === false) return false;
      const ids = new Set(collectRefs(ctx, item.citations, item.factRefs ?? []).map(group));
      return ids.size > 0 && ids.size === evidence.size && [...ids].every((id) => evidence.has(id));
    });
    if (matches.length === 1) {
      matches[0].notify.urgency = "urgent";
      matches[0].notify.quietOverride = true;
      matches[0].notify.reason = out.alert;
    }
  }
  commitDecisions(store, ctx, out);
  // Corrections are normally checked via their pending owner original. If
  // there is no explicit work decision, preserve a future deadline checkpoint.
  if (!ctx.reviewIncomplete && ctx.pending.some((o) => o.category === "agent_decision")) {
    const shown = new Set(ctx.works.slice(0, ctx.shownWorks).map((w) => w.work_id));
    const pendingDecisionIds = JSON.stringify(ctx.pending.map((o) => o.original_id));
    const affected = store.db
      .prepare(`SELECT * FROM work_items w
      WHERE domain=? AND progress_state NOT IN ('done','cancelled') AND muted=0
      AND json_extract(w.next_steps_json,'$.invalidated')=1 AND w.next_check_at IS NULL
      AND EXISTS(SELECT 1 FROM json_each(w.citations_json) j WHERE json_extract(j.value,'$.originalId') IN (SELECT value FROM json_each(?)))`)
      .all(ctx.domain, pendingDecisionIds) as unknown as Work[];
    for (const w of affected) {
      const s = steps(w);
      if (!shown.has(w.work_id)) s.checkAt = io.now;
      else {
        const clocks = [scheduleDue(w.due_at, io.now), s.endAt, s.watch?.until].filter(
          (v): v is number => v != null && v > io.now
        );
        s.checkAt = clocks.length ? Math.min(...clocks) : undefined;
      }
      saveSteps(store.db, w, s);
    }
  }
  if (!out.alert) return;
  const refs = collectRefs(ctx, out.citations, out.factRefs);
  for (const r of refs)
    if (r.originalId) check(original(store.db, r.originalId, ctx.domain), "汇报依据已变化");
  const linkedWork = new Set(
    out.workOps.flatMap((w, i) =>
      out.workDecisions.some(
        (d) => d.workIndex === i && d.notify.when === "now" && (!out.quietOverride || d.notify.quietOverride)
      )
        ? collectRefs(ctx, w.citations, w.factRefs ?? []).map(group)
        : []
    )
  );
  const notice = out.memoryOps.some((f) => f.changeNotice && out.alert?.includes(f.changeNotice));
  if (!notice && linkedWork.size && !refs.some((c) => !linkedWork.has(group(c)))) return;
  const hypotheses = out.memoryOps.filter((f) => f.factKind === "hypothesis");
  const evidence = refs.length ? refs : hypotheses.flatMap((f) => collectRefs(ctx, f.citations));
  const linked =
    hypotheses.length === 1
      ? store.db
          .prepare(
            "SELECT fact_id FROM narrative_facts WHERE domain=? AND created_at=? AND fact_kind='hypothesis' AND narrative=?"
          )
          .get(ctx.domain, io.now, hypotheses[0].narrative)
      : undefined;
  publishObservation(
    store,
    io,
    ctx.domain,
    withSupplement(store, ctx, out.alert, evidence, out.supplement),
    evidence.map((r) => (linked ? { ...r, factId: String(linked.fact_id) } : r)),
    out.quietOverride === true,
    notice
      ? key(
          "correction",
          out.memoryOps.filter((f) => f.changeNotice).map((f) => f.previousFactId),
          io.now
        )
      : undefined,
    out.alertWindow ? Date.parse(out.alertWindow) : undefined
  );
}
export function activateChanges(store: LoomLiteDb, io: LiteIO, domain: LiteDomain) {
  if (io.focus?.length) return [];
  return store.tx(() => {
    const facts = dueFacts(store.db, domain, io.now);
    for (const f of facts) {
      if (f.review_at === f.valid_from || (f.invalid_at != null && f.invalid_at <= io.now))
        store.activateFact(f, io.now);
    }
    return facts;
  });
}
function coverage(store: LoomLiteDb, w: Work, io: LiteIO) {
  const { db } = store;
  const latest = db
    .prepare(
      "SELECT t.unread,t.created_at,c.card_state FROM work_cards c LEFT JOIN agent_turns t USING(turn_id) WHERE c.work_id=? ORDER BY c.created_at DESC,c.rowid DESC LIMIT 1"
    )
    .get(w.work_id);
  const sources = citedSources(db, w.citations_json, { domain: w.domain, external: true }) ?? [];
  return {
    latest,
    condition: steps(w).condition,
    sources: sources
      .filter((s) => s.category !== "agent_decision")
      .map((s) => ({
        type: s.category,
        status: s.collection_state,
        checked: io.checkedSources?.includes(s.source_id) ?? false,
        lastCheck: s.last_synced_at,
        gap: s.last_gap_note || undefined,
        pending: !!db
          .prepare("SELECT 1 FROM originals WHERE source_id=? AND ingest_status='pending' LIMIT 1")
          .get(s.source_id),
      })),
  };
}
function distinct<T>(list: T[], id: (item: T) => string) {
  const seen = new Set<string>();
  return list.filter((item) => {
    const k = id(item);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function queryNewGroupOriginalsForSettling(
  db: LoomLiteDb["db"],
  w: Work,
  settling: NonNullable<ReturnType<typeof getSettling>>,
  now: number
): Original[] {
  if (settling.thread) {
    return db
      .prepare(
        `SELECT o.*, s.category FROM originals o JOIN sources_cursor s USING(source_id)
         WHERE o.domain=? AND o.domain=s.domain AND o.source_id=? AND o.thread_key=?
           AND o.active=1 AND o.ingest_status!='pending'
           AND o.observed_at>? AND o.observed_at<=?
           AND s.collection_state='active' AND s.access_tier='full'
         ORDER BY o.observed_at, o.rowid LIMIT 24`
      )
      .all(w.domain, settling.source, settling.thread, w.updated_at, now) as unknown as Original[];
  }
  return db
    .prepare(
      `SELECT o.*, s.category FROM originals o JOIN sources_cursor s USING(source_id)
       WHERE o.domain=? AND o.domain=s.domain AND o.source_id=?
         AND o.active=1 AND o.ingest_status!='pending'
         AND o.observed_at>? AND o.observed_at<=?
         AND s.collection_state='active' AND s.access_tier='full'
       ORDER BY o.observed_at, o.rowid LIMIT 24`
    )
    .all(w.domain, settling.source, w.updated_at, now) as unknown as Original[];
}

const HYPOTHESIS_EXTEND_MS = 14 * 86_400_000;

export async function reviewChanges(
  store: LoomLiteDb,
  io: LiteIO,
  domain: LiteDomain,
  transitions: Fact[],
  context: (store: LoomLiteDb, io: LiteIO, domain: LiteDomain, pending: Original[]) => Context,
  evaluate: (
    store: LoomLiteDb,
    io: LiteIO,
    ctx: Context,
    additional: {
      instruction: string;
      body: unknown;
      mode?: "scheduled_review";
      reviewMeta?: ScheduledReviewMeta;
    }
  ) => Promise<Outcome>
) {
  const { db } = store;
  const cursor = "review:" + domain;
  const since = Number(
    db.prepare("SELECT last_synced_at FROM sources_cursor WHERE source_id=?").get(cursor)?.last_synced_at ?? 0
  );
  const periodic = !io.focus?.length && Boolean(io.review) && since > 0;
  const rawDue = io.focus?.length
    ? []
    : dueWork(db, io.now, io.digestTime).filter((w) => {
        if (
          w.domain !== domain ||
          w.muted ||
          (steps(w).checkAt ?? Infinity) > io.now ||
          (w.origin === "manual" &&
            !steps(w).condition &&
            !steps(w).invalidated &&
            !steps(w).userSchedule &&
            steps(w).checkAt === w.due_at) ||
          !reviewable(db, w)
        ) {
          return false;
        }
        if (isWaitingBlocked(db, w, false)) {
          consumeBlockedWorkSchedule(db, w, io.now);
          return false;
        }
        return true;
      });
  const due: Work[] = [];
  const settlingGroupOriginals: Original[] = [];
  let hasSettlingReview = false;
  for (const w of rawDue) {
    const settling = getSettling(w);
    if (settling && settling.until <= io.now) {
      const freshGroupMsgs = queryNewGroupOriginalsForSettling(db, w, settling, io.now);
      const currentSteps = steps(w);
      if (freshGroupMsgs.length === 0 && !currentSteps.invalidated && !currentSteps.condition) {
        // Group remained quiet during settling: clear settling & checkAt with ZERO LLM calls so runSchedule proceeds to prepareWork + publish!
        store.tx(() => {
          const live = getWork(db, w.work_id);
          if (!live || live.revision !== w.revision || !reviewable(db, live)) return;
          const ls = steps(live) as SettlingSteps;
          if (ls.invalidated || ls.condition) return;
          delete ls.settling;
          const futureClocks = [scheduleDue(live.due_at, io.now), ls.endAt, ls.watch?.until].filter(
            (v): v is number => v != null && v > io.now
          );
          ls.checkAt = futureClocks.length ? Math.min(...futureClocks) : undefined;
          saveSteps(db, live, ls);
        });
        io.onChange?.();
        continue;
      }
      hasSettlingReview = true;
      settlingGroupOriginals.push(...freshGroupMsgs);
    }
    due.push(w);
  }
  const facts = transitions.filter(
    (f) =>
      reviewable(db, f) &&
      db
        .prepare("SELECT 1 FROM narrative_facts WHERE fact_id=? AND recorded_until IS NULL AND review_at=?")
        .get(f.fact_id, f.review_at)
  );
  const events = (io.sourceEvents ?? []).filter((e) =>
    db
      .prepare(
        "SELECT 1 FROM sources_cursor WHERE source_id=? AND domain=? AND access_tier='full' AND collection_state='active'"
      )
      .get(e.source, domain)
  );
  if (!facts.length && !due.length && !periodic && !events.length) return;
  const ctx = context(store, io, domain, []);
  const recent = periodic
    ? (db
        .prepare(`SELECT o.*,s.category FROM originals o JOIN sources_cursor s USING(source_id) WHERE o.domain=? AND o.domain=s.domain AND o.active=1 AND o.ingest_status='processed'
   AND json_extract(o.metadata_json,'$.reviewPending') IS NOT NULL AND s.collection_state='active' AND s.access_tier='full' AND s.category!='agent_decision' ORDER BY o.observed_at,o.rowid LIMIT 48`)
        .all(domain) as unknown as Original[])
    : [];
  // A single batch already reviewed together can wait for another batch.
  // The numeric pending marker denotes input that has not yet had a review.
  const batches = new Set(recent.map((o) => JSON.parse(o.metadata_json).reviewPending));
  if (!facts.length && !due.length && !events.length && !batches.has(1) && batches.size < 2) return;
  ctx.works = distinct([...due, ...ctx.works], (w) => w.work_id);
  ctx.facts = distinct(
    [...facts.filter((f) => f.invalid_at === null || f.invalid_at > io.now), ...ctx.facts],
    (f) => f.fact_id
  );
  const relevant = materials(db, domain, [...facts, ...due].flatMap(refsOf)).filter(
    (o) => o.active && o.ingest_status !== "pending"
  );
  const watched = io.watch
    ? materials(
        db,
        domain,
        io.watch.ids.map((originalId) => ({ originalId }))
      ).filter(
        (o) =>
          o.active &&
          o.ingest_status === "processed" &&
          io.watch!.threads.includes(o.thread_key) &&
          db
            .prepare("SELECT 1 FROM sources_cursor WHERE source_id=? AND collection_state='active'")
            .get(o.source_id)
      )
    : [];
  ctx.os = distinct(
    [...settlingGroupOriginals, ...watched, ...relevant, ...recent, ...ctx.os],
    (o) => o.original_id
  );
  const body = {
    coverage: due.map((w, i) => ({
      work: "W" + (i + 1),
      ...(getSettling(w) ? { settlingExpired: true } : {}),
      ...coverage(store, w, io),
    })),
    changes: facts.map((f) => ({
      text: f.narrative,
      from: f.valid_from,
      until: f.invalid_at,
      review: f.review_json ? JSON.parse(f.review_json) : undefined,
    })),
    sourceEvents: events.map((e) => ({
      kind: e.kind,
      at: e.at,
      source: key(e.source),
      ...db
        .prepare("SELECT category,last_synced_at,last_gap_note FROM sources_cursor WHERE source_id=?")
        .get(e.source),
    })),
    since: periodic ? since : undefined,
  };
  const hasInput = facts.length || ctx.os.length || ctx.works.length || ctx.facts.length || events.length;
  const out = hasInput
    ? await evaluate(store, io, ctx, {
        instruction: "",
        mode: "scheduled_review",
        reviewMeta: {
          hasSettling: hasSettlingReview,
          hasEvents: events.length > 0,
          hasPeriodic: periodic,
        },
        body,
      })
    : undefined;
  // Work details and fact IDs may be truncated on the compact retry. Expired
  // facts have no active F number and are shown separately in changes.
  const shownFacts = new Set(ctx.facts.slice(0, ctx.shownFacts).map((f) => f.fact_id));
  const shownOriginals = new Set(ctx.os.slice(0, ctx.shownOriginals).map((o) => o.original_id));
  const reviewed = recent.filter((o) => shownOriginals.has(o.original_id));
  store.tx(() => {
    check(
      facts.every((f) => reviewable(db, f)) && due.every((w) => reviewable(db, w)),
      "复查期间来源权限已变化"
    );
    if (out) {
      for (const w of due) check(getWork(db, w.work_id)?.revision === w.revision, "复核期间工作已改变");
      commitEvaluation(store, ctx, io, out);
      if (
        out.alert &&
        events.length &&
        !out.citations.length &&
        !out.factRefs.length &&
        !out.memoryOps.length &&
        !out.workOps.length
      )
        publishObservation(
          store,
          io,
          domain,
          out.alert,
          events.map((e) => ({
            originalId: store.ingest({
              source_id: e.source,
              domain,
              original_id: key("source-event", e),
              external_object: key("event", e),
              version_stamp: e.at,
              origin_class: "system",
              channel_kind: "system_notice",
              locator: "来源状态",
              title: "来源状态",
              raw_text: JSON.stringify({ kind: e.kind, at: e.at }),
              ingest_status: "system_ignored",
              occurred_at: Date.parse(e.at),
              observed_at: io.now,
            }),
          })),
          out.quietOverride === true,
          key("source", events),
          out.alertWindow ? Date.parse(out.alertWindow) : undefined
        );
      if (ctx.reviewIncomplete) return;
      for (const w of due.slice(0, ctx.shownWorks)) {
        const live = getWork(db, w.work_id);
        if (live?.revision !== w.revision) continue;
        const s = steps(w) as SettlingSteps;
        if (s.settling && s.settling.until <= io.now) delete s.settling;
        if (s.watch && s.watch.until <= io.now) s.watch = undefined;
        s.checkAt = s.endAt && s.endAt > io.now ? s.endAt : s.watch?.until;
        if (s.condition || s.invalidated) s.notifyAt = undefined;
        if (s.invalidated) {
          // Silence is not a reinstatement. Revisit at the next existing
          // deadline or watch boundary without restoring a stale notification.
          const dueCheck = scheduleDue(w.due_at, io.now);
          if (dueCheck != null) s.checkAt = Math.min(dueCheck, s.checkAt ?? Infinity);
          if (s.watch) s.checkAt = Math.min(s.watch.until, s.checkAt ?? Infinity);
        }
        if (w.item_kind === "standing_watch" && s.endAt && s.endAt <= io.now) {
          s.notifyAt = s.prepareAt = s.checkAt = s.watch = undefined;
          db.prepare("UPDATE work_items SET progress_state='done',updated_at=? WHERE work_id=?").run(
            io.now,
            w.work_id
          );
          db.prepare(
            "UPDATE work_cards SET card_state='handled',updated_at=? WHERE work_id=? AND card_state IN ('prepared','open')"
          ).run(io.now, w.work_id);
        }
        saveSteps(db, w, s);
      }
    }
    const handledHypotheses = new Set<string>();
    if (out && !ctx.reviewIncomplete) {
      for (const f of facts) {
        if (f.fact_kind !== "hypothesis" || !shownFacts.has(f.fact_id)) continue;
        let oldRev: { verifyAt?: number; outcome?: string; since?: number } = {};
        try {
          oldRev = f.review_json ? JSON.parse(f.review_json) : {};
        } catch {
          oldRev = {};
        }
        // STRICT IDLE-ZERO-CALL RED LINE: ONLY touch hypotheses that originally had `verifyAt` due now!
        if (oldRev.verifyAt == null || oldRev.verifyAt > io.now) continue;

        const matchingOp = out.memoryOps.find((op) => {
          if (!op.previousFactId) return false;
          const n = Number(op.previousFactId.slice(1));
          return (
            `F${n}` === op.previousFactId &&
            Number.isInteger(n) &&
            n >= 1 &&
            n <= (ctx.shownFacts ?? ctx.facts.length) &&
            ctx.facts[n - 1]?.fact_id === f.fact_id
          );
        });
        if (matchingOp?.op === "withdraw") {
          handledHypotheses.add(f.fact_id);
          continue;
        }
        const explicitFutureVerifyAt =
          matchingOp?.verifyAt != null ? Date.parse(matchingOp.verifyAt) : undefined;
        if (
          explicitFutureVerifyAt != null &&
          Number.isFinite(explicitFutureVerifyAt) &&
          explicitFutureVerifyAt > io.now
        ) {
          handledHypotheses.add(f.fact_id);
          continue;
        }

        const oldState = db
          .prepare("SELECT fact_id, recorded_until, superseded_by FROM narrative_facts WHERE fact_id=?")
          .get(f.fact_id) as
          | { fact_id: string; recorded_until: number | null; superseded_by: string | null }
          | undefined;
        const liveTargetId =
          oldState?.recorded_until == null
            ? f.fact_id
            : oldState?.superseded_by
              ? String(oldState.superseded_by)
              : undefined;
        if (!liveTargetId) continue;
        const liveRow = db
          .prepare("SELECT * FROM narrative_facts WHERE fact_id=? AND recorded_until IS NULL")
          .get(liveTargetId) as unknown as Fact | undefined;
        if (!liveRow || liveRow.fact_kind !== "hypothesis") continue;

        let liveRev: { verifyAt?: number; outcome?: string; since?: number } = {};
        try {
          liveRev = liveRow.review_json ? JSON.parse(liveRow.review_json) : {};
        } catch {
          liveRev = {};
        }
        const effectiveOutcome = matchingOp?.outcome ?? liveRev.outcome;
        if (effectiveOutcome !== "unknown") continue;

        const wasAlreadyExtendedOnce = oldRev.outcome === "unknown";
        handledHypotheses.add(f.fact_id);
        if (!wasAlreadyExtendedOnce) {
          const nextVerifyAt = io.now + HYPOTHESIS_EXTEND_MS;
          const nextRevObj = {
            ...(oldRev.since != null ? { since: oldRev.since } : {}),
            ...liveRev,
            outcome: "unknown",
            verifyAt: nextVerifyAt,
          };
          const nextRevJson = JSON.stringify(nextRevObj);
          db.prepare(
            "UPDATE narrative_facts SET review_json=?, review_at=? WHERE fact_id=? AND recorded_until IS NULL"
          ).run(
            nextRevJson,
            nextFactReview(liveRow.valid_from, liveRow.invalid_at, io.now, nextRevJson),
            liveRow.fact_id
          );
        } else {
          const priorOrigIds = new Set(
            refsOf(f)
              .map((r) => r.originalId)
              .filter(Boolean)
          );
          const hasNewCitations = refsOf(liveRow).some(
            (r) => r.originalId && !priorOrigIds.has(r.originalId)
          );
          if (!hasNewCitations) {
            db.prepare(
              "UPDATE narrative_facts SET recorded_until=max(created_at,?), review_at=NULL WHERE fact_id=? AND recorded_until IS NULL"
            ).run(io.now, liveRow.fact_id);
          } else {
            const { verifyAt: _dropVerify, ...restRev } = liveRev;
            const nextRevJson = Object.keys(restRev).length ? JSON.stringify(restRev) : null;
            db.prepare(
              "UPDATE narrative_facts SET review_json=?, review_at=? WHERE fact_id=? AND recorded_until IS NULL"
            ).run(
              nextRevJson,
              nextFactReview(liveRow.valid_from, liveRow.invalid_at, io.now, nextRevJson),
              liveRow.fact_id
            );
          }
        }
      }
    }
    for (const f of facts) {
      if (handledHypotheses.has(f.fact_id)) continue;
      if (!shownFacts.has(f.fact_id) && (f.invalid_at == null || f.invalid_at > io.now)) continue;
      db.prepare(
        "UPDATE narrative_facts SET review_at=? WHERE fact_id=? AND review_at=? AND recorded_until IS NULL AND review_json IS ? AND invalid_at IS ?"
      ).run(
        nextFactReview(f.valid_from, f.invalid_at, io.now, f.review_json),
        f.fact_id,
        f.review_at,
        f.review_json ?? null,
        f.invalid_at
      );
    }
    if (periodic) {
      db.prepare(
        "UPDATE originals SET metadata_json=json_remove(metadata_json,'$.reviewPending') WHERE original_id IN (SELECT value FROM json_each(?))"
      ).run(JSON.stringify(reviewed.map((o) => o.original_id)));
      // A compact request can leave just one batch unreviewed. Keep it
      // eligible even if no further source event arrives before the next pass.
      const omitted = recent.filter((o) => !shownOriginals.has(o.original_id));
      if (omitted.length)
        db.prepare(`UPDATE originals SET metadata_json=json_set(metadata_json,'$.reviewPending',1)
        WHERE original_id IN (SELECT value FROM json_each(?)) AND json_extract(metadata_json,'$.reviewPending') IS NOT NULL`).run(
          JSON.stringify(omitted.map((o) => o.original_id))
        );
      else
        db.prepare(`UPDATE sources_cursor SET last_synced_at=0 WHERE source_id=? AND last_synced_at=?
          AND NOT EXISTS(SELECT 1 FROM originals WHERE domain=? AND active=1 AND json_extract(metadata_json,'$.reviewPending') IS NOT NULL)`).run(
          cursor,
          since,
          domain
        );
    }
  });
  if (ctx.reviewIncomplete) return "独立复核未完成，已保留复核进度";
  if (out) for (const e of events) io.onReviewed?.(e.source);
  return ctx.evidenceIssue;
}
