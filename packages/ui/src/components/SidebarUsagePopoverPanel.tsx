import type { BudgetStatusSnapshot, ProviderInfo, UsageRange } from "@veloom/shared";
import { ChevronRight } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useT } from "../app/UseLocale.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import styles from "./SidebarUsagePopover.module.css";
import {
  formatCosts,
  formatReportedTokens,
  formatTokens,
  providerNames,
  useUsageLedger,
} from "./UsageData.js";

const QUICK_RANGES: ReadonlyArray<Extract<UsageRange, "today" | "7d" | "30d">> = ["today", "7d", "30d"];

interface EngineSlice {
  id: string;
  label: string;
  valueLabel: string;
  sharePct: number;
  segClass: string;
}

export interface SidebarUsagePopoverPanelProps {
  providers: ProviderInfo[];
  onClose: () => void;
  onOpenUsageSettings: () => void;
}

export default function SidebarUsagePopoverPanel({
  providers,
  onClose,
  onOpenUsageSettings,
}: SidebarUsagePopoverPanelProps) {
  const { t } = useT();
  const [range, setRange] = useState<Extract<UsageRange, "today" | "7d" | "30d">>("today");
  const [budgetStatus, setBudgetStatus] = useState<BudgetStatusSnapshot | null>(null);

  const ledger = useUsageLedger(range, null, true);

  useEffect(() => {
    let cancelled = false;
    const client = getVeloomClient();
    const readBudget = client?.settings?.getBudgetStatus;
    if (typeof readBudget !== "function") return;
    void readBudget()
      .then((snap: BudgetStatusSnapshot) => {
        if (!cancelled) setBudgetStatus(snap);
      })
      .catch(() => {
        if (!cancelled) setBudgetStatus(null);
      });
    return () => {
      cancelled = true;
    };
  }, [range]);

  const budgetBar = useMemo(() => {
    if (!budgetStatus) return null;
    const preferDaily = range === "today";
    const useDaily =
      preferDaily && budgetStatus.dailyLimitUsd != null
        ? true
        : !preferDaily && budgetStatus.monthlyLimitUsd != null
          ? false
          : budgetStatus.dailyLimitUsd != null;
    const limitUsd = useDaily ? budgetStatus.dailyLimitUsd : budgetStatus.monthlyLimitUsd;
    if (limitUsd == null || !(limitUsd > 0)) return null;
    const usedUsd = useDaily ? (budgetStatus.todayUsd ?? 0) : (budgetStatus.monthUsd ?? 0);
    const exceeded = useDaily ? budgetStatus.dailyExceeded : budgetStatus.monthlyExceeded;
    const rawPct = Math.round((usedUsd / limitUsd) * 100);
    const widthPct = Math.min(100, Math.max(usedUsd > 0 ? 2 : 0, rawPct));
    const tone: "danger" | "warn" | "normal" =
      exceeded || rawPct >= 100 ? "danger" : rawPct >= 80 ? "warn" : "normal";
    const fmtUsd = (val: number) => `$${val.toFixed(val > 0 && val < 0.01 ? 4 : 2)}`;
    return {
      label: t(useDaily ? "cc.usagePop.budgetDaily" : "cc.usagePop.budgetMonthly"),
      summary: `${fmtUsd(usedUsd)} / ${fmtUsd(limitUsd)}`,
      pctText: `${rawPct}%`,
      widthPct,
      tone,
    };
  }, [budgetStatus, range, t]);

  const engineSlices = useMemo<EngineSlice[]>(() => {
    const stats = ledger.stats;
    if (!stats || stats.totals.turns === 0) return [];
    const names = providerNames(providers);
    const byTokens = stats.totals.totalTokens > 0;
    const denominator = byTokens ? stats.totals.totalTokens : stats.totals.turns;
    if (denominator <= 0) return [];

    const active = stats.byProvider
      .map((row) => ({
        id: row.providerId,
        label: names[row.providerId] || row.providerId,
        value: byTokens ? row.totalTokens : row.turns,
        tokens: row.totalTokens,
        turns: row.turns,
      }))
      .filter((row) => row.value > 0)
      .sort((a, b) => b.value - a.value || b.turns - a.turns || a.label.localeCompare(b.label));

    const segClasses = [styles.seg0, styles.seg1, styles.seg2];
    const top = active.slice(0, 3);
    const rest = active.slice(3);
    const slices: EngineSlice[] = top.map((row, idx) => ({
      id: row.id,
      label: row.label,
      valueLabel: byTokens ? formatTokens(row.tokens) : t("cc.usagePop.turnsShort", { count: row.turns }),
      sharePct: Math.max(1, Math.round((row.value / denominator) * 100)),
      segClass: segClasses[idx] ?? styles.segOther,
    }));

    if (rest.length > 0) {
      const restVal = rest.reduce((acc, row) => acc + row.value, 0);
      const restTurns = rest.reduce((acc, row) => acc + row.turns, 0);
      slices.push({
        id: "__other__",
        label: t("cc.usagePop.otherEngines"),
        valueLabel: byTokens ? formatTokens(restVal) : t("cc.usagePop.turnsShort", { count: restTurns }),
        sharePct: Math.max(1, Math.round((restVal / denominator) * 100)),
        segClass: styles.segOther,
      });
    }
    return slices;
  }, [ledger.stats, providers, t]);

  const stats = ledger.stats;
  const costText = stats ? formatCosts(stats.totals.costsByCurrency) : "";
  const hasReportedTokens = Boolean(stats && stats.totals.reportedTokenTurns > 0);
  const cacheRatePct =
    stats?.totals.cacheHitRate != null && stats.totals.cacheHitRate > 0
      ? Math.round(stats.totals.cacheHitRate * 100)
      : null;

  const rangeLabel = (r: Extract<UsageRange, "today" | "7d" | "30d">) =>
    t(r === "today" ? "cc.usagePop.rangeToday" : r === "7d" ? "cc.usagePop.range7d" : "cc.usagePop.range30d");

  return (
    <>
      <div className={styles.header}>
        <h3 className={styles.title}>{t("cc.usagePop.title")}</h3>
        <div className={styles.rangeGroup} role="group" aria-label={t("cc.usagePop.rangeAria")}>
          {QUICK_RANGES.map((r) => (
            <button
              key={r}
              type="button"
              className={[styles.rangeBtn, range === r ? styles.rangeBtnActive : ""]
                .filter(Boolean)
                .join(" ")}
              aria-pressed={range === r}
              onClick={() => setRange(r)}
            >
              {rangeLabel(r)}
            </button>
          ))}
        </div>
      </div>

      <div className={styles.body}>
        {ledger.loading && !stats ? (
          <p className={styles.stateText}>{t("cc.usagePop.loading")}</p>
        ) : ledger.error ? (
          <p className={styles.errorText}>{ledger.error}</p>
        ) : !stats || stats.totals.turns === 0 ? (
          <p className={styles.stateText}>{t("cc.usagePop.empty")}</p>
        ) : (
          <>
            <div className={styles.metrics}>
              {hasReportedTokens ? (
                <>
                  <div className={styles.metricPrimary}>
                    <span className={styles.figureRow}>
                      <span className={styles.figure}>
                        {formatReportedTokens(stats.totals.totalTokens, stats.totals)}
                      </span>
                      <span className={styles.unit}>{t("cc.usagePop.tokensUnit")}</span>
                    </span>
                    <span className={styles.sub}>
                      {t("cc.usagePop.inOut", {
                        input: formatTokens(stats.totals.inputTokens),
                        output: formatTokens(stats.totals.outputTokens),
                      })}
                      {cacheRatePct != null ? ` · ${t("cc.usagePop.cacheHit", { rate: cacheRatePct })}` : ""}
                    </span>
                  </div>

                  <div className={styles.metricSecondary}>
                    {costText ? (
                      <>
                        <span className={styles.figure}>{costText}</span>
                        <span className={styles.sub}>
                          {t("cc.usagePop.turns", { count: stats.totals.turns })}
                        </span>
                      </>
                    ) : (
                      <>
                        <span className={styles.figure}>
                          {t("cc.usagePop.turnsShort", { count: stats.totals.turns })}
                        </span>
                        <span className={styles.sub}>{t("cc.usagePop.unpricedHint")}</span>
                      </>
                    )}
                  </div>
                </>
              ) : (
                <>
                  <div className={styles.metricPrimary}>
                    <span className={styles.figure}>
                      {t("cc.usagePop.turnsShort", { count: stats.totals.turns })}
                    </span>
                    <span className={styles.sub}>{t("cc.usagePop.unpricedHint")}</span>
                  </div>
                  {costText && (
                    <div className={styles.metricSecondary}>
                      <span className={styles.figure}>{costText}</span>
                    </div>
                  )}
                </>
              )}
            </div>

            {engineSlices.length > 0 && (
              <div className={styles.enginesBlock} role="region" aria-label={t("cc.usagePop.enginesAria")}>
                <div className={styles.shareBar} aria-hidden="true">
                  {engineSlices.map((slice) => (
                    <span
                      key={slice.id}
                      className={[styles.seg, slice.segClass].join(" ")}
                      style={{ width: `${slice.sharePct}%` }}
                    />
                  ))}
                </div>
                <ul className={styles.engineList}>
                  {engineSlices.map((slice) => (
                    <li key={slice.id} className={styles.engineRow}>
                      <span className={styles.engineNameWrap}>
                        <span className={[styles.dot, slice.segClass].join(" ")} aria-hidden="true" />
                        <span className={styles.engineName} title={slice.label}>
                          {slice.label}
                        </span>
                      </span>
                      <span className={styles.engineVal}>
                        <span>{slice.valueLabel}</span>
                        <span className={styles.enginePct}>{slice.sharePct}%</span>
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </>
        )}

        {budgetBar && (
          <div className={styles.budgetBlock}>
            <div className={styles.budgetHead}>
              <span>
                {budgetBar.label} · {budgetBar.summary}
              </span>
              <span
                className={[
                  styles.budgetPct,
                  budgetBar.tone === "danger"
                    ? styles.budgetPctDanger
                    : budgetBar.tone === "warn"
                      ? styles.budgetPctWarn
                      : "",
                ]
                  .filter(Boolean)
                  .join(" ")}
              >
                {budgetBar.pctText}
              </span>
            </div>
            <div className={styles.track} aria-hidden="true">
              <div
                className={[
                  styles.budgetFill,
                  budgetBar.tone === "danger"
                    ? styles.budgetFillDanger
                    : budgetBar.tone === "warn"
                      ? styles.budgetFillWarn
                      : "",
                ]
                  .filter(Boolean)
                  .join(" ")}
                style={{ transform: `scaleX(${budgetBar.widthPct / 100})` }}
              />
            </div>
          </div>
        )}
      </div>

      <div className={styles.footer}>
        <button
          type="button"
          className={styles.detailsBtn}
          onClick={() => {
            onClose();
            onOpenUsageSettings();
          }}
        >
          <span>{t("cc.usagePop.openDetails")}</span>
          <ChevronRight size={13} strokeWidth={1.75} aria-hidden="true" />
        </button>
      </div>
    </>
  );
}
