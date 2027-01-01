import * as Switch from "@radix-ui/react-switch";
import type {
  ApiProviderProfile,
  AppPreferences,
  AppPreferencesPatch,
  ProviderConfigState,
  ProviderId,
  ProviderInfo,
} from "@veloom/shared";
import { thoughtLevelsForModel } from "@veloom/shared/CoreTypes.js";
import type { I18nKey } from "@veloom/shared/I18n.js";
import { isPrivacyModeEnabled } from "@veloom/shared/PrivacyRouting.js";
import { ArrowUpRight, ChevronRight, RotateCcw } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { formatIpcError } from "../app/ErrorMessages.js";
import { useT } from "../app/UseLocale.js";
import { Select } from "../primitives/Index.js";
import { tryGetVeloomClient } from "../services/VeloomClient.js";
import { useDebouncedAutoSave } from "./AutoSaveRegistry.js";
import { confirmAction } from "./ConfirmDialog.js";
import type { ProvidersSubTab } from "./SettingsProvidersSection.js";

const INSTRUCTION_PRESET_SPECS: ReadonlyArray<{ id: string; labelKey: I18nKey; textKey: I18nKey }> = [
  { id: "office", labelKey: "sc.chat.presetOfficeLabel", textKey: "sc.chat.presetOfficeText" },
  { id: "dev", labelKey: "sc.chat.presetDevLabel", textKey: "sc.chat.presetDevText" },
  { id: "bilingual", labelKey: "sc.chat.presetBilingualLabel", textKey: "sc.chat.presetBilingualText" },
];

interface SettingsChatAgentSectionProps {
  preferences: AppPreferences;
  providers: ProviderInfo[];
  onUpdatePreferences: (patch: AppPreferencesPatch) => Promise<AppPreferences | void>;
  onOpenProviders?: (tab?: ProvidersSubTab) => void;
  onNotice?: (message: string | null) => void;
}

export function SettingsChatAgentSection({
  preferences,
  providers,
  onUpdatePreferences,
  onOpenProviders,
  onNotice,
}: SettingsChatAgentSectionProps) {
  const { t } = useT();
  const agent = preferences.agent ?? {
    customInstructions: "",
    autoCompactEnabled: true,
    autoCompactThresholdPercent: 80,
    autoCompactKeepRecentMessages: 6,
    maxToolRounds: 12,
    postChatAutoDistill: true,
    loomAutoCycleEnabled: true,
    defaultTodoDomain: "work" as const,
  };

  const agentRuntime = preferences.agentRuntime ?? {
    busyEnterBehavior: "steer" as const,
    maxParallelToolCalls: 6,
    subagentMaxConcurrent: 4,
  };
  const busyEnterBehavior = agentRuntime.busyEnterBehavior === "queue" ? "queue" : "steer";
  const maxParallelToolCalls = agentRuntime.maxParallelToolCalls ?? 6;
  const subagentMaxConcurrent = agentRuntime.subagentMaxConcurrent ?? 4;

  const visibleProviders = providers.filter((p) => !p.hidden);
  const readyProviders = visibleProviders.filter((p) => p.ready);
  const targetProviderId = preferences.defaultProviderId ?? readyProviders[0]?.id ?? null;

  const [defaultProviderCfg, setDefaultProviderCfg] = useState<ProviderConfigState | null>(null);
  const [loadingDefaultCfg, setLoadingDefaultCfg] = useState(false);
  const privacyModeEnabled = isPrivacyModeEnabled(preferences);
  const privacyProviderId = preferences.privacyProviderId ?? null;
  const [privacyProviderCfg, setPrivacyProviderCfg] = useState<ProviderConfigState | null>(null);
  const [loadingPrivacyCfg, setLoadingPrivacyCfg] = useState(false);
  const [apiProfiles, setApiProfiles] = useState<ApiProviderProfile[]>([]);
  const [instructions, setInstructions] = useState(agent.customInstructions);
  const [lastSavedInstructions, setLastSavedInstructions] = useState(agent.customInstructions);
  const instructionsRef = useRef(instructions);
  instructionsRef.current = instructions;
  const lastSavedInstructionsRef = useRef(agent.customInstructions);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const defaultThoughtLevels = thoughtLevelsForModel(defaultProviderCfg, preferences.defaultModelId);
  const privacyThoughtLevels = thoughtLevelsForModel(privacyProviderCfg, preferences.privacyModelId ?? null);

  useEffect(() => {
    const incoming = agent.customInstructions;
    if (
      instructionsRef.current === lastSavedInstructionsRef.current ||
      incoming === instructionsRef.current
    ) {
      lastSavedInstructionsRef.current = incoming;
      setLastSavedInstructions(incoming);
      if (instructionsRef.current !== incoming) {
        instructionsRef.current = incoming;
        setInstructions(incoming);
      }
    }
  }, [agent.customInstructions]);

  const lastProvidersRef = useRef(providers);

  useEffect(() => {
    lastProvidersRef.current = providers;
    const getConfig = tryGetVeloomClient()?.providers?.getConfig;
    if (!targetProviderId || typeof getConfig !== "function") {
      setDefaultProviderCfg(null);
      setLoadingDefaultCfg(false);
      return;
    }
    let cancelled = false;
    setDefaultProviderCfg(null);
    setLoadingDefaultCfg(true);
    void getConfig(targetProviderId, null)
      .then((cfg) => {
        if (!cancelled) setDefaultProviderCfg(cfg);
      })
      .catch(() => {
        if (!cancelled) setDefaultProviderCfg(null);
      })
      .finally(() => {
        if (!cancelled) setLoadingDefaultCfg(false);
      });
    return () => {
      cancelled = true;
    };
  }, [targetProviderId, providers]);

  const privacyProviderReady = Boolean(
    privacyProviderId && visibleProviders.some((p) => p.id === privacyProviderId && p.ready)
  );
  useEffect(() => {
    const getConfig = tryGetVeloomClient()?.providers?.getConfig;
    if (!privacyProviderId || !privacyProviderReady || typeof getConfig !== "function") {
      setPrivacyProviderCfg(null);
      setLoadingPrivacyCfg(false);
      return;
    }
    let cancelled = false;
    setPrivacyProviderCfg(null);
    setLoadingPrivacyCfg(true);
    void getConfig(privacyProviderId, null)
      .then((cfg) => {
        if (!cancelled) setPrivacyProviderCfg(cfg);
      })
      .catch(() => {
        if (!cancelled) setPrivacyProviderCfg(null);
      })
      .finally(() => {
        if (!cancelled) setLoadingPrivacyCfg(false);
      });
    return () => {
      cancelled = true;
    };
  }, [privacyProviderId, privacyProviderReady]);

  useEffect(() => {
    lastProvidersRef.current = providers;
    const listApiProfiles = tryGetVeloomClient()?.providers?.listApiProfiles;
    if (typeof listApiProfiles !== "function") return;
    let active = true;
    void listApiProfiles()
      .then((list) => {
        if (active) setApiProfiles(list);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [providers]);

  const instructionsDirty = instructions !== lastSavedInstructions;

  const { flushNow: flushInstructions } = useDebouncedAutoSave({
    dirty: instructionsDirty,
    changeKey: instructions,
    isDirty: () => instructionsRef.current !== lastSavedInstructionsRef.current,
    getChangeKey: () => instructionsRef.current,
    delayMs: 700,
    scope: "settings",
    onSave: async () => {
      const nextValue = instructionsRef.current;
      await onUpdatePreferences({ agent: { customInstructions: nextValue } });
      lastSavedInstructionsRef.current = nextValue;
      if (mountedRef.current) setLastSavedInstructions(nextValue);
    },
    onError: (err) => {
      if (mountedRef.current) onNotice?.(formatIpcError(err, t("error.saveFailed")));
    },
  });

  async function applyInstructionImmediately(nextText: string, noticeMessage: string) {
    if (instructionsRef.current.trim() && instructionsRef.current.trim() !== nextText.trim()) {
      const ok = await confirmAction({
        title: t(nextText.trim() ? "sc.chat.overwriteInstTitle" : "sc.chat.clearInstTitle"),
        description: t("sc.chat.overwriteInstDesc"),
        confirmLabel: t(nextText.trim() ? "common.confirm" : "sc.chat.clear"),
        tone: "danger",
      });
      if (!ok) return;
    }
    instructionsRef.current = nextText;
    setInstructions(nextText);
    const saved = await flushInstructions();
    if (saved && mountedRef.current) onNotice?.(noticeMessage);
  }

  const enabledApiProfiles = apiProfiles.filter((p) => p.enabled);
  const instructionPresets = INSTRUCTION_PRESET_SPECS.map((spec) => ({
    id: spec.id,
    label: t(spec.labelKey),
    text: t(spec.textKey),
  }));
  const matchedPreset = instructionPresets.find((p) => p.text === instructions.trim());
  const instructionSummary = instructions.trim()
    ? matchedPreset
      ? t("sc.chat.instSummaryPreset", { label: matchedPreset.label, count: instructions.length })
      : t("sc.chat.instSummaryCustom", { count: instructions.length })
    : t("sc.chat.instSummaryEmpty");

  const advancedSummary = agent.autoCompactEnabled
    ? t("sc.chat.advSummaryOn", {
        pct: agent.autoCompactThresholdPercent,
        keep: agent.autoCompactKeepRecentMessages,
        rounds: agent.maxToolRounds,
      })
    : t("sc.chat.advSummaryOff", { rounds: agent.maxToolRounds });

  return (
    <div className="vl-settings-stack">
      <header className="vl-settings-page-head">
        <h2>{t("settings.section.chat")}</h2>
      </header>

      <section className="vl-settings-section">
        <header>
          <h3>{t("settings.chat.defaultModelGroup")}</h3>
          {onOpenProviders && (
            <button type="button" className="vl-modal-text-btn" onClick={() => onOpenProviders()}>
              <span>{t("settings.loomi.manageChannels")}</span>
              <ArrowUpRight size={12} />
            </button>
          )}
        </header>

        <div className="vl-settings-list">
          {readyProviders.length === 0 && onOpenProviders && (
            <div className="vl-settings-row">
              <div>
                <div className="vl-setting-label">{t("sc.chat.noReadyTitle")}</div>
                <p>{t("sc.chat.noReadyDesc")}</p>
              </div>
              <button
                type="button"
                className="vl-modal-pill-btn is-primary"
                onClick={() => onOpenProviders("api")}
              >
                <span>{t("sc.chat.goConfigure")}</span>
              </button>
            </div>
          )}

          <div className="vl-settings-row" data-setting-id="chat-default-model">
            <div>
              <div className="vl-setting-label">{t("settings.chat.defaultEngineLabel")}</div>
              <p>{t("sc.chat.defaultEngineDesc")}</p>
            </div>
            <Select
              className="vl-settings-select"
              aria-label={t("settings.chat.defaultEngineLabel")}
              value={preferences.defaultProviderId ?? ""}
              onChange={(e) => {
                const nextId = (e.target.value || null) as ProviderId | null;
                void onUpdatePreferences({
                  defaultProviderId: nextId,
                  defaultModelId: null,
                  defaultThoughtLevel: null,
                });
              }}
            >
              <option value="">{t("sc.chat.autoFirstReady")}</option>
              {preferences.defaultProviderId &&
                !visibleProviders.some((p) => p.id === preferences.defaultProviderId) && (
                  <option value={preferences.defaultProviderId} disabled>
                    {t("sc.chat.providerUnavailable", { id: preferences.defaultProviderId })}
                  </option>
                )}
              {visibleProviders.map((p) => (
                <option key={p.id} value={p.id} disabled={!p.ready}>
                  {t("sc.chat.providerOption", {
                    label: p.label,
                    kind: p.kind === "api" ? t("sc.chat.directApi") : p.vendor,
                    status: p.credentialsUnavailable
                      ? t("sc.chat.statusMissingKey")
                      : p.ready
                        ? ""
                        : t("sc.chat.statusNotReady"),
                  })}
                </option>
              ))}
            </Select>
          </div>

          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">{t("settings.chat.defaultModelLabel")}</div>
              <p>
                {loadingDefaultCfg
                  ? t("sc.chat.loadingModels")
                  : defaultProviderCfg?.models?.length
                    ? t("sc.chat.foundModels", { count: defaultProviderCfg.models.length })
                    : t("sc.chat.followEngineDefault")}
              </p>
            </div>
            <Select
              className="vl-settings-select"
              aria-label={t("settings.chat.defaultModelLabel")}
              disabled={loadingDefaultCfg || !defaultProviderCfg?.models?.length}
              value={preferences.defaultModelId ?? ""}
              onChange={(e) => {
                const nextModelId = e.target.value || null;
                const nextLevels = thoughtLevelsForModel(defaultProviderCfg, nextModelId);
                const keepThoughtLevel =
                  preferences.defaultThoughtLevel &&
                  nextLevels.some((lvl) => lvl.value === preferences.defaultThoughtLevel);
                void onUpdatePreferences({
                  defaultModelId: nextModelId,
                  ...(preferences.defaultThoughtLevel && !keepThoughtLevel
                    ? { defaultThoughtLevel: null }
                    : {}),
                });
              }}
            >
              <option value="">
                {defaultProviderCfg?.currentModelId
                  ? t("sc.chat.followEngineCurrent", { model: defaultProviderCfg.currentModelId })
                  : t("sc.chat.useEngineDefault")}
              </option>
              {preferences.defaultModelId &&
                !defaultProviderCfg?.models?.some((m) => m.value === preferences.defaultModelId) && (
                  <option value={preferences.defaultModelId} disabled>
                    {loadingDefaultCfg
                      ? t("sc.chat.modelLoading", { id: preferences.defaultModelId })
                      : t("sc.chat.modelUnlisted", { id: preferences.defaultModelId })}
                  </option>
                )}
              {(defaultProviderCfg?.models ?? []).map((m) => (
                <option key={m.value} value={m.value}>
                  {m.name}
                </option>
              ))}
            </Select>
          </div>

          {defaultThoughtLevels.length > 0 && (
            <div className="vl-settings-row">
              <div>
                <div className="vl-setting-label">{t("settings.chat.defaultThoughtLabel")}</div>
              </div>
              <Select
                className="vl-settings-select"
                aria-label={t("settings.chat.defaultThoughtLabel")}
                value={preferences.defaultThoughtLevel ?? ""}
                onChange={(e) => void onUpdatePreferences({ defaultThoughtLevel: e.target.value || null })}
              >
                <option value="">{t("sc.chat.useDefaultThought")}</option>
                {defaultThoughtLevels.map((lvl) => (
                  <option key={lvl.value} value={lvl.value}>
                    {lvl.name}
                  </option>
                ))}
              </Select>
            </div>
          )}

          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">{t("sc.chat.codexIsolationLabel")}</div>
              <p>{t("sc.chat.codexIsolationDesc")}</p>
            </div>
            <Switch.Root
              className="switch-root"
              aria-label={t("sc.chat.codexIsolationLabel")}
              checked={preferences.codexSessionIsolation !== false}
              onCheckedChange={(codexSessionIsolation) => void onUpdatePreferences({ codexSessionIsolation })}
            >
              <Switch.Thumb className="switch-thumb" />
            </Switch.Root>
          </div>
          <details className="vl-settings-disclosure" data-setting-id="chat-instructions">
            <summary>
              <div className="vl-disclosure-summary-copy">
                <span className="vl-setting-label">{t("settings.chat.instructionsLabel")}</span>
                <span className="vl-disclosure-summary-sub">{instructionSummary}</span>
              </div>
              <ChevronRight size={14} />
            </summary>
            <div className="vl-disclosure-body vl-disclosure-stack">
              <div className="vl-settings-preset-chips">
                {instructionPresets.map((preset) => {
                  const isActive = instructions.trim() === preset.text;
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      className={`vl-modal-pill-btn${isActive ? " is-active" : ""}`}
                      onClick={() => {
                        void applyInstructionImmediately(
                          preset.text,
                          t("sc.chat.presetAppliedNotice", { label: preset.label })
                        );
                      }}
                    >
                      {preset.label}
                    </button>
                  );
                })}
                {instructions.trim() && (
                  <button
                    type="button"
                    className="vl-modal-text-btn"
                    onClick={() => {
                      void applyInstructionImmediately("", t("sc.chat.instClearedNotice"));
                    }}
                  >
                    <RotateCcw size={12} />
                    <span>{t("sc.chat.clear")}</span>
                  </button>
                )}
              </div>
              <textarea
                className="text-input vl-settings-textarea"
                rows={4}
                aria-label={t("settings.chat.instructionsLabel")}
                placeholder={t("sc.chat.instPlaceholder")}
                value={instructions}
                onChange={(e) => {
                  const next = e.target.value;
                  instructionsRef.current = next;
                  setInstructions(next);
                }}
                onBlur={() => void flushInstructions()}
              />
              <div className="vl-settings-inline-hint">
                <span>{t("sc.chat.instCharCount", { count: instructions.length })}</span>
                <span>{instructionsDirty ? t("sc.chat.autoSaving") : t("sc.chat.autoSaved")}</span>
              </div>
            </div>
          </details>
        </div>
      </section>

      <section className="vl-settings-section" data-setting-id="chat-privacy">
        <header>
          <h3>{t("sc.chat.privacyGroupTitle")}</h3>
        </header>
        <div className="vl-settings-list">
          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">{t("sc.chat.privacyModeLabel")}</div>
              <p>{t("sc.chat.privacyModeDesc")}</p>
            </div>
            <Switch.Root
              className="switch-root"
              aria-label={t("sc.chat.privacyModeLabel")}
              checked={privacyModeEnabled}
              onCheckedChange={(checked) => void onUpdatePreferences({ privacyModeEnabled: checked })}
            >
              <Switch.Thumb className="switch-thumb" />
            </Switch.Root>
          </div>

          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">{t("sc.chat.privacyEngineLabel")}</div>
              <p>{privacyModeEnabled ? t("sc.chat.privacyEngineDesc") : t("sc.chat.privacyDisabledHint")}</p>
            </div>
            <Select
              className="vl-settings-select"
              aria-label={t("sc.chat.privacyEngineLabel")}
              disabled={!privacyModeEnabled}
              value={preferences.privacyProviderId ?? ""}
              onChange={(e) => {
                const nextId = (e.target.value || null) as ProviderId | null;
                void onUpdatePreferences({
                  privacyProviderId: nextId,
                  privacyModelId: null,
                  privacyThoughtLevel: null,
                });
              }}
            >
              <option value="">{t("sc.chat.privacyEngineNone")}</option>
              {preferences.privacyProviderId &&
                !visibleProviders.some((p) => p.id === preferences.privacyProviderId) && (
                  <option value={preferences.privacyProviderId} disabled>
                    {t("sc.chat.providerUnavailable", { id: preferences.privacyProviderId })}
                  </option>
                )}
              {visibleProviders.map((p) => {
                const isCloudAcp = p.kind !== "api";
                return (
                  <option key={p.id} value={p.id} disabled={!p.ready || isCloudAcp}>
                    {t("sc.chat.providerOption", {
                      label: p.label,
                      kind: p.kind === "api" ? t("sc.chat.directApi") : p.vendor,
                      status: isCloudAcp
                        ? t("sc.chat.statusCloudAcpUnsafe")
                        : p.credentialsUnavailable
                          ? t("sc.chat.statusMissingKey")
                          : p.ready
                            ? ""
                            : t("sc.chat.statusNotReady"),
                    })}
                  </option>
                );
              })}
            </Select>
          </div>

          {privacyModeEnabled && privacyProviderId && (
            <div className="vl-settings-row">
              <div>
                <div className="vl-setting-label">{t("sc.chat.privacyModelLabel")}</div>
                <p>
                  {loadingPrivacyCfg
                    ? t("sc.chat.loadingModels")
                    : privacyProviderCfg?.models?.length
                      ? t("sc.chat.foundModels", { count: privacyProviderCfg.models.length })
                      : t("sc.chat.followEngineDefault")}
                </p>
              </div>
              <Select
                className="vl-settings-select"
                aria-label={t("sc.chat.privacyModelLabel")}
                disabled={loadingPrivacyCfg || !privacyProviderCfg?.models?.length}
                value={preferences.privacyModelId ?? ""}
                onChange={(e) => {
                  const nextModelId = e.target.value || null;
                  const nextLevels = thoughtLevelsForModel(privacyProviderCfg, nextModelId);
                  const keepThoughtLevel =
                    preferences.privacyThoughtLevel &&
                    nextLevels.some((lvl) => lvl.value === preferences.privacyThoughtLevel);
                  void onUpdatePreferences({
                    privacyModelId: nextModelId,
                    ...(preferences.privacyThoughtLevel && !keepThoughtLevel
                      ? { privacyThoughtLevel: null }
                      : {}),
                  });
                }}
              >
                <option value="">
                  {privacyProviderCfg?.currentModelId
                    ? t("sc.chat.followEngineCurrent", { model: privacyProviderCfg.currentModelId })
                    : t("sc.chat.useEngineDefault")}
                </option>
                {preferences.privacyModelId &&
                  !privacyProviderCfg?.models?.some((m) => m.value === preferences.privacyModelId) && (
                    <option value={preferences.privacyModelId} disabled>
                      {loadingPrivacyCfg
                        ? t("sc.chat.modelLoading", { id: preferences.privacyModelId })
                        : t("sc.chat.modelUnlisted", { id: preferences.privacyModelId })}
                    </option>
                  )}
                {(privacyProviderCfg?.models ?? []).map((m) => (
                  <option key={m.value} value={m.value}>
                    {m.name}
                  </option>
                ))}
              </Select>
            </div>
          )}

          {privacyModeEnabled && privacyProviderId && privacyThoughtLevels.length > 0 && (
            <div className="vl-settings-row">
              <div>
                <div className="vl-setting-label">{t("sc.chat.privacyThoughtLabel")}</div>
              </div>
              <Select
                className="vl-settings-select"
                aria-label={t("sc.chat.privacyThoughtLabel")}
                value={preferences.privacyThoughtLevel ?? ""}
                onChange={(e) => void onUpdatePreferences({ privacyThoughtLevel: e.target.value || null })}
              >
                <option value="">{t("sc.chat.useDefaultThought")}</option>
                {privacyThoughtLevels.map((lvl) => (
                  <option key={lvl.value} value={lvl.value}>
                    {lvl.name}
                  </option>
                ))}
              </Select>
            </div>
          )}
        </div>
      </section>

      <section className="vl-settings-section">
        <header>
          <h3>{t("aw.settings.groupTitle")}</h3>
        </header>
        <div className="vl-settings-list">
          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">{t("aw.settings.busyEnterLabel")}</div>
              <p>{t("aw.settings.busyEnterDesc")}</p>
            </div>
            <div className="vl-segmented" role="tablist" aria-label={t("aw.settings.busyEnterLabel")}>
              {(["steer", "queue"] as const).map((behavior) => (
                <button
                  key={behavior}
                  type="button"
                  role="tab"
                  aria-selected={busyEnterBehavior === behavior}
                  className="vl-segmented-tab"
                  onClick={() => void onUpdatePreferences({ agentRuntime: { busyEnterBehavior: behavior } })}
                >
                  <span>{t(behavior === "steer" ? "aw.settings.busySteer" : "aw.settings.busyQueue")}</span>
                </button>
              ))}
            </div>
          </div>

          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">{t("aw.settings.maxParallelLabel")}</div>
              <p>{t("aw.settings.maxParallelDesc")}</p>
            </div>
            <div className="vl-segmented" role="tablist" aria-label={t("aw.settings.maxParallelLabel")}>
              {([2, 4, 6, 8] as const).map((count) => (
                <button
                  key={count}
                  type="button"
                  role="tab"
                  aria-selected={maxParallelToolCalls === count}
                  className="vl-segmented-tab"
                  onClick={() => void onUpdatePreferences({ agentRuntime: { maxParallelToolCalls: count } })}
                >
                  <span>{t("aw.settings.parallelCount", { count })}</span>
                </button>
              ))}
            </div>
          </div>

          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">{t("ac.settings.subagentMaxConcurrentLabel")}</div>
              <p>{t("ac.settings.subagentMaxConcurrentDesc")}</p>
            </div>
            <div
              className="vl-segmented"
              role="tablist"
              aria-label={t("ac.settings.subagentMaxConcurrentLabel")}
            >
              {([2, 4, 6, 8] as const).map((count) => (
                <button
                  key={count}
                  type="button"
                  role="tab"
                  aria-selected={subagentMaxConcurrent === count}
                  className="vl-segmented-tab"
                  onClick={() => void onUpdatePreferences({ agentRuntime: { subagentMaxConcurrent: count } })}
                >
                  <span>{t("ac.settings.subagentConcurrentCount", { count })}</span>
                </button>
              ))}
            </div>
          </div>
        </div>
      </section>

      <section className="vl-settings-section">
        <div className="vl-settings-list">
          <details className="vl-settings-disclosure" data-setting-id="chat-compact">
            <summary>
              <div className="vl-disclosure-summary-copy">
                <span className="vl-setting-label">{t("settings.chat.contextLabel")}</span>
                <span className="vl-disclosure-summary-sub">{advancedSummary}</span>
              </div>
              <span className="pill-tag">{t("sc.chat.advancedBadge")}</span>
              <ChevronRight size={14} />
            </summary>
            <div className="vl-disclosure-rows">
              <div className="vl-settings-row">
                <div>
                  <div className="vl-setting-label">{t("sc.chat.autoCompactLabel")}</div>
                  <p>{t("sc.chat.autoCompactDesc")}</p>
                </div>
                <Switch.Root
                  className="switch-root"
                  aria-label={t("sc.chat.autoCompactLabel")}
                  checked={agent.autoCompactEnabled}
                  onCheckedChange={(checked) =>
                    void onUpdatePreferences({ agent: { autoCompactEnabled: checked } })
                  }
                >
                  <Switch.Thumb className="switch-thumb" />
                </Switch.Root>
              </div>

              {agent.autoCompactEnabled && (
                <>
                  <div className="vl-settings-row">
                    <div>
                      <div className="vl-setting-label">{t("sc.chat.compactThresholdLabel")}</div>
                      <p>{t("sc.chat.compactThresholdDesc")}</p>
                    </div>
                    <div
                      className="vl-segmented"
                      role="tablist"
                      aria-label={t("sc.chat.compactThresholdLabel")}
                    >
                      {[65, 75, 80, 90].map((pct) => (
                        <button
                          key={pct}
                          type="button"
                          role="tab"
                          aria-selected={agent.autoCompactThresholdPercent === pct}
                          className="vl-segmented-tab"
                          onClick={() =>
                            void onUpdatePreferences({ agent: { autoCompactThresholdPercent: pct } })
                          }
                        >
                          <span>{pct}%</span>
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="vl-settings-row">
                    <div>
                      <div className="vl-setting-label">{t("sc.chat.keepRecentLabel")}</div>
                      <p>{t("sc.chat.keepRecentDesc")}</p>
                    </div>
                    <div className="vl-segmented" role="tablist" aria-label={t("sc.chat.keepRecentAria")}>
                      {[4, 6, 8, 12].map((count) => (
                        <button
                          key={count}
                          type="button"
                          role="tab"
                          aria-selected={agent.autoCompactKeepRecentMessages === count}
                          className="vl-segmented-tab"
                          onClick={() =>
                            void onUpdatePreferences({ agent: { autoCompactKeepRecentMessages: count } })
                          }
                        >
                          <span>{t("sc.chat.messageCount", { count })}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                </>
              )}

              <div className="vl-settings-row">
                <div>
                  <div className="vl-setting-label">{t("sc.chat.summaryModelLabel")}</div>
                  <p>
                    {t("sc.chat.summaryModelDescBefore")}
                    <code>/compact</code>
                    {t("sc.chat.summaryModelDescAfter")}
                  </p>
                </div>
                <div className="vl-settings-select-col">
                  <Select
                    className="vl-settings-select"
                    aria-label={t("sc.chat.summaryEngineAria")}
                    value={preferences.summaryProviderId ?? ""}
                    onChange={(e) =>
                      void onUpdatePreferences({
                        summaryProviderId: (e.target.value || null) as ProviderId | null,
                        summaryModelId: null,
                      })
                    }
                  >
                    <option value="">{t("sc.chat.followChatModel")}</option>
                    {preferences.summaryProviderId &&
                      !enabledApiProfiles.some((p) => `api:${p.id}` === preferences.summaryProviderId) && (
                        <option value={preferences.summaryProviderId} disabled>
                          {t("sc.chat.providerUnavailable", { id: preferences.summaryProviderId })}
                        </option>
                      )}
                    {enabledApiProfiles.map((p) => (
                      <option key={p.id} value={`api:${p.id}`} disabled={p.credentialsUnavailable}>
                        {t("sc.chat.summaryApiOption", {
                          name: p.name,
                          status: p.credentialsUnavailable ? t("sc.chat.statusMissingKey") : "",
                        })}
                      </option>
                    ))}
                  </Select>
                  {(() => {
                    const sid = preferences.summaryProviderId;
                    const matchedProfile = sid?.startsWith("api:")
                      ? enabledApiProfiles.find((p) => `api:${p.id}` === sid)
                      : null;
                    if (
                      !matchedProfile ||
                      matchedProfile.credentialsUnavailable ||
                      matchedProfile.models.length === 0
                    )
                      return null;
                    return (
                      <Select
                        className="vl-settings-select"
                        aria-label={t("sc.chat.summaryModelAria")}
                        value={preferences.summaryModelId ?? ""}
                        onChange={(e) => void onUpdatePreferences({ summaryModelId: e.target.value || null })}
                      >
                        <option value="">
                          {t("sc.chat.useChannelDefaultModel", { model: matchedProfile.defaultModel })}
                        </option>
                        {matchedProfile.models.map((m) => (
                          <option key={m} value={m}>
                            {m}
                          </option>
                        ))}
                      </Select>
                    );
                  })()}
                </div>
              </div>

              <div className="vl-settings-row">
                <div>
                  <div className="vl-setting-label">{t("sc.chat.maxRoundsLabel")}</div>
                  <p>{t("sc.chat.maxRoundsDesc")}</p>
                </div>
                <div className="vl-segmented" role="tablist" aria-label={t("sc.chat.maxRoundsLabel")}>
                  {[6, 12, 20, 30].map((rounds) => (
                    <button
                      key={rounds}
                      type="button"
                      role="tab"
                      aria-selected={agent.maxToolRounds === rounds}
                      className="vl-segmented-tab"
                      onClick={() => void onUpdatePreferences({ agent: { maxToolRounds: rounds } })}
                    >
                      <span>{t("sc.chat.roundsCount", { count: rounds })}</span>
                    </button>
                  ))}
                </div>
              </div>
            </div>
          </details>
        </div>
      </section>
    </div>
  );
}
