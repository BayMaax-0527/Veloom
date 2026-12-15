import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { prompt } from "../packages/context-loom/src/core/Evidence.js";
import {
  changeMemory,
  guardMemory,
  memoryRequest,
  recallMemory,
} from "../packages/context-loom/src/core/Memory.js";
import { entries } from "../packages/context-loom/src/core/MemoryStore.js";
import { task } from "./fixtures/CoreHarness.js";
import { memoryFlow, period } from "./fixtures/MemoryFlow.js";
import { capture, workspace } from "./fixtures/CoreSamples.js";

const correction = "项目负责人是王明，陈芸只负责记录。";
const preference = "周报先给结论，正文分点，语言简洁。";

async function baseline(t: TestContext) {
  const h = memoryFlow(t);
  h.set(workspace, h.material("公司正式任命王明担任项目负责人，即日生效。"));
  await h.read();
  const original = h.add("correction", correction);
  h.add("preference", preference);
  h.days(1);
  h.calls.length = 0;
  return { ...h, original };
}

type Flow = Awaited<ReturnType<typeof baseline>>;
function stage(h: Pick<Flow, "calls">, wanted: "S1" | "S2" | "S3") {
  return JSON.parse(h.calls.find((r) => r.stage === wanted && !JSON.parse(r.input).units)!.input);
}
function draft(h: Flow) {
  return memoryRequest(h.recall(), prompt("S4", "仅测样式", { kind: "draft" })).input;
}

/** Use actual receipt, extraction validation and inference. Let S1 mislabel an attribute or
 * choose an incomplete substring to ensure only the original can qualify a correction. */
async function update(h: Flow, sentence: string, fields: Record<string, string>) {
  h.calls.length = 0;
  h.set(workspace, h.material(sentence, "变更"));
  const result = await h.run({
    ...h.service,
    async infer(request, signal) {
      h.calls.push(request);
      const result = await h.service.infer(request, signal);
      if (request.stage !== "S1") return result;
      const reply = JSON.parse(result.text);
      Object.assign(reply.results[0].claims[0], fields);
      return { ...result, text: JSON.stringify(reply) };
    },
  });
  assert.equal(result.status, "completed", result.issues.join(" "));
  h.tick();
}

test("D40 an independent deadline change does not displace an owner correction, a style choice or an appointment", async (t) => {
  const h = await baseline(t);
  h.set(workspace, h.material("交付截止日期正式更正为周五。", "更新"));
  await h.read();
  const recalled = new Set(h.recall()?.hints.map((v) => v.kind));
  assert.deepEqual(recalled, new Set(["correction", "preference", "collaborator"]));
  assert.ok(h.view().find((v) => v.text === correction)?.active);
  assert.ok(JSON.stringify(stage(h, "S2")).includes(correction));
  assert.match(h.calls.find((r) => r.stage === "S3")!.input, /交付截止日期正式更正为周五/);
  assert.equal(stage(h, "S1").memory, undefined);
  assert.equal(stage(h, "S2").memory.length, 1);
  assert.match(draft(h), /先给结论、简明、分点/);
  assert.doesNotMatch(draft(h), /王明|陈芸|周报|历史/);
});

test("D40 changed delivery date does not change the reviewer date or the person announcing it", async (t) => {
  const h = await baseline(t);
  const delivery = "交付截止日期是周四。",
    review = "审核截止日期是周三。";
  h.add("correction", delivery);
  h.add("correction", review);
  h.days(1);
  await update(h, "项目负责人王明确认，交付截止日期正式调整至周五。", {
    kind: "change",
    attribute: "项目负责人",
    subject: "王明",
    value: "周五",
  });
  const s2 = stage(h, "S2");
  assert.deepEqual(new Set(s2.memory.map((m: { text: string }) => m.text)), new Set([review, correction]));
  assert.ok(s2.facts.some((v: { value: string }) => v.value === "周五"));
  assert.equal(h.view().find((v) => v.text === delivery)?.active, false);
  assert.ok(h.view().find((v) => v.text === delivery)?.canUndo);
  assert.ok(h.view().find((v) => v.text === review)?.active);
  assert.ok(h.view().find((v) => v.text === preference)?.active);
});

test("D40 an effective appointment supersedes only the old assignment. Undo preserves the new holder and later edit", async (t) => {
  const h = await baseline(t);
  const old = h.recall();
  const note = h.view().find((v) => v.text === correction)!;
  h.set(workspace, h.material("公司正式任命李华担任项目负责人，即日生效。", "接任"));
  await h.read();
  assert.equal(stage(h, "S2").memory[0].text, "陈芸只负责记录。");
  assert.doesNotMatch(JSON.stringify(stage(h, "S3").memory), /王明/);
  assert.ok(h.view().some((v) => v.text === correction && v.canUndo));
  assert.ok(h.view().some((v) => v.text === "李华 · 项目负责人"));
  assert.ok(h.view().some((v) => v.text === preference && v.active));
  assert.throws(() => guardMemory(h.journal, h.scene(), h.now(), old), /失效/);
  const d = h.doc(),
    title = "本人修改的标题",
    body = d.body + "\n\n保留后续独立手改。";
  h.docs.change("edit", { ...task(d.id, d.revision), title, body });
  const command = h.undo(note.id);
  changeMemory(h.journal, command);
  changeMemory(h.journal, h.original);
  assert.equal(h.doc().title, title);
  assert.equal(h.doc().body, body);
  assert.ok(!h.view().some((v) => v.kind === "correction"));
  assert.ok(h.view().some((v) => v.text === "李华 · 项目负责人"));
  assert.ok(h.view().some((v) => v.text === preference && v.active));
  h.calls.length = 0;
  await h.read();
  assert.equal(h.doc().title, title);
  assert.match(h.doc().body, /保留后续独立手改/);
  assert.ok(h.doc().evidence.some((v) => v.quote.includes("任命李华")));
  assert.ok(!h.recall()?.hints.some((v) => v.kind === "correction"));
  assert.deepEqual(h.doc().decisions, []);
  assert.deepEqual(h.doc().proposals, []);
});

test("D40 a successor with a named predecessor does not suppress a separate personal position", async (t) => {
  const h = await baseline(t);
  h.add("correction", "张总负责项目，我倾向于暂缓扩张。");
  h.days(1);
  await update(h, "董事会正式任命李总接替张总，担任项目负责人，即日生效。", {
    kind: "appointment",
    attribute: "项目负责人",
    value: "李总",
    subject: "李总",
    effective: "即日生效",
  });
  const memory = JSON.stringify(stage(h, "S2").memory);
  assert.doesNotMatch(memory, /王明|张总/);
  assert.match(memory, /我倾向于暂缓扩张/);
  assert.match(memory, /陈芸只负责记录/);
  assert.deepEqual(
    entries(h.db)
      .filter((v) => v.kind === "collaborator")
      .map((v) => v.text),
    ["李总 · 项目负责人"]
  );
  h.days(35);
  h.set(workspace, h.material("新一期材料已收到。", "新材料"));
  await h.read();
  assert.doesNotMatch(JSON.stringify(h.recall()), /王明|张总/);
  assert.match(JSON.stringify(h.recall()), /我倾向于暂缓扩张/);
});

test("D40 / D46 a coordinator replacement does not reassign a project owner or affect another project", async (t) => {
  const h = await baseline(t);
  h.add("correction", "项目协调人是周涛。");
  h.days(1);
  await update(h, "公司正式任命林华担任项目协调人，即日生效。", {
    kind: "appointment",
    attribute: "项目协调人",
    value: "林华",
    subject: "林华",
    effective: "即日生效",
  });
  assert.deepEqual(
    stage(h, "S2").memory.map((v: { text: string }) => v.text),
    [correction]
  );
  assert.deepEqual(
    new Set(
      h
        .view()
        .filter((v) => v.kind === "collaborator")
        .map((v) => v.text)
    ),
    new Set(["林华 · 项目协调人", "王明 · 项目负责人"])
  );
  h.days(1);
  h.set(
    workspace,
    h.material("项目负责人王明确认，陈芸上周已离职。", "人事"),
    h.material("公司正式任命黄平担任项目负责人，即日生效。", "另一个项目", period, "预算复核")
  );
  await h.read();
  assert.ok(h.view().some((v) => v.text === "王明 · 项目负责人" && v.active));
  assert.ok(h.view().some((v) => v.text === correction && v.active));
  assert.equal(recallMemory(h.journal, h.scene(period, "预算复核"), h.now()), undefined);
});

test("D40 / D46 rumors, negations, future appointments and simultaneous conflicts cannot settle the current holder", async (t) => {
  const h = await baseline(t);
  h.set(
    workspace,
    ...[
      "公司没有正式任命王芳担任项目负责人。",
      "公司拟任命林山担任项目负责人。",
      "传闻公司正式任命林山担任项目负责人。",
      "公司正式任命黄洪担任项目负责人，明年生效。",
      "公司正式任命陈丽担任项目负责人，尚待批准。",
      "公司正式任命李明担任项目负责人，即日生效。",
      "公司正式任命刘红担任项目负责人，即日生效。",
    ].map((s, i) => h.material(s, "人事" + i))
  );
  await h.read();
  assert.equal(stage(h, "S2").memory[0].text, correction);
  assert.ok(h.view().some((v) => v.text === preference && v.active));
  assert.deepEqual(
    entries(h.db)
      .filter((v) => v.kind === "collaborator")
      .map((v) => v.text),
    ["王明 · 项目负责人"]
  );
});

test("D45 a clipped quote, a formatting rumor and an unrelated failure cannot override an explicit preference", async (t) => {
  const h = await baseline(t);
  const exception = "正式批准本次例外，改用新的格式。";
  await update(h, "传闻" + exception, { kind: "decision", quote: exception, value: "新的格式" });
  assert.ok(h.view().some((v) => v.text === preference && v.active));
  h.add("failure", "上次交付日期通知晚了。");
  h.add("correction", "项目负责人正式改为周华。");
  assert.ok(h.view().some((v) => v.text === preference && v.active));
  h.days(1);
  h.set(workspace, h.material("未经证实，正式批准本次例外，改用新的格式。"));
  await h.read();
  assert.match(draft(h), /先给结论、简明、分点/);
  h.days(1);
  h.set(workspace, h.material(exception));
  await h.read();
  assert.equal(h.view().find((v) => v.text === preference)?.active, false);
  assert.doesNotMatch(draft(h), /先给结论|分点|简明/);
  assert.ok(h.view().some((v) => v.text === "项目负责人正式改为周华。" && v.active));
  h.days(1);
  h.set(workspace, h.material("新材料已收到。"));
  await h.read();
  assert.match(draft(h), /先给结论、简明、分点/);
});

test("D45 a mandatory first paragraph changes only the matching dimension, not tone or list structure", async (t) => {
  const h = await baseline(t);
  h.set(workspace, h.material("正式批准本次周报先写风险。"));
  await h.read();
  assert.doesNotMatch(draft(h), /先给结论/);
  assert.match(draft(h), /简明、分点/);
  assert.equal(h.view().find((v) => v.text === correction)?.active, true);
});

test("D40 / D45 a quote in quick capture is context, not a confirmed replacement for personal instructions", async (t) => {
  const h = memoryFlow(t, [capture]);
  h.set(capture, h.material("本期月报已收集。"));
  await h.read();
  h.add("correction", correction);
  h.add("preference", preference);
  h.days(1);
  h.set(
    capture,
    h.material("正式批准本次例外，改用新的格式。", "例子"),
    h.material("公司正式任命李华担任项目负责人，即日生效。", "摘录")
  );
  await h.read();
  assert.deepEqual(new Set(h.recall()?.hints.map((v) => v.text)), new Set([correction, preference]));
  assert.ok(!entries(h.db).some((v) => v.kind === "collaborator"));
});

test("D40 a new confirmed role correction replaces the same field, without changing other rules in the note", async (t) => {
  const h = await baseline(t);
  h.add("correction", "这个项目去年就交给张总了，我现在只负责重大事项的决策，日常工作不用再提醒我。");
  h.days(1);
  h.set(workspace, h.material("项目负责人由张总更正为李华。"));
  await h.read();
  const active = JSON.stringify(stage(h, "S2").memory);
  assert.doesNotMatch(active, /张总|王明/);
  assert.match(active, /我现在只负责重大事项的决策，日常工作不用再提醒我。/);
  assert.ok(!h.view().some((v) => v.kind === "collaborator" && v.active));
  assert.ok(h.view().some((v) => v.text.includes("张总") && v.canUndo));
});

test("D40 a later explicit assertion supersedes only its matching clause, and undo restores the earlier one", async (t) => {
  const h = await baseline(t);
  const keep = "审核截止日期是周三。";
  h.add("correction", keep);
  h.add("correction", "项目负责人是李华。");
  const next = h.view().find((v) => v.text === "项目负责人是李华。")!;
  const current = new Set(
    h
      .recall()
      ?.hints.filter((v) => v.kind === "correction")
      .map((v) => v.text)
  );
  assert.deepEqual(current, new Set([keep, "陈芸只负责记录。", "项目负责人是李华。"]));
  h.undo(next.id);
  assert.deepEqual(
    new Set(
      h
        .recall()
        ?.hints.filter((v) => v.kind === "correction")
        .map((v) => v.text)
    ),
    new Set([keep, correction])
  );
});

test("D46 reject an outgoing holder selected by S1 and honor the actual successor only on the effective day", async (t) => {
  const h = await baseline(t);
  await update(h, "公司正式任命李红接替张总，担任项目负责人。", {
    kind: "appointment",
    attribute: "项目负责人",
    value: "张总",
    subject: "张总",
  });
  assert.ok(h.view().some((v) => v.text === "王明 · 项目负责人" && v.active));
  assert.equal(stage(h, "S2").memory[0].text, correction);
  h.days(1);
  h.set(workspace, h.material("公司正式任命李红担任项目负责人，明日生效。", "新任"));
  await h.read();
  assert.ok(h.recall()?.hints.some((v) => v.text === correction));
  assert.ok(h.view().some((v) => v.text === "王明 · 项目负责人" && v.active));
  h.days(1);
  assert.ok(!h.recall()?.hints.some((v) => v.text.includes("王明")));
  assert.ok(h.recall()?.hints.some((v) => v.text.includes("陈芸")));
  assert.ok(h.recall()?.hints.some((v) => v.text === preference));
  await h.read();
  assert.ok(h.view().some((v) => v.text === "李红 · 项目负责人" && v.active));
});

test("D46 a clipped departure and a captured quotation never retire an existing appointment", async (t) => {
  const h = await baseline(t);
  await update(h, "据说王明已卸任项目负责人。", {
    kind: "fact",
    quote: "王明已卸任项目负责人。",
    value: "王明",
  });
  assert.ok(h.view().some((v) => v.text === "王明 · 项目负责人" && v.active));
  assert.ok(!entries(h.db).some((v) => v.retiredAt));
  const f = memoryFlow(t, [workspace, capture]);
  const item = f.material("公司正式任命王明担任项目负责人，即日生效。");
  f.set(workspace, item);
  await f.read();
  f.days(1);
  f.set(capture, f.material("王明已卸任项目负责人。", "摘录"));
  await f.read();
  assert.ok(f.view().some((v) => v.text === "王明 · 项目负责人" && v.active));
  assert.ok(!entries(f.db).some((v) => v.retiredAt));
});

test("D40 / D45 draft titles qualify a definitive sentence even when S1 labels it approved", async (t) => {
  const h = await baseline(t);
  h.set(
    workspace,
    h.material("正式批准本次例外，改用新的格式。", "周报制度（未审批）.docx"),
    h.material("公司正式任命陈芳担任项目负责人，即日生效。", "人事委任草稿.md")
  );
  await h.read();
  assert.ok(h.view().some((v) => v.text === preference && v.active));
  assert.ok(h.view().some((v) => v.text === correction && v.active));
  assert.ok(h.view().some((v) => v.text === "王明 · 项目负责人" && v.active));
  assert.equal(stage(h, "S2").memory[0].text, correction);
  assert.match(draft(h), /先给结论、简明、分点/);
});

test("Undo of a dated handover preserves a later effective appointment", async (t) => {
  const h = memoryFlow(t);
  const original = h.material("公司正式任命张总担任项目负责人，即日生效。");
  h.set(workspace, original);
  await h.read();
  h.days(1);
  const text = "去年交给张总，我只负责重大决策，日常不提醒。";
  h.add("correction", text);
  assert.ok(h.docs.library().some((p) => p.body.includes(text)));
  h.days(1);
  h.calls.length = 0;
  h.set(workspace, original, h.material("公司正式任命李华担任项目负责人，即日生效。", "新任命"));
  await h.read();
  const s2 = stage(h, "S2");
  assert.doesNotMatch(JSON.stringify([s2.memory, s2.notes]), /交给张总/);
  assert.match(JSON.stringify(s2.memory), /只负责重大决策/);
  assert.equal(h.recall()?.routine?.reminders, false);
  h.undo(h.view().find((v) => v.text === text)!.id);
  await h.read();
  assert.ok(!h.docs.library().some((p) => p.body.includes(text)));
  assert.ok(h.docs.library().some((p) => p.body.includes("李华")));
  assert.equal(h.recall()?.routine, undefined);
});
