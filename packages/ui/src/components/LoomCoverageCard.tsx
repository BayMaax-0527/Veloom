import type React from "react";
import { RefreshCw } from "lucide-react";
import type { CoreState } from "../../../shared/src/LoomCoreTypes.js";
import { hasSourceGap } from "./CoreOverview.js";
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
  const { coverage, progress, options } = state;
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
      {coverage.map((c) => (
        <div className="lc-source-row" key={c.source}>
          <div className="lc-bar">
            <b>{c.label}</b>
            {c.paused ? (
              <small>已暂停 · 显示上次核实结果</small>
            ) : (
              c.retained && <small>沿用上次核实结果</small>
            )}
            <span>
              {STATUS_TEXT[c.status]} · {c.received} 条 · 已归纳 {c.processed}/{c.blocks} 段
            </span>
          </div>
          {c.from && (
            <small>
              {shortTime(c.from)} 至 {shortTime(c.until)}
            </small>
          )}
          {c.gaps.map((g, i) => (
            <p key={i}>{g}</p>
          ))}
          {c.next && <small>还有下一页，更新时继续</small>}
        </div>
      ))}
      {!!retry && gaps.some((c) => !c.paused) && (
        <button
          type="button"
          className="vl-modal-pill-btn"
          onClick={() => retry(gaps.filter((c) => !c.paused).map((c) => c.source))}
        >
          <RefreshCw size={13} />
          只重试有缺口的来源
        </button>
      )}
      {progress?.issues.map((issue, i) => (
        <p className="lc-alert" key={i}>
          {issue}
        </p>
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
            {call.stage} · {call.reported || "未返回型号"} · {Math.round(call.elapsedMs / 100) / 10} 秒
            {call.attempt > 1 && " · 重试"}
            {call.error && ` · ${call.error}`}
          </small>
        ))}
      </div>
    </div>
  );
}
