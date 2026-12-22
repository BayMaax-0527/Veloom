import type { BudgetStatusSnapshot } from "@veloom/shared";
import { t as translate } from "@veloom/shared/I18n.js";
import { AlertTriangle } from "lucide-react";
import { useT } from "../app/UseLocale.js";
import { Icon } from "../primitives/Icon.js";

export function budgetSubtotal(status: BudgetStatusSnapshot | null, period: "daily" | "monthly") {
  if (!status) return translate("budget.unavailable");
  const daily = period === "daily";
  const usd = daily ? status.todayUsd : status.monthUsd;
  const unknown = daily ? status.todayUnverified : status.monthUnverified;
  const subtotal =
    usd == null
      ? translate("budget.noneReported")
      : usd > 0 && usd < 0.0001
        ? translate("budget.underMinUsd")
        : translate("budget.reportedUsd", { formattedUsd: `$${usd.toFixed(4)}` });
  const unverifiedSuffix = unknown
    ? translate(usd == null ? "budget.unverifiedOnly" : "budget.unverifiedAlso", { count: unknown })
    : "";
  return translate(daily ? "budget.period.daily" : "budget.period.monthly") + subtotal + unverifiedSuffix;
}

export function BudgetNotice({
  status,
  onAllowUnpricedBackground,
}: {
  status: BudgetStatusSnapshot | null;
  onAllowUnpricedBackground?: () => void;
}) {
  const { t } = useT();
  if (!status) return null;
  const reached = status.dailyExceeded || status.monthlyExceeded;
  if (!reached && !status.loomBudgetGap) return null;
  return (
    <div className="vl-budget-alert" role={reached ? "alert" : "status"}>
      <Icon as={AlertTriangle} size="sm" tone={reached ? "danger" : "inherit"} />
      {reached ? (
        <span>
          {t(status.dailyExceeded ? "budget.dailyLimitReached" : "budget.monthlyLimitReached")}
          {t(status.pauseBackgroundOnLimit ? "budget.pausedBackgroundSuffix" : "budget.periodStopSuffix")}
        </span>
      ) : (
        <span>
          {t("budget.loomGapNotice", {
            period: t(status.loomBudgetGap === "daily" ? "budget.period.daily" : "budget.period.monthly"),
          })}
          {onAllowUnpricedBackground && (
            <>
              {" "}
              <button type="button" className="vl-modal-pill-btn" onClick={() => onAllowUnpricedBackground()}>
                {t("budget.allowUnpricedAction")}
              </button>
            </>
          )}
        </span>
      )}
    </div>
  );
}
