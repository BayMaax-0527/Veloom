import { formatLocaleDateTime } from "@veloom/shared/I18n.js";
import { useState } from "react";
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
import type { OfficialCliUsageProbe, ProviderInfo, UsageStatsSummary } from "../../../shared/src/Types.js";
import {
  formatCosts,
  formatReportedTokens,
  formatTokens,
  providerNames,
  RANGE_OPTIONS,
  refreshOfficialClis,
  useOfficialCliUsage,
} from "./UsageData.js";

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

function formatDateTime(iso: string | null): string {
  if (!iso) return "—";
  try {
    return (
      formatLocaleDateTime(new Date(iso), {
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      }) || iso
    );
  } catch {
    return iso;
  }
}

export function UsageTrend({ stats }: { stats: UsageStatsSummary }) {
  const [chartMetric, setChartMetric] = useState<"tokens" | "turns">("tokens");
  const dailySeries = stats.daily;
  const maxDailyValue = dailySeries.reduce(
    (max, day) => Math.max(max, chartMetric === "tokens" ? day.totalTokens : day.turns),
    0
  );
  const peakLabel =
    maxDailyValue > 0
      ? chartMetric === "tokens"
        ? `峰值 ${formatTokens(maxDailyValue)}`
        : `峰值 ${maxDailyValue} 轮`
      : null;
  return (
    <section className="vl-usage-panel">
      <div className="vl-usage-panel-head">
        <div>
          <h3>每日使用趋势</h3>
          <p>
            {RANGE_OPTIONS.find((opt) => opt.id === stats.range)?.label} · 按本地日期
            {peakLabel ? ` · ${peakLabel}` : ""}
          </p>
        </div>
        <div className="vl-segmented" role="group" aria-label="趋势指标">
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
            <span>执行轮次</span>
          </button>
        </div>
      </div>

      {!dailySeries.some((day) => (chartMetric === "tokens" ? day.reportedTokenTurns > 0 : day.turns > 0)) ? (
        <div className="vl-usage-empty-chart">
          <Database size={18} />
          <div>
            <strong>{stats.totals.turns ? "本范围的执行均未上报 Token 用量" : "本范围暂无执行记录"}</strong>
            {stats.totals.turns > 0 && <p>切换到执行轮次可查看每日活动。</p>}
          </div>
        </div>
      ) : (
        <div className="vl-usage-chart" role="group" aria-label="每日用量柱状图">
          {dailySeries.map((day, index) => {
            const val = chartMetric === "tokens" ? day.totalTokens : day.turns;
            const pct = maxDailyValue > 0 ? (val / maxDailyValue) * 100 : 0;
            const tokenParts =
              day.reportedTokenTurns > 0
                ? `（输入 ${formatTokens(day.inputTokens)} / 输出 ${formatTokens(day.outputTokens)}）`
                : "";
            const tooltip = [
              day.date,
              `Tokens ${formatReportedTokens(day.totalTokens, day)}${tokenParts}`,
              `用量已上报 ${day.reportedTokenTurns}/${day.turns} 轮（含定时 ${day.scheduleRuns}）`,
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
  const costSummary = formatCosts(stats.totals.costsByCurrency);
  return (
    <details className="vl-usage-financials vl-usage-source" open={defaultOpen || undefined}>
      <summary>
        <ChevronRight size={13} className="vl-usage-fin-chevron" />
        <span>费用、上下文与耗时</span>
      </summary>
      <dl>
        <div>
          <dt>上报费用</dt>
          <dd>{costSummary || (stats.totals.turns ? "未上报" : "—")}</dd>
        </div>
        <div>
          <dt>上下文峰值</dt>
          <dd>{stats.totals.maxContextUsed > 0 ? formatTokens(stats.totals.maxContextUsed) : "—"}</dd>
        </div>
        <div>
          <dt>上下文窗口上限</dt>
          <dd>{stats.totals.maxContextSize > 0 ? formatTokens(stats.totals.maxContextSize) : "—"}</dd>
        </div>
        <div>
          <dt>平均每轮耗时</dt>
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
  const providerLabelMap = providerNames(providers);
  const maxProviderTokens = stats.byProvider.reduce((max, p) => Math.max(max, p.totalTokens), 1);
  return (
    <>
      {!hideProviderTable && (
        <section className="vl-usage-panel">
          <div className="vl-usage-panel-head">
            <div>
              <h3>按引擎分布</h3>
            </div>
          </div>
          {stats.byProvider.length === 0 ? (
            <div className="vl-usage-empty-inline">当前时间范围内尚无引擎调用记录。</div>
          ) : (
            <div className="vl-usage-table" role="table" aria-label="按引擎分布" tabIndex={0}>
              <div role="row" className="vl-usage-thead">
                <span role="columnheader">引擎</span>
                <span role="columnheader">通道</span>
                <span role="columnheader" className="num">
                  轮次
                </span>
                <span role="columnheader" className="num">
                  输入 / 输出
                </span>
                <span role="columnheader" className="num">
                  总 Tokens
                </span>
                <span role="columnheader" className="num">
                  均耗时
                </span>
              </div>
              {stats.byProvider.map((row) => {
                const ratio = Math.min(100, Math.round((row.totalTokens / maxProviderTokens) * 100));
                return (
                  <div role="row" className="vl-usage-trow" key={row.providerId}>
                    <div role="cell" className="vl-usage-engine-cell">
                      <span className="vl-usage-engine-name">
                        {providerLabelMap[row.providerId] || row.providerId}
                      </span>
                      <div className="vl-usage-share-bar">
                        <div className="vl-usage-share-fill" style={{ width: `${ratio}%` }} />
                      </div>
                    </div>
                    <div role="cell">
                      <span className="pill-tag">{row.kind === "acp" ? "官方 CLI" : "直连 API"}</span>
                    </div>
                    <span role="cell" className="num">
                      {row.turns}
                      {row.scheduleRuns > 0 ? ` (${row.scheduleRuns} 定时)` : ""}
                    </span>
                    <span role="cell" className="num muted">
                      {row.reportedTokenTurns > 0
                        ? `${formatTokens(row.inputTokens)} / ${formatTokens(row.outputTokens)}`
                        : "未上报"}
                    </span>
                    <span
                      role="cell"
                      className="num strong"
                      title={`用量已上报 ${row.reportedTokenTurns}/${row.turns} 轮`}
                    >
                      {formatReportedTokens(row.totalTokens, row)}
                    </span>
                    <span role="cell" className="num muted">
                      {formatDuration(row.avgDurationMs)}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      )}

      {includeModelsAndEvents && (
        <>
          <section className="vl-usage-panel">
            <div className="vl-usage-panel-head">
              <div>
                <h3>按模型分布</h3>
                <p>统计各具体模型 ID 的累计调用轮次与官方上报 Tokens。</p>
              </div>
            </div>
            {stats.byModel.length === 0 ? (
              <div className="vl-usage-empty-inline">当前时间范围内尚无模型调用记录。</div>
            ) : (
              <div className="vl-usage-table is-model" role="table" aria-label="按模型分布" tabIndex={0}>
                <div role="row" className="vl-usage-thead">
                  <span role="columnheader">模型 ID</span>
                  <span role="columnheader">所属引擎</span>
                  <span role="columnheader" className="num">
                    轮次
                  </span>
                  <span role="columnheader" className="num">
                    总 Tokens
                  </span>
                  <span role="columnheader" className="num">
                    最近使用
                  </span>
                </div>
                {stats.byModel.map((m) => (
                  <div role="row" className="vl-usage-trow" key={`${m.providerId}:${m.modelId}`}>
                    <span role="cell" className="mono">
                      {m.modelId}
                    </span>
                    <span role="cell" className="muted">
                      {providerLabelMap[m.providerId] || m.providerId}
                    </span>
                    <span role="cell" className="num">
                      {m.turns}
                    </span>
                    <span
                      role="cell"
                      className="num strong"
                      title={`用量已上报 ${m.reportedTokenTurns}/${m.turns} 轮`}
                    >
                      {formatReportedTokens(m.totalTokens, m)}
                    </span>
                    <span role="cell" className="num muted">
                      {formatDateTime(m.lastUsedAt)}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className="vl-usage-panel">
            <div className="vl-usage-panel-head">
              <div>
                <h3>最近执行账本（最近 30 条）</h3>
                <p>每次对话轮次与定时任务执行完成后自动写入本地 SQLite。</p>
              </div>
            </div>
            {stats.recentEvents.length === 0 ? (
              <div className="vl-usage-empty-inline">尚无执行流水记录。</div>
            ) : (
              <div className="vl-usage-table is-events" role="table" aria-label="最近执行账本" tabIndex={0}>
                <div role="row" className="vl-usage-thead">
                  <span role="columnheader">时间</span>
                  <span role="columnheader">来源</span>
                  <span role="columnheader">引擎 / 模型</span>
                  <span role="columnheader" className="num">
                    Tokens
                  </span>
                  <span role="columnheader" className="num">
                    上下文
                  </span>
                  <span role="columnheader" className="num">
                    耗时
                  </span>
                </div>
                {stats.recentEvents.map((ev) => (
                  <div role="row" className="vl-usage-trow" key={ev.id}>
                    <span role="cell" className="num muted">
                      {formatDateTime(ev.createdAt)}
                    </span>
                    <div role="cell">
                      <span className="pill-tag">
                        {
                          {
                            chat: "对话",
                            schedule: "定时任务",
                            loom_manual: "手动更新脉络",
                            loom_auto: "后台更新脉络",
                            loom_post_chat: "对话后整理",
                          }[ev.source]
                        }
                      </span>
                    </div>
                    <div role="cell" className="vl-usage-event-engine">
                      <span>{providerLabelMap[ev.providerId] || ev.providerId}</span>
                      {ev.modelId && <span className="mono muted">{ev.modelId}</span>}
                    </div>
                    <span role="cell" className="num strong">
                      {ev.tokensReported ? formatTokens(ev.totalTokens) : "未上报"}
                    </span>
                    <span role="cell" className="num muted">
                      {ev.contextUsed > 0 ? formatTokens(ev.contextUsed) : "—"}
                    </span>
                    <span role="cell" className="num muted">
                      {formatDuration(ev.durationMs)}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </section>
        </>
      )}
    </>
  );
}

export function OfficialCliDiagnostics() {
  const { probes: cliProbes, pending: probingClis, error: probeError } = useOfficialCliUsage();
  const [expandedModelsByCli, setExpandedModelsByCli] = useState<Record<string, boolean>>({});
  const readyCliCount = cliProbes?.filter((c) => c.ready).length ?? 0;
  const archiveCounts = (cliProbes ?? [])
    .map((probe) => probe.savedConversations)
    .filter((count): count is number => typeof count === "number" && Number.isFinite(count) && count >= 0);

  const renderCliCard = (probe: OfficialCliUsageProbe) => {
    const failed = !probe.installed || probe.healthStatus === "error";
    const healthy = probe.healthStatus === "ok";
    const healthLabel = { ok: "诊断正常", warn: "诊断提示", error: "诊断异常", unknown: "未上报诊断" }[
      probe.healthStatus
    ];
    const modelsExpanded = Boolean(expandedModelsByCli[probe.providerId]);
    return (
      <div className="vl-usage-cli-card" key={probe.providerId}>
        <div className="vl-usage-cli-head">
          <div className="vl-usage-cli-title">
            <span className={`vl-cred-dot ${probe.ready ? "ready" : "missing"}`} />
            <strong>{probe.label}</strong>
            {probe.installed && <small>{probe.ready ? "适配器可用" : "适配器未就绪"}</small>}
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
              <span>{probe.installed ? healthLabel : "未安装"}</span>
            </span>
          </div>
        </div>

        <div className="vl-usage-cli-path">
          {probe.cliPath || "未在 PATH 中检测到该官方 CLI（可在「设置 → 模型与引擎」指定路径）"}
        </div>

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
          <p className="vl-usage-cli-summary">CLI 状态回执 · {probe.authStatus}</p>
        )}
        {probe.savedConversations != null &&
          !probe.metrics.some((metric) => metric.label.includes("会话")) && (
            <p className="vl-usage-cli-summary">本机归档会话 · {probe.savedConversations}</p>
          )}
        {probe.diskUsage && !probe.metrics.some((metric) => metric.value === probe.diskUsage) && (
          <p className="vl-usage-cli-summary">本机归档占用 · {probe.diskUsage}</p>
        )}

        {probe.healthSummary && <div className="vl-usage-cli-summary">{probe.healthSummary}</div>}

        {probe.availableModels.length > 0 && (
          <div className="vl-usage-cli-models">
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
              <span>官方 CLI 返回的可用模型（{probe.availableModels.length}）</span>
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
            <span>官方命令：{probe.commandsExecuted.join("  ·  ")}</span>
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
              ? `${readyCliCount} / ${cliProbes.length} 个 CLI 与适配器可用`
              : "本机 CLI 状态"}
          </h3>
          <p>
            {cliProbes?.[0]
              ? `最近成功探测于 ${formatDateTime(cliProbes[0].probedAt)}`
              : "手动运行本机官方 CLI 的状态命令。"}
          </p>
        </div>
        <button
          type="button"
          className="vl-modal-pill-btn vl-official-probe"
          disabled={probingClis}
          onClick={() => void refreshOfficialClis()}
        >
          <RefreshCw size={13} className={probingClis ? "spin" : ""} />
          <span>{probingClis ? "探测中…" : cliProbes ? "重新探测" : "探测本机 CLI"}</span>
        </button>
      </div>
      {probeError && (
        <div className="error-banner" role="alert">
          探测失败。{probeError}
        </div>
      )}
      {probingClis && (
        <div className="vl-usage-loading-box" role="status">
          <Loader2 size={16} className="spin" />
          正在探测本机 CLI…
        </div>
      )}
      {cliProbes?.length ? (
        <>
          <p className="vl-cli-archives">
            {archiveCounts.length
              ? `已上报的本地归档会话共 ${archiveCounts.reduce((sum, count) => sum + count, 0).toLocaleString()} 个（${archiveCounts.length}/${cliProbes.length} 个 CLI 上报）`
              : "本次探测未返回本地归档会话数。"}
          </p>
          <div className="vl-usage-cli-stack">{cliProbes.map(renderCliCard)}</div>
        </>
      ) : (
        !probingClis &&
        !probeError && (
          <div className="vl-usage-empty-inline">
            {cliProbes
              ? "探测完成，未返回任何 CLI。"
              : "尚未探测。点击「探测本机 CLI」查看安装、登录与诊断状态。"}
          </div>
        )
      )}
    </section>
  );
}
