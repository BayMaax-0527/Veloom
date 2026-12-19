import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type AddressInfo, type Socket } from "node:net";
import test from "node:test";
import { mailBinding, readMailbox, type MailRestriction } from "../apps/desktop/src/CoreMail.js";
import { mailboxServer } from "./fixtures/CoreMailbox.js";
import { noon } from "./fixtures/CoreSamples.js";

async function collect(read: ReturnType<typeof readMailbox>) {
  const pages = [];
  for await (const page of read) pages.push(page);
  return pages;
}

const live = () => new AbortController().signal;
const start = Date.parse(noon) - 60_000;
const sender = "Lead@EXAMPLE.test";
const sample = { id: "sample", title: "回执", body: "已收到", when: new Date(start - 60_000).toISOString() };
const arrived = new Date(start + 10_000).toISOString();
const restriction: MailRestriction = { kind: "sender", start, target: sender, live() {} };

test("IMAP 建连和握手取消立即关闭本地连接，不进入认证", { timeout: 5000 }, async (t) => {
  const fixture = await mailboxServer();
  t.after(() => fixture.close());
  for (const imapTls of [true, false]) {
    const server = createServer();
    const received: Buffer[] = [];
    const controller = new AbortController();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const connecting = once(server, "connection");
    const account = { ...fixture.account, imapTls, imapPort: (server.address() as AddressInfo).port };
    const pending = readMailbox(account, mailBinding(account, "mail"), noon, controller.signal).next();
    const [socket] = (await connecting) as [Socket];
    socket.on("data", (chunk) => received.push(chunk));
    socket.on("error", () => {});
    const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
    try {
      controller.abort();
      await assert.rejects(pending, { name: "AbortError" });
      await closed;
      assert.ok(!Buffer.concat(received).includes("LOGIN"));
    } finally {
      socket.destroy();
      server.close();
    }
  }
});

test("IMAP 已发送目录保留修改版 UTF-7、转义字符、中文和 literal 原名", async (t) => {
  for (const [name, literal] of [
    ["&XfJT0ZAB-", false],
    ['项目 "甲" \\ 已发送', false],
    ["归档/已发送", true],
  ] as const) {
    const server = await mailboxServer(name, literal);
    t.after(() => server.close());
    server.sent.push(sample);
    const binding = mailBinding(server.account, "sent");
    const page = await collect(readMailbox(server.account, binding, noon, live()));
    assert.equal(page[0].items.length, 1, server.commands.join("\n"));
    assert.ok(server.commands.includes("EXAMINE " + JSON.stringify(name)));
  }
});

test("定向收件按到达时间判断迟到来信，保留信头，旧清除边界和地址大小写仍生效", async (t) => {
  const server = await mailboxServer();
  t.after(() => server.close());
  const binding = mailBinding(server.account, "mail");
  server.inbox.push(
    { ...sample, sender: "Lead@example.test", arrived },
    { ...sample, id: "not-this-local", sender: "lead@example.test", arrived },
    { ...sample, id: "early", sender, when: arrived, arrived: sample.when },
    { ...sample, id: "invalid", sender, internalDate: "31-Feb-2026 12:00:00 +0000" }
  );
  const run = (clearedAt?: number) =>
    collect(readMailbox(server.account, binding, noon, live(), [], { ...restriction, clearedAt }));
  const [page] = await run();
  assert.deepEqual(
    page.items.map((item) => item.when),
    [arrived]
  );
  assert.ok(page.items[0].locator.includes(sample.when));
  assert.equal(page.items[0].actor, "Lead@example.test");
  assert.ok(page.gaps.some((gap) => gap.includes("UID 4")));
  assert.equal((await run(start))[0].items.length, 0);
  assert.deepEqual(
    server.commands.filter((cmd) => cmd.includes("PEEK[]")),
    ["UID FETCH 1 (UID BODY.PEEK[])"]
  );
});

test("已发送定向读取仅接受本人发给指定 To 的正文，其他地址和身份待核实的邮件不作凭据", async (t) => {
  const server = await mailboxServer();
  t.after(() => server.close());
  const scope: MailRestriction = { ...restriction, kind: "recipient" };
  const sent = mailBinding(server.account, "sent");
  const inbox = mailBinding(server.account, "mail");
  await assert.rejects(readMailbox(server.account, inbox, noon, live(), [], scope).next());
  server.sent.push(
    { ...sample, when: arrived, to: "a@example.test, Lead@example.test" },
    { ...sample, when: arrived, to: "lead@example.test" },
    { ...sample, when: arrived, to: "Lead@example.test", sender: "other@example.test" },
    { ...sample, when: arrived, to: "unknown" }
  );
  const [page] = await collect(readMailbox(server.account, sent, noon, live(), [], scope));
  assert.deepEqual(
    page.items.map((item) => item.text),
    [sample.body]
  );
  assert.equal(page.items[0].mail?.recipient, "a@example.test, Lead@example.test");
  assert.ok(server.commands.some((cmd) => cmd.endsWith(' TO "' + sender + '"')));
  assert.ok(!server.commands.some((cmd) => cmd === "UID FETCH 2 (UID BODY.PEEK[])"));
  assert.ok([3, 4].every((uid) => page.gaps.some((gap) => gap.includes("UID " + uid))));
});

test("定向收件游标只推进到已接收且无缺口的整页，取消、未到期和 UIDVALIDITY 变化都可恢复", async (t) => {
  const server = await mailboxServer();
  t.after(() => server.close());
  const binding = mailBinding(server.account, "mail");
  for (let i = 0; i < 18; i++) server.inbox.push({ ...sample, id: String(i), sender, arrived });
  server.refused.add(17);
  let cursor: MailRestriction["cursor"];
  const read = () =>
    readMailbox(server.account, binding, noon, live(), [], {
      ...restriction,
      cursor,
      onCursor(value) {
        cursor = value;
      },
    });
  const interrupted = read();
  await interrupted.next();
  await interrupted.return(undefined);
  assert.equal(cursor, undefined);
  const full = await collect(read());
  assert.equal(full[0].items.length, 16);
  assert.equal(full[1].complete, false);
  assert.deepEqual(cursor, { namespace: "99", uid: 16 });
  server.refused.clear();
  server.inbox.push({
    ...sample,
    id: "later",
    sender,
    arrived: new Date(Date.parse(noon) + 10000).toISOString(),
  });
  const resumed = await collect(read());
  assert.ok(server.commands.some((cmd) => cmd.endsWith(" UID 17:*")));
  assert.deepEqual(
    resumed[0].items.map((item) => item.object),
    ["99/17", "99/18"]
  );
  assert.deepEqual(cursor, { namespace: "99", uid: 16 });
  server.inbox[18].arrived = arrived;
  await collect(read());
  assert.deepEqual(cursor, { namespace: "99", uid: 19 });
  assert.equal((await collect(read()))[0].items.length, 0);
  server.bumpValidity();
  assert.equal((await collect(read()))[0].items.length, 16);
  assert.deepEqual(cursor, { namespace: "100", uid: 19 });
});
