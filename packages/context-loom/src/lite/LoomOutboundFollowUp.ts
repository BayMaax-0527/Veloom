import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { LiteDomain, LiteFacets, LiteReplyDraft } from "@veloom/shared/LoomLite.js";
import { check, hash, key } from "../core/Contracts.js";
import { normalizeFileScopeTarget } from "./LoomContextSelection.js";
import { resolveNotificationTupleFromWorkInput, shouldDowngradeToDigest } from "./LoomPreference.js";

export interface OutboundFollowUpStore {
  readonly db: DatabaseSync;
  tx<T>(fn: () => T): T;
  source(input: {
    source_id: string;
    category: string;
    domain: LiteDomain;
    collection_state?: "active" | "paused" | "restored" | "removed";
    access_tier?: "full" | "local_only";
  }): void;
  fact(
    input: {
      domain: LiteDomain;
      fact_kind: "constraint" | "decision" | "preference" | "event" | "hypothesis";
      basis_kind: "evidence" | "owner" | "inferred";
      confidence: number;
      topic_key: string;
      scope_target: string;
      supersession_key?: string;
      narrative: string;
      preference_json?: string;
      valid_from: number;
      citations_json: string;
      correction_note?: string;
    },
    now?: number,
    opts?: { invalidate?: boolean }
  ): string;
  card(
    input: {
      turn_id?: string | null;
      work_id?: string;
      work_revision?: number;
      domain: LiteDomain;
      card_state: "open" | "prepared" | "handled" | "dismissed" | "superseded";
      title: string;
      status_badge: string;
      due_label: string;
      prepared_summary: string;
      facets_json: string;
      initial_snap_json: string;
      citations_json?: string;
      dedupe_key: string;
    },
    now?: number
  ): string;
}

import {
  active,
  type Card,
  getWork,
  insertTurn,
  original,
  refsOf,
  saveSteps,
  steps,
  type Work,
} from "./LoomWork.js";
import { scheduleDownstreamRecheck } from "./LoomWorkWaiting.js";

const DEFAULT_FOLLOW_UP_WINDOW_MS = 48 * 3600_000;
const WATCH_GRACE_AFTER_EXPECTED_MS = 7 * 24 * 3600_000;

export interface RegisterOutboundFollowUpInput {
  card: Pick<Card, "card_id" | "domain" | "title" | "work_id">;
  /** Actual sender mailbox for a standalone delivery, when known. */
  mailboxSource?: string;
  messageId?: string;
  draft: LiteReplyDraft;
  receiptOriginalId: string;
  now: number;
}

export interface RegisterOutboundFollowUpResult {
  tracked: boolean;
  workId?: string;
  expectedBy?: number;
}

/**
 * Attaches a zero-new-table outbound follow-up wait into `work_items.next_steps_json`
 * when a verified/accepted outbound draft carries an explicit reply expectation (or
 * belongs to an existing `awaiting_other` / watched work item).
 */
export function registerOutboundFollowUp(
  store: OutboundFollowUpStore,
  input: RegisterOutboundFollowUpInput
): RegisterOutboundFollowUpResult {
  const { card, draft, receiptOriginalId, now } = input;
  const db = store.db;
  const existingWork = card.work_id ? getWork(db, card.work_id) : undefined;
  const existingSteps = existingWork ? steps(existingWork) : undefined;

  const explicitExpects = draft.followUpExpectation?.expectsReply === true;
  const implicitAwaiting =
    Boolean(existingWork && active(existingWork)) &&
    (existingWork!.item_kind === "awaiting_other" || Boolean(existingSteps?.watch));

  if (!explicitExpects && !implicitAwaiting) {
    return { tracked: false };
  }

  const refOrig = draft.sourceRef ? original(db, draft.sourceRef, card.domain, false) : undefined;
  let sourceId = refOrig?.source_id || existingSteps?.watch?.source || input.mailboxSource;
  if (!sourceId && draft.channel === "email") {
    const activeMail = db
      .prepare(
        `SELECT source_id FROM sources_cursor
         WHERE domain=? AND category='mail' AND collection_state='active'
         ORDER BY last_synced_at DESC, source_id ASC
         LIMIT 1`
      )
      .get(card.domain) as { source_id?: string } | undefined;
    if (activeMail?.source_id) {
      sourceId = activeMail.source_id;
    }
  }
  const threadKey = refOrig?.thread_key || existingSteps?.watch?.thread || existingWork?.thread_key || "";
  const counterpartyId = refOrig?.actor_id || draft.recipient || existingWork?.counterparty_id || "";
  const counterpartyName =
    draft.followUpExpectation?.counterpartyName ||
    refOrig?.actor_name ||
    draft.recipient ||
    existingWork?.counterparty_name ||
    "";
  const expectedBy =
    draft.followUpExpectation?.expectedByMs && draft.followUpExpectation.expectedByMs > now
      ? draft.followUpExpectation.expectedByMs
      : now + DEFAULT_FOLLOW_UP_WINDOW_MS;

  const followUpPayload = {
    cardId: card.card_id,
    productId: draft.id,
    revision: draft.revision,
    channel: draft.channel,
    ...(draft.recipient ? { recipient: draft.recipient } : {}),
    ...(draft.subject ? { subject: draft.subject } : {}),
    ...(input.messageId ? { messageId: input.messageId } : {}),
    sentAt: now,
    expectedBy,
    ...(sourceId ? { sourceId } : {}),
    ...(threadKey ? { threadKey } : {}),
    ...(draft.sourceRef ? { sourceRef: draft.sourceRef } : {}),
  };

  if (existingWork && active(existingWork)) {
    const s = steps(existingWork);
    // Idempotent guard: do not duplicate if this exact delivery revision was already registered.
    if (
      s.outboundFollowUp &&
      s.outboundFollowUp.cardId === card.card_id &&
      s.outboundFollowUp.productId === draft.id &&
      s.outboundFollowUp.revision === draft.revision
    ) {
      return { tracked: true, workId: existingWork.work_id, expectedBy: s.outboundFollowUp.expectedBy };
    }
    // Preserve owner_todo & standing_watch items: spawn a linked child awaiting_other row
    // instead of overwriting item_kind in-place (which vanishes todos and auto-closes them on reply).
    if (existingWork.item_kind !== "awaiting_other") {
      const childWorkId = `fu_${key("outbound-followup-child", existingWork.work_id, card.card_id, draft.id, draft.revision).slice(0, 24)}`;
      const existingChild = getWork(db, childWorkId);
      if (existingChild) {
        return { tracked: true, workId: existingChild.work_id, expectedBy };
      }
      const childTitle =
        draft.followUpExpectation?.topic?.trim() ||
        (counterpartyName
          ? `等待 ${counterpartyName} 回复：${draft.subject || existingWork.title}`
          : `等待对方回复：${draft.subject || existingWork.title}`);
      const childSteps = {
        outboundFollowUp: followUpPayload,
        ...(sourceId
          ? {
              watch: {
                source: sourceId,
                ...(threadKey ? { thread: threadKey } : {}),
                until: expectedBy + WATCH_GRACE_AFTER_EXPECTED_MS,
              },
            }
          : {}),
        checkAt: expectedBy,
      };
      const childCitations = [
        ...(draft.sourceRef ? [{ originalId: draft.sourceRef }] : []),
        { originalId: receiptOriginalId },
      ];
      db.prepare(
        `INSERT INTO work_items(
           work_id, domain, item_kind, origin, revision, title, progress_state, progress_note, muted,
           counterparty_id, counterparty_name, thread_key, due_at, due_text, next_check_at,
           next_steps_json, citations_json, created_at, updated_at
         ) VALUES(?, ?, 'awaiting_other', 'inferred', 1, ?, 'open', '已外发，等待对方回复', 0, ?, ?, ?, ?, '', ?, ?, ?, ?, ?)`
      ).run(
        childWorkId,
        card.domain,
        childTitle,
        counterpartyId,
        counterpartyName,
        threadKey,
        expectedBy,
        expectedBy,
        JSON.stringify(childSteps),
        JSON.stringify(childCitations),
        now,
        now
      );
      s.waitingOnWorkId = childWorkId;
      s.waitingCondition = counterpartyName ? `等待 ${counterpartyName} 回复` : "等待对方回复";
      s.checkAt = Math.min(s.checkAt ?? Number.POSITIVE_INFINITY, expectedBy);
      saveSteps(db, existingWork, s);
      return { tracked: true, workId: childWorkId, expectedBy };
    }
    s.outboundFollowUp = followUpPayload;
    if (sourceId) {
      s.watch = {
        source: sourceId,
        ...(threadKey ? { thread: threadKey } : {}),
        until: expectedBy + WATCH_GRACE_AFTER_EXPECTED_MS,
      };
    }
    s.checkAt = Math.min(s.checkAt ?? Number.POSITIVE_INFINITY, expectedBy);
    db.prepare(
      "UPDATE work_items SET counterparty_id=CASE WHEN counterparty_id='' THEN ? ELSE counterparty_id END, counterparty_name=CASE WHEN counterparty_name='' THEN ? ELSE counterparty_name END, thread_key=CASE WHEN thread_key='' THEN ? ELSE thread_key END, updated_at=? WHERE work_id=?"
    ).run(counterpartyId, counterpartyName, threadKey, now, existingWork.work_id);
    saveSteps(db, existingWork, s);
    return { tracked: true, workId: existingWork.work_id, expectedBy };
  }

  // Standalone conversation draft card with explicit reply expectation -> create lightweight awaiting_other row
  const dedupeWorkId = `fu_${key("outbound-followup", card.card_id, draft.id, draft.revision).slice(0, 24)}`;
  const existingFollowWork = getWork(db, dedupeWorkId);
  if (existingFollowWork) {
    return { tracked: true, workId: existingFollowWork.work_id, expectedBy };
  }

  const title =
    draft.followUpExpectation?.topic?.trim() ||
    (counterpartyName
      ? `等待 ${counterpartyName} 回复：${draft.subject || card.title}`
      : `等待对方回复：${draft.subject || card.title}`);
  const nextSteps = {
    outboundFollowUp: followUpPayload,
    ...(sourceId
      ? {
          watch: {
            source: sourceId,
            ...(threadKey ? { thread: threadKey } : {}),
            until: expectedBy + WATCH_GRACE_AFTER_EXPECTED_MS,
          },
        }
      : {}),
    checkAt: expectedBy,
  };
  const citations = [
    ...(draft.sourceRef ? [{ originalId: draft.sourceRef }] : []),
    { originalId: receiptOriginalId },
  ];
  db.prepare(
    `INSERT INTO work_items(
       work_id, domain, item_kind, origin, revision, title, progress_state, progress_note, muted,
       counterparty_id, counterparty_name, thread_key, due_at, due_text, next_check_at,
       next_steps_json, citations_json, created_at, updated_at
     ) VALUES(?, ?, 'awaiting_other', 'inferred', 1, ?, 'open', '已外发，等待对方回复', 0, ?, ?, ?, ?, '', ?, ?, ?, ?, ?)`
  ).run(
    dedupeWorkId,
    card.domain,
    title,
    counterpartyId,
    counterpartyName,
    threadKey,
    expectedBy,
    expectedBy,
    JSON.stringify(nextSteps),
    JSON.stringify(citations),
    now,
    now
  );
  // Do NOT mutate standalone work_cards.work_id (breaks sibling products & turnAuthority invariants).
  // The origin card link is recorded in next_steps_json.outboundFollowUp.cardId above.
  return { tracked: true, workId: dedupeWorkId, expectedBy };
}

/**
 * Automatically closes matching `outboundFollowUp` awaiting work items when a non-owner
 * inbound reply arrives on the watched source/thread, and wakes downstream waiting items.
 */
const REPLY_SUBJECT_PREFIXES = [
  "re:",
  "re：",
  "fwd:",
  "fwd：",
  "fw:",
  "fw：",
  "回复:",
  "回复：",
  "转发:",
  "转发：",
] as const;

function normalizeReplySubject(subject: string | undefined | null): string {
  let out = (subject ?? "").trim().toLowerCase();
  let changed = true;
  while (changed) {
    changed = false;
    for (const prefix of REPLY_SUBJECT_PREFIXES) {
      if (out.startsWith(prefix)) {
        out = out.slice(prefix.length).trimStart();
        changed = true;
        break;
      }
    }
  }
  return out;
}

export function resolveOutboundFollowUpOnInboundReply(
  db: DatabaseSync,
  incoming: {
    originalId: string;
    domain: LiteDomain;
    sourceId: string;
    threadKey?: string | null;
    originClass?: string;
    occurredAt: number;
    actorId?: string | null;
    inReplyTo?: string;
    title?: string | null;
  },
  now = Date.now()
): string[] {
  if (incoming.originClass === "owner") return [];
  const threadKey = incoming.threadKey ?? "";
  const candidates = db
    .prepare(
      `SELECT * FROM work_items
       WHERE domain=? AND item_kind='awaiting_other'
         AND progress_state NOT IN ('done','cancelled') AND muted=0
         AND json_extract(next_steps_json,'$.outboundFollowUp.sentAt') IS NOT NULL
         AND json_extract(next_steps_json,'$.outboundFollowUp.resolvedOriginalId') IS NULL
         AND json_extract(next_steps_json,'$.watch.source')=?
         AND (
           json_extract(next_steps_json,'$.watch.thread') IS NULL
           OR json_extract(next_steps_json,'$.watch.thread')=''
           OR json_extract(next_steps_json,'$.watch.thread')=?
         )`
    )
    .all(incoming.domain, incoming.sourceId, threadKey) as unknown as Work[];

  const incomingActor = (incoming.actorId ?? "").trim().toLowerCase();
  const incomingTitle = normalizeReplySubject(incoming.title);
  const matches: Work[] = [];
  for (const w of candidates) {
    const s = steps(w);
    const fu = s.outboundFollowUp;
    if (!fu || incoming.occurredAt < fu.sentAt) continue;

    // The watch already woke S2. Only unambiguous replies may release downstream
    // work immediately. A shared thread, a sender or a subject alone cannot do so.
    const expectedActor = (
      fu.channel === "email" && fu.recipient?.includes("@") ? fu.recipient : w.counterparty_id || fu.recipient
    )
      ?.trim()
      .toLowerCase();
    if (!incomingActor || incomingActor !== expectedActor) continue;
    if (!s.watch?.thread) {
      if (fu.channel === "email" && incoming.inReplyTo && fu.messageId) {
        if (fu.messageId !== incoming.inReplyTo) continue;
        // The direct recipient may edit the subject. The delivery ID still identifies this message.
        matches.length = 0;
        matches.push(w);
        break;
      }
      if (!incomingTitle || incomingTitle !== normalizeReplySubject(fu.subject)) continue;
    }
    matches.push(w);
  }
  // Keep existing thread watches and plugin events independent. Subject-only
  // matching cannot disambiguate multiple standalone mail cards.
  if (
    matches.length > 1 &&
    matches.some((w) => {
      const s = steps(w);
      return !s.watch?.thread && s.outboundFollowUp?.channel === "email";
    })
  )
    return [];
  const closedIds: string[] = [];
  for (const w of matches) {
    const s = steps(w);
    const fu = s.outboundFollowUp!;
    fu.resolvedOriginalId = incoming.originalId;
    s.checkAt = undefined;
    s.notifyAt = undefined;
    s.watch = undefined;
    const refs = refsOf(w);
    const nextRefs = refs.some((r) => r.originalId === incoming.originalId)
      ? refs
      : [...refs, { originalId: incoming.originalId }];

    db.prepare(
      `UPDATE work_items
       SET progress_state='done', progress_note='对方已回复，自动销项',
           revision=revision+1, next_steps_json=?, next_check_at=NULL,
           citations_json=?, updated_at=?
       WHERE work_id=?`
    ).run(JSON.stringify(s), JSON.stringify(nextRefs), now, w.work_id);

    if (fu.overdueCardId) {
      db.prepare("UPDATE work_cards SET card_state='handled', updated_at=? WHERE card_id=?").run(
        now,
        fu.overdueCardId
      );
    }
    scheduleDownstreamRecheck(db, w.work_id, w.domain, now);
    closedIds.push(w.work_id);
  }
  return closedIds;
}

/**
 * Surfaces gentle, rate-limited follow-up draft cards for overdue outbound items that have
 * not received a reply by `expectedBy` and are not downgraded by notification preferences.
 */
export function surfaceOverdueFollowUpDrafts(store: OutboundFollowUpStore, now = Date.now()): string[] {
  const db = store.db;
  const overdueRows = db
    .prepare(
      `SELECT * FROM work_items
       WHERE item_kind='awaiting_other'
         AND progress_state IN ('open','acknowledged','in_progress')
         AND muted=0
         AND json_extract(next_steps_json,'$.outboundFollowUp.expectedBy') IS NOT NULL
         AND json_extract(next_steps_json,'$.outboundFollowUp.expectedBy')<=?
         AND json_extract(next_steps_json,'$.outboundFollowUp.resolvedOriginalId') IS NULL
         AND json_extract(next_steps_json,'$.outboundFollowUp.overdueCardId') IS NULL
       ORDER BY json_extract(next_steps_json,'$.outboundFollowUp.expectedBy') ASC
       LIMIT 10`
    )
    .all(now) as unknown as Work[];

  const createdCardIds: string[] = [];
  for (const w of overdueRows) {
    const s = steps(w);
    const fu = s.outboundFollowUp;
    if (!fu) continue;

    const citedOriginals = refsOf(w)
      .map((r) => original(db, r.originalId, w.domain, false))
      .filter((o): o is NonNullable<typeof o> => Boolean(o));

    const notifyTuple = resolveNotificationTupleFromWorkInput(w.domain, {
      title: w.title,
      counterpartyId: w.counterparty_id || fu.recipient,
      threadKey: w.thread_key || fu.threadKey,
      citedOriginals,
    });
    if (shouldDowngradeToDigest(db, notifyTuple?.tuple, now).downgrade) {
      continue;
    }

    const recipientLabel = w.counterparty_name || fu.recipient || "对方";
    const subject = fu.subject ? `跟进：${fu.subject}` : `跟进：${w.title}`;
    const draftBody = `${recipientLabel}您好，此前就「${fu.subject || w.title}」同步的事项想温和跟进一下当前进展，方便时麻烦回复确认，谢谢！`;
    const draftId = `fu-draft-${randomUUID().slice(0, 8)}`;
    const facets: LiteFacets = {
      replyDrafts: [
        {
          id: draftId,
          revision: 1,
          sourceRef: fu.sourceRef || "",
          bodyText: draftBody,
          subject,
          channel: fu.channel,
          ...(fu.recipient ? { recipient: fu.recipient } : {}),
          deliveryAvailable: Boolean(fu.sourceRef || (fu.channel === "email" && fu.recipient)),
        },
      ],
    };
    const dedupeKey = `overdue-followup:${w.work_id}:${fu.expectedBy}`;
    const citationsJson = w.citations_json || "[]";
    const summaryText = `已于此前外发，超过预期回复时间尚未收到 ${recipientLabel} 回复，已备好轻量跟进草稿供你审阅。`;
    const baseTurnId = `overdue_followup:${key(w.domain, w.work_id, fu.expectedBy)}`;
    const turnId = db.prepare("SELECT 1 FROM agent_turns WHERE turn_id=?").get(baseTurnId)
      ? baseTurnId
      : (() => {
          insertTurn(db, baseTurnId, w.domain, "assistant_proactive", summaryText, now, refsOf(w));
          return baseTurnId;
        })();
    const cardId = store.card(
      {
        turn_id: turnId,
        work_id: w.work_id,
        work_revision: w.revision,
        domain: w.domain,
        card_state: "open",
        title: `温和跟进：${w.title}`,
        status_badge: "超期未回",
        due_label: "待跟进",
        prepared_summary: summaryText,
        facets_json: JSON.stringify(facets),
        initial_snap_json: JSON.stringify(facets),
        citations_json: citationsJson,
        dedupe_key: dedupeKey,
      },
      now
    );

    fu.overdueCardId = cardId;
    s.checkAt = undefined;
    saveSteps(db, w, s);
    createdCardIds.push(cardId);
  }
  return createdCardIds;
}

export function createManualStylePreference(
  store: OutboundFollowUpStore,
  params: {
    domain?: LiteDomain;
    scopeTarget?: string;
    styleCategory?: "tone" | "salutation" | "structure" | "reporting";
    text: string;
    now?: number;
  }
): string {
  const domain: LiteDomain = params.domain ?? "work";
  const now = params.now ?? Date.now();
  const narrative = params.text.trim();
  check(narrative.length >= 2, "风格规则不能为空");
  const rawTarget = (params.scopeTarget ?? "").trim() || "*";
  const scopeTarget = rawTarget === "*" ? "*" : (normalizeFileScopeTarget(rawTarget) ?? rawTarget);
  const styleCategory = params.styleCategory ?? "tone";
  const sourceId = `owner:${domain}:shared`;

  return store.tx(() => {
    store.source({
      source_id: sourceId,
      category: "agent_decision",
      domain,
      collection_state: "active",
      access_tier: "full",
    });
    const evKey = hash("manual-style-v1", domain, scopeTarget, styleCategory, narrative);
    const meta = {
      v: 1 as const,
      kind: "style" as const,
      styleCategory,
      applicability: scopeTarget === "*" ? ("global" as const) : ("target" as const),
      status: "active" as const,
      evidenceKeys: [evKey],
    };
    return store.fact(
      {
        domain,
        fact_kind: "preference",
        basis_kind: "owner",
        confidence: 1,
        topic_key: `style:${styleCategory}`,
        scope_target: scopeTarget,
        supersession_key: `style:${styleCategory}:${hash(scopeTarget, narrative).slice(0, 16)}`,
        narrative,
        preference_json: JSON.stringify(meta),
        valid_from: now,
        citations_json: JSON.stringify([{ sourceId }]),
        correction_note: "",
      },
      now,
      { invalidate: false }
    );
  });
}
