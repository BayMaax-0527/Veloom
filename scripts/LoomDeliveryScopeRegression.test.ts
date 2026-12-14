import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { parseRawMimeMessage } from "../apps/desktop/src/MailClient.js";
import { briefProjection, occupiedProposals } from "../packages/context-loom/src/core/Brief.js";
import { iso, key, type Binding, type Services } from "../packages/context-loom/src/core/Contracts.js";
import { DeliveryJournal } from "../packages/context-loom/src/core/Delivery.js";
import { dayMs, Journal } from "../packages/context-loom/src/core/Journal.js";
import { Pipeline } from "../packages/context-loom/src/core/Pipeline.js";
import type { SourceCoverage } from "../packages/shared/src/LoomCoreTypes.js";
import { task } from "./fixtures/CoreHarness.js";
import { fixtureModel } from "./fixtures/CoreReplay.js";
import { capture, original, page, samples } from "./fixtures/CoreSamples.js";
import { deliverySample } from "./fixtures/DeliveryServices.js";

const minute = 60000;

async function scope(t: TestContext) {
  const f = await deliverySample(t);
  const { h } = f;
  const auth = h.db.auth;
  h.configure([...auth.bindings, capture], { ...auth.selection, captures: true });
  const baseline = await h.run();
  assert.equal(baseline.status, "completed", baseline.issues.join());
  const start = (...bindings: Binding[]) =>
    h.journal.start(fixtureModel, h.db.auth.revision, undefined, {
      focus: bindings.map((b) => b.source),
      trigger: "retry",
    });
  const refresh = async (bindings: Binding[], services: Services = h.service) =>
    new Pipeline(h.journal, start(...bindings), services, new AbortController().signal).execute();
  const other = async () => {
    const when = iso(h.journal.now() - 1000);
    h.set(capture, original(samples.sales, "unrelated", { when, version: key(samples.sales, when) }));
    const result = await refresh([capture]);
    assert.equal(result.status, "completed", result.issues.join());
    assert.deepEqual(
      result.sources?.map((s) => s.source),
      [capture.source]
    );
  };
  return { ...f, start, refresh, other };
}

test("delivery scope: editing a scheduled reply releases the new preview in the brief before the receipt list is opened", async (t) => {
  const { desktop, h, item, issue, edit, writer, events } = await deliverySample(t);
  const previous = item();
  const pending = await issue("draft", minute);
  const view = () => briefProjection(h.journal, h.docs.list(), iso(h.journal.now()));
  assert.ok(view().withheld.has(previous.proposal));
  edit("经核对，本次按确认口径回复。");
  const current = item();
  assert.ok(current.revision > previous.revision);
  assert.equal(current.proposal, previous.proposal);
  assert.ok(!view().withheld.has(current.proposal));
  assert.ok(view().brief.items.some((i) => i.matter === current.id && i.revision === current.revision));
  const next = await desktop.deliveryReview(current);
  assert.equal(next.body, "经核对，本次按确认口径回复。");
  assert.equal((await desktop.deliveryList())[0].status, "changed");
  await assert.rejects(desktop.deliveryReview(previous));
  h.advance(minute);
  assert.equal(writer.current.handle({ op: "prepare", ticket: pending.ticket }).receipt?.status, "changed");
  assert.equal(events.smtpConnections, 0);
  const delivered = await desktop.deliveryIssue({ reviewId: next.reviewId });
  assert.equal(delivered.status, "accepted");
  assert.equal(events.payloads.length, 1);
  assert.equal(parseRawMimeMessage(events.payloads[0], 30000, "complete").textBody, next.body);
});

test("delivery scope: list retires an edited authorization, repeated text does not revive it, other matters stay signed", async (t) => {
  const { desktop, h, item, issue, writer, events } = await deliverySample(t);
  const pending = await issue("draft", minute);
  const other = await issue("patch", minute);
  const previous = item();
  const d = h.docs.get(previous.id)!;
  h.docs.change("edit", { ...task(d.id, d.revision), title: "人工核对", body: d.body });
  h.docs.change("edit", { ...task(d.id, item().revision), title: d.title, body: d.body });
  const list = await desktop.deliveryList();
  assert.equal(list.find((e) => e.ticket === pending.ticket)?.status, "changed");
  assert.equal(list.find((e) => e.ticket === other.ticket)?.status, "authorized");
  const review = await desktop.deliveryReview(item());
  assert.ok(review.item.revision > previous.revision);
  writer.current = new DeliveryJournal(h.journal);
  h.advance(minute);
  assert.equal(writer.current.handle({ op: "prepare", ticket: pending.ticket }).receipt?.status, "changed");
  assert.equal(writer.current.handle({ op: "prepare", ticket: other.ticket }).material?.kind, "patch");
  assert.equal(events.payloads.length, 0);
  assert.equal((await desktop.deliveryList()).length, 2, "an unsigned review cannot become an authorization");
});

test("delivery scope: an edit after claim blocks the old permit and the nonce guards newer revisions", async (t) => {
  const { desktop, h, item, issue, edit, writer, events } = await deliverySample(t);
  const { ticket } = await issue("draft", minute);
  h.advance(minute);
  const prepared = writer.current.handle({ op: "prepare", ticket });
  const proof = { ticket, route: prepared.route!, seal: prepared.material!.seal };
  const nonce = writer.current.handle({ op: "claim", ...proof }).nonce!;
  assert.ok(nonce);
  edit();
  assert.equal((await desktop.deliveryList())[0].status, "changed");
  assert.equal(writer.current.handle({ op: "permit", ...proof, nonce }).nonce, undefined);
  assert.equal(
    writer.current.handle({ op: "finish", ticket, nonce, status: "accepted" }).receipt?.status,
    "changed"
  );
  writer.current = new DeliveryJournal(h.journal);
  assert.ok(occupiedProposals(h.journal).has(key(item().id, item().proposal)));
  await assert.rejects(desktop.deliveryReview(item()), /重复/);
  assert.equal(events.smtpConnections, 0);
});

test("delivery scope: an edit after irreversible submission preserves the original attempt, outcome and readback", async (t) => {
  const { desktop, item, issue, edit, writer, events, hooks } = await deliverySample(t);
  const old = item();
  hooks.before = (cmd) => {
    if (cmd.op !== "finish") return;
    edit();
    assert.equal(writer.current.handle({ op: "list" }).list?.[0].status, "attempting");
  };
  const result = await issue();
  assert.equal(result.status, "accepted");
  assert.deepEqual(result.item, old);
  assert.equal((await desktop.deliveryVerify(result.ticket)).status, "verified");
  await assert.rejects(desktop.deliveryReview(item()), /重复/);
  assert.equal(events.payloads.length, 1);
  assert.match(parseRawMimeMessage(events.payloads[0], 30000, "complete").textBody, /15人/);
});

test("delivery scope: different successful generations for files, inbox and sent are valid after an unrelated capture", async (t) => {
  const { h, inbox, sent, workspace, item, issue, desktop, events, refresh, other } = await scope(t);
  const prior = item();
  h.advance(minute);
  assert.equal((await refresh([inbox, sent])).status, "completed");
  h.advance(minute);
  await other();
  assert.deepEqual(item(), prior);
  const coverage = h.journal.coverage();
  const readAt = (b: Binding) => coverage.find((c) => c.source === b.source)!.until;
  assert.notEqual(readAt(workspace), readAt(inbox));
  assert.equal(readAt(inbox), readAt(sent));
  assert.notEqual(readAt(sent), readAt(capture));
  const result = await issue();
  assert.equal(result.status, "accepted");
  assert.equal((await desktop.deliveryVerify(result.ticket)).status, "verified");
  assert.equal(events.payloads.length, 1);
  assert.ok(events.imap.some((s) => s.startsWith("UID SEARCH HEADER In-Reply-To")));
  assert.ok(!events.imap.some((s) => s.startsWith("UID SEARCH SINCE")));
});

test("delivery scope: a future approval survives unrelated work and restart, followed by one actual loopback submission", async (t) => {
  const { h, issue, desktop, events, writer, other, make, hooks } = await scope(t);
  const signed = await issue("draft", minute);
  h.advance(minute);
  await other();
  assert.equal((await desktop.deliveryList())[0].status, "authorized");
  await desktop.close();
  writer.current = new DeliveryJournal(h.journal);
  const resumed = make();
  const finished = new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("scheduled delivery did not wake")), 5000);
    hooks.changed = () => {
      clearTimeout(timeout);
      resolve();
    };
  });
  resumed.start();
  await finished;
  const [result] = await resumed.deliveryList();
  assert.equal(result.status, "accepted");
  assert.equal(result.ticket, signed.ticket);
  assert.equal(events.payloads.length, 1);
  assert.equal(events.smtpConnections, 1);
  await resumed.close();
});

test("delivery scope: unrelated work in progress or cancelled leaves the exact patch available", async (t) => {
  const { h, item, desktop, issue, start, path, guide, events } = await scope(t);
  const selected = item("patch");
  h.advance(minute);
  start(capture);
  assert.deepEqual((await desktop.deliveryReview(selected)).item, selected);
  h.journal.cancel();
  const result = await issue("patch");
  assert.equal(result.status, "verified");
  assert.equal(readFileSync(path, "utf8"), guide.replace("# 试点流程", "## 试点流程"));
  assert.equal(events.imapConnections, 0);
  assert.equal(events.smtpConnections, 0);
});

test("delivery scope: retained coverage still requires a fresh file match and thread check at execution", async (t) => {
  const { h, item, desktop, events, other, project } = await scope(t);
  const review = await desktop.deliveryReview(item());
  h.advance(minute);
  await other();
  events.sent.push("In-Reply-To: <ask@example.test>\r\n\r\n新回复");
  assert.equal((await desktop.deliveryIssue({ reviewId: review.reviewId })).status, "changed");
  events.sent.length = 0;
  const second = await desktop.deliveryReview(item());
  writeFileSync(join(project.path, "依据.md"), "用户已修订批准依据");
  assert.equal((await desktop.deliveryIssue({ reviewId: second.reviewId })).status, "changed");
  assert.equal(events.smtpConnections, 0);
  assert.ok(events.imapConnections > 0);
});

test("delivery scope: retained proof survives receipt rotation but not eviction of the source run", async (t) => {
  const { h, item, desktop, events, other, start, sent } = await scope(t);
  for (let i = 0; i < 12; i++) {
    start(capture);
    h.journal.cancel();
  }
  await other();
  assert.equal(h.db.sql.prepare("SELECT 1 FROM receipts WHERE source=?").get(sent.source), undefined);
  assert.deepEqual((await desktop.deliveryReview(item())).item, item());
  for (let i = 0; i < 100; i++) {
    start(capture);
    h.journal.cancel();
  }
  await assert.rejects(desktop.deliveryReview(item()));
  assert.equal(events.smtpConnections, 0);
});

for (const failure of ["running", "cancelled", "failed", "partial", "interrupted"] as const) {
  test(
    "delivery scope: required sent-folder run is " +
      failure +
      " and cannot borrow a prior receipt at the same time",
    async (t) => {
      const { h, desktop, events, item, sent, start, other, refresh } = await scope(t);
      if (failure === "partial") {
        const result = await refresh([sent], {
          ...h.service,
          async *read(b, { until }) {
            yield page(b, [], until, { complete: false, gaps: ["已发箱缺页"] });
          },
        });
        assert.equal(result.status, "partial");
      } else {
        const grant = start(sent);
        h.journal.sourceProgress(grant, sent.source, "running");
        h.journal.receive(grant, page(sent, [], grant.asOf), new Set(), "");
        h.journal.sourceProgress(grant, sent.source, "complete", 1);
        if (failure === "failed") h.journal.finish(grant, ["中断"], true);
        if (failure === "cancelled") h.journal.cancel();
        if (failure === "interrupted") new Journal(h.db, h.journal.now);
      }
      if (failure !== "running") await other();
      await assert.rejects(desktop.deliveryReview(item()));
      assert.equal(events.imapConnections, 0);
      assert.equal(events.smtpConnections, 0);
    }
  );
}

test("delivery scope: an unrelated refresh cannot renew a previous grant or extend the age of the original", async (t) => {
  const { h, item, desktop, events, other } = await scope(t);
  const auth = h.db.auth;
  h.journal.configure(
    {
      ...auth,
      selection: {
        ...auth.selection,
        automation: { notifications: false, independent: false, events: false, cadence: "manual" },
      },
    },
    auth.revision
  );
  await other();
  await assert.rejects(desktop.deliveryReview(item()));
  assert.equal((await h.run()).status, "completed");
  await desktop.deliveryReview(item());
  h.advance(29 * dayMs);
  await other();
  await assert.rejects(desktop.deliveryReview(item()), /时窗/);
  assert.equal(events.smtpConnections, 0);
});

test("delivery scope: inconsistent coverage, missing page proof and unprocessed or stale originals block approval", async (t) => {
  const { h, item, desktop, workspace, sent, events } = await scope(t);
  const { db } = h;
  const original = db.get<SourceCoverage>("SELECT data FROM coverage WHERE id=?", sent.source)!;
  for (const update of [
    { status: "partial" },
    { next: "next" },
    { gaps: ["未完成"] },
    { until: iso(h.journal.now() + minute) },
    { from: iso(h.journal.now() - minute) },
    { fingerprint: "0".repeat(64) },
    { received: 1 },
  ]) {
    db.run("UPDATE coverage SET data=? WHERE id=?", JSON.stringify({ ...original, ...update }), sent.source);
    await assert.rejects(desktop.deliveryReview(item()), /核对|时窗|更新/, JSON.stringify(update));
  }
  db.run("UPDATE coverage SET data=? WHERE id=?", JSON.stringify(original), sent.source);
  await desktop.deliveryReview(item());
  db.run("UPDATE originals SET seen=seen-1 WHERE source=? AND object='要求.md'", workspace.source);
  await assert.rejects(desktop.deliveryReview(item()));
  db.run("UPDATE originals SET seen=seen+1 WHERE source=? AND object='要求.md'", workspace.source);
  db.run(
    "UPDATE blocks SET result=NULL WHERE parent IN (SELECT id FROM originals WHERE source=?)",
    workspace.source
  );
  await assert.rejects(desktop.deliveryReview(item()));
  assert.equal((await h.run()).status, "completed");
  await desktop.deliveryReview(item());
  db.run("DELETE FROM receipts WHERE source=?", sent.source);
  await assert.rejects(desktop.deliveryReview(item()));
  assert.equal(events.imapConnections, 0);
  assert.equal(events.smtpConnections, 0);
});

test("delivery scope: only independent failed sources can be omitted from the proof", async (t) => {
  const { h, desktop, events, issue } = await scope(t);
  const result = await h.run({
    ...h.service,
    async *read(binding, opts) {
      if (binding.source === capture.source) throw new Error("无关来源离线");
      yield* h.service.read(binding, opts);
    },
  });
  assert.equal(result.status, "partial");
  assert.equal(result.sources?.find((s) => s.source === capture.source)?.status, "failed");
  const receipt = await issue();
  assert.equal(receipt.status, "accepted");
  assert.equal((await desktop.deliveryVerify(receipt.ticket)).status, "verified");
  assert.equal(events.payloads.length, 1);
});

for (const unrelated of [true, false]) {
  test(
    "delivery scope: SMTP DATA waits for final proof after a concurrent " +
      (unrelated ? "unrelated refresh" : "failed sent-folder read"),
    async (t) => {
      const { h, desktop, events, other, refresh, issue, item, sent } = await scope(t);
      let completed = false;
      events.onData = async () => {
        h.advance(1000);
        if (unrelated) await other();
        else {
          const result = await refresh([sent], {
            ...h.service,
            async *read(b, { until }) {
              yield page(b, [], until, { complete: false, gaps: ["未取得最后一页"] });
            },
          });
          assert.equal(result.status, "partial");
        }
        completed = true;
      };
      const receipt = await issue();
      assert.ok(completed);
      assert.equal(receipt.status, unrelated ? "accepted" : "changed");
      assert.equal(events.payloads.length, unrelated ? 1 : 0);
      assert.equal(events.smtpConnections, 1);
      if (!unrelated) {
        assert.equal((await h.run()).status, "completed");
        await assert.rejects(desktop.deliveryReview(item()), /重复/);
        assert.equal((await desktop.deliveryList())[0].status, "changed");
        assert.equal(events.payloads.length, 0);
      }
    }
  );
}
