import type React from "react";
import { useMemo, useState } from "react";
import { RefreshCw } from "lucide-react";
import type { CoreState, SourceCoverage } from "../../../shared/src/LoomCoreTypes.js";
import { formatUserFacingLoomIssue } from "../../../shared/src/LoomIssueFormatter.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import { hasSourceGap, stageText } from "./CoreOverview.js";
import { shortTime } from "./LoomStarMapCanvas.js";

const STATUS_TEXT = {
  pending: "未读取",
  complete: "已读",
  partial: "有缺口",
  failed: "失败",
  disabled: "未启用",
};

export interface LoomCoverageCardProps {
  state: CoreState;
  children?: React.ReactNode;
  retry?: (sources: string[]) => void;
}

export function LoomCoverageCard({ state, retry, children }: LoomCoverageCardProps) {
  const { coverage, progress, options, library } = state;
  const [resettingSource, setResettingSource] = useState<string | null>(null);
  const [resetError, setResetError] = useState("");

  async function handleResetClear(source: string) {
    if (resettingSource) return;
    const api = getVeloomClient().loom2?.core;
    if (!api?.resetSourceClear) return;
    setResettingSource(source);
    setResetError("");
    try {
      const res = await api.resetSourceClear(source, options.revision);
      if (res?.reset) {
        if (retry) retry([source]);
        else await api.run();
      }
    } catch (e) {
      setResetError(e instanceof Error ? e.message : "未能解除历史跳过限制");
    } finally {
      setResettingSource(null);
    }
  }

  const writtenBySource = useMemo(() => {
    const counts = new Map<string, number>();
    for (const doc of library ?? []) {
      if (doc.status !== "current") continue;
      const seenSources = new Set(doc.evidence.map((e) => e.source));
      for (const src of seenSources) {
        counts.set(src, (counts.get(src) ?? 0) + 1);
      }
    }
    return counts;
  }, [library]);

  const needsSynthesisRetry = (c: SourceCoverage): boolean => {
    if (c.paused || c.category === "sent" || library === undefined) return false;
    const written = writtenBySource.get(c.source) ?? 0;
    if (written > 0 || c.received === 0 || c.processed === 0) return false;
    return (
      c.category === "calendar" ||
      Boolean(progress?.issues.some((msg) => msg.includes(c.label) && msg.includes("未写入")))
    );
  };

  const retryTargets = coverage.filter((c) => !c.paused && (hasSourceGap(c) || needsSynthesisRetry(c)));
  const gaps = coverage.filter(hasSourceGap);
  const count = coverage.reduce((n, c) => n + c.received, 0);
  const calls = progress?.calls ?? [];
  const tokens = calls.reduce((n, c) => n + (c.tokens ?? 0), 0);
  const unknown = calls.some((c) => c.tokens == null);

  return (
    <div className="lc lc-coverage">
      <b>
        {gaps.length ? `${gaps.length} 处范围未核实` : "读取与处理范围"} · {count} 条原件
        {progress && ` · ${shortTime(progress.finishedAt || progress.startedAt)}`}
      </b>
      {children}
      <p className="lc-secondary">
        深读近 7 天，概览第 8 至 30 天。仅统计已授权来源与支持的格式，邮件附件不参与判断。
      </p>
      {coverage.map((c) => {
        const writtenCount = writtenBySource.get(c.source) ?? 0;
        const showWritten = library !== undefined && c.category !== "sent";
        const zeroDocRetry = needsSynthesisRetry(c);
        const skippedByClear = Boolean(c.clearedAt && ((c.clearedSkipped ?? 0) > 0 || c.received === 0));
        const zeroWorkspaceHint =
          !skippedByClear &&
          c.category === "workspace" &&
          c.status === "complete" &&
          c.received === 0 &&
          c.gaps.length === 0;
        return (
          <div className="lc-source-row" key={c.source}>
            <div className="lc-bar">
              <b>{c.label}</b>
              {c.paused ? (
                <small>已暂停 · 显示上次核实结果</small>
              ) : (
                c.retained && <small>沿用上次核实结果</small>
              )}
              <span>
                {STATUS_TEXT[c.status]} · 原件 {c.received} 条 · 已提取 {c.processed}/{c.blocks} 段
                {showWritten ? ` · 已成文 ${writtenCount} 篇` : ""}
              </span>
            </div>
            {c.from && (
              <small>
                {shortTime(c.from)} 至 {shortTime(c.until)}
              </small>
            )}
            {zeroDocRetry && (
              <p className="lc-warn">
                已提取 {c.processed} 段内容，但尚未通过校验生成记忆文档，可点击下方按钮重试成文。
              </p>
            )}
            {skippedByClear && c.clearedAt && (
              <div className="lc-warn">
                <p>
                  {c.clearedSkipped
                    ? `已按你于 ${shortTime(c.clearedAt)} 执行的清除记录跳过 ${c.clearedSkipped} 条更早的原件（重新勾选来源默认仅纳入清除之后新增或修改的内容）。`
                    : `你于 ${shortTime(c.clearedAt)} 清除过该来源记录，默认仅纳入此后新增或修改的原件。`}
                </p>
                <button
                  type="button"
                  className="vl-modal-pill-btn"
                  disabled={resettingSource !== null}
                  onClick={() => void handleResetClear(c.source)}
                >
                  <RefreshCw size={13} />
                  {resettingSource === c.source ? "正在解除限制..." : "允许重新读取清除前的文件"}
                </button>
              </div>
            )}
            {zeroWorkspaceHint && (
              <small>
                近 30 天窗口内未发现修改过的可直读文档（早于 30 天的历史文件不自动纳入；如需读取
                Word/Excel/PPT/PDF 请在脉络来源设置中勾选）。
              </small>
            )}
            {c.gaps.map((g, i) => (
              <p key={i}>{g}</p>
            ))}
            {c.next && <small>还有下一页，更新时继续</small>}
          </div>
        );
      })}
      {!!retry && retryTargets.length > 0 && (
        <button
          type="button"
          className="vl-modal-pill-btn"
          onClick={() => retry(retryTargets.map((c) => c.source))}
        >
          <RefreshCw size={13} />
          {gaps.some((c) => !c.paused) ? "重试有缺口或未成文的来源" : "重试未成文的来源"}
        </button>
      )}
      {resetError && <p className="lc-alert">{resetError}</p>}
      {progress?.issues.map((issue, i) => (
        <p className="lc-alert" key={i}>
          {formatUserFacingLoomIssue(issue)}
        </p>
      ))}
      {progress?.status === "cancelled" &&
        progress.previousIssues?.map((issue, i) => (
          <small key={`prev-${i}`}>上次未完成原因：{formatUserFacingLoomIssue(issue)}</small>
        ))}
      <div className="lc-source-row">
        <span>
          {options.provider} ·{" "}
          {!options.model || options.model === "default" ? "引擎默认模型" : options.model}
        </span>
        {!!progress && (
          <p>
            最近一次共 {calls.length} 次调用 · {unknown ? "已知用量 " : ""}
            {tokens.toLocaleString()} tokens
          </p>
        )}
        {calls.map((call, i) => (
          <small key={i}>
            {stageText[call.stage] ?? call.stage} · {call.reported || "未返回型号"} ·{" "}
            {Math.round(call.elapsedMs / 100) / 10} 秒{call.attempt > 1 && " · 重试"}
            {call.error && ` · ${formatUserFacingLoomIssue(call.error)}`}
          </small>
        ))}
      </div>
    </div>
  );
}
