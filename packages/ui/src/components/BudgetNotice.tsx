import { AlertTriangle } from "lucide-react";
import type { BudgetStatusSnapshot } from "../../../shared/src/CoreTypes.js";
import { Icon } from "../primitives/Icon.js";

export function budgetSubtotal(status: BudgetStatusSnapshot | null, period: "daily" | "monthly") {
  if (!status) return "未获取预算数据";
  const daily = period === "daily";
  const usd = daily ? status.todayUsd : status.monthUsd;
  const unknown = daily ? status.todayUnverified : status.monthUnverified;
  const subtotal =
    usd == null
      ? "暂无已上报的美元费用"
      : usd > 0 && usd < 0.0001
        ? "已报不足 $0.0001"
        : "已报 $" + usd.toFixed(4);
  return (
    (daily ? "今日" : "近 30 天") +
    subtotal +
    (unknown ? "，" + (usd == null ? "" : "另有 ") + unknown + " 次未计入" : "")
  );
}

export function BudgetNotice({ status }: { status: BudgetStatusSnapshot | null }) {
  if (!status) return null;
  const reached = status.dailyExceeded || status.monthlyExceeded;
  if (!reached && !status.loomBudgetGap) return null;
  return (
    <div className="vl-budget-alert" role={reached ? "alert" : "status"}>
      <Icon as={AlertTriangle} size="sm" tone={reached ? "danger" : "inherit"} />
      {reached ? (
        <span>
          {status.dailyExceeded ? "今日费用已达上限" : "近 30 天费用已达上限"}
          {status.pauseBackgroundOnLimit ? "，已暂停脉络模型调用与定时任务。" : "。"}
        </span>
      ) : (
        <span>
          {status.loomBudgetGap === "daily" ? "今日" : "近 30 天"}
          有脉络费用无法计入美元预算，剩余额度未知。已暂停脉络自动更新，仍可手动更新。
        </span>
      )}
    </div>
  );
}
