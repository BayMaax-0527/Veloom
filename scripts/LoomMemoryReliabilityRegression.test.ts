import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { LoomLiteDb } from "@veloom/context-loom/lite/LoomLiteDb";
import {
  buildFocusTableOrder,
  buildSourceCoverageSummary,
  selectApplicableFacts,
} from "@veloom/context-loom/lite/LoomContextSelection";
import { LoomEvidenceScope } from "@veloom/context-loom/lite/LoomEvidenceScope";
import { collectRefs, type Context } from "@veloom/context-loom/lite/LoomDecisions";
import { extractDiffWindow, learnPreference, stopPreference } from "@veloom/context-loom/lite/LoomPreference";
import type { LiteIO } from "@veloom/context-loom/lite/LoomWork";

const hour = 3600000;
const day = 24 * hour;
const baseNow = +new Date("2026-12-20T10:30:00+08:00");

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

function seedMail(
  s: LoomLiteDb,
  extObj: string,
  text: string,
  opts?: {
    sourceId?: string;
    domain?: "work" | "personal";
    actorId?: string;
    actorName?: string;
    threadKey?: string;
    title?: string;
    at?: number;
    originClass?: "owner" | "direct" | "group_or_cc" | "system";
    ingestStatus?: "pending" | "processed";
    metadataJson?: string;
  }
) {
  const at = opts?.at ?? baseNow;
  return s.ingest({
    source_id: opts?.sourceId ?? "mail:main",
    domain: opts?.domain ?? "work",
    external_object: extObj,
    version_stamp: `v-${extObj}-${at}`,
    origin_class: opts?.originClass ?? "direct",
    actor_id: opts?.actorId ?? "alice@vendor.example",
    actor_name: opts?.actorName ?? "Alice",
    thread_key: opts?.threadKey ?? `thread-${extObj}`,
    title: opts?.title ?? `邮件-${extObj}`,
    locator: `mail://${extObj}`,
    raw_text: text,
    occurred_at: at,
    observed_at: at,
    ingest_status: opts?.ingestStatus ?? "processed",
    metadata_json: opts?.metadataJson ?? "{}",
  });
}

test("M01 + M02: applicable owner constraints bypass LIMIT truncation, report budget gaps, rank target exceptions first, and preserve focus table order", (t) => {
  const s = memoryDb(t);
  const ownerOrig = seedMail(s, "owner-rules", "本人所有规则原文", {
    originClass: "owner",
    at: baseNow - 60 * day,
  });

  // Insert 40 short explicit owner constraints with zero lexical overlap to the question
  const firstRuleId = s.fact(
    {
      domain: "work",
      fact_kind: "constraint",
      basis_kind: "owner",
      topic_key: "核心红线-00",
      narrative: "所有对外报价单必须注明不含税。",
      valid_from: baseNow - 50 * day,
      citations_json: JSON.stringify([{ originalId: ownerOrig }]),
    },
    baseNow - 50 * day
  );
  for (let i = 1; i < 40; i += 1) {
    s.fact(
      {
        domain: "work",
        fact_kind: "constraint",
        basis_kind: "owner",
        topic_key: `红线-${String(i).padStart(2, "0")}`,
        narrative: `本人约束条款编号 ${i}：对外发出前须核对币种与交付周期。`,
        valid_from: baseNow - (50 - i) * day,
        citations_json: JSON.stringify([{ originalId: ownerOrig }]),
      },
      baseNow - (50 - i) * day
    );
  }
  // Insert 60 unrelated events so total facts > 100
  for (let i = 0; i < 60; i += 1) {
    s.fact(
      {
        domain: "work",
        fact_kind: "event",
        basis_kind: "evidence",
        topic_key: `杂项记录-${i}`,
        narrative: `某周例会常规同步内容 ${i}。`,
        valid_from: baseNow - i * hour,
        citations_json: JSON.stringify([{ originalId: ownerOrig }]),
      },
      baseNow - i * hour
    );
  }

  // Global owner preference + Vendor B specific exception + unrelated Vendor C preference
  const globalPrefId = s.fact(
    {
      domain: "work",
      fact_kind: "preference",
      basis_kind: "owner",
      scope_target: "*",
      topic_key: "全局敬语",
      narrative: "对外回信统一采用正式敬语。",
      valid_from: baseNow - 10 * day,
      citations_json: JSON.stringify([{ originalId: ownerOrig }]),
    },
    baseNow - 10 * day
  );
  const vendorBPrefId = s.fact(
    {
      domain: "work",
      fact_kind: "preference",
      basis_kind: "owner",
      scope_target: "vendor-b@example.com",
      topic_key: "乙方语气",
      narrative: "给第二家供应商直接列三条要点，无需客套。",
      valid_from: baseNow - 5 * day,
      citations_json: JSON.stringify([{ originalId: ownerOrig }]),
    },
    baseNow - 5 * day
  );
  const vendorCPrefId = s.fact(
    {
      domain: "work",
      fact_kind: "preference",
      basis_kind: "owner",
      scope_target: "vendor-c@example.com",
      topic_key: "丙方语气",
      narrative: "给丙方必须用英文。",
      valid_from: baseNow - 5 * day,
      citations_json: JSON.stringify([{ originalId: ownerOrig }]),
    },
    baseNow - 5 * day
  );

  const selected = selectApplicableFacts(s.db, {
    domain: "work",
    now: baseNow,
    visible: () => true,
    hits: [],
    targets: ["vendor-b@example.com"],
  });

  const ids = selected.facts.map((f) => f.fact_id);
  assert.ok(ids.includes(firstRuleId), "Earliest owner constraint must never be silently truncated");
  assert.equal(selected.omittedRuleCount, 0);
  assert.equal(
    ids[0],
    vendorBPrefId,
    "Target-specific rule must rank ahead of general constraints/preferences"
  );
  assert.ok(ids.includes(globalPrefId), "Global owner preference must be included");
  assert.ok(!ids.includes(vendorCPrefId), "Unrelated counterparty preference must NOT leak");

  // Tight rule budget must explicitly report omitted constraints as a gap
  const tight = selectApplicableFacts(s.db, {
    domain: "work",
    now: baseNow,
    visible: () => true,
    hits: [],
    maxRuleChars: 240,
  });
  assert.ok(tight.omittedRuleCount > 0, "Overflowing owner constraints must report omittedRuleCount");
  assert.ok(tight.omittedRuleTopics.length > 0);

  // Focus table ordinal binding
  const focusOrder = buildFocusTableOrder([
    {
      id: "tbl-1",
      title: "供应商比价表",
      revision: 2,
      edited: true,
      columns: [
        { key: "vendor", label: "供应商" },
        { key: "price", label: "报价" },
      ],
      rows: [
        { vendor: "星海云", price: 196000 },
        { vendor: "聚数科技", price: 148000 },
        { vendor: "极光智联", price: 162000 },
      ],
    },
  ]);
  assert.equal(focusOrder?.[0]?.orderedItems[1]?.ordinal, 2);
  assert.equal(focusOrder?.[0]?.orderedItems[1]?.label, "聚数科技");
});

test("M03 + M04: LoomEvidenceScope rejects unshown F2/O quotes until tool read, isolates concurrent turns, and clears on retry", (t) => {
  const s = memoryDb(t);
  const o1Id = seedMail(s, "m-ev-1", "第一份原件：合同首付比例为 30%，尾款验收后支付。");
  const o2Id = seedMail(s, "m-ev-2", "第二份原件：保密条款有效期三年。");
  const f1Id = s.fact(
    {
      domain: "work",
      fact_kind: "constraint",
      basis_kind: "owner",
      topic_key: "付款比例",
      narrative: "首付不超过 30%",
      valid_from: baseNow - day,
      citations_json: JSON.stringify([{ originalId: o1Id }]),
    },
    baseNow - day
  );
  const f2Id = s.fact(
    {
      domain: "work",
      fact_kind: "preference",
      basis_kind: "owner",
      topic_key: "未展示偏好",
      narrative: "正文使用正式敬语",
      valid_from: baseNow - day,
      citations_json: JSON.stringify([{ originalId: o1Id }]),
    },
    baseNow - day
  );
  const f3Id = s.fact(
    {
      domain: "work",
      fact_kind: "decision",
      basis_kind: "evidence",
      topic_key: "保密条款",
      narrative: "保密期三年",
      valid_from: baseNow - day,
      citations_json: JSON.stringify([{ originalId: o2Id }]),
    },
    baseNow - day
  );

  const os = [o1Id, o2Id].map(
    (id) =>
      s.db
        .prepare(
          "SELECT o.*,s.category FROM originals o JOIN sources_cursor s USING(source_id) WHERE original_id=?"
        )
        .get(id) as unknown as Context["os"][number]
  );
  const facts = [f1Id, f2Id, f3Id].map(
    (id) =>
      s.db
        .prepare("SELECT * FROM narrative_facts WHERE fact_id=?")
        .get(id) as unknown as Context["facts"][number]
  );

  const scopeA = new LoomEvidenceScope("work", true);
  scopeA.markOriginalShown("O1", 0, os[0]!, "第一份原件：合同首付比例为 30%");
  scopeA.markFactShown("F1", 0, facts[0]!);
  scopeA.markFactShown("F3", 2, facts[2]!);

  const ctxA: Context = {
    domain: "work",
    now: baseNow,
    os,
    facts,
    works: [],
    pending: [],
    evidenceScope: scopeA,
  };

  // Unshown F2 must be strictly rejected even though it exists in ctx.facts
  assert.throws(() => collectRefs(ctxA, [], ["F2"]), /未在本轮实际展示/);
  // Unshown O2 must be strictly rejected
  assert.throws(() => collectRefs(ctxA, [{ originalId: "O2" }], []), /未在本轮实际展示/);
  // Shown F1 and F3 pass, and quote outside displayed snippet is stripped
  const refsBefore = collectRefs(ctxA, [{ originalId: "O1", quote: "尾款验收后支付" }], ["F1", "F3"]);
  assert.ok(refsBefore.some((r) => r.factId === f1Id));
  assert.ok(refsBefore.some((r) => r.factId === f3Id));
  assert.equal(refsBefore.find((r) => r.originalId === o1Id && !r.factId)?.quote, undefined);

  // After tool read delivers F2, citing F2 succeeds
  scopeA.markFactShown("F2", 1, facts[1]!);
  const refsAfter = collectRefs(ctxA, [], ["F2"]);
  assert.ok(refsAfter.some((r) => r.factId === f2Id));

  // Concurrent turn scopeB stays completely isolated from scopeA
  const scopeB = new LoomEvidenceScope("work", true);
  assert.equal(scopeB.hasFact("F1"), false);
  assert.equal(scopeB.hasFact("F2"), false);

  // Retry reset clears prior attempt
  scopeA.resetForRetry();
  assert.throws(() => collectRefs(ctxA, [], ["F1"]), /未在本轮实际展示/);
});

test("M05: buildSourceCoverageSummary distinguishes complete/paused/backlog/gap and strips private names & local_only sources", (t) => {
  const s = memoryDb(t);
  const clean = buildSourceCoverageSummary(s.db, {
    domain: "work",
    external: true,
    now: baseNow,
    checkedSources: ["mail:main"],
  });
  assert.equal(clean.complete, true);

  // Add a paused CLI group, a local_only private source, and a raw gap error containing sensitive path
  s.source({
    source_id: "cli:dingtalk:secret-group-42",
    category: "cli",
    domain: "work",
    collection_state: "paused",
    access_tier: "full",
    last_synced_at: baseNow - hour,
    last_gap_note: "secret-token-leak /Users/alice/private.db timeout",
  });
  s.source({
    source_id: "capture:local-only-diary",
    category: "capture",
    domain: "work",
    collection_state: "active",
    access_tier: "local_only",
    last_synced_at: baseNow,
  });

  const partial = buildSourceCoverageSummary(s.db, {
    domain: "work",
    external: true,
    now: baseNow,
    checkedSources: ["mail:main"],
  });
  assert.equal(partial.complete, false, "Paused source must prevent complete=true universal negative");
  assert.ok(partial.categories.some((c) => c.category === "cli" && c.state === "history_only_paused"));
  assert.ok(
    !partial.categories.some((c) => c.category === "capture"),
    "local_only source must be hidden externally"
  );
  const serialized = JSON.stringify(partial);
  assert.ok(!serialized.includes("secret-group-42"), "Raw source_id must never leak");
  assert.ok(!serialized.includes("secret-token-leak"), "Raw last_gap_note must never leak");
  assert.ok(!serialized.includes("/Users/alice"), "Local paths must never leak");

  // Never-synced active source (last_synced_at=0) must never claim complete=true
  const neverSyncedDb = memoryDb(t);
  neverSyncedDb.source({
    source_id: "mail:main",
    category: "mail",
    domain: "work",
    collection_state: "active",
    access_tier: "full",
    last_synced_at: 0,
  });
  const neverSyncedCov = buildSourceCoverageSummary(neverSyncedDb.db, {
    domain: "work",
    external: true,
    now: baseNow,
  });
  assert.equal(neverSyncedCov.complete, false, "Never-synced active source must not be complete=true");
  assert.ok(neverSyncedCov.categories.some((c) => c.state === "active_not_checked_this_turn"));
});

test("M06 + M07: learnPreference captures tail edits, deduplicates replays, merges synonymous phrasing, handles counterexamples and stopPreference", async (t) => {
  const s = memoryDb(t);
  const o1 = seedMail(s, "m-pref-1", "请回复报价周期", { actorId: "bob@client.example", actorName: "Bob" });
  const o2 = seedMail(s, "m-pref-2", "请回复第二批交货期", {
    actorId: "bob@client.example",
    actorName: "Bob",
  });

  // Tail-edit diff window test (edit at offset > 10,000)
  const prefix = "标准合同背景条款说明。".repeat(1000);
  const beforeLong = `${prefix}期待您的回复，祝工作顺利。`;
  const afterLong = `${prefix}请于本周五前确认最终价格与交期，谢谢！`;
  const win = extractDiffWindow(beforeLong, afterLong);
  assert.ok(
    win.afterExcerpt.includes("请于本周五前确认最终价格与交期"),
    "Diff window must preserve edits beyond 8000 chars"
  );

  const card1Id = s.card(
    {
      domain: "work",
      dedupe_key: "pref-card-1",
      title: "回信一",
      prepared_summary: "报价周期回信",
      card_state: "open",
      citations_json: JSON.stringify([{ originalId: o1 }]),
      initial_snap_json: JSON.stringify({
        replyDrafts: [
          { id: "d1", revision: 1, sourceRef: o1, subject: "Re", bodyText: beforeLong, channel: "email" },
        ],
      }),
      facets_json: JSON.stringify({
        replyDrafts: [
          {
            id: "d1",
            revision: 2,
            sourceRef: o1,
            subject: "Re",
            bodyText: afterLong,
            channel: "email",
            edited: true,
          },
        ],
      }),
    },
    baseNow
  );
  const card2Id = s.card(
    {
      domain: "work",
      dedupe_key: "pref-card-2",
      title: "回信二",
      prepared_summary: "交货期回信",
      card_state: "open",
      citations_json: JSON.stringify([{ originalId: o2 }]),
      initial_snap_json: JSON.stringify({
        replyDrafts: [
          {
            id: "d2",
            revision: 1,
            sourceRef: o2,
            subject: "Re2",
            bodyText: "收到，我们会尽快安排。",
            channel: "email",
          },
        ],
      }),
      facets_json: JSON.stringify({
        replyDrafts: [
          {
            id: "d2",
            revision: 2,
            sourceRef: o2,
            subject: "Re2",
            bodyText: "您好，已确认安排，本周五前同步详细排期，敬请知悉。",
            channel: "email",
            edited: true,
          },
        ],
      }),
    },
    baseNow + 1000
  );

  let s2Calls = 0;
  const ioFirst: LiteIO = {
    now: baseNow + 2000,
    owner: "王经理",
    role: "采购",
    infer: async () => {
      s2Calls += 1;
      return JSON.stringify({ action: "new", preference: "回信要简短、礼貌" });
    },
  };
  await learnPreference(s, ioFirst, { cardId: card1Id, productId: "d1", revision: 2, eventKey: "ticket-A" });
  // Replay of ticket-A must NOT invoke S2 or promote confidence
  await learnPreference(s, ioFirst, { cardId: card1Id, productId: "d1", revision: 2, eventKey: "ticket-A" });
  assert.equal(s2Calls, 1, "Replayed delivery event must short-circuit before calling S2");
  const afterFirst = s.db
    .prepare(
      "SELECT fact_id, confidence FROM narrative_facts WHERE fact_kind='preference' AND recorded_until IS NULL"
    )
    .get() as { fact_id: string; confidence: number };
  assert.equal(afterFirst.confidence, 0.25);

  // Second independent delivery with synonymous phrasing merges into P1 and rises to 0.55
  const ioSecond: LiteIO = {
    now: baseNow + 3000,
    owner: "王经理",
    role: "采购",
    infer: async (req) => {
      assert.ok(req.input.includes("P1"), "S2 must receive existing candidate P1 for semantic merge");
      return JSON.stringify({ action: "support", targetId: "P1", preference: "回复应当礼貌且简短" });
    },
  };
  await learnPreference(s, ioSecond, { cardId: card2Id, productId: "d2", revision: 2, eventKey: "ticket-B" });
  const afterMerge = s.db
    .prepare(
      "SELECT fact_id, confidence, narrative FROM narrative_facts WHERE fact_kind='preference' AND recorded_until IS NULL"
    )
    .all() as Array<{ fact_id: string; confidence: number; narrative: string }>;
  assert.equal(afterMerge.length, 1, "Synonymous preference must merge rather than split into two 0.25 rows");
  assert.equal(afterMerge[0]!.confidence, 0.55);

  // Confirmed preference enters selectApplicableFacts for Bob, not for Carol
  const forBob = selectApplicableFacts(s.db, {
    domain: "work",
    now: baseNow + 4000,
    visible: () => true,
    hits: [],
    targets: ["bob@client.example"],
  });
  const forCarol = selectApplicableFacts(s.db, {
    domain: "work",
    now: baseNow + 4000,
    visible: () => true,
    hits: [],
    targets: ["carol@other.example"],
  });
  assert.ok(forBob.facts.some((f) => f.fact_id === afterMerge[0]!.fact_id));
  assert.ok(!forCarol.facts.some((f) => f.fact_id === afterMerge[0]!.fact_id));

  // Counterexample drops confidence back to 0.25
  const ioCounter: LiteIO = {
    now: baseNow + 5000,
    owner: "王经理",
    role: "采购",
    infer: async () => JSON.stringify({ action: "counterexample", targetId: "P1" }),
  };
  await learnPreference(s, ioCounter, {
    cardId: card2Id,
    productId: "d2",
    revision: 2,
    eventKey: "ticket-C",
  });
  const afterCounter = s.db
    .prepare("SELECT confidence, preference_json, review_json FROM narrative_facts WHERE fact_id=?")
    .get(afterMerge[0]!.fact_id) as {
    confidence: number;
    preference_json: string | null;
    review_json: string | null;
  };
  assert.equal(afterCounter.confidence, 0.25);
  assert.ok(
    afterCounter.preference_json?.includes("counterexampleAt"),
    "Counterexample timestamp must live in preference_json"
  );
  assert.ok(
    !(afterCounter.review_json ?? "").includes("counterexampleAt"),
    "Counterexample metadata must never pollute review_json"
  );

  // stopPreference removes it immediately from active selection
  stopPreference(s, afterMerge[0]!.fact_id, baseNow + 6000);
  const afterStop = selectApplicableFacts(s.db, {
    domain: "work",
    now: baseNow + 7000,
    visible: () => true,
    hits: [],
    targets: ["bob@client.example"],
  });
  assert.ok(!afterStop.facts.some((f) => f.fact_id === afterMerge[0]!.fact_id));
});
