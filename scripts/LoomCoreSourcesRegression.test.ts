import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { link, mkdir, readFile, rename, symlink, utimes, writeFile } from "node:fs/promises";
import { linkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Access, ReadSession } from "../apps/desktop/src/CoreAccess.js";
import {
  projectBinding,
  readProject,
  readCaptures,
  captureBinding,
  verifyWorkspaceVersion,
} from "../apps/desktop/src/CoreSources.js";
import type { HostJob } from "../apps/desktop/src/CoreReadSession.js";
import {
  collectLiteSources,
  readingsLite,
  syncLiteSources,
  toLiteOriginal,
} from "../apps/desktop/src/LiteSources.js";
import { saveQuickInboxCapture } from "../apps/desktop/src/QuickInbox.js";
import { mailBinding, readMailbox } from "../apps/desktop/src/CoreMail.js";
import { GLOBAL_LOOM_ID } from "../packages/shared/src/LoomTypes.js";
import type { Binding, ReadPage, ReadIndex } from "../packages/context-loom/src/core/Contracts.js";
import { dayMs } from "../packages/context-loom/src/core/WindowAging.js";
import { buildSourceCoverageSummary } from "../packages/context-loom/src/lite/LoomContextSelection.js";
import { LoomLiteDb } from "../packages/context-loom/src/lite/LoomLiteDb.js";
import { names } from "./fixtures/CoreHarness.js";
import { mailboxServer } from "./fixtures/CoreMailbox.js";
import { noon, owner, samples, isolatedRoot, workspace, original } from "./fixtures/CoreSamples.js";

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
type ActiveRow = {
  original_id: string;
  external_object: string;
  version_stamp: string;
  raw_text: string;
  source_id: string;
};
const active = (store: LoomLiteDb) =>
  store.db
    .prepare(
      "SELECT original_id, external_object, version_stamp, raw_text, source_id FROM originals WHERE active=1"
    )
    .all() as ActiveRow[];

function makeCollector(
  bindings: Binding[],
  read: (
    binding: Binding,
    opts: { until: string; signal: AbortSignal; known: ReadIndex; cursor: string }
  ) => AsyncIterable<ReadPage>,
  maxPagesPerSource?: number
) {
  const access = {
    enabled: true,
    auth: { revision: 1, engine: "test", selection: owner, bindings },
    options: { projects: [], chats: [] },
  } as unknown as Access;
  const makeSession = () => {
    const controller = new AbortController();
    const streams = new Map<string, AsyncIterator<ReadPage>>();
    const yielded = new Map<string, number>();
    return {
      token: "sources-test",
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
          const count = yielded.get(q.binding.source) ?? 0;
          if (maxPagesPerSource !== undefined && count >= maxPagesPerSource) {
            const it = streams.get(q.binding.source);
            streams.delete(q.binding.source);
            await it?.return?.(undefined);
            return null;
          }
          let it = streams.get(q.binding.source);
          if (!it) {
            it = read(q.binding, {
              until: q.until,
              signal: controller.signal,
              known: q.known ?? [],
              cursor: q.cursor,
            })[Symbol.asyncIterator]();
            streams.set(q.binding.source, it);
          }
          const next = await it.next();
          if (next.done) {
            streams.delete(q.binding.source);
            return null;
          }
          yielded.set(q.binding.source, count + 1);
          if (!next.value.next) {
            streams.delete(q.binding.source);
            await it.return?.(undefined);
          }
          return next.value;
        }
        return undefined;
      },
    } as unknown as ReadSession;
  };
  return { access, makeSession };
}

test("T7 project crosses multiple runs, restart, no-op, same size and mtime change, insertion, removal and old baseline", async (t) => {
  const now = Date.parse(noon);
  t.mock.method(Date, "now", () => now);
  const { item, binding, file, path } = await project(t);
  for (let n = 0; n < 247; ++n) await file("item" + n + ".md", "word" + n);
  const dbPath = join(isolatedRoot(t), "loom-lite.sqlite");
  const store = new LoomLiteDb(dbPath);
  t.after(() => store.close());
  const seen: string[] = [];
  const inputs: ReadIndex[] = [];
  const readFn = async function* (
    b: Binding,
    { until, signal, known }: { until: string; signal: AbortSignal; known: ReadIndex }
  ) {
    inputs.push(known);
    for await (const p of readProject(b, item, until, signal, known)) {
      seen.push(...p.items.map((i) => i.object));
      yield p;
    }
  };
  const partial = makeCollector([binding], readFn, 15);
  await collectLiteSources(store, partial.makeSession());
  assert.equal(seen.length, 240);
  const [progress] = readingsLite(store, partial.access);
  assert.equal(progress.status, "partial");
  assert.ok(progress.next);
  assert.equal(progress.received, 240);
  store.close();

  const restarted = new LoomLiteDb(dbPath);
  t.after(() => restarted.close());
  const full = makeCollector([binding], readFn);
  await file("new.md", "new", 0.05);
  const next = await collectLiteSources(restarted, full.makeSession());
  assert.deepEqual(next.gaps, []);
  assert.equal(inputs[1]!.length, 240);
  assert.equal(seen.length, 248);
  assert.equal(new Set(seen).size, seen.length);
  assert.equal(readingsLite(restarted, full.access)[0]!.status, "complete");
  assert.equal(readingsLite(restarted, full.access)[0]!.received, 248);
  assert.equal((await collectLiteSources(restarted, full.makeSession())).added, 0);
  assert.equal(seen.length, 248);
  const old = active(restarted).find((i) => i.external_object === "item0.md")!;
  assert.ok(await verifyWorkspaceVersion(item, binding.source, old.external_object, old.version_stamp));
  await file(old.external_object, "wordZ");
  await rename(join(path, "item1.md"), join(path, "item1.old"));
  assert.ok(!(await verifyWorkspaceVersion(item, binding.source, old.external_object, old.version_stamp)));
  const changed = await collectLiteSources(restarted, full.makeSession());
  assert.equal(changed.added, 1);
  assert.equal(seen.length, 249);
  assert.equal(active(restarted).length, 247);
  assert.ok(
    !active(restarted).some((o) => o.external_object === "item1.md" || o.version_stamp === old.version_stamp)
  );
  assert.equal(await readFile(join(path, old.external_object), "utf8"), "wordZ");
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
  let symlinkCreated = false;
  try {
    await symlink(join(path, "looms"), join(path, "redirect"));
    await symlink(join(path, "looms/summary.md"), join(path, "misleading.md"));
    symlinkCreated = true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (process.platform !== "win32" || (code !== "EPERM" && code !== "EACCES")) throw err;
  }
  await link(join(path, "looms/summary.md"), join(path, "hard.md"));
  if (symlinkCreated) {
    await assert.rejects(() => projectBinding({ ...item, path: join(path, "redirect") }));
  }
  const r = await list(readProject(binding, item, noon, live()));
  assert.deepEqual(
    r.items.map((f) => f.text),
    ["ok", "edge"]
  );
  const expectedGaps = symlinkCreated
    ? ["oversize.txt", "binary.md", "hard.md", "misleading.md", "ignored.pdf", "redirect"]
    : ["oversize.txt", "binary.md", "hard.md", "ignored.pdf"];
  for (const gap of expectedGaps) {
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

test("T7 no fresh credits on missing stream and failed listing keeps previous membership", async (t) => {
  const now = Date.parse(noon);
  t.mock.method(Date, "now", () => now);
  const store = new LoomLiteDb(":memory:");
  t.after(() => store.close());
  const empty = makeCollector([workspace], async function* () {});
  syncLiteSources(store, empty.access);
  const items = [7, 30, 0, 2, 6.99].map((age, i) =>
    original("work" + i, String(i), { when: when(age).toISOString() })
  );
  for (const item of items) store.ingestVersion(toLiteOriginal(workspace, item, now), "current");
  const result = await collectLiteSources(store, empty.makeSession());
  assert.equal(result.added, 0);
  assert.ok(result.gaps.length > 0);
  const [status] = readingsLite(store, empty.access);
  assert.equal(status.status, "failed");
  assert.equal(status.received, 0);
  assert.ok(!status.next);
  assert.equal(active(store).length, items.length, "failed listing does not erase previous membership");
});
test("T7 read-only IMAP sessions use EXAMINE and PEEK, resume after 240, check membership and reset on UIDVALIDITY", async (t) => {
  const now = Date.parse(noon);
  t.mock.method(Date, "now", () => now);
  const service = await mailboxServer();
  t.after(() => service.close());
  const b = mailBinding(service.account, "mail");
  const store = new LoomLiteDb(":memory:");
  t.after(() => store.close());
  for (let i = 0; i < 247; i++)
    service.inbox.push({ id: String(i), body: "第" + i + "封", title: "newsletter" });
  const readFn = (
    binding: Binding,
    { until, signal, known }: { until: string; signal: AbortSignal; known: ReadIndex }
  ) => readMailbox(service.account, binding, until, signal, known);
  const partial = makeCollector([b], readFn, 15);
  const full = makeCollector([b], readFn);
  const run = async (collector = full) => {
    const collected = await collectLiteSources(store, collector.makeSession());
    return { collected, coverage: readingsLite(store, collector.access)[0]! };
  };
  const count = () => service.commands.filter((c) => c.includes("BODY.PEEK[]")).length;
  const sizes = () => service.commands.filter((c) => c.includes("RFC822.SIZE")).length;
  assert.equal((await run(partial)).coverage.status, "partial");
  assert.equal(count(), 240);
  assert.equal(sizes(), 15);
  assert.ok(readingsLite(store, full.access)[0]!.next);
  assert.equal((await run()).coverage.status, "complete");
  assert.equal(count(), 247);
  assert.equal(sizes(), 16);
  assert.equal((await run()).collected.added, 0);
  assert.equal(count(), 247);
  assert.equal(sizes(), 16);
  service.inbox.push({ id: "direct", body: "新的", title: "关键邮件" });
  service.gone.add(7);
  assert.equal((await run()).coverage.status, "complete");
  assert.equal(active(store).length, 247);
  assert.ok(!active(store).some((i) => i.external_object === "99/7"));
  assert.equal(count(), 248);
  assert.equal(sizes(), 17);
  service.bumpValidity();
  service.inbox.splice(3);
  assert.equal((await run()).coverage.status, "complete");
  assert.equal(count(), 251);
  assert.equal(sizes(), 18);
  assert.ok(active(store).every((i) => i.external_object.startsWith("100/")));
  assert.equal(readingsLite(store, full.access)[0]!.received, 3);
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
  const now = Date.parse(noon);
  t.mock.method(Date, "now", () => now);
  const server = await mailboxServer();
  t.after(() => server.close());
  const inbox = mailBinding(server.account, "mail");
  const store = new LoomLiteDb(":memory:");
  t.after(() => store.close());
  const sample = { title: "月刊", body: "本期摘要" };
  server.inbox.push(
    { ...sample, id: "one" },
    { ...sample, id: "big", literalBytes: 33 * 1024 * 1024 },
    { ...sample, id: "three" }
  );
  const collector = makeCollector([inbox], (b, { until, signal, known }) =>
    readMailbox(server.account, b, until, signal, known)
  );
  const run = async () => {
    const collected = await collectLiteSources(store, collector.makeSession());
    return { collected, coverage: readingsLite(store, collector.access)[0]! };
  };
  const first = await run();
  const state = first.coverage;
  assert.equal(state.received, 2, state.gaps.join());
  assert.equal(state.status, "partial");
  assert.ok(state.gaps.some((g) => /UID 2.*过大/.test(g)));
  assert.deepEqual(
    active(store)
      .map((i) => i.external_object)
      .sort(),
    ["99/1", "99/3"]
  );
  const next = await run();
  assert.equal(next.coverage.status, "partial");
  assert.equal(next.collected.added, 0);
  assert.equal(next.coverage.received, 2);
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

test("T3 an oversized sent item leaves sent coverage incomplete without fetching its body until removed", async (t) => {
  const now = Date.parse(noon);
  t.mock.method(Date, "now", () => now);
  const server = await mailboxServer();
  t.after(() => server.close());
  const mail = mailBinding(server.account, "mail"),
    sent = mailBinding(server.account, "sent");
  const store = new LoomLiteDb(":memory:");
  t.after(() => store.close());
  server.inbox.push({ id: "ask", body: samples.ask, title: "请确认" });
  server.sent.push(
    { id: "first", body: "收到周报", title: "周报" },
    { id: "response", body: samples.answer + "x".repeat(600 * 1024), title: "答复", reply: "ask" },
    { id: "last", body: "已签到", title: "例会" }
  );
  const collector = makeCollector([mail, sent, workspace], (b, opts) =>
    b.category === "workspace"
      ? (async function* () {
          yield {
            source: b.source,
            fingerprint: b.fingerprint,
            from: when(30).toISOString(),
            until: opts.until,
            items: names(),
            gaps: [],
            cursor: "",
            next: "",
            complete: true,
          };
        })()
      : readMailbox(server.account, b, opts.until, opts.signal, opts.known)
  );
  const run = async () => {
    await collectLiteSources(store, collector.makeSession());
    return readingsLite(store, collector.access);
  };
  const firstCoverage = await run();
  const state = firstCoverage.find((c) => c.source === sent.source)!;
  assert.equal(state.status, "partial");
  assert.equal(state.received, 2);
  assert.ok(state.gaps.some((g) => g.includes("UID 2")));
  const summaryBefore = buildSourceCoverageSummary(store.db, { domain: "work", external: true, now });
  const sentBefore = summaryBefore.categories.find((entry) => entry.category === "sent")!;
  assert.equal(summaryBefore.complete, false);
  assert.equal(sentBefore.state, "sync_gap");
  assert.equal(sentBefore.hasGap, true);
  assert.ok(!server.commands.some((c) => c === "UID FETCH 2 (UID BODY.PEEK[])"));
  server.gone.add(2);
  const secondCoverage = await run();
  const resolved = secondCoverage.find((c) => c.source === sent.source)!;
  assert.equal(resolved.status, "complete");
  assert.equal(resolved.received, 2);
  assert.deepEqual(resolved.gaps, []);
  const summaryAfter = buildSourceCoverageSummary(store.db, { domain: "work", external: true, now });
  const sentAfter = summaryAfter.categories.find((entry) => entry.category === "sent")!;
  assert.equal(sentAfter.hasGap, false);
  assert.notEqual(sentAfter.state, "sync_gap");
});
test("T7 cutoff reports a candidate changed between project pages and reads it in the next window", async (t) => {
  let now = Date.parse(noon);
  t.mock.method(Date, "now", () => now);
  const { item, binding, file, path } = await project(t);
  for (let i = 0; i < 16; ++i) await file("a" + i + ".md");
  await file("z.md", "旧版本", 2);
  const store = new LoomLiteDb(":memory:");
  t.after(() => store.close());
  const run = async (touch = false) => {
    const collector = makeCollector([binding], async function* (b, { until, signal, known }) {
      for await (const p of readProject(b, item, until, signal, known)) {
        yield p;
        if (touch && p.next) await utimes(join(path, "z.md"), when(-0.05), when(-0.05));
      }
    });
    await collectLiteSources(store, collector.makeSession());
    return readingsLite(store, collector.access)[0]!;
  };
  assert.equal((await run()).status, "complete");
  const previous = active(store).find((o) => o.external_object === "z.md")!;
  const state = await run(true);
  assert.equal(state.received, 16);
  assert.equal(state.status, "partial");
  assert.ok(state.gaps.some((g) => g.includes("z.md")));
  assert.ok(active(store).some((o) => o.original_id === previous.original_id));
  now += dayMs;
  const completed = await run();
  assert.equal(completed.status, "complete");
  assert.equal(completed.received, 17);
  assert.ok(!active(store).some((o) => o.original_id === previous.original_id));
  assert.equal(active(store).length, 17);
});

test("T7 cutoff skips an imported archive before body download while admitting future mail once due", async (t) => {
  let now = Date.parse(noon);
  t.mock.method(Date, "now", () => now);
  const server = await mailboxServer();
  t.after(() => server.close());
  const inbox = mailBinding(server.account, "mail");
  const store = new LoomLiteDb(":memory:");
  t.after(() => store.close());
  const sample = { title: "周报", body: "已收悉" };
  // UID SEARCH SINCE selects by INTERNALDATE. Imported messages can have much older Date headers.
  server.inbox.push({ ...sample, id: "present" });
  for (let i = 0; i < 500; ++i)
    server.inbox.push({ ...sample, id: "archive" + i, when: when(31).toISOString() });
  server.inbox.push({ ...sample, id: "later", when: new Date(Date.parse(noon) + 60000).toISOString() });
  const collector = makeCollector([inbox], (b, { until, signal, known }) =>
    readMailbox(server.account, b, until, signal, known)
  );
  const run = async () => {
    const collected = await collectLiteSources(store, collector.makeSession());
    return { collected, coverage: readingsLite(store, collector.access)[0]! };
  };
  const bodies = () => server.commands.filter((c) => c.includes("BODY.PEEK[]"));
  assert.equal((await run()).coverage.status, "complete");
  assert.deepEqual(
    active(store).map((o) => o.external_object),
    ["99/1"]
  );
  assert.equal(bodies().length, 1);
  assert.equal((await run()).collected.added, 0);
  assert.deepEqual(bodies(), ["UID FETCH 1 (UID BODY.PEEK[])"]);
  now += 60000;
  assert.equal((await run()).coverage.status, "complete");
  assert.deepEqual(
    active(store)
      .map((o) => o.external_object)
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
