import { formatLocaleNumber } from "@veloom/shared/I18n.js";
import { formatIpcError } from "../app/ErrorMessages.js";
import { isImeComposing } from "../app/ImeGuard.js";
import { useT } from "../app/UseLocale.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as Switch from "@radix-ui/react-switch";
import { ChevronRight, Loader2, RefreshCw } from "lucide-react";
import { BudgetNotice, budgetSubtotal } from "./BudgetNotice.js";
import type {
  AppPreferences,
  AppPreferencesPatch,
  BudgetStatusSnapshot,
  ProjectRecord,
  ProviderId,
  ProviderInfo,
  UsageRange,
  UsageStatsSummary,
} from "@veloom/shared";
import {
  OfficialCliDiagnostics,
  UsageLedgerDetails,
  UsagePerformance,
  UsageTrend,
} from "./UsageStatsDetails.js";
import {
  formatCosts,
  formatReportedTokens,
  formatTokens,
  providerNames,
  RANGE_OPTIONS,
  useUsageLedger,
} from "./UsageData.js";

const ENGINE_COLORS: Record<string, string> = {
  antigravity: "#3B82F6",
  codex: "#10B981",
  gemini: "#8B5CF6",
};
const API_COLORS = ["#0891B2", "#DB2777", "#6366F1", "#0D9488", "#EA580C"];

function formatShare(value: number | null) {
  if (value === null) return "—";
  if (value > 0 && value < 0.1) return "<0.1%";
  return `${formatLocaleNumber(value, { maximumFractionDigits: 1 })}%`;
}

function EngineUsage({ stats, providers }: { stats: UsageStatsSummary; providers: ProviderInfo[] }) {
  const { t } = useT();
  const [metric, setMetric] = useState<"tokens" | "turns">("tokens");
  const rows = useMemo(() => {
    const names = providerNames(providers);
    const usageById = new Map(stats.byProvider.map((row) => [row.providerId, row]));
    const available = new Map(providers.filter((p) => p.ready && !p.hidden).map((p) => [p.id, p]));
    const ids = new Set<ProviderId>([...available.keys(), ...usageById.keys()]);
    const denominator = metric === "tokens" ? stats.totals.totalTokens : stats.totals.turns;
    return Array.from(ids)
      .sort()
      .map((id, index) => {
        const data = usageById.get(id);
        const turns = data?.turns ?? 0;
        const reported = data?.reportedTokenTurns ?? 0;
        const tokens = data?.totalTokens ?? 0;
        const value = metric === "tokens" ? tokens : turns;
        const hasData = metric === "tokens" ? reported > 0 : turns > 0;
        const share = denominator > 0 && hasData ? (100 * value) / denominator : null;
        return {
          id,
          data,
          turns,
          reported,
          tokens,
          value,
          share,
          label: names[id] || id,
          status: !available.has(id)
            ? t("cc.usage.legacyEngine")
            : id.startsWith("api:")
              ? t("cc.usage.apiConfigured")
              : t("cc.usage.cliAdapterReady"),
          color: ENGINE_COLORS[id] || API_COLORS[index % API_COLORS.length],
        };
      })
      .sort((a, b) => b.value - a.value || b.turns - a.turns || a.label.localeCompare(b.label));
  }, [stats, providers, metric, t]);

  return (
    <section className="vl-settings-section" aria-label={t("cc.usage.engineShareTitle")}>
      <header className="vl-light-section-head">
        <h3>{t("cc.usage.engineShareTitle")}</h3>
        <div className="vl-segmented" role="group" aria-label={t("cc.usage.shareBasisAria")}>
          <button
            type="button"
            className="vl-segmented-tab"
            aria-pressed={metric === "tokens"}
            onClick={() => setMetric("tokens")}
          >
            {t("cc.usage.reportedTokens")}
          </button>
          <button
            type="button"
            className="vl-segmented-tab"
            aria-pressed={metric === "turns"}
            onClick={() => setMetric("turns")}
          >
            {t("cc.usage.turns")}
          </button>
        </div>
      </header>
      <div className="vl-light-card">
        <div className="vl-light-card-summary">
          <p className="vl-light-source">
            {metric === "tokens"
              ? t("cc.usage.reportedSummary", {
                  reported: stats.totals.reportedTokenTurns,
                  turns: stats.totals.turns,
                })
              : t("cc.usage.turnsSummary", { turns: stats.totals.turns })}
          </p>
          {rows.some((row) => row.share !== null && row.share > 0) && (
            <div className="vl-light-share-bar" aria-hidden="true">
              {rows
                .filter((row) => row.share !== null && row.share > 0)
                .map((row) => (
                  <span
                    key={row.id}
                    className="vl-light-share-seg"
                    style={{ width: `${row.share}%`, backgroundColor: row.color }}
                  />
                ))}
            </div>
          )}
        </div>
        {!rows.length ? (
          <p className="vl-light-empty-row">{t("cc.usage.emptyNoEngine")}</p>
        ) : (
          <ul className="vl-light-engines">
            {rows.map((row) => (
              <li key={row.id} className="vl-light-engine">
                <span className="vl-light-dot" style={{ backgroundColor: row.color }} aria-hidden="true" />
                <div className="vl-light-engine-name">
                  <strong>{row.label}</strong>
                  <small>{row.status}</small>
                </div>
                <div className="vl-light-engine-counts">
                  <span>
                    {row.reported
                      ? `${formatTokens(row.tokens)} Tokens`
                      : formatReportedTokens(row.tokens, row.data)}
                  </span>
                  <small>
                    {row.turns
                      ? t("cc.usage.turnsReportedMeta", { turns: row.turns, reported: row.reported })
                      : t("cc.usage.noRuns")}
                  </small>
                  {row.data && Object.keys(row.data.costsByCurrency).length > 0 && (
                    <small>{formatCosts(row.data.costsByCurrency)}</small>
                  )}
                </div>
                <strong
                  className="vl-light-share-pct"
                  role="note"
                  aria-label={
                    row.share === null
                      ? t("cc.usage.shareUnavailableAria")
                      : t("cc.usage.shareAria", { share: formatShare(row.share) })
                  }
                >
                  {formatShare(row.share)}
                </strong>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}

interface LightUsageSectionProps {
  project: ProjectRecord | null;
  providers: ProviderInfo[];
  preferences?: AppPreferences;
  onUpdatePreferences?: (patch: AppPreferencesPatch) => Promise<AppPreferences | void>;
}

export function LightUsageSection({
  project,
  providers,
  preferences,
  onUpdatePreferences,
}: LightUsageSectionProps) {
  const { t } = useT();
  const [range, setRange] = useState<UsageRange>("7d");
  const [projectOnly, setProjectOnly] = useState(false);
  const [showDetails, setShowDetails] = useState(false);
  const [budgetStatus, setBudgetStatus] = useState<BudgetStatusSnapshot | null>(null);
  const [budgetError, setBudgetError] = useState<string | null>(null);
  const [dailyDraft, setDailyDraft] = useState(
    preferences?.budget?.dailyLimitUsd ? String(preferences.budget.dailyLimitUsd) : ""
  );
  const [monthlyDraft, setMonthlyDraft] = useState(
    preferences?.budget?.monthlyLimitUsd ? String(preferences.budget.monthlyLimitUsd) : ""
  );
  const mountedRef = useRef(true);
  const committingFieldsRef = useRef(new Set<string>());
  const projectMissing = projectOnly && !project;
  const ledger = useUsageLedger(range, projectOnly ? (project?.id ?? null) : null, !projectMissing);
  const { stats } = ledger;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setDailyDraft(preferences?.budget?.dailyLimitUsd ? String(preferences.budget.dailyLimitUsd) : "");
    setMonthlyDraft(preferences?.budget?.monthlyLimitUsd ? String(preferences.budget.monthlyLimitUsd) : "");
  }, [preferences?.budget?.dailyLimitUsd, preferences?.budget?.monthlyLimitUsd]);

  const refreshBudget = useCallback(async () => {
    try {
      const snap = await getVeloomClient().settings.getBudgetStatus();
      if (mountedRef.current) setBudgetStatus(snap);
    } catch {
      if (mountedRef.current) setBudgetStatus(null);
    }
  }, []);

  useEffect(() => {
    void refreshBudget();
  }, [
    refreshBudget,
    preferences?.budget?.dailyLimitUsd,
    preferences?.budget?.monthlyLimitUsd,
    preferences?.budget?.pauseBackgroundOnLimit,
    preferences?.budget?.allowUnpricedBackground,
  ]);

  const applyBudgetPatch = async (patch: NonNullable<AppPreferencesPatch["budget"]>) => {
    if (!onUpdatePreferences) return;
    setBudgetError(null);
    try {
      await onUpdatePreferences({ budget: patch });
      await refreshBudget();
    } catch (err) {
      if (mountedRef.current) setBudgetError(formatIpcError(err, t("error.saveFailed")));
    }
  };

  const commitBudgetField = async (field: "dailyLimitUsd" | "monthlyLimitUsd", raw: string) => {
    if (!onUpdatePreferences || committingFieldsRef.current.has(field)) return;
    const savedValue = preferences?.budget?.[field] ?? null;
    const setDraft = field === "dailyLimitUsd" ? setDailyDraft : setMonthlyDraft;
    const trimmed = raw.trim();
    if (trimmed) {
      const parsed = Number(trimmed);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        setDraft(savedValue ? String(savedValue) : "");
        return;
      }
      const clean = Math.round(parsed * 100) / 100;
      const formatted = String(clean);
      setDraft(formatted);
      if (clean === savedValue) return;
      committingFieldsRef.current.add(field);
      setBudgetError(null);
      try {
        await onUpdatePreferences({ budget: { [field]: clean } });
        await refreshBudget();
      } catch (err) {
        if (mountedRef.current) {
          setDraft(savedValue ? String(savedValue) : "");
          setBudgetError(formatIpcError(err, t("error.saveFailed")));
        }
      } finally {
        committingFieldsRef.current.delete(field);
      }
      return;
    }
    setDraft("");
    if (savedValue === null) return;
    committingFieldsRef.current.add(field);
    setBudgetError(null);
    try {
      await onUpdatePreferences({ budget: { [field]: null } });
      await refreshBudget();
    } catch (err) {
      if (mountedRef.current) {
        setDraft(String(savedValue));
        setBudgetError(formatIpcError(err, t("error.saveFailed")));
      }
    } finally {
      committingFieldsRef.current.delete(field);
    }
  };

  return (
    <div className="vl-settings-stack vl-light-usage">
      <div className="vl-light-usage-controls">
        <div className="vl-light-usage-filters">
          <div className="vl-segmented" role="group" aria-label={t("cc.usage.rangeAria")}>
            {RANGE_OPTIONS.map((opt) => (
              <button
                key={opt.id}
                type="button"
                aria-pressed={range === opt.id}
                className="vl-segmented-tab"
                onClick={() => setRange(opt.id)}
              >
                {opt.label}
              </button>
            ))}
          </div>
          <div className="vl-segmented" role="group" aria-label={t("cc.usage.projectScopeAria")}>
            <button
              type="button"
              aria-pressed={!projectOnly}
              className="vl-segmented-tab"
              onClick={() => setProjectOnly(false)}
            >
              {t("cc.usage.allProjects")}
            </button>
            <button
              type="button"
              aria-pressed={projectOnly}
              className="vl-segmented-tab vl-light-project"
              disabled={!project}
              title={project?.path || t("cc.usage.noProjectOpen")}
              onClick={() => setProjectOnly(true)}
            >
              <span>{project?.name || t("cc.usage.currentProject")}</span>
            </button>
          </div>
        </div>
        <button
          type="button"
          className="vl-modal-pill-btn vl-light-refresh-btn"
          onClick={() => {
            ledger.refresh();
            void refreshBudget();
          }}
          disabled={ledger.loading || projectMissing}
        >
          <RefreshCw size={12.5} className={ledger.loading ? "spin" : ""} />
          <span>{t("cc.usage.refreshLedger")}</span>
        </button>
      </div>

      {projectMissing && (
        <p className="vl-light-notice" role="status">
          {t("cc.usage.selectProjectNotice")}
        </p>
      )}
      {ledger.loading && (
        <p className="vl-light-usage-empty" role="status">
          <Loader2 size={15} className="spin" />
          {t("cc.usage.loadingLedger")}
        </p>
      )}
      {ledger.error && (
        <p className="error-banner" role="alert">
          {t("cc.usage.loadLedgerError", { error: ledger.error })}
        </p>
      )}
      {stats && (
        <>
          <dl className="vl-light-usage-kpis">
            <div className="vl-light-kpi">
              <dt>{t("cc.usage.reportedTokens")}</dt>
              <dd>{formatReportedTokens(stats.totals.totalTokens, stats.totals)}</dd>
              <small>
                {stats.totals.reportedTokenTurns
                  ? t("cc.usage.inOutTokens", {
                      input: formatTokens(stats.totals.inputTokens),
                      output: formatTokens(stats.totals.outputTokens),
                    })
                  : stats.totals.turns
                    ? t("cc.usage.noTokenUsage")
                    : t("cc.usage.emptyRange")}
              </small>
            </div>
            <div className="vl-light-kpi">
              <dt>{t("cc.usage.turns")}</dt>
              <dd>{stats.totals.turns.toLocaleString()}</dd>
              <small>
                {t("cc.usage.turnBreakdown", {
                  chat: stats.totals.chatTurns,
                  schedule: stats.totals.scheduleRuns,
                  loom: stats.totals.loomTurns,
                })}
              </small>
            </div>
            <div className="vl-light-kpi">
              <dt>{t("cc.usage.reportedCost")}</dt>
              <dd>
                {formatCosts(stats.totals.costsByCurrency) ||
                  (stats.totals.turns ? t("cc.usage.unreported") : "—")}
              </dd>
              <small>{t("cc.usage.costByCurrencyHint")}</small>
            </div>
          </dl>
          <EngineUsage stats={stats} providers={providers} />
        </>
      )}

      {onUpdatePreferences && (
        <section className="vl-settings-section">
          <header>
            <h3>{t("cc.usage.budgetTitle")}</h3>
            <p>{t("cc.usage.budgetDesc")}</p>
          </header>
          <div className="vl-settings-list">
            {budgetError && (
              <p className="error-banner" role="alert">
                {budgetError}
              </p>
            )}
            <BudgetNotice
              status={budgetStatus}
              onAllowUnpricedBackground={() => {
                void applyBudgetPatch({ allowUnpricedBackground: true });
              }}
            />
            <div className="vl-settings-row">
              <div>
                <div className="vl-setting-label">{t("cc.usage.dailyLimitLabel")}</div>
                <p>{budgetSubtotal(budgetStatus, "daily")}</p>
              </div>
              <div className="vl-budget-field">
                <span className="vl-budget-prefix" aria-hidden="true">
                  $
                </span>
                <input
                  type="text"
                  inputMode="decimal"
                  className="vl-budget-input"
                  aria-label={t("cc.usage.dailyLimitLabel")}
                  placeholder={t("cc.usage.unlimited")}
                  value={dailyDraft}
                  onChange={(e) => setDailyDraft(e.target.value.replace(/[^0-9.]/g, ""))}
                  onBlur={(e) => void commitBudgetField("dailyLimitUsd", e.currentTarget.value)}
                  onKeyDown={(e) => {
                    if (isImeComposing(e)) return;
                    if (e.key === "Enter") {
                      e.preventDefault();
                      e.currentTarget.blur();
                    }
                  }}
                />
              </div>
            </div>

            <div className="vl-settings-row">
              <div>
                <div className="vl-setting-label">{t("cc.usage.monthlyLimitLabel")}</div>
                <p>{budgetSubtotal(budgetStatus, "monthly")}</p>
              </div>
              <div className="vl-budget-field">
                <span className="vl-budget-prefix" aria-hidden="true">
                  $
                </span>
                <input
                  type="text"
                  inputMode="decimal"
                  className="vl-budget-input"
                  aria-label={t("cc.usage.monthlyLimitAria")}
                  placeholder={t("cc.usage.unlimited")}
                  value={monthlyDraft}
                  onChange={(e) => setMonthlyDraft(e.target.value.replace(/[^0-9.]/g, ""))}
                  onBlur={(e) => void commitBudgetField("monthlyLimitUsd", e.currentTarget.value)}
                  onKeyDown={(e) => {
                    if (isImeComposing(e)) return;
                    if (e.key === "Enter") {
                      e.preventDefault();
                      e.currentTarget.blur();
                    }
                  }}
                />
              </div>
            </div>

            <div className="vl-settings-row">
              <div>
                <div className="vl-setting-label">{t("cc.usage.pauseBgLabel")}</div>
                <p>{t("cc.usage.pauseBgDesc")}</p>
              </div>
              <Switch.Root
                className="switch-root"
                aria-label={t("cc.usage.pauseBgLabel")}
                checked={Boolean(preferences?.budget?.pauseBackgroundOnLimit)}
                onCheckedChange={(checked) => void applyBudgetPatch({ pauseBackgroundOnLimit: checked })}
              >
                <Switch.Thumb className="switch-thumb" />
              </Switch.Root>
            </div>

            <div className="vl-settings-row">
              <div>
                <div className="vl-setting-label">{t("cc.usage.allowUnpricedLabel")}</div>
                <p>{t("cc.usage.allowUnpricedDesc")}</p>
              </div>
              <Switch.Root
                className="switch-root"
                aria-label={t("cc.usage.allowUnpricedLabel")}
                checked={Boolean(preferences?.budget?.allowUnpricedBackground)}
                onCheckedChange={(checked) => void applyBudgetPatch({ allowUnpricedBackground: checked })}
              >
                <Switch.Thumb className="switch-thumb" />
              </Switch.Root>
            </div>
          </div>
        </section>
      )}

      <section className="vl-settings-section" aria-label={t("cc.usage.detailsDiagAria")}>
        <header>
          <h3>{t("cc.usage.detailsDiagTitle")}</h3>
        </header>
        <div className="vl-light-disclosure-group">
          <details
            className="vl-light-disclosure"
            onToggle={(event) => setShowDetails(event.currentTarget.open)}
          >
            <summary>
              <ChevronRight size={14} className="vl-light-disclosure-chevron" />
              <span>{t("cc.usage.trendAndLedger")}</span>
            </summary>
            {showDetails && stats && (
              <div className="vl-light-detail-panels">
                <UsageTrend stats={stats} />
                <UsagePerformance stats={stats} defaultOpen />
                <UsageLedgerDetails
                  stats={stats}
                  providers={providers}
                  includeModelsAndEvents
                  hideProviderTable
                />
              </div>
            )}
          </details>
          <details className="vl-light-disclosure">
            <summary>
              <ChevronRight size={14} className="vl-light-disclosure-chevron" />
              <span>{t("cc.usage.localCliStatus")}</span>
              <small>{t("cc.usage.thisDevice")}</small>
            </summary>
            <div className="vl-light-detail-panels">
              <OfficialCliDiagnostics />
            </div>
          </details>
        </div>
      </section>
    </div>
  );
}
