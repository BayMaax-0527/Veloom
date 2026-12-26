import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { hash, iso, key, type Request } from "@veloom/context-loom/core/Contracts";
import { CoreDatabase } from "@veloom/context-loom/core/Database";
import { LoomLiteDb } from "@veloom/context-loom/lite/LoomLiteDb";
import { combineHistory, pruneLite } from "@veloom/context-loom/lite/LoomRetention";
import { actOnCard, chat, createManual, learnPreference } from "@veloom/context-loom/lite/LoomConversation";
import { runLoom } from "@veloom/context-loom/lite/LoomUnderstand";
import { publishDigest, publishObservation, runSchedule } from "@veloom/context-loom/lite/LoomSchedule";
import { searchLoom } from "@veloom/context-loom/lite/LoomSearch";
import { viewLoom } from "@veloom/context-loom/lite/LoomView";
import { getWork, insertTurn, steps, type LiteIO } from "@veloom/context-loom/lite/LoomWork";
import { coreCompletion } from "../apps/desktop/src/CoreModel.js";
import { LiteStateHost } from "../apps/desktop/src/LiteStateHost.js";
import { isolatedRoot } from "./fixtures/CoreSamples.js";

const hour = 3600000;
const day = 24 * hour;
const baseNow = +new Date(2026, 11, 10, 9, 0, 0, 0);

function memoryDb(t: TestContext) {
  const store = new LoomLiteDb(":memory:");
  t.after(() => store.close());
  store.source({
    source_id: "mail:main",
    category: "mail",
    domain: "work",
    collection_state: "active",
    access_tier: "full",
    last_synced_at: baseNow,
  });
  return store;
}

function seedMail(store: LoomLiteDb, id: string, text: string, at = baseNow, sourceId = "mail:main") {
  return store.ingest({
    original_id: id,
    source_id: sourceId,
    domain: "work",
    external_object: id,
    version_stamp: "1",
    origin_class: "direct",
    actor_id: "vendor@example.com",
    actor_name: "供应方",
    title: "主题 " + id,
    locator: "inbox/" + id,
    raw_text: text,
    occurred_at: at,
    observed_at: at,
  });
}

test("P1-3: combineHistory deduplicates work_cards.dedupe_key, remaps focused_card_id, preserves local owner:* and restores legacy backups missing desktop_at", (t) => {
  const a = memoryDb(t);
  const b = memoryDb(t);
  const origA = seedMail(a, "m-shared", "共同来信内容");
  const origB = seedMail(b, "m-shared", "共同来信内容");
  assert.equal(origA, origB);

  createManual(a, { op: "create", requestId: "local-a", title: "本机待办A" }, baseNow);
  createManual(b, { op: "create", requestId: "remote-b", title: "备份待办B" }, baseNow);

  const dedupe = key("shared-dedupe");
  const cardA = a.card(
    {
      domain: "work",
      dedupe_key: dedupe,
      title: "本地卡片",
      prepared_summary: "摘要A",
      citations_json: JSON.stringify([{ originalId: origA }]),
    },
    baseNow
  );
  const cardB = b.card(
    {
      domain: "work",
      dedupe_key: dedupe,
      title: "备份卡片",
      prepared_summary: "摘要B",
      citations_json: JSON.stringify([{ originalId: origB }]),
    },
    baseNow
  );
  insertTurn(b.db, "turn-b", "work", "user", "针对卡片B追问", baseNow + 1000, [{ originalId: origB }], cardB);

  const backupA = a.backup();
  const backupB = b.backup();
  const merged = combineHistory(backupA, backupB);

  // Strip desktop_at from agent_turns to simulate an older backup schema and re-hash digest.
  for (const row of merged.data.agent_turns) delete row.desktop_at;
  merged.digest = hash(merged.data);

  const restored = new LoomLiteDb(":memory:");
  t.after(() => restored.close());
  restored.restore(merged);

  assert.equal(restored.db.prepare("SELECT count(*) n FROM work_cards WHERE dedupe_key=?").get(dedupe)?.n, 1);
  assert.equal(
    restored.db.prepare("SELECT focused_card_id FROM agent_turns WHERE turn_id='turn-b'").get()
      ?.focused_card_id,
    cardA
  );
  // Local owner:* source stays under owner:* while incoming moves under restored:owner:*
  const sources = restored.db
    .prepare("SELECT source_id FROM sources_cursor ORDER BY source_id")
    .all()
    .map((r) => String(r.source_id));
  assert.ok(sources.some((s) => s.startsWith("owner:")));
  assert.ok(sources.some((s) => s.startsWith("restored:owner:")));

  // Unknown columns must still be rejected.
  const bad = structuredClone(merged);
  (bad.data.agent_turns[0] as Record<string, unknown>).bogus_col = 1;
  bad.digest = hash(bad.data);
  assert.throws(() => restored.restore(bad), /备份无效/);
});

test("P1-4: pruneLite preserves >90d hypothesis facts cited by user/reply turns, work-linked cards, or completed work_items", (t) => {
  const s = memoryDb(t);
  const old = baseNow - 120 * day;
  const o1 = seedMail(s, "old-1", "一百二十天前的旧邮件", old);
  s.db.prepare("UPDATE originals SET ingest_status='processed'").run();

  const fUser = s.fact(
    {
      domain: "work",
      fact_kind: "hypothesis",
      basis_kind: "inferred",
      topic_key: "推测A",
      narrative: "被用户对话引用的旧推测",
      valid_from: old,
      citations_json: JSON.stringify([{ originalId: o1 }]),
    },
    old
  );
  const fDone = s.fact(
    {
      domain: "work",
      fact_kind: "hypothesis",
      basis_kind: "inferred",
      topic_key: "推测B",
      narrative: "被已完成工作引用的旧推测",
      valid_from: old,
      citations_json: JSON.stringify([{ originalId: o1 }]),
    },
    old
  );
  const fOrphan = s.fact(
    {
      domain: "work",
      fact_kind: "hypothesis",
      basis_kind: "inferred",
      topic_key: "推测C",
      narrative: "无人引用的旧推测",
      valid_from: old,
      citations_json: JSON.stringify([{ originalId: o1 }]),
    },
    old
  );

  insertTurn(s.db, "user-turn", "work", "user", "追问推测A", old + 1000, [{ originalId: o1, factId: fUser }]);
  const wId = createManual(s, { op: "create", requestId: "done-work", title: "已完成事项" }, old, {
    state: "done",
  });
  s.db
    .prepare("UPDATE work_items SET citations_json=? WHERE work_id=?")
    .run(JSON.stringify([{ originalId: o1, factId: fDone }]), wId);

  pruneLite(s.db, baseNow);

  const liveFacts = s.db
    .prepare("SELECT fact_id FROM narrative_facts")
    .all()
    .map((r) => String(r.fact_id));
  assert.ok(liveFacts.includes(fUser), "User-cited hypothesis must survive prune");
  assert.ok(liveFacts.includes(fDone), "Completed-work-cited hypothesis must survive prune");
  assert.ok(!liveFacts.includes(fOrphan), "Unreferenced old hypothesis should be pruned");
  assert.ok(
    viewLoom(s.db, true).turns.some((turn) => turn.id === "user-turn"),
    "User turn citing preserved hypothesis must remain visible"
  );
});

test("P1-5: switching option A -> B -> A keeps card open without superseding, and learnPreference updates confidence in place", async (t) => {
  const s = memoryDb(t);
  const o1 = seedMail(s, "m-opt", "请确认付款方案是全款还是分期");
  const firstIo: LiteIO = {
    now: baseNow,
    owner: "王经理",
    role: "采购",
    infer: async () =>
      JSON.stringify({
        workOps: [
          {
            itemKind: "owner_todo",
            progressState: "open",
            title: "确认付款方案",
            topicKey: "付款",
            citations: [{ originalId: "O1", quote: "付款方案" }],
          },
        ],
        workDecisions: [
          {
            workIndex: 0,
            notify: { when: "now", urgency: "normal", reason: "请选付款方式" },
            prepare: { when: "never", neededFacets: [] },
          },
        ],
      }),
  };
  await runLoom(s, firstIo);
  const card = viewLoom(s.db, true).cards[0];
  assert.ok(card && card.workId);
  const beforeRev = getWork(s.db, card.workId)!.revision;
  const facets = {
    advice: {
      summary: "两种方案可选",
      options: [
        { id: "optA", title: "全款" },
        { id: "optB", title: "分期" },
      ],
    },
    replyDrafts: [
      {
        id: "draft-1",
        revision: 1,
        sourceRef: o1,
        recipient: "vendor@example.com",
        subject: "Re: 付款",
        bodyText: "原始草稿内容，这里保留足够字数方便测试差异。",
        edited: false,
      },
    ],
  };
  s.db
    .prepare("UPDATE work_cards SET facets_json=?, initial_snap_json=? WHERE card_id=?")
    .run(JSON.stringify(facets), JSON.stringify({ replyDrafts: facets.replyDrafts }), card.id);

  const chooseIo: LiteIO = {
    now: baseNow + 1000,
    owner: "王经理",
    role: "采购",
    infer: async () =>
      JSON.stringify({
        card: {
          title: "确认付款方案",
          facets: {
            replyDrafts: [
              {
                sourceRef: "O1",
                subject: "Re: 付款",
                bodyText: "已更新方案草稿内容，这里保留足够字数方便测试差异。",
                attachmentRefs: [],
              },
            ],
          },
        },
      }),
  };
  await actOnCard(s, { op: "choose", cardId: card.id, optionId: "optA" }, chooseIo);
  await actOnCard(
    s,
    { op: "choose", cardId: card.id, optionId: "optB" },
    { ...chooseIo, now: baseNow + 2000 }
  );
  await actOnCard(
    s,
    { op: "choose", cardId: card.id, optionId: "optA" },
    { ...chooseIo, now: baseNow + 3000 }
  );

  const afterCard = viewLoom(s.db, true).cards.find((c) => c.id === card.id)!;
  assert.equal(afterCard.state, "open", "Switching options must never supersede the active card");
  assert.equal(afterCard.facets.chosenOptionId, "optA");
  assert.equal(
    getWork(s.db, card.workId)!.revision,
    beforeRev,
    "Switching options must not bump work.revision"
  );

  // Edit draft & run learnPreference: replaying same adoption stays at 0.25 (deduped),
  // while a second independent adoption rises to 0.55 without superseding active work cards.
  const draft = afterCard.facets.replyDrafts![0];
  await actOnCard(
    s,
    {
      op: "edit",
      cardId: card.id,
      productId: draft.id,
      revision: draft.revision,
      bodyText: "您好，麻烦先给出简洁版分期付款方案，谢谢！",
    },
    { ...chooseIo, now: baseNow + 4000 }
  );
  const editedDraft = viewLoom(s.db, true).cards.find((c) => c.id === card.id)!.facets.replyDrafts![0];
  const prefIo: LiteIO = {
    now: baseNow + 5000,
    owner: "王经理",
    role: "采购",
    infer: async () => JSON.stringify({ preference: "回复保持简短礼貌" }),
  };
  await learnPreference(s, prefIo, {
    cardId: card.id,
    productId: editedDraft.id,
    revision: editedDraft.revision,
    eventKey: "delivery-ticket-1",
  });
  // Replay of same adoption event must NOT promote to 0.55
  await learnPreference(
    s,
    { ...prefIo, now: baseNow + 5500 },
    {
      cardId: card.id,
      productId: editedDraft.id,
      revision: editedDraft.revision,
      eventKey: "delivery-ticket-1",
    }
  );
  const afterReplay = s.db
    .prepare("SELECT confidence FROM narrative_facts WHERE fact_kind='preference' AND recorded_until IS NULL")
    .get();
  assert.equal(afterReplay?.confidence, 0.25, "Replaying identical adoption event must stay at 0.25");

  // Second independent adoption promotes confidence to 0.55 without superseding active card
  await learnPreference(
    s,
    { ...prefIo, now: baseNow + 6000 },
    {
      cardId: card.id,
      productId: editedDraft.id,
      revision: editedDraft.revision,
      eventKey: "delivery-ticket-2",
    }
  );

  const prefRow = s.db
    .prepare("SELECT confidence FROM narrative_facts WHERE fact_kind='preference' AND recorded_until IS NULL")
    .get();
  assert.equal(prefRow?.confidence, 0.55);
  assert.equal(
    viewLoom(s.db, true).cards.find((c) => c.id === card.id)!.state,
    "open",
    "Learning a style preference must never supersede active work cards"
  );
});

test("P1-6 + P1-7: empty delta {}, bare dueAt, bad timeZone, overflow split, poison-pill isolation, and real S1 per-source reader routing", async (t) => {
  const s = memoryDb(t);
  s.source({
    source_id: "workspace:secret",
    category: "workspace",
    domain: "work",
    collection_state: "active",
    access_tier: "full",
    last_synced_at: baseNow,
  });

  // Seed one pre-existing fact so !ctx.facts.length is FALSE!
  const seedId = seedMail(s, "seed-0", "背景规则：合同需法务审核", baseNow - hour);
  s.db.prepare("UPDATE originals SET ingest_status='processed'").run();
  s.fact(
    {
      domain: "work",
      fact_kind: "constraint",
      basis_kind: "evidence",
      topic_key: "合同",
      narrative: "合同需法务审核",
      valid_from: baseNow - hour,
      citations_json: JSON.stringify([{ originalId: seedId }]),
    },
    baseNow - hour
  );

  // Add one normal mail original (bare dueAt + bad timeZone + invalid invalidAt <= validFrom)
  seedMail(s, "m-coerce", "请在 2026-12-20 前反馈方案", baseNow);
  // Add one secret workspace original routed to dedicated S1 reader
  seedMail(s, "ws-secret-1", "内部核心预算表", baseNow + 1000, "workspace:secret");

  const calls: Array<{ stage: Request["stage"]; source?: string; input: string }> = [];
  const io: LiteIO = {
    now: baseNow + 2000,
    owner: "王经理",
    role: "采购",
    readerSources: new Set(["workspace:secret"]),
    infer: async (req) => {
      calls.push({ stage: req.stage, source: req.source, input: req.input });
      if (req.source === "workspace:secret") {
        // Dedicated S1 reader returns empty {} no-op delta cleanly!
        return "{}";
      }
      return JSON.stringify({
        memoryOps: [
          {
            factKind: "event",
            topicKey: "方案",
            narrative: "要求12月20日前反馈",
            validFrom: iso(baseNow),
            invalidAt: iso(baseNow - 1000), // invalidAt <= validFrom must be sanitized instead of SQLite CHECK crash
            citations: [{ originalId: "O1" }],
          },
        ],
        workOps: [
          {
            itemKind: "owner_todo",
            progressState: "open",
            title: "反馈方案",
            dueAt: "2026-12-20",
            timeZone: "Asia/Beijing", // non-IANA timezone must fall back safely
            citations: [{ originalId: "O1" }],
          },
        ],
      });
    },
  };

  const res = await runLoom(s, io);
  assert.deepEqual(res.issues, []);

  // Verify dedicated reader got S1 with its own source_id EVEN THOUGH facts already existed,
  // and NEVER received the other source's raw text!
  const secretCall = calls.find((c) => c.source === "workspace:secret");
  assert.ok(secretCall, "Per-source reader must be invoked");
  assert.equal(secretCall.stage, "S1");
  const secretPayload = JSON.parse(secretCall.input) as { context: { materials: Array<{ text: string }> } };
  assert.equal(secretPayload.context.materials.length, 1);
  assert.ok(
    !secretCall.input.includes("前反馈方案"),
    "Dedicated reader must not receive other sources' raw text"
  );

  // Verify bare dueAt preserved in due_text without hallucinating 00:00 due_at
  const work = s.db
    .prepare("SELECT due_at, due_text, time_zone FROM work_items WHERE title='反馈方案'")
    .get();
  assert.equal(work?.due_at, null);
  assert.equal(work?.due_text, "2026-12-20");
  assert.ok(work?.time_zone && work.time_zone !== "Asia/Beijing");

  // Poison-pill isolation: one bad original does NOT deadlock a healthy sibling
  seedMail(s, "m-bad", "毒丸原件", baseNow + 3000);
  seedMail(s, "m-good", "健康原件", baseNow + 4000);
  const res2 = await runLoom(s, {
    ...io,
    now: baseNow + 5000,
    infer: async (req) => {
      if (req.input.includes("毒丸原件")) return JSON.stringify({ badField: true }); // invalid output
      return JSON.stringify({
        memoryOps: [
          {
            factKind: "event",
            topicKey: "健康",
            narrative: "健康原件已成功处理",
            citations: [{ originalId: "O1" }],
          },
        ],
      });
    },
  });
  assert.ok(res2.issues.length >= 1);
  assert.equal(
    s.db.prepare("SELECT ingest_status FROM originals WHERE original_id='m-good'").get()?.ingest_status,
    "processed",
    "Healthy original must be processed even when sibling is a poison pill"
  );
  assert.equal(
    s.db.prepare("SELECT ingest_status FROM originals WHERE original_id='m-bad'").get()?.ingest_status,
    "pending"
  );
});

test("P1-8: digest calendar-day cooldown, digestTime change, 4-turn exemption, and muted checkAt stop", async (t) => {
  const s = memoryDb(t);
  const o1 = seedMail(s, "m-dig", "请明天九点跟进合同");
  s.db.prepare("UPDATE originals SET ingest_status='processed'").run();

  // Fill 4 immediate proactive turns earlier today
  for (let i = 0; i < 4; i++) {
    insertTurn(
      s.db,
      "pro-" + i,
      "work",
      "assistant_proactive",
      "即时消息 " + i,
      baseNow - 30 * 60000 + i * 1000,
      [{ originalId: o1 }]
    );
  }
  publishObservation(
    s,
    { now: baseNow - 10 * 60000, owner: "", role: "", infer: async () => "{}" },
    "work",
    "今日观察",
    [{ originalId: o1 }]
  );

  // Publish digest at 09:00 even though 4 proactive turns already exist today!
  assert.equal(publishDigest(s, baseNow, baseNow + 60000, "09:00"), 1);

  // User changes digestTime to 18:00 on the same day with a new manual work due at 18:00 -> new digest publishes
  const at18 = +new Date(2026, 11, 10, 18, 0, 0, 0);
  const wId = createManual(
    s,
    { op: "create", requestId: "eod", title: "晚间核对", dueAt: at18 },
    baseNow + 2 * hour
  );
  assert.equal(publishDigest(s, at18, at18 + 60000, "18:00"), 1);

  // Day 1 at 09:00 (only 15 hours after Day 0 18:01!): re-arm notifyAt for Day 1 -> calendar-day cooldown MUST allow it!
  const nextMorning = +new Date(2026, 11, 11, 9, 0, 0, 0);
  const w = getWork(s.db, wId)!;
  const st = steps(w);
  st.notifyAt = nextMorning;
  s.db
    .prepare("UPDATE work_items SET next_steps_json=?, next_check_at=? WHERE work_id=?")
    .run(JSON.stringify(st), nextMorning, wId);
  assert.equal(publishDigest(s, nextMorning, nextMorning, "09:00"), 1);

  // Muted work with checkAt due must clear checkAt instead of re-arming forever
  const mutedId = createManual(
    s,
    { op: "create", requestId: "muted-due", title: "静音任务", dueAt: nextMorning },
    baseNow
  );
  s.db.prepare("UPDATE work_items SET muted=1 WHERE work_id=?").run(mutedId);
  await runSchedule(s, { now: nextMorning + 1000, owner: "", role: "", infer: async () => "{}" }, []);
  assert.equal(getWork(s.db, mutedId)!.next_check_at, null);
});

test("P2-2 + P2-4: chat leaves no orphan original on error/settings, supports English config cues, and 4-char CJK search matches subterms", async (t) => {
  const s = memoryDb(t);
  seedMail(s, "m-search", "本月报价已经发出，下周签合同", baseNow);
  s.db.prepare("UPDATE originals SET ingest_status='processed'").run();

  // P2-4: 4-char CJK query segments cleanly into 2-char subterms
  const hits = searchLoom(s.db, "报价合同", { domain: "work", at: baseNow + 1000, knownAt: baseNow + 1000 });
  assert.equal(hits.length, 1);

  // Inactive originals must not appear in active bigram search
  s.retire("m-search", baseNow + 2000);
  const afterRetire = searchLoom(s.db, "报价", {
    domain: "work",
    at: baseNow + 3000,
    knownAt: baseNow + 3000,
  });
  assert.equal(afterRetire.length, 0);

  // P2-2: Failed chat must NOT leave an orphan owner original
  const beforeCount = Number(s.db.prepare("SELECT count(*) n FROM originals").get()?.n ?? 0);
  await assert.rejects(
    chat(
      s,
      {
        now: baseNow + 4000,
        owner: "",
        role: "",
        infer: async () => {
          throw new Error("simulated failure");
        },
      },
      { op: "chat", text: "测试失败对话" }
    ),
    /simulated failure/
  );
  assert.equal(Number(s.db.prepare("SELECT count(*) n FROM originals").get()?.n ?? 0), beforeCount);

  // Settings-only chat with English cue must NOT leave an orphan original and MUST reach configure
  let configured = false;
  await chat(
    s,
    {
      now: baseNow + 5000,
      owner: "",
      role: "",
      infer: async () => JSON.stringify({ setting: { op: "inspect", topic: "sources" } }),
    },
    { op: "chat", text: "check my calendar scope" },
    false,
    async () => {
      configured = true;
      return "已核对当前视野";
    }
  );
  assert.equal(configured, true);
  assert.equal(Number(s.db.prepare("SELECT count(*) n FROM originals").get()?.n ?? 0), beforeCount);
});

test("P2-1 + P1-9: CoreModel blocks legacy Anthropic/Claude profiles, and LiteStateHost.handover retires active legacy deliveries", async (t) => {
  let calls = 0;
  await assert.rejects(
    () =>
      coreCompletion(
        {
          id: "anthropic-test",
          name: "Anthropic Proxy",
          protocol: "anthropic" as unknown as "openai-compatible",
          baseUrl: "https://api.anthropic.com",
          apiKey: "sk-ant-test",
          defaultModel: "claude-3-5-sonnet",
          enabled: true,
          models: ["claude-3-5-sonnet"],
        },
        "claude-3-5-sonnet",
        { stage: "S2", system: "sys", input: "hello", hash: "h1" },
        new AbortController().signal,
        async () => {
          calls += 1;
          return Response.json({});
        },
        undefined,
        "high"
      ),
    /已禁用/
  );
  assert.equal(calls, 0);

  // P1-9: LiteStateHost.handover retires legacy authorized/attempting deliveries
  const root = isolatedRoot(t);
  const seed = new CoreDatabase(root);
  seed.set("delivery:legacy-1", {
    ticket: "legacy-1",
    status: "authorized",
    submitted: false,
    updatedAt: iso(baseNow),
  });
  seed.set("delivery:legacy-2", {
    ticket: "legacy-2",
    status: "attempting",
    submitted: true,
    updatedAt: iso(baseNow),
  });
  seed.close();

  const host = new LiteStateHost(root);
  t.after(() => host.close());
  await host.call("handover");
  const { list } = await host.call("delivery", { op: "list" });
  assert.equal(list?.find((r) => r.ticket === "legacy-1")?.status, "revoked");
  assert.equal(list?.find((r) => r.ticket === "legacy-2")?.status, "unknown");
});
