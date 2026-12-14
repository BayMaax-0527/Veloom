import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { changeMemory, memoryView } from "../packages/context-loom/src/core/Memory.js";
import { Pipeline } from "../packages/context-loom/src/core/Pipeline.js";
import { ownCorrection } from "../packages/ui/src/components/CorrectionTargets.js";
import type { Services } from "../packages/context-loom/src/core/Contracts.js";
import { setUp, task } from "./fixtures/CoreHarness.js";
import { fixtureModel } from "./fixtures/CoreReplay.js";
import { workspace } from "./fixtures/CoreSamples.js";
import { reply, samples } from "./loom-eval/LibraryDesktopFixture.js";

const correction = "市场部已经补交了。";

async function scenario(t: TestContext) {
  const h = setUp(t, [workspace]);
  const { docs, journal, db } = h;
  h.set(workspace, ...samples);
  const calls: Array<{ stage: string; input: string }> = [];
  const service: Services = {
    ...h.service,
    async infer(request) {
      calls.push(request);
      const { data } = reply(request.system, request.input);
      return { text: JSON.stringify(data), reported: fixtureModel, tokens: 1 };
    },
  };
  const seeded = await h.run(service);
  assert.equal(seeded.status, "completed", seeded.issues.join(" "));
  const current = () => docs.list().find((d) => d.topic === "年度预算")!;
  const library = () => docs.library().find((d) => d.body.includes("市场部"))!;
  const travel = () => docs.library().find((d) => d.body.includes("450元"))!;
  const market = current().proposals.find((p) => p.artifact?.focus === "市场部")!;
  assert.equal(current().proposals.length, 4);
  assert.ok(market);
  calls.length = 0;
  h.advance(60000);
  const correct = (text = correction, proposal = market.id) => ({
    ...task(current().id, current().revision),
    kind: "correction" as const,
    proposal,
    text,
  });
  function undo() {
    const d = current();
    const item = memoryView(journal, d).find((row) => row.kind === "correction");
    assert.ok(item?.canUndo);
    return changeMemory(journal, { ...task(d.id, d.revision), kind: "undo", entry: item.id });
  }
  async function recalc() {
    const recheck = current().recheck;
    assert.ok(recheck);
    const grant = journal.start(fixtureModel, db.auth.revision, undefined, {
      trigger: "retry",
      focus: [],
      recheck,
    });
    const result = await new Pipeline(
      journal,
      grant,
      {
        ...service,
        async *read() {
          assert.fail("a correction must not scan any source");
        },
        async infer(request, signal) {
          assert.notEqual(request.stage, "S1");
          assert.doesNotMatch(request.input, /差旅报销/);
          return service.infer(request, signal);
        },
      },
      new AbortController().signal
    ).execute();
    assert.equal(result.status, "completed", result.issues.join(" "));
    assert.equal(current().status, "current");
  }
  function edit(body: string) {
    const d = library();
    return docs.change("edit", { ...task(d.id, d.revision), title: d.title, body });
  }
  return { ...h, current, library, travel, market, correct, undo, recalc, edit, calls, service };
}

test("A correction updates a single visible memory and its dependent plan, without counting receipt as verification", async (t) => {
  const h = await scenario(t);
  const before = h.library(),
    policy = h.travel();
  const originals = h.db.sql.prepare("SELECT data FROM originals ORDER BY id").all();
  const command = h.correct();
  const changed = new Set<string>();
  const next = changeMemory(h.journal, command, changed);
  assert.deepEqual(next, h.current().recheck);
  assert.deepEqual([...changed], [command.id]);
  assert.equal(changeMemory(h.journal, command), undefined);
  const saved = h.library();
  const doc = { ...h.current(), memory: memoryView(h.journal, h.current()) };
  const receipt = ownCorrection(doc, correction, undefined, h.market.id);
  assert.ok(receipt?.active);
  assert.equal(ownCorrection(doc, correction, receipt.id, "other"), undefined);
  assert.equal(ownCorrection(doc, correction), undefined);
  assert.equal(saved.revision, before.revision + 1);
  const added = saved.paragraphs.filter((p) => p.human);
  assert.equal(added.length, 1);
  assert.equal(added[0].text, "本人更正：" + correction);
  assert.deepEqual(added[0].refs, [h.market.artifact!.proof]);
  assert.deepEqual(
    saved.paragraphs.filter((p) => !p.human),
    before.paragraphs
  );
  assert.equal(h.current().status, "pending");
  await h.recalc();
  const proposals = h.current().proposals;
  assert.deepEqual(
    proposals.flatMap((p) => (p.artifact ? [p.artifact.focus] : [])).sort(),
    ["销售部", "财务部"].sort()
  );
  assert.match(proposals.find((p) => p.kind === "plan")!.body, /市场部已补交/);
  assert.ok(proposals.find((p) => p.kind === "plan")!.documentRefs?.some((r) => r.anchor === added[0].id));
  assert.ok(h.docs.tracked().some((m) => m.timeline.some((e) => JSON.stringify(e).includes(correction))));
  assert.match(h.library().body, /9份数据通过核验/);
  assert.doesNotMatch(h.library().body, /10份/);
  assert.deepEqual(h.travel(), policy);
  assert.deepEqual(h.db.sql.prepare("SELECT data FROM originals ORDER BY id").all(), originals);
  h.advance(60000);
  const rerun = await h.run(h.service);
  assert.equal(rerun.status, "completed", rerun.issues.join(" "));
  assert.equal(
    h.current().proposals.some((p) => p.artifact?.focus === "市场部"),
    false
  );
  assert.equal(h.library().paragraphs.filter((p) => p.text.includes(correction)).length, 1);
  assert.ok(h.undo());
  assert.equal(h.library().body, before.body);
  await h.recalc();
  assert.equal(h.current().proposals.length, 4);
});

test("Manuscript wording cannot update facts. Undo leaves later document edits in place", async (t) => {
  const h = await scenario(t);
  const before = h.library();
  h.docs.change("preview", {
    ...task(h.current().id, h.current().revision),
    proposal: h.market.id,
    body: correction,
  });
  assert.equal(h.library().revision, before.revision);
  assert.equal(h.current().recheck, undefined);
  assert.ok(changeMemory(h.journal, h.correct()));
  const revised = "市场部还没有提交。";
  h.edit(h.library().body.replace(correction, revised));
  assert.equal(memoryView(h.journal, h.current()).find((r) => r.proposal === h.market.id)?.active, false);
  h.undo();
  assert.ok(h.library().body.includes(revised));
  assert.ok(!h.library().body.includes(correction));
  assert.ok(h.docs.history(h.current().id).some((v) => v.editedPreview?.body === correction));
});

test("An outdated, disallowed, ambiguous or unrelated correction never rewrites the article", async (t) => {
  for (const text of [
    "市场部可能已经补交了。",
    "市场部尚未提交。",
    "海外市场部已补交。",
    "上期市场部已经补交了。",
    "市场部已经提交考勤表。",
    "销售部已补交。",
    "本次安排仅为讨论，未授权发送。",
    "市场部已经补交了。另有一个未经核实的结论。",
    "市场部已提交，但这只是猜测。",
  ]) {
    const h = await scenario(t);
    const before = h.library();
    assert.throws(() => changeMemory(h.journal, h.correct(text, "other")));
    assert.throws(() => changeMemory(h.journal, { ...h.correct(text), kind: "sent" }));
    const command = h.correct(text);
    changeMemory(h.journal, command);
    assert.equal(h.library().revision, before.revision, text);
    assert.throws(() => changeMemory(h.journal, { ...command, ...task(command.id, command.revision) }));
  }
});

test("A tentative correction pauses only the matching draft without asserting completion", async (t) => {
  const h = await scenario(t);
  const before = h.library();
  assert.ok(changeMemory(h.journal, h.correct("市场部可能已经补交了。")));
  await h.recalc();
  const proposals = h.current().proposals;
  assert.deepEqual(
    proposals.flatMap((p) => (p.artifact ? [p.artifact.focus] : [])).sort(),
    ["销售部", "财务部"].sort()
  );
  const plan = proposals.find((p) => p.kind === "plan")!.body;
  assert.match(plan, /市场部提交情况待核对/);
  assert.doesNotMatch(plan, /市场部已(提交|补交)/);
  assert.deepEqual(h.library(), before);
});

test("A new report can reassert an edited correction, while retry and undo stay pinned", async (t) => {
  const h = await scenario(t);
  const first = h.correct();
  changeMemory(h.journal, first);
  await h.recalc();
  h.advance(60000);
  h.edit(h.library().body.replace(correction, "市场部还没有提交。"));
  await h.recalc();
  const old = h.library().revision;
  changeMemory(h.journal, first);
  assert.equal(h.library().revision, old);
  h.advance(60000);
  const proposal = h.current().proposals.find((p) => p.artifact?.focus === "市场部")!;
  const again = h.correct(correction, proposal.id);
  assert.ok(changeMemory(h.journal, again));
  changeMemory(h.journal, again);
  assert.equal(h.library().revision, old + 1);
  await h.recalc();
  const d = h.current();
  const active = ownCorrection(
    { ...d, memory: memoryView(h.journal, d) },
    correction,
    undefined,
    proposal.id
  );
  assert.ok(active?.active);
  assert.deepEqual(
    d.proposals.flatMap((p) => (p.artifact ? [p.artifact.focus] : [])).sort(),
    ["销售部", "财务部"].sort()
  );
  changeMemory(h.journal, { ...task(d.id, d.revision), kind: "undo", entry: active.id });
  await h.recalc();
  assert.match(h.library().body, /市场部还没有提交/);
  assert.ok(h.current().proposals.some((p) => p.artifact?.focus === "市场部"));
});
