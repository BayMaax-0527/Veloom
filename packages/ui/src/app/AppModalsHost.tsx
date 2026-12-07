import React from "react";
import { AttachmentImageLightbox } from "../components/ChatAttachments.js";
import { CommandPalette } from "../components/CommandPalette.js";
import { ConfirmDialogHost } from "../components/ConfirmDialog.js";
import { OnboardingWizard } from "../components/OnboardingWizard.js";
import { QuickCaptureModal } from "../components/QuickCaptureModal.js";
import { SettingsModal } from "../components/SettingsModal.js";
import { buildCommandPaletteActions } from "./AppTypes.js";
import type { AppState } from "./UseAppState.js";

export function AppModalsHost({ app }: { app: AppState }) {
  const {
    paletteOpen,
    setPaletteOpen,
    quickCaptureOpen,
    setQuickCaptureOpen,
    onboardingOpen,
    setOnboardingOpen,
    activeProjectId,
    activeProject,
    loom,
    prefs,
    actions,
    nav,
    settingsOpen,
    setSettingsOpen,
    settingsSection,
    setSettingsSection,
    providers,
    previewMessageImage,
    setPreviewMessageImage,
    setInput,
    setAttachments,
  } = app;

  return (
    <>
      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        projectId={activeProjectId}
        projectName={activeProject?.name}
        loomName={loom.loomEnabled ? loom.activeLoomProfile?.name : undefined}
        theme={prefs.theme}
        actions={buildCommandPaletteActions({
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
        })}
        onOpenSearchItem={(item, query) => void actions.handleOpenSearchItem(item, query)}
      />

      <QuickCaptureModal
        open={quickCaptureOpen}
        project={activeProject}
        onClose={() => setQuickCaptureOpen(false)}
        onPickProject={() => void actions.handlePickProject()}
        onSavedToInbox={(relPath, triggerLoom) => {
          if (triggerLoom) {
            void loom.handleRunLoom2FastCycle();
          }
          if (activeProject) {
            nav.openSpaceFile(`${activeProject.path.replace(/\/$/, "")}/${relPath}`);
          }
        }}
        onSendToChat={(capturedText, attachment) => {
          if (attachment) setAttachments((prev) => [...prev, attachment]);
          setInput((prev) => [prev.trimEnd(), capturedText].filter(Boolean).join("\n\n"));
          nav.setNavTab("chat");
        }}
      />

      <OnboardingWizard
        open={onboardingOpen}
        providers={providers}
        activeProject={activeProject}
        onOpenSettingsProviders={() => {
          setSettingsSection("engines");
          setSettingsOpen(true);
        }}
        onPickProject={actions.handlePickProject}
        onComplete={async () => {
          await prefs.handleUpdatePreferences({ onboardingCompleted: true });
          setOnboardingOpen(false);
        }}
        onClose={() => setOnboardingOpen(false)}
      />

      <SettingsModal
        open={settingsOpen}
        onOpenChange={setSettingsOpen}
        section={settingsSection}
        onChangeSection={setSettingsSection}
        themePreference={prefs.themePreference}
        onChangeThemePreference={prefs.handleChangeThemePreference}
        preferences={prefs.preferences}
        onUpdatePreferences={prefs.handleUpdatePreferences}
        project={activeProject}
        providers={providers}
        onRefreshProviders={actions.refreshProviders}
        onPickProject={actions.handlePickProject}
        onOpenPlugins={nav.openPluginHome}
        onReopenOnboarding={() => setOnboardingOpen(true)}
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
