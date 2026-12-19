import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { LoomLiteDb } from "@veloom/context-loom/lite/LoomLiteDb";
import { evaluate, runLoom, makeContext } from "@veloom/context-loom/lite/LoomUnderstand";
import { original, type LiteIO } from "@veloom/context-loom/lite/LoomWork";
import { askDraft } from "@veloom/context-loom/lite/LoomDraftReading";
import { nextWake } from "@veloom/context-loom/lite/LoomSchedule";

const now = Date.parse("2026-12-19T00:00:00Z");
const minute = 60000;
function fixture(t: TestContext, ...responses: unknown[]) {
  const store = new LoomLiteDb(":memory:");
  t.after(() => store.close());
  const add = (id: string, text: string, source = "mail", category: "workspace" | "mail" = "mail") => {
    store.source({ source_id: source, category, access_tier: "full", collection_state: "active" });
    store.ingest({
      source_id: source,
      original_id: id,
      external_object: id,
      version_stamp: id,
      raw_text: text,
      title: id,
      locator: id,
      origin_class: "direct",
      observed_at: now - 10 * minute,
      occurred_at: now - 10 * minute,
    });
    return original(store.db, id, "work")!;
  };
  const state = (id: string) => {
    const o = original(store.db, id, "work")!;
    return { status: o.ingest_status, ...JSON.parse(o.metadata_json) };
  };
  type Page = { offset: number; text: string; id: string; resume: { offset: number } };
  const seen: Array<{
    materials: Page[];
    reads: Page[];
    extra: Page[] & { independentAssessment: string };
    relatedReads: Page[];
    files: Record<string, unknown>;
  }> = [];
  const io: LiteIO = {
    now,
    owner: "本人",
    role: "测试",
    infer: async (req) => {
      seen.push(JSON.parse(req.input).context);
      const data = responses.shift();
      if (data instanceof Error) throw data;
      assert.notEqual(data, undefined, "超出预期的调用");
      return JSON.stringify(data);
    },
  };
  return { store, io, add, state, seen };
}
const read = (offset: number, id = "O1") => ({ readMore: [{ id, offset }] });
const citations = [{ originalId: "O1", quote: "需马上确认" }];
const claim = {
  challenge: "是否已确认",
  memoryOps: [{ factKind: "event", topicKey: "审批", narrative: "已确认", citations }],
};

test("独立审视和综合结论缺失不能接受初判，明确预警单独发布", async (t) => {
  for (const responses of [
    [{}],
    [{ assessment: "  " }],
    [{ assessment: "有反证" }, {}],
    [{ assessment: "有反证" }, { challenge: "继续" }],
  ]) {
    const { store, io, add, state } = fixture(t, claim, ...responses);
    add("a", "需马上确认");
    const result = await runLoom(store, io);
    assert.match(result.issues.join(), /独立复核未完成/);
    assert.equal(store.db.prepare("SELECT count(*) n FROM narrative_facts").get()?.n, 0);
    assert.equal(state("a").status, "pending");
  }
  const { store, io, add, state } = fixture(t, { ...claim, alert: "及时介入", citations }, {});
  add("a", "需马上确认");
  assert.match((await runLoom(store, io)).issues.join(), /独立复核未完成/);
  assert.equal(store.db.prepare("SELECT count(*) n FROM narrative_facts").get()?.n, 0);
  assert.equal(store.db.prepare("SELECT count(*) n FROM work_cards").get()?.n, 1);
  assert.equal(state("a").status, "pending");
  assert.ok(nextWake(store.db) > now);
});

test("复核与最终判断可继续按疑点补读。多轮引文与区间保留，初判不进入独立复核", async (t) => {
  const { store, io, add, seen } = fixture(
    t,
    { ...claim, alert: "初判", citations },
    read(96000),
    { assessment: "尾部有异议" },
    read(48000),
    { memoryOps: [] }
  );
  add("a", "需马上确认" + "首".repeat(47995) + "中".repeat(48000) + "尾");
  assert.deepEqual((await runLoom(store, io)).issues, []);
  assert.equal(seen.length, 5);
  assert.doesNotMatch(JSON.stringify(seen[1]), /初判|已确认的结论/);
  assert.equal(seen[2].reads[0].text, "尾");
  assert.deepEqual(
    seen[4].relatedReads.map((r: { offset: number }) => r.offset),
    [48000, 96000]
  );
  assert.equal(seen[4].extra.independentAssessment, "尾部有异议");
});

test("按新增范围跟踪重叠区间，预算不足保存位置，保留同域其他批次的处理机会", async (t) => {
  const { store, io, add, state, seen } = fixture(t, read(47999), read(95999), read(143999), {
    memoryOps: [],
  });
  add("a", "长".repeat(200000));
  add("b", "另一份独立材料");
  io.remainingCalls = () => 4 - seen.length;
  const result = await runLoom(store, io);
  assert.match(result.issues.join(), /预算不足/);
  assert.equal(seen.length, 4);
  assert.equal(seen[1].extra[0].offset, 48000);
  assert.equal(seen[2].extra[0].offset, 96000);
  assert.equal(seen[3].materials[0].text, "另一份独立材料");
  assert.equal(state("b").status, "processed");
  assert.equal(state("a").status, "pending");
  assert.equal(state("a").readingProgress, undefined);
  assert.deepEqual(state("a").readingResume, { offset: 143999, seen: [[48000, 144000]] });
  const resumed = fixture(t, { stopReading: ["O1"] });
  await runLoom(store, { ...resumed.io, now: nextWake(store.db) });
  assert.equal(resumed.seen[0].materials[0].resume.offset, 143999);
  assert.equal(state("a").readingResume, undefined);
  assert.equal(state("a").status, "processed");
});

test("没有业务层数限制，补读次数由原件和会话预算决定", async (t) => {
  const reads = Array.from({ length: 11 }, (_, i) => read((i + 1) * 48000));
  const { store, io, add, state, seen } = fixture(t, ...reads, { memoryOps: [] });
  add("a", "x".repeat(48000 * 12));
  io.remainingCalls = () => 40 - seen.length;
  assert.deepEqual((await runLoom(store, io)).issues, []);
  assert.equal(seen.length, 12);
  assert.equal(state("a").status, "processed");
});

test("无进展和读取服务故障只延后受影响原件，事件焦点不能跳过退避", async (t) => {
  for (const responses of [[read(48000), read(48000)], [new Error("服务不可用")]]) {
    const { store, io, add, seen, state } = fixture(t, ...responses, { memoryOps: [] });
    add("a", "长".repeat(50000));
    add("b", "正常材料");
    io.batched = true;
    io.focus = ["mail"];
    const result = await runLoom(store, io);
    assert.equal(result.issues.length, 1);
    assert.equal(state("a").status, "pending");
    assert.ok(state("a").deferredUntil > now);
    assert.equal(state("b").status, "processed");
    const count = seen.length;
    await runLoom(store, { ...io, now: now + 1 });
    assert.equal(seen.length, count);
  }
});

test("压缩上下文后不得猜测隐藏编号，新增目录原件按可见前缀连续编号", async (t) => {
  for (const hidden of [true, false]) {
    const { store, io, add, seen } = fixture(
      t,
      new Error("context_length_exceeded"),
      read(0, hidden ? "O8" : "D1"),
      { memoryOps: [] }
    );
    const current = add("a", "触发原件");
    const extra = Array.from({ length: 7 }, (_, i) => add("helper" + i, "关联内容" + i));
    add("d", "本轮补读原件");
    const ctx = makeContext(store, io, "work", [current]);
    ctx.os = [current, ...extra];
    const pending = evaluate(store, io, ctx);
    if (hidden) {
      await assert.rejects(pending, /编号/);
      assert.equal(seen.length, 2);
    } else {
      await pending;
      assert.equal(seen[2].materials[7].text, "本轮补读原件");
      assert.equal(seen[2].extra[0].id, "O8");
      assert.ok(ctx.shownText?.[7].includes("本轮补读原件"));
      assert.doesNotMatch(JSON.stringify(seen[2]), /关联内容6/);
    }
  }
});

test("原件授权在补读前变化时停止，不请求已撤权材料", async (t) => {
  const { store, io, add } = fixture(t);
  add("a", "首".repeat(50000));
  let lookups = 0;
  io.lookup = async () => {
    lookups++;
    return [];
  };
  io.infer = async () => {
    store.db.exec("UPDATE sources_cursor SET collection_state='paused' WHERE source_id='mail'");
    return JSON.stringify(read(48000));
  };
  const result = await runLoom(store, io);
  assert.equal(lookups, 0);
  assert.match(result.issues.join(), /权限/);
});

test("起草按需取得尾部与跨表行，未授权文件和重复区间不再触发读取", async (t) => {
  for (const sheet of [false, true]) {
    const { io, add, seen } = fixture(t, read(49000), { card: {} });
    const o = add("doc", "预览", "workspace", "workspace");
    const calls: number[] = [];
    io.readFile = async (id, offset) => {
      assert.equal(id, "doc");
      calls.push(offset!);
      return {
        offset,
        length: 49001,
        ...(sheet ? { sheets: [{ rows: [{ rowRef: "最后一行" }] }] } : { text: "末" }),
      };
    };
    const files = { O1: { offset: 0, length: 49001, next: 24000 } };
    await askDraft(io, "准备", { files }, [o]);
    assert.deepEqual(calls, [49000]);
    assert.match(JSON.stringify(seen[1].files.O1), sheet ? /最后一行/ : /末/);
    for (const id of ["O1", "O2"]) {
      const invalid = fixture(t, read(0, id));
      await assert.rejects(askDraft({ ...invalid.io, readFile: io.readFile }, "准备", { files }, [o]));
    }
    assert.deepEqual(calls, [49000]);
  }
});

test("目录补查返回缺口不提升为可见原件，不将原文或其队列状态交给模型", async (t) => {
  const { store, io, add, state, seen } = fixture(t, read(0, "D1"), { memoryOps: [] });
  add("a", "原始事件");
  add("b", "未成功补读的正文", "other");
  io.focus = ["mail"];
  io.batched = true;
  io.lookup = async () => [{ originalId: "b", gap: "未能核实" }];
  assert.deepEqual((await runLoom(store, io)).issues, []);
  assert.equal(seen[1].extra[0].id, "D1");
  assert.equal(seen[1].materials.length, 1);
  assert.doesNotMatch(JSON.stringify(seen[1]), /未成功补读的正文/);
  assert.equal(state("b").status, "pending");
});

test("同一批次中个别材料请求补读耗尽余量，其他材料可单独完成", async (t) => {
  const { store, io, add, state, seen } = fixture(t, read(24000), { memoryOps: [] });
  add("long", "材料".repeat(20000));
  add("small", "需独立处理");
  io.remainingCalls = () => 2 - seen.length;
  const result = await runLoom(store, io);
  assert.equal(result.issues.length, 1);
  assert.equal(seen[0].materials.length, 2);
  assert.equal(seen[1].materials[0].text, "需独立处理");
  assert.equal(state("long").status, "pending");
  assert.equal(state("small").status, "processed");
});

test("同批短消息让出未用的正文预算，较长邮件在初判和独立复核都能看到末段", async (t) => {
  const { store, io, add, seen, state } = fixture(
    t,
    { challenge: "核对尾部结论" },
    { assessment: "已核实" },
    { memoryOps: [] }
  );
  add("report", "甲".repeat(20000) + "独立结论");
  for (let i = 0; i < 24; i++) add("note" + i, "短消息" + i);
  const result = await runLoom(store, io);
  assert.deepEqual(result.issues, []);
  assert.equal(seen.length, 3);
  for (const round of seen) {
    assert.equal(round.materials.length, 25);
    assert.ok(round.materials.some((item) => item.text.endsWith("独立结论")));
    assert.ok(round.materials.reduce((total, item) => total + item.text.length, 0) <= 48000);
  }
  assert.equal(state("report").status, "processed");
});
