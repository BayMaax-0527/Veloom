import type { SessionTrajectorySummary, TurnOutlineEntry } from "@veloom/shared";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowUpRight,
  Clock,
  Coins,
  Cpu,
  GitCommitHorizontal,
  MessageSquare,
  RefreshCw,
  Wrench,
} from "lucide-react";
import type { ChatCanvasViewMode } from "../app/UseAgentPowerTools.js";
import { useT } from "../app/UseLocale.js";
import { Badge, Button } from "../primitives/Index.js";
import { formatSessionReferenceText } from "./ComposerHelpers.js";
import { formatActivityDuration } from "./SessionActivityPanel.js";
import styles from "./TrajectoryView.module.css";

function formatCompactCount(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

function formatCurrencyAmount(currency: string, amount: number): string {
  const code = currency.toUpperCase();
  const symbol = code === "USD" ? "$" : code === "CNY" ? "¥" : code === "EUR" ? "€" : "";
  const formatted =
    amount === 0
      ? "0.00"
      : amount < 0.01
        ? amount.toFixed(4)
        : amount < 1
          ? amount.toFixed(3)
          : amount.toFixed(2);
  return symbol ? `${code} ${symbol}${formatted}` : `${code} ${formatted}`;
}

export interface ChatCanvasViewToggleProps {
  mode: ChatCanvasViewMode;
  onChange: (mode: ChatCanvasViewMode) => void;
}

/**
 * Crisp Chat | Trajectory segmented toggle placed inside the active chat header.
 */
export function ChatCanvasViewToggle({ mode, onChange }: ChatCanvasViewToggleProps) {
  const { t } = useT();
  return (
    <div
      className={`vl-segmented ${styles.viewToggleTrack}`}
      role="tablist"
      aria-label={t("apt.view.switcherAria")}
    >
      <button
        type="button"
        role="tab"
        aria-selected={mode === "chat"}
        className={styles.viewToggleTab}
        onClick={() => onChange("chat")}
      >
        <MessageSquare size={12} aria-hidden="true" />
        <span>{t("apt.view.chat")}</span>
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={mode === "trajectory"}
        className={styles.viewToggleTab}
        onClick={() => onChange("trajectory")}
      >
        <GitCommitHorizontal size={12} aria-hidden="true" />
        <span>{t("apt.view.trajectory")}</span>
      </button>
    </div>
  );
}

export interface TrajectoryViewProps {
  summary: SessionTrajectorySummary | null;
  loading: boolean;
  error: string | null;
  onRefresh: () => void;
  onSelectTurn: (turn: TurnOutlineEntry) => void;
  onBackToChat?: () => void;
}

export function TrajectoryView({
  summary,
  loading,
  error,
  onRefresh,
  onSelectTurn,
  onBackToChat,
}: TrajectoryViewProps) {
  const { t } = useT();
  const stats = summary?.stats ?? null;
  const turns = summary?.turns ?? [];
  const costEntries = stats
    ? Object.entries(stats.costsByCurrency)
        .filter(([, amount]) => Number.isFinite(amount) && amount > 0)
        .sort(([a], [b]) => a.localeCompare(b))
    : [];

  return (
    <section className={styles.root} aria-label={t("apt.trajectory.viewAria")}>
      <div className={styles.container}>
        <header className={styles.topBar}>
          <div className={styles.topTitleGroup}>
            <span className={styles.topIcon} aria-hidden="true">
              <GitCommitHorizontal size={18} />
            </span>
            <h2 className={styles.topTitle}>{t("apt.trajectory.title")}</h2>
          </div>
          <div className={styles.topActions}>
            {onBackToChat ? (
              <Button variant="ghost" size="sm" onClick={onBackToChat}>
                <ArrowLeft size={13} aria-hidden="true" />
                <span>{t("apt.trajectory.backToChat")}</span>
              </Button>
            ) : null}
            <Button variant="ghost" size="sm" loading={loading} onClick={onRefresh}>
              <RefreshCw size={13} aria-hidden="true" />
              <span>{t("apt.trajectory.refreshBtn")}</span>
            </Button>
          </div>
        </header>

        {error ? (
          <div className={`${styles.stateCard} ${styles.errorCard}`} role="alert">
            <AlertTriangle size={18} aria-hidden="true" />
            <p className={styles.stateTitle}>{t("apt.trajectory.error")}</p>
            <p className={styles.stateHint}>{error}</p>
          </div>
        ) : null}

        {loading && !summary ? (
          <div className={styles.stateCard} role="status">
            <p className={styles.stateHint}>{t("apt.trajectory.loading")}</p>
          </div>
        ) : null}

        {stats ? (
          <>
            <div className={styles.statsGrid}>
              <div className={styles.statCard}>
                <span className={styles.statLabel}>
                  <MessageSquare size={12} aria-hidden="true" />
                  <span>{t("apt.trajectory.statTurns")}</span>
                </span>
                <div className={styles.statValueRow}>
                  <span className={styles.statValue}>{stats.totalTurns}</span>
                </div>
              </div>

              <div className={styles.statCard}>
                <span className={styles.statLabel}>
                  <Wrench size={12} aria-hidden="true" />
                  <span>{t("apt.trajectory.statTools")}</span>
                </span>
                <div className={styles.statValueRow}>
                  <span className={styles.statValue}>{stats.totalToolCalls}</span>
                  {stats.totalErrors > 0 ? (
                    <Badge tone="danger" size="sm">
                      {t(
                        stats.totalErrors === 1
                          ? "apt.trajectory.turnErrorsOne"
                          : "apt.trajectory.turnErrors",
                        { count: stats.totalErrors }
                      )}
                    </Badge>
                  ) : null}
                </div>
                {stats.totalErrors === 0 ? (
                  <span className={styles.statSub}>{t("apt.trajectory.statErrors")}: 0</span>
                ) : null}
              </div>

              <div className={styles.statCard}>
                <span className={styles.statLabel}>
                  <Clock size={12} aria-hidden="true" />
                  <span>{t("apt.trajectory.statDuration")}</span>
                </span>
                <div className={styles.statValueRow}>
                  <span className={styles.statValue}>{formatActivityDuration(stats.totalDurationMs)}</span>
                </div>
                <span className={styles.statSub}>
                  {t("apt.trajectory.statAvgDuration", {
                    duration: formatActivityDuration(stats.avgTurnMs),
                  })}
                </span>
              </div>

              <div className={styles.statCard}>
                <span className={styles.statLabel}>
                  <Cpu size={12} aria-hidden="true" />
                  <span>{t("apt.trajectory.statTokens")}</span>
                </span>
                <div className={styles.statValueRow}>
                  <span className={styles.statValue}>{formatCompactCount(stats.totalTokens)}</span>
                </div>
                <div className={styles.statSubStack}>
                  <span className={styles.statSubLine}>
                    {t("apt.trajectory.statTokensIo", {
                      input: formatCompactCount(stats.totalInputTokens),
                      output: formatCompactCount(stats.totalOutputTokens),
                    })}
                  </span>
                  {stats.totalCachedTokens > 0 ? (
                    <span className={styles.statSubLine}>
                      {t("apt.trajectory.statTokensCached", {
                        cached: formatCompactCount(stats.totalCachedTokens),
                      })}
                    </span>
                  ) : null}
                </div>
              </div>
            </div>

            <div className={styles.costStrip}>
              <span className={styles.statLabel}>
                <Coins size={13} aria-hidden="true" />
                <span className={styles.costLabel}>{t("apt.trajectory.statCost")}</span>
              </span>
              {costEntries.length > 0 ? (
                <div className={styles.costPills}>
                  {costEntries.map(([currency, amount]) => (
                    <span key={currency} className={styles.costPill}>
                      {formatCurrencyAmount(currency, amount)}
                    </span>
                  ))}
                </div>
              ) : (
                <span className={styles.costEmpty}>{t("apt.trajectory.costNone")}</span>
              )}
            </div>
          </>
        ) : null}

        {!loading && summary && turns.length === 0 ? (
          <div className={styles.stateCard}>
            <p className={styles.stateTitle}>{t("apt.trajectory.emptyTitle")}</p>
            <p className={styles.stateHint}>{t("apt.trajectory.emptyHint")}</p>
          </div>
        ) : null}

        {turns.length > 0 ? (
          <div className={styles.timelineSection}>
            <h3 className={styles.sectionHeading}>{t("apt.trajectory.timelineHeading")}</h3>
            <div className={styles.timelineList}>
              {turns.map((turn) => {
                const turnCosts = turn.costsByCurrency
                  ? Object.entries(turn.costsByCurrency)
                      .filter(([, amt]) => Number.isFinite(amt) && amt > 0)
                      .sort(([a], [b]) => a.localeCompare(b))
                  : [];

                return (
                  <div key={`${turn.turnIndex}:${turn.userMessageId}`} className={styles.turnItem}>
                    <span
                      className={[styles.turnNode, turn.errorCount > 0 ? styles.turnNodeError : ""]
                        .filter(Boolean)
                        .join(" ")}
                      aria-hidden="true"
                    />
                    <button
                      type="button"
                      className={styles.turnBtn}
                      aria-label={t("apt.trajectory.jumpAria", { index: turn.turnIndex })}
                      onClick={() => onSelectTurn(turn)}
                    >
                      <div className={styles.turnHeader}>
                        <div className={styles.turnBadges}>
                          <span className={styles.turnIndex}>#{turn.turnIndex}</span>
                          <span className={styles.turnDuration}>
                            {formatActivityDuration(turn.durationMs)}
                          </span>
                          {turn.toolCount > 0 ? (
                            <Badge tone="neutral" size="sm">
                              {t(
                                turn.toolCount === 1
                                  ? "apt.trajectory.turnToolsOne"
                                  : "apt.trajectory.turnTools",
                                { count: turn.toolCount }
                              )}
                            </Badge>
                          ) : null}
                          {turn.errorCount > 0 ? (
                            <Badge tone="danger" size="sm">
                              {t(
                                turn.errorCount === 1
                                  ? "apt.trajectory.turnErrorsOne"
                                  : "apt.trajectory.turnErrors",
                                { count: turn.errorCount }
                              )}
                            </Badge>
                          ) : null}
                          {turn.tokens.total > 0 ? (
                            <Badge tone="neutral" size="sm">
                              {formatCompactCount(turn.tokens.total)} tok
                            </Badge>
                          ) : null}
                          {turnCosts.map(([currency, amount]) => (
                            <span key={currency} className={styles.costPill}>
                              {formatCurrencyAmount(currency, amount)}
                            </span>
                          ))}
                        </div>

                        <span className={styles.turnJumpCue}>
                          <span>{t("apt.trajectory.jumpLabel")}</span>
                          <ArrowUpRight size={12} aria-hidden="true" />
                        </span>
                      </div>

                      <div className={styles.turnPrompt}>
                        {turn.promptPreview
                          ? formatSessionReferenceText(turn.promptPreview)
                          : t("apt.trajectory.noPrompt")}
                      </div>
                      <div className={styles.turnReply}>
                        {turn.replyPreview
                          ? formatSessionReferenceText(turn.replyPreview)
                          : t("apt.trajectory.noReply")}
                      </div>
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        ) : null}
      </div>
    </section>
  );
}
