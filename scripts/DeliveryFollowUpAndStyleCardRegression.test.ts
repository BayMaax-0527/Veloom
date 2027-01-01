import assert from "node:assert/strict";
import test from "node:test";
import type { LiteFacets } from "@veloom/shared/LoomLite.js";
import { LoomLiteDb } from "../packages/context-loom/src/lite/LoomLiteDb.js";
import { buildMemoryDrawerView } from "../packages/context-loom/src/lite/LoomMemoryDrawer.js";
import {
  createManualStylePreference,
  registerOutboundFollowUp,
  surfaceOverdueFollowUpDrafts,
} from "../packages/context-loom/src/lite/LoomOutboundFollowUp.js";
import { type Card, getWork, steps } from "../packages/context-loom/src/lite/LoomWork.js";

test("VEL-DEEP-02: outbound reply with followUpExpectation tracks awaiting_other (zero new tables), auto-closes on inbound reply, and wakes downstream", () => {
  const store = new LoomLiteDb(":memory:");
  const now = Date.parse("2026-12-31T10:00:00+08:00");

  store.source({
    source_id: "mail:work",
    category: "mail",
    domain: "work",
    collection_state: "active",
    access_tier: "full",
  });

  const inboundOrigId = store.ingest({
    source_id: "mail:work",
    domain: "work",
    external_object: "mail-100",
    version_stamp: "v1",
    origin_class: "direct",
    actor_id: "vendor@partner.example",
    actor_name: "Partner PM",
    thread_key: "thread-contract-42",
    title: "合同条款确认",
    locator: "mail:100",
    raw_text: "请确认附件合同条款。",
    occurred_at: now - 3600_000,
    observed_at: now - 3600_000,
  });

  const facets: LiteFacets = {
    replyDrafts: [
      {
        id: "draft-1",
        revision: 1,
        sourceRef: inboundOrigId,
        bodyText: "条款已修改，请在明天 18:00 前回复确认。",
        subject: "Re: 合同条款确认",
        channel: "email",
        recipient: "vendor@partner.example",
        deliveryAvailable: true,
        followUpExpectation: {
          expectsReply: true,
          expectedByMs: now + 24 * 3600_000,
          counterpartyName: "Partner PM",
          topic: "等待 Partner PM 确认合同条款",
        },
      },
    ],
  };

  const cardId = store.card(
    {
      domain: "work",
      card_state: "open",
      title: "回复合同条款",
      status_badge: "待发信",
      due_label: "",
      prepared_summary: "已备好合同回信草稿",
      facets_json: JSON.stringify(facets),
      initial_snap_json: JSON.stringify(facets),
      citations_json: JSON.stringify([{ originalId: inboundOrigId }]),
      dedupe_key: "card-contract-42",
    },
    now
  );

  // 1) Delivery accepted/verified -> zero-new-table awaiting_other work item created with watch
  const card = store.db.prepare("SELECT * FROM work_cards WHERE card_id=?").get(cardId) as unknown as Card;
  const reg = registerOutboundFollowUp(store, {
    card,
    draft: facets.replyDrafts![0]!,
    receiptOriginalId: inboundOrigId,
    now,
  });
  assert.equal(reg.tracked, true);

  const cardRow = store.db.prepare("SELECT work_id FROM work_cards WHERE card_id=?").get(cardId) as {
    work_id?: string | null;
  };
  assert.equal(cardRow.work_id ?? null, null);
  assert.ok(reg.workId);
  const trackedWork = getWork(store.db, reg.workId!);
  assert.ok(trackedWork);
  assert.equal(trackedWork.item_kind, "awaiting_other");
  assert.equal(trackedWork.progress_state, "open");
  const trackedSteps = steps(trackedWork);
  assert.equal(trackedSteps.watch?.source, "mail:work");
  assert.equal(trackedSteps.watch?.thread, "thread-contract-42");
  assert.equal(trackedSteps.outboundFollowUp?.expectedBy, now + 24 * 3600_000);

  // Attach a downstream work item waiting on trackedWork
  store.db
    .prepare(
      `INSERT INTO work_items(work_id,domain,item_kind,origin,revision,title,progress_state,progress_note,muted,next_steps_json,citations_json,created_at,updated_at)
       VALUES('w-downstream','work','owner_todo','inferred',1,'安排法务盖章','open','',0,?,?,?,?)`
    )
    .run(
      JSON.stringify({ waitingOnWorkId: trackedWork.work_id, waitingCondition: "合同确认后盖章" }),
      JSON.stringify([{ originalId: inboundOrigId }]),
      now,
      now
    );

  // Group mail should still wake S2, but a colleague's status update cannot release the downstream task.
  const colleague = store.ingest({
    source_id: "mail:work",
    domain: "work",
    external_object: "mail-100b",
    version_stamp: "v1",
    origin_class: "direct",
    actor_id: "colleague@example.test",
    thread_key: "thread-contract-42",
    title: "Re: 合同条款确认",
    locator: "mail:100b",
    raw_text: "还在等供应商回复。",
    occurred_at: now + 4000,
    observed_at: now + 4000,
  });
  assert.equal(
    store.db.prepare("SELECT fast_wake FROM originals WHERE original_id=?").get(colleague)?.fast_wake,
    1
  );
  assert.equal(getWork(store.db, trackedWork.work_id)?.progress_state, "open");
  assert.equal(getWork(store.db, "w-downstream")?.next_check_at, null);

  // 2) Counterparty replies on time -> auto-closes awaiting_other and schedules downstream recheck
  store.ingest({
    source_id: "mail:work",
    domain: "work",
    external_object: "mail-101",
    version_stamp: "v1",
    origin_class: "direct",
    actor_id: "vendor@partner.example",
    actor_name: "Partner PM",
    thread_key: "thread-contract-42",
    title: "Re: 合同条款确认",
    locator: "mail:101",
    raw_text: "已确认无异议，可以盖章。",
    occurred_at: now + 3600_000,
    observed_at: now + 3600_000,
  });

  const resolvedWork = getWork(store.db, trackedWork.work_id)!;
  assert.equal(resolvedWork.progress_state, "done");
  assert.ok(steps(resolvedWork).outboundFollowUp?.resolvedOriginalId);
  const downstreamAfter = getWork(store.db, "w-downstream")!;
  assert.ok(downstreamAfter.next_check_at !== null);
});

test("VEL-DEEP-02: overdue outbound follow-up surfaces a single gentle draft card and manual style cards surface in MemoryDrawer", () => {
  const store = new LoomLiteDb(":memory:");
  const now = Date.parse("2026-12-31T10:00:00+08:00");

  store.source({
    source_id: "mail:work",
    category: "mail",
    domain: "work",
    collection_state: "active",
    access_tier: "full",
  });

  const origId = store.ingest({
    source_id: "mail:work",
    domain: "work",
    external_object: "mail-200",
    version_stamp: "v1",
    origin_class: "direct",
    actor_id: "finance@corp.example",
    actor_name: "Finance Lead",
    thread_key: "thread-invoice-9",
    title: "报销审批",
    locator: "mail:200",
    raw_text: "报销单已提交。",
    occurred_at: now - 72 * 3600_000,
    observed_at: now - 72 * 3600_000,
  });

  const facets: LiteFacets = {
    replyDrafts: [
      {
        id: "draft-overdue",
        revision: 1,
        sourceRef: origId,
        bodyText: "麻烦尽快审核报销单。",
        subject: "Re: 报销审批",
        channel: "email",
        recipient: "finance@corp.example",
        deliveryAvailable: true,
        followUpExpectation: {
          expectsReply: true,
          expectedByMs: now - 3600_000, // already past due relative to checkAt below
          counterpartyName: "Finance Lead",
        },
      },
    ],
  };

  const sentAt = now - 48 * 3600_000;
  const cardId = store.card(
    {
      domain: "work",
      card_state: "open",
      title: "报销催审",
      status_badge: "待发信",
      due_label: "",
      prepared_summary: "报销审批邮件",
      facets_json: JSON.stringify(facets),
      initial_snap_json: JSON.stringify(facets),
      citations_json: JSON.stringify([{ originalId: origId }]),
      dedupe_key: "card-invoice-9",
    },
    sentAt
  );

  const overdueCard = store.db
    .prepare("SELECT * FROM work_cards WHERE card_id=?")
    .get(cardId) as unknown as Card;
  const overdueReg = registerOutboundFollowUp(store, {
    card: overdueCard,
    draft: facets.replyDrafts![0]!,
    receiptOriginalId: origId,
    now: sentAt,
  });
  assert.equal(overdueReg.tracked, true);

  // Overdue check -> surfaces exactly 1 follow-up draft card, idempotent on second tick
  const firstTick = surfaceOverdueFollowUpDrafts(store, now);
  assert.equal(firstTick.length, 1);
  const secondTick = surfaceOverdueFollowUpDrafts(store, now + 60_000);
  assert.equal(secondTick.length, 0);

  // Manual style card -> Principal locked, carries styleCategory, visible in MemoryDrawer
  const styleId = createManualStylePreference(store, {
    domain: "work",
    scopeTarget: "finance@corp.example",
    styleCategory: "reporting",
    text: "向财务团队发邮件时附表总计放在第一段，金额保留两位小数。",
    now,
  });
  const drawer = buildMemoryDrawerView(store, "work", now + 1000);
  const styleItem = drawer.rulesAndPreferences.find((item) => item.id === styleId);
  assert.ok(styleItem);
  assert.equal(styleItem.ownerCorrection, true);
  assert.equal(styleItem.styleCategory, "reporting");
  assert.equal(styleItem.scopeTarget, "finance@corp.example");
});
