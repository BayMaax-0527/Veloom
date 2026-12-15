import assert from "node:assert/strict";
import { mkdir, readFile, readdir, writeFile, lstat } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { planWork, type PlanPort } from "../apps/desktop/src/CorePlanWork.js";
import { planJournal } from "../apps/desktop/src/CorePlanJournal.js";
import { projectBinding, readProject, verifyWorkspaceExcerpt } from "../apps/desktop/src/CoreSources.js";
import { exportOrigins, recordExportOrigin } from "../apps/desktop/src/CoreExportOrigins.js";
import { CoreDatabase } from "../packages/context-loom/src/core/Database.js";
import { key } from "../packages/context-loom/src/core/Contracts.js";
import type { CoreDocument, CoreProposal } from "../packages/shared/src/LoomCoreTypes.js";
import type { PlanWorkRequest } from "../packages/shared/src/LoomPlanWork.js";
import { accessSample } from "./fixtures/LibraryAccessSample.js";
import { buildLoomCatalog } from "../packages/ui/src/components/LoomCatalog.js";
import { setUp } from "./fixtures/CoreHarness.js";

async function sample(t: TestContext) {
  const h = setUp(t);
  const { state, doc } = accessSample();
  const project = state.options.projects[0];
  project.path = join(h.root, "资料");
  await mkdir(project.path);
  const material = ["华东营收120万元。", "华南营收98万元。"];
  for (const [i, text] of material.entries()) await writeFile(join(project.path, "记录" + i + ".md"), text);
  const binding = await projectBinding(project, "work");
  h.configure([binding], state.options.selection);
  state.options.revision = h.db.auth.revision;
  state.options.sources = [binding];
  state.coverage[0].source = binding.source;
  const files = [];
  for await (const page of readProject(
    binding,
    project,
    new Date(Date.now() + 50).toISOString(),
    new AbortController().signal
  ))
    files.push(...page.items);
  assert.equal(files.length, 2);
  for (const [i, text] of material.entries()) {
    const file = files.find((o) => o.text === text)!;
    Object.assign(doc.evidence[i], {
      source: binding.source,
      title: file.title,
      locator: file.locator,
      quote: text,
      subject: i ? "华南" : "华东",
      attribute: "营收",
      value: i ? "98万元" : "120万元",
      origin: file.origin,
      version: file.version,
      when: file.when,
      start: 0,
      end: text.length,
      effective: "",
    });
  }
  const p: CoreProposal = {
    id: key("plan"),
    kind: "plan",
    title: "汇总区域经营分析报告",
    body: "目标　经营分析\n路径　对比两区营收\n需决定　核对范围\n风险　单位需确认",
    why: "",
    due: "",
    priority: "high",
    refs: doc.evidence.map((e) => e.id),
    target: "",
    risk: "内部",
    edited: false,
    options: [],
    state: "preview",
    request: key("request"),
    documentRefs: doc.paragraphs.map((part) => ({
      id: doc.id,
      anchor: part.id,
      refs: part.refs,
      revision: part.revision,
      digest: part.digest,
    })),
  };
  const context: CoreDocument = { ...doc, id: key("matter"), topic: "区域经营", proposals: [p] };
  state.documents = [context];
  const req = { id: context.id, revision: context.revision, proposal: p.id };
  let db = h.db;
  let confirmations = 0;
  let rendered = 0;
  let denied = false;
  const port: PlanPort = {
    state: async () => structuredClone(state),
    active: () => true,
    journal: async (input) => planJournal(db, input),
    record: async (id) => recordExportOrigin(db, id),
    async source(e) {
      const text = await verifyWorkspaceExcerpt(project, e.source, e.locator, e.version, "work", "", false);
      return text?.slice(e.start, e.end) === e.quote;
    },
    confirm: async () => {
      confirmations++;
      return !denied;
    },
    render: async (bytes) => {
      rendered++;
      return bytes.toString().includes("<svg");
    },
    reveal: (path) => assert.ok(path.startsWith(project.path + "/")),
  };
  const call = (op: PlanWorkRequest["op"], basis?: string, fileId?: string) =>
    planWork({ ...req, op, basis, fileId }, port);
  function reopen() {
    db.close();
    db = new CoreDatabase(h.root);
    t.after(() => db.close());
  }
  return {
    call,
    port,
    p,
    req,
    project,
    state,
    doc,
    context,
    reopen,
    db: () => db,
    confirmations: () => confirmations,
    rendered: () => rendered,
    deny: () => {
      denied = true;
    },
  };
}

test("D24 the host verifies approvals and real files with bounded local receipts, then rechecks after restart", async (t) => {
  const h = await sample(t);
  const before = await h.call("review");
  assert.equal(before.steps.length, 3);
  assert.equal(h.confirmations(), 0);
  assert.deepEqual((await readdir(h.project.path)).sort(), ["记录0.md", "记录1.md"]);
  await assert.rejects(h.call("produce"), /核对/);
  await assert.rejects(
    planWork({ ...h.req, op: "produce", basis: before.basis, path: "somewhere" } as PlanWorkRequest, h.port)
  );
  const ready = await h.call("produce", before.basis);
  assert.equal(ready.status, "review", JSON.stringify(ready.steps));
  assert.ok(ready.steps.every((s) => s.status === "verified" && s.hash && s.verifiedAt));
  assert.equal(h.rendered(), 1);
  const output = join(h.project.path, ready.steps[2].file);
  assert.match(await readFile(output, "utf8"), /华东最高，华南最低，相差 22万元/);
  assert.equal(await readFile(join(h.project.path, "记录0.md"), "utf8"), "华东营收120万元。");
  const saved = await lstat(output);
  const receipt = JSON.stringify(planJournal(h.db(), { basis: before.basis }));
  assert.doesNotMatch(receipt, /万元|华东|记录|资料/);
  assert.equal(exportOrigins(h.db()).length, 3);
  h.reopen();
  assert.deepEqual(await h.call("produce", before.basis), ready);
  assert.equal(h.confirmations(), 1);
  assert.equal((await lstat(output)).ino, saved.ino);
  const accepted = await h.call("accept", before.basis);
  assert.equal(accepted.status, "accepted");
  assert.equal(h.rendered(), 2);
  assert.deepEqual(await h.call("review"), accepted);
  await h.call("reveal", before.basis, accepted.steps[0].id);
  await writeFile(output, "本人修改");
  assert.equal((await h.call("review")).status, "partial");
  await h.call("produce", before.basis);
  assert.equal(await readFile(output, "utf8"), "本人修改");
});

test("D24 a changed source pauses exactly the dependent output and aggregate; the other sheet survives", async (t) => {
  const h = await sample(t);
  const review = await h.call("review");
  h.port.confirm = async () => {
    await writeFile(join(h.project.path, "记录0.md"), "华东营收已更正。");
    return true;
  };
  const result = await h.call("produce", review.basis);
  assert.deepEqual(
    result.steps.map((s) => s.status),
    ["blocked", "verified", "blocked"]
  );
  assert.equal(h.rendered(), 0);
  await assert.rejects(h.call("accept", review.basis), /核对/);
  assert.equal((await readdir(h.project.path)).length, 3);
});

test("D24 a rendering fault is reversible without rewriting files or losing the audit trail", async (t) => {
  const h = await sample(t);
  const { basis } = await h.call("review");
  const good = h.port.render;
  let attempts = 0;
  h.port.render = async () => {
    attempts++;
    return false;
  };
  const interrupted = await h.call("produce", basis);
  assert.equal(attempts, 2);
  assert.equal(planJournal(h.db(), { basis })?.failures[0]?.reason, "verification");
  assert.equal(interrupted.steps.at(-1)?.status, "uncertain");
  const path = join(h.project.path, interrupted.steps.at(-1)!.file);
  const { ino } = await lstat(path);
  h.reopen();
  h.port.render = good;
  assert.equal((await h.call("review")).status, "review");
  assert.equal((await lstat(path)).ino, ino);
  assert.equal(h.confirmations(), 1);
});

test("D24 no implicit writes after cancellation, proposal edits or source suspension", async (t) => {
  const h = await sample(t);
  const { basis } = await h.call("review");
  h.deny();
  assert.equal((await h.call("produce", basis)).status, "ready");
  h.p.body += "\n补充";
  await assert.rejects(h.call("produce", basis), /核对/);
  h.state.options.selection.paused = [h.doc.evidence[0].source];
  await assert.rejects(h.call("review"));
  assert.equal((await readdir(h.project.path)).length, 2);
  assert.equal(exportOrigins(h.db()).length, 0);
});

test("D24 the production pipeline exposes a report plan with all evidence pinned to live paragraphs", async (t) => {
  const h = setUp(t, [], new Date(Date.now() + 5000).toISOString());
  const project = { id: "local", name: "项目", path: join(h.root, "区域数据") };
  await mkdir(project.path);
  const group = "运营组",
    period = "2026年四季度",
    topic = "区域经营";
  const inputs = [
    "陈澈，请准备区域经营分析报告，按地区对比营收并制作图表。",
    "华东营收为120万元。",
    "华南营收为98万元。",
  ];
  for (const [i, text] of inputs.entries())
    await writeFile(join(project.path, "样本" + i + ".md"), [group, period, topic].join(" ") + "。" + text);
  const binding = await projectBinding(project, "work");
  const selection = { ...h.db.auth.selection, projectIds: [project.id] };
  h.configure([binding], selection);
  const { fixtureModel } = await import("./fixtures/CoreReplay.js");
  const run = await h.run({
    ...h.service,
    read(b, { until, signal, known }) {
      return readProject(b, project, until, signal, known);
    },
    async infer(req) {
      const x = JSON.parse(req.input);
      const refs = x.facts?.map((f: { n: number }) => f.n);
      const ask = x.facts?.find((f: { kind: string }) => f.kind === "request")?.n;
      const answer =
        req.stage === "S1"
          ? {
              results: x.blocks.map(({ block, content }: { block: number; content: string }) => {
                const i = inputs.findIndex((t) => content.includes(t));
                return {
                  block,
                  status: "facts",
                  reason: "",
                  claims: [
                    {
                      group,
                      period,
                      topic,
                      subject: ["陈澈", "华东", "华南"][i],
                      kind: i === 0 ? "request" : "fact",
                      attribute: i === 0 ? "报告制作" : "营收",
                      value: ["准备区域经营分析报告", "120万元", "98万元"][i],
                      quote: inputs[i],
                      effective: "",
                    },
                  ],
                };
              }),
            }
          : req.stage === "S2" && x.units
            ? {
                paragraphs: [
                  {
                    units: x.units.map((v: { unit: number }) => v.unit),
                    text: "陈澈受托编制区域经营分析报告，用图表展示营收，华东为120万元，华南为98万元。",
                  },
                ],
              }
            : req.stage === "S2"
              ? {
                  summary: "区域经营报告需按地区对比营收。",
                  unknowns: [],
                  calculations: [],
                  refs,
                  links: refs
                    .filter((n: number) => n !== ask)
                    .map((right: number) => ({
                      left: ask,
                      right,
                      relation: "detail",
                      why: "提供分区营收。",
                    })),
                }
              : req.stage === "S3"
                ? {
                    conclusion: "先核对营收口径。",
                    refs,
                    reasons: [],
                    actions: [
                      {
                        kind: "plan",
                        title: "区域经营分析报告",
                        why: "需要核对营收并制作图表。",
                        request: ask,
                        target: 0,
                        priority: "high",
                        cost: "high",
                        due: "",
                        refs,
                        options: [],
                        risk: "",
                      },
                    ],
                  }
                : {
                    body: "目标　准备区域经营分析报告。\n路径　对比华东和华南营收并制作图表。\n需决定　核对营收的范围。\n风险　地区口径需要核实。",
                    before: "",
                    after: "",
                    risk: "",
                  };
      return { text: JSON.stringify(answer), reported: fixtureModel };
    },
  });
  assert.equal(run.status, "completed", JSON.stringify(run.issues));
  const documents = h.docs.list();
  const [doc] = documents;
  const [p] = doc.proposals;
  assert.equal(p?.kind, "plan");
  const review = await planWork(
    { op: "review", id: doc.id, revision: doc.revision, proposal: p.id },
    {
      state: async () => ({
        options: {
          enabled: true,
          selection,
          revision: h.db.auth.revision,
          provider: "test",
          model: fixtureModel,
          projects: [project],
          mail: [],
          sources: [binding],
        },
        documents,
        ...h.docs.catalog(documents),
        actions: [],
        coverage: h.journal.coverage(),
      }),
      record: async () => assert.fail(),
      journal: async () => undefined,
      confirm: async () => assert.fail(),
      active: () => true,
      source: async (e) =>
        (await verifyWorkspaceExcerpt(project, e.source, e.locator, e.version, "work", "", false))?.slice(
          e.start,
          e.end
        ) === e.quote,
      render: async () => assert.fail(),
      reveal: () => assert.fail(),
    }
  );
  assert.deepEqual(
    review.steps.map((v) => v.status),
    ["ready", "ready", "ready"]
  );
});

test("D24 the capsule and host require the same requested metrics and current source access", async (t) => {
  const h = await sample(t);
  const visible = () => buildLoomCatalog(h.state).canMakeReport(h.context, h.p);
  assert.equal(visible(), true);
  const { title, body } = h.p;
  h.p.title = "汇总年度预算并完成差异分析";
  h.p.body = "目标　分析预算差异\n路径　对比两区预算";
  assert.equal(visible(), false, "可读的营收不是本次要求的预算");
  await assert.rejects(h.call("review"), /指标/);
  Object.assign(h.p, { title, body });
  h.state.options.selection.paused = [h.doc.evidence[0].source];
  assert.equal(visible(), false);
  await assert.rejects(h.call("review"), /授权/);
  h.state.options.selection.paused = [];
  assert.equal(visible(), true);
  h.p.documentRefs![0].revision++;
  assert.equal(visible(), false);
  await assert.rejects(h.call("review"), /核对/);
  assert.equal(h.confirmations(), 0);
});

test("D24 an adjacent region's amount and an uncertain quote cannot be attributed to this subject", async (t) => {
  const h = await sample(t);
  const e = h.doc.evidence[0];
  for (const quote of [
    "华东营收98万元，华南营收120万元。",
    "华东营收98万元另有120万元。",
    "华东营收增长120万元。",
    "华东营收预计120万元。",
  ]) {
    e.quote = quote;
    assert.equal(buildLoomCatalog(h.state).canMakeReport(h.context, h.p), false);
    await assert.rejects(h.call("review"), /对象/);
  }
  assert.equal(h.confirmations(), 0);
});
