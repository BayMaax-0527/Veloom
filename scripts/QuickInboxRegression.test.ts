import assert from "node:assert/strict";
import { mkdir, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import {
  listQuickInboxDays,
  loadQuickInboxEvidenceImages,
  promoteQuickInboxDayToProject,
  readQuickInboxDay,
  saveQuickInboxCapture,
} from "../apps/desktop/src/QuickInbox.js";
import { legacyControl } from "./fixtures/InboxControl.js";
import { isolatedRoot } from "./fixtures/CoreSamples.js";

// Valid 1x1 transparent PNG encoded as base64
const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

test("QuickInbox routes 4 content types cleanly with ZERO project-directory pollution by default", async (t) => {
  const root = isolatedRoot(t);
  const dataDir = join(root, "app-data");
  const projectRoot = join(root, "project-space");
  const externalDir = join(root, "desktop-external");

  await mkdir(dataDir, { recursive: true });
  await mkdir(projectRoot, { recursive: true });
  await mkdir(externalDir, { recursive: true });

  // Seed one project-internal file and two external local files
  const projectNotePath = join(projectRoot, "roadmap.md");
  await writeFile(projectNotePath, "# Q2 路线图\n\n重点推进企业客户试点。", "utf8");

  const externalRefPath = join(externalDir, "客户报价参考.md");
  await writeFile(externalRefPath, "# 客户报价参考\n\n方案 A 报价 12 万，有效期至月底。", "utf8");

  const externalCopyPath = join(externalDir, "合同关键条款.txt");
  await writeFile(externalCopyPath, "条款 4.2：验收后 15 个工作日内支付尾款。", "utf8");

  const now = new Date(2026, 11, 8, 14, 30, 0);

  // 1) Text + URL + Clipboard Screenshot + External File (default stay-in-place) + Project-Internal File
  const cap1 = await saveQuickInboxCapture({
    dataDir,
    projectId: "proj-alpha",
    projectRoot,
    now,
    ownerPrincipal: "owner@veloom.test",
    input: {
      projectId: "proj-alpha",
      text: "刚跟王总电话沟通，报价维持方案 A，参考链接 https://example.com/quote",
      images: [
        {
          fileName: "微信报价截图.png",
          mimeType: "image/png",
          dataBase64: TINY_PNG_BASE64,
        },
      ],
      files: [
        { path: externalRefPath, copyToProject: false },
        { path: projectNotePath, copyToProject: false },
      ],
    },
  });

  assert.equal(cap1.result.ok, true);
  assert.equal(cap1.result.date, "2026-12-08");
  assert.equal(cap1.result.savedImages, 1);
  const cap1Files = cap1.result.recordedFiles ?? [];
  assert.equal(cap1Files.length, 2);
  assert.equal(cap1Files[0].disposition, "external_in_place");
  assert.equal(cap1Files[0].sourcePath, externalRefPath);
  assert.ok(cap1Files[0].sha256);
  assert.equal(cap1Files[1].disposition, "project_in_place");
  assert.equal(cap1Files[1].projectRelativePath, "roadmap.md");

  // CRITICAL ASSERTION: ZERO new files written inside projectRoot!
  const projectEntriesAfterCap1 = await readdir(projectRoot);
  assert.deepEqual(
    projectEntriesAfterCap1,
    ["roadmap.md"],
    "Default quick capture MUST NOT pollute project directory"
  );

  // Verify raw daily markdown + local asset exist in app-data/inbox/proj-alpha/
  const dayMd = await readFile(cap1.result.rawFilePath!, "utf8");
  assert.match(dayMd, /^# 2026-12-08 本地快速收集记录/);
  assert.match(dayMd, /刚跟王总电话沟通/);
  assert.match(dayMd, /!\[微信报价截图\.png\]\(assets\/2026-12-08\//);
  assert.match(dayMd, /本地文件（留在原地）/);
  assert.match(dayMd, /项目内文件/);

  // 2) Explicit copyToProject: true on an external file copies it into projectRoot cleanly
  const cap2 = await saveQuickInboxCapture({
    dataDir,
    projectId: "proj-alpha",
    projectRoot,
    now: new Date(2026, 11, 8, 15, 5, 0),
    input: {
      projectId: "proj-alpha",
      text: "这份关键条款直接归档进项目目录",
      files: [{ path: externalCopyPath, copyToProject: true }],
    },
  });

  assert.equal(cap2.result.ok, true);
  const cap2Files = cap2.result.recordedFiles ?? [];
  assert.equal(cap2Files[0].disposition, "copied_to_project");
  assert.equal(cap2Files[0].projectRelativePath, "合同关键条款.txt");
  const copiedText = await readFile(join(projectRoot, "合同关键条款.txt"), "utf8");
  assert.match(copiedText, /15 个工作日内支付尾款/);

  // 3) Daily listing, reading, and explicit promote-to-project
  const days = await listQuickInboxDays(dataDir, "proj-alpha");
  assert.equal(days.length, 1);
  assert.equal(days[0].date, "2026-12-08");
  assert.equal(days[0].entryCount, 2);

  const detail = await readQuickInboxDay(dataDir, "proj-alpha", "2026-12-08");
  assert.ok(detail);
  assert.equal(detail.externalPaths.length, 1);
  assert.equal(detail.externalPaths[0], externalRefPath);
  assert.equal(detail.assetPaths.length, 1);

  const promoted = await promoteQuickInboxDayToProject({
    dataDir,
    projectId: "proj-alpha",
    projectRoot,
    date: "2026-12-08",
  });
  assert.equal(promoted.relativePath, "收集整理-2026-12-08.md");
  const promotedContent = await readFile(promoted.path, "utf8");
  assert.match(promotedContent, /刚跟王总电话沟通/);
});

test("QuickInbox stores originals without queue or automatic distillation and loads image assets cleanly", async (t) => {
  const root = isolatedRoot(t);
  const dataDir = join(root, "app-data");
  const projectRoot = join(root, "project-space");
  await mkdir(dataDir, { recursive: true });
  await mkdir(projectRoot, { recursive: true });

  const capture = await saveQuickInboxCapture({
    dataDir,
    projectId: "proj-silent",
    projectRoot,
    now: new Date(2026, 11, 8, 16, 0, 0),
    input: {
      projectId: "proj-silent",
      text: "客户发来的排期截图，请记住下周三演示",
      images: [{ fileName: "schedule.png", mimeType: "image/png", dataBase64: TINY_PNG_BASE64 }],
    },
  });

  const original = await readFile(capture.result.rawFilePath!, "utf8");
  const pendingBefore = [legacyControl(capture, original)];
  const path = join(dataDir, "inbox", "proj-silent", "pending.json");
  await assert.rejects(readFile(path), { code: "ENOENT" });
  assert.equal(pendingBefore.length, 1);
  assert.equal(pendingBefore[0].sourceKind, "quick_inbox");

  const delta = pendingBefore[0];
  const images = await loadQuickInboxEvidenceImages(dataDir, "proj-silent", {
    ...delta,
    versionId: "ev-silent-1",
    projectId: "proj-silent",
    mirrorFingerprint: "fp-silent-1",
    capturedAt: delta.eventAt,
    actorPrincipal: delta.actorPrincipal ?? null,
    isOwnerAction: Boolean(delta.isOwnerAction),
    contentHash: "hash-silent-1",
    metadata: delta.metadata ?? {},
  });
  assert.equal(images.length, 1);
  assert.equal(images[0].mimeType, "image/png");
  assert.match(original, /下周三演示/);

  await assert.rejects(readFile(path), { code: "ENOENT" });
  assert.equal(await readFile(capture.result.rawFilePath!, "utf8"), original);
});

test("QuickInbox rejects symlinks and sensitive host files (e.g. dataDir or protected files)", async (t) => {
  const root = isolatedRoot(t);
  const dataDir = join(root, "app-data");
  const projectRoot = join(root, "project-space");
  const externalDir = join(root, "desktop-external");
  await mkdir(dataDir, { recursive: true });
  await mkdir(projectRoot, { recursive: true });
  await mkdir(externalDir, { recursive: true });

  const internalSecret = join(dataDir, "app.sqlite");
  await writeFile(internalSecret, "PRIVATE_SQLITE_BYTES", "utf8");

  const normalFile = join(externalDir, "safe.txt");
  await writeFile(normalFile, "safe content", "utf8");
  const linkPath = join(externalDir, "alias.txt");
  let symlinkCreated = false;
  try {
    await symlink(normalFile, linkPath);
    symlinkCreated = true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (process.platform !== "win32" || (code !== "EPERM" && code !== "EACCES")) throw err;
  }

  const envFile = join(externalDir, ".env");
  await writeFile(envFile, "API_KEY=secret", "utf8");

  await assert.rejects(
    saveQuickInboxCapture({
      dataDir,
      projectId: "proj-sec",
      projectRoot,
      allowedDataSubdirs: [projectRoot],
      input: {
        projectId: "proj-sec",
        files: [{ path: internalSecret, copyToProject: true }],
      },
    }),
    /受保护|应用数据目录/
  );

  if (symlinkCreated) {
    await assert.rejects(
      saveQuickInboxCapture({
        dataDir,
        projectId: "proj-sec",
        projectRoot,
        allowedDataSubdirs: [projectRoot],
        input: {
          projectId: "proj-sec",
          files: [{ path: linkPath, copyToProject: false }],
        },
      }),
      /符号链接/
    );
  }

  await assert.rejects(
    saveQuickInboxCapture({
      dataDir,
      projectId: "proj-sec",
      projectRoot,
      allowedDataSubdirs: [projectRoot],
      protectedFilePatterns: [".env"],
      input: {
        projectId: "proj-sec",
        files: [{ path: envFile, copyToProject: true }],
      },
    }),
    /受保护/
  );
});
