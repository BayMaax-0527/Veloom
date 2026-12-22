import type { WelcomeLaunchpadCard } from "../../packages/ui/src/components/ChatWelcomeLaunchpadModel.js";
import {
  createEmptyCoreState,
  installMockVeloomClient,
  MOCK_DEFAULT_PREFERENCES,
} from "../../packages/ui/src/services/VeloomClient.js";
import type { CoreState } from "../../packages/shared/src/LoomCoreTypes.js";
import type {
  AppPreferences,
  ProjectRecord,
  ProviderInfo,
  SessionRecord,
  UsageRange,
  UsageStatsSummary,
} from "../../packages/shared/src/Types.js";

export const noop = () => {};
export const noopAsync = async () => {};

export const sampleProject: ProjectRecord = {
  id: "proj-1",
  path: "/Users/demo/Workspace/Veloom",
  name: "Veloom",
  createdAt: "2026-10-01T00:00:00Z",
  lastOpenedAt: "2026-12-14T00:00:00Z",
};

export const sampleSession: SessionRecord = {
  id: "sess-1",
  projectId: sampleProject.id,
  providerId: "codex",
  modelId: "gpt-5",
  thoughtLevel: "medium",
  acpSessionId: null,
  title: "前端视觉规范统一重构",
  groupId: null,
  pinned: false,
  archived: false,
  sortOrder: 0,
  createdAt: "2026-12-14T08:00:00Z",
  updatedAt: "2026-12-14T09:30:00Z",
};

export const sampleProvider: ProviderInfo = {
  id: "codex",
  label: "Codex",
  ready: true,
  kind: "acp",
  vendor: "OpenAI",
  protocol: "acp-adapter",
  cliInstalled: true,
  cliPath: "/usr/local/bin/codex",
  cliVersion: "1.2.0",
  adapterAvailable: true,
  launchCommand: "codex-acp",
  launchArgs: [],
};

export const samplePrefs: AppPreferences = {
  ...MOCK_DEFAULT_PREFERENCES,
  defaultProviderId: "codex",
  defaultModelId: "gpt-5",
  defaultThoughtLevel: "medium",
};

export function makeUsageSummary(range: UsageRange, projectId: string | null): UsageStatsSummary {
  const counts = {
    turns: 18,
    reportedTokenTurns: 18,
    inputTokens: 42500,
    outputTokens: 12800,
    totalTokens: 55300,
    cachedTokens: 9600,
    thoughtTokens: 3200,
    maxContextUsed: 18400,
    maxContextSize: 128000,
    avgDurationMs: 2400,
    chatTurns: 15,
    loomTurns: 0,
    scheduleRuns: 3,
    costsByCurrency: { USD: 0.42 },
    costAmount: 0.42,
    costCurrency: "USD",
  } as UsageStatsSummary["totals"];
  const engine = {
    ...counts,
    kind: "acp" as const,
    providerId: "codex",
    lastUsedAt: "2026-12-14T08:00:00Z",
  };
  return {
    range,
    projectId,
    totals: counts,
    cliOnlyTotals: counts,
    localActivity: {
      totalSessions: 6,
      totalMessages: 48,
      assistantMessages: 24,
      totalScheduledRuns: 3,
      succeededScheduledRuns: 3,
      failedScheduledRuns: 0,
    },
    byProvider: [engine],
    byModel: [{ ...engine, modelId: "gpt-5" }],
    recentEvents: [],
    daily: [{ ...counts, date: "2026-12-14" }],
  };
}

export const sampleCoreState: CoreState = {
  ...createEmptyCoreState(),
  options: {
    ...createEmptyCoreState().options,
    enabled: true,
    revision: 4,
    provider: "codex",
    model: "gpt-5",
  },
  coverage: [
    {
      source: "workspace:proj-1",
      label: "Veloom 本地工作区",
      category: "workspace",
      status: "complete",
      received: 24,
      processed: 18,
      blocks: 18,
      gaps: [],
      from: "2026-12-07T00:00:00Z",
      until: "2026-12-14T09:00:00Z",
    },
    {
      source: "mail:work",
      label: "工作邮箱",
      category: "mail",
      status: "complete",
      received: 11,
      processed: 9,
      blocks: 9,
      gaps: [],
      from: "2026-12-07T00:00:00Z",
      until: "2026-12-14T09:00:00Z",
    },
  ],
};

export const sampleCoreStateEn: CoreState = {
  ...sampleCoreState,
  coverage: [
    {
      ...sampleCoreState.coverage[0]!,
      label: "Veloom Local Workspace",
    },
    {
      ...sampleCoreState.coverage[1]!,
      label: "Work Mailbox",
    },
  ],
};

export const { client: showcaseClient } = installMockVeloomClient({
  usage: {
    getStats: async (range, id) => makeUsageSummary(range, id ?? null),
    probeOfficialClis: async () => [],
  },
  providers: {
    list: async () => [sampleProvider],
    listApiProfiles: async () => [],
    getSecurityStatus: async () => ({ keychainEncrypted: true }),
  },
  projects: {
    list: async () => [sampleProject],
  },
  settings: {
    getPreferences: async () => samplePrefs,
    setPreferences: async (patch) => ({ ...samplePrefs, ...patch }) as AppPreferences,
    getStorageBreakdown: async () => ({
      dataDir: "/Users/demo/.veloom",
      databaseBytes: 18_000_000,
      loomBytes: 12_000_000,
      cacheAndDraftsBytes: 8_000_000,
      backupsBytes: 4_000_000,
      totalBytes: 42_000_000,
      sessionCount: 6,
      scheduledRunCount: 3,
      autoBackupCount: 2,
      lastBackupPartial: false,
      lastAutoBackupAt: "2026-12-14T06:00:00Z",
    }),
  },
  loom2: {
    core: {
      overview: async () => sampleCoreState,
    },
  },
});

export const welcomeCards: WelcomeLaunchpadCard[] = [
  {
    id: "todos",
    title: "待办推进",
    headerMeta: "3 项",
    headerTarget: "todo",
    rows: [
      {
        id: "t1",
        title: "核对视觉规范字阶收敛方案",
        meta: "今天",
        badge: "逾期",
        badgeTone: "danger",
        target: { kind: "todo", actionId: "t1" },
        chatPrompt: "帮我检查视觉规范字阶收敛方案",
      },
      {
        id: "t2",
        title: "整理暗色主题语义 Token 清单",
        meta: "明天",
        badge: "优先",
        badgeTone: "accent",
        target: { kind: "todo", actionId: "t2" },
      },
    ],
  },
  {
    id: "loom",
    title: "Loomi 动态",
    headerMeta: "2 条",
    headerTarget: "loom",
    rows: [
      {
        id: "l1",
        title: "前端主题系统架构设计定稿",
        meta: "2 小时前",
        badge: "文档",
        badgeTone: "neutral",
        target: { kind: "loom_doc", docId: "l1" },
      },
      {
        id: "l2",
        title: "季度设计审查汇报稿",
        meta: "昨天",
        target: { kind: "loom_doc", docId: "l2" },
      },
    ],
  },
  {
    id: "schedule",
    title: "定时任务",
    headerMeta: "运行中",
    headerTarget: "schedules",
    rows: [
      {
        id: "s1",
        title: "每日工作区变更巡检",
        meta: "09:00",
        badge: "正常",
        badgeTone: "accent",
        target: { kind: "schedule_run", runId: "r1", taskId: "s1" },
      },
      {
        id: "s2",
        title: "夜间回归测试同步",
        meta: "失败",
        badge: "失败",
        badgeTone: "danger",
        target: { kind: "schedule_run", runId: "r2", taskId: "s2" },
      },
    ],
  },
];

export const welcomeCardsEn: WelcomeLaunchpadCard[] = [
  {
    id: "todos",
    title: "Open To-Dos",
    headerMeta: "3 items",
    headerTarget: "todo",
    rows: [
      {
        id: "t1",
        title: "Verify typography scale convergence",
        meta: "Today",
        badge: "Overdue",
        badgeTone: "danger",
        target: { kind: "todo", actionId: "t1" },
        chatPrompt: "Review the typography scale convergence plan",
      },
      {
        id: "t2",
        title: "Audit dark theme semantic tokens",
        meta: "Tomorrow",
        badge: "Priority",
        badgeTone: "accent",
        target: { kind: "todo", actionId: "t2" },
      },
    ],
  },
  {
    id: "loom",
    title: "Loomi Updates",
    headerMeta: "2 items",
    headerTarget: "loom",
    rows: [
      {
        id: "l1",
        title: "Theme System Architecture Spec",
        meta: "2h ago",
        badge: "Doc",
        badgeTone: "neutral",
        target: { kind: "loom_doc", docId: "l1" },
      },
      {
        id: "l2",
        title: "Quarterly Design Review Deck",
        meta: "Yesterday",
        target: { kind: "loom_doc", docId: "l2" },
      },
    ],
  },
  {
    id: "schedule",
    title: "Schedules",
    headerMeta: "Running",
    headerTarget: "schedules",
    rows: [
      {
        id: "s1",
        title: "Daily workspace change patrol",
        meta: "09:00",
        badge: "OK",
        badgeTone: "accent",
        target: { kind: "schedule_run", runId: "r1", taskId: "s1" },
      },
      {
        id: "s2",
        title: "Nightly regression sync",
        meta: "Failed",
        badge: "Failed",
        badgeTone: "danger",
        target: { kind: "schedule_run", runId: "r2", taskId: "s2" },
      },
    ],
  },
];
