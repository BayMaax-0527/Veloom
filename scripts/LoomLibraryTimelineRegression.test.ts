import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { iso, key } from "../packages/context-loom/src/core/Contracts.js";
import { invalidateContexts, invalidatedBy } from "../packages/context-loom/src/core/LibraryLinks.js";
import {
  content,
  loadParts,
  manifest,
  readableHeads,
  writeVersion,
} from "../packages/context-loom/src/core/LibraryStorage.js";
import { listTasks } from "../packages/context-loom/src/core/Tasks.js";
import { setUp, task } from "./fixtures/CoreHarness.js";
import { mailbox, owner, sent, workspace } from "./fixtures/CoreSamples.js";

async function prepare(t: TestContext) {
  const h = setUp(t);
  h.seed();
  const completed = await h.run();
  assert.equal(completed.status, "completed", completed.issues.join());
  const [page] = h.docs.library();
  const [initial] = h.docs.tracked();
  const mixed = page.paragraphs.find((p) => p.refs.length > 1)!;
  assert.ok(mixed && initial);
  const current = () => h.docs.tracked().find((m) => m.id === initial.id)!;
  const pending = () => {
    const [context] = h.docs.list();
    assert.equal(context.status, "pending");
    assert.ok(context.recheck);
    assert.equal(context.conclusion, "");
    assert.deepEqual(listTasks(h.journal, h.docs.list()), []);
    assert.equal(current().status, "exploring");
  };
  return { ...h, page, initial, mixed, current, pending };
}

test("The same dated paragraph only appears once when two readings use different pieces of its evidence", async (t) => {
  const h = await prepare(t);
  const [d] = h.docs.list();
  const readings = h.mixed.refs.map((id, i) => ({
    ...d,
    id: key(d.id, i),
    documentRefs: d.documentRefs!.map((r) => (r.anchor === h.mixed.id ? { ...r, refs: [id] } : r)),
  }));
  const [story] = h.docs.catalog(readings).matters;
  const rows = story.timeline.filter((row) => row.ref.anchor === h.mixed.id);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].ref.refs, h.mixed.refs);
  assert.equal(story.timeline.length, h.page.paragraphs.length);
  assert.equal(story.updatedAt, h.page.evidence[0].when);
  assert.equal(story.summary, d.conclusion);
  assert.ok(!story.timeline.some((row) => row.when === d.createdAt));
  assert.equal(
    h.docs.catalog([{ ...d, documentRefs: d.documentRefs!.map((r) => ({ ...r, digest: "changed" })) }])
      .matters.length,
    0
  );
});

test("An edited paragraph keeps its own save date through title edits, rechecks and restoration", async (t) => {
  const h = await prepare(t);
  h.advance(65_000);
  const ownerText = "本人更正：正式名单需再查一遍。";
  const edit = h.docs.change("edit", {
    ...task(h.page.id, h.page.revision),
    title: h.page.title,
    body: h.page.body.replace(h.mixed.text, ownerText),
  });
  h.pending();
  const row = h.current().timeline.at(-1)!;
  assert.equal(row.when, edit.createdAt);
  assert.equal(row.kind, "本人记录");
  assert.equal(row.ref.anchor, h.mixed.id);
  assert.equal(row.ref.revision, h.mixed.revision + 1);
  assert.equal(h.current().summary, ownerText);
  assert.equal(h.current().updatedAt, edit.createdAt);
  assert.ok(!h.current().timeline.some((t) => t.text === h.mixed.text));
  h.advance(65_000);
  h.docs.change("edit", { ...task(h.page.id, edit.revision), title: "本季度名单", body: edit.body });
  assert.deepEqual(h.current().timeline.at(-1), row);
  h.advance(65_000);
  assert.equal((await h.run()).status, "completed");
  assert.equal(h.current().summary, ownerText);
  assert.equal(h.current().updatedAt, edit.createdAt);
  const [latest] = h.docs.library();
  h.advance(65_000);
  const restored = h.docs.change("edit", {
    ...task(latest.id, latest.revision),
    title: h.page.title,
    body: h.page.body,
    resolutionBase: h.page.revision,
  });
  h.pending();
  assert.equal(h.current().timeline.at(-1)?.kind, "本人恢复");
  assert.equal(h.current().updatedAt, restored.createdAt);
  assert.ok(!JSON.stringify(h.current()).includes(ownerText));
  assert.equal(h.current().summary, h.mixed.text);
});

test("Adding and undoing a correction only changes the matching reading and cannot reinstate the old task", async (t) => {
  const h = await prepare(t);
  const [context] = h.docs.list();
  const correction = "本人更正：市场部已补交。";
  const anchor = key("correction", context.id);
  const foreign = key("later", context.id);
  // Model the same atomic addition as the review flow. No rewrites of the
  // cited paragraph and no modification to the original record or its date.
  function amend(add: boolean) {
    h.db.tx(() => {
      const head = readableHeads(h.db, h.page.id, true)[0];
      const v = manifest(h.db, head);
      const { id, title, topic, group, role, domain } = v;
      const parts = loadParts(h.db, v)
        .filter((p) => p.id !== anchor && p.id !== foreign)
        .map(content);
      const p = {
        id: anchor,
        human: true,
        text: correction,
        refs: [h.mixed.refs[0]],
        topic: context.topic,
        period: context.period,
      };
      if (add) parts.push(p, { ...p, id: foreign, period: "下一季度", text: "其他期间的补交。" });
      const saved = writeVersion(
        h.db,
        head,
        { id, title, topic, group, role, domain },
        parts,
        "human",
        h.journal.now(),
        "更新进展"
      );
      if (add) saved.changes.add(h.mixed.id);
      invalidateContexts(h.journal, invalidatedBy(h.db, id, saved.changes), true);
    });
  }
  h.advance(120_000);
  amend(true);
  h.pending();
  const pinned = h.docs.list();
  const story = h.current();
  assert.equal(story.summary, correction);
  assert.equal(story.updatedAt, iso(h.journal.now()));
  assert.equal(story.timeline.at(-1)?.ref.anchor, anchor);
  assert.equal(story.timeline.length, h.initial.timeline.length + 1);
  assert.ok(!story.timeline.some((t) => t.ref.anchor === foreign));
  assert.equal(story.timeline.filter((t) => t.ref.anchor === h.mixed.id).length, 1);
  assert.deepEqual(h.docs.library()[0].evidence, h.page.evidence);
  assert.equal(h.docs.catalog(pinned.map((d) => ({ ...d, recheck: undefined }))).matters.length, 0);
  h.advance(120_000);
  amend(false);
  h.pending();
  assert.deepEqual(h.current().timeline, h.initial.timeline);
  assert.ok(!JSON.stringify(h.current()).includes(correction));
  assert.notEqual(h.current().summary, context.conclusion);
  h.configure([workspace, mailbox, sent], { ...owner, paused: [mailbox.source] });
  assert.deepEqual(h.docs.tracked(), []);
  assert.deepEqual(h.docs.catalog(pinned).matters, []);
  h.configure([workspace]);
  assert.deepEqual(h.docs.catalog(pinned).matters, []);
});

test("Recording an owner decision reflects its own time without promoting it to an original or a verified outcome", async (t) => {
  const h = await prepare(t);
  h.advance(90_000);
  h.decision();
  h.pending();
  const decision = h.current().timeline.at(-1)!;
  assert.equal(decision.kind, "本人记录");
  assert.equal(decision.when, iso(h.journal.now()));
  assert.match(decision.text, /本人决定/);
  assert.equal(h.current().summary, decision.text);
  h.advance(90_000);
  assert.equal((await h.run()).status, "completed");
  assert.deepEqual(h.current().timeline.at(-1), decision);
  assert.deepEqual(h.docs.library()[0].evidence, h.page.evidence);
});

test("Restoring a page after the owner decision was adopted discards its pin and never promotes an obsolete judgment", async (t) => {
  const h = await prepare(t);
  h.advance(90_000);
  h.decision();
  const decision = h.current().timeline.at(-1)!;
  h.advance(90_000);
  assert.equal((await h.run()).status, "completed");
  const [approved] = h.docs.list();
  assert.ok(approved.documentRefs?.some((r) => r.anchor === decision.ref.anchor));
  const [page] = h.docs.library();
  h.advance(90_000);
  h.docs.change("edit", {
    ...task(page.id, page.revision),
    resolutionBase: h.page.revision,
    title: h.page.title,
    body: h.page.body,
  });
  h.pending();
  assert.deepEqual(h.current().timeline, h.initial.timeline);
  assert.ok(!JSON.stringify(h.current()).includes(decision.text));
  assert.equal(h.current().summary, "进展待重新核对。");
  assert.notEqual(h.current().summary, approved.conclusion);
  assert.notEqual(h.current().summary, h.initial.summary);
  assert.equal(h.docs.catalog([approved]).matters.length, 0);
});

test("D26 explicit progress can pause, reopen, finish and archive without treating delivery as completion", async (t) => {
  const { memoryFlow } = await import("./fixtures/MemoryFlow.js");
  const h = memoryFlow(t);
  const start = h.material("反馈结果，排班优化已提交。", "起点");
  const advance = async (text: string) => {
    h.days(1);
    h.set(workspace, start, h.material("反馈结果，" + text + "。", "动态"));
    await h.read();
    return h.docs.tracked()[0]?.status;
  };
  assert.equal(await advance("排班优化已暂停"), "paused");
  assert.equal(await advance("排班优化已重新启动"), "active");
  assert.equal(await advance("排班优化已审核通过"), "waiting");
  assert.equal(await advance("排班优化已完成"), "done");
  assert.equal(await advance("排班优化已终止"), "ended");
  assert.equal(await advance("排班优化已归档"), "archived");
  for (const change of ["排班优化通知已发出", "排班优化尚未完成", "排班优化审批已完成", "夜班审批已终止"]) {
    assert.notEqual(await advance(change), "done");
    assert.notEqual(h.docs.tracked()[0]?.status, "ended");
  }
  h.days(50);
  h.set(workspace);
  await h.read();
  assert.equal(h.docs.tracked()[0]?.status, "dormant");
});
