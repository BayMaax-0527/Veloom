import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  SPEECH_EVENT_CANCELLED,
  SPEECH_EVENT_PREEMPTED,
  SpeechService,
} from "../apps/desktop/src/SpeechService.js";
import { resolveProjectPath } from "../packages/shared/src/ProjectFiles.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import { isBlockedSensitiveHostPath } from "../packages/shared/src/SecurityRules.js";
import type { SpeechSessionEvent } from "../packages/shared/src/Types.js";

async function makeTempDir(prefix: string): Promise<string> {
  return realpath(await mkdtemp(join(tmpdir(), prefix)));
}

async function waitForCondition(check: () => boolean, timeoutMs = 4000, stepMs = 20): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  throw new Error(`Condition timed out after ${timeoutMs}ms`);
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("R2-P1-08: Personal workspace under dataDir allows Markdown dictation WAV while blocking internal dataDir & sensitive files", async () => {
  const dataDir = await makeTempDir("veloom-b2-speech-p108-");
  try {
    const personalDir = join(dataDir, "personal-workspace");
    const draftsDir = join(dataDir, "drafts");
    await mkdir(join(personalDir, "notes", ".assets"), { recursive: true });
    await mkdir(draftsDir, { recursive: true });

    const wavInPersonal = join(personalDir, "notes", ".assets", "standup.wav");
    const resolvedTarget = await resolveProjectPath(personalDir, wavInPersonal, true);

    // Without allowedDataSubdirs, SecurityRules blocks default personal-workspace (the R2-P1-08 regression)
    const withoutAllow = isBlockedSensitiveHostPath({
      realTargetPath: resolvedTarget,
      dataDir,
      protectedFilePatterns: [".env", "*.key"],
    });
    assert.equal(withoutAllow.blocked, true);

    // With allowedDataSubdirs: [verifiedRoot] (as SpeechIpc now passes), personal-workspace WAV is allowed
    const withAllow = isBlockedSensitiveHostPath({
      realTargetPath: resolvedTarget,
      dataDir,
      allowedDataSubdirs: [personalDir],
      protectedFilePatterns: [".env", "*.key"],
    });
    assert.equal(withAllow.blocked, false);

    // Sibling path inside dataDir outside personal-workspace must remain blocked
    const siblingBlocked = isBlockedSensitiveHostPath({
      realTargetPath: join(draftsDir, "secret.wav"),
      dataDir,
      allowedDataSubdirs: [personalDir],
      protectedFilePatterns: [".env", "*.key"],
    });
    assert.equal(siblingBlocked.blocked, true);

    // Sensitive filename inside personal-workspace must remain blocked
    const blockedEnv = isBlockedSensitiveHostPath({
      realTargetPath: join(personalDir, ".env"),
      dataDir,
      allowedDataSubdirs: [personalDir],
      protectedFilePatterns: [".env", "*.key"],
    });
    assert.equal(blockedEnv.blocked, true);

    // Verify SpeechIpc wires allowedDataSubdirs: [verifiedRoot] and enforces .wav extension
    const speechIpcSrc = await readFile("apps/desktop/src/SpeechIpc.ts", "utf8");
    assert.match(
      speechIpcSrc,
      /isBlockedSensitiveHostPath\(\{[\s\S]*realTargetPath:\s*safeTarget,[\s\S]*dataDir:\s*rt\.dataDir,[\s\S]*allowedDataSubdirs:\s*\[verifiedRoot\],/
    );
    assert.match(speechIpcSrc, /extname\(safeTarget\)\.toLowerCase\(\)\s*!==\s*"\.wav"/);
  } finally {
    await moveToSystemTrash(dataDir).catch(() => {});
  }
});

test("R2-P1-13(a): SpeechWorker crash interrupts active local session, emits error event, and recovers on next session", async () => {
  const dir = await makeTempDir("veloom-b2-speech-crash-");
  const fakeWorkerPath = join(dir, "fake-speech-worker.cjs");
  await writeFile(
    fakeWorkerPath,
    [
      'const readline = require("node:readline");',
      "const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });",
      "let activeSid = null;",
      'rl.on("line", (line) => {',
      "  const msg = JSON.parse(line);",
      '  if (msg.type === "init") {',
      '    process.stdout.write(JSON.stringify({ type: "response", id: msg.id, ok: true, pid: process.pid }) + "\\n");',
      '  } else if (msg.type === "start_session") {',
      "    activeSid = msg.sessionId;",
      '    process.stdout.write(JSON.stringify({ type: "response", id: msg.id, ok: true }) + "\\n");',
      '  } else if (msg.type === "audio_chunk") {',
      '    if (msg.pcm16Base64 === "CRASH_NOW") {',
      '      process.stderr.write("simulated onnx crash\\n");',
      "      process.exit(1);",
      "    }",
      '  } else if (msg.type === "finish_session") {',
      '    process.stdout.write(JSON.stringify({ type: "response", id: msg.id, ok: true, text: activeSid ? "recovered ok" : "", emittedSegments: false }) + "\\n");',
      "    activeSid = null;",
      "  }",
      "});",
    ].join("\n"),
    "utf8"
  );

  const events: SpeechSessionEvent[] = [];
  const svc = new SpeechService({
    appRoot: dir,
    dataDir: dir,
    fetchImpl: fetch,
    workerScriptPath: fakeWorkerPath,
    getPreferences: () => ({
      engine: "local_sensevoice",
      modelTier: "paraformer_zh_en",
      downloadSource: "auto",
      language: "auto",
      inputDeviceId: null,
      cloudProfileId: null,
      cloudModel: "",
      injectLoomGlossary: false,
    }),
    listApiProfiles: async () => [],
    emitInstallProgress: () => {},
    emitSessionEvent: (evt) => events.push(evt),
  });
  svc.installer.isTierReady = async () => true;
  svc.installer.isReady = async () => true;

  try {
    const s1 = await svc.startSession({ engine: "local_sensevoice" });
    assert.equal(s1.ok, true, s1.error);
    assert.ok(s1.sessionId);

    // Trigger crash #1 during active dictation
    assert.equal(svc.pushAudioChunk(s1.sessionId, "CRASH_NOW").ok, true);
    await waitForCondition(() => events.some((e) => e.type === "error" && e.sessionId === s1.sessionId));

    const errEvt = events.find((e) => e.type === "error" && e.sessionId === s1.sessionId);
    assert.ok(errEvt && errEvt.type === "error");
    assert.match(errEvt.error, /异常中断|熔断/);

    // Subsequent chunks for crashed session must be rejected (no silent drop in restarted worker)
    assert.equal(svc.pushAudioChunk(s1.sessionId, "AAAA").ok, false);
    assert.equal(svc.getWorkerHealth().circuitOpen, false);

    // Next session recovers cleanly on a fresh worker with start_session sent
    const s2 = await svc.startSession({ engine: "local_sensevoice" });
    assert.equal(s2.ok, true, s2.error);
    assert.ok(s2.sessionId);
    const stop2 = await svc.stopSession(s2.sessionId);
    assert.equal(stop2.ok, true, stop2.error);
    assert.equal(stop2.text, "recovered ok");
  } finally {
    svc.dispose();
    await moveToSystemTrash(dir).catch(() => {});
  }
});

test("R2-P1-13(b) & R2-P1-15: cancelSession trashes non-empty WAV and preemption emits cancelled/preempted event", async () => {
  const dir = await makeTempDir("veloom-b2-speech-preempt-");
  const events: SpeechSessionEvent[] = [];
  const svc = new SpeechService({
    appRoot: dir,
    dataDir: dir,
    fetchImpl: fetch,
    getPreferences: () => ({
      engine: "cloud_api",
      downloadSource: "auto",
      language: "auto",
      inputDeviceId: null,
      cloudProfileId: "cloud-1",
      cloudModel: "whisper-1",
      injectLoomGlossary: false,
    }),
    listApiProfiles: async () => [
      {
        id: "cloud-1",
        name: "Test Cloud",
        protocol: "openai-compatible",
        baseUrl: "https://api.example.test/v1",
        apiKey: "sk-test",
        defaultModel: "whisper-1",
        models: [],
        enabled: true,
      },
    ],
    emitInstallProgress: () => {},
    emitSessionEvent: (evt) => events.push(evt),
  });

  try {
    const denied = await svc.transcribeAudioFile(join(dir, "offline.wav"), { offlineOnly: true });
    assert.equal(denied.ok, false);
    assert.match(denied.error ?? "", /仅允许本机/);
    // 1. Non-empty WAV is unconditionally trashed on explicit cancelSession
    const wav1 = join(dir, ".assets", "cancel-me.wav");
    const s1 = await svc.startSession({
      engine: "cloud_api",
      projectRoot: dir,
      recordAudioPath: wav1,
    });
    assert.equal(s1.ok, true, s1.error);
    assert.ok(s1.sessionId);
    const pcmChunk = Buffer.alloc(6400, 1).toString("base64");
    assert.equal(svc.pushAudioChunk(s1.sessionId, pcmChunk).ok, true);
    await svc.cancelSession(s1.sessionId);

    await assert.rejects(() => stat(wav1), /ENOENT/);
    assert.ok(
      events.some(
        (e) => e.type === "status" && e.sessionId === s1.sessionId && e.message === SPEECH_EVENT_CANCELLED
      )
    );

    // 2. Starting session #2 preempts session #1, trashes #1's non-empty WAV, and emits preempted event
    const wav2 = join(dir, ".assets", "preempted.wav");
    const s2 = await svc.startSession({
      engine: "cloud_api",
      projectRoot: dir,
      recordAudioPath: wav2,
    });
    assert.equal(s2.ok, true);
    assert.ok(s2.sessionId);
    assert.equal(svc.pushAudioChunk(s2.sessionId, pcmChunk).ok, true);

    const s3 = await svc.startSession({ engine: "cloud_api" });
    assert.equal(s3.ok, true);
    assert.ok(s3.sessionId);

    await assert.rejects(() => stat(wav2), /ENOENT/);
    assert.ok(
      events.some(
        (e) => e.type === "status" && e.sessionId === s2.sessionId && e.message === SPEECH_EVENT_PREEMPTED
      )
    );
    assert.equal(svc.pushAudioChunk(s2.sessionId, pcmChunk).ok, false);
    assert.equal(svc.pushAudioChunk(s3.sessionId, pcmChunk).ok, true);
    await svc.cancelSession(s3.sessionId);
  } finally {
    svc.dispose();
    await moveToSystemTrash(dir).catch(() => {});
  }
});

test("R2-P1-13(d): disposeWorker escalates SIGTERM to SIGKILL when worker ignores SIGTERM", async () => {
  const dir = await makeTempDir("veloom-b2-speech-sigkill-");
  const pidFile = join(dir, "worker.pid");
  const stubbornWorker = join(dir, "stubborn-worker.cjs");
  await writeFile(
    stubbornWorker,
    [
      'const fs = require("node:fs");',
      'const readline = require("node:readline");',
      `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
      'process.on("SIGTERM", () => {});',
      "const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });",
      'rl.on("line", (line) => {',
      "  const msg = JSON.parse(line);",
      '  if (msg.type === "init" || msg.type === "start_session") {',
      '    process.stdout.write(JSON.stringify({ type: "response", id: msg.id, ok: true }) + "\\n");',
      "  }",
      "});",
      "setInterval(() => {}, 1000);",
    ].join("\n"),
    "utf8"
  );

  const svc = new SpeechService({
    appRoot: dir,
    dataDir: dir,
    fetchImpl: fetch,
    workerScriptPath: stubbornWorker,
    forceKillTimeoutMs: 60,
    getPreferences: () => ({
      engine: "local_sensevoice",
      modelTier: "paraformer_zh_en",
      downloadSource: "auto",
      language: "auto",
      inputDeviceId: null,
      cloudProfileId: null,
      cloudModel: "",
      injectLoomGlossary: false,
    }),
    listApiProfiles: async () => [],
    emitInstallProgress: () => {},
    emitSessionEvent: () => {},
  });
  svc.installer.isTierReady = async () => true;
  svc.installer.isReady = async () => true;

  try {
    const res = await svc.startSession({ engine: "local_sensevoice" });
    assert.equal(res.ok, true, res.error);
    const pid = Number.parseInt((await readFile(pidFile, "utf8")).trim(), 10);
    assert.ok(Number.isFinite(pid) && pid > 0);
    assert.equal(isPidAlive(pid), true);

    svc.dispose();
    await waitForCondition(() => !isPidAlive(pid), 2000, 25);
    assert.equal(isPidAlive(pid), false);
  } finally {
    svc.dispose();
    await moveToSystemTrash(dir).catch(() => {});
  }
});

test("R2-P1-13(c): LoomiPopup hide/close/reload hooks cancel active Loomi speech session and clear loomiPopupRecording", async () => {
  const [popupSrc, speechIpcSrc] = await Promise.all([
    readFile("apps/desktop/src/LoomiPopup.ts", "utf8"),
    readFile("apps/desktop/src/SpeechIpc.ts", "utf8"),
  ]);

  assert.match(popupSrc, /import \{ cancelLoomiPopupSpeechSession \} from "\.\/SpeechIpc\.js"/);
  assert.match(popupSrc, /"veloom:loomi:hide"[\s\S]*cancelLoomiPopupSpeechSession\(rt\)/);
  assert.match(popupSrc, /"veloom:loomi:open"[\s\S]*cancelLoomiPopupSpeechSession\(rt\)/);
  assert.match(popupSrc, /win\.on\("hide",\s*\(\)\s*=>\s*\{[\s\S]*cancelLoomiPopupSpeechSession\(rt\)/);
  assert.match(popupSrc, /win\.on\("closed",\s*\(\)\s*=>\s*\{[\s\S]*cancelLoomiPopupSpeechSession\(rt\)/);
  assert.match(popupSrc, /did-start-navigation[\s\S]*cancelLoomiPopupSpeechSession\(rt\)/);
  assert.match(popupSrc, /render-process-gone[\s\S]*cancelLoomiPopupSpeechSession\(rt\)/);

  assert.match(speechIpcSrc, /allowedDataSubdirs:\s*\[verifiedRoot\]/);
  assert.match(speechIpcSrc, /loomiSpeechCleanupByRuntime\.set\(rt,\s*cancelActiveLoomiSpeech\)/);
  assert.match(speechIpcSrc, /speechEventObserverByRuntime\.set\(rt,/);
  assert.match(speechIpcSrc, /activeLoomiSessionId = null;[\s\S]*syncLoomiRecordingFlag\(\)/);
});
