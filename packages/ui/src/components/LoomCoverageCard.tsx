import type React from "react";
import { useMemo, useState } from "react";
import { RefreshCw } from "lucide-react";
import type { CoreState, SourceCoverage } from "../../../shared/src/LoomCoreTypes.js";
import { formatUserFacingLoomIssue } from "../../../shared/src/LoomIssueFormatter.js";
import { useT } from "../app/UseLocale.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import { hasSourceGap, stageText } from "./CoreOverview.js";
import { shortTime } from "./LoomStarMapCanvas.js";

const STATUS_KEYS = {
  pending: "lt.coverage.statusPending",
  complete: "lt.coverage.statusComplete",
  partial: "lt.coverage.statusPartial",
  failed: "lt.coverage.statusFailed",
  disabled: "lt.coverage.statusDisabled",
} as const;

export interface LoomCoverageCardProps {
  state: CoreState;
  children?: React.ReactNode;
  retry?: (sources: string[]) => void;
}

export function LoomCoverageCard({ state, retry, children }: LoomCoverageCardProps) {
  const { t } = useT();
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
      setResetError(e instanceof Error ? e.message : t("lt.coverage.resetFailed"));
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
      // i18n-allow-cjk: backend diagnostic phrase match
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
        {gaps.length ? t("lt.coverage.gapsHeader", { count: gaps.length }) : t("lt.coverage.scopeHeader")} ·{" "}
        {t("lt.coverage.itemCount", { count })}
        {progress && ` · ${shortTime(progress.finishedAt || progress.startedAt)}`}
      </b>
      {children}
      <p className="lc-secondary">{t("lt.coverage.windowHint")}</p>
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
                <small>{t("lt.coverage.pausedRetained")}</small>
              ) : (
                c.retained && <small>{t("lt.coverage.retained")}</small>
              )}
              <span>
                {t("lt.coverage.sourceStats", {
                  status: t(STATUS_KEYS[c.status]),
                  received: c.received,
                  processed: c.processed,
                  blocks: c.blocks,
                })}
                {showWritten ? t("lt.coverage.sourceWritten", { count: writtenCount }) : ""}
              </span>
            </div>
            {c.from && (
              <small>
                {t("lt.coverage.rangeTo", { from: shortTime(c.from), until: shortTime(c.until) })}
              </small>
            )}
            {zeroDocRetry && (
              <p className="lc-warn">{t("lt.coverage.zeroDocRetry", { count: c.processed })}</p>
            )}
            {skippedByClear && c.clearedAt && (
              <div className="lc-warn">
                <p>
                  {c.clearedSkipped
                    ? t("lt.coverage.clearedSkipped", {
                        time: shortTime(c.clearedAt),
                        count: c.clearedSkipped,
                      })
                    : t("lt.coverage.clearedNoCount", { time: shortTime(c.clearedAt) })}
                </p>
                <button
                  type="button"
                  className="vl-modal-pill-btn"
                  disabled={resettingSource !== null}
                  onClick={() => void handleResetClear(c.source)}
                >
                  <RefreshCw size={13} />
                  {resettingSource === c.source
                    ? t("lt.coverage.resettingLimit")
                    : t("lt.coverage.allowReread")}
                </button>
              </div>
            )}
            {zeroWorkspaceHint && <small>{t("lt.coverage.zeroWorkspaceHint")}</small>}
            {c.gaps.map((g, i) => (
              <p key={i}>{g}</p>
            ))}
            {c.next && <small>{t("lt.coverage.hasNextPage")}</small>}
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
          {gaps.some((c) => !c.paused)
            ? t("lt.coverage.retryGapsOrUnwritten")
            : t("lt.coverage.retryUnwritten")}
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
          <small key={`prev-${i}`}>
            {t("lt.coverage.prevIssue", { issue: formatUserFacingLoomIssue(issue) })}
          </small>
        ))}
      <div className="lc-source-row">
        <span>
          {options.provider} ·{" "}
          {!options.model || options.model === "default" ? t("lt.common.engineDefaultModel") : options.model}
        </span>
        {!!progress && (
          <p>
            {t(unknown ? "lt.coverage.lastRunKnownTokens" : "lt.coverage.lastRunTokens", {
              calls: calls.length,
              tokens: tokens.toLocaleString(),
            })}
          </p>
        )}
        {calls.map((call, i) => (
          <small key={i}>
            {stageText[call.stage] ?? call.stage} · {call.reported || t("lt.coverage.unreportedModel")} ·{" "}
            {t("lt.overview.elapsedSec", { sec: Math.round(call.elapsedMs / 100) / 10 })}
            {call.attempt > 1 && t("lt.coverage.retrySuffix")}
            {call.error && ` · ${formatUserFacingLoomIssue(call.error)}`}
          </small>
        ))}
      </div>
    </div>
  );
}
