import assert from "node:assert/strict";
import { utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { metadata, readRows } from "../apps/desktop/src/CoreConnectorRows.js";
import { Session, bindingFor, option, type Capability } from "../apps/desktop/src/CoreConnectorSession.js";
import { projectBinding, projectSignals, readProject } from "../apps/desktop/src/CoreSources.js";
import {
  hash,
  iso,
  key,
  type Binding,
  type ReadIndex,
  type ReadPage,
} from "../packages/context-loom/src/core/Contracts.js";
import { batches } from "../packages/context-loom/src/core/Evidence.js";
import { eventDigest } from "../packages/context-loom/src/core/ReadPlan.js";
import { dayMs } from "../packages/context-loom/src/core/Journal.js";
import { Pipeline } from "../packages/context-loom/src/core/Pipeline.js";
import { controlPulse } from "../packages/context-loom/src/core/Pulse.js";
import { setUp } from "./fixtures/CoreHarness.js";
import { fixtureModel } from "./fixtures/CoreReplay.js";
import { capture, isolatedRoot, noon, original, page, workspace } from "./fixtures/CoreSamples.js";

const now = Date.parse(noon);
const ago = (days: number) => iso(now - days * dayMs);
const handle = option(
  { instance: "cli:" + "a".repeat(32), kind: "cli", local: hash("local"), label: "测试" },
  "records",
  "one",
  "fixture",
  true
);
const source = bindingFor(handle.grant!, handle.label);
const row = (id: string, when: string) => ({ id, when, version: id + "-v1" });
const signal = () => new AbortController().signal;

/** A deliberately tiny remainder of the real per-operation quota. No command or account is opened. */
async function connector(entries: ReturnType<typeof row>[], left: number, event = entries.at(-1)!) {
  const calls: string[] = [];
  const session = new Session(signal());
  for (let n = 0; n < 64 - left; n++) await session.call(async () => null);
  const cap: Capability = {
    option: handle,
    maxPages: 4,
    numbered: false,
    cursor: true,
    paths: {},
    async list(input) {
      return { items: input.metadataOnly ? [event] : entries, hasMore: false };
    },
    async detail(id) {
      calls.push(id);
      return session.call(async () => ({ ...entries.find((item) => item.id === id)!, text: "正文 " + id }));
    },
  };
  const read = (until: string, known: ReadIndex = [], priority?: string[]) =>
    readRows(cap, source, until, known, session, priority);
  return { calls, read, session, cap };
}

function controlled(t: TestContext) {
  const h = setUp(t, [source]);
  const auth = h.db.auth;
  const { revision } = h.journal.configure(
    {
      ...auth,
      automaticEngine: auth.engine,
      selection: {
        ...auth.selection,
        automation: { cadence: "manual", events: true, notifications: false, independent: false },
      },
    },
    auth.revision
  );
  const announce = async (cap: Capability) => {
    h.advance(10000);
    const session = new Session(signal());
    const set = await metadata(cap, source, iso(h.journal.now()), session);
    session.close();
    const wake = controlPulse(h.journal, { revision, op: "snapshot", source: source.source, set });
    assert.equal(wake.status.waiting, 1);
    h.advance(21000);
    assert.deepEqual(controlPulse(h.journal, { revision, op: "view" }).batch?.targets, [source.source]);
  };
  return { ...h, revision, announce };
}

test("C7 S0 prioritizes the re-listed event and recent details over a page of older items, then resumes remaining work", async (t) => {
  const h = controlled(t);
  const older = Array.from({ length: 20 }, (_, n) => row("old" + n, ago(8 + n)));
  const recent = row("newest-object", iso(now + 4000));
  const event = row("trigger-object", iso(now + 2000));
  const entries = [...older, recent, event];
  const first = await connector(entries, 2);
  await h.announce(first.cap);
  const run = async (adapter: typeof first) => {
    const grant = h.journal.start(fixtureModel, h.revision, undefined, {
      trigger: "event",
      focus: [source.source],
    });
    const pages: ReadPage[] = [];
    const result = await new Pipeline(
      h.journal,
      grant,
      {
        ...h.service,
        async *read(_, o) {
          for await (const item of adapter.read(o.until, o.known, o.priority)) {
            pages.push(item);
            yield item;
          }
        },
      },
      signal()
    ).execute();
    adapter.session.close();
    return { result, pages };
  };
  const { result, pages } = await run(first);
  assert.deepEqual(first.calls, ["trigger-object", "newest-object"]);
  assert.equal(result.status, "partial");
  assert.equal(pages[0].complete, false);
  assert.match(pages[0].gaps.join(), /详情请求上限/);
  assert.equal(h.journal.coverage()[0].received, 2);
  const blocks = h.service.calls.filter((r) => r.stage === "S1").flatMap((r) => JSON.parse(r.input).blocks);
  assert.deepEqual(
    blocks.map((b) => b.content),
    ["正文 trigger-object", "正文 newest-object"]
  );
  assert.doesNotMatch(JSON.stringify(h.db.meta("pulse:v1")), /正文|newest-object|trigger-object|one-v1/);
  const second = await connector(entries, 21);
  assert.equal((await run(second)).result.status, "completed");
  assert.deepEqual(
    second.calls,
    older.map((item) => item.id)
  );
  assert.equal(h.journal.coverage()[0].received, 22);
  assert.equal(controlPulse(h.journal, { revision: h.revision, op: "view" }).status.waiting, 0);
});

test("C7 an unverified detail from a prior partial page cannot starve an unseen recent item, even at the 7-day boundary", async () => {
  const all = [row("ancient", ago(30)), row("mid", ago(7)), row("seen", ago(1)), row("new", ago(6.99))];
  const known: ReadIndex = [];
  const first = await connector([all[2]], 1);
  for await (const p of first.read(noon))
    for (const o of p.items) known.push({ object: o.object, version: o.version, id: "old" });
  first.session.close();
  const next = await connector(all, 2);
  const pages: ReadPage[] = [];
  for await (const p of next.read(noon, known)) pages.push(p);
  next.session.close();
  assert.deepEqual(next.calls, ["new", "seen"]);
  assert.equal(pages[0].complete, false);
  assert.deepEqual(pages[0].unchanged, ["old"]);
});

test("C7 repeated unversioned rechecks cannot permanently hide the old tail or grant false coverage", async () => {
  const items = [row("recent-a", ago(1)), row("recent-b", ago(2)), row("old-open", ago(12))].map((item) => ({
    ...item,
    version: "",
  }));
  const known: ReadIndex = [];
  const read = async (left: number) => {
    const adapter = await connector(items, left);
    const pages: ReadPage[] = [];
    for await (const p of adapter.read(noon, known)) {
      pages.push(p);
      for (const o of p.items)
        known.push({ object: o.object, version: o.version, id: "entry-" + known.length });
    }
    adapter.session.close();
    return { calls: adapter.calls, page: pages[0] };
  };
  const first = await read(2);
  assert.deepEqual(first.calls, ["recent-a", "recent-b"]);
  assert.equal(first.page.complete, false);
  const second = await read(2);
  assert.deepEqual(second.calls, ["recent-a", "old-open"]);
  assert.equal(second.page.complete, false);
  assert.deepEqual(second.page.unchanged, ["entry-0"]);
  assert.equal(known.length, 3);
  const third = await read(3);
  assert.equal(third.page.complete, true);
  assert.equal(third.page.unchanged?.length, 3);
  assert.equal(third.calls.length, 3);
});

test("C7 S1 gives recent blocks from distinct accounts a turn before further long blocks, sibling tools or older sources", (t) => {
  const make = (name: string, account: string): Binding => ({
    ...workspace,
    source: "cli:" + name,
    category: "cli",
    account,
    fingerprint: name,
    resource: "common",
  });
  const a = make("a", "one"),
    b = make("b", "one"),
    c = make("c", "two"),
    d = make("d", "three");
  const h = setUp(t, [a, b, c, d]);
  const grant = h.journal.start(fixtureModel, h.db.auth.revision);
  const add = (b: Binding, count: number, age: number) => {
    const items = Array.from({ length: count }, (_, n) =>
      original("文".repeat(2790) + n, b.source + n, { when: ago(age) })
    );
    h.journal.receive(grant, page(b, items), new Set(), "");
  };
  add(a, 16, 2);
  add(b, 4, 2);
  add(c, 2, 3);
  add(d, 2, 8);
  const queue = batches(h.db, noon);
  assert.deepEqual(
    queue.slice(0, 2).map((g) => g[0].evidence.source),
    [a.source, c.source]
  );
  assert.equal(queue.at(-1)![0].evidence.source, d.source);
  assert.equal(queue.flat().length, 24);
  assert.ok(
    queue.every(
      (g) =>
        g.length <= 8 &&
        g.every((b) => b.evidence.source === g[0].evidence.source) &&
        g.reduce((total, b) => total + b.content.length, 0) <= 5600
    )
  );
});

test("C7 stale, absent, wrong-account and mismatched-detail signals cannot supply a body or gain authority", async (t) => {
  const newest = row("fresh", iso(now + 4000));
  const old = row("old-event", iso(now + 2000));
  for (const scenario of ["revised", "gone", "account", "detail"] as const) {
    const h = controlled(t);
    const event = scenario === "revised" ? { ...old, version: "changed" } : old;
    const entries =
      scenario === "account"
        ? [{ ...old, account: "other" }, newest]
        : scenario === "gone"
          ? [newest]
          : [old, newest];
    const adapter = await connector(entries, 1, event);
    await h.announce(adapter.cap);
    const grant = h.journal.start(fixtureModel, h.revision, undefined, {
      trigger: "event",
      focus: [source.source],
    });
    const priority = grant.priority?.[source.source];
    assert.equal(priority?.length, 1);
    assert.doesNotMatch(JSON.stringify(priority), /old-event|changed|fresh/);
    if (scenario === "detail") {
      const actual = adapter.cap.detail!;
      adapter.cap.detail = async (id, q) => ({ ...((await actual(id, q)) as object), id: "another" });
    }
    const items = await adapter.read(grant.asOf, [], priority).next();
    adapter.session.close();
    assert.equal(items.done, false);
    assert.equal(items.value.priority, undefined);
    assert.deepEqual(adapter.calls, [scenario === "detail" ? old.id : newest.id]);
    if (scenario === "account" || scenario === "detail") {
      assert.equal(items.value.complete, false);
      assert.ok(items.value.gaps.length);
    }
    if (scenario === "detail") assert.equal(items.value.items.length, 0);
    else
      assert.deepEqual(
        items.value.items.map((i) => i.text),
        ["正文 fresh"]
      );
    h.journal.cancel();
  }
});

test("C7 event lookups remain bounded and do not survive an identity change, pause or the age limit", async (t) => {
  const h = controlled(t);
  const entries = Array.from({ length: 48 }, (_, i) => row("opaque-event-" + i, iso(now + i + 1)));
  const adapter = await connector(entries, 1);
  adapter.cap.list = async () => ({ items: entries, hasMore: false });
  await h.announce(adapter.cap);
  adapter.session.close();
  const start = () => h.journal.start(fixtureModel, h.db.auth.revision, undefined, { trigger: "event" });
  const grant = start();
  assert.equal(grant.priority?.[source.source].length, 32);
  assert.doesNotMatch(JSON.stringify(h.db.meta("pulse:v1")), /opaque-event-/);
  h.journal.cancel(false);
  h.advance(7 * dayMs);
  assert.equal(start().priority, undefined);
  h.journal.cancel(false);
  const later = await connector([row("later-object", iso(h.journal.now() + 1000))], 1);
  await h.announce(later.cap);
  later.session.close();
  assert.equal(start().priority?.[source.source].length, 1);
  h.journal.cancel(false);
  const auth = h.db.auth;
  h.journal.configure(
    { ...auth, bindings: [{ ...source, fingerprint: hash("new account") }] },
    auth.revision
  );
  assert.equal(start().priority, undefined);
  h.journal.cancel();
  const current = h.db.auth;
  h.journal.configure(
    { ...current, selection: { ...current.selection, paused: [source.source] } },
    current.revision
  );
  assert.throws(start, /暂停/);
});

test("C7 workspace priority matches only the same newly listed path and file stamp, still closes all pages", async (t) => {
  const project = { id: "test", name: "files", path: isolatedRoot(t) };
  const put = async (name: string, age: number) => {
    const file = join(project.path, name);
    await writeFile(file, name);
    const stamp = new Date(ago(age));
    await utimes(file, stamp, stamp);
  };
  await put("chosen.md", 3);
  const binding = await projectBinding(project);
  const events = await projectSignals(binding, project, noon, signal());
  const hint = events.changes[0];
  const priority = [eventDigest(binding.source, hint.object, hint.version)];
  for (let i = 0; i < 18; i++) await put("later" + i + ".md", 1);
  const read = async () => {
    const pages: ReadPage[] = [];
    for await (const entry of readProject(
      binding,
      project,
      noon,
      signal(),
      [],
      "",
      false,
      undefined,
      priority
    ))
      pages.push(entry);
    return pages;
  };
  const first = await read();
  assert.equal(first[0].items[0].object, "chosen.md");
  const chosen = first[0].items[0];
  assert.deepEqual(first[0].priority, [
    key(binding.source, binding.fingerprint, chosen.object, chosen.version),
  ]);
  assert.equal(first[0].complete, false);
  assert.equal(first[1].complete, true);
  assert.equal(first.flatMap((p) => p.items).length, 19);
  await utimes(join(project.path, "chosen.md"), new Date(ago(4)), new Date(ago(4)));
  const changed = await read();
  assert.ok(changed.every((p) => !p.priority));
  assert.equal(changed[1].items.at(-1)?.object, "chosen.md");
});

test("C7 capture bursts prioritize only the matching object while a different source keeps its own reader", async (t) => {
  const h = setUp(t, [capture, workspace]);
  const auth = h.db.auth;
  const { revision } = h.journal.configure(
    {
      ...auth,
      automaticEngine: auth.engine,
      selection: {
        ...auth.selection,
        automation: { cadence: "manual", events: true, notifications: false, independent: false },
      },
    },
    auth.revision
  );
  h.set(capture, original("extra", "a"), original("target", "z"));
  h.set(workspace, original("other", "z"));
  controlPulse(h.journal, {
    op: "note",
    source: capture.source,
    revision,
    reason: "capture",
    object: key("capture", "z"),
    version: key(capture.source, "z"),
  });
  h.advance(21000);
  const grant = h.journal.start(fixtureModel, revision, undefined, { trigger: "capture" });
  assert.deepEqual(Object.keys(grant.priority!), [capture.source]);
  const result = await new Pipeline(h.journal, grant, h.service, signal()).execute();
  assert.equal(result.status, "completed");
  const reads = h.service.calls.filter((c) => c.stage === "S1");
  assert.equal(reads[0].source, capture.source);
  assert.deepEqual(
    JSON.parse(reads[0].input).blocks.map((b: { content: string }) => b.content),
    ["target", "extra"]
  );
  assert.deepEqual(
    JSON.parse(reads[1].input).blocks.map((b: { content: string }) => b.content),
    ["other"]
  );
});

test("A complete metadata page can include object 65. A busy connector resumes the same authorized window", async () => {
  const session = new Session(signal());
  const pages: number[] = [];
  const windows: import("../apps/desktop/src/CoreConnectorRows.js").MetadataWindows = new Map();
  const cap: Capability = {
    option: handle,
    maxPages: 2,
    numbered: false,
    cursor: true,
    paths: {},
    async list(q) {
      pages.push(q.page);
      assert.equal(q.metadataOnly, true);
      assert.equal(q.from, ago(3));
      assert.equal(q.until, noon);
      if (q.page === 1)
        return { items: Array.from({ length: 65 }, (_, i) => row("item" + i, noon)), next: "next1" };
      assert.equal(q.cursor, "next" + (q.page - 1));
      return { items: [row("end" + q.page, noon)], next: q.page < 4 ? "next" + q.page : "" };
    },
  };
  try {
    const first = await metadata(cap, source, noon, session, windows, ago(3));
    assert.equal(first.status, "limited");
    assert.equal(first.changes[64].object, key(source.source, "item64"));
    assert.equal(first.through, undefined);
    assert.doesNotMatch(JSON.stringify(first), /next1|next2/);
    const last = await metadata(cap, source, iso(now + 60000), session, windows, ago(3));
    assert.equal(last.status, "complete");
    assert.equal(last.through, noon);
    assert.equal(last.changes.length, 2);
    assert.equal(windows.size, 0);
    assert.deepEqual(pages, [1, 2, 3, 4]);
  } finally {
    session.close();
  }
});

test("Open tasks retain structured fields, current observation, stable identity and exact accountability", async () => {
  const session = new Session(signal());
  const task = {
    id: "T20261",
    title: "预算",
    description: "陈澈，请提交预算。",
    assignee: "陈澈",
    dueTime: iso(now + dayMs),
  };
  const cap: Capability = {
    option: handle,
    maxPages: 1,
    numbered: false,
    cursor: false,
    paths: { timePath: "dueTime" },
    list: async () => ({ items: [task], complete: true }),
  };
  async function one(known: ReadIndex = [], until = noon) {
    const results: ReadPage[] = [];
    for await (const page of readRows(cap, source, until, known, session)) results.push(page);
    assert.equal(results.length, 1);
    return results[0];
  }
  try {
    const [item] = (await one()).items;
    assert.equal(item.when, noon);
    assert.ok(item.text.includes(task.dueTime) && item.text.includes("执行人 陈澈"));
    const known = [
      {
        id: key(source.source, source.fingerprint, item.object, item.version),
        object: item.object,
        stamp: item.stamp,
        version: item.version,
      },
    ];
    assert.deepEqual((await one(known, iso(now + 60000))).unchanged, [known[0].id]);
    task.dueTime = iso(now + 2 * dayMs);
    const [changed] = (await one(known)).items;
    assert.notEqual(item.version, changed.version);
    assert.equal(changed.object, item.object);
    Object.assign(task, { updatedAt: ago(45), assignee: "周南" });
    const [reassigned] = (await one()).items;
    assert.equal(reassigned.taskState?.updated, ago(45));
    assert.equal(reassigned.taskState?.assignee, "周南");
    assert.notEqual(changed.version, reassigned.version);
    Object.assign(task, { done: true });
    assert.equal((await one()).items.length, 0);
    Object.assign(task, { done: false, dueTime: "not-a-time" });
    const broken = await one();
    assert.equal(broken.complete, false);
    assert.ok(broken.gaps.length);
  } finally {
    session.close();
  }
});
