import * as Switch from "@radix-ui/react-switch";
import {
  getVeloDisplayName,
  type AppPreferences,
  type AppPreferencesPatch,
  normalizeVeloAppearance,
  type ProviderInfo,
} from "@veloom/shared";
import { ArrowUpRight, ChevronRight } from "lucide-react";
import { useState } from "react";
import type { CoreState } from "../../../shared/src/LoomCoreTypes.js";
import { formatIpcError } from "../app/ErrorMessages.js";
import { tryGetVeloomClient } from "../services/VeloomClient.js";
import { CoreSettingsModels } from "./CoreSettingsModels.js";
import { included } from "./CoreSettingsScope.js";
import {
  canConfigureVelo,
  VeloBackground,
  VeloCadenceRows,
  VeloReminderRows,
  type VeloSettings,
  VeloUnavailable,
} from "./SettingsVeloControls.js";
import { SettingsVeloReaders } from "./SettingsVeloReaders.js";
import { SettingsVeloScopeSections } from "./SettingsVeloScopeSections.js";
import { VeloAppearancePicker } from "./VeloAppearancePicker.js";
import { VeloAvatar, VeloSwatch } from "./VeloAvatar.js";
import { VELO_PALETTE_CATALOG } from "./VeloCatalog.js";
import { VeloShortcut } from "./VeloShortcut.js";

interface SettingsVeloSectionProps {
  velo?: VeloSettings;
  loomState?: CoreState | null;
  onRefreshLoom?: () => Promise<void>;
  preferences: AppPreferences;
  providers: ProviderInfo[];
  onUpdatePreferences: (patch: AppPreferencesPatch) => Promise<AppPreferences | void>;
  onOpenProviders?: () => void;
  onOpenVeloScope?: () => void;
  onNotice: (message: string | null) => void;
}

export function SettingsVeloSection({
  velo,
  loomState = null,
  onRefreshLoom,
  preferences,
  providers,
  onUpdatePreferences: updatePreferences,
  onOpenProviders,
  onOpenVeloScope,
  onNotice,
}: SettingsVeloSectionProps) {
  const [togglingEnabled, setTogglingEnabled] = useState(false);

  const visibleProviders = providers.filter((p) => !p.hidden);
  const appearance = normalizeVeloAppearance(preferences.veloAppearance);
  const veloName = getVeloDisplayName(appearance);
  const options = velo?.options;
  const veloEnabled = Boolean(options?.enabled);
  const authorizedSourceCount = options
    ? (options.sources ?? []).filter((s) => included(options.selection, s)).length
    : 0;

  const onUpdatePreferences = async (patch: AppPreferencesPatch) => {
    const result = await updatePreferences(patch);
    await velo?.refresh?.();
    return result;
  };

  async function handleToggleEnabled(next: boolean) {
    const veloom = tryGetVeloomClient();
    if (togglingEnabled || !options || !veloom) return;
    setTogglingEnabled(true);
    try {
      await veloom.loom2.core.setEnabled(next);
      await velo?.refresh?.();
      onNotice(next ? `已启用 ${veloName} 主动助理` : `已停用 ${veloName} 主动助理`);
    } catch (error) {
      onNotice(formatIpcError(error, `未能切换 ${veloName} 状态`));
    } finally {
      setTogglingEnabled(false);
    }
  }

  return (
    <div className="vl-settings-stack">
      <header className="vl-settings-page-head">
        <h2>{veloName}</h2>
      </header>

      <section className="vl-settings-section">
        <div className="vl-settings-list">
          <div className="vl-settings-row vl-velo-hero-row">
            <div className="vl-velo-hero-lead">
              <div className="vl-velo-hero-avatar">
                <VeloAvatar appearance={appearance} size={40} showShadow={false} />
              </div>
              <div className="vl-velo-hero-copy">
                <div className="vl-setting-label vl-velo-hero-title">
                  <span>{veloName} 主动助理</span>
                  <span className={`vl-settings-status-pill${veloEnabled ? " is-ok" : ""}`}>
                    {options ? (veloEnabled ? "运行中" : "已停用") : "待读取"}
                  </span>
                </div>
                <p>
                  {options
                    ? veloEnabled
                      ? `已授权 ${authorizedSourceCount} 个来源 · 可在右上角「视野」一键开关`
                      : "未启用时不会读取任何对话或文档；开启后仅整理已授权来源"
                    : `正在读取 ${veloName} 状态…`}
                </p>
              </div>
            </div>
            <div className="vl-velo-hero-actions">
              {onOpenVeloScope && (
                <button type="button" className="vl-modal-pill-btn" onClick={onOpenVeloScope}>
                  <span>打开视野</span>
                  <ArrowUpRight size={13} />
                </button>
              )}
              <Switch.Root
                className="switch-root"
                aria-label={`启用 ${veloName} 主动助理`}
                disabled={!options || togglingEnabled || velo?.saving}
                checked={veloEnabled}
                onCheckedChange={(checked) => void handleToggleEnabled(checked)}
              >
                <Switch.Thumb className="switch-thumb" />
              </Switch.Root>
            </div>
          </div>

          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">灵体配色</div>
              <p>随时切换 {veloName} 灵体色系，展开下方可改名及更换物种与表情</p>
            </div>
            <div className="vl-velo-swatch-row" role="radiogroup" aria-label={`选择 ${veloName} 灵体配色`}>
              {VELO_PALETTE_CATALOG.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="radio"
                  aria-checked={appearance.palette === item.id}
                  aria-label={item.label}
                  title={item.label}
                  className="vl-velo-swatch-btn"
                  onClick={() => void updatePreferences({ veloAppearance: { palette: item.id } })}
                >
                  <VeloSwatch palette={item.id} selected={appearance.palette === item.id} />
                </button>
              ))}
            </div>
          </div>

          <details className="vl-settings-disclosure">
            <summary>
              <div className="vl-disclosure-summary-copy">
                <span className="vl-setting-label">自定义名称、物种、嘴型与侧栏图标</span>
                <span className="vl-disclosure-summary-sub">
                  自定义伙伴称呼、8 种海玻璃云灵与 3 种表情，实时同步到侧栏与主页
                </span>
              </div>
              <ChevronRight size={14} />
            </summary>
            <div className="vl-disclosure-body">
              <VeloAppearancePicker
                value={preferences.veloAppearance}
                onChange={(patch) => void updatePreferences({ veloAppearance: patch })}
              />
            </div>
          </details>
        </div>
      </section>

      <SettingsVeloScopeSections state={loomState} onRefresh={onRefreshLoom} />

      <section className="vl-settings-section vl-velo-models">
        <header>
          <div>
            <h3>{veloName} 模型</h3>
            <p className="vl-settings-section-note">
              前台对话默认跟随常规对话，可在输入栏临时切换或固定模型。下方设置只用于后台初筛与整理。已授权的材料、身份和规则会交给所选模型。仅比对忙闲的日历留在本机。
            </p>
          </div>
          {onOpenProviders && (
            <button type="button" className="vl-modal-text-btn" onClick={onOpenProviders}>
              <span>管理接入通道</span>
              <ArrowUpRight size={12} />
            </button>
          )}
        </header>
        <div className="vl-settings-list">
          <CoreSettingsModels
            providers={visibleProviders}
            preferences={preferences}
            effective={velo?.options}
            disabled={velo?.saving}
            onUpdatePreferences={onUpdatePreferences}
            onNotice={onNotice}
          />
          <SettingsVeloReaders velo={velo} />
        </div>
      </section>

      <section className="vl-settings-section">
        <header>
          <h3>运行与边界</h3>
        </header>
        <div className="vl-settings-list">
          <VeloShortcut
            preferences={preferences}
            onUpdatePreferences={updatePreferences}
            onNotice={onNotice}
          />
          <VeloCadenceRows velo={velo} status={loomState?.background} />
          <VeloBackground velo={velo} showUnavailable={false} />
          <VeloReminderRows velo={velo} />

          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">新对话默认开启「Loomi」引用</div>
              <p>允许新对话按需查询已授权的记忆和工作进展，采集对话内容需另行授权。</p>
            </div>
            <Switch.Root
              className="switch-root"
              aria-label="新对话默认开启 Loomi 引用"
              checked={Boolean(preferences.defaultLoomReferenceEnabled)}
              onCheckedChange={(checked) =>
                void updatePreferences({ defaultLoomReferenceEnabled: checked }).catch((error) =>
                  onNotice(formatIpcError(error, "无法保存 Loomi 引用偏好"))
                )
              }
            >
              <Switch.Thumb className="switch-thumb" />
            </Switch.Root>
          </div>

          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">快捷新建待办默认归属域</div>
              <p>影响行内快捷新建、⌘K 即时创建与文档选区转待办时的默认分类。</p>
            </div>
            <div className="vl-segmented" role="tablist" aria-label="快捷新建待办默认归属域">
              <button
                type="button"
                role="tab"
                aria-selected={(preferences.agent?.defaultTodoDomain ?? "work") === "work"}
                className="vl-segmented-tab"
                onClick={() => void updatePreferences({ agent: { defaultTodoDomain: "work" } })}
              >
                <span>工作事项</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={preferences.agent?.defaultTodoDomain === "personal"}
                className="vl-segmented-tab"
                onClick={() => void updatePreferences({ agent: { defaultTodoDomain: "personal" } })}
              >
                <span>个人事务</span>
              </button>
            </div>
          </div>

          <div className="vl-settings-row">
            <div>
              <div className="vl-setting-label">禁止 Loomi 外发消息和邮件</div>
              <p>开启后仅准备草稿；关闭后仍需你本人逐条签发，并遵守已有的外发限制。</p>
              {velo?.options && !velo.options.enabled && <p>请先启用 Loomi。</p>}
              {velo?.options?.scopeIssue && <p>请先在「视野」核对已变化的来源。</p>}
            </div>
            <Switch.Root
              className="switch-root"
              aria-label="禁止 Loomi 外发消息和邮件"
              disabled={!canConfigureVelo(velo)}
              checked={!!velo?.options?.selection.blockOutbound}
              onCheckedChange={(blockOutbound) => void velo?.save({ blockOutbound })}
            >
              <Switch.Thumb className="switch-thumb" />
            </Switch.Root>
          </div>
          <VeloUnavailable velo={velo} />
        </div>
      </section>
    </div>
  );
}
