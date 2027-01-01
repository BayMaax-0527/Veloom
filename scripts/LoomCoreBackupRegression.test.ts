import assert from "node:assert/strict";
import { lstat, mkdir, readFile, readdir, rename, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import JSZip from "jszip";
import {
  exportSanitizedBackupBuffer,
  restoreSanitizedBackupBuffer,
} from "../apps/desktop/src/BackupArchive.js";
import { BackupFileTransaction } from "../apps/desktop/src/BackupFiles.js";
import {
  backupSummary,
  pausedRestore,
  runtimeArchive,
  saveAutoArchive,
  saveUserArchive,
} from "../apps/desktop/src/BackupRuntime.js";
import { LiteStateHost } from "../apps/desktop/src/LiteStateHost.js";
import { saveQuickInboxCapture } from "../apps/desktop/src/QuickInbox.js";
import { GLOBAL_LOOM_ID } from "../packages/shared/src/LoomTypes.js";
import { FORMAT, hash, iso } from "../packages/context-loom/src/core/Contracts.js";
import { restoreDeliveryGuards } from "../packages/context-loom/src/core/DeliveryGuards.js";
import {
  parseSnapshot,
  type CoreBackup,
  type SnapshotPort,
} from "../packages/context-loom/src/core/SnapshotSchema.js";
import { isolatedRoot, owner } from "./fixtures/CoreSamples.js";

const entry = "state/matters.json";
const archivePort = (host: LiteStateHost): SnapshotPort => ({
  snapshot: () => host.call("backup"),
  restore: (x) => host.call("restore", x),
});
function openHost(t: test.TestContext) {
  const root = isolatedRoot(t);
  const host = new LiteStateHost(root);
  t.after(() => host.close());
  return { root, host };
}
const outage = async (): Promise<never> => {
  throw new Error("worker unavailable · private-placeholder");
};
const offline: SnapshotPort = { snapshot: outage, restore: outage };
async function preferences(root: string, theme = "dark") {
  await mkdir(join(root, "config"), { recursive: true });
  await writeFile(join(root, "config", "preferences.json"), JSON.stringify({ theme }));
}
const readPrefs = async (root: string) =>
  JSON.parse(await readFile(join(root, "config", "preferences.json"), "utf8"));

test("T7 a failed or unverifiable worker snapshot is omitted explicitly and unrelated preferences remain portable", async (t) => {
  const { root, host } = openHost(t);
  await preferences(root);
  const damaged = await host.call("backup");
  damaged.digest = "invalid";
  for (const core of [offline, { ...offline, snapshot: async () => damaged }]) {
    const saved = await exportSanitizedBackupBuffer({ dataDir: root, core });
    assert.match(saved.notice!, /未.*脉络/);
    assert.equal(saved.omittedCount, 1);
    assert.equal(saved.fileCount, 1);
    const zip = await JSZip.loadAsync(saved.buffer, { checkCRC32: true });
    assert.ok(!zip.file(entry));
    const manifest = await zip.file("manifest.json")!.async("string");
    assert.doesNotMatch(manifest, /private-placeholder/);
    assert.deepEqual(JSON.parse(manifest).omitted, [entry]);
    const target = isolatedRoot(t);
    const output = await restoreSanitizedBackupBuffer({
      dataDir: target,
      core: offline,
      zipBuffer: saved.buffer,
    });
    assert.ok(output.ok);
    assert.match(output.notice!, /未.*脉络/);
    assert.equal(output.restoredFiles, 1);
    assert.equal((await readPrefs(target)).theme, "dark");
  }
});

test("T7 unavailable writer during restore cannot claim success for Loom or block unrelated restore", async (t) => {
  const { root, host } = openHost(t);
  await preferences(root);
  const saved = await exportSanitizedBackupBuffer({ dataDir: root, core: archivePort(host) });
  assert.ok(!saved.notice);
  assert.equal(saved.fileCount, 2);
  for (const core of [offline, undefined]) {
    const target = isolatedRoot(t);
    const result = await restoreSanitizedBackupBuffer({ dataDir: target, zipBuffer: saved.buffer, core });
    assert.ok(result.ok);
    assert.match(result.notice!, /脉络/);
    assert.equal(result.restoredFiles, 1);
    assert.equal((await readPrefs(target)).theme, "dark");
    assert.deepEqual(await readdir(target), ["config"]);
  }
});

test("T7 snapshot schema validation enforces bounds and digest while backup/restore preserves delivery guards and profile", async (t) => {
  const { host } = openHost(t);
  const guardKey = hash("delivery-action-sample");
  const auth = await host.call("auth");
  await host.call(
    "authorize",
    { ...auth, selection: { ...owner, name: "林青", role: "项目负责人", rules: "保持简洁" } },
    auth.revision
  );
  host.db.tx(() => restoreDeliveryGuards(host.db, [guardKey]));

  const backup = await host.call("backup");
  const parsed = parseSnapshot(backup);
  assert.equal(parsed.data.format, FORMAT);
  assert.deepEqual(parsed.data.deliveryGuards, [guardKey]);
  assert.equal(parsed.data.profile.name, "林青");

  const mutated = (fn: (b: CoreBackup) => void) => {
    const next = structuredClone(parsed);
    fn(next);
    next.digest = hash(next.data);
    return next;
  };
  for (const invalid of [
    { ...structuredClone(parsed), digest: "0".repeat(64) },
    mutated((b) => {
      b.data.profile.name = "A".repeat(81);
    }),
    mutated((b) => {
      b.data.profile.role = "R".repeat(181);
    }),
    mutated((b) => {
      b.data.deliveryGuards = ["not-a-sha256-digest"];
    }),
    mutated((b) => {
      (b.data as Record<string, unknown>).unexpected = true;
    }),
    mutated((b) => {
      (b.data as Record<string, unknown>).format = "wrong.format";
    }),
  ]) {
    assert.throws(() => parseSnapshot(invalid));
  }

  // Restore without lite payload keeps current auth intact while restoring deliveryGuards
  const { host: targetGuardOnly } = openHost(t);
  const guardNotice = await targetGuardOnly.call("restore", parsed);
  assert.match(guardNotice, /防重/);
  assert.deepEqual(await targetGuardOnly.call("guardKeys"), [guardKey]);
  assert.equal((await targetGuardOnly.call("auth")).selection.name, "");

  // Restore with lite payload restores both deliveryGuards and profile selection
  const { host: targetWithLite } = openHost(t);
  const withLiteData = { ...parsed.data, takenAt: iso(Date.now()), lite: { version: 1 } };
  const withLite = parseSnapshot({ data: withLiteData, digest: hash(withLiteData) });
  const liteNotice = await targetWithLite.call("restore", withLite);
  assert.match(liteNotice, /记忆/);
  assert.deepEqual(await targetWithLite.call("guardKeys"), [guardKey]);
  assert.equal((await targetWithLite.call("auth")).selection.name, "林青");

  // Pre-retirement backup archives carrying retired v1 keys verify original digest, strip retired fields, and restore cleanly
  const legacyData = {
    format: FORMAT,
    takenAt: iso(Date.now()),
    entries: [{ id: "legacy-entry-1", text: "old v1 record" }],
    personal: { notes: ["legacy note"] },
    library: [{ id: "legacy-doc-1" }],
    archivedEntries: [{ id: "legacy-arch-1" }],
    withheld: [{ id: "legacy-withheld-1" }],
    deliveryGuards: [guardKey],
    profile: { name: "周林", role: "顾问", rules: "不外发草稿" },
    lite: { version: 1 },
  };
  const legacyEnvelope = { data: legacyData, digest: hash(legacyData) };
  const parsedLegacy = parseSnapshot(legacyEnvelope);
  assert.equal("entries" in parsedLegacy.data, false);
  assert.equal("personal" in parsedLegacy.data, false);
  assert.equal("library" in parsedLegacy.data, false);
  assert.equal("archivedEntries" in parsedLegacy.data, false);
  assert.equal("withheld" in parsedLegacy.data, false);
  assert.equal(parsedLegacy.digest, hash(parsedLegacy.data));
  assert.deepEqual(parsedLegacy.data.deliveryGuards, [guardKey]);
  assert.equal(parsedLegacy.data.profile.name, "周林");

  // Tampering a retired field after digest seal still fails closed, and unknown non-retired keys fail closed
  assert.throws(() =>
    parseSnapshot({
      data: { ...legacyData, entries: [{ id: "tampered" }] },
      digest: legacyEnvelope.digest,
    })
  );
  const rogueData = { ...legacyData, rogueField: true };
  assert.throws(() => parseSnapshot({ data: rogueData, digest: hash(rogueData) }));

  // End-to-end zip restore with a pre-retirement state/matters.json archive succeeds cleanly
  const legacyZip = new JSZip();
  legacyZip.file("config/preferences.json", JSON.stringify({ theme: "light" }));
  legacyZip.file(entry, JSON.stringify(legacyEnvelope));
  legacyZip.file(
    "manifest.json",
    JSON.stringify({
      schema: "veloom-backup-v3",
      scope: "global",
      createdAt: iso(Date.now()),
      sanitized: true,
      files: ["config/preferences.json", entry],
      fileCount: 2,
      omitted: [],
    })
  );
  const legacyBuf = await legacyZip.generateAsync({ type: "nodebuffer" });
  const { root: legacyTarget, host: legacyHost } = openHost(t);
  const legacyRestore = await restoreSanitizedBackupBuffer({
    dataDir: legacyTarget,
    zipBuffer: legacyBuf,
    core: archivePort(legacyHost),
  });
  assert.equal(legacyRestore.ok, true, legacyRestore.error);
  assert.equal((await readPrefs(legacyTarget)).theme, "light");
  assert.deepEqual(await legacyHost.call("guardKeys"), [guardKey]);
  assert.equal((await legacyHost.call("auth")).selection.name, "周林");
});

test("T7 host authorization check never reenters the config lock, bind changes and failed cancellation isolate the core", async (t) => {
  const { root, host: stateHost } = openHost(t);
  await preferences(root);
  const events: string[] = [];
  let lock = false;
  let changeBinding = false;
  let coreUp = true;
  const projects: Array<{ id: string; path: string }> = [];
  const host = {
    dataDir: root,
    db: { listProjects: () => projects },
    configStore: {
      async withBackupLock<T>(fn: () => Promise<T>) {
        assert.equal(lock, false);
        lock = true;
        events.push("lock");
        if (changeBinding) projects.push({ id: "fresh", path: root });
        try {
          return await fn();
        } finally {
          lock = false;
          events.push("release");
        }
      },
    },
    loomCore: {
      ...archivePort(stateHost),
      async refresh() {
        assert.equal(lock, false);
        events.push("refresh");
        if (!coreUp) await outage();
      },
      async snapshot() {
        events.push("snapshot");
        assert.equal(lock, true);
        return stateHost.call("backup");
      },
      async cancel() {
        events.push("cancel");
        if (!coreUp) await outage();
      },
      async restore() {
        events.push("restore");
        return "";
      },
    },
  };
  const full = await runtimeArchive(host);
  assert.ok(!full.notice);
  assert.deepEqual(events.splice(0), ["refresh", "lock", "snapshot", "release"]);
  changeBinding = true;
  assert.match((await runtimeArchive(host)).notice!, /未包含脉络/);
  assert.deepEqual(events.splice(0), ["refresh", "lock", "release"]);
  changeBinding = false;
  coreUp = false;
  assert.match((await runtimeArchive(host)).notice!, /未包含脉络/);
  assert.deepEqual(events.splice(0), ["refresh", "lock", "release"]);
  const dest = isolatedRoot(t);
  const result = await restoreSanitizedBackupBuffer(
    { dataDir: dest, zipBuffer: full.buffer, core: host.loomCore },
    (apply) =>
      pausedRestore(
        host,
        async () => {
          events.push("close");
        },
        apply
      )
  );
  assert.ok(result.ok);
  assert.match(result.notice!, /未恢复脉络/);
  assert.equal((await readPrefs(dest)).theme, "dark");
  assert.deepEqual(events, ["cancel", "close", "lock", "release"]);
});

test("T7 partial manual and automatic archives preserve the latest complete archive and ignore unrelated files", async (t) => {
  const { root, host } = openHost(t);
  await preferences(root);
  const full = await exportSanitizedBackupBuffer({ dataDir: root, core: archivePort(host) });
  const partial = await exportSanitizedBackupBuffer({ dataDir: root, core: offline });
  const file = join(root, "portable.zip");
  await saveUserArchive(file, full);
  const second = await saveUserArchive(file, partial);
  assert.notEqual(file, second.savedPath);
  assert.match(second.notice!, /另存/);
  assert.ok((await readFile(file)).equals(full.buffer));
  assert.ok((await readFile(second.savedPath)).equals(partial.buffer));
  assert.equal((await lstat(second.savedPath)).nlink, 1);
  const first = await saveAutoArchive(root, full, 3);
  const unrelated = join(root, "auto-backups", "veloom-auto-user.zip");
  const borrowed = join(root, "auto-backups", "veloom-auto-2000-01-01T00-00-00-000Z-000000.zip");
  await writeFile(unrelated, "leave untouched");
  let symlinkCreated = false;
  try {
    await symlink(file, borrowed);
    symlinkCreated = true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (process.platform !== "win32" || (code !== "EPERM" && code !== "EACCES")) throw err;
  }
  for (let i = 0; i < 5; ++i) await saveAutoArchive(root, partial, 3);
  assert.ok((await readFile(first.savedPath)).equals(full.buffer));
  assert.deepEqual(await backupSummary(root), { count: 3, partial: true });
  assert.equal(await readFile(unrelated, "utf8"), "leave untouched");
  if (symlinkCreated) {
    assert.ok((await lstat(borrowed)).isSymbolicLink());
  }
  const next = await saveAutoArchive(root, full, 1);
  assert.equal(next.totalCopies, 1);
  assert.deepEqual(await backupSummary(root), { count: 1, partial: false });
  assert.ok((await readFile(file)).equals(full.buffer));
});

for (const mode of ["manual", "auto"] as const) {
  test(`T7 incomplete inbox originals protect the last complete ${mode} archive even with a healthy worker`, async (t) => {
    const { root, host } = openHost(t);
    const context = { dataDir: root, core: archivePort(host) };
    const capture = await saveQuickInboxCapture({
      dataDir: root,
      projectId: GLOBAL_LOOM_ID,
      now: new Date(2026, 11, 8, 9, 30),
      input: { images: [{ fileName: "sample.png", mimeType: "image/png", dataBase64: "AQI=" }] },
    });
    const full = await exportSanitizedBackupBuffer(context);
    assert.ok(!full.notice);
    const save = (source: typeof full) =>
      mode === "manual"
        ? saveUserArchive(join(root, "original.zip"), source)
        : saveAutoArchive(root, source, 1);
    const first = await save(full);
    const image = join(root, capture.receipt.imagePaths[0]);
    await rename(image, join(root, "moved.png"));
    if (mode === "auto") await writeFile(image, "modified");
    const partial = await exportSanitizedBackupBuffer(context);
    assert.equal(partial.omittedCount, 1);
    const next = await save(partial);
    const original = await readFile(first.savedPath).catch(() => undefined);
    assert.ok(original?.equals(full.buffer), "the most recent complete backup must survive");
    assert.notEqual(first.savedPath, next.savedPath);
    assert.match(next.notice!, /收集箱/);
    if (mode === "auto") assert.equal(next.savedPath.endsWith("-partial.zip"), true);
    const target = isolatedRoot(t);
    const restored = await restoreSanitizedBackupBuffer({ dataDir: target, zipBuffer: partial.buffer });
    assert.ok(restored.ok, restored.error);
    assert.match(restored.notice!, /收集箱/);
    const combined = await exportSanitizedBackupBuffer({ dataDir: root, core: offline });
    assert.match(combined.notice!, /收集箱/);
    assert.match(combined.notice!, /未包含脉络/);
  });
}

test("T7 intentional configuration exclusions do not mark an inbox backup incomplete", async (t) => {
  const { root, host } = openHost(t);
  const folder = join(root, "config", "skills", "sample");
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, ".env"), "synthetic");
  const saved = await exportSanitizedBackupBuffer({ dataDir: root, core: archivePort(host) });
  assert.equal(saved.omittedCount, 1);
  assert.equal(saved.notice, undefined);
  const zip = await JSZip.loadAsync(saved.buffer);
  assert.ok(!zip.file("config/skills/sample/.env"));
});

test("T7 rollback never overwrites a later local publication, a denied trash operation preserves the original and committed file", async (t) => {
  const root = isolatedRoot(t);
  const path = join(root, "file.md");
  const file = { root, rel: "file.md", contents: Buffer.from("after"), executable: false };
  await writeFile(path, "original");
  const tx = new BackupFileTransaction();
  tx.stage([file]);
  tx.publish();
  let retained = "";
  assert.equal(
    await tx.cleanup(false, async (area) => {
      retained = area;
      throw new Error("denied");
    }),
    false
  );
  assert.equal(await readFile(path, "utf8"), "after");
  assert.equal(await readFile(join(retained, "0.original"), "utf8"), "original");
  const concurrent = new BackupFileTransaction();
  concurrent.stage([{ ...file, contents: Buffer.from("second") }]);
  concurrent.publish();
  await writeFile(path, "saved by another writer");
  assert.throws(() => concurrent.rollback(), /已保留/);
  assert.equal(await readFile(path, "utf8"), "saved by another writer");
  assert.equal((await readdir(root)).filter((name) => name.startsWith(".veloom-restore-")).length, 2);
});

test("T7 a prior release's workspace without schedules retains its original project mapping", async (t) => {
  const root = isolatedRoot(t);
  const source = join(root, "src");
  await mkdir(source);
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(join(source, "veloom.sqlite"));
  try {
    db.exec(
      "CREATE TABLE projects(id TEXT PRIMARY KEY, name TEXT, path TEXT, created_at TEXT, last_opened_at TEXT)"
    );
    db.prepare("INSERT INTO projects VALUES(?,?,?,?,?)").run(
      "early",
      "早期项目",
      join(root, "project"),
      "2026-12-01",
      "2026-12-01"
    );
  } finally {
    db.close();
  }
  const { buffer } = await exportSanitizedBackupBuffer({ dataDir: source });
  const zip = await JSZip.loadAsync(buffer);
  const w = JSON.parse(await zip.file("state/workspace.json")!.async("string"));
  assert.deepEqual(w.tables.scheduled_tasks, []);
  assert.equal(w.tables.projects[0].id, "early");
  const dest = join(root, "target");
  const result = await restoreSanitizedBackupBuffer({ dataDir: dest, zipBuffer: buffer });
  assert.ok(result.ok, result.error);
  const dst = new DatabaseSync(join(dest, "veloom.sqlite"), { readOnly: true });
  try {
    assert.equal(dst.prepare("SELECT name FROM projects WHERE id='early'").get()?.name, "早期项目");
  } finally {
    dst.close();
  }
});
