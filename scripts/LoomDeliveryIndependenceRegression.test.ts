import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { parseRawMimeMessage } from "../apps/desktop/src/MailClient.js";
import { occupiedProposals } from "../packages/context-loom/src/core/Brief.js";
import { iso, key } from "../packages/context-loom/src/core/Contracts.js";
import { DeliveryJournal } from "../packages/context-loom/src/core/Delivery.js";
import { projectActivePreviews } from "../packages/context-loom/src/core/DeliveryProjection.js";
import { changeMemory } from "../packages/context-loom/src/core/Memory.js";
import { task } from "./fixtures/CoreHarness.js";
import { deliverySample } from "./fixtures/DeliveryServices.js";

const minute = 60000;

async function scheduled(t: TestContext, headers: string[] = []) {
  const sample = await deliverySample(t, headers, true);
  const { h, item, desktop } = sample;
  const selected = item();
  const document = () => h.docs.get(selected.id)!;
  const drafts = document().proposals.filter((p) => p.kind === "draft");
  assert.equal(drafts.length, 2);
  const views = await Promise.all(drafts.map((p) => desktop.deliveryReview({ ...selected, proposal: p.id })));
  assert.notEqual(views[0].target, views[1].target);
  assert.notEqual(views[0].thread, views[1].thread);
  const reviewIds = views.map((v) => v.reviewId);
  const rows = await desktop.deliveryBatch({ reviewIds, notBefore: iso(h.journal.now() + minute) });
  assert.deepEqual(
    rows.map((r) => r.receipt?.status),
    ["authorized", "authorized"]
  );
  const tickets = rows.map((r) => r.receipt!.ticket);
  const list = async () => {
    const all = await desktop.deliveryList();
    return tickets.map((ticket) => all.find((r) => r.ticket === ticket)!);
  };
  const statuses = async () => (await list()).map((r) => r.status);
  const change = (index: number, body: string) =>
    h.docs.change("preview", {
      ...task(selected.id, document().revision),
      proposal: drafts[index].id,
      body,
    });
  return { ...sample, document, drafts, views, tickets, list, statuses, change };
}

test("A scheduled pair keeps only the untouched independent authorization across edits and writer restart", async (t) => {
  const { desktop, events, writer, h, edit, views, tickets, statuses, list, make, hooks, document, drafts } =
    await scheduled(t);
  const [a, b] = views;
  edit("只修改第一封的第一版。");
  edit("只修改第一封的第二版。");
  const busy = occupiedProposals(h.journal);
  assert.ok(!busy.has(key(a.item.id, a.item.proposal)));
  assert.ok(busy.has(key(b.item.id, b.item.proposal)));
  assert.deepEqual(await statuses(), ["changed", "authorized"]);
  assert.deepEqual(
    (await list()).map((r) => r.matchingRevision),
    [undefined, document().revision]
  );
  assert.equal(events.smtpConnections, 0);
  await assert.rejects(desktop.deliveryReview(b.item));
  await assert.rejects(desktop.deliveryReview({ ...b.item, revision: document().revision }), /重复|签发/);
  await desktop.close();
  writer.current = new DeliveryJournal(h.journal);
  h.advance(minute);
  const resumed = make();
  const done = new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("independent authorization was lost")), 5000);
    hooks.changed = () => {
      clearTimeout(timeout);
      resolve();
    };
  });
  resumed.start();
  await done;
  assert.equal(events.payloads.length, 1);
  const mail = parseRawMimeMessage(events.payloads[0], 30000, "complete");
  assert.equal(mail.to, b.target);
  assert.equal(mail.textBody, b.body);
  assert.ok(events.payloads[0].includes("In-Reply-To: " + b.thread));
  const receipts = await resumed.deliveryList();
  assert.equal(receipts.find((r) => r.ticket === tickets[0])?.status, "changed");
  assert.deepEqual(receipts.find((r) => r.ticket === tickets[1])?.item, b.item);
  const checked = await resumed.deliveryVerify(tickets[1]);
  assert.equal(checked.status, "verified");
  assert.deepEqual(checked.item, b.item);
  const active = projectActivePreviews(h.db, [document()])[0];
  assert.deepEqual(
    active.proposals.filter((p) => p.kind === "draft").map((p) => p.id),
    [drafts[0].id]
  );
  assert.equal(events.smtpConnections, 1);
  assert.ok(h.db.meta<{ basis?: unknown }>("delivery:" + tickets[1]).basis);
  await resumed.close();
});

test("Editing an independent sibling after claim must not authorize any new recipient, version or body", async (t) => {
  const { writer, h, edit, tickets, views, events, statuses } = await scheduled(t);
  h.advance(minute);
  const ticket = tickets[1];
  const before = writer.current.handle({ op: "prepare", ticket });
  const args = { ticket, route: before.route!, seal: before.material!.seal };
  const { nonce } = writer.current.handle({ op: "claim", ...args });
  assert.ok(nonce);
  edit();
  const current = writer.current.handle({ op: "permit", ...args, nonce });
  assert.equal(current.nonce, nonce);
  assert.deepEqual(current.receipt?.item, views[1].item);
  assert.equal(writer.current.handle({ op: "permit", ...args, nonce }).nonce, undefined);
  assert.deepEqual(await statuses(), ["changed", "attempting"]);
  assert.equal(events.smtpConnections, 0);
});

for (const boundary of [
  "changed then reverted",
  "title restored",
  "correction",
  "permissions",
  "shared thread",
  "shared references",
  "tampered request",
  "invalid intermediate",
  "different signed body",
  "other target",
  "too many edits",
] as const) {
  test("An independent approval stops on " + boundary, async (t) => {
    const { h, writer, events, edit, change, tickets, views, document, statuses, inbox } = await scheduled(
      t,
      boundary === "shared thread"
        ? ["In-Reply-To: <parent@example.test>"]
        : boundary === "shared references"
          ? ["References: <parent@example.test>"]
          : []
    );
    const first = edit();
    const doc = document();
    if (boundary === "changed then reverted") {
      change(1, "本人修改第二封。");
      change(1, views[1].body);
    }
    if (boundary === "title restored") {
      h.docs.change("edit", { ...task(doc.id, doc.revision), title: "改名", body: doc.body });
      h.docs.change("edit", { ...task(doc.id, document().revision), title: doc.title, body: doc.body });
    }
    if (boundary === "correction")
      changeMemory(h.journal, { ...task(doc.id, doc.revision), kind: "correction", text: "数字须再确认。" });
    if (boundary === "permissions") h.configure([inbox], h.db.auth.selection);
    if (boundary === "tampered request")
      h.db.run("UPDATE requests SET hash='bad' WHERE matter=? AND revision=?", doc.id, first.revision);
    if (boundary === "invalid intermediate") {
      edit("再编辑第一封。");
      h.db.run(
        "UPDATE revisions SET data=json_set(data,'$.editedPreview.before','篡改') WHERE matter=? AND revision=?",
        doc.id,
        first.revision
      );
    }
    if (boundary === "different signed body" || boundary === "other target") {
      const p = doc.proposals.find((p) => p.id === views[1].item.proposal)!;
      if (boundary === "different signed body") p.body = "后来替换的正文。";
      else p.targetRef = doc.proposals.find((p) => p.id === views[0].item.proposal)!.targetRef;
      h.db.run("UPDATE matters SET data=? WHERE id=?", JSON.stringify(doc), doc.id);
    }
    if (boundary === "too many edits") for (let n = 0; n < 33; n++) edit("第一封修改 " + n);
    assert.deepEqual(await statuses(), ["changed", "changed"]);
    h.advance(minute);
    for (const ticket of tickets)
      assert.equal(writer.current.handle({ op: "prepare", ticket }).receipt?.status, "changed");
    assert.equal(events.smtpConnections, 0);
  });
}
