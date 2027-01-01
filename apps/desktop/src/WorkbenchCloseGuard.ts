import { t as tRuntime } from "@veloom/shared/I18nRuntime.js";
import {
  type DetachedWorkbenchWindowId,
  WORKBENCH_WINDOW_I18N_KEYS,
  type WorkbenchGroupSnapshot,
  type WorkbenchSerializedTab,
} from "@veloom/shared/WorkbenchWindowTypes.js";
import type { BrowserWindow } from "electron";
import * as electron from "electron";
import { tWorkbench } from "./WorkbenchDragCoordinator.js";
import {
  focusBrowserWindowSafe,
  resolveWorkbenchWindowTitle,
  type WorkbenchWindowHostAdapter,
} from "./WorkbenchWindowFactory.js";

const DETACHED_CLOSE_FLUSH_TIMEOUT_MS = 3000;

export function hasCrossProjectTabConflict(
  sourceGroup: Pick<WorkbenchGroupSnapshot, "projectId" | "windowId">,
  targetGroup: Pick<WorkbenchGroupSnapshot, "projectId" | "windowId">,
  tabs: readonly WorkbenchSerializedTab[]
): boolean {
  const hasProjectTab = tabs.some((tab) => tab.kind !== "browser" && tab.kind !== "guide");
  if (!hasProjectTab) return false;
  // Never merge project-scoped tabs (terminal/preview/changes/sidechat/subagent) into an unbound
  // detached window — otherwise the unbound window inherits live PTYs/project state and could later
  // be adopted by a different project at the 4-window cap.
  if (targetGroup.windowId !== "main" && !targetGroup.projectId) return true;
  if (!sourceGroup.projectId || !targetGroup.projectId) return false;
  return sourceGroup.projectId !== targetGroup.projectId;
}

export function canFlushDetachedWindowRenderer(win: BrowserWindow | null | undefined): boolean {
  if (!win || win.isDestroyed?.()) return false;
  const wc = win.webContents;
  if (!wc || wc.isDestroyed?.() || wc.isCrashed?.()) return false;
  if (typeof wc.executeJavaScript !== "function" || typeof wc.getURL !== "function") return false;
  return Boolean(wc.getURL());
}

export async function flushDetachedWindowDrafts(
  win: BrowserWindow,
  timeoutMs = DETACHED_CLOSE_FLUSH_TIMEOUT_MS
): Promise<{ ok: boolean; errorMessage?: string }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Flush detached editor drafts timed out")), timeoutMs);
      timer.unref?.();
    });
    const saved = await Promise.race([
      win.webContents.executeJavaScript("window.veloomFlushEditorDrafts?.()"),
      timeout,
    ]);
    return { ok: saved !== false };
  } catch (error) {
    return { ok: false, errorMessage: error instanceof Error ? error.message : String(error) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function promptDirtyDetachedClose(params: {
  win: BrowserWindow;
  title: string;
  errorMessage?: string;
}): Promise<boolean> {
  const dialogApi =
    (electron as { dialog?: typeof electron.dialog }).dialog ??
    (electron as { default?: { dialog?: typeof electron.dialog } }).default?.dialog;
  if (!dialogApi || typeof dialogApi.showMessageBox !== "function" || params.win.isDestroyed?.()) {
    return false;
  }
  focusBrowserWindowSafe(params.win);
  try {
    const { response } = await dialogApi.showMessageBox(params.win, {
      type: "warning",
      message: tWorkbench(WORKBENCH_WINDOW_I18N_KEYS.dirtyCloseTitle),
      detail:
        params.errorMessage ?? tWorkbench(WORKBENCH_WINDOW_I18N_KEYS.dirtyCloseDesc, { title: params.title }),
      buttons: [tRuntime("quit.backToEdit"), tWorkbench(WORKBENCH_WINDOW_I18N_KEYS.dirtyCloseDiscard)],
      defaultId: 0,
      cancelId: 0,
    });
    return response === 1;
  } catch {
    return false;
  }
}

export async function promptCrossProjectDetachedClose(params: {
  win: BrowserWindow;
  sourceProjectName: string | null;
  targetProjectName: string | null;
}): Promise<boolean> {
  const dialogApi =
    (electron as { dialog?: typeof electron.dialog }).dialog ??
    (electron as { default?: { dialog?: typeof electron.dialog } }).default?.dialog;
  if (!dialogApi || typeof dialogApi.showMessageBox !== "function" || params.win.isDestroyed?.()) {
    return false;
  }
  focusBrowserWindowSafe(params.win);
  try {
    const { response } = await dialogApi.showMessageBox(params.win, {
      type: "warning",
      message: tWorkbench(WORKBENCH_WINDOW_I18N_KEYS.crossProjectTitle),
      detail: tWorkbench(WORKBENCH_WINDOW_I18N_KEYS.crossProjectDesc, {
        sourceProject: params.sourceProjectName ?? tWorkbench(WORKBENCH_WINDOW_I18N_KEYS.noProjectBadge),
        targetProject: params.targetProjectName ?? tWorkbench(WORKBENCH_WINDOW_I18N_KEYS.noProjectBadge),
      }),
      buttons: [tRuntime("quit.backToEdit"), tWorkbench(WORKBENCH_WINDOW_I18N_KEYS.closeTab)],
      defaultId: 0,
      cancelId: 0,
    });
    return response === 1;
  } catch {
    return false;
  }
}

export async function promptBrowserBridgeDetachedClose(params: {
  win: BrowserWindow;
  title: string;
}): Promise<boolean> {
  const dialogApi =
    (electron as { dialog?: typeof electron.dialog }).dialog ??
    (electron as { default?: { dialog?: typeof electron.dialog } }).default?.dialog;
  if (!dialogApi || typeof dialogApi.showMessageBox !== "function" || params.win.isDestroyed?.()) {
    return false;
  }
  focusBrowserWindowSafe(params.win);
  try {
    const { response } = await dialogApi.showMessageBox(params.win, {
      type: "warning",
      message: tWorkbench(WORKBENCH_WINDOW_I18N_KEYS.dirtyCloseTitle),
      detail: `${params.title} 正在进行浏览器自动化操控，关闭窗口将中止当前操控。`,
      buttons: [tRuntime("quit.backToEdit"), tWorkbench(WORKBENCH_WINDOW_I18N_KEYS.dirtyCloseDiscard)],
      defaultId: 0,
      cancelId: 0,
    });
    return response === 1;
  } catch {
    return false;
  }
}

export async function executeDetachedWindowUserClose(params: {
  windowId: DetachedWorkbenchWindowId;
  win: BrowserWindow;
  getRecord: () => { win: BrowserWindow | null; group: WorkbenchGroupSnapshot } | undefined;
  isAborted: () => boolean;
  hostAdapter: Pick<WorkbenchWindowHostAdapter, "confirmDirtyClose">;
  forceDestroyWindow: () => void;
  hasActiveBrowserBridge?: () => boolean;
}): Promise<void> {
  const { windowId, win, getRecord, isAborted, hostAdapter, forceDestroyWindow, hasActiveBrowserBridge } =
    params;

  const flushed = await flushDetachedWindowDrafts(win);
  const current = getRecord();
  if (isAborted() || !current) return;

  if (!flushed.ok) {
    const dirtyTab = current.group.tabs.find((tab) => tab.kind === "preview" && tab.dirty);
    const activeTab = current.group.tabs.find((tab) => tab.id === current.group.activeTabId);
    const title =
      dirtyTab?.title || activeTab?.title || resolveWorkbenchWindowTitle(current.group.projectName);
    const proceed = hostAdapter.confirmDirtyClose
      ? await hostAdapter.confirmDirtyClose({
          windowId,
          win,
          title,
          errorMessage: flushed.errorMessage,
        })
      : await promptDirtyDetachedClose({ win, title, errorMessage: flushed.errorMessage });
    if (!proceed || isAborted() || !getRecord()) return;
  }

  if (hasActiveBrowserBridge?.()) {
    const activeTab = current.group.tabs.find((tab) => tab.id === current.group.activeTabId);
    const title = activeTab?.title || resolveWorkbenchWindowTitle(current.group.projectName);
    const proceed = await promptBrowserBridgeDetachedClose({ win, title });
    if (!proceed || isAborted() || !getRecord()) return;
  }

  if (!isAborted() && getRecord()) {
    forceDestroyWindow();
  }
}
