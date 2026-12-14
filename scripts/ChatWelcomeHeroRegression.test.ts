import assert from "node:assert/strict";
import test from "node:test";
import {
  GLOBAL_LOOM_ID,
  type FileEntry,
  type LoomActionItem,
  type LoomDocSummaryCard,
} from "../packages/shared/src/Types.js";
import {
  buildWelcomeLaunchpadCards,
  type WelcomeProjectRun,
} from "../packages/ui/src/components/ChatWelcomeLaunchpadModel.js";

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
    makeDoc({
      docId: "doc-cold",
      title: "旧归档",
      temperature: "cold",
      updatedAt: "2026-12-10T07:00:00.000Z",
    }),
    makeDoc({
      docId: "doc-superseded",
      title: "已替代旧版",
      lifecycle: "superseded",
      updatedAt: "2026-12-10T07:10:00.000Z",
    }),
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
