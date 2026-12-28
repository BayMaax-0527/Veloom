import { getLoomiDisplayName } from "@veloom/shared/LoomiTypes";
import { useCallback } from "react";
import type { CoreState } from "../../../shared/src/LoomCoreTypes.js";
import type {
  AppPreferences,
  AppPreferencesPatch,
  AvailableCommandItem,
  ProjectRecord,
  ProviderInfo,
  ThemePreference,
} from "../../../shared/src/Types.js";
import { useT } from "../app/UseLocale.js";
import { useFloatingToast } from "./FloatingToast.js";
import { SettingsChatAgentSection } from "./SettingsChatAgentSection.js";
import { SettingsDataStorageSection } from "./SettingsDataStorageSection.js";
import { SettingsGeneralSection } from "./SettingsGeneralSection.js";
import { useLoomiSettings } from "./SettingsLoomiControls.js";
import {
  SettingsLoomiModelsSection,
  SettingsLoomiSection,
  SettingsLoomiSourcesSection,
} from "./SettingsLoomiSection.js";
import { SettingsNetworkEnvSection } from "./SettingsNetworkEnvSection.js";
import { SettingsNotificationsSection } from "./SettingsNotificationsSection.js";
import { SettingsPromptTemplatesSection } from "./SettingsPromptTemplatesSection.js";
import { type ProvidersSubTab, SettingsProvidersSection } from "./SettingsProvidersSection.js";
import {
  normalizeSettingsSection,
  normalizeSettingsTarget,
  type SettingsDataTab,
  type SettingsSection,
} from "./SettingsSectionMeta.js";
import { SettingsSecuritySection } from "./SettingsSecuritySection.js";
import { SettingsSpeechSection } from "./SettingsSpeechSection.js";
import { SettingsWebSearchSection } from "./SettingsWebSearchSection.js";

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
  engineCommands?: ReadonlyArray<Pick<AvailableCommandItem, "name">>;
  onRefreshProviders: () => Promise<void>;
  onPickProject?: () => Promise<void>;
  onRebindProject?: (
    projectId: string,
    options?: { folderPath?: string; migrateLegacyFiles?: boolean }
  ) => Promise<ProjectRecord | null | void>;
  onReopenOnboarding?: () => void;
}

export function SettingsView({
  inModal = false,
  section,
  providersTab = "acp",
  repairProfileId,
  onCredentialsSaved,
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
  engineCommands,
  onRefreshProviders,
  onPickProject,
  onRebindProject,
  onReopenOnboarding,
}: Props) {
  const { t } = useT();
  const toast = useFloatingToast();
  const handleNotice = useCallback(
    (msg: string | null) => {
      if (msg) toast.show(msg);
    },
    [toast]
  );

  const loomiDisplayName = getLoomiDisplayName(preferences.loomiAppearance);
  const loomi = useLoomiSettings(
    section === "loomi" ||
      section === "loomi_sources" ||
      section === "loomi_models" ||
      section === "providers",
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

        {section === "notifications" && (
          <SettingsNotificationsSection
            preferences={preferences}
            onUpdatePreferences={onUpdatePreferences}
            onOpenLoomi={onNavigateSection ? () => onNavigateSection("loomi") : undefined}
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

        {section === "templates" && (
          <div className="vl-settings-stack">
            <header className="vl-settings-page-head">
              <h2>{t("settings.section.templates")}</h2>
            </header>
            <SettingsPromptTemplatesSection
              preferences={preferences}
              onUpdatePreferences={onUpdatePreferences}
              projectPath={project?.path ?? null}
              engineCommands={engineCommands}
              onNotice={handleNotice}
            />
          </div>
        )}

        {section === "websearch" && (
          <div className="vl-settings-stack">
            <header className="vl-settings-page-head">
              <h2>{t("settings.section.websearch")}</h2>
            </header>
            <SettingsWebSearchSection onNotice={handleNotice} />
          </div>
        )}

        {section === "loomi" && (
          <SettingsLoomiSection
            loomi={loomi}
            loomState={loomState}
            preferences={preferences}
            onUpdatePreferences={onUpdatePreferences}
            onOpenLoomiScope={onOpenLoomiScope}
            onNotice={handleNotice}
          />
        )}

        {section === "loomi_sources" && (
          <SettingsLoomiSourcesSection
            loomState={loomState}
            onRefreshLoom={onRefreshLoom}
            preferences={preferences}
            onOpenLoomiScope={onOpenLoomiScope}
          />
        )}

        {section === "loomi_models" && (
          <SettingsLoomiModelsSection
            loomi={loomi}
            preferences={preferences}
            providers={providers}
            onUpdatePreferences={onUpdatePreferences}
            onOpenProviders={
              onNavigateSection ? () => onNavigateSection("providers", { providersTab: "acp" }) : undefined
            }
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

        {section === "runtime" && (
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
            onRebindProject={onRebindProject}
            onNotice={handleNotice}
          />
        )}
      </div>
    </div>
  );
}
