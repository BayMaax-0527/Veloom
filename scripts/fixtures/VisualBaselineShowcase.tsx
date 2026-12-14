import React, { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import "../../packages/ui/src/styles/Theme.css";
import "../../packages/ui/src/components/LoomCore.css";
import "../../packages/ui/src/components/FileWorkspace.css";
import "../../packages/ui/src/components/CoreBriefPanel.css";
import "../../packages/ui/src/components/LibrarySuggestion.css";
import "../../packages/ui/src/components/CorePanorama.css";
import "../../packages/ui/src/components/SettingsPanels.css";
import "../../packages/ui/src/components/SettingsProviders.css";
import "../../packages/ui/src/components/CoreSettings.css";
import "../../packages/ui/src/components/LightUsage.css";
import "../../packages/ui/src/components/UsageStats.css";
import "../../packages/ui/src/components/PluginWorkbench.css";
import "../../packages/ui/src/components/SchedulesView.css";
import "../../packages/ui/src/components/ScheduleTaskEditor.css";
import "../../packages/ui/src/components/EditorTools.css";
import "../../packages/ui/src/components/TodoManuscripts.css";
import "../../packages/ui/src/components/MatterCorrection.css";
import { SettingsModal } from "../../packages/ui/src/components/SettingsModal.js";
import { OnboardingWizard } from "../../packages/ui/src/components/OnboardingWizard.js";
import { ChatWelcomeLaunchpad } from "../../packages/ui/src/components/ChatWelcomeLaunchpad.js";
import type { WelcomeLaunchpadCard } from "../../packages/ui/src/components/ChatWelcomeLaunchpadModel.js";
import type {
  AppPreferences,
  ProjectRecord,
  ProviderInfo,
  UsageRange,
  UsageStatsSummary,
} from "../../packages/shared/src/Types.js";

const empty = async () => [];
const noop = () => {};

const sampleProject: ProjectRecord = {
  id: "proj-1",
  path: "/Users/demo/Workspace/Veloom",
  name: "Veloom",
  createdAt: "2026-10-01T00:00:00Z",
  lastOpenedAt: "2026-12-14T00:00:00Z",
};

const sampleProvider: ProviderInfo = {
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

const samplePrefs: AppPreferences = {
  theme: "light",
  contentFontSize: 14,
  codeFontSize: 12,
  enterKeyMode: "enter",
  defaultProviderId: "codex",
  defaultModelId: "gpt-5",
  defaultThoughtLevel: "medium",
  cliOverrides: {},
  hiddenCliProviders: [],
  cliInstallDir: null,
  closeBehavior: "tray",
  openAtLogin: false,
  notifications: {
    chatCompletedInBackground: true,
    scheduleCompleted: true,
    permissionNeededInBackground: true,
  },
};

function makeUsageSummary(range: UsageRange, projectId: string | null): UsageStatsSummary {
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

Object.defineProperty(window, "veloom", {
  configurable: true,
  value: {
    usage: {
      getStats: async (range: UsageRange, id: string | null) => makeUsageSummary(range, id),
      probeOfficialClis: async () => [],
    },
    settings: {
      getPermissionPolicy: async () => ({ defaultPolicy: "ask", rules: [] }),
      setThemeSource: async () => ({ resolvedTheme: "light" }),
      setPreferences: async (p: Partial<AppPreferences>) => ({ ...samplePrefs, ...p }),
      getNetworkEnv: async () => ({ proxyUrl: "", envVars: [] }),
      getDataStorageSummary: async () => ({
        rootPath: "/Users/demo/.veloom",
        totalBytes: 42_000_000,
        categories: [
          { key: "sessions", label: "会话与消息", bytes: 18_000_000 },
          { key: "loom", label: "脉络与知识", bytes: 12_000_000 },
          { key: "attachments", label: "附件缓存", bytes: 8_000_000 },
          { key: "logs", label: "运行日志", bytes: 4_000_000 },
        ],
      }),
    },
    providers: {
      getSecurityStatus: async () => ({ encryptionAvailable: true, backend: "keychain" }),
      listApiProfiles: empty,
      listCliProviders: async () => [sampleProvider],
    },
    extensions: {
      listPlugins: empty,
      listMcpServers: empty,
      listSkills: empty,
    },
    loom: {
      listProfiles: async () => ({ activeLoomId: null, looms: [] }),
    },
    loom2: {
      core: {
        overview: async () => ({
          options: {
            revision: 1,
            selection: { name: "", role: "", rules: "", projectIds: [], personalProjectIds: [] },
          },
        }),
      },
    },
  },
});

const welcomeCards: WelcomeLaunchpadCard[] = [
  {
    id: "todos",
    title: "待办推进",
    headerMeta: "3 项",
    headerTarget: { kind: "view", view: "todos" },
    rows: [
      {
        id: "t1",
        title: "核对视觉规范字阶收敛方案",
        meta: "今天",
        badge: "逾期",
        badgeTone: "danger",
        target: { kind: "view", view: "todos" },
        askPrompt: "帮我检查视觉规范字阶收敛方案",
      },
      {
        id: "t2",
        title: "整理暗色主题语义 Token 清单",
        meta: "明天",
        badge: "优先",
        badgeTone: "accent",
        target: { kind: "view", view: "todos" },
      },
    ],
  },
  {
    id: "loom",
    title: "脉络脉动",
    headerMeta: "2 条",
    headerTarget: { kind: "view", view: "loom" },
    rows: [
      {
        id: "l1",
        title: "前端主题系统架构设计定稿",
        meta: "2 小时前",
        badge: "文档",
        badgeTone: "neutral",
        target: { kind: "view", view: "loom" },
      },
      {
        id: "l2",
        title: "季度设计审查汇报稿",
        meta: "昨天",
        target: { kind: "view", view: "loom" },
      },
    ],
  },
  {
    id: "schedule",
    title: "定时任务",
    headerMeta: "运行中",
    headerTarget: { kind: "view", view: "schedules" },
    rows: [
      {
        id: "s1",
        title: "每日工作区变更巡检",
        meta: "09:00",
        badge: "正常",
        badgeTone: "accent",
        target: { kind: "view", view: "schedules" },
      },
      {
        id: "s2",
        title: "夜间回归测试同步",
        meta: "失败",
        badge: "失败",
        badgeTone: "danger",
        target: { kind: "view", view: "schedules" },
      },
    ],
  },
];

function SceneShellAndChat() {
  return (
    <div className="vl-shell" style={{ width: "100%", height: "100%", display: "flex", flexDirection: "column" }}>
      <header className="vl-titlebar">
        <div className="vl-titlebar-left">
          <button type="button" className="vl-icon-button" aria-label="侧栏">≡</button>
          <span className="vl-window-title-text">Veloom · 视觉规范统一基线</span>
        </div>
        <div className="vl-titlebar-right">
          <button type="button" className="vl-capsule-pill">新对话</button>
          <button type="button" className="vl-icon-button" aria-label="设置">⚙</button>
        </div>
      </header>
      <div className="vl-workspace" style={{ flex: 1, minHeight: 0, display: "flex" }}>
        <aside className="vl-unified-sidebar" style={{ width: 248, flexShrink: 0 }}>
          <div className="vl-sidebar-nav">
            <button type="button" className="vl-sidebar-nav-item active">
              <span className="vl-sidebar-nav-label">对话</span>
              <span className="vl-sidebar-nav-badge">3</span>
            </button>
            <button type="button" className="vl-sidebar-nav-item">
              <span className="vl-sidebar-nav-label">待办</span>
            </button>
            <button type="button" className="vl-sidebar-nav-item">
              <span className="vl-sidebar-nav-label">脉络</span>
            </button>
            <button type="button" className="vl-sidebar-nav-item">
              <span className="vl-sidebar-nav-label">定时任务</span>
            </button>
          </div>
          <div className="vl-project-folder-row">
            <span className="vl-project-folder-name">Veloom Workspace</span>
          </div>
          <div className="vl-session-row active">
            <button type="button" className="vl-session-open">前端视觉规范统一重构</button>
          </div>
          <div className="vl-session-row">
            <button type="button" className="vl-session-open">暗色主题对比度审查记录</button>
          </div>
          <div className="vl-sidebar-footer" style={{ marginTop: "auto" }}>
            <span className="vl-sidebar-footer-name">本地工作区 · Veloom Desktop</span>
          </div>
        </aside>
        <main className="vl-main-stage" style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", padding: 24 }}>
          <div className="empty-state hero vl-hero-greeting-wrap" style={{ margin: "24px auto 16px" }}>
            <h2 className="vl-hero-greeting">今天推进哪一项工作？</h2>
          </div>
          <div style={{ maxWidth: 748, width: "100%", margin: "0 auto" }}>
            <ChatWelcomeLaunchpad
              cards={welcomeCards}
              onOpenHeader={noop}
              onOpenRow={noop}
              onInsertPrompt={noop}
            />
          </div>
          <div className="composer-wrap" style={{ marginTop: "auto", maxWidth: 748, width: "100%", marginInline: "auto" }}>
            <div className="composer-box">
              <textarea
                className="composer-textarea"
                readOnly
                value="请按整数字阶和 4/8 网格统一前端视觉 Token，并保持整体观感不变。"
                rows={2}
              />
              <div className="composer-footer" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginTop: 8 }}>
                <div className="composer-tools-left" style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <button type="button" className="composer-tool-btn">+</button>
                  <button type="button" className="engine-trigger">Codex · GPT-5</button>
                  <div className="vl-speech-capsule">
                    <span className="vl-speech-capsule-mic-fill" />
                    <button type="button" className="vl-speech-capsule-btn is-cancel">×</button>
                    <button type="button" className="vl-speech-capsule-btn is-confirm">✓</button>
                  </div>
                </div>
                <button type="button" className="composer-send-circle" aria-label="发送">↑</button>
              </div>
            </div>
          </div>
        </main>
      </div>
    </div>
  );
}

function SceneTimelineAndRightPane() {
  return (
    <div style={{ display: "flex", width: "100%", height: "100%", background: "var(--vl-bg)", color: "var(--vl-ink)" }}>
      <section style={{ flex: 1, minWidth: 0, padding: 24, overflow: "auto", display: "flex", flexDirection: "column", gap: 16 }}>
        <div className="msg-row user" style={{ alignSelf: "flex-end" }}>
          <div className="msg-bubble-user">检查右栏路径胶囊和代码块的暗色对比度表现。</div>
        </div>
        <div className="msg-row assistant" style={{ maxWidth: 680 }}>
          <div className="tl-blocks">
            <div className="tl-plan">
              <strong>执行步骤</strong>
              <span>1. 建立基线截图 · 2. 统一 Token · 3. 校验 WCAG AA 对比度</span>
            </div>
            <div className="vl-markdown">
              <h1>视觉规范总览</h1>
              <h2>代码块一致性</h2>
              <p>所有语义颜色通过 <code>--vl-*</code> 派生，支持预置色板、强调色与字号缩放。</p>
              <div className="md-code-block">
                <div className="md-code-head">
                  <span>typescript</span>
                  <button type="button" className="md-code-copy">复制</button>
                </div>
                <pre><code>{`export const scale = { sm: 13, md: 14, lg: 16 };`}</code></pre>
              </div>
            </div>
            <div className="perm-card">
              <div className="perm-title">需要确认终端命令</div>
              <div className="perm-desc">允许运行 npm run check:rules 校验视觉规范。</div>
            </div>
          </div>
          <div className="msg-actions-bar">
            <button type="button" className="msg-icon-action">复制</button>
            <button type="button" className="msg-icon-action">重试</button>
          </div>
        </div>
        <div className="vl-floating-toast" style={{ position: "relative", alignSelf: "flex-start" }}>
          <span>已完成暗色主题基线快照</span>
          <button type="button" className="vl-floating-toast-close">×</button>
        </div>
      </section>
      <aside className="right-pane" style={{ width: 420, flexShrink: 0, borderLeft: "var(--vl-border-width) solid var(--vl-border)", display: "flex", flexDirection: "column" }}>
        <div className="rp-tabstrip" style={{ paddingInlineStart: 12, display: "flex", alignItems: "center", gap: 6, height: 40 }}>
          <div className="rp-tab active"><span>ThemeTokens.css</span><button type="button" className="rp-tab-close">×</button></div>
          <div className="rp-tab"><span>变更</span></div>
          <button type="button" className="rp-add-btn">+</button>
          <button type="button" className="rp-send-ai-btn" style={{ marginLeft: "auto" }}>AI</button>
        </div>
        <div className="dp-subbar">
          <span className="dp-path">packages/ui/src/styles/theme/ThemeTokens.css</span>
          <div className="dp-subbar-actions" style={{ display: "flex", gap: 6 }}>
            <button type="button" className="icon-btn-sm">↻</button>
          </div>
        </div>
        <div className="rft-scroll" style={{ flex: 1 }}>
          <div className="rft-row-wrap"><div className="rft-row">styles/Theme.css</div></div>
          <div className="rft-row-wrap active"><div className="rft-row">styles/theme/ThemeTokens.css</div></div>
          <div className="vl-git-group-head">已修改 (2)</div>
          <div className="vl-git-file-row">
            <span className="vl-git-file-main">ThemeModalsRefined.css</span>
            <span className="vl-git-badge">M</span>
          </div>
          <div className="rp-guide-section-title" style={{ marginTop: 12 }}>快捷入口</div>
          <div className="rp-guide-tile" style={{ padding: 12, marginTop: 8 }}>浏览当前项目文件与差异</div>
        </div>
      </aside>
    </div>
  );
}

function SceneSettingsModal({ section }: { section: "general" | "usage" }) {
  const [cur, setCur] = useState(section);
  return (
    <div style={{ width: "100%", height: "100%", background: "var(--vl-bg)" }}>
      <SettingsModal
        open={true}
        onOpenChange={noop}
        section={cur}
        onChangeSection={(s) => setCur(s === "usage" ? "usage" : "general")}
        themePreference="light"
        onChangeThemePreference={noop}
        preferences={samplePrefs}
        onUpdatePreferences={async () => {}}
        project={sampleProject}
        providers={[sampleProvider]}
        onRefreshProviders={async () => {}}
      />
    </div>
  );
}

function SceneLoomPluginsSchedules() {
  return (
    <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 20, padding: 20, height: "100%", overflow: "auto", background: "var(--vl-bg)", color: "var(--vl-ink)" }}>
      <div className="lc" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        <div className="lc-highlights">
          <h2>脉络概览</h2>
          <div className="lc-personal-lines"><strong>核心决策 · 主题系统三层 Token</strong></div>
        </div>
        <div className="lc-proposal">
          <h3>审阅提案</h3>
          <p>将所有组件暗色补丁迁移至语义 Token 层，保持 0.5px hairline 与 4/8 网格。</p>
          <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
            <button type="button" className="lv2-btn sm accent">批准并应用</button>
            <button type="button" className="lv2-btn sm">稍后再看</button>
          </div>
        </div>
        <div className="lb-strip">
          <strong>今日推进摘要</strong>
          <span>4 项进行中</span>
        </div>
        <div className="lc-alert">提示：暗色对比度已通过 WCAG AA 自动校验</div>
      </div>

      <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
        <div className="vl-mp-section-title">插件市场</div>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
          <div className="vl-market-card" style={{ padding: 14, border: "var(--vl-border-width) solid var(--vl-border)", borderRadius: 14 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <strong>GitHub MCP</strong>
              <span className="vl-mp-scope-tag">官方</span>
            </div>
            <p style={{ margin: "6px 0 10px", fontSize: 12, color: "var(--vl-muted)" }}>管理仓库议题与代码评审</p>
            <button type="button" className="vl-mp-primary-btn">安装</button>
          </div>
          <div className="vl-market-card" style={{ padding: 14, border: "var(--vl-border-width) solid var(--vl-border)", borderRadius: 14 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <strong>Calendar Sync</strong>
              <span className="vl-detail-scope-pill">已就绪</span>
            </div>
            <p style={{ margin: "6px 0 10px", fontSize: 12, color: "var(--vl-muted)" }}>同步日程冲突与会议提醒</p>
            <button type="button" className="vl-mp-ready-btn">已启用</button>
          </div>
        </div>
        <div className="schedule-detail" style={{ padding: 14, border: "var(--vl-border-width) solid var(--vl-border)", borderRadius: 12, display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <div>
            <div className="schedule-detail-title">定时巡检任务</div>
            <span className="schedule-state-pill">运行中</span>
          </div>
          <button type="button" className="vl-switch" data-state="checked" aria-label="开关">
            <span className="vl-switch-thumb" />
          </button>
        </div>
        <div className="cmdk-dialog" style={{ position: "relative", transform: "none", inset: "auto", width: "100%" }}>
          <div className="cmdk-input-row">
            <input className="cmdk-input" readOnly value="搜索命令、文件或设置..." />
          </div>
          <div className="cmdk-list">
            <div className="cmdk-item active"><span>切换深色 / 浅色主题</span><kbd className="cmdk-kbd">⌘K</kbd></div>
            <div className="cmdk-item"><span>打开设置面板</span><kbd className="cmdk-kbd">⌘,</kbd></div>
          </div>
        </div>
      </div>
    </div>
  );
}

type SceneId =
  | "shell_chat"
  | "timeline_right"
  | "settings_general"
  | "settings_usage"
  | "loom_plugins"
  | "onboarding_step1"
  | "onboarding_step2"
  | "onboarding_step3";

function SceneOnboarding() {
  return (
    <OnboardingWizard
      open
      providers={[sampleProvider]}
      activeProject={null}
      onOpenSettingsProviders={noop}
      onPickProject={async () => {}}
      onComplete={async () => {}}
      onClose={noop}
    />
  );
}

const rootEl = document.getElementById("app")!;
const root = createRoot(rootEl);

declare global {
  interface Window {
    renderVisualScene: (scene: SceneId, theme: "light" | "dark", fontScale?: number) => Promise<Record<string, unknown>>;
  }
}

window.renderVisualScene = async (scene, theme, fontScale = 1) => {
  document.documentElement.setAttribute("data-theme", theme);
  document.documentElement.style.setProperty("--vl-font-scale", String(fontScale));
  const node =
    scene === "shell_chat" ? <SceneShellAndChat /> :
    scene === "timeline_right" ? <SceneTimelineAndRightPane /> :
    scene === "settings_general" ? <SceneSettingsModal key="general" section="general" /> :
    scene === "settings_usage" ? <SceneSettingsModal key="usage" section="usage" /> :
    scene.startsWith("onboarding_") ? <SceneOnboarding key="onboarding" /> :
    <SceneLoomPluginsSchedules />;
  root.render(<StrictMode>{node}</StrictMode>);
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  await new Promise((r) => setTimeout(r, 120));
  if (scene.startsWith("onboarding_")) {
    const index = Number(scene.slice(-1)) - 1;
    document.querySelectorAll<HTMLButtonElement>(".vl-onboarding-step-pill")[index]?.click();
    await new Promise((r) => setTimeout(r, 120));
  }

  const probes = [
    ".vl-titlebar",
    ".vl-sidebar-nav-item",
    ".vl-welcome-card",
    ".vl-welcome-row-badge.tone-danger",
    ".vl-welcome-row-badge.tone-accent",
    ".composer-box",
    ".composer-send-circle",
    ".dp-subbar",
    ".dp-path",
    ".rp-send-ai-btn",
    ".md-code-block",
    ".vl-settings-panel",
    ".vl-settings-nav-cell",
    ".vl-settings-active-title",
    ".vl-switch",
    ".lc-proposal",
    ".lv2-btn.accent",
    ".cmdk-dialog",
    ".vl-floating-toast",
    ".vl-onboarding-modal",
  ];
  const measured: Record<string, unknown> = {};
  for (const sel of probes) {
    const el = document.querySelector<HTMLElement>(sel);
    if (!el) continue;
    const cs = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    measured[sel] = {
      width: Math.round(rect.width * 10) / 10,
      height: Math.round(rect.height * 10) / 10,
      fontSize: cs.fontSize,
      fontWeight: cs.fontWeight,
      lineHeight: cs.lineHeight,
      borderRadius: cs.borderRadius,
      color: cs.color,
      backgroundColor: cs.backgroundColor,
      borderTopWidth: cs.borderTopWidth,
      overflowX: el.scrollWidth > el.clientWidth + 1,
    };
  }
  return measured;
};
