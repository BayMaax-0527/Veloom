import assert from "node:assert/strict";
import { mkdir, readFile, readdir, rename, utimes, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { calendarBinding, readCalendar } from "../apps/desktop/src/CoreCalendar.js";
import { captureBinding } from "../apps/desktop/src/CoreCaptures.js";
import { bindingFor } from "../apps/desktop/src/CoreConnectorSession.js";
import { mailBinding } from "../apps/desktop/src/CoreMail.js";
import { projectBinding, readProject } from "../apps/desktop/src/CoreSources.js";
import { CoreWorkerClient } from "../apps/desktop/src/CoreWorkerClient.js";
import type { MainRuntime } from "../apps/desktop/src/MainRuntime.js";
import type { ConnectorReadGrant } from "../packages/shared/src/ConnectorReadTypes.js";
import type { CalendarFeedConfig, MailAccountConfig } from "../packages/shared/src/OfficeConnectorTypes.js";
import {
  hash,
  key,
  type Binding,
  type Original,
  type ReadPage,
} from "../packages/context-loom/src/core/Contracts.js";
import { CoreDatabase } from "../packages/context-loom/src/core/Database.js";
import { Documents } from "../packages/context-loom/src/core/Documents.js";
import { sourceImpact, type ClearImpact } from "../packages/context-loom/src/core/Forget.js";
import { Journal } from "../packages/context-loom/src/core/Journal.js";
import { changeTask, listTasks } from "../packages/context-loom/src/core/Tasks.js";
import { briefProjection } from "../packages/context-loom/src/core/Brief.js";
import { changeMemory } from "../packages/context-loom/src/core/Memory.js";
import {
  makeSnapshot,
  parseSnapshot,
  recoverable,
  restoreSnapshot,
  sealedItems,
} from "../packages/context-loom/src/core/Snapshot.js";
import { fixtureModel, replay } from "./fixtures/CoreReplay.js";
import { names, setUp, task } from "./fixtures/CoreHarness.js";
import {
  isolatedRoot,
  mailbox,
  noon,
  original,
  owner,
  page,
  samples,
  sent,
  workspace,
} from "./fixtures/CoreSamples.js";

const marker = "只有原来授权的本人改稿";
const note = "本次评审意见不要发给其他组";
const moment = Date.parse(noon);
const signal = new AbortController().signal;

function apply(journal: Journal, impact: ClearImpact) {
  const { auth } = journal.db;
  const bindings = auth.bindings.filter((b) => !impact.sources.includes(b.source));
  journal.configure({ ...auth, bindings }, auth.revision, impact);
}
function impact(journal: Journal, bindings: Binding[], dest?: string) {
  return sourceImpact(
    journal.db,
    bindings.map((b) => b.source),
    journal.db.auth.revision,
    dest
  );
}
function copyText(path: string) {
  const copy = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(copy.prepare("PRAGMA quick_check").get()?.quick_check, "ok");
    return JSON.stringify(copy.prepare("SELECT * FROM records").all());
  } finally {
    copy.close();
  }
}
async function read(journal: Journal, binding: Binding, list: (at: string) => AsyncIterable<ReadPage>) {
  const grant = journal.start("offline", journal.db.auth.revision, undefined, { focus: [binding.source] });
  try {
    const seen = new Set<string>();
    let cursor = "";
    for await (const packet of list(grant.asOf)) {
      journal.receive(grant, packet, seen, cursor);
      cursor = packet.next;
    }
    return journal.index(grant, binding.source).map((r) => r.object);
  } finally {
    journal.cancel();
  }
}
function pull(journal: Journal, binding: Binding, ...items: Original[]) {
  return read(journal, binding, async function* (at) {
    yield page(binding, items, at);
  });
}
async function mixed(t: TestContext) {
  const h = setUp(t);
  h.seed();
  assert.equal((await h.run()).status, "completed");
  const [doc] = h.docs.list();
  const edit = h.docs.change("edit", {
    ...task(doc.id, doc.revision),
    title: doc.title,
    body: doc.body + "\n\n" + marker,
  });
  return { ...h, edit };
}
function fresh(t: TestContext) {
  const root = isolatedRoot(t);
  const db = new CoreDatabase(root);
  t.after(() => {
    if (db.sql.isOpen) db.close();
  });
  const journal = new Journal(db, () => moment);
  return { root, db, journal, docs: new Documents(journal) };
}

test("D clearing one project blocks old files after a domain, Office or alias change but retains new edits and other roots", async (t) => {
  const folder = isolatedRoot(t);
  const path = join(folder, "摘要.md");
  const project = { path: folder, id: "one", name: "工作" };
  const fileAt = async (value: string, when: number) => {
    await writeFile(path, value);
    await utimes(path, when / 1000, when / 1000);
  };
  await fileAt(samples.roster, moment - 3600000);
  const active = await projectBinding(project);
  const h = setUp(t, [active]);
  const scan = (b: Binding, p = project, office = false) =>
    read(h.journal, b, (at) => readProject(b, p, at, signal, [], "", office));
  assert.deepEqual(await scan(active), ["摘要.md"]);
  const clear = impact(h.journal, [active]);
  assert.equal(clear.originals, 1);
  apply(h.journal, clear);
  assert.equal(await readFile(path, "utf8"), samples.roster);
  h.advance(60000);
  const alias = { ...project, id: "another-label" };
  const switched: string[][] = [];
  for (const [p, domain, office] of [
    [project, "personal", false],
    [project, "work", true],
    [alias, "work", false],
  ] as const) {
    const b = await projectBinding(p, domain, "", office);
    h.configure([b]);
    switched.push(await scan(b, p, office));
  }
  const other = await projectBinding({ ...project, path: isolatedRoot(t) });
  h.configure([other]);
  assert.deepEqual(await pull(h.journal, other, original(samples.role, "另外的目录")), ["另外的目录"]);
  h.configure([active]);
  await fileAt(samples.meeting, moment + 1000);
  assert.deepEqual(await scan(active), ["摘要.md"]);
  assert.equal(await readFile(path, "utf8"), samples.meeting);
  assert.deepEqual(switched, [[], [], []]);
});

test("D clearing after a workspace rebind includes earlier held edits in the impact without exporting the withdrawn text", async (t) => {
  const p = { id: "one", name: "资料", path: isolatedRoot(t) };
  const b = await projectBinding(p);
  const alias = await projectBinding({ ...p, id: "alias" }, "personal", "", true);
  const h = setUp(t, [b]);
  h.set(b, ...names());
  assert.equal((await h.run()).status, "completed");
  const [doc] = h.docs.list();
  const edit = h.docs.change("edit", {
    ...task(doc.id, doc.revision),
    title: doc.title,
    body: doc.body + "\n\n" + marker,
  });
  h.configure([alias]);
  const path = join(h.root, "copy.sqlite");
  const clear = impact(h.journal, [alias], path);
  assert.doesNotMatch(copyText(path), new RegExp(marker));
  assert.equal(clear.matters, 1);
  assert.equal(clear.versions, edit.revision);
  apply(h.journal, clear);
  h.configure([b]);
  await h.run();
  assert.deepEqual(h.docs.list(), []);
  assert.equal(h.db.sql.prepare("SELECT count(*) n FROM revisions").get()?.n, 0);
});

test("D calendar listing time and mode changes cannot revive a cleared future event, a proven update can", async (t) => {
  const config: CalendarFeedConfig = {
    enabled: true,
    id: "calendar",
    name: "日程",
    sourceKind: "ics_file",
    location: join(isolatedRoot(t), "source.ics"),
    domainScope: "work",
  };
  const write = (sequence: number, revision: string) =>
    writeFile(
      config.location,
      [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "BEGIN:VEVENT",
        "UID:one",
        "SUMMARY:下周评审",
        "DTSTART:20261210T080000Z",
        "DURATION:PT1H",
        "SEQUENCE:" + sequence,
        ...(revision ? [revision] : []),
        "END:VEVENT",
        "END:VCALENDAR",
        "",
      ].join("\r\n")
    );
  await write(0, "");
  const work = calendarBinding(config, "details");
  const h = setUp(t, [work]);
  const scan = (b: Binding, feed = config) => read(h.journal, b, (at) => readCalendar(feed, b, at, signal));
  const first = await scan(work);
  assert.equal(first.length, 1);
  apply(h.journal, impact(h.journal, [work]));
  h.advance(120000);
  h.configure([work]);
  const second = await scan(work);
  const feed: CalendarFeedConfig = { ...config, id: "another", domainScope: "personal" };
  const busy = calendarBinding(feed, "busy");
  h.configure([busy]);
  const third = await scan(busy, feed);
  await write(1, "LAST-MODIFIED:20261208T040100Z");
  assert.deepEqual(await scan(busy, feed), first);
  assert.deepEqual([second, third], [[], []]);
});

test("D a mail alias stays cleared while another login on the same host retains its independently granted mail", async (t) => {
  const config: MailAccountConfig = {
    id: "a",
    name: "工作",
    preset: "custom",
    email: "a@example.test",
    username: "user-a",
    imapHost: "mail.example.test",
    imapPort: 993,
    imapTls: true,
    smtpHost: "",
    smtpPort: 465,
    smtpTls: true,
    enabled: true,
    hasPassword: true,
  };
  const b = mailBinding(config, "mail"),
    outgoing = mailBinding(config, "sent");
  const other = mailBinding({ ...config, id: "b", username: "user-b" }, "mail");
  const h = setUp(t, [b, outgoing, other]);
  const old = original(samples.ask, "incoming");
  await pull(h.journal, b, old);
  await pull(h.journal, other, old);
  const clear = impact(h.journal, [b, outgoing]);
  assert.equal(clear.originals, 1);
  apply(h.journal, clear);
  const alias = { ...config, id: "alias", domainScope: "personal" as const };
  const next = mailBinding(alias, "mail"),
    sentAgain = mailBinding(alias, "sent");
  h.configure([other, next, sentAgain]);
  assert.deepEqual(await pull(h.journal, other, old), ["incoming"]);
  assert.deepEqual([await pull(h.journal, next, old), await pull(h.journal, sentAgain, old)], [[], []]);
});

test("D an undated calendar event cannot escape a clear made after its feed changed scopes", async (t) => {
  const feed: CalendarFeedConfig = {
    enabled: true,
    id: "a",
    name: "安排",
    location: join(isolatedRoot(t), "brief.ics"),
    sourceKind: "ics_file",
    domainScope: "work",
  };
  const render = async (body: string) =>
    writeFile(
      feed.location,
      [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "BEGIN:VEVENT",
        "UID:case",
        "SUMMARY:" + body,
        "DTSTART:20261208T140000Z",
        "DURATION:PT1H",
        "END:VEVENT",
        "END:VCALENDAR",
        "",
      ].join("\r\n")
    );
  const details = calendarBinding(feed, "details");
  const busy = calendarBinding(feed, "busy");
  const h = setUp(t, [details]);
  const scan = () => read(h.journal, details, (at) => readCalendar(feed, details, at, signal));
  await render("第一次安排");
  const first = await scan();
  h.configure([busy]);
  apply(h.journal, impact(h.journal, [busy]));
  h.configure([details]);
  h.advance(1000);
  assert.deepEqual(await scan(), []);
  await render("已修改的日程");
  h.advance(1000);
  assert.deepEqual(await scan(), first);
});

test("D clearing a mirrored quick capture leaves the independent primary and its handwritten revision intact", async (t) => {
  const captures = [captureBinding("work"), captureBinding("personal")];
  const h = setUp(t, [workspace, ...captures]);
  const record = original(samples.roster, "primary");
  h.set(workspace, record);
  await h.run();
  const [doc] = h.docs.list();
  const mine = h.docs.change("edit", {
    ...task(doc.id, doc.revision),
    title: doc.title,
    body: doc.body + "\n\n" + marker,
  });
  await h.run();
  h.set(captures[0], { ...record, object: "quick", locator: "次要副本" });
  await h.run();
  assert.ok(h.docs.list()[0].evidence.every((r) => r.positions.includes("次要副本")));
  assert.throws(() => impact(h.journal, captures.slice(0, 1)), /核对/);
  const copy = join(h.root, "mirror.sqlite");
  const clear = impact(h.journal, captures, copy);
  assert.equal(clear.versions, 0);
  assert.equal(clear.matters, 1);
  assert.ok(!copyText(copy).includes(marker));
  apply(h.journal, clear);
  assert.ok(!JSON.stringify(h.docs.get(doc.id)).includes("次要副本"));
  await h.run();
  assert.ok(h.docs.history(doc.id).some((v) => v.revision === mine.revision && v.body === mine.body));
  assert.equal(h.docs.list()[0].status, "current");
  assert.match(h.docs.list()[0].body, new RegExp(marker));
});

test("D clearing an alias after restore purges only the matching sealed record, even if a local id collides", async (t) => {
  const project = { id: "a", name: "原始", path: isolatedRoot(t) };
  const originalBinding = await projectBinding(project);
  const alias = await projectBinding({ ...project, id: "renamed" }, "personal");
  const h = setUp(t, [originalBinding]);
  h.set(originalBinding, ...names());
  await h.run();
  const [doc] = h.docs.list();
  h.docs.change("edit", {
    ...task(doc.id, doc.revision),
    title: doc.title,
    body: doc.body + "\n\n" + marker,
  });
  const saved = makeSnapshot(h.db);
  assert.ok(!JSON.stringify(saved).includes(project.path));
  const local = fresh(t);
  restoreSnapshot(local.db, saved);
  const { revision } = local.db.auth;
  local.journal.configure({ ...h.db.auth, bindings: [alias, workspace], revision }, revision);
  const { Pipeline } = await import("../packages/context-loom/src/core/Pipeline.js");
  h.set(workspace, ...names());
  const grant = local.journal.start(fixtureModel, local.db.auth.revision);
  const run = await new Pipeline(local.journal, grant, h.service, signal).execute();
  assert.equal(run.status, "completed");
  assert.equal(local.docs.list()[0].id, doc.id);
  const before = local.docs.list();
  const stale = impact(local.journal, [alias]);
  assert.equal(stale.withheld, 2);
  assert.equal(stale.versions, 2);
  apply(local.journal, stale);
  assert.deepEqual(local.docs.list(), before);
  assert.deepEqual(sealedItems(local.db), []);
});

test("D an updated connector grant preserves clear boundaries by instance, tool and account", async (t) => {
  const grant: ConnectorReadGrant = {
    instance: "mcp:" + key("fixture"),
    kind: "mcp",
    domain: "work",
    tool: "read",
    account: "a",
    revision: hash("first") + "." + hash("authorization") + ".0",
  };
  const b = bindingFor(grant, "test");
  const h = setUp(t, [b]);
  const selection = { ...owner, connectors: [grant] };
  h.configure([b], selection);
  apply(h.journal, impact(h.journal, [b]));
  const changed: ConnectorReadGrant = {
    ...grant,
    domain: "personal",
    revision: hash("second") + "." + hash("new") + ".0",
  };
  const alternatives = [
    changed,
    { ...changed, account: "b" },
    { ...changed, tool: "readOther" },
    { ...changed, instance: "mcp:" + key("other") },
  ];
  const sources = alternatives.map((g) => bindingFor(g, "test"));
  const next = { ...owner, connectors: alternatives };
  h.configure(sources, next);
  const seen = [];
  for (const item of sources) seen.push(await pull(h.journal, item, original(samples.roster)));
  assert.deepEqual(seen, [[], ["doc"], ["doc"], ["doc"]]);
});

test("D rebinding the same source id to another account does not erase the first account's old versions", async (t) => {
  const h = setUp(t, [workspace]);
  h.set(workspace, ...names());
  await h.run();
  const [before] = h.docs.list();
  const second = { ...workspace, account: "two", fingerprint: "bound-two" };
  h.configure([second]);
  const clear = impact(h.journal, [second]);
  assert.equal(clear.matters, 0);
  apply(h.journal, clear);
  h.configure([workspace]);
  await h.run();
  assert.equal(h.docs.list()[0].id, before.id);
});

test("D clear copies only allowed edits, counts memory and keeps personal tasks, stale confirmations roll back", async (t) => {
  const h = await mixed(t);
  changeTask(h.journal, { op: "create", domainScope: "personal", title: "与来源无关的手工任务" });
  const prior = impact(h.journal, [mailbox, sent]);
  changeMemory(h.journal, { ...task(h.edit.id, h.edit.revision), kind: "adopted", text: note });
  assert.throws(() => apply(h.journal, prior), /确认期间/);
  const dest = join(h.root, "recovery.sqlite");
  const clear = impact(h.journal, [mailbox, sent], dest);
  const copy = copyText(dest);
  assert.match(copy, new RegExp(marker));
  assert.match(copy, new RegExp(note));
  assert.doesNotMatch(copy, /与来源无关的手工任务/);
  assert.equal(clear.originals, 1);
  assert.equal(clear.matters, 1);
  assert.equal(clear.versions, h.edit.revision);
  assert.equal(Reflect.get(clear, "notes"), 1);
  apply(h.journal, clear);
  assert.equal(h.db.sql.prepare("SELECT count(*) n FROM originals").get()?.n, names().length);
  assert.equal(h.db.sql.prepare("SELECT count(*) n FROM personal").get()?.n, 1);
  assert.doesNotMatch(JSON.stringify(makeSnapshot(h.db)), new RegExp(marker));
});

test("D a used store is preserved, restored sealed text stays private even in the trash recovery copy", async (t) => {
  const h = await mixed(t);
  const archive = makeSnapshot(h.db);
  const used = setUp(t, [workspace]);
  const before = hash(used.db.auth);
  assert.match(restoreSnapshot(used.db, archive), /保留本机/);
  assert.equal(hash(used.db.auth), before);
  assert.equal(sealedItems(used.db).length, 0);
  const local = fresh(t);
  assert.match(restoreSnapshot(local.db, archive), /重新选择/);
  assert.equal(local.db.auth.bindings.length, 0);
  assert.equal(sealedItems(local.db).length, 1);
  assert.deepEqual(local.docs.list(), []);
  const { revision } = local.db.auth;
  local.journal.configure({ ...h.db.auth, revision }, revision);
  const dest = join(local.root, "recovery.sqlite");
  const clear = impact(local.journal, [mailbox, sent], dest);
  assert.equal(clear.versions, h.edit.revision);
  assert.equal(clear.matters, 1);
  assert.doesNotMatch(copyText(dest), new RegExp(marker));
  apply(local.journal, clear);
  assert.equal(sealedItems(local.db).length, 0);
});

test("D a restored same-id matter under a different authority cannot be purged by an unrelated account", async (t) => {
  const h = await mixed(t);
  const local = fresh(t);
  restoreSnapshot(local.db, makeSnapshot(h.db));
  const other = { ...mailbox, account: "other@example.test", fingerprint: "another-fingerprint" };
  const { revision } = local.db.auth;
  local.journal.configure({ ...h.db.auth, bindings: [other], revision }, revision);
  const clear = impact(local.journal, [other]);
  assert.equal(clear.versions, 0);
  apply(local.journal, clear);
  assert.equal(sealedItems(local.db).length, 1);
});

test("D pause keeps personal history and blocks new evidence or unverified recovery from a suspended source", async (t) => {
  const h = await mixed(t);
  const selection = { ...owner, paused: [mailbox.source, sent.source] };
  h.configure(h.db.auth.bindings, selection);
  assert.match(JSON.stringify(h.docs.history(h.edit.id)), new RegExp(marker));
  assert.throws(
    () => h.journal.start("offline", h.db.auth.revision, noon, { focus: [mailbox.source] }),
    /暂停/
  );
  const archive = makeSnapshot(h.db);
  const local = fresh(t);
  restoreSnapshot(local.db, archive);
  const { revision } = local.db.auth;
  local.journal.configure({ ...h.db.auth, revision }, revision);
  const entry = archive.data.entries[0];
  assert.equal(recoverable(local.db, entry.id, entry.references), false);
  assert.equal(sealedItems(local.db).length, 1);
  const malformed = structuredClone(archive);
  const version = malformed.data.entries[0].history[0];
  version.authorities = version.authorities.map(() => version.authorities[0]);
  malformed.digest = hash(malformed.data);
  assert.throws(() => parseSnapshot(malformed), /授权/);
});

test("D a clear during a read accepts a cancelled grant if the selected data did not change", async (t) => {
  const h = await mixed(t);
  h.journal.start("fixture", h.db.auth.revision);
  const before = impact(h.journal, [mailbox, sent]);
  h.journal.cancel();
  const after = impact(h.journal, [mailbox, sent]);
  assert.equal(before.seal, after.seal);
  apply(h.journal, before);
  assert.deepEqual(h.docs.list(), []);
});

test("D paused-source history is available for local review but cannot enter an active model request", async (t) => {
  const h = await mixed(t);
  const selection = { ...owner, paused: [mailbox.source, sent.source] };
  h.configure(h.db.auth.bindings, selection);
  const before = h.service.calls.length;
  await h.run();
  assert.match(JSON.stringify(h.docs.history(h.edit.id)), new RegExp(marker));
  assert.ok(!h.service.calls.slice(before).some((c) => c.input.includes(marker)));
  const docs = h.docs.list();
  assert.ok(!docs.some((d) => d.status === "current" && d.id === h.edit.id));
  assert.deepEqual(listTasks(h.journal, docs), []);
  assert.equal(briefProjection(h.journal, docs, noon).brief.items.length, 0);
});

test("D clearing the current account cannot delete another account's independent history under the same topic", async (t) => {
  const h = setUp(t, [workspace]);
  h.set(workspace, ...names());
  await h.run();
  const [first] = h.docs.list();
  const edit = h.docs.change("edit", {
    ...task(first.id, first.revision),
    title: first.title,
    body: first.body + "\n\n" + marker,
  });
  const next = { ...workspace, account: "other", fingerprint: "other" };
  h.configure([next]);
  h.set(next, original(samples.approved, "new.md"));
  await h.run();
  const [second] = h.docs.list();
  assert.equal(second.id, first.id);
  assert.doesNotMatch(second.body, new RegExp(marker));
  const last = h.docs.change("edit", {
    ...task(second.id, second.revision),
    title: second.title,
    body: second.body + "\n\n本次已移除",
  });
  const file = join(h.root, "copy.sqlite");
  const current = impact(h.journal, [next], file);
  assert.doesNotMatch(copyText(file), new RegExp(marker));
  assert.match(copyText(file), /本次已移除/);
  apply(h.journal, current);
  assert.deepEqual(h.docs.list(), []);
  h.configure([workspace]);
  h.set(workspace, ...names());
  assert.deepEqual(h.docs.list(), []);
  assert.equal((await h.run()).status, "completed");
  const history = h.docs.history(first.id);
  assert.ok(history.some((v) => v.revision === edit.revision && v.body.includes(marker)));
  assert.ok(history.at(-1)!.revision > last.revision);
  assert.doesNotMatch(JSON.stringify(makeSnapshot(h.db)), /本次已移除/);
  assert.equal(current.versions, last.revision - edit.revision);
});

test("D clearing a history-only contributor preserves a newer independent local head and its edit receipt", async (t) => {
  const h = await mixed(t);
  h.configure([workspace]);
  await h.run();
  const [fresh] = h.docs.list();
  const patched = {
    ...task(fresh.id, fresh.revision),
    title: fresh.title,
    body: fresh.body + "\n\n新授权批注",
  };
  const before = h.docs.change("edit", patched);
  h.configure([workspace, mailbox, sent]);
  const path = join(h.root, "held.sqlite");
  const clear = impact(h.journal, [mailbox, sent], path);
  apply(h.journal, clear);
  assert.equal(h.docs.get(before.id)?.body, before.body);
  assert.deepEqual(h.docs.change("edit", patched), before);
  assert.ok(!copyText(path).includes("新授权批注"));
  assert.doesNotMatch(JSON.stringify(makeSnapshot(h.db)), new RegExp(marker));
  assert.equal(clear.versions, h.edit.revision);
  assert.equal(clear.withheld, h.edit.revision);
});

test("D unused clear markers expire and repeated grants cannot accumulate withdrawn identities without history", async (t) => {
  const h = await mixed(t);
  h.configure([workspace]);
  h.configure([workspace, mailbox, sent]);
  apply(h.journal, impact(h.journal, [mailbox, sent]));
  for (let i = 0; i < 12; i++) {
    const source = { ...mailbox, fingerprint: hash("change", i) };
    h.configure([workspace, source]);
    apply(h.journal, impact(h.journal, [source]));
  }
  const markers = () => h.db.items<unknown>("SELECT value data FROM meta WHERE id GLOB 'clear:v1:*'");
  assert.equal(markers().length, 1);
  assert.doesNotMatch(JSON.stringify(markers()), /@|正文|授权|改稿/);
  h.advance(31 * 86400000);
  h.configure([]);
  assert.deepEqual(markers(), []);
  assert.deepEqual(h.db.get("SELECT value data FROM meta WHERE id='withdrawnRevisions'") ?? [], []);
  assert.deepEqual(h.db.get("SELECT value data FROM meta WHERE id='withdrawnScopes'") ?? [], []);
});

test("D the real storage worker and host scope guard cancel, recheck edits and aliases, and require a recovery copy", async (t) => {
  const api =
    "data:text/javascript," +
    encodeURIComponent(
      "export const net={},app={},BrowserWindow={},Menu={},Tray={},ipcMain={},shell={},dialog={},globalShortcut={}," +
        "nativeTheme={},Notification={},session={},safeStorage={},screen={},nativeImage={},protocol={};"
    );
  const hook = registerHooks({
    resolve(name, context, next) {
      return name === "electron" ? { shortCircuit: true, url: api } : next(name, context);
    },
  });
  const load = async () => {
    const { findAccess } = await import("../apps/desktop/src/CoreAccess.js");
    const { removeSource } = await import("../apps/desktop/src/CoreScope.js");
    const { dialog, shell } = await import(api);
    return { findAccess, removeSource, dialog, shell };
  };
  const { findAccess, removeSource, dialog, shell } = await load().finally(() => hook.deregister());
  const root = isolatedRoot(t);
  const dataDir = join(root, "data");
  await mkdir(dataDir);
  const outfile = join(root, "CoreWorker.cjs");
  await build({
    entryPoints: [fileURLToPath(new URL("../apps/desktop/src/CoreWorker.ts", import.meta.url))],
    bundle: true,
    platform: "node",
    target: "node24",
    format: "cjs",
    outfile,
  });
  const first = { id: "one", name: "工作资料", path: isolatedRoot(t) };
  const alias = { ...first, id: "alias", name: "同一资料的另一个名称" };
  const other = { id: "other", name: "其他账户资料", path: isolatedRoot(t) };
  const projects = [first, alias, other];
  const raw = join(first.path, "old.md");
  await writeFile(raw, samples.roster);
  const rt = {
    dataDir,
    mainWindow: { isVisible: () => true, isDestroyed: () => false },
    isQuitting: false,
    cachedPreferences: {},
    db: { listProjects: () => projects },
    configStore: {
      listApiProfiles: async () => [],
      listMailAccounts: async () => [],
      loomSwitches: async () => ({
        enabled: true,
        mailEnabled: false,
        calendarEnabled: false,
        excludedRoot: "",
      }),
    },
  } as unknown as MainRuntime;
  const selection = {
    ...owner,
    projectIds: projects.map((p) => p.id),
    personalProjectIds: [alias.id],
    officeProjectIds: [alias.id],
  };
  const client = new CoreWorkerClient(
    dataDir,
    async ({ query }) => {
      if (query.kind === "infer")
        return { text: JSON.stringify(replay(query.request)), reported: fixtureModel };
      if (query.kind === "pull") {
        const b = query.binding;
        const project = projects.find((p) => p.id === b.account)!;
        const stream = readProject(b, project, query.until, signal, query.known, "", b.account === alias.id);
        for await (const packet of stream) return packet;
      }
    },
    () => {},
    () => {},
    pathToFileURL(outfile)
  );
  try {
    const initial = await findAccess(rt, selection, 0, true);
    const auth = await client.call("authorize", initial.auth, 0);
    const live = await findAccess(rt, selection, auth.revision, false, auth);
    const source = auth.bindings.find((b) => b.account === first.id)!.source;
    const attempt = () => removeSource(rt, client, live, source, auth.revision, () => client.call("cancel"));
    const run = await client.call("begin", "offline", fixtureModel, auth.revision);
    assert.equal(run.status, "completed", run.issues.join());
    const [edited] = (await client.call("view")).documents;
    let mode = "cancel";
    const saved: string[] = [];
    dialog.showMessageBox = async (_win: unknown, data: { detail: string; defaultId: number }) => {
      assert.equal(data.defaultId, 0);
      assert.ok(data.detail.includes(first.name) && data.detail.includes(alias.name));
      assert.ok(!data.detail.includes(other.name));
      if (mode === "stale")
        await client.call("edit", {
          ...task(edited.id, edited.revision),
          title: edited.title,
          body: edited.body + "\n\n" + marker,
        });
      return { response: mode === "cancel" ? 0 : 1 };
    };
    shell.trashItem = async (area: string) => {
      if (mode === "denied") throw new Error("系统拒绝移入废纸篓");
      const target = join(root, "trash" + saved.length);
      await rename(area, target);
      const files = await readdir(target);
      saved.push(files.length ? copyText(join(target, files[0])) : "");
      if (mode === "drift") projects.splice(0, 1);
    };
    assert.equal((await attempt()).cleared, false);
    assert.equal(saved.length, 0);
    mode = "stale";
    await assert.rejects(attempt(), /确认期间/);
    assert.equal(saved.at(-1) ?? "", "");
    mode = "denied";
    await assert.rejects(attempt(), /拒绝/);
    mode = "drift";
    await assert.rejects(attempt(), /授权/);
    assert.deepEqual(await client.call("auth"), auth);
    projects.unshift(first);
    mode = "approved";
    assert.equal((await attempt()).cleared, true);
    assert.ok(saved.at(-1)?.includes(marker));
    const remaining = await client.call("auth");
    assert.deepEqual(remaining.selection.projectIds, [other.id]);
    assert.deepEqual(remaining.selection.personalProjectIds, []);
    assert.deepEqual(remaining.selection.officeProjectIds, []);
    assert.deepEqual((await client.call("view")).documents, []);
    assert.equal(await readFile(raw, "utf8"), samples.roster);
  } finally {
    await client.close();
  }
});
