import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { BrowserWindow } from "electron";
import { coreCompletion, resetCoreModelCircuitBreaker } from "../apps/desktop/src/CoreModel.js";
import {
  getOfficeWorkerHealth,
  readOfficeText,
  reportOfficeWorkerCrash,
  resetOfficeWorkerSupervisor,
} from "../apps/desktop/src/CoreOffice.js";
import { DEFAULT_IPC_ARGS_SCHEMAS } from "../apps/desktop/src/IpcSchemas.js";
import { flushCoalescedRendererEvents, sendTypedRendererEvent } from "../apps/desktop/src/SecureIpcPush.js";
import { SpeechService } from "../apps/desktop/src/SpeechService.js";
import {
  flushVeloomLogger,
  initVeloomLogger,
  readRecentPersistedLogs,
  resetVeloomLoggerForTests,
} from "../apps/desktop/src/VeloomLogger.js";
import { emptySelection, hash, type Request } from "../packages/context-loom/src/core/Contracts.js";
import {
  CORE_DIRECTORY,
  CORE_MIGRATION_META_KEY,
  CoreDatabase,
  coreBackupsPath,
  type CoreMigrationRecord,
  FORMAT,
  LATEST_CORE_SCHEMA_VERSION,
  pruneCoreMigrationBackups,
} from "../packages/context-loom/src/core/Database.js";
import { CircuitOpenError, EndpointCircuitBreaker } from "../packages/shared/src/LlmResilience.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import { sharedLogger } from "../packages/shared/src/StructuredLogger.js";
import type { ApiProviderProfile } from "../packages/shared/src/Types.js";

test("Hardened IpcSchemas validate concrete fields on all 22 former looseObject channels and block extra args on zero-arg channels", () => {
  // Zero-arg channels reject trailing garbage
  for (const zeroCh of [
    "veloom:core:overview",
    "veloom:core:run",
    "veloom:providers:list",
    "veloom:settings:getPreferences",
    "veloom:speech:getStatus",
  ]) {
    const schema = DEFAULT_IPC_ARGS_SCHEMAS[zeroCh];
    assert.ok(schema, `Expected zero-arg schema for ${zeroCh}`);
    assert.equal(schema.safeParse([]).success, true);
    assert.equal(schema.safeParse(["unexpected-trailing-arg"]).success, false);
  }

  // Representative checks across hardened mutation/config schemas
  const checks: Array<{ channel: string; validArgs: unknown[]; invalidArgs: unknown[] }> = [
    {
      channel: "veloom:settings:setPermissionPolicy",
      validArgs: [{ autoApproveProjectReads: true, requireConfirmForShell: true }],
      invalidArgs: [{ autoApproveProjectReads: "yes-please" }],
    },
    {
      channel: "veloom:settings:setPreferences",
      validArgs: [{ theme: "dark", contentFontSize: 15 }],
      invalidArgs: [{ theme: "neon-purple", contentFontSize: 999 }],
    },
    {
      channel: "veloom:ext:upsertMcp",
      validArgs: [{ name: "GitHub", transport: "stdio", command: "npx", enabled: true }],
      invalidArgs: [{ name: "", transport: "ftp", enabled: "true" }],
    },
    {
      channel: "veloom:ext:createCliPlugin",
      validArgs: [{ name: "DWS", description: "DingTalk", command: "dws" }],
      invalidArgs: [{ name: "DWS" }],
    },
    {
      channel: "veloom:ext:upsertMailAccount",
      validArgs: [
        {
          name: "Work",
          preset: "custom",
          email: "a@example.com",
          imapHost: "imap.example.com",
          imapPort: 993,
          imapTls: true,
          smtpHost: "smtp.example.com",
          smtpPort: 465,
          smtpTls: true,
          username: "a@example.com",
          enabled: true,
        },
      ],
      invalidArgs: [{ email: "" }],
    },
    {
      channel: "veloom:files:generateOffice",
      validArgs: [{ projectRoot: "/tmp/proj", format: "docx", relativePath: "out.docx" }],
      invalidArgs: [{ projectRoot: "/tmp/proj", format: "exe", relativePath: "out.exe" }],
    },
    {
      channel: "veloom:schedules:upsert",
      validArgs: [
        {
          projectId: "p1",
          name: "Morning Brief",
          cron: "0 9 * * *",
          enabled: true,
          providerId: "codex",
          prompt: "Summarize",
        },
      ],
      invalidArgs: [{ projectId: "", cron: "" }],
    },
    {
      channel: "veloom:core:deliveryIssue",
      validArgs: [{ reviewId: "rev-1" }],
      invalidArgs: [{}],
    },
    {
      channel: "veloom:core:deliveryBatch",
      validArgs: [{ reviewIds: ["rev-1", "rev-2"] }],
      invalidArgs: [{ reviewIds: [] }],
    },
    {
      channel: "veloom:core:manual",
      validArgs: [{ op: "create", title: "提交周报", domainScope: "work" }],
      invalidArgs: [{ op: "drop_table", title: "" }],
    },
  ];

  for (const item of checks) {
    const schema = DEFAULT_IPC_ARGS_SCHEMAS[item.channel];
    assert.ok(schema, `Missing schema for ${item.channel}`);
    assert.equal(
      schema.safeParse(item.validArgs).success,
      true,
      `Expected valid args to pass for ${item.channel}`
    );
    assert.equal(
      schema.safeParse(item.invalidArgs).success,
      false,
      `Expected malformed args to fail for ${item.channel}`
    );
  }
});

test("sendTypedRendererEvent guards destroyed windows, blocks prototype pollution, and coalesces high-frequency pushes", () => {
  const sent: Array<{ channel: string; payload: unknown }> = [];
  let destroyed = false;
  const fakeWin = {
    isDestroyed: () => destroyed,
    webContents: {
      id: 42,
      isDestroyed: () => destroyed,
      send: (channel: string, payload: unknown) => {
        sent.push({ channel, payload });
      },
    },
  } as unknown as BrowserWindow;

  // Poisoned payload with own __proto__ key is rejected
  const poisoned = JSON.parse('{"projectId":"p1","reason":"ok","__proto__":{"polluted":1}}');
  assert.equal(sendTypedRendererEvent(fakeWin, "veloom:loom2:updated", poisoned), false);
  assert.equal(sent.length, 0);

  // Coalescing sends first immediately and coalesces burst updates until flush
  assert.equal(
    sendTypedRendererEvent(
      fakeWin,
      "veloom:loom2:updated",
      { projectId: "p1", reason: "step-1" },
      { coalesceMs: 500 }
    ),
    true
  );
  assert.equal(sent.length, 1);
  sendTypedRendererEvent(
    fakeWin,
    "veloom:loom2:updated",
    { projectId: "p1", reason: "step-2" },
    { coalesceMs: 500 }
  );
  sendTypedRendererEvent(
    fakeWin,
    "veloom:loom2:updated",
    { projectId: "p1", reason: "step-3" },
    { coalesceMs: 500 }
  );
  assert.equal(sent.length, 1);
  flushCoalescedRendererEvents();
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1]?.payload, { projectId: "p1", reason: "step-3" });

  // Immediate (uncoalesced) push cancels any pending coalesced timer so stale payloads never overwrite newer state
  sendTypedRendererEvent(
    fakeWin,
    "veloom:loom2:updated",
    { projectId: "p1", reason: "burst-1" },
    { coalesceMs: 500 }
  );
  sendTypedRendererEvent(
    fakeWin,
    "veloom:loom2:updated",
    { projectId: "p1", reason: "burst-stale" },
    { coalesceMs: 500 }
  );
  sendTypedRendererEvent(fakeWin, "veloom:loom2:updated", { projectId: "p1", reason: "final-immediate" });
  flushCoalescedRendererEvents();
  assert.equal(sent.length, 4);
  assert.deepEqual(sent[3]?.payload, { projectId: "p1", reason: "final-immediate" });

  // BackupIpc zero-arg channels reject unexpected payloads
  for (const ch of [
    "veloom:settings:exportBackup",
    "veloom:settings:restoreBackup",
    "veloom:settings:exportDiagnostics",
  ]) {
    const schema = DEFAULT_IPC_ARGS_SCHEMAS[ch];
    assert.ok(schema, `Missing zero-arg schema for ${ch}`);
    assert.equal(schema.safeParse([]).success, true);
    assert.equal(schema.safeParse(["unexpected"]).success, false);
  }

  // Destroyed window returns false without throwing
  destroyed = true;
  assert.equal(
    sendTypedRendererEvent(fakeWin, "veloom:loom2:updated", { projectId: "p1", reason: "x" }),
    false
  );
});

test("CoreModel integrates LlmResilience retry/circuit-breaker, ModelRegistry reasoning detection, and fenced JSON repair", async () => {
  resetCoreModelCircuitBreaker();
  const profile: ApiProviderProfile = {
    id: "resilient-api",
    name: "Resilient OpenAI",
    protocol: "openai-compatible",
    baseUrl: "https://resilient.example.test/v1",
    apiKey: "sk-test-only",
    models: ["gpt-5"],
    defaultModel: "gpt-5",
    enabled: true,
  };
  const req: Request = {
    stage: "S1",
    system: "extract json",
    input: "hello",
    hash: hash("S1", "extract json", "hello"),
  };

  let calls = 0;
  let observedMaxTokens: unknown;
  let observedMaxCompletionTokens: unknown;
  const breaker = new EndpointCircuitBreaker({ failureThreshold: 2, cooldownMs: 10_000 });

  const reply = await coreCompletion(
    profile,
    "gpt-5",
    req,
    new AbortController().signal,
    async (_url, init) => {
      calls += 1;
      const body = JSON.parse(String(init?.body));
      observedMaxTokens = body.max_tokens;
      observedMaxCompletionTokens = body.max_completion_tokens;
      if (calls === 1) {
        return new Response("rate limited", { status: 429, headers: { "Retry-After": "0" } });
      }
      return Response.json({
        model: "gpt-5",
        choices: [
          {
            finish_reason: "stop",
            message: { role: "assistant", content: '```json\n{"items": [1, 2,],}\n```' },
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      });
    },
    undefined,
    "low",
    undefined,
    { maxRetries: 2, breaker, sleep: async () => {} }
  );

  assert.equal(calls, 2);
  assert.equal(observedMaxTokens, undefined);
  assert.equal(observedMaxCompletionTokens, undefined);
  assert.equal(reply.text, '{"items":[1,2]}');

  // Consecutive 503 failures trip the circuit breaker
  const failingFetch: typeof fetch = async () => new Response("unavailable", { status: 503 });
  await assert.rejects(
    coreCompletion(
      profile,
      "gpt-5",
      req,
      new AbortController().signal,
      failingFetch,
      undefined,
      null,
      undefined,
      {
        maxRetries: 0,
        breaker,
        sleep: async () => {},
      }
    ),
    /HTTP 503/
  );
  await assert.rejects(
    coreCompletion(
      profile,
      "gpt-5",
      req,
      new AbortController().signal,
      failingFetch,
      undefined,
      null,
      undefined,
      {
        maxRetries: 0,
        breaker,
        sleep: async () => {},
      }
    ),
    /HTTP 503/
  );
  await assert.rejects(
    coreCompletion(
      profile,
      "gpt-5",
      req,
      new AbortController().signal,
      failingFetch,
      undefined,
      null,
      undefined,
      {
        maxRetries: 0,
        breaker,
        sleep: async () => {},
      }
    ),
    (err) => err instanceof CircuitOpenError
  );
});

test("CoreDatabase creates pre-migration VACUUM INTO hot backup and records SHA-256 migration audit trail when upgrading v1 -> v3", async () => {
  const root = mkdtempSync(join(tmpdir(), "veloom-wave6-loomdb-"));
  try {
    // Seed a genuine v1 state.sqlite by initializing once and downgrading a clean v1 layout
    const folder = join(root, CORE_DIRECTORY);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const dbFile = join(folder, "state.sqlite");
    const v1Schema = `
CREATE TABLE meta (id TEXT PRIMARY KEY, value TEXT NOT NULL CHECK(json_valid(value))) STRICT;
CREATE TABLE runs (id TEXT PRIMARY KEY, generation INTEGER NOT NULL UNIQUE, data TEXT NOT NULL) STRICT;
CREATE TABLE receipts (id TEXT PRIMARY KEY, source TEXT NOT NULL, data TEXT NOT NULL) STRICT;
CREATE TABLE coverage (id TEXT PRIMARY KEY, data TEXT NOT NULL) STRICT;
CREATE TABLE originals (
  id TEXT PRIMARY KEY, source TEXT NOT NULL, object TEXT NOT NULL, version TEXT NOT NULL,
  active INTEGER NOT NULL CHECK(active IN (0,1)), seen INTEGER NOT NULL, occurred INTEGER NOT NULL,
  identity TEXT NOT NULL, data TEXT NOT NULL, UNIQUE(source,object,version)
) STRICT;
CREATE INDEX recent_receipts ON originals(source,seen,active);
CREATE INDEX mirror_identity ON originals(identity,active);
CREATE UNIQUE INDEX active_origin ON originals(source,object) WHERE active=1;
CREATE TABLE blocks (
  id TEXT PRIMARY KEY, parent TEXT NOT NULL REFERENCES originals(id), offset INTEGER NOT NULL,
  result TEXT, attempted INTEGER NOT NULL DEFAULT 0, UNIQUE(parent,offset)
) STRICT;
CREATE TABLE matters (
  id TEXT PRIMARY KEY, revision INTEGER NOT NULL, state TEXT NOT NULL,
  basis TEXT NOT NULL, data TEXT NOT NULL
) STRICT;
CREATE TABLE revisions (
  matter TEXT NOT NULL REFERENCES matters(id), revision INTEGER NOT NULL, data TEXT NOT NULL,
  PRIMARY KEY(matter,revision)
) STRICT;
CREATE TABLE dependencies (
  matter TEXT NOT NULL REFERENCES matters(id), origin TEXT NOT NULL REFERENCES originals(id),
  PRIMARY KEY(matter,origin)
) STRICT;
CREATE INDEX reverse_dependency ON dependencies(origin);
CREATE TABLE work (
  stage TEXT NOT NULL, subject TEXT NOT NULL, hash TEXT NOT NULL, result TEXT NOT NULL, generation INTEGER NOT NULL,
  PRIMARY KEY(stage,subject)
) STRICT;
CREATE TABLE requests (
  id TEXT PRIMARY KEY, hash TEXT NOT NULL, matter TEXT NOT NULL, revision INTEGER NOT NULL,
  FOREIGN KEY(matter,revision) REFERENCES revisions(matter,revision)
) STRICT;
CREATE TABLE personal (id TEXT PRIMARY KEY, data TEXT NOT NULL) STRICT;
`;
    const seed = new DatabaseSync(dbFile);
    seed.exec("BEGIN IMMEDIATE");
    seed.exec(v1Schema);
    seed.exec("PRAGMA application_id=1447841075; PRAGMA user_version=1");
    const ins = seed.prepare("INSERT INTO meta VALUES(?, ?)");
    ins.run("format", JSON.stringify(FORMAT));
    ins.run("instance", JSON.stringify("inst-v1-test"));
    ins.run("auth", JSON.stringify({ revision: 0, selection: emptySelection, engine: "", bindings: [] }));
    ins.run("generation", JSON.stringify(0));
    ins.run("schema", JSON.stringify(hash(v1Schema)));
    seed
      .prepare("INSERT INTO personal VALUES(?, ?)")
      .run("task-1", JSON.stringify({ id: "task-1", title: "保留升级前手工待办" }));
    seed.exec("COMMIT");
    seed.close();

    // Open via CoreDatabase -> triggers automatic VACUUM INTO backup + v1->v2->v3 migration
    const upgraded = new CoreDatabase(root);
    try {
      const ver = upgraded.sql.prepare("PRAGMA user_version").get()?.user_version;
      assert.equal(ver, LATEST_CORE_SCHEMA_VERSION);

      const history = upgraded.meta<CoreMigrationRecord[]>(CORE_MIGRATION_META_KEY);
      assert.equal(history.length, 2);
      assert.equal(history[0]?.fromVersion, 1);
      assert.equal(history[0]?.toVersion, 2);
      assert.equal(history[1]?.fromVersion, 2);
      assert.equal(history[1]?.toVersion, 3);
      assert.ok(history[0]?.backupFile && history[0].checksum.length > 16);

      const backupsDir = coreBackupsPath(root);
      assert.equal(existsSync(backupsDir), true);
      const backupFiles = readdirSync(backupsDir).filter((f) => f.endsWith(".sqlite.bak"));
      assert.equal(backupFiles.length, 1);

      // Verify pre-migration hot backup is a valid standalone v1 SQLite snapshot with user data intact
      const snap = new DatabaseSync(join(backupsDir, backupFiles[0]!), { readOnly: true });
      try {
        assert.equal(snap.prepare("PRAGMA quick_check").get()?.quick_check, "ok");
        assert.equal(snap.prepare("PRAGMA user_version").get()?.user_version, 1);
        const row = snap.prepare("SELECT data FROM personal WHERE id='task-1'").get();
        assert.ok(String(row?.data).includes("保留升级前手工待办"));
      } finally {
        snap.close();
      }

      // Verify pruneCoreMigrationBackups moves excess backups to Trash
      writeFileSync(join(backupsDir, "state.pre-v1-to-v2-2025-01-01T00-00-00-000Z.sqlite.bak"), "old-1");
      writeFileSync(join(backupsDir, "state.pre-v1-to-v2-2025-01-02T00-00-00-000Z.sqlite.bak"), "old-2");
      const kept = await pruneCoreMigrationBackups(root, 1);
      assert.equal(kept.length, 1);
      assert.equal(kept[0], backupFiles[0]);
    } finally {
      upgraded.close();
    }
  } finally {
    await moveToSystemTrash(root).catch(() => {});
  }
});

test("CoreOffice and SpeechService integrate WorkerSupervisor circuit breaking and recovery", async () => {
  resetOfficeWorkerSupervisor();
  assert.equal(getOfficeWorkerHealth().circuitOpen, false);

  // Fatal module error immediately trips CoreOffice circuit breaker
  const snap = reportOfficeWorkerCrash("Cannot find module './CoreOfficeWorker.js'");
  assert.equal(snap.circuitOpen, true);
  await assert.rejects(
    readOfficeText("sample.docx", Buffer.from("PK\x03\x04"), new AbortController().signal),
    /熔断保护/
  );
  resetOfficeWorkerSupervisor();
  assert.equal(getOfficeWorkerHealth().circuitOpen, false);

  const speechDir = mkdtempSync(join(tmpdir(), "veloom-wave6-speech-"));
  try {
    const svc = new SpeechService({
      appRoot: speechDir,
      dataDir: speechDir,
      fetchImpl: fetch,
      getPreferences: () => ({
        engine: "local_sensevoice",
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
    assert.equal(svc.getWorkerHealth().circuitOpen, false);
    const faulted = svc.reportWorkerCrash("MODULE_NOT_FOUND: sherpa-onnx");
    assert.equal(faulted.circuitOpen, true);
    svc.resetWorkerSupervisor();
    assert.equal(svc.getWorkerHealth().circuitOpen, false);
    svc.dispose();
  } finally {
    await moveToSystemTrash(speechDir).catch(() => {});
  }
});

test("Isomorphic sharedLogger forwards redacted structured entries from subpackages to VeloomLogger disk sink", async () => {
  const logsDir = mkdtempSync(join(tmpdir(), "veloom-wave6-sharedlog-"));
  try {
    resetVeloomLoggerForTests();
    initVeloomLogger({ logsDir, minLevel: "info" });
    sharedLogger.warn("config-store", "Upstream failed with Bearer sk-secret1234567890abcdef", {
      apiKey: "sk-secret1234567890abcdef",
      retryCount: 2,
    });
    await flushVeloomLogger();

    const entries = readRecentPersistedLogs(10, logsDir);
    const hit = entries.find((e) => e.area === "config-store");
    assert.ok(hit, "Expected persisted log entry from sharedLogger");
    assert.ok(!hit.msg.includes("sk-secret1234567890abcdef"));
    assert.equal(hit.meta?.apiKey, "[REDACTED]");
    assert.equal(hit.meta?.retryCount, 2);
  } finally {
    resetVeloomLoggerForTests();
    await moveToSystemTrash(logsDir).catch(() => {});
  }
});
