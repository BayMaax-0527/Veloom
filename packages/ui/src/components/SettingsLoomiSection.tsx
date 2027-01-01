import * as Switch from "@radix-ui/react-switch";
import {
  getLoomiDisplayName,
  type AppPreferences,
  type AppPreferencesPatch,
  normalizeLoomiAppearance,
  type ProviderInfo,
} from "@veloom/shared";
import { ArrowUpRight, ChevronRight } from "lucide-react";
import { useEffect, useState } from "react";
import type { CoreState } from "@veloom/shared/LoomCoreTypes.js";
import { formatIpcError } from "../app/ErrorMessages.js";
import { useT } from "../app/UseLocale.js";
import { tryGetVeloomClient } from "../services/VeloomClient.js";
import { CoreSettingsModels } from "./CoreSettingsModels.js";
import { included } from "./CoreSettingsScope.js";
import { LoomiAppearancePicker } from "./LoomiAppearancePicker.js";
import { LoomiAvatar, LoomiSwatch } from "./LoomiAvatar.js";
import { consumeExpandLoomiMemorySection, subscribeExpandLoomiMemorySection } from "./LoomiMemoryEvents.js";
import { getLoomiPaletteLabel, LOOMI_PALETTE_CATALOG } from "./LoomiCatalog.js";
import { LoomiMemoryPanel } from "./LoomiMemoryPanel.js";
import { LoomiShortcut } from "./LoomiShortcut.js";
import {
  canConfigureLoomi,
  LoomiBackground,
  LoomiCadenceRows,
  LoomiReminderRows,
  type LoomiSettings,
  LoomiUnavailable,
} from "./SettingsLoomiControls.js";
import { SettingsLoomiReaders } from "./SettingsLoomiReaders.js";
import { SettingsLoomiScopeSections } from "./SettingsLoomiScopeSections.js";

interface SettingsLoomiSectionProps {
  loomi?: LoomiSettings;
  loomState?: CoreState | null;
  preferences: AppPreferences;
  onUpdatePreferences: (patch: AppPreferencesPatch) => Promise<AppPreferences | void>;
  onOpenLoomiScope?: () => void;
  onNotice: (message: string | null) => void;
}

export function SettingsLoomiSection({
  loomi,
  loomState = null,
  preferences,
  onUpdatePreferences: updatePreferences,
  onOpenLoomiScope,
  onNotice,
}: SettingsLoomiSectionProps) {
  const { locale, t } = useT();
  const [togglingEnabled, setTogglingEnabled] = useState(false);
  const [memoryDisclosureOpen, setMemoryDisclosureOpen] = useState(false);

  useEffect(() => {
    if (consumeExpandLoomiMemorySection()) {
      setMemoryDisclosureOpen(true);
    }
    return subscribeExpandLoomiMemorySection(() => {
      setMemoryDisclosureOpen(true);
    });
  }, []);

  const appearance = normalizeLoomiAppearance(preferences.loomiAppearance);
  const loomiName = getLoomiDisplayName(appearance);
  const options = loomi?.options;
  const loomiEnabled = Boolean(options?.enabled);
  const authorizedSourceCount = options
    ? (options.sources ?? []).filter((s) => included(options.selection, s)).length
    : 0;

  async function handleToggleEnabled(next: boolean) {
    const veloom = tryGetVeloomClient();
    if (togglingEnabled || !options || !veloom) return;
    setTogglingEnabled(true);
    try {
      await veloom.loom2.core.setEnabled(next);
      await loomi?.refresh?.();
      onNotice(
        next ? t("sc.loomi.enabledNotice", { loomiName }) : t("sc.loomi.disabledNotice", { loomiName })
      );
    } catch (error) {
      onNotice(formatIpcError(error, t("sc.loomi.toggleFailed", { loomiName })));
    } finally {
      setTogglingEnabled(false);
    }
  }

  return (
    <div className="vl-settings-stack">
      <header className="vl-settings-page-head">
        <h2>
          {loomiName} · {t("settings.section.loomiOverview")}
        </h2>
      </header>

      <section className="vl-settings-section">
        <div className="vl-settings-list">
          <div className="vl-settings-row vl-loomi-hero-row" data-setting-id="loomi-status">
            <div className="vl-loomi-hero-lead">
              <div className="vl-loomi-hero-avatar">
                <LoomiAvatar appearance={appearance} size={40} showShadow={false} />
              </div>
              <div className="vl-loomi-hero-copy">
                <div className="vl-setting-label vl-loomi-hero-title">
                  <span>{t("settings.loomi.assistantTitle", { loomiName })}</span>
                  <span className={`vl-settings-status-pill${loomiEnabled ? " is-ok" : ""}`}>
                    {options ? (loomiEnabled ? t("common.running") : t("common.disabled")) : "…"}
                  </span>
                </div>
                <p>
                  {options
                    ? loomiEnabled
                      ? t("sc.loomi.authorizedSummary", { count: authorizedSourceCount })
                      : t("sc.loomi.disabledSummary")
                    : t("sc.loomi.loadingStatus", { loomiName })}
                </p>
              </div>
            </div>
            <div className="vl-loomi-hero-actions">
              {onOpenLoomiScope && (
                <button type="button" className="vl-modal-pill-btn" onClick={onOpenLoomiScope}>
                  <span>{t("settings.loomi.openScope")}</span>
                  <ArrowUpRight size={13} />
                </button>
              )}
              <Switch.Root
                className="switch-root"
                aria-label={t("settings.loomi.assistantTitle", { loomiName })}
                disabled={!options || togglingEnabled || loomi?.saving}
                checked={loomiEnabled}
                onCheckedChange={(checked) => void handleToggleEnabled(checked)}
              >
                <Switch.Thumb className="switch-thumb" />
              </Switch.Root>
            </div>
          </div>

          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">{t("settings.loomi.paletteLabel")}</div>
              <p>{t("settings.loomi.paletteDesc", { loomiName })}</p>
            </div>
            <div className="vl-loomi-swatch-row" role="radiogroup" aria-label={t("onboarding.paletteAria")}>
              {LOOMI_PALETTE_CATALOG.map((item) => {
                const palLabel = getLoomiPaletteLabel(item, locale);
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="radio"
                    aria-checked={appearance.palette === item.id}
                    aria-label={palLabel}
                    title={palLabel}
                    className="vl-loomi-swatch-btn"
                    onClick={() => void updatePreferences({ loomiAppearance: { palette: item.id } })}
                  >
                    <LoomiSwatch palette={item.id} selected={appearance.palette === item.id} />
                  </button>
                );
              })}
            </div>
          </div>

          <details className="vl-settings-disclosure">
            <summary>
              <div className="vl-disclosure-summary-copy">
                <span className="vl-setting-label">{t("settings.loomi.customizeLabel")}</span>
                <span className="vl-disclosure-summary-sub">{t("sc.loomi.customizeDesc")}</span>
              </div>
              <ChevronRight size={14} />
            </summary>
            <div className="vl-disclosure-body">
              <LoomiAppearancePicker
                value={preferences.loomiAppearance}
                onChange={(patch) => void updatePreferences({ loomiAppearance: patch })}
              />
            </div>
          </details>

          <details
            className="vl-settings-disclosure"
            data-setting-id="loomi-memory"
            open={memoryDisclosureOpen}
            onToggle={(e) => setMemoryDisclosureOpen(e.currentTarget.open)}
          >
            <summary>
              <div className="vl-disclosure-summary-copy">
                <span className="vl-setting-label">{t("lt.mem.sectionTitle", { loomiName })}</span>
                <span className="vl-disclosure-summary-sub">{t("lt.mem.sectionDesc")}</span>
              </div>
              <ChevronRight size={14} />
            </summary>
            <div className="vl-disclosure-body">
              <LoomiMemoryPanel
                domain={preferences.agent?.defaultTodoDomain ?? "work"}
                loomiName={loomiName}
                active={memoryDisclosureOpen}
                enabled={options ? loomiEnabled : true}
                onChanged={() => void loomi?.refresh?.()}
              />
            </div>
          </details>
        </div>
      </section>

      <section className="vl-settings-section">
        <header>
          <h3>{t("settings.loomi.runtimeGroup")}</h3>
        </header>
        <div className="vl-settings-list">
          <LoomiShortcut
            preferences={preferences}
            onUpdatePreferences={updatePreferences}
            onNotice={onNotice}
          />
          <div className="vl-settings-row" data-setting-id="loomi-external-selection">
            <div>
              <div className="vl-setting-label">
                {t("settings.loomi.externalSelectionTitle", { loomiName })}
              </div>
              <p>{t("settings.loomi.externalSelectionDesc")}</p>
            </div>
            <Switch.Root
              className="switch-root"
              aria-label={t("settings.loomi.externalSelectionTitle", { loomiName })}
              checked={Boolean(preferences.loomiImportExternalSelection)}
              onCheckedChange={(checked) =>
                void updatePreferences({ loomiImportExternalSelection: checked }).catch((error) =>
                  onNotice(formatIpcError(error))
                )
              }
            >
              <Switch.Thumb className="switch-thumb" />
            </Switch.Root>
          </div>
          <LoomiCadenceRows loomi={loomi} status={loomState?.background} />
          <LoomiBackground loomi={loomi} showUnavailable={false} />
          <LoomiReminderRows loomi={loomi} />

          <div className="vl-settings-row" data-setting-id="loomi-ref-domain">
            <div>
              <div className="vl-setting-label">{t("settings.loomi.defaultRefLabel", { loomiName })}</div>
              <p>{t("sc.loomi.defaultRefDesc")}</p>
            </div>
            <Switch.Root
              className="switch-root"
              aria-label={t("settings.loomi.defaultRefAria", { loomiName })}
              checked={Boolean(preferences.defaultLoomReferenceEnabled)}
              onCheckedChange={(checked) =>
                void updatePreferences({ defaultLoomReferenceEnabled: checked }).catch((error) =>
                  onNotice(formatIpcError(error, t("sc.loomi.saveRefFailed", { loomiName })))
                )
              }
            >
              <Switch.Thumb className="switch-thumb" />
            </Switch.Root>
          </div>

          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">{t("settings.loomi.defaultTodoDomainLabel")}</div>
              <p>{t("sc.loomi.defaultTodoDomainDesc")}</p>
            </div>
            <div
              className="vl-segmented"
              role="tablist"
              aria-label={t("settings.loomi.defaultTodoDomainLabel")}
            >
              <button
                type="button"
                role="tab"
                aria-selected={(preferences.agent?.defaultTodoDomain ?? "work") === "work"}
                className="vl-segmented-tab"
                onClick={() => void updatePreferences({ agent: { defaultTodoDomain: "work" } })}
              >
                <span>{t("sc.loomi.domainWork")}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={preferences.agent?.defaultTodoDomain === "personal"}
                className="vl-segmented-tab"
                onClick={() => void updatePreferences({ agent: { defaultTodoDomain: "personal" } })}
              >
                <span>{t("sc.loomi.domainPersonal")}</span>
              </button>
            </div>
          </div>

          <div className="vl-settings-row" data-setting-id="loomi-outbound">
            <div>
              <div className="vl-setting-label">{t("settings.loomi.blockOutboundLabel", { loomiName })}</div>
              <p>{t("sc.loomi.blockOutboundDesc")}</p>
              {loomi?.options && !loomi.options.enabled && <p>{t("sc.loomi.enableFirst", { loomiName })}</p>}
              {loomi?.options?.scopeIssue && <p>{t("sc.loomi.reviewScopeFirst")}</p>}
            </div>
            <Switch.Root
              className="switch-root"
              aria-label={t("settings.loomi.blockOutboundLabel", { loomiName })}
              disabled={!canConfigureLoomi(loomi)}
              checked={!!loomi?.options?.selection.blockOutbound}
              onCheckedChange={(blockOutbound) => void loomi?.save({ blockOutbound })}
            >
              <Switch.Thumb className="switch-thumb" />
            </Switch.Root>
          </div>
          <LoomiUnavailable loomi={loomi} />
        </div>
      </section>
    </div>
  );
}

interface SettingsLoomiSourcesSectionProps {
  loomi?: LoomiSettings;
  loomState?: CoreState | null;
  onRefreshLoom?: () => Promise<void>;
  preferences: AppPreferences;
  onOpenLoomiScope?: () => void;
}

export function SettingsLoomiSourcesSection({
  loomi,
  loomState = null,
  onRefreshLoom,
  preferences,
  onOpenLoomiScope,
}: SettingsLoomiSourcesSectionProps) {
  const { t } = useT();
  const loomiName = getLoomiDisplayName(preferences.loomiAppearance);
  const unavailableLoomi: LoomiSettings = loomi ?? {
    displayName: loomiName,
    options: loomState?.options,
    saving: false,
    save: async () => false,
    refresh: onRefreshLoom,
  };

  return (
    <div className="vl-settings-stack" data-setting-id="loomi-sources">
      <header className="vl-settings-page-head">
        <h2>
          {loomiName} · {t("settings.section.loomiSources")}
        </h2>
        {onOpenLoomiScope && (
          <button type="button" className="vl-modal-pill-btn" onClick={onOpenLoomiScope}>
            <span>{t("settings.loomi.openScope")}</span>
            <ArrowUpRight size={13} />
          </button>
        )}
      </header>
      {loomState?.options ? (
        <SettingsLoomiScopeSections
          loomiName={loomiName}
          state={loomState}
          onRefresh={onRefreshLoom}
          defaultSourcesOpen
        />
      ) : (
        <section className="vl-settings-section">
          <div className="vl-settings-list">
            <LoomiUnavailable loomi={unavailableLoomi} />
          </div>
        </section>
      )}
    </div>
  );
}

interface SettingsLoomiModelsSectionProps {
  loomi?: LoomiSettings;
  preferences: AppPreferences;
  providers: ProviderInfo[];
  onUpdatePreferences: (patch: AppPreferencesPatch) => Promise<AppPreferences | void>;
  onOpenProviders?: () => void;
  onNotice: (message: string | null) => void;
}

export function SettingsLoomiModelsSection({
  loomi,
  preferences,
  providers,
  onUpdatePreferences: updatePreferences,
  onOpenProviders,
  onNotice,
}: SettingsLoomiModelsSectionProps) {
  const { t } = useT();
  const visibleProviders = providers.filter((p) => !p.hidden);
  const loomiName = getLoomiDisplayName(preferences.loomiAppearance);

  const onUpdatePreferences = async (patch: AppPreferencesPatch) => {
    const result = await updatePreferences(patch);
    await loomi?.refresh?.();
    return result;
  };

  return (
    <div className="vl-settings-stack" data-setting-id="loomi-models">
      <header className="vl-settings-page-head">
        <h2>
          {loomiName} · {t("settings.section.loomiModels")}
        </h2>
      </header>

      <section className="vl-settings-section vl-loomi-models">
        <header>
          <div>
            <h3>{t("settings.loomi.modelsGroup", { loomiName })}</h3>
            <p className="vl-settings-section-note">{t("sc.loomi.modelsNote")}</p>
          </div>
          {onOpenProviders && (
            <button type="button" className="vl-modal-text-btn" onClick={onOpenProviders}>
              <span>{t("settings.loomi.manageChannels")}</span>
              <ArrowUpRight size={12} />
            </button>
          )}
        </header>
        <div className="vl-settings-list">
          <CoreSettingsModels
            providers={visibleProviders}
            preferences={preferences}
            effective={loomi?.options}
            disabled={loomi?.saving}
            onUpdatePreferences={onUpdatePreferences}
            onNotice={onNotice}
          />
          <SettingsLoomiReaders loomi={loomi} />
        </div>
      </section>
    </div>
  );
}
