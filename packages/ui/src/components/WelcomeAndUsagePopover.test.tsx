import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  type BudgetStatusSnapshot,
  getActiveLocale,
  type PromptTemplateItem,
  type ProviderInfo,
  type SkillInfo,
  setActiveLocale,
  type UsageRange,
  type UsageStatsSummary,
} from "@veloom/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMockVeloomClient, resetVeloomClient, setVeloomClient } from "../services/VeloomClient.js";
import { buildWelcomeQuickPills, selectCalmWelcomeGreeting } from "./ChatWelcomeModel.js";
import { ChatWelcomePills } from "./ChatWelcomePills.js";
import { SidebarUsagePopover } from "./SidebarUsagePopover.js";

let prevLocale = getActiveLocale();

beforeEach(() => {
  prevLocale = getActiveLocale();
  setActiveLocale("zh-CN");
});

afterEach(() => {
  cleanup();
  resetVeloomClient();
  setActiveLocale(prevLocale);
  vi.restoreAllMocks();
});

function makeUsageStats(range: UsageRange, overrides: Partial<UsageStatsSummary> = {}): UsageStatsSummary {
  return {
    range,
    projectId: null,
    totals: {
      turns: 14,
      chatTurns: 12,
      loomTurns: 2,
      scheduleRuns: 0,
      inputTokens: 92_100,
      outputTokens: 36_300,
      thoughtTokens: 0,
      cachedTokens: 40_000,
      totalTokens: 128_400,
      reportedTokenTurns: 14,
      costsByCurrency: { USD: 0.42 },
      costAmount: 0.42,
      costCurrency: "USD",
      maxContextUsed: 0,
      maxContextSize: 0,
      avgDurationMs: 1200,
      cacheHitRate: 0.43,
    },
    cliOnlyTotals: {
      turns: 0,
      totalTokens: 0,
      reportedTokenTurns: 0,
      costsByCurrency: {},
      costAmount: null,
      costCurrency: null,
    },
    localActivity: {
      totalSessions: 3,
      totalMessages: 28,
      assistantMessages: 14,
      totalScheduledRuns: 0,
      succeededScheduledRuns: 0,
      failedScheduledRuns: 0,
    },
    byProvider: [
      {
        providerId: "api:gemini",
        kind: "api",
        turns: 8,
        scheduleRuns: 0,
        inputTokens: 60_000,
        outputTokens: 24_200,
        thoughtTokens: 0,
        cachedTokens: 30_000,
        totalTokens: 84_200,
        reportedTokenTurns: 8,
        costsByCurrency: { USD: 0.28 },
        costAmount: 0.28,
        costCurrency: "USD",
        maxContextUsed: 0,
        maxContextSize: 0,
        avgDurationMs: 1200,
        lastUsedAt: "2026-12-27T09:00:00Z",
      },
      {
        providerId: "codex",
        kind: "acp",
        turns: 3,
        scheduleRuns: 0,
        inputTokens: 20_000,
        outputTokens: 6_200,
        thoughtTokens: 0,
        cachedTokens: 10_000,
        totalTokens: 26_200,
        reportedTokenTurns: 3,
        costsByCurrency: { USD: 0.08 },
        costAmount: 0.08,
        costCurrency: "USD",
        maxContextUsed: 0,
        maxContextSize: 0,
        avgDurationMs: 1100,
        lastUsedAt: "2026-12-27T08:00:00Z",
      },
      {
        providerId: "antigravity",
        kind: "acp",
        turns: 2,
        scheduleRuns: 0,
        inputTokens: 8_000,
        outputTokens: 4_000,
        thoughtTokens: 0,
        cachedTokens: 0,
        totalTokens: 12_000,
        reportedTokenTurns: 2,
        costsByCurrency: { USD: 0.04 },
        costAmount: 0.04,
        costCurrency: "USD",
        maxContextUsed: 0,
        maxContextSize: 0,
        avgDurationMs: 1000,
        lastUsedAt: "2026-12-27T07:00:00Z",
      },
      {
        providerId: "gemini",
        kind: "acp",
        turns: 1,
        scheduleRuns: 0,
        inputTokens: 4_100,
        outputTokens: 1_900,
        thoughtTokens: 0,
        cachedTokens: 0,
        totalTokens: 6_000,
        reportedTokenTurns: 1,
        costsByCurrency: { USD: 0.02 },
        costAmount: 0.02,
        costCurrency: "USD",
        maxContextUsed: 0,
        maxContextSize: 0,
        avgDurationMs: 900,
        lastUsedAt: "2026-12-27T06:00:00Z",
      },
    ],
    byModel: [],
    daily: [],
    recentEvents: [],
    ...overrides,
  };
}

describe("ChatWelcomeModel & ChatWelcomePills", () => {
  it("generates calm bilingual time-of-day greetings without legacy false emptiness claims", () => {
    const mondayMorning = new Date(2026, 11, 28, 9, 30, 0); // Monday
    const zh = selectCalmWelcomeGreeting({
      ownerName: "陈澈",
      projectName: "Veloom",
      now: mondayMorning,
      rotationSeed: 0,
      locale: "zh-CN",
    });
    expect(zh.text).toContain("陈澈");
    expect(zh.candidates.some((c) => c.includes("Veloom"))).toBe(true);
    expect(zh.candidates.every((c) => !c.includes("清净"))).toBe(true);

    const en = selectCalmWelcomeGreeting({
      ownerName: "Alex",
      projectName: "Veloom",
      now: new Date(2026, 11, 26, 15, 0, 0),
      rotationSeed: 0,
      locale: "en-US",
    });
    expect(en.text).toContain("Alex");
    expect(en.candidates.some((c) => c.includes("Veloom"))).toBe(true);
  });

  it("prioritizes at most 1 dynamic status pill and up to 3 personal skills / custom templates", () => {
    const now = new Date("2026-12-27T10:00:00+08:00");
    const skills: SkillInfo[] = [
      {
        name: "accounts",
        description: "按工作选择的对照表不作为普通技能出现在快捷栏",
        path: "/cfg/skills/accounts/REFERENCE.md",
        scope: "global",
        managedPersonalId: "ps:accounts",
        kind: "replication",
        targetFormat: "xlsx",
      },
      {
        name: "vendor-quote",
        description: "比价流程",
        path: "/cfg/skills/vendor-quote/SKILL.md",
        scope: "global",
        managedPersonalId: "ps:vendor-quote",
      },
      {
        name: "project-lint",
        description: "项目检查",
        path: "/proj/.agents/skills/project-lint/SKILL.md",
        scope: "project",
      },
      {
        name: "plugin-skill",
        description: "不应出现在新对话快捷条",
        path: "/plugins/a/SKILL.md",
        scope: "plugin",
      },
    ];
    const templates: PromptTemplateItem[] = [
      {
        id: "builtin-weekly",
        builtInId: "weekly",
        trigger: "weekly",
        title: "周报整理",
        description: "内置模板",
        body: "builtin",
        updatedAt: "2026-01-01T00:00:00Z",
      },
      {
        id: "custom-1",
        trigger: "review-brief",
        title: "复盘简报",
        description: "自定义复盘模板",
        body: "请帮我整理复盘",
        updatedAt: "2026-12-26T00:00:00Z",
      },
    ];

    const pills = buildWelcomeQuickPills({
      skills,
      promptTemplates: templates,
      recentRuns: [
        {
          id: "run-fail",
          taskId: "t1",
          projectId: "p1",
          providerId: "codex",
          taskName: "每日竞品巡检",
          status: "failed",
          startedAt: "2026-12-27T08:00:00+08:00",
          scheduledAt: "2026-12-27T08:00:00+08:00",
          finishedAt: "2026-12-27T08:01:00+08:00",
          summary: "定时任务执行失败",
          output: "",
          error: "timeout",
        },
      ],
      loomEnabled: true,
      pendingLoomiCount: 3,
      loomiDisplayName: "Loomi",
      now,
      locale: "zh-CN",
    });

    expect(pills).toHaveLength(4);
    expect(pills[0]?.kind).toBe("schedule_run");
    expect(pills[0]?.tone).toBe("danger");
    expect(pills[1]?.kind).toBe("skill");
    expect(pills[1]?.label).toBe("vendor-quote");
    expect(pills[2]?.kind).toBe("template");
    expect(pills[2]?.label).toBe("复盘简报");
    expect(pills[3]?.kind).toBe("skill");
    expect(pills[3]?.label).toBe("project-lint");

    const onSelect = vi.fn();
    render(<ChatWelcomePills pills={pills} onSelect={onSelect} />);
    fireEvent.click(screen.getByText("vendor-quote"));
    expect(onSelect).toHaveBeenCalledWith(pills[1]);
  });

  it("renders nothing when no quick-start pills apply, and surfaces redacted Loomi pending count when idle", () => {
    const empty = buildWelcomeQuickPills({
      skills: [],
      promptTemplates: [],
      recentRuns: [],
      loomEnabled: false,
      pendingLoomiCount: 2,
      loomiDisplayName: "Loomi",
      locale: "zh-CN",
    });
    expect(empty).toHaveLength(0);
    const { container } = render(<ChatWelcomePills pills={empty} onSelect={vi.fn()} />);
    expect(container.firstChild).toBeNull();

    const loomiOnly = buildWelcomeQuickPills({
      skills: [],
      promptTemplates: [],
      recentRuns: [],
      loomEnabled: true,
      pendingLoomiCount: 2,
      loomiDisplayName: "Loomi",
      locale: "zh-CN",
    });
    expect(loomiOnly).toHaveLength(1);
    expect(loomiOnly[0]?.kind).toBe("loomi_pending");
    expect(loomiOnly[0]?.label).toContain("2");
  });
});

describe("SidebarUsagePopover", () => {
  it("opens a lightweight usage card, switches ranges, shows budget & top-3 engines, and routes to settings", async () => {
    const getStats = vi.fn(async (range: UsageRange) => makeUsageStats(range));
    const probeOfficialClis = vi.fn(async () => []);
    const getBudgetStatus = vi.fn(
      async (): Promise<BudgetStatusSnapshot> => ({
        todayUsd: 0.42,
        monthUsd: 6.4,
        dailyLimitUsd: 5,
        monthlyLimitUsd: 50,
        dailyExceeded: false,
        monthlyExceeded: false,
        pauseBackgroundOnLimit: true,
      })
    );
    setVeloomClient(
      createMockVeloomClient({
        usage: { getStats, probeOfficialClis },
        settings: { getBudgetStatus },
      })
    );

    const providers = [
      { id: "api:gemini", label: "Gemini Neon", ready: true } as ProviderInfo,
      { id: "codex", label: "Codex", ready: true } as ProviderInfo,
    ];
    const onOpenSettings = vi.fn();

    render(<SidebarUsagePopover providers={providers} onOpenUsageSettings={onOpenSettings} />);

    // Closed by default: zero IPC calls before opening
    expect(getStats).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "用量与费用" }));

    await waitFor(() => {
      expect(screen.getByText("128.4k")).toBeTruthy();
    });
    expect(screen.getByText("$0.42")).toBeTruthy();
    expect(screen.getByText("Gemini Neon")).toBeTruthy();
    expect(screen.getByText("其他引擎")).toBeTruthy();
    expect(screen.getByText(/今日预算 · \$0\.42 \/ \$5\.00/)).toBeTruthy();
    // Never invokes heavy external CLI probes from the quick popover
    expect(probeOfficialClis).not.toHaveBeenCalled();

    // Switch range to 7d
    fireEvent.click(screen.getByRole("button", { name: "7 天" }));
    await waitFor(() => {
      expect(getStats).toHaveBeenCalledWith("7d", null);
    });
    expect(screen.getByText(/本月预算 · \$6\.40 \/ \$50\.00/)).toBeTruthy();

    // Jump to full settings usage page closes the popover
    fireEvent.click(screen.getByRole("button", { name: /查看详细用量与预算设置/ }));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("hides budget bar when unconfigured and handles unpriced CLI turns cleanly without $0.00", async () => {
    const unpricedStats = makeUsageStats("today", {
      totals: {
        turns: 5,
        chatTurns: 5,
        loomTurns: 0,
        scheduleRuns: 0,
        inputTokens: 0,
        outputTokens: 0,
        thoughtTokens: 0,
        cachedTokens: 0,
        totalTokens: 0,
        reportedTokenTurns: 0,
        costsByCurrency: {},
        costAmount: null,
        costCurrency: null,
        maxContextUsed: 0,
        maxContextSize: 0,
        avgDurationMs: 900,
      },
      byProvider: [
        {
          providerId: "codex",
          kind: "acp",
          turns: 5,
          scheduleRuns: 0,
          inputTokens: 0,
          outputTokens: 0,
          thoughtTokens: 0,
          cachedTokens: 0,
          totalTokens: 0,
          reportedTokenTurns: 0,
          costsByCurrency: {},
          costAmount: null,
          costCurrency: null,
          maxContextUsed: 0,
          maxContextSize: 0,
          avgDurationMs: 900,
          lastUsedAt: "2026-12-27T09:00:00Z",
        },
      ],
    });
    setVeloomClient(
      createMockVeloomClient({
        usage: { getStats: vi.fn(async () => unpricedStats) },
        settings: {
          getBudgetStatus: vi.fn(async () => ({
            todayUsd: null,
            monthUsd: null,
            dailyLimitUsd: null,
            monthlyLimitUsd: null,
            dailyExceeded: false,
            monthlyExceeded: false,
            pauseBackgroundOnLimit: false,
          })),
        },
      })
    );

    render(<SidebarUsagePopover onOpenUsageSettings={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "用量与费用" }));

    await waitFor(() => {
      expect(screen.getByText("未上报费用")).toBeTruthy();
    });
    expect(screen.queryByText("$0.00")).toBeNull();
    expect(screen.queryByText(/今日预算|本月预算/)).toBeNull();
  });
});
