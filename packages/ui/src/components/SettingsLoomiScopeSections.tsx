import { formatLocaleNumber, type I18nKey } from "@veloom/shared/I18n.js";
import type { CoreOptions, CoreSelection, CoreState } from "@veloom/shared/LoomCoreTypes";
import { formatUserFacingLoomIssue } from "@veloom/shared/LoomIssueFormatter";
import { ChevronRight, RotateCw } from "lucide-react";
import { useState } from "react";
import { useT } from "../app/UseLocale.js";
import { Button } from "../primitives/Button.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import { hasSourceGap } from "./CoreOverview.js";
import { included, sourceGroups } from "./CoreSettingsScope.js";
import { CoreSettingsSources, type ScopeCategory } from "./CoreSettingsSources.js";
import { saveBeforeLoomScopeChange } from "./LoomEditorSaves.js";
import { LoomiUnavailable } from "./SettingsLoomiControls.js";
import styles from "./SettingsLoomiScopeSections.module.css";
import { useLoomiChanges } from "./LoomiScope.js";
import { scopeTime, LoomiIdentity, LoomiReadReview, LoomiSourceActions } from "./LoomiScopeDetails.js";
import { permissionReview, type ReadReview } from "./LoomiScopePermissions.js";

interface Props {
  loomiName?: string;
  state: CoreState | null;
  onRefresh?: () => Promise<void>;
  defaultSourcesOpen?: boolean;
}

const SOURCE_TABS: Array<{ id: "all" | ScopeCategory; labelKey: I18nKey }> = [
  { id: "all", labelKey: "sc.scope.tabAll" },
  { id: "workspace", labelKey: "sc.scope.tabWorkspace" },
  { id: "chat", labelKey: "sc.scope.tabChat" },
  { id: "capture", labelKey: "sc.scope.tabCapture" },
  { id: "mail", labelKey: "sc.scope.tabMail" },
  { id: "calendar", labelKey: "sc.scope.tabCalendar" },
  { id: "plugins", labelKey: "sc.scope.tabPlugins" },
];

const STATUS_META = {
  complete: { labelKey: "sc.scope.statusComplete" as I18nKey, cls: styles.headerBadgeOk },
  failed: { labelKey: "sc.scope.statusFailed" as I18nKey, cls: styles.headerBadgeDanger },
  pending: { labelKey: "sc.scope.statusPending" as I18nKey, cls: "" },
  partial: { labelKey: "sc.scope.statusPartial" as I18nKey, cls: styles.headerBadgeWarn },
  disabled: { labelKey: "sc.scope.statusDisabled" as I18nKey, cls: "" },
} as const;

export function SettingsLoomiScopeSections({
  state,
  onRefresh,
  loomiName,
  defaultSourcesOpen = false,
}: Props) {
  const { locale, t } = useT();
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

  if (!state || !options) {
    return (
      <section className="vl-settings-section">
        <div className="vl-settings-list">
          <LoomiUnavailable
            loomi={{
              displayName: loomiName ?? "Loomi",
              options: undefined,
              saving: false,
              save: async () => false,
              refresh: onRefresh,
            }}
          />
        </div>
      </section>
    );
  }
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
        throw new Error(t("sc.scope.unsavedEdits"));
      }
      const core = getVeloomClient().loom2.core;
      if (reset && !(await core.resetSourceClear(reset, liveOptions.revision)).reset) return false;
      await core.retry(ids);
    });
  }

  const ruleSummary =
    options.selection.name || options.selection.role || options.selection.rules
      ? [
          options.selection.name && t("sc.scope.namePrefix", { value: options.selection.name }),
          options.selection.role && t("sc.scope.rolePrefix", { value: options.selection.role }),
          options.selection.rules && t("sc.scope.rulesLen", { count: options.selection.rules.length }),
        ]
          .filter(Boolean)
          .join(" · ")
      : t("sc.scope.ruleEmpty");

  const sourceSummary =
    authorizedCount > 0
      ? t("sc.scope.sourceAuthorized", { count: authorizedCount })
      : t("sc.scope.sourceEmpty");

  const coverageSummary =
    gaps.length > 0
      ? t("sc.scope.coverageGaps", { gaps: gaps.length, total: state.coverage.length })
      : state.coverage.length > 0
        ? t("sc.scope.coverageSynced", { total: state.coverage.length })
        : t("sc.scope.coverageEmpty");

  const totalTokens = state.progress ? state.progress.calls.reduce((n, c) => n + (c.tokens ?? 0), 0) : 0;

  return (
    <section className="vl-settings-section">
      <header>
        <div>
          <h3>{t("sc.scope.sectionTitle")}</h3>
          <p className="vl-settings-section-note">{t("sc.scope.sectionNote")}</p>
        </div>
        {gaps.length > 0 ? (
          <span className={`${styles.headerBadge} ${styles.headerBadgeWarn}`}>
            {t("sc.scope.badgeGaps", { count: gaps.length })}
          </span>
        ) : authorizedCount > 0 ? (
          <span className={`${styles.headerBadge} ${styles.headerBadgeOk}`}>
            {t("sc.scope.badgeAuthorized", { count: authorizedCount })}
          </span>
        ) : null}
      </header>

      <div className="vl-settings-list">
        {changes.error && (
          <div role="alert" className={styles.alertBanner}>
            <span>{changes.error}</span>
            <Button size="sm" variant="ghost" onClick={changes.refresh} disabled={changes.saving}>
              {t("sc.common.refresh")}
            </Button>
          </div>
        )}

        {change && (
          <LoomiReadReview
            key={`${change.options.revision}:${change.review?.title ?? ""}:${JSON.stringify(change.patch)}`}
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
              <span className="vl-setting-label">{t("sc.scope.identityTitle")}</span>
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

        <details className="vl-settings-disclosure" open={defaultSourcesOpen ? true : undefined}>
          <summary>
            <div className="vl-disclosure-summary-copy">
              <span className="vl-setting-label">{t("sc.scope.sourcesTitle")}</span>
              <span className="vl-disclosure-summary-sub">{sourceSummary}</span>
            </div>
            <ChevronRight size={14} />
          </summary>
          <div className={styles.sourcesBody}>
            <div className={styles.categoryBar} role="toolbar" aria-label={t("sc.scope.filterAria")}>
              {SOURCE_TABS.map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  className={styles.categoryPill}
                  aria-pressed={category === tab.id}
                  onClick={() => setCategory(tab.id)}
                >
                  {t(tab.labelKey)}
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
              <span className="vl-setting-label">{t("sc.scope.diagTitle")}</span>
              <span className="vl-disclosure-summary-sub">{coverageSummary}</span>
            </div>
            {gaps.length > 0 ? (
              <span className={`${styles.headerBadge} ${styles.headerBadgeWarn}`}>
                {t("sc.scope.badgePending", { count: gaps.length })}
              </span>
            ) : state.coverage.length > 0 ? (
              <span className={`${styles.headerBadge} ${styles.headerBadgeOk}`}>
                {t("sc.scope.badgeAllSynced")}
              </span>
            ) : null}
            <ChevronRight size={14} />
          </summary>
          <div className={styles.diagBody}>
            {(state.progress || gaps.length > 0) && (
              <div className={styles.diagBar}>
                <div className={styles.diagRunMeta}>
                  <span className={styles.diagRunTitle}>
                    {state.progress
                      ? t("sc.scope.lastRun", {
                          time: scopeTime(state.progress.finishedAt || state.progress.startedAt),
                        })
                      : t("sc.scope.incompleteSync")}
                  </span>
                  {state.progress && (
                    <span className={styles.diagRunSub}>
                      {t("sc.scope.runStats", {
                        calls: state.progress.calls.length,
                        tokens: formatLocaleNumber(totalTokens, undefined, locale),
                      })}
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
                    {t("sc.scope.retryGaps", { count: Math.min(gaps.length, 160) })}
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
              <div className={styles.diagEmpty}>{t("sc.scope.diagEmpty")}</div>
            ) : (
              <div className={styles.diagList}>
                {state.coverage.map((c) => {
                  const meta = c.paused
                    ? { labelKey: "sc.common.paused" as I18nKey, cls: "" }
                    : STATUS_META[c.status];
                  return (
                    <div key={c.source} className={styles.diagRow}>
                      <div className={styles.diagRowHead}>
                        <span className={styles.diagRowName}>{c.label}</span>
                        <span className={`${styles.headerBadge} ${meta.cls}`}>{t(meta.labelKey)}</span>
                      </div>
                      <div className={styles.diagRowMeta}>
                        <span>
                          {t("sc.scope.rowStats", {
                            received: c.received,
                            processed: c.processed,
                            blocks: c.blocks,
                          })}
                          {c.next ? t("sc.scope.rowHasNext") : ""}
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
                            {t("sc.scope.allowReread")}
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
