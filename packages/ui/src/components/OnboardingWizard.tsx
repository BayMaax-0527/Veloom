import * as Dialog from "@radix-ui/react-dialog";
import * as Switch from "@radix-ui/react-switch";
import {
  type AppPreferences,
  type AppPreferencesPatch,
  type LoomDomainScope,
  type LoomiAppearancePatch,
  normalizeLoomiAppearance,
  type ProjectRecord,
  type ProviderInfo,
  type ThemePreference,
} from "@veloom/shared";
import { type LocalePreference, resolveLocalePreference, setActiveLocale } from "@veloom/shared/I18n.js";
import type { CoreOptions } from "@veloom/shared/LoomCoreTypes";
import { ArrowRight, Check, CheckCircle2, FolderOpen, Globe, Sparkles, UserCheck } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { formatIpcError } from "../app/ErrorMessages.js";
import { syncDocumentLocale, useT } from "../app/UseLocale.js";
import { useVeloomClient } from "../services/VeloomClient.js";
import { LoomiAvatar, LoomiSwatch } from "./LoomiAvatar.js";
import {
  getLoomiMouthLabel,
  getLoomiPaletteLabel,
  getLoomiSpeciesLabel,
  LOOMI_MOUTH_CATALOG,
  LOOMI_PALETTE_CATALOG,
  LOOMI_SPECIES_CATALOG,
} from "./LoomiCatalog.js";
import { formatAcceleratorLabel } from "./LoomiShortcut.js";
import { OnboardingEngineStep } from "./OnboardingEngineStep.js";
import { TimePickerPopover } from "./TimePickerPopover.js";

const FEATURED_SPECIES_IDS = ["miu", "puff", "koko", "pip"] as const;

interface OnboardingWizardProps {
  open: boolean;
  initialStep?: 1 | 2 | 3;
  providers: ProviderInfo[];
  activeProject: ProjectRecord | null;
  themePreference?: ThemePreference;
  onChangeThemePreference?: (next: ThemePreference) => void;
  preferences?: AppPreferences;
  onUpdatePreferences?: (patch: AppPreferencesPatch) => Promise<AppPreferences | void>;
  onRefreshProviders?: () => Promise<void>;
  onOpenSettingsProviders: () => void;
  onPickProject: () => Promise<void>;
  onComplete: () => Promise<void>;
  onFirstEnableRun?: () => void;
  onOpenLoomi?: () => void;
  onClose: () => void;
}

export function OnboardingWizard({
  open,
  initialStep = 1,
  providers,
  activeProject,
  themePreference = "system",
  onChangeThemePreference,
  preferences,
  onUpdatePreferences,
  onRefreshProviders,
  onOpenSettingsProviders,
  onPickProject,
  onComplete,
  onFirstEnableRun,
  onOpenLoomi,
  onClose,
}: OnboardingWizardProps) {
  const { locale, t } = useT();
  const veloom = useVeloomClient();
  const [step, setStep] = useState<1 | 2 | 3>(initialStep);
  const [loaded, setLoaded] = useState<CoreOptions | null>(null);
  const [ownerName, setOwnerName] = useState("");
  const [enableLoom, setEnableLoom] = useState(false);
  const [reminderMode, setReminderMode] = useState<"instant" | "digest">("digest");
  const [digestTime, setDigestTime] = useState("09:00");
  const [includeWorkspaceInLoom, setIncludeWorkspaceInLoom] = useState(false);
  const [workspaceDomain, setWorkspaceDomain] = useState<LoomDomainScope>("work");

  const [localTheme, setLocalTheme] = useState<ThemePreference>(themePreference);
  const [localLocale, setLocalLocale] = useState<LocalePreference>(preferences?.locale ?? "system");
  const [localFontSize, setLocalFontSize] = useState<number>(preferences?.contentFontSize ?? 14);
  const [localEnterMode, setLocalEnterMode] = useState<"enter" | "cmd_enter">(
    preferences?.enterKeyMode ?? "enter"
  );
  const [localAppearance, setLocalAppearance] = useState(() =>
    normalizeLoomiAppearance(preferences?.loomiAppearance)
  );

  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const generation = useRef(0);
  const wasOpenRef = useRef(false);
  const workspaceTouchedForProjectRef = useRef<string | null>(null);
  const firstEnablePendingRef = useRef(false);
  const touchedFieldsRef = useRef({
    ownerName: false,
    enableLoom: false,
    reminderMode: false,
    digestTime: false,
  });
  const stepTabRefs = useRef<Partial<Record<1 | 2 | 3, HTMLButtonElement | null>>>({});
  const activeProjectId = activeProject?.id ?? null;
  const activeProjectIdRef = useRef<string | null>(activeProjectId);
  activeProjectIdRef.current = activeProjectId;

  const readyProviders = useMemo(() => providers.filter((p) => !p.hidden && p.ready), [providers]);
  const featuredSpecies = useMemo(
    () =>
      FEATURED_SPECIES_IDS.map((id) => LOOMI_SPECIES_CATALOG.find((s) => s.id === id)).filter(
        (s): s is NonNullable<typeof s> => Boolean(s)
      ),
    []
  );

  const effectiveTheme = onChangeThemePreference ? themePreference : localTheme;
  const effectiveLocale: LocalePreference = preferences?.locale ?? localLocale;
  const effectiveFontSize = preferences ? preferences.contentFontSize : localFontSize;
  const effectiveEnterMode = preferences ? preferences.enterKeyMode : localEnterMode;
  const appearance = preferences ? normalizeLoomiAppearance(preferences.loomiAppearance) : localAppearance;
  const loomiShortcutLabel = formatAcceleratorLabel(preferences?.globalShortcut ?? "Alt+Space");

  function patchPreferences(patch: AppPreferencesPatch) {
    if (!onUpdatePreferences) return;
    void Promise.resolve(onUpdatePreferences(patch)).catch((err) => {
      setError(formatIpcError(err, t("error.saveFailed")));
    });
  }

  function handleChangeLocale(next: LocalePreference) {
    setLocalLocale(next);
    const resolved = resolveLocalePreference(
      next,
      typeof navigator !== "undefined" ? navigator.language : "zh-CN"
    );
    setActiveLocale(resolved);
    syncDocumentLocale(resolved);
    patchPreferences({ locale: next });
  }

  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      generation.current++;
      return;
    }
    if (wasOpenRef.current) return;
    wasOpenRef.current = true;
    const current = ++generation.current;
    workspaceTouchedForProjectRef.current = null;
    firstEnablePendingRef.current = false;
    touchedFieldsRef.current = {
      ownerName: false,
      enableLoom: false,
      reminderMode: false,
      digestTime: false,
    };
    setStep(initialStep);
    setLoaded(null);
    setOwnerName("");
    setEnableLoom(false);
    setReminderMode("digest");
    setDigestTime("09:00");
    setIncludeWorkspaceInLoom(false);
    setError("");
    setSaving(false);
    void veloom.loom2.core
      .overview()
      .then(({ options }) => {
        if (current !== generation.current) return;
        const s = options.selection;
        const pid = activeProjectIdRef.current;
        const touched = touchedFieldsRef.current;
        setLoaded(options);
        if (!touched.ownerName) setOwnerName(s.name ?? "");
        if (!touched.enableLoom) setEnableLoom(Boolean(options.enabled));
        if (!touched.reminderMode && !touched.digestTime) {
          if (s.automation?.digestTime) {
            setReminderMode("digest");
            setDigestTime(s.automation.digestTime);
          } else if (options.enabled) {
            setReminderMode("instant");
          }
        }
        if (workspaceTouchedForProjectRef.current !== pid) {
          setIncludeWorkspaceInLoom(Boolean(options.enabled) && Boolean(pid) && s.projectIds.includes(pid!));
          setWorkspaceDomain(pid && s.personalProjectIds?.includes(pid) ? "personal" : "work");
        }
      })
      .catch((err) => {
        if (current === generation.current) setError(formatIpcError(err));
      });
  }, [open, initialStep, veloom]);

  useEffect(() => {
    if (!open || !loaded) return;
    if (workspaceTouchedForProjectRef.current === activeProjectId) return;
    const s = loaded.selection;
    setIncludeWorkspaceInLoom(
      Boolean(loaded.enabled) && Boolean(activeProjectId) && s.projectIds.includes(activeProjectId!)
    );
    setWorkspaceDomain(
      activeProjectId && s.personalProjectIds?.includes(activeProjectId) ? "personal" : "work"
    );
  }, [open, activeProjectId, loaded]);

  function handlePatchAppearance(patch: LoomiAppearancePatch) {
    setLocalAppearance((prev) => normalizeLoomiAppearance({ ...prev, ...patch }));
    patchPreferences({ loomiAppearance: patch });
  }

  async function handleFinish(opts?: { skip?: boolean; openLoomiAfter?: boolean }) {
    const skip = Boolean(opts?.skip);
    const openLoomiAfter = Boolean(opts?.openLoomiAfter);
    const current = generation.current;
    setSaving(true);
    setError("");
    let triggerFirstRun = false;
    try {
      if (!skip) {
        const wantsLoom = enableLoom || (Boolean(activeProject) && includeWorkspaceInLoom);
        if (wantsLoom) {
          if (!loaded) throw new Error(t("onboarding.loadChoiceErr"));
          const firstEnable = !loaded.enabled || firstEnablePendingRef.current;
          let enabledDuringAttempt = false;
          if (!loaded.enabled) {
            firstEnablePendingRef.current = true;
            await veloom.loom2.core.setEnabled(true);
            enabledDuringAttempt = true;
          }
          try {
            const refreshed = await veloom.loom2.core.overview();
            const targetOptions = refreshed.options;
            if (current === generation.current) setLoaded(targetOptions);
            if (targetOptions.scopeIssue) throw new Error(t("onboarding.scopeChangedErr"));
            const { selection } = targetOptions;
            const includeWorkspace = Boolean(activeProject) && includeWorkspaceInLoom;
            const ids = (previous: string[], include: boolean) =>
              !activeProject
                ? previous
                : [
                    ...previous.filter((id) => id !== activeProject.id),
                    ...(include ? [activeProject.id] : []),
                  ];
            const { digestTime: _prevDigest, ...baseAutomation } = selection.automation ?? {
              cadence: "manual" as const,
              events: false,
              notifications: false,
              independent: false,
            };
            const nextAutomation =
              reminderMode === "digest" ? { ...baseAutomation, digestTime } : baseAutomation;
            await veloom.loom2.core.configure(
              {
                ...selection,
                name: ownerName.trim(),
                automation: nextAutomation,
                captures: firstEnable ? true : selection.captures,
                autoProjectChats: firstEnable
                  ? (selection.autoProjectChats ?? true)
                  : selection.autoProjectChats,
                projectIds: ids(selection.projectIds, includeWorkspace),
                officeProjectIds: selection.officeProjectIds?.filter(
                  (id) => id !== activeProject?.id || includeWorkspaceInLoom
                ),
                personalProjectIds: ids(
                  selection.personalProjectIds ?? [],
                  includeWorkspace && workspaceDomain === "personal"
                ),
              },
              targetOptions.revision
            );
            firstEnablePendingRef.current = false;
            triggerFirstRun =
              firstEnable &&
              !targetOptions.unavailable &&
              !preferences?.loomBackgroundDeferred &&
              readyProviders.length > 0 &&
              (includeWorkspace || selection.projectIds.length > 0);
          } catch (configErr) {
            if (enabledDuringAttempt) {
              firstEnablePendingRef.current = true;
              await veloom.loom2.core.setEnabled(false).catch(() => {});
              const rolledBack = await veloom.loom2.core.overview().catch(() => null);
              if (current === generation.current && rolledBack?.options) {
                setLoaded(rolledBack.options);
              }
            }
            throw configErr;
          }
        } else {
          const trimmedOwner = ownerName.trim();
          if (loaded && trimmedOwner && trimmedOwner !== (loaded.selection.name ?? "").trim()) {
            await veloom.loom2.core.configure({ ...loaded.selection, name: trimmedOwner }, loaded.revision);
          }
          if (loaded?.enabled) {
            await veloom.loom2.core.setEnabled(false);
          }
        }
      }
      if (current === generation.current) {
        await onComplete();
        if (triggerFirstRun) onFirstEnableRun?.();
        if (openLoomiAfter && !skip) onOpenLoomi?.();
      }
    } catch (err) {
      if (current === generation.current) setError(formatIpcError(err));
    } finally {
      if (current === generation.current) setSaving(false);
    }
  }

  const domainEnabled = Boolean(activeProject) && includeWorkspaceInLoom;
  const currentSpeciesMeta =
    LOOMI_SPECIES_CATALOG.find((s) => s.id === appearance.species) ?? LOOMI_SPECIES_CATALOG[0]!;
  const currentPaletteMeta =
    LOOMI_PALETTE_CATALOG.find((p) => p.id === appearance.palette) ?? LOOMI_PALETTE_CATALOG[0]!;
  const currentSpeciesName = getLoomiSpeciesLabel(currentSpeciesMeta, locale);
  const currentPaletteLabel = getLoomiPaletteLabel(currentPaletteMeta, locale);

  const panelProps = (id: 1 | 2 | 3) => ({
    id: `vl-onboarding-step-panel-${id}`,
    role: "tabpanel" as const,
    "aria-labelledby": `vl-onboarding-step-tab-${id}`,
    className: `vl-onboarding-panel${step === id ? " is-active" : ""}`,
    "aria-hidden": step === id ? undefined : true,
    inert: step === id ? undefined : true,
  });

  function handleStepTabKeyDown(event: React.KeyboardEvent<HTMLButtonElement>, currentId: 1 | 2 | 3) {
    if (saving) return;
    let next: 1 | 2 | 3 | null = null;
    if (event.key === "ArrowRight") next = currentId === 3 ? 1 : ((currentId + 1) as 1 | 2 | 3);
    else if (event.key === "ArrowLeft") next = currentId === 1 ? 3 : ((currentId - 1) as 1 | 2 | 3);
    else if (event.key === "Home") next = 1;
    else if (event.key === "End") next = 3;
    if (next === null) return;
    event.preventDefault();
    setStep(next);
    stepTabRefs.current[next]?.focus();
  }

  return (
    <Dialog.Root open={open} onOpenChange={(next) => !next && !saving && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="vl-dialog-overlay vl-onboarding-overlay" />
        <Dialog.Content
          className="vl-dialog-content vl-onboarding-modal"
          aria-describedby={undefined}
          onPointerDownOutside={(e) => {
            if ((e.target as HTMLElement | null)?.closest(".vl-picker-popover")) {
              e.preventDefault();
            }
          }}
          onInteractOutside={(e) => {
            if ((e.target as HTMLElement | null)?.closest(".vl-picker-popover")) {
              e.preventDefault();
            }
          }}
        >
          <div className="vl-onboarding-topbar">
            <div className="vl-onboarding-steps" role="tablist" aria-label={t("onboarding.stepsAria")}>
              {[
                { id: 1 as const, label: t("onboarding.step1") },
                { id: 2 as const, label: t("onboarding.step2") },
                { id: 3 as const, label: t("onboarding.step3") },
              ].map((item) => {
                const isActive = step === item.id;
                const isDone = step > item.id;
                return (
                  <button
                    key={item.id}
                    ref={(el) => {
                      stepTabRefs.current[item.id] = el;
                    }}
                    id={`vl-onboarding-step-tab-${item.id}`}
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    aria-controls={`vl-onboarding-step-panel-${item.id}`}
                    tabIndex={isActive ? 0 : -1}
                    className={`vl-onboarding-step-pill${isActive ? " is-active" : ""}${isDone ? " is-done" : ""}`}
                    disabled={saving}
                    onKeyDown={(event) => handleStepTabKeyDown(event, item.id)}
                    onClick={() => setStep(item.id)}
                  >
                    <span className="vl-onboarding-step-num" aria-hidden="true">
                      {isDone ? <Check size={10} strokeWidth={2.5} /> : item.id}
                    </span>
                    <span>{item.label}</span>
                  </button>
                );
              })}
            </div>
            <div className="vl-onboarding-inline-controls">
              <div className="vl-onboarding-segmented" role="group" aria-label={t("locale.label")}>
                {(
                  [
                    { id: "system", label: t("common.system") },
                    { id: "zh-CN", label: "中文" },
                    { id: "en-US", label: "EN" },
                  ] as const
                ).map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    aria-pressed={effectiveLocale === opt.id}
                    className="vl-onboarding-seg-tab"
                    disabled={saving}
                    onClick={() => handleChangeLocale(opt.id)}
                  >
                    {opt.id === "system" && <Globe size={11} aria-hidden="true" />}
                    <span>{opt.label}</span>
                  </button>
                ))}
              </div>
              <button
                type="button"
                className="vl-modal-text-btn"
                disabled={saving}
                onClick={() => void handleFinish({ skip: true })}
              >
                {t("common.skip")}
              </button>
            </div>
          </div>

          <div className="vl-onboarding-stage">
            <section {...panelProps(1)}>
              <OnboardingEngineStep
                active={step === 1}
                providers={providers}
                preferences={preferences}
                onUpdatePreferences={onUpdatePreferences}
                onRefreshProviders={onRefreshProviders}
                onOpenSettingsProviders={onOpenSettingsProviders}
                onSavingChange={setSaving}
                onClose={onClose}
              />
            </section>

            <section {...panelProps(2)}>
              <div className="vl-onboarding-head">
                {step === 2 ? (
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
                  <span
                    className={`vl-onboarding-icon-badge${activeProject ? " is-ok" : ""}`}
                    aria-hidden="true"
                  >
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
                  <button
                    type="button"
                    className={`vl-modal-pill-btn vl-onboarding-row-btn${activeProject ? "" : " is-primary"}`}
                    onClick={() => void onPickProject()}
                  >
                    <FolderOpen size={13} />
                    <span>{activeProject ? t("onboarding.changeFolder") : t("onboarding.pickFolder")}</span>
                  </button>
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
                        onClick={() => setWorkspaceDomain("work")}
                      >
                        {t("common.work")}
                      </button>
                      <button
                        type="button"
                        aria-pressed={workspaceDomain === "personal"}
                        className="vl-onboarding-seg-tab"
                        disabled={!domainEnabled}
                        onClick={() => setWorkspaceDomain("personal")}
                      >
                        {t("common.personal")}
                      </button>
                    </div>
                    <Switch.Root
                      className="vl-switch"
                      aria-label={t("onboarding.watchWorkspaceAria")}
                      checked={Boolean(activeProject) && includeWorkspaceInLoom}
                      disabled={saving || !loaded || !activeProject}
                      onCheckedChange={(checked) => {
                        workspaceTouchedForProjectRef.current = activeProjectId;
                        setIncludeWorkspaceInLoom(checked);
                        if (checked) {
                          touchedFieldsRef.current.enableLoom = true;
                          setEnableLoom(true);
                        }
                      }}
                    >
                      <Switch.Thumb className="vl-switch-thumb" />
                    </Switch.Root>
                  </div>
                </div>
              </div>

              <div className="vl-onboarding-group">
                <div className="vl-onboarding-row is-compact">
                  <div className="vl-onboarding-row-title">{t("settings.general.themeLabel")}</div>
                  <div
                    className="vl-onboarding-segmented"
                    role="group"
                    aria-label={t("settings.general.themeLabel")}
                  >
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
                        onClick={() => {
                          setLocalTheme(opt.id);
                          onChangeThemePreference?.(opt.id);
                        }}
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
                        onClick={() => {
                          setLocalFontSize(sz);
                          patchPreferences({ contentFontSize: sz });
                        }}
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
                  <div
                    className="vl-onboarding-segmented"
                    role="group"
                    aria-label={t("settings.general.enterKey")}
                  >
                    <button
                      type="button"
                      aria-pressed={effectiveEnterMode === "enter"}
                      className="vl-onboarding-seg-tab"
                      onClick={() => {
                        setLocalEnterMode("enter");
                        patchPreferences({ enterKeyMode: "enter" });
                      }}
                    >
                      Enter
                    </button>
                    <button
                      type="button"
                      aria-pressed={effectiveEnterMode === "cmd_enter"}
                      className="vl-onboarding-seg-tab"
                      onClick={() => {
                        setLocalEnterMode("cmd_enter");
                        patchPreferences({ enterKeyMode: "cmd_enter" });
                      }}
                    >
                      {formatAcceleratorLabel("CommandOrControl+Enter")}
                    </button>
                  </div>
                </div>
              </div>
            </section>

            <section {...panelProps(3)}>
              <div className="vl-onboarding-head">
                {step === 3 ? (
                  <>
                    <Dialog.Title className="vl-onboarding-title">{t("onboarding.step3Title")}</Dialog.Title>
                    <Dialog.Description className="vl-onboarding-desc">
                      {t("onboarding.step3DescPrefix")}{" "}
                      <kbd className="vl-onboarding-kbd">{loomiShortcutLabel}</kbd>{" "}
                      {t("onboarding.step3DescSuffix")}
                    </Dialog.Description>
                  </>
                ) : (
                  <>
                    <h2 className="vl-onboarding-title">{t("onboarding.step3Title")}</h2>
                    <p className="vl-onboarding-desc">
                      {t("onboarding.step3DescPrefix")}{" "}
                      <kbd className="vl-onboarding-kbd">{loomiShortcutLabel}</kbd>{" "}
                      {t("onboarding.step3DescSuffix")}
                    </p>
                  </>
                )}
              </div>

              <div className="vl-onboarding-group vl-onboarding-loomi-card">
                <div className="vl-onboarding-loomi-stage">
                  <div className="vl-onboarding-loomi-preview">
                    <LoomiAvatar
                      species={appearance.species}
                      palette={appearance.palette}
                      mouth={appearance.mouth}
                      size={52}
                      showShadow={false}
                    />
                    <span className="vl-onboarding-loomi-caption">
                      {currentSpeciesName} · {currentPaletteLabel}
                    </span>
                  </div>

                  <div className="vl-onboarding-loomi-picker">
                    <div
                      className="vl-onboarding-species-grid"
                      role="radiogroup"
                      aria-label={t("onboarding.speciesAria")}
                    >
                      {featuredSpecies.map((sp) => {
                        const active = appearance.species === sp.id;
                        return (
                          <button
                            key={sp.id}
                            type="button"
                            role="radio"
                            aria-checked={active}
                            className={`vl-onboarding-species-btn${active ? " is-active" : ""}`}
                            onClick={() => handlePatchAppearance({ species: sp.id })}
                          >
                            <LoomiAvatar
                              species={sp.id}
                              palette={appearance.palette}
                              mouth={appearance.mouth}
                              size={26}
                              showShadow={false}
                              animated={false}
                            />
                            <span>{getLoomiSpeciesLabel(sp, locale)}</span>
                          </button>
                        );
                      })}
                    </div>

                    <div className="vl-onboarding-loomi-bar">
                      <div
                        className="vl-onboarding-swatches"
                        role="radiogroup"
                        aria-label={t("onboarding.paletteAria")}
                      >
                        {LOOMI_PALETTE_CATALOG.map((pal) => {
                          const palLabel = getLoomiPaletteLabel(pal, locale);
                          return (
                            <button
                              key={pal.id}
                              type="button"
                              role="radio"
                              aria-checked={appearance.palette === pal.id}
                              aria-label={palLabel}
                              title={palLabel}
                              className="vl-onboarding-swatch-btn"
                              onClick={() => handlePatchAppearance({ palette: pal.id })}
                            >
                              <LoomiSwatch palette={pal.id} selected={appearance.palette === pal.id} />
                            </button>
                          );
                        })}
                      </div>

                      <div
                        className="vl-onboarding-segmented"
                        role="group"
                        aria-label={t("onboarding.mouthAria")}
                      >
                        {LOOMI_MOUTH_CATALOG.map((m) => (
                          <button
                            key={m.id}
                            type="button"
                            aria-pressed={appearance.mouth === m.id}
                            className="vl-onboarding-seg-tab"
                            onClick={() => handlePatchAppearance({ mouth: m.id })}
                          >
                            {getLoomiMouthLabel(m, locale)}
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              <div className="vl-onboarding-group">
                <div className="vl-onboarding-row is-compact">
                  <div className="vl-onboarding-row-copy">
                    <div className="vl-onboarding-row-title">{t("onboarding.enableLoomTitle")}</div>
                    <p className="vl-onboarding-row-sub">
                      {preferences?.loomBackgroundDeferred
                        ? t("onboarding.enableLoomDeferred")
                        : t("onboarding.enableLoomDesc")}
                    </p>
                  </div>
                  <Switch.Root
                    className="vl-switch"
                    aria-label={t("onboarding.enableLoomTitle")}
                    checked={enableLoom}
                    disabled={saving || !loaded}
                    onCheckedChange={(checked) => {
                      touchedFieldsRef.current.enableLoom = true;
                      setEnableLoom(checked);
                      if (!checked) setIncludeWorkspaceInLoom(false);
                    }}
                  >
                    <Switch.Thumb className="vl-switch-thumb" />
                  </Switch.Root>
                </div>

                <div className={`vl-onboarding-row is-compact${enableLoom ? "" : " is-disabled"}`}>
                  <div className="vl-onboarding-row-title">{t("onboarding.reminderCadence")}</div>
                  <div className="vl-onboarding-inline-controls">
                    <div
                      className="vl-onboarding-segmented"
                      role="group"
                      aria-label={t("onboarding.reminderCadence")}
                    >
                      <button
                        type="button"
                        aria-pressed={reminderMode === "instant"}
                        className="vl-onboarding-seg-tab"
                        disabled={!enableLoom || saving || !loaded}
                        onClick={() => {
                          touchedFieldsRef.current.reminderMode = true;
                          setReminderMode("instant");
                        }}
                      >
                        {t("onboarding.reminderInstant")}
                      </button>
                      <button
                        type="button"
                        aria-pressed={reminderMode === "digest"}
                        className="vl-onboarding-seg-tab"
                        disabled={!enableLoom || saving || !loaded}
                        onClick={() => {
                          touchedFieldsRef.current.reminderMode = true;
                          setReminderMode("digest");
                        }}
                      >
                        {t("onboarding.reminderDigest")}
                      </button>
                    </div>
                    {reminderMode === "digest" && (
                      <TimePickerPopover
                        ariaLabel={t("onboarding.reminderDigest")}
                        value={digestTime}
                        disabled={!enableLoom || saving || !loaded}
                        onChange={(nextTime) => {
                          touchedFieldsRef.current.digestTime = true;
                          setDigestTime(nextTime);
                        }}
                      />
                    )}
                  </div>
                </div>

                <div className="vl-onboarding-row is-compact">
                  <label htmlFor="vl-onboarding-owner-name" className="vl-onboarding-row-title">
                    {t("onboarding.ownerNameLabel")}{" "}
                    <span className="vl-onboarding-optional">{t("common.optional")}</span>
                  </label>
                  <input
                    id="vl-onboarding-owner-name"
                    type="text"
                    className="vl-onboarding-input is-inline"
                    placeholder={t("onboarding.ownerNamePlaceholder")}
                    value={ownerName}
                    disabled={saving || !loaded}
                    onChange={(e) => {
                      touchedFieldsRef.current.ownerName = true;
                      setOwnerName(e.target.value);
                    }}
                  />
                </div>
              </div>
            </section>
          </div>

          {error && (
            <div role="alert" className="error-banner">
              {error}
            </div>
          )}

          <div className="vl-onboarding-footer">
            {step === 1 ? (
              <span className="vl-onboarding-footer-hint">
                {readyProviders.length > 0 ? t("onboarding.footerReadyHint") : t("onboarding.footerSkipHint")}
              </span>
            ) : (
              <button
                type="button"
                className="vl-modal-pill-btn vl-onboarding-nav-btn"
                disabled={saving}
                onClick={() => setStep((s) => (s === 3 ? 2 : 1))}
              >
                {t("common.back")}
              </button>
            )}

            <div className="vl-onboarding-footer-actions">
              {step === 1 && (
                <button
                  type="button"
                  className="vl-modal-pill-btn is-primary vl-onboarding-nav-btn"
                  disabled={saving}
                  onClick={() => setStep(2)}
                >
                  <span>
                    {readyProviders.length > 0
                      ? t("onboarding.step1NextReady")
                      : t("onboarding.step1NextSkip")}
                  </span>
                  <ArrowRight size={14} />
                </button>
              )}
              {step === 2 && (
                <button
                  type="button"
                  className="vl-modal-pill-btn is-primary vl-onboarding-nav-btn"
                  onClick={() => setStep(3)}
                >
                  <span>
                    {activeProject ? t("onboarding.step2NextReady") : t("onboarding.step2NextLater")}
                  </span>
                  <ArrowRight size={14} />
                </button>
              )}
              {step === 3 && (
                <>
                  {enableLoom && (
                    <button
                      type="button"
                      className="vl-modal-pill-btn vl-onboarding-nav-btn"
                      disabled={saving}
                      onClick={() => void handleFinish({ openLoomiAfter: false })}
                    >
                      {t("onboarding.goToChatFirst")}
                    </button>
                  )}
                  <button
                    type="button"
                    className="vl-modal-pill-btn is-primary vl-onboarding-nav-btn"
                    disabled={saving}
                    onClick={() => void handleFinish({ openLoomiAfter: enableLoom })}
                  >
                    {activeProject ? <UserCheck size={14} /> : <Sparkles size={14} />}
                    <span>
                      {saving
                        ? t("onboarding.saving")
                        : enableLoom
                          ? t("onboarding.greetLoomi")
                          : t("onboarding.finishAndStart")}
                    </span>
                  </button>
                </>
              )}
            </div>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
