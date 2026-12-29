import { formatLocaleDateTime, type VeloomLocale } from "@veloom/shared/I18n.js";
import { type CSSProperties, useState } from "react";
import { useT } from "../app/UseLocale.js";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Database,
  Loader2,
  RefreshCw,
  Terminal,
  XCircle,
} from "lucide-react";
import type { OfficialCliUsageProbe, ProviderInfo, UsageStatsSummary } from "@veloom/shared";
import {
  formatCosts,
  formatReportedTokens,
  formatTokens,
  providerNames,
  RANGE_OPTIONS,
  refreshOfficialClis,
  useOfficialCliUsage,
} from "./UsageData.js";

const USAGE_TABLE_STYLE: CSSProperties = { borderCollapse: "collapse", borderSpacing: 0 };
const USAGE_TH_STYLE: CSSProperties = { fontWeight: "inherit", textAlign: "left", padding: 0 };
const USAGE_TH_NUM_STYLE: CSSProperties = { fontWeight: "inherit", padding: 0 };
const USAGE_TD_STYLE: CSSProperties = { padding: 0 };

function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "—";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(1)} s`;
}

function formatDateShort(isoDate: string): string {
  const parts = isoDate.split("-");
  if (parts.length === 3) return `${parts[1]}/${parts[2]}`;
  return isoDate;
}

function formatDateTime(iso: string | null, locale?: VeloomLocale): string {
  if (!iso) return "—";
  try {
    return (
      formatLocaleDateTime(
        new Date(iso),
        {
          month: "2-digit",
          day: "2-digit",
          hour: "2-digit",
          minute: "2-digit",
        },
        locale
      ) || iso
    );
  } catch {
    return iso;
  }
}

export function UsageTrend({ stats }: { stats: UsageStatsSummary }) {
  const { t } = useT();
  const [chartMetric, setChartMetric] = useState<"tokens" | "turns">("tokens");
  const dailySeries = stats.daily;
  const maxDailyValue = dailySeries.reduce(
    (max, day) => Math.max(max, chartMetric === "tokens" ? day.totalTokens : day.turns),
    0
  );
  const peakLabel =
    maxDailyValue > 0
      ? chartMetric === "tokens"
        ? t("sp.usage.peakTokens", { value: formatTokens(maxDailyValue) })
        : t("sp.usage.peakTurns", { count: maxDailyValue })
      : null;
  return (
    <section className="vl-usage-panel">
      <div className="vl-usage-panel-head">
        <div>
          <h3>{t("sp.usage.dailyTrend")}</h3>
          <p>
            {RANGE_OPTIONS.find((opt) => opt.id === stats.range)?.label} · {t("sp.usage.byLocalDate")}
            {peakLabel ? ` · ${peakLabel}` : ""}
          </p>
        </div>
        <div className="vl-segmented" role="group" aria-label={t("sp.usage.trendMetricAria")}>
          <button
            type="button"
            aria-pressed={chartMetric === "tokens"}
            className="vl-segmented-tab"
            onClick={() => setChartMetric("tokens")}
          >
            <span>Tokens</span>
          </button>
          <button
            type="button"
            aria-pressed={chartMetric === "turns"}
            className="vl-segmented-tab"
            onClick={() => setChartMetric("turns")}
          >
            <span>{t("sp.common.turns")}</span>
          </button>
        </div>
      </div>

      {!dailySeries.some((day) => (chartMetric === "tokens" ? day.reportedTokenTurns > 0 : day.turns > 0)) ? (
        <div className="vl-usage-empty-chart">
          <Database size={18} />
          <div>
            <strong>
              {stats.totals.turns ? t("sp.usage.emptyUnreportedTokens") : t("sp.usage.emptyNoTurns")}
            </strong>
            {stats.totals.turns > 0 && <p>{t("sp.usage.switchToTurnsHint")}</p>}
          </div>
        </div>
      ) : (
        <div className="vl-usage-chart" role="group" aria-label={t("sp.usage.dailyChartAria")}>
          {dailySeries.map((day, index) => {
            const val = chartMetric === "tokens" ? day.totalTokens : day.turns;
            const pct = maxDailyValue > 0 ? (val / maxDailyValue) * 100 : 0;
            const tokenParts =
              day.reportedTokenTurns > 0
                ? t("sp.usage.ioParen", {
                    input: formatTokens(day.inputTokens),
                    output: formatTokens(day.outputTokens),
                  })
                : "";
            const tooltip = [
              day.date,
              `Tokens ${formatReportedTokens(day.totalTokens, day)}${tokenParts}`,
              t("sp.usage.reportedWithSchedule", {
                reported: day.reportedTokenTurns,
                turns: day.turns,
                schedules: day.scheduleRuns,
              }),
            ].join("\n");
            const showLabel =
              dailySeries.length <= 10 ||
              index === 0 ||
              index === dailySeries.length - 1 ||
              index % Math.ceil(dailySeries.length / 7) === 0;
            return (
              <div
                className="vl-usage-bar-col"
                key={day.date}
                title={tooltip}
                aria-label={tooltip}
                role="img"
              >
                <div className="vl-usage-bar-track">
                  <div
                    className={`vl-usage-bar-fill ${val > 0 ? "has-val" : ""}`}
                    style={{ height: `${pct}%` }}
                  />
                </div>
                <span className="vl-usage-bar-label">{showLabel ? formatDateShort(day.date) : ""}</span>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

export function UsagePerformance({
  stats,
  defaultOpen = false,
}: {
  stats: UsageStatsSummary;
  defaultOpen?: boolean;
}) {
  const { t } = useT();
  const costSummary = formatCosts(stats.totals.costsByCurrency);
  return (
    <details className="vl-usage-financials vl-usage-source" open={defaultOpen || undefined}>
      <summary>
        <ChevronRight size={13} className="vl-usage-fin-chevron" />
        <span>{t("sp.usage.perfSummary")}</span>
      </summary>
      <dl>
        <div>
          <dt>{t("sp.usage.reportedCost")}</dt>
          <dd>{costSummary || (stats.totals.turns ? t("sp.common.unreported") : "—")}</dd>
        </div>
        <div>
          <dt>{t("sp.usage.peakContext")}</dt>
          <dd>{stats.totals.maxContextUsed > 0 ? formatTokens(stats.totals.maxContextUsed) : "—"}</dd>
        </div>
        <div>
          <dt>{t("sp.usage.maxContextWindow")}</dt>
          <dd>{stats.totals.maxContextSize > 0 ? formatTokens(stats.totals.maxContextSize) : "—"}</dd>
        </div>
        <div>
          <dt>{t("sp.usage.avgTurnDuration")}</dt>
          <dd>{formatDuration(stats.totals.avgDurationMs)}</dd>
        </div>
      </dl>
    </details>
  );
}

interface LedgerDetailsProps {
  stats: UsageStatsSummary;
  providers: ProviderInfo[];
  includeModelsAndEvents: boolean;
  hideProviderTable?: boolean;
}
export function UsageLedgerDetails({
  stats,
  providers,
  includeModelsAndEvents,
  hideProviderTable = false,
}: LedgerDetailsProps) {
  const { t, locale } = useT();
  const providerLabelMap = providerNames(providers);
  const maxProviderTokens = stats.byProvider.reduce((max, p) => Math.max(max, p.totalTokens), 1);
  return (
    <>
      {!hideProviderTable && (
        <section className="vl-usage-panel">
          <div className="vl-usage-panel-head">
            <div>
              <h3>{t("sp.usage.byEngineTitle")}</h3>
            </div>
          </div>
          {stats.byProvider.length === 0 ? (
            <div className="vl-usage-empty-inline">{t("sp.usage.byEngineEmpty")}</div>
          ) : (
            <table
              className="vl-usage-table"
              style={USAGE_TABLE_STYLE}
              aria-label={t("sp.usage.byEngineTitle")}
            >
              <thead>
                <tr className="vl-usage-thead">
                  <th scope="col" style={USAGE_TH_STYLE}>
                    {t("sp.usage.colEngine")}
                  </th>
                  <th scope="col" style={USAGE_TH_STYLE}>
                    {t("sp.usage.colChannel")}
                  </th>
                  <th scope="col" className="num" style={USAGE_TH_NUM_STYLE}>
                    {t("sp.usage.colTurns")}
                  </th>
                  <th scope="col" className="num" style={USAGE_TH_NUM_STYLE}>
                    {t("sp.usage.colIo")}
                  </th>
                  <th scope="col" className="num" style={USAGE_TH_NUM_STYLE}>
                    {t("sp.usage.colTotalTokens")}
                  </th>
                  <th scope="col" className="num" style={USAGE_TH_NUM_STYLE}>
                    {t("sp.usage.colAvgDuration")}
                  </th>
                </tr>
              </thead>
              <tbody>
                {stats.byProvider.map((row) => {
                  const ratio = Math.min(100, Math.round((row.totalTokens / maxProviderTokens) * 100));
                  return (
                    <tr className="vl-usage-trow" key={row.providerId}>
                      <td className="vl-usage-engine-cell" style={USAGE_TD_STYLE}>
                        <span className="vl-usage-engine-name">
                          {providerLabelMap[row.providerId] || row.providerId}
                        </span>
                        <div className="vl-usage-share-bar">
                          <div className="vl-usage-share-fill" style={{ width: `${ratio}%` }} />
                        </div>
                      </td>
                      <td style={USAGE_TD_STYLE}>
                        <span className="pill-tag">
                          {row.kind === "acp" ? t("sp.common.officialCli") : t("sp.common.directApi")}
                        </span>
                      </td>
                      <td className="num" style={USAGE_TD_STYLE}>
                        {row.turns}
                        {row.scheduleRuns > 0 ? t("sp.usage.scheduleParen", { count: row.scheduleRuns }) : ""}
                      </td>
                      <td className="num muted" style={USAGE_TD_STYLE}>
                        {row.reportedTokenTurns > 0
                          ? `${formatTokens(row.inputTokens)} / ${formatTokens(row.outputTokens)}`
                          : t("sp.common.unreported")}
                      </td>
                      <td
                        className="num strong"
                        style={USAGE_TD_STYLE}
                        title={t("sp.usage.reportedTurns", {
                          reported: row.reportedTokenTurns,
                          turns: row.turns,
                        })}
                      >
                        {formatReportedTokens(row.totalTokens, row)}
                      </td>
                      <td className="num muted" style={USAGE_TD_STYLE}>
                        {formatDuration(row.avgDurationMs)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </section>
      )}

      {includeModelsAndEvents && (
        <>
          <section className="vl-usage-panel">
            <div className="vl-usage-panel-head">
              <div>
                <h3>{t("sp.usage.byModelTitle")}</h3>
                <p>{t("sp.usage.byModelDesc")}</p>
              </div>
            </div>
            {stats.byModel.length === 0 ? (
              <div className="vl-usage-empty-inline">{t("sp.usage.byModelEmpty")}</div>
            ) : (
              <table
                className="vl-usage-table is-model"
                style={USAGE_TABLE_STYLE}
                aria-label={t("sp.usage.byModelTitle")}
              >
                <thead>
                  <tr className="vl-usage-thead">
                    <th scope="col" style={USAGE_TH_STYLE}>
                      {t("sp.usage.colModelId")}
                    </th>
                    <th scope="col" style={USAGE_TH_STYLE}>
                      {t("sp.usage.colProvider")}
                    </th>
                    <th scope="col" className="num" style={USAGE_TH_NUM_STYLE}>
                      {t("sp.usage.colTurns")}
                    </th>
                    <th scope="col" className="num" style={USAGE_TH_NUM_STYLE}>
                      {t("sp.usage.colTotalTokens")}
                    </th>
                    <th scope="col" className="num" style={USAGE_TH_NUM_STYLE}>
                      {t("sp.usage.colLastUsed")}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {stats.byModel.map((m) => (
                    <tr className="vl-usage-trow" key={`${m.providerId}:${m.modelId}`}>
                      <td className="mono" style={USAGE_TD_STYLE}>
                        {m.modelId}
                      </td>
                      <td className="muted" style={USAGE_TD_STYLE}>
                        {providerLabelMap[m.providerId] || m.providerId}
                      </td>
                      <td className="num" style={USAGE_TD_STYLE}>
                        {m.turns}
                      </td>
                      <td
                        className="num strong"
                        style={USAGE_TD_STYLE}
                        title={t("sp.usage.reportedTurns", {
                          reported: m.reportedTokenTurns,
                          turns: m.turns,
                        })}
                      >
                        {formatReportedTokens(m.totalTokens, m)}
                      </td>
                      <td className="num muted" style={USAGE_TD_STYLE}>
                        {formatDateTime(m.lastUsedAt, locale)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>

          <section className="vl-usage-panel">
            <div className="vl-usage-panel-head">
              <div>
                <h3>{t("sp.usage.recentLedgerTitle")}</h3>
                <p>{t("sp.usage.recentLedgerDesc")}</p>
              </div>
            </div>
            {stats.recentEvents.length === 0 ? (
              <div className="vl-usage-empty-inline">{t("sp.usage.recentLedgerEmpty")}</div>
            ) : (
              <table
                className="vl-usage-table is-events"
                style={USAGE_TABLE_STYLE}
                aria-label={t("sp.usage.recentLedgerAria")}
              >
                <thead>
                  <tr className="vl-usage-thead">
                    <th scope="col" style={USAGE_TH_STYLE}>
                      {t("sp.usage.colTime")}
                    </th>
                    <th scope="col" style={USAGE_TH_STYLE}>
                      {t("sp.usage.colSource")}
                    </th>
                    <th scope="col" style={USAGE_TH_STYLE}>
                      {t("sp.usage.colEngineModel")}
                    </th>
                    <th scope="col" className="num" style={USAGE_TH_NUM_STYLE}>
                      Tokens
                    </th>
                    <th scope="col" className="num" style={USAGE_TH_NUM_STYLE}>
                      {t("sp.usage.colContext")}
                    </th>
                    <th scope="col" className="num" style={USAGE_TH_NUM_STYLE}>
                      {t("sp.usage.colDuration")}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {stats.recentEvents.map((ev) => (
                    <tr className="vl-usage-trow" key={ev.id}>
                      <td className="num muted" style={USAGE_TD_STYLE}>
                        {formatDateTime(ev.createdAt, locale)}
                      </td>
                      <td style={USAGE_TD_STYLE}>
                        <span className="pill-tag">
                          {
                            {
                              chat: t("sp.usage.srcChat"),
                              schedule: t("sp.usage.srcSchedule"),
                              loom_manual: t("sp.usage.srcLoomManual"),
                              loom_auto: t("sp.usage.srcLoomAuto"),
                              loom_post_chat: t("sp.usage.srcLoomPostChat"),
                            }[ev.source]
                          }
                        </span>
                      </td>
                      <td className="vl-usage-event-engine" style={USAGE_TD_STYLE}>
                        <span>{providerLabelMap[ev.providerId] || ev.providerId}</span>
                        {ev.modelId && <span className="mono muted">{ev.modelId}</span>}
                      </td>
                      <td className="num strong" style={USAGE_TD_STYLE}>
                        {ev.tokensReported ? formatTokens(ev.totalTokens) : t("sp.common.unreported")}
                      </td>
                      <td className="num muted" style={USAGE_TD_STYLE}>
                        {ev.contextUsed > 0 ? formatTokens(ev.contextUsed) : "—"}
                      </td>
                      <td className="num muted" style={USAGE_TD_STYLE}>
                        {formatDuration(ev.durationMs)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>
        </>
      )}
    </>
  );
}

export function OfficialCliDiagnostics() {
  const { t, locale } = useT();
  const { probes: cliProbes, pending: probingClis, error: probeError } = useOfficialCliUsage();
  const [expandedModelsByCli, setExpandedModelsByCli] = useState<Record<string, boolean>>({});
  const readyCliCount = cliProbes?.filter((c) => c.ready).length ?? 0;
  const archiveCounts = (cliProbes ?? [])
    .map((probe) => probe.savedConversations)
    .filter((count): count is number => typeof count === "number" && Number.isFinite(count) && count >= 0);

  const renderCliCard = (probe: OfficialCliUsageProbe) => {
    const failed = !probe.installed || probe.healthStatus === "error";
    const healthy = probe.healthStatus === "ok";
    const healthLabel = {
      ok: t("sp.usage.healthOk"),
      warn: t("sp.usage.healthWarn"),
      error: t("sp.usage.healthError"),
      unknown: t("sp.usage.healthUnknown"),
    }[probe.healthStatus];
    const modelsExpanded = Boolean(expandedModelsByCli[probe.providerId]);
    return (
      <div className="vl-usage-cli-card" key={probe.providerId}>
        <div className="vl-usage-cli-head">
          <div className="vl-usage-cli-title">
            <span className={`vl-cred-dot ${probe.ready ? "ready" : "missing"}`} />
            <strong>{probe.label}</strong>
            {probe.installed && (
              <small>{probe.ready ? t("sp.usage.adapterAvailable") : t("sp.usage.adapterUnavailable")}</small>
            )}
            <span className="pill-tag">{probe.vendor}</span>
            {probe.version && <span className="pill-tag">{probe.version}</span>}
          </div>
          <div className="vl-usage-cli-badges">
            {probe.installed && <span className="vl-usage-latency">{probe.latencyMs} ms</span>}
            <span
              className="sched-run-status"
              data-status={failed ? "failed" : healthy ? "succeeded" : "running"}
            >
              {failed ? (
                <XCircle size={11} />
              ) : healthy ? (
                <CheckCircle2 size={11} />
              ) : (
                <AlertTriangle size={11} />
              )}
              <span>{probe.installed ? healthLabel : t("sp.usage.notInstalled")}</span>
            </span>
          </div>
        </div>

        <div className="vl-usage-cli-path">{probe.cliPath || t("sp.usage.cliNotInPath")}</div>

        {probe.installed && probe.metrics.length > 0 && (
          <div className="vl-usage-cli-metrics">
            {probe.metrics.map((m) => (
              <div className="vl-usage-cli-metric" key={`${probe.providerId}:${m.label}`}>
                <span className="vl-usage-cli-metric-label">{m.label}</span>
                <span className="vl-usage-cli-metric-val" title={m.value}>
                  {m.value}
                </span>
              </div>
            ))}
          </div>
        )}

        {probe.authStatus && !probe.metrics.some((metric) => metric.value === probe.authStatus) && (
          <p className="vl-usage-cli-summary">{t("sp.usage.cliAuthReceipt", { status: probe.authStatus })}</p>
        )}
        {probe.savedConversations != null &&
          !probe.metrics.some(
            (metric) =>
              // i18n-allow-cjk: deduplicate backend probe metric label
              metric.label.includes("会话") || /session|conversation/i.test(metric.label)
          ) && (
            <p className="vl-usage-cli-summary">
              {t("sp.usage.cliArchivedSessions", { count: probe.savedConversations })}
            </p>
          )}
        {probe.diskUsage && !probe.metrics.some((metric) => metric.value === probe.diskUsage) && (
          <p className="vl-usage-cli-summary">{t("sp.usage.cliArchiveDisk", { size: probe.diskUsage })}</p>
        )}

        {probe.healthSummary && <div className="vl-usage-cli-summary">{probe.healthSummary}</div>}

        {probe.availableModels.length > 0 && (
          <div>
            <button
              type="button"
              className="vl-usage-models-toggle"
              aria-expanded={modelsExpanded}
              onClick={() =>
                setExpandedModelsByCli((prev) => ({
                  ...prev,
                  [probe.providerId]: !prev[probe.providerId],
                }))
              }
            >
              {modelsExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              <span>{t("sp.usage.cliAvailableModels", { count: probe.availableModels.length })}</span>
            </button>
            {modelsExpanded && (
              <div className="mcp-test-tools" style={{ marginTop: 8 }}>
                {probe.availableModels.map((m) => (
                  <span className="mcp-tool-pill" key={m}>
                    {m}
                  </span>
                ))}
              </div>
            )}
          </div>
        )}

        {probe.commandsExecuted.length > 0 && (
          <div className="vl-usage-cli-cmds">
            <Terminal size={11} />
            <span>{t("sp.usage.cliCommands", { commands: probe.commandsExecuted.join("  ·  ") })}</span>
          </div>
        )}
      </div>
    );
  };
  return (
    <section className="vl-usage-section-block">
      <div className="vl-usage-block-head">
        <div>
          <h3>
            {cliProbes?.length
              ? t("sp.usage.cliReadyRatio", { ready: readyCliCount, total: cliProbes.length })
              : t("sp.usage.localCliStatus")}
          </h3>
          <p>
            {cliProbes?.[0]
              ? t("sp.usage.cliProbedAt", { time: formatDateTime(cliProbes[0].probedAt, locale) })
              : t("sp.usage.cliManualProbeDesc")}
          </p>
        </div>
        <button
          type="button"
          className="vl-modal-pill-btn vl-official-probe"
          disabled={probingClis}
          onClick={() => void refreshOfficialClis()}
        >
          <RefreshCw size={13} className={probingClis ? "spin" : ""} />
          <span>
            {probingClis
              ? t("sp.usage.probing")
              : cliProbes
                ? t("sp.usage.reprobe")
                : t("sp.usage.probeLocalCli")}
          </span>
        </button>
      </div>
      {probeError && (
        <div className="error-banner" role="alert">
          {t("sp.usage.probeFailed", { error: probeError })}
        </div>
      )}
      {probingClis && (
        <div className="vl-usage-loading-box" role="status">
          <Loader2 size={16} className="spin" />
          {t("sp.usage.probingLocalCli")}
        </div>
      )}
      {cliProbes?.length ? (
        <>
          <p className="vl-cli-archives">
            {archiveCounts.length
              ? t("sp.usage.cliArchiveTotal", {
                  total: archiveCounts.reduce((sum, count) => sum + count, 0).toLocaleString(),
                  reporting: archiveCounts.length,
                  count: cliProbes.length,
                })
              : t("sp.usage.cliArchiveNone")}
          </p>
          <div className="vl-usage-cli-stack">{cliProbes.map(renderCliCard)}</div>
        </>
      ) : (
        !probingClis &&
        !probeError && (
          <div className="vl-usage-empty-inline">
            {cliProbes ? t("sp.usage.cliProbeEmpty") : t("sp.usage.cliNotProbedYet")}
          </div>
        )
      )}
    </section>
  );
}
