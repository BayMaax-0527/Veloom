import React, { useCallback } from "react";
import "./SettingsPanels.css";
import "./SettingsProviders.css";
import type { CoreState } from "../../../shared/src/LoomCoreTypes.js";
import type {
  AppPreferences,
  AppPreferencesPatch,
  ProjectRecord,
  ProviderInfo,
  ThemePreference,
} from "../../../shared/src/Types.js";
import { useFloatingToast } from "./FloatingToast.js";
import { LightUsageSection } from "./LightUsageSection.js";
import { SettingsChatAgentSection } from "./SettingsChatAgentSection.js";
import { SettingsDataStorageSection } from "./SettingsDataStorageSection.js";
import { SettingsGeneralSection } from "./SettingsGeneralSection.js";
import { SettingsLoomSection, type LoomSettingsSubTab } from "./SettingsLoomSection.js";
import { SettingsNetworkEnvSection } from "./SettingsNetworkEnvSection.js";
import { SettingsNotificationsSection } from "./SettingsNotificationsSection.js";
import { SettingsProvidersSection, type ProvidersSubTab } from "./SettingsProvidersSection.js";
import { SettingsSecuritySection } from "./SettingsSecuritySection.js";
import { SettingsSpeechSection } from "./SettingsSpeechSection.js";

export type SettingsSection =
  | "general"
  | "providers"
  | "chat"
  | "loom"
  | "speech"
  | "security"
  | "notifications"
  | "network"
  | "data"
  | "usage";

export type { LoomSettingsSubTab, ProvidersSubTab };

export interface SettingsNavigateOptions {
  providersTab?: ProvidersSubTab;
  loomTab?: LoomSettingsSubTab;
  loomDate?: string;
}

export function normalizeSettingsSection(raw?: string | null): SettingsSection {
  if (raw === "engines" || raw === "providers") return "providers";
  if (raw === "agent" || raw === "chat") return "chat";
  if (
    raw === "general" ||
    raw === "loom" ||
    raw === "speech" ||
    raw === "security" ||
    raw === "notifications" ||
    raw === "network" ||
    raw === "data" ||
    raw === "usage"
  ) {
    return raw;
  }
  return "general";
}

interface Props {
  inModal?: boolean;
  section: SettingsSection;
  providersTab?: ProvidersSubTab;
  loomTab?: LoomSettingsSubTab;
  loomRequestedDate?: string;
  loomState?: CoreState | null;
  loomRefreshSignal?: number;
  loomRunningCycle?: boolean;
  onRefreshLoom?: () => Promise<void>;
  onNavigateSection?: (section: SettingsSection, opts?: SettingsNavigateOptions) => void;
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
  providersTab = "acp",
  loomTab = "models",
  loomRequestedDate,
  loomState = null,
  loomRefreshSignal = 0,
  loomRunningCycle = false,
  onRefreshLoom,
  onNavigateSection,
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

  const noopRefreshLoom = useCallback(async () => {}, []);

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

        {section === "providers" && (
          <SettingsProvidersSection
            initialTab={providersTab}
            preferences={preferences}
            onUpdatePreferences={onUpdatePreferences}
            providers={providers}
            onRefreshProviders={onRefreshProviders}
            onNotice={handleNotice}
          />
        )}

        {section === "chat" && (
          <SettingsChatAgentSection
            preferences={preferences}
            providers={providers}
            onUpdatePreferences={onUpdatePreferences}
            onOpenProviders={
              onNavigateSection
                ? (tab) => onNavigateSection("providers", tab ? { providersTab: tab } : undefined)
                : undefined
            }
            onNotice={handleNotice}
          />
        )}

        {section === "loom" && (
          <SettingsLoomSection
            initialTab={loomTab}
            requestedDate={loomRequestedDate}
            loomState={loomState}
            refreshSignal={loomRefreshSignal}
            runningCycle={loomRunningCycle}
            providers={providers}
            preferences={preferences}
            onUpdatePreferences={onUpdatePreferences}
            onRefreshLoom={onRefreshLoom ?? noopRefreshLoom}
            onOpenProviders={
              onNavigateSection ? () => onNavigateSection("providers") : undefined
            }
            onOpenGeneralSettings={
              onNavigateSection ? () => onNavigateSection("general") : undefined
            }
            onNotice={handleNotice}
          />
        )}

        {section === "speech" && (
          <SettingsSpeechSection
            preferences={preferences}
            onUpdatePreferences={onUpdatePreferences}
            onOpenApiProviders={
              onNavigateSection
                ? () => onNavigateSection("providers", { providersTab: "api" })
                : undefined
            }
            onNotice={handleNotice}
          />
        )}

        {section === "security" && <SettingsSecuritySection onNotice={handleNotice} />}

        {section === "notifications" && (
          <SettingsNotificationsSection
            preferences={preferences}
            onUpdatePreferences={onUpdatePreferences}
            onOpenLoomUpdates={
              onNavigateSection
                ? () => onNavigateSection("loom", { loomTab: "updates" })
                : undefined
            }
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
