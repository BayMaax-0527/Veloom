import assert from "node:assert/strict";
import test from "node:test";
import { parseRawMimeMessage } from "../apps/desktop/src/MailClient.js";
import { briefProjection, occupiedProposals } from "../packages/context-loom/src/core/Brief.js";
import { iso, key } from "../packages/context-loom/src/core/Contracts.js";
import { DeliveryJournal } from "../packages/context-loom/src/core/Delivery.js";
import { candidates } from "../packages/ui/src/components/CoreDeliveryReviewParts.js";
import { task } from "./fixtures/CoreHarness.js";
import { deliverySample } from "./fixtures/DeliveryServices.js";

const revised = "经重新核对，本批仅计已确认的正式成员。";
const beforeStop = "这是正在提交时修改的文字。";

for (const cause of ["change", "revoke", "expire", "interrupted"] as const) {
  test(
    "A confirmed pre-permit stop requires a subsequent distinct human draft and a fresh signature: " + cause,
    async (t) => {
      const { desktop, item, h, hooks, events, edit, issue, writer, confirms } = await deliverySample(t);
      const initial = item();
      const busy = () => occupiedProposals(h.journal).has(key(initial.id, initial.proposal));
      const selectable = async () =>
        candidates(h.docs.get(initial.id)!, await desktop.deliveryList()).some(
          (p) => p.id === initial.proposal
        );
      const review = await desktop.deliveryReview(initial);
      const first = review.body;
      const stale = await desktop.deliveryReview(initial);
      if (cause === "change")
        hooks.before = (cmd) => {
          if (cmd.op === "permit") edit(beforeStop);
        };
      if (cause === "revoke")
        events.onData = async () => {
          await desktop.deliveryRevoke((await desktop.deliveryList())[0].ticket);
        };
      if (cause === "expire")
        events.onData = async () => {
          h.advance(660000);
        };
      if (cause === "interrupted")
        events.onData = async () => {
          throw new Error("before 354");
        };
      const receipt = await desktop.deliveryIssue({ reviewId: review.reviewId });
      assert.equal(
        receipt.status,
        { change: "changed", revoke: "revoked", expire: "expired", interrupted: "rejected" }[cause]
      );
      const attempt = h.db.meta<{ nonce: string; submitted?: boolean }>("delivery:" + receipt.ticket)!;
      assert.ok(attempt.nonce);
      assert.ok(!attempt.submitted);
      assert.equal(events.payloads.length, 0);
      hooks.before = undefined;
      events.onData = async () => {};
      writer.current = new DeliveryJournal(h.journal);
      assert.ok(busy(), "the in-flight edit itself is not sufficient");
      await assert.rejects(desktop.deliveryReview(item()), /重复/);
      await assert.rejects(desktop.deliveryIssue({ reviewId: stale.reviewId }));
      const d = h.docs.get(initial.id)!;
      h.docs.change("edit", { ...task(d.id, d.revision), title: "人改标题不是改正文", body: d.body });
      await assert.rejects(desktop.deliveryReview(item()), /重复/);
      edit(first);
      await assert.rejects(desktop.deliveryReview(item()), /重复/);
      edit(first + "   ");
      await assert.rejects(desktop.deliveryReview(item()), /重复/);
      if (cause === "change") {
        edit(beforeStop);
        await assert.rejects(desktop.deliveryReview(item()), /重复/);
      }
      assert.ok(busy());
      edit(revised);
      const newItem = item();
      assert.ok(newItem.revision > initial.revision);
      assert.equal(
        busy(),
        false,
        "an already closed, demonstrably unsent attempt cannot lock out a new draft"
      );
      assert.ok(
        briefProjection(h.journal, h.docs.list(), iso(h.journal.now())).brief.items.some(
          (row) => row.matter === initial.id && row.revision === newItem.revision
        )
      );
      assert.equal(await selectable(), true);
      const next = await desktop.deliveryReview(newItem);
      assert.equal(next.body, revised);
      assert.equal(confirms.length, 1);
      assert.equal(events.payloads.length, 0);
      assert.equal(
        writer.current.handle({
          op: "permit",
          ticket: receipt.ticket,
          nonce: attempt.nonce,
          seal: "",
          route: "",
        }).nonce,
        undefined
      );
      assert.equal(
        writer.current.handle({
          op: "finish",
          ticket: receipt.ticket,
          nonce: attempt.nonce,
          status: "accepted",
        }).receipt?.status,
        receipt.status
      );
      const result = await desktop.deliveryIssue({ reviewId: next.reviewId });
      assert.equal(result.status, "accepted");
      assert.notEqual(result.ticket, receipt.ticket);
      assert.equal(confirms.length, 2);
      assert.equal(confirms[1].body, revised);
      assert.equal(events.payloads.length, 1);
      assert.equal(parseRawMimeMessage(events.payloads[0], 30000, "complete").textBody, revised);
      assert.equal(await selectable(), false);
      assert.ok(busy());
      assert.equal((await desktop.deliveryList()).length, 2);
      assert.doesNotMatch(
        JSON.stringify(await desktop.deliveryList()),
        /已确认的正式成员|example\.test|这是正在提交/
      );
      edit("发送后再改不得投递");
      await assert.rejects(issue(), /重复/);
      assert.equal(events.payloads.length, 1);
    }
  );
}

for (const response of ["", "550 refused\r\n"]) {
  test(
    "An ambiguous result or explicit rejection after DATA cannot be unlocked by an edit " +
      response.slice(0, 3),
    async (t) => {
      const { desktop, item, h, events, edit, issue, writer } = await deliverySample(t);
      events.response = response;
      const r = await issue();
      assert.equal(r.status, response ? "rejected" : "unknown");
      const e = h.db.meta<{ submitted?: boolean }>("delivery:" + r.ticket)!;
      assert.equal(e.submitted, true);
      edit(revised);
      writer.current = new DeliveryJournal(h.journal);
      await assert.rejects(desktop.deliveryReview(item()), /重复/);
      assert.ok(occupiedProposals(h.journal).has(key(item().id, item().proposal)));
      assert.equal(candidates(h.docs.get(item().id)!, await desktop.deliveryList()).length, 0);
      assert.equal(events.payloads.length, 1);
    }
  );
}
