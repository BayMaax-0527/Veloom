import { getLoomiDisplayName } from "@veloom/shared/LoomiTypes";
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
import { useLoomiSettings } from "./SettingsLoomiControls.js";
import { SettingsLoomiSection } from "./SettingsLoomiSection.js";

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
  navSeq?: number;
  loomRequestedDate?: string;
  loomState?: CoreState | null;
  loomRefreshSignal?: number;
  onRefreshLoom?: () => Promise<void>;
  onNavigateSection?: (section: SettingsSection, opts?: SettingsNavigateOptions) => void;
  onOpenLoomiScope?: () => void;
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
  navSeq,
  loomRequestedDate,
  loomState = null,
  loomRefreshSignal = 0,
  onRefreshLoom,
  onNavigateSection,
  onOpenLoomiScope,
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

  const loomiDisplayName = getLoomiDisplayName(preferences.loomiAppearance);
  const loomi = useLoomiSettings(
    section === "loomi" || section === "providers",
    loomState,
    onRefreshLoom,
    handleNotice,
    loomiDisplayName
  );

  const updateChatPreferences = async (patch: AppPreferencesPatch) => {
    const next = await onUpdatePreferences(patch);
    if ("defaultProviderId" in patch || "defaultModelId" in patch || "defaultThoughtLevel" in patch) {
      await loomi.refresh?.();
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

        {section === "loomi" && (
          <SettingsLoomiSection
            loomi={loomi}
            loomState={loomState}
            onRefreshLoom={onRefreshLoom}
            preferences={preferences}
            providers={providers}
            onUpdatePreferences={onUpdatePreferences}
            onOpenProviders={
              onNavigateSection ? () => onNavigateSection("providers", { providersTab: "acp" }) : undefined
            }
            onOpenLoomiScope={onOpenLoomiScope}
            onNotice={handleNotice}
          />
        )}

        {section === "chat" && (
          <SettingsChatAgentSection
            preferences={preferences}
            providers={providers}
            projectPath={project?.path ?? null}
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
            loomi={loomi}
            project={project}
            initialTab={providersTab}
            navSeq={navSeq}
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
            loomiName={loomiDisplayName}
            onOpenLoomi={onNavigateSection ? () => onNavigateSection("loomi") : undefined}
            onNotice={handleNotice}
          />
        )}

        {section === "notifications" && (
          <SettingsNotificationsSection
            preferences={preferences}
            onUpdatePreferences={onUpdatePreferences}
            onOpenLoomi={onNavigateSection ? () => onNavigateSection("loomi") : undefined}
          />
        )}

        {section === "data" && (
          <SettingsDataStorageSection
            initialTab={dataTab}
            navSeq={navSeq}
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
