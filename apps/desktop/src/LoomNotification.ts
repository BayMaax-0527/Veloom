import { getLoomiDisplayName } from "@veloom/shared";
import type { CoreAutomation } from "@veloom/shared/LoomCoreTypes.js";
import { showDesktopNotification, type MainRuntime } from "./MainRuntime.js";
import { isWithinQuietHours } from "./BackupDiagnostics.js";

type Report = {
  settings: Pick<CoreAutomation, "notifications" | "allowQuietOverride">;
  release: () => void;
  quietOverride: boolean;
};

/** Both chat and proactive turns use the same ordinary OS notification.
 * Nothing here requests priority, critical alerts or an alternate delivery path. */
export function notifyCompletedReply(
  rt: MainRuntime,
  body: string,
  open: (() => void) | undefined,
  report?: Report
) {
  const win = rt.mainWindow;
  const popup = report && rt.loomiPopup;
  const override = report && {
    authorized: report.settings.allowQuietOverride === true,
    modelDecision: report.quietOverride === true,
  };
  if (
    rt.isQuitting ||
    rt.cachedPreferences.notifications?.chatCompletedInBackground === false ||
    (win && !win.isDestroyed() && win.isFocused()) ||
    (popup && !popup.isDestroyed() && popup.isFocused()) ||
    (report && !report.settings.notifications) ||
    (isWithinQuietHours(rt.cachedPreferences.quietHours) && !(override?.authorized && override.modelDecision))
  ) {
    report?.release();
    return;
  }
  showDesktopNotification(
    report ? getLoomiDisplayName(rt.cachedPreferences.loomiAppearance) : "Veloom 对话已完成",
    body,
    open,
    report?.release,
    override
  );
}

export function notifyLoomReply(
  rt: MainRuntime,
  settings: Report["settings"],
  release: () => void,
  quietOverride = false,
  count?: number
) {
  notifyCompletedReply(rt, count ? `有 ${count} 条新汇报，点击查看` : "有新回复，点击查看", rt.openBrief, {
    settings,
    release,
    quietOverride,
  });
}
