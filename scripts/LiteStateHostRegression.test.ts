import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  emptySelection,
  FORMAT,
  hash,
  iso,
  type Authorization,
} from "../packages/context-loom/src/core/Contracts.js";
import { CORE_DIRECTORY, CoreDatabase, databasePath } from "../packages/context-loom/src/core/Database.js";
import { parseSnapshot } from "../packages/context-loom/src/core/SnapshotSchema.js";
import { LiteStateHost } from "../apps/desktop/src/LiteStateHost.js";
import type { CoreProgress } from "../packages/shared/src/LoomCoreTypes.js";
import { capture, isolatedRoot, mailbox, owner, sent, workspace } from "./fixtures/CoreSamples.js";

const listTables = (db: CoreDatabase) =>
  db.sql
    .prepare("SELECT name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name")
    .all()
    .map((row) => String(row.name));

test("CoreDatabase enforces single-table meta schema, seeds beside loom-lite, fails closed on unsafe/corrupt files, and rebuilds outdated schemas", (t) => {
  // 1. Fresh DB contains strictly the single `meta` table and required bootstrap keys
  const freshRoot = isolatedRoot(t);
  const db = new CoreDatabase(freshRoot);
  t.after(() => {
    if (db.sql.isOpen) db.close();
  });
  assert.deepEqual(listTables(db), ["meta"]);
  assert.equal(db.meta("format"), FORMAT);
  assert.equal(typeof db.meta("instance"), "string");
  assert.equal(db.auth.revision, 0);
  assert.deepEqual(db.auth.bindings, []);

  // Transaction commit, rollback, and async rejection
  db.tx(() => db.set("customKey", { count: 1 }));
  assert.deepEqual(db.meta("customKey"), { count: 1 });
  assert.throws(() => {
    db.tx(() => {
      db.set("customKey", { count: 2 });
      throw new Error("abort-tx");
    });
  }, /abort-tx/);
  assert.deepEqual(db.meta("customKey"), { count: 1 });
  assert.throws(() => db.tx((() => Promise.resolve(1)) as unknown as () => number), /异步/);

  // 2. Seeds cleanly into an existing loom-core folder containing co-located Lite runtime files
  const seedRoot = isolatedRoot(t);
  mkdirSync(join(seedRoot, CORE_DIRECTORY, "backups"), { recursive: true });
  const seedLite = join(seedRoot, CORE_DIRECTORY, "loom-lite.sqlite");
  const seedActions = join(seedRoot, CORE_DIRECTORY, "actions.sqlite");
  const seedBackup = join(seedRoot, CORE_DIRECTORY, "backups", "auto.zip");
  writeFileSync(seedLite, "placeholder-lite");
  writeFileSync(seedActions, "placeholder-actions");
  writeFileSync(seedBackup, "placeholder-backup");
  writeFileSync(join(seedRoot, CORE_DIRECTORY, ".DS_Store"), "");
  new CoreDatabase(seedRoot).close();
  assert.equal(existsSync(databasePath(seedRoot)), true);
  assert.equal(readFileSync(seedLite, "utf8"), "placeholder-lite");
  assert.equal(readFileSync(seedActions, "utf8"), "placeholder-actions");
  assert.equal(readFileSync(seedBackup, "utf8"), "placeholder-backup");

  // 3. Symlink, hardlink, corrupted bytes, wrong application_id, and rogue extra table all fail closed
  const symlinkRoot = isolatedRoot(t);
  const realTarget = join(symlinkRoot, "outside.sqlite");
  writeFileSync(realTarget, "not-a-db");
  mkdirSync(join(symlinkRoot, CORE_DIRECTORY), { recursive: true });
  let symlinkCreated = false;
  try {
    symlinkSync(realTarget, databasePath(symlinkRoot));
    symlinkCreated = true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (process.platform !== "win32" || (code !== "EPERM" && code !== "EACCES")) throw err;
  }
  if (symlinkCreated) {
    assert.throws(() => new CoreDatabase(symlinkRoot), /异常/);
  }

  const linkRoot = isolatedRoot(t);
  new CoreDatabase(linkRoot).close();
  linkSync(databasePath(linkRoot), join(linkRoot, "second-link.sqlite"));
  assert.throws(() => new CoreDatabase(linkRoot), /异常/);

  const corruptRoot = isolatedRoot(t);
  mkdirSync(join(corruptRoot, CORE_DIRECTORY), { recursive: true });
  writeFileSync(databasePath(corruptRoot), "corrupted-non-sqlite-payload");
  assert.throws(() => new CoreDatabase(corruptRoot));

  const badAppRoot = isolatedRoot(t);
  new CoreDatabase(badAppRoot).close();
  const rawBadApp = new DatabaseSync(databasePath(badAppRoot));
  rawBadApp.exec("PRAGMA application_id=12345");
  rawBadApp.close();
  assert.throws(() => new CoreDatabase(badAppRoot), /标识不受支持/);

  const extraTableRoot = isolatedRoot(t);
  new CoreDatabase(extraTableRoot).close();
  const rawExtra = new DatabaseSync(databasePath(extraTableRoot));
  rawExtra.exec("CREATE TABLE rogue (id TEXT PRIMARY KEY) STRICT");
  rawExtra.close();
  assert.throws(() => new CoreDatabase(extraTableRoot), /表结构异常/);

  // 4. Outdated schema digest alongside co-located Lite files migrates safely: preserves active meta & legacy delivery guards while dropping obsolete tables
  const outdatedRoot = isolatedRoot(t);
  const outdatedInit = new CoreDatabase(outdatedRoot);
  const preservedAuth: Authorization = {
    revision: 9,
    engine: "engine-preserved",
    bindings: [workspace],
    selection: { ...emptySelection, ...owner, projectIds: ["one"] },
  };
  const existingExport = hash("export-preserved");
  const existingGuard = hash("guard-preserved");
  outdatedInit.set("auth", preservedAuth);
  outdatedInit.set("clear:v1:sample", 1_765_000_000_000);
  outdatedInit.set(`export:v1:${existingExport}`, 1);
  outdatedInit.set(`deliveryGuard:v1:${existingGuard}`, 1);
  outdatedInit.set("pulse:v1", { paused: false, waiting: 1 });
  outdatedInit.set("obsolete_junk_key", { drop: true });
  outdatedInit.close();
  const siblingLite = join(outdatedRoot, CORE_DIRECTORY, "loom-lite.sqlite");
  const siblingActions = join(outdatedRoot, CORE_DIRECTORY, "actions.sqlite");
  mkdirSync(join(outdatedRoot, CORE_DIRECTORY, "backups"), { recursive: true });
  const siblingBackup = join(outdatedRoot, CORE_DIRECTORY, "backups", "pre.zip");
  writeFileSync(siblingLite, "keep-lite-data");
  writeFileSync(siblingActions, "keep-actions-data");
  writeFileSync(siblingBackup, "keep-backup-data");
  const legacyActionDigest = hash("legacy-delivery-action");
  const rawOutdated = new DatabaseSync(databasePath(outdatedRoot));
  rawOutdated.exec("CREATE TABLE obsolete_records (id TEXT PRIMARY KEY) STRICT");
  rawOutdated.exec("CREATE TABLE deliveries (id TEXT PRIMARY KEY, data TEXT NOT NULL) STRICT");
  rawOutdated.prepare("INSERT INTO deliveries VALUES(?, ?)").run(
    "legacy-d1",
    JSON.stringify({
      submitted: true,
      status: "accepted",
      action: legacyActionDigest,
      output: "sent-body",
      destination: "mailto:partner@example.com",
    })
  );
  rawOutdated.prepare("UPDATE meta SET value=? WHERE id='schema'").run(JSON.stringify("stale-schema-hash"));
  rawOutdated.close();

  const rebuilt = new CoreDatabase(outdatedRoot);
  t.after(() => rebuilt.close());
  assert.deepEqual(listTables(rebuilt), ["meta"]);
  assert.deepEqual(rebuilt.auth, preservedAuth);
  assert.equal(rebuilt.meta("clear:v1:sample"), 1_765_000_000_000);
  assert.equal(rebuilt.meta(`export:v1:${existingExport}`), 1);
  assert.equal(rebuilt.meta(`deliveryGuard:v1:${existingGuard}`), 1);
  assert.deepEqual(rebuilt.meta("pulse:v1"), { paused: false, waiting: 1 });
  assert.throws(() => rebuilt.meta("obsolete_junk_key"), /元数据缺失/);
  assert.equal(rebuilt.meta(`deliveryGuard:v1:${hash("delivery-action-v1", legacyActionDigest)}`), 1);
  assert.equal(
    rebuilt.meta(
      `deliveryGuard:v1:${hash("delivery-copy-v1", hash("sent-body", "mailto:partner@example.com"))}`
    ),
    1
  );
  assert.equal(readFileSync(siblingLite, "utf8"), "keep-lite-data");
  assert.equal(readFileSync(siblingActions, "utf8"), "keep-actions-data");
  assert.equal(readFileSync(siblingBackup, "utf8"), "keep-backup-data");
});

test("LiteStateHost handles auth, authorize, exportOrigins, guardKeys, backup, and restore contracts", async (t) => {
  const host = new LiteStateHost(isolatedRoot(t));
  t.after(() => host.close());

  assert.equal((await host.call("auth")).revision, 0);
  const authInput: Authorization = {
    revision: 0,
    engine: "engine-primary",
    bindings: [sent, workspace, mailbox],
    selection: { ...emptySelection, ...owner, projectIds: ["one"], mailIds: ["one"] },
  };
  const updated = await host.call("authorize", authInput, 0);
  assert.equal(updated.revision, 1);
  assert.deepEqual(
    updated.bindings.map((b) => b.source),
    [mailbox.source, sent.source, workspace.source]
  );

  // Idempotent authorize keeps revision; stale revision & duplicate bindings fail closed
  assert.equal((await host.call("authorize", { ...updated }, 1)).revision, 1);
  await assert.rejects(host.call("authorize", authInput, 0), /授权范围已经变化/);
  await assert.rejects(
    host.call("authorize", { ...updated, bindings: [workspace, workspace] }, 1),
    /来源重复/
  );

  // exportOrigins accepts 64-hex digests and rejects malformed digests
  const exportDigest = hash("exported-file-inode", 42);
  await host.call("recordExportOrigin", exportDigest);
  assert.deepEqual(await host.call("exportOrigins"), [exportDigest]);
  await assert.rejects(host.call("recordExportOrigin", "not-a-hex-digest"), /无效/);

  // Delivery guards survive restore + backup round-trip; tampered digest fails closed
  const guardKey = hash("delivery-guard-sample", "action-a");
  const backupData = {
    format: FORMAT as typeof FORMAT,
    takenAt: iso(Date.now()),
    deliveryGuards: [guardKey],
    profile: { name: "林语", role: "顾问", rules: "不外发草稿" },
  };
  const incomingBackup = parseSnapshot({ data: backupData, digest: hash(backupData) });

  const guardOnlyMsg = await host.call("restore", incomingBackup, false);
  assert.match(guardOnlyMsg, /安全防重记录/);
  assert.deepEqual(await host.call("guardKeys"), [guardKey]);
  assert.equal((await host.call("auth")).revision, 1);
  assert.equal((await host.call("auth")).bindings.length, 3);

  const produced = await host.call("backup");
  assert.equal(produced.data.format, FORMAT);
  assert.deepEqual(produced.data.deliveryGuards, [guardKey]);
  assert.equal(produced.data.profile.name, owner.name);
  assert.equal(produced.digest, hash(produced.data));

  await assert.rejects(host.call("restore", { ...incomingBackup, digest: "f".repeat(64) }), /校验失败/);

  const fullRestoreMsg = await host.call("restore", incomingBackup, true);
  assert.match(fullRestoreMsg, /已恢复备份中的记忆/);
  const afterRestore = await host.call("auth");
  assert.equal(afterRestore.revision, 2);
  assert.equal(afterRestore.selection.name, "林语");
  assert.deepEqual(afterRestore.bindings, []);
});

test("LiteStateHost coordinates pulse, priorities, settled, cancel, and interruptRun lifecycle", async (t) => {
  const host = new LiteStateHost(isolatedRoot(t));
  t.after(() => host.close());

  const automation = {
    cadence: "manual" as const,
    events: true,
    independent: true,
    notifications: false,
  };
  const authed = await host.call(
    "authorize",
    {
      revision: 0,
      engine: "model-auto",
      automaticEngine: "model-auto",
      bindings: [capture, workspace],
      selection: { ...emptySelection, ...owner, captures: true, projectIds: ["one"], automation },
    },
    0
  );

  const noted = await host.call("pulse", {
    revision: authed.revision,
    op: "note",
    source: capture.source,
    object: "note-alpha",
    version: "rev-alpha",
    reason: "capture",
  });
  assert.equal(noted.status.waiting, 1);

  const paused = await host.call("pulse", { revision: authed.revision, op: "pause" });
  assert.equal(paused.status.running, false);
  assert.equal(paused.status.userPaused, true);
  assert.equal((await host.call("pulse", { revision: authed.revision, op: "resume" })).status.running, true);

  const prio = await host.call("priorities", {
    runId: "run-alpha",
    revision: authed.revision,
    trigger: "capture",
    targets: [capture.source],
    clock: false,
  });
  assert.ok(prio.cursor > 0);
  assert.equal(prio.charge, true);
  assert.equal(prio.priority?.[capture.source]?.length, 1);

  const baseProgress: CoreProgress = {
    runId: "run-other",
    stage: "S4",
    status: "completed",
    trigger: "capture",
    scopeRevision: authed.revision,
    startedAt: iso(Date.now() + 1000),
    finishedAt: iso(Date.now() + 2000),
    issues: [],
    calls: [],
    sources: [{ source: capture.source, enqueuedAt: iso(Date.now()), pages: 1, status: "complete" }],
  };
  // Mismatched runId is ignored; matching runId settles pending batch cleanly
  await host.call("settled", baseProgress, prio.cursor);
  assert.equal((await host.call("pulse", { revision: authed.revision, op: "view" })).status.waiting, 1);
  await host.call("settled", { ...baseProgress, runId: "run-alpha" }, prio.cursor);
  assert.equal((await host.call("pulse", { revision: authed.revision, op: "view" })).status.waiting, 0);

  // interruptRun keeps pending signal; cancel discards active pending batch
  await host.call("pulse", {
    revision: authed.revision,
    op: "note",
    source: capture.source,
    object: "note-beta",
    version: "rev-beta",
    reason: "capture",
  });
  const batchArgs = {
    revision: authed.revision,
    trigger: "capture" as const,
    targets: [capture.source],
    clock: false,
  };
  await host.call("priorities", { ...batchArgs, runId: "run-beta" });
  await host.call("interruptRun");
  assert.equal((await host.call("pulse", { revision: authed.revision, op: "view" })).status.waiting, 1);

  await host.call("priorities", { ...batchArgs, runId: "run-beta-retry" });
  await host.call("cancel");
  assert.equal((await host.call("pulse", { revision: authed.revision, op: "view" })).status.waiting, 0);

  const stopped = await host.call("pulse", { revision: authed.revision, op: "stop" });
  assert.equal(stopped.status.running, false);
  assert.equal((await host.call("auth")).revision, authed.revision + 1);
  assert.equal((await host.call("auth")).selection.automation, undefined);
});

test("LiteStateHost enforces impact, forget, clearWatermarks, resetClear, and rejects calls after close", async (t) => {
  const host = new LiteStateHost(isolatedRoot(t));
  t.after(() => host.close());

  const authed = await host.call(
    "authorize",
    {
      revision: 0,
      engine: "engine-a",
      bindings: [workspace, mailbox, sent],
      selection: { ...emptySelection, ...owner, projectIds: ["one"], mailIds: ["one"] },
    },
    0
  );

  // Paired mailbox + sent share one clear identity: partial impact must fail closed
  await assert.rejects(host.call("impact", [mailbox.source], authed.revision), /同时核对/);

  const impact = await host.call("impact", [mailbox.source, sent.source], authed.revision);
  assert.equal(impact.revision, authed.revision);
  assert.deepEqual(impact.sources, [mailbox.source, sent.source]);
  assert.match(impact.seal, /^[a-f0-9]{64}$/);

  const nextWithoutMail: Authorization = {
    ...authed,
    bindings: [workspace],
    selection: { ...authed.selection, mailIds: [] },
  };
  await assert.rejects(host.call("forget", nextWithoutMail, { ...impact, seal: "0".repeat(64) }), /变化/);
  await host.call("forget", nextWithoutMail, impact);

  const afterForget = await host.call("auth");
  assert.equal(afterForget.revision, authed.revision + 1);
  assert.deepEqual(
    afterForget.bindings.map((b) => b.source),
    [workspace.source]
  );

  const markEntries = Object.entries(await host.call("clearWatermarks"));
  assert.equal(markEntries.length, 1);
  assert.ok(markEntries[0]![0].startsWith("clear:"));
  assert.ok(Number.isFinite(markEntries[0]![1]) && markEntries[0]![1] > 0);

  // Re-authorize mail bindings, then resetClear removes the stored watermark
  const reauthed = await host.call(
    "authorize",
    {
      ...afterForget,
      bindings: [workspace, mailbox, sent],
      selection: { ...afterForget.selection, mailIds: ["one"] },
    },
    afterForget.revision
  );
  await assert.rejects(host.call("resetClear", mailbox.source, reauthed.revision - 1), /授权已改变/);
  await host.call("resetClear", mailbox.source, reauthed.revision);
  assert.deepEqual(await host.call("clearWatermarks"), {});

  await host.close();
  await assert.rejects(host.call("auth"), /已关闭/);
});
