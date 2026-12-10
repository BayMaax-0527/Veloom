import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  buildFallbackWelcomeGreetings,
  buildWelcomeContextSnapshot,
  extractPiggybackWelcomeGreetings,
  getWelcomeTimePeriod,
  LoomKernel,
  parseWelcomeGreetingCandidates,
  persistPiggybackWelcomeGreetingFromSummary,
  readWelcomeGreetingCache,
  selectDisplayWelcomeGreeting,
  shouldRefreshWelcomeGreeting,
} from "../packages/context-loom/src/Index.js";
import {
  GLOBAL_LOOM_ID,
  type FileEntry,
  type LoomActionItem,
  type LoomDocSummaryCard,
  type LoomWelcomeGreetingCache,
} from "../packages/shared/src/Types.js";
import { buildWelcomeLaunchpadCards, type WelcomeProjectRun } from "../packages/ui/src/components/ChatWelcomeLaunchpadModel.js";
import {
  refreshWelcomeGreetingInBackground,
  resetWelcomeGreetingBackoffForTest,
} from "../apps/desktop/src/WelcomeGreetingService.js";
import type { ConfigStore } from "../packages/config-store/src/Store.js";
import type { VeloomDatabase } from "../apps/desktop/src/Database.js";

function makeAction(overrides: Partial<LoomActionItem>): LoomActionItem {
  return {
    actionId: overrides.actionId ?? "act-1",
    projectId: GLOBAL_LOOM_ID,
    actionKind: overrides.actionKind ?? "todo",
    origin: overrides.origin ?? "ai",
    domainScope: overrides.domainScope ?? "work",
    status: overrides.status ?? "pending",
    dueAt: overrides.dueAt ?? null,
    snoozedUntil: overrides.snoozedUntil ?? null,
    title: overrides.title ?? "测试待办事项",
    shortLabel: overrides.shortLabel ?? "",
    ownerPrincipal: "owner",
    reasoningView: {
      origin: "",
      goal: "",
      considerations: "",
      appliedRules: [],
      risks: [],
      simulationCheck: "",
    },
    compiledAnchorIds: [],
    compiledInferenceIds: [],
    compiledRuleIds: [],
    evidenceVersionIds: [],
    conflictSlotKey: null,
    threadKey: null,
    fingerprint: "fp-1",
    staleNeedsRefresh: false,
    staleReason: null,
    approvalHash: null,
    aiDraftText: overrides.aiDraftText ?? null,
    draftText: overrides.draftText ?? null,
    dispatchPreview: null,
    aiExecutionPlan: overrides.aiExecutionPlan ?? null,
    executionPlan: overrides.executionPlan ?? null,
    linkedSessionId: null,
    executionSummary: null,
    producedArtifacts: [],
    decisionOptions: [],
    chosenOptionId: null,
    chosenSummary: null,
    createdAt: overrides.createdAt ?? "2026-12-10T01:00:00.000Z",
    updatedAt: overrides.updatedAt ?? "2026-12-10T02:00:00.000Z",
  };
}

function makeDoc(overrides: Partial<LoomDocSummaryCard>): LoomDocSummaryCard {
  return {
    docId: overrides.docId ?? "doc-1",
    slug: overrides.slug ?? "talent-review",
    title: overrides.title ?? "Q4 人才盘点主线",
    role: overrides.role ?? "matter",
    lifecycle: overrides.lifecycle ?? "active",
    temperature: overrides.temperature ?? "hot",
    cadence: overrides.cadence ?? "evergreen",
    rhythm: null,
    sensitivity: "internal",
    semanticSummary: "摘要",
    eventAt: overrides.eventAt ?? "2026-12-10T03:00:00.000Z",
    bodyCharCount: 400,
    semanticStale: false,
    salienceScore: 0.9,
    tags: [],
    updatedAt: overrides.updatedAt ?? "2026-12-10T05:00:00.000Z",
  };
}

test("welcome greeting parses, sanitizes, and extracts piggyback JSON from Loom reason summary", () => {
  const parsed = parseWelcomeGreetingCandidates(
    '```json\n{"candidates":["✨ 大白，先看人才盘点草稿吗！！","短","这是一条故意写得特别特别特别特别特别特别特别特别特别长超标很多的欢迎语","周五收尾，脉络有几处新变化值得过目"]}\n```'
  );
  assert.deepEqual(parsed, [
    "大白，先看人才盘点草稿吗",
    "周五收尾，脉络有几处新变化值得过目",
  ]);

  const rawSummary = [
    "已完成本轮正向推演，提交 1 条待办草稿。",
    'VELOOM_GREETING_JSON: {"candidates":["人才盘点方案草稿已备好，先过目吗？","手头主线清晰，准备先推进哪一项？"]}',
  ].join("\n");
  assert.deepEqual(extractPiggybackWelcomeGreetings(rawSummary), [
    "人才盘点方案草稿已备好，先过目吗？",
    "手头主线清晰，准备先推进哪一项？",
  ]);
});

test("welcome greeting piggyback persists into LoomKernel cursor and respects staleness policy", () => {
  const dir = mkdtempSync(join(tmpdir(), "veloom-welcome-kernel-"));
  try {
    const kernel = new LoomKernel({ dataRoot: dir, projectId: GLOBAL_LOOM_ID });
    try {
      kernel.setSelfAnchor({ ownerName: "大白", role: "HRD" });
      const now = new Date("2026-12-10T15:30:00+08:00");
      const saved = persistPiggybackWelcomeGreetingFromSummary({
        kernel,
        summaryText: '总结完成。\nVELOOM_GREETING_JSON: {"candidates":["大白，下午继续推人才盘点吗？","手头两件重点已梳理好，先看哪件？"]}',
        projectName: "测试",
        now,
      });
      assert.ok(saved);
      assert.equal(saved.source, "llm");
      assert.equal(saved.period, "afternoon");

      const loaded = readWelcomeGreetingCache(kernel);
      assert.deepEqual(loaded, saved);

      const sameSnap = buildWelcomeContextSnapshot({
        selfAnchor: kernel.getSelfAnchor(),
        actions: [],
        docs: [],
        projectName: "测试",
        now: new Date("2026-12-10T16:10:00+08:00"),
      });
      assert.equal(shouldRefreshWelcomeGreeting(loaded, sameSnap, new Date("2026-12-10T16:10:00+08:00").getTime()), false);

      // Cross time period (evening) forces refresh
      const eveningDate = new Date("2026-12-10T19:30:00+08:00");
      assert.equal(getWelcomeTimePeriod(eveningDate), "evening");
      const eveningSnap = buildWelcomeContextSnapshot({
        selfAnchor: kernel.getSelfAnchor(),
        actions: [],
        docs: [],
        projectName: "测试",
        now: eveningDate,
      });
      assert.equal(shouldRefreshWelcomeGreeting(loaded, eveningSnap, eveningDate.getTime()), true);

      // Display selector rotates cleanly on cached LLM candidates and falls back cleanly next day
      const pick0 = selectDisplayWelcomeGreeting({
        cache: loaded,
        snapshot: sameSnap,
        rotationSeed: 0,
        nowMs: new Date("2026-12-10T16:10:00+08:00").getTime(),
      });
      const pick1 = selectDisplayWelcomeGreeting({
        cache: loaded,
        snapshot: sameSnap,
        rotationSeed: 1,
        nowMs: new Date("2026-12-10T16:10:00+08:00").getTime(),
      });
      assert.equal(pick0.source, "llm");
      assert.notEqual(pick0.text, pick1.text);

      const nextDay = new Date("2026-12-11T10:00:00+08:00");
      const nextDaySnap = buildWelcomeContextSnapshot({
        selfAnchor: kernel.getSelfAnchor(),
        actions: [],
        docs: [],
        projectName: "测试",
        now: nextDay,
      });
      const nextDayPick = selectDisplayWelcomeGreeting({
        cache: loaded,
        snapshot: nextDaySnap,
        rotationSeed: 0,
        nowMs: nextDay.getTime(),
      });
      assert.equal(nextDayPick.source, "local");
      assert.ok(nextDayPick.text.length >= 6);
    } finally {
      kernel.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("welcome fallback greetings adapt to draft-ready todos, late-night rhythm, and empty cold start", () => {
  const lateNight = new Date("2026-12-10T23:20:00+08:00");
  const snapLate = buildWelcomeContextSnapshot({
    selfAnchor: {
      projectId: GLOBAL_LOOM_ID,
      ownerPrincipal: "u",
      ownerName: "大白",
      ownerAliases: [],
      role: "HRD",
      goal: "",
      bias: "",
      updatedAt: lateNight.toISOString(),
    },
    actions: [
      makeAction({
        actionId: "a-draft",
        title: "Q4 人才盘点汇报邮件",
        actionKind: "draft",
        status: "draft_saved",
        aiDraftText: "草稿正文",
      }),
    ],
    docs: [makeDoc({ title: "组织能力诊断", updatedAt: "2026-12-10T14:00:00.000Z" })],
    now: lateNight,
  });
  const lateLines = buildFallbackWelcomeGreetings(snapLate);
  assert.ok(lateLines.some((l) => l.includes("夜深了")));
  assert.ok(lateLines.some((l) => l.includes("草稿")));

  const emptySnap = buildWelcomeContextSnapshot({
    projectName: "测试",
    now: new Date("2026-12-10T15:00:00+08:00"),
  });
  const emptyLines = buildFallbackWelcomeGreetings(emptySnap);
  assert.ok(emptyLines.length >= 2);
  assert.ok(emptyLines.some((l) => l.includes("测试")));
});

test("launchpad card builder stays empty on cold start and builds prioritized direct-link cards", () => {
  const now = new Date("2026-12-10T15:30:00+08:00");

  // 1. Cold start -> 0 cards (never empty-shell placeholders)
  assert.deepEqual(
    buildWelcomeLaunchpadCards({ actions: [], docs: [], recentRuns: [], recentFiles: [], now }),
    []
  );

  // 2. Active todos + Loom docs + scheduled brief -> 3 prioritized cards with exact deep-link targets
  const actions: LoomActionItem[] = [
    makeAction({
      actionId: "closed-1",
      title: "已完成事项",
      status: "completed",
    }),
    makeAction({
      actionId: "snoozed-1",
      title: "延后事项",
      status: "pending",
      snoozedUntil: "2026-12-20T00:00:00.000Z",
    }),
    makeAction({
      actionId: "draft-1",
      title: "校准方案草稿",
      actionKind: "draft",
      status: "draft_saved",
      aiDraftText: "草稿",
    }),
    makeAction({
      actionId: "overdue-1",
      title: "确认年度晋升名单",
      status: "pending",
      dueAt: "2026-12-09T10:00:00+08:00",
    }),
  ];
  const docs: LoomDocSummaryCard[] = [
    makeDoc({ docId: "doc-cold", title: "旧归档", temperature: "cold", updatedAt: "2026-12-10T07:00:00.000Z" }),
    makeDoc({ docId: "doc-superseded", title: "已替代旧版", lifecycle: "superseded", updatedAt: "2026-12-10T07:10:00.000Z" }),
    makeDoc({ docId: "doc-new", title: "年度组织盘点", updatedAt: "2026-12-10T07:20:00.000Z" }),
  ];
  const runs: WelcomeProjectRun[] = [
    {
      id: "run-1",
      taskId: "task-1",
      taskName: "工作日晨间简报",
      projectId: "proj-1",
      providerId: "codex",
      status: "succeeded",
      startedAt: "2026-12-10T00:50:00.000Z",
      scheduledAt: "2026-12-10T00:50:00.000Z",
      finishedAt: "2026-12-10T00:52:00.000Z",
      summary: "今日 3 项重点",
      output: "简报正文",
      error: null,
    },
  ];
  const files: FileEntry[] = [
    {
      name: "README.md",
      path: "/tmp/p/README.md",
      relativePath: "README.md",
      isDirectory: false,
      size: 100,
      mtimeMs: now.getTime() - 10_000,
      ext: ".md",
    },
  ];

  const cards = buildWelcomeLaunchpadCards({ actions, docs, recentRuns: runs, recentFiles: files, now });
  assert.equal(cards.length, 3);
  assert.equal(cards[0]!.id, "todos");
  assert.equal(cards[0]!.headerMeta, "2 项");
  assert.deepEqual(cards[0]!.rows[0]!.target, { kind: "todo", actionId: "overdue-1" });
  assert.equal(cards[0]!.rows[0]!.badge, "逾期");
  assert.deepEqual(cards[0]!.rows[1]!.target, { kind: "todo", actionId: "draft-1" });
  assert.equal(cards[0]!.rows[1]!.badge, "草稿");

  assert.equal(cards[1]!.id, "loom");
  assert.equal(cards[1]!.rows.length, 1);
  assert.deepEqual(cards[1]!.rows[0]!.target, { kind: "loom_doc", docId: "doc-new" });

  assert.equal(cards[2]!.id, "schedule");
  assert.deepEqual(cards[2]!.rows[0]!.target, { kind: "schedule_run", runId: "run-1", taskId: "task-1" });

  // 3. No scheduled runs -> Card 3 gracefully falls back to recent workspace files (filtering dotfiles)
  const fallbackCards = buildWelcomeLaunchpadCards({
    actions,
    docs,
    recentRuns: [],
    recentFiles: [
      {
        name: ".DS_Store",
        path: "/tmp/p/.DS_Store",
        relativePath: ".DS_Store",
        isDirectory: false,
        size: 10,
        mtimeMs: now.getTime(),
        ext: "",
      },
      ...files,
    ],
    now,
  });
  assert.equal(fallbackCards[2]!.id, "files");
  assert.deepEqual(fallbackCards[2]!.rows[0]!.target, { kind: "space_file", relativePath: "README.md" });
});

test("refreshWelcomeGreetingInBackground caches LLM greetings and skips redundant calls while fresh", async () => {
  resetWelcomeGreetingBackoffForTest();
  const dir = mkdtempSync(join(tmpdir(), "veloom-welcome-svc-"));
  let runnerCalls = 0;
  let updatedEvents = 0;
  const mockDb = {
    getProject: () => ({ id: "p1", name: "测试", path: dir }),
    listProjects: () => [{ id: "p1", name: "测试", path: dir }],
    listProjectTaskRuns: () => [],
    recordUsageEvent: () => "u1",
  } as unknown as VeloomDatabase;
  const mockConfig = {
    getAppPreferences: async () => ({
      defaultProviderId: "codex",
      defaultModelId: null,
      loomBackgroundProviderId: null,
      loomBackgroundModelId: null,
      quietHours: { enabled: false, start: "22:00", end: "08:00" },
    }),
    listApiProfiles: async () => [],
  } as unknown as ConfigStore;

  try {
    const now = new Date("2026-12-10T15:30:00+08:00");
    const first: LoomWelcomeGreetingCache | null = await refreshWelcomeGreetingInBackground({
      dataDir: dir,
      db: mockDb,
      configStore: mockConfig,
      fetchImpl: fetch,
      projectId: "p1",
      now,
      onLoomUpdated: (_id, reason) => {
        if (reason === "welcome_greeting") updatedEvents++;
      },
      buildRunner: async () => async (req) => {
        runnerCalls++;
        assert.deepEqual(req.allowedTools, []);
        return {
          summaryText: '{"candidates":["下午好，先看手头哪件事？","手头清净，适合推一件长期的事"]}',
          toolCallsExecuted: 0,
        };
      },
    });
    assert.ok(first);
    assert.equal(first.source, "llm");
    assert.equal(runnerCalls, 1);
    assert.equal(updatedEvents, 1);

    // Second call within same period & unchanged context must hit SQLite cache without invoking LLM again
    const second = await refreshWelcomeGreetingInBackground({
      dataDir: dir,
      db: mockDb,
      configStore: mockConfig,
      fetchImpl: fetch,
      projectId: "p1",
      now: new Date("2026-12-10T16:00:00+08:00"),
      buildRunner: async () => async () => {
        runnerCalls++;
        return { summaryText: "", toolCallsExecuted: 0 };
      },
    });
    assert.equal(runnerCalls, 1);
    assert.deepEqual(second?.candidates, first.candidates);
  } finally {
    resetWelcomeGreetingBackoffForTest();
    rmSync(dir, { recursive: true, force: true });
  }
});
