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
import { SettingsAgentSection } from "./SettingsAgentSection.js";
import { SettingsDataStorageSection } from "./SettingsDataStorageSection.js";
import { SettingsGeneralSection } from "./SettingsGeneralSection.js";
import { SettingsModelsSection } from "./SettingsModelsSection.js";
import { SettingsNetworkEnvSection } from "./SettingsNetworkEnvSection.js";
import { SettingsNotificationsSection } from "./SettingsNotificationsSection.js";
import { SettingsSecuritySection } from "./SettingsSecuritySection.js";
import { SettingsSpeechSection } from "./SettingsSpeechSection.js";

export type SettingsSection =
  | "general"
  | "engines"
  | "agent"
  | "speech"
  | "security"
  | "notifications"
  | "network"
  | "data"
  | "usage";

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

        {section === "agent" && (
          <SettingsAgentSection
            preferences={preferences}
            onUpdatePreferences={onUpdatePreferences}
            onNotice={handleNotice}
          />
        )}

        {section === "speech" && (
          <SettingsSpeechSection
            preferences={preferences}
            onUpdatePreferences={onUpdatePreferences}
            onNotice={handleNotice}
          />
        )}

        {section === "security" && <SettingsSecuritySection onNotice={handleNotice} />}

        {section === "notifications" && (
          <SettingsNotificationsSection
            preferences={preferences}
            onUpdatePreferences={onUpdatePreferences}
          />
        )}

        {section === "network" && (
          <SettingsNetworkEnvSection
            preferences={preferences}
            onUpdatePreferences={onUpdatePreferences}
            onNotice={handleNotice}
          />
        )}

        {section === "data" && (
          <SettingsDataStorageSection
            preferences={preferences}
            onUpdatePreferences={onUpdatePreferences}
            project={project}
            onPickProject={onPickProject}
            onNotice={handleNotice}
          />
        )}

        {section === "usage" && (
          <LightUsageSection
            project={project}
            providers={providers}
            preferences={preferences}
            onUpdatePreferences={onUpdatePreferences}
          />
        )}
      </div>
    </div>
  );
}
