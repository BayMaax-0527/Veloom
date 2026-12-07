import React, { useState } from "react";
import "./SettingsPanels.css";
import { X } from "lucide-react";
import type {
  AppPreferences,
  AppPreferencesPatch,
  ProjectRecord,
  ProviderInfo,
  ThemePreference,
} from "../../../shared/src/Types.js";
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
  const [notice, setNotice] = useState<string | null>(null);

  return (
    <div className={inModal ? "vl-settings-page" : "ext-page"}>
      <div className={inModal ? "vl-settings-inner" : "ext-container"}>
        {notice && (
          <div
            className="draft-feedback"
            style={{ borderRadius: 12, display: "flex", justifyContent: "space-between", alignItems: "center" }}
          >
            <span>{notice}</span>
            <button type="button" className="icon-btn-sm" title="关闭提示" aria-label="关闭提示" onClick={() => setNotice(null)}>
              <X size={12} />
            </button>
          </div>
        )}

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
            onNotice={setNotice}
          />
        )}

        {section === "engines" && (
          <SettingsModelsSection
            preferences={preferences}
            onUpdatePreferences={onUpdatePreferences}
            providers={providers}
            onRefreshProviders={onRefreshProviders}
            onNotice={setNotice}
          />
        )}

        {section === "background" && (
          <SettingsBackgroundSection
            preferences={preferences}
            onUpdatePreferences={onUpdatePreferences}
            onNotice={setNotice}
          />
        )}

        {section === "usage" && <LightUsageSection project={project} providers={providers} />}
      </div>
    </div>
  );
}
