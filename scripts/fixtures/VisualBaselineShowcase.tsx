import { Bell, CheckCircle2, Settings, Sparkles } from "lucide-react";
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { setActiveLocale } from "../../packages/shared/src/I18n.js";
import { useT } from "../../packages/ui/src/app/UseLocale.js";
import AppBlock from "../../packages/ui/src/components/surface/AppBlock.js";
import SurfaceCard from "../../packages/ui/src/components/surface/SurfaceCard.js";
import { enterVisualCommand, replicationProbes, SceneReplication } from "./VisualBaselineReplication.js";
import "../../packages/ui/src/styles/Theme.css";
import { AppTitlebar } from "../../packages/ui/src/app/AppTitlebar.js";
import { ChatWelcomeLaunchpad } from "../../packages/ui/src/components/ChatWelcomeLaunchpad.js";
import { DisclosureNotice } from "../../packages/ui/src/components/CoreRedaction.js";
import { LoomiNavIcon } from "../../packages/ui/src/components/LoomiNavIcon.js";
import { OnboardingWizard } from "../../packages/ui/src/components/OnboardingWizard.js";
import { SettingsModal } from "../../packages/ui/src/components/SettingsModal.js";
import type { SettingsSection } from "../../packages/ui/src/components/SettingsSectionMeta.js";
import {
  Badge,
  Button,
  Card,
  CardBody,
  CardHeader,
  Icon,
  Input,
  Popover,
  Select,
  Switch,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "../../packages/ui/src/primitives/Index.js";
import { VeloomClientProvider } from "../../packages/ui/src/services/VeloomClient.js";
import { auditRenderedScene } from "./VisualBaselineAudit.js";
import {
  noop,
  noopAsync,
  sampleCoreState,
  sampleCoreStateEn,
  samplePrefs,
  sampleProject,
  sampleProvider,
  sampleSession,
  showcaseClient,
  welcomeCards,
  welcomeCardsEn,
} from "./VisualBaselineMockData.js";
import { SceneDetachedWorkbench } from "./VisualBaselineWorkbenchScenes.js";

function SceneShellAndChat() {
  const { locale, t } = useT();
  const isEn = locale === "en-US";
  return (
    <div
      className="vl-shell"
      style={{ width: "100%", height: "100%", display: "flex", flexDirection: "column" }}
    >
      <AppTitlebar
        navTab="chat"
        sidebarCollapsed={false}
        rightbarFullscreen={false}
        showRightPane={false}
        canGoBack={false}
        canGoForward={false}
        activeProject={sampleProject}
        activeSession={isEn ? { ...sampleSession, title: "Visual System Token Refactor" } : sampleSession}
        activeSessionId={sampleSession.id}
        messageCount={4}
        spaceCategory="all"
        spaceLocation={{ path: sampleProject.path, directory: true }}
        pluginsNavView={{ kind: "marketplace" }}
        installedPluginEntries={[]}
        marketplaceCatalog={null}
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
              <span className="vl-sidebar-nav-label">{t("nav.chat")}</span>
              <span className="vl-sidebar-nav-badge">3</span>
            </button>
            <button type="button" className="vl-sidebar-nav-item">
              <LoomiNavIcon size={16} strokeWidth={1.75} />
              <span className="vl-sidebar-nav-label">{t("nav.loom")}</span>
            </button>
            <button type="button" className="vl-sidebar-nav-item">
              <span className="vl-sidebar-nav-label">{t("nav.schedules")}</span>
            </button>
          </div>
          <div className="vl-project-folder-row">
            <span className="vl-project-folder-name">Veloom Workspace</span>
          </div>
          <div className="vl-session-row active">
            <button type="button" className="vl-session-open">
              {isEn ? "Visual System Token Refactor" : "前端视觉规范统一重构"}
            </button>
          </div>
          <div className="vl-session-row">
            <button type="button" className="vl-session-open">
              {isEn ? "Dark Theme Contrast Audit" : "暗色主题对比度审查记录"}
            </button>
          </div>
          <div className="vl-sidebar-footer" style={{ marginTop: "auto" }}>
            <span className="vl-sidebar-footer-name">
              {isEn ? "Local Workspace · Veloom Desktop" : "本地工作区 · Veloom Desktop"}
            </span>
          </div>
        </aside>
        <main
          className="vl-main-stage"
          style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", padding: 24 }}
        >
          <div className="empty-state hero vl-hero-greeting-wrap" style={{ margin: "24px auto 16px" }}>
            <h2 className="vl-hero-greeting">
              {isEn ? "What shall we move forward today?" : "今天推进哪一项工作？"}
            </h2>
          </div>
          <div style={{ maxWidth: 748, width: "100%", margin: "0 auto" }}>
            <ChatWelcomeLaunchpad
              cards={isEn ? welcomeCardsEn : welcomeCards}
              onOpenHeader={noop}
              onOpenRow={noop}
              onInsertPrompt={noop}
            />
          </div>
          <div
            className="composer-wrap"
            style={{ marginTop: "auto", maxWidth: 748, width: "100%", marginInline: "auto" }}
          >
            <div className="composer-box">
              <textarea
                className="composer-textarea"
                readOnly
                value={
                  isEn
                    ? "Unify visual tokens on the integer type scale and 4/8px grid without changing overall feel."
                    : "请按整数字阶和 4/8 网格统一前端视觉 Token，并保持整体观感不变。"
                }
                rows={2}
              />
              <div
                className="composer-footer"
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  marginTop: 8,
                }}
              >
                <div
                  className="composer-tools-left"
                  style={{ display: "flex", alignItems: "center", gap: 6 }}
                >
                  <button type="button" className="composer-tool-btn">
                    +
                  </button>
                  <button type="button" className="engine-trigger">
                    Codex · GPT-5
                  </button>
                  <div className="vl-speech-capsule">
                    <span className="vl-speech-capsule-mic-fill" />
                    <button type="button" className="vl-speech-capsule-btn is-cancel">
                      ×
                    </button>
                    <button type="button" className="vl-speech-capsule-btn is-confirm">
                      ✓
                    </button>
                  </div>
                </div>
                <button type="button" className="composer-send-circle" aria-label={t("common.send")}>
                  ↑
                </button>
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
    <div
      style={{
        display: "flex",
        width: "100%",
        height: "100%",
        background: "var(--vl-bg)",
        color: "var(--vl-ink)",
      }}
    >
      <section
        style={{
          flex: 1,
          minWidth: 0,
          padding: 24,
          overflow: "auto",
          display: "flex",
          flexDirection: "column",
          gap: 16,
        }}
      >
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
              <p>
                所有语义颜色通过 <code>--vl-*</code> 派生，支持预置色板、强调色与字号缩放。
              </p>
              <div className="md-code-block">
                <div className="md-code-head">
                  <span>typescript</span>
                  <button type="button" className="md-code-copy">
                    复制
                  </button>
                </div>
                <pre>
                  <code>{`export const scale = { sm: 13, md: 14, lg: 16 };`}</code>
                </pre>
              </div>
            </div>
            <div className="perm-card">
              <div className="perm-title">需要确认终端命令</div>
              <div className="perm-desc">允许运行 npm run check:rules 校验视觉规范。</div>
            </div>
          </div>
          <div className="msg-actions-bar">
            <button type="button" className="msg-icon-action">
              复制
            </button>
            <button type="button" className="msg-icon-action">
              重试
            </button>
          </div>
        </div>
        <div className="vl-floating-toast" style={{ position: "relative", alignSelf: "flex-start" }}>
          <span>已完成暗色主题基线快照</span>
          <button type="button" className="vl-floating-toast-close">
            ×
          </button>
        </div>
      </section>
      <aside
        className="right-pane"
        style={{
          width: 420,
          flexShrink: 0,
          borderLeft: "var(--vl-border-width) solid var(--vl-border)",
          display: "flex",
          flexDirection: "column",
        }}
      >
        <div
          className="rp-tabstrip"
          style={{ paddingInlineStart: 12, display: "flex", alignItems: "center", gap: 6, height: 40 }}
        >
          <div className="rp-tab active">
            <span>ThemeTokens.css</span>
            <button type="button" className="rp-tab-close">
              ×
            </button>
          </div>
          <div className="rp-tab">
            <span>变更</span>
          </div>
          <button type="button" className="rp-add-btn">
            +
          </button>
          <button type="button" className="rp-send-ai-btn" style={{ marginLeft: "auto" }}>
            AI
          </button>
        </div>
        <div className="dp-subbar">
          <span className="dp-path">packages/ui/src/styles/theme/ThemeTokens.css</span>
          <div className="dp-subbar-actions" style={{ display: "flex", gap: 6 }}>
            <button type="button" className="icon-btn-sm">
              ↻
            </button>
          </div>
        </div>
        <div className="rft-scroll" style={{ flex: 1 }}>
          <div className="rft-row-wrap">
            <div className="rft-row">styles/Theme.css</div>
          </div>
          <div className="rft-row-wrap active">
            <div className="rft-row">styles/theme/ThemeTokens.css</div>
          </div>
          <div className="vl-git-group-head">已修改 (2)</div>
          <div className="vl-git-file-row">
            <span className="vl-git-file-main">ThemeModalsRefined.css</span>
            <span className="vl-git-badge">M</span>
          </div>
          <div className="rp-guide-section-title" style={{ marginTop: 12 }}>
            快捷入口
          </div>
          <div className="rp-guide-tile" style={{ padding: 12, marginTop: 8 }}>
            浏览当前项目文件与差异
          </div>
        </div>
      </aside>
    </div>
  );
}

type SettingsShowcaseSection = "general" | "loomi" | "chat" | "security" | "usage" | "data";

function SceneSettingsModal({
  section,
  locale,
}: {
  section: SettingsShowcaseSection;
  locale?: "zh-CN" | "en-US";
}) {
  const initialSection: SettingsSection =
    section === "usage" ? "providers" : section === "loomi" ? "loomi_models" : section;
  const [cur, setCur] = useState<SettingsSection>(initialSection);
  const [providersTab, setProvidersTab] = useState<"acp" | "api" | "usage">(
    section === "usage" ? "usage" : "acp"
  );
  const effectivePrefs = {
    ...samplePrefs,
    ...(locale ? { locale } : {}),
    ...(section === "loomi"
      ? {
          loomBackgroundProviderId: "codex" as const,
          loomBackgroundModelId: "opencode-go/deepseek-v4.1-flash-extended-long-model-name",
          loomBackgroundThoughtLevel: "high",
        }
      : {}),
  };
  useEffect(() => {
    if (section !== "loomi") return;
    const frame = requestAnimationFrame(() => {
      document.querySelector<HTMLElement>(".vl-loomi-models")?.scrollIntoView({ block: "start" });
    });
    return () => cancelAnimationFrame(frame);
  }, [section]);
  return (
    <div style={{ width: "100%", height: "100%", background: "var(--vl-bg)" }}>
      <SettingsModal
        open={true}
        onOpenChange={noop}
        section={cur}
        providersTab={providersTab}
        onChangeSection={setCur}
        onNavigateSection={(s, opts) => {
          setCur(s);
          if (opts?.providersTab) setProvidersTab(opts.providersTab);
        }}
        loomState={locale === "en-US" ? sampleCoreStateEn : sampleCoreState}
        themePreference="light"
        onChangeThemePreference={noop}
        preferences={effectivePrefs}
        onUpdatePreferences={noopAsync}
        project={sampleProject}
        providers={[sampleProvider]}
        onRefreshProviders={noopAsync}
      />
    </div>
  );
}

function SceneLoomPluginsSchedules() {
  const { locale } = useT();
  const isEn = locale === "en-US";
  return (
    <div
      style={{
        display: "grid",
        gridTemplateColumns: "1fr 1fr",
        gap: 20,
        padding: 20,
        height: "100%",
        overflow: "auto",
        background: "var(--vl-bg)",
        color: "var(--vl-ink)",
        boxSizing: "border-box",
      }}
    >
      <div className="lc" style={{ display: "flex", flexDirection: "column", gap: 12, minWidth: 0 }}>
        <DisclosureNotice
          body={
            isEn
              ? "Confirm recipients and redactions before sending externally"
              : "对外发送前请确认收件范围与脱敏项"
          }
          risk={isEn ? "Contains client contact details" : "含客户联系信息"}
          recipient="team@example.test"
        />
        <div className="lc-proposal">
          <h3>{isEn ? "Review Proposal" : "审阅提案"}</h3>
          <p>
            {isEn
              ? "Migrate component dark patches to semantic tokens with 0.5px hairlines and a 4/8px grid."
              : "将所有组件暗色补丁迁移至语义 Token 层，保持 0.5px hairline 与 4/8 网格。"}
          </p>
          <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
            <Button variant="primary" size="sm">
              {isEn ? "Approve & Apply" : "批准并应用"}
            </Button>
            <Button variant="secondary" size="sm">
              {isEn ? "Review Later" : "稍后再看"}
            </Button>
          </div>
        </div>
        <div className="lb-strip">
          <strong>{isEn ? "Today's Progress" : "今日推进摘要"}</strong>
          <span>{isEn ? "4 active items" : "4 项进行中"}</span>
        </div>
      </div>

      <div style={{ display: "flex", flexDirection: "column", gap: 16, minWidth: 0 }}>
        <div className="vl-mp-section-title">{isEn ? "Plugin Marketplace" : "插件市场"}</div>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
          <div
            className="vl-market-card"
            style={{ padding: 14, border: "var(--vl-border-width) solid var(--vl-border)", borderRadius: 14 }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <strong>GitHub MCP</strong>
              <Badge tone="accent">{isEn ? "Official" : "官方"}</Badge>
            </div>
            <p style={{ margin: "6px 0 10px", fontSize: 12, color: "var(--vl-muted)" }}>
              {isEn ? "Manage repo issues and code reviews" : "管理仓库议题与代码评审"}
            </p>
            <Button variant="primary" size="sm">
              {isEn ? "Install" : "安装"}
            </Button>
          </div>
          <div
            className="vl-market-card"
            style={{ padding: 14, border: "var(--vl-border-width) solid var(--vl-border)", borderRadius: 14 }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <strong>Calendar Sync</strong>
              <Badge tone="success" dot>
                {isEn ? "Ready" : "已就绪"}
              </Badge>
            </div>
            <p style={{ margin: "6px 0 10px", fontSize: 12, color: "var(--vl-muted)" }}>
              {isEn ? "Sync schedule conflicts and meeting alerts" : "同步日程冲突与会议提醒"}
            </p>
            <Button variant="secondary" size="sm">
              {isEn ? "Enabled" : "已启用"}
            </Button>
          </div>
        </div>
        <div
          className="schedule-detail"
          style={{
            padding: 14,
            border: "var(--vl-border-width) solid var(--vl-border)",
            borderRadius: 12,
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
          }}
        >
          <div>
            <div className="schedule-detail-title">{isEn ? "Scheduled Patrol" : "定时巡检任务"}</div>
            <Badge tone="success">{isEn ? "Running" : "运行中"}</Badge>
          </div>
          <Switch checked aria-label={isEn ? "Scheduled patrol toggle" : "定时巡检开关"} />
        </div>
        <div
          className="cmdk-dialog"
          style={{ position: "relative", transform: "none", inset: "auto", width: "100%" }}
        >
          <div className="cmdk-input-row">
            <input
              className="cmdk-input"
              readOnly
              value={isEn ? "Search commands, files, or settings..." : "搜索命令、文件或设置..."}
            />
          </div>
          <div className="cmdk-list">
            <div className="cmdk-item active">
              <span>{isEn ? "Switch Dark / Light Theme" : "切换深色 / 浅色主题"}</span>
              <kbd className="cmdk-kbd">⌘K</kbd>
            </div>
            <div className="cmdk-item">
              <span>{isEn ? "Open Settings" : "打开设置面板"}</span>
              <kbd className="cmdk-kbd">⌘,</kbd>
            </div>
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
        <h2 style={{ margin: 0, fontSize: "var(--vl-text-lg)" }}>
          Capsule Buttons · Badges · Switches · Icons
        </h2>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
          <Button variant="primary" size="lg">
            主要操作
          </Button>
          <Button variant="secondary" size="lg">
            次要胶囊
          </Button>
          <Button variant="accent" size="md">
            强调操作
          </Button>
          <Button variant="ghost" size="md">
            幽灵按钮
          </Button>
          <Button variant="danger" size="md">
            危险操作
          </Button>
          <Button variant="primary" size="sm" loading>
            处理中
          </Button>
          <Button variant="secondary" size="lg" iconOnly aria-label="设置">
            <Icon as={Settings} size="sm" />
          </Button>
        </div>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
          <Badge tone="neutral">中性标签</Badge>
          <Badge tone="accent" dot>
            强调标签
          </Badge>
          <Badge tone="success" dot>
            运行正常
          </Badge>
          <Badge tone="warn" dot>
            待核对
          </Badge>
          <Badge tone="danger" dot>
            需处理
          </Badge>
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
        <h2 style={{ margin: 0, fontSize: "var(--vl-text-lg)" }}>Capsule Input · Compact Tabs · Popover</h2>
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <Input
            aria-label="全局筛选"
            pill
            size="lg"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="输入关键词..."
          />
          <Input aria-label="常规输入" defaultValue="https://api.example.com/v1" />
          <Input aria-label="错误输入" invalid defaultValue="格式无效的代理地址" />
        </div>
        <Card tone="tinted" padding="sm">
          <CardHeader title="Card 原语" subtitle="统一圆角与发丝描边" />
          <CardBody>
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <span>复用语义 Token，亮暗主题自动适配</span>
              <Select aria-label="首选搜索渠道" defaultValue="auto">
                <option value="auto">自动（原生 → 搜索 MCP → 宿主）</option>
                <option value="host">优先宿主受控搜索源</option>
              </Select>
            </div>
          </CardBody>
        </Card>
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

declare const VELOOM_SURFACE_EXAMPLES: string[];
const SURFACE_CATALOG_SPEC = JSON.stringify({
  root: "panel",
  state: { plan: "pro", qty: 12, tax: true, step: 1 },
  elements: {
    panel: {
      type: "Card",
      props: { title: "采购核验面板", badge: "试算", tone: "warn", collapsible: true },
      children: ["badges", "kpis", "form", "sw", "warnBox", "dangerBox", "steps", "diff"],
    },
    badges: {
      type: "Stack",
      props: { direction: "row", gap: "sm" },
      children: ["bAccent", "bOk", "bWarn", "bDanger"],
    },
    bAccent: { type: "Badge", props: { label: "强调", tone: "accent" } },
    bOk: { type: "Badge", props: { label: "已核验", tone: "success" } },
    bWarn: { type: "Badge", props: { label: "待复核", tone: "warn" } },
    bDanger: { type: "Badge", props: { label: "超预算", tone: "danger" } },
    kpis: {
      type: "MetricRow",
      props: {
        items: [
          { label: "二期偏差", value: "+38 万", tone: "danger" },
          { label: "合规率", value: "98.5%", tone: "success" },
        ],
      },
    },
    form: { type: "Grid", props: { cols: 2, gap: "sm" }, children: ["sel", "num"] },
    sel: {
      type: "Select",
      props: {
        label: "方案",
        bind: "/plan",
        options: [
          { value: "std", label: "标准" },
          { value: "pro", label: "加急" },
        ],
      },
    },
    num: { type: "Input", props: { label: "数量", type: "number", bind: "/qty" } },
    sw: { type: "Switch", props: { label: "含税口径", description: "本地切换", bind: "/tax" } },
    warnBox: { type: "Callout", props: { title: "审批提醒", body: "超预算需财务会签。", tone: "warn" } },
    dangerBox: { type: "Callout", props: { title: "风险提示", body: "交期已逼近红线。", tone: "danger" } },
    steps: {
      type: "Steps",
      props: {
        activeBind: "/step",
        steps: [
          { title: "初筛报价", detail: "已完成" },
          { title: "法务复核", detail: "进行中", status: "当前" },
        ],
      },
    },
    diff: {
      type: "DiffView",
      props: { before: "原交期：10 个工作日", after: "新交期：7 个工作日", mode: "split" },
    },
  },
});
const SURFACE_SUGGESTIONS_SPEC = JSON.stringify({
  root: "wrap",
  state: { todoDone: false },
  elements: {
    wrap: {
      type: "Card",
      props: { title: "Loomi 建议卡集" },
      children: ["todo", "ev", "confirm", "tbl", "draft", "mem"],
    },
    todo: {
      type: "LoomiTodo",
      props: { title: "确认二期采购预算", body: "周五前反馈财务口径", bind: "/todoDone" },
    },
    ev: { type: "LoomiEvent", props: { title: "采购评审会", time: "周四 15:00", location: "302 会议室" } },
    confirm: {
      type: "LoomiConfirm",
      props: { title: "切换分批下单方案", impacts: ["二期延后至 Q1", "免除额外财务审批"] },
    },
    tbl: {
      type: "LoomiDataTable",
      props: {
        title: "供应商对比",
        columns: [
          { key: "vendor", label: "供应商" },
          { key: "price", label: "报价(万)" },
        ],
        rows: [
          { vendor: "星云设备", price: 120 },
          { vendor: "华辰机电", price: 158 },
        ],
      },
    },
    draft: {
      type: "LoomiDraft",
      props: { title: "回复采购中心", body: "一期按 120 万分批下单，备用节点顺延。" },
    },
    mem: {
      type: "LoomiMemory",
      props: { title: "历史免批红线", body: "单季免批上限 120 万元", source: "财务制度" },
    },
  },
});
function SurfaceScene() {
  return (
    <main
      style={{
        display: "grid",
        gridTemplateColumns: "minmax(0, 1.15fr) minmax(0, 0.95fr) minmax(0, 0.95fr)",
        gap: 16,
        padding: "12px 20px",
        height: "100%",
        overflow: "auto",
        background: "var(--vl-side)",
      }}
    >
      <div className="vl-markdown">
        <SurfaceCard code={VELOOM_SURFACE_EXAMPLES[0]!} bridge={{ prefill: noop }} expand={noop} />
        <SurfaceCard code={VELOOM_SURFACE_EXAMPLES[1]!} bridge={{}} />
      </div>
      <div className="vl-markdown">
        <SurfaceCard code={SURFACE_CATALOG_SPEC} bridge={{ prefill: noop }} />
        <SurfaceCard code={VELOOM_SURFACE_EXAMPLES[2]!} bridge={{}} />
        <AppBlock code="<div>离线应用预览</div>" active expand={noop} />
      </div>
      <aside className="vl-markdown">
        <SurfaceCard code={SURFACE_SUGGESTIONS_SPEC} bridge={{ prefill: noop, promote: async () => true }} />
      </aside>
    </main>
  );
}
type SceneId =
  | keyof typeof replicationProbes
  | "surface"
  | "shell_chat"
  | "shell_chat_en"
  | "timeline_right"
  | "settings_general"
  | "settings_general_en"
  | "settings_data"
  | "settings_data_en"
  | "settings_backup"
  | "settings_backup_en"
  | "settings_security_en"
  | "settings_chat_en"
  | "settings_loomi_en"
  | "settings_usage"
  | "settings_usage_en"
  | "detached_workbench"
  | "detached_workbench_en"
  | "loom_plugins"
  | "loom_plugins_en"
  | "primitives_showcase"
  | "onboarding_step1"
  | "onboarding_step1_en"
  | "onboarding_step2"
  | "onboarding_step2_en"
  | "onboarding_step3"
  | "onboarding_step3_en";

function SceneOnboarding({ locale }: { locale?: "zh-CN" | "en-US" }) {
  return (
    <OnboardingWizard
      open
      providers={[sampleProvider]}
      activeProject={null}
      themePreference="light"
      preferences={locale ? { ...samplePrefs, locale } : samplePrefs}
      onOpenSettingsProviders={noop}
      onPickProject={async () => {}}
      onCreateShowcase={async () => {}}
      onComplete={async () => {}}
      onClose={noop}
    />
  );
}

const SCENE_REQUIRED_PROBES: Record<SceneId, string[]> = {
  ...replicationProbes,
  shell_chat: [".vl-window-chrome", ".vl-welcome-card", ".composer-box"],
  shell_chat_en: [".vl-window-chrome", ".vl-welcome-card", ".composer-box"],
  surface: [
    "[data-veloom-surface]",
    "[data-chart-type]",
    "aside [data-veloom-surface]",
    "[data-loomi-suggestion]",
  ],
  timeline_right: [".md-code-block", ".dp-subbar", ".vl-floating-toast"],
  settings_general: [".vl-settings-panel", ".vl-settings-active-title"],
  settings_general_en: [".vl-settings-panel", ".vl-settings-active-title"],
  settings_data: [".vl-settings-panel", ".vl-settings-active-title"],
  settings_data_en: [".vl-settings-panel", ".vl-settings-active-title"],
  settings_backup: [
    ".vl-settings-panel",
    ".vl-settings-active-title",
    '[data-testid="settings-backup-actions"]',
  ],
  settings_backup_en: [
    ".vl-settings-panel",
    ".vl-settings-active-title",
    '[data-testid="settings-backup-actions"]',
  ],
  settings_security_en: [".vl-settings-panel", ".vl-settings-active-title"],
  settings_chat_en: [".vl-settings-panel", ".vl-settings-active-title"],
  settings_loomi_en: [".vl-settings-panel", ".vl-settings-active-title"],
  settings_usage: [".vl-settings-panel"],
  settings_usage_en: [".vl-settings-panel"],
  detached_workbench: ['[data-testid="detached-workbench-window"]'],
  detached_workbench_en: ['[data-testid="detached-workbench-window"]'],
  loom_plugins: [".lc-proposal", ".cmdk-dialog"],
  loom_plugins_en: [".lc-proposal", ".cmdk-dialog"],
  primitives_showcase: ['[data-testid="primitives-showcase"]'],
  onboarding_step1: [".vl-onboarding-modal"],
  onboarding_step1_en: [".vl-onboarding-modal"],
  onboarding_step2: [".vl-onboarding-modal"],
  onboarding_step2_en: [".vl-onboarding-modal"],
  onboarding_step3: [".vl-onboarding-modal"],
  onboarding_step3_en: [".vl-onboarding-modal"],
};

const rootEl = document.getElementById("app")!;
const root = createRoot(rootEl);

declare global {
  interface Window {
    renderVisualScene: (
      scene: SceneId,
      theme: "light" | "dark",
      fontScale?: number
    ) => Promise<Record<string, unknown>>;
  }
}

window.renderVisualScene = async (scene, theme, fontScale = 1) => {
  const activeLocale = scene.endsWith("_en") ? "en-US" : "zh-CN";
  setActiveLocale(activeLocale);
  document.documentElement.lang = activeLocale;
  document.documentElement.setAttribute("data-theme", theme);
  document.documentElement.style.setProperty("--vl-font-scale", String(fontScale));
  const node =
    scene in replicationProbes ? (
      <SceneReplication key={scene + theme} scene={scene as keyof typeof replicationProbes} theme={theme} />
    ) : scene === "shell_chat" || scene === "shell_chat_en" ? (
      <SceneShellAndChat key={scene} />
    ) : scene === "surface" ? (
      <SurfaceScene />
    ) : scene === "timeline_right" ? (
      <SceneTimelineAndRightPane />
    ) : scene === "settings_general" || scene === "settings_general_en" ? (
      <SceneSettingsModal key={scene} section="general" locale={activeLocale} />
    ) : scene === "settings_data" ||
      scene === "settings_data_en" ||
      scene === "settings_backup" ||
      scene === "settings_backup_en" ? (
      <SceneSettingsModal key={scene} section="data" locale={activeLocale} />
    ) : scene === "detached_workbench" || scene === "detached_workbench_en" ? (
      <SceneDetachedWorkbench key={scene} />
    ) : scene === "settings_security_en" ? (
      <SceneSettingsModal key={scene} section="security" locale={activeLocale} />
    ) : scene === "settings_chat_en" ? (
      <SceneSettingsModal key={scene} section="chat" locale={activeLocale} />
    ) : scene === "settings_loomi_en" ? (
      <SceneSettingsModal key={scene} section="loomi" locale={activeLocale} />
    ) : scene === "settings_usage" || scene === "settings_usage_en" ? (
      <SceneSettingsModal key={scene} section="usage" locale={activeLocale} />
    ) : scene === "loom_plugins" || scene === "loom_plugins_en" ? (
      <SceneLoomPluginsSchedules key={scene} />
    ) : scene.startsWith("onboarding_") ? (
      <SceneOnboarding key={scene} locale={activeLocale} />
    ) : (
      <ScenePrimitivesShowcase />
    );

  root.render(
    <StrictMode>
      <VeloomClientProvider client={showcaseClient}>{node}</VeloomClientProvider>
    </StrictMode>
  );
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  await new Promise((r) => setTimeout(r, 150));
  if (scene in replicationProbes) await enterVisualCommand(scene);
  if (scene.startsWith("onboarding_")) {
    const match = /onboarding_step(\d)/.exec(scene);
    const index = match ? Number(match[1]) - 1 : 0;
    document.querySelectorAll<HTMLButtonElement>(".vl-onboarding-step-pill")[index]?.click();
    await new Promise((r) => setTimeout(r, 120));
  } else if (scene === "settings_backup" || scene === "settings_backup_en") {
    const scrollEl = document.querySelector<HTMLElement>(".vl-settings-options");
    const target = document.querySelector<HTMLElement>('[data-testid="settings-backup-actions"]');
    if (scrollEl && target) {
      scrollEl.scrollTop = Math.max(0, target.offsetTop - 240);
    } else if (scrollEl) {
      scrollEl.scrollTop = Math.round(scrollEl.scrollHeight * 0.45);
    }
    await new Promise((r) => setTimeout(r, 80));
  }

  return auditRenderedScene({
    requiredProbes: SCENE_REQUIRED_PROBES[scene],
    checkResidualCjk: activeLocale === "en-US",
  }) as unknown as Record<string, unknown>;
};
