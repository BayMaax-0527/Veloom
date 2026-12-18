import type { CoreOptions, CoreSelection, CoreState } from "@veloom/shared/LoomCoreTypes";
import { formatUserFacingLoomIssue } from "@veloom/shared/LoomIssueFormatter";
import { ChevronRight } from "lucide-react";
import { useState } from "react";
import { getVeloomClient } from "../services/VeloomClient.js";
import { hasSourceGap } from "./CoreOverview.js";
import { sourceGroups } from "./CoreSettingsScope.js";
import { CoreSettingsSources } from "./CoreSettingsSources.js";
import { saveBeforeLoomScopeChange } from "./LoomEditorSaves.js";
import { useVeloChanges } from "./VeloScope.js";
import styles from "./VeloScope.module.css";
import {
  scopeTime,
  VeloCadence,
  VeloIdentity,
  VeloReadReview,
  VeloSourceActions,
} from "./VeloScopeDetails.js";
import { permissionReview, type ReadReview } from "./VeloScopePermissions.js";

interface Props {
  state: CoreState | null;
  onRefresh?: () => Promise<void>;
}

export function SettingsVeloScopeSections({ state, onRefresh }: Props) {
  const options = state?.options;
  const [change, setChange] = useState<{
    options: CoreOptions;
    patch: Partial<CoreSelection>;
    review?: ReadReview;
  }>();
  const changes = useVeloChanges(async () => {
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
  const gaps = state.coverage.filter(hasSourceGap);
  const statusMap = {
    complete: "已读",
    failed: "失败",
    pending: "未读取",
    partial: "有缺口",
    disabled: "未启用",
  } as const;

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
          options.selection.rules && `已设规则（${options.selection.rules.length} 字）`,
        ]
          .filter(Boolean)
          .join(" · ")
      : "设置你在材料中的称呼、职责与整理边界规则";

  const coverageSummary =
    gaps.length > 0
      ? `${gaps.length} 个来源待补查 · 共记录 ${state.coverage.length} 项来源状态`
      : state.coverage.length > 0
        ? `全部已同步 · 共记录 ${state.coverage.length} 项来源状态`
        : "查看各来源读取进度、补查缺口与模型调用明细";

  return (
    <section className="vl-settings-section">
      <header>
        <div>
          <h3>视野、身份规则与读取诊断</h3>
          <p className="vl-settings-section-note">
            日常可在右上角「视野」浮层一键开关来源；完整来源明细、长段规则与读取覆盖在此统一管理。
          </p>
        </div>
      </header>

      <div className="vl-settings-list">
        {changes.error && (
          <div role="alert" className={styles.error}>
            <span>{changes.error}</span>
            <button type="button" onClick={changes.refresh} disabled={changes.saving}>
              刷新
            </button>
          </div>
        )}

        {change && (
          <div className={styles.inlineReview}>
            <VeloReadReview
              change={change}
              stale={
                options.revision !== change.options.revision ||
                options.scopeIssue !== change.options.scopeIssue
              }
              cancel={() => setChange(undefined)}
              save={(base, value) =>
                changes.save(base, value, true, () => {
                  setChange(undefined);
                })
              }
            />
          </div>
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
            <fieldset className={styles.details} disabled={!enabled || locked}>
              <VeloIdentity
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
              <span className="vl-setting-label">自动整理频率与完整读取来源</span>
              <span className="vl-disclosure-summary-sub">
                按项目、对话、记录、邮箱、日历与 MCP 工具逐项管理读取授权
              </span>
            </div>
            <ChevronRight size={14} />
          </summary>
          <div className="vl-disclosure-body">
            <fieldset className={styles.details} disabled={!enabled || locked}>
              <VeloCadence
                options={options}
                form={options.selection}
                patch={handlePatch}
                status={state.background}
              />
              <div className={styles.picker}>
                <CoreSettingsSources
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
                        <VeloSourceActions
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
            <ChevronRight size={14} />
          </summary>
          <div className="vl-disclosure-body">
            <div className={styles.details}>
              {gaps.length > 0 && (
                <button
                  type="button"
                  className={styles.link}
                  disabled={locked || Boolean(options.unavailable)}
                  onClick={() => void retrySources(gaps.slice(0, 160).map((c) => c.source))}
                >
                  补查 {Math.min(gaps.length, 160)} 个未完成的来源
                </button>
              )}
              {state.progress?.issues.map((issue, idx) => (
                <p key={idx}>{formatUserFacingLoomIssue(issue)}</p>
              ))}
              {!state.coverage.length && <small>暂无读取记录。</small>}
              {state.coverage.map((c) => (
                <div key={c.source} className={styles.section}>
                  <div className={styles.split}>
                    <strong>{c.label}</strong>
                    <small>{c.paused ? "已暂停" : statusMap[c.status]}</small>
                  </div>
                  {c.from && (
                    <small>
                      {scopeTime(c.from)} 至 {scopeTime(c.until)}
                    </small>
                  )}
                  <p>
                    收到 {c.received} 条 · 已处理 {c.processed}/{c.blocks} 条{c.next ? " · 还有下一页" : ""}
                  </p>
                  {c.gaps.map((g, i) => (
                    <p key={i}>{g}</p>
                  ))}
                  {c.clearedAt && (
                    <button
                      type="button"
                      className={styles.link}
                      disabled={locked || Boolean(c.paused) || Boolean(options.unavailable)}
                      onClick={() => void retrySources([c.source], c.source)}
                    >
                      允许重新读取清除前的原件…
                    </button>
                  )}
                </div>
              ))}
              {state.progress && (
                <div className={styles.section}>
                  <strong>
                    最近一次整理 · {scopeTime(state.progress.finishedAt || state.progress.startedAt)}
                  </strong>
                  <p>
                    {state.progress.calls.length} 次调用 · 已知用量{" "}
                    {state.progress.calls.reduce((n, c) => n + (c.tokens ?? 0), 0).toLocaleString()} tokens
                  </p>
                </div>
              )}
            </div>
          </div>
        </details>
      </div>
    </section>
  );
}
