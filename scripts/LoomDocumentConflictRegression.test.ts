import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { CoreRevision } from "../packages/shared/src/LoomCoreTypes.js";
import { editSchema } from "../packages/context-loom/src/core/Contracts.js";
import { makeSnapshot, parseSnapshot } from "../packages/context-loom/src/core/Snapshot.js";
import { DocumentMergeReview } from "../packages/ui/src/components/CoreDocumentConflict.js";
import {
  HeldDocumentInput,
  isolatedAdditions,
  noteReadText,
  unavailableDocument,
} from "../packages/ui/src/components/CoreDocumentAccess.js";
import {
  afterDocumentSave,
  invalidMerge,
  planDocumentMerge,
  reviewedHead,
  type DocumentText,
} from "../packages/ui/src/components/CoreDocumentMerge.js";
import { setUp, task } from "./fixtures/CoreHarness.js";
import { mailbox, workspace } from "./fixtures/CoreSamples.js";

const text = (rows: string[], title = "四季度盘点") => ({ title, body: rows.join("\n\n") });
const original = text(["人数待定", "附件待定", "会议待定"]);
const mine = text(["上报 12 人", "附件待定", "会议已安排"]);
const other = text(["上报 15 人", "附件已上传", "会议待定"]);
async function scene(t: TestContext) {
  const h = setUp(t);
  h.seed();
  await h.run();
  const [doc] = h.docs.list();
  const save = (revision: number, next: DocumentText) =>
    h.docs.change("edit", { ...task(doc.id, revision), title: next.title, body: next.body });
  const base = save(doc.revision, original);
  const head = save(base.revision, other);
  return { ...h, base, head, save };
}
function review(base: DocumentText, local: DocumentText, latest: CoreRevision) {
  return renderToStaticMarkup(
    createElement(DocumentMergeReview, {
      base,
      mine: local,
      latest,
      disabled: false,
      onSave: () => assert.fail(),
    })
  );
}

for (const choice of ["mine", "latest"] as const) {
  test(
    "T5 selecting " + choice + " changes only the disputed paragraph and keeps both independent edits",
    async (t) => {
      const { docs, db, base, head, save } = await scene(t);
      assert.throws(() => save(base.revision, mine), /同一段/);
      const prior = docs.history(base.id);
      const latest = reviewedHead(prior, base, base.revision);
      assert.deepEqual(latest, head);
      const plan = planDocumentMerge(base, mine, latest)!;
      assert.deepEqual(
        plan.conflicts.map((c) => c.label),
        ["第 1 段"]
      );
      assert.equal(plan.resolve({}), undefined);
      const html = review(base, mine, head);
      assert.match(html, /原文 · 人数待定/);
      assert.match(html, /选用库中内容/);
      assert.match(html, /选用我的输入/);
      assert.match(html, /disabled="">保存合并结果/);
      assert.doesNotMatch(html, /保留当前输入|载入库中版本/);
      const merged = plan.resolve({ 0: choice })!;
      assert.deepEqual(
        merged,
        text([choice === "mine" ? "上报 12 人" : "上报 15 人", "附件已上传", "会议已安排"])
      );
      const input = { ...task(base.id, head.revision), resolutionBase: base.revision, ...merged };
      const result = docs.change("edit", input);
      assert.equal(result.body, merged.body);
      assert.equal(result.author, "human");
      assert.equal(result.revision, head.revision + 1);
      assert.deepEqual(docs.change("edit", input), result);
      assert.deepEqual(docs.history(base.id), [...prior, result]);
      const [current] = docs.list();
      assert.equal(current.recheck?.revision, result.revision);
      assert.equal(current.status, "pending");
      assert.deepEqual(current.decisions, []);
      assert.ok(!current.proposals.some((p) => p.state === "preview"));
      assert.equal(parseSnapshot(makeSnapshot(db)).data.entries[0].history.at(-1)!.body, merged.body);
    }
  );
}

test("T5 title, separate paragraphs, equal edits, deletion and insertions resolve independently", () => {
  const base = text(["甲", "乙", "丙", "丁"]);
  const a = text(["我的甲", "乙", "我的丙", "丁", "补充"], "我的标题");
  const b = text(["库中甲", "乙", "库中丙", "丁"], "库中标题");
  const plan = planDocumentMerge(base, a, b)!;
  assert.deepEqual(
    plan.conflicts.map((c) => c.label),
    ["标题", "第 1 段", "第 3 段"]
  );
  assert.equal(plan.resolve({ 0: "mine", 1: "latest" }), undefined);
  assert.deepEqual(
    plan.resolve({ 0: "mine", 1: "latest", 2: "mine" }),
    text(["库中甲", "乙", "我的丙", "丁", "补充"], "我的标题")
  );
  assert.deepEqual(planDocumentMerge(base, a, { ...base, body: a.body })!.resolve({}), a);
  assert.deepEqual(
    planDocumentMerge(base, { ...base, title: "本人改名" }, { ...b, title: base.title })!.resolve({}),
    { ...b, title: "本人改名" }
  );
  const deletion = planDocumentMerge(base, text(["甲", "丙", "丁"]), text(["甲", "乙改", "丙", "丁改"]))!;
  assert.equal(deletion.conflicts[0].mine, undefined);
  assert.deepEqual(deletion.resolve({ 0: "mine" }), text(["甲", "丙", "丁改"]));
  assert.deepEqual(deletion.resolve({ 0: "latest" }), text(["甲", "乙改", "丙", "丁改"]));
  const lines = text(["甲", "乙\n保留\n空格 ", "丙", "丁", ""]);
  assert.deepEqual(planDocumentMerge(base, lines, text(["新增", "甲", "乙", "丙", "丁"]))!.resolve({}), {
    ...lines,
    body: "新增\n\n" + lines.body,
  });
});

test("T5 ambiguous alignments expose comparisons only, never a whole-document overwrite action", async (t) => {
  const { head } = await scene(t);
  const check = (base: string[], local: string[], remote: string[]) => {
    assert.equal(planDocumentMerge(text(base), text(local), text(remote)), undefined);
    const html = review(text(base), text(local), { ...head, ...text(remote) });
    assert.match(html, /已暂停保存/);
    assert.match(html, /编辑前的内容/);
    assert.doesNotMatch(html, /<button/);
  };
  check(["甲", "乙"], ["乙", "甲"], ["甲改", "乙"]);
  check(["甲", "甲"], ["甲", "乙"], ["丙", "甲"]);
  check(["甲", "乙"], ["甲", "改", "增"], ["甲", "乙改"]);
  check(["甲", "乙"], ["甲", "插入", "乙"], ["甲", "另插", "乙"]);
  const explicit = text(["甲", "另插", "插入", "乙"]);
  assert.deepEqual(
    planDocumentMerge(text(["甲", "乙"]), explicit, text(["甲", "另插", "乙"]))!.resolve({}),
    explicit
  );
});

test("T5 typing during a stale save rebases only the new keystrokes, including a deliberate revert", async (t) => {
  const h = setUp(t);
  h.seed();
  await h.run();
  const [doc] = h.docs.list();
  const save = (revision: number, next: DocumentText) =>
    h.docs.change("edit", { ...task(doc.id, revision), ...next });
  const base = save(doc.revision, original);
  save(base.revision, text(["人数待定", "附件已上传", "会议待定"]));
  const saved = save(base.revision, mine);
  const typed = text(["上报 12 人", "附件待定", "会议改到周五"]);
  const next = afterDocumentSave(mine, typed, saved)!;
  assert.deepEqual(next, text(["上报 12 人", "附件已上传", "会议改到周五"]));
  assert.equal(save(saved.revision, next).body, next.body);
  assert.deepEqual(afterDocumentSave(mine, original, saved), text(["人数待定", "附件已上传", "会议待定"]));
  assert.equal(afterDocumentSave(mine, text(["上报 12 人", "附件已撤回", "会议已安排"]), saved), undefined);
  assert.deepEqual(afterDocumentSave(mine, mine, saved), saved);
});

test("T5 an unseen update invalidates the choice even if the user selected the previous stored value", async (t) => {
  const { docs, db, base, head, save } = await scene(t);
  const merged = planDocumentMerge(base, mine, head)!.resolve({ 0: "latest" })!;
  const newer = save(head.revision, text(["上报 16 人", "附件已复核", "会议待定"]));
  const input = { ...task(base.id, head.revision), resolutionBase: base.revision, ...merged };
  assert.throws(() => docs.change("edit", input), /再次更新/);
  assert.equal(db.sql.prepare("SELECT id FROM requests WHERE id=?").get(input.requestId), undefined);
  assert.deepEqual(docs.history(base.id).at(-1), newer);
  const next = planDocumentMerge(base, mine, newer)!.resolve({ 0: "mine" })!;
  assert.deepEqual(next, text(["上报 12 人", "附件已复核", "会议已安排"]));
  assert.equal(docs.change("edit", { ...input, ...next, revision: newer.revision }).body, next.body);
});

test("T5 a missing, replaced, unpublished or revoked edit baseline cannot authorize a merge", async (t) => {
  const { docs, configure, base, head } = await scene(t);
  for (const entries of [
    [head],
    [base],
    [{ ...base, body: "替换" }, head],
    [base, { ...head, id: "不同事项" }],
  ]) {
    assert.throws(() => reviewedHead(entries, base, head.revision), /无法核对/);
  }
  assert.throws(() => reviewedHead([base, head], base, head.revision + 1), /无法核对/);
  const input = { ...task(base.id, head.revision), resolutionBase: base.revision, ...mine };
  for (const value of [0, -1, 1.5, "1", null])
    assert.equal(editSchema.safeParse({ ...input, resolutionBase: value }).success, false);
  for (const value of [head.revision, head.revision + 1]) {
    assert.throws(() => docs.change("edit", { ...input, resolutionBase: value }), /基线/);
  }
  configure([]);
  assert.throws(() => docs.history(base.id), /无权/);
  assert.throws(() => docs.change("edit", input), /授权|撤回/);
});

test("T5 retaining access to an earlier source cannot import its text into a narrower new head", async (t) => {
  const h = setUp(t, [mailbox, workspace]);
  h.seed();
  await h.run();
  const [first] = h.docs.list();
  h.set(mailbox);
  await h.run();
  const [now] = h.docs.list();
  assert.ok(now.revision > first.revision);
  assert.ok(h.docs.history(first.id).some((v) => v.revision === first.revision));
  assert.throws(
    () =>
      h.docs.change("edit", {
        ...task(first.id, now.revision),
        resolutionBase: first.revision,
        title: first.title,
        body: first.body,
      }),
    /来源范围/
  );
  assert.equal(h.docs.history(first.id).at(-1)!.body, now.body);
});

test("T5 an overlong combined view or a blank title cannot be submitted", () => {
  const a = text(["甲", "前".repeat(65000), "乙", "丙"]);
  const b = text(["甲", "乙", "后".repeat(65000), "丙"]);
  const result = planDocumentMerge(text(["甲", "乙", "丙"]), a, b)!.resolve({})!;
  assert.match(invalidMerge(result)!, /过长/);
  assert.match(invalidMerge({ ...original, title: " " })!, /标题/);
});

test("T5 losing access exposes only distinct additions, never the title, untouched or moved text", () => {
  const base = text(["保密段落", "会议待定", "旧的附件"], "原始标题");
  const input = text(["保密段落", "会议待定", "旧的附件", "本人新写内容"], "原始标题");
  const html = renderToStaticMarkup(
    createElement(HeldDocumentInput, {
      base,
      input,
      dirty: true,
      busy: false,
      retry() {},
      discard() {},
    })
  );
  assert.match(html, /本人新写内容/);
  assert.match(html, /放弃本次输入/);
  assert.match(html, /重试读取/);
  assert.doesNotMatch(html, /保密段落|旧的附件|原始标题|会议待定|历史差异|保存合并结果|导出/);
  assert.deepEqual(isolatedAdditions(base, base), []);
  assert.deepEqual(isolatedAdditions(base, text(["旧的附件", "保密段落", "会议待定"], base.title)), []);
  assert.doesNotMatch(
    isolatedAdditions(base, { title: base.title, body: "保密段落重排\n\n" + base.body }).join(""),
    /保密段落/
  );
  const placeholder = unavailableDocument("only-id");
  assert.equal(placeholder.status, "restricted");
  assert.equal(placeholder.title + placeholder.body, "");
  assert.deepEqual(placeholder.evidence, []);
  assert.deepEqual(placeholder.proposals, []);
});

test("T5 an expired head cannot acquire a fresh recheck offer or approve an action through a reviewed edit", async (t) => {
  const { docs, advance, base, head, run } = await scene(t);
  advance(32 * 86400000);
  await run();
  const historical = docs.list().find((v) => v.id === base.id)!;
  assert.equal(historical.status, "history");
  const next = planDocumentMerge(base, mine, head)!.resolve({ 0: "mine" })!;
  docs.change("edit", { ...task(base.id, head.revision), resolutionBase: base.revision, ...next });
  const after = docs.list().find((v) => v.id === base.id)!;
  assert.equal(after.status, "history");
  assert.equal(after.recheck, undefined);
  assert.deepEqual(after.decisions, []);
  assert.ok(!after.proposals.some((p) => p.state === "preview"));
});

test("T5 manually copying a displayed remote edit must not expose that text after revocation", () => {
  const seen = new Set<string>();
  noteReadText(seen, other);
  noteReadText(seen, text(["上报 16 人", "附件已复核", "会议待定"]));
  for (const copied of ["附件已上传", "附件已复核"]) {
    const typed = text(["上报 12 人", copied, "会议已安排"]);
    const visible = isolatedAdditions(original, typed, seen).join(" ");
    assert.doesNotMatch(visible, /已上传|已复核|人数待定|附件/);
    assert.match(visible, /12/);
    assert.match(visible, /已安排/);
  }
});
