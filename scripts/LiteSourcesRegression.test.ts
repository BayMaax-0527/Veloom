import assert from "node:assert/strict";
import { chmod, copyFile, mkdir, readFile, rename, stat, utimes, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { type Binding, clearIdentity, hash, iso, key } from "@veloom/context-loom/core/Contracts";
import { dayMs } from "@veloom/context-loom/core/WindowAging";
import { GLOBAL_LOOM_ID } from "@veloom/shared/LoomTypes.js";
import type { Access } from "../apps/desktop/src/CoreAccess.js";
import { inspectConnectorReads, listConnectorReads } from "../apps/desktop/src/CoreConnectors.js";
import { workspaceFileStamp } from "../apps/desktop/src/CoreSources.js";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import {
  collectLiteSources,
  importLiteClear,
  lookupLiteOriginals,
  lookupRequestedOriginals,
  readingsLite,
  syncLiteSources,
  toLiteOriginal,
} from "../apps/desktop/src/LiteSources.js";
import { clearLiteScope } from "../apps/desktop/src/LiteSourcesScope.js";
import type { MainRuntime } from "../apps/desktop/src/MainRuntime.js";
import { saveQuickInboxCapture } from "../apps/desktop/src/QuickInbox.js";
import { LoomLiteDb } from "../packages/context-loom/src/lite/LoomLiteDb.js";
import {
  buildMemoryDrawerView,
  unbindEntityAlias,
} from "../packages/context-loom/src/lite/LoomMemoryDrawer.js";
import { createManualStylePreference } from "../packages/context-loom/src/lite/LoomOutboundFollowUp.js";
import { searchLoom } from "../packages/context-loom/src/lite/LoomSearch.js";
import { mailboxServer } from "./fixtures/CoreMailbox.js";
import { isolatedRoot, original, workspace } from "./fixtures/CoreSamples.js";
import { findAccess, ReadSession, runtime } from "./LoomCoreWorkerTestHarness.js";

function memory(t: TestContext) {
  const store = new LoomLiteDb(":memory:");
  t.after(() => store.close());
  return store;
}

async function collect(store: LoomLiteDb, rt: MainRuntime, access: Access, focus?: string[]) {
  const session = new ReadSession(rt, access, undefined, focus);
  try {
    return await collectLiteSources(store, session, focus);
  } finally {
    session.close();
  }
}

test("Lite reads overlapping workspace pages once, retires absent records only on complete lists, and rechecks an exact old version", async (t) => {
  const { rt, selection } = await runtime(t);
  const access = await findAccess(rt, selection, 0, true),
    b = access.auth.bindings[0];
  const store = memory(t),
    dir = access.options.projects[0].path;
  const when = new Date(Date.now() - 60000);
  for (let i = 1; i <= 17; i++) {
    const f = join(dir, i + ".txt");
    await writeFile(f, "采购资料 " + i);
    await utimes(f, when, when);
  }
  const result = await collect(store, rt, access);
  assert.deepEqual(result.gaps, []);
  assert.equal(result.added, 18);
  assert.equal(readingsLite(store, access)[0].status, "complete");
  assert.equal((await collect(store, rt, access)).added, 0);
  const hits = searchLoom(store.db, "采购资料", { domain: "work", projectId: b.account });
  assert.equal(hits.length, 17);
  assert.equal(searchLoom(store.db, "采购资料", { domain: "work", projectId: "elsewhere" }).length, 0);
  await rename(join(dir, "5.txt"), join(dirname(dir), "5.txt"));
  await writeFile(join(dir, "unsupported.pdf"), "unsupported");
  const gap = await collect(store, rt, access);
  assert.ok(gap.gaps.length);
  assert.equal(readingsLite(store, access)[0].status, "partial");
  const sql = store.db.prepare("SELECT active FROM originals WHERE external_object='5.txt'");
  assert.equal(sql.get()?.active, 1);
  await rename(join(dir, "unsupported.pdf"), join(dirname(dir), "unsupported.pdf"));
  assert.equal((await collect(store, rt, access)).added, 0);
  assert.equal(sql.get()?.active, 0);
  const old = join(dir, "old.txt"),
    body = "旧版制度仍有效";
  await writeFile(old, body);
  const previous = new Date(Date.now() - 180 * dayMs);
  await utimes(old, previous, previous);
  const info = await stat(old),
    stamp = workspaceFileStamp(info);
  const id = store.ingest(
    toLiteOriginal(
      b,
      original(body, "old.txt", { stamp, when: iso(info.mtimeMs), version: hash(body, stamp) })
    )
  );
  const session = new ReadSession(rt, access);
  try {
    const found = await lookupLiteOriginals(store, session, [id, ...hits.map((h) => h.id)]);
    assert.equal(found.length, 3);
    assert.equal(found[0].text, body);
    const requested = hits.filter((h) => h.text !== "采购资料 5").map((h) => h.id);
    const pages = await lookupRequestedOriginals(store, session, [...requested, requested[0]]);
    assert.deepEqual(
      pages.map((r) => r.originalId),
      requested
    );
    assert.ok(pages.length > 3 && pages.every((r) => r.text && !r.gap));
  } finally {
    session.close();
  }
  const limited = new ReadSession(rt, access, undefined, []);
  try {
    const [found] = await lookupLiteOriginals(store, limited, [hits[0].id]);
    assert.ok(found.gap);
    assert.equal(found.text, undefined);
    const denied = await lookupRequestedOriginals(
      store,
      limited,
      hits.map((h) => h.id)
    );
    assert.equal(denied.length, hits.length);
    assert.ok(denied.every((r) => r.gap && !r.text));
  } finally {
    limited.close();
  }
});

test("Lite talks to a read-only IMAP fixture with durable UID hints, accounts, system notices and multi-reply threads", async (t) => {
  const server = await mailboxServer();
  t.after(() => server.close());
  const { rt, selection } = await runtime(t, server.account.imapPort);
  Object.assign(rt.configStore, {
    listMailAccounts: async () => [server.account],
    listMailAccountsWithSecrets: async () => [server.account],
  });
  const when = iso(Date.now() - dayMs);
  server.inbox.push({
    id: "first",
    title: "申请",
    body: "审批已退回",
    when,
    mimeHeaders: ["Auto-Submitted: auto-generated", "List-Unsubscribe: <mailto:foo@example.test>"],
  });
  server.sent.push({ id: "second", title: "回应", body: "收到", reply: "first", when });
  server.inbox.push({
    id: "third",
    title: "补充",
    body: "请复核",
    reply: "second",
    when,
    mimeHeaders: ["References: <first@example.test> <second@example.test>"],
  });
  const access = await findAccess(rt, { ...selection, projectIds: [] }, 0, true),
    store = memory(t);
  const result = await collect(store, rt, access);
  assert.deepEqual(result.gaps, []);
  assert.equal(result.added, 3);
  const rows = store.db.prepare("SELECT * FROM originals ORDER BY title").all();
  assert.equal(new Set(rows.map((row) => row.thread_key)).size, 1);
  assert.equal(
    rows.filter((row) => row.channel_kind === "system_notice" && row.ingest_status === "pending").length,
    1
  );
  const sent = rows.find((row) => row.origin_class === "owner");
  assert.ok(sent);
  assert.equal(JSON.parse(String(sent.metadata_json)).mail.account, server.account.email);
  assert.equal(sent.recipient_scope, "lead@example.test");
  const i = server.commands.length;
  assert.equal((await collect(store, rt, access)).added, 0);
  assert.ok(!server.commands.slice(i).some((cmd) => cmd.startsWith("UID FETCH")));
  server.setUnavailable(true);
  const partial = await collect(store, rt, access);
  assert.ok(partial.gaps.length);
  assert.equal(readingsLite(store, access).find((o) => o.category === "sent")?.status, "failed");
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM originals WHERE active=1").get()?.n, 3);
  assert.equal(JSON.stringify(rows).includes(server.account.password!), false);
});

test("Lite respects capture domains and consumes the historic backlog without replay", async (t) => {
  const { rt, selection } = await runtime(t);
  const store = memory(t);
  await mkdir(rt.dataDir, { recursive: true });
  for (const domainScope of ["work", "personal"] as const)
    for (const days of [1, 55]) {
      await saveQuickInboxCapture({
        dataDir: rt.dataDir,
        projectId: GLOBAL_LOOM_ID,
        input: { text: "收集记录 " + domainScope + " " + days, domainScope },
        now: new Date(Date.now() - days * dayMs),
      });
    }
  const access = await findAccess(rt, { ...selection, captures: true, projectIds: [] }, 0, true);
  const result = await collect(store, rt, access);
  assert.deepEqual(result.gaps, []);
  assert.equal(result.added, 4);
  assert.equal((await collect(store, rt, access)).added, 0);
  const hits = searchLoom(store.db, "收集记录", { domain: "personal" });
  assert.equal(hits.length, 2);
  assert.ok(hits.every((h) => h.text.includes("personal")));
  clearLiteScope(store, access.auth.bindings[0]);
  assert.equal((await collect(store, rt, access)).added, 0);
  assert.equal(searchLoom(store.db, "收集记录", { domain: "work", history: true }).length, 0);
  clearLiteScope(store, access.auth.bindings[0], true);
  assert.equal((await collect(store, rt, access)).added, 4);
});

test("Lite pause retains local-only permissions, removal withdraws references, clear follows a physical source across IDs", (t) => {
  const store = memory(t);
  const b: Binding = { ...workspace, source: "workspace:new", clearScope: "physical", localOnly: true };
  const access = { enabled: true, auth: { bindings: [b], selection: {} }, options: {} } as Access;
  syncLiteSources(store, access);
  const text = " 私人原件";
  const item = original(text, "A", { when: iso(Date.now() - dayMs) });
  store.ingest(toLiteOriginal(b, item));
  const local = () => searchLoom(store.db, "私人原件", { domain: "work" });
  assert.equal(local().length, 1);
  access.auth.selection.paused = [b.source];
  syncLiteSources(store, access);
  assert.equal(local().length, 1);
  assert.equal(searchLoom(store.db, "私人原件", { domain: "work", external: true }).length, 0);
  assert.throws(() => store.ingest(toLiteOriginal(b, item)));
  access.auth.bindings = [];
  syncLiteSources(store, access);
  assert.equal(local().length, 0);
  const alias = { ...b, source: "workspace:renamed", fingerprint: "new" };
  access.auth.bindings = [alias];
  syncLiteSources(store, access);
  store.ingest(toLiteOriginal(alias, item));
  clearLiteScope(store, alias);
  assert.equal(
    store.db.prepare("SELECT COUNT(*) AS n FROM originals WHERE instr(raw_text,'私人')>0").get()?.n,
    0
  );
  access.auth.bindings = [b];
  syncLiteSources(store, access);
  assert.ok(readingsLite(store, access)[0].clearedAt);
  clearLiteScope(store, b, true);
  assert.equal(readingsLite(store, access)[0].clearedAt, undefined);
});

test("Lite imports previously cleared source cutoffs and refuses late authorization changes", async (t) => {
  const { rt, selection, settings } = await runtime(t);
  const access = await findAccess(rt, selection, 0, true);
  const store = memory(t),
    b = access.auth.bindings[0];
  importLiteClear(store, { ["clear:v1:" + clearIdentity(b)]: Date.now() });
  assert.equal((await collect(store, rt, access)).added, 0);
  assert.equal(readingsLite(store, access)[0].clearedSkipped, 1);
  clearLiteScope(store, b, true);
  const session = new ReadSession(rt, access);
  const handle = session.handle.bind(session);
  session.handle = async (job, signal) => {
    const outcome = await handle(job, signal);
    if (job.query.kind === "pull") settings.enabled = false;
    return outcome;
  };
  try {
    await assert.rejects(collectLiteSources(store, session), /abort|授权/i);
  } finally {
    session.close();
  }
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM originals").get()?.n, 0);
  assert.equal(readingsLite(store, access)[0].status, "failed");
});

test("Lite Chat only imports original opted-in user turns, bounded to their project; a fork cannot revive archived messages", async (t) => {
  const { rt, selection } = await runtime(t);
  const chat = new VeloomDatabase(":memory:");
  t.after(() => chat.close());
  const project = chat.upsertProject("数据区", rt.db.listProjects()[0].path);
  Object.assign(rt, { db: chat });
  const one = chat.createSession(project.id, "antigravity", "销售工作"),
    store = memory(t);
  chat.updateSessionConfig(one.id, { loomReferenceEnabled: true });
  const message = chat.addMessage({ sessionId: one.id, role: "user", content: "销售复核原始指令" });
  chat.addMessage({ sessionId: one.id, role: "assistant", content: "不应采集模型生成内容" });
  const fork = chat.forkSessionFromMessage(one.id, message.id);
  chat.updateSessionConfig(fork.id, { loomReferenceEnabled: true });
  chat.addMessage({ sessionId: fork.id, role: "user", content: "分支增量" });
  const input = { ...selection, projectIds: [], chatIds: [one.id, fork.id] };
  const access = await findAccess(rt, input, 0, true);
  assert.equal((await collect(store, rt, access)).added, 2);
  assert.equal(searchLoom(store.db, "销售复核", { domain: "work", projectId: project.id }).length, 1);
  assert.equal(searchLoom(store.db, "销售复核", { domain: "work", projectId: "wrong" }).length, 0);
  chat.setSessionArchived(one.id, true);
  const narrower = await findAccess(rt, input, 0, false, access.auth);
  assert.equal((await collect(store, rt, narrower)).added, 0);
  assert.equal(searchLoom(store.db, "销售复核", { domain: "work" }).length, 0);
  assert.equal(searchLoom(store.db, "分支增量", { domain: "work" }).length, 1);
});

test("Lite busy-only ICS remains private across pause and a clear survives a switch to details", async (t) => {
  const { rt, selection } = await runtime(t),
    store = memory(t);
  const file = join(dirname(rt.dataDir), "team.ics");
  await mkdir(dirname(file), { recursive: true });
  const start =
    iso(Date.now() + dayMs)
      .replaceAll("-", "")
      .replaceAll(":", "")
      .split(".")[0] + "Z";
  await writeFile(
    file,
    [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "BEGIN:VEVENT",
      "UID:booking",
      "SUMMARY:保密会谈",
      "DTSTART:" + start,
      "DURATION:PT1H",
      "END:VEVENT",
      "END:VCALENDAR",
      "",
    ].join("\r\n")
  );
  Object.assign(rt.configStore, {
    loomSwitches: async () => ({ enabled: true, mailEnabled: false, calendarEnabled: true }),
    listCalendarFeeds: async () => [
      {
        id: "team",
        sourceKind: "ics_file",
        enabled: true,
        name: "私人安排",
        location: file,
        domainScope: "personal",
      },
    ],
  });
  const input = { ...selection, projectIds: [], calendarIds: ["team"], busyCalendarIds: ["team"] };
  const access = await findAccess(rt, input, 0, true),
    binding = access.auth.bindings[0];
  const first = await collect(store, rt, access);
  assert.deepEqual(first.gaps, []);
  assert.equal(first.added, 1);
  const row = store.db.prepare("SELECT * FROM originals").get()!;
  assert.ok(!JSON.stringify(row).includes("保密会谈"));
  const hit = () => searchLoom(store.db, "忙碌", { domain: "personal", external: true });
  assert.equal(hit().length, 0);
  const paused = await findAccess(rt, { ...input, paused: [binding.source] }, 0, true);
  assert.equal((await collect(store, rt, paused)).sources.length, 0);
  assert.equal(hit().length, 0);
  clearLiteScope(store, binding);
  const details = await findAccess(rt, { ...input, busyCalendarIds: [] }, 0, true);
  assert.equal((await collect(store, rt, details)).added, 0);
  const migrated = memory(t);
  const { calendar, stamp } = JSON.parse(String(row.metadata_json));
  const signature = key(row.external_object, calendar, stamp.split(":")[1]);
  const physical = clearIdentity(binding);
  importLiteClear(migrated, {
    ["clear:v1:" + physical]: Date.now() - dayMs,
    ["event:" + physical + ":" + signature]: Date.now() + dayMs,
  });
  assert.equal((await collect(migrated, rt, details)).added, 0);
  clearLiteScope(migrated, details.auth.bindings[0], true);
  assert.equal((await collect(migrated, rt, details)).added, 1);
  clearLiteScope(store, details.auth.bindings[0], true);
  assert.equal((await collect(store, rt, details)).added, 1);
  assert.equal(searchLoom(store.db, "保密会谈", { domain: "personal" }).length, 1);
});

test("Lite consumes scoped CLI pages through the desktop read grant and never stores a transport cursor", async (t) => {
  const { rt, selection } = await runtime(t),
    store = memory(t);
  const bin = join(rt.dataDir, "plugin-cli-runtime", "node_modules", ".bin");
  await mkdir(bin, { recursive: true });
  const exe = join(bin, "dws");
  await copyFile(resolve("scripts/fixtures/ConnectorReadCli.cjs"), exe);
  await chmod(exe, 0o700);
  const raw = JSON.parse(await readFile(resolve("plugins/templates/dingtalk/plugin.json"), "utf8"));
  const plugin = {
    ...raw,
    enabled: true,
    bundled: false,
    path: join(rt.dataDir, "plugin.json"),
    settings: { ...raw.settings, defaultGroupId: "team-a" },
  };
  Object.assign(rt, { bundledPluginsDir: resolve("plugins") });
  Object.assign(rt.configStore, { listPlugins: async () => [plugin], listMcpServers: async () => [] });
  const row = { conversationId: "team-a", senderNick: "用户甲", createTime: iso(Date.now() - dayMs) };
  const config = {
    first: { messages: [{ ...row, messageId: "1", text: "上半页材料" }], nextPageToken: "opaque-test-only" },
    second: {
      messages: [
        { ...row, messageId: "2", text: "下半页材料" },
        { ...row, messageId: "3", text: "请核对", mentionedMe: true, senderId: "u2" },
        { ...row, messageId: "4", text: "收到", sentBySelf: true, senderId: "owner" },
      ],
      hasMore: false,
    },
  };
  await writeFile(join(bin, "case.json"), JSON.stringify(config));
  const channel = (await listConnectorReads(rt)).options[0].instance;
  const grant = (await inspectConnectorReads(rt, channel, new AbortController().signal)).find(
    (x) => x.grant?.tool === "group_messages" && x.grant.account === "org:alice"
  )?.grant;
  assert.ok(grant);
  const access = await findAccess(rt, { ...selection, projectIds: [], connectors: [grant] }, 0, true);
  const result = await collect(store, rt, access);
  assert.deepEqual(result.gaps, []);
  assert.equal(result.added, 4);
  assert.equal((await collect(store, rt, access)).added, 0);
  const rows = store.db.prepare("SELECT * FROM originals").all();
  assert.equal(rows.filter((r) => r.origin_class === "group_or_cc").length, 2);
  assert.equal(rows.find((r) => r.origin_class === "direct")?.fast_wake, 1);
  assert.equal(rows.find((r) => r.origin_class === "owner")?.raw_text, "收到");
  assert.ok(rows[0].thread_key && rows.every((r) => r.thread_key === rows[0].thread_key));
  assert.ok(
    !JSON.stringify(store.db.prepare("SELECT * FROM sources_cursor").all()).includes("opaque-test-only")
  );
  plugin.enabled = false;
  const fresh = await findAccess(rt, access.auth.selection, 0, false, access.auth);
  syncLiteSources(store, fresh);
  assert.equal(searchLoom(store.db, "半页材料", { domain: "work" }).length, 0);
});

test("Lite MCP reads the approved stdio tool only and rejects a changed connection", async (t) => {
  const { rt, selection } = await runtime(t),
    store = memory(t);
  const server = {
    id: "roster",
    name: "名册",
    enabled: true,
    source: "user",
    transport: "stdio",
    command: process.execPath,
    args: [resolve("scripts/fixtures/ConnectorReadServer.mjs")],
    env: { VELOOM_FIXTURE_AT: iso(Date.now() - dayMs) },
  };
  Object.assign(rt, { bundledPluginsDir: resolve("plugins"), extensionConnections: new AbortController() });
  Object.assign(rt.configStore, {
    listPlugins: async () => [],
    listMcpServers: async () => [server],
    listMcpServersForRead: async () => [server],
  });
  const channel = (await listConnectorReads(rt)).options[0].instance;
  const grant = (await inspectConnectorReads(rt, channel, new AbortController().signal))[0].grant;
  assert.ok(grant);
  const input = { ...selection, projectIds: [], connectors: [grant] };
  const access = await findAccess(rt, input, 0, true);
  const result = await collect(store, rt, access);
  assert.deepEqual(result.gaps, []);
  assert.equal(result.added, 1);
  assert.equal((await collect(store, rt, access)).added, 0);
  assert.equal(store.db.prepare("SELECT actor_name FROM originals").get()?.actor_name, "周南");
  assert.equal(searchLoom(store.db, "名单复核", { domain: "work" }).length, 1);
  server.env.VELOOM_FIXTURE_AT = iso(Date.now() - 2 * dayMs);
  const changed = await findAccess(rt, input, 0, false, access.auth);
  assert.equal(changed.auth.bindings.length, 0);
  syncLiteSources(store, changed);
  assert.equal(searchLoom(store.db, "名单复核", { domain: "work" }).length, 0);
});

test("Lite capture consent narrows to the typed note and re-enabling does not retire the same note", async (t) => {
  const { rt, selection } = await runtime(t),
    store = memory(t);
  await mkdir(rt.dataDir, { recursive: true });
  const externalDir = isolatedRoot(t);
  const file = join(externalDir, "note.txt");
  await writeFile(file, "附件名单九十八人");
  await saveQuickInboxCapture({
    dataDir: rt.dataDir,
    projectId: GLOBAL_LOOM_ID,
    input: { text: "速记计划", files: [{ path: file }] },
    now: new Date(Date.now() - dayMs),
  });
  const input = { ...selection, projectIds: [], captures: true };
  const full = await findAccess(rt, { ...input, captureAttachments: "local" }, 0, true);
  const off = await findAccess(rt, input, 0, true);
  assert.equal((await collect(store, rt, full)).added, 2);
  const note = store.db.prepare("SELECT original_id,active FROM originals WHERE raw_text='速记计划'");
  const before = note.get();
  assert.equal(before?.active, 1);
  assert.equal((await collect(store, rt, off)).added, 0);
  assert.equal(
    store.db.prepare("SELECT count(*) n FROM originals WHERE instr(raw_text,'附件名单')").get()?.n,
    0
  );
  assert.deepEqual(note.all(), [before]);
  const again = await collect(store, rt, full);
  assert.deepEqual(again.gaps, []);
  assert.equal(again.added, 1);
  assert.deepEqual(note.all(), [before]);
  const { withoutSource } = await import("../apps/desktop/src/CoreScope.js");
  const { next } = withoutSource(full.options, full.auth.bindings[0].source, full.auth.bindings);
  assert.equal(next.captureAttachments, undefined);
  assert.equal((await findAccess(rt, next, 0, false, full.auth)).auth.bindings.length, 0);
});

test("同一 UID 从完整列表消失再出现，仅重新核实一次，旧引用保持失效", async (t) => {
  const { runLoom } = await import("@veloom/context-loom/lite/LoomUnderstand");
  const { actionInputs } = await import("@veloom/context-loom/lite/ActionMaterial");
  const { originalEvent } = await import("@veloom/context-loom/lite/LoomOriginalVersions");
  const server = await mailboxServer();
  t.after(() => server.close());
  const { rt, selection } = await runtime(t, server.account.imapPort);
  Object.assign(rt.configStore, {
    listMailAccounts: async () => [server.account],
    listMailAccountsWithSecrets: async () => [server.account],
  });
  const row = { id: "quote", title: "报价", body: "已批复报价42元", when: iso(Date.now() - dayMs) };
  const access = await findAccess(rt, { ...selection, projectIds: [] }, 0, true);
  const store = memory(t);
  const read = async (added: number, changes: unknown[]) => {
    const result = await collect(store, rt, access);
    assert.deepEqual(result.gaps, []);
    assert.equal(result.added, added);
    const observed: unknown[] = [];
    const response = await runLoom(store, {
      now: Date.now(),
      owner: "",
      role: "",
      infer: async (req) => {
        const { newCount, materials } = JSON.parse(req.input).context;
        observed.push(
          ...materials
            .slice(0, newCount)
            .map((o: { active: boolean; change?: string }) => [o.active, o.change])
        );
        return "{}";
      },
    });
    assert.deepEqual(response.issues, []);
    assert.deepEqual(observed, changes);
  };
  const active = () => store.db.prepare("SELECT * FROM originals WHERE active=1").get()!;
  const verified = (originalId: string) =>
    actionInputs(store.db, access.auth, "work", [{ originalId }], true, Date.now()).refs.get(originalId);
  server.inbox.push(row);
  await read(1, [[true, undefined]]);
  const first = active(),
    before = String(first.original_id);
  const check = verified(before);
  const event = originalEvent(store.db, before);
  server.inbox.length = 0;
  await read(0, [[false, "unavailable"]]);
  assert.equal(active(), undefined);
  server.inbox.push(row);
  await read(1, [[true, undefined]]);
  const restored = active(),
    after = String(restored.original_id);
  assert.notEqual(after, before);
  assert.equal(restored.occurred_at, first.occurred_at);
  assert.equal(restored.version_stamp, first.version_stamp);
  assert.deepEqual(originalEvent(store.db, after), event);
  assert.throws(() => verified(before), /已变化/);
  assert.deepEqual(verified(after), check);
  const session = new ReadSession(rt, access);
  try {
    const [old, current] = await lookupLiteOriginals(store, session, [before, after]);
    assert.ok(old.gap);
    assert.equal(current.text, restored.raw_text);
  } finally {
    session.close();
  }
  const k = server.commands.length;
  await read(0, []);
  assert.ok(!server.commands.slice(k).some((command) => command.startsWith("UID FETCH")));
  assert.equal(active().original_id, after);
  server.inbox.push(row);
  await read(1, [[true, undefined]]);
  assert.equal(store.db.prepare("SELECT count(*) n FROM originals WHERE active=1").get()?.n, 2);
  store.db
    .prepare(
      "UPDATE originals SET metadata_json=json_remove(metadata_json,'$.occurrenceNonce') WHERE original_id=?"
    )
    .run(after);
  assert.throws(() => verified(after), /已变化/);
});

test("重新出现的旧文件仍按来源版本回读，旧编号不可执行", async (t) => {
  const { readLiteFile } = await import("../apps/desktop/src/LiteFile.js");
  const { rt, selection } = await runtime(t);
  const access = await findAccess(rt, selection, 0, true),
    b = access.auth.bindings[0];
  const store = memory(t);
  syncLiteSources(store, access);
  const dir = access.options.projects[0].path;
  const path = join(dir, "restored.txt"),
    body = "历史版本";
  await writeFile(path, body);
  const previous = new Date(Date.now() - 180 * dayMs);
  await utimes(path, previous, previous);
  const info = await stat(path),
    stamp = workspaceFileStamp(info);
  const item = original(body, "restored.txt", { stamp, when: iso(info.mtimeMs), version: hash(body, stamp) });
  const before = store.ingest(toLiteOriginal(b, item));
  store.retire(before);
  const { id: after } = store.ingestVersion(toLiteOriginal(b, item), "current");
  assert.notEqual(before, after);
  const session = new ReadSession(rt, access);
  try {
    const [old, restored] = await lookupLiteOriginals(store, session, [before, after]);
    assert.ok(old.gap);
    assert.deepEqual(restored, { originalId: after, text: body });
  } finally {
    session.close();
  }
  await assert.rejects(readLiteFile(access, store.db, before), /当前文件版本/);
  assert.equal((await readLiteFile(access, store.db, after)).text, body);
});

test("复现原件跨重启保持顺序，原有卡片和事实不会复活", async (t) => {
  const path = join(isolatedRoot(t), "loom.sqlite");
  const b = { ...workspace, category: "cli" as const, source: "cli:ledger" };
  const access = { enabled: true, auth: { bindings: [b], selection: {} } } as Access;
  const start = Date.now() - dayMs;
  const input = (version: string, n: number) =>
    toLiteOriginal(b, original(version, "payee", { version, when: iso(start + n) }), start + n);
  const first = new LoomLiteDb(path);
  t.after(() => first.close());
  syncLiteSources(first, access);
  const a = first.ingest(input("A", 1));
  const citations_json = JSON.stringify([{ originalId: a }]);
  first.fact(
    {
      fact_kind: "event",
      basis_kind: "evidence",
      topic_key: "报价",
      narrative: "历史报价",
      valid_from: start,
      citations_json,
    },
    start + 1
  );
  first.card(
    { domain: "work", dedupe_key: "card", title: "报价", prepared_summary: "原报价", citations_json },
    start + 1
  );
  first.ingest(input("B", 2));
  const next = first.ingest(input("A", 3));
  assert.notEqual(next, a);
  first.close();
  const store = new LoomLiteDb(path);
  t.after(() => store.close());
  assert.equal(store.ingest(input("A", 3)), next);
  assert.equal(store.ingest(input("A", 1)), a);
  assert.equal(store.db.prepare("SELECT card_state FROM work_cards").get()?.card_state, "superseded");
  assert.equal(
    store.db.prepare("SELECT recorded_until FROM narrative_facts").get()?.recorded_until,
    start + 2
  );
  assert.equal(store.db.prepare("SELECT original_id FROM originals WHERE active=1").get()?.original_id, next);
  store.retire(next, start + 4);
  const repeated = store.ingestVersion({ ...input("A", 3), observed_at: start + 5 }, "signal");
  assert.ok(repeated.gap && !repeated.added);
  assert.equal(store.db.prepare("SELECT count(*) n FROM originals WHERE active=1").get()?.n, 0);
  const last = store.ingest(input("A", 6));
  assert.notEqual(last, next);
  const corrupt = store.ingestVersion({ ...input("A", 7), raw_text: "矛盾正文" }, "current");
  assert.ok(corrupt.gap && !corrupt.added);
  assert.equal(store.db.prepare("SELECT original_id FROM originals WHERE active=1").get()?.original_id, last);
});

test("syncLiteSources preserves owner_override sources for manual style rules and alias unbinds", (t) => {
  const store = memory(t);
  const access = { enabled: true, auth: { bindings: [], selection: {} } } as unknown as Access;
  const now = Date.now();

  const styleFactId = createManualStylePreference(store, {
    domain: "work",
    text: "对外报价隐藏内部采购底价，向陈总汇报先说结论",
    now,
  });
  const unbindFactId = unbindEntityAlias(store, "work", "陈明远", "陈总", now);

  // Subsequent syncLiteSources must never mark synthetic owner_override sources as removed.
  syncLiteSources(store, access);

  const states = store.db
    .prepare(
      "SELECT source_id, collection_state FROM sources_cursor WHERE source_id LIKE 'owner:%' AND category='agent_decision'"
    )
    .all() as Array<{ source_id: string; collection_state: string }>;
  assert.equal(states.length, 2);
  assert.ok(states.every((s) => s.collection_state === "active"));

  const drawer = buildMemoryDrawerView(store, "work", now);
  assert.ok(
    drawer.rulesAndPreferences.some((r) => r.id === styleFactId),
    "manually added style rule must remain visible in memory drawer after syncLiteSources"
  );
  assert.ok(
    drawer.unboundAliases.some((u) => u.factId === unbindFactId),
    "owner alias unbind must remain visible after syncLiteSources"
  );
});
