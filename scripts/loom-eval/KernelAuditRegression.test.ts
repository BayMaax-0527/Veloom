import assert from "node:assert/strict";
import test from "node:test";
import type { LiteFacets } from "@veloom/shared/LoomLite.js";
import { actOnCard } from "../../packages/context-loom/src/lite/LoomCardActions.js";
import { consolidateDomainMemory } from "../../packages/context-loom/src/lite/LoomConsolidation.js";
import { chat, createManual } from "../../packages/context-loom/src/lite/LoomConversation.js";
import { LoomLiteDb } from "../../packages/context-loom/src/lite/LoomLiteDb.js";
import { buildMemoryDrawerView } from "../../packages/context-loom/src/lite/LoomMemoryDrawer.js";
import {
  createManualStylePreference,
  registerOutboundFollowUp,
  surfaceOverdueFollowUpDrafts,
} from "../../packages/context-loom/src/lite/LoomOutboundFollowUp.js";
import { publishPreMeetingBriefForMeeting } from "../../packages/context-loom/src/lite/LoomPreMeetingPush.js";
import {
  backupLite,
  clearOriginals,
  combineHistory,
  restoreLite,
} from "../../packages/context-loom/src/lite/LoomRetention.js";
import { nextWake, reserveBanner } from "../../packages/context-loom/src/lite/LoomSchedule.js";
import { searchLoomDetailed } from "../../packages/context-loom/src/lite/LoomSearch.js";
import { searchLoomHistory } from "../../packages/context-loom/src/lite/LoomTurnSearch.js";
import { type Card, getWork, permitted, steps } from "../../packages/context-loom/src/lite/LoomWork.js";
import { createVeloomSurfaceExtension } from "../../packages/context-loom/src/veloom/VeloomStoragePorts.js";
import { owner } from "../fixtures/CoreSamples.js";
import { evaluateBiTemporalDecisionGaps, evaluateClearedProactiveLeaks } from "./LiteReplayMetrics.js";

test("P2-R1-C-P0-2: nextWake uses $.calendar.start and skips cancelled/allDay/private/empty meetings", () => {
  const store = new LoomLiteDb(":memory:");
  const now = Date.now();
  const pastDtstamp = now - 72 * 3600_000;
  const futureStart = now + 2 * 3600_000;
  store.source({
    source_id: "cal:work",
    category: "calendar",
    domain: "work",
    collection_state: "active",
    access_tier: "full",
  });
  // Cancelled meeting starting in 10 min must NOT spin nextWake to now
  store.ingest({
    source_id: "cal:work",
    domain: "work",
    external_object: "cancelled-1",
    version_stamp: "v1",
    origin_class: "direct",
    title: "已取消会议",
    locator: "cal:c1",
    raw_text: "已取消",
    ingest_status: "processed",
    occurred_at: pastDtstamp,
    observed_at: now,
    metadata_json: JSON.stringify({
      calendar: {
        start: new Date(now + 10 * 60_000).toISOString(),
        end: new Date(now + 70 * 60_000).toISOString(),
        cancelled: true,
        attendees: ["alice@example.invalid"],
      },
    }),
  });
  // All-day event starting in 5 min must NOT trigger wake
  store.ingest({
    source_id: "cal:work",
    domain: "work",
    external_object: "allday-1",
    version_stamp: "v1",
    origin_class: "direct",
    title: "全天假期",
    locator: "cal:a1",
    raw_text: "假期",
    ingest_status: "processed",
    occurred_at: pastDtstamp,
    observed_at: now,
    metadata_json: JSON.stringify({
      calendar: {
        start: new Date(now + 5 * 60_000).toISOString(),
        end: new Date(now + 24 * 3600_000).toISOString(),
        allDay: true,
        attendees: ["alice@example.invalid"],
      },
    }),
  });
  // Zero-signal meeting must NOT spin nextWake
  store.ingest({
    source_id: "cal:work",
    domain: "work",
    external_object: "nosig-1",
    version_stamp: "v1",
    origin_class: "direct",
    title: "静默占位",
    locator: "cal:n1",
    raw_text: "占位",
    ingest_status: "processed",
    occurred_at: pastDtstamp,
    observed_at: now,
    metadata_json: JSON.stringify({
      calendar: {
        start: new Date(now + 15 * 60_000).toISOString(),
        end: new Date(now + 45 * 60_000).toISOString(),
      },
    }),
  });
  assert.equal(nextWake(store.db), Number.POSITIVE_INFINITY);

  // Real future meeting with stale DTSTAMP occurred_at and attendees MUST wake 30m before start
  store.ingest({
    source_id: "cal:work",
    domain: "work",
    external_object: "real-1",
    version_stamp: "v1",
    origin_class: "direct",
    title: "项目评审会",
    locator: "cal:r1",
    raw_text: "项目评审会",
    ingest_status: "processed",
    occurred_at: pastDtstamp,
    observed_at: now,
    metadata_json: JSON.stringify({
      calendar: {
        start: new Date(futureStart).toISOString(),
        end: new Date(futureStart + 3600_000).toISOString(),
        attendees: ["bob@example.invalid"],
      },
    }),
  });
  const wake = nextWake(store.db);
  assert.ok(Number.isFinite(wake));
  assert.ok(Math.abs(wake - (futureStart - 30 * 60_000)) < 2000);
  store.db.close();
});

test("P2-R1-C-P0-3 & P1-1 & P2-R2-E-P1-9: outbound follow-up preserves owner_todo, standalone card.work_id, and surfaces turn-linked overdue card", () => {
  const store = new LoomLiteDb(":memory:");
  const now = Date.now();
  store.source({
    source_id: "mail:work",
    category: "mail",
    domain: "work",
    collection_state: "active",
    access_tier: "full",
  });
  const orig = store.ingest({
    source_id: "mail:work",
    domain: "work",
    external_object: "m-1",
    version_stamp: "v1",
    origin_class: "direct",
    actor_id: "alice@example.invalid",
    actor_name: "Alice",
    thread_key: "t-1",
    title: "报价确认",
    locator: "mail:m-1",
    raw_text: "请确认报价。",
    occurred_at: now - 10_000,
    observed_at: now - 10_000,
  });

  // 1) Standalone card must NOT have work_cards.work_id mutated
  const standaloneFacets: LiteFacets = {
    replyDrafts: [
      {
        id: "d1",
        revision: 1,
        sourceRef: orig,
        recipient: "alice@example.invalid",
        subject: "报价确认",
        bodyText: "已发送报价。",
        channel: "email",
        deliveryAvailable: true,
        followUpExpectation: { expectsReply: true, expectedByMs: now - 1000, counterpartyName: "Alice" },
      },
    ],
  };
  const standaloneCardId = store.card(
    {
      domain: "work",
      card_state: "open",
      title: "回复报价",
      status_badge: "待发信",
      prepared_summary: "准备回复",
      facets_json: JSON.stringify(standaloneFacets),
      initial_snap_json: JSON.stringify(standaloneFacets),
      citations_json: JSON.stringify([{ originalId: orig }]),
      dedupe_key: "standalone-card-1",
    },
    now - 5000
  );
  const standaloneCard = store.db
    .prepare("SELECT * FROM work_cards WHERE card_id=?")
    .get(standaloneCardId) as unknown as Card;
  const regStandalone = registerOutboundFollowUp(store, {
    card: standaloneCard,
    draft: standaloneFacets.replyDrafts![0]!,
    receiptOriginalId: orig,
    now: now - 5000,
  });
  assert.equal(regStandalone.tracked, true);
  assert.equal(
    (
      store.db.prepare("SELECT work_id FROM work_cards WHERE card_id=?").get(standaloneCardId) as {
        work_id: string | null;
      }
    ).work_id,
    null
  );
  // nextWake must see overdue expectedBy even when next_check_at IS NOT NULL
  assert.ok(nextWake(store.db) <= now - 1000);

  // Overdue surfacing creates a linked agent_turns row
  const surfaced = surfaceOverdueFollowUpDrafts(store, now);
  assert.equal(surfaced.length, 1);
  const overdueCard = store.db
    .prepare("SELECT turn_id FROM work_cards WHERE card_id=?")
    .get(surfaced[0]!) as { turn_id: string | null };
  assert.ok(overdueCard.turn_id);
  const turn = store.db.prepare("SELECT role FROM agent_turns WHERE turn_id=?").get(overdueCard.turn_id!) as
    | { role?: string }
    | undefined;
  assert.equal(turn?.role, "assistant_proactive");

  // 2) Existing owner_todo MUST remain owner_todo and NOT auto-close on inbound reply
  const todoId = createManual(
    store,
    { op: "create", domain: "work", requestId: "todo-keep", title: "跟进 Alice 报价并走法务" },
    now
  );
  const todoCardId = store.card(
    {
      work_id: todoId,
      work_revision: 1,
      domain: "work",
      card_state: "open",
      title: "跟进 Alice 报价",
      status_badge: "待办",
      prepared_summary: "准备发邮件",
      facets_json: JSON.stringify(standaloneFacets),
      initial_snap_json: JSON.stringify(standaloneFacets),
      citations_json: JSON.stringify([{ originalId: orig }]),
      dedupe_key: "todo-card-1",
    },
    now
  );
  const todoCard = store.db
    .prepare("SELECT * FROM work_cards WHERE card_id=?")
    .get(todoCardId) as unknown as Card;
  const regTodo = registerOutboundFollowUp(store, {
    card: todoCard,
    draft: standaloneFacets.replyDrafts![0]!,
    receiptOriginalId: orig,
    now,
  });
  assert.equal(regTodo.tracked, true);
  assert.notEqual(regTodo.workId, todoId);
  const parentAfter = getWork(store.db, todoId)!;
  assert.equal(parentAfter.item_kind, "owner_todo");
  assert.equal(parentAfter.progress_state, "open");
  assert.equal(steps(parentAfter).waitingOnWorkId, regTodo.workId);

  store.ingest({
    source_id: "mail:work",
    domain: "work",
    external_object: "m-2",
    version_stamp: "v1",
    origin_class: "direct",
    actor_id: "alice@example.invalid",
    actor_name: "Alice",
    thread_key: "t-1",
    title: "Re: 报价确认",
    locator: "mail:m-2",
    raw_text: "同意报价",
    occurred_at: now + 5000,
    observed_at: now + 5000,
  });
  // store.ingest() automatically invokes resolveOutboundFollowUpOnInboundReply()
  assert.equal(getWork(store.db, regTodo.workId!)!.progress_state, "done");
  assert.equal(getWork(store.db, todoId)!.progress_state, "open");
  assert.equal(getWork(store.db, todoId)!.item_kind, "owner_todo");
  store.db.close();
});

test("P2-R2-E-P0-1: pre-meeting brief with manual todo keeps all citations and fences local_only", async () => {
  const store = new LoomLiteDb(":memory:");
  const now = Date.parse("2026-12-31T10:00:00+08:00");
  const canary = "机密合并报价9988";
  store.source({
    source_id: "cal:work",
    category: "calendar",
    domain: "work",
    collection_state: "active",
    access_tier: "full",
  });
  store.source({
    source_id: "mail:local",
    category: "mail",
    domain: "work",
    collection_state: "active",
    access_tier: "local_only",
  });
  const cal = store.ingest({
    source_id: "cal:work",
    domain: "work",
    external_object: "ev-sec",
    version_stamp: "v1",
    origin_class: "direct",
    title: "并购内部会",
    locator: "cal:sec",
    raw_text: "并购内部会",
    occurred_at: now,
    observed_at: now,
    metadata_json: JSON.stringify({
      calendar: {
        start: new Date(now + 20 * 60_000).toISOString(),
        end: new Date(now + 80 * 60_000).toISOString(),
        attendees: ["secret@example.invalid"],
      },
    }),
  });
  store.ingest({
    source_id: "mail:local",
    domain: "work",
    external_object: "mail-sec",
    version_stamp: "v1",
    origin_class: "direct",
    actor_id: "secret@example.invalid",
    title: "保密报价",
    locator: "mail:sec",
    raw_text: canary,
    occurred_at: now - 1000,
    observed_at: now - 1000,
  });
  // Insert an explicit uncited manual work item (citations_json = '[]') matching the meeting
  store.db
    .prepare(
      "INSERT INTO work_items(work_id,domain,item_kind,origin,revision,title,progress_state,progress_note,muted,next_steps_json,citations_json,created_at,updated_at) VALUES('w-uncited','work','owner_todo','manual',1,'并购内部会 核对清单','open','',0,'{}','[]',?,?)"
    )
    .run(now - 500, now - 500);
  const res = await publishPreMeetingBriefForMeeting(store, {
    domain: "work",
    meetingOriginalId: cal,
    now,
    external: false,
  });
  assert.equal(res.published, true);
  const turn = store.db
    .prepare("SELECT domain, citations_json, content_md FROM agent_turns WHERE turn_id=?")
    .get(res.turnId) as { domain: "work"; citations_json: string; content_md: string };
  assert.notEqual(turn.citations_json, "[]");
  assert.equal(permitted(store.db, turn, true), false);
  assert.equal(permitted(store.db, turn, false), true);
  assert.ok(turn.citations_json.includes("owner:work:local"));
  assert.ok(turn.citations_json.includes(cal));

  // Clearing the local source MUST erase the pre-meeting brief turn & card
  const localIds = (
    store.db.prepare("SELECT original_id FROM originals WHERE source_id='mail:local'").all() as Array<{
      original_id: string;
    }>
  ).map((r) => r.original_id);
  store.tx(() => clearOriginals(store.db, localIds, false));
  const leakMetric = evaluateClearedProactiveLeaks(store, [canary]);
  assert.equal(leakMetric.rate, 0);
  store.db.close();
});

test("P2-R2-E-P1-3 & P1-4: combineHistory rewrites owner:* citations, restoreLite prevents local_only downgrade, clearOriginals does not double-recover", () => {
  const local = new LoomLiteDb(":memory:");
  const incoming = new LoomLiteDb(":memory:");
  const now = Date.now();

  const ruleId = createManualStylePreference(incoming, {
    domain: "work",
    text: "回复统一先给结论",
    now,
  });
  assert.ok(ruleId);
  const incBackup = backupLite(incoming.db);

  local.source({
    source_id: "mail:shared",
    category: "mail",
    domain: "work",
    collection_state: "active",
    access_tier: "local_only",
  });
  const localBackup = backupLite(local.db);

  const merged = combineHistory(localBackup, incBackup);
  const importedRule = merged.data.narrative_facts.find((f) => String(f.fact_id) === ruleId);
  assert.ok(importedRule);
  assert.ok(String(importedRule.citations_json).includes("restored:owner:work:shared"));

  // Direct merge restore with an older 'full' backup must NEVER downgrade 'local_only'
  const fullSrcDb = new LoomLiteDb(":memory:");
  fullSrcDb.source({
    source_id: "mail:shared",
    category: "mail",
    domain: "work",
    collection_state: "active",
    access_tier: "full",
  });
  const fullBackup = backupLite(fullSrcDb.db);
  local.tx(() => restoreLite(local.db, fullBackup, true));
  const tier = (
    local.db.prepare("SELECT access_tier FROM sources_cursor WHERE source_id='mail:shared'").get() as {
      access_tier: string;
    }
  ).access_tier;
  assert.equal(tier, "local_only");

  // VeloomStoragePorts isTurnFullAccessOnly rejects empty citation object {}
  const wrapDriver = (targetDb: LoomLiteDb["db"]) =>
    ({
      exec: (sql: string) => targetDb.exec(sql),
      close: () => {},
      isOpen: true,
      isTransaction: false,
      supportsScalarFunctions: true,
      prepare: (sql: string) => {
        const stmt = targetDb.prepare(sql);
        return {
          run: (...args: unknown[]) => stmt.run(...(args as never[])),
          get: <T>(...args: unknown[]) => stmt.get(...(args as never[])) as T | undefined,
          all: <T>(...args: unknown[]) => stmt.all(...(args as never[])) as T[],
          iterate: <T>(...args: unknown[]) => stmt.iterate(...(args as never[])) as IterableIterator<T>,
        };
      },
    }) as Parameters<ReturnType<typeof createVeloomSurfaceExtension>["initSchema"]>[0];
  const ext = createVeloomSurfaceExtension({ includePanels: true });
  ext.initSchema(wrapDriver(local.db));
  local.db
    .prepare(
      "INSERT INTO agent_turns(turn_id,domain,role,content_md,citations_json,unread,created_at) VALUES('t-empty-obj','work','assistant_reply','x','[{}]',0,?)"
    )
    .run(now);
  local.db
    .prepare(
      "INSERT INTO surface_states(owner_id,block_id,slot,digest,revision,changes) VALUES('t-empty-obj','',0,'d',1,'{}')"
    )
    .run();
  const snap = ext.snapshotTables!(wrapDriver(local.db));
  assert.equal(snap.surface_states, undefined);

  // Double-recovery check: retired consolidated parent cleared must NOT clone recovered children
  const d = new LoomLiteDb(":memory:");
  d.source({
    source_id: "m1",
    category: "mail",
    domain: "work",
    collection_state: "active",
    access_tier: "full",
  });
  const o1 = d.ingest({
    source_id: "m1",
    domain: "work",
    external_object: "e1",
    version_stamp: "v1",
    origin_class: "direct",
    title: "E1",
    locator: "m1:1",
    raw_text: "事件一",
    occurred_at: now - 5000,
    observed_at: now - 5000,
  });
  const o2 = d.ingest({
    source_id: "m1",
    domain: "work",
    external_object: "e2",
    version_stamp: "v1",
    origin_class: "direct",
    title: "E2",
    locator: "m1:2",
    raw_text: "事件二",
    occurred_at: now - 4000,
    observed_at: now - 4000,
  });
  const child2 = d.fact(
    {
      domain: "work",
      fact_kind: "event",
      basis_kind: "evidence",
      topic_key: "proj",
      narrative: "事件二事实",
      valid_from: now - 4000,
      citations_json: JSON.stringify([{ originalId: o2 }]),
    },
    now - 3000
  );
  const sumId = d.fact(
    {
      domain: "work",
      fact_kind: "event",
      basis_kind: "evidence",
      topic_key: "proj",
      supersession_key: "consolidated:proj:1",
      narrative: "汇总事件",
      valid_from: now - 5000,
      citations_json: JSON.stringify([{ originalId: o1 }, { originalId: o2 }]),
    },
    now - 2000
  );
  d.db
    .prepare("UPDATE narrative_facts SET recorded_until=?, superseded_by=? WHERE fact_id=?")
    .run(now - 1000, sumId, child2);
  // First retire o1 (marks summary retired and recovers child2 once)
  d.retire(o1, now - 500);
  const afterRetireCount = Number(
    (
      d.db
        .prepare(
          "SELECT COUNT(*) n FROM narrative_facts WHERE recorded_until IS NULL AND narrative='事件二事实'"
        )
        .get() as { n: number }
    ).n
  );
  assert.equal(afterRetireCount, 1);
  // Clearing o1 afterwards must NOT clone another active child2
  d.tx(() => clearOriginals(d.db, [o1], false));
  const afterClearCount = Number(
    (
      d.db
        .prepare(
          "SELECT COUNT(*) n FROM narrative_facts WHERE recorded_until IS NULL AND narrative='事件二事实'"
        )
        .get() as { n: number }
    ).n
  );
  assert.equal(afterClearCount, 1);

  local.db.close();
  incoming.db.close();
  fullSrcDb.db.close();
  d.db.close();
});

test("P2-R2-E-P1-5: consolidation slices valid-time history when reconciling earlier decision", async () => {
  const store = new LoomLiteDb(":memory:");
  const t1 = Date.parse("2026-01-01T00:00:00Z");
  const t2 = Date.parse("2026-03-01T00:00:00Z");
  const now = Date.parse("2026-04-01T00:00:00Z");
  store.source({
    source_id: "mail:work",
    category: "mail",
    domain: "work",
    collection_state: "active",
    access_tier: "full",
  });
  const o1 = store.ingest({
    source_id: "mail:work",
    domain: "work",
    external_object: "d1",
    version_stamp: "v1",
    origin_class: "direct",
    title: "预算上限",
    locator: "m:1",
    raw_text: "预算上限 500k",
    occurred_at: t1,
    observed_at: t1,
  });
  const o2 = store.ingest({
    source_id: "mail:work",
    domain: "work",
    external_object: "d2",
    version_stamp: "v1",
    origin_class: "direct",
    title: "预算上限调整",
    locator: "m:2",
    raw_text: "预算上限调整为 800k",
    occurred_at: t2,
    observed_at: t2,
  });
  store.fact(
    {
      domain: "work",
      fact_kind: "decision",
      basis_kind: "evidence",
      topic_key: "budget",
      scope_target: "proj",
      supersession_key: "cap_v1",
      narrative: "预算上限 500k",
      valid_from: t1,
      citations_json: JSON.stringify([{ originalId: o1 }]),
    },
    t1
  );
  store.fact(
    {
      domain: "work",
      fact_kind: "decision",
      basis_kind: "evidence",
      topic_key: "budget",
      scope_target: "proj",
      supersession_key: "cap_v2",
      narrative: "预算上限 800k",
      valid_from: t2,
      citations_json: JSON.stringify([{ originalId: o2 }]),
    },
    t2
  );
  const res = await consolidateDomainMemory(
    store,
    {
      now,
      owner: "test",
      role: "assistant",
      signal: new AbortController().signal,
      infer: async () =>
        JSON.stringify({
          foldedSummary: null,
          reconciledDecisions: [{ keepFactId: "D2", retireFactIds: ["D1"], supersessionKey: "cap" }],
        }),
    },
    "work",
    { force: true }
  );
  assert.equal(res.reconciledDecisionCount, 1);
  assert.equal(evaluateBiTemporalDecisionGaps(store).rate, 0);
  store.db.close();
});

test("P2-R2-E-P1-10: removed chat_message quote fails closed", async () => {
  const store = new LoomLiteDb(":memory:");
  const now = Date.now();
  store.source({
    source_id: "chat:revoked-1",
    category: "chat",
    domain: "work",
    collection_state: "removed",
    access_tier: "full",
  });
  await assert.rejects(
    chat(
      store,
      {
        now,
        owner: "test",
        role: "assistant",
        signal: new AbortController().signal,
        infer: async () => {
          throw new Error("must not call model");
        },
      },
      {
        op: "chat",
        domain: "work",
        text: "总结一下",
        attachments: [
          {
            id: "att-1",
            name: "quote",
            kind: "quote",
            quote: {
              sourceKind: "chat_message",
              sourceId: "msg-1",
              sessionId: "revoked-1",
              domain: "work",
              text: "这是一段被撤回的聊天记录引用",
              startOffset: 0,
              endOffset: 14,
              versionDigest: "v1",
            },
          },
        ],
      },
      false,
      undefined,
      {
        auth: { selection: owner, engine: "test", bindings: [], revision: 1 },
        userId: "u-chat",
        replyId: "r-chat",
        finish: () => {},
        execute: async () => {
          throw new Error("must not execute");
        },
      }
    ),
    /已撤回|已清除/
  );
  store.db.close();
});

test("P2-R2-E-P2-5 & P1-12 & P2-1 & P3-1: pre_meeting quota exemption, dismiss refreshUnread, stopword search, multi-term history, drawer permitted", async () => {
  const store = new LoomLiteDb(":memory:");
  const now = Date.now();
  store.db
    .prepare(
      "INSERT INTO agent_turns(turn_id,domain,role,content_md,citations_json,unread,created_at) VALUES('pre_meeting:1','work','assistant_proactive','会前1','[]',1,?)"
    )
    .run(now - 20_000);
  store.db
    .prepare(
      "INSERT INTO agent_turns(turn_id,domain,role,content_md,citations_json,unread,created_at) VALUES('pre_meeting:2','work','assistant_proactive','会前2','[]',1,?)"
    )
    .run(now - 10_000);
  store.db
    .prepare(
      "INSERT INTO agent_turns(turn_id,domain,role,content_md,citations_json,unread,created_at) VALUES('normal:1','work','assistant_proactive','常规提醒','[]',1,?)"
    )
    .run(now);
  // Two pre_meeting banners must NOT consume the 2/day normal proactive banner quota
  const release = reserveBanner(store, now, now, false, ["normal:1"]);
  assert.ok(release);
  release();

  // Dismissing a card clears unread on its parent turn
  const cardId = store.card(
    {
      turn_id: "normal:1",
      domain: "work",
      dedupe_key: "normal-card-1",
      title: "常规提醒",
      status_badge: "待处理",
      prepared_summary: "常规提醒内容",
      facets_json: "{}",
      initial_snap_json: "{}",
      citations_json: "[]",
      card_state: "open",
    },
    now
  );
  await actOnCard(
    store,
    { op: "dismiss", cardId },
    {
      now: now + 100,
      owner: "test",
      role: "assistant",
      signal: new AbortController().signal,
      infer: async () => "",
    }
  );
  const unread = (
    store.db.prepare("SELECT unread FROM agent_turns WHERE turn_id='normal:1'").get() as { unread: number }
  ).unread;
  assert.equal(unread, 0);

  // Stopword filtering in LoomSearch
  store.source({
    source_id: "mail:s",
    category: "mail",
    domain: "work",
    collection_state: "active",
    access_tier: "full",
  });
  store.ingest({
    source_id: "mail:s",
    domain: "work",
    external_object: "sw-1",
    version_stamp: "v1",
    origin_class: "direct",
    title: "量子芯片量产排期",
    locator: "m:sw",
    raw_text: "量子芯片量产排期定于第三季度",
    occurred_at: now,
    observed_at: now,
  });
  const searchRes = searchLoomDetailed(store.db, "我的关于量子芯片的排期", { domain: "work" });
  assert.ok(searchRes.hits.length >= 1);

  // Multi-term non-adjacent history search ("a b")
  store.db
    .prepare(
      "INSERT INTO agent_turns(turn_id,domain,role,content_md,citations_json,unread,created_at) VALUES('hist:ab','work','assistant_reply','alpha beta delta','[]',0,?)"
    )
    .run(now);
  const histRes = searchLoomHistory(store.db, { query: "alpha delta", domain: "work" });
  assert.ok(histRes.hits.some((h) => h.turnId === "hist:ab"));

  // Memory drawer filters mutedWorks via permitted()
  store.source({
    source_id: "mail:rm",
    category: "mail",
    domain: "work",
    collection_state: "active",
    access_tier: "full",
  });
  const rmOrig = store.ingest({
    source_id: "mail:rm",
    domain: "work",
    external_object: "rm-1",
    version_stamp: "v1",
    origin_class: "direct",
    title: "已移除",
    locator: "m:rm",
    raw_text: "已移除内容",
    occurred_at: now,
    observed_at: now,
  });
  store.db.prepare("UPDATE sources_cursor SET collection_state='removed' WHERE source_id='mail:rm'").run();
  store.db
    .prepare(
      "INSERT INTO work_items(work_id,domain,item_kind,origin,revision,title,progress_state,progress_note,muted,next_steps_json,citations_json,created_at,updated_at) VALUES('w-rm','work','owner_todo','inferred',1,'保密已移除任务','open','',1,'{}',?,?,?)"
    )
    .run(JSON.stringify([{ originalId: rmOrig }]), now, now);
  const drawer = buildMemoryDrawerView(store, "work", now);
  assert.equal(
    drawer.mutedWorks.some((w) => w.workId === "w-rm"),
    false
  );
  store.db.close();
});
