import React, { useEffect, useRef, useState } from "react";
import * as Switch from "@radix-ui/react-switch";
import { ArrowUpRight, RefreshCw } from "lucide-react";
import { GLOBAL_LOOM_ID } from "../../../shared/src/LoomTypes.js";
import type { CoreSelection, CoreState, SourceOption } from "../../../shared/src/LoomCoreTypes.js";
import type {
  AppPreferences,
  AppPreferencesPatch,
  ProviderConfigState,
  ProviderInfo,
} from "../../../shared/src/Types.js";
import { formatIpcError } from "../app/ErrorMessages.js";
import { flushAllAutoSaves } from "./AutoSaveRegistry.js";
import { CoreSettingsAutomation, CoreSettingsManage } from "./CoreSettingsManage.js";
import { CoreSettingsModels } from "./CoreSettingsModels.js";
import { sameScope, settingsForSave } from "./CoreSettingsScope.js";
import { CoreSettingsSection } from "./CoreSettingsSection.js";
import { CoreSettingsSources } from "./CoreSettingsSources.js";
import { pushFloatingToast } from "./FloatingToast.js";
import { LoomCoverageCard } from "./LoomCoverageCard.js";
import { saveBeforeLoomScopeChange } from "./LoomEditorSaves.js";
import { QuickInboxHistoryCard } from "./QuickInboxHistoryCard.js";
import "./CoreSettings.css";

export type LoomSettingsSubTab = "models" | "sources" | "manage" | "updates" | "records";

const LOOM_TABS: ReadonlyArray<readonly [LoomSettingsSubTab, string]> = [
  ["models", "模型与联动"],
  ["sources", "身份与范围"],
  ["manage", "来源管理"],
  ["updates", "更新与提醒"],
  ["records", "收集记录"],
];

function buildInitialSelection(options: CoreState["options"]): CoreSelection {
  return {
    ...options.selection,
    paused:
      options.selection.paused ??
      options.sources?.filter((s) => s.paused).map((s) => s.source),
  };
}

export interface SettingsLoomSectionProps {
  initialTab?: LoomSettingsSubTab;
  requestedDate?: string;
  loomState: CoreState | null;
  refreshSignal: number;
  runningCycle?: boolean;
  providers: ProviderInfo[];
  preferences: AppPreferences;
  onUpdatePreferences: (patch: AppPreferencesPatch) => Promise<AppPreferences | void>;
  onRefreshLoom: () => Promise<void>;
  onOpenProviders?: () => void;
  onOpenGeneralSettings?: () => void;
  onNotice: (message: string | null) => void;
  /** Optional callback triggered after a scope save or clear completes (e.g., modal close hook). */
  onCommitted?: () => void;
}

export function SettingsLoomSection({
  initialTab = "models",
  requestedDate,
  loomState,
  refreshSignal,
  runningCycle = false,
  providers,
  preferences,
  onUpdatePreferences,
  onRefreshLoom,
  onOpenProviders,
  onOpenGeneralSettings,
  onNotice,
  onCommitted,
}: SettingsLoomSectionProps) {
  const [tab, setTab] = useState<LoomSettingsSubTab>(initialTab);
  const [pinnedOptions, setPinnedOptions] = useState<CoreState["options"] | null>(
    () => loomState?.options ?? null
  );
  const [initialForm, setInitialForm] = useState<CoreSelection | null>(() =>
    loomState ? buildInitialSelection(loomState.options) : null
  );
  const [form, setForm] = useState<CoreSelection | null>(() =>
    loomState ? buildInitialSelection(loomState.options) : null
  );
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [toggling, setToggling] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const committing = useRef(false);

  const [defaultProviderCfg, setDefaultProviderCfg] = useState<ProviderConfigState | null>(null);
  const visibleProviders = providers.filter((p) => !p.hidden);
  const targetDefaultProviderId =
    preferences.defaultProviderId ?? visibleProviders.find((p) => p.ready)?.id ?? null;

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);

  useEffect(() => {
    if (!loomState) {
      void onRefreshLoom();
    }
  }, [loomState, onRefreshLoom]);

  useEffect(() => {
    if (!loomState) return;
    if (!pinnedOptions || !initialForm || !form) {
      const nextInit = buildInitialSelection(loomState.options);
      setPinnedOptions(loomState.options);
      setInitialForm(nextInit);
      setForm(nextInit);
    }
  }, [loomState, pinnedOptions, initialForm, form]);

  useEffect(() => {
    if (!targetDefaultProviderId || typeof window.veloom?.providers?.getConfig !== "function") {
      setDefaultProviderCfg(null);
      return;
    }
    let cancelled = false;
    void window.veloom.providers
      .getConfig(targetDefaultProviderId, null)
      .then((cfg) => {
        if (!cancelled) setDefaultProviderCfg(cfg);
      })
      .catch(() => {
        if (!cancelled) setDefaultProviderCfg(null);
      });
    return () => {
      cancelled = true;
    };
  }, [targetDefaultProviderId, providers]);

  const options = pinnedOptions;
  const dirty = Boolean(initialForm && form && !sameScope(initialForm, form));
  const stale = Boolean(options && loomState && options.revision !== loomState.options.revision);
  const savePlan = options && form ? settingsForSave(form, options) : null;
  const enabled = loomState?.options.enabled ?? options?.enabled ?? false;
  const busy = runningCycle || loomState?.progress?.status === "running";

  // Keep pinned snapshot automatically synchronized when user has no unsaved edits
  useEffect(() => {
    if (loomState && options && options.revision !== loomState.options.revision && !dirty && !committing.current) {
      const nextInit = buildInitialSelection(loomState.options);
      setPinnedOptions(loomState.options);
      setInitialForm(nextInit);
      setForm(nextInit);
    }
  }, [loomState, options, dirty]);

  function reloadFromLiveState() {
    if (!loomState) {
      void onRefreshLoom();
      return;
    }
    const nextInit = buildInitialSelection(loomState.options);
    setPinnedOptions(loomState.options);
    setInitialForm(nextInit);
    setForm(nextInit);
    setError("");
  }

  function resetDraft() {
    if (!initialForm) return;
    setForm(initialForm);
    setError("");
  }

  const patch = (value: Partial<CoreSelection>) =>
    setForm((old) => (old ? { ...old, ...value } : old));

  const modelLabel = (provider?: string, model?: string) =>
    [
      options?.engines?.find((e) => e.id === provider)?.label ??
        visibleProviders.find((p) => p.id === provider)?.label,
      model === "default" ? "引擎默认模型" : model,
    ]
      .filter(Boolean)
      .join(" · ");

  async function commit(item?: SourceOption) {
    if (!options || !savePlan || committing.current || stale || (item && dirty)) return;
    committing.current = true;
    setSaving(true);
    setError("");
    try {
      if (!(await saveBeforeLoomScopeChange())) {
        setError("有编辑尚未保存。请先核对脉络或对话右栏中的输入。");
        return;
      }
      if (item) {
        const result = await window.veloom.loom2.core.clearSource(item.source, options.revision);
        if (!result.cleared) return;
        pushFloatingToast("已清除该来源的脉络数据。", { tone: "success" });
      } else {
        await window.veloom.loom2.core.configure(savePlan.next, options.revision);
        pushFloatingToast(tab === "updates" ? "已保存脉络更新与提醒设置。" : "已保存脉络读取范围。", {
          tone: "success",
        });
      }
      try {
        await onRefreshLoom();
        // Reset pinned baseline so synced snapshot takes over cleanly on next render
        setPinnedOptions(null);
        setInitialForm(null);
        setForm(null);
      } catch {
        pushFloatingToast("更改已生效，请重新打开脉络查看最新状态。", { tone: "error" });
      }
      onCommitted?.();
    } catch (e) {
      setError(formatIpcError(e, item ? "未能清除，请核对来源" : "未能保存，请核对来源"));
    } finally {
      committing.current = false;
      setSaving(false);
    }
  }

  async function handleToggleLoom() {
    if (toggling || busy) return;
    setToggling(true);
    setError("");
    try {
      if (enabled && !(await saveBeforeLoomScopeChange())) {
        setError("有编辑尚未保存，请先保存后再停用脉络。");
        return;
      }
      await window.veloom.extensions.togglePlugin("veloom.context-loom", !enabled);
      await onRefreshLoom();
      setPinnedOptions(null);
      setInitialForm(null);
      setForm(null);
      onNotice(enabled ? "已停用脉络" : "已启用脉络");
    } catch (e) {
      setError(formatIpcError(e, "无法更改脉络启用状态"));
    } finally {
      setToggling(false);
    }
  }

  async function handleRetryGaps(sources: string[]) {
    if (retrying || busy || !(await flushAllAutoSaves("loom"))) return;
    setRetrying(true);
    setError("");
    try {
      await window.veloom.loom2.core.retry(sources);
    } catch (e) {
      setError(formatIpcError(e, "重新核对失败"));
    } finally {
      setRetrying(false);
      await onRefreshLoom();
    }
  }

  const scope = options && form ? { form, options, patch } : null;
  const needsScopeBar = (tab === "sources" || tab === "manage" || tab === "updates") && Boolean(scope);
  const canRetry = Boolean(
    enabled &&
      loomState &&
      !loomState.options.unavailable &&
      loomState.coverage.some((c) => !c.paused) &&
      !dirty &&
      !busy &&
      !retrying
  );

  return (
    <div className="vl-settings-stack lc-config vl-loom-embedded">
      <header className="vl-settings-page-head">
        <h2>脉络</h2>
      </header>

      <div className="vl-settings-subtab-bar">
        <nav className="vl-loom-cfg-tabs" role="tablist" aria-label="脉络设置分类">
          {LOOM_TABS.map(([id, label]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={tab === id}
              disabled={saving}
              className={`vl-loom-cfg-tab${tab === id ? " active" : ""}`}
              onClick={() => {
                setError("");
                setTab(id);
              }}
            >
              {label}
            </button>
          ))}
        </nav>
      </div>

      {tab === "models" && (
        <>
          <section className="vl-settings-section">
            <header style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <div>
                <h3>脉络整理与初筛模型</h3>
                <p>整理模型负责跨来源关联、推演与草稿；可选的初筛模型用于并行提取各来源事实。</p>
              </div>
              {onOpenProviders && (
                <button
                  type="button"
                  className="vl-modal-text-btn"
                  onClick={onOpenProviders}
                >
                  <span>管理模型服务</span>
                  <ArrowUpRight size={12} />
                </button>
              )}
            </header>
            <div className="vl-settings-list">
              <CoreSettingsModels
                providers={visibleProviders}
                preferences={preferences}
                defaultConfig={defaultProviderCfg}
                onUpdatePreferences={onUpdatePreferences}
                onNotice={onNotice}
              />
            </div>
          </section>

          <section className="vl-settings-section">
            <header>
              <h3>脉络开关与对话联动</h3>
            </header>
            <div className="vl-settings-list">
              <div className="vl-settings-row">
                <div>
                  <div className="vl-setting-label">启用个人脉络</div>
                  <p>
                    {enabled
                      ? "已启用。可前往「身份与范围」配置允许读取的来源，或在脉络页手动更新。"
                      : "当前已停用。开启后可按授权范围整理工作区、邮件与速记并生成待办。"}
                  </p>
                </div>
                <Switch.Root
                  className="switch-root"
                  aria-label="启用个人脉络"
                  disabled={toggling || busy}
                  checked={enabled}
                  onCheckedChange={() => void handleToggleLoom()}
                >
                  <Switch.Thumb className="switch-thumb" />
                </Switch.Root>
              </div>

              <div className="vl-settings-row">
                <div>
                  <div className="vl-setting-label">新对话默认开启「脉络」引用</div>
                  <p>开启后，可在新对话中通过 @ 选择当前事项。仅引用主动选择的内容。</p>
                </div>
                <Switch.Root
                  className="switch-root"
                  aria-label="新对话默认开启脉络"
                  checked={Boolean(preferences.defaultLoomReferenceEnabled)}
                  onCheckedChange={(checked) =>
                    void onUpdatePreferences({ defaultLoomReferenceEnabled: checked })
                  }
                >
                  <Switch.Thumb className="switch-thumb" />
                </Switch.Root>
              </div>
            </div>
          </section>
        </>
      )}

      {tab === "records" && (
        <QuickInboxHistoryCard
          projectId={GLOBAL_LOOM_ID}
          requestedDate={requestedDate}
          refreshSignal={refreshSignal}
        />
      )}

      {(tab === "sources" || tab === "manage" || tab === "updates") && !scope && (
        <div className="vl-cli-empty-channels">
          <span>正在加载脉络范围与来源配置…</span>
          <button
            type="button"
            className="vl-modal-pill-btn"
            style={{ marginLeft: 10 }}
            onClick={() => void onRefreshLoom()}
          >
            <RefreshCw size={12} />
            <span>重试</span>
          </button>
        </div>
      )}

      {scope && (tab === "sources" || tab === "manage" || tab === "updates") && (
        <fieldset className="lc-settings-body" disabled={saving || stale}>
          {tab === "updates" && (
            <>
              <CoreSettingsAutomation
                {...scope}
                status={loomState?.background}
                onOpenGeneralSettings={onOpenGeneralSettings}
              />
              {loomState && (
                <LoomCoverageCard
                  state={loomState}
                  retry={canRetry ? (sources) => void handleRetryGaps(sources) : undefined}
                >
                  {enabled && (
                    <button
                      type="button"
                      className="vl-modal-text-btn"
                      disabled={toggling || dirty || busy}
                      onClick={() => void handleToggleLoom()}
                    >
                      停用脉络
                    </button>
                  )}
                </LoomCoverageCard>
              )}
            </>
          )}

          {tab === "manage" && (
            <CoreSettingsManage {...scope} dirty={dirty} clear={(item) => commit(item)} />
          )}

          {tab === "sources" && (
            <>
              <CoreSettingsSection title="关于我">
                <div className="vl-settings-row lc-pair">
                  <label className="vl-setting-label">
                    我的姓名
                    <input
                      placeholder="材料中如何称呼你"
                      maxLength={80}
                      value={scope.form.name}
                      onChange={(e) => patch({ name: e.target.value })}
                    />
                  </label>
                  <label className="vl-setting-label">
                    职责
                    <input
                      placeholder="例如，项目负责人"
                      maxLength={180}
                      value={scope.form.role}
                      onChange={(e) => patch({ role: e.target.value })}
                    />
                  </label>
                </div>
                {!scope.form.name.trim() && scope.options.suggestedIdentity && (
                  <div className="vl-settings-row">
                    <small>
                      已从「{scope.options.suggestedIdentity.source}」自动检测到身份：
                      {scope.options.suggestedIdentity.name}
                      {scope.options.suggestedIdentity.role
                        ? `（${scope.options.suggestedIdentity.role}）`
                        : ""}
                    </small>
                    <button
                      type="button"
                      className="vl-modal-pill-btn"
                      onClick={() =>
                        patch({
                          name: scope.options.suggestedIdentity!.name,
                          ...(scope.options.suggestedIdentity!.role && !scope.form.role.trim()
                            ? { role: scope.options.suggestedIdentity!.role }
                            : {}),
                        })
                      }
                    >
                      一键填入
                    </button>
                  </div>
                )}
                <label className="vl-settings-row lc-rules">
                  <span className="vl-setting-label">需要遵守的规则</span>
                  <textarea
                    aria-label="需要遵守的规则"
                    aria-describedby="loom-mail-rule"
                    placeholder="例如，实名名册不发群"
                    rows={2}
                    maxLength={2000}
                    value={scope.form.rules}
                    onChange={(e) => patch({ rules: e.target.value })}
                  />
                  <small id="loom-mail-rule">
                    单独写一行“禁止发送邮件”可阻止脉络签发回信。一般保密提醒不影响生成草稿。
                  </small>
                </label>
              </CoreSettingsSection>

              <div className="lc-config-intro">
                <strong>允许读取</strong>
                <small>
                  近 7 天深入整理，往前至 30 天了解概况。更早只按明确线索核对曾读过的原件。工作和个人分开归纳。取消勾选并保存后，相关判断和预览随即停用。
                </small>
              </div>
              <CoreSettingsSources {...scope} />
              {scope.options.scopeIssue && <div className="lc-alert">{scope.options.scopeIssue}</div>}

              <CoreSettingsSection title="整理模型">
                <div className="vl-settings-row">
                  <div>
                    <div className="vl-setting-label">
                      {scope.options.model || scope.options.provider
                        ? modelLabel(scope.options.provider, scope.options.model || "默认模型")
                        : "尚未选择"}
                    </div>
                    {scope.options.lightModel && (
                      <p>初筛模型 · {modelLabel(scope.options.lightProvider, scope.options.lightModel)}</p>
                    )}
                    <p>除仅在本机比对忙闲的日历外，更新时会把授权材料、身份和规则交给所选模型。</p>
                    {scope.options.unavailable && (
                      <small className="lc-warn">{scope.options.unavailable}</small>
                    )}
                  </div>
                  <button
                    type="button"
                    className="vl-modal-pill-btn"
                    onClick={() => setTab("models")}
                  >
                    <span>调整模型</span>
                  </button>
                </div>
              </CoreSettingsSection>
            </>
          )}
        </fieldset>
      )}

      {savePlan?.lost && (
        <div className="lc-alert vl-loom-inline-alert">
          部分原有来源已不可用。保存时将移除这些授权。
        </div>
      )}
      {stale && (
        <div className="lc-alert vl-loom-inline-alert" role="alert">
          <span>读取范围已在外部变化，请刷新后再保存。</span>
          <button type="button" className="vl-modal-pill-btn" onClick={reloadFromLiveState}>
            刷新最新状态
          </button>
        </div>
      )}
      {error && (
        <div role="alert" className="lc-alert vl-loom-inline-alert">
          {error}
        </div>
      )}

      {needsScopeBar && (
        <div className="vl-loom-sticky-footer">
          <span className="vl-loom-sticky-state">
            {dirty ? "有未保存的范围或规则变更" : "当前配置已生效"}
          </span>
          <div className="vl-loom-sticky-actions">
            {dirty && (
              <button
                type="button"
                className="vl-modal-text-btn"
                disabled={saving}
                onClick={resetDraft}
              >
                放弃修改
              </button>
            )}
            <button
              type="button"
              className="vl-modal-pill-btn is-primary"
              disabled={saving || stale}
              onClick={() => commit()}
            >
              {saving ? "保存中…" : tab === "updates" ? "保存设置" : "保存范围"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
