import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { PDFDocument } from "pdf-lib";
import { quarantineCorruptPreferencesOp } from "../packages/config-store/src/StoreProfiles.js";
import { isCodeExt, extractLowerExt } from "../packages/shared/src/AttachmentTypes.js";
import { createLlmConcurrencyLimiter } from "../packages/shared/src/LlmConcurrency.js";
import {
  computeBackoffDelayMs,
  EndpointCircuitBreaker,
  isRetryableFetchError,
  parseRetryAfterMs,
} from "../packages/shared/src/LlmResilience.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import { LoomLiteDb, LOOM_LITE_SCHEMA_VERSION } from "../packages/context-loom/src/lite/LoomLiteDb.js";
import {
  assessCodeFilePerformance,
  MAX_RENDERED_JSON_NODES,
} from "../packages/ui/src/components/CodeFileEditorGuards.js";
import {
  evictIdleAcpSessions,
  forgetAcpSessionActivity,
  touchAcpSessionActivity,
} from "../apps/desktop/src/AcpSessionPool.js";
import { buildSanitizedDiagnosticsMarkdown } from "../apps/desktop/src/BackupDiagnostics.js";
import { DESKTOP_MIGRATIONS, runDesktopMigrations } from "../apps/desktop/src/DatabaseMigrations.js";
import {
  capturePreEditSnapshot,
  computeFileRevisionSha256,
  pruneSnapshotBlobs,
  restorePreEditSnapshot,
} from "../apps/desktop/src/FileSnapshotStore.js";
import { AsyncSemaphore } from "../apps/desktop/src/LocalMediaLimiter.js";
import { collectToolchainBinDirs, probeLoginShellEnvSnapshot } from "../apps/desktop/src/LoginShellEnv.js";
import { prepareSandboxedCommand, scrubSandboxEnv } from "../apps/desktop/src/OsSandboxRunner.js";
import { editPdfFromUi, inspectPdfDocument } from "../apps/desktop/src/PdfWorkbenchOps.js";
import { applyGitHunk, commitGitChanges } from "../apps/desktop/src/ProjectDevtools.js";
import {
  applySqliteWalHygiene,
  externalizeLargeImagePayloads,
  hydrateImagePayloads,
  reapOrphanTrackedPids,
  registerSpawnedPid,
  sweepLongTermStorage,
} from "../apps/desktop/src/StorageHygiene.js";
import {
  createTurnCheckpointRecorder,
  listTurnCheckpoints,
  listTurnEffectReceipts,
  rewindSessionFilesToMessage,
} from "../apps/desktop/src/TurnCheckpointService.js";
import { buildWinConPtyPowerShellScript } from "../apps/desktop/src/WinConPtyBridge.js";

function withTempDir(t: test.TestContext, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(async () => {
    await moveToSystemTrash(dir).catch(() => {});
  });
  return dir;
}

test("B-4: FileSnapshotStore captures, deduplicates, restores, trashes created files, and prunes LRU", async (t) => {
  const dir = withTempDir(t, "veloom-p2-snap-");
  const dataDir = join(dir, "data");
  const target = join(dir, "doc.txt");
  writeFileSync(target, "hello v1", "utf8");

  const snap1 = await capturePreEditSnapshot(dataDir, target);
  assert.equal(snap1.existed, true);
  assert.ok(snap1.sha256);

  const snap1Dup = await capturePreEditSnapshot(dataDir, target);
  assert.equal(snap1Dup.sha256, snap1.sha256);

  writeFileSync(target, "hello v2", "utf8");
  const restored = await restorePreEditSnapshot(dataDir, target, snap1.sha256, true);
  assert.equal(restored.ok, true);
  assert.equal(readFileSync(target, "utf8"), "hello v1");

  const createdFile = join(dir, "new.txt");
  const snapNew = await capturePreEditSnapshot(dataDir, createdFile);
  assert.equal(snapNew.existed, false);
  writeFileSync(createdFile, "created later", "utf8");
  const trashedNew = await restorePreEditSnapshot(dataDir, createdFile, null, false);
  assert.equal(trashedNew.ok, true);
  assert.equal(existsSync(createdFile), false);

  // Create a second snapshot and verify LRU pruning respects maxTotalBytes
  const other = join(dir, "big.bin");
  writeFileSync(other, Buffer.alloc(4096, 1));
  await capturePreEditSnapshot(dataDir, other);
  const pruned = await pruneSnapshotBlobs(dataDir, 1024);
  assert.ok(pruned.removed >= 1);
  assert.ok(pruned.freedBytes > 0);
});

test("B-4: TurnCheckpointService dedupes per-turn snapshots, records receipts, and rewinds files", async (t) => {
  const dir = withTempDir(t, "veloom-p2-cp-");
  const dataDir = join(dir, "data");
  const projectRoot = join(dir, "proj");
  mkdirSync(projectRoot, { recursive: true });
  const existing = join(projectRoot, "notes.md");
  const created = join(projectRoot, "generated.md");
  writeFileSync(existing, "original content", "utf8");

  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  runDesktopMigrations(db, { steps: DESKTOP_MIGRATIONS });
  db.prepare("INSERT INTO projects (id, name, path, created_at, last_opened_at) VALUES (?, ?, ?, ?, ?)").run(
    "p1",
    "P1",
    projectRoot,
    "2026-01-01",
    "2026-01-01"
  );
  db.prepare(
    "INSERT INTO sessions (id, project_id, provider_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)"
  ).run("s1", "p1", "api:openai", "T", "2026-01-01", "2026-01-01");
  db.prepare("INSERT INTO messages (id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)").run(
    "m1",
    "s1",
    "user",
    "first",
    "2026-01-01"
  );
  db.prepare("INSERT INTO messages (id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)").run(
    "m2",
    "s1",
    "user",
    "second",
    "2026-01-01"
  );

  const rec = createTurnCheckpointRecorder({
    db,
    dataDir,
    sessionId: "s1",
    turnId: "t2",
    anchorMessageId: "m2",
  });
  await rec.captureBeforeWrite(existing);
  writeFileSync(existing, "edited 1", "utf8");
  await rec.captureBeforeWrite(existing); // deduped within same turn
  writeFileSync(existing, "edited 2", "utf8");
  await rec.captureBeforeWrite(created);
  writeFileSync(created, "new file", "utf8");
  rec.recordEffectReceipt({
    toolCallId: "tc1",
    toolName: "edit_project_file",
    status: "succeeded",
    summary: "Updated notes.md",
  });

  assert.equal(listTurnCheckpoints(db, "s1", "m2").length, 2);
  assert.equal(listTurnEffectReceipts(db, "s1", "t2").length, 1);

  const rewind = await rewindSessionFilesToMessage({
    db,
    dataDir,
    sessionId: "s1",
    anchorMessageId: "m2",
    projectRoot,
  });
  assert.deepEqual(rewind.restored, [existing]);
  assert.deepEqual(rewind.trashed, [created]);
  assert.equal(readFileSync(existing, "utf8"), "original content");
  assert.equal(existsSync(created), false);
});

test("B-4: PdfWorkbenchOps returns revision, enforces optimistic lock, and enforces merge caps", async (t) => {
  const dir = withTempDir(t, "veloom-p2-pdf-");
  const pdfPath = join(dir, "sample.pdf");
  const doc = await PDFDocument.create();
  doc.addPage([400, 600]);
  writeFileSync(pdfPath, await doc.save());

  const inspected = await inspectPdfDocument(pdfPath);
  assert.equal(inspected.ok, true);
  assert.equal(inspected.revision, await computeFileRevisionSha256(pdfPath));

  const conflictRes = await editPdfFromUi(
    {
      action: "watermark_header_footer",
      filePath: pdfPath,
      projectRoot: dir,
      expectedRevision: "0".repeat(64),
      watermark: "DRAFT",
    },
    {
      safeSourcePath: pdfPath,
      safeProjectRoot: dir,
      resolveOutputPath: async (p) => join(dir, p),
      resolveMergeSourcePath: async (p) => join(dir, p),
    }
  );
  assert.equal(conflictRes.ok, false);
  assert.equal(conflictRes.conflict, true);
  assert.equal(conflictRes.revision, inspected.revision);

  const okRes = await editPdfFromUi(
    {
      action: "watermark_header_footer",
      filePath: pdfPath,
      projectRoot: dir,
      expectedRevision: inspected.revision,
      watermark: "CONFIDENTIAL",
    },
    {
      safeSourcePath: pdfPath,
      safeProjectRoot: dir,
      resolveOutputPath: async (p) => join(dir, p),
      resolveMergeSourcePath: async (p) => join(dir, p),
    }
  );
  assert.equal(okRes.ok, true);
  assert.ok(okRes.revision && okRes.revision !== inspected.revision);

  // Merge page limit (> 1000 pages)
  const hugePdf = await PDFDocument.create();
  for (let i = 0; i < 1001; i += 1) hugePdf.addPage([100, 100]);
  const hugePath = join(dir, "huge.pdf");
  writeFileSync(hugePath, await hugePdf.save());
  const capRes = await editPdfFromUi(
    {
      action: "merge",
      filePath: hugePath,
      projectRoot: dir,
      mergePaths: ["sample.pdf"],
    },
    {
      safeSourcePath: hugePath,
      safeProjectRoot: dir,
      resolveOutputPath: async (p) => join(dir, p),
      resolveMergeSourcePath: async (p) => join(dir, p),
    }
  );
  assert.equal(capRes.ok, false);
  assert.match(capRes.error ?? "", /1,000/);
});

test("B-4: ProjectDevtools commitGitChanges and applyGitHunk work on real temp git repo", async (t) => {
  const repo = withTempDir(t, "veloom-p2-git-");
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: repo, encoding: "utf8", env: { ...process.env, LC_ALL: "C" } });
  git("init");
  git("config", "core.autocrlf", "false");
  git("config", "user.email", "test@veloom.local");
  git("config", "user.name", "Veloom Test");

  const file = join(repo, "app.txt");
  writeFileSync(file, "line1\nline2\nline3\nline4\n", "utf8");
  git("add", "app.txt");
  git("commit", "-m", "initial");

  writeFileSync(file, "line1\nline2-mod\nline3\nline4\n", "utf8");
  const patch = git("diff", "-U0", "--", "app.txt");
  const stageRes = await applyGitHunk(repo, patch, "stage");
  assert.equal(stageRes.ok, true);
  assert.match(git("diff", "--cached", "--name-only"), /app\.txt/);

  const unstageRes = await applyGitHunk(repo, patch, "unstage");
  assert.equal(unstageRes.ok, true);
  assert.equal(git("diff", "--cached", "--name-only").trim(), "");

  const discardRes = await applyGitHunk(repo, patch, "discard");
  assert.equal(discardRes.ok, true);
  assert.equal(readFileSync(file, "utf8"), "line1\nline2\nline3\nline4\n");

  writeFileSync(file, "line1\nline2-final\nline3\nline4\n", "utf8");
  const commitRes = await commitGitChanges(repo, "feat: update line2", true);
  assert.equal(commitRes.ok, true);
  assert.ok(commitRes.commitHash);
});

test("B-5: LoginShellEnv, OsSandboxRunner, and WinConPtyBridge behave safely", async (t) => {
  const dir = withTempDir(t, "veloom-p2-env-");
  const dirs = collectToolchainBinDirs(process.platform, process.env);
  assert.ok(Array.isArray(dirs));

  const skipped = await probeLoginShellEnvSnapshot({ platform: "win32" });
  assert.equal(skipped.shell, null);

  const scrubbed = scrubSandboxEnv(
    {
      PATH: "/usr/bin",
      OPENAI_API_KEY: "sk-secret",
      CUSTOM_TOKEN: "tok",
      MY_SAFE_FLAG: "yes",
      VELOOM_INTERNAL: "1",
    },
    new Set(["MY_SAFE_FLAG"])
  );
  assert.equal(scrubbed.PATH, "/usr/bin");
  assert.equal(scrubbed.MY_SAFE_FLAG, "yes");
  assert.equal(scrubbed.OPENAI_API_KEY, undefined);
  assert.equal(scrubbed.CUSTOM_TOKEN, undefined);
  assert.equal(scrubbed.VELOOM_INTERNAL, undefined);

  const darwinCmd = prepareSandboxedCommand({
    command: "/bin/echo",
    args: ["hi"],
    cwd: dir,
    projectRoot: dir,
    env: { PATH: "/usr/bin", OPENAI_API_KEY: "sk-nope" },
    platform: "darwin",
    allowNetwork: false,
  });
  assert.equal(darwinCmd.env.OPENAI_API_KEY, undefined);
  if (existsSync("/usr/bin/sandbox-exec")) {
    assert.equal(darwinCmd.mode, "seatbelt");
  }

  const winCmd = prepareSandboxedCommand({
    command: "cmd.exe",
    args: ["/c", "echo hi"],
    cwd: dir,
    projectRoot: dir,
    env: { PATH: "C:\\Windows" },
    platform: "win32",
  });
  assert.ok(winCmd.mode === "win-job" || winCmd.mode === "env-only");

  const psScript = buildWinConPtyPowerShellScript();
  assert.match(psScript, /CreatePseudoConsole/);
  assert.match(psScript, /ResizePseudoConsole/);
  assert.match(psScript, /ClosePseudoConsole/);
});

test("B-6: LlmResilience Chromium errors, Retry-After jitter, and model-scoped circuit breaker", () => {
  assert.equal(isRetryableFetchError(new Error("net::ERR_HTTP2_PROTOCOL_ERROR")), true);
  assert.equal(isRetryableFetchError(new Error("net::ERR_NETWORK_CHANGED")), true);
  assert.equal(isRetryableFetchError(new Error("upstream sent GOAWAY")), true);

  assert.equal(parseRetryAfterMs("0"), 300);
  const jittered = computeBackoffDelayMs(1, "2", Date.now(), 1);
  assert.equal(jittered, 2400);

  const breaker = new EndpointCircuitBreaker({ failureThreshold: 2, cooldownMs: 5_000 });
  breaker.recordFailure("https://api.example.com/v1/chat", "model-a");
  breaker.recordFailure("https://api.example.com/v1/chat", "model-a");
  assert.equal(breaker.getState("https://api.example.com/v1/chat", "model-a").status, "open");
  assert.equal(breaker.getState("https://api.example.com/v1/chat", "model-b").status, "closed");
});

test("B-6: OriginConcurrencyLimiter prioritizes foreground over background and handles abort", async () => {
  const limiter = createLlmConcurrencyLimiter(1);
  const order: string[] = [];
  const releaseFirst = await limiter.acquire("https://api.example.com/v1", "foreground");

  const bgP = limiter.run(
    "https://api.example.com/v1",
    async () => {
      order.push("bg");
    },
    { priority: "background" }
  );
  const fgP = limiter.run(
    "https://api.example.com/v1",
    async () => {
      order.push("fg");
    },
    { priority: "foreground" }
  );

  const abortCtrl = new AbortController();
  const abortedP = limiter.acquire("https://api.example.com/v1", "background", abortCtrl.signal);
  abortCtrl.abort(new Error("cancel"));
  await assert.rejects(abortedP, /cancel/);

  releaseFirst();
  await Promise.all([bgP, fgP]);
  assert.deepEqual(order, ["fg", "bg"]);
});

test("B-6: AsyncSemaphore bounds concurrency and respects AbortSignal", async () => {
  const sem = new AsyncSemaphore(2);
  let active = 0;
  let peak = 0;
  const tasks = Array.from({ length: 6 }, () =>
    sem.run(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 15));
      active -= 1;
    })
  );
  await Promise.all(tasks);
  assert.ok(peak <= 2);

  const r1 = await sem.acquire();
  const r2 = await sem.acquire();
  const ac = new AbortController();
  const wait = sem.acquire(ac.signal);
  ac.abort(new Error("stop"));
  await assert.rejects(wait, /stop/);
  r1();
  r2();
});

test("B-6: AttachmentTypes extended code exts and CodeFileEditorGuards thresholds", () => {
  for (const name of ["schema.proto", "main.tf", "run.ps1", "build.gradle", "Cargo.lock", "script.lua"]) {
    assert.equal(isCodeExt(extractLowerExt(name)), true, `${name} should be recognized as code`);
  }
  const bigJson = "a".repeat(210_000);
  const bigPerf = assessCodeFilePerformance(bigJson, ".json");
  assert.equal(bigPerf.disableJsonTree, true);
  assert.equal(bigPerf.hasVeryLongLine, true);
  assert.equal(MAX_RENDERED_JSON_NODES, 2_000);
});

test("B-6: AcpSessionPool never evicts active inTurn sessions", async () => {
  const closed: string[] = [];
  const mkEntry = (inTurn: boolean) => ({
    inTurn,
    client: {
      close: async () => {
        closed.push(inTurn ? "active" : "idle");
      },
    },
    closeSessionBridges: async () => {},
  });
  const liveSessions = new Map<string, ReturnType<typeof mkEntry>>([
    ["s-active", mkEntry(true)],
    ["s-idle-1", mkEntry(false)],
    ["s-idle-2", mkEntry(false)],
    ["s-idle-3", mkEntry(false)],
  ]);
  const now = Date.now();
  touchAcpSessionActivity("s-active", now - 60_000);
  touchAcpSessionActivity("s-idle-1", now - 50_000);
  touchAcpSessionActivity("s-idle-2", now - 40_000);
  touchAcpSessionActivity("s-idle-3", now - 10_000);

  const evicted = await evictIdleAcpSessions(
    {
      liveSessions,
      activeTurns: new Map(),
      pendingPermissions: new Map(),
      pendingElicitations: new Map(),
      deferredSessionReloads: new Set(),
    } as unknown as Parameters<typeof evictIdleAcpSessions>[0],
    {
      maxIdle: 1,
      ttlMs: 1_000_000,
      nowMs: now,
      closeSession: async (sid) => {
        const entry = liveSessions.get(sid);
        liveSessions.delete(sid);
        await entry?.client.close();
      },
    }
  );
  assert.equal(evicted.includes("s-active"), false);
  assert.deepEqual(evicted.sort(), ["s-idle-1", "s-idle-2"]);
  assert.equal(closed.includes("active"), false);
  forgetAcpSessionActivity("s-active");
  forgetAcpSessionActivity("s-idle-3");
});

test("B-6: StorageHygiene externalizes/hydrates >256KB images, sweeps via Trash, LoomLiteDb backs up, diagnostics include meta & storage", async (t) => {
  const dir = withTempDir(t, "veloom-p2-storage-");
  const dataDir = join(dir, "data");
  mkdirSync(join(dataDir, "logs"), { recursive: true });
  mkdirSync(join(dataDir, "canvas-runs"), { recursive: true });
  const oldLog = join(dataDir, "logs", "old.jsonl");
  writeFileSync(oldLog, "{}", "utf8");
  const oldTime = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
  utimesSync(oldLog, oldTime, oldTime);

  const bigB64 = Buffer.alloc(300 * 1024, 0x42).toString("base64");
  const rawJson = JSON.stringify({ "0": bigB64 });
  const extJson = externalizeLargeImagePayloads(dataDir, rawJson);
  assert.ok(extJson && extJson.includes("externalMediaPath"));
  const hydrated = hydrateImagePayloads(dataDir, extJson);
  assert.equal(hydrated, rawJson);

  registerSpawnedPid(dataDir, 999999, "dead-test");
  const pidReport = reapOrphanTrackedPids(dataDir);
  assert.equal(pidReport.pruned, 1);

  const dbPath = join(dataDir, "main.sqlite");
  const db = new DatabaseSync(dbPath);
  runDesktopMigrations(db, { steps: DESKTOP_MIGRATIONS });
  applySqliteWalHygiene(db, "PASSIVE");
  const sweep = await sweepLongTermStorage({
    dataDir,
    db: { getRawDatabase: () => db },
    skipOsTmpdir: true,
  });
  db.close();
  assert.equal(sweep.trashedLogs, 1);
  assert.equal(existsSync(oldLog), false);

  const litePath = join(dir, "loom-lite.sqlite");
  const lite1 = new LoomLiteDb(litePath);
  const ver = Number(
    (lite1.db.prepare("PRAGMA user_version").get() as { user_version?: number }).user_version ?? 0
  );
  assert.equal(ver, LOOM_LITE_SCHEMA_VERSION);
  lite1.db.exec("PRAGMA user_version = 1;");
  lite1.close();
  const lite2 = new LoomLiteDb(litePath);
  lite2.close();
  assert.equal(existsSync(join(dir, "backups")), true);

  const md = buildSanitizedDiagnosticsMarkdown({
    appVersion: "0.2.0",
    platform: "darwin-arm64",
    nodeVersion: process.version,
    keychainEncrypted: true,
    providersSummary: [],
    mcpSummary: [],
    mailSummary: [],
    projectCount: 1,
    storageSummary: { mainDbBytes: 4096, mainWalBytes: 1024, loomDbBytes: 2048, quickCheckOk: true },
  });
  assert.match(md, /主库体积：4 KiB/);
  assert.match(md, /完整性：OK/);

  const corruptPrefsPath = join(dir, "preferences.json");
  writeFileSync(corruptPrefsPath, "{broken", "utf8");
  const qRes = await quarantineCorruptPreferencesOp(corruptPrefsPath);
  assert.equal(qRes.quarantined, true);
  assert.ok(qRes.backupPath && existsSync(qRes.backupPath));
  assert.equal(existsSync(corruptPrefsPath), false);
});
