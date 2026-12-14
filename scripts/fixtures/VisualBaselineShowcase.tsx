import React, { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { Bell, CheckCircle2, Settings, Sparkles } from "lucide-react";
import "../../packages/ui/src/styles/Theme.css";
import { AppTitlebar } from "../../packages/ui/src/app/AppTitlebar.js";
import { ChatWelcomeLaunchpad } from "../../packages/ui/src/components/ChatWelcomeLaunchpad.js";
import type { WelcomeLaunchpadCard } from "../../packages/ui/src/components/ChatWelcomeLaunchpadModel.js";
import { DisclosureNotice } from "../../packages/ui/src/components/CoreRedaction.js";
import { LoomCoverageCard } from "../../packages/ui/src/components/LoomCoverageCard.js";
import { OnboardingWizard } from "../../packages/ui/src/components/OnboardingWizard.js";
import { SettingsModal } from "../../packages/ui/src/components/SettingsModal.js";
import {
  Badge,
  Button,
  Icon,
  Input,
  Popover,
  SearchInput,
  Switch,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "../../packages/ui/src/primitives/Index.js";
import {
  createEmptyCoreState,
  installMockVeloomClient,
  MOCK_DEFAULT_PREFERENCES,
  VeloomClientProvider,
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

const noop = () => {};
const noopAsync = async () => {};

const sampleProject: ProjectRecord = {
  id: "proj-1",
  path: "/Users/demo/Workspace/Veloom",
  name: "Veloom",
  createdAt: "2026-10-01T00:00:00Z",
  lastOpenedAt: "2026-12-14T00:00:00Z",
};

const sampleSession: SessionRecord = {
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
  ...MOCK_DEFAULT_PREFERENCES,
  defaultProviderId: "codex",
  defaultModelId: "gpt-5",
  defaultThoughtLevel: "medium",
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

const sampleCoreState: CoreState = {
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

const { client: showcaseClient } = installMockVeloomClient({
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

const welcomeCards: WelcomeLaunchpadCard[] = [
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
    title: "脉络脉动",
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

function SceneShellAndChat() {
  return (
    <div className="vl-shell" style={{ width: "100%", height: "100%", display: "flex", flexDirection: "column" }}>
      <AppTitlebar
        navTab="chat"
        sidebarCollapsed={false}
        rightbarFullscreen={false}
        showRightPane={false}
        canGoBack={false}
        canGoForward={false}
        activeProject={sampleProject}
        activeSession={sampleSession}
        activeSessionId={sampleSession.id}
        messageCount={4}
        spaceCategory="all"
        spaceLocation={{ path: sampleProject.path, directory: true }}
        pluginsNavView={{ kind: "marketplace" }}
        installedPluginEntries={[]}
        marketplaceCatalog={null}
        loomSubView="docs"
        loom2Snapshot={null}
        loomSelectedDocId={null}
        todoSelectedTitle={null}
        todoCreating={false}
        pendingTodoCount={3}
        onReturnTodoList={noop}
        onReturnLoomHome={noop}
        onToggleSidebar={noop}
        onTravel={noop}
        onBrowseSpaceBreadcrumb={noop}
        onOpenPluginHome={noop}
        onExportConversation={noop}
        onOpenPalette={noop}
        onExpandRightPane={noop}
      />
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
        onUpdatePreferences={noopAsync}
        project={sampleProject}
        providers={[sampleProvider]}
        onRefreshProviders={noopAsync}
      />
    </div>
  );
}

function SceneLoomPluginsSchedules() {
  return (
    <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 20, padding: 20, height: "100%", overflow: "auto", background: "var(--vl-bg)", color: "var(--vl-ink)", boxSizing: "border-box" }}>
      <div className="lc" style={{ display: "flex", flexDirection: "column", gap: 12, minWidth: 0 }}>
        <LoomCoverageCard state={sampleCoreState} />
        <DisclosureNotice body="对外发送前请确认收件范围与脱敏项" risk="含客户联系信息" recipient="team@example.test" />
        <div className="lc-proposal">
          <h3>审阅提案</h3>
          <p>将所有组件暗色补丁迁移至语义 Token 层，保持 0.5px hairline 与 4/8 网格。</p>
          <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
            <Button variant="primary" size="sm">批准并应用</Button>
            <Button variant="secondary" size="sm">稍后再看</Button>
          </div>
        </div>
        <div className="lb-strip">
          <strong>今日推进摘要</strong>
          <span>4 项进行中</span>
        </div>
      </div>

      <div style={{ display: "flex", flexDirection: "column", gap: 16, minWidth: 0 }}>
        <div className="vl-mp-section-title">插件市场</div>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
          <div className="vl-market-card" style={{ padding: 14, border: "var(--vl-border-width) solid var(--vl-border)", borderRadius: 14 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <strong>GitHub MCP</strong>
              <Badge tone="accent">官方</Badge>
            </div>
            <p style={{ margin: "6px 0 10px", fontSize: 12, color: "var(--vl-muted)" }}>管理仓库议题与代码评审</p>
            <Button variant="primary" size="sm">安装</Button>
          </div>
          <div className="vl-market-card" style={{ padding: 14, border: "var(--vl-border-width) solid var(--vl-border)", borderRadius: 14 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <strong>Calendar Sync</strong>
              <Badge tone="success" dot>已就绪</Badge>
            </div>
            <p style={{ margin: "6px 0 10px", fontSize: 12, color: "var(--vl-muted)" }}>同步日程冲突与会议提醒</p>
            <Button variant="secondary" size="sm">已启用</Button>
          </div>
        </div>
        <div className="schedule-detail" style={{ padding: 14, border: "var(--vl-border-width) solid var(--vl-border)", borderRadius: 12, display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <div>
            <div className="schedule-detail-title">定时巡检任务</div>
            <Badge tone="success">运行中</Badge>
          </div>
          <Switch checked aria-label="定时巡检开关" />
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

function ScenePrimitivesShowcase() {
  const [search, setSearch] = useState("设计系统");
  return (
    <div
      data-testid="primitives-showcase"
      style={{
        display: "grid",
        gridTemplateColumns: "1fr 1fr",
        gap: 24,
        padding: 24,
        width: "100%",
        height: "100%",
        boxSizing: "border-box",
        background: "var(--vl-bg)",
        color: "var(--vl-ink)",
        overflow: "auto",
      }}
    >
      <section style={{ display: "flex", flexDirection: "column", gap: 16, minWidth: 0 }}>
        <h2 style={{ margin: 0, fontSize: "var(--vl-text-lg)" }}>Capsule Buttons · Badges · Switches · Icons</h2>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
          <Button variant="primary" size="lg">主要操作</Button>
          <Button variant="secondary" size="lg">次要胶囊</Button>
          <Button variant="accent" size="md">强调操作</Button>
          <Button variant="ghost" size="md">幽灵按钮</Button>
          <Button variant="danger" size="md">危险操作</Button>
          <Button variant="primary" size="sm" loading>处理中</Button>
          <Button variant="secondary" size="lg" iconOnly aria-label="设置">
            <Icon as={Settings} size="sm" />
          </Button>
        </div>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
          <Badge tone="neutral">中性标签</Badge>
          <Badge tone="accent" dot>强调标签</Badge>
          <Badge tone="success" dot>运行正常</Badge>
          <Badge tone="warn" dot>待核对</Badge>
          <Badge tone="danger" dot>需处理</Badge>
        </div>
        <div style={{ display: "flex", gap: 16, alignItems: "center" }}>
          <Switch checked aria-label="已开启中号开关" />
          <Switch checked={false} aria-label="已关闭中号开关" />
          <Switch size="sm" checked aria-label="已开启小号开关" />
          <Icon as={Sparkles} size="md" tone="accent" label="强调图标" />
          <Icon as={CheckCircle2} size="md" tone="success" label="成功图标" />
          <Icon as={Bell} size="md" tone="muted" label="通知图标" />
        </div>
        <Tabs defaultValue="seg1" variant="capsule">
          <TabsList aria-label="标准胶囊分段示例">
            <TabsTrigger value="seg1">全部事项</TabsTrigger>
            <TabsTrigger value="seg2">待审阅</TabsTrigger>
            <TabsTrigger value="seg3">已归档</TabsTrigger>
          </TabsList>
          <TabsContent value="seg1">标准胶囊分段 Tab 面板（36px 悬浮胶囊 + 柔色滑块）</TabsContent>
          <TabsContent value="seg2">待审阅内容</TabsContent>
          <TabsContent value="seg3">已归档内容</TabsContent>
        </Tabs>
      </section>

      <section style={{ display: "flex", flexDirection: "column", gap: 16, minWidth: 0 }}>
        <h2 style={{ margin: 0, fontSize: "var(--vl-text-lg)" }}>Capsule Search · Compact Tabs · Popover</h2>
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <SearchInput aria-label="全局筛选" size="lg" value={search} onValueChange={setSearch} placeholder="输入关键词..." />
          <Input aria-label="常规输入" defaultValue="https://api.example.com/v1" />
          <Input aria-label="错误输入" invalid defaultValue="格式无效的代理地址" />
        </div>
        <Tabs defaultValue="u1" variant="compact">
          <TabsList aria-label="紧凑胶囊分段示例">
            <TabsTrigger value="u1">概览</TabsTrigger>
            <TabsTrigger value="u2">依赖与权限</TabsTrigger>
            <TabsTrigger value="u3">诊断日志</TabsTrigger>
          </TabsList>
          <TabsContent value="u1">紧凑胶囊分段 Tab 面板（32px 设置/弹窗内嵌密度）</TabsContent>
          <TabsContent value="u2">依赖与权限说明</TabsContent>
          <TabsContent value="u3">持久化脱敏日志</TabsContent>
        </Tabs>
        <div>
          <Popover
            open={true}
            ariaLabel="原语浮层预览"
            trigger={({ toggle, open: _open, ...aria }) => (
              <Button variant="secondary" size="sm" onClick={toggle} {...aria}>
                筛选浮层
              </Button>
            )}
          >
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <strong>快速过滤</strong>
              <span>Popover 已按 --vl-z-popover 语义层渲染</span>
            </div>
          </Popover>
        </div>
      </section>
    </div>
  );
}

type SceneId =
  | "shell_chat"
  | "timeline_right"
  | "settings_general"
  | "settings_usage"
  | "loom_plugins"
  | "primitives_showcase"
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

const SCENE_REQUIRED_PROBES: Record<SceneId, string[]> = {
  shell_chat: [".vl-window-chrome", ".vl-welcome-card", ".composer-box"],
  timeline_right: [".md-code-block", ".dp-subbar", ".vl-floating-toast"],
  settings_general: [".vl-settings-panel", ".vl-settings-active-title"],
  settings_usage: [".vl-settings-panel"],
  loom_plugins: [".lc-coverage", ".lc-proposal", ".cmdk-dialog"],
  primitives_showcase: ['[data-testid="primitives-showcase"]'],
  onboarding_step1: [".vl-onboarding-modal"],
  onboarding_step2: [".vl-onboarding-modal"],
  onboarding_step3: [".vl-onboarding-modal"],
};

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
    scene === "loom_plugins" ? <SceneLoomPluginsSchedules /> :
    scene.startsWith("onboarding_") ? <SceneOnboarding key="onboarding" /> :
    <ScenePrimitivesShowcase />;

  root.render(
    <StrictMode>
      <VeloomClientProvider client={showcaseClient}>{node}</VeloomClientProvider>
    </StrictMode>
  );
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  await new Promise((r) => setTimeout(r, 150));
  if (scene.startsWith("onboarding_")) {
    const index = Number(scene.slice(-1)) - 1;
    document.querySelectorAll<HTMLButtonElement>(".vl-onboarding-step-pill")[index]?.click();
    await new Promise((r) => setTimeout(r, 120));
  }

  const probes = [
    ".vl-window-chrome",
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
    ".lc-coverage",
    ".lc-proposal",
    ".cmdk-dialog",
    ".vl-floating-toast",
    '[data-testid="primitives-showcase"]',
    ".vl-onboarding-modal",
  ];

  const measured: Record<string, unknown> = {};
  const overflowViolations: string[] = [];
  for (const sel of probes) {
    const el = document.querySelector<HTMLElement>(sel);
    if (!el) continue;
    const cs = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    const isIntentionalHorizontalScroll = cs.overflowX === "auto" || cs.overflowX === "scroll";
    const overflowX = !isIntentionalHorizontalScroll && el.scrollWidth > el.clientWidth + 2;
    if (overflowX) overflowViolations.push(`${sel} (scroll=${el.scrollWidth} > client=${el.clientWidth})`);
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
      overflowX,
    };
  }

  const missingProbes = SCENE_REQUIRED_PROBES[scene].filter((sel) => {
    const el = document.querySelector<HTMLElement>(sel);
    if (!el) return true;
    const rect = el.getBoundingClientRect();
    return rect.width <= 0 || rect.height <= 0;
  });

  const viewportOverflowX = document.documentElement.scrollWidth > document.documentElement.clientWidth + 1;
  return {
    viewportOverflowX,
    overflowViolations,
    missingProbes,
    probes: measured,
  };
};
