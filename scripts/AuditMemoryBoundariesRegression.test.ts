import assert from "node:assert/strict";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { hash } from "@veloom/context-loom/core/Contracts";
import {
  consolidateDomainMemory,
  selectConsolidationClusters,
  shouldRunSleepConsolidation,
} from "@veloom/context-loom/lite/LoomConsolidation";
import { createManual, updateWork } from "@veloom/context-loom/lite/LoomConversation";
import {
  extractExplicitCurrencyAmountsInYuan,
  verifyDraftAmountsAgainstWorkbook,
} from "@veloom/context-loom/lite/LoomDraftAmountAudit";
import { LoomLiteDb } from "@veloom/context-loom/lite/LoomLiteDb";
import { combineHistory, restoreLite } from "@veloom/context-loom/lite/LoomRetention";
import { publishAlarms } from "@veloom/context-loom/lite/LoomSchedule";
import { searchLoomDetailed } from "@veloom/context-loom/lite/LoomSearch";
import { parseLoomSearchQuery } from "@veloom/context-loom/lite/LoomSearchQuery";
import { getWork, insertTurn } from "@veloom/context-loom/lite/LoomWork";
import { surfaceRecord } from "../apps/desktop/src/SurfaceStorage.js";
import { isolatedRoot } from "./fixtures/CoreSamples.js";

const start = Date.parse("2026-12-01T00:00:00Z"),
  day = 86400000,
  now = start + day * 9;
const date = (i: number) => new Date(start + i * day).toISOString();
const io = {
  now,
  owner: "王经理",
  role: "采购",
  infer: async () => JSON.stringify({ foldedSummary: { narrative: "七天合计900" }, reconciledDecisions: [] }),
};

function week(t: TestContext, count = 7) {
  const db = new LoomLiteDb(":memory:");
  t.after(() => db.close());
  db.source({
    source_id: "mail:test",
    domain: "work",
    category: "mail",
    collection_state: "active",
    access_tier: "full",
  });
  for (let i = 1; i <= count; i++) {
    const at = start + (1 + ((i - 1) % 7)) * day,
      narrative = i === 7 ? "金额900" : "进度" + i;
    const id = db.ingest({
      original_id: "o" + i,
      source_id: "mail:test",
      domain: "work",
      external_object: "e" + i,
      version_stamp: "v1",
      origin_class: "direct",
      actor_name: "甲",
      title: narrative,
      raw_text: narrative,
      locator: "r" + i,
      occurred_at: at,
      observed_at: at,
      ingest_status: "processed",
    });
    db.fact(
      {
        fact_id: "f" + i,
        domain: "work",
        fact_kind: "event",
        basis_kind: "evidence",
        topic_key: "交付",
        scope_target: "*",
        supersession_key: null,
        narrative,
        valid_from: at,
        invalid_at: null,
        citations_json: JSON.stringify([{ originalId: id }]),
      },
      at,
      { invalidate: false }
    );
  }
  return db;
}

test("F02 F04 portable form data, pre-form snapshots and live reminder merge", () => {
  const store = new LoomLiteDb(":memory:"),
    other = new LoomLiteDb(":memory:");
  try {
    const empty = store.backup();
    const old = JSON.parse(JSON.stringify(empty));
    delete old.data.surface_states;
    old.digest = hash(old.data);
    other.restore(old);
    const workId = createManual(
      store,
      { op: "create", requestId: "new", title: "回访", dueAt: now + day },
      now
    );
    insertTurn(store.db, "answer", "work", "assistant_reply", "表单", now, []);
    const panel = {
      owner: { kind: "loomi" as const, domain: "work" as const, turnId: "answer" },
      slot: 0,
      digest: "a".repeat(64),
    };
    surfaceRecord(store.db, { ...panel, save: { revision: 0, changes: { total: 45 } } }, "loomi");
    assert.ok(!Object.hasOwn(store.backup().data, "surface_states"));
    const before = store.backup({ includePanels: true });
    other.restore(before);
    assert.equal(surfaceRecord(other.db, panel, "loomi").changes.total, 45);
    assert.equal(publishAlarms(other, now + day), 0);
    store.tx(() => restoreLite(store.db, combineHistory(before, empty), true));
    assert.equal(surfaceRecord(store.db, panel, "loomi").changes.total, 45);
    assert.equal(getWork(store.db, workId)?.next_check_at, now + day);
    assert.equal(publishAlarms(store, now + day), 1);
    assert.equal(publishAlarms(store, now + day + 1), 0);
  } finally {
    store.close();
    other.close();
  }
});

test("F14 a correction, a version change or revoking a source during inference invalidates the whole result", async (t) => {
  for (const mode of ["correct", "version", "pause"]) {
    const store = week(t);
    const result = await consolidateDomainMemory(
      store,
      {
        ...io,
        infer: async () => {
          if (mode === "correct") store.correct("f7", "已更正为120", undefined, now + 1);
          if (mode === "version")
            store.db.prepare("UPDATE originals SET version_stamp='v2' WHERE original_id='o7'").run();
          if (mode === "pause")
            store.db
              .prepare("UPDATE sources_cursor SET collection_state='paused' WHERE source_id='mail:test'")
              .run();
          return io.infer();
        },
      },
      "work"
    );
    assert.equal(result.foldedEventCount, 0, mode);
    assert.equal(result.clustersProcessed, 0, mode);
    assert.equal(
      store.db.prepare("SELECT 1 FROM narrative_facts WHERE supersession_key LIKE 'consolidated:%'").get(),
      undefined
    );
  }
});

test("F15 F16 partial event windows are stable across folding and asKnown can only narrow host time", async (t) => {
  const store = week(t);
  const read = (time: object, knownAt = now + 3000) =>
    searchLoomDetailed(store.db, JSON.stringify({ v: 1, time, related: false }), {
      domain: "work",
      knownAt,
      limit: 40,
    }).hits;
  const window = (i: number, end = i + 1) =>
    read({ mode: "events", from: date(i), until: date(end) })
      .map((h) => h.id)
      .sort();
  for (const i of [1, 4, 7]) assert.deepEqual(window(i), ["f" + i, "o" + i]);
  const host = start + 2 * day;
  for (const cutoff of [1, 2, 7]) {
    const hits = read({ mode: "asKnown", at: date(9), knownAt: date(cutoff) }, host);
    assert.deepEqual(hits.map((h) => h.id).sort(), cutoff === 1 ? ["f1", "o1"] : ["f1", "f2", "o1", "o2"]);
  }
  const result = await consolidateDomainMemory(store, io, "work");
  assert.equal(result.foldedEventCount, 7);
  for (const i of [1, 4, 7]) assert.deepEqual(window(i), ["f" + i, "o" + i]);
  const whole = window(1, 8);
  assert.ok(whole.includes(result.summaryFactIds[0]!));
  assert.equal(whole.length, 8);
  assert.equal(read({ mode: "asKnown", at: date(9), knownAt: date(9) }, host).length, 4);
});

test("F17 visibility and topic filters precede overview limits and all truncation flags agree", (t) => {
  const s = week(t, 0);
  const add = (i: number) =>
    createManual(
      s,
      { op: "create", requestId: "task" + i, title: i === 0 ? "交接工单" : "例会" + i },
      now - 3000 + i,
      { projectId: i === 0 ? "A" : "B" }
    );
  const query = (projectId: string) =>
    searchLoomDetailed(s.db, JSON.stringify({ v: 1, overview: true }), {
      domain: "work",
      projectId,
      external: true,
      knownAt: now,
    });
  add(0);
  for (let i = 1; i <= 1001; i++) add(i);
  const a = query("A"),
    b = query("B");
  assert.deepEqual(
    a.overview?.activeWorks.map((w) => w.title),
    ["交接工单"]
  );
  assert.equal(a.truncated, false);
  assert.equal(a.truncated, a.overview?.truncated);
  assert.equal(b.overview?.activeWorks.length, 20);
  assert.equal(b.truncated, true);
  assert.equal(b.truncated, b.overview?.truncated);
});

test("F17 older decisions and deliverables survive unrelated newer records at the previous scan boundary", (t) => {
  const s = week(t, 0);
  for (const project of ["A", "B"]) {
    s.source({
      source_id: project,
      domain: "work",
      category: "workspace",
      project_scope_id: project,
      collection_state: "active",
      access_tier: "full",
    });
  }
  for (let i = 0; i <= 1001; i++) {
    const project = i === 0 ? "A" : "B";
    const at = now - 3000 + i;
    const title = "交接" + i;
    const id = s.ingest({
      source_id: project,
      domain: "work",
      external_object: "object" + i,
      version_stamp: "v1",
      origin_class: "direct",
      actor_name: "李",
      title,
      raw_text: title,
      locator: "r" + i,
      occurred_at: at,
      observed_at: at,
      ingest_status: "processed",
    });
    const citations_json = JSON.stringify([{ originalId: id }]);
    s.fact(
      {
        fact_id: "decision" + i,
        domain: "work",
        fact_kind: "decision",
        basis_kind: "evidence",
        topic_key: title,
        scope_target: "*",
        supersession_key: null,
        narrative: title,
        valid_from: at,
        invalid_at: null,
        citations_json,
      },
      at,
      { invalidate: false }
    );
    s.card(
      {
        card_id: "card" + i,
        domain: "work",
        dedupe_key: "item" + i,
        title,
        prepared_summary: title,
        facets_json: JSON.stringify({ replyDrafts: [{ text: title }] }),
        citations_json,
        card_state: "open",
      },
      at
    );
    if (i < 999) continue;
    for (const projectId of ["A", "B"]) {
      const r = searchLoomDetailed(s.db, JSON.stringify({ v: 1, overview: true, topic: "交接" }), {
        domain: "work",
        projectId,
        external: true,
        knownAt: now,
      });
      const overview = r.overview!;
      assert.equal(r.truncated, projectId === "B");
      assert.equal(r.truncated, overview.truncated);
      assert.equal(overview.keyDecisions.length, projectId === "A" ? 1 : 15);
      assert.equal(overview.recentDeliverables.length, projectId === "A" ? 1 : 12);
      assert.equal(overview.keyDecisions[0]?.factId, "decision" + (projectId === "A" ? 0 : i));
      assert.equal(overview.recentDeliverables[0]?.cardId, "card" + (projectId === "A" ? 0 : i));
    }
  }
});

test("F18 editing a delivered manual reminder across restart does not resend it, rescheduling does", (t) => {
  const file = join(isolatedRoot(t), "work.sqlite");
  let store = new LoomLiteDb(file);
  const workId = createManual(store, { op: "create", title: "交接", requestId: "one", dueAt: now }, now - 1);
  assert.equal(publishAlarms(store, now), 1);
  store.close();
  store = new LoomLiteDb(file);
  try {
    const update = (fields: { title?: string; progress?: "in_progress"; dueAt?: number }) =>
      updateWork(
        store,
        { op: "update", workId, revision: getWork(store.db, workId)!.revision, ...fields },
        now + 1,
        true
      );
    update({ title: "改名", dueAt: now });
    assert.equal(publishAlarms(store, now + 2), 0);
    update({ progress: "in_progress" });
    assert.equal(publishAlarms(store, now + 3), 0);
    update({ dueAt: now + 100 });
    assert.equal(publishAlarms(store, now + 99), 0);
    assert.equal(publishAlarms(store, now + 100), 1);
    assert.equal(publishAlarms(store, now + 101), 0);
  } finally {
    store.close();
  }
});

test("F19 validate the local calendar day before applying the UTC offset", () => {
  const valid = (at: string) =>
    parseLoomSearchQuery(JSON.stringify({ v: 1, time: { mode: "effective", at } })).ok;
  for (const date of ["2024-02-29T00:00:00+08:00", "2026-12-31T23:30:00-06:00"]) assert.ok(valid(date));
  for (const date of [
    "2026-02-29T00:00:00+08:00",
    "2026-02-30T00:00:00Z",
    "2026-06-31T00:00:00-08:00",
    "2026-01-01T00:00:00",
  ])
    assert.equal(valid(date), false);
  assert.equal(
    parseLoomSearchQuery(JSON.stringify({ v: 1, time: { mode: "events", from: date(3), until: date(2) } }))
      .ok,
    false
  );
});

test("F29 cluster candidates use bounded statements per read and observe grant changes on the next read", (t) => {
  const s = week(t, 70);
  const prepare = s.db.prepare.bind(s.db);
  let prepared = 0;
  s.db.prepare = (sql) => {
    prepared++;
    return prepare(sql);
  };
  const clusters = selectConsolidationClusters(s.db, "work", now, 2);
  s.db.prepare = prepare;
  assert.ok(prepared < 20);
  assert.equal(clusters[0]?.foldableEvents.length, 24);
  assert.ok(shouldRunSleepConsolidation(s, io, "work", { force: true }));
  s.db.prepare("UPDATE sources_cursor SET collection_state='paused'").run();
  assert.equal(shouldRunSleepConsolidation(s, io, "work", { force: true }), false);
});

test("audit follow-up: merge hydrates original tombstones, consolidation allows nested owner facts, multi-day events and colon amounts work", async (t) => {
  // 1. Tombstone hydration during merge restoreLite(..., true)
  const local = new LoomLiteDb(":memory:"),
    incoming = new LoomLiteDb(":memory:");
  t.after(() => {
    local.close();
    incoming.close();
  });
  for (const db of [local, incoming]) {
    db.source({
      source_id: "mail:s",
      domain: "work",
      category: "mail",
      collection_state: "active",
      access_tier: "full",
    });
  }
  local.ingest({
    original_id: "o-tomb",
    source_id: "mail:s",
    domain: "work",
    external_object: "msg-1",
    version_stamp: "v0",
    origin_class: "direct",
    actor_name: "",
    title: "",
    raw_text: "",
    locator: "loc",
    occurred_at: start,
    observed_at: start,
    ingest_status: "processed",
  });
  local.db
    .prepare("UPDATE originals SET external_object='', raw_text='', active=0 WHERE original_id='o-tomb'")
    .run();
  incoming.ingest({
    original_id: "o-tomb",
    source_id: "mail:s",
    domain: "work",
    external_object: "msg-1",
    version_stamp: "v1",
    origin_class: "direct",
    actor_name: "甲",
    title: "完整邮件",
    raw_text: "完整内容",
    locator: "loc",
    occurred_at: start,
    observed_at: start,
    ingest_status: "processed",
  });
  local.tx(() => restoreLite(local.db, combineHistory(local.backup(), incoming.backup()), true));
  const hydrated = local.db
    .prepare("SELECT external_object, raw_text FROM originals WHERE original_id='o-tomb'")
    .get() as { external_object: string; raw_text: string };
  assert.equal(hydrated.external_object, "msg-1");
  assert.equal(hydrated.raw_text, "完整内容");

  // 2. Consolidation of reconcilable decisions citing a nested owner event
  const cdb = week(t, 1);
  cdb.fact(
    {
      fact_id: "owner-ev",
      domain: "work",
      fact_kind: "event",
      basis_kind: "owner",
      topic_key: "审批",
      scope_target: "*",
      supersession_key: null,
      narrative: "老板发起讨论",
      valid_from: start + day,
      invalid_at: null,
      citations_json: JSON.stringify([{ originalId: "o1" }]),
    },
    start + day,
    { invalidate: false }
  );
  for (const idx of [1, 2]) {
    cdb.fact(
      {
        fact_id: "dec-" + idx,
        domain: "work",
        fact_kind: "decision",
        basis_kind: "evidence",
        topic_key: "审批",
        scope_target: "*",
        supersession_key: null,
        narrative: "审批方案" + idx,
        valid_from: start + (idx + 1) * day,
        invalid_at: null,
        citations_json: JSON.stringify([{ originalId: "o1" }, { factId: "owner-ev" }]),
      },
      start + (idx + 1) * day,
      { invalidate: false }
    );
  }
  const cons = await consolidateDomainMemory(
    cdb,
    {
      ...io,
      infer: async () =>
        JSON.stringify({
          reconciledDecisions: [{ keepFactId: "D2", retireFactIds: ["D1"] }],
        }),
    },
    "work"
  );
  assert.equal(cons.clustersProcessed, 1);
  assert.equal(cons.reconciledDecisionCount, 1);

  // 3. Multi-day interval event remains visible on middle days of events query
  cdb.fact(
    {
      fact_id: "trip-3day",
      domain: "work",
      fact_kind: "event",
      basis_kind: "evidence",
      topic_key: "差旅",
      scope_target: "*",
      supersession_key: null,
      narrative: "三日出差",
      valid_from: start + day,
      invalid_at: start + 4 * day,
      citations_json: JSON.stringify([{ originalId: "o1" }]),
    },
    start + day,
    { invalidate: false }
  );
  const midDayHits = searchLoomDetailed(
    cdb.db,
    JSON.stringify({ v: 1, time: { mode: "events", from: date(2), until: date(3) }, related: false }),
    { domain: "work", knownAt: now, limit: 20 }
  ).hits;
  assert.ok(midDayHits.some((h) => h.id === "trip-3day"));

  // 4. Colon-adjacent amounts (digit:2-digit+unit and currency+number:label) are extracted while clock times stay ignored
  assert.deepEqual(
    extractExplicitCurrencyAmountsInYuan("会议 10:30:45，方案2：99万元，Q1:50元"),
    [990_000, 50]
  );
  assert.deepEqual(extractExplicitCurrencyAmountsInYuan("合计 ¥999：待付，预算 10:30 开会"), [999]);
  assert.deepEqual(extractExplicitCurrencyAmountsInYuan("Total $1200: pending at 09:15"), [1200]);
  const plan = {
    id: "p1",
    fileRef: "f1",
    revision: 1,
    verified: true,
    intent: { op: "move_detail" as const, rowRef: "r1", destinationSheet: "Done" },
    workbook: {
      source: "Active",
      row: 2,
      destination: "Done",
      totals: [{ label: "金额(千元)", before: 1580, moved: 380, remaining: 1200 }],
      cells: [],
    },
  };
  assert.equal(verifyDraftAmountsAgainstWorkbook("方案2：99万元", [plan], undefined, []), false);
  assert.equal(verifyDraftAmountsAgainstWorkbook("合计 ¥999：待付", [plan], undefined, []), false);
  assert.equal(verifyDraftAmountsAgainstWorkbook("方案2：120万元", [plan], undefined, []), true);
});
