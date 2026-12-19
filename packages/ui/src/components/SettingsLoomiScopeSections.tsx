import type { CoreOptions, CoreSelection, CoreState } from "@veloom/shared/LoomCoreTypes";
import { formatUserFacingLoomIssue } from "@veloom/shared/LoomIssueFormatter";
import { ChevronRight, RotateCw } from "lucide-react";
import { useState } from "react";
import { Button } from "../primitives/Button.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import { hasSourceGap } from "./CoreOverview.js";
import { included, sourceGroups } from "./CoreSettingsScope.js";
import { CoreSettingsSources, type ScopeCategory } from "./CoreSettingsSources.js";
import { saveBeforeLoomScopeChange } from "./LoomEditorSaves.js";
import styles from "./SettingsLoomiScopeSections.module.css";
import { useLoomiChanges } from "./LoomiScope.js";
import { scopeTime, LoomiIdentity, LoomiReadReview, LoomiSourceActions } from "./LoomiScopeDetails.js";
import { permissionReview, type ReadReview } from "./LoomiScopePermissions.js";

interface Props {
  loomiName?: string;
  state: CoreState | null;
  onRefresh?: () => Promise<void>;
}

const SOURCE_TABS: Array<{ id: "all" | ScopeCategory; label: string }> = [
  { id: "all", label: "全部" },
  { id: "workspace", label: "工作区" },
  { id: "chat", label: "对话" },
  { id: "capture", label: "收集箱" },
  { id: "mail", label: "邮箱" },
  { id: "calendar", label: "日历" },
  { id: "plugins", label: "插件" },
];

const STATUS_META = {
  complete: { label: "已读", cls: styles.headerBadgeOk },
  failed: { label: "失败", cls: styles.headerBadgeDanger },
  pending: { label: "未读取", cls: "" },
  partial: { label: "有缺口", cls: styles.headerBadgeWarn },
  disabled: { label: "未启用", cls: "" },
} as const;

export function SettingsLoomiScopeSections({ state, onRefresh, loomiName }: Props) {
  const options = state?.options;
  const [category, setCategory] = useState<"all" | ScopeCategory>("all");
  const [change, setChange] = useState<{
    options: CoreOptions;
    patch: Partial<CoreSelection>;
    review?: ReadReview;
  }>();
  const changes = useLoomiChanges(async () => {
    await onRefresh?.();
  });

  if (!state || !options) return null;
  const liveOptions = options;

  const enabled = options.enabled;
  const locked = changes.saving || changes.outdated;
  const form: CoreSelection = {
    ...options.selection,
    paused: options.selection.paused ?? options.sources?.filter((s) => s.paused).map((s) => s.source),
  };
  const allGroups = sourceGroups(options.sources);
  const authorizedCount = (options.sources ?? []).filter((s) => included(options.selection, s)).length;
  const gaps = state.coverage.filter(hasSourceGap);

  function handlePatch(value: Partial<CoreSelection>) {
    if (!options || !enabled || locked) return;
    const review = permissionReview(options, value);
    if (review || options.scopeIssue) setChange({ options, patch: value, review });
    else void changes.save(options, value);
  }

  function retrySources(ids: string[], reset?: string) {
    return changes.commit(async () => {
      if (!(await saveBeforeLoomScopeChange())) {
        throw new Error("还有编辑尚未保存，请先核对后重试。");
      }
      const core = getVeloomClient().loom2.core;
      if (reset && !(await core.resetSourceClear(reset, liveOptions.revision)).reset) return false;
      await core.retry(ids);
    });
  }

  const ruleSummary =
    options.selection.name || options.selection.role || options.selection.rules
      ? [
          options.selection.name && `姓名：${options.selection.name}`,
          options.selection.role && `职责：${options.selection.role}`,
          options.selection.rules && `规则 ${options.selection.rules.length} 字`,
        ]
          .filter(Boolean)
          .join(" · ")
      : "设置你在材料中的称呼、职责与整理边界规则";

  const sourceSummary =
    authorizedCount > 0
      ? `已授权 ${authorizedCount} 个来源 · 按工作区、对话、收集箱、邮箱、日历与插件精细管理`
      : "尚未授权读取来源 · 可展开按分类逐项开启，或在右上角「视野」一键添加";

  const coverageSummary =
    gaps.length > 0
      ? `${gaps.length} 个来源待补查 · 共记录 ${state.coverage.length} 项来源状态`
      : state.coverage.length > 0
        ? `共记录 ${state.coverage.length} 项来源状态，均已完成同步`
        : "查看各来源读取进度、补查缺口与模型调用明细";

  const totalTokens = state.progress ? state.progress.calls.reduce((n, c) => n + (c.tokens ?? 0), 0) : 0;

  return (
    <section className="vl-settings-section">
      <header>
        <div>
          <h3>视野、身份与诊断</h3>
          <p className="vl-settings-section-note">
            日常可在右上角「视野」速控来源开关；完整来源明细、身份规则与读取覆盖在此集中管理。
          </p>
        </div>
        {gaps.length > 0 ? (
          <span className={`${styles.headerBadge} ${styles.headerBadgeWarn}`}>{gaps.length} 项待补查</span>
        ) : authorizedCount > 0 ? (
          <span className={`${styles.headerBadge} ${styles.headerBadgeOk}`}>已授权 {authorizedCount} 项</span>
        ) : null}
      </header>

      <div className="vl-settings-list">
        {changes.error && (
          <div role="alert" className={styles.alertBanner}>
            <span>{changes.error}</span>
            <Button size="sm" variant="ghost" onClick={changes.refresh} disabled={changes.saving}>
              刷新
            </Button>
          </div>
        )}

        {change && (
          <LoomiReadReview
            change={change}
            stale={
              options.revision !== change.options.revision || options.scopeIssue !== change.options.scopeIssue
            }
            cancel={() => setChange(undefined)}
            save={(base, value) =>
              changes.save(base, value, true, () => {
                setChange(undefined);
              })
            }
          />
        )}

        <details className="vl-settings-disclosure">
          <summary>
            <div className="vl-disclosure-summary-copy">
              <span className="vl-setting-label">身份、职责与整理规则</span>
              <span className="vl-disclosure-summary-sub">{ruleSummary}</span>
            </div>
            <ChevronRight size={14} />
          </summary>
          <div className="vl-disclosure-body">
            <fieldset className={styles.fieldset} disabled={!enabled || locked}>
              <LoomiIdentity
                options={options}
                save={async (base, value) => {
                  if (base.scopeIssue) setChange({ options: base, patch: value });
                  else await changes.save(base, value);
                }}
              />
            </fieldset>
          </div>
        </details>

        <details className="vl-settings-disclosure">
          <summary>
            <div className="vl-disclosure-summary-copy">
              <span className="vl-setting-label">完整读取来源与授权</span>
              <span className="vl-disclosure-summary-sub">{sourceSummary}</span>
            </div>
            <ChevronRight size={14} />
          </summary>
          <div className={styles.sourcesBody}>
            <div className={styles.categoryBar} role="toolbar" aria-label="按来源分类筛选">
              {SOURCE_TABS.map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  className={styles.categoryPill}
                  aria-pressed={category === tab.id}
                  onClick={() => setCategory(tab.id)}
                >
                  {tab.label}
                </button>
              ))}
            </div>
            <fieldset className={styles.fieldset} disabled={!enabled || locked}>
              <div className={`${styles.sourceHost} lc-config`}>
                <CoreSettingsSources
                  loomiName={loomiName}
                  category={category === "all" ? undefined : category}
                  form={form}
                  options={options}
                  patch={handlePatch}
                  actions={(id, grant) =>
                    allGroups
                      .filter(
                        ([s]) =>
                          (s.category === "capture" ? id === "captures" : s.selectionId === id) &&
                          (!grant ||
                            (s.category === grant.kind &&
                              s.tool === grant.tool &&
                              s.account === grant.account))
                      )
                      .map((group) => (
                        <LoomiSourceActions
                          key={group[0].source}
                          options={options}
                          form={form}
                          patch={handlePatch}
                          group={group}
                          disabled={changes.saving}
                          clear={(item) => changes.clear(options, item)}
                        />
                      ))
                  }
                />
              </div>
            </fieldset>
          </div>
        </details>

        <details className="vl-settings-disclosure">
          <summary>
            <div className="vl-disclosure-summary-copy">
              <span className="vl-setting-label">读取覆盖与模型调用诊断</span>
              <span className="vl-disclosure-summary-sub">{coverageSummary}</span>
            </div>
            {gaps.length > 0 ? (
              <span className={`${styles.headerBadge} ${styles.headerBadgeWarn}`}>待补查 {gaps.length}</span>
            ) : state.coverage.length > 0 ? (
              <span className={`${styles.headerBadge} ${styles.headerBadgeOk}`}>全部同步</span>
            ) : null}
            <ChevronRight size={14} />
          </summary>
          <div className={styles.diagBody}>
            {(state.progress || gaps.length > 0) && (
              <div className={styles.diagBar}>
                <div className={styles.diagRunMeta}>
                  <span className={styles.diagRunTitle}>
                    {state.progress
                      ? `最近整理 · ${scopeTime(state.progress.finishedAt || state.progress.startedAt)}`
                      : "来源同步存在未完成项"}
                  </span>
                  {state.progress && (
                    <span className={styles.diagRunSub}>
                      {state.progress.calls.length} 次模型调用 · 已知用量 {totalTokens.toLocaleString()}{" "}
                      tokens
                    </span>
                  )}
                </div>
                {gaps.length > 0 && (
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={locked || Boolean(options.unavailable)}
                    onClick={() => void retrySources(gaps.slice(0, 160).map((c) => c.source))}
                  >
                    <RotateCw size={12} />
                    补查 {Math.min(gaps.length, 160)} 个未完成的来源
                  </Button>
                )}
              </div>
            )}

            {state.progress && state.progress.issues.length > 0 && (
              <div className={styles.diagIssues}>
                {state.progress.issues.map((issue, idx) => (
                  <p key={idx}>{formatUserFacingLoomIssue(issue)}</p>
                ))}
              </div>
            )}

            {!state.coverage.length ? (
              <div className={styles.diagEmpty}>暂无读取记录，待下次整理后展示各来源覆盖情况。</div>
            ) : (
              <div className={styles.diagList}>
                {state.coverage.map((c) => {
                  const meta = c.paused ? { label: "已暂停", cls: "" } : STATUS_META[c.status];
                  return (
                    <div key={c.source} className={styles.diagRow}>
                      <div className={styles.diagRowHead}>
                        <span className={styles.diagRowName}>{c.label}</span>
                        <span className={`${styles.headerBadge} ${meta.cls}`}>{meta.label}</span>
                      </div>
                      <div className={styles.diagRowMeta}>
                        <span>
                          收到 {c.received} 条 · 已处理 {c.processed}/{c.blocks} 条
                          {c.next ? " · 还有下一页" : ""}
                        </span>
                        {c.from && (
                          <span>
                            {scopeTime(c.from)} – {scopeTime(c.until)}
                          </span>
                        )}
                      </div>
                      {c.gaps.map((g, i) => (
                        <p key={i} className={styles.diagRowGap}>
                          {g}
                        </p>
                      ))}
                      {c.clearedAt && (
                        <div className={styles.diagRowActions}>
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={locked || Boolean(c.paused) || Boolean(options.unavailable)}
                            onClick={() => void retrySources([c.source], c.source)}
                          >
                            允许重新读取清除前的原件…
                          </Button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </details>
      </div>
    </section>
  );
}
