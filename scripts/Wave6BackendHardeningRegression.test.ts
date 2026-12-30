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
  CoreDatabase,
  databasePath,
  FORMAT,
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

test("CoreDatabase trashes and rebuilds outdated schemas into single-table meta while failing closed on corruption", async () => {
  const root = mkdtempSync(join(tmpdir(), "veloom-wave6-loomdb-"));
  try {
    const folder = join(root, CORE_DIRECTORY);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const liteFile = join(folder, "loom-lite.sqlite");
    const liteDb = new DatabaseSync(liteFile);
    liteDb.exec("CREATE TABLE sentinel (id TEXT PRIMARY KEY); INSERT INTO sentinel VALUES ('keep');");
    liteDb.close();

    // Seed an outdated multi-table state.sqlite with a retired schema hash
    const dbFile = databasePath(root);
    const outdatedSchema = `
CREATE TABLE meta (id TEXT PRIMARY KEY, value TEXT NOT NULL CHECK(json_valid(value))) STRICT;
CREATE TABLE matters (id TEXT PRIMARY KEY, data TEXT NOT NULL) STRICT;
CREATE TABLE personal (id TEXT PRIMARY KEY, data TEXT NOT NULL) STRICT;
`;
    const seed = new DatabaseSync(dbFile);
    seed.exec("BEGIN IMMEDIATE");
    seed.exec(outdatedSchema);
    seed.exec("PRAGMA application_id=1447841075");
    const ins = seed.prepare("INSERT INTO meta VALUES(?, ?)");
    ins.run("format", JSON.stringify(FORMAT));
    ins.run("instance", JSON.stringify("inst-outdated-test"));
    ins.run("auth", JSON.stringify({ revision: 3, selection: emptySelection, engine: "", bindings: [] }));
    ins.run("schema", JSON.stringify(hash(outdatedSchema)));
    seed
      .prepare("INSERT INTO personal VALUES(?, ?)")
      .run("task-1", JSON.stringify({ id: "task-1", title: "旧结构记录" }));
    seed.exec("COMMIT");
    seed.close();

    // Opening via CoreDatabase migrates the outdated multi-table file to single-table meta while preserving active metadata
    const rebuilt = new CoreDatabase(root);
    try {
      const tables = rebuilt.sql
        .prepare("SELECT name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name")
        .all()
        .map((row) => String(row.name));
      assert.deepEqual(tables, ["meta"]);
      assert.equal(rebuilt.meta<string>("format"), FORMAT);
      assert.equal(rebuilt.meta<string>("instance"), "inst-outdated-test");
      assert.equal(rebuilt.auth.revision, 3);
      assert.equal(rebuilt.sql.prepare("PRAGMA quick_check").get()?.quick_check, "ok");
    } finally {
      rebuilt.close();
    }

    // Sibling loom-lite.sqlite remains intact alongside the rebuilt state.sqlite
    assert.equal(existsSync(liteFile), true);
    const verifyLite = new DatabaseSync(liteFile, { readOnly: true });
    try {
      assert.equal(verifyLite.prepare("SELECT id FROM sentinel").get()?.id, "keep");
    } finally {
      verifyLite.close();
    }
    const coreEntries = readdirSync(folder);
    assert.ok(coreEntries.includes("state.sqlite"));
    assert.ok(coreEntries.includes("loom-lite.sqlite"));

    // Corruption and tampering must fail closed rather than silently rebuilding
    const badAppRoot = mkdtempSync(join(tmpdir(), "veloom-wave6-badapp-"));
    try {
      mkdirSync(join(badAppRoot, CORE_DIRECTORY), { recursive: true, mode: 0o700 });
      const wrongApp = new DatabaseSync(databasePath(badAppRoot));
      wrongApp.exec(
        "CREATE TABLE meta (id TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT; PRAGMA application_id=1;"
      );
      wrongApp.close();
      assert.throws(() => new CoreDatabase(badAppRoot), /标识不受支持/);
    } finally {
      await moveToSystemTrash(badAppRoot).catch(() => {});
    }

    const tampered = new DatabaseSync(dbFile);
    try {
      tampered.exec("CREATE TABLE unauthorized_extra (id TEXT PRIMARY KEY) STRICT");
    } finally {
      tampered.close();
    }
    assert.throws(() => new CoreDatabase(root), /表结构异常/);

    const corruptRoot = mkdtempSync(join(tmpdir(), "veloom-wave6-corrupt-"));
    try {
      mkdirSync(join(corruptRoot, CORE_DIRECTORY), { recursive: true, mode: 0o700 });
      writeFileSync(databasePath(corruptRoot), "corrupted-binary-payload", "utf8");
      assert.throws(() => new CoreDatabase(corruptRoot));
    } finally {
      await moveToSystemTrash(corruptRoot).catch(() => {});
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
