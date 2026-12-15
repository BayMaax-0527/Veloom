import assert from "node:assert/strict";
import test from "node:test";
import { DeliveryJournal } from "../packages/context-loom/src/core/Delivery.js";
import { deliverySample } from "./fixtures/DeliveryServices.js";

const original = "<ask@example.test>";
const delay = 60000;
const followup = (headers: string[], from = "lead@example.test") =>
  [
    "Message-ID: <followup@example.test>",
    "Subject: Re: 统计",
    "From: " + from,
    "To: chen@example.test",
    "Date: Tue, 08 Dec 2026 04:00:10 GMT",
    "Content-Type: text/plain; charset=utf-8",
    ...headers,
    "",
    "请撤回，先不要回复。",
  ].join("\r\n");

type Sample = Awaited<ReturnType<typeof deliverySample>>;
async function wake({ desktop, writer, h, make, hooks }: Sample) {
  await desktop.close();
  h.advance(delay);
  writer.current = new DeliveryJournal(h.journal);
  const resumed = make();
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("scheduled delivery did not wake")), 5000);
      hooks.changed = () => {
        clearTimeout(timer);
        resolve();
      };
      resumed.start();
    });
    return (await resumed.deliveryList())[0];
  } finally {
    await resumed.close();
  }
}

test("delivery thread: scheduled reply stops after a new reply to the original UID, even across restart", async (t) => {
  const sample = await deliverySample(t);
  const { events, issue } = sample;
  const signed = await issue("draft", delay);
  assert.equal(signed.status, "authorized");
  const before = events.inbox[0];
  events.inbox.push(followup(["In-Reply-To: " + original]));
  const result = await wake(sample);
  t.diagnostic(
    JSON.stringify({
      status: result.status,
      smtp: events.smtpConnections,
      payloads: events.payloads.length,
      searches: events.imap.filter((c) => c.startsWith("UID SEARCH")),
    })
  );
  assert.equal(events.inbox[0], before);
  assert.equal(result.ticket, signed.ticket);
  assert.equal(result.status, "changed");
  assert.equal(events.smtpConnections, 0);
  assert.equal(events.payloads.length, 0);
  assert.equal(events.sent.length, 0);
  targeted(events, originalOnly, 1);
});

const parent = "<parent@example.test>";
const parentFields = ["In-Reply-To: " + parent, "References: <root@example.test>\r\n\t" + parent];
const threadQuery = (id: string) => 'OR HEADER In-Reply-To "' + id + '" HEADER References "' + id + '"';
const originalOnly = "UID SEARCH " + threadQuery(original);
const andParent = "UID SEARCH OR " + threadQuery(original) + " " + threadQuery(parent);

function targeted(events: Sample["events"], query: string, count: number) {
  assert.deepEqual(events.threadSearch, Array(count).fill(query));
  assert.ok(
    events.imap.every((line) =>
      /^(?:LOGIN$|EXAMINE "|LIST |UID SEARCH (?:OR |HEADER )|UID FETCH 1 )/.test(line)
    ),
    JSON.stringify(events.imap)
  );
}

test("delivery thread: a third party's nested reply with folded References stops without fetching its body", async (t) => {
  const sample = await deliverySample(t);
  const { events, issue } = sample;
  await issue("draft", delay);
  events.inbox.push(
    followup(
      [
        "In-Reply-To: <else@example.test>",
        "references: <prior@example.test>\r\n " + original + " <else@example.test>",
      ],
      "partner@example.test"
    )
  );
  const result = await wake(sample);
  assert.equal(result.status, "changed");
  targeted(events, originalOnly, 1);
  assert.equal(events.smtpConnections, 0);
  assert.equal(events.payloads.length, 0);
  assert.doesNotMatch(JSON.stringify(result), /请撤回|partner|followup|loopback-secret/);
});

for (const headers of [[parentFields[0]], [parentFields[1]], parentFields]) {
  test(
    "delivery thread: a sibling addressed to the direct parent stops the signed reply, parent from " +
      headers.map((h) => h.split(":")[0]).join(" + "),
    async (t) => {
      const sample = await deliverySample(t, headers);
      const { events, issue } = sample;
      await issue("draft", delay);
      events.inbox.push(followup(["In-Reply-To: " + parent], "partner@example.test"));
      assert.equal((await wake(sample)).status, "changed");
      targeted(events, andParent, 1);
      assert.equal(events.smtpConnections, 0);
      assert.equal(events.payloads.length, 0);
    }
  );
}

test("delivery thread: same sender, subject, body text, similar IDs or a remote ancestor do not widen the scope", async (t) => {
  const sample = await deliverySample(t, parentFields);
  const { events, issue } = sample;
  await issue("draft", delay);
  events.inbox.push(
    followup(["In-Reply-To: <ask2@example.test>", "References: <root@example.test> <ask2@example.test>"]) +
      "\r\nIn-Reply-To: " +
      original
  );
  events.threadReply = (row) => "* 2 EXISTS\r\n" + row;
  const result = await wake(sample);
  assert.equal(result.status, "accepted");
  targeted(events, andParent, 2);
  assert.equal(events.imap.filter((c) => c === 'UID SEARCH HEADER In-Reply-To "' + original + '"').length, 2);
  assert.equal(events.smtpConnections, 1);
  assert.equal(events.payloads.length, 1);
  assert.ok(events.payloads[0].includes("In-Reply-To: " + original + "\r\n"));
});

test("delivery thread: a known second inbox UID is valid only at its signed version", async (t) => {
  const { events, issue, hooks } = await deliverySample(t, parentFields, true);
  const originalSecond = events.inbox[1];
  events.inbox[1] += " 变更";
  assert.equal((await issue()).status, "changed");
  assert.equal(events.smtpConnections, 0);
  events.inbox[1] = originalSecond;
  hooks.after = (cmd, result) => {
    if (cmd.op === "prepare")
      assert.equal(result.material?.refs.filter((r) => r.source === result.material?.source).length, 2);
  };
  assert.equal((await issue()).status, "accepted");
  assert.equal(events.smtpConnections, 1);
  assert.equal(events.payloads.length, 1);
});

test("delivery thread: the final DATA gate catches inbox changes after the first check", async (t) => {
  for (const mode of ["new", "unsupported"]) {
    const { events, issue, desktop } = await deliverySample(t);
    events.onData = async () => {
      if (mode === "new") events.inbox.push(followup(["References: " + original]));
      else events.threadReply = () => false;
    };
    const receipt = await issue();
    assert.equal(receipt.status, "rejected");
    targeted(events, originalOnly, 2);
    assert.equal(events.smtpConnections, 1);
    assert.equal(events.payloads.length, 0);
    assert.equal(events.sent.length, 0);
    assert.deepEqual(await desktop.deliveryList(), [receipt]);
  }
});

test("delivery thread: batch interruption affects only the matching target", async (t) => {
  const { desktop, h, item, events, hooks } = await deliverySample(t, [], true);
  const first = item();
  const drafts = h.docs
    .list()
    .find((d) => d.id === first.id)!
    .proposals.filter((p) => p.kind === "draft");
  assert.equal(drafts.length, 2);
  const views = await Promise.all(drafts.map((p) => desktop.deliveryReview({ ...first, proposal: p.id })));
  hooks.confirmBatch = async () => {
    events.inbox.push(followup(["References: " + views[0].thread!]));
    return true;
  };
  const results = await desktop.deliveryBatch({ reviewIds: views.map((v) => v.reviewId) });
  assert.deepEqual(
    results.map((r) => r.receipt?.status),
    ["changed", "accepted"]
  );
  assert.equal(events.smtpConnections, 1);
  assert.equal(events.payloads.length, 1);
  assert.ok(events.payloads[0].includes("In-Reply-To: " + views[1].thread! + "\r\n"));
  assert.ok(!events.imap.some((c) => c.startsWith("UID FETCH 3 ")));
});

test("delivery thread: malformed, missing, rejected or ambiguous INBOX results stop before SMTP", async (t) => {
  const { events, issue } = await deliverySample(t, parentFields);
  const malformed = [
    false,
    "",
    "* SEARCH",
    "* SEARCH 1 1",
    "* SEARCH 1?",
    "* SEARCH 0",
    "* SEARCH 4294967296",
    "* SEARCH 1\r\n* SEARCH 1",
    "* SEARCH 1\r\n* NO partial",
    "* SEARCH 1\r\n* ESEARCH UID ALL 1:9",
    "* SEARCH " + Array.from({ length: 33 }, (_, i) => i + 1).join(" "),
  ] as const;
  for (const row of malformed) {
    events.threadReply = () => row;
    assert.equal((await issue()).status, "changed", String(row));
    assert.equal(events.smtpConnections, 0);
  }
  targeted(events, andParent, malformed.length);
  assert.equal(events.payloads.length, 0);
});

test("delivery thread: an additional malformed search fragment does not certify the requested UID set", async (t) => {
  const { events, issue } = await deliverySample(t);
  events.threadReply = (row) => row + "\r\n* SEARCH\t2";
  assert.equal((await issue()).status, "changed");
  assert.equal(events.smtpConnections, 0);
  assert.equal(events.payloads.length, 0);
});

test("delivery thread: ambiguous or self-referencing originals cannot launch a wider lookup", async (t) => {
  for (const headers of [
    ["In-Reply-To: " + parent + " <other@example.test>"],
    ["In-Reply-To: " + parent, "References: <unrelated@example.test>"],
    ["References: " + original],
    ["References: unsupported text"],
    ["References: " + parent, "References: " + parent],
  ]) {
    const { events, issue } = await deliverySample(t, headers);
    assert.equal((await issue()).status, "changed");
    assert.equal(events.threadSearch.length, 0);
    assert.equal(events.smtpConnections, 0);
  }
});

test("delivery thread: unknown acceptance is resolved only by its Sent message, never by retrying", async (t) => {
  const { desktop, events, issue, item, writer, h } = await deliverySample(t);
  events.response = "";
  events.appendSent = false;
  const result = await issue();
  assert.equal(result.status, "unknown");
  events.inbox.push(followup(["In-Reply-To: " + original]));
  writer.current = new DeliveryJournal(h.journal);
  await assert.rejects(desktop.deliveryReview(item()), /重复/);
  await assert.rejects(desktop.deliveryVerify(result.ticket), /不会重复/);
  assert.equal((await desktop.deliveryList())[0].status, "unknown");
  events.sent.push(events.payloads[0]);
  assert.equal((await desktop.deliveryVerify(result.ticket)).status, "verified");
  targeted(events, originalOnly, 2);
  assert.equal(events.smtpConnections, 1);
  assert.equal(events.payloads.length, 1);
});
