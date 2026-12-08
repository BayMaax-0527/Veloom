import React, { useCallback } from "react";
import "./SettingsPanels.css";
import type {
  AppPreferences,
  AppPreferencesPatch,
  ProjectRecord,
  ProviderInfo,
  ThemePreference,
} from "../../../shared/src/Types.js";
import { useFloatingToast } from "./FloatingToast.js";
import { LightUsageSection } from "./LightUsageSection.js";
import { SettingsBackgroundSection } from "./SettingsBackgroundSection.js";
import { SettingsGeneralSection } from "./SettingsGeneralSection.js";
import { SettingsModelsSection } from "./SettingsModelsSection.js";

export type SettingsSection = "general" | "engines" | "background" | "usage";

interface Props {
  inModal?: boolean;
  section: SettingsSection;
  themePreference: ThemePreference;
  onChangeThemePreference: (theme: ThemePreference) => void;
  preferences: AppPreferences;
  onUpdatePreferences: (patch: AppPreferencesPatch) => Promise<AppPreferences | void>;
  project: ProjectRecord | null;
  providers: ProviderInfo[];
  onRefreshProviders: () => Promise<void>;
  onPickProject?: () => Promise<void>;
  onOpenUsage?: () => void;
  onReopenOnboarding?: () => void;
}

export function SettingsView({
  inModal = false,
  section,
  themePreference,
  onChangeThemePreference,
  preferences,
  onUpdatePreferences,
  project,
  providers,
  onRefreshProviders,
  onPickProject,
  onOpenUsage,
  onReopenOnboarding,
}: Props) {
  const toast = useFloatingToast();
  const handleNotice = useCallback(
    (msg: string | null) => {
      if (msg) toast.show(msg);
    },
    [toast]
  );

  return (
    <div className={inModal ? "vl-settings-page" : "ext-page"}>
      <div className={inModal ? "vl-settings-inner" : "ext-container"}>
        {section === "general" && (
          <SettingsGeneralSection
            themePreference={themePreference}
            onChangeThemePreference={onChangeThemePreference}
            preferences={preferences}
            onUpdatePreferences={onUpdatePreferences}
            project={project}
            onPickProject={onPickProject}
            onOpenUsage={onOpenUsage}
            onReopenOnboarding={onReopenOnboarding}
            onNotice={handleNotice}
          />
        )}

        {section === "engines" && (
          <SettingsModelsSection
            preferences={preferences}
            onUpdatePreferences={onUpdatePreferences}
            providers={providers}
            onRefreshProviders={onRefreshProviders}
            onNotice={handleNotice}
          />
        )}

        {section === "background" && (
          <SettingsBackgroundSection
            preferences={preferences}
            onUpdatePreferences={onUpdatePreferences}
            onNotice={handleNotice}
          />
        )}

        {section === "usage" && <LightUsageSection project={project} providers={providers} />}
      </div>
    </div>
  );
}
