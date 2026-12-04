import React from "react";
import { AttachmentImageLightbox } from "../components/ChatAttachments.js";
import { CommandPalette } from "../components/CommandPalette.js";
import { ConfirmDialogHost } from "../components/ConfirmDialog.js";
import { SettingsModal } from "../components/SettingsModal.js";
import { buildCommandPaletteActions } from "./AppTypes.js";
import type { AppState } from "./UseAppState.js";

export function AppModalsHost({ app }: { app: AppState }) {
  const {
    paletteOpen,
    setPaletteOpen,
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
