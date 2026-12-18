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
import { SettingsChatAgentSection } from "./SettingsChatAgentSection.js";
import { SettingsDataStorageSection } from "./SettingsDataStorageSection.js";
import { SettingsGeneralSection } from "./SettingsGeneralSection.js";
import { SettingsNotificationsSection } from "./SettingsNotificationsSection.js";
import { type ProvidersSubTab, SettingsProvidersSection } from "./SettingsProvidersSection.js";
import {
  normalizeSettingsSection,
  normalizeSettingsTarget,
  type SettingsDataTab,
  type SettingsSection,
} from "./SettingsSectionMeta.js";
import { SettingsSecuritySection } from "./SettingsSecuritySection.js";
import { useVeloSettings } from "./SettingsVeloControls.js";
import { SettingsVeloSection } from "./SettingsVeloSection.js";

export type { ProvidersSubTab };
export { normalizeSettingsSection, normalizeSettingsTarget, type SettingsDataTab, type SettingsSection };

export interface SettingsNavigateOptions {
  repairProfileId?: string;
  providersTab?: ProvidersSubTab;
  dataTab?: SettingsDataTab;
  loomDate?: string;
}

interface Props {
  repairProfileId?: string;
  onCredentialsSaved?: () => void;
  inModal?: boolean;
  section: SettingsSection;
  providersTab?: ProvidersSubTab;
  dataTab?: SettingsDataTab;
  loomRequestedDate?: string;
  loomState?: CoreState | null;
  loomRefreshSignal?: number;
  onRefreshLoom?: () => Promise<void>;
  onNavigateSection?: (section: SettingsSection, opts?: SettingsNavigateOptions) => void;
  onOpenVeloScope?: () => void;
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
  repairProfileId,
  onCredentialsSaved,
  dataTab = "storage",
  loomRequestedDate,
  loomState = null,
  loomRefreshSignal = 0,
  onRefreshLoom,
  onNavigateSection,
  onOpenVeloScope,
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
    section === "velo" || section === "providers",
    loomState,
    onRefreshLoom,
    handleNotice
  );

  const updateChatPreferences = async (patch: AppPreferencesPatch) => {
    const next = await onUpdatePreferences(patch);
    if ("defaultProviderId" in patch || "defaultModelId" in patch || "defaultThoughtLevel" in patch) {
      await velo.refresh?.();
    }
    return next;
  };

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
          />
        )}

        {section === "velo" && (
          <SettingsVeloSection
            velo={velo}
            loomState={loomState}
            onRefreshLoom={onRefreshLoom}
            preferences={preferences}
            providers={providers}
            onUpdatePreferences={onUpdatePreferences}
            onOpenProviders={
              onNavigateSection ? () => onNavigateSection("providers", { providersTab: "acp" }) : undefined
            }
            onOpenVeloScope={onOpenVeloScope}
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

        {section === "providers" && (
          <SettingsProvidersSection
            velo={velo}
            project={project}
            initialTab={providersTab}
            repairProfileId={repairProfileId}
            onCredentialsSaved={onCredentialsSaved}
            preferences={preferences}
            onUpdatePreferences={onUpdatePreferences}
            providers={providers}
            onRefreshProviders={onRefreshProviders}
            onNotice={handleNotice}
          />
        )}

        {section === "security" && (
          <SettingsSecuritySection
            onOpenVelo={onNavigateSection ? () => onNavigateSection("velo") : undefined}
            onNotice={handleNotice}
          />
        )}

        {section === "notifications" && (
          <SettingsNotificationsSection
            preferences={preferences}
            onUpdatePreferences={onUpdatePreferences}
            onOpenVelo={onNavigateSection ? () => onNavigateSection("velo") : undefined}
          />
        )}

        {section === "data" && (
          <SettingsDataStorageSection
            initialTab={dataTab}
            requestedDate={loomRequestedDate}
            refreshSignal={loomRefreshSignal}
            preferences={preferences}
            onUpdatePreferences={onUpdatePreferences}
            project={project}
            onPickProject={onPickProject}
            onNotice={handleNotice}
          />
        )}
      </div>
    </div>
  );
}
