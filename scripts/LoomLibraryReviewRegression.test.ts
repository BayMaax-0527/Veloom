import assert from "node:assert/strict";
import test from "node:test";
import { acceptedReview } from "../packages/context-loom/src/core/LibraryReview.js";
import { listTasks } from "../packages/context-loom/src/core/Tasks.js";
import { setUp, task } from "./fixtures/CoreHarness.js";
import { projectLoomStars } from "../packages/ui/src/components/LoomStarProjection.js";
import { buildLoomCatalog } from "../packages/ui/src/components/LoomCatalog.js";
import { signalFiles } from "./fixtures/LibrarySignalsSample.js";
import { original, workspace } from "./fixtures/CoreSamples.js";
import { reviewSeries, reviewStart, compare } from "./fixtures/LibraryReviewSample.js";

function stars(h: ReturnType<typeof setUp>, focus?: string) {
  const documents = h.docs.list();
  const { bindings, selection, revision } = h.db.auth;
  const catalog = buildLoomCatalog({
    documents,
    ...h.docs.catalog(documents),
    actions: listTasks(h.journal, documents),
    coverage: h.journal.coverage(),
    options: {
      enabled: true,
      sources: bindings,
      selection,
      revision,
      provider: "test",
      model: "offline",
      projects: [],
      mail: [],
    },
  });
  return projectLoomStars(catalog, focus);
}

test("a six-month comparison uses only committed cross-topic paragraphs, and retracts as evidence changes", async (t) => {
  const h = setUp(t, [workspace], reviewStart);
  const sample = reviewSeries(h);
  const base = await sample.next();
  const problems = sample.runs.flatMap((r) => r.issues);
  assert.deepEqual(problems, []);
  assert.equal(base.status, "completed");
  assert.equal(sample.inputs.length, 1, JSON.stringify(h.docs.library().map((d) => [d.title, d.body])));
  const documents = h.docs.library();
  const hints = documents.flatMap((d) => d.observations ?? []);
  assert.equal(hints.length, 4);
  const [hint] = hints;
  assert.equal(hint.refs[0].refs.length, 80);
  assert.equal(hint.status, "risk");
  const initial = stars(h);
  const warnings = initial.nodes.filter((n) => n.kind === "observation");
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].entityId, hint.id);
  assert.equal(warnings[0].status, "风险线索");
  assert.equal(stars(h, hint.id).nodes.filter((n) => n.kind === "paragraph").length, 4);
  assert.ok(hints.every((x) => x.id === hint.id));
  assert.equal(hint.refs.length, 4);
  assert.deepEqual(hint.counter, []);
  const { segments } = JSON.parse(sample.inputs[0].input).comparison;
  assert.equal(segments.length, 4);
  assert.ok(!sample.inputs[0].input.includes("AP-") && !sample.inputs[0].input.includes(".md"));
  assert.match(segments[0].text, /延期\s*32\s*笔（40%）/);
  assert.ok(documents.some((d) => d.body === "2026年8月，华东交付中心已将下一阶段业务扩张目标定为增长30%。"));
  assert.ok(documents.some((d) => d.body === "2026年10月，华东交付中心需压降成本15%。"));
  assert.ok(documents.some((d) => d.body === "2026年11月，华东交付中心有3名核心人员流失。"));
  for (const [i, pin] of hint.refs.entries()) {
    const doc = documents.find((d) => d.id === pin.id)!;
    assert.ok(doc && !doc.body.includes(hint.note));
    assert.ok(
      doc.paragraphs.some(
        (p) =>
          p.id === pin.anchor &&
          p.revision === pin.revision &&
          p.digest === pin.digest &&
          (p.pattern ? p.text.split("。可核对 ")[0] + "。" : p.text) === segments[i].text
      )
    );
  }
  assert.equal(listTasks(h.journal, h.docs.list()).length, 0);
  const repeat = await sample.next();
  assert.equal(repeat.calls.length, 0);
  assert.deepEqual(h.docs.library(), documents);
  const funded = await sample.next("funded");
  assert.equal(funded.status, "completed", funded.issues.join());
  const updated = h.docs.library().flatMap((d) => d.observations ?? []);
  assert.equal(updated.length, 5);
  assert.ok(h.docs.library().some((d) => d.body === "2026年12月，华东交付中心的专项招聘预算已获批。"));
  assert.ok(
    updated.every(
      (o) => o.status === "reduced" && o.id === hint.id && o.counter.length === 1 && /预算/.test(o.note)
    )
  );
  const viewed = stars(h, hint.id);
  assert.equal(viewed.nodes.find((n) => n.id === viewed.focusId)?.status, "风险减弱");
  assert.equal(
    viewed.edges.filter((e) => e.target === viewed.focusId && e.edgeKind === "contradicts").length,
    1
  );
  assert.equal(sample.inputs.length, 2);
  const settled = await sample.next("filled");
  assert.equal(settled.status, "completed", settled.issues.join());
  assert.equal(sample.inputs.length, 2);
  assert.ok(!stars(h).nodes.some((n) => n.kind === "observation"));
  assert.equal(stars(h, hint.id).nodes.length, 0);
  assert.ok(h.docs.library().some((d) => d.body === "2026年12月，华东交付中心的核心岗位均已补齐。"));
  assert.deepEqual(
    h.docs.library().flatMap((d) => d.observations ?? []),
    []
  );
  assert.equal(listTasks(h.journal, h.docs.list()).length, 0);
});

test("a missing source page cannot certify a trend or trigger a model comparison", async (t) => {
  const h = setUp(t, [workspace], reviewStart);
  const sample = reviewSeries(h);
  await sample.next("base", true);
  assert.equal(sample.runs.filter((r) => r.status === "partial").length, 1);
  assert.equal(sample.inputs.length, 0);
  assert.deepEqual(
    h.docs.library().flatMap((d) => d.observations ?? []),
    []
  );
});

test("a paragraph edit invalidates every copy and does not resurrect the stale inference", async (t) => {
  const h = setUp(t, [workspace], reviewStart);
  const sample = reviewSeries(h);
  await sample.next();
  const doc = h.docs.library().find((d) => d.observations?.length && d.body.includes("30%"))!;
  assert.ok(doc);
  h.docs.change("edit", {
    ...task(doc.id, doc.revision),
    title: doc.title,
    body: doc.body.replace("30%", "20%"),
  });
  assert.deepEqual(
    h.docs.library().flatMap((d) => d.observations ?? []),
    []
  );
  await sample.next();
  assert.equal(sample.inputs.length, 1);
  assert.deepEqual(
    h.docs.library().flatMap((d) => d.observations ?? []),
    []
  );
});

test("model comparison is checked before display and withheld after a pause", async (t) => {
  const h = setUp(t, [workspace], reviewStart);
  const sample = reviewSeries(h, async (req, signal) => {
    const result = JSON.parse(await compare(req, signal));
    if (req.system.includes("上次结果校验失败")) return JSON.stringify(result);
    return JSON.stringify({ ...result, note: "延期将使业务扩张目标减少99%。" });
  });
  const run = await sample.next();
  assert.equal(run.status, "completed", run.issues.join());
  assert.equal(sample.inputs.length, 2);
  assert.equal(h.docs.library().flatMap((d) => d.observations ?? []).length, 4);
  const segments = JSON.parse(sample.inputs[0].input).comparison.segments;
  const correct = JSON.parse(await compare(sample.inputs[0], new AbortController().signal));
  for (const wrong of [
    { note: "业务扩张目标可能受延期影响，损失预计11万元。" },
    { status: "reduced" },
    { refs: [1, 2, 3] },
    { note: "审批延期直接导致了业务扩张风险。" },
    { note: "审批延期可能影响扩张，请立即提交说明。" },
    { limit: "很有把握。" },
  ])
    assert.throws(() => acceptedReview({ ...correct, ...wrong }, segments));
  h.configure([workspace], { ...h.db.auth.selection, paused: [workspace.source] });
  assert.deepEqual(
    h.docs.library().flatMap((d) => d.observations ?? []),
    []
  );
  assert.ok(h.docs.library().some((d) => d.body.includes("30%")));
});

test("A malformed cached inference cannot suppress the catalog and a bounded retry repairs only that inference", async (t) => {
  const h = setUp(t, [workspace], reviewStart);
  const sample = reviewSeries(h);
  await sample.next();
  const expected = h.docs.library();
  assert.equal(sample.inputs.length, 1);
  for (const result of [
    "not-json",
    JSON.stringify({ status: "risk", refs: [], note: "无依据推断", limit: "" }),
  ]) {
    h.db.run("UPDATE work SET result=? WHERE stage='libraryReview'", result);
    const local = h.docs.library();
    assert.equal(local.length, expected.length);
    assert.ok(!local.some((d) => d.observations?.length));
    assert.ok(!stars(h).nodes.some((n) => n.kind === "observation"));
    const n: number = sample.inputs.length;
    const recovered = await sample.next();
    assert.equal(recovered.status, "completed", recovered.issues.join());
    assert.equal(sample.inputs.length, n + 1);
    assert.equal(recovered.calls.length, 1);
    assert.deepEqual(h.docs.library(), expected);
  }
});

test("A rejected independent comparison does not discard another, consume its retry or create a task", async (t) => {
  const h = setUp(t, [workspace], reviewStart);
  const files = signalFiles("base");
  const other = files.map((o) =>
    original(o.text.replaceAll("海桥集团", "飞虹集团").replaceAll("华东", "华北"), "B" + o.object, {
      when: o.when,
    })
  );
  let blocked = "";
  const sample = reviewSeries(
    h,
    async (req, signal) => {
      const { focus } = JSON.parse(req.input).comparison;
      blocked ||= focus;
      if (focus === blocked) return JSON.stringify({ status: "risk", refs: [], note: "依据有误", limit: "" });
      return compare(req, signal);
    },
    [...files, ...other]
  );
  const run = await sample.next();
  assert.equal(run.status, "partial", JSON.stringify(sample.runs.flatMap((r) => r.issues)));
  assert.match(run.issues.join(), /跨篇核对/);
  assert.equal(sample.inputs.length, 3, JSON.stringify(sample.runs.flatMap((r) => r.issues)));
  const notes = h.docs.library().filter((d) => d.observations?.length);
  assert.equal(notes.length, 4);
  assert.ok(notes.every((d) => !d.body.includes(blocked)));
  assert.equal(stars(h).nodes.filter((n) => n.kind === "observation").length, 1);
  assert.deepEqual(listTasks(h.journal, h.docs.list()), []);
  await sample.next();
  assert.equal(sample.inputs.length, 5);
  assert.deepEqual(
    h.docs.library().filter((d) => d.observations?.length),
    notes
  );
});

test("Q41 qualitative comparison cannot infer a statistic even from an unrelated known percentage", () => {
  const segments = [
    "招聘审批再次延期。",
    "业务扩张目标为增长30%。",
    "招聘审批多次延期。",
    "成本需压降15%。",
  ].map((text, i) => ({ n: i + 1, text, counter: false, topic: "同一项目", period: "" }));
  const risk = {
    status: "risk",
    refs: [1, 2, 3, 4],
    note: "招聘审批延期可能影响业务扩张。",
    limit: "实际影响尚不清楚。",
  };
  assert.deepEqual(acceptedReview(risk, segments, true), risk);
  for (const text of ["延期率30%", "延期三成", "延期两次", "多数延期", "占比约百分之十"]) {
    assert.throws(() => acceptedReview({ ...risk, note: risk.note + text }, segments, true), /定性/);
  }
});
