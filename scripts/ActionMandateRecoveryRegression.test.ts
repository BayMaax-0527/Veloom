import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { iso } from "@veloom/context-loom/core/Contracts";
import { ownerProhibitsMail } from "@veloom/context-loom/core/Disclosure";
import { harness, from, to, weekly, verdict, draft, day } from "./fixtures/ActionDelegation.js";

for (const address of [to, "Client@example.test", "client@Example.test"])
  test("持续委托保留收件人本地段，实际信封与回执均核对 " + address, async (t) => {
    const h = await harness(t);
    h.grant.to = address;
    const action = { op: "delegation", action: "grant", grant: h.grant } as const;
    assert.match(await h.configure(action, weekly.replace(to, address)), /已登记/);
    const target = address.replace("Example", "example");
    assert.deepEqual(await h.run({ ...draft, to: target }, verdict), []);
    assert.deepEqual(
      h.events.smtp.filter((c) => c.startsWith("RCPT TO:")),
      ["RCPT TO:<" + target + ">"]
    );
    assert.equal(h.events.payloads.length, 1);
    assert.ok(h.events.payloads[0].includes("To: " + target + "\r\n"));
    const [receipt] = await h.desktop.deliveryList();
    assert.equal(receipt.status, "accepted");
    h.events.literalSent = true;
    const original = h.events.sent[0];
    h.events.sent[0] = original.replace(
      "To: " + target,
      "To: " + (target === to ? "Client@example.test" : to)
    );
    await assert.rejects(h.desktop.deliveryVerify(receipt.ticket));
    h.events.sent[0] = original.replace("@example.test\r\nSubject:", "@Example.test\r\nSubject:");
    assert.equal((await h.desktop.deliveryVerify(receipt.ticket)).status, "verified");
    assert.equal(h.confirmations, 0);
    await h.reopen();
    await h.run(draft, verdict);
    assert.equal(h.events.payloads.length, 1);
  });
test("委托登记与提案都拒绝把本人指定的地址本地段改掉", async (t) => {
  const h = await harness(t);
  const target = "Client@example.test";
  h.grant.to = target;
  const action = { op: "delegation", action: "grant", grant: h.grant } as const;
  assert.match(await h.configure(action), /未登记/);
  assert.match(await h.configure(action, weekly.replace(to, target)), /已登记/);
  await h.run(draft, verdict);
  assert.equal(h.events.smtpConnections, 0);
  assert.match(h.reports(), /核对/);
});

test("本人禁发兼容产品名称，仍区分条件、引文和正文", () => {
  for (const name of ["脉络", "Loomi", "LOOMI", "Ｌｏｏｍｉ"]) {
    const directive = "严禁通过 " + name + " 发邮件";
    assert.ok(ownerProhibitsMail(directive, to, "月报", "正文"));
    assert.equal(ownerProhibitsMail("如果没有批准，" + directive, to, "月报", "正文"), false);
    assert.equal(ownerProhibitsMail("", to, "月报", directive), false);
    assert.ok(ownerProhibitsMail("「Loomi」不得外传", to, "Loomi", "正文"));
    assert.equal(ownerProhibitsMail("「Loomi」不得外传", to, "脉络", "正文"), false);
  }
});

for (const at of ["server", "afterReview", "beforeData", "none", "broken"])
  test("本人已回复的定向核实 " + at, async (t) => {
    const h = await harness(t);
    h.grant.checkSenders = [];
    h.events.literalSent = true;
    h.grant.checkRecipients = [to];
    h.grant.condition = "每周五本人尚未回复时";
    const request = { op: "delegation", action: "grant", grant: h.grant } as const;
    const text = weekly.replace("每周五", h.grant.condition);
    assert.match(
      await h.configure(
        { ...request, grant: { ...h.grant, checkRecipients: ["stranger@example.test"] } },
        text
      ),
      /未登记/
    );
    assert.match(await h.configure(request, text), /已登记/);
    h.advance(10000);
    const reply = (recipient: string) =>
      h.events.sent.push(
        [
          "Message-ID: <manual@example.test>",
          "Subject: 已回复",
          "From: " + from,
          "To: " + recipient,
          "Date: " + new Date(h.now).toUTCString(),
          "Content-Type: text/plain; charset=utf-8",
          "",
          "本人已手动回复",
        ].join("\r\n")
      );
    reply("x" + to);
    if (at === "server" || at === "broken") reply(to);
    if (at === "beforeData")
      h.events.onData = async () => {
        reply(to);
      };
    if (at === "broken") h.events.wrongUid = true;
    let observed = false,
      calls = 0;
    const judge = (ctx: {
      coverage: { senders: string[]; sentTo: string[] };
      evidence: { kind: string; text: string }[];
      actual?: unknown;
    }) => {
      calls++;
      assert.deepEqual(ctx.coverage.senders, []);
      assert.deepEqual(ctx.coverage.sentTo, [to]);
      if (ctx.evidence.some((row) => row.kind === "sent" && row.text === "本人已手动回复")) {
        observed = true;
        return { decision: "wait", reason: "condition" };
      }
      if (ctx.actual && at === "afterReview") reply(to);
      return ctx.actual ? verdict : draft;
    };
    const issues = await h.run(judge, judge, judge);
    assert.equal(issues.length, Number(at === "broken"), issues.join());
    assert.equal(calls === 0, at === "broken");
    assert.equal(observed, at !== "none" && at !== "broken");
    const searches = h.events.imap.filter((c) => c.startsWith("UID SEARCH"));
    assert.ok(searches.length > 0 && searches.every((c) => c.endsWith(' TO "' + to + '"')));
    assert.equal(h.events.imap.includes('EXAMINE "INBOX"'), false);
    assert.equal(h.events.imap.includes("UID FETCH 1 (UID BODY.PEEK[])"), false);
    assert.equal(h.events.payloads.length, Number(at === "none"));
  });

for (const mode of ["condition", "evidence", "review", "timed", "reviewTimed", "unspecified"])
  test("纯事件委托保留缺证据和复核时间，重开及到期 " + mode, async (t) => {
    const h = await harness(t);
    h.grant.trigger = "event";
    h.grant.windows = [];
    await h.register();
    h.ingest();
    const timed = mode === "timed" || mode === "reviewTimed";
    const nextCheckAt = timed ? iso(h.now + 60000) : undefined;
    const answer =
      mode === "review" || mode === "reviewTimed"
        ? [
            { ...draft, evidence: ["O1"] },
            { ...verdict, missingEvidence: true, nextCheckAt },
          ]
        : [
            {
              decision: "wait",
              reason: mode === "condition" ? "condition" : mode === "unspecified" ? undefined : "evidence",
              nextCheckAt,
            },
          ];
    assert.deepEqual(await h.run(...answer), []);
    await h.reopen();
    assert.equal(h.desktop.delegations.due(h.now), false);
    h.advance(60000);
    assert.equal(h.desktop.delegations.due(h.now), timed);
    h.advance(11 * day);
    assert.equal(h.desktop.delegations.due(h.now), mode !== "condition");
    const report = await h.configure({ op: "delegation", action: "list" }, "查看");
    assert.match(report, mode === "condition" ? /条件未成立/ : /证据未齐/);
    assert.deepEqual(await h.run({ notice: null }), []);
    assert.equal(h.desktop.delegations.due(h.now), false);
    assert.equal(h.events.payloads.length, 0);
  });

test("重开后证据到达，先续查原触发件，之后再处理新事件", async (t) => {
  const h = await harness(t);
  h.grant.trigger = "event";
  h.grant.windows = [];
  await h.register();
  h.ingest();
  assert.deepEqual(await h.run({ decision: "wait", reason: "evidence" }), []);
  await h.reopen();
  assert.equal(h.desktop.delegations.due(h.now), false);
  h.advance(10000);
  h.events.inbox.push(h.events.inbox[0]);
  const second = h.ingest(2);
  h.db.prepare("UPDATE originals SET raw_text='批准' WHERE original_id=?").run(second);
  assert.equal(h.desktop.delegations.due(h.now), true);
  assert.deepEqual(
    await h.run((ctx: { evidence: { text: string }[] }) => {
      assert.deepEqual(
        ctx.evidence.map((o) => o.text),
        ["进展原件", "批准"]
      );
      return { ...draft, evidence: ["O1", "O2"] };
    }, verdict),
    []
  );
  assert.equal(h.events.payloads.length, 1);
  assert.deepEqual(await h.run({ decision: "wait", reason: "condition" }), []);
  assert.equal(h.desktop.delegations.due(h.now), false);
});

test("前台停止仅接受同域活动委托，不许撤回后再提交", async (t) => {
  const h = await harness(t);
  await h.register();
  const d = h.desktop.delegations;
  assert.deepEqual(d.listActive({ ...h.access.auth, revision: 2 }), []);
  const [m] = d.listActive(h.access.auth);
  assert.throws(() => d.revokeActive(m.id, "personal"));
  h.events.onData = async () => d.revokeActive(m.id, "work");
  await h.run(draft, verdict);
  assert.throws(() => d.revokeActive(m.id, "work"));
  assert.deepEqual(d.listActive(h.access.auth), []);
  assert.equal(h.events.payloads.length, 0);
  await h.reopen();
  assert.equal(h.desktop.delegations.due(h.now), false);
});

for (const phase of ["suspend", "disconnect", "claim", "permit"])
  test("提交中断后以持久许可为界处理 " + phase, async (t) => {
    const h = await harness(t);
    await h.register();
    if (phase === "suspend") h.desktop.suspend();
    else
      h.events.onData = async () => {
        throw new Error("broken");
      };
    await h.run(draft, verdict);
    assert.equal(h.events.payloads.length, 0);
    if (phase === "claim" || phase === "permit") {
      await h.desktop.close();
      const db = new DatabaseSync(join(h.root, "loom-core", "actions.sqlite"));
      try {
        assert.equal(
          db
            .prepare("UPDATE actions SET data=json_set(data,'$.status','attempting','$.submitted',json(?))")
            .run(phase === "claim" ? "false" : "true").changes,
          1
        );
      } finally {
        db.close();
      }
    }
    h.events.onData = async () => {};
    await h.reopen();
    h.advance(60000);
    assert.deepEqual(await h.run(draft, verdict), []);
    assert.equal(h.events.payloads.length, Number(phase !== "permit"));
    if (phase === "permit")
      assert.match(await h.configure({ op: "delegation", action: "list" }, "查询"), /执行结果未知/);
  });

test("阅读邮件前账号停用时记录核验中断，不误报邮件缺失", async (t) => {
  const h = await harness(t);
  await h.register();
  h.account.enabled = false;
  const issues = await h.run(draft, verdict);
  assert.equal(issues.length, 1);
  assert.doesNotMatch(issues[0], /邮件未核实/);
  assert.equal(h.events.imapConnections, 0);
  h.advance(3600001);
  assert.match(await h.configure({ op: "delegation", action: "list" }, "查询"), /核验中断/);
  assert.equal(h.events.payloads.length, 0);
});

test("提交前停止会传播中止信号，重开后仅重新核验，不能提交旧正文", async (t) => {
  const h = await harness(t);
  await h.register();
  const controller = new AbortController();
  h.deliveryOptions.signal = controller.signal;
  h.events.onData = async () => controller.abort();
  await assert.rejects(h.run(draft, verdict), { name: "AbortError" });
  assert.equal(h.events.payloads.length, 0);
  assert.match((await h.desktop.deliveryList())[0].detail, /提交前中断/);
  delete h.deliveryOptions.signal;
  h.events.onData = async () => {};
  await h.reopen();
  h.advance(60000);
  assert.equal(h.desktop.delegations.due(h.now), true);
  assert.deepEqual(await h.run({ decision: "wait", reason: "condition" }), []);
  assert.equal(h.events.payloads.length, 0);
});
