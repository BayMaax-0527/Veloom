import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { TurnInbox } from "@veloom/acp-gateway";
import type { ApiProviderProfile, StreamEvent, TimelineBlock } from "@veloom/shared/Types.js";
import { CircuitOpenError, EndpointCircuitBreaker } from "../packages/shared/src/LlmResilience.js";
import { estimateModelCostUsd, findModelSpec } from "../packages/shared/src/ModelRegistry.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import { applyStreamEventToBlocks, MutableTimelineAccumulator } from "../packages/shared/src/Timeline.js";
import { executeCrossSessionTool, SESSION_SEARCH_TOOL_NAME } from "../apps/desktop/src/CrossSessionTools.js";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import { normalizeProjectPathForCompare } from "../apps/desktop/src/DatabaseSchema.js";
import { DEFAULT_IPC_ARGS_SCHEMAS } from "../apps/desktop/src/IpcSchemas.js";
import { SessionRecoveryManager } from "../apps/desktop/src/SessionRecovery.js";
import { SidechatService } from "../apps/desktop/src/SidechatService.js";
import { SubagentService } from "../apps/desktop/src/SubagentService.js";

const electronStubUrl =
  "data:text/javascript," +
  encodeURIComponent(
    "export const net={},app={getPath:()=>'/tmp'},BrowserWindow={},Menu={},Tray={},ipcMain={},shell={},dialog={},globalShortcut={}," +
      "nativeTheme={},Notification={},session={defaultSession:{resolveProxy:async()=>'DIRECT'}},safeStorage={},screen={},nativeImage={},protocol={};"
  );
const electronHook = registerHooks({
  resolve(name, context, next) {
    return name === "electron" ? { shortCircuit: true, url: electronStubUrl } : next(name, context);
  },
});
const { BoundedLruMap, BoundedLruSet, buildNormalizedPathEnv, buildProbeExecSpec } = await import(
  "../apps/desktop/src/MainRuntime.js"
);
electronHook.deregister();

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function makeDirectProfile(id = "prof-b4"): ApiProviderProfile {
  return {
    id,
    name: "Batch4 Profile",
    protocol: "openai-compatible",
    baseUrl: "https://example.invalid/v1",
    apiKey: "test-key",
    defaultModel: "gpt-4o-mini",
    models: ["gpt-4o-mini"],
    enabled: true,
  };
}

function normalizeBlockIds(blocks: readonly TimelineBlock[]): unknown[] {
  return blocks.map((b) => {
    const copy = { ...b } as Record<string, unknown>;
    if (typeof copy.id === "string") {
      copy.id = copy.id.replace(/-\d+$/, "-#");
    }
    return copy;
  });
}

test("R4-P1-03: normalizeProjectPathForCompare and Database.upsertProject deduplicate case/slash variants", async (t) => {
  assert.equal(
    normalizeProjectPathForCompare("c:/Users/Dev/Repo/", "win32"),
    normalizeProjectPathForCompare("C:\\Users\\Dev\\Repo", "win32")
  );
  assert.equal(normalizeProjectPathForCompare("C:\\\\", "win32"), "c:\\");
  assert.equal(
    normalizeProjectPathForCompare("/Users/Dev/MyRepo/", "darwin"),
    normalizeProjectPathForCompare("/users/dev/myrepo", "darwin")
  );
  assert.notEqual(
    normalizeProjectPathForCompare("/home/Dev/Repo", "linux"),
    normalizeProjectPathForCompare("/home/dev/repo", "linux")
  );
  assert.equal(
    normalizeProjectPathForCompare("/home/Dev/Repo/", "linux"),
    normalizeProjectPathForCompare("/home/Dev/Repo", "linux")
  );

  const db = new VeloomDatabase(":memory:");
  t.after(() => db.close());

  if (process.platform === "darwin" || process.platform === "win32") {
    const first = db.upsertProject("RepoMixed", "/nonexistent/VeloomCaseTest/ProjectAlpha");
    const second = db.upsertProject("RepoLower", "/nonexistent/veloomcasetest/projectalpha/");
    assert.equal(second.id, first.id);
    assert.equal(db.listProjects({ includeHidden: true }).length, 1);

    // Hidden project is un-hidden rather than duplicated when reopened with different casing.
    db.hideProject(first.id);
    assert.equal(db.listProjects().length, 0);
    const reopened = db.upsertProject("RepoReopened", "/nonexistent/VELOOMCASETEST/PROJECTALPHA");
    assert.equal(reopened.id, first.id);
    assert.equal(db.listProjects().length, 1);
  }
});

test("R4-P2-01: scale indexes exist, eliminate Temp B-Trees, and getUsageStats aggregates accurately in SQL", async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), "vl-b4-scale-"));
  const dbPath = join(workDir, "scale.sqlite");
  t.after(async () => {
    await moveToSystemTrash(workDir).catch(() => {});
  });

  // 1. Fresh DB creates all 5 composite/partial scale indexes.
  let db = new VeloomDatabase(dbPath);
  const rawSql = (db as unknown as { db: DatabaseSync }).db;
  const listIndexNames = (conn: DatabaseSync): Set<string> =>
    new Set(
      (
        conn
          .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%'")
          .all() as Array<{ name: string }>
      ).map((r) => r.name)
    );
  const expectedIndexes = [
    "idx_usage_events_session",
    "idx_task_runs_project",
    "idx_sessions_project_order",
    "idx_sessions_running",
    "idx_messages_created",
  ];
  const initialIndexes = listIndexNames(rawSql);
  for (const name of expectedIndexes) {
    assert.ok(initialIndexes.has(name), `Expected index ${name} to exist`);
  }

  // 2. Verify EXPLAIN QUERY PLAN uses the scale indexes without Temp B-Tree sorts.
  const planLines = (sql: string, ...args: Array<string | number>): string =>
    (rawSql.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as Array<{ detail: string }>)
      .map((r) => r.detail)
      .join(" | ");

  const usageSessPlan = planLines(
    "SELECT * FROM usage_events u WHERE u.session_id = ? ORDER BY u.created_at ASC, u.rowid ASC",
    "s1"
  );
  assert.match(usageSessPlan, /idx_usage_events_session/);
  assert.doesNotMatch(usageSessPlan, /TEMP B-TREE/i);

  const taskRunsPlan = planLines(
    "SELECT r.* FROM scheduled_task_runs r WHERE r.project_id = ? ORDER BY r.started_at DESC, r.rowid DESC LIMIT ?",
    "p1",
    40
  );
  assert.match(taskRunsPlan, /idx_task_runs_project/);
  assert.doesNotMatch(taskRunsPlan, /TEMP B-TREE/i);

  const sessionsOrderPlan = planLines(
    "SELECT s.id FROM sessions s WHERE s.project_id = ? ORDER BY s.sort_order ASC, s.updated_at DESC",
    "p1"
  );
  assert.match(sessionsOrderPlan, /idx_sessions_project_order/);
  assert.doesNotMatch(sessionsOrderPlan, /TEMP B-TREE/i);

  const runningSessionsPlan = planLines(
    "SELECT id FROM sessions WHERE running_state IS NOT NULL AND archived = 0 ORDER BY updated_at DESC"
  );
  assert.match(runningSessionsPlan, /idx_sessions_running/);
  assert.doesNotMatch(runningSessionsPlan, /TEMP B-TREE/i);

  const msgRangePlan = planLines(
    "SELECT COUNT(*), SUM(CASE WHEN role = 'assistant' THEN 1 ELSE 0 END) FROM messages WHERE created_at >= ?",
    "2026-01-01T00:00:00Z"
  );
  assert.match(msgRangePlan, /idx_messages_created/);

  // 3. Drop the new indexes on an existing v7 DB and verify reopening recreates them automatically.
  db.close();
  const rawUpgrade = new DatabaseSync(dbPath);
  for (const name of expectedIndexes) rawUpgrade.exec(`DROP INDEX IF EXISTS ${name}`);
  rawUpgrade.close();

  db = new VeloomDatabase(dbPath);
  t.after(() => db.close());
  const restoredIndexes = listIndexNames((db as unknown as { db: DatabaseSync }).db);
  for (const name of expectedIndexes) {
    assert.ok(restoredIndexes.has(name), `Expected index ${name} to be recreated on existing v7 DB`);
  }

  // 4. Verify SQL aggregation parity across 1,000 sub-cent USD charges, CLI vs API, multi-currency breakdowns,
  //    context max tie-breaking, recentEvents 30-row cap, and localActivity.
  const proj = db.upsertProject("UsageScaleProj", workDir);
  const sess = db.createSession(proj.id, "api:openai", "Usage Session");
  db.addMessage({ sessionId: sess.id, role: "user", content: "hello usage" });
  db.addMessage({ sessionId: sess.id, role: "assistant", content: "reply usage" });

  const todayIso = new Date().toISOString();
  const rawConn = (db as unknown as { db: DatabaseSync }).db;
  rawConn.exec("BEGIN IMMEDIATE");
  const ins = rawConn.prepare(
    `INSERT INTO usage_events (
       id, session_id, project_id, source, provider_id, model_id,
       input_tokens, output_tokens, thought_tokens, cached_tokens, total_tokens, tokens_reported,
       context_used, context_size, cost_amount, cost_currency, search_count, duration_ms, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  for (let i = 0; i < 1000; i += 1) {
    ins.run(
      `u-subcent-${i}`,
      sess.id,
      proj.id,
      "loom_auto",
      "api:openai",
      "gpt-4.1-mini",
      10,
      5,
      0,
      2,
      15,
      1,
      i === 500 ? 80_000 : 1_000,
      i === 500 ? 1_047_576 : 128_000,
      0.01,
      "USD",
      i % 100 === 0 ? 1 : 0,
      100,
      todayIso
    );
  }
  rawConn.exec("COMMIT");

  // Add a CLI multi-currency breakdown event and an unpriced chat turn.
  db.recordUsageEvent(
    {
      sessionId: sess.id,
      projectId: proj.id,
      source: "schedule",
      providerId: "codex",
      modelId: "o4-mini",
      inputTokens: 200,
      outputTokens: 100,
      thoughtTokens: 50,
      totalTokens: 350,
      contextUsed: 5000,
      contextSize: 200_000,
      costsByCurrency: { USD: 0.25, EUR: 0.5 },
      durationMs: 400,
    },
    todayIso
  );
  db.recordUsageEvent(
    {
      sessionId: sess.id,
      projectId: proj.id,
      source: "chat",
      providerId: "codex",
      modelId: null,
      totalTokens: 0,
      tokensReported: false,
      durationMs: 200,
    },
    todayIso
  );

  const stats = db.getUsageStats("all", proj.id);
  assert.equal(stats.totals.turns, 1002);
  assert.equal(stats.totals.loomTurns, 1000);
  assert.equal(stats.totals.scheduleRuns, 1);
  assert.equal(stats.totals.chatTurns, 1);
  assert.equal(stats.totals.reportedTokenTurns, 1001);
  assert.equal(stats.totals.totalTokens, 15_350);
  assert.equal(stats.totals.inputTokens, 10_200);
  assert.equal(stats.totals.outputTokens, 5_100);
  assert.equal(stats.totals.thoughtTokens, 50);
  assert.equal(stats.totals.cachedTokens, 2_000);
  assert.equal(stats.totals.searchCount, 10);
  assert.equal(stats.totals.maxContextUsed, 80_000);
  assert.equal(stats.totals.maxContextSize, 1_047_576);
  // 1000 * $0.01 = exact $10 + $0.25 breakdown = $10.25 without float drift
  assert.equal(stats.totals.costsByCurrency.USD, 10.25);
  assert.equal(stats.totals.costsByCurrency.EUR, 0.5);
  assert.equal(stats.totals.costCurrency, null);
  assert.equal(stats.totals.usdUnverifiedTurns, 2);
  assert.equal(stats.totals.loomUsdUnverifiedTurns, 0);

  assert.equal(stats.cliOnlyTotals.turns, 2);
  assert.equal(stats.cliOnlyTotals.totalTokens, 350);
  assert.equal(stats.cliOnlyTotals.reportedTokenTurns, 1);
  assert.equal(stats.cliOnlyTotals.costsByCurrency.USD, 0.25);
  assert.equal(stats.cliOnlyTotals.costsByCurrency.EUR, 0.5);

  assert.equal(stats.recentEvents.length, 30);
  assert.equal(stats.byProvider.length, 2);
  assert.equal(stats.byModel.length, 3);
  assert.equal(stats.localActivity.totalSessions, 1);
  assert.equal(stats.localActivity.totalMessages, 2);
  assert.equal(stats.localActivity.assistantMessages, 1);
});

test("R4-P2-02: BoundedLruSet/Map, SessionRecovery, SidechatService, SubagentService, and EndpointCircuitBreaker bound memory", async (t) => {
  // 1. BoundedLruSet & BoundedLruMap
  const lruSet = new BoundedLruSet<string>(3);
  assert.ok(lruSet instanceof Set);
  lruSet.add("a").add("b").add("c");
  lruSet.add("a"); // refresh 'a' -> order b, c, a
  lruSet.add("d"); // evicts 'b'
  assert.deepEqual([...lruSet], ["c", "a", "d"]);

  const lruMap = new BoundedLruMap<string, number>(2);
  assert.ok(lruMap instanceof Map);
  lruMap.set("k1", 1).set("k2", 2);
  lruMap.set("k1", 10); // refresh k1
  lruMap.set("k3", 3); // evicts k2
  assert.deepEqual(
    [...lruMap.entries()],
    [
      ["k1", 10],
      ["k3", 3],
    ]
  );

  // 2. EndpointCircuitBreaker caps buckets, avoids allocating healthy buckets, deletes on success
  let nowMs = 10_000;
  const breaker = new EndpointCircuitBreaker({
    failureThreshold: 2,
    cooldownMs: 5_000,
    maxBuckets: 3,
    now: () => nowMs,
  });
  breaker.beforeRequest("https://healthy.example.test/v1");
  assert.equal(breaker.bucketCount, 0);
  breaker.recordFailure("https://a.example.test/v1");
  breaker.recordFailure("https://a.example.test/v1"); // open
  breaker.recordFailure("https://b.example.test/v1"); // closed (1 failure)
  breaker.recordFailure("https://c.example.test/v1");
  breaker.recordFailure("https://c.example.test/v1"); // open
  assert.equal(breaker.bucketCount, 3);
  // Adding 4th endpoint evicts closed bucket 'b' first, keeping open circuits 'a' and 'c'
  breaker.recordFailure("https://d.example.test/v1");
  assert.equal(breaker.bucketCount, 3);
  assert.throws(() => breaker.beforeRequest("https://a.example.test/v1"), CircuitOpenError);
  assert.equal(breaker.getState("https://b.example.test/v1").consecutiveFailures, 0);
  // Success removes healthy bucket completely
  nowMs += 5_000;
  breaker.beforeRequest("https://a.example.test/v1");
  breaker.recordSuccess("https://a.example.test/v1");
  assert.equal(breaker.bucketCount, 2);

  // 3. SessionRecoveryManager bounds runGenerations and clears on dismiss/disposeSession
  const db = new VeloomDatabase(":memory:");
  t.after(() => db.close());
  const proj = db.upsertProject("RecProj", "/tmp/rec-proj");
  const recovery = new SessionRecoveryManager({ getDb: () => db, maxTrackedSessions: 3 });
  for (let i = 0; i < 6; i += 1) {
    const s = db.createSession(proj.id, "api:prof-b4", `S${i}`);
    recovery.markTurnRunning(s.id, { turnId: `t-${i}` });
  }
  const genMap = (recovery as unknown as { runGenerations: Map<string, number> }).runGenerations;
  assert.equal(genMap.size, 3);
  const firstTrackedId = [...genMap.keys()][0]!;
  recovery.disposeSession(firstTrackedId);
  assert.equal(genMap.has(firstTrackedId), false);

  // 4. SidechatService evicts oldest settled threads while preserving running threads
  const parent = db.createSession(proj.id, "api:prof-b4", "Parent");
  const closedIds: string[] = [];
  let releaseRunning!: () => void;
  const runningGate = new Promise<void>((r) => {
    releaseRunning = r;
  });
  const sidechat = new SidechatService({
    getSession: (id) => db.getSession(id),
    getProjectPath: (id) => db.getProject(id)?.path,
    listMessages: (id) => db.listMessages(id),
    listApiProfiles: async () => [makeDirectProfile()],
    maxThreadsPerSession: 2,
    maxTotalThreads: 3,
    onEvent: (ev) => {
      if (ev.type === "thread_closed") closedIds.push(ev.sidechatId);
    },
    runDirectPrompt: async ({ onTextDelta }) => {
      await runningGate;
      onTextDelta("done");
      return { stopReason: "end_turn" };
    },
  });
  const t1 = (await sidechat.createSidechat({ parentSessionId: parent.id })).thread!;
  const t2 = (await sidechat.createSidechat({ parentSessionId: parent.id })).thread!;
  const runningPromise = sidechat.sendMessage(t1.id, "keep running");
  // Wait a microtask so t1 enters activeAbort
  await Promise.resolve();
  const t3 = (await sidechat.createSidechat({ parentSessionId: parent.id })).thread!;
  // t1 is running so t2 (settled) must be evicted, never t1
  const remainingIds = sidechat.listSidechats(parent.id).map((th) => th.id);
  assert.equal(remainingIds.length, 2);
  assert.ok(remainingIds.includes(t1.id));
  assert.ok(remainingIds.includes(t3.id));
  assert.ok(closedIds.includes(t2.id));
  releaseRunning();
  await runningPromise;
  await sidechat.disposeAll();

  // 5. SubagentService evicts oldest settled subagents once over maxSettledPerSession
  const subagents = new SubagentService({
    getSession: (id) => db.getSession(id),
    getProject: (id) => db.getProject(id),
    listMessages: (id) => db.listMessages(id),
    listApiProfiles: async () => [makeDirectProfile()],
    maxSettledPerSession: 2,
    maxTotalAgents: 4,
    runDirectSubagent: async ({ agentId }) => ({ text: `ok:${agentId}`, stopReason: "end_turn" }),
  });
  const launchedIds: string[] = [];
  for (let i = 0; i < 4; i += 1) {
    const res = await subagents.launchSubagent({ parentSessionId: parent.id, prompt: `task ${i}` });
    assert.equal(res.ok, true);
    launchedIds.push(res.agent!.id);
    await subagents.waitForTreeWork(parent.id);
  }
  const kept = subagents.listSubagents(parent.id);
  assert.equal(kept.length, 2);
  assert.deepEqual(
    kept.map((a) => a.id),
    launchedIds.slice(-2)
  );
  await subagents.disposeAll();
});

test("R4-P2-03: MutableTimelineAccumulator matches applyStreamEventToBlocks with O(N) streaming throughput", () => {
  const events: StreamEvent[] = [
    { type: "thought_delta", sessionId: "s1", text: "Think 1. " },
    { type: "thought_delta", sessionId: "s1", text: "Think 2." },
    { type: "text_delta", sessionId: "s1", text: "Hello " },
    {
      type: "loom_recall",
      sessionId: "s1",
      hits: [{ docId: "h1", title: "Spec", role: "spec" }],
      linkedClues: [],
    },
    { type: "text_delta", sessionId: "s1", text: "world!" },
    {
      type: "tool_call",
      sessionId: "s1",
      tool: { toolCallId: "tc-1", title: "Read", name: "read_file", kind: "read", status: "in_progress" },
    },
    {
      type: "tool_call_update",
      sessionId: "s1",
      toolCallId: "tc-1",
      status: "completed",
      outputPreview: "ok",
    },
    {
      type: "tool_call_update",
      sessionId: "s1",
      toolCallId: "tc-2",
      title: "Synth",
      status: "completed",
    },
    {
      type: "plan_update",
      sessionId: "s1",
      planId: "plan-1",
      format: "items",
      entries: [{ content: "Step 1", status: "pending" }],
    },
    {
      type: "plan_update",
      sessionId: "s1",
      planId: "plan-1",
      format: "items",
      entries: [{ content: "Step 1", status: "completed" }],
    },
    { type: "plan_removed", sessionId: "s1", planId: "plan-1" },
    { type: "notice", sessionId: "s1", severity: "info", title: "Note", description: "desc" },
    {
      type: "compaction_update",
      sessionId: "s1",
      compactionId: "c1",
      status: "running",
      summaryDelta: "Part 1 ",
    },
    {
      type: "compaction_update",
      sessionId: "s1",
      compactionId: "c1",
      status: "completed",
      summaryDelta: "Part 2",
    },
    {
      type: "web_grounding",
      sessionId: "s1",
      grounding: {
        provider: "brave",
        serviceLabel: "Brave",
        channelKind: "host",
        queries: ["q1"],
        citations: [{ index: 1, title: "A", url: "https://a.test", provider: "brave" }],
        persistAllowed: true,
        searchCount: 1,
      },
    },
    {
      type: "web_grounding",
      sessionId: "s1",
      grounding: {
        provider: "brave",
        serviceLabel: "Brave",
        channelKind: "host",
        queries: ["q2"],
        citations: [{ index: 2, title: "B", url: "https://b.test", provider: "brave" }],
        persistAllowed: true,
        searchCount: 2,
      },
    },
    { type: "image_block", sessionId: "s1", mimeType: "image/png", localPath: "/tmp/a.png" },
    { type: "text_delta", sessionId: "s1", text: "Final." },
  ];

  let immutableBlocks: TimelineBlock[] = [];
  const acc = new MutableTimelineAccumulator();
  assert.equal(acc.hasModelOutput(), false);
  for (const ev of events) {
    immutableBlocks = applyStreamEventToBlocks(immutableBlocks, ev);
    acc.apply(ev);
  }
  assert.equal(acc.hasModelOutput(), true);
  assert.deepEqual(normalizeBlockIds(acc.getBlocks()), normalizeBlockIds(immutableBlocks));

  // Scale check: 10,000 text deltas + 200 tool call updates in linear time.
  acc.reset();
  assert.equal(acc.hasModelOutput(), false);
  const t0 = performance.now();
  for (let i = 0; i < 10_000; i += 1) {
    acc.apply({ type: "text_delta", sessionId: "s1", text: "a" });
  }
  for (let i = 0; i < 200; i += 1) {
    const id = `tc-${i}`;
    acc.apply({
      type: "tool_call",
      sessionId: "s1",
      tool: { toolCallId: id, title: id, kind: "read", status: "in_progress" },
    });
    acc.apply({ type: "tool_call_update", sessionId: "s1", toolCallId: id, status: "completed" });
  }
  const elapsedMs = performance.now() - t0;
  const blocks = acc.getBlocks();
  assert.equal(blocks.length, 201);
  assert.equal(blocks[0]?.type === "text" ? blocks[0].text.length : 0, 10_000);
  assert.ok(elapsedMs < 200, `MutableTimelineAccumulator took ${elapsedMs.toFixed(1)}ms`);

  const turnExecSrc = readFileSync(join(REPO_ROOT, "apps/desktop/src/MainTurnExecution.ts"), "utf8");
  assert.match(turnExecSrc, /new MutableTimelineAccumulator\(\)/);
  assert.doesNotMatch(turnExecSrc, /applyStreamEventToBlocks/);
});

test("R4-P2-04: confirmed zero-caller dead IPC channels are pruned and upsertApiProfile schema is aligned", () => {
  const prunedChannels = [
    "veloom:ext:importPlugin",
    "veloom:webSearch:grantSession",
    "veloom:webSearch:revokeSession",
    "veloom:cua:setAppRule",
    "veloom:cua:revokeSessionGrant",
  ];
  for (const ch of prunedChannels) {
    assert.equal(
      DEFAULT_IPC_ARGS_SCHEMAS[ch],
      undefined,
      `Pruned channel ${ch} must not be in DEFAULT_IPC_ARGS_SCHEMAS`
    );
  }

  const filesToInspect = [
    "apps/desktop/src/Preload.ts",
    "apps/desktop/src/MainIpcPlugins.ts",
    "apps/desktop/src/MainIpcPhase2.ts",
    "apps/desktop/src/MainIpcComputerUse.ts",
    "packages/shared/src/IpcContract.ts",
    "packages/shared/src/BridgeTypes.ts",
    "packages/ui/src/services/VeloomClient.ts",
  ];
  for (const rel of filesToInspect) {
    const src = readFileSync(join(REPO_ROOT, rel), "utf8");
    for (const ch of prunedChannels) {
      assert.equal(src.includes(ch), false, `${rel} must not retain dead channel ${ch}`);
    }
  }

  const upsertSchema = DEFAULT_IPC_ARGS_SCHEMAS["veloom:providers:upsertApiProfile"]!;
  assert.equal(
    upsertSchema.safeParse([{ protocol: "openai-compatible", baseUrl: "https://api.example.test/v1" }])
      .success,
    false
  );
  assert.equal(
    upsertSchema.safeParse([
      {
        id: "openai-work",
        name: "OpenAI Work",
        protocol: "openai-compatible",
        baseUrl: "https://api.openai.com/v1",
        apiKey: "sk-test",
      },
    ]).success,
    true
  );
});

test("R5-P2-02: searchMessagesRows SQL filters prevent archived/other-project starvation and probeLocalCliCommand normalizes Windows PATH/.cmd", (t) => {
  const db = new VeloomDatabase(":memory:");
  t.after(() => db.close());

  const projA = db.upsertProject("Alpha", "/tmp/b4-search-a");
  const projB = db.upsertProject("Beta", "/tmp/b4-search-b");

  // Seed 25 archived sessions in projA and 25 active sessions in projB containing the keyword.
  for (let i = 0; i < 25; i += 1) {
    const archived = db.createSession(projA.id, "api:p", `Archived ${i}`);
    db.addMessage({ sessionId: archived.id, role: "user", content: `alpha_target_token xy archived ${i}` });
    db.setSessionArchived(archived.id, true);

    const other = db.createSession(projB.id, "api:p", `Other ${i}`);
    db.addMessage({ sessionId: other.id, role: "user", content: `alpha_target_token xy other ${i}` });
  }
  const activeIds: string[] = [];
  for (let i = 0; i < 3; i += 1) {
    const active = db.createSession(projA.id, "api:p", `Active ${i}`);
    db.addMessage({ sessionId: active.id, role: "user", content: `alpha_target_token xy active ${i}` });
    activeIds.push(active.id);
  }

  // FTS5 3+ char search with SQL filters returns all 3 active projA sessions without starvation.
  const ftsHits = db.searchMessages("alpha_target_token", projA.id, 10, {
    projectId: projA.id,
    excludeArchived: true,
  });
  assert.equal(ftsHits.length, 3);
  assert.deepEqual(ftsHits.map((h) => h.sessionId).sort(), [...activeIds].sort());

  // Short 2-char LIKE fallback path also respects SQL filters.
  const likeHits = db.searchMessages("xy", projA.id, 10, {
    projectId: projA.id,
    excludeArchived: true,
  });
  assert.equal(likeHits.length, 3);
  assert.deepEqual(likeHits.map((h) => h.sessionId).sort(), [...activeIds].sort());

  // veloom_session_search delegates the SQL filters cleanly.
  const toolRes = executeCrossSessionTool(
    SESSION_SEARCH_TOOL_NAME,
    { query: "alpha_target_token", limit: 5 },
    {
      callerSessionId: activeIds[0]!,
      callerTitle: "Active 0",
      currentProjectId: projA.id,
      db,
      getInbox: () => new TurnInbox(),
      isSessionActive: () => false,
      dispatchIdleTurn: () => {},
    }
  );
  assert.equal(toolRes.isError, undefined);
  const parsed = JSON.parse(toolRes.outputText) as {
    ok: boolean;
    count: number;
    hits: Array<{ sessionId: string }>;
  };
  assert.equal(parsed.ok, true);
  assert.equal(parsed.count, 3);
  assert.deepEqual(parsed.hits.map((h) => h.sessionId).sort(), [...activeIds].sort());

  // Windows PATH deduplication & .cmd exec wrapper.
  const winEnv = buildNormalizedPathEnv(
    { Path: "C:\\Windows\\System32", PATH: "C:\\Tools", SystemRoot: "C:\\Windows" },
    ["C:\\Users\\dev\\AppData\\Roaming\\npm"],
    "win32"
  );
  const pathKeys = Object.keys(winEnv).filter((k) => k.toLowerCase() === "path");
  assert.deepEqual(pathKeys, ["Path"]);
  assert.equal(winEnv.Path, "C:\\Users\\dev\\AppData\\Roaming\\npm;C:\\Windows\\System32;C:\\Tools");
  assert.equal(winEnv.PATH, undefined);

  const cmdSpec = buildProbeExecSpec(
    "C:\\Users\\dev\\AppData\\Roaming\\npm\\dws.cmd",
    ["--version"],
    { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
    "win32"
  );
  assert.deepEqual(cmdSpec, {
    file: "C:\\Windows\\System32\\cmd.exe",
    args: ["/d", "/c", "C:\\Users\\dev\\AppData\\Roaming\\npm\\dws.cmd", "--version"],
  });
  assert.equal(
    buildProbeExecSpec("C:\\npm\\dws.cmd", ["--version&calc"], {}, "win32"),
    null,
    "Shell metacharacters in .cmd args must be rejected"
  );
  assert.deepEqual(buildProbeExecSpec("/usr/local/bin/dws", ["--version"], {}, "darwin"), {
    file: "/usr/local/bin/dws",
    args: ["--version"],
  });
});

test("R1-P3-03: ModelRegistry separates mini/nano/lite pricing (5x-20x) and enforces word-boundary matching", () => {
  const usage = { inputTokens: 1_000_000, outputTokens: 1_000_000 };
  // Flagship vs mini/nano pricing separation
  assert.equal(estimateModelCostUsd("gpt-4.1", usage), 10);
  assert.equal(estimateModelCostUsd("gpt-4.1-mini", usage), 2); // 5x lower
  assert.equal(estimateModelCostUsd("gpt-4.1-nano", usage), 0.5); // 20x lower
  assert.equal(estimateModelCostUsd("gpt-4o", usage), 12.5);
  assert.equal(estimateModelCostUsd("gpt-4o-mini", usage), 0.75); // ~16.7x lower
  assert.equal(estimateModelCostUsd("gpt-5", usage), 11.25);
  assert.equal(estimateModelCostUsd("gpt-5-mini", usage), 2.25); // 5x lower
  assert.equal(estimateModelCostUsd("gpt-5-nano", usage), 0.45); // 25x lower
  assert.equal(estimateModelCostUsd("o3", usage), 10);
  assert.equal(estimateModelCostUsd("o3-mini", usage), 5.5);
  assert.equal(estimateModelCostUsd("gemini-2.5-flash", usage), 0.75);
  assert.equal(estimateModelCostUsd("gemini-2.5-flash-lite", usage), 0.5);

  // Dated / namespaced mini/nano variants must resolve to their own tier, never flagship
  assert.equal(findModelSpec("openai/gpt-4.1-mini-2025-04-14")?.id, "gpt-4.1-mini");
  assert.equal(estimateModelCostUsd("openai/gpt-4.1-mini-2025-04-14", usage), 2);
  assert.equal(findModelSpec("gpt-4.1-nano-2025-04-14")?.id, "gpt-4.1-nano");
  assert.equal(findModelSpec("gpt-4o-mini-2024-07-18")?.id, "gpt-4o-mini");

  // Strict token-boundary & capability conflict guards
  assert.equal(findModelSpec("deepseek-v3.2-reasoner"), null);
  assert.equal(findModelSpec("deepseek-v3-reasoner"), null);
  assert.equal(findModelSpec("qwen2.50-72b"), null);
  assert.equal(findModelSpec("gpt-5-custom-mini"), null);
  assert.equal(findModelSpec("gpt-4.1-custom-nano"), null);

  // Legitimate dated/instruct suffix variants still resolve cleanly
  assert.equal(findModelSpec("deepseek-v3-0324")?.id, "deepseek-chat");
  assert.equal(findModelSpec("deepseek-ai/deepseek-v3-0324")?.id, "deepseek-chat");
  assert.equal(findModelSpec("qwen2.5-72b-instruct")?.id, "qwen-max");
  assert.equal(findModelSpec("o3-2025-04-16")?.id, "o3");
});
