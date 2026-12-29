import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdtempSync, realpathSync } from "node:fs";
import { mkdir, readFile, realpath, symlink, utimes, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { terminateAcpChildProcess } from "../packages/acp-gateway/src/Client.js";
import {
  extractLegacyDocTextViaSoffice,
  findSofficeBinaryForDocumentOffice,
} from "../packages/shared/src/DocumentOffice.js";
import { resolveAuthorizedReadTarget } from "../packages/shared/src/DocumentReader.js";
import { writeBufferAtomically } from "../packages/shared/src/OfficeXmlHelpers.js";
import { resolveProjectPath } from "../packages/shared/src/ProjectFiles.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import {
  canonicalPathsEqualSync,
  isContainedPathForPlatform,
  isDirectCanonicalMatch,
  isDirectCanonicalMatchAsync,
  mergeProcessEnv,
  renameSyncWithWinRetry,
  renameWithWinRetry,
  resolveSafeSpawnCommand,
  setSingleEnvPath,
  toProjectRelativePosixPath,
} from "../packages/shared/src/WinFsHelpers.js";
import { BackupFileTransaction, backupRoots } from "../apps/desktop/src/BackupFiles.js";
import { resolveCliAuthSpawnSpec } from "../apps/desktop/src/CliAuthPty.js";
import {
  assertSafeWinBatchArgs,
  resolveConnectorSpawnSpec,
} from "../apps/desktop/src/CoreConnectorProcess.js";
import { JobRegistry } from "../apps/desktop/src/JobRegistry.js";
import { registeredRoot } from "../apps/desktop/src/MainRuntimeWorkspace.js";
import { extractLegacyDocBlocksViaSoffice } from "../apps/desktop/src/OfficePreview.js";
import { buildSenseCliEnv, createDefaultCliExec } from "../apps/desktop/src/PluginCliAuth.js";
import { buildExecEnv, execCliJson } from "../apps/desktop/src/PluginMarketplaceCommon.js";
import {
  fetchCustomMarketplaceSource,
  resolveSafeCustomMarketplaceTarget,
} from "../apps/desktop/src/PluginMarketplaceRegistry.js";
import { isInsideResolvedRoot } from "../apps/desktop/src/ProjectDevtools.js";
import {
  extractScannedPdfFallback,
  pruneScannedPdfCache,
  resolveScannedPdfPdftoppmBinary,
} from "../apps/desktop/src/ScannedPdfFallback.js";
import { approvedExternalPath, readExternalReference } from "../apps/desktop/src/ScheduledContext.js";
import { buildFfmpegTranscodeLaunch, resolveFfmpegBinary } from "../apps/desktop/src/SpeechAudioFile.js";
import { taskAuthorization } from "../apps/desktop/src/TaskAuthorization.js";
import { executeWorkspaceRunCommand } from "../apps/desktop/src/WorkspaceToolsCommand.js";

const electronStubUrl =
  "data:text/javascript," +
  encodeURIComponent(
    "export const net={},app={getPath:()=>'/tmp'},BrowserWindow={},Menu={},Tray={},ipcMain={},shell={},dialog={},globalShortcut={},nativeTheme={},session={defaultSession:{resolveProxy:async()=>'DIRECT'}},safeStorage={},screen={},nativeImage={},protocol={},Notification={isSupported:()=>false};"
  );
const electronHook = registerHooks({
  resolve(specifier, context, next) {
    return specifier === "electron" ? { shortCircuit: true, url: electronStubUrl } : next(specifier, context);
  },
});
const { buildCliSpawnEnv, electronFetch } = await import("../apps/desktop/src/MainRuntimeEnv.js").finally(
  () => electronHook.deregister()
);

function makeMinimalSinglePageVectorPdf(): Buffer {
  const parts: string[] = ["%PDF-1.4\n"];
  const offsets: number[] = [0];
  const pushObj = (id: number, body: string) => {
    offsets[id] = Buffer.byteLength(parts.join(""), "utf8");
    parts.push(`${id} 0 obj\n${body}\nendobj\n`);
  };
  const streamContent = "q 0.2 0.4 0.8 rg 36 600 180 80 re f Q\n";
  pushObj(1, "<< /Type /Catalog /Pages 2 0 R >>");
  pushObj(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
  pushObj(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >>");
  pushObj(4, `<< /Length ${Buffer.byteLength(streamContent, "utf8")} >>\nstream\n${streamContent}endstream`);
  const xrefOffset = Buffer.byteLength(parts.join(""), "utf8");
  parts.push(`xref\n0 5\n0000000000 65535 f \n`);
  for (let i = 1; i <= 4; i += 1) {
    parts.push(`${String(offsets[i]).padStart(10, "0")} 00000 n \n`);
  }
  parts.push(`trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`);
  return Buffer.from(parts.join(""), "utf8");
}

function makeTrashCleanup(t: test.TestContext, dirPath: string): void {
  t.after(async () => {
    await moveToSystemTrash(dirPath).catch(() => {});
  });
}

// =============================================================================
// R4-P1-01: CliAuthPty Windows .cmd/.bat safe launch
// =============================================================================
test("R4-P1-01: CliAuthPty wraps Windows .cmd/.bat via ComSpec /d /c and blocks metacharacters", () => {
  const env = { ComSpec: "C:\\Windows\\System32\\cmd.exe" };
  const cmdSpec = resolveCliAuthSpawnSpec(
    "C:\\Users\\Alice\\AppData\\Roaming\\npm\\codex.cmd",
    ["login", "--device-auth"],
    env,
    "win32"
  );
  assert.equal(cmdSpec.isWinBatch, true);
  assert.equal(cmdSpec.command, "C:\\Windows\\System32\\cmd.exe");
  assert.deepEqual(cmdSpec.args, [
    "/d",
    "/c",
    "C:\\Users\\Alice\\AppData\\Roaming\\npm\\codex.cmd",
    "login",
    "--device-auth",
  ]);

  const exeSpec = resolveCliAuthSpawnSpec("C:\\Tools\\codex.exe", ["login"], env, "win32");
  assert.equal(exeSpec.isWinBatch, false);
  assert.equal(exeSpec.command, "C:\\Tools\\codex.exe");
  assert.deepEqual(exeSpec.args, ["login"]);

  assert.throws(
    () => resolveCliAuthSpawnSpec("C:\\Users\\R&D\\codex.cmd", ["login"], env, "win32"),
    /元字符/
  );
  assert.throws(
    () => resolveCliAuthSpawnSpec("C:\\Tools\\codex.bat", ["login", "foo & calc.exe"], env, "win32"),
    /元字符/
  );
});

// =============================================================================
// R4-P1-02: Normalize duplicate Path/PATH env keys on Windows
// =============================================================================
test("R4-P1-02: buildCliSpawnEnv, mergeProcessEnv, and WorkspaceToolsCommand prevent duplicate Path/PATH keys", async (t) => {
  const winBase: NodeJS.ProcessEnv = {
    Path: "C:\\Windows\\System32;C:\\Program Files\\nodejs",
    ComSpec: "C:\\Windows\\System32\\cmd.exe",
  };
  const extra = buildCliSpawnEnv(
    "C:\\Users\\Alice\\AppData\\Roaming\\npm\\codex.cmd",
    ["C:\\Managed\\bin"],
    "C:\\Custom\\bin",
    {
      baseEnv: winBase,
      platform: "win32",
    }
  );
  const combined = mergeProcessEnv(winBase, extra, "win32");
  const pathKeys = Object.keys(combined).filter((k) => k.toLowerCase() === "path");
  assert.deepEqual(
    pathKeys,
    ["Path"],
    "Windows env must contain a single Path key, never both Path and PATH"
  );
  assert.ok(combined.Path?.includes("C:\\Users\\Alice\\AppData\\Roaming\\npm"));
  assert.ok(combined.Path?.includes("C:\\Managed\\bin"));
  assert.ok(combined.Path?.includes("C:\\Custom\\bin"));
  assert.ok(combined.Path?.includes("C:\\Windows\\System32"));
  assert.ok(!combined.Path?.includes(":/opt/homebrew/bin"), "Windows Path must never use POSIX : delimiter");

  const dupBase: NodeJS.ProcessEnv = { Path: "C:\\Old", PATH: "C:\\Dup" };
  setSingleEnvPath(dupBase, "C:\\Single", "win32");
  assert.deepEqual(
    Object.keys(dupBase).filter((k) => k.toLowerCase() === "path"),
    ["Path"]
  );
  assert.equal(dupBase.Path, "C:\\Single");

  // Also exercise WorkspaceToolsCommand end-to-end with custom extraPathDirs
  const workDir = await realpath(mkdtempSync(join(tmpdir(), "vl-b4-r4p102-")));
  makeTrashCleanup(t, workDir);
  const customBin = join(workDir, "custom-bin");
  await mkdir(customBin, { recursive: true });
  const res = await executeWorkspaceRunCommand({
    args: {
      command: `${JSON.stringify(process.execPath)} -e "console.log(process.env.PATH || process.env.Path || '')"`,
    },
    projectRoot: workDir,
    runtimeEnv: { extraPathDirs: [customBin], customVars: {} },
    resolveProjectTarget: (raw) => resolveProjectPath(workDir, raw),
    permit: async () => true,
    denied: () => ({ outputText: "denied", isError: true }),
  });
  assert.ok(!res.isError, `Expected command success, got: ${res.outputText}`);
  assert.ok(res.outputText.includes(customBin), "Merged PATH must include runtimeEnv.extraPathDirs");
});

// =============================================================================
// R4-P1-03: Case-insensitive / symlink-aware path comparison & ACP cross-drive guard
// =============================================================================
test("R4-P1-03: registeredRoot, ProjectDevtools, and ACP turnWrittenFiles handle case, symlinks, and cross-drive paths", async (t) => {
  const realDir = await realpath(mkdtempSync(join(tmpdir(), "vl-b4-r4p103-")));
  makeTrashCleanup(t, realDir);

  // Case-variant matching & symlink alias matching in registeredRoot
  const fakeRt = {
    db: {
      listProjects: () => [{ id: "p1", name: "Repo", path: realDir }],
    },
  } as unknown as Parameters<typeof registeredRoot>[0];

  assert.equal(registeredRoot(fakeRt, realDir), realDir);
  if (process.platform === "darwin" && realDir.startsWith("/private/")) {
    const aliasPath = realDir.slice("/private".length);
    assert.equal(
      registeredRoot(fakeRt, aliasPath),
      realDir,
      "macOS /var or /tmp alias must match /private/..."
    );
    const caseVariant = realDir.replace("/private/", "/PRIVATE/");
    assert.equal(
      registeredRoot(fakeRt, caseVariant),
      realDir,
      "macOS case-variant root must match registered project"
    );
  }
  assert.throws(
    () => registeredRoot(fakeRt, join(realDir, "unregistered-other")),
    /尚未在 Veloom 中打开为项目/
  );

  // ProjectDevtools isInsideResolvedRoot
  assert.equal(isInsideResolvedRoot("c:\\Repo\\src\\App.ts", "C:\\Repo", "win32"), true);
  assert.equal(isInsideResolvedRoot("D:\\Other\\App.ts", "C:\\Repo", "win32"), false);
  assert.equal(isInsideResolvedRoot("C:\\Repo\\..\\Secret\\a.ts", "C:\\Repo", "win32"), false);
  assert.equal(isInsideResolvedRoot("/users/alice/repo/src/a.ts", "/Users/Alice/Repo", "darwin"), true);

  // MainAcpSession turnWrittenFiles helper (toProjectRelativePosixPath)
  assert.equal(toProjectRelativePosixPath("C:\\Repo", "D:\\Other\\evil.ts", "win32"), null);
  assert.equal(toProjectRelativePosixPath("C:\\Repo", "C:\\Repo", "win32"), null);
  assert.equal(toProjectRelativePosixPath("C:\\Repo", "C:\\Repo\\..\\escape.ts", "win32"), null);
  assert.equal(
    toProjectRelativePosixPath("C:\\Repo", "c:\\repo\\src\\Sub\\File.ts", "win32"),
    "src/Sub/File.ts"
  );
  assert.equal(
    toProjectRelativePosixPath("/private/tmp/proj", "/tmp/proj/src/index.ts", "darwin"),
    "src/index.ts"
  );
});

// =============================================================================
// R4-P1-05: Containment, OS canonical aliases vs symlinks, and Win32 rename retry
// =============================================================================
test("R4-P1-05: canonical match allows OS aliases (Win 8.3/case, macOS /tmp), rejects symlinks, and retries Win32 renames", async (t) => {
  // Pure cross-platform Win32 8.3 short path & case checks
  const noSymLstat = () => ({ isSymbolicLink: () => false });
  assert.equal(
    isDirectCanonicalMatch("c:\\Users\\Alice\\Repo", "C:\\Users\\Alice\\Repo", {
      platform: "win32",
      lstatSyncImpl: noSymLstat,
    }),
    true
  );
  assert.equal(
    isDirectCanonicalMatch(
      "C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\proj",
      "C:\\Users\\runneradmin\\AppData\\Local\\Temp\\proj",
      { platform: "win32", lstatSyncImpl: noSymLstat }
    ),
    true
  );
  // Reject Windows junction/symlink even if named with `~`
  assert.equal(
    isDirectCanonicalMatch("C:\\Users\\RUNNER~1\\proj\\link~1", "C:\\Users\\runneradmin\\proj\\target", {
      platform: "win32",
      lstatSyncImpl: (p) => ({ isSymbolicLink: () => p.toLowerCase().endsWith("link~1") }),
    }),
    false
  );
  assert.equal(isContainedPathForPlatform("D:\\other\\file.txt", "C:\\proj", "win32"), false);
  assert.equal(isContainedPathForPlatform("c:\\proj\\sub\\file.txt", "C:\\Proj", "win32"), true);
  assert.equal(canonicalPathsEqualSync("c:\\Proj", "C:\\proj", "win32"), true);

  // Real filesystem tests under /tmp (macOS system symlink) + real user symlinks
  const baseTmp = mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "vl-b4-r4p105-"));
  const baseReal = realpathSync(baseTmp);
  makeTrashCleanup(t, baseReal);

  const sampleFile = join(baseTmp, "note.md");
  await writeFile(sampleFile, "hello cross-platform");

  // ProjectFiles.resolveProjectPath works with macOS /tmp alias
  const resolvedNote = await resolveProjectPath(baseTmp, "note.md");
  assert.equal(realpathSync(resolvedNote), join(baseReal, "note.md"));
  // And accepts canonical absolute target under non-canonical /tmp root
  const resolvedCrossAlias = await resolveProjectPath(baseTmp, join(baseReal, "note.md"));
  assert.equal(realpathSync(resolvedCrossAlias), join(baseReal, "note.md"));

  // User symlink root and interior symlink are still strictly rejected
  const outsideReal = await realpath(mkdtempSync(join(tmpdir(), "vl-b4-r4p105-out-")));
  makeTrashCleanup(t, outsideReal);
  await writeFile(join(outsideReal, "secret.md"), "top secret");
  const rootSymlink = join(baseReal, "symlink-root");
  await symlink(outsideReal, rootSymlink, process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(() => resolveProjectPath(rootSymlink, "secret.md"), /项目根目录已变更/);
  await assert.rejects(() => resolveProjectPath(baseTmp, "symlink-root/secret.md"), /符号链接/);

  // ScheduledContext.approvedExternalPath & readExternalReference work via /tmp alias and reject symlinks
  const extInfo = await approvedExternalPath(sampleFile);
  assert.equal(extInfo.isDirectory, false);
  assert.equal(await readExternalReference([sampleFile], sampleFile), "hello cross-platform");
  const extLink = join(baseReal, "ext-link.md");
  await symlink(join(outsideReal, "secret.md"), extLink, "file");
  await assert.rejects(() => approvedExternalPath(extLink), /项目外参考路径已变化/);

  // DocumentReader.resolveAuthorizedReadTarget works via /tmp alias and rejects symlinks
  const readTarget = await resolveAuthorizedReadTarget({
    rawPath: sampleFile,
    projectRoot: outsideReal,
    authorizedLocalPaths: [sampleFile],
  });
  assert.equal(readTarget, join(baseReal, "note.md"));
  await assert.rejects(
    () =>
      resolveAuthorizedReadTarget({
        rawPath: extLink,
        projectRoot: baseReal,
        authorizedLocalPaths: [extLink],
      }),
    /符号链接|授权范围/
  );

  // TaskAuthorization accepts /tmp root and case-variant paths
  const auth = taskAuthorization({
    root: baseTmp,
    policy: {
      shellAllowPatterns: [],
      shellDenyPatterns: [],
      protectedFilePatterns: [],
      autoApproveProjectReads: true,
      autoApproveProjectWrites: true,
      requireConfirmForShell: true,
      requireConfirmForExternalWrites: true,
      rememberSessionApprovals: true,
    },
    ask: async () => true,
    current: () => true,
  });
  const allowedNew = await auth.authorize({
    kind: "edit",
    title: "Create report",
    summary: "report.md",
    permKey: "edit::report.md",
    file: { path: join(baseTmp, "report.md"), create: true },
  });
  assert.equal(allowedNew, true);

  // BackupFiles.cleanup succeeds on /tmp staging dirs without leaking
  const backupData = join(baseTmp, "bk-data");
  await mkdir(backupData, { recursive: true });
  const roots = backupRoots(backupData);
  assert.equal(roots.data, join(baseReal, "bk-data"));
  const tx = new BackupFileTransaction();
  tx.stage([{ root: backupData, rel: "cfg.json", contents: Buffer.from("{}"), executable: false }]);
  tx.publish();
  const trashed: string[] = [];
  const cleaned = await tx.cleanup(false, async (p) => {
    trashed.push(p);
    await moveToSystemTrash(p);
  });
  assert.equal(cleaned, true);
  assert.equal(trashed.length, 1);

  // Win32 rename retry (async & sync)
  let asyncAttempts = 0;
  await renameWithWinRetry("src.tmp", "dest.docx", {
    platform: "win32",
    baseDelayMs: 2,
    maxAttempts: 5,
    renameImpl: async () => {
      asyncAttempts += 1;
      if (asyncAttempts < 3) {
        const err = new Error("locked") as NodeJS.ErrnoException;
        err.code = asyncAttempts === 1 ? "EPERM" : "EBUSY";
        throw err;
      }
    },
  });
  assert.equal(asyncAttempts, 3, "renameWithWinRetry must retry transient EPERM/EBUSY");

  let enoentAttempts = 0;
  await assert.rejects(
    () =>
      renameWithWinRetry("missing.tmp", "dest.docx", {
        platform: "win32",
        baseDelayMs: 2,
        renameImpl: async () => {
          enoentAttempts += 1;
          const err = new Error("not found") as NodeJS.ErrnoException;
          err.code = "ENOENT";
          throw err;
        },
      }),
    { code: "ENOENT" }
  );
  assert.equal(enoentAttempts, 1, "Non-transient ENOENT must not retry");

  let syncAttempts = 0;
  renameSyncWithWinRetry("src.tmp", "dest.txt", {
    platform: "win32",
    baseDelayMs: 2,
    maxAttempts: 4,
    renameSyncImpl: () => {
      syncAttempts += 1;
      if (syncAttempts < 3) {
        const err = new Error("busy") as NodeJS.ErrnoException;
        err.code = syncAttempts === 1 ? "EACCES" : "EBUSY";
        throw err;
      }
    },
  });
  assert.equal(syncAttempts, 3, "renameSyncWithWinRetry must retry transient EACCES/EBUSY");

  // OfficeXmlHelpers.writeBufferAtomically writes cleanly
  const xmlTarget = join(baseReal, "atomic.txt");
  await writeFile(xmlTarget, "prior-content");
  const receipt = await writeBufferAtomically(xmlTarget, Buffer.from("ok-atomic"));
  assert.equal(await readFile(xmlTarget, "utf8"), "ok-atomic");
  assert.ok(receipt.revision.length === 64);
  assert.equal(await isDirectCanonicalMatchAsync(baseTmp, baseReal), true);
});

// =============================================================================
// R4-P1-06: ffmpeg extra bin dirs, cross-platform .doc fallback, pdftoppm/pdfjs_canvas & cache pruning
// =============================================================================
test("R4-P1-06: ffmpeg resolution, LibreOffice .doc fallback, bundled pdfjs_canvas renderer, and cache eviction", async (t) => {
  const dir = await realpath(mkdtempSync(join(tmpdir(), "vl-b4-r4p106-")));
  makeTrashCleanup(t, dir);

  // 1. resolveFfmpegBinary finds ffmpeg in extraSearchDirs & Windows/macOS known dirs even when PATH is empty
  const fakeFfmpegDir = join(dir, "ffmpeg-bin");
  await mkdir(fakeFfmpegDir, { recursive: true });
  const fakeFfmpeg = join(fakeFfmpegDir, "ffmpeg");
  await writeFile(fakeFfmpeg, "#!/bin/sh\nexit 0\n");
  chmodSync(fakeFfmpeg, 0o755);

  const foundMac = await resolveFfmpegBinary([fakeFfmpegDir], {
    platform: "darwin",
    env: { PATH: "" },
  });
  assert.equal(foundMac, fakeFfmpeg);

  const foundWin = await resolveFfmpegBinary([], {
    platform: "win32",
    env: { Path: "" },
    accessImpl: async (candidate) => {
      if (candidate !== "C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe") throw new Error("ENOENT");
    },
  });
  assert.equal(foundWin, "C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe");

  // Windows ffmpeg.cmd shim must launch safely via ComSpec /d /c (never direct spawn EINVAL)
  const ffmpegCmdLaunch = buildFfmpegTranscodeLaunch(
    "C:\\Tools\\ffmpeg.cmd",
    "C:\\Users\\Alice\\voice.ogg",
    "C:\\Temp\\out.wav",
    { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
    "win32"
  );
  assert.equal(ffmpegCmdLaunch.isWinBatch, true);
  assert.equal(ffmpegCmdLaunch.command, "C:\\Windows\\System32\\cmd.exe");
  assert.equal(ffmpegCmdLaunch.args[0], "/d");
  assert.equal(ffmpegCmdLaunch.args[1], "/c");
  assert.equal(ffmpegCmdLaunch.args[2], "C:\\Tools\\ffmpeg.cmd");
  assert.throws(
    () =>
      buildFfmpegTranscodeLaunch(
        "C:\\Tools\\ffmpeg.cmd",
        "C:\\Users\\Alice\\a & calc.ogg",
        "C:\\Temp\\out.wav",
        { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
        "win32"
      ),
    /元字符/
  );

  // 2. DocumentOffice & OfficePreview cross-platform .doc LibreOffice fallback
  const foundWinSoffice = await findSofficeBinaryForDocumentOffice({
    platform: "win32",
    env: { Path: "" },
    accessImpl: async (candidate) => {
      if (candidate !== "C:\\Program Files\\LibreOffice\\program\\soffice.exe") throw new Error("ENOENT");
    },
  });
  assert.equal(foundWinSoffice, "C:\\Program Files\\LibreOffice\\program\\soffice.exe");

  const fakeSofficeJs = join(dir, "fake-soffice.mjs");
  await writeFile(
    fakeSofficeJs,
    `#!${process.execPath}
import { writeFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
const args = process.argv.slice(2);
const fmtIdx = args.indexOf("--convert-to");
const outIdx = args.indexOf("--outdir");
const fmt = fmtIdx >= 0 ? args[fmtIdx + 1] : "";
const outDir = outIdx >= 0 ? args[outIdx + 1] : ".";
const input = args[args.length - 1];
const stem = basename(input, extname(input));
if (fmt.startsWith("txt")) {
  writeFileSync(join(outDir, stem + ".txt"), "\\uFEFF第一段中文\\n\\nSecond paragraph", "utf8");
  process.exit(0);
}
process.exit(1);
`,
    "utf8"
  );
  let fakeSoffice = fakeSofficeJs;
  if (process.platform === "win32") {
    fakeSoffice = join(dir, "fake-soffice.cmd");
    await writeFile(fakeSoffice, `@echo off\r\n"${process.execPath}" "${fakeSofficeJs}" %*\r\n`, "utf8");
  } else {
    chmodSync(fakeSofficeJs, 0o755);
  }

  const dummyDoc = join(dir, "legacy.doc");
  await writeFile(dummyDoc, Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0x00, 0x00]));

  const docText = await extractLegacyDocTextViaSoffice(dummyDoc, fakeSoffice);
  assert.equal(docText, "第一段中文\n\nSecond paragraph", "BOM must be stripped and UTF-8 text preserved");

  const blocksRes = await extractLegacyDocBlocksViaSoffice(dummyDoc, fakeSoffice);
  assert.ok(blocksRes);
  assert.equal(blocksRes.blocks.length, 2);
  assert.equal(blocksRes.blocks[0]?.text, "第一段中文");
  assert.equal(blocksRes.blocks[1]?.text, "Second paragraph");

  // 3. ScannedPdfFallback Windows pdftoppm discovery, bundled pdfjs_canvas fallback, and cache pruning
  const winPdftoppm = await resolveScannedPdfPdftoppmBinary({
    platform: "win32",
    env: { LOCALAPPDATA: "C:\\Users\\Alice\\AppData\\Local" },
    findPrimary: async () => null,
    accessImpl: async (candidate) => {
      if (candidate !== "C:\\Users\\Alice\\AppData\\Local\\Programs\\poppler\\Library\\bin\\pdftoppm.exe") {
        throw new Error("ENOENT");
      }
    },
  });
  assert.equal(
    winPdftoppm,
    "C:\\Users\\Alice\\AppData\\Local\\Programs\\poppler\\Library\\bin\\pdftoppm.exe"
  );

  const pdfPath = join(dir, "vector-scan.pdf");
  const cacheDir = join(dir, "scan-cache");
  await writeFile(pdfPath, makeMinimalSinglePageVectorPdf());
  const rendered = await extractScannedPdfFallback(pdfPath, {
    maxPages: 1,
    cacheDir,
    preferBundledRenderer: true,
  });
  assert.equal(
    rendered.method,
    "pdfjs_canvas",
    "Must render scanned PDF via bundled pdfjs + @napi-rs/canvas"
  );
  assert.equal(rendered.images.length, 1);
  assert.ok(rendered.images[0]!.data.length > 100);

  // Cache pruning evicts expired TTL entries & excess entries while preserving bin/
  const pruneRoot = join(dir, "prune-cache");
  await mkdir(join(pruneRoot, "bin"), { recursive: true });
  await writeFile(join(pruneRoot, "bin", "veloom-pdf-vision-abc"), "bin");
  for (const name of ["expired-entry", "old-entry", "mid-entry", "fresh-entry"]) {
    const entryDir = join(pruneRoot, name);
    await mkdir(entryDir, { recursive: true });
    await writeFile(join(entryDir, "manifest.json"), JSON.stringify({ method: "pdfjs_canvas" }));
  }
  const nowMs = Date.now();
  const setAge = async (name: string, ageMs: number) => {
    const ts = new Date(nowMs - ageMs);
    await utimes(join(pruneRoot, name, "manifest.json"), ts, ts);
  };
  await setAge("expired-entry", 10 * 24 * 60 * 60 * 1000); // 10 days (> 7d TTL)
  await setAge("old-entry", 3 * 60 * 60 * 1000);
  await setAge("mid-entry", 2 * 60 * 60 * 1000);
  await setAge("fresh-entry", 1 * 60 * 60 * 1000);

  const evictedPaths: string[] = [];
  const pruneRes = await pruneScannedPdfCache(pruneRoot, {
    ttlMs: 7 * 24 * 60 * 60 * 1000,
    maxEntries: 2,
    now: () => nowMs,
    trashImpl: async (p) => {
      evictedPaths.push(p);
      await moveToSystemTrash(p);
    },
  });
  assert.equal(pruneRes.evicted, 2, "Must evict expired entry + oldest excess entry");
  assert.ok(evictedPaths.some((p) => p.endsWith("expired-entry")));
  assert.ok(evictedPaths.some((p) => p.endsWith("old-entry")));
  assert.equal(
    existsSync(join(pruneRoot, "bin", "veloom-pdf-vision-abc")),
    true,
    "bin/ helper must be preserved"
  );
  assert.equal(existsSync(join(pruneRoot, "fresh-entry")), true);
});

// =============================================================================
// R5-P1-03: Windows ACP child process tree kill via taskkill /T /F
// =============================================================================
test("R5-P1-03: terminateAcpChildProcess uses taskkill /T /F on Windows without premature SIGTERM", async () => {
  const events: string[] = [];
  const fakeChild = Object.assign(new EventEmitter(), {
    pid: 42424,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    stdin: {
      end() {
        events.push("stdin.end");
      },
    },
    kill(sig?: NodeJS.Signals | number) {
      events.push(`child.kill:${String(sig)}`);
      return true;
    },
  });

  await terminateAcpChildProcess(fakeChild, {
    platform: "win32",
    graceMs: 10,
    timeoutMs: 1000,
    taskkillImpl: (pid, onDone) => {
      events.push(`taskkill:${pid}`);
      fakeChild.exitCode = 1;
      onDone(null);
      fakeChild.emit("exit", 1, null);
    },
  });

  assert.deepEqual(events, ["stdin.end", "taskkill:42424"]);
  assert.ok(
    !events.some((e) => e.startsWith("child.kill:SIGTERM")),
    "Must NEVER send SIGTERM before taskkill on Windows"
  );

  // Fallback to child.kill("SIGKILL") only when taskkill itself fails
  const fallbackEvents: string[] = [];
  const fallbackChild = Object.assign(new EventEmitter(), {
    pid: 51515,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    stdin: { end: () => fallbackEvents.push("stdin.end") },
    kill(sig?: NodeJS.Signals | number) {
      fallbackEvents.push(`child.kill:${String(sig)}`);
      fallbackChild.exitCode = 1;
      fallbackChild.emit("exit", 1, null);
      return true;
    },
  });
  await terminateAcpChildProcess(fallbackChild, {
    platform: "win32",
    graceMs: 5,
    timeoutMs: 1000,
    taskkillImpl: (_pid, onDone) => {
      fallbackEvents.push("taskkill:error");
      onDone(new Error("ENOENT"));
    },
  });
  assert.deepEqual(fallbackEvents, ["stdin.end", "taskkill:error", "child.kill:SIGKILL"]);
});

// =============================================================================
// R5-P1-09: CoreConnectorProcess disables shell: true & validates executable + args
// =============================================================================
test("R5-P1-09: CoreConnectorProcess launches Windows .cmd with shell: false via ComSpec and blocks executable injection", () => {
  const env = { ComSpec: "C:\\Windows\\System32\\cmd.exe" };
  const safe = resolveConnectorSpawnSpec(
    "C:\\Program Files\\nodejs\\npx.cmd",
    ["-y", "@scope/tool@1.0.0"],
    env,
    "win32"
  );
  assert.equal(safe.shell, false, "shell: true must NEVER be enabled");
  assert.equal(safe.command, "C:\\Windows\\System32\\cmd.exe");
  assert.deepEqual(safe.args, ["/d", "/c", "C:\\Program Files\\nodejs\\npx.cmd", "-y", "@scope/tool@1.0.0"]);

  assert.throws(
    () => resolveConnectorSpawnSpec("C:\\Users\\R&D\\npx.cmd", ["-y", "pkg"], env, "win32"),
    /元字符/
  );
  assert.throws(() => assertSafeWinBatchArgs(["--ok"], "C:\\Users\\evil|calc\\run.bat"), /元字符/);
  assert.throws(
    () => resolveConnectorSpawnSpec("C:\\Program Files\\nodejs\\npx.cmd", ["a & calc"], env, "win32"),
    /元字符/
  );
});

// =============================================================================
// R5-P1-11: PluginMarketplaceCommon & PluginCliAuth Windows compatibility
// =============================================================================
test("R5-P1-11: PluginMarketplaceCommon and PluginCliAuth normalize Windows Path and delimiter", async (t) => {
  const winBase: NodeJS.ProcessEnv = {
    Path: "C:\\Windows\\System32;C:\\Users\\Alice\\AppData\\Roaming\\npm",
    LOCALAPPDATA: "C:\\Users\\Alice\\AppData\\Local",
    APPDATA: "C:\\Users\\Alice\\AppData\\Roaming",
  };
  const execEnv = buildExecEnv({ CUSTOM_FLAG: "1" }, { platform: "win32", baseEnv: winBase });
  assert.deepEqual(
    Object.keys(execEnv).filter((k) => k.toLowerCase() === "path"),
    ["Path"]
  );
  assert.ok(!execEnv.Path?.includes(":/opt/homebrew/bin"), "Must not append POSIX : paths on Windows");
  assert.ok(execEnv.Path?.includes(";"), "Must use Windows ; path delimiter");
  assert.equal(execEnv.CUSTOM_FLAG, "1");

  const senseEnv = buildSenseCliEnv(["C:\\Managed\\cli"], { platform: "win32", baseEnv: winBase });
  assert.deepEqual(
    Object.keys(senseEnv).filter((k) => k.toLowerCase() === "path"),
    ["Path"]
  );
  assert.ok(senseEnv.Path?.includes("C:\\Managed\\cli"));
  assert.ok(senseEnv.Path?.includes("C:\\Windows\\System32"));
  assert.ok(!senseEnv.Path?.includes(":/opt/homebrew/bin"));

  // Safe command resolution works for execCliJson & createDefaultCliExec
  const dir = await realpath(mkdtempSync(join(tmpdir(), "vl-b4-r5p111-")));
  makeTrashCleanup(t, dir);
  const scriptJs = join(dir, "echo-json.mjs");
  await writeFile(scriptJs, `#!${process.execPath}\nconsole.log(JSON.stringify({ ok: true }));\n`);
  let script = scriptJs;
  if (process.platform === "win32") {
    script = join(dir, "echo-json.cmd");
    await writeFile(script, `@echo off\r\n"${process.execPath}" "${scriptJs}" %*\r\n`, "utf8");
  } else {
    chmodSync(scriptJs, 0o755);
  }

  const jsonRes = await execCliJson<{ ok: boolean }>(script, [], 5000);
  assert.deepEqual(jsonRes, { ok: true, data: { ok: true } });

  const cliExec = createDefaultCliExec([dir]);
  const execRes = await cliExec(script, []);
  assert.equal(JSON.parse(execRes.stdout.trim()).ok, true);

  assert.throws(
    () => resolveSafeSpawnCommand("C:\\Tools\\dws.cmd", ["status", "& calc"], {}, "win32"),
    /元字符/
  );
});

// =============================================================================
// R5-P2-03: PluginMarketplaceRegistry HTTPS + PublicWebDns SSRF + manual redirects
// =============================================================================
test("R5-P2-03: fetchCustomMarketplaceSource enforces HTTPS, blocks SSRF/private/metadata IPs, and validates redirects", async () => {
  const makeSource = (url: string) => ({
    id: "custom-ssrf-test",
    name: "Custom",
    kind: "custom_json" as const,
    enabled: true,
    builtin: false,
    url,
  });

  // 1. Plaintext HTTP & private/metadata/IPv4-mapped-IPv6 URLs are rejected before any network call
  const blockedUrls = [
    "http://plugins.public.org/marketplace.json",
    "http://127.0.0.1:8080/marketplace.json",
    "https://127.0.0.1/marketplace.json",
    "https://169.254.169.254/latest/meta-data/iam",
    "https://10.0.0.5/marketplace.json",
    "https://192.168.1.10/marketplace.json",
    "https://[::ffff:127.0.0.1]/marketplace.json",
    "https://[::ffff:169.254.169.254]/marketplace.json",
    "https://metadata.google.internal/computeMetadata/v1/",
    "https://internal-host.local/marketplace.json",
    "https://user:pass@plugins.public.org/marketplace.json",
  ];
  for (const badUrl of blockedUrls) {
    let calls = 0;
    const res = await fetchCustomMarketplaceSource(makeSource(badUrl), async () => {
      calls += 1;
      return Response.json({ plugins: [] });
    });
    assert.equal(calls, 0, `Must block ${badUrl} without invoking fetch`);
    assert.ok(res.error, `Expected error for ${badUrl}`);
  }

  // 2. DNS resolving to private IP is blocked before fetch
  let dnsCalls = 0;
  const dnsBlocked = await fetchCustomMarketplaceSource(
    makeSource("https://plugins.evil-rebind.org/marketplace.json"),
    async () => {
      dnsCalls += 1;
      return Response.json({ plugins: [] });
    },
    { lookupImpl: async () => [{ address: "169.254.169.254" }] }
  );
  assert.equal(dnsCalls, 0);
  assert.match(dnsBlocked.error ?? "", /内网|保留|拒绝/);

  // 3. Manual redirect validation: block HTTPS -> HTTP downgrade & HTTPS -> private metadata redirect
  const redirectTargets = [
    "http://plugins.public.org/downgraded.json",
    "https://169.254.169.254/latest/meta-data",
    "https://[::ffff:7f00:1]/secret.json",
    "https://raw.githubusercontent.com/anthropics/claude-plugins-official/main/marketplace.json",
  ];
  for (const location of redirectTargets) {
    const seenRedirectModes: Array<RequestRedirect | undefined> = [];
    let hopCount = 0;
    const res = await fetchCustomMarketplaceSource(
      makeSource("https://plugins.public.org/start.json"),
      async (_input, init) => {
        hopCount += 1;
        seenRedirectModes.push(init?.redirect);
        return new Response(null, { status: 302, headers: { location } });
      },
      { lookupImpl: async () => [{ address: "93.184.216.34" }], pinResolvedIp: false }
    );
    assert.equal(hopCount, 1, `Redirect to ${location} must be blocked before fetching second hop`);
    assert.deepEqual(seenRedirectModes, ["manual"]);
    assert.ok(res.error, `Expected error when redirecting to ${location}`);
  }

  // 4. Valid HTTPS -> HTTPS public redirect succeeds
  const fetchedUrls: string[] = [];
  const okRes = await fetchCustomMarketplaceSource(
    makeSource("https://plugins.public.org/v1/marketplace.json"),
    async (input, init) => {
      assert.equal(init?.redirect, "manual");
      const href = String(input);
      fetchedUrls.push(href);
      if (href.endsWith("/v1/marketplace.json")) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://cdn.public.org/v2/marketplace.json" },
        });
      }
      return Response.json({
        plugins: [{ name: "safe-plugin", mcpUrl: "https://api.public.org/mcp" }],
      });
    },
    { lookupImpl: async () => [{ address: "93.184.216.34" }], pinResolvedIp: false }
  );
  assert.equal(okRes.error, undefined);
  assert.deepEqual(fetchedUrls, [
    "https://plugins.public.org/v1/marketplace.json",
    "https://cdn.public.org/v2/marketplace.json",
  ]);
  assert.equal(okRes.items.length, 1);
  assert.equal(okRes.items[0]?.name, "safe-plugin");

  // 5. Explicit dev loopback option permits local dev server while default forbids it
  await assert.rejects(() => resolveSafeCustomMarketplaceTarget("http://127.0.0.1:4321/m.json"));
  const devLocal = await resolveSafeCustomMarketplaceTarget("http://127.0.0.1:4321/m.json", {
    allowLoopbackDev: true,
  });
  assert.equal(devLocal.url.href, "http://127.0.0.1:4321/m.json");

  // 6. Production electronFetch carries __veloomElectronFetch=true, rejecting reserved .test TLDs and enforcing DNS pinning
  assert.equal(
    (electronFetch as { __veloomElectronFetch?: boolean }).__veloomElectronFetch,
    true,
    "MainRuntimeEnv.electronFetch must remain tagged with __veloomElectronFetch=true"
  );
  let prodFetchCalls = 0;
  const taggedProdFetch = Object.assign(
    async () => {
      prodFetchCalls += 1;
      return Response.json({ plugins: [] });
    },
    { __veloomElectronFetch: true }
  ) as unknown as typeof fetch;
  const prodTestTldBlocked = await fetchCustomMarketplaceSource(
    makeSource("https://example.test/marketplace.json"),
    taggedProdFetch
  );
  assert.equal(
    prodFetchCalls,
    0,
    "Production electronFetch must NOT skip DNS/TLD validation for .test hosts"
  );
  assert.match(prodTestTldBlocked.error ?? "", /域名无效|保留|安全拦截/);
});

// =============================================================================
// R5-P2-01: JobRegistry StringDecoder("utf8") preserves split multi-byte UTF-8
// =============================================================================
test("R5-P2-01: JobRegistry decodes chunk-split multi-byte CJK and emoji stdout/stderr without U+FFFD corruption", async () => {
  const registry = new JobRegistry();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const fakeChild = Object.assign(new EventEmitter(), {
    pid: 99999,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    stdout,
    stderr,
    kill: () => true,
  });

  const job = registry.attachProcessJob({
    sessionId: "sess-utf8",
    label: "utf8-chunk-test",
    command: "echo utf8",
    cwd: tmpdir(),
    child: fakeChild as never,
  });

  const expectedOut = "脉络跨平台中文输出🚀📊测试完成";
  const expectedErr = "错误提示：日本語テスト✅";
  const outBytes = Buffer.from(expectedOut, "utf8");
  const errBytes = Buffer.from(expectedErr, "utf8");

  // Emit 1 byte at a time so every multi-byte UTF-8 sequence is split across chunks
  for (let i = 0; i < outBytes.length; i += 1) {
    stdout.write(outBytes.subarray(i, i + 1));
  }
  for (let i = 0; i < errBytes.length; i += 1) {
    stderr.write(errBytes.subarray(i, i + 1));
  }
  stdout.end();
  stderr.end();
  fakeChild.exitCode = 0;
  fakeChild.emit("close", 0, null);

  const read = await registry.readOutput(job.id, { offset: 0, maxBytes: 64 * 1024 });
  assert.ok(read);
  assert.equal(read.done, true);
  assert.ok(
    !read.text.includes("\uFFFD"),
    `Decoded output must not contain U+FFFD: ${JSON.stringify(read.text)}`
  );
  assert.ok(
    read.text.includes(expectedOut),
    `Expected stdout ${expectedOut} in ${JSON.stringify(read.text)}`
  );
  assert.ok(
    read.text.includes(expectedErr),
    `Expected stderr ${expectedErr} in ${JSON.stringify(read.text)}`
  );
});
