import React, { useEffect, useMemo, useState } from "react";
import {
  Activity,
  BarChart3,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Cpu,
  Database,
  Loader2,
  RefreshCw,
  Terminal,
  AlertTriangle,
  XCircle,
} from "lucide-react";
import type {
  OfficialCliUsageProbe,
  ProjectRecord,
  ProviderInfo,
  UsageRange,
  UsageStatsSummary,
} from "../../../shared/src/types.js";
import "./usage-stats.css";
import type { UsageScopeMode, UsageSidebarTab } from "./UsageStatsSidebar.js";

interface UsageStatsViewProps {
  activeTab: UsageSidebarTab;
  scope: UsageScopeMode;
  activeProject: ProjectRecord | null;
  providers: ProviderInfo[];
}

const RANGE_OPTIONS: ReadonlyArray<{ id: UsageRange; label: string }> = [
  { id: "today", label: "今日" },
  { id: "7d", label: "近 7 天" },
  { id: "30d", label: "近 30 天" },
  { id: "all", label: "全部" },
];

function formatTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return n.toLocaleString();
}

function formatReportedTokens(n: number, group?: { turns: number; reportedTokenTurns: number }): string {
  if (!group?.turns) return "—";
  return group.reportedTokenTurns === 0 ? "未上报" : formatTokens(n);
}

function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "—";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(1)} s`;
}

function formatCost(amount: number, currency: string): string {
  const prefix = currency === "USD" ? "$" : `${currency} `;
  return `${prefix}${amount < 0.01 ? amount.toFixed(4) : amount.toFixed(2)}`;
}

function formatDateShort(isoDate: string): string {
  const parts = isoDate.split("-");
  if (parts.length === 3) return `${parts[1]}/${parts[2]}`;
  return isoDate;
}

function formatDateTime(iso: string | null): string {
  if (!iso) return "—";
  try {
    return new Date(iso).toLocaleString("zh-CN", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return iso;
  }
}

let cachedCliProbes: OfficialCliUsageProbe[] | null = null;
let pendingCliProbes: Promise<OfficialCliUsageProbe[]> | null = null;

function readCliProbes() {
  if (!pendingCliProbes) {
    pendingCliProbes = window.veloom.usage.probeOfficialClis()
      .then((list) => {
        cachedCliProbes = list;
        return list;
      })
      .finally(() => { pendingCliProbes = null; });
  }
  return pendingCliProbes;
}

export function UsageStatsView({
  activeTab,
  scope,
  activeProject,
  providers,
}: UsageStatsViewProps) {
  const [range, setRange] = useState<UsageRange>("7d");
  const [chartMetric, setChartMetric] = useState<"tokens" | "turns">("tokens");
  const [refreshId, setRefreshId] = useState(0);
  const [ledger, setLedger] = useState<{ key: string; stats?: UsageStatsSummary; error?: string } | null>(null);
  const [cliProbes, setCliProbes] = useState<OfficialCliUsageProbe[] | null>(() => cachedCliProbes);
  const [probeRequest, setProbeRequest] = useState(() => pendingCliProbes);
  const probingClis = probeRequest !== null;
  const [probeError, setProbeError] = useState<string | null>(null);
  const [expandedModelsByCli, setExpandedModelsByCli] = useState<Record<string, boolean>>({});

  const showLedger = activeTab !== "clis";
  const projectMissing = scope === "project" && !activeProject;
  const effectiveProjectId = scope === "project" ? activeProject?.id ?? null : null;
  const requestKey = JSON.stringify([effectiveProjectId, range, refreshId]);
  const stats = ledger?.key === requestKey ? ledger.stats : undefined;
  const ledgerError = ledger?.key === requestKey ? ledger.error : undefined;
  const loadingStats = showLedger && !projectMissing && !stats && !ledgerError;

  useEffect(() => {
    if (!showLedger || projectMissing) return;
    let current = true;
    void window.veloom.usage.getStats(range, effectiveProjectId).then(
      (data) => { if (current) setLedger({ key: requestKey, stats: data }); },
      (error) => { if (current) setLedger({ key: requestKey, error: String(error?.message || error || "读取失败") }); }
    );
    return () => { current = false; };
  }, [showLedger, projectMissing, range, effectiveProjectId, requestKey]);

  useEffect(() => {
    if (!probeRequest) return;
    let current = true;
    void probeRequest.then(
      (list) => { if (current) setCliProbes(list); },
      (error) => { if (current) setProbeError(error instanceof Error ? error.message : String(error)); }
    ).finally(() => { if (current) setProbeRequest(null); });
    return () => { current = false; };
  }, [probeRequest]);

  const providerLabelMap = useMemo(() => {
    const map: Record<string, string> = {
      antigravity: "Antigravity (agy)",
      codex: "Codex (codex)",
      claude: "Claude Code (claude)",
      gemini: "Gemini CLI (gemini)",
    };
    for (const p of providers) {
      map[p.id] = p.kind === "api" ? `${p.label}（API）` : `${p.label}`;
    }
    return map;
  }, [providers]);

  const readyCliCount = cliProbes?.filter((c) => c.ready).length ?? 0;
  const archiveCounts = (cliProbes ?? []).map((probe) => probe.savedConversations)
    .filter((count): count is number => typeof count === "number" && Number.isFinite(count) && count >= 0);
  const dailySeries = stats?.daily ?? [];
  const costSummary = Object.entries(stats?.totals.costsByCurrency ?? {})
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([currency, amount]) => formatCost(amount, currency))
    .join(" · ");
  const maxDailyValue = useMemo(() => {
    let max = 0;
    for (const d of dailySeries) {
      const v = chartMetric === "tokens" ? d.totalTokens : d.turns;
      if (v > max) max = v;
    }
    return max;
  }, [dailySeries, chartMetric]);

  const maxProviderTokens = useMemo(() => {
    let max = 0;
    for (const p of stats?.byProvider ?? []) {
      if (p.totalTokens > max) max = p.totalTokens;
    }
    return max || 1;
  }, [stats?.byProvider]);

  const renderCliCard = (probe: OfficialCliUsageProbe) => {
    const modelsExpanded = Boolean(expandedModelsByCli[probe.providerId]);
    return (
      <div className="vl-usage-cli-card" key={probe.providerId}>
        <div className="vl-usage-cli-head">
          <div className="vl-usage-cli-title">
            <span className={`vl-cred-dot ${probe.ready ? "ready" : "missing"}`} />
            <strong>{probe.label}</strong>
            <span className="pill-tag">{probe.vendor}</span>
            {probe.version && <span className="pill-tag">{probe.version}</span>}
          </div>
          <div className="vl-usage-cli-badges">
            {probe.installed && (
              <span className="vl-usage-latency">{probe.latencyMs} ms</span>
            )}
            <span
              className="sched-run-status"
              data-status={
                !probe.installed
                  ? "failed"
                  : probe.healthStatus === "ok"
                    ? "succeeded"
                    : "running"
              }
            >
              {probe.installed ? (
                probe.healthStatus === "ok" ? (
                  <CheckCircle2 size={11} />
                ) : (
                  <AlertTriangle size={11} />
                )
              ) : (
                <XCircle size={11} />
              )}
              <span>{probe.ready ? "已就绪" : probe.installed ? "部分就绪" : "未安装"}</span>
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

        {probe.healthSummary && (
          <div className="vl-usage-cli-summary">{probe.healthSummary}</div>
        )}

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
    <div className="vl-usage-page">
      {/* Floating Capsule Toolbar (1:1 evercalc-next style) */}
      <div className="vl-floating-toolbar">
        <div className="vl-floating-capsule">
          <div className="vl-floating-identity">
            <BarChart3 size={14} />
            <span>
              {activeTab === "overview"
                ? "用量总览"
                : activeTab === "clis"
                  ? "官方 CLI 实时状态"
                  : "引擎与模型明细"}
            </span>
          </div>
          <span className="vl-floating-divider" />
          <span className="vl-usage-scope-pill">
            {showLedger ? scope === "project" ? activeProject?.name || "未打开项目" : "全部项目" : "此设备"}
          </span>
        </div>

        <div className="vl-floating-capsule">
          {showLedger && (
            <>
              <div className="vl-floating-seg" role="group" aria-label="统计时间范围">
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
            </>
          )}
          <button
            type="button"
            className="vl-floating-btn"
            disabled={showLedger ? loadingStats || projectMissing : probingClis}
            onClick={() => {
              if (showLedger) {
                setRefreshId((id) => id + 1);
              } else {
                setProbeError(null);
                setProbeRequest(readCliProbes());
              }
            }}
          >
            <RefreshCw size={13} className={(showLedger ? loadingStats : probingClis) ? "spin" : ""} />
            <span>{showLedger ? "刷新账本" : probingClis ? "探测中…" : cliProbes ? "重新探测" : "探测本机 CLI"}</span>
          </button>
        </div>
      </div>

      <div className="vl-usage-scroll">
        <div className="vl-usage-container">
          {showLedger && projectMissing && <p className="vl-usage-empty-inline">请先选择项目，或切换到全部项目。</p>}
          {loadingStats && <div className="vl-usage-loading-box" role="status"><Loader2 size={16} className="spin" />正在读取账本…</div>}
          {showLedger && ledgerError && <div className="error-banner" role="alert">无法读取账本。{ledgerError}</div>}

          {activeTab === "overview" && stats && !projectMissing && (
            <>
              <div className="vl-usage-metrics">
                <div className="vl-usage-metric">
                  <div className="vl-usage-kpi-head"><span>累计 Tokens</span><Cpu size={14} /></div>
                  <strong className="vl-usage-kpi-value">{formatReportedTokens(stats.totals.totalTokens, stats.totals)}</strong>
                  <details className="vl-usage-source">
                    <summary>引擎上报 · {stats.totals.reportedTokenTurns}/{stats.totals.turns} 轮</summary>
                    <p>汇总当前范围内官方 CLI（ACP）与直连 API 返回的 Token 用量。</p>
                    {stats.totals.reportedTokenTurns > 0 && <p>输入 {formatTokens(stats.totals.inputTokens)} · 输出 {formatTokens(stats.totals.outputTokens)} · 缓存 {formatTokens(stats.totals.cachedTokens)}</p>}
                  </details>
                </div>
                <div className="vl-usage-metric">
                  <div className="vl-usage-kpi-head"><span>执行轮次</span><Activity size={14} /></div>
                  <strong className="vl-usage-kpi-value">{stats.totals.turns.toLocaleString()}</strong>
                  <details className="vl-usage-source">
                    <summary>对话 {stats.totals.chatTurns} · 定时 {stats.totals.scheduleRuns}</summary>
                    <p>每次执行在本地账本中计为一轮。本范围另有 {stats.localActivity.totalSessions} 个新会话、{stats.localActivity.assistantMessages} 条助理消息。</p>
                  </details>
                </div>
              </div>

              {/* Daily Trend Bar Chart */}
              <section className="vl-usage-panel">
                <div className="vl-usage-panel-head">
                  <div>
                    <h3>每日使用趋势</h3>
                    <p>{RANGE_OPTIONS.find((opt) => opt.id === range)?.label} · 按本地日期</p>
                  </div>
                  <div className="vl-segmented" role="tablist" aria-label="趋势指标">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={chartMetric === "tokens"}
                      className="vl-segmented-tab"
                      onClick={() => setChartMetric("tokens")}
                    >
                      <span>Tokens</span>
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={chartMetric === "turns"}
                      className="vl-segmented-tab"
                      onClick={() => setChartMetric("turns")}
                    >
                      <span>执行轮次</span>
                    </button>
                  </div>
                </div>

                {!dailySeries.some((day) => chartMetric === "tokens" ? day.reportedTokenTurns > 0 : day.turns > 0) ? (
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
                      const pct = maxDailyValue > 0 ? Math.max(val > 0 ? 6 : 0, Math.round((val / maxDailyValue) * 100)) : 0;
                      const tokenParts = day.reportedTokenTurns > 0
                        ? `（输入 ${formatTokens(day.inputTokens)} / 输出 ${formatTokens(day.outputTokens)}）`
                        : "";
                      const tooltip = [
                        day.date,
                        `Tokens ${formatReportedTokens(day.totalTokens, day)}${tokenParts}`,
                        `用量已上报 ${day.reportedTokenTurns}/${day.turns} 轮（含定时 ${day.scheduleRuns}）`,
                      ].join("\n");
                      const showLabel =
                        dailySeries.length <= 10 ||
                        index === 0 || index === dailySeries.length - 1 ||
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
                          <span className="vl-usage-bar-label">
                            {showLabel ? formatDateShort(day.date) : ""}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>

              <details className="vl-usage-financials vl-usage-source">
                <summary>费用、上下文与耗时</summary>
                <dl>
                  <div><dt>上报费用</dt><dd>{costSummary || (stats.totals.turns ? "未上报" : "—")}</dd></div>
                  <div><dt>上下文峰值</dt><dd>{stats.totals.maxContextUsed > 0 ? formatTokens(stats.totals.maxContextUsed) : "—"}</dd></div>
                  <div><dt>上下文窗口上限</dt><dd>{stats.totals.maxContextSize > 0 ? formatTokens(stats.totals.maxContextSize) : "—"}</dd></div>
                  <div><dt>平均每轮耗时</dt><dd>{formatDuration(stats.totals.avgDurationMs)}</dd></div>
                </dl>
              </details>
            </>
          )}

          {activeTab === "clis" && (
            <section className="vl-usage-section-block">
              <div className="vl-usage-block-head">
                <div>
                  <h3>{cliProbes?.length ? `${readyCliCount} / ${cliProbes.length} 个 CLI 已就绪` : "本机 CLI 状态"}</h3>
                  <p>{cliProbes?.[0] ? `最近探测于 ${formatDateTime(cliProbes[0].probedAt)}` : "按需运行各官方 CLI 的本机状态命令。"}</p>
                </div>
              </div>
              {probeError && <div className="error-banner" role="alert">探测失败。{probeError}</div>}
              {probingClis && <div className="vl-usage-loading-box" role="status"><Loader2 size={16} className="spin" />正在探测本机 CLI…</div>}
              {cliProbes?.length ? (
                <>
                  <p className="vl-cli-archives">{archiveCounts.length
                    ? `已上报的本地归档会话共 ${archiveCounts.reduce((sum, count) => sum + count, 0).toLocaleString()} 个（${archiveCounts.length}/${cliProbes.length} 个 CLI 上报）`
                    : "本次探测未返回本地归档会话数。"}</p>
                  <div className="vl-usage-cli-stack">{cliProbes.map(renderCliCard)}</div>
                </>
              ) : !probingClis && !probeError && (
                <div className="vl-usage-empty-inline">{cliProbes ? "探测完成，未返回任何 CLI。" : "尚未探测。点击「探测本机 CLI」查看安装、登录与诊断状态。"}</div>
              )}
            </section>
          )}

          {/* Breakdown & Ledger View (also shows provider table if any in overview) */}
          {stats && !projectMissing && (activeTab === "breakdown" || (activeTab === "overview" && stats.byProvider.length > 0)) && (
            <>
              <section className="vl-usage-panel">
                <div className="vl-usage-panel-head">
                  <div>
                    <h3>按引擎分布</h3>
                  </div>
                </div>
                {(stats?.byProvider.length ?? 0) === 0 ? (
                  <div className="vl-usage-empty-inline">当前时间范围内尚无引擎调用记录。</div>
                ) : (
                  <div className="vl-usage-table">
                    <div className="vl-usage-thead">
                      <span>引擎</span>
                      <span>通道</span>
                      <span className="num">轮次</span>
                      <span className="num">输入 / 输出</span>
                      <span className="num">总 Tokens</span>
                      <span className="num">均耗时</span>
                    </div>
                    {stats.byProvider.map((row) => {
                      const ratio = Math.min(
                        100,
                        Math.round(
                          (row.totalTokens / maxProviderTokens) * 100
                        )
                      );
                      return (
                        <div className="vl-usage-trow" key={row.providerId}>
                          <div className="vl-usage-engine-cell">
                            <span className="vl-usage-engine-name">
                              {providerLabelMap[row.providerId] || row.providerId}
                            </span>
                            <div className="vl-usage-share-bar">
                              <div className="vl-usage-share-fill" style={{ width: `${ratio}%` }} />
                            </div>
                          </div>
                          <div>
                            <span className="pill-tag">
                              {row.kind === "acp" ? "官方 CLI" : "直连 API"}
                            </span>
                          </div>
                          <span className="num">
                            {row.turns}
                            {row.scheduleRuns > 0 ? ` (${row.scheduleRuns} 定时)` : ""}
                          </span>
                          <span className="num muted">
                            {row.reportedTokenTurns > 0
                              ? `${formatTokens(row.inputTokens)} / ${formatTokens(row.outputTokens)}`
                              : "未上报"}
                          </span>
                          <span className="num strong" title={`用量已上报 ${row.reportedTokenTurns}/${row.turns} 轮`}>{formatReportedTokens(row.totalTokens, row)}</span>
                          <span className="num muted">{formatDuration(row.avgDurationMs)}</span>
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>

              {activeTab === "breakdown" && (
                <>
                  <section className="vl-usage-panel">
                    <div className="vl-usage-panel-head">
                      <div>
                        <h3>按模型分布</h3>
                        <p>统计各具体模型 ID 的累计调用轮次与官方上报 Tokens。</p>
                      </div>
                    </div>
                    {(stats?.byModel.length ?? 0) === 0 ? (
                      <div className="vl-usage-empty-inline">当前时间范围内尚无模型调用记录。</div>
                    ) : (
                      <div className="vl-usage-table is-model">
                        <div className="vl-usage-thead">
                          <span>模型 ID</span>
                          <span>所属引擎</span>
                          <span className="num">轮次</span>
                          <span className="num">总 Tokens</span>
                          <span className="num">最近使用</span>
                        </div>
                        {stats.byModel.map((m) => (
                          <div className="vl-usage-trow" key={`${m.providerId}:${m.modelId}`}>
                            <span className="mono">{m.modelId}</span>
                            <span className="muted">{providerLabelMap[m.providerId] || m.providerId}</span>
                            <span className="num">{m.turns}</span>
                            <span className="num strong" title={`用量已上报 ${m.reportedTokenTurns}/${m.turns} 轮`}>{formatReportedTokens(m.totalTokens, m)}</span>
                            <span className="num muted">{formatDateTime(m.lastUsedAt)}</span>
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
                    {(stats?.recentEvents.length ?? 0) === 0 ? (
                      <div className="vl-usage-empty-inline">尚无执行流水记录。</div>
                    ) : (
                      <div className="vl-usage-table is-events">
                        <div className="vl-usage-thead">
                          <span>时间</span>
                          <span>来源</span>
                          <span>引擎 / 模型</span>
                          <span className="num">Tokens</span>
                          <span className="num">上下文</span>
                          <span className="num">耗时</span>
                        </div>
                        {stats.recentEvents.map((ev) => (
                          <div className="vl-usage-trow" key={ev.id}>
                            <span className="num muted">{formatDateTime(ev.createdAt)}</span>
                            <div>
                              <span className="pill-tag">
                                {ev.source === "schedule" ? "定时任务" : "对话"}
                              </span>
                            </div>
                            <div className="vl-usage-event-engine">
                              <span>{providerLabelMap[ev.providerId] || ev.providerId}</span>
                              {ev.modelId && <span className="mono muted">{ev.modelId}</span>}
                            </div>
                            <span className="num strong">{ev.tokensReported ? formatTokens(ev.totalTokens) : "未上报"}</span>
                            <span className="num muted">
                              {ev.contextUsed > 0 ? formatTokens(ev.contextUsed) : "—"}
                            </span>
                            <span className="num muted">{formatDuration(ev.durationMs)}</span>
                          </div>
                        ))}
                      </div>
                    )}
                  </section>
                </>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
