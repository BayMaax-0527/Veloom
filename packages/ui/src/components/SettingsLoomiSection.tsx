import * as Switch from "@radix-ui/react-switch";
import {
  getLoomiDisplayName,
  type AppPreferences,
  type AppPreferencesPatch,
  normalizeLoomiAppearance,
  type ProviderInfo,
} from "@veloom/shared";
import { ArrowUpRight, ChevronRight } from "lucide-react";
import { useState } from "react";
import type { CoreState } from "../../../shared/src/LoomCoreTypes.js";
import { formatIpcError } from "../app/ErrorMessages.js";
import { useT } from "../app/UseLocale.js";
import { tryGetVeloomClient } from "../services/VeloomClient.js";
import { CoreSettingsModels } from "./CoreSettingsModels.js";
import { included } from "./CoreSettingsScope.js";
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
import { LoomiAppearancePicker } from "./LoomiAppearancePicker.js";
import { LoomiAvatar, LoomiSwatch } from "./LoomiAvatar.js";
import { getLoomiPaletteLabel, LOOMI_PALETTE_CATALOG } from "./LoomiCatalog.js";
import { LoomiShortcut } from "./LoomiShortcut.js";

interface SettingsLoomiSectionProps {
  loomi?: LoomiSettings;
  loomState?: CoreState | null;
  onRefreshLoom?: () => Promise<void>;
  preferences: AppPreferences;
  providers: ProviderInfo[];
  onUpdatePreferences: (patch: AppPreferencesPatch) => Promise<AppPreferences | void>;
  onOpenProviders?: () => void;
  onOpenLoomiScope?: () => void;
  onNotice: (message: string | null) => void;
}

export function SettingsLoomiSection({
  loomi,
  loomState = null,
  onRefreshLoom,
  preferences,
  providers,
  onUpdatePreferences: updatePreferences,
  onOpenProviders,
  onOpenLoomiScope,
  onNotice,
}: SettingsLoomiSectionProps) {
  const { locale, t } = useT();
  const [togglingEnabled, setTogglingEnabled] = useState(false);

  const visibleProviders = providers.filter((p) => !p.hidden);
  const appearance = normalizeLoomiAppearance(preferences.loomiAppearance);
  const loomiName = getLoomiDisplayName(appearance);
  const options = loomi?.options;
  const loomiEnabled = Boolean(options?.enabled);
  const authorizedSourceCount = options
    ? (options.sources ?? []).filter((s) => included(options.selection, s)).length
    : 0;

  const onUpdatePreferences = async (patch: AppPreferencesPatch) => {
    const result = await updatePreferences(patch);
    await loomi?.refresh?.();
    return result;
  };

  async function handleToggleEnabled(next: boolean) {
    const veloom = tryGetVeloomClient();
    if (togglingEnabled || !options || !veloom) return;
    setTogglingEnabled(true);
    try {
      await veloom.loom2.core.setEnabled(next);
      await loomi?.refresh?.();
      onNotice(next ? `已启用 ${loomiName} 主动助理` : `已停用 ${loomiName} 主动助理`);
    } catch (error) {
      onNotice(formatIpcError(error, `未能切换 ${loomiName} 状态`));
    } finally {
      setTogglingEnabled(false);
    }
  }

  return (
    <div className="vl-settings-stack">
      <header className="vl-settings-page-head">
        <h2>{loomiName}</h2>
      </header>

      <section className="vl-settings-section">
        <div className="vl-settings-list">
          <div className="vl-settings-row vl-loomi-hero-row">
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
                      ? `已授权 ${authorizedSourceCount} 个来源 · 可在右上角「视野」一键开关`
                      : "未启用时不会读取任何对话或文档；开启后仅整理已授权来源"
                    : `正在读取 ${loomiName} 状态…`}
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
                <span className="vl-disclosure-summary-sub">
                  自定义伙伴称呼、8 种海玻璃云灵与 3 种表情，实时同步到侧栏与主页
                </span>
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
        </div>
      </section>

      <SettingsLoomiScopeSections loomiName={loomiName} state={loomState} onRefresh={onRefreshLoom} />

      <section className="vl-settings-section vl-loomi-models">
        <header>
          <div>
            <h3>{t("settings.loomi.modelsGroup", { loomiName })}</h3>
            <p className="vl-settings-section-note">
              前台对话默认跟随常规对话，可在输入栏临时切换或固定模型。下方设置只用于后台初筛与整理。已授权的材料、身份和规则会交给所选模型。仅比对忙闲的日历留在本机。
            </p>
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

          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">{t("settings.loomi.defaultRefLabel", { loomiName })}</div>
              <p>允许新对话按需查询已授权的记忆和工作进展，采集对话内容需另行授权。</p>
            </div>
            <Switch.Root
              className="switch-root"
              aria-label={t("settings.loomi.defaultRefAria", { loomiName })}
              checked={Boolean(preferences.defaultLoomReferenceEnabled)}
              onCheckedChange={(checked) =>
                void updatePreferences({ defaultLoomReferenceEnabled: checked }).catch((error) =>
                  onNotice(formatIpcError(error, `无法保存 ${loomiName} 引用偏好`))
                )
              }
            >
              <Switch.Thumb className="switch-thumb" />
            </Switch.Root>
          </div>

          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">{t("settings.loomi.defaultTodoDomainLabel")}</div>
              <p>影响行内快捷新建、⌘K 即时创建与文档选区转待办时的默认分类。</p>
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
                <span>{locale === "en-US" ? t("common.work") : "工作事项"}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={preferences.agent?.defaultTodoDomain === "personal"}
                className="vl-segmented-tab"
                onClick={() => void updatePreferences({ agent: { defaultTodoDomain: "personal" } })}
              >
                <span>{locale === "en-US" ? t("common.personal") : "个人事务"}</span>
              </button>
            </div>
          </div>

          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">{t("settings.loomi.blockOutboundLabel", { loomiName })}</div>
              <p>开启后仅准备草稿。关闭后，只有你明确授权的持续委托可以按约自动发送，其他外发仍需你签发。</p>
              {loomi?.options && !loomi.options.enabled && <p>请先启用 {loomiName}。</p>}
              {loomi?.options?.scopeIssue && <p>请先在「视野」核对已变化的来源。</p>}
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
