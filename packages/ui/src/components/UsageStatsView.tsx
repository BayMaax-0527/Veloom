import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  BarChart3,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Cpu,
  Database,
  Loader2,
  RefreshCw,
  ShieldCheck,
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
import type { UsageScopeMode, UsageSidebarTab } from "./UsageStatsSidebar.js";

interface UsageStatsViewProps {
  activeTab: UsageSidebarTab;
  scope: UsageScopeMode;
  activeProject: ProjectRecord | null;
  providers: ProviderInfo[];
  onCliSummaryChange?: (readyCount: number, totalCount: number) => void;
  onTurnsChange?: (turns: number) => void;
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
  if (!group) return "—";
  return group.turns > 0 && group.reportedTokenTurns === 0 ? "未上报" : formatTokens(n);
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

export function UsageStatsView({
  activeTab,
  scope,
  activeProject,
  providers,
  onCliSummaryChange,
  onTurnsChange,
}: UsageStatsViewProps) {
  const [range, setRange] = useState<UsageRange>("7d");
  const [chartMetric, setChartMetric] = useState<"tokens" | "turns">("tokens");
  const [stats, setStats] = useState<UsageStatsSummary | null>(null);
  const [loadingStats, setLoadingStats] = useState(true);
  const [cliProbes, setCliProbes] = useState<OfficialCliUsageProbe[]>(() => cachedCliProbes ?? []);
  const [probingClis, setProbingClis] = useState(false);
  const [expandedModelsByCli, setExpandedModelsByCli] = useState<Record<string, boolean>>({});
  const [errorText, setErrorText] = useState<string | null>(null);

  const onCliSummaryRef = useRef(onCliSummaryChange);
  onCliSummaryRef.current = onCliSummaryChange;
  const onTurnsRef = useRef(onTurnsChange);
  onTurnsRef.current = onTurnsChange;

  const effectiveProjectId = scope === "project" && activeProject ? activeProject.id : null;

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

  const loadStats = useCallback(async () => {
    setLoadingStats(true);
    setErrorText(null);
    try {
      const res = await window.veloom.usage.getStats(range, effectiveProjectId);
      setStats(res);
      onTurnsRef.current?.(res.totals.turns || res.localActivity.assistantMessages);
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingStats(false);
    }
  }, [range, effectiveProjectId]);

  const probeClis = useCallback(async () => {
    setProbingClis(true);
    try {
      const list = await window.veloom.usage.probeOfficialClis();
      cachedCliProbes = list;
      setCliProbes(list);
      onCliSummaryRef.current?.(list.filter((c) => c.ready).length, list.length);
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : String(err));
    } finally {
      setProbingClis(false);
    }
  }, []);

  useEffect(() => {
    void loadStats();
  }, [loadStats]);

  useEffect(() => {
    if (cachedCliProbes) {
      onCliSummaryRef.current?.(
        cachedCliProbes.filter((c) => c.ready).length,
        cachedCliProbes.length
      );
      return;
    }
    void probeClis();
  }, [probeClis]);

  const readyCliCount = useMemo(() => cliProbes.filter((c) => c.ready).length, [cliProbes]);
  const totalCliSavedConversations = useMemo(
    () => cliProbes.reduce((acc, c) => acc + (c.savedConversations ?? 0), 0),
    [cliProbes]
  );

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

  const renderCliCard = (probe: OfficialCliUsageProbe, compact = false) => {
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
          <div className={`vl-usage-cli-metrics ${compact ? "is-compact" : ""}`}>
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

        {!compact && probe.availableModels.length > 0 && (
          <div className="vl-usage-cli-models">
            <button
              type="button"
              className="vl-usage-models-toggle"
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
            {effectiveProjectId && activeProject ? `项目：${activeProject.name}` : "全部项目"}
          </span>
        </div>

        <div className="vl-floating-capsule">
          <div className="vl-floating-seg" role="tablist" aria-label="统计时间范围">
            {RANGE_OPTIONS.map((opt) => (
              <button
                key={opt.id}
                type="button"
                role="tab"
                aria-selected={range === opt.id}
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
            disabled={probingClis || loadingStats}
            onClick={() => {
              void loadStats();
              void probeClis();
            }}
          >
            <RefreshCw size={13} className={probingClis || loadingStats ? "spin" : ""} />
            <span>{probingClis ? "探测中…" : "刷新 CLI 探测"}</span>
          </button>
        </div>
      </div>

      <div className="vl-usage-scroll">
        <div className="vl-usage-container">
          {/* Compliance Banner */}
          <div className="vl-usage-compliance-banner">
            <ShieldCheck size={15} className="vl-usage-compliance-icon" />
            <div className="vl-usage-compliance-text">
              <strong>纯官方 CLI 合规统计</strong>
              <span>
                实时诊断仅执行本机官方 CLI 原生命令（如 <code>agy conversations list</code>、<code>agy models</code>、<code>codex login status</code>、<code>codex doctor --json</code>）；Token 与轮次来自标准 ACP 协议及本地 SQLite 账本，绝不使用反代、抓包或非官方配额接口。
              </span>
            </div>
          </div>

          {errorText && <div className="error-banner">{errorText}</div>}

          {/* KPI Cards (Always shown in overview, summarized cleanly) */}
          {activeTab === "overview" && (
            <>
              <div className="vl-usage-kpi-grid">
                <div className="vl-usage-kpi-card">
                  <div className="vl-usage-kpi-head">
                    <span>官方协议累计 Tokens</span>
                    <Cpu size={14} />
                  </div>
                  <div className="vl-usage-kpi-value">
                    {formatReportedTokens(stats?.totals.totalTokens ?? 0, stats?.totals)}
                  </div>
                  <div className="vl-usage-kpi-sub">
                    {stats && stats.totals.reportedTokenTurns > 0 &&
                      `输入 ${formatTokens(stats.totals.inputTokens)} · 输出 ${formatTokens(stats.totals.outputTokens)} `}
                    {(stats?.totals.cachedTokens ?? 0) > 0
                      ? ` · 缓存 ${formatTokens(stats?.totals.cachedTokens ?? 0)}`
                      : ""}
                    {stats && stats.totals.turns > stats.totals.reportedTokenTurns
                      ? `（${stats.totals.turns - stats.totals.reportedTokenTurns} 轮未上报）`
                      : ""}
                  </div>
                </div>

                <div className="vl-usage-kpi-card">
                  <div className="vl-usage-kpi-head">
                    <span>本地活跃轮次</span>
                    <Activity size={14} />
                  </div>
                  <div className="vl-usage-kpi-value">
                    {(stats?.totals.turns ?? 0) > 0
                      ? (stats?.totals.turns ?? 0).toLocaleString()
                      : (stats?.localActivity.assistantMessages ?? 0).toLocaleString()}
                  </div>
                  <div className="vl-usage-kpi-sub">
                    {stats
                      ? `账本 ${stats.totals.chatTurns} 对话 / ${stats.totals.scheduleRuns} 定时 · 历史 ${stats.localActivity.totalSessions} 会话`
                      : "正在读取本地 SQLite…"}
                  </div>
                </div>

                <div className="vl-usage-kpi-card">
                  <div className="vl-usage-kpi-head">
                    <span>本机就绪官方 CLI</span>
                    <Terminal size={14} />
                  </div>
                  <div className="vl-usage-kpi-value">
                    {probingClis && cliProbes.length === 0
                      ? "…"
                      : `${readyCliCount} / ${cliProbes.length || 4}`}
                  </div>
                  <div className="vl-usage-kpi-sub">
                    {totalCliSavedConversations > 0
                      ? `官方 CLI 累计本地归档 ${totalCliSavedConversations.toLocaleString()} 条会话`
                      : "点击右上角刷新探测本机 CLI"}
                  </div>
                </div>

                <div className="vl-usage-kpi-card">
                  <div className="vl-usage-kpi-head">
                    <span>上下文峰值 / 平均耗时</span>
                    <Clock size={14} />
                  </div>
                  <div className="vl-usage-kpi-value">
                    {(stats?.totals.maxContextUsed ?? 0) > 0
                      ? formatTokens(stats!.totals.maxContextUsed)
                      : formatDuration(stats?.totals.avgDurationMs ?? 0)}
                  </div>
                  <div className="vl-usage-kpi-sub">
                    {costSummary
                      ? `官方协议上报费用 ${costSummary}`
                      : (stats?.totals.maxContextSize ?? 0) > 0
                        ? `窗口上限 ${formatTokens(stats!.totals.maxContextSize)} · 均耗时 ${formatDuration(stats?.totals.avgDurationMs ?? 0)}`
                        : `平均轮次耗时 ${formatDuration(stats?.totals.avgDurationMs ?? 0)}`}
                  </div>
                </div>
              </div>

              {/* Daily Trend Bar Chart */}
              <section className="vl-usage-panel">
                <div className="vl-usage-panel-head">
                  <div>
                    <h3>每日使用趋势</h3>
                    <p>基于 Veloom 本地 SQLite 账本记录的每日官方协议用量与执行轮次。</p>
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
                      <strong>所选时间范围内暂无新增协议用量记录</strong>
                      <p>
                        发起对话或运行定时任务后，Veloom 会自动记录每次官方 CLI（ACP 协议）与直连 API 返回的标准用量字段，并在此实时绘制每日趋势。
                      </p>
                    </div>
                  </div>
                ) : (
                  <div className="vl-usage-chart" role="img" aria-label="每日用量柱状图">
                    {dailySeries.map((day) => {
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
                        day === dailySeries[0] ||
                        day === dailySeries[dailySeries.length - 1] ||
                        dailySeries.indexOf(day) % Math.ceil(dailySeries.length / 7) === 0;
                      return (
                        <div
                          className="vl-usage-bar-col"
                          key={day.date}
                          title={tooltip}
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

              {/* Official CLI Quick Grid inside Overview */}
              <section className="vl-usage-section-block">
                <div className="vl-usage-block-head">
                  <h3>本机官方 CLI 实时快照</h3>
                  <span className="vl-usage-block-meta">
                    {probingClis
                      ? "正在执行官方 CLI 探测…"
                      : cliProbes[0]?.probedAt
                        ? `更新于 ${formatDateTime(cliProbes[0].probedAt)}`
                        : ""}
                  </span>
                </div>
                {probingClis && cliProbes.length === 0 ? (
                  <div className="vl-usage-loading-box">
                    <Loader2 size={16} className="spin" />
                    <span>正在调用本机官方 CLI 命令采集实时状态…</span>
                  </div>
                ) : (
                  <div className="vl-usage-cli-grid">
                    {cliProbes.map((probe) => renderCliCard(probe, true))}
                  </div>
                )}
              </section>
            </>
          )}

          {/* Full Official CLI Diagnostics View */}
          {activeTab === "clis" && (
            <section className="vl-usage-section-block">
              <div className="vl-usage-block-head">
                <div>
                  <h3>官方 CLI 原生命令诊断（{readyCliCount} / {cliProbes.length || 4} 已就绪）</h3>
                  <p>直接执行官方发行 CLI 的只读状态与体检子命令，完整展示每项命令来源与耗时。</p>
                </div>
              </div>
              {probingClis && cliProbes.length === 0 ? (
                <div className="vl-usage-loading-box">
                  <Loader2 size={16} className="spin" />
                  <span>正在调用本机官方 CLI（agy / codex / gemini / claude）…</span>
                </div>
              ) : (
                <div className="vl-usage-cli-stack">
                  {cliProbes.map((probe) => renderCliCard(probe, false))}
                </div>
              )}
            </section>
          )}

          {/* Breakdown & Ledger View (also shows provider table if any in overview) */}
          {(activeTab === "breakdown" || (activeTab === "overview" && (stats?.byProvider.length ?? 0) > 0)) && (
            <>
              <section className="vl-usage-panel">
                <div className="vl-usage-panel-head">
                  <div>
                    <h3>按引擎分布</h3>
                    <p>区分本机官方 ACP CLI 与直连 API 通道的 Token 消耗、上下文峰值与执行轮次。</p>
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
                    {stats!.byProvider.map((row) => {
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
                        {stats!.byModel.map((m) => (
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
                        {stats!.recentEvents.map((ev) => (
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
