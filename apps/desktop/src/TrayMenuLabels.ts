import { formatLocaleDateTime, getActiveLocale, t, type VeloomLocale } from "@veloom/shared/I18nRuntime.js";

export function formatTrayScanTime(
  lastScan?: string,
  locale?: VeloomLocale,
  nowMs = Date.now()
): string | null {
  if (!lastScan) return null;
  const ms = Date.parse(lastScan);
  if (!Number.isFinite(ms)) return null;
  const active = locale ?? getActiveLocale();
  const mins = Math.floor(Math.max(0, nowMs - ms) / 60_000);
  if (mins < 2) return t("tray.scanJustNow", undefined, active);
  if (mins < 60) return t("tray.scanMinsAgo", { mins }, active);
  const hours = Math.floor(mins / 60);
  if (hours < 24) return t("tray.scanHoursAgo", { hours }, active);
  const dateLabel =
    active === "en-US"
      ? formatLocaleDateTime(ms, { month: "short", day: "numeric" }, active)
      : `${new Date(ms).getMonth() + 1}/${new Date(ms).getDate()}`;
  return t("tray.scanDate", { date: dateLabel }, active);
}

export interface TrayLabelsInput {
  loomiName: string;
  workCount: number;
  personalCount: number;
  enabledSchedulesCount: number;
  scanNote: string | null;
  independent: boolean;
  running: boolean;
  issue?: string;
  openInteractive: boolean;
  locale?: VeloomLocale;
}

export function buildTrayCopy(input: TrayLabelsInput) {
  const active = input.locale ?? getActiveLocale();
  const totalTodos = input.workCount + input.personalCount;
  const todoHeader =
    totalTodos > 0
      ? t("tray.todosSummary", { work: input.workCount, personal: input.personalCount }, active)
      : t("tray.todosEmpty", undefined, active);
  const statusLabel =
    input.issue ||
    [
      input.independent
        ? t("tray.statusIndependent", { loomiName: input.loomiName }, active)
        : t("tray.statusWithApp", { loomiName: input.loomiName }, active),
      input.scanNote,
    ]
      .filter(Boolean)
      .join(" · ");
  const tooltip = input.openInteractive
    ? active === "en-US"
      ? `Veloom · ${input.loomiName} background service${input.scanNote ? ` (${input.scanNote})` : ""}`
      : `Veloom · ${input.loomiName} 后台服务${input.scanNote ? `（${input.scanNote}）` : ""}`
    : totalTodos > 0
      ? active === "en-US"
        ? `Veloom · ${input.loomiName} ${totalTodos} open (${input.workCount} work / ${input.personalCount} personal)`
        : `Veloom · ${input.loomiName} 待跟进 ${totalTodos} 项（工作 ${input.workCount} / 个人 ${input.personalCount}）`
      : active === "en-US"
        ? `Veloom${input.scanNote ? ` · ${input.loomiName} ${input.scanNote}` : ` (${input.enabledSchedulesCount} schedules enabled)`}`
        : `Veloom${input.scanNote ? ` · ${input.loomiName} ${input.scanNote}` : `（${input.enabledSchedulesCount} 个定时任务已启用）`}`;

  return {
    locale: active,
    todoHeader,
    statusLabel,
    pauseOrResume: input.running
      ? t("tray.pauseAuto", undefined, active)
      : t("tray.resumeAuto", undefined, active),
    stopBackground: t("tray.stopBackground", { loomiName: input.loomiName }, active),
    openPopup: t("tray.openPopup", { loomiName: input.loomiName }, active),
    openVeloom: t("tray.openVeloom", undefined, active),
    viewActivity: t("tray.viewActivity", { loomiName: input.loomiName }, active),
    quitService: t("tray.quitService", undefined, active),
    runNow: t("tray.runNow", { loomiName: input.loomiName }, active),
    schedulesEnabled: t("tray.schedulesEnabled", { count: input.enabledSchedulesCount }, active),
    openMainWindow: t("tray.openMainWindow", undefined, active),
    hideToTray: t("tray.hideToTray", undefined, active),
    quitLabel: input.independent
      ? t("tray.quitKeepBackground", { loomiName: input.loomiName }, active)
      : t("tray.quitApp", undefined, active),
    personalItem: t("tray.personalItem", undefined, active),
    sensitiveItem: t("tray.sensitiveItem", undefined, active),
    workBadge: t("common.work", undefined, active),
    personalBadge: t("common.personal", undefined, active),
    tooltip,
  };
}
