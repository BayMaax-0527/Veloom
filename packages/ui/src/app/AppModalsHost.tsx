import { getLoomiDisplayName } from "@veloom/shared";
import { useEffect, useLayoutEffect, useMemo, useState } from "react";
import { AttachmentImageLightbox } from "../components/ChatAttachments.js";
import { CommandPalette, type PaletteAction } from "../components/CommandPalette.js";
import { ConfirmDialogHost } from "../components/ConfirmDialog.js";
import { pushFloatingToast } from "../components/FloatingToast.js";
import { OnboardingWizard, SettingsModal } from "./LazyAppViews.js";
import { buildCommandPaletteActions } from "./AppTypes.js";
import { useT } from "./UseLocale.js";
import type { AppState } from "./UseAppState.js";
import {
  loadRecentPaletteItems,
  recordRecentPaletteItem,
  type RecentPaletteRecord,
} from "./WorkspaceSessionStorage.js";

export function AppModalsHost({ app }: { app: AppState }) {
  const { locale, t } = useT();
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
    settingsDataTab,
    requestScope,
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
  const loomiAppearance = prefs.preferences.loomiAppearance;
  const loomiName = getLoomiDisplayName(loomiAppearance);

  const defaultTodoDomain = prefs.preferences.agent?.defaultTodoDomain ?? "work";

  const paletteActions = useMemo<PaletteAction[]>(() => {
    if (!paletteOpen) return [];
    const base = buildCommandPaletteActions({
      theme: prefs.theme,
      loomiName,
      locale,
      onNewSession: () => void actions.handleNewSession(),
      onSelectTab: nav.setNavTab,
      onOpenPluginHome: nav.openPluginHome,
      onOpenUsage: () => openSettings("providers", { providersTab: "usage" }),
      onOpenSettings: () => setSettingsOpen(true),
      onToggleTheme: () => prefs.handleChangeThemePreference(prefs.theme === "light" ? "dark" : "light"),
    });

    const quickGroup = t("palette.group.actions");
    const domainLabel = defaultTodoDomain === "personal" ? t("common.personal") : t("common.work");
    const quickUtilityActions: PaletteAction[] = [
      {
        id: "quick-create-todo",
        label: t("palette.act.quickTodo", { domain: domainLabel, loomiName }),
        subtitle: t("palette.act.quickTodoSub", { loomiName }),
        keywords: `${loomiName} loomi todo task create new 新建 待办 事项 任务`,
        icon: "todo",
        group: quickGroup,
        onRun: () => {
          void nav.setNavTab("loom").then((ok) => {
            if (!ok) return;
            app.agent.setFilter("owner_todo");
            app.agent.focus(undefined);
          });
        },
      },
      {
        id: "toggle-loom-ref",
        label: loomRefOn
          ? t("palette.act.loomRefOff", { loomiName })
          : t("palette.act.loomRefOn", { loomiName }),
        subtitle: loomRefOn
          ? t("palette.act.loomRefOffSub", { loomiName })
          : t("palette.act.loomRefOnSub", { loomiName }),
        keywords: `${loomiName} loomi loom reference memory context toggle 脉络 引用 开关 记忆`,
        icon: "loom-toggle",
        group: quickGroup,
        badge: loomRefOn ? t("common.enabled") : t("common.disabled"),
        onRun: () => {
          if (isStreaming) {
            pushFloatingToast(`当前对话正在运行中，请等待回复完成后再切换 ${loomiName} 引用`);
            return;
          }
          void actions.handleToggleLoomReference().then((ok) => {
            if (ok && !activeSessionId) {
              pushFloatingToast(
                loomRefOn ? `已关闭当前会话 ${loomiName} 引用` : `已开启当前会话 ${loomiName} 引用`
              );
            }
          });
        },
      },
      {
        id: "refresh-loom-cycle",
        label: t("palette.act.refreshLoom", { loomiName }),
        subtitle: t("palette.act.refreshLoomSub"),
        keywords: `${loomiName} loomi loom refresh sync distill update 脉络 检查 更新 整理 同步`,
        icon: "loom-refresh",
        group: quickGroup,
        onRun: () => {
          if (loom.loom2RunningCycle) {
            pushFloatingToast(`${loomiName} 已在后台检查更新…`);
            return;
          }
          void loom.handleRunLoom2FastCycle();
          pushFloatingToast(`${loomiName} 正在检查更新…`);
        },
      },
      {
        id: "open-settings-security",
        label: t("palette.act.settingsSecurity"),
        subtitle: t("palette.act.settingsSecuritySub"),
        keywords: "security permission shell allow deny env mcp 权限 安全 黑名单 白名单",
        icon: "settings",
        group: quickGroup,
        onRun: () => {
          setSettingsSection("security");
          setSettingsOpen(true);
        },
      },
      {
        id: "open-settings-loomi",
        label: t("palette.act.settingsLoomi", { loomiName }),
        subtitle: t("palette.act.settingsLoomiSub", { loomiName }),
        keywords: `${loomiName} loomi loom avatar model shortcut reminder digest 脉络 形象 模型 快捷键 提醒`,
        icon: "settings",
        group: quickGroup,
        onRun: () => openSettings("loomi"),
      },
      {
        id: "open-settings-providers",
        label: t("palette.act.settingsProviders"),
        subtitle: t("palette.act.settingsProvidersSub"),
        keywords: "provider engine model cli acp api key usage budget 模型 服务 引擎 接口 用量 预算",
        icon: "settings",
        group: quickGroup,
        onRun: () => openSettings("providers", { providersTab: "acp" }),
      },
      {
        id: "open-settings-agent",
        label: t("palette.act.settingsChat"),
        subtitle: t("palette.act.settingsChatSub"),
        keywords: "agent chat instructions speech compact rounds 对话 指令 语音 压缩 步数",
        icon: "settings",
        group: quickGroup,
        onRun: () => openSettings("chat"),
      },
      {
        id: "open-settings-loom",
        label: t("palette.act.openScope", { loomiName }),
        subtitle: t("palette.act.openScopeSub"),
        keywords: `${loomiName} loomi loom sources scope automation 脉络 设置 来源 范围 视野`,
        icon: "loom",
        group: quickGroup,
        onRun: async () => {
          if (await nav.setNavTab("loom")) requestScope((value) => value + 1);
        },
      },
    ];

    const projectSwitchActions: PaletteAction[] = projects
      .filter((p) => p.id !== activeProjectId)
      .slice(0, 8)
      .map((p) => ({
        id: `switch-project:${p.id}`,
        label: t("palette.act.switchSpace", { name: p.name }),
        subtitle: p.path,
        keywords: `project workspace space switch 切换 空间 项目 ${p.name}`,
        icon: "project",
        group: t("palette.group.switchSpace"),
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
        label: t("palette.act.switchEngine", { label: p.label }),
        subtitle: t("palette.act.switchEngineSub", { label: p.label }),
        keywords: `engine provider model cli switch 切换 引擎 模型 ${p.label} ${p.id}`,
        icon: "engine",
        group: t("palette.group.switchEngine"),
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
    paletteOpen,
    locale,
    t,
    defaultTodoDomain,
    app.agent,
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
    requestScope,
    openSettings,
    prefs,
    projects,
    providers,
    setSettingsOpen,
    setSettingsSection,
    loomiName,
  ]);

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
      if (!(await nav.setNavTab("loom"))) return;
      app.agent.focusWork(rec.targetId);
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
        loomiAppearance={loomiAppearance}
        initialMode={app.paletteInitialMode}
        initialQuery={app.paletteInitialQuery}
        theme={prefs.theme}
        actions={paletteActions}
        recentItems={recentItems}
        loomRefreshSignal={loom.loom2RefreshSignal}
        onOpenRecentItem={handleOpenRecentItem}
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
        themePreference={prefs.themePreference}
        onChangeThemePreference={prefs.handleChangeThemePreference}
        preferences={prefs.preferences}
        onUpdatePreferences={prefs.handleUpdatePreferences}
        onRefreshProviders={actions.refreshProviders}
        onOpenSettingsProviders={() => {
          setResumeOnboardingAfterSettings(true);
          openSettings("providers", { providersTab: "api" });
        }}
        onPickProject={actions.handlePickProject}
        onComplete={async () => {
          setResumeOnboardingAfterSettings(false);
          setOnboardingInitialStep(1);
          await prefs.handleUpdatePreferences({ onboardingCompleted: true });
          setOnboardingOpen(false);
        }}
        onFirstEnableRun={() => void loom.handleRunLoom2FastCycle()}
        onOpenLoomi={() => void nav.setNavTab("loom")}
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
        repairProfileId={app.repairProfileId}
        dataTab={settingsDataTab}
        navSeq={app.settingsNavSeq}
        loomRequestedDate={settingsLoomDate}
        loomState={loom.loom2Snapshot}
        loomRefreshSignal={loom.loom2RefreshSignal}
        onRefreshLoom={async () => {
          await loom.refreshLoom2State(activeProjectId);
          loom.setLoom2RefreshSignal((n) => n + 1);
        }}
        onNavigateSection={navigateSettings}
        onOpenLoomiScope={() => {
          void nav.setNavTab("loom").then((ok) => {
            if (ok) requestScope((value) => value + 1);
          });
        }}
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
