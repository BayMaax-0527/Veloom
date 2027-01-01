import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import {
  getActiveSofficeProcessCount,
  isChildTerminated,
  runSofficeProcessIsolated,
  terminateAllActiveSofficeProcesses,
} from "@veloom/shared/SofficeRunner.js";
import { evictIdleAcpSessions, touchAcpSessionActivity } from "../apps/desktop/src/AcpSessionPool.js";
import { copyProjectHistory, relocateProjectPath } from "../apps/desktop/src/BackupIdentity.js";
import type { BackupTables } from "../apps/desktop/src/BackupProjectScope.js";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import { DESKTOP_MIGRATIONS, pruneMigrationBackups } from "../apps/desktop/src/DatabaseMigrations.js";
import { readStartupRecoveryNotice, writeStartupRecoveryNotice } from "../apps/desktop/src/DatabaseSchema.js";
import { JobRegistry } from "../apps/desktop/src/JobRegistry.js";
import type { LiveSessionEntry, MainRuntime } from "../apps/desktop/src/MainRuntime.js";
import { ensureIncrementalAutoVacuum, sweepLongTermStorage } from "../apps/desktop/src/StorageHygiene.js";
import {
  closeAllWorkspaceCatalogDbs,
  getSharedWorkspaceCatalogDb,
} from "../apps/desktop/src/WorkspaceCatalogDb.js";

test("P2-R2-C-P1-1: McpBridge awaits terminateMcpProcessTree before closing client/transport", () => {
  const src = readFileSync(join(process.cwd(), "packages/acp-gateway/src/McpBridge.ts"), "utf8");
  assert.match(src, /function terminateMcpProcessTree\(pid: number\): Promise<void>/);
  assert.match(src, /await terminateMcpProcessTree\(pid\);/);
  const callIdx = src.indexOf("await terminateMcpProcessTree(pid);");
  const closeIdx = src.indexOf("await client?.close();");
  assert.ok(
    callIdx > 0 && closeIdx > callIdx,
    "terminateMcpProcessTree must be awaited before client.close()"
  );
});

test("P2-R2-C-P1-2: relocateProjectPath & copyProjectHistory handle cross-OS Windows -> POSIX restore", () => {
  assert.equal(
    relocateProjectPath(
      "C:\\Users\\Alice\\Proj",
      "/Users/alice/Proj",
      "C:\\Users\\Alice\\Proj\\docs\\a.docx"
    ),
    join("/Users/alice/Proj", "docs", "a.docx")
  );
  // Reject escaping path and mismatched drive
  assert.equal(
    relocateProjectPath("C:\\Users\\Alice\\Proj", "/Users/alice/Proj", "C:\\Users\\Alice\\Other\\secret.txt"),
    null
  );
  assert.equal(
    relocateProjectPath("C:\\Users\\Alice\\Proj", "/Users/alice/Proj", "D:\\Users\\Alice\\Proj\\a.txt"),
    null
  );

  const tables: BackupTables = {
    projects: [{ id: "p1", name: "Proj", path: "C:\\Users\\Alice\\Proj" }],
    conversation_groups: [],
    project_org_prefs: [],
    scheduled_tasks: [],
    scheduled_task_runs: [],
    sessions: [{ id: "s1", project_id: "p2" }],
    messages: [{ id: "m1", session_id: "s1" }],
    turn_checkpoints: [
      { id: "c1", session_id: "s1", file_path: "C:\\Users\\Alice\\Proj\\src\\index.ts", existed_before: 1 },
      { id: "c2", session_id: "s1", file_path: "C:\\Outside\\evil.ts", existed_before: 1 },
    ],
    artifact_lineage: [
      {
        id: "a1",
        session_id: "s1",
        output_path: "C:\\Users\\Alice\\Proj\\out\\report.xlsx",
        source_path: "C:\\Users\\Alice\\Proj\\data\\raw.csv",
      },
    ],
    egress_ledger: [{ id: "e1", session_id: "s1", local_path: "C:\\Users\\Alice\\Proj\\data\\raw.csv" }],
  };

  copyProjectHistory(tables, "p2", "C:\\Users\\Alice\\Proj", "/Users/alice/Proj");
  assert.equal(tables.turn_checkpoints?.length, 1);
  assert.equal(tables.turn_checkpoints?.[0]?.file_path, join("/Users/alice/Proj", "src", "index.ts"));
  assert.equal(tables.artifact_lineage?.[0]?.output_path, join("/Users/alice/Proj", "out", "report.xlsx"));
  assert.equal(tables.artifact_lineage?.[0]?.source_path, join("/Users/alice/Proj", "data", "raw.csv"));
  assert.equal(tables.egress_ledger?.[0]?.local_path, join("/Users/alice/Proj", "data", "raw.csv"));
});

test("P2-R2-C-P1-4: SofficeRunner checks signalCode, settles on timeout, and tracks shutdown children", async () => {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 5000)"]);
  assert.equal(isChildTerminated(child), false);
  await new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
    child.kill("SIGTERM");
  });
  assert.equal(isChildTerminated(child), true, "signal-terminated child must count as terminated");

  // Run a short-lived tracked command and verify tracking cleans up
  const ok = await runSofficeProcessIsolated(process.execPath, ["-e", "console.log('ok')"], {
    timeoutMs: 5000,
  });
  assert.equal(ok.exitCode, 0);
  assert.match(ok.stdout, /ok/);
  assert.equal(getActiveSofficeProcessCount(), 0);

  // Start a slow process and terminate it via shutdown registry
  const slowPromise = runSofficeProcessIsolated(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
    timeoutMs: 30_000,
    killGraceMs: 200,
  });
  await new Promise((r) => setTimeout(r, 150));
  assert.ok(getActiveSofficeProcessCount() >= 1);
  const killed = await terminateAllActiveSofficeProcesses(200);
  assert.ok(killed >= 1);
  await slowPromise;
  assert.equal(getActiveSofficeProcessCount(), 0);
});

test("P2-R2-C-P1-6 & P3-1: auto_vacuum migration, aux table pruning, lock sweep, and -shm backup prune", async () => {
  const dir = mkdtempSync(join(tmpdir(), "veloom-w3c-hygiene-"));
  const lockDir = join(dir, "locks");
  mkdirSync(lockDir, { recursive: true });
  const oldLock = join(lockDir, "deadbeef0123456789abcdef.sqlite");
  writeFileSync(oldLock, "stale");
  const past = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
  utimesSync(oldLock, past, past);

  const prevLockDir = process.env.VELOOM_LOCK_DIR;
  process.env.VELOOM_LOCK_DIR = lockDir;
  try {
    // Create a legacy DB explicitly with auto_vacuum = NONE (0)
    const dbPath = join(dir, "legacy.sqlite");
    const legacy = new DatabaseSync(dbPath);
    legacy.exec("PRAGMA auto_vacuum = NONE; CREATE TABLE dummy (x TEXT); INSERT INTO dummy VALUES ('a');");
    legacy.close();

    const db = new VeloomDatabase(dbPath);
    const raw = db.getRawDatabase();
    const av = Number((raw.prepare("PRAGMA auto_vacuum").get() as { auto_vacuum?: number }).auto_vacuum);
    assert.equal(av, 2, "legacy auto_vacuum=NONE DB should migrate to INCREMENTAL (2)");

    // Ensure v12 migration is registered and created_at indexes exist
    assert.ok(DESKTOP_MIGRATIONS.some((m) => m.version === 12));
    const idxNames = (
      raw.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{ name: string }>
    ).map((r) => r.name);
    assert.ok(idxNames.includes("idx_turn_checkpoints_created"));
    assert.ok(idxNames.includes("idx_turn_effect_receipts_created"));
    assert.ok(idxNames.includes("idx_egress_ledger_created"));
    assert.ok(idxNames.includes("idx_artifact_lineage_created"));

    // Seed dangling/old aux rows
    const oldIso = new Date(Date.now() - 200 * 24 * 60 * 60 * 1000).toISOString();
    const recentIso = new Date().toISOString();
    raw
      .prepare(
        "INSERT INTO turn_checkpoints (id, session_id, file_path, pre_blob_sha256, existed_before, created_at) VALUES (?, ?, ?, ?, ?, ?)"
      )
      .run("cp-orphan", "missing-session", "/tmp/a.txt", null, 0, recentIso);
    raw
      .prepare("INSERT INTO egress_ledger (id, session_id, local_path, created_at) VALUES (?, ?, ?, ?)")
      .run("eg-old", null, "/tmp/a.txt", oldIso);

    const report = await sweepLongTermStorage({ dataDir: dir, db, skipOsTmpdir: true });
    assert.ok(report.prunedAuxRows >= 2, `expected >=2 aux rows pruned, got ${report.prunedAuxRows}`);
    assert.equal(report.trashedStaleLocks, 1);
    assert.equal(existsSync(oldLock), false);
    assert.equal(ensureIncrementalAutoVacuum(raw), false, "already INCREMENTAL should no-op");
    db.close();

    // Test pruneMigrationBackups trashes -shm sidecar too
    const migDir = join(dir, "mig");
    mkdirSync(migDir, { recursive: true });
    for (let i = 1; i <= 3; i++) {
      const f = join(migDir, `veloom-pre-v${i}-2026-01-0${i}T00-00-00-000Z.sqlite`);
      writeFileSync(f, "db");
      writeFileSync(`${f}-wal`, "wal");
      writeFileSync(`${f}-shm`, "shm");
    }
    const pruned = await pruneMigrationBackups(migDir, 1);
    assert.equal(pruned, 2);
    const v1 = join(migDir, "veloom-pre-v1-2026-01-01T00-00-00-000Z.sqlite");
    assert.equal(existsSync(v1), false);
    assert.equal(existsSync(`${v1}-wal`), false);
    assert.equal(existsSync(`${v1}-shm`), false);
  } finally {
    if (prevLockDir === undefined) delete process.env.VELOOM_LOCK_DIR;
    else process.env.VELOOM_LOCK_DIR = prevLockDir;
    await moveToSystemTrash(dir).catch(() => {});
  }
});

test("P2-R2-C-P2-1 & P2-2: WorkspaceCatalogDb corrupt recovery & StartupRecoveryNotice roundtrip", async () => {
  const dir = mkdtempSync(join(tmpdir(), "veloom-w3c-cat-"));
  try {
    const cacheDir = join(dir, "cache");
    mkdirSync(cacheDir, { recursive: true });
    const catPath = join(cacheDir, "workspace-catalog.sqlite");
    writeFileSync(catPath, "NOT A VALID SQLITE DATABASE FILE!!!");

    const inst = getSharedWorkspaceCatalogDb(dir);
    assert.equal(inst.db.isOpen, true);
    await closeAllWorkspaceCatalogDbs();

    writeStartupRecoveryNotice(dir, {
      kind: "db_corrupted_quarantined",
      dbPath: join(dir, "veloom.sqlite"),
      quarantinedPath: join(dir, "backups/corrupted/veloom.sqlite.corrupt"),
      backupDir: join(dir, "backups/migrations"),
      error: "database disk image is malformed",
      occurredAt: "2027-01-01T00:00:00.000Z",
    });
    const readBack = readStartupRecoveryNotice(dir);
    assert.equal(readBack?.kind, "db_corrupted_quarantined");
    assert.equal(readBack?.quarantinedPath, join(dir, "backups/corrupted/veloom.sqlite.corrupt"));
  } finally {
    await closeAllWorkspaceCatalogDbs();
    await moveToSystemTrash(dir).catch(() => {});
  }
});

test("P2-R2-C-P2-3: evictIdleAcpSessions skips Loomi-managed sessions", async () => {
  const liveSessions = new Map<string, LiveSessionEntry>();
  const makeEntry = (id: string): LiveSessionEntry =>
    ({
      providerId: "test",
      providerLabel: "Test",
      projectPath: "/tmp",
      inTurn: false,
      client: { close: async () => {} },
    }) as unknown as LiveSessionEntry;

  liveSessions.set("regular-1", makeEntry("regular-1"));
  liveSessions.set("regular-2", makeEntry("regular-2"));
  liveSessions.set("loomi-scope:abc", makeEntry("loomi-scope:abc"));
  liveSessions.set("loomi:xyz", makeEntry("loomi:xyz"));

  const oldMs = Date.now() - 60 * 60 * 1000;
  touchAcpSessionActivity("regular-1", oldMs);
  touchAcpSessionActivity("regular-2", oldMs + 1000);
  touchAcpSessionActivity("loomi-scope:abc", oldMs);
  touchAcpSessionActivity("loomi:xyz", oldMs);

  const rt = {
    liveSessions,
    activeTurns: new Map(),
    deferredSessionReloads: new Set(),
  } as unknown as MainRuntime;

  const closed: string[] = [];
  const evicted = await evictIdleAcpSessions(rt, {
    maxIdle: 0,
    ttlMs: 1000,
    closeSession: async (sid) => {
      closed.push(sid);
      liveSessions.delete(sid);
    },
  });
  assert.deepEqual(evicted.sort(), ["regular-1", "regular-2"]);
  assert.deepEqual(closed.sort(), ["regular-1", "regular-2"]);
  assert.equal(liveSessions.has("loomi-scope:abc"), true);
  assert.equal(liveSessions.has("loomi:xyz"), true);
});

test("P2-R2-C-P2-5: JobRegistry caps settled jobs and preserves output after redacted priorTail", async () => {
  const spillDir = mkdtempSync(join(tmpdir(), "veloom-w3c-jobs-"));
  try {
    const reg = new JobRegistry({ spillDir, maxSettledJobsPerSession: 2 });
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) {
      const summary = reg.registerTaskJob({
        sessionId: "sess-1",
        label: `job-${i}`,
        run: async ({ appendOutput }) => {
          appendOutput(`key=sk-1234567890abcdefghijklmnop `);
          appendOutput(`payload-item-${i}`);
        },
      });
      ids.push(summary.id);
      await new Promise((r) => setTimeout(r, 30));
    }
    const list = reg.listJobs("sess-1");
    assert.equal(list.length, 2, "settled jobs should be capped at 2");
    assert.ok(list.some((j) => j.id === ids[3]));
    assert.ok(list.some((j) => j.id === ids[2]));
    const out = await reg.readOutput(ids[3]!);
    assert.ok(out?.text.includes("payload-item-3"), `output corrupted after redaction: ${out?.text}`);
    assert.equal(out?.text.includes("sk-1234567890abcdefghijklmnop"), false);
    await reg.disposeAll();
  } finally {
    await moveToSystemTrash(spillDir).catch(() => {});
  }
});
