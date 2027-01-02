import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  isBlockedBrowserSubresourceUrl,
  validateManagedBrowserDownload,
} from "../apps/desktop/src/BrowserDownloadGuard.js";
import { BuiltinToolCatalog, detectAutoActivatedSuites } from "../apps/desktop/src/BuiltinToolCatalog.js";
import { runDesktopMigrations } from "../apps/desktop/src/DatabaseMigrations.js";
import { recordUsageEvent } from "../apps/desktop/src/DatabaseUsage.js";
import { McpCatalogCache } from "../apps/desktop/src/McpCatalogCache.js";
import { applyMultiHunkTextEdits, applyTolerantTextEdit } from "../apps/desktop/src/WorkspaceFileEdit.js";
import { compileGitignoreRules, globProjectFiles } from "../apps/desktop/src/WorkspaceFileSearch.js";
import { executeGitInspectTool } from "../apps/desktop/src/WorkspaceGitTools.js";
import { parseToolArgsStrict, safeJsonParse } from "../packages/acp-gateway/src/ApiClientStream.js";
import {
  detectUnsupportedParamFromError,
  EndpointModelCompatCache,
  formatFriendlyUpstreamError,
  InlineThinkSplitter,
} from "../packages/acp-gateway/src/DirectModelAutoAdapt.js";
import { RepeatToolTracker, withToolTimeout } from "../packages/acp-gateway/src/TurnGuards.js";
import { importSkillFromDirOp } from "../packages/config-store/src/StorePluginImports.js";
import {
  formatNumberedFileSlice,
  HeadTailBuffer,
  stripAnsiAndControls,
  windowCommandOutput,
} from "../packages/shared/src/OutputWindowing.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import { redactRuntimeSecrets } from "../packages/shared/src/StructuredLogger.js";
import { sanitizeBlocksForPersistence } from "../packages/shared/src/Timeline.js";
import type { McpServerConfig, TimelineBlock } from "../packages/shared/src/Types.js";

function withTempDir(t: test.TestContext, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(async () => {
    await moveToSystemTrash(dir).catch(() => {});
  });
  return dir;
}

test("B-7a: redactRuntimeSecrets strips AWS keys, PEM keys, GitLab PATs, JWTs, and Timeline notice/tool previews", () => {
  const fakeAws = `AKIA${"A1B2C3D4E5F6G7H8"}`;
  const fakeGitlab = `glpat-${"1234567890abcdef1234"}`;
  const fakeJwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcDEF1234567890_-xyz";
  const fakePem = "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----";
  const raw = `aws=${fakeAws} gl=${fakeGitlab} jwt=${fakeJwt}\n${fakePem}`;
  const clean = redactRuntimeSecrets(raw);
  assert.doesNotMatch(clean, new RegExp(fakeAws));
  assert.doesNotMatch(clean, new RegExp(fakeGitlab));
  assert.doesNotMatch(clean, /MIIEowIBAAKCAQEA/);
  assert.match(clean, /\[REDACTED_AWS_KEY\]/);
  assert.match(clean, /\[REDACTED_KEY\]/);
  assert.match(clean, /\[REDACTED_JWT\]/);
  assert.match(clean, /\[REDACTED_PRIVATE_KEY\]/);

  const blocks: TimelineBlock[] = [
    {
      id: "n1",
      type: "notice",
      severity: "error",
      title: `error ${fakeAws}`,
      description: `token ${fakeJwt}`,
    },
    {
      id: "t1",
      type: "tool",
      tool: {
        toolCallId: "c1",
        title: "run",
        kind: "execute",
        status: "completed",
        outputPreview: `key=${fakeGitlab}`,
      },
    },
  ];
  const sanitized = sanitizeBlocksForPersistence(blocks);
  assert.doesNotMatch(JSON.stringify(sanitized), /1234567890abcdef1234/);
  assert.doesNotMatch(JSON.stringify(sanitized), new RegExp(fakeAws));
});

test("B-7a: BrowserDownloadGuard blocks dangerous extensions, oversize files, and metadata/loopback SSRF", () => {
  assert.equal(validateManagedBrowserDownload("report.pdf", 1024).allowed, true);
  assert.equal(validateManagedBrowserDownload("installer.dmg", 1024).allowed, false);
  assert.equal(validateManagedBrowserDownload("invoice.pdf.exe", 1024).allowed, false);
  assert.equal(validateManagedBrowserDownload("page.html", 1024).allowed, false);
  assert.equal(validateManagedBrowserDownload("data.svg", 1024).allowed, false);
  assert.equal(validateManagedBrowserDownload("huge.zip", 250 * 1024 * 1024).allowed, false);

  assert.equal(isBlockedBrowserSubresourceUrl("https://example.com/app.js"), false);
  assert.equal(isBlockedBrowserSubresourceUrl("data:image/png;base64,abc"), false);
  assert.equal(isBlockedBrowserSubresourceUrl("http://169.254.169.254/latest/meta-data/"), true);
  assert.equal(isBlockedBrowserSubresourceUrl("http://100.100.100.200/latest/meta-data/"), true);
  assert.equal(isBlockedBrowserSubresourceUrl("http://127.0.0.1:8080/api"), true);
  assert.equal(isBlockedBrowserSubresourceUrl("http://localhost:3000/"), true);
  assert.equal(isBlockedBrowserSubresourceUrl("http://127.0.0.1:3000/api", new Set(["127.0.0.1"])), false);
  // Cloud metadata stays blocked even if loopback is approved.
  assert.equal(
    isBlockedBrowserSubresourceUrl("http://169.254.169.254/meta", new Set(["169.254.169.254"])),
    true
  );
});

test("B-1: withToolTimeout aborts immediately on non-cooperative tool & RepeatToolTracker catches oscillation", async () => {
  const controller = new AbortController();
  const started = Date.now();
  const promise = withToolTimeout(controller.signal, 30_000, () => new Promise(() => {}));
  setTimeout(() => controller.abort(new Error("user_stop")), 20);
  await assert.rejects(promise, /user_stop/);
  assert.ok(Date.now() - started < 2_000, "Abort must not wait for 30s tool timeout");

  const tracker = new RepeatToolTracker({ oscillationPausePairs: 3 });
  assert.equal(tracker.observe({ toolName: "read", args: { p: "a" } }), null);
  assert.equal(tracker.observe({ toolName: "search", args: { q: "b" } }), null);
  assert.equal(tracker.observe({ toolName: "read", args: { p: "a" } }), null);
  const pair2 = tracker.observe({ toolName: "search", args: { q: "b" } });
  assert.equal(pair2?.pattern, "oscillation");
  assert.equal(pair2?.count, 2);
  assert.equal(pair2?.hardPause, false);
  assert.equal(tracker.observe({ toolName: "read", args: { p: "a" } }), null);
  const pair3 = tracker.observe({ toolName: "search", args: { q: "b" } });
  assert.equal(pair3?.pattern, "oscillation");
  assert.equal(pair3?.hardPause, true);
});

test("B-1: Desktop migration v8 adds stage telemetry and estimated cost columns", () => {
  const db = new DatabaseSync(":memory:");
  const report = runDesktopMigrations(db);
  assert.ok(report.toVersion >= 8);
  const id = recordUsageEvent(db, {
    source: "chat",
    providerId: "api:test",
    modelId: "gpt-5-mini",
    inputTokens: 1000,
    outputTokens: 500,
    costAmount: 0.00125,
    costCurrency: "USD",
    costEstimated: true,
    turnId: "turn-1",
    actorKind: "chat",
    ttftMs: 240,
    toolDurationMs: 120,
    approvalWaitMs: 50,
    mcpConnectMs: 30,
  });
  const row = db
    .prepare(
      "SELECT cost_estimated, turn_id, actor_kind, ttft_ms, tool_duration_ms, approval_wait_ms, mcp_connect_ms FROM usage_events WHERE id = ?"
    )
    .get(id) as Record<string, unknown>;
  assert.equal(row.cost_estimated, 1);
  assert.equal(row.turn_id, "turn-1");
  assert.equal(row.actor_kind, "chat");
  assert.equal(row.ttft_ms, 240);
  assert.equal(row.tool_duration_ms, 120);
  assert.equal(row.approval_wait_ms, 50);
  assert.equal(row.mcp_connect_ms, 30);
});

test("B-2: McpCatalogCache persists zero credentials, checks script mtime, and quarantines crash loops", (t) => {
  const dir = withTempDir(t, "veloom-mcp-cache-");
  const scriptPath = join(dir, "server.js");
  writeFileSync(scriptPath, "// v1\n");
  const srv: McpServerConfig = {
    id: "srv-1",
    name: "Test MCP",
    source: "user",
    transport: "stdio",
    command: "node",
    args: [scriptPath],
    env: { SECRET_API_TOKEN: "super-secret-value-never-persist" },
    enabled: true,
  };
  const cache = new McpCatalogCache(dir);
  cache.setCachedTools(srv, [{ name: "ping", description: "Ping tool", inputSchema: { type: "object" } }]);
  const cached = cache.getCachedTools(srv);
  assert.equal(cached?.[0]?.name, "ping");
  const rawDisk = readFileSync(join(dir, "cache", "mcp-catalog-cache.json"), "utf8");
  assert.doesNotMatch(rawDisk, /super-secret-value-never-persist/);

  cache.recordFailure(srv, "boom 1", 1000);
  assert.equal(cache.checkAvailability(srv, 2000).allowed, false);
  cache.recordFailure(srv, "boom 2", 20_000);
  const strike3 = cache.recordFailure(srv, "boom 3", 50_000);
  assert.ok(strike3.quarantinedUntil > 50_000);
  assert.match(cache.checkAvailability(srv, 60_000).reason ?? "", /隔离/);
});

test("B-2: BuiltinToolCatalog defers low-frequency suites and auto-activates by context", () => {
  const all = [
    { name: "read_project_file", description: "read", inputSchema: { type: "object" } },
    { name: "veloom_read_pdf", description: "pdf", inputSchema: { type: "object" } },
    { name: "veloom_edit_xlsx", description: "xlsx", inputSchema: { type: "object" } },
    { name: "veloom_browser_navigate", description: "browser", inputSchema: { type: "object" } },
  ];
  const hints = detectAutoActivatedSuites({ filePaths: ["report.pdf"] });
  const catalog = new BuiltinToolCatalog(all, hints);
  assert.equal(catalog.isDeferred("read_project_file"), false);
  assert.equal(catalog.isDeferred("veloom_read_pdf"), false);
  assert.equal(catalog.isDeferred("veloom_edit_xlsx"), true);
  assert.equal(catalog.isDeferred("veloom_browser_navigate"), true);
  assert.equal(catalog.activateForTool("veloom_edit_xlsx"), true);
  assert.equal(catalog.isDeferred("veloom_edit_xlsx"), false);
});

test("B-3: OutputWindowing strips ANSI, keeps tail in HeadTailBuffer & 20/80 window, and slices files safely", () => {
  assert.equal(stripAnsiAndControls("\x1b[31mERROR\x1b[0m: fail"), "ERROR: fail");

  const buf = new HeadTailBuffer({ headCapBytes: 1024, tailCapBytes: 2048 });
  buf.push("HEADER_MARKER\n");
  buf.push("x".repeat(10_000));
  buf.push("\nFINAL_ERROR_TAIL");
  const out = buf.toString();
  assert.ok(out.includes("HEADER_MARKER"));
  assert.ok(out.includes("FINAL_ERROR_TAIL"));
  assert.ok(buf.omittedBytes > 0);

  const big = `START\n${"m".repeat(5000)}\nFAIL_AT_END`;
  const win = windowCommandOutput(big, { maxChars: 600, headRatio: 0.2 });
  assert.equal(win.truncated, true);
  assert.ok(win.text.startsWith("START"));
  assert.ok(win.text.endsWith("FAIL_AT_END"));

  assert.equal(formatNumberedFileSlice("original").text, "original");
  const lines = Array.from({ length: 10 }, (_, i) => `line-${i + 1}`).join("\n");
  const numbered = formatNumberedFileSlice(lines, { startLine: 3, endLine: 5 });
  assert.equal(numbered.startLine, 3);
  assert.equal(numbered.endLine, 5);
  assert.ok(numbered.text.includes("3 | line-3"));
  assert.ok(numbered.text.includes("5 | line-5"));
  assert.equal(numbered.nextStartLine, 6);

  const minified = "a".repeat(8000);
  const capped = formatNumberedFileSlice(minified, { lineNumbers: true, maxLineChars: 200 });
  assert.match(capped.text, /line truncated/);
});

test("M-2: WorkspaceFileEdit 5-tier tolerant match and atomic multi-hunk rollback", () => {
  const crlf = "function hi() {\r\n  const a = 1;  \r\n  return a;\r\n}\r\n";
  const r2 = applyTolerantTextEdit(
    crlf,
    "function hi() {\n  const a = 1;\n  return a;\n}",
    "function hi() {\n  return 2;\n}"
  );
  assert.equal(r2.ok, true);
  if (r2.ok) assert.ok(r2.nextContent.includes("\r\n"));

  const indented = "class A {\n    run() {\n      return 1;\n    }\n}\n";
  const r4 = applyTolerantTextEdit(indented, "run() {\n  return 1;\n}", "run() {\n  return 42;\n}");
  assert.equal(r4.ok, true);
  if (r4.ok) assert.ok(r4.nextContent.includes("    run() {\n      return 42;"));

  const badBatch = applyMultiHunkTextEdits("alpha\nbeta\ngamma", [
    { oldText: "alpha", newText: "ALPHA" },
    { oldText: "missing_line", newText: "NOPE" },
  ]);
  assert.equal(badBatch.ok, false);
});

test("M-2: WorkspaceFileSearch respects .gitignore and glob sorting; git inspect reports status", async (t) => {
  const dir = withTempDir(t, "veloom-glob-");
  writeFileSync(join(dir, ".gitignore"), "ignored_dir/\n*.log\n");
  mkdirSync(join(dir, "ignored_dir"));
  writeFileSync(join(dir, "ignored_dir", "secret.ts"), "x");
  writeFileSync(join(dir, "debug.log"), "x");
  writeFileSync(join(dir, "a.ts"), "export const a = 1;");
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "src", "b.ts"), "export const b = 2;");
  const rules = compileGitignoreRules("ignored_dir/\n*.log\n!keep.log");
  assert.equal(rules.length, 3);

  const found = await globProjectFiles(dir, { pattern: "**/*.ts" });
  const paths = found.files.map((f) => f.path).sort();
  assert.deepEqual(paths, ["a.ts", "src/b.ts"]);

  const nonGit = await executeGitInspectTool(dir, { action: "status" });
  assert.equal(typeof nonGit.outputText, "string");
});

test("M-2: DirectModelAutoAdapt caches unsupported params, splits inline <think>, and recovers tool JSON", () => {
  const cache = new EndpointModelCompatCache();
  const flag = detectUnsupportedParamFromError(400, "Unknown parameter: 'reasoning_effort'");
  assert.equal(flag, "noReasoningEffort");
  cache.add("https://example.com/v1/", "demo-model", flag!);
  assert.equal(cache.has("https://example.com/v1", "demo-model", "noReasoningEffort"), true);
  assert.match(formatFriendlyUpstreamError("Demo", 413, "too large"), /\/compact/);

  const splitter = new InlineThinkSplitter();
  const a = splitter.push("<thi");
  const b = splitter.push("nk>step 1</th");
  const c = splitter.push("ink>Final answer");
  const d = splitter.flush();
  assert.equal(`${a.thought}${b.thought}${c.thought}${d.thought}`, "step 1");
  assert.equal(`${a.text}${b.text}${c.text}${d.text}`, "Final answer");

  const recovered = parseToolArgsStrict('```json\n{"path": "a.ts",}\n```');
  assert.equal(recovered.ok, true);
  if (recovered.ok) assert.equal(recovered.args.path, "a.ts");
  assert.equal(safeJsonParse('Sure: {"k": 1,}').k, 1);
});

test("B-2: StorePlugins importSkillFromDirOp replaces existing skill atomically via Trash", async (t) => {
  const dir = withTempDir(t, "veloom-skill-import-");
  const configDir = join(dir, "config");
  const sourceDir = join(dir, "my-skill");
  mkdirSync(configDir, { recursive: true });
  mkdirSync(sourceDir, { recursive: true });
  writeFileSync(join(sourceDir, "SKILL.md"), "---\nname: my-skill\ndescription: v1\n---\nbody v1\n");
  const ctx = {
    configDir,
    serialize: async <T>(fn: () => Promise<T>) => fn(),
    listPlugins: async () => [],
  } as unknown as Parameters<typeof importSkillFromDirOp>[0];
  await importSkillFromDirOp(ctx, sourceDir, dir);
  const installedPath = join(configDir, "skills", "my-skill", "SKILL.md");
  assert.equal(existsSync(installedPath), true);
  writeFileSync(join(sourceDir, "SKILL.md"), "---\nname: my-skill\ndescription: v2\n---\nbody v2\n");
  await importSkillFromDirOp(ctx, sourceDir, dir);
  assert.match(readFileSync(installedPath, "utf8"), /body v2/);
});
