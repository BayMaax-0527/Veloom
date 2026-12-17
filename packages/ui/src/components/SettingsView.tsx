import { useCallback } from "react";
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
import { useVeloSettings } from "./SettingsVeloControls.js";
import { SettingsNetworkEnvSection } from "./SettingsNetworkEnvSection.js";
import { SettingsNotificationsSection } from "./SettingsNotificationsSection.js";
import { SettingsProvidersSection, type ProvidersSubTab } from "./SettingsProvidersSection.js";
import { SettingsSecuritySection } from "./SettingsSecuritySection.js";
import { SettingsSpeechSection } from "./SettingsSpeechSection.js";
import { normalizeSettingsSection, type SettingsSection } from "./SettingsSectionMeta.js";

export { normalizeSettingsSection, type SettingsSection };
export type { ProvidersSubTab };

export interface SettingsNavigateOptions {
  providersTab?: ProvidersSubTab;
  loomDate?: string;
}

interface Props {
  inModal?: boolean;
  section: SettingsSection;
  providersTab?: ProvidersSubTab;
  loomRequestedDate?: string;
  loomState?: CoreState | null;
  loomRefreshSignal?: number;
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
  loomRequestedDate,
  loomState = null,
  loomRefreshSignal = 0,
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

  const velo = useVeloSettings(
    section === "providers" || section === "general" || section === "notifications" || section === "security",
    loomState,
    onRefreshLoom,
    handleNotice
  );

  const updateChatPreferences = async (patch: AppPreferencesPatch) => {
    const next = await onUpdatePreferences(patch);
    if ("defaultProviderId" in patch || "defaultModelId" in patch || "defaultThoughtLevel" in patch)
      await velo.refresh?.();
    return next;
  };

  return (
    <div className={inModal ? "vl-settings-page" : "ext-page"}>
      <div className={inModal ? "vl-settings-inner" : "ext-container"}>
        {section === "general" && (
          <SettingsGeneralSection
            velo={velo}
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
            velo={velo}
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
            onUpdatePreferences={updateChatPreferences}
            onOpenProviders={
              onNavigateSection
                ? (tab) => onNavigateSection("providers", tab ? { providersTab: tab } : undefined)
                : undefined
            }
            onNotice={handleNotice}
          />
        )}

        {section === "speech" && (
          <SettingsSpeechSection
            preferences={preferences}
            onUpdatePreferences={onUpdatePreferences}
            onOpenApiProviders={
              onNavigateSection ? () => onNavigateSection("providers", { providersTab: "api" }) : undefined
            }
            onNotice={handleNotice}
          />
        )}

        {section === "security" && <SettingsSecuritySection velo={velo} onNotice={handleNotice} />}

        {section === "notifications" && (
          <SettingsNotificationsSection
            velo={velo}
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
            requestedDate={loomRequestedDate}
            refreshSignal={loomRefreshSignal}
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
