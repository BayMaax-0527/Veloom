import React, { useMemo, useState } from "react";
import { ChevronRight, Loader2, RefreshCw } from "lucide-react";
import type { ProjectRecord, ProviderId, ProviderInfo, UsageRange, UsageStatsSummary } from "../../../shared/src/Types.js";
import { OfficialCliDiagnostics, UsageLedgerDetails, UsagePerformance, UsageTrend } from "./UsageStatsDetails.js";
import { formatCosts, formatReportedTokens, formatTokens, providerNames, RANGE_OPTIONS, useUsageLedger } from "./UsageData.js";
import "./LightUsage.css";

const ENGINE_COLORS: Record<string, string> = {
  antigravity: "#3B82F6", codex: "#10B981", claude: "#D97706", gemini: "#8B5CF6",
};
const API_COLORS = ["#0891B2", "#DB2777", "#6366F1", "#0D9488", "#EA580C"];

function formatShare(value: number | null) {
  if (value === null) return "—";
  if (value > 0 && value < 0.1) return "<0.1%";
  return `${value.toLocaleString("zh-CN", { maximumFractionDigits: 1 })}%`;
}

function EngineUsage({ stats, providers }: { stats: UsageStatsSummary; providers: ProviderInfo[] }) {
  const [metric, setMetric] = useState<"tokens" | "turns">("tokens");
  const rows = useMemo(() => {
    const names = providerNames(providers);
    const usageById = new Map(stats.byProvider.map((row) => [row.providerId, row]));
    const available = new Map(providers.filter((p) => p.ready && !p.hidden).map((p) => [p.id, p]));
    const ids = new Set<ProviderId>([...available.keys(), ...usageById.keys()]);
    const denominator = metric === "tokens" ? stats.totals.totalTokens : stats.totals.turns;
    return Array.from(ids).sort().map((id, index) => {
      const data = usageById.get(id);
      const turns = data?.turns ?? 0;
      const reported = data?.reportedTokenTurns ?? 0;
      const tokens = data?.totalTokens ?? 0;
      const value = metric === "tokens" ? tokens : turns;
      const hasData = metric === "tokens" ? reported > 0 : turns > 0;
      const share = denominator > 0 && hasData ? (100 * value) / denominator : null;
      return {
        id, data, turns, reported, tokens, value, share,
        label: names[id] || id,
        status: !available.has(id) ? "历史引擎" : id.startsWith("api:") ? "API 已配置" : "CLI 与适配器可用",
        color: ENGINE_COLORS[id] || API_COLORS[index % API_COLORS.length],
      };
    }).sort((a, b) => b.value - a.value || b.turns - a.turns || a.label.localeCompare(b.label));
  }, [stats, providers, metric]);

  return (
    <section className="vl-settings-section" aria-label="各引擎用量占比">
      <div className="vl-light-distribution-head">
        <h3>各引擎用量占比</h3>
        <div className="vl-segmented" role="group" aria-label="占比口径">
          <button type="button" className="vl-segmented-tab" aria-pressed={metric === "tokens"} onClick={() => setMetric("tokens")}>已上报 Tokens</button>
          <button type="button" className="vl-segmented-tab" aria-pressed={metric === "turns"} onClick={() => setMetric("turns")}>执行轮次</button>
        </div>
      </div>
      <p className="vl-light-source">
        {metric === "tokens"
          ? `当前范围有 ${stats.totals.reportedTokenTurns}/${stats.totals.turns} 轮上报 Token。占比按已上报的总量计算。`
          : `当前范围共 ${stats.totals.turns} 轮对话与定时执行。`}
      </p>
      {!rows.length ? <p className="vl-light-source">本范围暂无执行记录，当前也没有可用引擎。</p> : (
        <>
          {rows.some((row) => row.share !== null && row.share > 0) && (
            <div className="vl-light-share-bar" aria-hidden="true">
              {rows.filter((row) => row.share !== null && row.share > 0).map((row) => (
                <span key={row.id} className="vl-light-share-seg" style={{ width: `${row.share}%`, backgroundColor: row.color }} />
              ))}
            </div>
          )}
          <ul className="vl-light-engines">
            {rows.map((row) => (
              <li key={row.id} className="vl-light-engine">
                <span className="vl-light-dot" style={{ backgroundColor: row.color }} aria-hidden="true" />
                <div className="vl-light-engine-name"><strong>{row.label}</strong><small>{row.status}</small></div>
                <div className="vl-light-engine-counts">
                  <span>{row.reported ? `${formatTokens(row.tokens)} Tokens` : formatReportedTokens(row.tokens, row.data)}</span>
                  <small>{row.turns ? `${row.turns} 轮 · ${row.reported} 轮已上报` : "无执行记录"}</small>
                  {row.data && Object.keys(row.data.costsByCurrency).length > 0 && <small>{formatCosts(row.data.costsByCurrency)}</small>}
                </div>
                <strong className="vl-light-share-pct" aria-label={row.share === null ? "无可计算的占比" : `占比 ${formatShare(row.share)}`}>
                  {formatShare(row.share)}
                </strong>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

interface LightUsageSectionProps {
  project: ProjectRecord | null;
  providers: ProviderInfo[];
}

export function LightUsageSection({ project, providers }: LightUsageSectionProps) {
  const [range, setRange] = useState<UsageRange>("7d");
  const [projectOnly, setProjectOnly] = useState(false);
  const [showDetails, setShowDetails] = useState(false);
  const projectMissing = projectOnly && !project;
  const ledger = useUsageLedger(range, projectOnly ? project?.id ?? null : null, !projectMissing);
  const { stats } = ledger;

  return (
    <div className="vl-settings-stack vl-light-usage">
      <header className="vl-settings-page-head vl-light-usage-head">
        <h2>用量与统计</h2>
        <button type="button" className="btn-ghost btn-sm" onClick={ledger.refresh} disabled={ledger.loading || projectMissing}>
          <RefreshCw size={13} className={ledger.loading ? "spin" : ""} />刷新账本
        </button>
      </header>

      <div className="vl-light-usage-controls">
        <div className="vl-segmented" role="group" aria-label="统计时间范围">
          {RANGE_OPTIONS.map((opt) => (
            <button key={opt.id} type="button" aria-pressed={range === opt.id} className="vl-segmented-tab" onClick={() => setRange(opt.id)}>{opt.label}</button>
          ))}
        </div>
        <div className="vl-segmented" role="group" aria-label="项目范围">
          <button type="button" aria-pressed={!projectOnly} className="vl-segmented-tab" onClick={() => setProjectOnly(false)}>全部项目</button>
          <button type="button" aria-pressed={projectOnly} className="vl-segmented-tab vl-light-project" disabled={!project}
            title={project?.path || "未打开项目"} onClick={() => setProjectOnly(true)}>
            <span>{project?.name || "当前项目"}</span>
          </button>
        </div>
      </div>

      {projectMissing && <p className="vl-light-source" role="status">请先选择项目，或切换到全部项目。</p>}
      {ledger.loading && <p className="vl-light-usage-empty" role="status"><Loader2 size={15} className="spin" />正在读取本地账本…</p>}
      {ledger.error && <p className="error-banner" role="alert">无法读取本地账本。{ledger.error}</p>}
      {stats && (
        <>
          <dl className="vl-light-usage-kpis">
            <div className="vl-light-kpi">
              <dt>已上报 Tokens</dt>
              <dd>{formatReportedTokens(stats.totals.totalTokens, stats.totals)}</dd>
              <small>{stats.totals.reportedTokenTurns
                ? `输入 ${formatTokens(stats.totals.inputTokens)} · 输出 ${formatTokens(stats.totals.outputTokens)}`
                : stats.totals.turns ? "引擎未返回 Token 用量" : "本范围暂无执行记录"}</small>
            </div>
            <div className="vl-light-kpi">
              <dt>执行轮次</dt><dd>{stats.totals.turns.toLocaleString()}</dd>
              <small>对话 {stats.totals.chatTurns} · 定时 {stats.totals.scheduleRuns} · 脉络 {stats.totals.loomTurns}</small>
            </div>
            <div className="vl-light-kpi">
              <dt>已上报费用</dt><dd>{formatCosts(stats.totals.costsByCurrency) || (stats.totals.turns ? "未上报" : "—")}</dd>
              <small>按协议返回的币种累计</small>
            </div>
          </dl>
          <EngineUsage stats={stats} providers={providers} />
        </>
      )}

      <details className="vl-light-disclosure" onToggle={(event) => setShowDetails(event.currentTarget.open)}>
        <summary><ChevronRight size={14} /><span>趋势与账本明细</span></summary>
        {showDetails && stats && (
          <div className="vl-light-detail-panels">
            <UsageTrend stats={stats} />
            <UsagePerformance stats={stats} />
            <UsageLedgerDetails stats={stats} providers={providers} includeModelsAndEvents />
          </div>
        )}
      </details>
      <details className="vl-light-disclosure">
        <summary><ChevronRight size={14} /><span>本机官方 CLI 状态</span><small>此设备</small></summary>
        <OfficialCliDiagnostics />
      </details>
    </div>
  );
}
