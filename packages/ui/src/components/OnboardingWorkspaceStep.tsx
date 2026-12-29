import * as Dialog from "@radix-ui/react-dialog";
import * as Switch from "@radix-ui/react-switch";
import type { LoomDomainScope, ProjectRecord, ThemePreference } from "@veloom/shared";
import { CheckCircle2, FolderOpen, Sparkles } from "lucide-react";
import { useState } from "react";
import { useT } from "../app/UseLocale.js";
import { formatAcceleratorLabel } from "./LoomiShortcut.js";

export interface OnboardingWorkspaceStepProps {
  active: boolean;
  activeProject: ProjectRecord | null;
  includeWorkspaceInLoom: boolean;
  workspaceDomain: LoomDomainScope;
  saving: boolean;
  loaded: boolean;
  effectiveTheme: ThemePreference;
  effectiveFontSize: number;
  effectiveEnterMode: "enter" | "cmd_enter";
  onPickProject: () => Promise<void>;
  onCreateShowcase?: () => Promise<void>;
  onChangeWorkspaceDomain: (domain: LoomDomainScope) => void;
  onToggleWatchWorkspace: (checked: boolean) => void;
  onChangeTheme: (theme: ThemePreference) => void;
  onChangeFontSize: (size: number) => void;
  onChangeEnterMode: (mode: "enter" | "cmd_enter") => void;
}

export function OnboardingWorkspaceStep({
  active,
  activeProject,
  includeWorkspaceInLoom,
  workspaceDomain,
  saving,
  loaded,
  effectiveTheme,
  effectiveFontSize,
  effectiveEnterMode,
  onPickProject,
  onCreateShowcase,
  onChangeWorkspaceDomain,
  onToggleWatchWorkspace,
  onChangeTheme,
  onChangeFontSize,
  onChangeEnterMode,
}: OnboardingWorkspaceStepProps) {
  const { t } = useT();
  const [creatingShowcase, setCreatingShowcase] = useState(false);
  const domainEnabled = Boolean(activeProject) && includeWorkspaceInLoom;

  return (
    <>
      <div className="vl-onboarding-head">
        {active ? (
          <>
            <Dialog.Title className="vl-onboarding-title">{t("onboarding.step2Title")}</Dialog.Title>
            <Dialog.Description className="vl-onboarding-desc">
              {t("onboarding.step2Desc")}
            </Dialog.Description>
          </>
        ) : (
          <>
            <h2 className="vl-onboarding-title">{t("onboarding.step2Title")}</h2>
            <p className="vl-onboarding-desc">{t("onboarding.step2Desc")}</p>
          </>
        )}
      </div>

      <div className="vl-onboarding-group">
        <div className="vl-onboarding-row is-compact">
          <span className={`vl-onboarding-icon-badge${activeProject ? " is-ok" : ""}`} aria-hidden="true">
            {activeProject ? <CheckCircle2 size={16} /> : <FolderOpen size={16} />}
          </span>
          <div className="vl-onboarding-row-copy">
            <div className="vl-onboarding-row-title">
              {activeProject ? activeProject.name : t("onboarding.pickWorkspaceTitle")}
            </div>
            <p
              className={`vl-onboarding-row-sub${activeProject ? " is-mono" : ""}`}
              title={activeProject?.path}
            >
              {activeProject ? activeProject.path : t("onboarding.pickWorkspaceDesc")}
            </p>
          </div>
          <div className="vl-onboarding-inline-controls">
            {!activeProject && onCreateShowcase && (
              <button
                type="button"
                className="vl-modal-pill-btn vl-onboarding-row-btn"
                title={t("onboarding.tryShowcaseTitle")}
                disabled={creatingShowcase}
                onClick={() => {
                  if (creatingShowcase) return;
                  setCreatingShowcase(true);
                  void onCreateShowcase().finally(() => setCreatingShowcase(false));
                }}
              >
                <Sparkles size={13} />
                <span>{t("onboarding.tryShowcase")}</span>
              </button>
            )}
            <button
              type="button"
              className={`vl-modal-pill-btn vl-onboarding-row-btn${activeProject ? "" : " is-primary"}`}
              onClick={() => void onPickProject()}
            >
              <FolderOpen size={13} />
              <span>{activeProject ? t("onboarding.changeFolder") : t("onboarding.pickFolder")}</span>
            </button>
          </div>
        </div>

        <div className={`vl-onboarding-row is-compact${activeProject ? "" : " is-disabled"}`}>
          <div className="vl-onboarding-row-copy">
            <div className="vl-onboarding-row-title">{t("onboarding.watchWorkspaceTitle")}</div>
            <p className="vl-onboarding-row-sub">{t("onboarding.watchWorkspaceDesc")}</p>
          </div>
          <div className="vl-onboarding-inline-controls">
            <div
              className="vl-onboarding-segmented"
              role="group"
              aria-label={t("onboarding.workspaceDomainAria")}
            >
              <button
                type="button"
                aria-pressed={workspaceDomain === "work"}
                className="vl-onboarding-seg-tab"
                disabled={!domainEnabled}
                onClick={() => onChangeWorkspaceDomain("work")}
              >
                {t("common.work")}
              </button>
              <button
                type="button"
                aria-pressed={workspaceDomain === "personal"}
                className="vl-onboarding-seg-tab"
                disabled={!domainEnabled}
                onClick={() => onChangeWorkspaceDomain("personal")}
              >
                {t("common.personal")}
              </button>
            </div>
            <Switch.Root
              className="vl-switch"
              aria-label={t("onboarding.watchWorkspaceAria")}
              checked={Boolean(activeProject) && includeWorkspaceInLoom}
              disabled={saving || !loaded || !activeProject}
              onCheckedChange={onToggleWatchWorkspace}
            >
              <Switch.Thumb className="vl-switch-thumb" />
            </Switch.Root>
          </div>
        </div>
      </div>

      <div className="vl-onboarding-group">
        <div className="vl-onboarding-row is-compact">
          <div className="vl-onboarding-row-title">{t("settings.general.themeLabel")}</div>
          <div className="vl-onboarding-segmented" role="group" aria-label={t("settings.general.themeLabel")}>
            {(
              [
                { id: "light", label: t("common.light") },
                { id: "dark", label: t("common.dark") },
                { id: "system", label: t("common.system") },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                aria-pressed={effectiveTheme === opt.id}
                className="vl-onboarding-seg-tab"
                onClick={() => onChangeTheme(opt.id)}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        <div className="vl-onboarding-row is-compact">
          <div className="vl-onboarding-row-copy">
            <div className="vl-onboarding-row-title">{t("settings.general.contentFont")}</div>
            <p className="vl-onboarding-row-sub">{t("settings.general.contentFontDesc")}</p>
          </div>
          <div
            className="vl-onboarding-segmented"
            role="group"
            aria-label={t("settings.general.contentFont")}
          >
            {[13, 14, 15, 16].map((sz) => (
              <button
                key={sz}
                type="button"
                aria-pressed={effectiveFontSize === sz}
                className="vl-onboarding-seg-tab"
                onClick={() => onChangeFontSize(sz)}
              >
                {sz}px
              </button>
            ))}
          </div>
        </div>

        <div className="vl-onboarding-row is-compact">
          <div className="vl-onboarding-row-copy">
            <div className="vl-onboarding-row-title">{t("settings.general.enterKey")}</div>
            <p className="vl-onboarding-row-sub">
              {effectiveEnterMode === "enter"
                ? t("settings.general.enterOnboardingEnter")
                : t("settings.general.enterOnboardingCmd", {
                    key: formatAcceleratorLabel("CommandOrControl+Enter"),
                  })}
            </p>
          </div>
          <div className="vl-onboarding-segmented" role="group" aria-label={t("settings.general.enterKey")}>
            <button
              type="button"
              aria-pressed={effectiveEnterMode === "enter"}
              className="vl-onboarding-seg-tab"
              onClick={() => onChangeEnterMode("enter")}
            >
              Enter
            </button>
            <button
              type="button"
              aria-pressed={effectiveEnterMode === "cmd_enter"}
              className="vl-onboarding-seg-tab"
              onClick={() => onChangeEnterMode("cmd_enter")}
            >
              {formatAcceleratorLabel("CommandOrControl+Enter")}
            </button>
          </div>
        </div>
      </div>
    </>
  );
}
