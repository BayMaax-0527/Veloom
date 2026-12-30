import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { z } from "zod";
import { buildSanitizedDiagnosticsMarkdown } from "../apps/desktop/src/BackupDiagnostics.js";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import {
  DESKTOP_MIGRATIONS,
  getAppliedMigrations,
  getDatabaseUserVersion,
  getMigrationBackupDir,
  pruneMigrationBackups,
  runDesktopMigrations,
} from "../apps/desktop/src/DatabaseMigrations.js";
import type { MainRuntime } from "../apps/desktop/src/MainRuntime.js";
import {
  createTraceId,
  flushVeloomLogger,
  initVeloomLogger,
  pruneExpiredLogFiles,
  readRecentPersistedLogs,
  resetVeloomLoggerForTests,
  veloomLogger,
} from "../apps/desktop/src/VeloomLogger.js";
import { isFatalWorkerFault, WorkerSupervisor } from "../apps/desktop/src/WorkerSupervisor.js";
import { CoreDatabase, databasePath, FORMAT } from "../packages/context-loom/src/core/Database.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";

function makeTempDir(t: test.TestContext, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(async () => {
    await moveToSystemTrash(dir).catch(() => {});
  });
  return dir;
}

async function loadSecureIpcWithMockElectron() {
  const electronUrl =
    "data:text/javascript," +
    encodeURIComponent(`
      export const handlers = new Map();
      export const ipcMain = { handle: (channel, fn) => handlers.set(channel, fn) };
    `);
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      return specifier === "electron" ? { url: electronUrl, shortCircuit: true } : next(specifier, context);
    },
  });
  try {
    const mod = await import("../apps/desktop/src/SecureIpc.js");
    const mock = (await import(electronUrl)) as {
      handlers: Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>;
    };
    return { ...mod, handlers: mock.handlers };
  } finally {
    hooks.deregister();
  }
}

test("VeloomLogger persists redacted JSONL, rotates by size, sorts rotated files chronologically, and prunes via trash", async (t) => {
  const dir = makeTempDir(t, "veloom-logger-");
  const logsDir = join(dir, "logs");
  t.after(async () => {
    await flushVeloomLogger();
    resetVeloomLoggerForTests();
  });

  resetVeloomLoggerForTests();
  initVeloomLogger({ logsDir, minLevel: "info", maxFileBytes: 420, retentionDays: 7 });

  const traceId = createTraceId();
  veloomLogger.debug("ignored", "debug message should be filtered");
  veloomLogger.warn(
    "auth",
    "Failed with Bearer super-secret-jwt-token and key sk-1234567890abcdefghijklmnop",
    {
      apiKey: "sk-plain-key-should-be-redacted",
      nested: { password: "my-password", proxyUrl: "http://alice:hunter2@proxy.local:8080" },
      safeField: "visible-value",
    },
    traceId
  );
  // Emit enough entries to force size-based rotation across multiple .jsonl files
  for (let i = 0; i < 6; i += 1) {
    veloomLogger.info("rotation", `entry-${i}-${"x".repeat(90)}`, { seq: i });
  }
  await flushVeloomLogger();

  const logFiles = readdirSync(logsDir)
    .filter((f) => f.endsWith(".jsonl"))
    .sort();
  assert.ok(logFiles.length >= 2, `Expected rotated log files, got ${logFiles.join(", ")}`);

  const persisted = readRecentPersistedLogs(20, logsDir);
  assert.equal(persisted.length, 7);
  assert.equal(persisted[0]?.area, "auth");
  assert.equal(persisted[0]?.traceId, traceId);
  assert.ok(!JSON.stringify(persisted[0]).includes("super-secret-jwt-token"));
  assert.ok(!JSON.stringify(persisted[0]).includes("sk-1234567890abcdefghijklmnop"));
  assert.ok(!JSON.stringify(persisted[0]).includes("sk-plain-key-should-be-redacted"));
  assert.ok(!JSON.stringify(persisted[0]).includes("my-password"));
  assert.ok(!JSON.stringify(persisted[0]).includes("hunter2"));
  assert.equal(persisted[0]?.meta?.apiKey, "[REDACTED]");
  assert.equal(persisted[0]?.meta?.safeField, "visible-value");
  assert.equal(persisted[6]?.meta?.seq, 5, "Newest rotated log entry should appear last");

  // Cross-restart diagnostics fallback reads persisted logs when in-memory diagnostics are empty
  const diagMd = buildSanitizedDiagnosticsMarkdown({
    appVersion: "0.1.0-test",
    platform: process.platform,
    nodeVersion: process.version,
    keychainEncrypted: true,
    providersSummary: [],
    mcpSummary: [],
    mailSummary: [],
    projectCount: 1,
  });
  assert.match(diagMd, new RegExp(`#${traceId}`));
  assert.ok(!diagMd.includes("super-secret-jwt-token"));

  // Expired log pruning moves old files to system trash while preserving fresh files
  const expiredFile = join(logsDir, "veloom-2020-01-01.jsonl");
  writeFileSync(
    expiredFile,
    '{"ts":"2020-01-01T00:00:00.000Z","level":"info","area":"old","msg":"old"}\n',
    "utf8"
  );
  const oldDate = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  utimesSync(expiredFile, oldDate, oldDate);

  const pruned = await pruneExpiredLogFiles(logsDir, 7);
  assert.equal(pruned, 1);
  assert.equal(existsSync(expiredFile), false, "Expired log should have been moved to system trash");
  assert.ok(
    readdirSync(logsDir).some((f) => f.endsWith(".jsonl")),
    "Recent logs must remain intact"
  );
});

test("SecureIpc enforces fail-closed window scope, blocks prototype pollution, validates Zod schemas, and audits with traceId", async (t) => {
  const dir = makeTempDir(t, "veloom-secure-ipc-");
  const logsDir = join(dir, "logs");
  t.after(async () => {
    await flushVeloomLogger();
    resetVeloomLoggerForTests();
  });

  resetVeloomLoggerForTests();
  initVeloomLogger({ logsDir, minLevel: "info" });

  const { createScopedIpcRegistrar, handlers } = await loadSecureIpcWithMockElectron();
  handlers.clear();

  const mainFrame = {};
  const mainWebContents = { id: 1, mainFrame };
  const quickFrame = {};
  const quickWebContents = { id: 2, mainFrame: quickFrame };
  let mainDestroyed = false;

  const rt = {
    mainWindow: { isDestroyed: () => mainDestroyed, webContents: mainWebContents },
    loomiPopup: { isDestroyed: () => false, webContents: quickWebContents },
  } as unknown as MainRuntime;

  const mainEvent = { sender: mainWebContents, senderFrame: mainFrame };
  const quickEvent = { sender: quickWebContents, senderFrame: quickFrame };
  const iframeEvent = { sender: mainWebContents, senderFrame: {} };
  const rogueEvent = { sender: { id: 99 }, senderFrame: {} };

  const handleMain = createScopedIpcRegistrar(rt, "main-only");

  let secretCalls = 0;
  handleMain(
    "veloom:test:secret",
    (_e, name: string, count: number) => {
      secretCalls += 1;
      return `${name}:${count}`;
    },
    { argsSchema: z.tuple([z.string().min(1), z.number().int()]) }
  );

  const handleShared = createScopedIpcRegistrar(rt, "main-or-loomi");
  handleShared("veloom:test:quick", (_e, payload: { note: string }) => payload.note);

  let denyFallbackCalls = 0;
  handleMain(
    "veloom:test:denyFallback",
    () => {
      denyFallbackCalls += 1;
      return { ok: true };
    },
    { onDeny: () => ({ ok: false, error: "denied-cleanly" }) }
  );

  const secretHandler = handlers.get("veloom:test:secret")!;
  const quickHandler = handlers.get("veloom:test:quick")!;
  const denyHandler = handlers.get("veloom:test:denyFallback")!;

  // Authorized main frame passes
  assert.equal(await secretHandler(mainEvent, "veloom", 42), "veloom:42");
  assert.equal(secretCalls, 1);

  // QuickCapture, sub-frame, and rogue window are rejected on main-only channels
  await assert.rejects(() => secretHandler(quickEvent, "veloom", 1), /未授权窗口/);
  await assert.rejects(() => secretHandler(iframeEvent, "veloom", 1), /未授权窗口/);
  await assert.rejects(() => secretHandler(rogueEvent, "veloom", 1), /未授权窗口/);
  assert.equal(secretCalls, 1);

  // Only the main window and Loomi dialog can share the narrow note channels.
  assert.equal(await quickHandler(mainEvent, { note: "captured" }), "captured");
  assert.equal(await quickHandler(quickEvent, { note: "captured" }), "captured");
  await assert.rejects(
    () => quickHandler({ ...quickEvent, senderFrame: {} }, { note: "sub-frame" }),
    /未授权窗口/
  );
  const handlePopup = createScopedIpcRegistrar(rt, "loomi-only");
  handlePopup("veloom:test:chat", () => true);
  const popup = handlers.get("veloom:test:chat")!;
  assert.equal(await popup(quickEvent), true);
  await assert.rejects(() => popup(mainEvent), /未授权窗口/);
  await assert.rejects(() => popup(rogueEvent), /未授权窗口/);
  await assert.rejects(() => quickHandler(rogueEvent, { note: "evil" }), /未授权窗口/);

  // onDeny returns structured response without running handler
  assert.deepEqual(await denyHandler(rogueEvent), { ok: false, error: "denied-cleanly" });
  assert.equal(denyFallbackCalls, 0);

  // Destroyed mainWindow fails closed
  mainDestroyed = true;
  await assert.rejects(() => secretHandler(mainEvent, "veloom", 1), /未授权窗口/);
  mainDestroyed = false;

  // Prototype-pollution payload rejected before reaching handler
  const polluted = JSON.parse('{"note":"ok","__proto__":{"isAdmin":true}}');
  await assert.rejects(() => quickHandler(mainEvent, polluted), /非法键名/);
  const constructorPayload = { nested: [{ constructor: { prototype: {} } }] };
  await assert.rejects(() => quickHandler(mainEvent, constructorPayload), /非法键名/);

  // Malformed Zod arguments rejected before reaching handler
  await assert.rejects(() => secretHandler(mainEvent, "", 42), /参数格式无效/);
  await assert.rejects(() => secretHandler(mainEvent, "ok", "not-a-number"), /参数格式无效/);
  assert.equal(secretCalls, 1);

  await flushVeloomLogger();
  const auditLogs = readRecentPersistedLogs(30, logsDir);
  assert.ok(auditLogs.some((e) => e.area === "ipc-security" && Boolean(e.traceId)));
  assert.ok(auditLogs.some((e) => e.area === "ipc-validation" && Boolean(e.traceId)));
});

test("DatabaseMigrations upgrades fresh and legacy DBs with hot-backup, checksum tracking, atomic rollback, and trash pruning", async (t) => {
  const dir = makeTempDir(t, "veloom-migrations-");

  // 1. Fresh DB creates schema_migrations & sets user_version=latest without creating a pre-migration backup
  const latestVersion = DESKTOP_MIGRATIONS.at(-1)!.version;
  const freshPath = join(dir, "fresh", "veloom.sqlite");
  const freshDb = new VeloomDatabase(freshPath);
  try {
    const raw = freshDb["db"] as DatabaseSync;
    const applied = getAppliedMigrations(raw);
    assert.deepEqual(
      applied.map((m) => m.version),
      DESKTOP_MIGRATIONS.map((m) => m.version)
    );
    assert.equal(getDatabaseUserVersion(raw), latestVersion);
    assert.equal(
      existsSync(getMigrationBackupDir(freshPath)),
      false,
      "Brand-new empty DB should not create a backup"
    );
  } finally {
    freshDb.close();
  }

  // 2. Legacy pre-Wave-2 DB (tables exist, no schema_migrations, missing newer columns) triggers hot-backup & upgrades cleanly
  const legacyPath = join(dir, "legacy", "veloom.sqlite");
  mkdirSync(join(dir, "legacy"), { recursive: true });
  const preLegacy = new DatabaseSync(legacyPath);
  preLegacy.exec(`
    CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL, last_opened_at TEXT NOT NULL);
    CREATE TABLE sessions (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, provider_id TEXT NOT NULL, title TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL, thought TEXT NOT NULL DEFAULT '', tool_calls_json TEXT NOT NULL DEFAULT '[]', provider_id TEXT, created_at TEXT NOT NULL);
    INSERT INTO projects (id, name, path, created_at, last_opened_at) VALUES ('p1', 'Legacy Project', '/tmp/legacy', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
    INSERT INTO sessions (id, project_id, provider_id, title, created_at, updated_at) VALUES ('s1', 'p1', 'api:demo', 'Old Chat', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
    INSERT INTO messages (id, session_id, role, content, created_at) VALUES ('m1', 's1', 'user', 'Legacy hello', '2026-01-01T00:00:00Z');
  `);
  preLegacy.close();

  const upgraded = new VeloomDatabase(legacyPath);
  const backupDir = getMigrationBackupDir(legacyPath);
  try {
    assert.equal(upgraded.listProjects()[0]?.name, "Legacy Project");
    assert.equal(upgraded.listMessages("s1")[0]?.content, "Legacy hello");
    const raw = upgraded["db"] as DatabaseSync;
    assert.equal(getDatabaseUserVersion(raw), latestVersion);
    assert.equal(getAppliedMigrations(raw).length, DESKTOP_MIGRATIONS.length);
    assert.ok(existsSync(backupDir), "Legacy DB upgrade must create pre-migration backup directory");
    const backupsAfterFirstOpen = readdirSync(backupDir).filter((f) => f.endsWith(".sqlite"));
    assert.equal(backupsAfterFirstOpen.length, 1);

    // 3. Re-running migrations on an up-to-date DB is a no-op with zero extra backups
    const noopReport = runDesktopMigrations(raw, { dbPath: legacyPath });
    assert.deepEqual(noopReport.appliedVersions, []);
    assert.equal(noopReport.backupPath, null);
    assert.equal(readdirSync(backupDir).filter((f) => f.endsWith(".sqlite")).length, 1);

    // 4. Failing migration rolls back atomically while keeping pre-migration backup intact
    assert.throws(() => {
      runDesktopMigrations(raw, {
        dbPath: legacyPath,
        steps: [
          ...DESKTOP_MIGRATIONS,
          {
            version: latestVersion + 1,
            name: "failing_step",
            checksumSource: `v${latestVersion + 1}-fail`,
            up(db) {
              db.exec("CREATE TABLE should_rollback (id TEXT PRIMARY KEY)");
              throw new Error("simulated migration crash");
            },
          },
        ],
      });
    }, /simulated migration crash/);

    assert.equal(getDatabaseUserVersion(raw), latestVersion, "PRAGMA user_version must roll back on failure");
    assert.equal(
      getAppliedMigrations(raw).length,
      DESKTOP_MIGRATIONS.length,
      "schema_migrations must roll back on failure"
    );
    const rolledBackTable = raw
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'should_rollback'")
      .get();
    assert.equal(rolledBackTable, undefined, "DDL inside failed migration must roll back");

    // 5. Downgrade protection rejects DB newer than supported migrations
    assert.throws(
      () => runDesktopMigrations(raw, { steps: DESKTOP_MIGRATIONS.slice(0, 1) }),
      /高于当前应用支持版本/
    );
  } finally {
    upgraded.close();
  }

  // 6. Backup pruning moves excess backups to system trash
  for (let i = 0; i < 4; i += 1) {
    writeFileSync(join(backupDir, `veloom-pre-v2-2026-01-0${i + 1}T00-00-00-000Z.sqlite`), "dummy");
  }
  const beforePrune = readdirSync(backupDir).filter((f) => f.endsWith(".sqlite")).length;
  assert.ok(beforePrune > 3);
  const prunedCount = await pruneMigrationBackups(backupDir, 3);
  assert.equal(prunedCount, beforePrune - 3);
  assert.equal(readdirSync(backupDir).filter((f) => f.endsWith(".sqlite")).length, 3);
});

test("CoreDatabase initializes single-table meta store cleanly and fails closed on schema tampering or corruption", (t) => {
  const root = makeTempDir(t, "veloom-core-db-");
  const coreDb = new CoreDatabase(root);
  try {
    const tables = coreDb.sql
      .prepare("SELECT name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name")
      .all()
      .map((row) => String(row.name));
    assert.deepEqual(tables, ["meta"]);
    assert.equal(
      (coreDb.sql.prepare("PRAGMA quick_check").get() as { quick_check: string }).quick_check,
      "ok"
    );
    assert.equal(coreDb.meta<string>("format"), FORMAT);
    assert.equal(coreDb.auth.revision, 0);
    coreDb.tx(() => coreDb.set("probe", { ok: true }));
    assert.deepEqual(coreDb.meta<{ ok: boolean }>("probe"), { ok: true });
  } finally {
    coreDb.close();
  }

  // Tampering with an unauthorized table while keeping meta.schema unchanged fails closed
  const raw = new DatabaseSync(databasePath(root));
  try {
    raw.exec("CREATE TABLE rogue (id TEXT PRIMARY KEY) STRICT");
  } finally {
    raw.close();
  }
  assert.throws(() => new CoreDatabase(root), /表结构异常/);

  // Corrupted SQLite bytes fail closed without rebuilding
  const corruptRoot = makeTempDir(t, "veloom-core-db-corrupt-");
  const corruptFile = databasePath(corruptRoot);
  mkdirSync(join(corruptRoot, "loom-core"), { recursive: true });
  writeFileSync(corruptFile, "not-a-valid-sqlite-database", "utf8");
  assert.throws(() => new CoreDatabase(corruptRoot));
});

test("WorkerSupervisor auto-recovers transient crashes with backoff, fails closed on fatal faults, and trips circuit breaker", async () => {
  // 1. Transient crash recovers cleanly with backoff
  let attempts = 0;
  let recoveredCount = 0;
  const transient = new WorkerSupervisor({
    name: "test-transient",
    baseDelayMs: 15,
    maxDelayMs: 60,
    maxRestarts: 3,
    windowMs: 5_000,
    restart: async () => {
      attempts += 1;
    },
    onRecovered: () => {
      recoveredCount += 1;
    },
  });
  transient.markRunning();
  assert.equal(transient.reportCrash("脉络存储服务已关闭"), true);
  assert.equal(transient.getSnapshot().state, "restarting");
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(attempts, 1);
  assert.equal(recoveredCount, 1);
  assert.equal(transient.getSnapshot().state, "running");
  assert.equal(transient.getSnapshot().totalRestarts, 1);
  transient.stop();

  // 2. Fatal storage/lock faults immediately open circuit with zero restart attempts
  assert.equal(isFatalWorkerFault("SQLITE_BUSY: database is locked"), true);
  assert.equal(isFatalWorkerFault("脉络表结构异常，已停止写入"), true);
  assert.equal(isFatalWorkerFault("脉络存储服务已关闭"), false);

  let fatalRestarts = 0;
  let permanentReason = "";
  const fatalSup = new WorkerSupervisor({
    name: "test-fatal",
    baseDelayMs: 10,
    restart: async () => {
      fatalRestarts += 1;
    },
    onPermanentFault: (reason) => {
      permanentReason = reason;
    },
  });
  fatalSup.markRunning();
  assert.equal(fatalSup.reportCrash("脉络数据库未通过完整性检查"), false);
  assert.equal(fatalSup.getSnapshot().state, "faulted");
  assert.equal(fatalSup.getSnapshot().circuitOpen, true);
  assert.match(permanentReason, /完整性检查/);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(fatalRestarts, 0);

  // 3. Sliding-window circuit breaker trips after maxRestarts failures
  let breakerRestarts = 0;
  let breakerOpened = false;
  const breaker = new WorkerSupervisor({
    name: "test-breaker",
    baseDelayMs: 10,
    maxDelayMs: 20,
    maxRestarts: 2,
    windowMs: 10_000,
    restart: async () => {
      breakerRestarts += 1;
      throw new Error("worker exited unexpectedly");
    },
    onPermanentFault: () => {
      breakerOpened = true;
    },
  });
  breaker.markRunning();
  assert.equal(breaker.reportCrash("worker exited unexpectedly"), true);
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(breakerRestarts, 2, "Should attempt exactly maxRestarts times before opening circuit");
  assert.equal(breakerOpened, true);
  assert.equal(breaker.getSnapshot().state, "faulted");
  assert.equal(breaker.getSnapshot().circuitOpen, true);
  breaker.stop();

  // 4. Explicit stop() cancels pending retry timer
  let stoppedRestarts = 0;
  const stoppable = new WorkerSupervisor({
    name: "test-stop",
    baseDelayMs: 40,
    restart: async () => {
      stoppedRestarts += 1;
    },
  });
  stoppable.markRunning();
  assert.equal(stoppable.reportCrash("transient exit"), true);
  stoppable.stop();
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(stoppedRestarts, 0);
  assert.equal(stoppable.getSnapshot().state, "stopped");
});
