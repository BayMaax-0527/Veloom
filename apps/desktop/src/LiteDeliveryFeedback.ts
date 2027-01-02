import type { DatabaseSync } from "node:sqlite";
import { type Binding, key } from "@veloom/context-loom/core/Contracts";
import { pairedTargets } from "@veloom/context-loom/core/ReadPlan";
import { ownerOriginal } from "@veloom/context-loom/lite/LoomCardActions";
import type { LoomLiteDb } from "@veloom/context-loom/lite/LoomLiteDb";
import { registerOutboundFollowUp } from "@veloom/context-loom/lite/LoomOutboundFollowUp";
import { isPreferenceStopped, preferenceEvidenceCount } from "@veloom/context-loom/lite/LoomPreference";
import { type LiteTurnSearchQuery, searchLoomHistory } from "@veloom/context-loom/lite/LoomTurnSearch";
import { citationAudio } from "@veloom/context-loom/lite/LoomView";
import {
  active,
  type Card,
  type Fact,
  getWork,
  type LiteIO,
  original,
  parse,
  permitted,
  refsOf,
  saveSteps,
  steps,
} from "@veloom/context-loom/lite/LoomWork";
import type { CoreCall } from "@veloom/shared/LoomCoreTypes.js";
import type {
  LiteCardView,
  LiteCitation,
  LiteDomain,
  LiteFacets,
  LiteFactView,
  LiteReplyDraft,
  LiteView,
} from "@veloom/shared/LoomLite.js";
import type { MailAccountConfig } from "@veloom/shared/OfficeConnectorTypes.js";
import type { AppliedDeliveryEnvelope, AppliedProduct } from "./ActionDelivery.js";
import { ReadSession } from "./CoreAccess.js";
import { mailBinding, outboundMessageId } from "./CoreMail.js";
import { collectLiteSources } from "./LiteSources.js";
import type { MainRuntime } from "./MainRuntime.js";

export interface SentMailReceipt {
  id: string;
  account: MailAccountConfig;
  to: string;
  subject: string;
  followUpExpectation?: LiteReplyDraft["followUpExpectation"];
}

/** Reuse the existing owner journal and waiting work item, without fabricating a work card. */
export function recordSentMail(store: LoomLiteDb, sent: SentMailReceipt, now = Date.now()) {
  const { id, subject, to, followUpExpectation } = sent;
  if (!followUpExpectation?.expectsReply) return { tracked: false };
  const { source, domain } = mailBinding(sent.account, "mail");
  return store.tx(() => {
    const receiptOriginalId = ownerOriginal(
      store,
      domain,
      "本人交付回执",
      `已发送「${subject}」，等待回复。`,
      now,
      `delivery:${id}`
    );
    return registerOutboundFollowUp(store, {
      card: { card_id: id, work_id: null, title: subject, domain },
      draft: {
        id,
        revision: 1,
        sourceRef: "",
        recipient: to,
        subject,
        bodyText: "",
        channel: "email",
        followUpExpectation,
      },
      mailboxSource: source,
      messageId: outboundMessageId(id.slice(0, 24), sent.account.email),
      receiptOriginalId,
      now,
    });
  });
}

export const IDLE_CONSOLIDATION_MIN_PENDING = 16;
export const IDLE_CONSOLIDATION_MIN_INTERVAL_MS = 12 * 3600_000;
export const PRE_URGENT_STALE_SOURCE_MS = 15 * 60_000;
const MAX_TRACKED_FACT_INSPECT_IDS = 128;

export type SleepConsolidationHook = (store: LoomLiteDb, io: LiteIO) => Promise<void>;

export interface DeliveryFeedbackOutcome {
  updated: boolean;
  receiptOriginalId?: string;
  workId?: string;
  statusBadge?: string;
}

/**
 * Flows `ActionDelivery` `accepted` / `verified` completion back into `loom-lite.sqlite`:
 * - Marks the delivered product on `work_cards` (preserving `product.revision` so `learnPreference`
 *   and any sibling deliverables on the same card remain valid);
 * - Clears stale pre-delivery nudge `notifyAt` on linked `work_items` without blindly forcing `done`
 *   on outbound replies awaiting external responses;
 * - Records an owner execution receipt original linked to the work item for follow-up review.
 */
export function recordDeliveryFeedback(
  store: LoomLiteDb,
  applied: AppliedProduct,
  now = Date.now(),
  envelope?: AppliedDeliveryEnvelope
): DeliveryFeedbackOutcome {
  if (!store.db.isOpen) return { updated: false };
  return store.tx(() => {
    const db = store.db;
    const card = db.prepare("SELECT * FROM work_cards WHERE card_id=?").get(applied.cardId) as unknown as
      | Card
      | undefined;
    if (!card || !permitted(db, card, false)) return { updated: false };

    const facets = parse<LiteFacets>(card.facets_json);
    const draft = facets.replyDrafts?.find(
      (d) => d.id === applied.productId && d.revision === applied.revision
    );
    const plan = facets.filePlans?.find((p) => p.id === applied.productId && p.revision === applied.revision);
    const calEvent = facets.events?.find(
      (ev) => ev.id === applied.productId && (ev.revision ?? 1) === applied.revision
    );
    if (!draft && !plan && !calEvent) return { updated: false };

    if (draft) {
      draft.deliveryAvailable = false;
    } else if (plan) {
      plan.verified = false;
      delete plan.seal;
    } else if (calEvent) {
      calEvent.sourceLabel = "已写入系统日历";
    }

    const remainingDraft = (facets.replyDrafts ?? []).some(
      (d) => d.id !== applied.productId && d.deliveryAvailable !== false
    );
    const remainingPlan = (facets.filePlans ?? []).some(
      (p) => p.id !== applied.productId && Boolean(p.verified)
    );
    const remainingEvent = (facets.events ?? []).some(
      (ev) =>
        ev.id !== applied.productId && Boolean(ev.targetCalendarId) && ev.sourceLabel !== "已写入系统日历"
    );
    const hasRemainingDeliverables = remainingDraft || remainingPlan || remainingEvent;

    const statusBadge = hasRemainingDeliverables
      ? "部分已交付"
      : draft
        ? draft.channel === "plugin"
          ? "已发送"
          : "已发信"
        : plan
          ? "已应用修改"
          : "已写入日历";

    db.prepare("UPDATE work_cards SET facets_json=?, status_badge=?, updated_at=? WHERE card_id=?").run(
      JSON.stringify(facets),
      statusBadge,
      now,
      card.card_id
    );

    const local = !permitted(db, card, true);
    const receiptSourceId = `owner:${card.domain}:${local ? "local" : "shared"}`;
    store.source({
      source_id: receiptSourceId,
      domain: card.domain,
      category: "agent_decision",
      collection_state: "active",
      access_tier: local ? "local_only" : "full",
      project_scope_id: null,
    });

    const externalObject = `delivery:${key(applied.cardId, applied.productId, applied.revision)}`;
    const existingReceipt = db
      .prepare("SELECT original_id FROM originals WHERE source_id=? AND external_object=? AND active=1")
      .get(receiptSourceId, externalObject) as { original_id?: string } | undefined;

    const receiptText = draft
      ? draft.channel === "plugin"
        ? `已通过受控交付执行连接器动作（事项：${card.title}）。外发已提交，若仍需外部反馈请保持跟进或等待对方，勿盲目标为已完成。`
        : `已通过受控交付发送回信草稿「${draft.subject || card.title}」（事项：${card.title}）。发信已完成，若仍需对方回复请转为等待对方（awaiting_other），勿盲目标为已完成。`
      : plan
        ? `已通过受控交付应用本地文件修改「${plan.title || card.title}」（事项：${card.title}）。`
        : `已通过受控交付写入系统日历日程「${calEvent!.title}」（事项：${card.title}）。`;

    const shouldQueueFollowUpReview = Boolean(!local && card.work_id && !hasRemainingDeliverables);
    const receiptOriginalId =
      existingReceipt?.original_id ??
      store.ingest({
        source_id: receiptSourceId,
        domain: card.domain,
        external_object: externalObject,
        version_stamp: String(applied.revision),
        title: "本人交付回执",
        raw_text: receiptText,
        locator: externalObject,
        origin_class: "owner",
        observed_at: now,
        occurred_at: now,
        ingest_status: shouldQueueFollowUpReview ? "pending" : "processed",
        fast_wake: shouldQueueFollowUpReview && plan && !draft ? 1 : 0,
      });

    if (draft) {
      registerOutboundFollowUp(store, {
        card,
        draft,
        ...(envelope?.messageId ? { messageId: envelope.messageId } : {}),
        ...(envelope?.mailboxSource ? { mailboxSource: envelope.mailboxSource } : {}),
        receiptOriginalId,
        now,
      });
    }

    if (card.work_id) {
      const w = getWork(db, card.work_id);
      if (w && active(w)) {
        const s = steps(w);
        s.notifyAt = undefined;
        s.reason = undefined;
        if (s.alarmAt != null && s.alarmAt <= now) {
          s.alarmAt = undefined;
        }
        if (!hasRemainingDeliverables) {
          if (draft) {
            if (!s.outboundFollowUp?.expectedBy && !draft.followUpExpectation?.expectsReply) {
              s.checkAt = Math.min(s.checkAt ?? Infinity, now + 24 * 3600_000);
            }
          } else if (plan && !s.waitingOnWorkId && !s.condition) {
            s.checkAt = Math.min(s.checkAt ?? Infinity, now);
          }
        }
        saveSteps(db, w, s);
        const existingRefs = refsOf(w);
        if (!existingRefs.some((r) => r.originalId === receiptOriginalId)) {
          db.prepare("UPDATE work_items SET citations_json=? WHERE work_id=?").run(
            JSON.stringify([...existingRefs, { originalId: receiptOriginalId }]),
            w.work_id
          );
        }
      }
    }

    return {
      updated: true,
      receiptOriginalId,
      workId: card.work_id ?? undefined,
      statusBadge,
    };
  });
}

/**
 * Resolves the `owner:*` (`agent_decision`) source holding the newly queued pending original
 * for `correct` or `undo` fact mutations so background `runLoom` focuses the right decision queue.
 */
export function resolveFactMutationFocusSource(
  db: DatabaseSync,
  op: "correct" | "undo",
  targetFactId: string
): string | undefined {
  if (op === "undo") {
    const queuedUndo = db
      .prepare(
        `SELECT o.source_id
         FROM originals o
         JOIN sources_cursor s ON s.source_id=o.source_id
         WHERE o.external_object=? AND o.ingest_status='pending'
           AND s.category='agent_decision' AND s.collection_state='active' AND s.access_tier='full'
         ORDER BY o.observed_at DESC, o.rowid DESC LIMIT 1`
      )
      .get(`undo:${targetFactId}`) as { source_id?: string } | undefined;
    if (queuedUndo?.source_id) return String(queuedUndo.source_id);
  }
  const decisionCite = db
    .prepare(
      `SELECT o.source_id
       FROM narrative_facts f, json_each(f.citations_json) j
       JOIN originals o ON o.original_id=json_extract(j.value,'$.originalId')
       JOIN sources_cursor s ON s.source_id=o.source_id
       WHERE f.fact_id=? AND s.category='agent_decision' AND s.access_tier='full'
       LIMIT 1`
    )
    .get(targetFactId) as { source_id?: string } | undefined;
  if (decisionCite?.source_id) return String(decisionCite.source_id);
  const firstCite = db
    .prepare(
      `SELECT o.source_id
       FROM narrative_facts f
       JOIN originals o ON o.original_id=json_extract(f.citations_json,'$[0].originalId')
       JOIN sources_cursor s ON s.source_id=o.source_id
       WHERE f.fact_id=? AND s.access_tier='full'`
    )
    .get(targetFactId) as { source_id?: string } | undefined;
  return firstCite?.source_id ? String(firstCite.source_id) : undefined;
}

export function countReviewPendingOriginals(db: DatabaseSync): number {
  if (!db.isOpen) return 0;
  const row = db
    .prepare(
      `SELECT count(*) AS n
       FROM originals o
       JOIN sources_cursor s USING(source_id)
       WHERE o.domain=s.domain AND o.active=1 AND o.ingest_status='processed'
         AND json_extract(o.metadata_json,'$.reviewPending') IS NOT NULL
         AND s.collection_state='active' AND s.access_tier='full' AND s.category!='agent_decision'`
    )
    .get() as { n?: number } | undefined;
  return Number(row?.n ?? 0);
}

export function shouldRunIdleConsolidation(params: {
  db: DatabaseSync;
  now: number;
  lastConsolidationAt: number;
  hasActiveForeground: boolean;
}): boolean {
  if (params.hasActiveForeground || !params.db.isOpen) return false;
  if (params.now - params.lastConsolidationAt < IDLE_CONSOLIDATION_MIN_INTERVAL_MS) return false;
  return countReviewPendingOriginals(params.db) >= IDLE_CONSOLIDATION_MIN_PENDING;
}

/**
 * Finds active communication sources (`mail / sent / cli / mcp`) cited by due `urgent` work items
 * whose `last_synced_at` is older than 15 minutes so a quick single-source sync can check for
 * recent replies before firing an urgent interruption.
 */
export function findStaleUrgentSources(
  db: DatabaseSync,
  now: number,
  options?: {
    bindings?: readonly Binding[];
    paused?: readonly string[];
    alreadySynced?: Iterable<string>;
  }
): string[] {
  if (!db.isOpen) return [];
  const rows = db
    .prepare(
      `SELECT DISTINCT s.source_id
       FROM work_items w, json_each(w.citations_json) j
       JOIN originals o ON o.original_id=json_extract(j.value,'$.originalId')
       JOIN sources_cursor s ON s.source_id=o.source_id AND s.domain=w.domain
       WHERE w.progress_state NOT IN ('done','cancelled') AND w.muted=0
         AND json_extract(w.next_steps_json,'$.urgent')=1
         AND coalesce(json_extract(w.next_steps_json,'$.notifyAt'), w.next_check_at) <= ?
         AND s.collection_state='active' AND s.access_tier='full'
         AND s.category IN ('mail','sent','cli','mcp')
         AND (? - s.last_synced_at) > ?`
    )
    .all(now, now, PRE_URGENT_STALE_SOURCE_MS) as Array<{ source_id: string }>;
  if (!rows.length) return [];

  const pausedSet = new Set(options?.paused ?? []);
  const syncedSet = new Set(options?.alreadySynced ?? []);
  const rawIds = rows.map((r) => String(r.source_id)).filter((id) => !pausedSet.has(id));
  if (!rawIds.length) return [];

  const expanded = options?.bindings
    ? pairedTargets(
        options.bindings.filter((b) => !b.localOnly && !pausedSet.has(b.source)),
        rawIds
      )
    : rawIds;

  return expanded.filter((id) => !pausedSet.has(id) && !syncedSet.has(id));
}

export async function syncPreUrgentStaleSources(params: {
  rt: MainRuntime;
  store: LoomLiteDb;
  session: ReadSession;
  alreadySynced: Iterable<string>;
  now?: number;
}): Promise<{ syncedSources: string[]; added: number; gaps: string[]; calls: CoreCall[] }> {
  const now = params.now ?? Date.now();
  const { access } = params.session;
  const targets = findStaleUrgentSources(params.store.db, now, {
    bindings: access.auth.bindings,
    paused: access.auth.selection.paused,
    alreadySynced: params.alreadySynced,
  });
  if (!targets.length || params.session.controller.signal.aborted) {
    return { syncedSources: [], added: 0, gaps: [], calls: [] };
  }
  if (targets.every((id) => params.session.includesSource(id))) {
    const res = await collectLiteSources(params.store, params.session, targets);
    return { syncedSources: targets, added: res.added, gaps: res.gaps, calls: res.calls };
  }
  const child = new ReadSession(params.rt, access, undefined, targets, "event");
  const onAbort = () => child.close();
  params.session.controller.signal.addEventListener("abort", onAbort, { once: true });
  try {
    const res = await collectLiteSources(params.store, child, targets);
    return { syncedSources: targets, added: res.added, gaps: res.gaps, calls: res.calls };
  } finally {
    params.session.controller.signal.removeEventListener("abort", onAbort);
    child.close();
  }
}

export function trackInspectedFactId(tracked: Set<string>, factId: string): void {
  if (!factId) return;
  if (tracked.has(factId)) tracked.delete(factId);
  tracked.add(factId);
  while (tracked.size > MAX_TRACKED_FACT_INSPECT_IDS) {
    const oldest = tracked.values().next().value;
    if (oldest === undefined) break;
    tracked.delete(oldest);
  }
}

export function enrichFactSearchHits<
  T extends {
    targetId: string;
    cardId?: string;
    workId?: string;
    turnId?: string;
  },
>(db: DatabaseSync, hits: readonly T[], trackedFactIds?: Set<string>): T[] {
  if (!db.isOpen || !hits.length) return [...hits];
  const findCardForFact = db.prepare(
    `SELECT c.card_id, c.work_id, c.turn_id, c.card_state, c.domain, c.citations_json
     FROM work_cards c, narrative_facts f
     WHERE f.fact_id=? AND c.domain=f.domain AND c.card_state NOT IN ('dismissed','prepared')
       AND (
         (json_type(c.facets_json,'$.memoryInspect')='array'
           AND EXISTS (SELECT 1 FROM json_each(c.facets_json,'$.memoryInspect') WHERE value=f.fact_id))
         OR EXISTS (SELECT 1 FROM json_each(c.citations_json) WHERE json_extract(value,'$.factId')=f.fact_id)
         OR EXISTS (
           SELECT 1 FROM json_each(c.citations_json) cj, json_each(f.citations_json) fj
           WHERE json_extract(cj.value,'$.originalId')=json_extract(fj.value,'$.originalId')
         )
       )
     ORDER BY (c.card_state='open') DESC, c.updated_at DESC, c.rowid DESC
     LIMIT 8`
  );
  const findTurn = db.prepare("SELECT turn_id, domain, citations_json FROM agent_turns WHERE turn_id=?");

  return hits.map((hit) => {
    if (!hit.targetId.startsWith("fact:") || hit.cardId) return hit;
    const factId = hit.targetId.slice("fact:".length);
    if (!factId) return hit;
    const candidates = findCardForFact.all(factId) as Array<{
      card_id: string;
      work_id: string | null;
      turn_id: string | null;
      card_state: string;
      domain: LiteDomain;
      citations_json: string;
    }>;
    for (const c of candidates) {
      if (c.citations_json !== "[]" && !permitted(db, c, false)) continue;
      let turnId: string | undefined;
      if (c.turn_id) {
        const turnRow = findTurn.get(c.turn_id) as
          | { turn_id: string; domain: LiteDomain; citations_json: string }
          | undefined;
        if (turnRow && (turnRow.citations_json === "[]" || permitted(db, turnRow, false))) {
          turnId = turnRow.turn_id;
        }
      }
      // Non-open cards (`handled` / `superseded`) are only hydrated into view when anchored to a permitted turn.
      // Without a permitted `turnId`, linking them directly dead-ends in `dr.work.notInScope`.
      if (c.card_state !== "open" && !turnId) continue;
      return {
        ...hit,
        cardId: c.card_id,
        ...(c.work_id ? { workId: c.work_id } : {}),
        ...(turnId ? { turnId } : {}),
      };
    }
    if (trackedFactIds) trackInspectedFactId(trackedFactIds, factId);
    return {
      ...hit,
      cardId: `fact-inspect:${factId}`,
    };
  });
}

export function searchTurnsWithFactInspect(
  db: DatabaseSync,
  options: LiteTurnSearchQuery,
  enabled: boolean,
  trackedFactIds?: Set<string>
) {
  if (!enabled || !db.isOpen) {
    return {
      hits: [],
      indexing: {
        complete: true,
        indexedTurns: 0,
        totalTurns: 0,
        indexedCards: 0,
        totalCards: 0,
        pendingDirty: 0,
      },
    };
  }
  const res = searchLoomHistory(db, options);
  return { ...res, hits: enrichFactSearchHits(db, res.hits, trackedFactIds) };
}

export function appendReadOnlyFactInspectCards(
  db: DatabaseSync,
  view: LiteView,
  enabled: boolean,
  trackedFactIds: ReadonlySet<string>
): LiteView {
  if (!enabled || !db.isOpen || trackedFactIds.size === 0) return view;
  const existingCardIds = new Set(view.cards.map((c) => c.id));
  const loadFact = db.prepare("SELECT * FROM narrative_facts WHERE fact_id=?");
  const extraCards: LiteCardView[] = [];

  const hydrateCite = (domain: LiteDomain, r: LiteCitation): LiteCitation => {
    if (!r.originalId) return { originalId: "", title: "本人设定", quote: r.quote, factId: r.factId };
    const o = original(db, r.originalId, domain, false);
    if (!o) {
      return { originalId: r.originalId, title: "原件暂不可用", quote: r.quote, factId: r.factId };
    }
    const pos = r.quote ? Math.max(0, o.raw_text.indexOf(r.quote) - 220) : 0;
    const text = o.raw_text.slice(pos, pos + 2500);
    const srcMeta = db
      .prepare("SELECT category, project_scope_id FROM sources_cursor WHERE source_id=?")
      .get(o.source_id) as { category?: string; project_scope_id?: string | null } | undefined;
    return {
      originalId: o.original_id,
      title: o.title,
      locator: o.locator,
      text,
      at: o.occurred_at,
      quote: r.quote,
      factId: r.factId,
      ...(srcMeta?.project_scope_id ? { projectId: srcMeta.project_scope_id } : {}),
      ...(srcMeta?.category ? { sourceCategory: srcMeta.category } : {}),
      ...citationAudio(o, r.quote),
    };
  };

  for (const factId of trackedFactIds) {
    const syntheticId = `fact-inspect:${factId}`;
    if (existingCardIds.has(syntheticId)) continue;
    const f = loadFact.get(factId) as unknown as Fact | undefined;
    if (!f || !permitted(db, f, false)) continue;
    const citations = refsOf(f).map((r) => hydrateCite(f.domain, r));
    const factView: LiteFactView = {
      id: f.fact_id,
      text: f.narrative,
      validFrom: f.valid_from,
      invalidAt: f.invalid_at ?? undefined,
      createdAt: f.created_at,
      recordedUntil: f.recorded_until ?? undefined,
      ownerCorrection: Boolean(f.correction_note) && f.basis_kind === "owner",
      basisKind: f.basis_kind,
      factKind: f.fact_kind,
      scopeTarget: f.scope_target !== "*" ? f.scope_target : undefined,
      ...(f.fact_kind === "preference" && f.basis_kind === "inferred"
        ? {
            preferenceEvidenceCount: preferenceEvidenceCount(f),
            preferenceStopped: isPreferenceStopped(f),
          }
        : {}),
      citations,
    };
    extraCards.push({
      id: syntheticId,
      domain: f.domain,
      title: f.topic_key || "记忆核查",
      statusBadge: permitted(db, f, true) ? "记忆核查" : "仅本机",
      preparedSummary: f.narrative.slice(0, 160),
      facets: { memoryInspect: [f.fact_id] },
      facts: [factView],
      citations,
      state: "superseded",
      updatedAt: f.created_at,
    });
  }

  return extraCards.length ? { ...view, cards: [...view.cards, ...extraCards] } : view;
}
