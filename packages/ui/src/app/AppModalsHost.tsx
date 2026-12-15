import { useEffect, useLayoutEffect, useMemo, useState } from "react";
import { AttachmentImageLightbox } from "../components/ChatAttachments.js";
import { CommandPalette, type PaletteAction } from "../components/CommandPalette.js";
import { ConfirmDialogHost } from "../components/ConfirmDialog.js";
import { pushFloatingToast } from "../components/FloatingToast.js";
import { OnboardingWizard, SettingsModal } from "./LazyAppViews.js";
import { buildCommandPaletteActions } from "./AppTypes.js";
import type { AppState } from "./UseAppState.js";
import {
  loadRecentPaletteItems,
  recordRecentPaletteItem,
  type RecentPaletteRecord,
} from "./WorkspaceSessionStorage.js";

export function AppModalsHost({ app }: { app: AppState }) {
  const {
    paletteOpen,
    setPaletteOpen,
    onboardingOpen,
    setOnboardingOpen,
    onboardingInitialStep,
    setOnboardingInitialStep,
    resumeOnboardingAfterSettings,
    setResumeOnboardingAfterSettings,
    projects,
    activeProjectId,
    setActiveProjectId,
    activeProject,
    activeSession,
    activeSessionId,
    setActiveSessionId,
    setSearchQuery,
    isStreaming,
    pendingJumpSessionIdRef,
    draftLoomRef,
    currentProviderId,
    loom,
    prefs,
    actions,
    nav,
    settingsOpen,
    setSettingsOpen,
    settingsSection,
    setSettingsSection,
    settingsProvidersTab,
    settingsLoomTab,
    settingsLoomDate,
    setSettingsLoomDate,
    navigateSettings,
    openSettings,
    providers,
    previewMessageImage,
    setPreviewMessageImage,
  } = app;

  const [recentItems, setRecentItems] = useState<RecentPaletteRecord[]>([]);

  // Record recently opened session automatically for Cmd+K Recent Visits
  useEffect(() => {
    if (!activeSessionId || !activeSession) return;
    recordRecentPaletteItem({
      id: `session:${activeSessionId}`,
      kind: "session",
      title: activeSession.title || "未命名对话",
      subtitle: activeProject?.name ? `对话 · ${activeProject.name}` : "历史对话",
      projectId: activeSession.projectId,
      targetId: activeSessionId,
    });
  }, [activeProject?.name, activeSession, activeSessionId]);

  useLayoutEffect(() => {
    if (paletteOpen) setRecentItems(loadRecentPaletteItems(loom.loom2Snapshot));
  }, [paletteOpen, loom.loom2Snapshot]);

  const loomRefOn = activeSession ? Boolean(activeSession.loomReferenceEnabled) : draftLoomRef;

  const paletteActions = useMemo<PaletteAction[]>(() => {
    const base = buildCommandPaletteActions({
      theme: prefs.theme,
      onNewSession: () => void actions.handleNewSession(),
      onSelectTab: nav.setNavTab,
      onOpenPluginHome: nav.openPluginHome,
      onOpenUsage: () => {
        setSettingsSection("usage");
        setSettingsOpen(true);
      },
      onOpenSettings: () => setSettingsOpen(true),
      onToggleTheme: () => prefs.handleChangeThemePreference(prefs.theme === "light" ? "dark" : "light"),
    });

    const quickUtilityActions: PaletteAction[] = [
      {
        id: "open-quick-inbox",
        label: "打开快速收集箱",
        subtitle: "保存到本机收集箱。手动更新脉络时只读取已授权的速记文字",
        keywords: "inbox quick note capture 速记 快速收集 收集箱",
        icon: "inbox",
        group: "快捷动作",
        badge: "⌘⇧L",
        onRun: () => void window.veloom.quickInbox?.openWindow(activeProjectId),
      },
      {
        id: "toggle-loom-ref",
        label: loomRefOn ? "关闭当前会话的脉络引用" : "开启当前会话的脉络引用",
        subtitle: loomRefOn ? "隐藏 @ 中的脉络资料和相关段落提示" : "用 @ 选择资料，或采纳本地匹配的相关段落",
        keywords: "loom reference memory context toggle 脉络 引用 开关 记忆",
        icon: "loom-toggle",
        group: "快捷动作",
        badge: loomRefOn ? "已开启" : "已关闭",
        onRun: () => {
          if (isStreaming) {
            pushFloatingToast("当前对话正在运行中，请等待回复完成后再切换脉络引用");
            return;
          }
          void actions.handleToggleLoomReference().then((ok) => {
            if (ok && !activeSessionId) {
              pushFloatingToast(loomRefOn ? "已关闭当前会话脉络引用" : "已开启当前会话脉络引用");
            }
          });
        },
      },
      {
        id: "refresh-loom-cycle",
        label: "检查更新脉络与待办",
        subtitle: "仅整理已允许读取的材料，核对需要本人处理的事项",
        keywords: "loom refresh sync distill update 脉络 检查 更新 整理 同步",
        icon: "loom-refresh",
        group: "快捷动作",
        onRun: () => {
          if (loom.loom2RunningCycle) {
            pushFloatingToast("脉络与待办更新已在后台运行中…");
            return;
          }
          void loom.handleRunLoom2FastCycle();
          pushFloatingToast("正在检查更新脉络与待办…");
        },
      },
      {
        id: "open-settings-security",
        label: "打开设置：权限与安全",
        subtitle: "管理 Shell 黑白名单、敏感文件保护、外部 MCP 与信任目录",
        keywords: "security permission shell allow deny env mcp 权限 安全 黑名单 白名单",
        icon: "settings",
        group: "快捷动作",
        onRun: () => {
          setSettingsSection("security");
          setSettingsOpen(true);
        },
      },
      {
        id: "open-settings-providers",
        label: "打开设置：模型服务（ACP / API）",
        subtitle: "管理本机 CLI 引擎授权与直连大模型 API 通道",
        keywords: "provider engine model cli acp api key 模型 服务 引擎 接口",
        icon: "settings",
        group: "快捷动作",
        onRun: () => openSettings("providers"),
      },
      {
        id: "open-settings-agent",
        label: "打开设置：对话与 Agent",
        subtitle: "配置默认对话模型、全局指令、自动上下文压缩与工具步数上限",
        keywords: "agent chat instructions compact rounds 对话 指令 压缩 步数",
        icon: "settings",
        group: "快捷动作",
        onRun: () => openSettings("chat"),
      },
      {
        id: "open-settings-loom",
        label: "打开设置：脉络",
        subtitle: "配置脉络整理模型、身份规则、授权读取范围、更新与提醒",
        keywords: "loom sources scope automation reminder 脉络 来源 范围 提醒",
        icon: "settings",
        group: "快捷动作",
        onRun: () => openSettings("loom"),
      },
    ];

    const projectSwitchActions: PaletteAction[] = projects
      .filter((p) => p.id !== activeProjectId)
      .slice(0, 8)
      .map((p) => ({
        id: `switch-project:${p.id}`,
        label: `切换到空间：${p.name}`,
        subtitle: p.path,
        keywords: `project workspace space switch 切换 空间 项目 ${p.name}`,
        icon: "project",
        group: "切换空间",
        onRun: async () => {
          if (!(await nav.selectProject(p.id))) return;
          pushFloatingToast(`已切换到空间「${p.name}」`);
        },
      }));

    const engineSwitchActions: PaletteAction[] = providers
      .filter((p) => !p.hidden && p.ready && p.id !== currentProviderId)
      .slice(0, 8)
      .map((p) => ({
        id: `switch-engine:${p.id}`,
        label: `切换 AI 引擎：${p.label}`,
        subtitle: `将当前会话引擎切换为 ${p.label}`,
        keywords: `engine provider model cli switch 切换 引擎 模型 ${p.label} ${p.id}`,
        icon: "engine",
        group: "切换引擎",
        onRun: () => {
          if (isStreaming) {
            pushFloatingToast("当前对话正在运行中，请等待回复完成后再切换 AI 引擎");
            return;
          }
          void actions.handleSelectProvider(p.id).then((ok) => {
            if (ok) pushFloatingToast(`已切换 AI 引擎为 ${p.label}`);
          });
        },
      }));

    return [
      ...base.slice(0, 2),
      ...quickUtilityActions,
      ...base.slice(2),
      ...projectSwitchActions,
      ...engineSwitchActions,
    ];
  }, [
    actions,
    activeProjectId,
    activeSessionId,
    currentProviderId,
    isStreaming,
    loom,
    loomRefOn,
    nav.openPluginHome,
    nav.selectProject,
    nav.setNavTab,
    openSettings,
    prefs,
    projects,
    providers,
    setSettingsOpen,
    setSettingsSection,
  ]);

  async function handleQuickCreateTodo(title: string) {
    const clean = title.trim();
    if (!clean) return;
    try {
      const created = await window.veloom.loom2.createManualTodo({
        title: clean.slice(0, 80),
        domainScope: prefs.preferences.agent?.defaultTodoDomain ?? "work",
      });
      await loom.refreshLoom2State(activeProjectId);
      pushFloatingToast(`已新建待办：${created.title}`, {
        tone: "success",
        action: {
          label: "查看",
          onClick: async () => {
            if (!(await nav.setNavTab("todo"))) return;
            loom.focusTodoAction(created.actionId);
          },
        },
      });
    } catch (err) {
      pushFloatingToast(err instanceof Error ? err.message : "新建待办失败", { tone: "error" });
    }
  }

  async function handleQuickInboxNote(text: string) {
    const clean = text.trim();
    if (!clean) return;
    try {
      const res = await window.veloom.quickInbox.submit({
        projectId: activeProjectId ?? undefined,
        domainScope: "work",
        text: clean,
      });
      if (!res.ok) throw new Error(res.error || "速记写入失败");
      pushFloatingToast("已存入快速收集箱，授权后可手动更新脉络", { tone: "success" });
    } catch (err) {
      pushFloatingToast(err instanceof Error ? err.message : "速记写入失败", { tone: "error" });
    }
  }

  async function handleOpenRecentItem(rec: RecentPaletteRecord) {
    if (rec.kind === "session") {
      if (!(await nav.setNavTab("chat", rec.projectId))) return;
      setSearchQuery("");
      if (rec.projectId && rec.projectId !== activeProjectId) {
        pendingJumpSessionIdRef.current = rec.targetId;
        setActiveProjectId(rec.projectId);
      } else {
        setActiveSessionId(rec.targetId);
      }
      return;
    }
    if (rec.kind === "file") {
      nav.openSpaceFileInProject(rec.targetId, rec.projectId);
      return;
    }
    if (rec.kind === "todo") {
      if (!(await nav.setNavTab("todo"))) return;
      loom.focusTodoAction(rec.targetId);
      return;
    }
    if (rec.kind === "loom") {
      await actions.handleOpenSearchItem(
        {
          id: "loom2:" + rec.targetId,
          kind: "loom_note",
          targetId: rec.targetId,
          title: rec.title,
          subtitle: rec.subtitle ?? "",
        },
        ""
      );
    }
  }

  return (
    <>
      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        projectId={activeProjectId}
        projectRoot={activeProject?.path ?? null}
        projectName={activeProject?.name}
        loomName={loom.loomEnabled ? loom.activeLoomProfile?.name : undefined}
        initialMode={app.paletteInitialMode}
        initialQuery={app.paletteInitialQuery}
        theme={prefs.theme}
        actions={paletteActions}
        recentItems={recentItems}
        loomRefreshSignal={loom.loom2RefreshSignal}
        onOpenRecentItem={handleOpenRecentItem}
        onQuickCreateTodo={(title) => void handleQuickCreateTodo(title)}
        onQuickInboxNote={(text) => void handleQuickInboxNote(text)}
        onOpenSearchItem={(item, query) => {
          if (item.kind === "session" || item.kind === "message") {
            recordRecentPaletteItem({
              id: `session:${item.targetId}`,
              kind: "session",
              title: item.title,
              subtitle: item.subtitle,
              projectId: item.projectId ?? activeProjectId,
              targetId: item.targetId,
            });
          } else if (item.kind === "file" && item.path) {
            recordRecentPaletteItem({
              id: `file:${item.path}`,
              kind: "file",
              title: item.title,
              subtitle: item.subtitle,
              projectId: item.projectId ?? activeProjectId,
              targetId: item.path,
            });
          } else if (item.kind === "todo") {
            recordRecentPaletteItem({
              id: `todo:${item.targetId}`,
              kind: "todo",
              title: item.title,
              subtitle: item.subtitle,
              targetId: item.targetId,
            });
          } else if (item.kind === "loom_note" && item.id.startsWith("loom2:")) {
            recordRecentPaletteItem({
              id: `loom:${item.targetId}`,
              kind: "loom",
              title: item.title,
              subtitle: item.subtitle,
              targetId: item.targetId,
            });
          }
          void actions.handleOpenSearchItem(item, query);
        }}
      />

      <OnboardingWizard
        open={onboardingOpen}
        initialStep={onboardingInitialStep}
        providers={providers}
        activeProject={activeProject}
        onOpenSettingsProviders={() => {
          setResumeOnboardingAfterSettings(true);
          openSettings("providers");
        }}
        onPickProject={actions.handlePickProject}
        onComplete={async () => {
          setResumeOnboardingAfterSettings(false);
          setOnboardingInitialStep(1);
          await prefs.handleUpdatePreferences({ onboardingCompleted: true });
          setOnboardingOpen(false);
        }}
        onClose={() => {
          setOnboardingInitialStep(1);
          setOnboardingOpen(false);
        }}
      />

      <SettingsModal
        open={settingsOpen}
        onOpenChange={(open) => {
          setSettingsOpen(open);
          if (!open) {
            setSettingsLoomDate(undefined);
            if (resumeOnboardingAfterSettings) {
              setResumeOnboardingAfterSettings(false);
              if (!prefs.preferences.onboardingCompleted) {
                setOnboardingInitialStep(providers.some((p) => p.ready) ? 2 : 1);
                setOnboardingOpen(true);
              }
            }
          }
        }}
        section={settingsSection}
        onChangeSection={setSettingsSection}
        providersTab={settingsProvidersTab}
        loomTab={settingsLoomTab}
        loomRequestedDate={settingsLoomDate}
        loomState={loom.loom2Snapshot}
        loomRefreshSignal={loom.loom2RefreshSignal}
        loomRunningCycle={loom.loom2RunningCycle}
        onRefreshLoom={async () => {
          await loom.refreshLoom2State(activeProjectId);
          loom.setLoom2RefreshSignal((n) => n + 1);
        }}
        onNavigateSection={navigateSettings}
        themePreference={prefs.themePreference}
        onChangeThemePreference={prefs.handleChangeThemePreference}
        preferences={prefs.preferences}
        onUpdatePreferences={prefs.handleUpdatePreferences}
        project={activeProject}
        providers={providers}
        onRefreshProviders={actions.refreshProviders}
        onPickProject={actions.handlePickProject}
        onOpenPlugins={nav.openPluginHome}
        onReopenOnboarding={() => {
          setResumeOnboardingAfterSettings(false);
          setOnboardingInitialStep(1);
          setOnboardingOpen(true);
        }}
      />

      <ConfirmDialogHost />

      {previewMessageImage && (
        <AttachmentImageLightbox
          src={previewMessageImage.src}
          alt={previewMessageImage.alt}
          onClose={() => setPreviewMessageImage(null)}
        />
      )}
    </>
  );
}
