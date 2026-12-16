export type VeloomLocale = "zh-CN" | "en-US";

export const VELOOM_MESSAGES = {
  "zh-CN": {
    "common.confirm": "确定",
    "common.cancel": "取消",
    "common.stop": "停止",
    "budget.unavailable": "未获取预算数据",
    "budget.period.daily": "今日",
    "budget.period.monthly": "近 30 天",
    "budget.noneReported": "暂无已上报的美元费用",
    "budget.underMinUsd": "已报不足 $0.0001",
    "budget.reportedUsd": "已报 {formattedUsd}",
    "budget.unverifiedAlso": "，另有 {count} 次未计入",
    "budget.unverifiedOnly": "，{count} 次未计入",
    "budget.dailyLimitReached": "今日费用已达上限",
    "budget.monthlyLimitReached": "近 30 天费用已达上限",
    "budget.pausedBackgroundSuffix": "，已暂停脉络模型调用与定时任务。",
    "budget.periodStopSuffix": "。",
    "budget.loomGapNotice":
      "{period}有脉络费用无法计入美元预算，剩余额度未知。已暂停脉络自动更新，仍可手动更新。",
    "budget.allowUnpricedAction": "允许无美元报价继续自动更新",
    "loom.quickCapture": "快速收集",
    "loom.scopeSettings": "脉络设置",
    "loom.scopeLabel": "范围",
    "loom.refresh": "更新脉络",
  },
  "en-US": {
    "common.confirm": "Confirm",
    "common.cancel": "Cancel",
    "common.stop": "Stop",
    "budget.unavailable": "Budget data unavailable",
    "budget.period.daily": "Today: ",
    "budget.period.monthly": "Last 30 days: ",
    "budget.noneReported": "no reported USD usage",
    "budget.underMinUsd": "reported < $0.0001",
    "budget.reportedUsd": "reported {formattedUsd}",
    "budget.unverifiedAlso": ", plus {count} unpriced turns",
    "budget.unverifiedOnly": ", {count} unpriced turns",
    "budget.dailyLimitReached": "Daily budget limit reached",
    "budget.monthlyLimitReached": "30-day budget limit reached",
    "budget.pausedBackgroundSuffix": "; background Loom calls and schedules are paused.",
    "budget.periodStopSuffix": ".",
    "budget.loomGapNotice":
      "{period}includes Loom turns without USD pricing; remaining budget is unknown. Auto-updates are paused (manual refresh remains available).",
    "budget.allowUnpricedAction": "Allow auto-updates for unpriced models",
    "loom.quickCapture": "Quick Capture",
    "loom.scopeSettings": "Loom Settings",
    "loom.scopeLabel": "Scope",
    "loom.refresh": "Refresh Loom",
  },
} as const;

export type I18nKey = keyof (typeof VELOOM_MESSAGES)["zh-CN"];

type LocaleListener = (locale: VeloomLocale) => void;

let activeLocale: VeloomLocale = "zh-CN";
const localeListeners = new Set<LocaleListener>();

export function isSupportedVeloomLocale(raw: unknown): raw is VeloomLocale {
  return raw === "zh-CN" || raw === "en-US";
}

export function getActiveLocale(): VeloomLocale {
  return activeLocale;
}

export function setActiveLocale(next: VeloomLocale): void {
  if (!isSupportedVeloomLocale(next) || next === activeLocale) return;
  activeLocale = next;
  for (const listener of localeListeners) {
    listener(activeLocale);
  }
}

export function subscribeLocale(listener: LocaleListener): () => void {
  localeListeners.add(listener);
  return () => {
    localeListeners.delete(listener);
  };
}

export function t(
  key: I18nKey,
  params?: Record<string, string | number>,
  localeOverride?: VeloomLocale
): string {
  const locale = localeOverride ?? activeLocale;
  const table = VELOOM_MESSAGES[locale] ?? VELOOM_MESSAGES["zh-CN"];
  let template: string = table[key] ?? VELOOM_MESSAGES["zh-CN"][key] ?? key;
  if (!params) return template;
  for (const [paramKey, rawVal] of Object.entries(params)) {
    template = template.replaceAll(`{${paramKey}}`, String(rawVal));
  }
  return template;
}
