import assert from "node:assert/strict";
import { test } from "node:test";
import { linkSync, readFileSync, readdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseRawMimeMessage } from "../apps/desktop/src/MailClient.js";
import { makeSnapshot } from "../packages/context-loom/src/core/Snapshot.js";
import { deliverySample } from "./fixtures/DeliveryServices.js";
import { DeliveryJournal } from "../packages/context-loom/src/core/Delivery.js";
import { hash, iso } from "../packages/context-loom/src/core/Contracts.js";
import { dayMs, Journal } from "../packages/context-loom/src/core/Journal.js";
import { CoreDatabase } from "../packages/context-loom/src/core/Database.js";
import { applyPatch, fileTarget } from "../packages/context-loom/src/core/DeliveryMaterial.js";

test("delivery: original sender and mailbox, one sealed response, targeted sent verification, bounded receipt", async (t) => {
  const { desktop, item, events, confirms, h, edit } = await deliverySample(t);
  const review = await desktop.deliveryReview(item());
  assert.equal(review.target, "lead@example.test");
  assert.equal(review.from, "chen@example.test");
  assert.equal(review.thread, "<ask@example.test>");
  assert.equal(review.subject, "Re: 统计");
  assert.match(review.risk, /实名/);
  assert.match(review.body, /15人/);
  assert.equal(events.smtpConnections, 0);
  const receipt = await desktop.deliveryIssue({ reviewId: review.reviewId });
  assert.deepEqual(confirms, [review]);
  assert.equal(receipt.status, "accepted");
  assert.equal(receipt.proof, undefined);
  assert.equal(events.smtpConnections, 1);
  assert.deepEqual(events.smtp, [
    "EHLO veloom.local",
    "AUTH",
    "MAIL FROM:<chen@example.test>",
    "RCPT TO:<lead@example.test>",
    "DATA",
  ]);
  assert.equal(events.payloads.length, 1);
  const raw = events.payloads[0];
  const parsed = parseRawMimeMessage(raw, 30000, "complete");
  assert.equal(parsed.subject, review.subject);
  assert.equal(parsed.from, review.from);
  assert.equal(parsed.to, review.target);
  assert.equal(parsed.textBody, review.body);
  assert.equal(parsed.messageId, "<veloom." + receipt.ticket + "@example.test>");
  assert.match(raw, /^In-Reply-To: <ask@example\.test>\r?$/m);
  assert.match(raw, /^References: <ask@example\.test>\r?$/m);
  assert.doesNotMatch(raw, /^(?:Cc|Bcc|Reply-To|Content-Disposition):/im);
  assert.ok(!events.imap.some((s) => /^UID SEARCH SINCE|^SELECT|^APPEND|^STORE/.test(s)));
  const verified = await desktop.deliveryVerify(receipt.ticket);
  assert.equal(verified.status, "verified");
  assert.match(verified.proof ?? "", /^[0-9a-f]{64}$/);
  assert.ok(events.imap.includes('UID SEARCH HEADER Message-ID "' + parsed.messageId + '"'));
  assert.deepEqual(await desktop.deliveryList(), [verified]);
  assert.deepEqual(await desktop.deliveryRevoke(receipt.ticket), verified);
  await assert.rejects(desktop.deliveryVerify(receipt.ticket));
  await assert.rejects(desktop.deliveryIssue({ reviewId: review.reviewId }));
  await assert.rejects(desktop.deliveryReview(item()), /重复/);
  edit("改过的回信。");
  await assert.rejects(desktop.deliveryReview(item()), /重复/);
  assert.equal(events.smtpConnections, 1);
  const stored = JSON.stringify(h.db.meta("delivery:" + receipt.ticket));
  assert.doesNotMatch(stored, /@|loopback-secret|15人|统计|实名|example\.test|回信/);
  assert.doesNotMatch(JSON.stringify(verified), /@|secret|15人|统计|实名|nonce|route|example\.test|回信/);
  assert.ok(!JSON.stringify(makeSnapshot(h.db)).includes(receipt.ticket));
});

test("delivery: exact reviewed patch preserves BOM, non-target facts and recoverable original", async (t) => {
  const { desktop, item, path, guide, trashArea, hooks, project, events } = await deliverySample(t);
  const review = await desktop.deliveryReview(item("patch"));
  assert.equal(review.target, path);
  assert.equal(review.body, "− # 试点流程\n+ ## 试点流程");
  const written: string[] = [];
  hooks.written = (value) => {
    written.push(value);
  };
  const receipt = await desktop.deliveryIssue({ reviewId: review.reviewId });
  assert.equal(receipt.status, "verified");
  assert.ok(receipt.proof);
  assert.equal(readFileSync(path, "utf8"), guide.replace("# 试点流程", "## 试点流程"));
  assert.equal(readFileSync(join(trashArea, "说明书.md"), "utf8"), guide);
  assert.deepEqual(written, [path]);
  assert.ok(!readdirSync(project.path).some((name) => name.startsWith(".veloom-original")));
  await assert.rejects(desktop.deliveryReview(item("patch")), /重复/);
  assert.equal(events.smtpConnections, 0);
  assert.equal(events.imapConnections, 0);
});

test("delivery: renderer cannot supply a command, address, body, attachment or receipt and native cancellation consumes review", async (t) => {
  const { desktop, item, hooks, confirms, events } = await deliverySample(t);
  const input = item();
  for (const add of [
    { op: "claim" },
    { to: "third@example.test" },
    { body: "new" },
    { path: "../elsewhere" },
    { attachments: ["private"] },
    { risk: "" },
    { revision: 0 },
    { proposal: "not-a-proposal" },
  ]) {
    await assert.rejects(desktop.deliveryReview({ ...input, ...add }));
  }
  const review = await desktop.deliveryReview(input);
  const original = structuredClone(review);
  const { reviewId } = review;
  for (const add of [
    { command: "shell" },
    { target: "replace" },
    { body: "replace" },
    { nonce: "pretend" },
    { approved: true },
    { ticket: reviewId },
  ]) {
    await assert.rejects(desktop.deliveryIssue({ reviewId, ...add }));
  }
  review.body = "tamper";
  review.target = "other@example.test";
  review.item.revision++;
  hooks.confirm = async () => false;
  await assert.rejects(desktop.deliveryIssue({ reviewId }), /取消/);
  assert.deepEqual(confirms, [original]);
  await assert.rejects(desktop.deliveryIssue({ reviewId }), /重新/);
  await assert.rejects(desktop.deliveryRevoke(reviewId));
  await assert.rejects(desktop.deliveryVerify("invalid"));
  assert.deepEqual(await desktop.deliveryList(), []);
  assert.equal(events.smtpConnections, 0);
});

test("delivery: review and signed deadlines are enforced, no silent extension, revoked future work never runs", async (t) => {
  const { desktop, item, h, issue, confirms, events } = await deliverySample(t);
  const first = await desktop.deliveryReview(item());
  h.advance(5 * 60000);
  await assert.rejects(desktop.deliveryIssue({ reviewId: first.reviewId }), /过期/);
  const now = h.journal.now();
  for (const invalid of [
    { expiresAt: iso(now) },
    { expiresAt: iso(now + dayMs + 1) },
    { notBefore: iso(now + dayMs) },
    { notBefore: iso(now + 60000), expiresAt: iso(now + 60000) },
    { notBefore: iso(now - 600000) },
    { expiresAt: "2026-12-08" },
    { expiresAt: "not-a-date" },
  ]) {
    const { reviewId } = await desktop.deliveryReview(item());
    await assert.rejects(desktop.deliveryIssue({ reviewId, ...invalid }));
  }
  assert.deepEqual(confirms, []);
  const authorized = await issue("draft", 60000);
  assert.equal(authorized.status, "authorized");
  assert.equal(authorized.notBefore, iso(now + 60000));
  assert.equal(authorized.expiresAt, iso(now + 660000));
  await assert.rejects(desktop.deliveryReview(item()), /重复/);
  assert.equal((await desktop.deliveryRevoke(authorized.ticket)).status, "revoked");
  const second = await issue("draft", 60000);
  h.advance(660000);
  assert.equal((await desktop.deliveryRevoke(second.ticket)).status, "expired");
  const third = await issue("draft", 60000);
  await desktop.invalidate();
  assert.equal((await desktop.deliveryRevoke(third.ticket)).status, "revoked");
  assert.equal(events.smtpConnections, 0);
  assert.equal(events.imapConnections, 0);
});

test("delivery: stale revisions, a cancelled or superseded native confirmation and an edited disclosure require new review", async (t) => {
  const { desktop, hooks, item, edit, issue, confirms, events } = await deliverySample(t);
  const pending = await desktop.deliveryReview(item());
  edit("机密，请按适用范围查阅。");
  await assert.rejects(desktop.deliveryIssue({ reviewId: pending.reviewId }));
  assert.equal(confirms.length, 0);
  const newer = await desktop.deliveryReview(item());
  assert.match(newer.risk, /保密/);
  hooks.confirm = async () => {
    edit("签发时改了正文。");
    return true;
  };
  await assert.rejects(desktop.deliveryIssue({ reviewId: newer.reviewId }));
  hooks.confirm = async () => {
    await desktop.invalidate();
    return true;
  };
  await assert.rejects(issue(), /撤回/);
  assert.deepEqual(await desktop.deliveryList(), []);
  assert.equal(events.smtpConnections, 0);
});

test("delivery: a paused sender, sent folder or cited file blocks review, submission and readback before any connection", async (t) => {
  const { desktop, hooks, item, issue, events, workspace, sent, inbox } = await deliverySample(t);
  for (const b of [workspace, inbox, sent]) {
    hooks.paused = [b.source];
    await assert.rejects(desktop.deliveryReview(item()), /暂停/);
    hooks.paused = [];
    hooks.after = (cmd) => {
      if (cmd.op === "authorize") hooks.paused = [b.source];
    };
    assert.equal((await issue()).status, "changed");
    assert.equal(events.imapConnections, 0);
    assert.equal(events.smtpConnections, 0);
  }
  hooks.after = undefined;
  hooks.paused = [];
  const sentReceipt = await issue();
  assert.equal(sentReceipt.status, "accepted");
  const baseline = events.imapConnections;
  for (const b of [workspace, inbox, sent]) {
    hooks.paused = [b.source];
    await assert.rejects(desktop.deliveryVerify(sentReceipt.ticket), /暂停/);
    assert.equal(events.imapConnections, baseline);
  }
  hooks.enabled = false;
  assert.deepEqual(await desktop.deliveryList(), []);
  await assert.rejects(desktop.deliveryVerify(sentReceipt.ticket));
  assert.equal(events.imapConnections, baseline);
});

test("delivery: refuse an unrecognized sender route, changed approval, new response, wrong UID or changed mailbox version", async (t) => {
  const { account, accounts, hooks, item, desktop, events, issue, project } = await deliverySample(t);
  const spare = { ...account, id: "other", username: "someone@example.test" };
  accounts.unshift(spare);
  const review = await desktop.deliveryReview(item());
  const port = account.smtpPort;
  account.smtpPort = account.imapPort;
  await assert.rejects(desktop.deliveryIssue({ reviewId: review.reviewId }));
  account.smtpPort = port;
  account.enabled = false;
  await assert.rejects(desktop.deliveryReview(item()));
  account.enabled = true;
  accounts.push({ ...account });
  await assert.rejects(desktop.deliveryReview(item()));
  accounts.pop();
  const initial = events.inbox[0];
  events.inbox[0] = initial.replace("lead@example.test", "changed@example.test");
  assert.equal((await issue()).status, "changed");
  events.inbox[0] = initial;
  events.validity++;
  assert.equal((await issue()).status, "changed");
  events.validity--;
  events.wrongUid = true;
  assert.equal((await issue()).status, "changed");
  events.wrongUid = false;
  events.specialSent = false;
  assert.equal((await issue()).status, "changed");
  events.specialSent = true;
  events.sent.push("In-Reply-To: <ask@example.test>\r\n\r\n新回复");
  assert.equal((await issue()).status, "changed");
  events.sent.pop();
  writeFileSync(join(project.path, "依据.md"), "批准依据已修订");
  assert.equal((await issue()).status, "changed");
  hooks.enabled = false;
  await assert.rejects(desktop.deliveryReview(item()));
  assert.equal(events.smtpConnections, 0);
});

for (const header of [
  "Reply-To: third@example.test",
  "Sender: third@example.test",
  "Reply-To: lead@example.test, secondary@example.test",
]) {
  test("delivery: reject conflicting original identity " + header.split(":")[0], async (t) => {
    const { events, issue } = await deliverySample(t, [header]);
    assert.equal((await issue()).status, "changed");
    assert.equal(events.smtpConnections, 0);
  });
}

for (const response of [
  "",
  "250 accepted but truncated",
  "250 ambiguous\r\n250 duplicate\r\n",
  "550 private-remote-message\r\n",
]) {
  test(
    "delivery: no replay after " +
      (response.startsWith("550") ? "SMTP refusal" : "lost or ambiguous acceptance"),
    async (t) => {
      const { desktop, events, issue, writer, h, item } = await deliverySample(t);
      events.response = response;
      const result = await issue();
      const refused = response.startsWith("550");
      assert.equal(result.status, refused ? "rejected" : "unknown");
      assert.doesNotMatch(JSON.stringify(result), /private-remote-message|loopback-secret/);
      writer.current = new DeliveryJournal(h.journal);
      assert.deepEqual(await desktop.deliveryList(), [result]);
      await assert.rejects(desktop.deliveryReview(item()), /重复/);
      if (refused) await assert.rejects(desktop.deliveryVerify(result.ticket));
      else {
        const actual = events.sent[0];
        for (const tampered of [
          actual.replace("lead@example.test", "third@example.test"),
          actual.replace("chen@example.test", "other@example.test"),
          actual.replace(/^Subject: .+$/m, "Subject: different"),
          actual.replace(/^In-Reply-To: .+$/m, "In-Reply-To: <other@example.test>"),
          actual.replace(/(?:\r\n){2}[\s\S]*$/, "\r\n\r\nYQ=="),
          "Cc: third@example.test\r\n" + actual,
          "Subject: hidden\r\n" + actual,
          "Content-Disposition: attachment\r\n" + actual,
        ]) {
          events.sent[0] = tampered;
          await assert.rejects(desktop.deliveryVerify(result.ticket));
          assert.equal((await desktop.deliveryList())[0].status, "unknown");
        }
        events.sent.length = 0;
        await assert.rejects(desktop.deliveryVerify(result.ticket));
        events.sent.push(actual, actual);
        await assert.rejects(desktop.deliveryVerify(result.ticket));
        events.sent.pop();
        assert.equal((await desktop.deliveryVerify(result.ticket)).status, "verified");
      }
      assert.equal(events.smtpConnections, 1);
      assert.equal(events.payloads.length, 1);
    }
  );
}

for (const at of ["reply", "edit", "swap", "paused", "revoke", "expire", "plugin", "permit"] as const) {
  test("delivery: stop before SMTP body when waiting for DATA and interrupted by " + at, async (t) => {
    const { desktop, events, issue, edit, hooks, account, sent, h } = await deliverySample(t);
    if (at === "permit")
      hooks.before = (cmd) => {
        if (cmd.op === "permit") edit();
      };
    events.onData = async () => {
      if (at === "reply") events.sent.push("In-Reply-To: <ask@example.test>\r\n\r\n新回复");
      if (at === "edit") edit();
      if (at === "swap") account.smtpPort = account.imapPort;
      if (at === "paused") hooks.paused = [sent.source];
      if (at === "revoke") await desktop.deliveryRevoke((await desktop.deliveryList())[0].ticket);
      if (at === "expire") h.advance(11 * 60000);
      if (at === "plugin") await desktop.invalidate();
    };
    const receipt = await issue();
    assert.equal(events.smtpConnections, 1);
    assert.equal(events.payloads.length, 0);
    if (at === "revoke" || at === "plugin") assert.equal(receipt.status, "revoked");
    else if (at === "expire") assert.equal(receipt.status, "expired");
    else if (at === "permit" || at === "edit") assert.equal(receipt.status, "changed");
    else assert.ok(["rejected", "changed"].includes(receipt.status));
    assert.deepEqual(await desktop.deliveryList(), [receipt]);
  });
}

test("delivery: after irreversible boundary withdrawal never claims an action was stopped, and a lost finish is not replayed", async (t) => {
  const { desktop, issue, events, hooks, h, item } = await deliverySample(t);
  const selected = item();
  hooks.before = (cmd) => {
    if (cmd.op === "finish") throw new Error("simulated writer exit");
  };
  await assert.rejects(issue(), /simulated/);
  assert.equal(events.payloads.length, 1);
  const receipt = (await desktop.deliveryList())[0];
  assert.equal(receipt.status, "attempting");
  assert.equal((await desktop.deliveryRevoke(receipt.ticket)).status, "attempting");
  await desktop.close();
  h.db.close();
  const reopened = new CoreDatabase(h.root);
  try {
    const process = new DeliveryJournal(new Journal(reopened, h.journal.now));
    assert.equal(process.handle({ op: "list" }).list?.[0].status, "unknown");
    assert.equal(process.handle({ op: "prepare", ticket: receipt.ticket }).receipt?.status, "unknown");
    assert.throws(() => process.handle({ op: "review", item: selected }), /重复/);
  } finally {
    reopened.close();
  }
  assert.equal(events.smtpConnections, 1);
});

test("delivery: claim and permit are atomic single-use transitions and crash before permit is conservatively unresolved", async (t) => {
  const { issue, writer, h, events, item } = await deliverySample(t);
  const { ticket } = await issue("draft", 60000);
  const journal = writer.current;
  assert.equal(journal.handle({ op: "prepare", ticket }).material, undefined);
  h.advance(60000);
  const prepared = journal.handle({ op: "prepare", ticket });
  const seal = prepared.material!.seal;
  const route = prepared.route!;
  const nonce = journal.handle({ op: "claim", ticket, seal, route }).nonce!;
  assert.ok(nonce);
  assert.equal(journal.handle({ op: "claim", ticket, seal, route }).nonce, undefined);
  assert.throws(() => journal.handle({ op: "permit", ticket, seal, route, nonce: "other" }));
  assert.equal(
    journal.handle({ op: "finish", ticket, nonce: "other", status: "accepted" }).receipt?.status,
    "attempting"
  );
  const restarted = new DeliveryJournal(h.journal);
  assert.equal(restarted.handle({ op: "permit", ticket, seal, route, nonce }).receipt?.status, "unknown");
  assert.throws(() => restarted.handle({ op: "review", item: item() }), /重复/);
  assert.equal(events.smtpConnections, 0);
});

test("delivery: duplicate submission permit absent and a mismatched output cannot be verified", async (t) => {
  const { desktop, issue, writer, events, hooks } = await deliverySample(t);
  let duplicate = false;
  hooks.after = (command, result) => {
    if (command.op !== "permit") return;
    assert.ok(result.nonce);
    assert.equal(writer.current.handle(command).nonce, undefined);
    duplicate = true;
  };
  hooks.before = (command) => {
    if (command.op === "finish") command.result = hash("other");
  };
  const receipt = await issue();
  assert.ok(duplicate);
  assert.equal(receipt.status, "unknown");
  const v = writer.current.handle({ op: "verification", ticket: receipt.ticket }).verification!;
  assert.throws(() =>
    writer.current.handle({ op: "verified", ticket: v.ticket, result: v.output, route: hash("other") })
  );
  assert.throws(() =>
    writer.current.handle({ op: "verified", ticket: v.ticket, result: hash("other"), route: v.route })
  );
  assert.equal((await desktop.deliveryVerify(receipt.ticket)).status, "verified");
  assert.equal(events.payloads.length, 1);
});

test("delivery: pending window survives restart, starts once and sends once even with concurrent wake-up calls", async (t) => {
  const { desktop, issue, writer, h, events, make, hooks } = await deliverySample(t);
  const receipt = await issue("draft", 60000);
  assert.equal(receipt.status, "authorized");
  await desktop.close();
  h.advance(60000);
  writer.current = new DeliveryJournal(h.journal);
  const resumed = make();
  const complete = new Promise<void>((done, fail) => {
    const timeout = setTimeout(() => fail(new Error("window never woke")), 3000);
    hooks.changed = () => {
      clearTimeout(timeout);
      done();
    };
  });
  resumed.start();
  resumed.start();
  await complete;
  assert.equal(events.smtpConnections, 1);
  assert.equal(events.payloads.length, 1);
  const [result] = await resumed.deliveryList();
  assert.equal(result.status, "accepted");
  assert.equal(result.ticket, receipt.ticket);
  await resumed.close();
});

test("delivery: strict file diff never changes facts, applies an ambiguous match, or accepts a path from the renderer", async (t) => {
  assert.throws(() => fileTarget("− 12人\n+ 15人"));
  assert.throws(() => fileTarget("− # A\n+ ## A\n+ ### A"));
  assert.throws(() => applyPatch("aa", { before: "a", after: "b" }));
  assert.throws(() => applyPatch("unrelated", { before: "a phrase", after: "a new phrase" }));
  const { desktop, item, path, guide, project } = await deliverySample(t);
  const review = await desktop.deliveryReview(item("patch"));
  const forged = { ...review, target: join(project.path, "依据.md") };
  await assert.rejects(desktop.deliveryIssue(forged));
  writeFileSync(path, "其他编辑");
  await assert.rejects(desktop.deliveryIssue({ reviewId: review.reviewId }));
  assert.notEqual(readFileSync(path, "utf8"), guide);
  assert.equal(readFileSync(path, "utf8"), "其他编辑");
});

for (const kind of ["file", "symlink", "hardlink", "post-permit"] as const) {
  test("delivery: concurrent " + kind + " replacement must remain untouched", async (t) => {
    const { issue, path, guide, project, hooks, h } = await deliverySample(t);
    const alternate = join(h.root, "other.md");
    const saved = join(h.root, "saved.md");
    writeFileSync(alternate, "并发新版本");
    hooks.after = (cmd) => {
      if (cmd.op !== (kind === "post-permit" ? "permit" : "authorize")) return;
      renameSync(path, saved);
      if (kind === "symlink") symlinkSync(alternate, path);
      else if (kind === "hardlink") linkSync(alternate, path);
      else writeFileSync(path, "并发新版本");
    };
    const receipt = await issue("patch");
    assert.equal(receipt.status, kind === "post-permit" ? "unknown" : "changed");
    assert.equal(readFileSync(path, "utf8"), "并发新版本");
    assert.equal(readFileSync(alternate, "utf8"), "并发新版本");
    assert.equal(readFileSync(saved, "utf8"), guide);
    assert.ok(!readdirSync(project.path).some((name) => name.startsWith(".veloom-original")));
  });
}

test("delivery: trash failure retains deterministic original, read-only reconciliation accepts only the exact result", async (t) => {
  const { issue, path, guide, project, hooks, desktop, item } = await deliverySample(t);
  hooks.trash = async () => {
    throw new Error("trash currently unavailable");
  };
  const receipt = await issue("patch");
  assert.equal(receipt.status, "unknown");
  assert.match(receipt.detail, new RegExp(receipt.ticket));
  const saved = join(project.path, ".veloom-original-" + receipt.ticket, "说明书.md");
  assert.equal(readFileSync(saved, "utf8"), guide);
  const expected = guide.replace("# 试点流程", "## 试点流程");
  assert.equal(readFileSync(path, "utf8"), expected);
  writeFileSync(path, "成品已再次改变");
  await assert.rejects(desktop.deliveryVerify(receipt.ticket));
  assert.equal(readFileSync(path, "utf8"), "成品已再次改变");
  await assert.rejects(desktop.deliveryReview(item("patch")), /重复/);
  writeFileSync(path, expected.slice(1));
  await assert.rejects(desktop.deliveryVerify(receipt.ticket));
  writeFileSync(path, expected);
  assert.equal((await desktop.deliveryVerify(receipt.ticket)).status, "verified");
  assert.equal(readFileSync(saved, "utf8"), guide);
});

test("delivery: revocation limits stored metadata without releasing an earlier attempt for duplicate delivery", async (t) => {
  const { issue, desktop, h, item, writer } = await deliverySample(t);
  const first = await issue();
  assert.equal(first.status, "accepted");
  const patch = item("patch");
  const m = writer.current.handle({ op: "review", item: patch }).material!;
  const window = { notBefore: iso(h.journal.now()), expiresAt: iso(h.journal.now() + 60000) };
  for (let i = 0; i < 135; i++) {
    const row = writer.current.handle({
      op: "authorize",
      item: patch,
      window,
      route: hash("route"),
      seal: m.seal,
    });
    assert.equal(
      writer.current.handle({ op: "revoke", ticket: row.receipt!.ticket }).receipt?.status,
      "revoked"
    );
  }
  const list = await desktop.deliveryList();
  assert.ok(list.length <= 129);
  assert.ok(list.some((e) => e.ticket === first.ticket));
  const staleDraft = item();
  await assert.rejects(desktop.deliveryReview(staleDraft), /重复/);
  h.advance(31 * dayMs);
  assert.ok(
    !h.docs.list().some((d) => d.proposals.some((p) => p.id === staleDraft.proposal && p.state === "preview"))
  );
  await assert.rejects(desktop.deliveryReview(staleDraft), /时窗/);
  h.advance(1);
  assert.deepEqual(new DeliveryJournal(h.journal).handle({ op: "list" }).list, []);
});

test("delivery: display-only changes may not erase mathematical operators or merge amounts", () => {
  assert.throws(() => fileTarget("− 2*3\n+ 23"));
  assert.throws(() => fileTarget("− 1 2\n+ 12"));
  assert.throws(() => fileTarget("− >12人\n+ 12人"));
  assert.deepEqual(fileTarget("− 汇总\n+ **汇总**"), { before: "汇总", after: "**汇总**" });
});

async function paired(t: import("node:test").TestContext) {
  const sample = await deliverySample(t, [], true);
  const { h, item, desktop } = sample;
  const chosen = item();
  const doc = h.docs.list().find((d) => d.id === chosen.id)!;
  const drafts = doc.proposals.filter((p) => p.kind === "draft");
  assert.equal(drafts.length, 2);
  const views = await Promise.all(drafts.map((p) => desktop.deliveryReview({ ...chosen, proposal: p.id })));
  const reviewIds = views.map((v) => v.reviewId);
  return { ...sample, views, reviewIds };
}

test("delivery batch: one native review, each original recipient has a separate attempt and verified receipt", async (t) => {
  const { desktop, views, reviewIds, batches, events, confirms } = await paired(t);
  const rows = await desktop.deliveryBatch({ reviewIds });
  assert.deepEqual(batches, [views]);
  assert.deepEqual(confirms, []);
  assert.deepEqual(
    rows.map((row) => row.reviewId),
    reviewIds
  );
  assert.deepEqual(
    rows.map((row) => row.receipt?.status),
    ["accepted", "accepted"]
  );
  assert.notEqual(rows[0].receipt!.ticket, rows[1].receipt!.ticket);
  assert.equal(events.smtpConnections, 2);
  assert.deepEqual(
    events.payloads.map((raw) => parseRawMimeMessage(raw).to),
    views.map((v) => v.target)
  );
  assert.notEqual(views[0].target, views[1].target);
  for (const row of rows) {
    const checked = await desktop.deliveryVerify(row.receipt!.ticket);
    assert.equal(checked.status, "verified");
  }
  const again = await desktop.deliveryBatch({ reviewIds });
  assert.ok(again.every((row) => row.error && !row.receipt));
  assert.equal(events.smtpConnections, 2);
});

test("delivery batch: cross-matter, repeated, malformed and unsupported requests cannot open a confirmation", async (t) => {
  const { desktop, item, reviewIds, batches, events, make } = await paired(t);
  const other = await desktop.deliveryReview(item("patch"));
  const duplicate = await desktop.deliveryReview(item());
  const forged = { reviewIds, body: "改写内容" };
  await assert.rejects(desktop.deliveryBatch(forged));
  await assert.rejects(desktop.deliveryBatch({ reviewIds: [] }));
  await assert.rejects(desktop.deliveryBatch({ reviewIds: [...reviewIds, other.reviewId] }));
  await assert.rejects(desktop.deliveryBatch({ reviewIds: [...reviewIds, duplicate.reviewId] }));
  await assert.rejects(desktop.deliveryBatch({ reviewIds: [...reviewIds, reviewIds[0]] }));
  await assert.rejects(make(false).deliveryBatch({ reviewIds }), /不支持/);
  assert.equal(batches.length, 0);
  assert.equal(events.smtpConnections, 0);
});

test("delivery batch: one cancellation consumes every token and a changed native view cannot substitute payloads", async (t) => {
  const { desktop, reviewIds, hooks, events, batches } = await paired(t);
  hooks.confirmBatch = async (views) => {
    views[0].target = "replacement@example.test";
    await assert.rejects(desktop.deliveryIssue({ reviewId: views[1].reviewId }), /上一项/);
    return false;
  };
  for (let pass = 0; pass < 2; pass++) {
    const rows = await desktop.deliveryBatch({ reviewIds });
    assert.ok(rows.every((row) => row.error && !row.receipt));
  }
  assert.equal(batches.length, 1);
  assert.deepEqual(await desktop.deliveryList(), []);
  assert.equal(events.smtpConnections, 0);
});

test("delivery batch: signing checks each deadline again after one confirmation, only the live item is sent", async (t) => {
  const { desktop, views, h, hooks, batches, events } = await paired(t);
  h.advance(4 * 60000);
  const second = await desktop.deliveryReview(views[1].item);
  hooks.confirmBatch = async (items, window) => {
    items[1].target = "forged@example.test";
    items[1].body = "forged";
    h.advance(61000);
    window.expiresAt = iso(h.journal.now() - 1);
    return true;
  };
  const rows = await desktop.deliveryBatch({ reviewIds: [views[0].reviewId, second.reviewId] });
  assert.deepEqual(batches, [[views[0], second]]);
  assert.ok(rows[0].error && !rows[0].receipt);
  assert.equal(rows[1].receipt?.status, "accepted");
  assert.equal(events.smtpConnections, 1);
  assert.equal(parseRawMimeMessage(events.payloads[0]).to, second.target);
  assert.equal(parseRawMimeMessage(events.payloads[0]).textBody, second.body);
});

test("delivery batch: a newer reply invalidates only that target after signing", async (t) => {
  const { desktop, views, reviewIds, hooks, batches, events } = await paired(t);
  hooks.confirmBatch = async () => {
    events.sent.push("In-Reply-To: " + views[0].thread + "\r\n\r\n新回复");
    return true;
  };
  const rows = await desktop.deliveryBatch({ reviewIds });
  assert.deepEqual(batches, [views]);
  assert.deepEqual(
    rows.map((r) => r.receipt?.status),
    ["changed", "accepted"]
  );
  assert.equal(events.smtpConnections, 1);
  assert.equal(parseRawMimeMessage(events.payloads[0]).to, views[1].target);
});

test("delivery batch: one unknown outcome does not block a sibling or trigger an automatic retry", async (t) => {
  const { desktop, reviewIds, events } = await paired(t);
  events.onData = async () => {
    events.response = events.payloads.length ? "250 accepted\r\n" : "";
  };
  const rows = await desktop.deliveryBatch({ reviewIds });
  assert.deepEqual(
    rows.map((r) => r.receipt?.status),
    ["unknown", "accepted"]
  );
  assert.equal((await desktop.deliveryVerify(rows[0].receipt!.ticket)).status, "verified");
  assert.equal(events.smtpConnections, 2);
  assert.equal(events.payloads.length, 2);
});

test("delivery batch: future approvals are independently revocable and a revoked ticket stays stopped on resume", async (t) => {
  const { desktop, reviewIds, h, events, hooks, make } = await paired(t);
  const rows = await desktop.deliveryBatch({ reviewIds, notBefore: iso(h.journal.now() + 60000) });
  assert.deepEqual(
    rows.map((r) => r.receipt?.status),
    ["authorized", "authorized"]
  );
  assert.equal(events.smtpConnections, 0);
  await desktop.deliveryRevoke(rows[0].receipt!.ticket);
  await desktop.close();
  h.advance(60000);
  const resumed = make();
  const complete = new Promise<void>((done, fail) => {
    const timeout = setTimeout(() => fail(new Error("batch window never woke")), 3000);
    hooks.changed = () => {
      clearTimeout(timeout);
      done();
    };
  });
  resumed.start();
  await complete;
  const receipts = await resumed.deliveryList();
  assert.equal(receipts.find((r) => r.ticket === rows[0].receipt!.ticket)?.status, "revoked");
  assert.equal(receipts.find((r) => r.ticket === rows[1].receipt!.ticket)?.status, "accepted");
  assert.equal(events.smtpConnections, 1);
  await resumed.close();
});

test("delivery: the writer independently checks paused permissions, unknown sources and misleading text", async (t) => {
  const { writer, h, inbox, sent, workspace, desktop, item, events, edit } = await deliverySample(t);
  const auth = h.db.auth;
  const reviewed = item();
  for (const source of [inbox.source, sent.source, workspace.source]) {
    h.db.set("auth", { ...auth, selection: { ...auth.selection, paused: [source] } });
    assert.throws(() => writer.current.handle({ op: "review", item: reviewed }), /暂停/);
    if (source !== sent.source)
      assert.ok(
        !h.docs
          .list()
          .some((d) => d.proposals.some((p) => p.id === reviewed.proposal && p.state === "preview"))
      );
  }
  h.db.set("auth", auth);
  const unknown = structuredClone(auth);
  Object.assign(unknown.bindings.find((b) => b.source === workspace.source)!, { category: "unverified" });
  h.db.set("auth", unknown);
  await assert.rejects(desktop.deliveryReview(reviewed));
  assert.ok(
    !h.docs.list().some((d) => d.proposals.some((p) => p.id === reviewed.proposal && p.state === "preview"))
  );
  h.db.set("auth", auth);
  edit("请改用\u202e新的回复范围");
  await assert.rejects(desktop.deliveryReview(item()));
  assert.equal(events.imapConnections, 0);
  assert.equal(events.smtpConnections, 0);
});

test("delivery: original changed after review, no SMTP envelope is opened for a fresh account route", async (t) => {
  const { hooks, issue, account, events } = await deliverySample(t);
  hooks.after = (command) => {
    if (command.op === "claim") account.smtpPort = account.imapPort;
  };
  assert.equal((await issue()).status, "rejected");
  assert.equal(events.smtpConnections, 0);
  assert.equal(events.payloads.length, 0);
});
