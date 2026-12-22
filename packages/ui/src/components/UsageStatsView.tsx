import { useEffect, useRef, useState } from "react";
import { Activity, BarChart3, Cpu, Loader2, RefreshCw } from "lucide-react";
import type { ProjectRecord, ProviderInfo, UsageRange } from "../../../shared/src/Types.js";
import { useT } from "../app/UseLocale.js";
import type { UsageScopeMode, UsageSidebarTab } from "./UsageStatsSidebar.js";
import {
  formatReportedTokens,
  formatTokens,
  RANGE_OPTIONS,
  useOfficialCliUsage,
  useUsageLedger,
} from "./UsageData.js";
import {
  OfficialCliDiagnostics,
  UsageLedgerDetails,
  UsagePerformance,
  UsageTrend,
} from "./UsageStatsDetails.js";

interface UsageStatsViewProps {
  activeTab: UsageSidebarTab;
  scope: UsageScopeMode;
  activeProject: ProjectRecord | null;
  providers: ProviderInfo[];
  onCliSummaryChange?: (readyCount: number, totalCount: number) => void;
  onTurnsChange?: (turns: number) => void;
}

export function UsageStatsView({
  activeTab,
  scope,
  activeProject,
  providers,
  onCliSummaryChange,
  onTurnsChange,
}: UsageStatsViewProps) {
  const { t } = useT();
  const [range, setRange] = useState<UsageRange>("7d");
  const showLedger = activeTab !== "clis";
  const projectMissing = scope === "project" && !activeProject;
  const ledger = useUsageLedger(
    range,
    scope === "project" ? (activeProject?.id ?? null) : null,
    showLedger && !projectMissing
  );
  const { stats } = ledger;
  const { probes } = useOfficialCliUsage();
  const listeners = useRef({ onCliSummaryChange, onTurnsChange });
  listeners.current = { onCliSummaryChange, onTurnsChange };

  useEffect(() => {
    if (stats) listeners.current.onTurnsChange?.(stats.totals.turns);
  }, [stats]);
  useEffect(() => {
    if (probes)
      listeners.current.onCliSummaryChange?.(probes.filter((probe) => probe.ready).length, probes.length);
  }, [probes]);

  return (
    <div className="vl-usage-page">
      {/* Floating Capsule Toolbar (1:1 evercalc-next style) */}
      <div className="vl-floating-toolbar">
        <div className="vl-floating-capsule">
          <div className="vl-floating-identity">
            <BarChart3 size={14} />
            <span>
              {activeTab === "overview"
                ? t("sp.usage.titleOverview")
                : activeTab === "clis"
                  ? t("sp.usage.titleClis")
                  : t("sp.usage.navBreakdown")}
            </span>
          </div>
          <span className="vl-floating-divider" />
          <span className="vl-usage-scope-pill">
            {showLedger
              ? scope === "project"
                ? activeProject?.name || t("sp.usage.noProject")
                : t("sp.usage.allProjects")
              : t("sp.usage.thisDevice")}
          </span>
        </div>

        {showLedger && (
          <div className="vl-floating-capsule">
            <div className="vl-floating-seg" role="group" aria-label={t("sp.usage.rangeGroupAria")}>
              {RANGE_OPTIONS.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  aria-pressed={range === opt.id}
                  className={`vl-floating-seg-btn ${range === opt.id ? "active" : ""}`}
                  onClick={() => setRange(opt.id)}
                >
                  {opt.label}
                </button>
              ))}
            </div>
            <span className="vl-floating-divider" />
            <button
              type="button"
              className="vl-floating-btn"
              disabled={ledger.loading || projectMissing}
              onClick={ledger.refresh}
            >
              <RefreshCw size={13} className={ledger.loading ? "spin" : ""} />
              {t("sp.usage.refreshLedger")}
            </button>
          </div>
        )}
      </div>
      <div className="vl-usage-scroll">
        <div className="vl-usage-container">
          {showLedger && projectMissing && (
            <p className="vl-usage-empty-inline">{t("sp.usage.selectProjectPrompt")}</p>
          )}
          {ledger.loading && (
            <div className="vl-usage-loading-box" role="status">
              <Loader2 size={16} className="spin" />
              {t("sp.usage.loadingLedger")}
            </div>
          )}
          {ledger.error && (
            <div className="error-banner" role="alert">
              {t("sp.usage.loadLedgerError", { error: ledger.error })}
            </div>
          )}
          {activeTab === "overview" && stats && !projectMissing && (
            <>
              <div className="vl-usage-metrics">
                <div className="vl-usage-metric">
                  <div className="vl-usage-kpi-head">
                    <span>{t("sp.usage.totalTokens")}</span>
                    <Cpu size={14} />
                  </div>
                  <strong className="vl-usage-kpi-value">
                    {formatReportedTokens(stats.totals.totalTokens, stats.totals)}
                  </strong>
                  <details className="vl-usage-source">
                    <summary>
                      {t("sp.usage.engineReportedTurns", {
                        reported: stats.totals.reportedTokenTurns,
                        turns: stats.totals.turns,
                      })}
                    </summary>
                    <p>{t("sp.usage.tokensSummaryDesc")}</p>
                    {stats.totals.reportedTokenTurns > 0 && (
                      <p>
                        {t("sp.usage.tokensBreakdown", {
                          input: formatTokens(stats.totals.inputTokens),
                          output: formatTokens(stats.totals.outputTokens),
                          cached: formatTokens(stats.totals.cachedTokens),
                        })}
                      </p>
                    )}
                  </details>
                </div>
                <div className="vl-usage-metric">
                  <div className="vl-usage-kpi-head">
                    <span>{t("sp.common.turns")}</span>
                    <Activity size={14} />
                  </div>
                  <strong className="vl-usage-kpi-value">{stats.totals.turns.toLocaleString()}</strong>
                  <details className="vl-usage-source">
                    <summary>
                      {t("sp.usage.turnsSummary", {
                        chat: stats.totals.chatTurns,
                        schedule: stats.totals.scheduleRuns,
                        loom: stats.totals.loomTurns,
                      })}
                    </summary>
                    <p>
                      {t("sp.usage.turnsDesc", {
                        sessions: stats.localActivity.totalSessions,
                        messages: stats.localActivity.assistantMessages,
                      })}
                    </p>
                  </details>
                </div>
              </div>
              <UsageTrend stats={stats} />
              <UsagePerformance stats={stats} />
            </>
          )}
          {activeTab === "clis" && <OfficialCliDiagnostics />}
          {stats &&
            (activeTab === "breakdown" || (activeTab === "overview" && stats.byProvider.length > 0)) && (
              <UsageLedgerDetails
                stats={stats}
                providers={providers}
                includeModelsAndEvents={activeTab === "breakdown"}
              />
            )}
        </div>
      </div>
    </div>
  );
}
