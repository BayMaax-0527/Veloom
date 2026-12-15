import { useEffect, useRef, useState } from "react";
import { Activity, BarChart3, Cpu, Loader2, RefreshCw } from "lucide-react";
import type { ProjectRecord, ProviderInfo, UsageRange } from "../../../shared/src/Types.js";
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
                ? "用量总览"
                : activeTab === "clis"
                  ? "官方 CLI 实时状态"
                  : "引擎与模型明细"}
            </span>
          </div>
          <span className="vl-floating-divider" />
          <span className="vl-usage-scope-pill">
            {showLedger ? (scope === "project" ? activeProject?.name || "未打开项目" : "全部项目") : "此设备"}
          </span>
        </div>

        {showLedger && (
          <div className="vl-floating-capsule">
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
            <button
              type="button"
              className="vl-floating-btn"
              disabled={ledger.loading || projectMissing}
              onClick={ledger.refresh}
            >
              <RefreshCw size={13} className={ledger.loading ? "spin" : ""} />
              刷新账本
            </button>
          </div>
        )}
      </div>
      <div className="vl-usage-scroll">
        <div className="vl-usage-container">
          {showLedger && projectMissing && (
            <p className="vl-usage-empty-inline">请先选择项目，或切换到全部项目。</p>
          )}
          {ledger.loading && (
            <div className="vl-usage-loading-box" role="status">
              <Loader2 size={16} className="spin" />
              正在读取账本…
            </div>
          )}
          {ledger.error && (
            <div className="error-banner" role="alert">
              无法读取账本。{ledger.error}
            </div>
          )}
          {activeTab === "overview" && stats && !projectMissing && (
            <>
              <div className="vl-usage-metrics">
                <div className="vl-usage-metric">
                  <div className="vl-usage-kpi-head">
                    <span>累计 Tokens</span>
                    <Cpu size={14} />
                  </div>
                  <strong className="vl-usage-kpi-value">
                    {formatReportedTokens(stats.totals.totalTokens, stats.totals)}
                  </strong>
                  <details className="vl-usage-source">
                    <summary>
                      引擎上报 · {stats.totals.reportedTokenTurns}/{stats.totals.turns} 轮
                    </summary>
                    <p>汇总当前范围内官方 CLI（ACP）与直连 API 返回的 Token 用量。</p>
                    {stats.totals.reportedTokenTurns > 0 && (
                      <p>
                        输入 {formatTokens(stats.totals.inputTokens)} · 输出{" "}
                        {formatTokens(stats.totals.outputTokens)} · 缓存{" "}
                        {formatTokens(stats.totals.cachedTokens)}
                      </p>
                    )}
                  </details>
                </div>
                <div className="vl-usage-metric">
                  <div className="vl-usage-kpi-head">
                    <span>执行轮次</span>
                    <Activity size={14} />
                  </div>
                  <strong className="vl-usage-kpi-value">{stats.totals.turns.toLocaleString()}</strong>
                  <details className="vl-usage-source">
                    <summary>
                      对话 {stats.totals.chatTurns} · 定时 {stats.totals.scheduleRuns} · 脉络{" "}
                      {stats.totals.loomTurns}
                    </summary>
                    <p>
                      每次执行在本地账本中计为一轮。本范围另有 {stats.localActivity.totalSessions} 个新会话、
                      {stats.localActivity.assistantMessages} 条助理消息。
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
