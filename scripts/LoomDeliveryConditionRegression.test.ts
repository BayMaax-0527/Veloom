import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deliverySample } from "./fixtures/DeliveryServices.js";
import { iso } from "../packages/context-loom/src/core/Contracts.js";

const status = "lead@example.test 未提交人才盘点名单。";
const body = "请补交人才盘点名单。";
for (const mode of ["pending", "completed", "missing", "expired"] as const) {
  test("Scheduled reply requires affirmative evidence at dispatch · " + mode, async (t) => {
    const { desktop, h, events, hooks, item, edit, project } = await deliverySample(t, [], false, status);
    edit(body);
    const view = await desktop.deliveryReview(item());
    assert.equal(view.pendingSubject, "人才盘点名单");
    hooks.confirm = async (_review, window) => window.onlyIfPending === true;
    const notBefore = iso(h.journal.now() + 60000);
    const receipt = await desktop.deliveryIssue({ notBefore, reviewId: view.reviewId, onlyIfPending: true });
    assert.equal(receipt.pendingSubject, view.pendingSubject);
    assert.equal(receipt.status, "authorized");
    assert.equal(events.smtpConnections, 0);
    const path = join(project.path, "依据.md");
    if (mode === "completed" || mode === "missing") {
      const text = readFileSync(path, "utf8").replace(
        status,
        mode === "completed" ? status.replace("未提交", "已提交") : ""
      );
      writeFileSync(path, text);
    }
    h.advance(mode === "expired" ? 720000 : 60000);
    desktop.start();
    for (let i = 0; i < 100; i++) {
      const [r] = await desktop.deliveryList();
      if (r.status !== "authorized" && r.status !== "attempting") break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const [result] = await desktop.deliveryList();
    assert.equal(result.status, mode === "pending" ? "accepted" : mode === "expired" ? "expired" : "changed");
    assert.equal(events.payloads.length, mode === "pending" ? 1 : 0);
    await desktop.close();
  });
}
test("A renderer cannot attach a condition to a different recipient, a missing row or an immediate send", async (t) => {
  const { desktop, h, item, edit, events } = await deliverySample(
    t,
    [],
    false,
    status.replace("lead@", "another@")
  );
  edit(body);
  const view = await desktop.deliveryReview(item());
  assert.equal(view.pendingSubject, undefined);
  await assert.rejects(
    desktop.deliveryIssue({
      reviewId: view.reviewId,
      onlyIfPending: true,
      notBefore: iso(h.journal.now() + 60000),
    })
  );
  const immediate = await desktop.deliveryReview(item());
  await assert.rejects(desktop.deliveryIssue({ reviewId: immediate.reviewId, onlyIfPending: true }));
  assert.equal(events.smtpConnections, 0);
});
