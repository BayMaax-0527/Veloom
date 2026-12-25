import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { exportDatabase, readBackupDatabases } from "../apps/desktop/src/BackupDatabase.js";
import {
  appendRuntimeDiagnostic,
  buildSanitizedDiagnosticsMarkdown,
} from "../apps/desktop/src/BackupDiagnostics.js";
import { visionText } from "../apps/desktop/src/CoreCaptureVision.js";
import { assertSafeWinBatchArgs } from "../apps/desktop/src/CoreConnectorProcess.js";
import {
  quarantineCorruptedDatabase,
  VeloomDatabase,
  verifyDatabaseIntegrity,
} from "../apps/desktop/src/Database.js";
import { pruneMigrationBackups } from "../apps/desktop/src/DatabaseMigrations.js";
import { DEFAULT_IPC_ARGS_SCHEMAS } from "../apps/desktop/src/IpcSchemas.js";
import { flushVeloomLogger, initVeloomLogger, veloomLogger } from "../apps/desktop/src/VeloomLogger.js";
import { openAiUsage } from "../packages/acp-gateway/src/ApiClientStream.js";
import { geminiThinkingConfig } from "../packages/acp-gateway/src/GeminiThinking.js";
import {
  buildHostWindowCsp,
  injectSrcDocCsp,
  SRC_DOC_PREVIEW_CSP,
} from "../packages/shared/src/HtmlPreviewCsp.js";
import { resolveModelThoughtLevels } from "../packages/shared/src/ModelRegistry.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import { MAX_BIOME_WARNINGS_BASELINE, parseBiomeSummaryOutput } from "./CheckBiomeWarnings.js";
import { parsePackageReleaseArgs } from "./PackageRelease.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("BackupDatabase preserves scheduled_mcp_read_grants and normalizes legacy misspelled backups", async () => {
  const dir = mkdtempSync(join(tmpdir(), "veloom-wave5-backup-"));
  try {
    const dbPath = join(dir, "veloom.sqlite");
    const db = new VeloomDatabase(dbPath);
    const proj = db.upsertProject("TestProj", dir);
    const task = db.upsertScheduledTask({
      projectId: proj.id,
      name: "Daily Sync",
      prompt: "Check status",
      cron: "0 9 * * *",
      providerId: "codex",
      enabled: false,
    });
    db.grantScheduledRead(task.id, "mcp:github:list_issues");
    db.close();

    const exported = exportDatabase(dir);
    assert.ok(exported);
    assert.equal(exported.tables.scheduled_mcp_read_grants?.length, 1);
    assert.equal(exported.tables.scheduled_mcp_read_grants?.[0]?.tool_key, "mcp:github:list_issues");

    // Legacy backup using misspelled "scheduled_task_read_grants" must normalize cleanly
    const legacySnapshot = {
      tables: {
        projects: exported.tables.projects,
        scheduled_tasks: exported.tables.scheduled_tasks,
        conversation_groups: [],
        project_org_prefs: [],
        scheduled_task_read_grants: exported.tables.scheduled_mcp_read_grants,
        sessions: [],
        messages: [],
      },
    };
    const archive = new Map<string, Buffer>([
      ["state/workspace.json", Buffer.from(JSON.stringify(legacySnapshot), "utf8")],
    ]);
    const parsed = readBackupDatabases(archive);
    assert.equal(parsed.snapshot?.tables.scheduled_mcp_read_grants?.length, 1);
    assert.equal("scheduled_task_read_grants" in (parsed.snapshot?.tables ?? {}), false);
  } finally {
    await moveToSystemTrash(dir).catch(() => {});
  }
});

test("BackupDiagnostics merges both in-memory diagnostics and persisted VeloomLogger records", async () => {
  const dir = mkdtempSync(join(tmpdir(), "veloom-wave5-diag-"));
  try {
    initVeloomLogger({ logsDir: dir, retentionDays: 7 });
    veloomLogger.error("ipc-security", "persisted-logger-marker-entry");
    await flushVeloomLogger();
    appendRuntimeDiagnostic("warn", "shortcut", "in-memory-diagnostic-marker");

    const md = buildSanitizedDiagnosticsMarkdown({
      appVersion: "0.1.0-alpha.1",
      platform: "darwin-arm64",
      nodeVersion: process.version,
      electronVersion: "44.11.1",
      keychainEncrypted: true,
      providersSummary: [],
      mcpSummary: [],
      mailSummary: [],
      projectCount: 1,
      workerHealth: {
        state: "running",
        restartsInWindow: 0,
        totalRestarts: 0,
        lastFault: null,
        circuitOpen: false,
      },
    });

    assert.ok(md.includes("Electron 44.11.1"));
    assert.ok(md.includes("state=running"));
    assert.ok(md.includes("in-memory-diagnostic-marker"));
    assert.ok(md.includes("persisted-logger-marker-entry"));
  } finally {
    await moveToSystemTrash(dir).catch(() => {});
  }
});

test("pruneMigrationBackups sorts chronologically and keeps v10+ backups newer than v2", async () => {
  const dir = mkdtempSync(join(tmpdir(), "veloom-wave5-migprune-"));
  try {
    const names = [
      "veloom-pre-v2-2026-01-01T00-00-00-000Z.sqlite",
      "veloom-pre-v3-2026-01-02T00-00-00-000Z.sqlite",
      "veloom-pre-v9-2026-01-03T00-00-00-000Z.sqlite",
      "veloom-pre-v10-2026-01-04T00-00-00-000Z.sqlite",
      "veloom-pre-v11-2026-01-05T00-00-00-000Z.sqlite",
    ];
    for (const n of names) writeFileSync(join(dir, n), "stub");

    const trashed = await pruneMigrationBackups(dir, 2);
    assert.equal(trashed, 3);
    const remaining = readdirSync(dir).sort();
    assert.deepEqual(remaining, [
      "veloom-pre-v10-2026-01-04T00-00-00-000Z.sqlite",
      "veloom-pre-v11-2026-01-05T00-00-00-000Z.sqlite",
    ]);
  } finally {
    await moveToSystemTrash(dir).catch(() => {});
  }
});

test("assertSafeWinBatchArgs blocks Windows cmd.exe injection metacharacters", () => {
  assert.doesNotThrow(() => assertSafeWinBatchArgs(["--profile", "work", "--limit", "20", "inbox/read"]));
  assert.throws(() => assertSafeWinBatchArgs(["ok", "foo & calc.exe"]));
  assert.throws(() => assertSafeWinBatchArgs(["foo|bar"]));
  assert.throws(() => assertSafeWinBatchArgs(["%COMSPEC%"]));
  assert.throws(() => assertSafeWinBatchArgs(["a\nb"]));
});

test("HtmlPreviewCsp strips author CSP meta tags and enforces strict host/srcDoc policies", () => {
  const malicious =
    '<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src *"><title>T</title></head><body>Hi</body></html>';
  const hardened = injectSrcDocCsp(malicious);
  assert.ok(!hardened.includes("default-src *"));
  assert.ok(hardened.includes(SRC_DOC_PREVIEW_CSP));

  const commentedHead =
    '<!DOCTYPE html><!-- <head> --><img src="https://evil.test/x"><head><title>x</title></head>';
  const hardenedComment = injectSrcDocCsp(commentedHead);
  const cspIdx = hardenedComment.indexOf(SRC_DOC_PREVIEW_CSP);
  const commentIdx = hardenedComment.indexOf("<!-- <head> -->");
  assert.ok(cspIdx > 0 && cspIdx < commentIdx, "CSP meta must precede HTML comments containing <head>");
  assert.ok(hardenedComment.startsWith("<!DOCTYPE html>"), "Leading DOCTYPE must remain intact");

  const prodCsp = buildHostWindowCsp();
  assert.ok(prodCsp.includes("script-src 'self' 'wasm-unsafe-eval'"));
  assert.ok(!prodCsp.includes("script-src 'self' 'unsafe-inline'"));
  assert.ok(prodCsp.includes("img-src 'self' data: blob: veloom-media:;"));
  assert.ok(!prodCsp.includes("https:"), "Host window CSP must not allow direct remote https: loads");
  assert.ok(prodCsp.includes("object-src 'none'"));
  assert.ok(!SRC_DOC_PREVIEW_CSP.includes("https:"));

  const devCsp = buildHostWindowCsp({ devUrl: "http://localhost:5179" });
  assert.ok(devCsp.includes("http://localhost:5179"));
  assert.ok(devCsp.includes("ws://localhost:5179"));
});

test("100% of parameterized desktop IPC channels have Zod argsSchema coverage", () => {
  const ipcFiles = [
    "apps/desktop/src/BackupIpc.ts",
    "apps/desktop/src/CoreLoomIpc.ts",
    "apps/desktop/src/MainIpcCore.ts",
    "apps/desktop/src/MainIpcSettings.ts",
    "apps/desktop/src/MainIpcSearchUsage.ts",
    "apps/desktop/src/MainIpcPlugins.ts",
    "apps/desktop/src/MainIpcPluginConnectors.ts",
    "apps/desktop/src/MainIpcWorkspace.ts",
    "apps/desktop/src/MainIpcUsability.ts",
    "apps/desktop/src/MainIpcCliAgents.ts",
    "apps/desktop/src/MainIpcLoomSchedules.ts",
    "apps/desktop/src/SpeechIpc.ts",
    "apps/desktop/src/SettingsSystemIpc.ts",
  ];
  const unvalidated: string[] = [];

  for (const rel of ipcFiles) {
    const src = readFileSync(join(REPO_ROOT, rel), "utf8");
    const sf = ts.createSourceFile(rel, src, ts.ScriptTarget.ES2023, true);
    const visit = (n: ts.Node) => {
      if (ts.isCallExpression(n)) {
        const callee = n.expression.getText(sf);
        if (
          callee === "handle" ||
          callee === "handleMain" ||
          callee === "handleShared" ||
          callee === "registerSecureIpc"
        ) {
          const chIdx = callee === "registerSecureIpc" ? 1 : 0;
          const fnIdx = callee === "registerSecureIpc" ? 2 : 1;
          const optIdx = callee === "registerSecureIpc" ? 3 : 2;
          const chNode = n.arguments[chIdx];
          const fnNode = n.arguments[fnIdx];
          const optNode = n.arguments[optIdx];
          if (chNode && ts.isStringLiteral(chNode) && chNode.text.startsWith("veloom:") && fnNode) {
            const hasParams =
              (ts.isArrowFunction(fnNode) || ts.isFunctionExpression(fnNode)) && fnNode.parameters.length > 1;
            const hasInlineSchema = Boolean(optNode?.getText(sf).includes("argsSchema"));
            const hasRegistrySchema = Boolean(DEFAULT_IPC_ARGS_SCHEMAS[chNode.text]);
            if (hasParams && !hasInlineSchema && !hasRegistrySchema) {
              unvalidated.push(`${rel}:${chNode.text}`);
            }
          }
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }

  // Also AST-verify CoreLoomIpc.ts handle("<method>", core.<method>) registrations
  {
    const coreIpcSrc = readFileSync(join(REPO_ROOT, "apps/desktop/src/CoreLoomIpc.ts"), "utf8");
    const coreSf = ts.createSourceFile("CoreLoomIpc.ts", coreIpcSrc, ts.ScriptTarget.ES2023, true);
    const visitCore = (n: ts.Node) => {
      if (ts.isCallExpression(n) && n.expression.getText(coreSf) === "handle") {
        const arg0 = n.arguments[0];
        if (arg0 && ts.isStringLiteral(arg0)) {
          const fullCh = `veloom:core:${arg0.text}`;
          if (!DEFAULT_IPC_ARGS_SCHEMAS[fullCh]) {
            unvalidated.push(`CoreLoomIpc.ts:${fullCh}`);
          }
        }
      }
      ts.forEachChild(n, visitCore);
    };
    visitCore(coreSf);
  }

  assert.deepEqual(unvalidated, [], `IPC channels missing Zod argsSchema: ${unvalidated.join(", ")}`);

  // Ban hollow z.looseObject({}) placeholders in IpcSchemas.ts
  const ipcSchemasSrc = readFileSync(join(REPO_ROOT, "apps/desktop/src/IpcSchemas.ts"), "utf8");
  assert.doesNotMatch(
    ipcSchemasSrc,
    /z\.looseObject\(\{\s*\}\)/,
    "IpcSchemas.ts must not contain any hollow z.looseObject({}) placeholder schemas"
  );
  // Also confirm every parameterized CoreLoomIpc channel has a schema in DEFAULT_IPC_ARGS_SCHEMAS
  for (const coreCh of [
    "veloom:core:configure",
    "veloom:core:manual",
    "veloom:core:deliveryReview",
    "veloom:core:deliveryIssue",
    "veloom:core:deliveryBatch",
    "veloom:core:clearSource",
  ]) {
    assert.ok(DEFAULT_IPC_ARGS_SCHEMAS[coreCh], `Missing CoreLoomIpc schema for ${coreCh}`);
  }
});

test("ModelRegistry drives ApiClientStream context windows and stays aligned with GeminiThinking", () => {
  const gpt41Usage = openAiUsage({ prompt_tokens: 1000, completion_tokens: 200 }, "openai/gpt-4.1-20250414");
  assert.equal(gpt41Usage?.size, 1_047_576);

  const gpt5Usage = openAiUsage({ prompt_tokens: 500, completion_tokens: 100 }, "gpt-5");
  assert.equal(gpt5Usage?.size, 400_000);

  const deepseekUsage = openAiUsage({ prompt_tokens: 500, completion_tokens: 100 }, "deepseek-reasoner");
  assert.equal(deepseekUsage?.size, 128_000);

  assert.deepEqual(resolveModelThoughtLevels("gemini-3-pro"), ["low", "high"]);
  assert.deepEqual(geminiThinkingConfig("gemini-3-pro", "high"), { thinkingLevel: "HIGH" });
  assert.equal(geminiThinkingConfig("gemini-3-pro", "medium"), undefined);
  assert.deepEqual(resolveModelThoughtLevels("gemini-3-flash"), ["minimal", "low", "medium", "high"]);
  assert.deepEqual(geminiThinkingConfig("gemini-3-flash", "minimal"), { thinkingLevel: "MINIMAL" });
});

test("CoreCaptureVision visionText repairs trailing-comma fenced JSON via extractStructuredJson", () => {
  const text = visionText({
    text: '```json\n{"text": "发票金额：1200元", "complete": true,}\n```',
    reported: "gpt-4.1",
  });
  assert.equal(text, "发票金额：1200元");
  assert.throws(() => visionText({ text: '{"text":"abc","complete":false}', reported: "gpt-4.1" }));
});

test("VeloomDatabase integrity check detects corruption and quarantineCorruptedDatabase isolates without permanent delete", async () => {
  const dir = mkdtempSync(join(tmpdir(), "veloom-wave5-dbcheck-"));
  try {
    const healthyPath = join(dir, "healthy.sqlite");
    const healthy = new VeloomDatabase(healthyPath);
    healthy.close();

    const inspectDb = new DatabaseSync(healthyPath);
    assert.equal(verifyDatabaseIntegrity(inspectDb).ok, true);
    inspectDb.close();

    const corruptPath = join(dir, "corrupt.sqlite");
    mkdirSync(dir, { recursive: true });
    writeFileSync(corruptPath, Buffer.from("not a valid sqlite file at all", "utf8"));
    assert.throws(() => new VeloomDatabase(corruptPath));

    const moved = quarantineCorruptedDatabase(corruptPath);
    assert.ok(moved && existsSync(moved));
    assert.equal(existsSync(corruptPath), false);
  } finally {
    await moveToSystemTrash(dir).catch(() => {});
  }
});

test("Wave 5 structural budgets, Biome warning ceiling, and PackageRelease CLI parser stay clean", () => {
  assert.equal(parseBiomeSummaryOutput("Found 480 warnings.\nFound 0 errors.").warnings, 480);
  assert.ok(MAX_BIOME_WARNINGS_BASELINE <= 510);

  const parsedArgs = parsePackageReleaseArgs([
    "--target",
    "windows",
    "--arch",
    "x64",
    "--strict",
    "--dry-run",
  ]);
  assert.equal(parsedArgs.target, "windows");
  assert.equal(parsedArgs.arch, "x64");
  assert.equal(parsedArgs.strict, true);
  assert.equal(parsedArgs.dryRun, true);

  const composerLines = readFileSync(
    join(REPO_ROOT, "packages/ui/src/components/Composer.tsx"),
    "utf8"
  ).split("\n").length;
  const chatActionsLines = readFileSync(
    join(REPO_ROOT, "packages/ui/src/app/UseChatActions.ts"),
    "utf8"
  ).split("\n").length;
  const mainIpcCoreLines = readFileSync(join(REPO_ROOT, "apps/desktop/src/MainIpcCore.ts"), "utf8").split(
    "\n"
  ).length;
  assert.ok(composerLines < 820, `Composer.tsx expected < 820 lines, got ${composerLines}`);
  assert.ok(chatActionsLines < 800, `UseChatActions.ts expected < 800 lines, got ${chatActionsLines}`);
  assert.ok(mainIpcCoreLines < 720, `MainIpcCore.ts expected < 720 lines, got ${mainIpcCoreLines}`);

  const assetsDir = join(REPO_ROOT, "dist/ui/assets");
  if (existsSync(assetsDir)) {
    const exportJs = readdirSync(assetsDir).find((name) => /^Export-[A-Za-z0-9_-]+\.js$/.test(name));
    assert.ok(exportJs, "Expected lazy-split Export-*.js chunk");
    const sizeKb = statSync(join(assetsDir, exportJs)).size / 1024;
    assert.ok(sizeKb < 25, `Expected non-docx Export-*.js < 25 kB, got ${sizeKb.toFixed(1)} kB`);
  }
});
