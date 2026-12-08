import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, open, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import JSZip from "jszip";
import { BackupFileTransaction } from "../apps/desktop/src/BackupFiles.js";
import { plannedFile } from "../apps/desktop/src/QuickInboxStorage.js";
import { exportSanitizedBackupBuffer, restoreSanitizedBackupBuffer } from "../apps/desktop/src/BackupArchive.js";
import {
  ackPendingQuickInboxDeltas, listPendingQuickInboxDeltas, listQuickInboxDays, loadQuickInboxEvidenceImages,
  promoteQuickInboxDayToProject, readQuickInboxDay, saveQuickInboxCapture,
} from "../apps/desktop/src/QuickInbox.js";
import { migrateQuickInbox } from "../apps/desktop/src/QuickInboxMigration.js";
import { LoomKernel, runCoalaFastCycle } from "../packages/context-loom/src/Index.js";
import { GLOBAL_LOOM_ID as globalId, type LoomSenseDeltaItem } from "../packages/shared/src/Types.js";

const now = new Date(2026, 11, 8, 9, 30);
const date = "2026-12-08";
async function scratch(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "veloom-inbox-recovery-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
const queue = (root: string) => listPendingQuickInboxDeltas(root, globalId);

test("offline capture keeps the entire pending queue and file provenance through a selective acknowledgement", async (t) => {
  const dataDir = await scratch(t);
  const unavailable = join(dataDir, "offline");
  const captures = [];
  for (let i = 0; i < 61; i++) {
    captures.push(await saveQuickInboxCapture({
      dataDir, projectId: globalId, projectRoot: unavailable, now,
      input: { text: `会议 ${i}\n\n### 09:30 人工正文` },
    }));
  }
  assert.deepEqual((await queue(dataDir)).map((item) => item.sourceKey), captures.map((capture) => capture.delta.sourceKey));
  const [summary] = await listQuickInboxDays(dataDir, globalId);
  assert.equal(summary.entryCount, 61);
  for (const id of ["a", "b"]) {
    const root = join(dataDir, id);
    const path = join(root, "reference.txt");
    await mkdir(root);
    await writeFile(path, "同名文件");
    const { delta } = await saveQuickInboxCapture({ dataDir, now, projectId: globalId, projectRoot: root, workspaceId: id, input: { files: [{ path }] } });
    const metadata = delta.metadata!;
    assert.deepEqual(metadata.projectFilePaths, ["reference.txt"]);
    assert.equal((metadata.recordedFiles as Array<{ workspaceId: string }>)[0].workspaceId, id);
    assert.ok(delta.excerpt.includes(root) && delta.excerpt.includes(path));
  }
  await ackPendingQuickInboxDeltas(dataDir, globalId, captures.map((capture) => capture.delta.sourceKey));
  assert.equal((await queue(dataDir)).length, 2);
});

test("a failed multi-file capture leaves copies, day and queue intact and a repaired input can be retried", async (t) => {
  const dataDir = await scratch(t);
  const projectRoot = join(dataDir, "project");
  await mkdir(projectRoot);
  const source = join(dataDir, "source.txt");
  const large = join(dataDir, "large.bin");
  await writeFile(source, "selected");
  const fd = await open(large, "wx");
  try { await fd.truncate(50 * 1024 * 1024 + 1); } finally { await fd.close(); }
  const args = {
    dataDir, projectId: globalId, projectRoot, now,
    input: { images: [{ fileName: "clip.png", mimeType: "image/png", dataBase64: "AQI=" }],
      files: [{ path: source, copyToProject: true }, { path: large, copyToProject: true }] },
  };
  for (let i = 0; i < 2; i++) await assert.rejects(saveQuickInboxCapture(args), /50 MB/);
  assert.deepEqual(await readdir(projectRoot), []);
  assert.deepEqual(await listQuickInboxDays(dataDir, globalId), []);
  assert.deepEqual(await queue(dataDir), []);
  await assert.rejects(readdir(join(dataDir, "inbox", globalId, "assets")), { code: "ENOENT" });
  await writeFile(large, "repaired");
  await saveQuickInboxCapture(args);
  const day = await readQuickInboxDay(dataDir, globalId, date);
  const pendingPath = join(dataDir, "inbox", globalId, "pending.json");
  await writeFile(pendingPath, "{broken");
  await assert.rejects(saveQuickInboxCapture(args));
  assert.equal(await readFile(pendingPath, "utf8"), "{broken");
  assert.equal((await readQuickInboxDay(dataDir, globalId, date))?.markdown, day?.markdown);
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
    fileName: `截图[${i}].png`, mimeType: "image/png", dataBase64: Buffer.from([i + 1]).toString("base64"),
  }));
  const first = await saveQuickInboxCapture({ dataDir, projectId: globalId, now, input: { images: screenshots, files: [{ path: image }] } });
  await writeFile(image, "modified image");
  const expected = [...screenshots.map(({ dataBase64 }) => dataBase64), selected.toString("base64")];
  const kernel = new LoomKernel({ dataRoot: dataDir, projectId: globalId });
  let evidenceId: string;
  try {
    const report = await runCoalaFastCycle({
      kernel, triggerSource: "post_chat", externalPluginItems: await queue(dataDir),
      loadEvidenceImages: (ev) => loadQuickInboxEvidenceImages(dataDir, globalId, ev),
      runner: async (request) => {
        if (request.phase === "distill") assert.deepEqual(request.images?.map((img) => img.dataBase64), expected);
        return { summaryText: "整理", toolCallsExecuted: 0 };
      },
    });
    [evidenceId] = report.recordedEvidenceIds;
    await ackPendingQuickInboxDeltas(dataDir, globalId, [first.delta.sourceKey]);
  } finally { kernel.close(); }
  const saved = await promoteQuickInboxDayToProject({ dataDir, projectId: globalId, projectRoot: project, date });
  const links = [...(await readFile(saved.path, "utf8")).matchAll(/\]\(([^)]+\.png)\)/g)].map((m) => m[1]);
  assert.equal(links.length, 6);
  for (const [i, rel] of links.entries()) assert.equal((await readFile(join(project, rel))).toString("base64"), screenshots[i].dataBase64);
  const second = await saveQuickInboxCapture({ dataDir, projectId: globalId, now, input: { text: "尚未整理" } });
  const local = await saveQuickInboxCapture({ dataDir: dest, projectId: globalId, now, input: { text: "目标原有" } });
  const { buffer } = await exportSanitizedBackupBuffer({ dataDir });
  await rm(dataDir, { recursive: true });
  assert.equal((await restoreSanitizedBackupBuffer({ dataDir: dest, zipBuffer: buffer })).ok, true);
  assert.deepEqual((await queue(dest)).map((item) => item.sourceKey), [local.delta.sourceKey, second.delta.sourceKey]);
  const restored = new LoomKernel({ dataRoot: dest, projectId: globalId });
  try {
    const [evidence] = restored.readEvidence([evidenceId!]);
    assert.ok(!String(evidence.metadata.rawFilePath).includes(root));
    assert.equal(await readFile(join(dest, String(evidence.metadata.rawFilePath)), "utf8").then((md) => md.includes("尚未整理")), true);
    assert.deepEqual((await loadQuickInboxEvidenceImages(dest, globalId, evidence)).map((item) => item.dataBase64), expected);
    const reference = (evidence.metadata.imagePaths as string[])[0];
    await writeFile(join(dest, reference), "wrong bytes");
    // A corrupted/edited local snapshot must be skipped (never returned to LLM), without bricking future Loom cycles or backup exports.
    assert.deepEqual(
      (await loadQuickInboxEvidenceImages(dest, globalId, evidence)).map((item) => item.dataBase64),
      expected.slice(1)
    );
    const exportAfterEdit = await exportSanitizedBackupBuffer({ dataDir: dest });
    assert.ok(exportAfterEdit.buffer.length > 0);
    assert.ok(exportAfterEdit.omittedCount >= 1);
  } finally { restored.close(); }
  await ackPendingQuickInboxDeltas(dest, globalId, [second.delta.sourceKey]);
  assert.equal((await restoreSanitizedBackupBuffer({ dataDir: dest, zipBuffer: buffer })).ok, true);
  assert.deepEqual((await queue(dest)).map((item) => item.sourceKey), [local.delta.sourceKey]);
  assert.equal((await listQuickInboxDays(dest, globalId))[0].entryCount, 3);
});

test("old project inboxes with colliding image names merge once, preserve IDs and keep verified legacy bytes", async (t) => {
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
      sourceKey: `quick_inbox:${date}:${id}`, sourceKind: "quick_inbox", sourceLocator: `inbox/${date}.md#${id}`,
      channelId: "quick_inbox", isolationKey: id, eventAt: now.toISOString(),
      excerpt: "- 本地文件（留在原地）：`original.png` · 路径：`" + ref + "` · sha256:`" + (i ? "0000000000000000" : fingerprint) + "`",
      metadata: { entryId: id, date, rawFilePath: raw, imagePaths: [path, ref], externalFilePaths: [ref] },
    };
    await writeFile(join(dir, "pending.json"), JSON.stringify([item]));
  }
  await migrateQuickInbox(root);
  const [first, second] = await queue(root);
  assert.deepEqual([first.metadata!.entryId, second.metadata!.entryId], ids);
  const files = await readQuickInboxDay(root, globalId, date);
  assert.equal(files!.assetPaths.length, 2);
  assert.deepEqual(await Promise.all(files!.assetPaths.map((path) => readFile(path, "utf8"))), ["scope0", "scope1"]);
  const images = first.metadata!.imagePaths as string[];
  assert.equal(await readFile(join(root, images[1]), "utf8"), "external");
  assert.equal((second.metadata!.imagePaths as string[]).length, 1);
  assert.equal(second.metadata!.unavailableImageCount, 1);
  await ackPendingQuickInboxDeltas(root, globalId, [first.sourceKey]);
  await migrateQuickInbox(root);
  assert.deepEqual((await queue(root)).map((i) => i.sourceKey), [second.sourceKey]);
  assert.equal((await listQuickInboxDays(root, globalId))[0].entryCount, 2);
});

test("inbox restore rejects linked assets and only publishes listed managed files", async (t) => {
  const root = await scratch(t);
  const target = join(root, "outside");
  await mkdir(target);
  const source = join(root, "source");
  const row = await saveQuickInboxCapture({ dataDir: source, projectId: globalId, now, input: { text: "恢复", images: [
    { fileName: "test.png", mimeType: "image/png", dataBase64: "AQ==" }] } });
  const { buffer } = await exportSanitizedBackupBuffer({ dataDir: source });
  const zip = await JSZip.loadAsync(buffer);
  const name = (row.delta.metadata!.imagePaths as string[])[0];
  const dest = join(root, "dest");
  const incomplete = await JSZip.loadAsync(buffer);
  const manifest = JSON.parse(await incomplete.file("manifest.json")!.async("string"));
  manifest.files = manifest.files.filter((file: string) => file !== name);
  manifest.fileCount = manifest.files.length;
  incomplete.file("manifest.json", JSON.stringify(manifest));
  assert.equal((await restoreSanitizedBackupBuffer({ dataDir: dest,
    zipBuffer: await incomplete.generateAsync({ type: "nodebuffer" }) })).ok, false);
  zip.file(name, target, { unixPermissions: 0o120777 });
  const invalid = await zip.generateAsync({ type: "nodebuffer", platform: "UNIX" });
  assert.equal((await restoreSanitizedBackupBuffer({ dataDir: dest, zipBuffer: invalid })).ok, false);
  const dir = join(dest, "inbox", globalId);
  await mkdir(dir, { recursive: true });
  await symlink(target, join(dir, "assets"));
  assert.equal((await restoreSanitizedBackupBuffer({ dataDir: dest, zipBuffer: buffer })).ok, false);
  assert.deepEqual(await readdir(target), []);
  assert.deepEqual(await queue(dest), []);
});

test("a concurrent user copy blocks publication and rolls back prior writes without touching the new owner", async (t) => {
  const root = await scratch(t);
  await writeFile(join(root, "daily.md"), "original");
  const tx = new BackupFileTransaction();
  await tx.stageAsync([plannedFile(root, "daily.md", "changed"), plannedFile(root, "ours.txt", "ours", true),
    plannedFile(root, "concurrent.txt", "requested copy", true)]);
  await writeFile(join(root, "concurrent.txt"), "another writer");
  try { assert.throws(() => tx.publish(), { code: "EEXIST" }); }
  finally { tx.rollback(); tx.cleanup(true); }
  assert.deepEqual((await readdir(root)).sort(), ["concurrent.txt", "daily.md"]);
  assert.equal(await readFile(join(root, "daily.md"), "utf8"), "original");
  assert.equal(await readFile(join(root, "concurrent.txt"), "utf8"), "another writer");
});
