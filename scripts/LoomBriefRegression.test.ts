import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
  arrangeBrief,
  briefProjection,
  buildBrief,
  claimNotice,
  noticeFailed,
} from "../packages/context-loom/src/core/Brief.js";
import { briefSnapshot } from "../packages/shared/src/LoomBrief.js";
import { iso, type Binding } from "../packages/context-loom/src/core/Contracts.js";
import { CoreDatabase } from "../packages/context-loom/src/core/Database.js";
import { Journal } from "../packages/context-loom/src/core/Journal.js";
import { setUp } from "./fixtures/CoreHarness.js";
import { noon, workspace, original } from "./fixtures/CoreSamples.js";
import { changeTask } from "../packages/context-loom/src/core/Tasks.js";

async function opened(t: TestContext) {
  const h = setUp(t);
  h.seed();
  const base = h.db.auth;
  h.journal.configure(
    {
      ...base,
      automaticEngine: base.engine,
      selection: {
        ...base.selection,
        automation: { cadence: "manual", events: false, independent: false, notifications: true },
      },
    },
    base.revision
  );
  await h.run();
  const d = h.docs.list().find((d) => d.proposals.length)!;
  assert.ok(d, "fixture with an actionable decision");
  const make = (id: string) => ({
    ...structuredClone(d),
    id,
    proposals: d.proposals.map((p) => ({ ...p, id: id + "p", priority: "high" as const })),
  });
  const docs = ["C", "B", "A"].map(make);
  const view = (items = docs) => buildBrief(h.journal, items, iso(h.journal.now()));
  return { ...h, make, docsForBrief: docs, view };
}
test("one numbered change per matter, independent of source volume. Non-action updates have no task or notification", async (t) => {
  const h = await opened(t);
  const many = Array.from({ length: 9 }, (_, i) => h.make("m" + i));
  many[0].proposals.push(many[0].proposals[0]);
  assert.equal(h.view(many).items.length, 9);
  const d = h.make("info");
  d.proposals = [];
  d.evidence[0].type = "change";
  assert.equal(h.view([d]).changes.length, 1);
  assert.equal(h.view([d]).items.length, 0);
  assert.equal(h.view([d]).notify, false);
  for (const e of d.evidence) {
    e.type = "idea";
  }
  assert.equal(h.view([d]).changes.length, 0);
});
test("shared read state suppresses notices. A read receipt cannot consume a newly arrived change", async (t) => {
  const h = await opened(t);
  const before = h.view();
  assert.equal(before.notify, true);
  const docs = h.docsForBrief;
  const fourth = [...docs, h.make("new")];
  arrangeBrief(h.journal, fourth, { op: "seen", id: before.readId });
  assert.equal(h.view(fourth).items.filter((i) => i.unread).length, 4);
  arrangeBrief(h.journal, docs, { op: "seen", id: before.readId });
  assert.equal(
    h.view().items.some((i) => i.unread),
    false
  );
  assert.equal(h.view().notify, false);
  assert.equal(h.view(fourth).items.filter((i) => i.unread).length, 1);
});
test("opening the brief leaves collapsed progress unread and old panels cannot consume revised progress", async (t) => {
  const h = await opened(t);
  const progress = h.make("progress");
  progress.proposals = [];
  progress.evidence[0].type = "change";
  const docs = [...h.docsForBrief, progress];
  const first = h.view(docs);
  assert.equal(first.changes[0].unread, true);
  arrangeBrief(h.journal, docs, { op: "seen", id: first.readId, section: "visible" });
  assert.equal(h.view(docs).changes[0].unread, true);
  assert.ok(h.view(docs).items.every((i) => !i.unread));
  progress.revision++;
  arrangeBrief(h.journal, docs, { op: "seen", id: first.readId, section: "changes" });
  const revised = h.view(docs);
  assert.equal(revised.changes[0].unread, true);
  const more = [...docs, h.make("added")];
  arrangeBrief(h.journal, more, { op: "seen", id: h.view(more).readId, section: "changes" });
  assert.equal(h.view(more).changes[0].unread, false);
  assert.ok(h.view(more).items.find((i) => i.matter === "added")!.unread);
});
test("notifications reserve once across restarts, share a cooldown and only cover material changes", async (t) => {
  const h = await opened(t);
  const send = () => claimNotice(h.journal, h.docsForBrief, h.view().readId);
  assert.equal(send(), 3);
  assert.equal(send(), 0);
  const d = h.docsForBrief[0];
  d.title = "本人只改标题";
  d.revision++;
  h.advance(4 * 3600000);
  assert.equal(send(), 0);
  d.proposals[0].due = "改到明天";
  assert.equal(send(), 1);
  d.proposals[0].due = "改到今晚";
  h.advance(4 * 3600000);
  assert.equal(send(), 0);
  const saved = JSON.stringify(h.db.meta<object>("brief:v1"));
  assert.doesNotMatch(saved, /今晚|本人|外发|运营|工作区|候补/);
  h.db.close();
  const next = new CoreDatabase(h.root);
  try {
    const journal = new Journal(next, h.journal.now);
    assert.equal(buildBrief(journal, h.docsForBrief, iso(journal.now())).notify, false);
    h.advance(17 * 3600000);
    assert.equal(buildBrief(journal, h.docsForBrief, iso(journal.now())).notify, true);
  } finally {
    next.close();
  }
});
test("one instruction keeps the displayed order, skips changed objects and does not approve, edit or transmit", async (t) => {
  const h = await opened(t);
  const snapshot = briefSnapshot(h.view());
  assert.deepEqual(
    snapshot.items.map((i) => i.matter),
    ["A", "B", "C"]
  );
  const docs = h.docsForBrief;
  docs.find((d) => d.id === "A")!.revision++;
  const human = changeTask(h.journal, { op: "create", title: "本人待办", domainScope: "personal" });
  const before = h.digest();
  const input = { op: "arrange" as const, snapshot, instruction: "第二项暂缓，其余按建议处理。" };
  const result = arrangeBrief(h.journal, [h.make("0"), ...docs], input);
  assert.deepEqual(result.held, [2]);
  assert.deepEqual(result.skipped, [1]);
  assert.deepEqual(
    result.references.map((r) => [r.matter, r.position]),
    [["C", 3]]
  );
  assert.deepEqual(
    h.view().items.map((i) => i.matter),
    ["A", "C"]
  );
  assert.deepEqual(
    h.view().later.map((i) => i.matter),
    ["B"]
  );
  assert.ok(briefProjection(h.journal, docs, noon).withheld.has("Bp"));
  assert.equal(h.digest(), before);
  assert.ok(h.db.sql.prepare("SELECT id FROM personal WHERE id=?").get(human.actionId));
  assert.equal(h.db.sql.prepare("SELECT id FROM meta WHERE id GLOB 'delivery:*'").get(), undefined);
  assert.throws(
    () =>
      arrangeBrief(h.journal, docs, {
        ...input,
        snapshot: { ...snapshot, items: [...snapshot.items].reverse() },
      }),
    /简报/
  );
  assert.throws(
    () => arrangeBrief(h.journal, docs, { ...input, snapshot: { ...snapshot, scope: 0 } }),
    /简报/
  );
  h.advance(86400000);
  assert.equal(h.view().later.length, 0);
  assert.equal(h.view().items.find((i) => i.matter === "B")?.unread, false);
});
test("ambiguous requests are drafts only. Ignore is local, reversible and expires on material change", async (t) => {
  const h = await opened(t);
  const arrange = (instruction: string) =>
    arrangeBrief(h.journal, h.docsForBrief, {
      op: "arrange",
      snapshot: briefSnapshot(h.view()),
      instruction,
    });
  const draft = arrange("别把第二项暂缓，今天先给我拟一段话");
  assert.equal(draft.references.length, 3);
  assert.equal(draft.held.length, 0);
  assert.ok(draft.note);
  assert.equal(h.view().later.length, 0);
  assert.throws(() => arrange("第4项忽略"), /编号/);
  assert.throws(() => arrange("第一项忽略，第一项暂缓"), /编号/);
  arrange("第一项忽略，第二项延后一天");
  const { id, matter, revision } = h.view().later.find((d) => d.matter === "A")!;
  assert.equal(h.view().later.length, 2);
  arrangeBrief(h.journal, h.docsForBrief, { op: "restore", item: { id, matter, revision } });
  assert.equal(h.view().later.length, 1);
  h.docsForBrief.find((d) => d.id === "B")!.proposals[0].due = "新的明确要求";
  assert.equal(h.view().later.length, 0);
});
test("unavailable, paused or queued deliveries do not reappear as fresh actionable brief cards", async (t) => {
  const h = await opened(t);
  h.db.tx(() =>
    h.db.set("delivery:ticket", { status: "unknown", item: { id: "A", proposal: "Ap", revision: 1 } })
  );
  assert.deepEqual(
    h.view().items.map((i) => i.matter),
    ["B", "C"]
  );
  const auth = h.db.auth;
  h.journal.configure(
    { ...auth, selection: { ...auth.selection, paused: [workspace.source] } },
    auth.revision
  );
  assert.equal(h.view().items.length, 0);
  assert.equal(h.view().notify, false);
  assert.ok(!h.docs.list().some((d) => d.status === "current" && d.proposals.length));
  const changed = h.db.auth;
  h.journal.configure({ ...auth, revision: changed.revision }, changed.revision);
  assert.ok(!h.docs.list().some((d) => d.status === "current" && d.proposals.length));
  await h.run();
  assert.ok(h.docs.list().some((d) => d.status === "current" && d.proposals.length));
});
test("private calendar conflicts stay local, require complete coverage and vanish on withdrawal", async (t) => {
  const b: Binding = {
    ...workspace,
    source: "calendar:one",
    category: "calendar",
    localOnly: true,
    domain: "personal",
  };
  const h = setUp(t, [b]);
  const event = (title: string) =>
    original("私人内容", title, {
      title,
      calendar: { start: "2026-12-08T05:00:00Z", end: "2026-12-08T06:00:00Z", cancelled: false },
    });
  h.set(b, event("家事甲"), event("家事乙"));
  const r = await h.run();
  assert.equal(r.status, "completed");
  assert.equal(r.calls.length, 0);
  const view = () => buildBrief(h.journal, h.docs.list(), noon);
  assert.equal(view().conflicts.length, 1);
  assert.doesNotMatch(JSON.stringify(view()), /私人内容|家事/);
  const proof = h.journal.coverage()[0];
  h.db.tx(() => h.db.run("UPDATE coverage SET data=?", JSON.stringify({ ...proof, status: "partial" })));
  assert.equal(view().conflicts.length, 0);
  h.db.tx(() => h.db.run("UPDATE coverage SET data=?", JSON.stringify(proof)));
  h.configure([]);
  assert.equal(view().conflicts.length, 0);
});

test("failed OS handoff releases only its reservation, avoids rapid retries and preserves read/ignore decisions", async (t) => {
  const h = await opened(t);
  const docs = h.docsForBrief;
  const reserve = (token: string) => claimNotice(h.journal, docs, h.view().readId, token);
  const batch = h.view();
  assert.equal(reserve("a"), 3);
  noticeFailed(h.journal, "wrong");
  assert.equal(h.view().notify, false);
  arrangeBrief(h.journal, docs, { op: "arrange", snapshot: briefSnapshot(batch), instruction: "第一项忽略" });
  noticeFailed(h.journal, "a");
  assert.equal(h.view().later.length, 1);
  assert.equal(reserve("b"), 0);
  h.advance(15 * 60000);
  assert.equal(reserve("b"), 2);
  noticeFailed(h.journal, "a");
  assert.equal(h.view().notify, false);
  h.advance(61000);
  noticeFailed(h.journal, "b");
  h.advance(3 * 3600000);
  assert.equal(reserve("c"), 0);
  docs[0].proposals[0].due = "本周五";
  assert.equal(reserve("d"), 1);
  arrangeBrief(h.journal, docs, { op: "seen", id: h.view().readId });
  noticeFailed(h.journal, "d");
  h.advance(20 * 60000);
  assert.equal(h.view().notify, false);
  assert.ok(h.view().items.every((i) => !i.unread));
});
