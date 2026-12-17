import { createElement, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { SettingsModal } from "../../packages/ui/src/components/SettingsModal.js";
import { UsageStatsView } from "../../packages/ui/src/components/UsageStatsView.js";
import type {
  AppPreferences,
  OfficialCliUsageProbe,
  ProjectRecord,
  ProviderInfo,
  UsageRange,
  UsageStatsSummary,
} from "../../packages/shared/src/Types.js";
import "../../packages/ui/src/styles/Theme.css";

const empty = async () => [];
const noop = () => {};
const projectA: ProjectRecord = {
  id: "a",
  path: "/fixture/a",
  name: "项目甲",
  createdAt: "",
  lastOpenedAt: "",
};
const projectB = { ...projectA, id: "b", name: "项目乙", path: "/fixture/b" };
const provider: ProviderInfo = {
  id: "codex",
  label: "Codex",
  ready: true,
  kind: "acp",
  vendor: "OpenAI",
  protocol: "acp-adapter",
  cliInstalled: true,
  adapterAvailable: true,
  cliPath: "/fixture/codex",
  cliVersion: null,
  launchCommand: null,
  launchArgs: [],
};
const prefs: AppPreferences = {
  theme: "system",
  contentFontSize: 14,
  codeFontSize: 12,
  enterKeyMode: "enter",
  defaultProviderId: null,
  defaultModelId: null,
  defaultThoughtLevel: null,
  cliOverrides: {},
  hiddenCliProviders: [],
  cliInstallDir: null,
  closeBehavior: "tray",
  openAtLogin: false,
  notifications: {
    chatCompletedInBackground: false,
    scheduleCompleted: false,
    permissionNeededInBackground: false,
  },
};

function summary(
  range: UsageRange,
  projectId: string | null,
  turns: number,
  reportedTokenTurns: number,
  tokens: number
): UsageStatsSummary {
  const counts = {
    turns,
    reportedTokenTurns,
    inputTokens: tokens,
    outputTokens: 0,
    totalTokens: tokens,
    cachedTokens: 0,
    thoughtTokens: 0,
    maxContextUsed: 0,
    maxContextSize: 0,
    avgDurationMs: 0,
    chatTurns: turns,
    scheduleRuns: 0,
    costsByCurrency: turns && reportedTokenTurns ? { USD: 0, EUR: 1 } : {},
    costAmount: null,
    costCurrency: null,
  } as UsageStatsSummary["totals"];
  const engine = { ...counts, kind: "api" as const, providerId: "api:retired" as const, lastUsedAt: null };
  const recent = {
    id: "e",
    source: "chat" as const,
    providerId: engine.providerId,
    modelId: "historic-model",
    inputTokens: tokens,
    outputTokens: 0,
    totalTokens: tokens,
    tokensReported: reportedTokenTurns > 0,
    contextUsed: 0,
    contextSize: 0,
    costAmount: null,
    costCurrency: null,
    durationMs: 0,
    createdAt: "2026-02-01T04:00:00Z",
  };
  return {
    range,
    projectId,
    totals: counts,
    cliOnlyTotals: counts,
    localActivity: {
      totalSessions: 2,
      totalMessages: 12,
      assistantMessages: 9,
      totalScheduledRuns: 0,
      succeededScheduledRuns: 0,
      failedScheduledRuns: 0,
    },
    byProvider:
      tokens > 0 && reportedTokenTurns > 1
        ? [
            {
              ...engine,
              turns: turns - 1,
              reportedTokenTurns: reportedTokenTurns - 1,
              inputTokens: tokens - 1,
              totalTokens: tokens - 1,
            },
            {
              ...engine,
              providerId: "codex",
              kind: "acp",
              turns: 1,
              reportedTokenTurns: 1,
              inputTokens: 1,
              totalTokens: 1,
              costsByCurrency: {},
            },
          ]
        : turns
          ? [engine]
          : [],
    byModel: Array.from({ length: turns }, (_, i) => ({
      ...engine,
      turns: 1,
      reportedTokenTurns: Number(i < reportedTokenTurns),
      inputTokens: i === 0 ? tokens : 0,
      totalTokens: i === 0 ? tokens : 0,
      costsByCurrency: i === 0 ? counts.costsByCurrency : {},
      modelId: `model-${i}`,
    })),
    recentEvents: Array.from({ length: Math.min(turns, 30) }, (_, i) => ({
      ...recent,
      id: `event-${i}`,
      tokensReported: i < reportedTokenTurns,
      inputTokens: i === 0 ? tokens : 0,
      totalTokens: i === 0 ? tokens : 0,
    })),
    daily: [{ ...counts, date: "2026-02-01" }],
  };
}

const calls: Array<[UsageRange, string | null]> = [];
let releaseA: (() => void) | undefined;
let failLedger = false;
let failProbe = false;
let probesCalled = 0;
let waitForProbe: (() => void) | undefined;
let probeResults: OfficialCliUsageProbe[] = [];
Object.defineProperty(window, "veloom", {
  value: {
    usage: {
      getStats: async (range: UsageRange, id: string | null) => {
        calls.push([range, id]);
        if (failLedger) throw new Error("账本暂时不可读");
        if (range === "7d" && id === "a")
          await new Promise<void>((resolve) => {
            releaseA = resolve;
          });
        if (range === "today") return summary(range, id, 0, 0, 0);
        if (range === "30d") return summary(range, id, 2, 0, 0);
        if (range === "all") return summary(range, id, 16, 1, 0);
        return summary(range, id, 4, 3, id === "a" ? 650 : 1280);
      },
      probeOfficialClis: async () => {
        probesCalled += 1;
        if (failProbe) throw new Error("诊断超时");
        await new Promise<void>((resolve) => {
          waitForProbe = resolve;
        });
        return probeResults;
      },
    },
    settings: { getPermissionPolicy: async () => ({}) },
    providers: { getSecurityStatus: async () => ({}), listApiProfiles: empty },
    extensions: { listPlugins: empty, listMcpServers: empty, listSkills: empty },
    loom: { listProfiles: async () => ({ activeLoomId: null, looms: [] }) },
  },
});

const root = createRoot(document.getElementById("app")!);
function settings(project: ProjectRecord | null) {
  root.render(
    createElement(
      StrictMode,
      null,
      createElement(SettingsModal, {
        open: true,
        onOpenChange: noop,
        section: "providers",
        providersTab: "usage",
        onChangeSection: noop,
        themePreference: "light",
        onChangeThemePreference: noop,
        preferences: prefs,
        onUpdatePreferences: async () => {},
        project,
        providers: [provider],
        onRefreshProviders: async () => {},
      })
    )
  );
}
function full(tab: "overview" | "clis") {
  root.render(
    createElement(
      StrictMode,
      null,
      createElement(UsageStatsView, {
        activeTab: tab,
        scope: "all",
        activeProject: projectB,
        providers: [provider],
      })
    )
  );
}
function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
const sleep = () => new Promise((resolve) => setTimeout(resolve, 10));
async function until(read: () => unknown, message: string) {
  const limit = Date.now() + 4000;
  while (!read()) {
    check(Date.now() < limit, `Timed out: ${message}`);
    await sleep();
  }
}
function click(name: string, parent: ParentNode = document) {
  const button = Array.from(parent.querySelectorAll<HTMLElement>("button,summary")).find(
    (el) =>
      el.getClientRects().length &&
      (el.textContent?.trim() === name || el.getAttribute("aria-label") === name)
  );
  check(button, `Missing control: ${name}`);
  button.click();
}
const val = () => document.querySelector(".vl-light-kpi dd")?.textContent;
const visible = (text: string) => document.body.innerText.includes(text);

async function verifyUsageSettings() {
  settings(projectA);
  await until(() => val() === "1.3k", "settings first receipt");
  check(calls.length === 1 && probesCalled === 0, "opening settings launched duplicate reads or a CLI");
  check(
    visible("历史引擎") && visible("CLI 与适配器可用") && !visible("已登录"),
    "historical and ready engines must have distinct labels"
  );
  const widths = Array.from(document.querySelectorAll<HTMLElement>(".vl-light-share-seg"), (item) =>
    parseFloat(item.style.width)
  );
  check(
    widths.length === 2 && Math.abs(Math.min(...widths) - 100 / 1280) < 0.01 && visible("<0.1%"),
    "small but genuine token shares were inflated"
  );
  click("项目甲");
  await until(() => Boolean(releaseA), "project A request started");
  check(!val(), "stale all-project counts remained visible");
  settings(projectB);
  await until(() => calls.at(-1)?.[1] === "b" && val() === "1.3k", "project B receipt");
  releaseA!();
  await sleep();
  check(val() === "1.3k", "older project A response overwrote project B");
  const reads = calls.length;
  settings(null);
  await until(() => visible("请先选择项目"), "missing project");
  check(calls.length === reads && !val(), "lost project silently widened to all projects");
  click("全部项目");
  await until(() => Boolean(val()), "all projects");
  click("今日");
  await until(() => val() === "—", "scope with no executions");
  check(
    document.querySelectorAll(".vl-light-kpi dd")[1]?.textContent === "0",
    "historic assistant messages were counted as ledger executions"
  );
  click("近 30 天");
  await until(() => val() === "未上报", "runs without usage receipts");
  click("执行轮次", document.querySelector('[aria-label="占比口径"]')!);
  await until(() => visible("100%"), "execution-share denominator");
  click("已上报 Tokens", document.querySelector('[aria-label="占比口径"]')!);
  await until(() => !document.querySelector(".vl-light-share-seg"), "missing token denominator");
  click("全部");
  await until(() => val() === "0", "genuine reported zero");
  check(visible("EUR 1.00") && visible("$0.0000") && visible("1/16"), "zero, currencies or coverage lost");
  click("趋势与账本明细");
  await until(
    () => visible("model-15") && visible("最近执行账本") && visible("每日使用趋势"),
    "untruncated detailed ledger"
  );
  check(
    document.querySelector('[role="table"][aria-label="按模型分布"] [role="columnheader"]'),
    "model table has no accessible headers"
  );
  const container = document.querySelector<HTMLElement>(".vl-settings-options")!;
  check(container.scrollWidth <= container.clientWidth + 1, "ledger details overflow the settings panel");
  failLedger = true;
  click("刷新账本");
  await until(() => visible("账本暂时不可读") && !val(), "read error hides stale data");
  failLedger = false;
  click("刷新账本");
  await until(() => val() === "0", "recover after ledger read failure");

  click("本机官方 CLI 状态此设备");
  check(probesCalled === 0, "opening diagnostics launched CLI commands");
  click("探测本机 CLI");
  await until(() => Boolean(waitForProbe), "probe started");
  full("clis");
  await until(() => visible("正在探测本机 CLI"), "full view subscribed to pending probe");
  check(Number(probesCalled) === 1, "two usage surfaces duplicated the probe");
  waitForProbe!();
  await until(() => visible("未返回任何 CLI"), "successful empty probe");
  failProbe = true;
  click("重新探测");
  await until(() => visible("诊断超时"), "failed probe");
  failProbe = false;
  const cli: OfficialCliUsageProbe = {
    providerId: "codex",
    label: "Codex",
    vendor: "OpenAI",
    installed: true,
    ready: true,
    cliPath: "/fixture/codex",
    version: "1.0",
    latencyMs: 1,
    authStatus: "fixture login response",
    modelsCount: 1,
    availableModels: ["fixture-model"],
    savedConversations: 0,
    diskUsage: null,
    healthStatus: "ok",
    healthSummary: "fixture healthy",
    metrics: [],
    commandsExecuted: ["codex login status"],
    probedAt: new Date().toISOString(),
  };
  probeResults = [cli, { ...cli, providerId: "gemini", savedConversations: null, availableModels: [] }];
  waitForProbe = undefined;
  click("重新探测");
  await until(() => Boolean(waitForProbe), "manual retry");
  (waitForProbe as (() => void) | undefined)?.();
  await until(
    () => visible("0 个（1/2 个 CLI 上报）") && visible("codex login status"),
    "real zero CLI archive and original commands"
  );
  settings(projectB);
  await until(() => Boolean(val()), "settings remounted");
  const details = Array.from(document.querySelectorAll("summary")).find((el) =>
    el.innerText.includes("本机官方 CLI 状态")
  );
  check(details, "keyboard trigger missing");
  details.focus();
  check(document.activeElement === details, "diagnostic disclosure could not receive focus");
}
Object.assign(window, {
  verifyUsageSettings,
  async verifyUsageDisclosure() {
    await until(
      () => visible("codex login status") && visible("fixture login response"),
      "keyboard diagnostic disclosure " +
        document.activeElement?.tagName +
        " / " +
        document.querySelectorAll("details[open]").length
    );
    check(Number(probesCalled) === 3, "return to settings began another probe");
  },
});
