import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { LoomLiteDb } from "@veloom/context-loom/lite/LoomLiteDb";
import { runLoom, makeContext, type LiteIO } from "@veloom/context-loom/lite/LoomUnderstand";
import { commitDecisions, decisions } from "@veloom/context-loom/lite/LoomDecisions";
import { original } from "@veloom/context-loom/lite/LoomWork";
import { nextWake, publishDigest } from "@veloom/context-loom/lite/LoomSchedule";
import { viewLoom } from "@veloom/context-loom/lite/LoomView";
const t0 = Date.parse("2026-12-08T08:00:00+08:00"),
  minute = 60000,
  day = minute * 1440;
function seed(t: TestContext) {
  const s = new LoomLiteDb(":memory:");
  t.after(() => s.close());
  s.source({ source_id: "mail", category: "mail", collection_state: "active", access_tier: "full" });
  return s;
}
function add(s: LoomLiteDb, id: string, when: number, raw_text: string) {
  return s.ingest({
    source_id: "mail",
    original_id: id,
    external_object: id,
    version_stamp: id,
    locator: id,
    origin_class: "direct",
    raw_text,
    observed_at: when,
    occurred_at: when,
  });
}
function model(now: number, ...responses: unknown[]) {
  const io: LiteIO = {
    now,
    role: "采购",
    owner: "用户",
    infer: async () => {
      const result = responses.shift();
      if (result instanceof Error) throw result;
      assert.notEqual(result, undefined);
      return JSON.stringify(result);
    },
  };
  return io;
}
const fact = (amount: number, quote?: string) => ({
  factKind: "constraint",
  topicKey: "预算",
  narrative: "采购限额 " + amount,
  supersessionKey: "cap",
  citations: [{ originalId: "O1", quote }],
});
const work = {
  itemKind: "owner_todo",
  progressState: "open",
  title: "采购复核",
  citations: [{ originalId: "O1" }],
};
const iso = (n: number) => new Date(n).toISOString();

for (const offset of [0, 1])
  for (const rephrase of [false, true])
    test("撤回覆盖版本后由幸存依据重建，重放不重复写版本 " + offset + " " + rephrase, (t) => {
      const s = seed(t);
      const write = (id: string, amount: number, now: number, extra = "") => {
        const ctx = makeContext(s, model(now), "work", []);
        ctx.os = [original(s.db, id, "work")!];
        commitDecisions(
          s,
          ctx,
          decisions.parse({ memoryOps: [{ ...fact(amount), narrative: fact(amount).narrative + extra }] })
        );
      };
      const active = (now: number) =>
        s.db
          .prepare(
            "select narrative from narrative_facts where recorded_until is null and valid_from<=? and (invalid_at is null or invalid_at>?)"
          )
          .all(now, now)
          .map((x) => x.narrative);
      add(s, "first", t0, "采购限额 120");
      write("first", 120, t0);
      add(s, "second", t0 + offset, "采购限额 150");
      write("second", 150, t0 + 1);
      assert.deepEqual(active(t0 + 1), ["采购限额 150"]);
      s.retire("second", t0 + 2, "withdrawn");
      assert.deepEqual(active(t0 + 2), []);
      write("second", 150, t0 + 2);
      assert.deepEqual(active(t0 + 2), []);
      write("first", 120, t0 + 3, rephrase ? "万" : "");
      const count = () => Number(s.db.prepare("select count(*) n from narrative_facts").get()?.n);
      const after = count();
      write("first", 120, t0 + 4, rephrase ? "万" : "");
      assert.equal(count(), after);
      assert.deepEqual(active(t0 + 4), [rephrase ? "采购限额 120万" : "采购限额 120"]);
      assert.equal(
        s.db
          .prepare("select narrative from narrative_facts where recorded_until=? and created_at=?")
          .get(t0 + 1, t0)?.narrative,
        "采购限额 120"
      );
    });

test("明确到期后重放相同文字不延长有效期", (t) => {
  const s = seed(t);
  add(s, "policy", t0, "采购限额 120");
  const ctx = makeContext(s, model(t0), "work", [original(s.db, "policy", "work")!]);
  commitDecisions(s, ctx, decisions.parse({ memoryOps: [{ ...fact(120), invalidAt: iso(t0 + 1) }] }));
  commitDecisions(s, { ...ctx, pending: [], now: t0 + 2 }, decisions.parse({ memoryOps: [fact(120)] }));
  assert.equal(s.db.prepare("SELECT invalid_at FROM narrative_facts").get()?.invalid_at, t0 + 1);
  assert.equal(s.db.prepare("SELECT count(*) n FROM narrative_facts").get()?.n, 1);
});

test("失效工作空复核保留既有期限，不恢复旧通知，明确结束才停止", async (t) => {
  const s = seed(t);
  add(s, "current", t0, "报价确认");
  await runLoom(
    s,
    model(t0, {
      workOps: [{ ...work, dueAt: iso(t0 + day) }],
      workDecisions: [
        { workIndex: 0, prepare: { when: "never" }, notify: { when: "later", at: iso(t0 + day) } },
      ],
    })
  );
  s.retire("current", t0 + minute, "withdrawn");
  const noChange = { workOps: [], memoryOps: [] };
  assert.deepEqual((await runLoom(s, model(t0 + minute, noChange, noChange))).issues, []);
  assert.equal(nextWake(s.db), t0 + day);
  assert.equal(publishDigest(s, t0 + day, t0 + day, "08:00"), 0);
  const row = s.db.prepare("SELECT next_steps_json FROM work_items").get()!;
  const plan = JSON.parse(String(row.next_steps_json));
  assert.equal(plan.invalidated, 1);
  assert.equal(plan.notifyAt, undefined);
  add(s, "done", t0 + day, "采购已取消");
  await runLoom(
    s,
    model(t0 + day, { workOps: [{ ...work, existingWorkId: "W1", progressState: "cancelled" }] })
  );
  assert.equal(viewLoom(s.db, true).work[0].progress, "cancelled");
  assert.equal(nextWake(s.db), Infinity);
});

test("上下文压缩后只结清传入模型的工作、现行事实及跨批材料", async (t) => {
  const s = seed(t);
  add(s, "policy", t0, "采购限额");
  const at = t0 + minute;
  const input = {
    workOps: Array.from({ length: 24 }, (_, i) => ({ ...work, title: "核对" + i, checkAt: iso(at) })),
    memoryOps: Array.from({ length: 19 }, (_, i) => ({
      ...fact(i),
      supersessionKey: "cap" + i,
      verifyAt: iso(at),
    })),
  };
  await runLoom(s, model(t0, input));
  for (let i = 0; i < 10; i++) add(s, "other" + i, t0 + i, "补充" + i);
  s.db.exec(
    "UPDATE originals SET ingest_status='processed',metadata_json=json_set(metadata_json,'$.reviewPending',1)"
  );
  const io = model(at, new Error("context_length_exceeded"), { workOps: [] });
  io.review = true;
  const result = await runLoom(s, io);
  assert.deepEqual(result.issues, []);
  const count = (sql: string) => s.db.prepare("SELECT count(*) n FROM " + sql).get()?.n;
  assert.equal(count("work_items WHERE next_check_at IS NOT NULL"), 4);
  assert.equal(count("narrative_facts WHERE review_at IS NOT NULL"), 3);
  assert.equal(count("originals WHERE json_extract(metadata_json,'$.reviewPending') IS NOT NULL"), 5);
  assert.equal(nextWake(s.db), at);
  assert.deepEqual((await runLoom(s, { ...model(at + 1, { workOps: [] }), review: true })).issues, []);
  assert.equal(count("work_items WHERE next_check_at IS NOT NULL"), 0);
  assert.equal(count("narrative_facts WHERE review_at IS NOT NULL"), 0);
  assert.equal(count("originals WHERE json_extract(metadata_json,'$.reviewPending') IS NOT NULL"), 0);
});

for (const mode of ["unseen", "single", "repair", "independent"]) {
  test("引文核对只采用已展示片段，修复成功及独立告警保留 " + mode, async (t) => {
    const s = seed(t);
    add(s, "first", t0, "采购限额 120");
    await runLoom(s, model(t0, { memoryOps: [fact(120)] }));
    const old = String(s.db.prepare("SELECT fact_id FROM narrative_facts").get()?.fact_id);
    const corrected = s.correct(old, "采购限额 125", t0, t0 + 1);
    await runLoom(s, model(t0 + 2));
    const real = "正式批准采购限额 150";
    const alert = "请先确认采购单";
    add(s, "new", t0 + 3, alert + "。" + (mode === "unseen" ? "文".repeat(50000) : "") + real);
    const change = (quote: string) => ({
      ...fact(150, quote),
      previousFactId: "F1",
      changeNotice: "上限已有变化",
    });
    const bad = change(mode === "single" ? "额" : mode === "unseen" ? real : "错误引文");
    if (mode === "repair") bad.citations[0].originalId = "O99";
    const notice = mode === "independent" ? alert : "上限已有变化";
    const input = {
      alert: notice,
      citations: [
        { originalId: bad.citations[0].originalId, quote: mode === "independent" ? alert : undefined },
      ],
      memoryOps: [bad],
    };
    const retry = { memoryOps: mode === "repair" ? [change(real)] : [] };
    const result = await runLoom(s, model(t0 + 3, input, retry));
    assert.equal(result.published, Number(mode === "repair" || mode === "independent"));
    assert.equal(
      result.issues.some((i) => i.includes("引文")),
      mode !== "repair"
    );
    assert.equal(
      s.db.prepare("SELECT recorded_until FROM narrative_facts WHERE fact_id=?").get(corrected)
        ?.recorded_until,
      mode === "repair" ? t0 + 3 : null
    );
    if (result.published) assert.equal(viewLoom(s.db, true).turns[0].text, notice);
  });
}
