import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
  arrangeBrief,
  briefProjection,
  buildBrief,
  claimNotice,
} from "../packages/context-loom/src/core/Brief.js";
import { iso, hash, type Request, type Services } from "../packages/context-loom/src/core/Contracts.js";
import { briefSnapshot } from "../packages/shared/src/LoomBrief.js";
import { setUp } from "./fixtures/CoreHarness.js";
import { fixtureModel } from "./fixtures/CoreReplay.js";
import { original, samples, workspace } from "./fixtures/CoreSamples.js";
import { writingInputs, writingReplay, writingSamples } from "./fixtures/WritingSamples.js";

const hour = 3600000;
function setup(t: TestContext) {
  const h = setUp(t, [workspace]);
  const auth = h.db.auth;
  h.journal.configure(
    {
      ...auth,
      automaticEngine: auth.engine,
      selection: {
        ...auth.selection,
        automation: { cadence: "manual", events: false, independent: false, notifications: true },
      },
    },
    auth.revision
  );
  const docs = () => h.docs.list();
  const view = () => buildBrief(h.journal, docs(), iso(h.journal.now()));
  const send = () => claimNotice(h.journal, docs(), view().readId);
  const [ask, body] = writingInputs(writingSamples[0]);
  const update = async (v: string, intro = "", name = "要求.md") => {
    const source = original(intro + ask, name, {
      version: hash(v),
      origin: hash("inode", v),
      when: iso(h.journal.now()),
    });
    h.set(workspace, source, original(body, "事实.md"));
    const svc: Services = {
      ...h.service,
      async infer(r: Request) {
        const answer = writingReplay(r);
        if (r.stage === "S1") {
          // A verbatim citation stays unchanged even when moved past an unrelated introduction.
          for (const block of answer.results ?? [])
            for (const claim of block.claims) if (claim.kind === "request") claim.quote = ask;
        }
        return { text: JSON.stringify(answer), reported: fixtureModel };
      },
    };
    const run = await h.run(svc);
    assert.equal(run.status, "completed", run.issues.join());
    assert.equal(docs()[0].proposals[0].kind, "document");
  };
  return { ...h, docsNow: docs, view, send, update };
}
test("Re-saving a workspace request or moving an unchanged quote must not reopen a seen or ignored brief", async (t) => {
  const h = setup(t);
  await h.update("first");
  const first = h.view(),
    snapshot = briefSnapshot(first);
  assert.equal(h.send(), 1);
  arrangeBrief(h.journal, h.docsNow(), { op: "seen", id: first.readId });
  const requested = h.docsNow()[0].proposals[0].request;
  h.advance(4 * hour);
  await h.update("replaced");
  assert.notEqual(h.docsNow()[0].proposals[0].request, requested, "strict request proof must still change");
  assert.notEqual(h.view().id, first.id, "new revision cannot reuse the command snapshot");
  assert.deepEqual(
    arrangeBrief(h.journal, h.docsNow(), { op: "arrange", snapshot, instruction: "第一项按建议处理" })
      .skipped,
    [1]
  );
  assert.equal(h.view().items[0].unread, false);
  assert.equal(h.send(), 0);
  arrangeBrief(h.journal, h.docsNow(), {
    op: "arrange",
    snapshot: briefSnapshot(h.view()),
    instruction: "第一项忽略",
  });
  h.advance(4 * hour);
  await h.update("prefixed", "本页排版调整。\n");
  assert.equal(h.view().items.length, 0);
  assert.equal(h.view().later.length, 1);
  assert.ok(
    briefProjection(h.journal, h.docsNow(), iso(h.journal.now())).withheld.has(h.docsNow()[0].proposals[0].id)
  );
  assert.equal(h.send(), 0);
  await h.update("new", "本页排版调整。\n", "另外一份要求.md");
  assert.equal(h.view().items[0].unread, true);
  assert.equal(h.send(), 1);
  assert.doesNotMatch(JSON.stringify(h.db.meta("brief:v1")), /青藤|排版调整|要求|复核|陈澈/);
});
test("A workspace target receives a new execution seal on resave without alerting again. New facts still reopen the brief", async (t) => {
  const h = setup(t);
  const refresh = async (v: string) => {
    h.set(
      workspace,
      original(samples.pilot, "审批表.md"),
      original(samples.guide, "说明书.md", { version: hash(v) })
    );
    const result = await h.run();
    assert.equal(result.status, "completed", result.issues.join());
  };
  await refresh("original");
  const initial = h.view(),
    d = h.docsNow()[0];
  assert.equal(d.proposals[0].kind, "patch");
  arrangeBrief(h.journal, [d], { op: "seen", id: initial.readId });
  await refresh("new");
  const after = h.docsNow()[0];
  assert.notEqual(after.proposals[0].targetRef, d.proposals[0].targetRef);
  assert.equal(h.view().items[0].unread, false);
  const firstId = h.view().items[0].id;
  for (const key of ["quote", "effective", "subject", "actor", "value", "locator"] as const) {
    const newer = structuredClone(after);
    const e = newer.evidence.find((e) => e.id === newer.proposals[0].targetRef)!;
    e[key] += "已变";
    assert.notEqual(buildBrief(h.journal, [newer], iso(h.journal.now())).items[0].id, firstId, key);
  }
});
