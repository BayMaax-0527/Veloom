import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { deliverySample } from "./fixtures/DeliveryServices.js";
import { iso } from "../packages/context-loom/src/core/Contracts.js";
import { controlPulse } from "../packages/context-loom/src/core/Pulse.js";
import { setUp } from "./fixtures/CoreHarness.js";

test("A paused background does not run scheduled deliveries on wake. Resume checks the existing window exactly once", async (t) => {
  const { desktop, issue, events, h, hooks, item } = await deliverySample(t);
  const ticket = await issue("draft", 60000);
  h.advance(60000);
  desktop.start();
  desktop.suspend();
  await wait(15);
  assert.equal(events.smtpConnections, 0);
  assert.equal((await desktop.deliveryList())[0].status, "authorized");
  await assert.rejects(desktop.deliveryReview(item()), /暂停/);
  const done = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("scheduled window did not resume")), 3000);
    hooks.changed = () => {
      clearTimeout(timer);
      resolve();
    };
  });
  desktop.start();
  desktop.start();
  await done;
  const [result] = await desktop.deliveryList();
  assert.equal(result.ticket, ticket.ticket);
  assert.equal(result.status, "accepted");
  assert.equal(events.payloads.length, 1);
});

test("Suspension invalidates open reviews, permits explicit revoke and never revives an expired authorization", async (t) => {
  for (const action of ["expire", "revoke", "review"] as const) {
    const { desktop, issue, events, h, item } = await deliverySample(t);
    if (action === "review") {
      const before = await desktop.deliveryReview(item());
      desktop.suspend();
      desktop.start();
      await assert.rejects(desktop.deliveryIssue({ reviewId: before.reviewId }), /重新打开/);
    } else {
      const old = await issue("draft", 60000);
      desktop.suspend();
      if (action === "revoke") await desktop.deliveryRevoke(old.ticket);
      h.advance(3600_000);
      desktop.start();
      await wait(10);
      assert.equal((await desktop.deliveryList())[0].status, action === "revoke" ? "revoked" : "expired");
    }
    assert.equal(events.smtpConnections, 0);
    await desktop.close();
  }
});

test("The user pause is durable, reports its deadline and ends at the exact boundary", (t) => {
  const h = setUp(t);
  const auth = h.db.auth;
  const settings = {
    ...auth.selection,
    automation: { independent: true, cadence: "daily" as const, events: false, notifications: false },
  };
  const { revision } = h.journal.configure(
    { ...auth, selection: settings, automaticEngine: auth.engine },
    auth.revision
  );
  const plan = (op: "pause" | "view") => controlPulse(h.journal, { op, revision }).status;
  assert.equal(plan("view").running, true);
  const paused = plan("pause");
  assert.equal(paused.running, false);
  assert.equal(paused.independent, true);
  assert.equal(paused.pausedUntil, iso(h.journal.now() + 3600_000));
  h.advance(3599_999);
  assert.equal(plan("view").running, false);
  h.advance(1);
  assert.equal(plan("view").running, true);
  assert.equal(plan("view").pausedUntil, undefined);
});
