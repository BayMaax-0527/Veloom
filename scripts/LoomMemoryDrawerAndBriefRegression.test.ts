import assert from "node:assert/strict";
import test from "node:test";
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
import { resolveEntityAliases } from "../packages/context-loom/src/lite/LoomEntityAliases.js";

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
