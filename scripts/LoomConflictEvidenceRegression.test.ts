import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { type TestContext } from "node:test";
import type { CoreDocument, CoreLink } from "../packages/shared/src/LoomCoreTypes.js";
import { conflictEvidence } from "../packages/context-loom/src/core/ConflictEvidence.js";
import { key, originalKey } from "../packages/context-loom/src/core/Contracts.js";
import { CoreDatabase } from "../packages/context-loom/src/core/Database.js";
import { Documents } from "../packages/context-loom/src/core/Documents.js";
import { matters, type Claim } from "../packages/context-loom/src/core/Evidence.js";
import { Journal } from "../packages/context-loom/src/core/Journal.js";
import { analyze, analyzeRequest } from "../packages/context-loom/src/core/Reasoning.js";
import { letter, setUp } from "./fixtures/CoreHarness.js";
import { replay } from "./fixtures/CoreReplay.js";
import { mailbox, noon, original, samples, workspace } from "./fixtures/CoreSamples.js";

async function pilot(t: TestContext) {
  const h = setUp(t);
  h.set(mailbox, letter(samples.pilot, "pilot"));
  h.set(workspace, original(samples.guide, "说明书.md"));
  const result = await h.run();
  assert.equal(result.status, "completed", result.issues.join());
  const ctx = h.docs.context(matters(h.db, noon)[0], noon);
  const [doc] = h.docs.list();
  const [format, form, guide] = doc.evidence;
  assert.equal(format.quote, form.quote);
  assert.equal(format.type, "request");
  assert.equal(form.value, "40人");
  assert.equal(guide.value, "60人");
  return { ...h, ctx, doc, format, form, guide };
}
const values = (doc: CoreDocument, links: CoreLink[] = doc.links) =>
  links
    .filter((e) => e.relation === "conflict")
    .map((l) => [l.left, l.right].map((id) => doc.evidence.find((f) => f.id === id)?.value));
const wrong = { left: 1, right: 3, relation: "conflict", why: "人数不同" };
const raw = {
  summary: "审批表为40人，说明书为60人。",
  refs: [1, 2, 3],
  links: [wrong],
  calculations: [],
  unknowns: [],
};
const problem = (d: CoreDocument): CoreLink => ({
  relation: "conflict",
  left: d.evidence[0].id,
  right: d.evidence[2].id,
  why: wrong.why,
});

test("T2 desktop fixture compares the two count facts even when the first fact is a format request", async (t) => {
  const { ctx, doc } = await pilot(t);
  const request = analyzeRequest(ctx);
  const output = replay(request) as typeof raw;
  const actual = output.links
    .filter((l) => l.relation === "conflict")
    .map((l) => [l.left, l.right].map((index) => ctx.matter.facts[index - 1].claim.value));
  assert.deepEqual(actual, [["40人", "60人"]]);
  assert.deepEqual(values(doc), actual);
  const reversed = JSON.parse(request.input);
  reversed.facts.reverse().forEach((f: { n: number }, i: number) => (f.n = i + 1));
  const again = replay({ ...request, input: JSON.stringify(reversed) }) as typeof raw;
  const edge = again.links.find((l) => l.relation === "conflict")!;
  assert.deepEqual(
    [edge.left, edge.right].map((i) => reversed.facts[i - 1].value),
    ["60人", "40人"]
  );
  assert.equal(doc.proposals.length, 1);
  assert.equal(doc.proposals[0].body, "− # 试点流程\n+ ## 试点流程");
});

test("S2 does not borrow a sibling count in the same quote for a formatting request", async (t) => {
  const { ctx, doc } = await pilot(t);
  assert.deepEqual(values(doc, analyze(ctx, raw).links), [["40人", "60人"]]);
  assert.deepEqual(values(doc, analyze(ctx, { ...raw, links: [{ ...wrong, left: 3, right: 1 }] }).links), [
    ["60人", "40人"],
  ]);
});

test("An existing current head gets a read-only check after restart, preserving its revision and bytes", async (t) => {
  const h = await pilot(t);
  const { doc } = h;
  const why = "同一事项的另一项依据";
  const detail = { left: h.format.id, right: h.form.id, relation: "detail", why };
  const old = JSON.stringify({ ...doc, links: [detail, { ...problem(doc), why }] });
  h.db.run("UPDATE matters SET data=? WHERE id=?", old, doc.id);
  const history = h.docs.history(doc.id);
  h.db.close();
  const db = new CoreDatabase(h.root);
  try {
    const docs = new Documents(new Journal(db, h.journal.now));
    const [view] = docs.list();
    assert.deepEqual(values(view), [["40人", "60人"]]);
    assert.deepEqual(view.links[0], detail);
    assert.deepEqual(docs.history(doc.id), history);
    assert.deepEqual(view.proposals, doc.proposals);
    assert.equal(view.revision, doc.revision);
    assert.equal(db.sql.prepare("SELECT data FROM matters WHERE id=?").get(doc.id)?.data, old);
  } finally {
    db.close();
  }
});

test("A stale S2 result in the work cache is checked before reuse, without a model call or another revision", async (t) => {
  const h = await pilot(t);
  const { doc } = h;
  const old = [{ ...problem(doc), why: doc.links[0].why }];
  h.db.run(
    "UPDATE work SET result=json_set(result,'$.links',json(?)) WHERE stage='S2' AND subject=?",
    JSON.stringify(old),
    doc.id
  );
  h.db.run("UPDATE matters SET state='pending' WHERE id=?", doc.id);
  const result = await h.run();
  assert.equal(result.status, "completed", result.issues.join());
  assert.deepEqual(result.calls, []);
  const stored = h.docs.get(doc.id)!;
  assert.deepEqual(values(stored), [["40人", "60人"]]);
  assert.equal(stored.revision, doc.revision);
  assert.deepEqual(
    h.db.get<{ links: CoreLink[] }>("SELECT result AS data FROM work WHERE stage='S2' AND subject=?", doc.id)
      ?.links,
    old
  );
});

test("A rejected cached edge follows the existing single S2 miss path and cannot strand the matter", async (t) => {
  const h = await pilot(t);
  const { doc } = h;
  h.db.run(
    "UPDATE work SET result=json_set(result,'$.links',json(?)) WHERE stage='S2' AND subject=?",
    JSON.stringify([{ ...problem(doc), why: "两个人数完全相同" }]),
    doc.id
  );
  h.db.run("UPDATE matters SET state='pending' WHERE id=?", doc.id);
  const result = await h.run();
  assert.equal(result.status, "completed", result.issues.join());
  assert.deepEqual(
    result.calls.map((c) => c.stage),
    ["S2"]
  );
  const stored = h.docs.get(doc.id)!;
  assert.deepEqual(values(stored), [["40人", "60人"]]);
  assert.deepEqual(stored.proposals, doc.proposals);
  assert.deepEqual((await h.run()).calls, []);
});

test("An incomplete old conflict explanation cannot turn into a permanent cache hit", async (t) => {
  const h = await pilot(t);
  h.db.run(
    "UPDATE work SET result=json_remove(result,'$.links[0].why') WHERE stage='S2' AND subject=?",
    h.doc.id
  );
  h.db.run("UPDATE matters SET state='pending' WHERE id=?", h.doc.id);
  const result = await h.run();
  assert.equal(result.status, "completed", result.issues.join());
  assert.deepEqual(
    result.calls.map((c) => c.stage),
    ["S2"]
  );
  assert.deepEqual(values(h.docs.get(h.doc.id)!), [["40人", "60人"]]);
  assert.deepEqual((await h.run()).calls, []);
});

test("A conflict cannot borrow evidence omitted from the summary, negate its values or silently invent a cross-source link", async (t) => {
  const { ctx } = await pilot(t);
  const rejected = /跨原件/;
  for (const why of [
    "人数相同",
    "人数并不冲突",
    "审批表60人，说明书40人，人数不同",
    "标题格式与人数冲突",
    "审批表40人已生效，人数不同",
  ]) {
    assert.throws(() => analyze(ctx, { ...raw, links: [{ ...wrong, why }] }), rejected, why);
  }
  for (const refs of [
    [1, 3],
    [1, 2],
  ]) {
    assert.throws(() => analyze(ctx, { ...raw, summary: "等待核实。", refs }), rejected);
  }
  assert.throws(() => analyze(ctx, { ...raw, links: [] }), rejected);
  assert.throws(() => analyze(ctx, { ...raw, links: [wrong, wrong] }), /重复/);
  assert.throws(() => analyze(ctx, { ...raw, links: [{ ...wrong, why: "未列明的90人" }] }), /数字/);
});

test("An independent cross-document link and heading preview survive a rejected misattributed count", async (t) => {
  const h = setUp(t);
  h.set(mailbox, letter(samples.pilot, "pilot"));
  h.set(workspace, original(samples.guide, "说明书.md"));
  let attempts = 0;
  const result = await h.run({
    ...h.service,
    async infer(q, signal) {
      if (q.stage !== "S2" || JSON.parse(q.input).composition) return h.service.infer(q, signal);
      attempts++;
      return {
        reported: "offline-replay",
        text: JSON.stringify({
          ...raw,
          links: [
            { ...wrong, why: "两个人数完全相同" },
            { ...wrong, relation: "detail", why: "来信要求只修改说明书的格式。" },
          ],
        }),
      };
    },
  });
  assert.equal(result.status, "completed", result.issues.join());
  assert.equal(attempts, 1);
  assert.equal(result.calls.filter((c) => c.stage === "S2").length, 2);
  const [doc] = h.docs.list();
  assert.deepEqual(
    doc.links.map((l) => l.relation),
    ["detail"]
  );
  assert.equal(doc.proposals.length, 1);
  assert.equal(doc.proposals[0].body, "− # 试点流程\n+ ## 试点流程");
});

test("A display without intact summary refs hides the unproved line without rewriting the approved material", async (t) => {
  const h = await pilot(t);
  const { doc } = h;
  const old = { ...doc, links: [problem(doc)] };
  h.db.run("UPDATE matters SET data=? WHERE id=?", JSON.stringify(old), doc.id);
  h.db.run(
    "UPDATE revisions SET data=json_set(data,'$.sections[0].human',1) WHERE matter=? AND revision=?",
    doc.id,
    doc.revision
  );
  const [projected] = h.docs.list();
  assert.deepEqual(projected.links, []);
  assert.ok(projected.unknowns.some((v) => v.includes("原文关系尚未核实")));
  assert.equal(projected.body, old.body);
  assert.deepEqual(projected.proposals, old.proposals);
  assert.deepEqual(h.docs.get(doc.id), old);
});

test("The sibling must be unique, equally scoped, same version, same quotation and same measured subject", async (t) => {
  const { doc, format, form, guide } = await pilot(t);
  const edge = problem(doc);
  const check = (facts: CoreDocument["evidence"]) =>
    conflictEvidence(
      facts,
      facts.map((f) => f.id),
      [edge]
    );
  for (const change of [
    { source: "other" },
    { origin: "other" },
    { version: "other" },
    { start: 1 },
    { end: form.end - 1 },
    { quote: form.quote.slice(1) },
    { subject: "林安" },
    { effective: "下期" },
    { type: "idea" },
    { attribute: "审核状态" },
    { value: "40件" },
  ])
    assert.deepEqual(check([format, { ...form, ...change }, guide]), [], JSON.stringify(change));
  assert.deepEqual(check([format, form, guide, { ...form, id: "other" }]), []);
  assert.deepEqual(check([format, guide]), []);
  const ambiguous = format.quote + "另有20人尚未确认。";
  assert.deepEqual(check([{ ...format, quote: ambiguous }, { ...form, quote: ambiguous }, guide]), []);
  const east = format.quote.replace("审批表写", "东区");
  assert.deepEqual(
    check([
      { ...format, quote: east },
      { ...form, quote: east, attribute: "东区人数" },
      { ...guide, attribute: "西区人数", quote: guide.quote.replace("说明书中", "西区") },
    ]),
    []
  );
});

test("The correction also works for a different unit and an unrelated topic, without rearranging valid non-numeric conflicts", async (t) => {
  const { doc, format, form, guide } = await pilot(t);
  const quote = "采购记录。登记表写计划到货数量为18台。林安，请核对档案格式。";
  const facts = [
    { ...format, attribute: "核对要求", value: "核对档案格式", quote },
    { ...form, attribute: "登记表数量", value: "18台", quote },
    { ...guide, attribute: "清单数量", value: "25台", quote: "采购清单。清单中计划到货数量为25台。" },
  ];
  const support = facts.map((f) => f.id);
  const edge = { ...problem(doc), why: "18台和25台数量不一致。" };
  const comparison = { ...edge, left: form.id };
  assert.deepEqual(conflictEvidence(facts, support, [edge]), [comparison]);
  assert.deepEqual(conflictEvidence(facts, support, [comparison]), [comparison]);
  const reply = { ...facts[2], attribute: "核对要求", value: "无需核对档案", quote: "无需核对档案。" };
  const status = { ...edge, why: "是否核对档案仍有冲突。" };
  assert.deepEqual(conflictEvidence([facts[0], reply], support, [status]), [status]);
  for (const relation of ["support", "detail", "sequence", "dependency", "revision", "correction"] as const) {
    const other = { ...edge, relation };
    assert.deepEqual(conflictEvidence(facts, support, [other]), [other], relation);
  }
});

test("Recorded DeepSeek S2 retains its actual count pair and separate no-change instruction", async (t) => {
  const { ctx } = await pilot(t);
  const recorded = JSON.parse(
    await readFile(new URL("./fixtures/CoreRecorded.json", import.meta.url), "utf8")
  );
  const responses: { response: string; output: string }[] = recorded.runs[0].responses;
  const claims: Omit<Claim, "start" | "end">[] = responses
    .filter((r) => r.response === "S1")
    .flatMap((r) => JSON.parse(r.output).results.flatMap((b: { claims: Claim[] }) => b.claims))
    .filter((f) => f.topic === ctx.matter.topic);
  const facts = claims.map((c) => {
    const base = ctx.matter.facts.find((f) => f.original.text.includes(c.quote))!;
    const start = base.original.text.indexOf(c.quote),
      end = start + c.quote.length;
    const claim = { ...c, start, end };
    const view = {
      ...base.view,
      ...claim,
      type: c.kind,
      id: key(originalKey(base.original), start, end, c.subject, c.value, c.attribute),
    };
    return { ...base, claim, view };
  });
  const recordedS2 = responses
    .filter((r) => r.response === "S2")
    .map((r) => JSON.parse(r.output))
    .find((d) => d.links.some((l: CoreLink) => l.relation === "conflict"));
  const accepted = analyze({ ...ctx, matter: { ...ctx.matter, facts } }, recordedS2);
  const value = (id: string) => facts.find((f) => f.view.id === id)?.claim.value;
  assert.deepEqual(
    accepted.links.map((l) => [l.relation, value(l.left), value(l.right)]),
    [
      ["conflict", "60人", "40人"],
      ["detail", "60人", "不要动"],
    ]
  );
  assert.deepEqual(
    accepted.links.map((l) => l.why),
    recordedS2.links.map((l: CoreLink) => l.why)
  );
});
