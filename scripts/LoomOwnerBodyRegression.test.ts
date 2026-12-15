import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setUp, letter, task } from "./fixtures/CoreHarness.js";
import { original, workspace, samples, mailbox } from "./fixtures/CoreSamples.js";
import { fixtureModel } from "./fixtures/CoreReplay.js";
import { Pipeline } from "../packages/context-loom/src/core/Pipeline.js";
import type { Services } from "../packages/context-loom/src/core/Contracts.js";
import { listTasks } from "../packages/context-loom/src/core/Tasks.js";
import { CoreDatabase } from "../packages/context-loom/src/core/Database.js";
import { Documents } from "../packages/context-loom/src/core/Documents.js";
import { Journal } from "../packages/context-loom/src/core/Journal.js";

async function initial(t: TestContext) {
  const h = setUp(t);
  h.set(workspace, original(samples.role, "role"));
  const first = await h.run();
  assert.equal(first.status, "completed", first.issues.join());
  function edit(body: string) {
    h.advance(1000);
    const d = h.docs.library()[0];
    return h.docs.change("edit", { ...task(d.id, d.revision), title: d.title, body });
  }
  return { ...h, edit };
}

const line = "我答应周五前提交北辰试点月报。";
test("Body-only commitment reaches a scoped local duty, edits and retries do not dispatch", async (t) => {
  const h = await initial(t);
  const base = h.docs.library()[0].body;
  const text = base + "\n\n" + line;
  const originals = h.db.sql.prepare("SELECT * FROM originals").all();
  let accepted = 0;
  const service: Services = {
    ...h.service,
    async *read() {
      assert.fail("body recheck reads no external sources");
    },
    async infer(request, signal) {
      const input = JSON.parse(request.input);
      if (request.stage === "S3" && input.myRequests.length) {
        const [n] = input.myRequests;
        assert.deepEqual(input.selfCommitments, [n]);
        assert.equal(input.facts[n - 1].quote, line);
        accepted++;
        const data = {
          conclusion: "本人答应周五前提交北辰试点月报。",
          refs: [n],
          reasons: [],
          actions: [
            {
              title: "提交北辰试点月报",
              kind: "todo",
              why: "本人承诺周五前提交。",
              request: n,
              refs: [n],
              target: 0,
              priority: "high",
              options: [],
              cost: "low",
              risk: "",
              due: "周五前",
            },
            {
              title: "回复北辰试点月报",
              kind: "draft",
              why: "本人承诺。",
              request: n,
              refs: [n],
              target: n,
              priority: "high",
              options: [],
              cost: "low",
              risk: "",
              due: "",
            },
          ],
        };
        return { text: JSON.stringify(data), reported: fixtureModel, tokens: 1 };
      }
      return h.service.infer(request, signal);
    },
  };
  async function recheck() {
    const recheck = h.docs.list()[0].recheck;
    assert.ok(recheck);
    const grant = h.journal.start(fixtureModel, h.db.auth.revision, undefined, {
      trigger: "retry",
      focus: [],
      recheck,
    });
    const result = await new Pipeline(h.journal, grant, service, new AbortController().signal).execute();
    assert.equal(result.status, "completed", result.issues.join());
  }
  h.edit(text);
  await recheck();
  const [doc] = h.docs.list();
  assert.equal(accepted, 1);
  assert.equal(doc.proposals.length, 1);
  assert.ok(doc.proposals[0].taskId && !doc.proposals[0].target);
  assert.equal(listTasks(h.journal, [doc]).length, 1);
  const pin = doc.evidence.find((e) => e.origin.startsWith("hand:"))!;
  assert.equal(h.docs.inspect(doc.id, pin.id).content, line);
  h.edit(text);
  assert.equal(h.docs.list()[0].revision, doc.revision);
  h.edit(base + "\n\n同事原话：“" + line + "”");
  await recheck();
  assert.equal(h.docs.list()[0].proposals.length, 0);
  assert.equal(accepted, 1);
  assert.deepEqual(h.db.sql.prepare("SELECT * FROM originals").all(), originals);
  assert.throws(() => h.docs.inspect(doc.id, pin.id));
  h.db.close();
  const db = new CoreDatabase(h.root);
  try {
    const docs = new Documents(new Journal(db, h.journal.now));
    assert.equal(docs.list()[0].proposals.length, 0);
  } finally {
    db.close();
  }
});

test("No duties from quotes, retrospectives, hypotheticals, completed work or writing instructions", async (t) => {
  const h = await initial(t);
  const base = h.docs.library()[0].body;
  for (const entry of [
    "曾经说过：" + line,
    "假如" + line,
    line + "但已取消。",
    "草稿：" + line,
    "历史回顾。" + line,
    "原话：\n\n" + line,
    "请帮我润色" + line,
    "如果获批，" + line,
  ]) {
    h.edit(base + "\n\n" + entry);
    const r = await h.run();
    assert.equal(r.status, "completed", r.issues.join());
    assert.ok(!h.docs.list().some((d) => d.evidence.some((e) => e.origin.startsWith("hand:"))), entry);
  }
});
test("A verified appointment qualifies only the old fact and leaves the owner’s words and prior edition intact", async (t) => {
  const h = await initial(t);
  const note = "张总负责项目，我倾向于暂缓扩张。";
  h.edit(note);
  h.set(mailbox, letter(samples.newRole));
  const result = await h.run();
  assert.equal(result.status, "completed", result.issues.join());
  const page = h.docs.library()[0];
  assert.match(page.body, /此前张总负责项目，我倾向于暂缓扩张。/);
  assert.match(page.body, /李总/);
  assert.ok(h.docs.history(page.id).some((v) => v.body === note));
  await h.run();
  assert.equal(h.docs.library()[0].body, page.body);
});
test("An appointment preserves a direct quotation", async (t) => {
  const h = await initial(t);
  const note = "原话：“张总负责项目，我倾向于暂缓扩张。”";
  h.edit(note);
  h.set(mailbox, letter(samples.newRole));
  await h.run();
  assert.ok(h.docs.library()[0].body.includes(note));
});

test("An unchanged promise loses its authority if quoted or cancelled in a new adjacent paragraph", async (t) => {
  for (const quote of [true, false]) {
    const h = await initial(t);
    const base = h.docs.library()[0].body;
    const text = base + "\n\n" + line;
    h.edit(text);
    assert.equal(h.db.sql.prepare("SELECT count(*) n FROM hand_commitments").get()?.n, 1);
    h.edit(quote ? base + "\n\n同事原话：\n\n" + line : text + "\n\n但已取消。");
    assert.equal(h.db.sql.prepare("SELECT count(*) n FROM hand_commitments").get()?.n, 0);
    h.edit(text);
    const r = await h.run();
    assert.equal(r.status, "completed", r.issues.join());
    assert.ok(!h.docs.list().some((d) => d.evidence.some((e) => e.origin.startsWith("hand:"))));
  }
});

test("A report mandate in the same memory produces one grounded draft, with no delivery grant", async (t) => {
  const h = setUp(t, [workspace]);
  const scope = "北辰试点月报只需记录本期检查进展。";
  const progress = "渠道组已完成4项例行检查。";
  h.set(workspace, original("渠道组 2026年四季度 北辰试点。" + scope + progress, "北辰试点"));
  let reads = 0,
    prepared = 0;
  const service: Services = {
    ...h.service,
    async *read(b, q) {
      reads++;
      yield* h.service.read(b, q);
    },
    async infer(req) {
      const input = JSON.parse(req.input);
      const respond = (o: unknown) => ({ reported: fixtureModel, text: JSON.stringify(o) });
      if (req.stage === "S1") {
        return respond({
          results: input.blocks.map(({ block }: { block: number }) => ({
            block,
            status: "facts",
            reason: "",
            claims: [
              { subject: "北辰试点月报", attribute: "记录范围", value: "本期检查进展", quote: scope },
              { subject: "渠道组", attribute: "完成数量", value: "4项", quote: progress },
            ].map((info) => ({
              topic: "北辰试点",
              period: "2026年四季度",
              group: "渠道组",
              kind: "fact",
              effective: "",
              ...info,
            })),
          })),
        });
      }
      if (req.stage === "S2" && input.units)
        return respond({
          paragraphs: [
            {
              units: input.units.map((u: { unit: number }) => u.unit),
              text: "渠道组完成的例行检查共4项，北辰试点月报的范围限于本期检查进展。",
            },
          ],
        });
      if (req.stage === "S4") {
        assert.equal(input.kind, "document");
        assert.deepEqual(input.materials, [progress]);
        prepared++;
        return respond({ body: "北辰试点月报\n" + progress, before: "", after: "", risk: "" });
      }
      const refs = input.facts.map((f: { n: number }) => f.n);
      if (req.stage === "S2")
        return respond({
          refs,
          summary: "本期检查进展明确。",
          calculations: [],
          unknowns: [],
          links: [{ left: 1, right: 2, relation: "detail", why: "同一试点的月报进展。" }],
        });
      const n = input.selfCommitments?.[0];
      return respond({
        refs,
        conclusion: "本期进展明确。",
        reasons: [],
        actions: n
          ? [
              {
                request: n,
                refs,
                kind: "todo",
                title: "提交北辰试点月报",
                due: "周五前",
                target: 0,
                why: "本人承诺。",
                cost: "low",
                priority: "high",
                options: [],
                risk: "",
              },
            ]
          : [],
      });
    },
  };
  const first = await h.run(service);
  assert.equal(first.status, "completed", first.issues.join());
  const d = h.docs.library()[0];
  h.docs.change("edit", { ...task(d.id, d.revision), title: d.title, body: d.body + "\n\n" + line });
  const recheck = h.docs.list()[0].recheck;
  assert.ok(recheck);
  const grant = h.journal.start(fixtureModel, h.db.auth.revision, undefined, {
    trigger: "retry",
    focus: [],
    recheck,
  });
  const result = await new Pipeline(h.journal, grant, service, new AbortController().signal).execute();
  assert.equal(result.status, "completed", result.issues.join());
  const [doc] = h.docs.list();
  assert.equal(prepared, 1);
  assert.equal(reads, 1);
  assert.equal(doc.proposals.length, 1);
  const [p] = doc.proposals;
  assert.equal(p.due, "周五前");
  assert.equal(p.kind, "document");
  assert.ok(p.taskId && !p.target && !p.targetRef);
  const tasks = listTasks(h.journal, [doc]);
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].draftText, "北辰试点月报\n" + progress);
});
