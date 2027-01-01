import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createTcpServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import type { BrowserWindow, DownloadItem, WebContents } from "electron";
import JSZip from "jszip";
import { executeAudioTranscribeTool } from "../apps/desktop/src/AudioTranscribeTool.js";
import { BrowserBridge } from "../apps/desktop/src/BrowserBridge.js";
import {
  ALLOWED_BROWSER_BRIDGE_PARTITION,
  resolveSafeManagedInboxDownload,
} from "../apps/desktop/src/BrowserBridgePolicy.js";
import * as BrowserBridgeTools from "../apps/desktop/src/BrowserBridgeTools.js";
import * as LibreOffice from "../apps/desktop/src/LibreOfficeRuntime.js";
import {
  closeLocalHtmlPreviewServer,
  revokeProjectHtmlPreviewGrants,
  serveLocalHtmlPreview,
} from "../apps/desktop/src/LocalHtmlPreviewServer.js";
import * as MailClient from "../apps/desktop/src/MailClient.js";
import { listenMailOAuthCallback, runMailBrowserOAuthFlow } from "../apps/desktop/src/MailOAuth.js";
import * as ManagedCli from "../apps/desktop/src/ManagedConnectorCli.js";
import { PluginAuthWindowManager } from "../apps/desktop/src/PluginAuthWindow.js";
import { importLocalGithubCliTokenToMcp } from "../apps/desktop/src/PluginBrowserAuthHelpers.js";
import { PluginIconCache } from "../apps/desktop/src/PluginIconCache.js";
import { PortableRuntimeInstaller } from "../apps/desktop/src/PortableRuntimeInstaller.js";
import * as PortableManifest from "../apps/desktop/src/PortableRuntimeManifest.js";
import { PortableRuntimeService, safeSliceUtf16 } from "../apps/desktop/src/PortableRuntimeService.js";
import {
  executePortablePythonTool,
  formatPythonApprovalSummary,
} from "../apps/desktop/src/PortableRuntimeTools.js";
import * as SafeArchive from "../apps/desktop/src/SafeArchiveExtract.js";
import * as SpeechAudio from "../apps/desktop/src/SpeechAudioFile.js";
import { SpeechInstaller } from "../apps/desktop/src/SpeechInstaller.js";
import { atomicReplaceFile } from "../apps/desktop/src/SpeechInstallerHelpers.js";
import {
  encodePcm16Wav,
  resolvePlatformPackageName,
  SHERPA_ONNX_VERSION,
} from "../apps/desktop/src/SpeechManifest.js";
import { SpeechService } from "../apps/desktop/src/SpeechService.js";

const execFileAsync = promisify(execFile);
const fileExists = (p: string) =>
  stat(p)
    .then(() => true)
    .catch(() => false);
const pyToolBase = (projectRoot: string, runtimeService: PortableRuntimeService) => ({
  projectRoot,
  runtimeService,
  permit: async () => true,
  denied: () => ({ isError: true, outputText: "denied" }),
});
const writeSpeechManifest = (manifestPath: string, patch: Record<string, unknown>) =>
  writeFile(
    manifestPath,
    JSON.stringify({
      version: 2,
      status: "ready",
      runtimeVersion: SHERPA_ONNX_VERSION,
      modelId: "sensevoice",
      platformPackage: resolvePlatformPackageName("darwin", "arm64"),
      sourceLabel: "test",
      installedAt: new Date().toISOString(),
      ...patch,
    })
  );

test("R1-P2-08 & R2-P2-13: Speech cloud chunking, isolated file worker via pcm16FilePath, isTierReady runtimeVersion, and AbortSignal", async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), "veloom-b5-speech-"));
  t.after(() => rm(workDir, { recursive: true, force: true }).catch(() => {}));

  // 1. Cloud chunking splits long audio below OpenAI (<= 15 MB) & Gemini (<= 20 MB inlineData) limits
  assert.ok(SpeechAudio.OPENAI_CLOUD_CHUNK_MAX_SEC <= 480 && SpeechAudio.GEMINI_CLOUD_CHUNK_MAX_SEC <= 360);
  const longPcm = new Int16Array(16000 * 30);
  const chunks = SpeechAudio.splitPcm16ForCloudChunks(longPcm, 10, 16000);
  assert.ok(chunks.length >= 3 && chunks[0]!.startSec === 0 && chunks.at(-1)!.endSec === 30);

  let openAiCalls = 0;
  const openAiRes = await SpeechAudio.transcribePcmWithCloudApi({
    profile: {
      protocol: "openai-compatible",
      baseUrl: "https://api.example.com/v1",
      apiKey: "sk-test",
      defaultModel: "",
    },
    pcm16: longPcm,
    language: "zh",
    maxChunkSec: 10,
    fetchImpl: async () => new Response(JSON.stringify({ text: `段${++openAiCalls}` }), { status: 200 }),
  });
  assert.deepEqual([openAiCalls, openAiRes.segments.length], [chunks.length, chunks.length]);
  assert.equal(openAiRes.text, Array.from({ length: chunks.length }, (_, i) => `段${i + 1}`).join(""));

  let geminiCalls = 0;
  const gemText = await SpeechAudio.transcribeWithCloudApi({
    profile: {
      protocol: "gemini",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      apiKey: "g-test",
      defaultModel: "gemini-2.5-flash",
    },
    wavBuffer: encodePcm16Wav(longPcm, 16000, 1),
    language: "zh",
    maxChunkSec: 10,
    fetchImpl: async () =>
      new Response(
        JSON.stringify({ candidates: [{ content: { parts: [{ text: `G${++geminiCalls}` }] } }] }),
        { status: 200 }
      ),
  });
  assert.equal(geminiCalls, chunks.length);
  assert.ok(gemText.includes("G1"));

  // 2. AbortSignal cancels AudioTranscribeTool immediately before & during transcribeAudioFile
  const aborted = new AbortController();
  aborted.abort(new Error("user stopped"));
  let calledWithSignal: AbortSignal | undefined;
  const abortedToolRes = await executeAudioTranscribeTool(
    { path: "clip.wav" },
    {
      projectRoot: workDir,
      signal: aborted.signal,
      transcribeAudioFile: async (_fp, opts) => {
        calledWithSignal = opts?.signal;
        return { ok: true, text: "nope", segments: [] };
      },
    }
  );
  assert.deepEqual([abortedToolRes.isError, calledWithSignal], [true, undefined]);

  const clipPath = join(workDir, "clip.wav");
  await writeFile(clipPath, encodePcm16Wav(new Int16Array(16000 * 2), 16000, 1));
  const liveCtrl = new AbortController();
  const okToolRes = await executeAudioTranscribeTool(
    { path: "clip.wav" },
    {
      projectRoot: workDir,
      signal: liveCtrl.signal,
      transcribeAudioFile: async (_fp, opts) => {
        calledWithSignal = opts?.signal;
        return {
          ok: true,
          text: "hello",
          segments: [{ startSec: 0, endSec: 2, text: "hello" }],
          durationSec: 2,
          engine: "cloud_api",
        };
      },
    }
  );
  assert.ok(!okToolRes.isError && calledWithSignal === liveCtrl.signal);

  // 3. Dedicated file worker uses pcm16FilePath (not base64) and NEVER starves live dictation finish_session
  const fakeWorkerPath = join(workDir, "fake-speech-worker.cjs");
  const seenFileReqPath = join(workDir, "seen-file-req.json");
  await writeFile(
    fakeWorkerPath,
    `const fs=require('node:fs');require('node:readline').createInterface({input:process.stdin}).on('line',(l)=>{const m=JSON.parse(l);if(m.type==='init'||m.type==='start_session'||m.type==='cancel_session')process.stdout.write(JSON.stringify({type:'response',id:m.id,ok:true})+'\\n');else if(m.type==='finish_session')process.stdout.write(JSON.stringify({type:'response',id:m.id,ok:true,segments:['实时听写正常'],emittedSegments:false})+'\\n');else if(m.type==='transcribe_pcm'){fs.writeFileSync(${JSON.stringify(seenFileReqPath)},JSON.stringify({hasFilePath:Boolean(m.pcm16FilePath),hasBase64:Boolean(m.pcm16Base64),filePath:m.pcm16FilePath,exists:m.pcm16FilePath?fs.existsSync(m.pcm16FilePath):false}));setTimeout(()=>process.stdout.write(JSON.stringify({type:'response',id:m.id,ok:true,segments:[{startSec:0,endSec:2,text:'文件转写完成'}]})+'\\n'),250);}});`,
    "utf8"
  );

  const speechSvc = new SpeechService({
    appRoot: workDir,
    dataDir: join(workDir, "speech-data"),
    fetchImpl: fetch,
    workerScriptPath: fakeWorkerPath,
    getPreferences: () => ({
      engine: "local_sensevoice",
      downloadSource: "auto",
      language: "zh",
      inputDeviceId: null,
      cloudProfileId: null,
      cloudModel: "",
      injectLoomGlossary: false,
    }),
    listApiProfiles: async () => [],
    emitInstallProgress: () => {},
    emitSessionEvent: () => {},
  });
  t.after(() => speechSvc.dispose());
  speechSvc.installer.isTierReady = async () => true;

  const liveStart = await speechSvc.startSession({ engine: "local_sensevoice", language: "zh" });
  assert.equal(liveStart.ok, true, liveStart.error);
  const filePromise = speechSvc.transcribeAudioFile(clipPath);
  await new Promise((r) => setTimeout(r, 30));
  const stopStartMs = Date.now();
  const liveStop = await speechSvc.stopSession(liveStart.sessionId!);
  assert.ok(liveStop.ok && liveStop.text === "实时听写正常" && Date.now() - stopStartMs < 200);

  const fileRes = await filePromise;
  assert.ok(fileRes.ok && fileRes.text === "文件转写完成");
  const seenReq = JSON.parse(await readFile(seenFileReqPath, "utf8")) as {
    hasFilePath: boolean;
    hasBase64: boolean;
    filePath: string;
    exists: boolean;
  };
  assert.deepEqual(
    [seenReq.hasFilePath, seenReq.hasBase64, seenReq.exists, await fileExists(seenReq.filePath)],
    [true, false, true, false]
  );

  const abortMidCtrl = new AbortController();
  const midPromise = speechSvc.transcribeAudioFile(clipPath, { signal: abortMidCtrl.signal });
  setTimeout(() => abortMidCtrl.abort(new Error("stop")), 40);
  assert.equal((await midPromise).ok, false);

  // 4. SpeechInstaller.isTierReady checks manifest.runtimeVersion and status
  const installer = new SpeechInstaller(join(workDir, "inst-ver"), {
    platform: "darwin",
    arch: "arm64",
    runtimeVersion: "1.12.99",
    modelFiles: [
      {
        id: "silero_vad",
        label: "VAD",
        fileName: "silero_vad.onnx",
        subdir: "vad",
        repoId: "r",
        sizeBytes: 4,
        sha256: "0".repeat(64),
      },
    ],
  });
  const paths = installer.getPaths();
  await Promise.all([
    mkdir(paths.jsPackageDir, { recursive: true }),
    mkdir(paths.nativePackageDir!, { recursive: true }),
    mkdir(paths.vadDir, { recursive: true }),
  ]);
  await Promise.all([
    writeFile(join(paths.jsPackageDir, "sherpa-onnx.js"), "module.exports={};"),
    writeFile(join(paths.nativePackageDir!, "sherpa-onnx.node"), "bin"),
    writeFile(join(paths.vadDir, "silero_vad.onnx"), "vad"),
  ]);
  await writeSpeechManifest(paths.manifestPath, { runtimeVersion: "1.12.00-old", status: "ready" });
  assert.equal(await installer.isTierReady("sensevoice_small"), false);
  await writeSpeechManifest(paths.manifestPath, { runtimeVersion: "1.12.99", status: "installing" });
  assert.equal(await installer.isTierReady("sensevoice_small"), false);
  await writeSpeechManifest(paths.manifestPath, { runtimeVersion: "1.12.99", status: "ready" });
  assert.equal(await installer.isTierReady("sensevoice_small"), true);
});

test("R1-P2-09, R4-P3-03 & R4-P3-04: BrowserBridge same-session concurrent requestHuman, post-control download grace, tab binding, dead export pruning, and inbox collision", async (t) => {
  const projDir = await mkdtemp(join(tmpdir(), "veloom-b5-browser-"));
  t.after(() => rm(projDir, { recursive: true, force: true }).catch(() => {}));

  // R4-P3-03: Dead exports removed from BrowserBridgeTools
  const exportsMap = BrowserBridgeTools as Record<string, unknown>;
  assert.equal("BROWSER_SCROLL_WAIT_TOOL" in exportsMap, false);
  assert.equal("BROWSER_SCREENSHOT_TOOL" in exportsMap, false);
  assert.equal("BROWSER_BRIDGE_TOOL_NAMES" in exportsMap, false);
  assert.equal(typeof BrowserBridgeTools.isBrowserBridgeTool, "function");

  // R4-P3-04: Sibling directory `待整理文件2/report.xlsx` must NOT cause false collision
  const siblingReserved = new Set<string>([join(projDir, "待整理文件2", "report.xlsx")]);
  const noFalseCollision = resolveSafeManagedInboxDownload(projDir, "report.xlsx", siblingReserved);
  assert.ok(noFalseCollision);
  assert.equal(noFalseCollision.fileName, "report.xlsx");

  class FakeGuest extends EventEmitter {
    id = 91;
    debugger = Object.assign(new EventEmitter(), {
      isAttached: () => false,
      attach: () => {},
      detach: () => {},
      sendCommand: async (method: string) => {
        if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main" } } };
        if (method === "Page.createIsolatedWorld") return { executionContextId: 7 };
        if (method === "Runtime.evaluate") return { result: { value: { scrollY: 200, ok: true } } };
        return {};
      },
    });
    isDestroyed = () => false;
    isLoadingMainFrame = () => false;
    getURL = () => "https://docs.example.com/report";
    getTitle = () => "Report";
    executeJavaScript = async () => ({ text: "ok" });
    capturePage = async () => ({ toPNG: () => Buffer.from("PNG") });
  }

  const guest = new FakeGuest();
  const bridge = new BrowserBridge({
    openBrowserTab: () => {},
    emitState: () => {},
    lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
  });
  t.after(() => bridge.dispose());
  assert.equal(bridge.registerGuest(guest as unknown as WebContents, ALLOWED_BROWSER_BRIDGE_PARTITION), true);

  // R1-P2-09(3): scrollOrWait / extract / screenshot bind tab ownership on previously unbound tab
  assert.equal(
    (await bridge.scrollOrWait("sess-bind", projDir, { direction: "down", amount: 200 })).ok,
    true
  );
  assert.equal((await bridge.screenshot("sess-bind")).ok, true);

  // R1-P2-09(2): Delayed download after normal endSessionControl still routes to 待整理文件/ during grace window
  bridge.endSessionControl("sess-bind");
  let savedDelayedPath = "";
  const delayedItem = Object.assign(new EventEmitter(), {
    getFilename: () => "delayed_export.csv",
    setSavePath: (p: string) => {
      savedDelayedPath = p;
    },
  });
  const graceDl = bridge.handleManagedDownload(91, delayedItem as unknown as DownloadItem);
  assert.equal(graceDl.managed, true);
  assert.equal(graceDl.relativePath, "待整理文件/delayed_export.csv");
  assert.equal(savedDelayedPath, join(projDir, "待整理文件", "delayed_export.csv"));
  delayedItem.emit("done", {}, "completed");

  // After explicit clearSession, downloads are no longer intercepted
  bridge.clearSession("sess-bind");
  const afterClearItem = Object.assign(new EventEmitter(), {
    getFilename: () => "manual.csv",
    setSavePath: () => {},
  });
  assert.equal(bridge.handleManagedDownload(91, afterClearItem as unknown as DownloadItem).managed, false);

  // R1-P2-09(1): Same-session concurrent requestHuman rejects 2nd call without orphaning 1st Promise
  const firstHuman = bridge.requestHuman("sess-h", "请先扫码登录");
  const secondHuman = await bridge.requestHuman("sess-h", "重复请求");
  assert.deepEqual([secondHuman.ok, secondHuman.resumed], [false, false]);
  bridge.resumeByUser();
  const firstResolved = await firstHuman;
  assert.deepEqual([firstResolved.ok, firstResolved.resumed], [true, true]);
});

test("R1-P2-11: LocalHtmlPreviewServer revokes grants across symlinked and deleted symlink project paths", async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), "veloom-b5-html-"));
  t.after(async () => {
    closeLocalHtmlPreviewServer();
    await rm(workDir, { recursive: true, force: true });
  });

  const [realProj, linkProj] = [join(workDir, "real-proj"), join(workDir, "link-proj")];
  await mkdir(realProj, { recursive: true });
  await writeFile(join(realProj, "index.html"), "<!doctype html><h1>ok</h1>", "utf8");
  try {
    await symlink(realProj, linkProj);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (process.platform === "win32" && (code === "EPERM" || code === "EACCES"))
      return t.skip("symlink requires elevation on Windows");
    throw err;
  }
  const served = await serveLocalHtmlPreview(join(linkProj, "index.html"), linkProj);
  assert.equal((await fetch(served.url)).status, 200);
  // Remove the symlink BEFORE revoking to verify requestedProjectRoot + ancestor realpath still revokes
  await rm(linkProj, { force: true });
  revokeProjectHtmlPreviewGrants(linkProj);
  assert.equal((await fetch(served.url)).status, 404);
});

test("R1-P2-10, R3-P2-05, R3-P3-02 & R4-P2-08: Portable Python serialization, atomic replace, wheel-only constraints, approval summary, dataDir guard, -Pu/PYTHONSAFEPATH, and safeSliceUtf16", {
  skip: process.platform === "win32",
}, async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), "veloom-b5-py-"));
  t.after(() => rm(workDir, { recursive: true, force: true }).catch(() => {}));

  // R4-P2-08: Surrogate-safe UTF-16 slicing preserves emoji 📊✅ and CJK Ext-B 𠮷𠀀
  const emojiStr = "A📊✅𠮷𠀀Z";
  for (let start = 0; start <= emojiStr.length; start += 1) {
    for (let end = start; end <= emojiStr.length; end += 1) {
      const sliced = safeSliceUtf16(emojiStr, start, end);
      for (let i = 0; i < sliced.length; i += 1) {
        const c = sliced.charCodeAt(i);
        if (c >= 0xd800 && c <= 0xdbff) {
          const next = sliced.charCodeAt(i + 1);
          assert.ok(
            next >= 0xdc00 && next <= 0xdfff,
            `lone high surrogate in safeSliceUtf16(${start}, ${end})`
          );
          i += 1;
        } else {
          assert.ok(!(c >= 0xdc00 && c <= 0xdfff), `lone low surrogate in safeSliceUtf16(${start}, ${end})`);
        }
      }
    }
  }

  // R3-P2-05: All 12 core packages have exact version pins & constraints text
  const constraints = PortableManifest.buildPinnedCoreConstraintsText();
  for (const pkg of PortableManifest.PORTABLE_CORE_PACKAGES) {
    assert.ok(constraints.includes(`${pkg}==${PortableManifest.PORTABLE_CORE_PACKAGE_VERSIONS[pkg]}`));
  }
  assert.deepEqual([...PortableManifest.PORTABLE_PIP_HARDENING_FLAGS], ["--only-binary", ":all:"]);

  // R3-P3-02: PYTHONSAFEPATH=1 in isolated env & transparent approval summary
  const dataDir = join(workDir, "data");
  const projDir = join(workDir, "proj");
  await mkdir(projDir, { recursive: true });
  const paths = PortableManifest.resolvePortableRuntimePaths(dataDir, "darwin");
  assert.equal(PortableManifest.buildIsolatedPythonEnv(paths, { PATH: "/usr/bin" }).PYTHONSAFEPATH, "1");

  const longCode = Array.from({ length: 20 }, (_, i) => `print("line-${i + 1}")`).join("\n");
  const fullSummary = formatPythonApprovalSummary({
    projectRoot: projDir,
    code: longCode,
    args: ["--flag", "1"],
  });
  assert.ok(fullSummary.includes("共 20 行"));
  assert.ok(fullSummary.includes('print("line-20")'), "must not silently truncate after 6 lines");
  assert.ok(fullSummary.includes("--flag"));

  const hugeCode = `${"# comment\n".repeat(600)}print("HIDDEN_TAIL")`;
  const truncSummary = formatPythonApprovalSummary({ projectRoot: projDir, code: hugeCode, args: [] });
  assert.ok(truncSummary.includes("已截断"), "must include explicit truncation banner for oversized payload");

  const scriptSummary = formatPythonApprovalSummary({
    projectRoot: projDir,
    scriptPath: "analyze.py",
    args: ["--out", "report.csv"],
  });
  assert.ok(scriptSummary.includes("analyze.py"));
  assert.ok(scriptSummary.includes("--out") && scriptSummary.includes("report.csv"));

  // R1-P2-10(2): atomicReplaceFile replaces existing file without leaving temp file
  const srcA = join(workDir, "a.tmp");
  const dstA = join(workDir, "a.json");
  await writeFile(dstA, "old", "utf8");
  await writeFile(srcA, "new", "utf8");
  await atomicReplaceFile(srcA, dstA);
  assert.equal(await readFile(dstA, "utf8"), "new");

  // R1-P2-10(1) & R3-P2-05: Concurrent installExtraPackages serializes uv calls, passes --only-binary :all: & --constraint, and keeps both packages in manifest.json
  await mkdir(paths.uvBinDir, { recursive: true });
  await mkdir(paths.venvBinDir, { recursive: true });
  await writeFile(paths.uvBinaryPath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  await writeFile(
    paths.venvPythonPath,
    [
      "#!/bin/sh",
      `exec "${process.execPath}" -e 'const fs=require("fs"), path=require("path"); console.log("FLAG:"+process.argv[1]+":SAFE="+process.env.PYTHONSAFEPATH); fs.writeFileSync(path.join(process.cwd(),"out.txt"),"written");' -- "$1" "$2"`,
    ].join("\n"),
    { mode: 0o755 }
  );
  await writeFile(
    paths.manifestPath,
    JSON.stringify({
      version: 1,
      status: "ready",
      uvVersion: "0.7.12",
      pythonVersion: "3.12",
      sourceLabel: "test",
      packages: [...PortableManifest.PORTABLE_CORE_PACKAGES],
      installedAt: new Date().toISOString(),
    })
  );

  let activeUvCalls = 0;
  let maxConcurrentUv = 0;
  const recordedUvArgs: string[][] = [];
  const installer = new PortableRuntimeInstaller(dataDir, {
    platform: "darwin",
    arch: "arm64",
    runUv: async (_bin, args) => {
      activeUvCalls += 1;
      maxConcurrentUv = Math.max(maxConcurrentUv, activeUvCalls);
      recordedUvArgs.push([...args]);
      await new Promise((r) => setTimeout(r, 40));
      activeUvCalls -= 1;
      return { stdout: "", stderr: "" };
    },
  });

  const [r1, r2] = await Promise.all([
    installer.installExtraPackages(["polars"], "official"),
    installer.installExtraPackages(["seaborn"], "official"),
  ]);
  assert.equal(r1.ok, true, r1.error);
  assert.equal(r2.ok, true, r2.error);
  assert.equal(maxConcurrentUv, 1, "concurrent installExtraPackages must serialize uv pip install");
  for (const argv of recordedUvArgs) {
    assert.ok(argv.includes("--only-binary") && argv.includes(":all:"), "must pass --only-binary :all:");
    assert.ok(argv.includes("--constraint"), "must pass --constraint");
  }
  const manifestAfter = JSON.parse(await readFile(paths.manifestPath, "utf8")) as { packages: string[] };
  assert.ok(manifestAfter.packages.includes("polars"));
  assert.ok(manifestAfter.packages.includes("seaborn"));

  // R1-P2-10(3) & R3-P3-02: Foreground run awaits notifyWrittenFiles before return & passes -Pu
  const service = new PortableRuntimeService({ dataDir, fetchImpl: fetch, emitInstallProgress: () => {} });
  const writtenPaths: string[] = [];
  const execRes = await executePortablePythonTool(
    { code: "print(1)" },
    { ...pyToolBase(projDir, service), onWrite: (p) => writtenPaths.push(p) }
  );
  assert.ok(!execRes.isError, execRes.outputText);
  const parsed = JSON.parse(execRes.outputText) as { stdout: string };
  assert.ok(
    parsed.stdout.includes("FLAG:-Pu:SAFE=1"),
    `expected -Pu and PYTHONSAFEPATH=1, got ${parsed.stdout}`
  );
  assert.ok(
    writtenPaths.some((p) => p.endsWith("out.txt")),
    "notifyWrittenFiles must be awaited before return"
  );

  // R3-P3-02: script inside dataDir when projectRoot === dataDir is blocked by isBlockedSensitiveHostPath
  await writeFile(join(dataDir, "leak.py"), "print('secret')", "utf8");
  const blockedRes = await executePortablePythonTool({ scriptPath: "leak.py" }, pyToolBase(dataDir, service));
  assert.equal(blockedRes.isError, true);
  assert.match(blockedRes.outputText, /protected|内部数据目录|blocked/i);

  // R1-P2-10(4): Updated settings path hint (not stale "设置 → 数据与环境 → 网络与环境")
  const emptySvc = new PortableRuntimeService({
    dataDir: join(workDir, "empty-data"),
    fetchImpl: fetch,
    emitInstallProgress: () => {},
  });
  const notReadyTool = await executePortablePythonTool({ code: "print(1)" }, pyToolBase(projDir, emptySvc));
  assert.ok(notReadyTool.outputText.includes("设置 → 系统与安全 → 运行环境"));
  assert.ok(!notReadyTool.outputText.includes("设置 → 数据与环境 → 网络与环境"));
  assert.ok(
    (await emptySvc.runPython({ projectRoot: projDir, code: "print(1)" })).error?.includes(
      "设置 → 系统与安全 → 运行环境"
    )
  );
});

test("R3-P2-05: ManagedConnectorCli enforces --ignore-scripts, pins @deepseek-ai/dsh, and blocks insecure registries; LibreOfficeRuntime enforces safe redirects and codesign Team ID", async () => {
  assert.equal(
    ManagedCli.MANAGED_CONNECTOR_PINNED_SPECS["@deepseek-ai/dsh@latest"],
    "@deepseek-ai/dsh@0.3.0-rc.4"
  );
  assert.equal(
    ManagedCli.resolveManagedConnectorInstallSpec("@deepseek-ai/dsh@latest"),
    "@deepseek-ai/dsh@0.3.0-rc.4"
  );
  const args = ManagedCli.buildManagedConnectorInstallArgs("/tmp/p", "@deepseek-ai/dsh@latest");
  assert.ok(args.includes("--ignore-scripts") && args.at(-1) === "@deepseek-ai/dsh@0.3.0-rc.4");
  assert.throws(() => ManagedCli.resolveManagedConnectorInstallSpec("https://evil.example/pkg.tgz"));
  assert.throws(() => ManagedCli.resolveManagedConnectorInstallSpec("--evil-flag"));
  await assert.rejects(
    () =>
      ManagedCli.installManagedConnectorCli("@larksuite/cli", "/tmp/d", "npm", {
        npm_config_registry: "http://insecure.example.com/",
      }),
    /HTTPS/
  );

  assert.throws(
    () => LibreOffice.assertSafeLibreOfficeDownloadUrl("http://download.documentfoundation.org/file.dmg"),
    /HTTPS/
  );
  assert.throws(
    () => LibreOffice.assertSafeLibreOfficeDownloadUrl("https://127.0.0.1/file.dmg"),
    /内网|保留|HTTPS/
  );
  assert.throws(
    () => LibreOffice.assertSafeLibreOfficeDownloadUrl("https://169.254.169.254/latest"),
    /内网|保留/
  );
  await assert.rejects(
    () =>
      LibreOffice.fetchLibreOfficeWithSafeRedirects(
        async () =>
          new Response(null, {
            status: 302,
            headers: { location: "http://mirror.example.com/LibreOffice.dmg" },
          }),
        "https://download.documentfoundation.org/libreoffice/stable/26.8.3/mac/aarch64/LibreOffice.dmg",
        5_000,
        async () => [{ address: "93.184.216.34" }]
      ),
    /HTTPS/
  );
  assert.equal(
    LibreOffice.parseCodesignTeamIdentifier("Authority=Developer ID\nTeamIdentifier=7P5S3ZLCN7\n"),
    LibreOffice.LIBREOFFICE_MAC_TEAM_ID
  );
  await LibreOffice.verifyLibreOfficeMacBundleSignature("/tmp/LibreOffice.app", async (_f, a) => ({
    stdout: "",
    stderr: a.includes("--verify")
      ? ""
      : "Authority=Developer ID Application: The Document Foundation (7P5S3ZLCN7)\nTeamIdentifier=7P5S3ZLCN7\n",
  }));
  await assert.rejects(
    () =>
      LibreOffice.verifyLibreOfficeMacBundleSignature("/tmp/LibreOffice.app", async (_f, a) => ({
        stdout: "",
        stderr: a.includes("--verify") ? "" : "TeamIdentifier=EVIL123456\n",
      })),
    /开发团队校验不匹配/
  );
});

test("R3-P2-06 & R2-P2-12: SafeArchiveExtract rejects tar/zip bombs pre-extraction & commits atomically; SpeechInstaller stages runtime upgrades atomically", async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), "veloom-b5-archive-"));
  t.after(() => rm(workDir, { recursive: true, force: true }).catch(() => {}));

  assert.equal(
    SafeArchive.parseTarVerboseDeclaredBytes(
      "-rw-r--r--  0 user staff   1000 Dec 26 03:03 a.txt\n-rw-r--r-- user/group   2500 2026-12-26 03:03 b.txt\n"
    ),
    3500
  );
  assert.equal(
    SafeArchive.parseZipInfoDeclaredBytes(
      "-rw-r--r--  2.0 unx    1200 b-  500 defN 26-Dec-26 03:03 a.txt\n1 file, 1200 bytes uncompressed, 500 bytes compressed: 58.3%\n"
    ),
    1200
  );

  const srcDir = join(workDir, "tar-src");
  await mkdir(srcDir, { recursive: true });
  await writeFile(join(srcDir, "payload.bin"), Buffer.alloc(64 * 1024, 0x41));
  const bombTgz = join(workDir, "bomb.tgz");
  await execFileAsync("tar", ["-czf", bombTgz, "-C", srcDir, "payload.bin"]);
  const tarDest = join(workDir, "tar-dest");
  await assert.rejects(
    () => SafeArchive.safeExtractTarGzArchive(bombTgz, tarDest, { maxUncompressedBytes: 16 * 1024 }),
    /超过上限/
  );
  assert.equal(await fileExists(tarDest), false);

  const zip = new JSZip();
  zip.file("payload.bin", Buffer.alloc(64 * 1024, 0x42));
  const bombZip = join(workDir, "bomb.zip");
  await writeFile(bombZip, await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" }));
  await assert.rejects(
    () =>
      SafeArchive.safeExtractZipArchive(bombZip, join(workDir, "zip-native"), {
        maxUncompressedBytes: 16 * 1024,
      }),
    /超过上限/
  );
  await assert.rejects(
    () =>
      SafeArchive.safeExtractZipArchive(bombZip, join(workDir, "zip-jszip"), {
        maxUncompressedBytes: 16 * 1024,
        forceJsZip: true,
      }),
    /超过上限/
  );

  const mergeDest = join(workDir, "merge-dest");
  await mkdir(mergeDest, { recursive: true });
  await writeFile(join(mergeDest, "keep.txt"), "keep-me", "utf8");
  await writeFile(join(mergeDest, "payload.bin"), "old", "utf8");
  await SafeArchive.safeExtractZipArchive(bombZip, mergeDest, { mergeIntoDest: true, forceJsZip: true });
  assert.equal(await readFile(join(mergeDest, "keep.txt"), "utf8"), "keep-me");
  assert.equal((await readFile(join(mergeDest, "payload.bin"))).byteLength, 64 * 1024);

  // R2-P2-12: SpeechInstaller stages both runtime packages before touching live runtime directories
  const nativePkg = resolvePlatformPackageName("darwin", "arm64")!;
  const jsSrc = join(workDir, "js-pkg", "package");
  await mkdir(jsSrc, { recursive: true });
  await writeFile(join(jsSrc, "sherpa-onnx.js"), "module.exports={v:'new'};");
  const jsTgzPath = join(workDir, "js.tgz");
  await execFileAsync("tar", ["-czf", jsTgzPath, "-C", join(workDir, "js-pkg"), "package"]);
  const jsTgzBuf = await readFile(jsTgzPath);
  const jsIntegrity = `sha512-${createHash("sha512").update(jsTgzBuf).digest("base64")}`;

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const host = `http://${req.headers.host}`;
    if (req.method === "HEAD") return void res.writeHead(200).end();
    if (req.url === `/npm/sherpa-onnx-node/${SHERPA_ONNX_VERSION}`) {
      return void res
        .writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify({ dist: { tarball: `${host}/js.tgz`, integrity: jsIntegrity } }));
    }
    if (req.url === "/js.tgz") return void res.writeHead(200).end(jsTgzBuf);
    res.writeHead(500).end("native-pkg-failure"); // Fail 2nd package (native binary) so upgrade aborts mid-way
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const port = (server.address() as { port: number }).port;
  const mockMirror = {
    id: "official" as const,
    label: "mock",
    npmBaseUrl: `http://127.0.0.1:${port}/npm`,
    hfBaseUrl: `http://127.0.0.1:${port}/hf`,
  };

  const upgrader = new SpeechInstaller(join(workDir, "speech-upgrade"), {
    platform: "darwin",
    arch: "arm64",
    officialMirror: mockMirror,
    cnMirror: mockMirror,
    modelFiles: [
      {
        id: "silero_vad",
        label: "VAD",
        fileName: "silero_vad.onnx",
        subdir: "vad",
        repoId: "r",
        sizeBytes: 3,
        sha256: createHash("sha256").update("vad").digest("hex"),
      },
    ],
  });
  const upPaths = upgrader.getPaths();
  await Promise.all([
    mkdir(upPaths.jsPackageDir, { recursive: true }),
    mkdir(upPaths.nativePackageDir!, { recursive: true }),
    mkdir(upPaths.vadDir, { recursive: true }),
  ]);
  await Promise.all([
    writeFile(join(upPaths.jsPackageDir, "sherpa-onnx.js"), "module.exports={v:'old-v1'};"),
    writeFile(join(upPaths.nativePackageDir!, "sherpa-onnx.node"), "old-v1-native"),
    writeFile(join(upPaths.vadDir, "silero_vad.onnx"), "vad"),
    writeSpeechManifest(upPaths.manifestPath, {
      runtimeVersion: "1.0.0-old",
      platformPackage: nativePkg,
      sourceLabel: "old",
    }),
  ]);

  assert.equal((await upgrader.install("official")).ok, false);
  assert.equal(
    await readFile(join(upPaths.jsPackageDir, "sherpa-onnx.js"), "utf8"),
    "module.exports={v:'old-v1'};"
  );
  assert.equal(await readFile(join(upPaths.nativePackageDir!, "sherpa-onnx.node"), "utf8"), "old-v1-native");
});

test("R2-P2-10 & R4-P2-09: MailClient parses UIDVALIDITY, resets sinceUid on rebuild, and decodes HTML entities single-pass without double decoding", async (t) => {
  assert.equal(
    MailClient.decodeHtmlEntitiesSinglePass(
      "&#20013;&#x6587; &quot;OK&quot; &apos;hi&apos; &#39;x&#39; &mdash;"
    ),
    "中文 \"OK\" 'hi' 'x' —"
  );
  assert.equal(MailClient.decodeHtmlEntitiesSinglePass("&#38;lt;script&#38;gt;"), "&lt;script&gt;");
  assert.equal(MailClient.decodeHtmlEntitiesSinglePass("&amp;quot;safe&amp;quot;"), "&quot;safe&quot;");

  const parsedHtmlMail = MailClient.parseRawMimeMessage(
    "Subject: Entity Test\r\nFrom: a@example.com\r\nTo: b@example.com\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<p>&#20013;&#x6587; &quot;Quote&quot; &#38;lt;raw&#38;gt;</p>"
  );
  assert.equal(parsedHtmlMail.textBody, '中文 "Quote" &lt;raw&gt;');
  assert.deepEqual(
    MailClient.parseImapSelectMetadata(["* 5 EXISTS", "* OK [UIDVALIDITY 987654] UIDs valid"]),
    {
      mailboxCount: 5,
      uidValidity: 987654,
    }
  );

  const searchCommandsSeen: string[] = [];
  const rawMsg =
    "Message-ID: <m1@example.com>\r\nSubject: After Rebuild\r\nFrom: sender@example.com\r\nTo: me@example.com\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nHello rebuilt inbox";
  const rawBytes = Buffer.byteLength(rawMsg, "utf8");

  const imapServer = createTcpServer((sock: Socket) => {
    sock.write("* OK IMAP4rev1 ready\r\n");
    let buf = "";
    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      while (buf.includes("\r\n")) {
        const idx = buf.indexOf("\r\n");
        const [tag, ...rest] = buf.slice(0, idx).split(" ");
        buf = buf.slice(idx + 2);
        const cmd = rest.join(" ");
        if (/^LOGIN\b/i.test(cmd)) sock.write(`${tag} OK LOGIN completed\r\n`);
        else if (/^SELECT INBOX$/i.test(cmd))
          sock.write(
            `* 1 EXISTS\r\n* OK [UIDVALIDITY 2002] UIDs valid\r\n${tag} OK [READ-WRITE] SELECT completed\r\n`
          );
        else if (/^UID SEARCH\b/i.test(cmd)) {
          searchCommandsSeen.push(cmd);
          sock.write(`* SEARCH 1\r\n${tag} OK SEARCH completed\r\n`);
        } else if (/^UID FETCH\b.*RFC822\.SIZE/i.test(cmd))
          sock.write(`* 1 FETCH (UID 1 RFC822.SIZE ${rawBytes})\r\n${tag} OK FETCH completed\r\n`);
        else if (/^UID FETCH\b.*BODY\.PEEK\[\]/i.test(cmd))
          sock.write(`* 1 FETCH (UID 1 BODY[] {${rawBytes}}\r\n${rawMsg})\r\n${tag} OK FETCH completed\r\n`);
        else if (/^LOGOUT$/i.test(cmd)) {
          sock.write(`* BYE\r\n${tag} OK LOGOUT completed\r\n`);
          sock.end();
        }
      }
    });
  });
  await new Promise<void>((r) => imapServer.listen(0, "127.0.0.1", r));
  t.after(() => imapServer.close());
  const imapPort = (imapServer.address() as { port: number }).port;

  const mailAcc = {
    id: "acc-1",
    name: "Local",
    preset: "custom" as const,
    email: "me@example.com",
    username: "me@example.com",
    password: "pw",
    hasPassword: true,
    imapHost: "127.0.0.1",
    imapPort,
    imapTls: false,
    smtpHost: "",
    smtpPort: 587,
    smtpTls: false,
    enabled: true,
  };
  const fetchRes = await MailClient.fetchRecentInboxMessages(mailAcc, {
    sinceUid: 500,
    expectedUidValidity: 1001,
    limit: 10,
  });
  assert.equal(fetchRes.uidValidity, 2002);
  assert.equal(fetchRes.uidValidityChanged, true);
  assert.equal(searchCommandsSeen[0], "UID SEARCH ALL");
  assert.equal(fetchRes.messages.length, 1);
  assert.equal(fetchRes.maxUid, 1);
});

test("R1-P3-04 & R2-P2-11: PluginAuthWindow timing-safe state & destroyed-parent safe dispose, GitHub CLI abort, MailOAuth close removes abort listener", {
  skip: process.platform === "win32",
}, async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), "veloom-b5-auth-"));
  t.after(() => rm(workDir, { recursive: true, force: true }).catch(() => {}));
  let destroyed = false;
  let focusListeners = 0;
  const fakeParent = {
    isDestroyed: () => destroyed,
    on: () => ++focusListeners,
    off: () => {
      if (destroyed) throw new Error("Object has been destroyed");
      focusListeners = Math.max(0, focusListeners - 1);
    },
  } as unknown as BrowserWindow;
  const manager = new PluginAuthWindowManager({
    showWindow: false,
    getParentWindow: () => fakeParent,
    fetchImpl: (async () => new Response("", { status: 200 })) as typeof fetch,
    saveMcpToken: async () => {},
    probeAuth: async (input) => ({ pluginKey: input.pluginKey, state: "needs_login", detail: "pending" }),
    onAuthChanged: () => {},
    openExternal: async () => {},
  });
  const webFlowRes = await manager.openLoginAndMonitor({
    pluginKey: "cli:test",
    title: "Test CLI",
    targetKind: "web_url",
    authUrl: "https://auth.example.test/login",
    openExternal: true,
  });
  assert.ok(webFlowRes.ok && focusListeners === 1);
  const extFlow1 = manager.beginExternalFlow("mail-oauth:gmail");
  const extFlow2 = manager.beginExternalFlow("mail-oauth:gmail");
  const extFlow3 = manager.beginExternalFlow("gh-cli:github");
  assert.ok(extFlow1.signal.aborted && !extFlow2.signal.aborted);
  destroyed = true;
  assert.doesNotThrow(() => manager.dispose());
  assert.ok(extFlow2.signal.aborted && extFlow3.signal.aborted);

  const authWinSrc = await readFile("apps/desktop/src/PluginAuthWindow.ts", "utf8");
  assert.match(authWinSrc, /timingSafeEqual\(a,\s*b\)/);
  assert.match(authWinSrc, /!safeStateEquals\(state,\s*url\.searchParams\.get\("state"\)\)/);

  const fakeGh = join(workDir, "gh");
  await writeFile(
    fakeGh,
    '#!/bin/sh\nif [ "$1" = "auth" ] && [ "$2" = "token" ]; then exit 1; fi\nsleep 30\n',
    { mode: 0o755 }
  );
  const ghAbort = new AbortController();
  setTimeout(() => ghAbort.abort(new Error("app quitting")), 80);
  const ghStart = Date.now();
  const ghSrv = {
    id: "gh-1",
    name: "GitHub",
    transport: "http" as const,
    url: "https://api.githubcopilot.com/mcp/",
    enabled: true,
    source: "user" as const,
  };
  const ghRes = await importLocalGithubCliTokenToMcp({
    mcpServerId: "gh-1",
    signal: ghAbort.signal,
    listMcpServersWithAuth: async () => [ghSrv],
    upsertMcpServer: async () => [],
    probeLocalCli: async () => ({ command: "gh", installed: true, cliPath: fakeGh, version: "2.0.0" }),
    getSearchDirs: () => [workDir],
    buildSpawnEnv: () => process.env,
    probeMcpAuth: async () => ({ pluginKey: "mcp:gh-1", state: "needs_login" }),
    onRevokeConnections: async () => {},
    openExternal: async () => {},
  });
  assert.ok(!ghRes.ok && Date.now() - ghStart < 3000);

  let addCount = 0;
  let removeCount = 0;
  const ctrl = new AbortController();
  const origAdd = ctrl.signal.addEventListener.bind(ctrl.signal);
  const origRemove = ctrl.signal.removeEventListener.bind(ctrl.signal);
  ctrl.signal.addEventListener = ((...a: Parameters<typeof origAdd>) => {
    addCount += 1;
    return origAdd(...a);
  }) as typeof origAdd;
  ctrl.signal.removeEventListener = ((...a: Parameters<typeof origRemove>) => {
    removeCount += 1;
    return origRemove(...a);
  }) as typeof origRemove;
  const listener = await listenMailOAuthCallback({ state: "st-1", label: "Gmail", signal: ctrl.signal });
  listener.close();
  assert.deepEqual([addCount, removeCount], [1, 1]);
  await assert.rejects(
    () =>
      runMailBrowserOAuthFlow({
        input: { preset: "gmail", clientId: "cid-1" },
        openExternal: async () => {
          throw new Error("blocked");
        },
        signal: ctrl.signal,
      }),
    /无法打开系统浏览器/
  );
});

test("R2-P3-02: PluginIconCache cleans failed .tmp without trashing, and LoomiExecution guards files.release() immediately after prepareFiles", async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), "veloom-b5-p3-"));
  t.after(() => rm(workDir, { recursive: true, force: true }).catch(() => {}));
  const iconSrc = await readFile("apps/desktop/src/PluginIconCache.ts", "utf8");
  assert.ok(
    iconSrc.includes("await rm(tmpPath, { force: true }).catch(() => {}); // iron-rule-3-allow: atomic-temp")
  );
  const blockedCacheFile = join(workDir, "not-a-dir");
  await writeFile(blockedCacheFile, "x");
  const tinyPng = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=",
    "base64"
  );
  const cache = new PluginIconCache({
    cacheDir: blockedCacheFile,
    fetchImpl: async () => new Response(tinyPng, { status: 200, headers: { "Content-Type": "image/png" } }),
    lookupImpl: async () => [{ address: "93.184.216.34" }],
    pinResolvedIp: false,
  });
  await cache.resolve(["https://example.com/icon.png"]).catch(() => {});
  const loomiSrc = await readFile("apps/desktop/src/LoomiExecution.ts", "utf8");
  assert.match(loomiSrc, /const files = await prepareFiles\(rt, project, r, popup, signal\);\r?\n\s*try \{/);
  assert.match(loomiSrc, /finally \{[\s\S]*files\.release\(\);/);
});
