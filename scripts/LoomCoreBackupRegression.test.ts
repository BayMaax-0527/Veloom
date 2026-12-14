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
import { saveQuickInboxCapture } from "../apps/desktop/src/QuickInbox.js";
import { GLOBAL_LOOM_ID } from "../packages/shared/src/LoomTypes.js";
import { hash } from "../packages/context-loom/src/core/Contracts.js";
import { CoreDatabase } from "../packages/context-loom/src/core/Database.js";
import {
  makeSnapshot,
  parseSnapshot,
  recoverable,
  restoreSnapshot,
  sealedItems,
  type CoreBackup,
  type SnapshotPort,
} from "../packages/context-loom/src/core/Snapshot.js";
import { changeTask } from "../packages/context-loom/src/core/Tasks.js";
import { setUp, task } from "./fixtures/CoreHarness.js";
import { isolatedRoot, workspace } from "./fixtures/CoreSamples.js";

const entry = "state/matters.json";
const archivePort = (db: CoreDatabase): SnapshotPort => ({
  async snapshot() {
    return makeSnapshot(db);
  },
  async restore(x) {
    return restoreSnapshot(db, x);
  },
});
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
  const h = setUp(t);
  await preferences(h.root);
  const damaged = makeSnapshot(h.db);
  damaged.digest = "invalid";
  for (const core of [offline, { ...offline, snapshot: async () => damaged }]) {
    const saved = await exportSanitizedBackupBuffer({ dataDir: h.root, core });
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
  const h = setUp(t);
  h.seed();
  await h.run();
  await preferences(h.root);
  const saved = await exportSanitizedBackupBuffer({ dataDir: h.root, core: archivePort(h.db) });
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

test("T7 restricted revisions, deleted personal notes and still sealed histories are omitted on subsequent exports", async (t) => {
  const h = setUp(t);
  h.seed();
  await h.run();
  const [d] = h.docs.list();
  h.docs.change("edit", {
    ...task(d.id, d.revision),
    title: d.title,
    body: d.body + "\n\n原授权范围内的手动批注",
  });
  const taskItem = changeTask(h.journal, { op: "create", domainScope: "personal", title: "私密的临时待办" });
  changeTask(h.journal, { op: "delete", actionId: taskItem.actionId });
  const raw = makeSnapshot(h.db);
  assert.equal(raw.data.personal.length, 0);
  assert.ok(!JSON.stringify(raw).includes("私密的临时待办"));
  const freshRoot = isolatedRoot(t);
  const fresh = new CoreDatabase(freshRoot);
  t.after(() => fresh.close());
  restoreSnapshot(fresh, raw);
  const sealed = await exportSanitizedBackupBuffer({ dataDir: freshRoot, core: archivePort(fresh) });
  assert.match(sealed.notice!, /未解锁/);
  const zip = await JSZip.loadAsync(sealed.buffer);
  const portable = await zip.file(entry)!.async("string");
  assert.doesNotMatch(portable, /原授权范围内的手动批注|私密的临时待办/);
  assert.ok(!parseSnapshot(JSON.parse(portable)).data.entries.length);
  assert.equal(sealedItems(fresh).length, 1);
  h.configure([workspace]);
  for (let i = 0; i < 2; i++) {
    const out = await exportSanitizedBackupBuffer({ dataDir: h.root, core: archivePort(h.db) });
    assert.match(out.notice!, /未授权|撤权/);
    const data = await (await JSZip.loadAsync(out.buffer)).file(entry)!.async("string");
    assert.doesNotMatch(data, /原授权范围内的手动批注|私密的临时待办/);
    assert.equal(parseSnapshot(JSON.parse(data)).data.entries.length, i);
    if (i === 0) await h.run();
  }
});

test("T7 edited preview history survives validation, foreign source, oversized identity or bogus reference cannot unlock records", async (t) => {
  const h = setUp(t);
  h.seed();
  await h.run();
  h.decision();
  await h.run();
  const [d] = h.docs.list();
  const [proposal] = d.proposals;
  h.docs.change("preview", { ...task(d.id, d.revision), proposal: proposal.id, body: "本人修改" });
  const backup = makeSnapshot(h.db);
  const edit = backup.data.entries[0].history.at(-1)!.editedPreview!;
  Object.assign(edit, { before: proposal.body });
  backup.digest = hash(backup.data);
  const parsed = parseSnapshot(backup);
  assert.deepEqual(parsed.data.entries[0].history.at(-1)?.editedPreview, edit);
  const changed = (fn: (b: CoreBackup) => void) => {
    const next = structuredClone(parsed);
    fn(next);
    next.digest = hash(next.data);
    return next;
  };
  for (const invalid of [
    changed((b) => {
      b.data.profile.name = "A".repeat(81);
    }),
    changed((b) => {
      b.data.entries[0].references[0].source = "other";
    }),
    changed((b) => {
      b.data.entries[0].references[0].end = 999999;
    }),
    changed((b) => {
      b.data.entries[0].edits[0].body = "和最终手动修订不符的文字";
    }),
    changed((b) => {
      b.data.entries[0].history[0].author = "decision";
    }),
  ])
    assert.throws(() => parseSnapshot(invalid));

  const root = isolatedRoot(t);
  const db = new CoreDatabase(root);
  t.after(() => db.close());
  restoreSnapshot(db, parsed);
  db.set("auth", h.db.auth);
  const stale = d.evidence.map((e) => ({ ...e, version: e.version + "-expired" }));
  assert.ok(!recoverable(db, d.id, stale));
  assert.ok(
    !recoverable(
      db,
      d.id,
      d.evidence.map((e) => ({ ...e, locator: "swapped" }))
    )
  );
  assert.ok(recoverable(db, d.id, d.evidence));
});

test("T7 host authorization check never reenters the config lock, bind changes and failed cancellation isolate the core", async (t) => {
  const h = setUp(t);
  await preferences(h.root);
  const events: string[] = [];
  let lock = false;
  let changeBinding = false;
  let coreUp = true;
  const projects: Array<{ id: string; path: string }> = [];
  const host = {
    dataDir: h.root,
    db: { listProjects: () => projects },
    configStore: {
      async withBackupLock<T>(fn: () => Promise<T>) {
        assert.equal(lock, false);
        lock = true;
        events.push("lock");
        if (changeBinding) projects.push({ id: "fresh", path: h.root });
        try {
          return await fn();
        } finally {
          lock = false;
          events.push("release");
        }
      },
    },
    loomCore: {
      ...archivePort(h.db),
      async refresh() {
        assert.equal(lock, false);
        events.push("refresh");
        if (!coreUp) await outage();
      },
      async snapshot() {
        events.push("snapshot");
        assert.equal(lock, true);
        return makeSnapshot(h.db);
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
  const h = setUp(t);
  await preferences(h.root);
  const full = await exportSanitizedBackupBuffer({ dataDir: h.root, core: archivePort(h.db) });
  const partial = await exportSanitizedBackupBuffer({ dataDir: h.root, core: offline });
  const file = join(h.root, "portable.zip");
  await saveUserArchive(file, full);
  const second = await saveUserArchive(file, partial);
  assert.notEqual(file, second.savedPath);
  assert.match(second.notice!, /另存/);
  assert.ok((await readFile(file)).equals(full.buffer));
  assert.ok((await readFile(second.savedPath)).equals(partial.buffer));
  assert.equal((await lstat(second.savedPath)).nlink, 1);
  const first = await saveAutoArchive(h.root, full, 3);
  const unrelated = join(h.root, "auto-backups", "veloom-auto-user.zip");
  const borrowed = join(h.root, "auto-backups", "veloom-auto-2000-01-01T00-00-00-000Z-000000.zip");
  await writeFile(unrelated, "leave untouched");
  await symlink(file, borrowed);
  for (let i = 0; i < 5; ++i) await saveAutoArchive(h.root, partial, 3);
  assert.ok((await readFile(first.savedPath)).equals(full.buffer));
  assert.deepEqual(await backupSummary(h.root), { count: 3, partial: true });
  assert.equal(await readFile(unrelated, "utf8"), "leave untouched");
  assert.ok((await lstat(borrowed)).isSymbolicLink());
  const next = await saveAutoArchive(h.root, full, 1);
  assert.equal(next.totalCopies, 1);
  assert.deepEqual(await backupSummary(h.root), { count: 1, partial: false });
  assert.ok((await readFile(file)).equals(full.buffer));
});

for (const mode of ["manual", "auto"] as const) {
  test(`T7 incomplete inbox originals protect the last complete ${mode} archive even with a healthy worker`, async (t) => {
    const h = setUp(t);
    const context = { dataDir: h.root, core: archivePort(h.db) };
    const capture = await saveQuickInboxCapture({
      dataDir: h.root,
      projectId: GLOBAL_LOOM_ID,
      now: new Date(2026, 11, 8, 9, 30),
      input: { images: [{ fileName: "sample.png", mimeType: "image/png", dataBase64: "AQI=" }] },
    });
    const full = await exportSanitizedBackupBuffer(context);
    assert.ok(!full.notice);
    const save = (source: typeof full) =>
      mode === "manual"
        ? saveUserArchive(join(h.root, "original.zip"), source)
        : saveAutoArchive(h.root, source, 1);
    const first = await save(full);
    const image = join(h.root, capture.receipt.imagePaths[0]);
    await rename(image, join(h.root, "moved.png"));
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
    const combined = await exportSanitizedBackupBuffer({ dataDir: h.root, core: offline });
    assert.match(combined.notice!, /收集箱/);
    assert.match(combined.notice!, /未包含脉络/);
  });
}

test("T7 intentional configuration exclusions do not mark an inbox backup incomplete", async (t) => {
  const h = setUp(t);
  const folder = join(h.root, "config", "skills", "sample");
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, ".env"), "synthetic");
  const saved = await exportSanitizedBackupBuffer({ dataDir: h.root, core: archivePort(h.db) });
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
