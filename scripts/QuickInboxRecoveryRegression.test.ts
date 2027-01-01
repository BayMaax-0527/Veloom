import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, open, readFile, readdir, rename, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import JSZip from "jszip";
import { BackupFileTransaction } from "../apps/desktop/src/BackupFiles.js";
import { captureBinding, readCaptures } from "../apps/desktop/src/CoreCaptures.js";
import { isolatedRoot } from "./fixtures/CoreSamples.js";
import { legacyControl } from "./fixtures/InboxControl.js";
import { dayEntries, plannedFile } from "../apps/desktop/src/QuickInboxStorage.js";
import {
  exportSanitizedBackupBuffer,
  restoreSanitizedBackupBuffer,
} from "../apps/desktop/src/BackupArchive.js";
import {
  listQuickInboxDays,
  loadQuickInboxEvidenceImages,
  promoteQuickInboxDayToProject,
  readQuickInboxDay,
  saveQuickInboxCapture,
} from "../apps/desktop/src/QuickInbox.js";
import { migrateQuickInbox } from "../apps/desktop/src/QuickInboxMigration.js";
import { GLOBAL_LOOM_ID as globalId, type LoomSenseDeltaItem } from "../packages/shared/src/Types.js";

const now = new Date(2026, 11, 8, 9, 30);
const date = "2026-12-08";
async function scratch(t: TestContext) {
  return isolatedRoot(t);
}
const noQueue = (root: string) =>
  assert.rejects(readFile(join(root, "inbox", globalId, "pending.json")), { code: "ENOENT" });
const storedIds = async (root: string) =>
  dayEntries((await readQuickInboxDay(root, globalId, date))!.markdown).map((e) => e.id);

test("offline capture keeps all original IDs and file provenance without a duplicate pending queue", async (t) => {
  const dataDir = await scratch(t);
  const unavailable = join(dataDir, "offline");
  const captures = [];
  for (let i = 0; i < 61; i++) {
    captures.push(
      await saveQuickInboxCapture({
        dataDir,
        projectId: globalId,
        projectRoot: unavailable,
        now,
        input: { text: `会议 ${i}\n\n### 09:30 人工正文` },
      })
    );
  }
  assert.deepEqual(
    await storedIds(dataDir),
    captures.map((c) => c.receipt.entryId)
  );
  await noQueue(dataDir);
  const [summary] = await listQuickInboxDays(dataDir, globalId);
  assert.equal(summary.entryCount, 61);
  for (const id of ["a", "b"]) {
    const root = join(dataDir, id);
    const path = join(root, "reference.txt");
    await mkdir(root);
    await writeFile(path, "同名文件");
    const { result } = await saveQuickInboxCapture({
      dataDir,
      now,
      projectId: globalId,
      projectRoot: root,
      workspaceId: id,
      input: { files: [{ path }] },
    });
    const record = result.recordedFiles![0];
    assert.equal(record.projectRelativePath, "reference.txt");
    assert.equal(record.workspaceId, id);
    const original = await readFile(result.rawFilePath!, "utf8");
    assert.ok(original.includes(root) && original.includes(path));
  }
  assert.equal((await storedIds(dataDir)).length, 63);
  await noQueue(dataDir);
});

test("a failed multi-file capture leaves copies, day and queue intact and a repaired input can be retried", async (t) => {
  const dataDir = await scratch(t);
  const externalDir = await scratch(t);
  const projectRoot = join(dataDir, "project");
  await mkdir(projectRoot);
  const source = join(externalDir, "source.txt");
  const large = join(externalDir, "large.bin");
  await writeFile(source, "selected");
  const fd = await open(large, "wx");
  try {
    await fd.truncate(50 * 1024 * 1024 + 1);
  } finally {
    await fd.close();
  }
  const args = {
    dataDir,
    projectId: globalId,
    projectRoot,
    now,
    input: {
      images: [{ fileName: "clip.png", mimeType: "image/png", dataBase64: "AQI=" }],
      files: [
        { path: source, copyToProject: true },
        { path: large, copyToProject: true },
      ],
    },
  };
  for (let i = 0; i < 2; i++) await assert.rejects(saveQuickInboxCapture(args), /50 MB/);
  assert.deepEqual(await readdir(projectRoot), []);
  assert.deepEqual(await listQuickInboxDays(dataDir, globalId), []);
  await noQueue(dataDir);
  await assert.rejects(readdir(join(dataDir, "inbox", globalId, "assets")), { code: "ENOENT" });
  await writeFile(large, "repaired");
  await saveQuickInboxCapture(args);
  const day = await readQuickInboxDay(dataDir, globalId, date);
  const pendingPath = join(dataDir, "inbox", globalId, "pending.json");
  await writeFile(pendingPath, "{broken");
  await saveQuickInboxCapture({ dataDir, projectId: globalId, now, input: { text: "旧队列损坏仍可保存" } });
  assert.equal(await readFile(pendingPath, "utf8"), "{broken");
  const next = (await readQuickInboxDay(dataDir, globalId, date))!.markdown;
  assert.ok(next.startsWith(day!.markdown) && next.includes("旧队列损坏仍可保存"));
  const zip = await JSZip.loadAsync((await exportSanitizedBackupBuffer({ dataDir })).buffer);
  assert.ok(!Object.keys(zip.files).some((name) => name.endsWith("/pending.json")));
  assert.deepEqual((await readdir(projectRoot)).sort(), ["large.bin", "source.txt"]);
});

test("six screenshots and the frozen in-place image survive distillation, promotion and backup on another root", async (t) => {
  const root = await scratch(t);
  const dataDir = join(root, "from");
  const dest = join(root, "to");
  const project = join(root, "project");
  await mkdir(project);
  const image = join(root, "selected.png");
  const selected = Buffer.from("original image");
  await writeFile(image, selected);
  const screenshots = Array.from({ length: 6 }, (_, i) => ({
    fileName: `截图[${i}].png`,
    mimeType: "image/png",
    dataBase64: Buffer.from([i + 1]).toString("base64"),
  }));
  const first = await saveQuickInboxCapture({
    dataDir,
    projectId: globalId,
    now,
    input: { images: screenshots, files: [{ path: image }] },
  });
  await writeFile(image, "modified image");
  const expected = [...screenshots.map(({ dataBase64 }) => dataBase64), selected.toString("base64")];
  const delta = legacyControl(first, "截图和外部图片");
  const evidence = {
    ...delta,
    versionId: "ev-test-1",
    projectId: globalId,
    mirrorFingerprint: "fp-test-1",
    capturedAt: delta.eventAt,
    actorPrincipal: delta.actorPrincipal ?? null,
    isOwnerAction: Boolean(delta.isOwnerAction),
    contentHash: "hash-test-1",
    metadata: delta.metadata ?? {},
  };
  assert.deepEqual(
    (await loadQuickInboxEvidenceImages(dataDir, globalId, evidence)).map((img) => img.dataBase64),
    expected
  );
  await noQueue(dataDir);
  const saved = await promoteQuickInboxDayToProject({
    dataDir,
    projectId: globalId,
    projectRoot: project,
    date,
  });
  const links = [...(await readFile(saved.path, "utf8")).matchAll(/\]\(([^)]+\.png)\)/g)].map((m) => m[1]);
  assert.equal(links.length, 6);
  for (const [i, rel] of links.entries())
    assert.equal((await readFile(join(project, rel))).toString("base64"), screenshots[i].dataBase64);
  const second = await saveQuickInboxCapture({
    dataDir,
    projectId: globalId,
    now,
    input: { text: "尚未整理" },
  });
  const local = await saveQuickInboxCapture({
    dataDir: dest,
    projectId: globalId,
    now,
    input: { text: "目标原有" },
  });
  const { buffer } = await exportSanitizedBackupBuffer({ dataDir });
  await rename(dataDir, join(root, "offline-source"));
  assert.equal((await restoreSanitizedBackupBuffer({ dataDir: dest, zipBuffer: buffer })).ok, true);
  assert.deepEqual(await storedIds(dest), [
    local.receipt.entryId,
    first.receipt.entryId,
    second.receipt.entryId,
  ]);
  await noQueue(dest);
  assert.ok(!String(evidence.metadata!.rawFilePath).includes(root));
  assert.equal(
    await readFile(join(dest, String(evidence.metadata!.rawFilePath)), "utf8").then((md) =>
      md.includes("尚未整理")
    ),
    true
  );
  assert.deepEqual(
    (await loadQuickInboxEvidenceImages(dest, globalId, evidence)).map((item) => item.dataBase64),
    expected
  );
  const reference = (evidence.metadata!.imagePaths as string[])[0];
  await writeFile(join(dest, reference), "wrong bytes");
  // A corrupted/edited local snapshot must be skipped (never returned to LLM), without bricking future exports.
  assert.deepEqual(
    (await loadQuickInboxEvidenceImages(dest, globalId, evidence)).map((item) => item.dataBase64),
    expected.slice(1)
  );
  const exportAfterEdit = await exportSanitizedBackupBuffer({ dataDir: dest });
  assert.ok(exportAfterEdit.buffer.length > 0);
  assert.ok(exportAfterEdit.omittedCount >= 1);
  await noQueue(dest);
  assert.equal((await restoreSanitizedBackupBuffer({ dataDir: dest, zipBuffer: buffer })).ok, true);
  assert.deepEqual(await storedIds(dest), [
    local.receipt.entryId,
    first.receipt.entryId,
    second.receipt.entryId,
  ]);
  assert.equal((await listQuickInboxDays(dest, globalId))[0].entryCount, 3);
});

test("T7 file image snapshots remain linked after a cold restore without an old queue, receipt or external file", async (t) => {
  const root = isolatedRoot(t);
  const source = join(root, "source");
  const projectRoot = join(root, "project");
  const dest = join(root, "restored");
  const outside = join(root, "external.png");
  const inside = join(projectRoot, "internal.jpeg");
  const copied = join(root, "copied.webp");
  await mkdir(projectRoot);
  await writeFile(outside, "external-image");
  await writeFile(inside, "internal-image");
  await writeFile(copied, "copied-image");
  await saveQuickInboxCapture({
    dataDir: source,
    projectId: globalId,
    projectRoot,
    now,
    input: {
      text: "只整理这句",
      files: [{ path: outside }, { path: inside }, { path: copied, copyToProject: true }],
    },
  });
  const full = await exportSanitizedBackupBuffer({ dataDir: source });
  assert.ok(!full.notice);
  await rename(source, join(root, "offline-source"));
  await rename(outside, join(root, "offline-external.png"));
  await rename(copied, join(root, "offline-copy.webp"));
  await rename(projectRoot, join(root, "offline-project"));
  const result = await restoreSanitizedBackupBuffer({ dataDir: dest, zipBuffer: full.buffer });
  assert.ok(result.ok, result.error);
  const restored = await readQuickInboxDay(dest, globalId, date);
  assert.ok(restored);
  assert.equal(restored.assetPaths.length, 3);
  assert.deepEqual(await Promise.all(restored.assetPaths.map((p) => readFile(p, "utf8"))), [
    "external-image",
    "internal-image",
    "copied-image",
  ]);
  await noQueue(dest);
  const seen = [];
  for await (const p of readCaptures(
    captureBinding("work"),
    dest,
    now.toISOString(),
    new AbortController().signal
  )) {
    seen.push(...p.items.map((item) => item.text));
    assert.ok(p.gaps.length);
  }
  assert.deepEqual(seen, ["只整理这句"]);
  // A file reference does not grant permission to publish a copy of the frozen bytes.
  const publication = join(root, "promoted");
  await mkdir(publication);
  const promoted = await promoteQuickInboxDayToProject({
    dataDir: dest,
    projectId: globalId,
    date,
    projectRoot: publication,
  });
  assert.deepEqual(await readdir(publication), [promoted.relativePath]);
  assert.doesNotMatch(await readFile(promoted.path, "utf8"), /assets\//);
  await rename(restored.assetPaths[1], join(root, "missing.jpg"));
  const partial = await exportSanitizedBackupBuffer({ dataDir: dest });
  assert.match(partial.notice!, /收集箱/);
  const damaged = await JSZip.loadAsync(partial.buffer);
  const manifest = JSON.parse(await damaged.file("manifest.json")!.async("string"));
  assert.equal(manifest.omitted.length, 1);
  const missing = manifest.omitted[0];
  assert.ok(!damaged.file(missing));
  let paused = false;
  for (const omitted of [[], ["config/skills/sample/.env"], [missing, manifest.files[0]]]) {
    damaged.file("manifest.json", JSON.stringify({ ...manifest, omitted }));
    const invalid = await restoreSanitizedBackupBuffer(
      { dataDir: join(root, "invalid"), zipBuffer: await damaged.generateAsync({ type: "nodebuffer" }) },
      (apply) => {
        paused = true;
        return apply();
      }
    );
    assert.equal(invalid.ok, false);
  }
  assert.equal(paused, false);
  const again = join(root, "partial");
  const reloaded = await restoreSanitizedBackupBuffer({ dataDir: again, zipBuffer: partial.buffer });
  assert.ok(reloaded.ok, reloaded.error);
  assert.match(reloaded.notice!, /收集箱/);
  assert.equal((await readQuickInboxDay(again, globalId, date))!.assetPaths.length, 2);
  assert.match((await exportSanitizedBackupBuffer({ dataDir: again })).notice!, /收集箱/);
  const complete = await restoreSanitizedBackupBuffer({ dataDir: again, zipBuffer: full.buffer });
  assert.ok(complete.ok, complete.error);
  assert.equal((await readQuickInboxDay(again, globalId, date))!.assetPaths.length, 3);
  assert.equal((await storedIds(again)).length, 1);
  assert.ok(!(await exportSanitizedBackupBuffer({ dataDir: again })).notice);
});

test("T7 corrupt clipboard snapshots cannot be copied into a project after a partial restore", async (t) => {
  const root = isolatedRoot(t);
  const projectRoot = join(root, "project");
  await mkdir(projectRoot);
  const image = await saveQuickInboxCapture({
    dataDir: root,
    projectId: globalId,
    now,
    input: { images: [{ fileName: "sample.png", mimeType: "image/png", dataBase64: "AQI=" }] },
  });
  const file = join(root, image.receipt.imagePaths[0]);
  await rename(file, join(root, "original.png"));
  await writeFile(file, "unverified bytes");
  const partial = await exportSanitizedBackupBuffer({ dataDir: root });
  assert.match(partial.notice!, /收集箱/);
  const restored = await restoreSanitizedBackupBuffer({ dataDir: root, zipBuffer: partial.buffer });
  assert.ok(restored.ok, restored.error);
  await assert.rejects(
    promoteQuickInboxDayToProject({ dataDir: root, projectRoot, projectId: globalId, date }),
    /原图/
  );
  assert.deepEqual(await readdir(projectRoot), []);
});

test("old project inboxes with colliding image names merge once, preserve original IDs and bytes without opening old queues or external paths", async (t) => {
  const root = await scratch(t);
  const ref = join(root, "original.png");
  await writeFile(ref, "external");
  const fingerprint = createHash("sha256").update("external").digest("hex").slice(0, 16);
  const ids = ["cap_000000000001", "cap_000000000002"];
  const rel = `assets/${date}/093000-000000-1.png`;
  for (const [i, id] of ids.entries()) {
    const dir = join(root, "inbox", "workspace" + i);
    const path = join(dir, rel);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, "scope" + i);
    const raw = join(dir, date + ".md");
    await writeFile(raw, `# ${date} 本地快速收集记录\n\n### 09:30 <!-- ${id} -->\n\n![图](${rel})\n`);
    const item: LoomSenseDeltaItem = {
      sourceKey: `quick_inbox:${date}:${id}`,
      sourceKind: "quick_inbox",
      sourceLocator: `inbox/${date}.md#${id}`,
      channelId: "quick_inbox",
      isolationKey: id,
      eventAt: now.toISOString(),
      excerpt:
        "- 本地文件（留在原地）：`original.png` · 路径：`" +
        ref +
        "` · sha256:`" +
        (i ? "0000000000000000" : fingerprint) +
        "`",
      metadata: { entryId: id, date, rawFilePath: raw, imagePaths: [path, ref], externalFilePaths: [ref] },
    };
    await writeFile(join(dir, "pending.json"), JSON.stringify([item]));
  }
  await migrateQuickInbox(root);
  await noQueue(root);
  assert.deepEqual(await storedIds(root), ids);
  const files = await readQuickInboxDay(root, globalId, date);
  assert.equal(files!.assetPaths.length, 2);
  assert.deepEqual(await Promise.all(files!.assetPaths.map((path) => readFile(path, "utf8"))), [
    "scope0",
    "scope1",
  ]);
  assert.equal(await readFile(ref, "utf8"), "external");
  assert.equal((await readdir(join(root, "inbox", globalId, "assets", date))).length, 2);
  for (const i of [0, 1]) {
    const legacy = await readFile(join(root, "inbox", "workspace" + i, "pending.json"), "utf8");
    assert.equal(JSON.parse(legacy)[0].metadata.entryId, ids[i]);
  }
  await migrateQuickInbox(root);
  assert.deepEqual(await storedIds(root), ids);
  await noQueue(root);
  assert.equal((await listQuickInboxDays(root, globalId))[0].entryCount, 2);
});

test("inbox restore rejects linked assets and only publishes listed managed files", async (t) => {
  const root = await scratch(t);
  const target = join(root, "outside");
  await mkdir(target);
  const source = join(root, "source");
  const row = await saveQuickInboxCapture({
    dataDir: source,
    projectId: globalId,
    now,
    input: { text: "恢复", images: [{ fileName: "test.png", mimeType: "image/png", dataBase64: "AQ==" }] },
  });
  const { buffer } = await exportSanitizedBackupBuffer({ dataDir: source });
  const zip = await JSZip.loadAsync(buffer);
  const name = row.receipt.imagePaths[0];
  const dest = join(root, "dest");
  const incomplete = await JSZip.loadAsync(buffer);
  const manifest = JSON.parse(await incomplete.file("manifest.json")!.async("string"));
  manifest.files = manifest.files.filter((file: string) => file !== name);
  manifest.fileCount = manifest.files.length;
  incomplete.file("manifest.json", JSON.stringify(manifest));
  assert.equal(
    (
      await restoreSanitizedBackupBuffer({
        dataDir: dest,
        zipBuffer: await incomplete.generateAsync({ type: "nodebuffer" }),
      })
    ).ok,
    false
  );
  zip.file(name, target, { unixPermissions: 0o120777 });
  const invalid = await zip.generateAsync({ type: "nodebuffer", platform: "UNIX" });
  assert.equal((await restoreSanitizedBackupBuffer({ dataDir: dest, zipBuffer: invalid })).ok, false);
  const dir = join(dest, "inbox", globalId);
  await mkdir(dir, { recursive: true });
  try {
    await symlink(target, join(dir, "assets"));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (process.platform === "win32" && (code === "EPERM" || code === "EACCES")) {
      t.skip("symlink requires elevation on Windows");
      return;
    }
    throw err;
  }
  assert.equal((await restoreSanitizedBackupBuffer({ dataDir: dest, zipBuffer: buffer })).ok, false);
  assert.deepEqual(await readdir(target), []);
  await noQueue(dest);
});

test("a concurrent user copy blocks publication and rolls back prior writes without touching the new owner", async (t) => {
  const root = await scratch(t);
  await writeFile(join(root, "daily.md"), "original");
  const tx = new BackupFileTransaction();
  await tx.stageAsync([
    plannedFile(root, "daily.md", "changed"),
    plannedFile(root, "ours.txt", "ours", true),
    plannedFile(root, "concurrent.txt", "requested copy", true),
  ]);
  await writeFile(join(root, "concurrent.txt"), "another writer");
  try {
    assert.throws(() => tx.publish(), { code: "EEXIST" });
  } finally {
    tx.rollback();
    await tx.cleanup(true);
  }
  assert.deepEqual((await readdir(root)).sort(), ["concurrent.txt", "daily.md"]);
  assert.equal(await readFile(join(root, "daily.md"), "utf8"), "original");
  assert.equal(await readFile(join(root, "concurrent.txt"), "utf8"), "another writer");
});
