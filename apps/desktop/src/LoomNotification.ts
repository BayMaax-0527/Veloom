import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, resolve, sep } from "node:path";
import {
  shouldSuppressProactiveBanner,
  type WorkspaceFileMtimeQuery,
} from "@veloom/context-loom/lite/LoomInterruptibility";
import { getLoomiDisplayName } from "@veloom/shared";
import { t } from "@veloom/shared/I18nRuntime.js";
import type { CoreAutomation } from "@veloom/shared/LoomCoreTypes.js";
import { showDesktopNotification, type MainRuntime } from "./MainRuntime.js";
import { isWithinQuietHours } from "./BackupDiagnostics.js";

type Report = {
  settings: Pick<CoreAutomation, "notifications" | "allowQuietOverride">;
  release: () => void;
  quietOverride: boolean;
  urgent?: boolean;
  turnIds?: readonly string[];
};

export function resolveWorkspaceFileMtimeMs(
  rt: MainRuntime,
  query: WorkspaceFileMtimeQuery
): number | undefined {
  const rel = query.locator.trim();
  if (!rel || isAbsolute(rel)) return undefined;
  const normCmp = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
  const checkInsideRoot = (folderPath: string): number | undefined => {
    const root = resolve(folderPath);
    const rootPrefix = root.endsWith(sep) ? root : root + sep;
    const full = resolve(root, rel);
    if (!normCmp(full).startsWith(normCmp(rootPrefix))) return undefined;
    try {
      const lst = lstatSync(full, { throwIfNoEntry: false });
      if (!lst || lst.isSymbolicLink() || !lst.isFile()) return undefined;
      const realRoot = realpathSync.native(root);
      const realRootPrefix = realRoot.endsWith(sep) ? realRoot : realRoot + sep;
      const realFull = realpathSync.native(full);
      if (!normCmp(realFull).startsWith(normCmp(realRootPrefix))) return undefined;
      return lst.mtimeMs;
    } catch {
      return undefined;
    }
  };
  if (query.projectScopeId) {
    const proj = rt.db?.getProject?.(query.projectScopeId, { includeHidden: true });
    if (proj?.path) return checkInsideRoot(proj.path);
  }
  const allProjects = rt.db?.listProjects?.({ includeHidden: true }) ?? [];
  for (const proj of allProjects) {
    if (!proj?.path) continue;
    const mtime = checkInsideRoot(proj.path);
    if (mtime !== undefined) return mtime;
  }
  return undefined;
}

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
  if (report) {
    const loomDb = rt.loomCore?.loomDb;
    if (loomDb?.isOpen) {
      const suppression = shouldSuppressProactiveBanner(loomDb, {
        now: Date.now(),
        quietOverride: Boolean(override?.authorized && override.modelDecision),
        urgent: report.urgent,
        turnIds: report.turnIds,
        getWorkspaceFileMtimeMs: (info) => resolveWorkspaceFileMtimeMs(rt, info),
      });
      if (suppression.suppress) {
        report.release();
        return;
      }
    }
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
  count?: number,
  options?: { urgent?: boolean; turnIds?: readonly string[] }
) {
  notifyCompletedReply(
    rt,
    count ? t("rt.notif.loomBriefCount", { count }) : t("rt.notif.loomReplyReady"),
    rt.openBrief,
    {
      settings,
      release,
      quietOverride,
      urgent: options?.urgent,
      turnIds: options?.turnIds,
    }
  );
}
