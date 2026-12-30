import assert from "node:assert/strict";
import test from "node:test";
import type { Access, ReadSession } from "../apps/desktop/src/CoreAccess.js";
import { mailBinding, readMailbox } from "../apps/desktop/src/CoreMail.js";
import type { HostJob } from "../apps/desktop/src/CoreReadSession.js";
import {
  collectLiteSources,
  readingsLite,
  syncLiteSources,
  toLiteOriginal,
} from "../apps/desktop/src/LiteSources.js";
import { parseRawMimeMessage } from "../apps/desktop/src/MailClient.js";
import { hash, type Binding, type ReadPage } from "../packages/context-loom/src/core/Contracts.js";
import { LoomLiteDb } from "../packages/context-loom/src/lite/LoomLiteDb.js";
import { mailboxServer, type MailSample } from "./fixtures/CoreMailbox.js";
import { noon, original, owner } from "./fixtures/CoreSamples.js";

const plain = "Content-Type: text/plain; charset=utf-8";
const html = "Content-Type: text/html; charset=utf-8";
const mixed = 'Content-Type: multipart/mixed; boundary="m+1"';
const alt = "Content-Type: multipart/alternative; boundary=alt";
const part = (text: string, ...headers: string[]) => [...headers, "", text].join("\r\n");
function multi(boundary: string, ...parts: string[]) {
  return [...parts.map((p) => "--" + boundary + "\r\n" + p), "--" + boundary + "--"].join("\r\n");
}
function sample(id: string, body: string, ...mimeHeaders: string[]): MailSample {
  return { id, body, title: "回执", mimeHeaders };
}
async function collect(server: Awaited<ReturnType<typeof mailboxServer>>, folder: "sent" | "mail" = "mail") {
  const binding = mailBinding(server.account, folder);
  const pages: ReadPage[] = [];
  for await (const p of readMailbox(server.account, binding, noon, new AbortController().signal))
    pages.push(p);
  return {
    items: pages.flatMap((p) => p.items),
    gaps: pages.flatMap((p) => p.gaps),
    complete: pages.at(-1)!.complete,
  };
}

test("T7 mixed IMAP retains every inline body, resolves alternatives and never reads named parts as message text", async (t) => {
  const server = await mailboxServer();
  t.after(() => server.close());
  const alternative = multi("alt", part("<p>重复版本</p>", html), part("请周五前回复", plain));
  const body = multi(
    "m+1",
    part("已收到 --m+1 周报", plain),
    part(alternative, alt),
    part("<p>更正为周四</p>", html),
    part("未注明类型的正文"),
    part("附件不应读取", plain, "Content-Disposition: attachment"),
    part("命名文件不应读取", plain + '; name="名单.txt"'),
    part("内联命名文件不应读取", plain, "Content-Disposition: inline;\r\n filename*=UTF-8''private.txt"),
    part("分段文件名不应读取", plain + "; name*0*=UTF-8''private; name*1*=.txt"),
    part("不解析命名的容器", alt, 'Content-Disposition: inline; filename="part.eml"'),
    part(Buffer.from("请以本次为准").toString("base64"), plain, "Content-Transfer-Encoding: base64")
  );
  server.inbox.push(sample("a", "序言\r\n" + body + "\r\n尾注", mixed));
  const read = await collect(server);
  assert.equal(read.complete, true, read.gaps.join());
  assert.deepEqual(
    read.items.map((o) => o.text),
    ["已收到 --m+1 周报\n\n请周五前回复\n\n更正为周四\n\n未注明类型的正文\n\n请以本次为准"]
  );
  assert.ok(read.items[0].mail?.direct);
  const sent = multi(
    "alt",
    part(multi("m+1", part("一", plain), part("二", plain)), mixed),
    part("<b>副本</b>", html)
  );
  server.sent.push(sample("b", sent, alt));
  const sentRead = await collect(server, "sent");
  assert.deepEqual(
    sentRead.items.map((o) => o.text),
    ["一\n\n二"]
  );
  assert.ok(sentRead.complete && sentRead.items[0].mail?.sentBySelf);
});

test("T7 a malformed nested MIME tree or truncated aggregate prevents a complete receipt without blocking adjacent UIDs", async (t) => {
  const server = await mailboxServer();
  t.after(() => server.close());
  const one = part("第一段", plain);
  const two = part("第二段", plain);
  const dangling = multi("m+1", one, two).split("\r\n--m+1--")[0];
  const inner = multi("alt", one, part("替代", html)).split("\r\n--alt--")[0];
  const bad: MailSample[] = [
    sample("unfinished", dangling, mixed),
    sample("unfinished-child", multi("m+1", one, part(inner, alt)), mixed),
    sample("undeclared", multi("m+1", one, part("正文", "Content-Type: multipart/mixed")), mixed),
    sample("bad-part", multi("m+1", one, "Content-Type: text/plain\r\n正文"), mixed),
    sample("duplicate", multi("m+1", one, part("不确定", plain, html)), mixed),
    sample("ambiguous-boundary", multi("m+1", one, two), mixed + "; boundary=other"),
    sample("named-only", "这是独立文件", plain, "Content-Disposition: attachment"),
    sample(
      "broken-base64",
      multi("m+1", one, part("???", plain, "Content-Transfer-Encoding: base64")),
      mixed
    ),
    sample("aggregate", multi("m+1", one, part("x".repeat(256000), plain)), mixed),
  ];
  const good = sample("ok", "相邻邮件", plain);
  server.inbox.push(good, ...bad, ...Array.from({ length: 7 }, (_, i) => sample("ok" + i, "新邮件", plain)));
  const read = await collect(server);
  assert.deepEqual(
    read.items.map((o) => o.object),
    ["99/17", "99/16", "99/15", "99/14", "99/13", "99/12", "99/11", "99/1"]
  );
  assert.equal(read.complete, false);
  for (let id = 2; id <= 10; id++)
    assert.ok(
      read.gaps.some((g) => g.startsWith("UID " + id + " ")),
      "UID " + id
    );
  const now = Date.parse(noon);
  t.mock.method(Date, "now", () => now);
  const binding = mailBinding(server.account, "mail");
  const store = new LoomLiteDb(":memory:");
  t.after(() => store.close());
  const access = {
    enabled: true,
    auth: { revision: 1, engine: "test", selection: owner, bindings: [binding] },
    options: { projects: [], chats: [] },
  } as unknown as Access;
  const run = async () => {
    const controller = new AbortController();
    const streams = new Map<string, AsyncIterator<ReadPage>>();
    const session = {
      token: "mime-partial",
      access,
      controller,
      async handle(job: HostJob) {
        const q = job.query;
        if (q.kind === "check") return;
        if (q.kind === "release") {
          const it = streams.get(q.source);
          streams.delete(q.source);
          await it?.return?.(undefined);
          return;
        }
        if (q.kind === "pull") {
          let it = streams.get(q.binding.source);
          if (!it) {
            it = readMailbox(server.account, q.binding, q.until, controller.signal, q.known ?? [])[
              Symbol.asyncIterator
            ]();
            streams.set(q.binding.source, it);
          }
          const next = await it.next();
          if (next.done) {
            streams.delete(q.binding.source);
            return null;
          }
          if (!next.value.next) {
            streams.delete(q.binding.source);
            await it.return?.(undefined);
          }
          return next.value;
        }
        return undefined;
      },
    } as unknown as ReadSession;
    await collectLiteSources(store, session);
    return readingsLite(store, access)[0]!;
  };
  const first = await run();
  assert.equal(first.status, "partial");
  assert.equal(first.received, 8);
  const start = server.commands.length;
  assert.equal((await run()).status, "partial");
  assert.deepEqual(
    server.commands.slice(start).filter((c) => c.endsWith("BODY.PEEK[])")),
    bad.map((_, i) => "UID FETCH " + (10 - i) + " (UID BODY.PEEK[])")
  );
});

test("T7 pre-fix UID is fetched once under the same binding, then verified mail skips body download without mutating bytes", async (t) => {
  const now = Date.parse(noon);
  t.mock.method(Date, "now", () => now);
  const server = await mailboxServer();
  t.after(() => server.close());
  const binding: Binding = mailBinding(server.account, "mail");
  const store = new LoomLiteDb(":memory:");
  t.after(() => store.close());
  const access = {
    enabled: true,
    auth: { revision: 1, engine: "test", selection: owner, bindings: [binding] },
    options: { projects: [], chats: [] },
  } as unknown as Access;
  syncLiteSources(store, access);
  const body = multi("m+1", part("周报已收", plain), part("请周五前回复", plain));
  server.inbox.push(sample("old", body, mixed), sample("current", "普通正文", plain));
  const bytes = () => server.inbox.map((m) => Buffer.from(server.render(m, false)));
  const before = bytes();
  const old = original("周报已收", "99/1", { version: hash(before[0].toString()) });
  store.ingestVersion(toLiteOriginal(binding, old, now), "direct");
  const run = async () => {
    const controller = new AbortController();
    const streams = new Map<string, AsyncIterator<ReadPage>>();
    const session = {
      token: "mime-upgrade",
      access,
      controller,
      async handle(job: HostJob) {
        const q = job.query;
        if (q.kind === "check") return;
        if (q.kind === "release") {
          const it = streams.get(q.source);
          streams.delete(q.source);
          await it?.return?.(undefined);
          return;
        }
        if (q.kind === "pull") {
          let it = streams.get(q.binding.source);
          if (!it) {
            it = readMailbox(server.account, q.binding, q.until, controller.signal, q.known ?? [])[
              Symbol.asyncIterator
            ]();
            streams.set(q.binding.source, it);
          }
          const next = await it.next();
          if (next.done) {
            streams.delete(q.binding.source);
            return null;
          }
          if (!next.value.next) {
            streams.delete(q.binding.source);
            await it.return?.(undefined);
          }
          return next.value;
        }
        return undefined;
      },
    } as unknown as ReadSession;
    const collected = await collectLiteSources(store, session);
    return { collected, coverage: readingsLite(store, access)[0]! };
  };
  const fetched = () => server.commands.filter((c) => c.endsWith("BODY.PEEK[])"));
  const first = await run();
  assert.equal(first.coverage.status, "complete", first.collected.gaps.join());
  assert.deepEqual(fetched(), ["UID FETCH 2 (UID BODY.PEEK[])", "UID FETCH 1 (UID BODY.PEEK[])"]);
  const active = () =>
    store.db
      .prepare(
        "SELECT source_id, external_object, version_stamp, raw_text FROM originals WHERE active=1 ORDER BY external_object"
      )
      .all() as Array<{
      source_id: string;
      external_object: string;
      version_stamp: string;
      raw_text: string;
    }>;
  const current = active();
  assert.deepEqual(
    current.map((o) => o.raw_text),
    ["周报已收\n\n请周五前回复", "普通正文"]
  );
  assert.notEqual(current[0]!.version_stamp, old.version);
  assert.ok(current.every((o) => o.source_id === binding.source));
  const index = server.commands.length;
  const again = await run();
  assert.equal(again.coverage.status, "complete");
  assert.equal(again.collected.added, 0);
  assert.deepEqual(
    server.commands.slice(index).map((c) => c.split(" ")[0]),
    ["LOGIN", "EXAMINE", "UID"]
  );
  assert.ok(server.commands.at(-1)?.startsWith("UID SEARCH SINCE "));
  assert.deepEqual(active(), current);
  assert.deepEqual(bytes(), before);
  assert.ok(
    server.commands.every((c) =>
      /^(?:LOGIN$|EXAMINE "INBOX"$|UID SEARCH SINCE |UID FETCH [\d,]+ \(UID (?:RFC822\.SIZE )?BODY\.PEEK\[)/.test(
        c
      )
    )
  );
});

test("shared mail preview still accepts header-only calls, prefers plain alternatives and caps text", () => {
  const header = "Subject: preview\r\n";
  assert.equal(parseRawMimeMessage(header + "\r\n").subject, "preview");
  const raw = header + part(multi("alt", part("正文".repeat(2500), plain), part("<p>重复</p>", html)), alt);
  assert.equal(parseRawMimeMessage(raw).textBody, "正文".repeat(2000));
});

test("T7 related MIME uses only its root, rejects ambiguous roots and enforces the depth limit", async (t) => {
  const server = await mailboxServer();
  t.after(() => server.close());
  const related = 'Content-Type: multipart/related; start="<main>"; boundary=rel';
  const resource = part("内嵌资源", plain, "Content-ID: <asset>");
  const root = part("<p>本次安排</p>", html, "Content-ID: <main>");
  const nested = (count: number) => {
    let node = part("实际正文", plain);
    for (let i = 0; i < count; i++) {
      node = part(multi("b" + i, node), "Content-Type: multipart/mixed; boundary=b" + i);
    }
    return node;
  };
  const one = part("首段", plain);
  server.inbox.push(
    sample("root", multi("rel", resource, root), related),
    sample("missing", multi("m+1", one, part(multi("rel", resource), related)), mixed),
    sample("ambiguous", multi("rel", root, root), related),
    sample("allowed", multi("m+1", one, nested(5)), mixed),
    sample("excessive", multi("m+1", one, nested(6)), mixed)
  );
  const read = await collect(server);
  assert.deepEqual(
    read.items.map((o) => o.text),
    ["首段\n\n实际正文", "本次安排"]
  );
  assert.equal(read.complete, false);
  assert.ok([2, 3, 5].every((id) => read.gaps.some((g) => g.startsWith("UID " + id + " "))));
});

test("T7 Unicode line breaks in prose cannot close the MIME tree and a dangling transfer escape stays unread", async (t) => {
  const server = await mailboxServer();
  t.after(() => server.close());
  const lead = "周报\u2028--m+1--\r\n请复核";
  const note = part(lead, plain);
  const qp = "Content-Transfer-Encoding: quoted-printable";
  server.inbox.push(
    sample("ok", multi("m+1", note, part("next=20line", plain, qp)), mixed),
    sample("broken", multi("m+1", part("开头", plain), part("incompl=", plain, qp)), mixed)
  );
  const read = await collect(server);
  assert.deepEqual(
    read.items.map((o) => o.text),
    [lead + "\n\nnext line"]
  );
  assert.equal(read.complete, false);
  assert.ok(read.gaps.some((g) => g.startsWith("UID 2 ")));
});
