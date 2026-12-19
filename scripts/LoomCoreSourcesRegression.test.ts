import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { link, mkdir, readFile, rename, symlink, utimes, writeFile } from "node:fs/promises";
import { linkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  projectBinding,
  readProject,
  readCaptures,
  captureBinding,
  verifyWorkspaceVersion,
} from "../apps/desktop/src/CoreSources.js";
import { saveQuickInboxCapture } from "../apps/desktop/src/QuickInbox.js";
import { mailBinding, readMailbox } from "../apps/desktop/src/CoreMail.js";
import { GLOBAL_LOOM_ID } from "../packages/shared/src/LoomTypes.js";
import type {
  Services,
  ReadPage,
  ReadIndex,
  StoredOriginal,
  Request,
} from "../packages/context-loom/src/core/Contracts.js";
import { CoreDatabase } from "../packages/context-loom/src/core/Database.js";
import { dayMs, Journal } from "../packages/context-loom/src/core/Journal.js";
import { Pipeline } from "../packages/context-loom/src/core/Pipeline.js";
import { batches, extractRequest } from "../packages/context-loom/src/core/Evidence.js";
import { names, setUp } from "./fixtures/CoreHarness.js";
import { fixtureModel } from "./fixtures/CoreReplay.js";
import { mailboxServer } from "./fixtures/CoreMailbox.js";
import { noon, samples, isolatedRoot, workspace, original, page } from "./fixtures/CoreSamples.js";

const live = () => new AbortController().signal;
const when = (age: number) => new Date(Date.parse(noon) - age * dayMs);
async function project(t: TestContext) {
  const path = join(isolatedRoot(t), "documents");
  await mkdir(path);
  const item = { path, name: "Project", id: "fixture" };
  const binding = await projectBinding(item);
  const file = async (name: string, contents = name, age = 1) => {
    const target = join(path, name);
    await writeFile(target, contents);
    await utimes(target, when(age), when(age));
  };
  return { item, binding, file, path };
}
async function list(stream: AsyncIterable<ReadPage>) {
  const pages = [];
  for await (const p of stream) pages.push(p);
  return { items: pages.flatMap((p) => p.items), gaps: pages.flatMap((p) => p.gaps), pages };
}
function irrelevant(req: Request) {
  assert.equal(req.stage, "S1");
  const { origins } = JSON.parse(req.input) as { origins: Array<{ id: string }> };
  return {
    reported: fixtureModel,
    text: JSON.stringify({
      documents: [],
      matters: [],
      ignoredOrigins: origins.map((o) => ({ originId: o.id, reason: "无业务信息" })),
    }),
  };
}
const active = (db: CoreDatabase) => db.items<StoredOriginal>("SELECT data FROM originals WHERE active=1");

test("T7 project crosses multiple runs, restart, no-op, same size and mtime change, insertion, removal and old baseline", async (t) => {
  const { item, binding, file, path } = await project(t);
  for (let n = 0; n < 247; ++n) await file("item" + n + ".md", "word" + n);
  const h = setUp(t, [binding]);
  const seen: string[] = [],
    inputs: ReadIndex[] = [];
  const services: Services = {
    ...h.service,
    async infer(req) {
      return irrelevant(req);
    },
    async *read(b, { until, signal, known }) {
      inputs.push(known);
      for await (const p of readProject(b, item, until, signal, known)) {
        seen.push(...p.items.map((i) => i.object));
        yield p;
      }
    },
  };
  const first = await h.run(services);
  assert.equal(first.status, "partial");
  assert.ok(first.issues.some((x) => x.includes("分页")));
  assert.equal(first.calls.length, 15);
  assert.equal(seen.length, 240);
  const [progress] = h.journal.coverage();
  assert.equal(progress.status, "partial");
  assert.ok(progress.next && progress.fingerprint);
  assert.equal(progress.received, 240);
  assert.equal(progress.processed, 240);
  h.db.close();
  const db = new CoreDatabase(h.root);
  t.after(() => db.close());
  const journal = new Journal(db, () => Date.parse(noon));
  const run = () =>
    new Pipeline(journal, journal.start(fixtureModel, db.auth.revision), services, live()).execute();
  await file("new.md", "new", 0.05);
  const next = await run();
  assert.equal(next.status, "completed", next.issues.join());
  assert.equal(inputs[1].length, 240);
  assert.equal(seen.length, 248);
  assert.equal(new Set(seen).size, seen.length);
  assert.equal(journal.coverage()[0].received, 248);
  assert.equal(journal.coverage()[0].processed, 248);
  assert.equal((await run()).calls.length, 0);
  assert.equal(seen.length, 248);
  const old = active(db).find((i) => i.object === "item0.md")!;
  assert.ok(await verifyWorkspaceVersion(item, binding.source, old.object, old.version));
  await file(old.object, "wordZ");
  await rename(join(path, "item1.md"), join(path, "item1.old"));
  assert.ok(!(await verifyWorkspaceVersion(item, binding.source, old.object, old.version)));
  const changed = await run();
  assert.equal(changed.calls.length, 1);
  assert.equal(seen.length, 249);
  assert.equal(active(db).length, 247);
  assert.ok(!active(db).some((o) => o.object === "item1.md" || o.version === old.version));
  assert.equal(await readFile(join(path, old.object), "utf8"), "wordZ");
});

test("T7 real, hidden, backup and legacy roots, symlinks, hard links, unsupported documents, truncation and time windows", async (t) => {
  const { item, binding, file, path } = await project(t);
  for (const name of [
    "looms",
    "loom-core",
    "loom2",
    "VeloomLoom",
    "BACKUPS",
    ".veloom",
    "veloom-backup-1",
    "nested",
  ]) {
    const dir = join(path, name);
    await mkdir(dir);
    await file(name + "/summary.md", "not allowed");
    if (name === "nested") await mkdir(join(dir, "notes"));
    else await assert.rejects(() => projectBinding({ ...item, path: dir }));
  }
  await file("plain.md", "ok");
  await file("old.txt", "outside", 31);
  await file("early.csv", "future", -0.1);
  await file("edge.rst", "edge", 30);
  await file("ignored.pdf", "not parsed");
  await file("oversize.txt", "x".repeat(256001));
  await file("binary.md", "binary\0body");
  await file(".hidden.md", "private");
  await symlink(join(path, "looms"), join(path, "redirect"));
  await symlink(join(path, "looms/summary.md"), join(path, "misleading.md"));
  await link(join(path, "looms/summary.md"), join(path, "hard.md"));
  await assert.rejects(() => projectBinding({ ...item, path: join(path, "redirect") }));
  const r = await list(readProject(binding, item, noon, live()));
  assert.deepEqual(
    r.items.map((f) => f.text),
    ["ok", "edge"]
  );
  for (const gap of ["oversize.txt", "binary.md", "hard.md", "misleading.md", "ignored.pdf", "redirect"]) {
    assert.ok(
      r.gaps.some((g) => g.includes(gap)),
      gap
    );
  }
  assert.equal(r.pages.at(-1)!.complete, false);
  const other = await project(t);
  await assert.rejects(list(readProject(binding, other.item, noon, live())));
  assert.ok(!(await verifyWorkspaceVersion(other.item, binding.source, "plain.md", r.items[0].version)));
});

test("T7 S1 sees current priority first and shallower days 8–30, no fresh credits on missing stream", async (t) => {
  const h = setUp(t, [workspace]);
  const items = [7, 30, 0, 2, 6.99].map((age, i) =>
    original("work" + i, String(i), { when: when(age).toISOString() })
  );
  const grant = h.journal.start(fixtureModel, h.db.auth.revision);
  h.journal.receive(grant, page(workspace, items), new Set(), "");
  const blocks = batches(h.db, noon).flat();
  const request = extractRequest(blocks, noon);
  assert.deepEqual(
    JSON.parse(request.input).blocks.map((b: { depth: string }) => b.depth),
    ["full", "full", "full", "overview", "overview"]
  );
  h.journal.cancel();
  const result = await h.run({ ...h.service, async *read() {} });
  assert.equal(result.status, "partial");
  assert.equal(result.calls.length, 0);
  const [status] = h.journal.coverage();
  assert.equal(status.status, "failed");
  assert.equal(status.received, 0);
  assert.equal(status.blocks, 0);
  assert.ok(!status.next && !status.fingerprint);
  assert.equal(active(h.db).length, items.length, "failed listing does not erase previous membership");
});
test("T7 read-only IMAP sessions use EXAMINE and PEEK, resume after 240, check membership and reset on UIDVALIDITY", async (t) => {
  const service = await mailboxServer();
  t.after(() => service.close());
  const b = mailBinding(service.account, "mail");
  const h = setUp(t, [b]);
  for (let i = 0; i < 247; i++)
    service.inbox.push({ id: String(i), body: "第" + i + "封", title: "newsletter" });
  const run = () =>
    h.run({
      ...h.service,
      async infer(req) {
        return irrelevant(req);
      },
      read(binding, { until, signal, known }) {
        return readMailbox(service.account, binding, until, signal, known);
      },
    });
  const count = () => service.commands.filter((c) => c.includes("BODY.PEEK[]")).length;
  const sizes = () => service.commands.filter((c) => c.includes("RFC822.SIZE")).length;
  assert.equal((await run()).status, "partial");
  assert.equal(count(), 240);
  assert.equal(sizes(), 15);
  assert.ok(h.journal.coverage()[0].next);
  assert.equal((await run()).status, "completed");
  assert.equal(count(), 247);
  assert.equal(sizes(), 16);
  assert.equal((await run()).calls.length, 0);
  assert.equal(count(), 247);
  assert.equal(sizes(), 16);
  service.inbox.push({ id: "direct", body: "新的", title: "关键邮件" });
  service.gone.add(7);
  assert.equal((await run()).status, "completed");
  assert.equal(active(h.db).length, 247);
  assert.ok(!active(h.db).some((i) => i.object === "99/7"));
  assert.equal(count(), 248);
  assert.equal(sizes(), 17);
  service.bumpValidity();
  service.inbox.splice(3);
  assert.equal((await run()).status, "completed");
  assert.equal(count(), 251);
  assert.equal(sizes(), 18);
  assert.ok(active(h.db).every((i) => i.object.startsWith("100/")));
  assert.equal(h.journal.coverage()[0].received, 3);
  assert.ok(
    service.commands.every((c) =>
      /^(LOGIN$|EXAMINE "INBOX"$|UID SEARCH SINCE |UID FETCH \d+ \(UID BODY\.PEEK\[\]\)$|UID FETCH \d+(?:,\d+){0,15} \(UID RFC822\.SIZE BODY\.PEEK\[HEADER\.FIELDS \(DATE\)\] INTERNALDATE\)$)/.test(
        c
      )
    )
  );
});

test("T7 one failed or mismatched IMAP UID does not discard verified messages or certify the folder", async (t) => {
  const service = await mailboxServer();
  t.after(() => service.close());
  const b = mailBinding(service.account, "mail");
  const sent = mailBinding(service.account, "sent");
  for (let i = 0; i < 6; ++i)
    service.inbox.push({
      id: String(i),
      title: "item",
      body: "body" + i,
      ccOnly: i === 0,
      when: when([1, 1, 1, 1, 31, -1][i]).toISOString(),
    });
  service.refused.add(2);
  service.wrongUid.add(3);
  const r = await list(readMailbox(service.account, b, noon, live()));
  assert.deepEqual(
    r.items.map((i) => i.text.trim()),
    ["body3", "body0"]
  );
  assert.ok(r.items[0].mail?.direct && !r.items[1].mail?.direct);
  assert.ok(!r.pages[0].complete);
  assert.ok([2, 3].every((n) => r.gaps.some((g) => g.includes("UID " + n))));
  service.setUnavailable(true);
  await assert.rejects(list(readMailbox(service.account, sent, noon, live())), /已发送/);
  await assert.rejects(list(readMailbox({ ...service.account, enabled: false }, b, noon, live())), /授权/);
  const unsafe = { ...service.account, imapHost: "example.test" };
  await assert.rejects(list(readMailbox(unsafe, mailBinding(unsafe, "mail"), noon, live())), /TLS/);
  const cancelled = new AbortController();
  cancelled.abort();
  await assert.rejects(list(readMailbox(service.account, b, noon, cancelled.signal)), /abort/i);
});

test("T3 address-like display names never confer identity, CC ownership or a verified sent receipt", async (t) => {
  const server = await mailboxServer();
  t.after(() => server.close());
  const mine = server.account.email;
  const sample = { id: "incoming", body: "本次问题", title: "项目复核" };
  server.inbox.push(
    { ...sample, ccOnly: true, to: '"' + mine + '" <other@example.test>' },
    { ...sample, id: "real", to: '"Chen, C." <' + mine + ">, other@example.test" },
    { ...sample, id: "ambiguous", sender: "lead@example.test\r\nFrom: other@example.test" },
    { ...sample, id: "several", reply: "one@example.test> <two" }
  );
  const incoming = await list(readMailbox(server.account, mailBinding(server.account, "mail"), noon, live()));
  assert.equal(incoming.items.length, 3);
  assert.equal(incoming.items.find((i) => i.object === "99/1")!.mail!.direct, false);
  assert.equal(incoming.items.find((i) => i.object === "99/2")!.mail!.direct, true);
  assert.equal(incoming.items.find((i) => i.object === "99/4")!.mail!.replyTo, "");
  assert.ok(incoming.gaps.some((g) => g.includes("UID 3")));
  server.sent.push({
    ...sample,
    id: "sent",
    reply: "incoming",
    sender: '"' + mine + '" <other@example.test>',
  });
  const sent = mailBinding(server.account, "sent");
  const outgoing = await list(readMailbox(server.account, sent, noon, live()));
  assert.equal(outgoing.items[0].mail!.sentBySelf, false);
  server.setSpecialSent(false);
  await assert.rejects(list(readMailbox(server.account, sent, noon, live())), /未明确标识/);
});

test("T7 work and personal quick captures stay separate, preserve pagination, skip future days and never send images", async (t) => {
  const dataDir = isolatedRoot(t);
  const image = {
    fileName: "private.png",
    mimeType: "image/png" as const,
    dataBase64:
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  };
  for (const age of [1, 2, 3, 4, 5, 6, 7, 8, 15, 31, -1]) {
    for (const domainScope of ["work", "personal"] as const) {
      await saveQuickInboxCapture({
        dataDir,
        projectId: GLOBAL_LOOM_ID,
        now: when(age),
        input: { text: domainScope + ":" + age, domainScope, images: age === 3 ? [image] : undefined },
      });
    }
  }
  for (const domain of ["work", "personal"] as const) {
    const result = await list(readCaptures(captureBinding(domain), dataDir, noon, live()));
    assert.ok(result.pages.length >= 3);
    assert.equal(result.items.length, 9);
    assert.ok(result.items.every((item) => item.text.startsWith(domain + ":")));
    assert.ok(!JSON.stringify(result).match(/assets|\.png|iVBOR/));
    assert.ok(result.gaps.some((s) => s.includes("附件")));
    assert.equal(new Set(result.items.map((i) => i.object)).size, 9);
  }
});
test("T7 unrelated workspace entries never displace the last document, while real candidates remain bounded", async (t) => {
  const { item, binding, file, path } = await project(t);
  for (let i = 0; i < 5000; ++i) writeFileSync(join(path, "a" + i + ".png"), "");
  await file("z.md", "本周确认");
  const result = await list(readProject(binding, item, noon, live()));
  assert.deepEqual(
    result.items.map((i) => i.object),
    ["z.md"]
  );
  assert.ok(result.pages.at(-1)!.complete);
  assert.deepEqual(result.gaps, []);
  for (let i = 0; i < 23; ++i) writeFileSync(join(path, "a" + i + ".pdf"), "");
  // Cheap test entries outside the time window still require metadata checks.
  for (let i = 0; i < 10; ++i) {
    const source = "old" + i + ".txt";
    await file(source, "old", 31);
    for (let j = 0; j < 499; ++j) linkSync(join(path, source), join(path, "b" + i + "_" + j + ".txt"));
  }
  const capped = await list(readProject(binding, item, noon, live()));
  assert.equal(capped.pages.at(-1)!.complete, false);
  assert.match(capped.gaps[0], /上限/);
  assert.equal(capped.gaps.length, 20);
  assert.match(capped.gaps.at(-1)!, /另有 5 处未读/);
  assert.equal(capped.items.length, 0);
});

test("T7 a 33 MiB literal cannot interrupt its page or force repeated transfers of adjacent inbox mail", async (t) => {
  const server = await mailboxServer();
  t.after(() => server.close());
  const inbox = mailBinding(server.account, "mail");
  const h = setUp(t, [inbox]);
  const sample = { title: "月刊", body: "本期摘要" };
  server.inbox.push(
    { ...sample, id: "one" },
    { ...sample, id: "big", literalBytes: 33 * 1024 * 1024 },
    { ...sample, id: "three" }
  );
  const run = () =>
    h.run({
      ...h.service,
      read(b, { until, signal, known }) {
        return readMailbox(server.account, b, until, signal, known);
      },
    });
  assert.equal((await run()).status, "partial");
  const [state] = h.journal.coverage();
  assert.equal(state.received, 2, state.gaps.join());
  assert.equal(state.status, "partial");
  assert.ok(state.gaps.some((g) => /UID 2.*过大/.test(g)));
  assert.deepEqual(
    active(h.db)
      .map((i) => i.object)
      .sort(),
    ["99/1", "99/3"]
  );
  const next = await run();
  assert.equal(next.status, "partial");
  assert.equal(next.calls.length, 0);
  assert.equal(h.journal.coverage()[0].received, 2);
  assert.deepEqual(
    server.commands.filter((c) => c.startsWith("UID FETCH")),
    [
      "UID FETCH 3,2,1 (UID RFC822.SIZE BODY.PEEK[HEADER.FIELDS (DATE)] INTERNALDATE)",
      "UID FETCH 3 (UID BODY.PEEK[])",
      "UID FETCH 1 (UID BODY.PEEK[])",
      "UID FETCH 2 (UID RFC822.SIZE BODY.PEEK[HEADER.FIELDS (DATE)] INTERNALDATE)",
    ]
  );
});

test("T7 missing, ambiguous or invalid size data leaves only the corresponding UID unread", async (t) => {
  const server = await mailboxServer();
  t.after(() => server.close());
  for (let i = 1; i <= 5; ++i) server.inbox.push({ id: String(i), title: "月报", body: "第" + i + "期" });
  server.inbox[4].uidAfterBody = true;
  server.missingSize.add(2);
  server.duplicateSize.add(3);
  server.inbox[3].literalBytes = 0;
  const result = await list(readMailbox(server.account, mailBinding(server.account, "mail"), noon, live()));
  assert.deepEqual(
    result.items.map((i) => i.object),
    ["99/5", "99/1"]
  );
  assert.deepEqual(
    server.commands.filter((c) => c.includes("BODY.PEEK[]")),
    ["UID FETCH 5 (UID BODY.PEEK[])", "UID FETCH 1 (UID BODY.PEEK[])"]
  );
  assert.equal(result.pages[0].complete, false);
  assert.ok([2, 3, 4].every((n) => result.gaps.some((g) => g.includes("UID " + n))));
  server.missingSize.clear();
  server.duplicateSize.clear();
  server.inbox[3].literalBytes = 8;
  server.wrongUid.add(5);
  const mismatch = await list(readMailbox(server.account, mailBinding(server.account, "mail"), noon, live()));
  assert.deepEqual(
    mismatch.items.map((i) => i.object),
    ["99/3", "99/2", "99/1"]
  );
  assert.ok([4, 5].every((n) => mismatch.gaps.some((g) => g.includes("UID " + n))));
  assert.equal(mismatch.pages[0].complete, false);
});

test("T3 an oversized sent item prevents unverified reply suggestions without fetching its body", async (t) => {
  const server = await mailboxServer();
  t.after(() => server.close());
  const mail = mailBinding(server.account, "mail"),
    sent = mailBinding(server.account, "sent");
  const h = setUp(t, [mail, sent, workspace]);
  h.set(workspace, ...names());
  server.inbox.push({ id: "ask", body: samples.ask, title: "请确认" });
  server.sent.push(
    { id: "first", body: "收到周报", title: "周报" },
    { id: "response", body: samples.answer + "x".repeat(600 * 1024), title: "答复", reply: "ask" },
    { id: "last", body: "已签到", title: "例会" }
  );
  const run = () =>
    h.run({
      ...h.service,
      read(b, opts) {
        return b.category === "workspace"
          ? h.service.read(b, opts)
          : readMailbox(server.account, b, opts.until, opts.signal, opts.known);
      },
    });
  assert.equal((await run()).status, "partial");
  const state = h.journal.coverage().find((c) => c.source === sent.source)!;
  assert.equal(state.status, "partial");
  assert.equal(state.received, 2);
  assert.ok(state.gaps.some((g) => g.includes("UID 2")));
  const pending = h.docs.list()[0];
  assert.deepEqual(pending.proposals, []);
  assert.match(pending.conclusion, /已发送.*无法确认是否已回复/);
  assert.ok(!server.commands.some((c) => c === "UID FETCH 2 (UID BODY.PEEK[])"));
  server.gone.add(2);
  assert.equal((await run()).status, "completed");
  assert.equal(h.docs.list()[0].proposals[0].kind, "decision");
});
test("T7 cutoff reports a candidate changed between project pages and reads it in the next window", async (t) => {
  const { item, binding, file, path } = await project(t);
  for (let i = 0; i < 16; ++i) await file("a" + i + ".md");
  await file("z.md", "旧版本", 2);
  const h = setUp(t, [binding]);
  const run = (touch = false) =>
    h.run({
      ...h.service,
      async infer(req) {
        return irrelevant(req);
      },
      async *read(b, { until, signal, known }) {
        for await (const p of readProject(b, item, until, signal, known)) {
          yield p;
          if (touch && p.next) await utimes(join(path, "z.md"), when(-0.05), when(-0.05));
        }
      },
    });
  assert.equal((await run()).status, "completed");
  const previous = active(h.db).find((o) => o.object === "z.md")!;
  assert.equal((await run(true)).status, "partial");
  const [state] = h.journal.coverage();
  assert.equal(state.received, 16);
  assert.equal(state.status, "partial");
  assert.ok(state.gaps.some((g) => g.includes("z.md")));
  assert.ok(active(h.db).some((o) => o.id === previous.id));
  h.advance(dayMs);
  assert.equal((await run()).status, "completed");
  assert.equal(h.journal.coverage()[0].received, 17);
  assert.ok(!active(h.db).some((o) => o.id === previous.id));
  assert.equal(active(h.db).length, 17);
});

test("T7 cutoff skips an imported archive before body download while admitting future mail once due", async (t) => {
  const server = await mailboxServer();
  t.after(() => server.close());
  const inbox = mailBinding(server.account, "mail");
  const h = setUp(t, [inbox]);
  const sample = { title: "周报", body: "已收悉" };
  // UID SEARCH SINCE selects by INTERNALDATE. Imported messages can have much older Date headers.
  server.inbox.push({ ...sample, id: "present" });
  for (let i = 0; i < 500; ++i)
    server.inbox.push({ ...sample, id: "archive" + i, when: when(31).toISOString() });
  server.inbox.push({ ...sample, id: "later", when: new Date(Date.parse(noon) + 60000).toISOString() });
  const run = () =>
    h.run({
      ...h.service,
      async infer(req) {
        return irrelevant(req);
      },
      read(b, { until, signal, known }) {
        return readMailbox(server.account, b, until, signal, known);
      },
    });
  const bodies = () => server.commands.filter((c) => c.includes("BODY.PEEK[]"));
  assert.equal((await run()).status, "completed");
  assert.deepEqual(
    active(h.db).map((o) => o.object),
    ["99/1"]
  );
  assert.equal(bodies().length, 1);
  assert.equal((await run()).calls.length, 0);
  assert.deepEqual(bodies(), ["UID FETCH 1 (UID BODY.PEEK[])"]);
  h.advance(60000);
  assert.equal((await run()).status, "completed");
  assert.deepEqual(
    active(h.db)
      .map((o) => o.object)
      .sort(),
    ["99/1", "99/502"]
  );
  assert.deepEqual(bodies(), ["UID FETCH 1 (UID BODY.PEEK[])", "UID FETCH 502 (UID BODY.PEEK[])"]);
});
test("T7 cutoff refuses missing, ambiguous, mismatched and unbound IMAP date metadata without losing neighbors", async (t) => {
  const server = await mailboxServer();
  t.after(() => server.close());
  const sample = { title: "核查", body: "正文" };
  const header = "Date: Mon, 07 Dec 2026 05:00:00 GMT\r\n";
  server.inbox.push(
    { ...sample, id: "first", dateHeader: "Date: Mon, 07 Dec 2026 13:00:00 +0800 (CST)\r\n\r\n" },
    { ...sample, id: "missing", dateHeader: "\r\n" },
    { ...sample, id: "duplicate", dateHeader: header + header + "\r\n" },
    { ...sample, id: "wrong", dateHeader: "Date: Tue, 08 Dec 2026 03:15:00 GMT\r\n\r\n" },
    { ...sample, id: "unknown", metadataUid: 10005 },
    { ...sample, id: "bad", dateHeader: "Date: unreadable\r\n\r\n" },
    { ...sample, id: "unexpected", dateHeader: header + "From: extra@example.test\r\n\r\n" },
    { ...sample, id: "numeric", dateHeader: "Date: 1\r\n\r\n" },
    { ...sample, id: "bad-count", literalBytes: 100 },
    { ...sample, id: "last", dateHeader: "date: Mon, 07 Dec\r\n 2026 05:00:00 GMT\r\n\r\n" }
  );
  const result = await list(readMailbox(server.account, mailBinding(server.account, "mail"), noon, live()));
  assert.deepEqual(
    result.items.map((i) => i.object),
    ["99/10", "99/1"]
  );
  assert.equal(result.pages[0].complete, false);
  assert.ok([2, 3, 4, 5, 6, 7, 8, 9].every((uid) => result.gaps.some((g) => g.includes("UID " + uid))));
  assert.deepEqual(
    server.commands.filter((c) => c.includes("BODY.PEEK[]")),
    [
      "UID FETCH 10 (UID BODY.PEEK[])",
      "UID FETCH 9 (UID BODY.PEEK[])",
      "UID FETCH 4 (UID BODY.PEEK[])",
      "UID FETCH 1 (UID BODY.PEEK[])",
    ]
  );
});

test("T7 an ambiguous nested legacy folder is an explicit gap, even as the only folder", async (t) => {
  const { item, binding, file, path } = await project(t);
  await mkdir(join(path, "docs", "notes"), { recursive: true });
  await file("docs/index.md", "不应纳入的旧索引");
  await file("docs/notes/private.md", "不应纳入的旧内容");
  const empty = await list(readProject(binding, item, noon, live()));
  assert.deepEqual(empty.items, []);
  assert.equal(empty.pages.at(-1)?.complete, false);
  assert.match(empty.gaps.join(), /docs.*旧版/);
  assert.doesNotMatch(JSON.stringify(empty), /private\.md|不应纳入/);
  await file("approved.md", "可用材料");
  const mixed = await list(readProject(binding, item, noon, live()));
  assert.deepEqual(
    mixed.items.map((i) => i.text),
    ["可用材料"]
  );
  assert.equal(mixed.pages.at(-1)?.complete, false);
});
