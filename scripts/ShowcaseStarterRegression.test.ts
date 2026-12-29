import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  allocateUniqueShowcaseDir,
  createShowcaseWorkspace,
  resolveBundledShowcaseSourceDir,
} from "../apps/desktop/src/ShowcaseStarter.js";
import { BINARY_ASSET_RE } from "./PackageDesktopAssets.js";
import { shouldUnpackFromAsar } from "./PackageRelease.js";
import { isolatedRoot } from "./fixtures/CoreSamples.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("ShowcaseStarter materializes full curated showcase, never overwrites existing folders, and supports zh/en names", async (t) => {
  const root = isolatedRoot(t);
  const dataDir = join(root, "app-data", "veloom-data");
  const userDocs = join(root, "user-docs");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(userDocs, { recursive: true });

  const first = await createShowcaseWorkspace({
    appRoot: REPO_ROOT,
    dataDir,
    parentDir: userDocs,
    locale: "zh-CN",
  });
  assert.ok(first.copiedFiles >= 20, `Expected >= 20 showcase files, copied ${first.copiedFiles}`);
  assert.ok(first.targetDir.endsWith("Veloom-示例空间"));
  assert.ok(existsSync(join(first.targetDir, "00-从这里开始学习.md")));
  assert.ok(existsSync(join(first.targetDir, "脑图", "云帆2027年度战略与发布规划.vmap")));

  // Sentinel file inside first copy must NEVER be overwritten by a second click
  const sentinelPath = join(first.targetDir, "my-custom-note.md");
  writeFileSync(sentinelPath, "keep-me", "utf8");

  const second = await createShowcaseWorkspace({
    appRoot: REPO_ROOT,
    dataDir,
    parentDir: userDocs,
    locale: "zh-CN",
  });
  assert.ok(second.targetDir.endsWith("Veloom-示例空间 (2)"));
  assert.ok(existsSync(sentinelPath));

  const enCopy = await createShowcaseWorkspace({
    appRoot: REPO_ROOT,
    dataDir,
    parentDir: userDocs,
    locale: "en-US",
  });
  assert.ok(enCopy.targetDir.endsWith("Veloom-Starter-Showcase"));
  assert.notEqual(
    allocateUniqueShowcaseDir(userDocs, "en-US"),
    enCopy.targetDir,
    "allocateUniqueShowcaseDir must never collide with existing folder"
  );

  // Concurrent creation must atomically allocate distinct sibling folders without collision
  const concurrentRoot = join(root, "concurrent-docs");
  mkdirSync(concurrentRoot, { recursive: true });
  const [c1, c2] = await Promise.all([
    createShowcaseWorkspace({ appRoot: REPO_ROOT, dataDir, parentDir: concurrentRoot, locale: "en-US" }),
    createShowcaseWorkspace({ appRoot: REPO_ROOT, dataDir, parentDir: concurrentRoot, locale: "en-US" }),
  ]);
  assert.notEqual(c1.targetDir, c2.targetDir);
  assert.ok(c1.copiedFiles >= 20 && c2.copiedFiles >= 20);
});

test("ShowcaseStarter rejects appData directory, symlink into appData, relative paths, and file targets", async (t) => {
  const root = isolatedRoot(t);
  const userDataDir = join(root, "app-data");
  const dataDir = join(userDataDir, "veloom-data");
  const externalDir = join(root, "external");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(externalDir, { recursive: true });

  const linkToAppData = join(externalDir, "SneakyLink");
  symlinkSync(userDataDir, linkToAppData, process.platform === "win32" ? "junction" : "dir");
  const plainFile = join(externalDir, "not-a-dir.txt");
  writeFileSync(plainFile, "hi", "utf8");

  await assert.rejects(
    () => createShowcaseWorkspace({ appRoot: REPO_ROOT, dataDir, parentDir: "relative/path" }),
    /目录路径无效/
  );
  await assert.rejects(
    () => createShowcaseWorkspace({ appRoot: REPO_ROOT, dataDir, parentDir: userDataDir }),
    /内部数据目录/
  );
  await assert.rejects(
    () => createShowcaseWorkspace({ appRoot: REPO_ROOT, dataDir, parentDir: linkToAppData }),
    /内部数据目录/
  );
  await assert.rejects(
    () => createShowcaseWorkspace({ appRoot: REPO_ROOT, dataDir, parentDir: plainFile }),
    /请选择文件夹/
  );
  await assert.rejects(
    () =>
      createShowcaseWorkspace({
        appRoot: REPO_ROOT,
        dataDir,
        parentDir: userDataDir,
        locale: "en-US",
      }),
    /internal app data directory/i
  );

  // Must reject self-copy inside source template directory and filesystem root
  const srcDir = resolveBundledShowcaseSourceDir(REPO_ROOT);
  await assert.rejects(
    () => createShowcaseWorkspace({ appRoot: REPO_ROOT, dataDir, parentDir: srcDir, locale: "en-US" }),
    /template source directory/i
  );
  const fsRoot = process.platform === "win32" ? resolve(externalDir).slice(0, 3) : "/";
  await assert.rejects(
    () => createShowcaseWorkspace({ appRoot: REPO_ROOT, dataDir, parentDir: fsRoot, locale: "en-US" }),
    /filesystem root/i
  );

  // Must skip dangling symlink at primary destination name without following/overwriting it
  const danglingParent = join(root, "dangling-parent");
  mkdirSync(danglingParent, { recursive: true });
  symlinkSync(join(root, "nonexistent-target"), join(danglingParent, "Veloom-Starter-Showcase"));
  const safeCopy = await createShowcaseWorkspace({
    appRoot: REPO_ROOT,
    dataDir,
    parentDir: danglingParent,
    locale: "en-US",
  });
  assert.ok(safeCopy.targetDir.endsWith("Veloom-Starter-Showcase (2)"));
});

test("Showcase packaging classifies Office, PDF, and audio showcase assets as binary", () => {
  const srcDir = resolveBundledShowcaseSourceDir(REPO_ROOT);
  assert.ok(existsSync(srcDir));
  for (const binFile of [
    "examples/showcase/PDF/云帆3.0企业版产品白皮书与验收签核表.pdf",
    "examples/showcase/文档/云帆3.0企业版项目验收与复盘报告.docx",
    "examples/showcase/表格/云帆2026年度经营与试点数据看板.xlsx",
    "examples/showcase/演示/云帆2026复盘与2027路线图汇报.pptx",
    "examples/showcase/交互与素材/晨会纪要录音样例.wav",
    "examples/showcase/交互与素材/数据看板预览.png",
  ]) {
    assert.equal(BINARY_ASSET_RE.test(binFile), true, `Expected ${binFile} to be treated as binary`);
  }
  assert.equal(shouldUnpackFromAsar("examples/showcase/00-从这里开始学习.md"), true);
  assert.equal(shouldUnpackFromAsar("examples/showcase/表格/云帆2026年度经营与试点数据看板.xlsx"), true);
  const unpackedProbe = resolveBundledShowcaseSourceDir(
    "/Applications/Veloom.app/Contents/Resources/app.asar"
  );
  assert.equal(unpackedProbe.includes("examples"), true);
});
