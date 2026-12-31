import assert from "node:assert/strict";
import test from "node:test";
import { createLoomiToolHandlers } from "../apps/desktop/src/LoomiToolHandlers.js";
import { surfaceRecord } from "../apps/desktop/src/SurfaceStorage.js";
import { hash, type Request } from "../packages/context-loom/src/core/Contracts.js";
import { parseCommand } from "../packages/context-loom/src/lite/LoomCommandSchema.js";
import type { Context } from "../packages/context-loom/src/lite/LoomDecisions.js";
import { resolveEntityAliases } from "../packages/context-loom/src/lite/LoomEntityAliases.js";
import { LoomEvidenceScope } from "../packages/context-loom/src/lite/LoomEvidenceScope.js";
import { LoomLiteDb } from "../packages/context-loom/src/lite/LoomLiteDb.js";
import {
  buildMemoryDrawerView,
  rebindEntityAlias,
  unbindEntityAlias,
  withdrawMemoryFact,
} from "../packages/context-loom/src/lite/LoomMemoryDrawer.js";
import {
  buildPreMeetingBrief,
  listUpcomingMeetings,
} from "../packages/context-loom/src/lite/LoomPreMeetingBrief.js";
import {
  buildPreMeetingSurfaceSpec,
  findExistingPreMeetingBriefTurn,
  formatLocalIso,
  preMeetingBriefDedupeKey,
  publishPreMeetingBriefForMeeting,
  publishUpcomingPreMeetingBriefs,
  synthesizePreMeetingBrief,
  synthesizePreMeetingBriefFallback,
} from "../packages/context-loom/src/lite/LoomPreMeetingPush.js";
import { viewLoom } from "../packages/context-loom/src/lite/LoomView.js";
import type { LiteIO } from "../packages/context-loom/src/lite/LoomWork.js";
import {
  loomSearchInputSchema,
  serializeLoomSearchInputToCanonicalQuery,
} from "../packages/shared/src/LoomTools.js";
import { parseSurfaceReply, resolveWidget } from "../packages/shared/src/surface/SurfaceProtocol.js";

function createTestStore(): LoomLiteDb {
  return new LoomLiteDb(":memory:");
}

test("VEL-DEEP-04: MemoryDrawer projects all 4 lists, supports withdraw, and unbind/rebind blocks Rule 1 aliases", () => {
  const store = createTestStore();
  const now = Date.parse("2026-12-31T10:00:00+08:00");

  store.source({
    source_id: "mail:corp",
    category: "mail",
    domain: "work",
    collection_state: "active",
    access_tier: "full",
  });
  store.source({
    source_id: "cli:dingtalk",
    category: "cli",
    domain: "work",
    collection_state: "active",
    access_tier: "full",
  });

  // Rule 1 alias: dingtalk actor_id <-> audience.email
  const imOrigId = store.ingest({
    source_id: "cli:dingtalk",
    domain: "work",
    external_object: "msg-1",
    version_stamp: "v1",
    origin_class: "direct",
    actor_id: "dt_alice_01",
    actor_name: "Alice Lin",
    title: "预算同步",
    locator: "dingtalk:group1",
    raw_text: "下周二前给财务最终报价。",
    metadata_json: JSON.stringify({
      audience: { email: "alice.lin@corp.example", actorId: "dt_alice_01" },
    }),
    occurred_at: now - 3600_000,
    observed_at: now - 3600_000,
  });

  const constraintId = store.fact(
    {
      domain: "work",
      fact_kind: "constraint",
      basis_kind: "owner",
      confidence: 1,
      topic_key: "reporting",
      scope_target: "alice.lin@corp.example",
      narrative: "给 Alice 的汇报先给结论再给明细。",
      valid_from: now - 7200_000,
      citations_json: JSON.stringify([{ originalId: imOrigId }]),
    },
    now - 7200_000
  );

  const keyFactId = store.fact(
    {
      domain: "work",
      fact_kind: "decision",
      basis_kind: "evidence",
      confidence: 0.9,
      topic_key: "q1-budget",
      scope_target: "alice.lin@corp.example",
      narrative: "Q1 预算上限锁定为 120 万。",
      valid_from: now - 3600_000,
      citations_json: JSON.stringify([{ originalId: imOrigId }]),
    },
    now - 3600_000
  );

  // Notification downgrade preference (quiet topic)
  store.fact(
    {
      domain: "work",
      fact_kind: "preference",
      basis_kind: "inferred",
      confidence: 0.6,
      topic_key: "notify:digest",
      scope_target: "notify:abc123",
      narrative: "日常运维通报降级到每日汇总。",
      preference_json: JSON.stringify({
        v: 1,
        kind: "notification",
        applicability: "target",
        status: "active",
        evidenceKeys: ["evidence-key-0001", "evidence-key-0002", "evidence-key-0003"],
      }),
      valid_from: now - 1000,
      citations_json: JSON.stringify([{ originalId: imOrigId }]),
    },
    now - 1000
  );

  // Muted work item
  store.db
    .prepare(
      `INSERT INTO work_items(work_id,domain,item_kind,origin,revision,title,progress_state,progress_note,muted,counterparty_id,counterparty_name,next_steps_json,citations_json,created_at,updated_at)
       VALUES('w-muted','work','owner_todo','inferred',1,'跟进旧版本巡检','open','',1,'alice.lin@corp.example','Alice Lin','{}','[]',?,?)`
    )
    .run(now - 5000, now - 5000);

  const drawer = buildMemoryDrawerView(store, "work", now);
  assert.equal(drawer.rulesAndPreferences.length, 1);
  assert.equal(drawer.rulesAndPreferences[0]?.id, constraintId);
  assert.equal(drawer.keyFacts.length, 1);
  assert.equal(drawer.keyFacts[0]?.id, keyFactId);
  assert.equal(drawer.aliases.length, 1);
  assert.ok(drawer.aliases[0]!.members.includes("dt_alice_01"));
  assert.ok(drawer.aliases[0]!.members.includes("alice.lin@corp.example"));
  assert.equal(drawer.mutedWorks.length, 1);
  assert.equal(drawer.mutedWorks[0]?.workId, "w-muted");
  assert.equal(drawer.downgradedTopics.length, 1);

  // Unbind Rule 1 alias -> immediately separates entities and exposes unbound record
  const unbindFactId = unbindEntityAlias(store, "work", "dt_alice_01", "alice.lin@corp.example", now + 1000);
  const idxAfterUnbind = resolveEntityAliases(store.db, {
    domain: "work",
    external: false,
    activeSourcesOnly: true,
    now: now + 2000,
  });
  assert.equal(idxAfterUnbind.areVerifiedSameEntity("dt_alice_01", "alice.lin@corp.example"), false);

  const drawerAfterUnbind = buildMemoryDrawerView(store, "work", now + 2000);
  assert.equal(drawerAfterUnbind.unboundAliases.length, 1);
  assert.equal(drawerAfterUnbind.unboundAliases[0]?.factId, unbindFactId);

  // Rebind restores merge
  rebindEntityAlias(store, unbindFactId, now + 3000);
  const idxAfterRebind = resolveEntityAliases(store.db, {
    domain: "work",
    external: false,
    activeSourcesOnly: true,
    now: now + 4000,
  });
  assert.equal(idxAfterRebind.areVerifiedSameEntity("dt_alice_01", "alice.lin@corp.example"), true);

  // Withdraw key fact removes it from active drawer list
  withdrawMemoryFact(store, keyFactId, now + 5000);
  const drawerAfterWithdraw = buildMemoryDrawerView(store, "work", now + 6000);
  assert.equal(drawerAfterWithdraw.keyFacts.length, 0);
});

test("VEL-DEEP-04: PreMeetingBrief projects 1-hop cross-channel items for upcoming meeting and hides busy local_only events", () => {
  const store = createTestStore();
  const now = Date.parse("2026-12-31T10:00:00+08:00");

  store.source({
    source_id: "cal:work",
    category: "calendar",
    domain: "work",
    collection_state: "active",
    access_tier: "full",
  });
  store.source({
    source_id: "cal:busy",
    category: "calendar",
    domain: "work",
    collection_state: "active",
    access_tier: "local_only",
  });
  store.source({
    source_id: "cli:feishu",
    category: "cli",
    domain: "work",
    collection_state: "active",
    access_tier: "full",
  });

  // Upcoming meeting in 20 minutes
  const meetingOrigId = store.ingest({
    source_id: "cal:work",
    domain: "work",
    external_object: "cal-evt-1",
    version_stamp: "v1",
    origin_class: "direct",
    actor_id: "bob@corp.example",
    actor_name: "Bob Chen",
    title: "Q1 发布评审会",
    locator: "cal:evt1",
    raw_text:
      "日程 · 已安排 · Q1 发布评审会\n组织者 bob@corp.example\n地点 3F 会议室\n受邀者 bob@corp.example、Carol Wu",
    metadata_json: JSON.stringify({
      calendar: {
        start: new Date(now + 20 * 60_000).toISOString(),
        end: new Date(now + 80 * 60_000).toISOString(),
        cancelled: false,
        allDay: false,
        organizer: "bob@corp.example",
        location: "3F 会议室",
        attendees: ["bob@corp.example", "Carol Wu"],
      },
    }),
    occurred_at: now + 20 * 60_000,
    observed_at: now,
  });

  // Busy-only local_only calendar event MUST be excluded
  store.ingest({
    source_id: "cal:busy",
    domain: "work",
    external_object: "cal-busy-1",
    version_stamp: "v1",
    origin_class: "direct",
    actor_id: "",
    actor_name: "",
    title: "忙碌",
    locator: "cal:busy1",
    raw_text: "日程 · 已安排 · 忙碌",
    metadata_json: JSON.stringify({
      calendar: {
        start: new Date(now + 10 * 60_000).toISOString(),
        end: new Date(now + 40 * 60_000).toISOString(),
        cancelled: false,
        allDay: false,
      },
    }),
    occurred_at: now + 10 * 60_000,
    observed_at: now,
  });

  // Feishu message from Bob linked via audience.email (1-hop alias)
  const bobImOrigId = store.ingest({
    source_id: "cli:feishu",
    domain: "work",
    external_object: "fs-1",
    version_stamp: "v1",
    origin_class: "direct",
    actor_id: "fs_bob_99",
    actor_name: "Bob Chen",
    title: "发布风险清单",
    locator: "feishu:chat-1",
    raw_text: "我下午把压测报告发你。",
    metadata_json: JSON.stringify({
      audience: { email: "bob@corp.example", actorId: "fs_bob_99" },
    }),
    occurred_at: now - 1800_000,
    observed_at: now - 1800_000,
  });

  // Todo + awaiting_other tied to Bob's Feishu ID (not email!) -> must be recalled via 1-hop alias!
  store.db
    .prepare(
      `INSERT INTO work_items(work_id,domain,item_kind,origin,revision,title,progress_state,progress_note,muted,counterparty_id,counterparty_name,next_steps_json,citations_json,created_at,updated_at)
       VALUES('w-todo-bob','work','owner_todo','inferred',1,'核对发布检查单','open','',0,'fs_bob_99','Bob Chen','{}','[]',?,?),
             ('w-wait-bob','work','awaiting_other','inferred',1,'等待 Bob 提供压测报告','open','',0,'fs_bob_99','Bob Chen','{}','[]',?,?)`
    )
    .run(now - 3600_000, now - 3600_000, now - 1800_000, now - 1800_000);

  store.fact(
    {
      domain: "work",
      fact_kind: "decision",
      basis_kind: "owner",
      confidence: 1,
      topic_key: "release",
      scope_target: "fs_bob_99",
      narrative: "我方承诺发布前 24 小时冻结 schema 变更。",
      valid_from: now - 7200_000,
      citations_json: JSON.stringify([{ originalId: bobImOrigId }]),
    },
    now - 7200_000
  );

  const meetings = listUpcomingMeetings(store.db, "work", now);
  assert.equal(meetings.length, 1);
  assert.equal(meetings[0]?.originalId, meetingOrigId);
  assert.deepEqual(meetings[0]?.attendees, ["bob@corp.example", "Carol Wu"]);

  const brief = buildPreMeetingBrief(store, {
    domain: "work",
    meetingOriginalId: meetingOrigId,
    now,
  });
  assert.equal(brief.meeting?.title, "Q1 发布评审会");
  assert.ok(brief.matchedEntities.includes("fs_bob_99"));
  assert.equal(brief.openTodos.length, 1);
  assert.equal(brief.openTodos[0]?.id, "w-todo-bob");
  assert.equal(brief.awaitingOthers.length, 1);
  assert.equal(brief.awaitingOthers[0]?.id, "w-wait-bob");
  assert.equal(brief.ownCommitments.length, 1);
  assert.equal(brief.recentOriginals.length, 1);
  assert.ok(brief.coverageNote?.includes("仅本机来源"));
});

function extractVeloomUiFence(markdown: string): string {
  const match = /```veloom-ui\s*\n([\s\S]*?)\n```/.exec(markdown);
  assert.ok(match?.[1], "expected a veloom-ui fenced code block in proactive brief turn");
  return match[1];
}

function seedCalendarMeeting(
  store: LoomLiteDb,
  p: {
    sourceId: string;
    objectId: string;
    title: string;
    startAt: number;
    endAt: number;
    now: number;
    actorId?: string;
    actorName?: string;
    location?: string;
    attendees?: string[];
  }
) {
  return store.ingest({
    source_id: p.sourceId,
    domain: "work",
    external_object: p.objectId,
    version_stamp: "v1",
    origin_class: "direct",
    actor_id: p.actorId ?? "",
    actor_name: p.actorName ?? "",
    title: p.title,
    locator: `cal:${p.objectId}`,
    raw_text: `${p.title}\n受邀者 ${(p.attendees ?? []).join("、")}`,
    metadata_json: JSON.stringify({
      calendar: {
        start: new Date(p.startAt).toISOString(),
        end: new Date(p.endAt).toISOString(),
        cancelled: false,
        allDay: false,
        ...(p.actorId ? { organizer: p.actorId } : {}),
        ...(p.location ? { location: p.location } : {}),
        attendees: p.attendees ?? [],
      },
    }),
    occurred_at: p.startAt,
    observed_at: p.now,
  });
}

test("Proactive PreMeetingBrief: detects upcoming <=30m meeting, synthesizes via infer, validates Surface, and deduplicates durably", async () => {
  const store = createTestStore();
  const now = Date.parse("2026-12-31T10:00:00+08:00");
  store.source({
    source_id: "cal:work",
    category: "calendar",
    domain: "work",
    collection_state: "active",
    access_tier: "full",
  });
  store.source({
    source_id: "cli:feishu",
    category: "cli",
    domain: "work",
    collection_state: "active",
    access_tier: "full",
  });

  // Imminent meeting in 20 min (within 30 min window), distant meeting in 2h (outside), and solo block (skipped)
  const imminentMeetingId = seedCalendarMeeting(store, {
    sourceId: "cal:work",
    objectId: "evt-imminent",
    title: "云帆 3.0 续约评审会",
    startAt: now + 20 * 60_000,
    endAt: now + 80 * 60_000,
    now,
    actorId: "chen@corp.example",
    actorName: "陈明远",
    location: "5F 决策室",
    attendees: ["chen@corp.example", "林岚"],
  });
  seedCalendarMeeting(store, {
    sourceId: "cal:work",
    objectId: "evt-later",
    title: "下午周会",
    startAt: now + 120 * 60_000,
    endAt: now + 180 * 60_000,
    now,
    attendees: ["chen@corp.example"],
  });
  seedCalendarMeeting(store, {
    sourceId: "cal:work",
    objectId: "evt-solo",
    title: "个人深度专注",
    startAt: now + 15 * 60_000,
    endAt: now + 45 * 60_000,
    now,
    attendees: [],
  });

  const msgId = store.ingest({
    source_id: "cli:feishu",
    domain: "work",
    external_object: "fs-chen-1",
    version_stamp: "v1",
    origin_class: "direct",
    actor_id: "fs_chen_01",
    actor_name: "陈明远",
    title: "续约报价对齐",
    locator: "feishu:chen",
    raw_text: "续约折扣不低于 85 折，法务终稿今天中午前发你。",
    metadata_json: JSON.stringify({ audience: { email: "chen@corp.example", actorId: "fs_chen_01" } }),
    occurred_at: now - 1800_000,
    observed_at: now - 1800_000,
  });
  const refs = JSON.stringify([{ originalId: msgId }]);
  store.db
    .prepare(
      `INSERT INTO work_items(work_id,domain,item_kind,origin,revision,title,progress_state,progress_note,muted,counterparty_id,counterparty_name,next_steps_json,citations_json,created_at,updated_at)
       VALUES('w-renew-todo','work','owner_todo','inferred',1,'核对 Q4 验收签核表','open','待确认最后两项条款',0,'fs_chen_01','陈明远','{}',?,?,?),
             ('w-renew-wait','work','awaiting_other','inferred',1,'等待法务返回合同终稿','open','',0,'林岚','林岚','{}',?,?,?)`
    )
    .run(refs, now - 3600_000, now - 3600_000, refs, now - 1800_000, now - 1800_000);
  store.fact(
    {
      domain: "work",
      fact_kind: "constraint",
      basis_kind: "owner",
      confidence: 1,
      topic_key: "pricing-floor",
      scope_target: "chen@corp.example",
      narrative: "对外报价隐藏内部采购底价，折扣不得低于 85 折。",
      valid_from: now - 7200_000,
      citations_json: JSON.stringify([{ originalId: msgId }]),
    },
    now - 7200_000
  );

  const capturedRequests: Request[] = [];
  const mockInfer: LiteIO["infer"] = async (req) => {
    capturedRequests.push(req);
    return JSON.stringify({
      intro: "「云帆 3.0 续约评审会」将在 20 分钟后开始，已为你提炼 3 条核心要点与 2 项会中确认清单。",
      takeaways: [
        {
          title: "守住 85 折价格底线",
          detail: "对外报价严禁透露内部采购底价，续约折扣不低于 85 折。",
          tag: "硬红线",
          tone: "danger",
        },
        {
          title: "优先确认验收签核表最后两项",
          detail: "会前先与陈明远对齐剩余两项条款，避免拖延回款。",
          tag: "待确认",
          tone: "accent",
        },
        {
          title: "跟进林岚法务合同终稿",
          detail: "确认法务终稿是否已在中午前发出，明确签章节奏。",
          tag: "对方承诺",
          tone: "warn",
        },
      ],
      prepChecklist: [
        { id: "check_floor", label: "确认报价口径未暴露底价且不低于 85 折", meta: "硬红线" },
        { id: "check_signoff", label: "当场拍板验收签核表最后两项条款", meta: "待办" },
      ],
      followUpPrompts: [
        { label: "起草会前确认", prompt: "帮我给陈明远和林岚起草一段会前确认消息。" },
        { label: "整理应对口径", prompt: "整理云帆 3.0 续约价格谈判的应对口径。" },
      ],
    });
  };

  assert.equal(
    parseCommand({ op: "publishPreMeetingBrief", domain: "work", meetingOriginalId: imminentMeetingId }).op,
    "publishPreMeetingBrief"
  );
  assert.throws(() => parseCommand({ op: "publishPreMeetingBrief", extra: 1 }));

  const firstPublished = await publishUpcomingPreMeetingBriefs(store, {
    now,
    external: false,
    infer: mockInfer,
  });
  assert.equal(firstPublished.length, 1);
  assert.equal(capturedRequests.length, 1);
  assert.equal(capturedRequests[0]?.stage, "S2");
  assert.equal(
    capturedRequests[0]?.hash,
    hash(capturedRequests[0]!.stage, capturedRequests[0]!.system, capturedRequests[0]!.input)
  );
  assert.ok(capturedRequests[0]?.outputContract);

  const turnId = firstPublished[0]!;
  assert.equal(findExistingPreMeetingBriefTurn(store.db, "work", imminentMeetingId), turnId);

  // Surface state persistence MUST accept assistant_proactive turns for live timeline <-> right-pane sync
  const initialSurface = surfaceRecord(
    store.db,
    { owner: { kind: "loomi", turnId, domain: "work" }, slot: 1, digest: "brief-d1" },
    "loomi"
  );
  assert.equal(initialSurface.revision, 0);
  assert.equal(initialSurface.canShare, true);
  const savedSurface = surfaceRecord(
    store.db,
    {
      owner: { kind: "loomi", turnId, domain: "work" },
      slot: 1,
      digest: "brief-d1",
      save: { revision: 0, changes: { check_floor: true } },
    },
    "loomi"
  );
  assert.equal(savedSurface.revision, 1);
  assert.deepEqual(savedSurface.changes, { check_floor: true });

  const turnRow = store.db
    .prepare("SELECT role, content_md, unread, created_at FROM agent_turns WHERE turn_id=?")
    .get(turnId) as { role: string; content_md: string; unread: number; created_at: number };
  assert.equal(turnRow.role, "assistant_proactive");
  assert.equal(turnRow.unread, 1);
  assert.equal(turnRow.created_at, now);

  const parsedSurface = parseSurfaceReply(extractVeloomUiFence(turnRow.content_md));
  assert.equal(parsedSurface.plan.source.version, 1);
  assert.equal(parsedSurface.plan.source.root, "rootCard");
  for (const node of Object.values(parsedSurface.plan.source.elements)) {
    assert.ok(resolveWidget(node, parsedSurface.plan.source.state));
  }
  const rootProps = parsedSurface.plan.source.elements.rootCard?.props as Record<string, unknown>;
  assert.equal(rootProps.title, "云帆 3.0 续约评审会");
  assert.equal(rootProps.badge, "20 分钟后");
  assert.equal(parsedSurface.plan.source.elements.mainTabs?.type, "Tabs");
  assert.equal(parsedSurface.plan.source.elements.prepChecklist?.type, "Checklist");
  assert.equal(parsedSurface.plan.source.elements.actionBtn_1?.type, "Button");

  const cardRow = store.db
    .prepare("SELECT card_state, turn_id FROM work_cards WHERE dedupe_key=?")
    .get(preMeetingBriefDedupeKey("work", imminentMeetingId)) as { card_state: string; turn_id: string };
  assert.equal(cardRow.card_state, "dismissed");
  assert.equal(cardRow.turn_id, turnId);
  const view = viewLoom(store.db, true, 20, now);
  assert.ok(view.turns.some((t) => t.id === turnId));
  assert.equal(
    view.cards.filter((c) => c.turnId === turnId && c.state !== "dismissed" && c.state !== "prepared").length,
    0
  );

  // Second scan & repeat manual trigger MUST be 100% deduplicated
  assert.deepEqual(
    await publishUpcomingPreMeetingBriefs(store, { now: now + 60_000, external: false, infer: mockInfer }),
    []
  );
  const manualRepeat = await publishPreMeetingBriefForMeeting(store, {
    domain: "work",
    meetingOriginalId: imminentMeetingId,
    now: now + 120_000,
    infer: mockInfer,
  });
  assert.equal(manualRepeat.published, false);
  assert.equal(manualRepeat.turnId, turnId);
  assert.equal(capturedRequests.length, 1);
});

const emptyBrief = (generatedAt: number) => ({
  domain: "work" as const,
  generatedAt,
  query: "",
  matchedEntities: [] as string[],
  ambiguousAliases: [] as string[],
  openTodos: [],
  awaitingOthers: [],
  ownCommitments: [],
  recentOriginals: [],
  applicableConstraints: [],
});

test("Proactive PreMeetingBrief: offline/invalid-model fallback produces valid Surface with zero empty tabs", async () => {
  const now = Date.parse("2026-12-31T10:00:00+08:00");
  const sparseBrief = { ...emptyBrief(now), query: "临时同步" };
  const sparseFallback = synthesizePreMeetingBriefFallback(sparseBrief, now);
  assert.equal(sparseFallback.takeaways.length, 1);
  assert.equal(sparseFallback.prepChecklist.length, 0);
  const sparseSurface = buildPreMeetingSurfaceSpec(sparseBrief, sparseFallback, now);
  assert.equal(sparseSurface.elements.mainTabs, undefined);
  assert.equal(sparseSurface.elements.prepChecklist, undefined);
  assert.equal(sparseSurface.elements.tabRefsStack, undefined);
  assert.ok(parseSurfaceReply(JSON.stringify(sparseSurface)).plan);

  const richBrief = {
    ...sparseBrief,
    query: "架构评审",
    meeting: {
      originalId: "m-1",
      domain: "work" as const,
      title: "架构评审",
      startAt: now + 10 * 60_000,
      endAt: now + 70 * 60_000,
      attendees: ["Alice"],
    },
    applicableConstraints: [
      {
        id: "f-hard",
        text: "核心数据库迁移不可停机超过 30 秒。",
        validFrom: now - 3600_000,
        createdAt: now - 3600_000,
        factKind: "constraint" as const,
        ownerCorrection: true,
        citations: [],
      },
    ],
    openTodos: [
      {
        id: "w-1",
        revision: 1,
        kind: "owner_todo" as const,
        domain: "work" as const,
        title: "核对回滚脚本",
        progress: "open" as const,
        note: "压测环境已验证",
        muted: false,
        paths: [],
        citations: [],
        updatedAt: now - 1000,
      },
    ],
  };
  const invalidJsonSynth = await synthesizePreMeetingBrief({
    brief: richBrief,
    now,
    infer: async () => "not valid json",
  });
  assert.equal(invalidJsonSynth.takeaways[0]?.tone, "danger");
  assert.equal(invalidJsonSynth.takeaways[1]?.tone, "accent");
  assert.ok(invalidJsonSynth.prepChecklist.length >= 2);
  assert.ok(invalidJsonSynth.followUpPrompts.length >= 1);

  const errorSynth = await synthesizePreMeetingBrief({
    brief: richBrief,
    now,
    infer: async () => {
      throw new Error("network_down");
    },
  });
  const richSurface = buildPreMeetingSurfaceSpec(richBrief, errorSynth, now);
  const parsed = parseSurfaceReply(JSON.stringify(richSurface));
  for (const node of Object.values(parsed.plan.source.elements)) {
    assert.ok(resolveWidget(node, parsed.plan.source.state));
  }
  assert.equal(richSurface.elements.mainTabs?.type, "Tabs");
});

test("Proactive PreMeetingBrief: external=true never leaks local_only meetings, facts, works, or originals", async () => {
  const store = createTestStore();
  const now = Date.parse("2026-12-31T10:00:00+08:00");
  store.source({
    source_id: "cal:full",
    category: "calendar",
    domain: "work",
    collection_state: "active",
    access_tier: "full",
  });
  store.source({
    source_id: "cal:local",
    category: "calendar",
    domain: "work",
    collection_state: "active",
    access_tier: "local_only",
  });
  store.source({
    source_id: "mail:local",
    category: "mail",
    domain: "work",
    collection_state: "active",
    access_tier: "local_only",
  });

  seedCalendarMeeting(store, {
    sourceId: "cal:full",
    objectId: "evt-full",
    title: "客户对齐会",
    startAt: now + 15 * 60_000,
    endAt: now + 45 * 60_000,
    now,
    actorId: "alice@corp.example",
    actorName: "Alice",
    attendees: ["Alice"],
  });
  seedCalendarMeeting(store, {
    sourceId: "cal:local",
    objectId: "evt-local-secret",
    title: "PRIVATE_BOARD_REVIEW",
    startAt: now + 12 * 60_000,
    endAt: now + 42 * 60_000,
    now,
    actorId: "alice@corp.example",
    actorName: "Alice",
    attendees: ["Alice"],
  });

  const secretOrigId = store.ingest({
    source_id: "mail:local",
    domain: "work",
    external_object: "mail-secret-1",
    version_stamp: "v1",
    origin_class: "direct",
    actor_id: "alice@corp.example",
    actor_name: "Alice",
    title: "机密底价",
    locator: "mail:secret",
    raw_text: "SECRET_LOCAL_ONLY_TOKEN_9981 内部底价 4200",
    occurred_at: now - 1000,
    observed_at: now - 1000,
  });
  store.fact(
    {
      domain: "work",
      fact_kind: "constraint",
      basis_kind: "owner",
      confidence: 1,
      topic_key: "secret-floor",
      scope_target: "Alice",
      narrative: "SECRET_FLOOR_PRICE_4200 绝不可泄露",
      valid_from: now - 3600_000,
      citations_json: JSON.stringify([{ originalId: secretOrigId }]),
    },
    now - 3600_000
  );
  store.db
    .prepare(
      `INSERT INTO work_items(work_id,domain,item_kind,origin,revision,title,progress_state,progress_note,muted,counterparty_id,counterparty_name,next_steps_json,citations_json,created_at,updated_at)
       VALUES('w-secret','work','owner_todo','inferred',1,'SECRET_M_AND_A_TODO','open','',0,'alice@corp.example','Alice','{}',?,?,?)`
    )
    .run(JSON.stringify([{ originalId: secretOrigId }]), now - 1000, now - 1000);

  let sentToCloudModel = "";
  const turnIds = await publishUpcomingPreMeetingBriefs(store, {
    now,
    external: true,
    infer: async (req) => {
      sentToCloudModel = `${req.system}\n${req.input}`;
      return "fallback";
    },
  });
  assert.equal(turnIds.length, 1);
  const turn = store.db.prepare("SELECT content_md FROM agent_turns WHERE turn_id=?").get(turnIds[0]!) as {
    content_md: string;
  };
  const combined = `${sentToCloudModel}\n${turn.content_md}`;
  for (const secret of [
    "PRIVATE_BOARD_REVIEW",
    "SECRET_LOCAL_ONLY_TOKEN_9981",
    "SECRET_FLOOR_PRICE_4200",
    "SECRET_M_AND_A_TODO",
  ]) {
    assert.equal(combined.includes(secret), false, `must not leak ${secret} when external=true`);
  }
});

test("veloom_loom_search mode=meeting_brief returns structured evidence, valid suggestedSurface, and enforces local_only taint", async () => {
  const store = createTestStore();
  const now = Date.parse("2026-12-31T10:00:00+08:00");

  assert.equal(
    loomSearchInputSchema.safeParse({ mode: "meeting_brief", meetingBriefQuery: "Bob Chen" }).success,
    true
  );
  assert.deepEqual(
    JSON.parse(
      serializeLoomSearchInputToCanonicalQuery({ mode: "meeting_brief", meetingBriefQuery: "Bob Chen" })
    ),
    { mode: "meeting_brief", meetingBriefQuery: "Bob Chen" }
  );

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
  store.source({
    source_id: "cli:feishu",
    category: "cli",
    domain: "work",
    collection_state: "active",
    access_tier: "full",
  });

  seedCalendarMeeting(store, {
    sourceId: "cal:work",
    objectId: "evt-bob",
    title: "Q1 发布复盘",
    startAt: now + 25 * 60_000,
    endAt: now + 85 * 60_000,
    now,
    actorId: "bob@corp.example",
    actorName: "Bob Chen",
    attendees: ["bob@corp.example", "Bob Chen"],
  });
  store.ingest({
    source_id: "cli:feishu",
    domain: "work",
    external_object: "fs-bob-public",
    version_stamp: "v1",
    origin_class: "direct",
    actor_id: "bob@corp.example",
    actor_name: "Bob Chen",
    title: "压测摘要",
    locator: "feishu:bob",
    raw_text: "接口 P99 已稳定在 45ms。",
    occurred_at: now - 1000,
    observed_at: now - 1000,
  });
  store.ingest({
    source_id: "mail:local",
    domain: "work",
    external_object: "mail-bob-local",
    version_stamp: "v1",
    origin_class: "direct",
    actor_id: "bob@corp.example",
    actor_name: "Bob Chen",
    title: "LOCAL_ONLY_MEMO",
    locator: "mail:local-bob",
    raw_text: "LOCAL_ONLY_CONTENT_XYZ",
    occurred_at: now - 500,
    observed_at: now - 500,
  });

  const makeHandlers = (isCloudModel: boolean) => {
    const ctx: Context = { domain: "work", now, pending: [], os: [], facts: [], works: [] };
    const evidenceScope = new LoomEvidenceScope("work", isCloudModel);
    let localOnlyTainted = false;
    const handlers = createLoomiToolHandlers({
      db: store.db,
      domain: "work",
      ctx,
      io: { now, owner: "我", role: "", infer: async () => "{}" },
      r: { op: "chat", domain: "work", text: "准备会前简报" },
      evidenceScope,
      cachedSearch: () => ({ hits: [], structured: false, truncated: false, detail: "brief" }),
      products: () => [],
      cards: new Map(),
      focus: undefined,
      previous: undefined,
      isCloudModel,
      standalone: true,
      sources: [],
      onLocalOnlyTainted: () => {
        localOnlyTainted = true;
      },
      onSelectCard: () => {},
    });
    return { handlers, ctx, isTainted: () => localOnlyTainted };
  };

  const cloud = makeHandlers(true);
  const cloudRes = await cloud.handlers.executeLoomSearch({
    mode: "meeting_brief",
    meetingBriefQuery: "Bob Chen",
  });
  assert.equal(cloudRes.isError, undefined);
  assert.equal(cloudRes.outputText.includes("LOCAL_ONLY_CONTENT_XYZ"), false);
  const cloudPayload = JSON.parse(cloudRes.outputText) as {
    mode: string;
    meeting?: { title: string; refId?: string };
    recentOriginals: Array<{ refId?: string; title: string }>;
    suggestedSurface: unknown;
  };
  assert.equal(cloudPayload.mode, "meeting_brief");
  assert.equal(cloudPayload.meeting?.title, "Q1 发布复盘");
  assert.ok(cloudPayload.meeting?.refId?.startsWith("O"));
  assert.equal(cloudPayload.recentOriginals.length, 1);
  assert.ok(cloudPayload.recentOriginals[0]?.refId?.startsWith("O"));
  assert.ok(cloud.ctx.os.length >= 2);
  assert.ok(parseSurfaceReply(JSON.stringify(cloudPayload.suggestedSurface)).plan);

  const local = makeHandlers(false);
  const localRes = await local.handlers.executeLoomSearch({ mode: "meeting_brief" });
  assert.equal(localRes.outputText.includes("LOCAL_ONLY_CONTENT_XYZ"), true);
  assert.equal(local.isTainted(), true);
});

test("Proactive PreMeetingBrief: infer digest uses local ISO offset and local HH:mm (no UTC Z)", async () => {
  const now = Date.parse("2026-12-31T09:19:00Z");
  const startAt = now + 20 * 60_000;
  const endAt = now + 80 * 60_000;
  let captured: Request | undefined;
  await synthesizePreMeetingBrief({
    now,
    brief: {
      ...emptyBrief(now),
      matchedEntities: ["Alice"],
      meeting: { originalId: "m-tz", domain: "work", title: "时区", startAt, endAt, attendees: ["Alice"] },
      recentOriginals: [{ originalId: "o-tz", title: "邮件", at: now - 30 * 60_000, text: "已确认" }],
    },
    infer: async (req) => ((captured = req), "fallback"),
  });
  assert.ok(captured);
  assert.ok(captured.system.includes("startLocalTime") && captured.system.includes("UTC"));
  const d = JSON.parse(captured.input);
  const localIsoRe = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/;
  for (const ts of [d.now, d.meeting.startAt, d.meeting.endAt, d.recentOriginals[0]?.at]) {
    assert.ok(typeof ts === "string" && localIsoRe.test(ts) && !ts.endsWith("Z"), `bad local ISO: ${ts}`);
  }
  const s = new Date(startAt);
  const hm = `${String(s.getHours()).padStart(2, "0")}:${String(s.getMinutes()).padStart(2, "0")}`;
  assert.equal(d.now, formatLocalIso(now));
  assert.ok(typeof d.localTimeZone === "string" && d.localTimeZone.length > 0);
  assert.equal(d.meeting.startLocalTime, hm);
  assert.ok(String(d.meeting.localTimeRange).startsWith(`${hm}–`));
});
