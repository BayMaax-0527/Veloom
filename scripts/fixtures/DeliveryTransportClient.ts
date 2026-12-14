import { test } from "node:test";
import assert from "node:assert/strict";
import { lookup } from "node:dns/promises";
import { mailBinding } from "../../apps/desktop/src/CoreMail.js";
import { iso } from "../../packages/context-loom/src/core/Contracts.js";
import { deliverySample } from "./DeliveryServices.js";
import type { TransportSetup } from "./DeliveryTransportServer.js";

// Started as a separate process because Node loads extra public CA certificates at startup.
// Never accept a hostname, account, password, authorization or payload from the caller.
test("isolated TLS client", async (t) => {
  const { scenario, imap, smtp } = JSON.parse(process.env.VELOOM_TEST_TRANSPORT!) as TransportSetup;
  for (const port of [imap, smtp]) assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);
  const addresses = await lookup("localhost", { all: true });
  assert.ok(addresses.some((v) => v.address === "127.0.0.1"));
  assert.ok(addresses.every((v) => v.address === "::1" || v.address === "127.0.0.1"));
  const { h, workspace, inbox, account, desktop, item } = await deliverySample(t);
  const originals = h.sources.get(inbox.source)!;
  assert.equal(originals.length, 1);
  Object.assign(account, {
    smtpHost: scenario.endsWith("-ip") ? "127.0.0.1" : "localhost",
    smtpPort: smtp,
    smtpTls: ![
      "upgrade",
      "upgrade-ip",
      "untrusted-ip",
      "wrong-host-ip",
      "untrusted-upgrade",
      "no-upgrade",
    ].includes(scenario),
    imapHost: "localhost",
    imapPort: imap,
    imapTls: true,
  });
  const current = mailBinding(account, "mail"),
    sent = mailBinding(account, "sent");
  h.configure([workspace, current, sent], h.db.auth.selection);
  // Seed only the same synthetic original, under the TLS endpoint's binding.
  // Both external reads made by delivery must still obtain it over actual TLS.
  h.set(current, ...originals);
  h.set(sent);
  assert.equal((await h.run()).status, "completed");
  const selection = item();
  const view = await desktop.deliveryReview(selection);
  const row = await desktop.deliveryIssue({
    reviewId: view.reviewId,
    ...(scenario === "timed-out" ? { expiresAt: iso(h.journal.now() + 2000) } : {}),
  });
  const result = { status: row.status, after: row.status, refusedRead: false, blockedReplay: false };
  if (row.status === "accepted" || row.status === "unknown") {
    try {
      await desktop.deliveryVerify(row.ticket);
    } catch {
      result.refusedRead = true;
    }
    result.after = (await desktop.deliveryList())[0].status;
  }
  if (row.status !== "changed") {
    try {
      await desktop.deliveryReview(selection);
    } catch {
      result.blockedReplay = true;
    }
  }
  console.log("TLS_RESULT " + JSON.stringify(result));
});
