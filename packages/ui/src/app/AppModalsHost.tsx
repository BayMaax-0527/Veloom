import { getLoomiDisplayName } from "@veloom/shared";
import { formatSessionTitle } from "@veloom/shared/I18n.js";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { PaletteAction } from "../components/CommandPalette.js";
import { ConfirmDialogHost } from "../components/ConfirmDialog.js";
import { pushFloatingToast } from "../components/FloatingToast.js";
import { ImageAnnotateLightbox } from "../components/ImageAnnotateLightbox.js";
import { buildAnnotatedFollowUpAttachment } from "../components/ImageAnnotateTypes.js";
import type { PersonalSkillDraftPreview } from "../components/PersonalSkillEditorModal.js";
import { getVeloomClient, tryGetVeloomClient } from "../services/VeloomClient.js";
import { buildCommandPaletteActions } from "./AppTypes.js";
import { CommandPalette, OnboardingWizard, PersonalSkillEditorModal, SettingsModal } from "./LazyAppViews.js";
import type { AppState } from "./UseAppState.js";
import { useT } from "./UseLocale.js";
import {
  loadRecentPaletteItems,
  type RecentPaletteRecord,
  recordRecentPaletteItem,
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
  const [pendingSkillReview, setPendingSkillReview] = useState<{
    requestId: string;
    draft: PersonalSkillDraftPreview;
  } | null>(null);
  const submittedSkillReviewRef = useRef<string | null>(null);

  useEffect(() => {
    const onEvent = tryGetVeloomClient()?.chat?.onEvent;
    if (!onEvent) return;
    return onEvent((ev) => {
      if (ev.type === "personal_skill_review_request") {
        setPendingSkillReview({ requestId: ev.requestId, draft: ev.draft });
      } else if (ev.type === "personal_skill_review_resolved") {
        setPendingSkillReview((cur) => (cur?.requestId === ev.requestId ? null : cur));
      }
    });
  }, []);

  // Record recently opened session automatically for Cmd+K Recent Visits
  useEffect(() => {
    if (!activeSessionId || !activeSession) return;
    recordRecentPaletteItem({
      id: `session:${activeSessionId}`,
      kind: "session",
      title: activeSession.title
        ? formatSessionTitle(activeSession.title, locale)
        : t("ah.modals.unnamedChat"),
      subtitle: activeProject?.name
        ? t("ah.modals.recentChatSubtitle", { project: activeProject.name })
        : t("ah.modals.recentChatFallback"),
      projectId: activeSession.projectId,
      targetId: activeSessionId,
    });
  }, [activeProject?.name, activeSession, activeSessionId, locale, t]);

  useLayoutEffect(() => {
    if (paletteOpen) setRecentItems(loadRecentPaletteItems(loom.loom2Snapshot));
  }, [paletteOpen, loom.loom2Snapshot]);

  const loomRefOn = activeSession ? Boolean(activeSession.loomReferenceEnabled) : draftLoomRef;
  const loomiAppearance = prefs.preferences.loomiAppearance;
  const loomiName = getLoomiDisplayName(loomiAppearance);
  const activeEngineCommands = useMemo(() => {
    if (activeSessionId && app.stream.commandsBySession[activeSessionId]?.providerId === currentProviderId) {
      return app.stream.commandsBySession[activeSessionId]!.commands;
    }
    return app.currentProviderConfig?.commands ?? [];
  }, [activeSessionId, app.stream.commandsBySession, currentProviderId, app.currentProviderConfig?.commands]);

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
        keywords: t("ah.palette.kw.quickTodo", { loomiName }),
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
        keywords: t("ah.palette.kw.toggleLoomRef", { loomiName }),
        icon: "loom-toggle",
        group: quickGroup,
        badge: loomRefOn ? t("common.enabled") : t("common.disabled"),
        onRun: () => {
          if (isStreaming) {
            pushFloatingToast(t("ah.modals.streamingToggleLoomRef", { loomiName }));
            return;
          }
          void actions.handleToggleLoomReference().then((ok) => {
            if (ok && !activeSessionId) {
              pushFloatingToast(
                loomRefOn
                  ? t("ah.modals.loomRefDisabled", { loomiName })
                  : t("ah.modals.loomRefEnabled", { loomiName })
              );
            }
          });
        },
      },
      {
        id: "refresh-loom-cycle",
        label: t("palette.act.refreshLoom", { loomiName }),
        subtitle: t("palette.act.refreshLoomSub"),
        keywords: t("ah.palette.kw.refreshLoom", { loomiName }),
        icon: "loom-refresh",
        group: quickGroup,
        onRun: () => {
          if (loom.loom2RunningCycle) {
            pushFloatingToast(t("ah.modals.loomAlreadyChecking", { loomiName }));
            return;
          }
          void loom.handleRunLoom2FastCycle();
          pushFloatingToast(t("ah.modals.loomChecking", { loomiName }));
        },
      },
      {
        id: "open-settings-security",
        label: t("palette.act.settingsSecurity"),
        subtitle: t("palette.act.settingsSecuritySub"),
        keywords: t("ah.palette.kw.settingsSecurity"),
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
        keywords: t("ah.palette.kw.settingsLoomi", { loomiName }),
        icon: "settings",
        group: quickGroup,
        onRun: () => openSettings("loomi"),
      },
      {
        id: "open-settings-providers",
        label: t("palette.act.settingsProviders"),
        subtitle: t("palette.act.settingsProvidersSub"),
        keywords: t("ah.palette.kw.settingsProviders"),
        icon: "settings",
        group: quickGroup,
        onRun: () => openSettings("providers", { providersTab: "acp" }),
      },
      {
        id: "open-settings-agent",
        label: t("palette.act.settingsChat"),
        subtitle: t("palette.act.settingsChatSub"),
        keywords: t("ah.palette.kw.settingsAgent"),
        icon: "settings",
        group: quickGroup,
        onRun: () => openSettings("chat"),
      },
      {
        id: "open-settings-loom",
        label: t("palette.act.openScope", { loomiName }),
        subtitle: t("palette.act.openScopeSub"),
        keywords: t("ah.palette.kw.settingsLoomScope", { loomiName }),
        icon: "loom",
        group: quickGroup,
        onRun: async () => {
          if (await nav.setNavTab("loom")) requestScope((value) => value + 1);
        },
      },
      {
        id: "open-loomi-memory-drawer",
        label: t("lt.mem.drawerBtn"),
        subtitle: t("lt.mem.drawerSubtitle"),
        keywords: t("lt.palette.memoryKw", { loomiName }),
        icon: "loom",
        group: quickGroup,
        onRun: async () => {
          if (await nav.setNavTab("loom")) {
            window.setTimeout(() => window.dispatchEvent(new Event("veloom:open-loomi-memory")), 40);
          }
        },
      },
      {
        id: "open-loomi-premeeting-brief",
        label: t("lt.brief.btn"),
        subtitle: t("lt.brief.subtitle"),
        keywords: t("lt.palette.briefKw"),
        icon: "loom",
        group: quickGroup,
        onRun: async () => {
          if (await nav.setNavTab("loom")) {
            window.setTimeout(() => window.dispatchEvent(new Event("veloom:open-loomi-brief")), 40);
          }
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
        keywords: t("ah.palette.kw.switchProject", { name: p.name }),
        icon: "project",
        group: t("palette.group.switchSpace"),
        onRun: async () => {
          if (!(await nav.selectProject(p.id))) return;
          pushFloatingToast(t("ah.modals.switchedSpace", { name: p.name }));
        },
      }));

    const engineSwitchActions: PaletteAction[] = providers
      .filter((p) => !p.hidden && p.ready && p.id !== currentProviderId)
      .slice(0, 8)
      .map((p) => ({
        id: `switch-engine:${p.id}`,
        label: t("palette.act.switchEngine", { label: p.label }),
        subtitle: t("palette.act.switchEngineSub", { label: p.label }),
        keywords: t("ah.palette.kw.switchEngine", { label: p.label, id: p.id }),
        icon: "engine",
        group: t("palette.group.switchEngine"),
        onRun: () => {
          if (isStreaming) {
            pushFloatingToast(t("ah.modals.streamingSwitchEngine"));
            return;
          }
          void actions.handleSelectProvider(p.id).then((ok) => {
            if (ok) pushFloatingToast(t("ah.modals.switchedEngine", { label: p.label }));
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
      app.setRightPaneOpenForScope("loomi", true);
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
        onCreateShowcase={actions.handleCreateShowcase}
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
        engineCommands={activeEngineCommands}
        onRefreshProviders={actions.refreshProviders}
        onPickProject={actions.handlePickProject}
        onRebindProject={actions.handleRebindProject}
        onOpenPlugins={nav.openPluginHome}
        onReopenOnboarding={() => {
          setResumeOnboardingAfterSettings(false);
          setOnboardingInitialStep(1);
          setOnboardingOpen(true);
        }}
      />

      <ConfirmDialogHost />

      <PersonalSkillEditorModal
        open={Boolean(pendingSkillReview)}
        initialDraft={pendingSkillReview?.draft}
        onClose={() => {
          const req = pendingSkillReview;
          setPendingSkillReview(null);
          if (req && submittedSkillReviewRef.current !== req.requestId) {
            void getVeloomClient().extensions.resolvePersonalSkillReview?.(req.requestId, {
              approved: false,
            });
          }
          if (req && submittedSkillReviewRef.current === req.requestId) {
            submittedSkillReviewRef.current = null;
          }
        }}
        onSubmit={async (input) => {
          if (!pendingSkillReview) return null;
          const reqId = pendingSkillReview.requestId;
          const res = await getVeloomClient().extensions.resolvePersonalSkillReview?.(reqId, {
            approved: true,
            name: input.name,
            description: input.description,
            body: input.body,
          });
          if (res?.ok) {
            void app.ext.reloadExtensions().catch(() => {});
            submittedSkillReviewRef.current = reqId;
            setPendingSkillReview(null);
            return null;
          }
          return res?.error ?? t("pc.skills.saveFailed");
        }}
      />

      {previewMessageImage && (
        <ImageAnnotateLightbox
          mode="inspect"
          src={previewMessageImage.src}
          alt={previewMessageImage.alt}
          onClose={() => setPreviewMessageImage(null)}
          onAskWithAnnotations={(result) => {
            const followUp = buildAnnotatedFollowUpAttachment(result, previewMessageImage.alt);
            if (app.navTab === "loom") {
              app.agent.setMode("chat");
              app.agent.edit(app.agent.chatKey, (prev) => ({
                attachments: [
                  ...prev.attachments,
                  {
                    id: followUp.id,
                    kind: "image",
                    name: followUp.name,
                    mimeType: followUp.mimeType || "image/png",
                    dataBase64: followUp.dataBase64 || "",
                    size: followUp.size ?? result.size,
                  },
                ],
              }));
              requestAnimationFrame(() => document.getElementById("agent-input")?.focus());
              return;
            }
            if (app.nav.quickVisible) {
              app.setQuickAttachments((prev) => [...prev, followUp]);
              requestAnimationFrame(() =>
                document
                  .querySelector<HTMLTextAreaElement>("#vl-quick-conversation .composer-textarea")
                  ?.focus()
              );
              return;
            }
            app.setAttachments((prev) => [...prev, followUp]);
            requestAnimationFrame(() =>
              document.querySelector<HTMLTextAreaElement>(".vl-main .composer-textarea")?.focus()
            );
          }}
        />
      )}
    </>
  );
}
