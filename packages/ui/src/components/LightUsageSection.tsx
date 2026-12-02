import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Loader2,
  RefreshCw,
} from "lucide-react";
import type {
  OfficialCliUsageProbe,
  ProjectRecord,
  ProviderInfo,
  UsageRange,
  UsageStatsSummary,
} from "../../../shared/src/types.js";

const RANGE_OPTIONS: ReadonlyArray<{ id: UsageRange; label: string }> = [
  { id: "today", label: "今日" },
  { id: "7d", label: "近 7 天" },
  { id: "30d", label: "近 30 天" },
  { id: "all", label: "全部" },
];

const ENGINE_COLORS: Record<string, string> = {
  antigravity: "#3B82F6",
  codex: "#10B981",
  claude: "#D97706",
  gemini: "#8B5CF6",
};

function pickEngineColor(providerId: string, index: number): string {
  if (ENGINE_COLORS[providerId]) return ENGINE_COLORS[providerId];
  const extras = ["#06B6D4", "#EC4899", "#6366F1", "#14B8A6", "#F97316"];
  return extras[index % extras.length];
}

function formatTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return n.toLocaleString();
}

function formatCostSummary(costsByCurrency?: Record<string, number>): string {
  const entries = Object.entries(costsByCurrency ?? {}).sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) return "";
  return entries
    .map(([currency, amount]) => {
      const prefix = currency === "USD" ? "$" : `${currency} `;
      return `${prefix}${amount < 0.01 ? amount.toFixed(4) : amount.toFixed(2)}`;
    })
    .join(" · ");
}

let cachedProbes: OfficialCliUsageProbe[] | null = null;

interface LightUsageSectionProps {
  project: ProjectRecord | null;
  providers: ProviderInfo[];
}

export function LightUsageSection({ project, providers }: LightUsageSectionProps) {
  const [range, setRange] = useState<UsageRange>("7d");
  const [projectOnly, setProjectOnly] = useState(false);
  const [stats, setStats] = useState<UsageStatsSummary | null>(null);
  const [loadingStats, setLoadingStats] = useState(true);
  const [cliProbes, setCliProbes] = useState<OfficialCliUsageProbe[]>(() => cachedProbes ?? []);
  const [probing, setProbing] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);

  const loadStats = useCallback(async () => {
    setLoadingStats(true);
    try {
      const res = await window.veloom.usage.getStats(range, projectOnly && project ? project.id : null);
      setStats(res);
    } finally {
      setLoadingStats(false);
    }
  }, [range, projectOnly, project]);

  const probeClis = useCallback(async () => {
    setProbing(true);
    try {
      const list = await window.veloom.usage.probeOfficialClis();
      cachedProbes = list;
      setCliProbes(list);
    } finally {
      setProbing(false);
    }
  }, []);

  useEffect(() => {
    void loadStats();
  }, [loadStats]);

  useEffect(() => {
    if (!cachedProbes) void probeClis();
  }, [probeClis]);

  // Only include logged-in / ready CLIs, enabled API profiles, and any engine that has recorded usage
  const activeEngineRows = useMemo(() => {
    const probeById = new Map(cliProbes.map((p) => [p.providerId, p]));
    const usageById = new Map((stats?.byProvider ?? []).map((u) => [u.providerId, u]));
    const providerById = new Map(providers.map((p) => [p.id, p]));

    const candidateIds = new Set<string>();
    for (const p of providers) {
      if (p.kind === "api" && p.ready) candidateIds.add(p.id);
      if (p.kind === "acp" && p.ready) candidateIds.add(p.id);
    }
    for (const pr of cliProbes) {
      if (pr.ready) candidateIds.add(pr.providerId);
    }
    for (const u of stats?.byProvider ?? []) {
      if (u.turns > 0) candidateIds.add(u.providerId);
    }

    const rows = Array.from(candidateIds).map((id, idx) => {
      const prov = providerById.get(id as ProviderInfo["id"]);
      const probe = probeById.get(id as OfficialCliUsageProbe["providerId"]);
      const usage = usageById.get(id as ProviderInfo["id"]);
      const label =
        prov?.label ??
        probe?.label ??
        (id === "antigravity"
          ? "Antigravity"
          : id === "codex"
            ? "Codex"
            : id === "claude"
              ? "Claude Code"
              : id === "gemini"
                ? "Gemini CLI"
                : id);
      const statusText =
        prov?.kind === "api"
          ? "直连 API"
          : probe?.authStatus
            ? probe.authStatus
            : probe?.ready || prov?.ready
              ? "官方 CLI 已就绪"
              : "历史记录";
      return {
        id,
        label,
        kind: prov?.kind ?? (id.startsWith("api:") ? "api" : "acp"),
        statusText,
        version: probe?.version ?? null,
        conversationsCount: probe?.savedConversations ?? null,
        diskSummary: probe?.diskUsage ?? null,
        turns: usage?.turns ?? 0,
        reportedTokenTurns: usage?.reportedTokenTurns ?? 0,
        totalTokens: usage?.totalTokens ?? 0,
        inputTokens: usage?.inputTokens ?? 0,
        outputTokens: usage?.outputTokens ?? 0,
        costsByCurrency: usage?.costsByCurrency ?? {},
        color: pickEngineColor(id, idx),
      };
    });

    const totalTokensAll = rows.reduce((sum, r) => sum + r.totalTokens, 0);
    const totalTurnsAll = rows.reduce((sum, r) => sum + r.turns, 0);
    const useTokenWeight = totalTokensAll > 0;

    return rows
      .map((r) => {
        const share = useTokenWeight
          ? totalTokensAll > 0
            ? (r.totalTokens / totalTokensAll) * 100
            : 0
          : totalTurnsAll > 0
            ? (r.turns / totalTurnsAll) * 100
            : 0;
        return { ...r, sharePct: share };
      })
      .sort((a, b) => b.totalTokens - a.totalTokens || b.turns - a.turns || a.label.localeCompare(b.label));
  }, [cliProbes, providers, stats]);

  const costSummary = formatCostSummary(stats?.totals.costsByCurrency);
  const totalTokensLabel =
    stats && stats.totals.turns > 0 && stats.totals.reportedTokenTurns === 0
      ? "未上报"
      : formatTokens(stats?.totals.totalTokens ?? 0);

  return (
    <div className="vl-settings-stack vl-light-usage">
      <header className="vl-settings-page-head vl-light-usage-head">
        <div>
          <h2>用量与统计</h2>
          <p>仅展示当前已登录 CLI 与已启用 API 的本地用量及相对占比，100% 源自官方协议与公开 CLI 命令。</p>
        </div>
        <button
          type="button"
          className="vl-icon-button"
          title="刷新用量与官方 CLI 状态"
          disabled={loadingStats || probing}
          onClick={() => {
            void loadStats();
            void probeClis();
          }}
        >
          <RefreshCw size={14} className={loadingStats || probing ? "spin" : undefined} />
        </button>
      </header>

      {/* Range & optional project scope bar */}
      <div className="vl-light-usage-controls">
        <div className="vl-segmented" role="tablist" aria-label="统计时间范围">
          {RANGE_OPTIONS.map((opt) => (
            <button
              key={opt.id}
              type="button"
              role="tab"
              aria-selected={range === opt.id}
              className="vl-segmented-tab"
              onClick={() => setRange(opt.id)}
            >
              <span>{opt.label}</span>
            </button>
          ))}
        </div>

        {project && (
          <div className="vl-segmented" role="tablist" aria-label="统计范围">
            <button
              type="button"
              role="tab"
              aria-selected={!projectOnly}
              className="vl-segmented-tab"
              onClick={() => setProjectOnly(false)}
            >
              <span>全部项目</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={projectOnly}
              className="vl-segmented-tab"
              onClick={() => setProjectOnly(true)}
            >
              <span>当前项目</span>
            </button>
          </div>
        )}
      </div>

      {/* Compact Totals Strip */}
      <section className="vl-settings-section">
        <div className="vl-light-usage-kpis">
          <div className="vl-light-kpi">
            <span className="vl-light-kpi-label">总 Token 用量</span>
            <strong className="vl-light-kpi-val">{loadingStats && !stats ? "…" : totalTokensLabel}</strong>
            <span className="vl-light-kpi-sub">
              {stats && stats.totals.reportedTokenTurns > 0
                ? `输入 ${formatTokens(stats.totals.inputTokens)} · 输出 ${formatTokens(stats.totals.outputTokens)}`
                : "待收到官方上报"}
            </span>
          </div>
          <div className="vl-light-kpi">
            <span className="vl-light-kpi-label">调用轮次</span>
            <strong className="vl-light-kpi-val">{stats?.totals.turns ?? 0}</strong>
            <span className="vl-light-kpi-sub">
              对话 {stats?.totals.chatTurns ?? 0} · 定时 {stats?.totals.scheduleRuns ?? 0}
            </span>
          </div>
          <div className="vl-light-kpi">
            <span className="vl-light-kpi-label">{costSummary ? "官方上报费用" : "已就绪引擎"}</span>
            <strong className="vl-light-kpi-val">
              {costSummary || `${activeEngineRows.length} 个`}
            </strong>
            <span className="vl-light-kpi-sub">
              {costSummary ? "按币种分别累计" : "已登录 CLI 与启用 API"}
            </span>
          </div>
        </div>
      </section>

      {/* Engine Share Bar + Per-Engine Compact Rows */}
      <section className="vl-settings-section">
        <header>
          <h3>各引擎用量占比</h3>
        </header>
        <div className="vl-settings-list vl-light-share-card">
          {activeEngineRows.length === 0 ? (
            <div className="vl-light-usage-empty">
              {probing ? (
                <>
                  <Loader2 size={15} className="spin" />
                  <span>正在检测本机已登录 CLI 与已启用 API…</span>
                </>
              ) : (
                <span>暂未检测到已登录的官方 CLI 或已启用的 API 模型，请先前往「模型与引擎」配置。</span>
              )}
            </div>
          ) : (
            <>
              {/* Stacked Horizontal Proportion Bar */}
              <div className="vl-light-share-bar" aria-label="引擎用量占比条">
                {activeEngineRows.some((r) => r.sharePct > 0) ? (
                  activeEngineRows
                    .filter((r) => r.sharePct > 0)
                    .map((r) => (
                      <div
                        key={r.id}
                        className="vl-light-share-seg"
                        style={{
                          width: `${Math.max(4, r.sharePct)}%`,
                          backgroundColor: r.color,
                        }}
                        title={`${r.label}：${r.sharePct.toFixed(1)}%`}
                      />
                    ))
                ) : (
                  <div className="vl-light-share-empty-track" />
                )}
              </div>

              {/* Per-engine compact rows */}
              <div className="vl-light-share-rows">
                {activeEngineRows.map((row) => {
                  const rowCost = formatCostSummary(row.costsByCurrency);
                  const tokenText =
                    row.turns > 0 && row.reportedTokenTurns === 0
                      ? "未上报"
                      : formatTokens(row.totalTokens);
                  return (
                    <div className="vl-light-share-row" key={row.id}>
                      <div className="vl-light-share-left">
                        <span className="vl-light-dot" style={{ backgroundColor: row.color }} />
                        <div className="vl-light-share-name-wrap">
                          <span className="vl-light-share-name">{row.label}</span>
                          <span className="vl-light-share-status">
                            <CheckCircle2 size={11} />
                            <span>{row.statusText}</span>
                          </span>
                        </div>
                      </div>
                      <div className="vl-light-share-right">
                        <span className="vl-light-share-tokens" title={`输入 ${formatTokens(row.inputTokens)} / 输出 ${formatTokens(row.outputTokens)}`}>
                          {tokenText}
                          {rowCost ? ` · ${rowCost}` : ""}
                        </span>
                        <span className="vl-light-share-turns">{row.turns} 轮</span>
                        <span className="vl-light-share-pct">
                          {row.sharePct > 0 ? `${Math.round(row.sharePct)}%` : "0%"}
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </div>
      </section>

      {/* Collapsible Model & CLI Detail Drawer */}
      <section className="vl-settings-section">
        <button
          type="button"
          className="vl-light-details-toggle"
          onClick={() => setDetailsOpen((v) => !v)}
        >
          {detailsOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          <span>按模型明细与官方 CLI 状态详情</span>
        </button>

        {detailsOpen && (
          <div className="vl-settings-list vl-light-details-body">
            {(stats?.byModel ?? []).length > 0 ? (
              <div className="vl-light-model-list">
                {stats!.byModel.slice(0, 12).map((m) => (
                  <div className="vl-light-model-row" key={`${m.providerId}:${m.modelId}`}>
                    <span className="mono">{m.modelId}</span>
                    <span className="muted">{m.turns} 轮</span>
                    <span className="strong">
                      {m.turns > 0 && m.reportedTokenTurns === 0 ? "未上报" : formatTokens(m.totalTokens)}
                    </span>
                  </div>
                ))}
              </div>
            ) : (
              <div className="vl-light-usage-empty">当前时间段暂无模型级 Token 明细。</div>
            )}

            {activeEngineRows.some((r) => r.version || r.conversationsCount != null) && (
              <div className="vl-light-cli-meta">
                {activeEngineRows
                  .filter((r) => r.kind === "acp")
                  .map((r) => (
                    <div className="vl-light-cli-line" key={r.id}>
                      <strong>{r.label}</strong>
                      <span>
                        {[
                          r.version,
                          r.conversationsCount != null ? `历史会话 ${r.conversationsCount}` : null,
                          r.diskSummary,
                        ]
                          .filter(Boolean)
                          .join(" · ") || r.statusText}
                      </span>
                    </div>
                  ))}
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
