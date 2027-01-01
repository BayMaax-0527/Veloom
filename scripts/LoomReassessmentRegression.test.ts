import { strict as assert } from "node:assert";
import test, { type TestContext } from "node:test";
import { join } from "node:path";
import { LoomLiteDb } from "@veloom/context-loom/lite/LoomLiteDb";
import { runLoom, type LiteIO } from "@veloom/context-loom/lite/LoomUnderstand";
import { nextVisibleFactReview } from "@veloom/context-loom/lite/LoomFactReview";
import { viewLoom } from "@veloom/context-loom/lite/LoomView";
import { nextWake, publishDigest } from "@veloom/context-loom/lite/LoomSchedule";
import { searchLoom } from "@veloom/context-loom/lite/LoomSearch";
import { openLoomiTask } from "@veloom/context-loom/lite/LoomCoordination";
import { makeContext } from "@veloom/context-loom/lite/LoomUnderstand";
import { createManual, updateWork } from "@veloom/context-loom/lite/LoomConversation";
import { isolatedRoot } from "./fixtures/CoreSamples.js";
const t0 = Date.parse("2026-12-08T08:00:00+08:00"),
  minute = 60000,
  day = minute * 1440;
const iso = (n: number) => new Date(n).toISOString();
const source = "mail";
type Store = InstanceType<typeof LoomLiteDb>;
function seed(t: TestContext, file = ":memory:") {
  const s = new LoomLiteDb(file);
  t.after(() => s.close());
  s.source({ source_id: source, category: "mail", collection_state: "active", access_tier: "full" });
  return s;
}
function add(s: Store, id: string, at = t0, body = id, object = id) {
  return s.ingest({
    source_id: source,
    original_id: id,
    external_object: object,
    version_stamp: id,
    locator: id,
    origin_class: "direct",
    raw_text: body,
    observed_at: at,
    occurred_at: at,
  });
}
const cites = (id = "O1") => [{ originalId: id }];
const task = { itemKind: "owner_todo", progressState: "open", title: "采购复核", citations: cites() };
const work = (op = {}, when = "never", notify = {}) => ({
  workOps: [{ ...task, ...op }],
  workDecisions: [
    { workIndex: 0, notify: { when, reason: "请核对采购", ...notify }, prepare: { when: "never" } },
  ],
});
const fact = (amount: number, id = "O1", quote = "policy") => ({
  factKind: "constraint",
  basisKind: "evidence",
  topicKey: "预算",
  narrative: "采购限额 " + amount,
  supersessionKey: "cap",
  citations: [{ originalId: id, quote }],
});
interface SeenMaterialItem {
  text?: string;
  active?: boolean;
  object?: string;
  channel?: string;
  change?: string;
  offset?: number;
}

interface SeenExtraArrayItem {
  text?: string;
  gap?: string;
}

interface SeenLoomContext {
  newCount?: number;
  materials: SeenMaterialItem[];
  versionChanges?: Array<{ before: { excerpt: string }; after: { excerpt: string } }>;
  facts: Array<{ text?: string }>;
  works: Array<{ evidenceChanged?: boolean }>;
  directory: Array<{ title?: string }>;
  gaps?: string[];
  readingNote?: string;
  coordination?: Array<{ support?: string }>;
  extra: SeenExtraArrayItem[] & { independentAssessment?: string };
  conversation: { changes: Array<{ text: string }> };
  [key: string]: unknown;
}

function model(now: number, ...outputs: unknown[]) {
  const seen: SeenLoomContext[] = [];
  const io: LiteIO = {
    now,
    role: "采购",
    owner: "用户",
    infer: async (req) => {
      seen.push(JSON.parse(req.input).context);
      const out = outputs.shift();
      if (out === undefined) throw Error("模型暂不可用");
      return JSON.stringify(out);
    },
  };
  return { seen, io };
}
test("复核时间和到期都不能跳过模型的静默判断，模型失败不丢进度", async (t) => {
  const s = seed(t);
  add(s, "one");
  const when = t0 + minute;
  await runLoom(s, model(t0, work({ dueAt: iso(when), condition: "收到确认才提醒", checkAt: iso(when) })).io);
  assert.equal(nextWake(s.db), when);
  const fail = await runLoom(s, model(when).io);
  assert.equal(fail.published, 0);
  assert.ok(fail.issues.length);
  assert.ok(nextWake(s.db) <= when);
  assert.equal(publishDigest(s, when, when, "08:01"), 0);
  const ok = model(when + 1, work({ existingWorkId: "W1" }));
  assert.equal((await runLoom(s, ok.io)).published, 0);
  assert.equal(ok.seen.length, 1);
  assert.equal(nextWake(s.db), Infinity);
  const alarm = createManual(
    s,
    { op: "create", requestId: "alarm", title: "午休提醒", dueAt: when + 5 },
    when
  );
  const tick = model(when + 5);
  assert.equal((await runLoom(s, tick.io)).published, 1);
  assert.equal(tick.seen.length, 0);
  assert.equal(viewLoom(s.db, true).cards[0].workId, alarm);
});
test("已采集完成回复还未理解时不发布过期提醒，恢复后先更新原工作", async (t) => {
  const s = seed(t);
  add(s, "quote");
  await runLoom(s, model(t0, work({ dueAt: iso(t0 + minute), condition: "尚未提交" })).io);
  add(s, "submitted", t0 + minute, "已经提交");
  const down = await runLoom(s, model(t0 + minute).io);
  assert.equal(down.published, 0);
  assert.ok(down.issues.length);
  const up = model(t0 + 2 * minute, work({ existingWorkId: "W1", progressState: "done" }));
  assert.deepEqual(await runLoom(s, up.io), { issues: [], published: 0 });
  assert.equal(up.seen.length, 1);
  assert.equal(viewLoom(s.db, true).work[0].progress, "done");
});
test("普通增量从首条算五分钟，长文也不按 token 提前触发，快速事件 90 秒", async (t) => {
  const s = seed(t);
  add(s, "a");
  s.db.exec("UPDATE originals SET est_tokens=15000,channel_kind='bulk_marketing'");
  add(s, "b", t0 + 4 * minute);
  assert.equal(nextWake(s.db), t0 + 5 * minute);
  const batch = model(t0 + 5 * minute - 1, { memoryOps: [] });
  await runLoom(s, { ...batch.io, batched: true });
  assert.equal(batch.seen.length, 0);
  await runLoom(s, { ...batch.io, batched: true, now: t0 + 5 * minute });
  assert.equal(batch.seen[0].newCount, 2);
  assert.deepEqual(
    batch.seen[0].materials.map((o) => o.channel),
    ["营销群发标记", "普通消息"]
  );
  assert.doesNotMatch(JSON.stringify(batch.seen[0]), /bulk_marketing/);
  add(s, "c", t0 + 6 * minute);
  s.db.exec("UPDATE originals SET fast_wake=1 WHERE original_id='c'");
  assert.equal(nextWake(s.db), t0 + 6 * minute + 90000);
});
test("合并保留 A→B→A 和版本顺序，重启续处理，过期版不能写工作", async (t) => {
  const path = join(isolatedRoot(t), "events.sqlite");
  const s = seed(t, path);
  ["A", "B", "A"].forEach((value, i) => {
    add(s, "record" + i, t0 + i * minute, value, "payee");
  });
  assert.equal(nextWake(s.db), t0 + 5 * minute);
  const first = model(t0 + 5 * minute, work({ citations: cites("O2") }));
  const bad = await runLoom(s, { ...first.io, batched: true });
  assert.ok(bad.issues.length);
  assert.equal(viewLoom(s.db, true).work.length, 0);
  s.close();
  const reopened = seed(t, path);
  const retry = model(t0 + 6 * minute, { alert: "账号曾经变更，请核实", citations: cites("O2") });
  assert.deepEqual(await runLoom(reopened, retry.io), { issues: [], published: 1 });
  const materials = retry.seen[0].materials ?? [];
  assert.deepEqual(
    materials.map((o) => [o.text, o.active]),
    [
      ["A", false],
      ["B", false],
      ["A", true],
    ]
  );
  assert.equal(new Set(materials.map((o) => o.object)).size, 1);
  assert.equal(nextWake(reopened.db), Infinity);
  assert.equal(
    reopened.db.prepare("SELECT original_id FROM originals WHERE active=1").get()?.original_id,
    "record2"
  );
});
test("跨年生效，无新消息仍核对旧卡、当前记忆和历史", async (t) => {
  const s = seed(t);
  add(s, "policy", t0, "旧限额120");
  const newYear = Date.parse("2027-01-01T00:00:00+08:00");
  await runLoom(
    s,
    model(t0, {
      memoryOps: [fact(120, "O1", "旧限额120")],
      ...work({ progressNote: "超过120万需补批" }, "now"),
    }).io
  );
  add(s, "next", t0 + 1, "限额150，明年生效");
  await runLoom(
    s,
    model(t0 + 1, { memoryOps: [{ ...fact(150, "O1", "限额150"), validFrom: iso(newYear) }] }).io
  );
  assert.equal(nextWake(s.db), newYear);
  const current = (at: number) =>
    searchLoom(s.db, "采购限额", { domain: "work", at, knownAt: at }).map((h) => h.text);
  assert.deepEqual(current(newYear - 1), ["采购限额 120"]);
  const tick = model(
    newYear,
    work({ existingWorkId: "W1", progressState: "done", progressNote: "新限额下无需补批", factRefs: ["F1"] })
  );
  const r = await runLoom(s, tick.io);
  assert.deepEqual(r.issues, []);
  assert.equal(tick.seen.length, 1);
  assert.equal(tick.seen[0].facts[0].text, "采购限额 150");
  assert.equal(tick.seen[0].works[0].evidenceChanged, true);
  assert.deepEqual(current(newYear), ["采购限额 150"]);
  assert.equal(viewLoom(s.db, true).work[0].progress, "done");
  assert.equal(
    viewLoom(s.db, true).cards.some((c) => c.state === "open"),
    false
  );
  assert.equal(nextWake(s.db), Infinity);
});
test("仅有依据撤回后当前答案退出，保留历史，撤回和无法访问分别呈现", async (t) => {
  for (const why of ["withdrawn", "unavailable"] as const) {
    const s = seed(t);
    add(s, "policy");
    await runLoom(s, model(t0, { memoryOps: [fact(120)] }).io);
    s.retire("policy", t0 + 50, why);
    const query = (knownAt: number) => searchLoom(s.db, "采购限额", { domain: "work", at: t0, knownAt });
    assert.equal(query(t0).length, 1);
    assert.equal(query(t0 + 51).length, 0);
    const rerun = model(t0 + 51, {});
    await runLoom(s, rerun.io);
    assert.equal(rerun.seen[0].materials[0].change, why);
  }
});
test("模型以布尔值标注意外披露时仍保留工作和提示，后续未附说明不覆盖原警示", async (t) => {
  const s = seed(t);
  add(s, "e");
  const r = await runLoom(s, model(t0, work({ sensitive: true }, "now")).io);
  assert.deepEqual(r.issues, []);
  assert.equal(r.published, 1);
  assert.match(viewLoom(s.db, true).work[0].sensitive!, /外发范围/);
  assert.match(viewLoom(s.db, true).turns[0].text, /含敏感信息/);
  add(s, "next", t0 + 1);
  await runLoom(s, model(t0 + 1, work({ existingWorkId: "W1", sensitive: false })).io);
  assert.match(viewLoom(s.db, true).work[0].sensitive!, /外发范围/);
});

test("跨批回顾能同时看到四天均未成记忆的原件，失败后再查，后续静默", async (t) => {
  const s = seed(t);
  for (let i = 0; i < 4; i++) {
    const now = t0 + i * day;
    add(s, "m" + i, now, ["预算收紧", "面试暂缓", "主管调岗", "仍要求扩招"][i]);
    await runLoom(s, model(now, {}).io);
  }
  const review = { review: true, now: t0 + 4 * day };
  assert.ok((await runLoom(s, { ...model(review.now).io, ...review })).issues.length);
  const ok = model(review.now + 1, { memoryOps: [] });
  await runLoom(s, { ...ok.io, review: true });
  assert.deepEqual(
    (ok.seen[0].materials ?? []).map((o) => o.text),
    ["预算收紧", "面试暂缓", "主管调岗", "仍要求扩招"]
  );
  await runLoom(s, { ...ok.io, now: review.now + 2, review: true });
  assert.equal(ok.seen.length, 1);
  assert.equal(viewLoom(s.db, true).work.length, 0);
});
test("独立审视先看证据，再由原模型整合；重要判断可按期复盘", async (t) => {
  const s = seed(t);
  add(s, "risk", t0, "报价缺失");
  const seq = model(
    t0,
    { challenge: "客户是否确认了延期", alert: "存在延期风险", citations: cites() },
    { assessment: "未见明确确认" },
    { memoryOps: [{ ...fact(1, "O1", "报价缺失"), factKind: "hypothesis", verifyAt: iso(t0 + day) }] }
  );
  assert.deepEqual(await runLoom(s, seq.io), { issues: [], published: 0 });
  assert.doesNotMatch(JSON.stringify(seq.seen[1]), /存在延期风险/);
  assert.equal(seq.seen[2].extra.independentAssessment, "未见明确确认");
  assert.equal(nextWake(s.db), t0 + day);
  const review = model(t0 + day, {
    memoryOps: [
      { ...fact(2, "O1", "报价缺失"), previousFactId: "F1", factKind: "hypothesis", outcome: "prevented" },
    ],
  });
  assert.deepEqual(await runLoom(s, review.io), { issues: [], published: 0 });
  assert.equal(review.seen.length, 1);
  assert.equal(
    s.db
      .prepare(
        "SELECT json_extract(review_json,'$.outcome') code FROM narrative_facts WHERE recorded_until IS NULL"
      )
      .get()?.code,
    "prevented"
  );
});
test("免打扰例外要求授权和模型都同意", async (t) => {
  for (const allow of [true, false])
    for (const decision of [true, false]) {
      const s = seed(t);
      add(s, "t");
      const m = model(t0, work({}, "now", { urgency: "urgent", quietOverride: decision }));
      const result = await runLoom(s, { ...m.io, quiet: true, allowQuietOverride: allow });
      assert.equal(result.published, Number(allow && decision));
      assert.equal(!!result.quietOverride, allow && decision);
    }
});

test("同一对象的当前工作和中间版预警仅发布一次，未失去其他对象的预警", async (t) => {
  const s = seed(t);
  add(s, "a", t0, "甲", "bank");
  add(s, "b", t0 + 1, "乙", "bank");
  add(s, "c", t0 + 2, "甲", "bank");
  const h = model(t0 + 3, {
    ...work({ citations: cites("O3") }, "now", { reason: "请核对更改过的账户" }),
    alert: "请核对中间的变化",
    citations: [...cites("O1"), ...cites("O2")],
  });
  assert.equal((await runLoom(s, h.io)).published, 1);
  assert.equal(viewLoom(s.db, true).turns.length, 1);
  add(s, "independent", t0 + 4);
  const other = model(t0 + 4, { alert: "独立变化", citations: cites() });
  assert.equal((await runLoom(s, other.io)).published, 1);
  assert.equal(viewLoom(s.db, true).turns.length, 2);
});

test("同一依据的紧急预警与工作通知合并后仍遵守例外授权", async (t) => {
  for (const allow of [true, false]) {
    const s = seed(t);
    add(s, "one");
    const input = model(t0, {
      ...work({}, "now"),
      alert: "现在必须核实",
      citations: cites(),
      quietOverride: true,
    });
    const result = await runLoom(s, { ...input.io, quiet: true, allowQuietOverride: allow });
    assert.equal(result.published, Number(allow));
    assert.equal(!!result.quietOverride, allow);
    if (allow) assert.equal(viewLoom(s.db, true).turns[0].text, "现在必须核实");
  }
});

test("仅本机的条件复核不反复唤醒，保留本人独立闹钟，重新授权后可续判", async (t) => {
  const s = seed(t);
  add(s, "e");
  const check = t0 + minute;
  await runLoom(s, model(t0, work({ condition: "收到确认", checkAt: iso(check) })).io);
  const update = (tier: string) =>
    s.db.prepare("UPDATE sources_cursor SET access_tier=? WHERE source_id=?").run(tier, source);
  update("local_only");
  assert.equal(nextWake(s.db), Infinity);
  assert.equal(nextWake(s.db, "09:00"), Infinity);
  createManual(s, { op: "create", title: "本人闹钟", requestId: "mine", dueAt: check + 1 }, t0, {
    local: true,
  });
  assert.equal(nextWake(s.db), check + 1);
  const h = model(check + 1);
  assert.equal((await runLoom(s, h.io)).published, 1);
  assert.equal(h.seen.length, 0);
  assert.equal(nextWake(s.db), Infinity);
  update("full");
  assert.equal(nextWake(s.db), check);
  await runLoom(s, model(check + 2, { workOps: [] }).io);
  assert.equal(nextWake(s.db), Infinity);
});

test("来源专用阅读模型的上下文不含其他来源的工作、记忆、缺口或目录", async (t) => {
  const s = seed(t);
  add(s, "private");
  await runLoom(s, model(t0, { memoryOps: [fact(123, "O1", "private")], ...work() }).io);
  const reader = "reader";
  s.source({ source_id: reader, category: "workspace", collection_state: "active", access_tier: "full" });
  s.ingest({
    source_id: reader,
    external_object: "one",
    version_stamp: "1",
    origin_class: "direct",
    raw_text: "进度",
    locator: "one",
    occurred_at: t0,
    observed_at: t0,
  });
  add(s, "other", t0 + 1);
  const h = model(t0 + 2, { workOps: [] });
  await runLoom(s, {
    ...h.io,
    readerSources: new Set([reader]),
    focus: [reader],
    gaps: (_domain, id) => (id === reader ? ["本文件未读全"] : ["其他来源"]),
  });
  assert.equal(h.seen.length, 1);
  assert.deepEqual(h.seen[0].gaps, ["本文件未读全"]);
  for (const k of ["facts", "works", "directory"]) assert.deepEqual(h.seen[0][k], []);
  assert.equal(h.seen[0].materials.length, 1);
});

test("事件目录能查另一已授权来源，不消费目录队列，不暴露仅本机材料", async (t) => {
  const s = seed(t);
  add(s, "first");
  for (const id of ["other", "local"]) {
    s.source({
      source_id: id,
      category: "workspace",
      access_tier: id === "local" ? "local_only" : "full",
      collection_state: "active",
    });
    s.ingest({
      source_id: id,
      original_id: id,
      external_object: id,
      version_stamp: id,
      title: "目录" + id,
      raw_text: "正文" + id,
      origin_class: "direct",
      observed_at: t0,
      occurred_at: t0,
      locator: id,
    });
  }
  const h = model(t0 + 5 * minute, { readMore: [{ id: "D1", offset: 0 }] }, { memoryOps: [] });
  const io = { ...h.io, focus: [source], batched: true };
  assert.deepEqual(await runLoom(s, io), { issues: [], published: 0 });
  assert.equal(h.seen[0].directory[0].title, "目录other");
  assert.doesNotMatch(JSON.stringify(h.seen[0]), /正文other|目录local/);
  assert.equal(h.seen[1].extra[0].text, "正文other");
  assert.equal(s.db.prepare("SELECT count(*) n FROM originals WHERE ingest_status='pending'").get()?.n, 2);
  add(s, "again");
  const bad = model(t0 + 6 * minute, { readMore: [{ id: "O1", offset: 999999 }] });
  assert.ok((await runLoom(s, { ...bad.io, focus: [source] })).issues.length);
  assert.equal(
    s.db.prepare("SELECT ingest_status FROM originals WHERE original_id='again'").get()?.ingest_status,
    "pending"
  );
});
test("在已授权范围临时关注指定对象，其他对象不提速，到期静默结束", async (t) => {
  const s = seed(t);
  add(s, "initial", t0, "第一次", "target");
  const until = t0 + day;
  const h = model(
    t0,
    work({
      itemKind: "standing_watch",
      endAt: iso(until),
      watch: { originalId: "O1", by: "object", until: iso(until) },
    })
  );
  assert.deepEqual(await runLoom(s, h.io), { issues: [], published: 0 });
  assert.equal(viewLoom(s.db, true).work.length, 0);
  add(s, "ignored", t0 + 1);
  add(s, "matched", t0 + 2, "第二次", "target");
  assert.equal(s.db.prepare("SELECT fast_wake f FROM originals WHERE original_id='matched'").get()?.f, 1);
  assert.equal(s.db.prepare("SELECT fast_wake f FROM originals WHERE original_id='ignored'").get()?.f, 0);
  const accepted = model(
    t0 + 3,
    {},
    work({ itemKind: "standing_watch", existingWorkId: "W1", citations: cites("O1"), endAt: iso(until) })
  );
  await runLoom(s, accepted.io);
  const finish = model(until, { memoryOps: [] });
  await runLoom(s, finish.io);
  assert.equal(s.db.prepare("SELECT progress_state FROM work_items").get()?.progress_state, "done");
  add(s, "after", until + 1, "第三次", "target");
  assert.equal(s.db.prepare("SELECT fast_wake f FROM originals WHERE original_id='after'").get()?.f, 0);
});
test("同一活动可协同，只传关系和材料类型，不传另一域正文或身份", async (t) => {
  for (const consent of [true, false]) {
    const s = seed(t);
    add(s, "travel", t0, "出差报销");
    for (const id of ["ticket", "private"]) {
      s.source({
        source_id: id,
        domain: "personal",
        category: "mail",
        access_tier: id === "ticket" ? "full" : "local_only",
        collection_state: "active",
      });
      s.ingest({
        source_id: id,
        original_id: id,
        external_object: id,
        version_stamp: id,
        raw_text: "个人原件" + id,
        origin_class: "direct",
        observed_at: t0,
        occurred_at: t0,
        locator: id,
        ingest_status: "processed",
      });
    }
    const h = model(
      t0,
      ...(consent
        ? [{ links: [{ current: "O1", other: "P1", kind: "same_event", support: "receipt" }] }]
        : []),
      {}
    );
    await runLoom(s, { ...h.io, crossDomain: consent });
    assert.equal(h.seen.length, consent ? 2 : 1);
    assert.doesNotMatch(JSON.stringify(h.seen), /个人原件private/);
    assert.doesNotMatch(JSON.stringify(h.seen.at(-1)), /个人原件ticket/);
    assert.equal(h.seen.at(-1)?.coordination?.[0]?.support, consent ? "receipt" : undefined);
    assert.equal(viewLoom(s.db, true).turns.length, 0);
  }
});
test("Loomi 正在进行的任务仅收一次同域、同授权的重大变化，退出和撤权均停", async (t) => {
  const s = seed(t);
  const a = openLoomiTask(s, "work", 5),
    b = openLoomiTask(s, "personal", 5),
    c = openLoomiTask(s, "work", 6);
  const io = { ...model(t0, { foregroundRefs: ["O1"] }, { foregroundRefs: ["O1"] }).io, authRevision: 5 };
  const ctx = makeContext(s, io, "work", []);
  add(s, "late", t0, "收入已修正");
  await runLoom(s, io);
  assert.equal(b.take(makeContext(s, io, "personal", [])), undefined);
  assert.equal(c.take(ctx), undefined);
  assert.equal(a.take(ctx)?.[0].text, "收入已修正");
  assert.equal(a.take(ctx), undefined);
  a.close();
  b.close();
  c.close();
  const again = openLoomiTask(s, "work", 5);
  add(s, "second");
  await runLoom(s, io);
  s.db.prepare("UPDATE sources_cursor SET access_tier='local_only' WHERE source_id=?").run(source);
  assert.equal(again.take(ctx), undefined);
  again.close();
});
test("撤回一条依据后交回其他独立原件；用户改过的标题和日期不被覆盖，已完成不复活", async (t) => {
  const s = seed(t);
  add(s, "a");
  add(s, "b");
  const refs = [...cites(), ...cites("O2")];
  await runLoom(
    s,
    model(t0, {
      memoryOps: [
        {
          ...fact(120),
          citations: [
            { originalId: "O1", quote: "a" },
            { originalId: "O2", quote: "b" },
          ],
        },
      ],
      ...work({ citations: refs }),
    }).io
  );
  const w = viewLoom(s.db, true).work[0];
  updateWork(
    s,
    { op: "update", workId: w.id, revision: w.revision, title: "本人命名", dueAt: t0 + day },
    t0 + 1,
    true,
    "保留批注"
  );
  s.retire("a", t0 + 2, "withdrawn");
  const h = model(
    t0 + 3,
    work({
      existingWorkId: "W1",
      citations: cites("O2"),
      title: "模型重命名",
      dueAt: iso(t0 + 2 * day),
      progressNote: "覆盖",
    })
  );
  await runLoom(s, h.io);
  assert.equal(h.seen[0].materials[1].text, "b");
  const after = viewLoom(s.db, true).work[0];
  assert.deepEqual([after.title, after.dueAt, after.note], ["本人命名", t0 + day, "保留批注"]);
  updateWork(s, { op: "update", workId: w.id, revision: after.revision, progress: "done" }, t0 + 4, true);
  add(s, "c", t0 + 5);
  await runLoom(s, model(t0 + 5, work({ existingWorkId: "W1" })).io);
  assert.equal(viewLoom(s.db, true).work[0].progress, "done");
});
test("新证据推翻本人纠正必须告知，推断、同一原件和静默变更无法撤销", async (t) => {
  const s = seed(t);
  add(s, "r");
  await runLoom(s, model(t0, { memoryOps: [fact(120, "O1", "r")] }).io);
  const row = s.db.prepare("SELECT fact_id FROM narrative_facts").get()!;
  const owner = s.correct(String(row.fact_id), "额度 125", t0, t0 + 1);
  await runLoom(s, model(t0 + 2).io);
  for (const [i, options] of [
    { op: "withdraw", basisKind: "inferred", changeNotice: "推测已废止" },
    {},
    { changeNotice: "正式批复已调整为 150 万元" },
  ].entries()) {
    const quote = i === 2 ? "正式批复已调整为 150 万元" : "policy" + i;
    add(s, "policy" + i, t0 + 3 + i, quote);
    const input = model(t0 + 3 + i, {
      memoryOps: [
        { ...fact(150), citations: [{ originalId: "O1", quote }], previousFactId: "F1", ...options },
      ],
    });
    const result = await runLoom(s, input.io);
    assert.deepEqual(result.issues, []);
    assert.equal(result.published, Number(i === 2));
    if (i < 2)
      assert.equal(
        s.db.prepare("SELECT recorded_until FROM narrative_facts WHERE fact_id=?").get(owner)?.recorded_until,
        null
      );
  }
  assert.match(viewLoom(s.db, true).turns.at(-1)!.text, /正式批复/);
});
test("多次到点重试不重复滚动版本，失效原件不再支持旧提醒", async (t) => {
  const s = seed(t);
  add(s, "policy");
  await runLoom(s, model(t0, { memoryOps: [{ ...fact(100), invalidAt: iso(t0 + minute) }], ...work() }).io);
  const run = () => runLoom(s, model(t0 + 2 * minute).io);
  await run();
  const rev = viewLoom(s.db, true).work[0].revision;
  assert.equal(viewLoom(s.db, true).work[0].note, "依据已变化，待核实");
  await run();
  assert.equal(viewLoom(s.db, true).work[0].revision, rev);
});

test("大文件版本保留尾部差异，可定向读取中间版本，过期提醒撤回不影响另一条", async (t) => {
  const s = seed(t);
  const prefix = "报价材料".repeat(16000);
  const versions = ["A", "B", "A"];
  versions.forEach((v, i) => {
    add(s, "large" + i, t0 + i, prefix + v + "日", "bank");
  });
  const h = model(t0 + 5 * minute, { readMore: [{ id: "O2", offset: prefix.length }] }, { memoryOps: [] });
  await runLoom(s, { ...h.io, batched: true });
  assert.equal(h.seen[0].newCount, 3);
  assert.deepEqual(
    (h.seen[0].versionChanges ?? []).map((v) => [v.before.excerpt, v.after.excerpt]),
    [
      ["A", "B"],
      ["B", "A"],
    ]
  );
  assert.equal(h.seen[1].extra[0].text, "B日");
  add(s, "obsolete", t0 + 6 * minute);
  add(s, "keep", t0 + 6 * minute);
  const setup = model(t0 + 6 * minute, {
    workOps: [task, { ...task, title: "保留行", citations: cites("O2") }],
    workDecisions: ["过期信息", "保留信息"].map((reason, workIndex) => ({
      workIndex,
      notify: { when: "now", reason },
      prepare: { when: "never" },
    })),
  });
  assert.equal((await runLoom(s, setup.io)).published, 1);
  s.retire("obsolete", t0 + 7 * minute);
  const row = viewLoom(s.db, true).turns.at(-1)!;
  assert.ok(row.unread);
  assert.doesNotMatch(row.text, /过期信息/);
  assert.match(row.text, /保留信息/);
  s.retire("keep", t0 + 8 * minute);
  assert.ok(!viewLoom(s.db, true).turns.at(-1)?.unread);
});
test("长原件可先看末尾再回读中段，读完不再误报缺页，分段笔记不写入记忆", async (t) => {
  const s = seed(t);
  add(s, "large", t0, "头".repeat(48000) + "中".repeat(48000) + "尾");
  const read = (offset: number, readingNote?: string) => ({ readMore: [{ id: "O1", offset }], readingNote });
  const h = model(t0, read(96000), read(48000, "尾部已核"), { memoryOps: [] });
  assert.deepEqual((await runLoom(s, h.io)).issues, []);
  assert.equal(h.seen[1].extra[0].text, "尾");
  assert.equal(h.seen[2].extra[0].text, "中".repeat(48000));
  assert.equal(h.seen[2].readingNote, "尾部已核");
  assert.equal(s.db.prepare("SELECT count(*) n FROM narrative_facts").get()?.n, 0);
});

test("旧库条件提醒升级为模型复核，已明确决定的闹钟保持独立", async (t) => {
  const file = join(isolatedRoot(t), "migration.sqlite");
  const s = seed(t, file);
  add(s, "one");
  await runLoom(s, model(t0, work({ condition: "没有到货时提醒" })).io);
  const when = t0 + minute;
  s.db
    .prepare("UPDATE work_items SET next_check_at=?,next_steps_json=json_set(next_steps_json,'$.notifyAt',?)")
    .run(when, when);
  createManual(s, { op: "create", title: "闹钟", requestId: "legacy", dueAt: when }, t0);
  s.db.exec(
    "DROP INDEX idx_facts_review;ALTER TABLE narrative_facts DROP COLUMN review_at;ALTER TABLE narrative_facts DROP COLUMN review_json;"
  );
  s.close();
  const next = seed(t, file);
  const down = model(when);
  const result = await runLoom(next, down.io);
  assert.equal(down.seen.length, 1);
  assert.ok(result.issues.length);
  assert.equal(result.published, 1);
  assert.equal(viewLoom(next.db, true).turns[0].text, "闹钟");
  assert.equal(nextWake(next.db), when);
});

function readState(s: Store, id = "large") {
  const row = s.db.prepare("SELECT ingest_status,metadata_json FROM originals WHERE original_id=?").get(id)!;
  return { status: row.ingest_status, ...JSON.parse(String(row.metadata_json)) };
}

test("长文空判断后保留未读区间，落盘重开只读余段且不重复入队", async (t) => {
  const path = join(isolatedRoot(t), "reading.sqlite");
  const s = seed(t, path);
  const tail = "普通说明".repeat(6000) + "请今天审批蓝图采购";
  add(s, "large", t0, "头".repeat(48000) + tail);
  const first = model(t0, {});
  await runLoom(s, { ...first.io, review: true });
  assert.equal(first.seen[0].materials[0].text?.length, 48000);
  assert.equal(readState(s).status, "pending");
  assert.deepEqual(readState(s).readingProgress, { next: 48000, ranges: [[0, 48000]], stopped: false });
  const wake = nextWake(s.db);
  assert.equal(wake, t0 + 5 * minute);
  const before = model(wake - 1);
  await runLoom(s, before.io);
  assert.equal(before.seen.length, 0);
  s.close();
  const reopened = seed(t, path);
  const resumed = model(wake, { ...work() });
  assert.deepEqual((await runLoom(reopened, { ...resumed.io, clock: true })).issues, []);
  assert.equal(resumed.seen.length, 1);
  assert.equal(resumed.seen[0].materials[0].offset, 48000);
  assert.equal(resumed.seen[0].materials[0].text, tail);
  assert.equal(readState(reopened).status, "processed");
  assert.deepEqual(readState(reopened).readingProgress.ranges, [[0, 48000 + tail.length]]);
  assert.equal(nextWake(reopened.db), Infinity);
  assert.equal(reopened.db.prepare("SELECT count(*) n FROM originals").get()?.n, 1);
  assert.equal(viewLoom(reopened.db, true).work.length, 1);
});

test("长文先跳读尾部，次轮补齐中段时不重复读尾部，分段笔记不跨批", async (t) => {
  const s = seed(t);
  add(s, "large", t0, "头".repeat(48000) + "中".repeat(10000) + "尾");
  const first = model(t0, { readMore: [{ id: "O1", offset: 58000 }], readingNote: "只供本轮查看" }, {});
  await runLoom(s, first.io);
  assert.equal(first.seen[1].extra[0].text, "尾");
  assert.deepEqual(readState(s).readingProgress.ranges, [
    [0, 48000],
    [58000, 58001],
  ]);
  const second = model(nextWake(s.db), {});
  await runLoom(s, second.io);
  assert.equal(second.seen[0].materials[0].text, "中".repeat(10000));
  assert.equal(second.seen[0].readingNote, undefined);
  assert.equal(nextWake(s.db), Infinity);
});

test("长文补查故障不冒充已核实，恢复时只继续未完成区间，主动结束可停", async (t) => {
  const s = seed(t);
  add(s, "large", t0, "头".repeat(48000) + "中".repeat(48000) + "尾");
  const first = model(t0, { readMore: [{ id: "O1", offset: 96000 }] }, {});
  first.io.lookup = async () => [{ originalId: "large", gap: "补查未能确认版本" }];
  await runLoom(s, first.io);
  assert.equal(first.seen[1].extra[0].gap, "补查未能确认版本");
  assert.deepEqual(readState(s).readingProgress.ranges, [[0, 48000]]);
  const fail = model(nextWake(s.db));
  assert.ok((await runLoom(s, fail.io)).issues.length);
  assert.equal(readState(s).readingProgress.next, 48000);
  const resumed = model(t0 + 10 * minute, { stopReading: ["O1"] });
  await runLoom(s, resumed.io);
  assert.equal(resumed.seen[0].materials[0].text, "中".repeat(48000));
  assert.deepEqual(readState(s).readingProgress, { ranges: [[0, 96000]], stopped: true });
  assert.equal(readState(s).status, "processed");
  assert.equal(nextWake(s.db), Infinity);
});

test("复查先核对授权再分页，暂停来源的百条积压不进入正常来源上下文", async (t) => {
  const s = seed(t);
  const at = t0 + minute;
  add(s, "later", t0, "另一来源的决定");
  await runLoom(
    s,
    model(t0, { memoryOps: [{ ...fact(1, "O1", "另一来源的决定"), verifyAt: iso(at + 1) }] }).io
  );
  s.source({ source_id: "paused", category: "mail", collection_state: "active", access_tier: "full" });
  const originalId = s.ingest({
    source_id: "paused",
    original_id: "p",
    external_object: "p",
    version_stamp: "p",
    locator: "p",
    origin_class: "direct",
    raw_text: "暂停原文",
    observed_at: t0,
    occurred_at: t0,
    ingest_status: "processed",
  });
  const addReview = (i: number) =>
    s.fact(
      {
        domain: "work",
        fact_kind: "event",
        basis_kind: "evidence",
        topic_key: "前序",
        narrative: "暂停事实" + i,
        valid_from: t0,
        review_json: JSON.stringify({ verifyAt: at }),
        citations_json: JSON.stringify([{ originalId }]),
      },
      t0
    );
  for (let i = 0; i < 100; i++) addReview(i);
  s.db.exec("UPDATE sources_cursor SET collection_state='paused' WHERE source_id='paused'");
  assert.equal(nextWake(s.db), at + 1);
  assert.equal(nextVisibleFactReview(s.db), at + 1);
  add(s, "new", at + 1, "独立消息");
  const active = model(at + 2, {}, { memoryOps: [] });
  assert.deepEqual((await runLoom(s, active.io)).issues, []);
  assert.equal(active.seen.length, 2);
  assert.deepEqual(
    active.seen[1].conversation.changes.map((c: { text: string }) => c.text),
    ["采购限额 1"]
  );
  assert.doesNotMatch(JSON.stringify(active.seen), /暂停原文|暂停事实/);
  assert.equal(nextWake(s.db), Infinity);
  assert.equal(nextVisibleFactReview(s.db), Infinity);
  s.db.exec("UPDATE sources_cursor SET collection_state='active' WHERE source_id='paused'");
  addReview(100);
  for (const count of [100, 1]) {
    const page = model(at + 3, { memoryOps: [] });
    await runLoom(s, page.io);
    assert.equal(page.seen[0].conversation.changes.length, count);
  }
  assert.equal(nextWake(s.db), Infinity);
});

test("模型复查期间来源暂停不结清旧时钟，恢复后可以继续", async (t) => {
  const s = seed(t);
  add(s, "fact");
  await runLoom(s, model(t0, { memoryOps: [{ ...fact(1, "O1", "fact"), verifyAt: iso(t0 + minute) }] }).io);
  const h = model(t0 + minute);
  h.io.infer = async () => {
    s.db.prepare("UPDATE sources_cursor SET collection_state='paused' WHERE source_id=?").run(source);
    return JSON.stringify({ memoryOps: [] });
  };
  assert.ok((await runLoom(s, h.io)).issues.length);
  assert.equal(nextWake(s.db), Infinity);
  s.db.prepare("UPDATE sources_cursor SET collection_state='active' WHERE source_id=?").run(source);
  assert.equal(nextWake(s.db), t0 + minute);
  const retry = model(t0 + minute + 1, { memoryOps: [] });
  await runLoom(s, retry.io);
  assert.equal(retry.seen.length, 1);
  assert.equal(nextWake(s.db), Infinity);
});

test("长文模型重复请求同一区间时终止本轮，重复失败后退避并能恢复", async (t) => {
  const s = seed(t);
  add(s, "large", t0, "头".repeat(48000) + "尾");
  const read = { readMore: [{ id: "O1", offset: 48000 }] };
  for (let i = 1; i <= 3; i++) {
    const loop = model(t0 + i * minute, read, read);
    const out = await runLoom(s, loop.io);
    assert.match(out.issues[0], /补查未前进/);
    assert.equal(loop.seen.length, 2);
    assert.equal(readState(s).status, "pending");
  }
  const wake = nextWake(s.db);
  assert.ok(wake > t0 + 5 * minute && Number.isFinite(wake));
  const recovered = model(wake, read, {});
  assert.deepEqual((await runLoom(s, recovered.io)).issues, []);
  assert.equal(readState(s).status, "processed");
  assert.equal(nextWake(s.db), Infinity);
});
