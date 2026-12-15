import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { iso, type Services } from "../packages/context-loom/src/core/Contracts.js";
import { changeMemory, memoryView } from "../packages/context-loom/src/core/Memory.js";
import { dayMs, Journal } from "../packages/context-loom/src/core/Journal.js";
import { makeSnapshot } from "../packages/context-loom/src/core/Snapshot.js";
import { Pipeline } from "../packages/context-loom/src/core/Pipeline.js";
import { CoreRecheck } from "../packages/ui/src/components/CoreRecheck.js";
import { fixtureModel } from "./fixtures/CoreReplay.js";
import { letter, names, setUp, task } from "./fixtures/CoreHarness.js";
import { mailbox, workspace, samples, original } from "./fixtures/CoreSamples.js";

const note = "本批只统计正式成员，候补单独列出。";
async function scene(t: TestContext) {
  const h = setUp(t);
  const { journal, db, docs } = h;
  h.set(mailbox, letter(), letter(samples.pilot, "pilot"));
  h.set(workspace, ...names(), original(samples.guide, "说明书.md"));
  const initial = await h.run();
  assert.equal(initial.status, "completed", initial.issues.join(" "));
  assert.equal(h.docs.list().length, 2);
  const current = () => docs.list().find((d) => d.topic === "人才盘点")!;
  const other = () => docs.list().find((d) => d.topic === "北辰试点")!;
  const baseline = other();
  const services: Services = {
    ...h.service,
    async *read() {
      assert.fail("a local recheck cannot read any source");
    },
    async lookback() {
      assert.fail("a local recheck cannot call a historic connector");
    },
    async infer(request, signal) {
      assert.notEqual(request.stage, "S1");
      assert.doesNotMatch(request.input, /北辰|试点流程|说明书/);
      return h.service.infer(request, signal);
    },
  };
  const proof = () => ({
    generation: db.meta<number>("generation"),
    coverage: journal.coverage(),
    read: journal.lastRead(),
    receipts: db.sql.prepare("SELECT id,data FROM receipts ORDER BY id").all(),
    originals: db.sql.prepare("SELECT id,seen,active FROM originals ORDER BY id").all(),
    deferred: db.sql.prepare("SELECT * FROM meta WHERE id GLOB 'pulse*' OR id GLOB 'lookback*'").all(),
    delivery: db.sql.prepare("SELECT * FROM meta WHERE id GLOB 'delivery:*'").all(),
  });
  const start = () => {
    const item = current().recheck;
    assert.ok(item);
    return item;
  };
  const recalc = async (recheck = start(), svc = services, j = journal) => {
    const g = j.start(fixtureModel, db.auth.revision, undefined, { trigger: "retry", focus: [], recheck });
    return new Pipeline(j, g, svc, new AbortController().signal).execute();
  };
  const record = (text = note) =>
    changeMemory(journal, { ...task(current().id, current().revision), kind: "correction", text });
  h.service.calls.length = 0;
  h.advance(120000);
  return { ...h, services, initial, current, other, proof, baseline, recalc, record, start };
}

test("A correction and undo reconsider only one sealed matter, retaining the original as-of time and unrelated preview", async (t) => {
  const h = await scene(t);
  const first = h.proof();
  h.record();
  assert.equal(h.current().status, "pending");
  assert.equal(h.service.calls.length, 0);
  assert.equal(h.start().readAt, h.initial.startedAt);
  const html = renderToStaticMarkup(
    createElement(CoreRecheck, { doc: h.current(), disabled: false, onRefresh: async () => {} })
  );
  assert.match(html, /只核对这一项/);
  assert.match(html, /已读材料/);
  const pending = h.start();
  const result = await h.recalc();
  assert.equal(result.status, "completed", result.issues.join());
  assert.equal(h.current().status, "current");
  assert.equal(h.current().recheck, undefined);
  assert.deepEqual(h.other(), h.baseline);
  assert.deepEqual(h.proof(), first);
  assert.match(h.service.calls.find((r) => r.stage === "S2")!.input, /只统计正式成员/);
  assert.ok(result.calls.every((c) => c.stage === "S2" || c.stage === "S3" || c.stage === "S4"));
  const count = h.service.calls.length;
  assert.equal((await h.recalc(pending)).status, "failed");
  assert.equal(h.service.calls.length, count);
  const [entry] = memoryView(h.journal, h.current());
  h.advance(1000);
  changeMemory(h.journal, { ...task(h.current().id, h.current().revision), kind: "undo", entry: entry.id });
  const undo = await h.recalc();
  assert.equal(undo.status, "completed", undo.issues.join());
  assert.deepEqual(h.proof(), first);
  assert.deepEqual(h.other(), h.baseline);
  assert.equal(h.current().proposals.at(0)?.kind, "decision");
  assert.deepEqual(memoryView(h.journal, h.current()), []);
});

test("A saved decision can prepare its own draft after a restart without re-reading or aging the mailbox", async (t) => {
  const h = await scene(t);
  const before = h.proof();
  h.decision();
  const target = h.start();
  const restarted = new Journal(h.db, h.journal.now);
  const result = await h.recalc(target, h.services, restarted);
  assert.equal(result.status, "completed", result.issues.join());
  const draft = h.current().proposals.find((p) => p.kind === "draft");
  assert.equal(draft?.state, "preview");
  assert.ok(draft?.body);
  assert.ok(h.service.calls.some((c) => c.stage === "S4"));
  assert.deepEqual(h.proof(), before);
  assert.deepEqual(h.other(), h.baseline);
  assert.equal(h.journal.visibleProgress()?.runId, h.initial.runId);
  const again = await h.run();
  assert.equal(again.status, "completed");
  assert.equal(again.calls.length, 0);
});

for (const change of [
  "head",
  "unauthorized",
  "missing receipt",
  "missing block",
  "wrong clock",
  "age",
  "withdraw",
  "other target",
] as const) {
  test("A local check fails closed without inference on " + change, async (t) => {
    const h = await scene(t);
    h.record();
    const pin = h.start();
    if (change === "head") h.record("改回上次口径。");
    if (change === "unauthorized") pin.scope++;
    if (change === "missing receipt") h.db.run("DELETE FROM receipts WHERE source=?", mailbox.source);
    if (change === "missing block")
      h.db.run(
        "UPDATE blocks SET result=NULL WHERE parent IN (SELECT id FROM originals WHERE source=?)",
        workspace.source
      );
    if (change === "wrong clock") pin.readAt = iso(h.journal.now());
    if (change === "age") h.advance(8 * dayMs);
    if (change === "withdraw") h.configure([workspace]);
    if (change === "other target") pin.id = h.other().id;
    const before = h.proof();
    if (change === "unauthorized" || change === "withdraw") await assert.rejects(h.recalc(pin));
    else assert.equal((await h.recalc(pin)).status, "failed");
    assert.equal(h.service.calls.length, 0);
    assert.deepEqual(h.proof(), before);
    assert.notEqual(h.current()?.status, "current");
  });
}

for (const disruption of ["cancel", "edit", "malformed", "failed", "scope"] as const) {
  test(
    "Local recheck preserves owner work on " + disruption + " and cannot publish a late result",
    async (t) => {
      const h = await scene(t);
      h.record();
      const first = h.proof();
      let changed = false;
      const r = await h.recalc(h.start(), {
        ...h.services,
        async infer(request, signal) {
          if (!changed) {
            changed = true;
            if (disruption === "cancel") h.journal.cancel();
            if (disruption === "edit") h.record("更正到其中一项具体事实。");
            if (disruption === "scope") h.configure([workspace]);
          }
          if (disruption === "malformed") return { text: "{}", reported: fixtureModel };
          if (disruption === "failed") throw new Error("HTTP 403");
          return h.services.infer(request, signal);
        },
      });
      assert.ok(changed);
      assert.notEqual(r.status, "completed");
      assert.notEqual(h.current()?.status, "current");
      if (disruption !== "scope") {
        assert.deepEqual(h.proof(), first);
        assert.equal(h.journal.latest()?.runId, h.initial.runId);
        const retry = await h.recalc();
        assert.equal(retry.status, "completed", retry.issues.join());
        assert.deepEqual(h.other(), h.baseline);
      }
    }
  );
}

test("A withdrawal keeps the owner's previous review text in history and backup, without a new live draft", async (t) => {
  const h = await scene(t);
  h.decision();
  const first = await h.recalc();
  assert.equal(first.status, "completed", first.issues.join());
  const d = h.current();
  const draft = d.proposals.find((p) => p.kind === "draft")!;
  const text = "人工复核的待审文本，未获许可不能发送。";
  const edited = h.docs.change("preview", { ...task(d.id, d.revision), body: text, proposal: draft.id });
  h.record("这个要求有误，先不回复。");
  const result = await h.recalc(h.start(), {
    ...h.services,
    async infer(request, signal) {
      if (request.stage === "S3") {
        const refs = JSON.parse(request.input).facts.map((f: { n: number }) => f.n);
        return {
          text: JSON.stringify({ refs, conclusion: "此项暂缓。", actions: [], reasons: ["本人要求暂缓。"] }),
          reported: fixtureModel,
        };
      }
      return h.services.infer(request, signal);
    },
  });
  assert.equal(result.status, "completed", result.issues.join());
  assert.deepEqual(h.current().proposals, []);
  assert.equal(h.docs.history(d.id).find((v) => v.revision === edited.revision)?.editedPreview?.body, text);
  const backup = makeSnapshot(h.db);
  assert.ok(
    backup.data.entries.find((e) => e.id === d.id)?.history.some((v) => v.editedPreview?.body === text)
  );
  assert.equal(h.proof().delivery.length, 0);
  assert.deepEqual(h.other(), h.baseline);
});

for (const problem of [
  "content after citation",
  "mail flags",
  "locator index",
  "receipt membership",
  "block identity",
  "partial extraction",
  "unbound section",
  "hidden note",
  "historical time",
] as const) {
  test("A saved check verifies " + problem + " before dispatch", async (t) => {
    const h = await scene(t);
    h.record();
    const recheck = h.start();
    const mail = h.docs.get(recheck.id)!.evidence.find((e) => e.source === mailbox.source)!.origin;
    if (problem === "content after citation")
      h.db.run(
        "UPDATE originals SET data=json_set(data,'$.text',json_extract(data,'$.text')||'私有标记') WHERE id=?",
        mail
      );
    if (problem === "mail flags")
      h.db.run("UPDATE originals SET data=json_set(data,'$.mail.direct',json('false')) WHERE id=?", mail);
    if (problem === "locator index") h.db.run("UPDATE originals SET object='changed' WHERE id=?", mail);
    if (problem === "receipt membership")
      h.db.run(
        "UPDATE receipts SET data=json_set(data,'$.ids[0]','different') WHERE source=?",
        mailbox.source
      );
    if (problem === "block identity") h.db.run("UPDATE blocks SET id='other' WHERE parent=?", mail);
    if (problem === "partial extraction")
      h.db.run("UPDATE blocks SET result=json_set(result,'$.status','unclear') WHERE parent=?", mail);
    if (problem === "unbound section" || problem === "hidden note") {
      const extra = { id: "extra", text: "私有标记", human: true, refs: [] };
      h.db.run(
        "UPDATE revisions SET data=json_insert(data,'$.sections[#]',json(?)) WHERE matter=? AND revision=?",
        JSON.stringify(extra),
        recheck.id,
        recheck.revision
      );
      if (problem === "hidden note") {
        h.db.run(
          "UPDATE revisions SET data=json_set(data,'$.body',json_extract(data,'$.body')||?) WHERE matter=? AND revision=?",
          "\n\n私有标记",
          recheck.id,
          recheck.revision
        );
      }
    }
    const grant = h.journal.start(
      fixtureModel,
      h.db.auth.revision,
      problem === "historical time" ? recheck.readAt : undefined,
      { trigger: "retry", focus: [], recheck }
    );
    const result = await new Pipeline(h.journal, grant, h.services, new AbortController().signal).execute();
    assert.equal(h.service.calls.length, 0);
    assert.equal(result.status, "failed", result.issues.join());
    assert.equal(h.current().status, "pending");
  });
}

for (const change of [
  "correction before dispatch",
  "preference",
  "no longer recent",
  "owner changed before retry",
  "scope",
] as const) {
  test("A local check revalidates at every dispatch and isolates cancellation on " + change, async (t) => {
    const h = await scene(t);
    h.record();
    const pin = h.start();
    if (change === "no longer recent") h.advance(Date.parse(pin.readAt) + 7 * dayMs - 100 - h.journal.now());
    let attempts = 0,
      checks = 0;
    const result = await h.recalc(pin, {
      ...h.services,
      async check(signal) {
        if (++checks === 2 && change === "correction before dispatch") h.record("调整本人口径。");
        await h.services.check(signal);
      },
      async infer(request, signal) {
        attempts++;
        if (change === "scope") {
          if (attempts === 1) throw new Error("不该被看到的诊断");
          h.configure([workspace]);
        }
        if (attempts === 1) {
          if (change === "preference")
            changeMemory(h.journal, { ...task(pin.id, pin.revision), kind: "preference", text: "先列风险" });
          if (change === "no longer recent") h.advance(1000);
          if (change === "owner changed before retry") h.record("调整本人口径。");
          return { text: "{}", reported: fixtureModel };
        }
        return h.services.infer(request, signal);
      },
    });
    assert.equal(attempts, change === "scope" ? 2 : change === "correction before dispatch" ? 0 : 1);
    assert.notEqual(result.status, "completed");
    if (change === "scope") {
      assert.equal(result.status, "cancelled");
      assert.deepEqual(result.calls, []);
      assert.doesNotMatch(JSON.stringify(result), /不该被看到/);
    } else if (change !== "no longer recent") {
      const next = await h.recalc();
      assert.equal(next.status, "completed", next.issues.join());
      assert.deepEqual(h.other(), h.baseline);
    }
  });
}

test("Saving the owner's wording after a correction replaces only that check and keeps its original expiry", async (t) => {
  const h = await scene(t);
  h.record();
  const pin = h.start();
  const d = h.current();
  h.advance(3600_000);
  h.docs.change("edit", {
    ...task(d.id, d.revision),
    title: "我的人才盘点",
    body: d.body + "\n\n只看本期汇总。",
  });
  assert.equal((await h.recalc(pin)).status, "failed");
  const next = h.start();
  assert.equal(next.readAt, pin.readAt);
  assert.ok(next.revision > pin.revision);
  const result = await h.recalc();
  assert.equal(result.status, "completed", result.issues.join());
  assert.equal(h.current().title, "我的人才盘点");
  assert.match(h.current().body, /只看本期汇总/);
  assert.deepEqual(h.other(), h.baseline);
});

test("A heading adjustment asks for the selected heading without attaching other paragraphs of the file", async (t) => {
  const h = setUp(t);
  h.set(mailbox, letter(samples.pilot, "pilot"));
  h.set(workspace, original(samples.guide + "\n\n另外一项私有记录。", "说明书.md"));
  const result = await h.run();
  assert.equal(result.status, "completed", result.issues.join());
  const patch = h.service.calls.find((r) => r.stage === "S4")!;
  assert.ok(patch);
  assert.equal(JSON.parse(patch.input).original, "# 试点流程");
  assert.doesNotMatch(patch.input, /另外一项私有记录/);
});
