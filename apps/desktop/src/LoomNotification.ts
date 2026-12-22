import { getLoomiDisplayName } from "@veloom/shared";
import { t } from "@veloom/shared/I18nRuntime.js";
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
    report ? getLoomiDisplayName(rt.cachedPreferences.loomiAppearance) : t("rt.notif.chatDoneTitle"),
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
  notifyCompletedReply(
    rt,
    count ? t("rt.notif.loomBriefCount", { count }) : t("rt.notif.loomReplyReady"),
    rt.openBrief,
    {
      settings,
      release,
      quietOverride,
    }
  );
}
