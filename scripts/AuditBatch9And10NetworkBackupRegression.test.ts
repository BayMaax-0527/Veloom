import assert from "node:assert/strict";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { brotliCompressSync, gzipSync } from "node:zlib";
import { exportBackupBuffer, restoreBackupBuffer } from "../apps/desktop/src/BackupArchive.js";
import {
  type RunningCliInstallProcess,
  runInstallerSubprocess,
  terminateInstallerChildTree,
} from "../apps/desktop/src/CliInstallerProcess.js";
import { readComputerUsePolicy, upsertComputerUseAppRule } from "../apps/desktop/src/ComputerUseRuntime.js";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import { GoalDriver } from "../apps/desktop/src/GoalDriver.js";
import type { MainRuntime } from "../apps/desktop/src/MainRuntime.js";

const electronStubUrl =
  "data:text/javascript," +
  encodeURIComponent(`
    export const app = { getPath: () => "/tmp", getLocale: () => "zh-CN", isReady: () => true, isPackaged: false, setLoginItemSettings: () => {} };
    export const dialog = { showOpenDialog: async () => ({ canceled: true, filePaths: [] }), showSaveDialog: async () => ({ canceled: true }) };
    export const shell = { trashItem: async () => {}, openExternal: async () => {}, showItemInFolder: () => {} };
    export const net = { fetch: (...args) => globalThis.fetch(...args) };
    export const session = { defaultSession: { resolveProxy: async () => "DIRECT", setProxy: async () => {} }, fromPartition: () => ({ resolveProxy: async () => "DIRECT", setProxy: async () => {} }) };
    export const ipcMain = { handle: () => {}, removeHandler: () => {}, on: () => {}, once: () => {} };
    export const BrowserWindow = class { static getAllWindows() { return []; } isDestroyed() { return false; } };
    export const Notification = class { static isSupported() { return false; } show() {} };
    export const nativeTheme = { shouldUseDarkColors: false, themeSource: "system", on: () => {} };
    export const safeStorage = { isEncryptionAvailable: () => true, encryptString: (s) => Buffer.from(s, "utf8"), decryptString: (b) => Buffer.from(b).toString("utf8") };
    export const clipboard = { readText: () => "", writeText: () => {} };
    export const powerMonitor = { on: () => {} };
    export const systemPreferences = { isTrustedAccessibilityClient: () => true, getMediaAccessStatus: () => "granted" };
    export const webContents = { getAllWebContents: () => [] };
    export const protocol = { handle: () => {}, registerSchemesAsPrivileged: () => {} };
    export const nativeImage = { createFromPath: () => ({ isEmpty: () => true }), createFromBuffer: () => ({ isEmpty: () => true }) };
    export const ipcRenderer = { invoke: async () => null, on: () => {}, removeListener: () => {} };
    export const contextBridge = { exposeInMainWorld: () => {} };
    export const desktopCapturer = { getSources: async () => [] };
    export const screen = { getPrimaryDisplay: () => ({ workAreaSize: { width: 1440, height: 900 }, bounds: { x: 0, y: 0, width: 1440, height: 900 } }), getAllDisplays: () => [] };
    export const globalShortcut = { register: () => true, unregister: () => {}, isRegistered: () => false };
    export const Menu = {};
    export const Tray = {};
    export default { app, dialog, shell, net, session, ipcMain, BrowserWindow, Notification, nativeTheme, safeStorage, clipboard, powerMonitor, systemPreferences, webContents, protocol, nativeImage, ipcRenderer, contextBridge, desktopCapturer, screen, globalShortcut, Menu, Tray };
  `);

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "electron") {
      return { url: electronStubUrl, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
import {
  assertAllowedPublicWebPort,
  readBoundedNodeHttpResponse,
} from "../apps/desktop/src/PublicWebHttpStream.js";
import { parseTarVerboseDeclaredBytes } from "../apps/desktop/src/SafeArchiveExtract.js";
import { readScopedStructuredDocument } from "../apps/desktop/src/ScopedDocumentRead.js";
import { transcribeWithCloudApi } from "../apps/desktop/src/SpeechAudioFile.js";
import { decodeWavToPcm16Mono16k } from "../apps/desktop/src/SpeechManifest.js";
import { isContainedInside } from "../apps/desktop/src/StdioMcpPathResolver.js";
import { safeSearchHttpRequest, validateSearchEndpointTarget } from "../apps/desktop/src/WebSearchHttp.js";
import {
  buildWinUiaSelectedTextScript,
  evaluateWinExternalSelectionProbe,
  WIN_EXTERNAL_SELECTION_TIMEOUT_MS,
} from "../apps/desktop/src/WinExternalSelection.js";
import { fetchPublicWebPage, resolveSafePublicHttpTarget } from "../apps/desktop/src/WorkspaceToolsExtra.js";
import { prepareWindowsCommandInvocation } from "../apps/desktop/src/WorkspaceToolsCommand.js";
import {
  readPersonalSkillOp,
  savePersonalSkillOp,
  togglePersonalSkillOp,
} from "../packages/config-store/src/StorePersonalSkills.js";
import { moveToSystemTrash, WINDOWS_SILENT_RECYCLE_BIN_SCRIPT } from "../packages/shared/src/SafeTrash.js";
import { attachmentDedupKey, mergePromptAttachments } from "../packages/ui/src/components/ComposerHelpers.js";
import { buildScopedFileAttachment } from "../packages/ui/src/components/ScopedPreviewSelection.js";
import { isolatedRoot } from "./fixtures/CoreSamples.js";

function build24BitExtensibleWav(sampleRate: number, channels: number, frames: number): Buffer {
  const bytesPerSample = 3;
  const blockAlign = channels * bytesPerSample;
  const byteRate = sampleRate * blockAlign;
  const dataSize = frames * blockAlign;
  const fmtSize = 40;
  const buf = Buffer.alloc(12 + 8 + fmtSize + 8 + dataSize);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(buf.byteLength - 8, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(fmtSize, 16);
  buf.writeUInt16LE(0xfffe, 20); // WAVE_FORMAT_EXTENSIBLE
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(byteRate, 28);
  buf.writeUInt16LE(blockAlign, 32);
  buf.writeUInt16LE(24, 34);
  buf.writeUInt16LE(22, 36); // cbSize
  buf.writeUInt16LE(24, 38); // wValidBitsPerSample
  buf.writeUInt32LE(channels === 2 ? 0x3 : 0x4, 40); // dwChannelMask
  buf.writeUInt16LE(1, 44); // KSDATAFORMAT_SUBTYPE_PCM
  const dataTagPos = 20 + fmtSize;
  buf.write("data", dataTagPos, "ascii");
  buf.writeUInt32LE(dataSize, dataTagPos + 4);
  const pcmStart = dataTagPos + 8;
  for (let i = 0; i < frames; i += 1) {
    const val = Math.round(Math.sin(i * 0.1) * 2_000_000);
    for (let ch = 0; ch < channels; ch += 1) {
      const pos = pcmStart + (i * channels + ch) * 3;
      buf[pos] = val & 0xff;
      buf[pos + 1] = (val >> 8) & 0xff;
      buf[pos + 2] = (val >> 16) & 0xff;
    }
  }
  return buf;
}

test("AUD-54 & AUD-55: Fake-IP DoH verification works under active proxy & scheduled tasks, ports/MIME/gzip/br are enforced", async () => {
  const dohDns = {
    servers: () => ["223.5.5.5"],
    query: async (endpoint: URL) => ({
      Status: 0,
      TC: false,
      Question: { name: `${endpoint.searchParams.get("name")}.`, type: 1 },
      Answer: [{ name: `${endpoint.searchParams.get("name")}.`, type: 1, data: "93.184.216.34" }],
    }),
  };
  const fakeIpLookup = async () => [{ address: "198.18.0.42" }];
  const signal = new AbortController().signal;

  // 1) Proxy active + Fake-IP verifies via DoH for both web_fetch and web_search
  const target = await resolveSafePublicHttpTarget(
    "https://docs.veloom.org/guide",
    fakeIpLookup,
    true,
    signal,
    dohDns
  );
  assert.equal(target.url.hostname, "docs.veloom.org");
  assert.ok(target.pinnedAddress);

  const searchTarget = await validateSearchEndpointTarget(
    "https://api.search.brave.com/res/v1/web/search?q=veloom",
    { proxyActive: true, lookupImpl: fakeIpLookup, dnsOverride: dohDns },
    signal
  );
  assert.equal(searchTarget.url.hostname, "api.search.brave.com");

  const page = await fetchPublicWebPage({
    url: "https://docs.veloom.org/scheduled",
    pinResolvedIp: true,
    verifyProxyDns: true,
    resolveProxyActive: async () => true,
    lookupImpl: fakeIpLookup,
    dnsOverride: dohDns,
    fetchImpl: async () =>
      new Response("<html><title>Proxy TUN OK</title><body>Scheduled fetch ok</body></html>", {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      }),
  });
  assert.equal(page.title, "Proxy TUN OK");
  assert.match(page.text, /Scheduled fetch ok/);

  const searchResp = await safeSearchHttpRequest({
    url: "https://api.search.brave.com/res/v1/web/search?q=veloom",
    proxyActive: true,
    lookupImpl: fakeIpLookup,
    dnsOverride: dohDns,
    fetchImpl: async () => new Response('{"web":{"results":[]}}', { status: 200 }),
  });
  assert.equal(searchResp.status, 200);

  // 2) Restricted ports are blocked on resolveSafePublicHttpTarget
  for (const port of ["22", "81", "3306", "6379", "27017"]) {
    assert.throws(() => assertAllowedPublicWebPort(port), /受限端口/);
    await assert.rejects(
      resolveSafePublicHttpTarget(`https://docs.veloom.org:${port}/`, async () => [
        { address: "93.184.216.34" },
      ]),
      /受限端口/
    );
  }

  // 3) Gzip & Brotli decompression + pre-body Content-Type rejection on Node HTTP stream
  for (const [encoding, compress] of [
    ["gzip", (b: Buffer) => gzipSync(b)],
    ["br", (b: Buffer) => brotliCompressSync(b)],
  ] as const) {
    const stream = new PassThrough() as unknown as IncomingMessage & PassThrough;
    stream.statusCode = 200;
    stream.headers = { "content-type": "application/json", "content-encoding": encoding };
    const promise = readBoundedNodeHttpResponse(stream, 65_536);
    stream.end(compress(Buffer.from('{"hello":"compressed-world"}', "utf8")));
    const decoded = await promise;
    assert.equal(decoded.bodyText, '{"hello":"compressed-world"}');
  }

  const binStream = new PassThrough() as unknown as IncomingMessage & PassThrough;
  binStream.statusCode = 200;
  binStream.headers = { "content-type": "application/octet-stream" };
  await assert.rejects(
    readBoundedNodeHttpResponse(binStream, 2 * 1024 * 1024, (_st, hdrs) => {
      if (hdrs.get("content-type") === "application/octet-stream") {
        throw new Error("不支持的网页内容类型");
      }
    }),
    /不支持的网页内容类型/
  );
  assert.equal(binStream.destroyed, true);
});

test("AUD-57..60, AUD-82, AUD-83: cross-platform Windows cmd/trash, installer tree kill, 24-bit WAV, sparse TAR, UIA UTF-16 & case-insensitive MCP paths", async (t) => {
  const root = await isolatedRoot(t);

  // AUD-57: Windows multiline command invocation writes temp .cmd and moves to System Trash on cleanup
  const singleLine = await prepareWindowsCommandInvocation("echo hello", "C:\\Windows", root);
  assert.deepEqual(singleLine.args.slice(0, 3), ["/d", "/s", "/c"]);
  const multiLine = await prepareWindowsCommandInvocation("echo line1\necho line2", "C:\\Windows", root);
  assert.deepEqual(multiLine.args.slice(0, 2), ["/d", "/c"]);
  const cmdFile = multiLine.args[2]!;
  const cmdText = await readFile(cmdFile, "utf8");
  assert.match(cmdText, /^@echo off\r\n(?:[^\r\n]*chcp\.com 65001>nul\r\n)?echo line1\r\necho line2\r\n$/i);
  await multiLine.cleanup();
  await assert.rejects(stat(cmdFile), { code: "ENOENT" });

  // AUD-58: Silent SHFileOperationW script & trashing .veloom-trash itself without self-collision
  assert.doesNotMatch(WINDOWS_SILENT_RECYCLE_BIN_SCRIPT, /OnlyErrorDialogs/);
  assert.match(WINDOWS_SILENT_RECYCLE_BIN_SCRIPT, /SHFileOperationW/);
  assert.match(WINDOWS_SILENT_RECYCLE_BIN_SCRIPT, /0x0454/);
  const nestedTrash = join(root, "mountA", ".veloom-trash");
  await mkdir(nestedTrash, { recursive: true });
  await writeFile(join(nestedTrash, "stale.txt"), "x", "utf8");
  const prevTrashEnv = process.env.VELOOM_TRASH_DIR;
  delete process.env.VELOOM_TRASH_DIR;
  try {
    const moved = await moveToSystemTrash(nestedTrash);
    assert.equal(moved, true);
    await assert.rejects(stat(nestedTrash), { code: "ENOENT" });
  } finally {
    if (prevTrashEnv !== undefined) process.env.VELOOM_TRASH_DIR = prevTrashEnv;
  }

  // AUD-59: Installer subprocess tree termination & CliAuthPty SIGKILL escalation
  const entry: RunningCliInstallProcess = {
    abortController: new AbortController(),
    canceled: false,
  };
  const runPromise = runInstallerSubprocess({
    providerId: "codex",
    entry,
    command: process.execPath,
    args: ["-e", "setInterval(() => {}, 1000)"],
    env: {},
    onEvent: () => {},
  });
  await new Promise((r) => setTimeout(r, 80));
  entry.canceled = true;
  terminateInstallerChildTree(entry.child, 100);
  await assert.rejects(runPromise, /已取消安装/);
  const ptySrc = await readFile(join(process.cwd(), "apps/desktop/src/CliAuthPty.ts"), "utf8");
  assert.match(ptySrc, /os\.killpg\(pid,\s*signal\.SIGKILL\)/);

  // AUD-60: 24-bit WAVE_FORMAT_EXTENSIBLE stereo 48kHz WAV decode + custom headers + cloud downsample
  const wav24 = build24BitExtensibleWav(48_000, 2, 48_000); // 1s stereo 24-bit = 288 KB
  const decodedWav = decodeWavToPcm16Mono16k(wav24);
  assert.ok(decodedWav);
  assert.equal(decodedWav.sampleRate, 16_000);
  assert.equal(decodedWav.pcm16.length, 16_000);

  let seenCustomHeader = "";
  let uploadedBytes = 0;
  const txText = await transcribeWithCloudApi({
    profile: {
      protocol: "openai-compatible",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-test",
      headers: { "X-Custom-Gateway": "veloom-enterprise" },
      defaultModel: "whisper-1",
    },
    wavBuffer: wav24,
    language: "zh",
    maxChunkSec: 5, // maxWavBytes = 5 * 16000 * 2 + 44 = 160044 < 288068, while duration 1s <= 5s!
    fetchImpl: async (_input, init) => {
      const hdrs = new Headers(init?.headers);
      seenCustomHeader = hdrs.get("x-custom-gateway") ?? "";
      const form = init?.body as FormData;
      const file = form.get("file") as Blob;
      uploadedBytes = file.size;
      return new Response(JSON.stringify({ text: "downsampled ok" }), { status: 200 });
    },
  });
  assert.equal(txText, "downsampled ok");
  assert.equal(seenCustomHeader, "veloom-enterprise");
  assert.ok(
    uploadedBytes > 0 && uploadedBytes < 40_000,
    `Expected downsampled ~32KB WAV, got ${uploadedBytes}`
  );

  // AUD-82 & AUD-83: Sparse TAR declared bytes, Windows UIA timeout/surrogate safety, case-insensitive MCP containment
  const sparseBytes = parseTarVerboseDeclaredBytes(
    "Srw-r--r-- user/group 734003200 2026-12-26 03:03 giant-sparse.bin\n"
  );
  assert.equal(sparseBytes, 734_003_200);
  assert.equal(WIN_EXTERNAL_SELECTION_TIMEOUT_MS, 3000);
  assert.match(buildWinUiaSelectedTextScript(100), /IsHighSurrogate/);
  const surrogateProbe = evaluateWinExternalSelectionProbe(
    {
      status: "ok",
      processName: "notepad",
      pid: 4242,
      selectedText: `hello ${"\uD83D\uDE80"}\uD83D`,
    },
    { epoch: 1, selfPid: 9999 }
  );
  assert.equal(surrogateProbe.snapshot?.text, "hello \uD83D\uDE80");
  assert.equal(isContainedInside("/Users/Alice/Plugins", "/users/alice/plugins/tool/bin", "darwin"), true);
  assert.equal(isContainedInside("/Users/Alice/Plugins", "/users/alice/plugins/tool/bin", "linux"), false);
  assert.equal(
    isContainedInside("C:\\Users\\Alice\\Plugins", "c:\\users\\alice\\plugins\\tool\\bin", "win32"),
    true
  );
  assert.equal(
    isContainedInside("C:\\Users\\Alice\\Plugins", "d:\\users\\alice\\plugins\\tool\\bin", "win32"),
    false
  );
});

test("AUD-48..52: project rebind teardown, personal skills collision/encrypted/obsolete routing, CUA policy backup, usage remap & restore quiesce", async (t) => {
  const { quiesceProjectRuntimeForRebind } = await import("../apps/desktop/src/MainIpcSessionLifecycle.js");
  const { quiesceRuntimeForBackupRestore } = await import("../apps/desktop/src/BackupIpc.js");
  const { ComputerUseMonitorHub } = await import("../apps/desktop/src/ComputerUseMonitorHub.js");
  const root = await isolatedRoot(t);

  // AUD-48: quiesceProjectRuntimeForRebind tears down active turns, schedules, jobs, subagents, sidechats, terminals, and windows
  const calls: string[] = [];
  const srcDir = join(root, "proj-old");
  await mkdir(srcDir, { recursive: true });
  const rebindDb = new VeloomDatabase(join(root, "rebind", "veloom.sqlite"));
  const proj = rebindDb.upsertProject("RebindProj", srcDir);
  const sess = rebindDb.createSession(proj.id, "codex", "Active Rebind Session");
  const sched = rebindDb.upsertScheduledTask({
    name: "Hourly",
    projectId: proj.id,
    enabled: true,
    cron: "0 * * * *",
    providerId: "codex",
    prompt: "check",
  });
  const abortCtrl = new AbortController();
  const fakeRebindRt = {
    dataDir: join(root, "rebind"),
    db: rebindDb,
    scheduler: {
      cancel: async (id: string) => {
        calls.push(`sched:${id}`);
      },
    },
    goalDriver: {
      cancelPendingRound: (sid: string) => {
        calls.push(`goal:${sid}`);
      },
      disposeSession: (sid: string) => {
        calls.push(`goalDispose:${sid}`);
      },
    },
    turnInboxes: new Map([[sess.id, { clear: () => calls.push(`inbox:${sess.id}`) }]]),
    activeTurns: new Map([
      [
        sess.id,
        {
          abort: (err: Error) => {
            abortCtrl.abort(err);
            fakeRebindRt.activeTurns.delete(sess.id);
            calls.push(`abort:${sess.id}`);
          },
        },
      ],
    ]),
    pendingPermissions: new Map(),
    pendingElicitations: new Map(),
    liveSessions: new Map(),
    subagents: {
      disposeSession: async (sid: string) => {
        calls.push(`subagent:${sid}`);
      },
    },
    sidechatService: {
      disposeSession: async (sid: string) => {
        calls.push(`sidechat:${sid}`);
      },
    },
    jobRegistry: {
      disposeSession: async (sid: string) => {
        calls.push(`jobs:${sid}`);
      },
    },
    apiSessionApprovedPermissions: new Map([[sess.id, new Set(["edit::a"])]]),
    webSearchGrants: {
      revokeSession: (sid: string) => {
        calls.push(`webgrant:${sid}`);
      },
    },
    browserBridge: {
      clearSession: (sid: string) => {
        calls.push(`browser:${sid}`);
      },
    },
    cuaKillSwitchTrippedSessions: new Set([sess.id]),
    sessionRevisions: new Map<string, number>(),
    terminalManager: {
      disposeProject: (p: string) => {
        calls.push(`term:${p}`);
      },
    },
    workbenchHub: {
      closeWindowsForProject: (pid: string) => {
        calls.push(`wb:${pid}`);
      },
    },
  } as unknown as MainRuntime;

  await quiesceProjectRuntimeForRebind(fakeRebindRt, proj.id, srcDir);
  rebindDb.close();
  for (const expected of [
    `sched:${sched.id}`,
    `goal:${sess.id}`,
    `inbox:${sess.id}`,
    `abort:${sess.id}`,
    `subagent:${sess.id}`,
    `sidechat:${sess.id}`,
    `jobs:${sess.id}`,
    `webgrant:${sess.id}`,
    `browser:${sess.id}`,
    `term:${srcDir}`,
    `wb:${proj.id}`,
  ]) {
    assert.ok(calls.includes(expected), `Missing teardown call ${expected}`);
  }
  assert.equal(fakeRebindRt.apiSessionApprovedPermissions.has(sess.id), false);
  assert.equal(fakeRebindRt.cuaKillSwitchTrippedSessions?.has(sess.id), false);

  // AUD-49, AUD-50, AUD-51: Same-kind personal skill slug collision + encrypted local disabled skill preservation + CUA policy round-trip
  const profileA = join(root, "profileA");
  const profileB = join(root, "profileB");
  const skillCtx = (dir: string) => ({
    configDir: join(dir, "config"),
    serialize: <T>(fn: () => Promise<T>) => fn(),
  });
  const skillA = await savePersonalSkillOp(skillCtx(profileA), {
    name: "Weekly Report",
    description: "Profile A",
    body: "Body from Profile A",
  });
  await upsertComputerUseAppRule(profileA, "Google Chrome", "always_allow");
  await upsertComputerUseAppRule(profileA, "Terminal", "always_deny");

  const skillB = await savePersonalSkillOp(skillCtx(profileB), {
    name: "Weekly Report",
    description: "Profile B",
    body: "Body from Profile B",
  });
  const disabledLocal = await savePersonalSkillOp(skillCtx(profileB), {
    name: "Local Disabled Only",
    description: "Keep disabled",
    body: "Should stay disabled",
  });
  await togglePersonalSkillOp(skillCtx(profileB), disabledLocal.id, false);
  assert.equal(skillA.slug, skillB.slug);

  const encArchive = await exportBackupBuffer({
    dataDir: profileA,
    encrypted: true,
    passphrase: "correct-horse-battery-staple",
  });
  const encRes = await restoreBackupBuffer({
    dataDir: profileB,
    zipBuffer: encArchive.buffer,
    passphrase: "correct-horse-battery-staple",
  });
  assert.equal(encRes.ok, true, encRes.error);

  const restoredA = await readPersonalSkillOp(join(profileB, "config"), skillA.id);
  const preservedB = await readPersonalSkillOp(join(profileB, "config"), skillB.id);
  const preservedDisabled = await readPersonalSkillOp(join(profileB, "config"), disabledLocal.id);
  assert.equal(restoredA.body, "Body from Profile A");
  assert.equal(preservedB.body, "Body from Profile B");
  assert.notEqual(restoredA.skill.slug, preservedB.skill.slug);
  assert.equal(preservedDisabled.skill.enabled, false);

  const restoredCua = await readComputerUsePolicy(profileB);
  assert.equal(restoredCua.appRules.find((r) => r.appKey === "google chrome")?.decision, "always_allow");
  assert.equal(restoredCua.appRules.find((r) => r.appKey === "terminal")?.decision, "always_deny");

  // Sanitized backup strips incoming always_allow while preserving always_deny
  const sanitizedArchive = await exportBackupBuffer({ dataDir: profileA });
  const profileC = join(root, "profileC");
  const sanRes = await restoreBackupBuffer({ dataDir: profileC, zipBuffer: sanitizedArchive.buffer });
  assert.equal(sanRes.ok, true, sanRes.error);
  const sanCua = await readComputerUsePolicy(profileC);
  assert.equal(
    sanCua.appRules.find((r) => r.appKey === "google chrome"),
    undefined
  );
  assert.equal(sanCua.appRules.find((r) => r.appKey === "terminal")?.decision, "always_deny");

  // AUD-52: Project backup cross-directory restore remaps usage_events/usage_breakdowns, clears running_state, preserves unredacted local title
  const projSrcData = join(root, "projSrcData");
  const ws1 = join(root, "ws1");
  const ws2 = join(root, "ws2");
  await mkdir(ws1, { recursive: true });
  await mkdir(ws2, { recursive: true });
  const db1 = new VeloomDatabase(join(projSrcData, "veloom.sqlite"));
  const p1 = db1.upsertProject("WS1", ws1);
  const s1 = db1.createSession(p1.id, "api:openai", "Secret Token sk-1234567890abcdefghijklmnop Title");
  db1.updateSessionConfig(s1.id, { loomReferenceEnabled: true });
  db1.getRawDatabase().prepare("UPDATE sessions SET running_state = 'running' WHERE id = ?").run(s1.id);
  db1.recordUsageEvent({
    sessionId: s1.id,
    projectId: p1.id,
    providerId: "api:openai",
    modelId: "gpt-5.4",
    source: "chat",
    tokensReported: true,
    inputTokens: 120,
    outputTokens: 80,
    totalTokens: 200,
    contextUsed: 200,
    contextSize: 128_000,
    costsByCurrency: { USD: 0.01, CNY: 0.07 },
  });
  const projExport = await exportBackupBuffer({
    dataDir: projSrcData,
    scope: "project",
    projectId: p1.id,
  });

  // Restore into same DB under a second directory ws2: usage_events & usage_breakdowns must NOT collide/drop!
  db1.close();
  const crossRestore = await restoreBackupBuffer({
    dataDir: projSrcData,
    zipBuffer: projExport.buffer,
    targetProjectPath: ws2,
  });
  assert.equal(crossRestore.ok, true, crossRestore.error);

  // Also restore sanitized global backup over same DB: local unredacted title must not be overwritten with redacted title, and running_state cleared
  const globalSanitized = await exportBackupBuffer({
    dataDir: projSrcData,
    conversationScope: "all",
  });
  const sameRestore = await restoreBackupBuffer({
    dataDir: projSrcData,
    zipBuffer: globalSanitized.buffer,
  });
  assert.equal(sameRestore.ok, true, sameRestore.error);

  const verifyDb = new VeloomDatabase(join(projSrcData, "veloom.sqlite"));
  try {
    const raw = verifyDb.getRawDatabase();
    const usageCount = (raw.prepare("SELECT COUNT(*) AS c FROM usage_events").get() as { c: number }).c;
    const breakdownCount = (raw.prepare("SELECT COUNT(*) AS c FROM usage_breakdowns").get() as { c: number })
      .c;
    assert.equal(usageCount, 2);
    assert.equal(breakdownCount, 2);
    const runningRows = raw
      .prepare("SELECT running_state FROM sessions WHERE running_state IS NOT NULL")
      .all();
    assert.equal(runningRows.length, 0);
    const origSess = verifyDb.getSession(s1.id);
    assert.match(origSess?.title ?? "", /sk-1234567890abcdefghijklmnop/);
  } finally {
    verifyDb.close();
  }

  // GoalDriver.disposeAll preserves restart state while quiesceRuntimeForBackupRestore retires active replication goals
  const retired: Array<[string, string]> = [];
  const persistedGoals = new Map<string, Record<string, unknown> | null>();
  const gd = new GoalDriver({
    getPersistedGoal: (sid) => persistedGoals.get(sid),
    setPersistedGoal: (sid, g) => {
      persistedGoals.set(sid, g);
    },
    onGoalRetired: (sid, runId) => retired.push([sid, runId]),
  });
  const createdGoal = gd.createGoal("sess-rep", "Replicate report", 4, {
    replication: { mode: "replicate", inputMessageId: "m1" },
  });
  assert.equal(createdGoal.ok, true);

  let speechCancelled = false;
  let revokedAppKey = "";
  const hub = new ComputerUseMonitorHub(
    { mainWindow: null } as unknown as MainRuntime,
    {
      setCallbacks: () => {},
      updateBarState: () => {},
    } as never,
    async (k) => {
      revokedAppKey = k;
    }
  );
  hub.onAuthResolved("sess-1", "finder", "Finder", true, "session");
  assert.equal(hub.getSnapshot().sessionGrants.length, 1);

  const { registerComputerUseMonitorHub } = await import("../apps/desktop/src/ComputerUseApprovalBridge.js");
  const quiesceRt = {
    goalDriver: gd,
    cuaKillSwitchTrippedSessions: new Set(["sess-1"]),
    speechService: {
      cancelActiveSessions: async () => {
        speechCancelled = true;
      },
    },
  } as unknown as MainRuntime;
  registerComputerUseMonitorHub(quiesceRt, hub);
  await quiesceRuntimeForBackupRestore(quiesceRt);
  assert.deepEqual(retired, [["sess-rep", createdGoal.goal!.id]]);
  assert.equal(speechCancelled, true);
  assert.equal(hub.getSnapshot().sessionGrants.length, 0);
  assert.equal(revokedAppKey, "finder");
  assert.equal(quiesceRt.cuaKillSwitchTrippedSessions?.size, 0);
});

test("AUD-68 & AUD-69: attachmentDedupKey preserves distinct scoped selections and .vchart excerpt scope reads cleanly", async (t) => {
  const root = await isolatedRoot(t);
  const pdfEntry = {
    name: "Q4Report.pdf",
    path: join(root, "Q4Report.pdf"),
    relativePath: "Q4Report.pdf",
  };
  const page2 = buildScopedFileAttachment(pdfEntry, {
    kind: "pdf",
    startPage: 2,
    endPage: 2,
    label: "Page 2",
  });
  const page9 = buildScopedFileAttachment(pdfEntry, {
    kind: "pdf",
    startPage: 9,
    endPage: 9,
    label: "Page 9",
  });
  const page2Dup = buildScopedFileAttachment(pdfEntry, {
    kind: "pdf",
    startPage: 2,
    endPage: 2,
    label: "Page 2",
  });

  assert.notEqual(attachmentDedupKey(page2), attachmentDedupKey(page9));
  assert.equal(attachmentDedupKey(page2), attachmentDedupKey(page2Dup));

  const merged = mergePromptAttachments([page2], [page9, page2Dup]);
  assert.equal(merged.nextAttachments.length, 2);
  assert.equal(merged.added.length, 1);
  assert.equal(merged.added[0]?.docScope?.startPage, 9);

  // MindMap nodeIds branches on the same .vmap file
  const branchA = {
    id: "file:a#1",
    kind: "file" as const,
    name: "Plan.vmap",
    path: "/w/Plan.vmap",
    nodeIds: ["n1"],
  };
  const branchB = {
    id: "file:a#2",
    kind: "file" as const,
    name: "Plan.vmap",
    path: "/w/Plan.vmap",
    nodeIds: ["n2"],
  };
  assert.notEqual(attachmentDedupKey(branchA), attachmentDedupKey(branchB));

  // AUD-69: .vchart scoped chart hotspot attachment carries excerpt and readScopedStructuredDocument returns excerpt
  const chartPath = join(root, "Revenue.vchart");
  await writeFile(
    chartPath,
    JSON.stringify({ type: "bar", title: "Revenue", series: [{ name: "Q4", data: [120, 180] }] }),
    "utf8"
  );
  const chartAtt = buildScopedFileAttachment(
    { name: "Revenue.vchart", path: chartPath, relativePath: "Revenue.vchart" },
    { kind: "text", excerpt: "Series Q4 -> 180 (+50%)", label: "Series Q4 -> 180 (+50%)" }
  );
  assert.equal(chartAtt.docScope?.excerpt, "Series Q4 -> 180 (+50%)");
  const scopedChartRead = await readScopedStructuredDocument({
    filePath: chartPath,
    scope: chartAtt.docScope!,
  });
  assert.equal(scopedChartRead.text, "Series Q4 -> 180 (+50%)");
});
