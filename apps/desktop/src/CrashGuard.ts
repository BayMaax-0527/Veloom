import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { t } from "@veloom/shared/I18nRuntime.js";
import { isDetachedWorkbenchWindowId } from "@veloom/shared/WorkbenchWindowTypes.js";
import * as electron from "electron";
import { app, type BrowserWindow, dialog, shell } from "electron";
import { appendRuntimeDiagnostic } from "./BackupDiagnostics.js";
import {
  CrashReloadTracker,
  formatErrorSummary,
  isAllowedIpcSenderUrl,
  isAllowedMainWindowUrl,
  isBenignTransientError,
  sanitizeExternalHttpUrl,
} from "./CrashGuardPolicy.js";
import type { MainRuntime } from "./MainRuntime.js";
import { resolvePoolEventSession, stopActiveFileWatcher } from "./MainRuntimeWorkspace.js";
import { veloomLogger } from "./VeloomLogger.js";

export {
  CrashReloadTracker,
  formatErrorSummary,
  isAllowedIpcSenderUrl,
  isAllowedMainWindowUrl,
  isBenignTransientError,
  sanitizeExternalHttpUrl,
};

let crashGuardsInstalled = false;

/**
 * Installs global Node/Electron main-process error traps so unhandled promise
 * rejections and transient stream errors are captured in diagnostics rather
 * than crashing the workspace silently.
 */
export function installMainProcessCrashGuards(rt: MainRuntime): void {
  if (crashGuardsInstalled) return;
  crashGuardsInstalled = true;

  if (process.env.VELOOM_SMOKE_TEST !== "1") {
    try {
      electron.crashReporter?.start({ uploadToServer: false });
    } catch {
      // ignore in headless/non-Electron test harnesses
    }
  }

  app.on?.("child-process-gone", (_event, details) => {
    const summary = `type=${details.type} reason=${details.reason} exitCode=${details.exitCode}`;
    appendRuntimeDiagnostic("error", "child-process-gone", summary);
    veloomLogger.error("child-process", "Electron 子进程异常退出", {
      type: details.type,
      reason: details.reason,
      exitCode: details.exitCode,
      serviceName: details.serviceName,
    });
  });

  process.on("unhandledRejection", (reason) => {
    const summary = formatErrorSummary(reason);
    appendRuntimeDiagnostic("error", "unhandledRejection", summary);
    veloomLogger.error("process", "未捕获的 Promise Rejection", { error: reason });
  });

  let lastUncaughtDialogAt = 0;
  process.on("uncaughtException", (error, origin) => {
    const summary = `[${origin}] ${formatErrorSummary(error)}`;
    try {
      if (rt.dataDir) {
        const logDir = join(rt.dataDir, "logs");
        mkdirSync(logDir, { recursive: true });
        appendFileSync(
          join(logDir, "fatal-crash.log"),
          `[${new Date().toISOString()}] uncaughtException ${summary}\n`,
          "utf8"
        );
      }
    } catch {
      // last-resort sync fallback must never throw
    }
    appendRuntimeDiagnostic("error", "uncaughtException", summary);
    veloomLogger.error("process", "未捕获的主进程异常", { origin, error });

    if (isBenignTransientError(error) || rt.isQuitting) {
      return;
    }

    if (process.env.VELOOM_SMOKE_TEST === "1") {
      app.exit(1);
      return;
    }

    if (!app.isReady?.() || process.argv.includes("--veloom-loom-service")) {
      app.exit(1);
      return;
    }

    const now = Date.now();
    if (now - lastUncaughtDialogAt > 60_000 && rt.mainWindow && !rt.mainWindow.isDestroyed()) {
      lastUncaughtDialogAt = now;
      void dialog
        .showMessageBox(rt.mainWindow, {
          type: "warning",
          title: t("rt.dialog.crashMainTitle"),
          message: t("rt.dialog.crashMainMsg"),
          detail: summary.slice(0, 320),
          buttons: [t("rt.dialog.crashContinue"), t("rt.dialog.crashRestart")],
          defaultId: 0,
          cancelId: 0,
        })
        .then(({ response }) => {
          if (response === 1) {
            rt.restartRequested = true;
            app.quit();
          }
        })
        .catch(() => {});
    }
  });
}

export type WorkbenchCrashCleanupReason = "render-process-gone" | "closed";
export type WorkbenchCrashCleanupCallback = (reason: WorkbenchCrashCleanupReason) => void;

export interface WindowResilienceOptions {
  label: string;
  devUrl?: string | null;
  allowAutoReload?: boolean;
  reloadTarget?: () => void;
  /**
   * Optional detached workbench window identifier (`det-*`).
   * When set on a non-main window, fatal crash or close disposes only PTYs owned
   * by this window ID and invokes `onWorkbenchCleanup` without disturbing main-window state.
   */
  workbenchWindowId?: string;
  onWorkbenchCleanup?: WorkbenchCrashCleanupCallback;
}

export interface WorkbenchCrashGuardOptions {
  devUrl?: string | null;
  allowAutoReload?: boolean;
  reloadTarget?: () => void;
  onCleanup?: WorkbenchCrashCleanupCallback;
}

/**
 * Attaches renderer crash recovery, hang telemetry, navigation confinement,
 * and window-scoped PTY/state cleanup to a detached workbench BrowserWindow.
 */
export function attachWorkbenchCrashGuard(
  rt: MainRuntime,
  win: BrowserWindow,
  windowId: string,
  optionsOrCleanup?: WorkbenchCrashGuardOptions | WorkbenchCrashCleanupCallback
): void {
  const opts: WorkbenchCrashGuardOptions =
    typeof optionsOrCleanup === "function" ? { onCleanup: optionsOrCleanup } : (optionsOrCleanup ?? {});
  attachWindowResilience(rt, win, {
    label: `WorkbenchWindow:${windowId}`,
    devUrl: opts.devUrl,
    allowAutoReload: opts.allowAutoReload ?? true,
    reloadTarget: opts.reloadTarget,
    workbenchWindowId: windowId,
    onWorkbenchCleanup: opts.onCleanup,
  });
}

/**
 * Attaches renderer crash recovery, hang telemetry, and navigation confinement
 * to a trusted Veloom BrowserWindow.
 */
export function attachWindowResilience(
  rt: MainRuntime,
  win: BrowserWindow,
  options: WindowResilienceOptions
): void {
  const tracker = new CrashReloadTracker();
  const wc = win.webContents;

  const allowedEntryFileUrl = rt.appRoot
    ? pathToFileURL(join(rt.appRoot, "dist", "ui", "index.html")).href
    : null;
  const isMainWindow = () => rt.mainWindow === win || options.label === "MainWindow";
  const isLoomiPopupWindow = () => rt.loomiPopup === win || options.label === "LoomiPopup";
  const workbenchWindowId = options.workbenchWindowId?.trim() || null;
  let wasLoomiPopup = isLoomiPopupWindow();
  let workbenchCleanupInvoked = false;
  const runWorkbenchCleanup = (reason: WorkbenchCrashCleanupReason) => {
    if (!workbenchWindowId) return;
    if (typeof rt.terminalManager?.disposeByOwner === "function") {
      rt.terminalManager.disposeByOwner(workbenchWindowId);
    }
    if (!workbenchCleanupInvoked) {
      workbenchCleanupInvoked = true;
      try {
        options.onWorkbenchCleanup?.(reason);
      } catch (error) {
        veloomLogger.error("renderer-crash", "独立工作台窗口清理回调执行失败", {
          windowId: workbenchWindowId,
          reason,
          error,
        });
      }
    }
  };
  const settlePopupOwnedPrompts = () => {
    const isPopupOwned = (rawSessionId: string): boolean => {
      if (typeof rt.loomCore?.isPopupLoomiSession !== "function") return false;
      const resolvedId = resolvePoolEventSession(rt, rawSessionId);
      return rt.loomCore.isPopupLoomiSession(resolvedId) || rt.loomCore.isPopupLoomiSession(rawSessionId);
    };
    for (const [reqId, pending] of Array.from(rt.pendingPermissions?.entries() ?? [])) {
      if (!isPopupOwned(pending.sessionId)) continue;
      rt.pendingPermissions.delete(reqId);
      pending.resolve(null);
    }
    for (const [reqId, pending] of Array.from(rt.pendingElicitations?.entries() ?? [])) {
      if (!isPopupOwned(pending.sessionId)) continue;
      rt.pendingElicitations.delete(reqId);
      pending.resolve({ action: "cancel" });
    }
  };
  wc.on("will-navigate", (event, targetUrl) => {
    if (isAllowedMainWindowUrl(targetUrl, options.devUrl, allowedEntryFileUrl)) return;
    event.preventDefault();
    appendRuntimeDiagnostic("warn", "security", `[${options.label}] Blocked host navigation to ${targetUrl}`);
    const safeUrl = sanitizeExternalHttpUrl(targetUrl);
    if (safeUrl) {
      void shell.openExternal(safeUrl);
    }
  });

  wc.setWindowOpenHandler(({ url }) => {
    const safeUrl = sanitizeExternalHttpUrl(url);
    if (safeUrl) {
      void shell.openExternal(safeUrl);
    }
    return { action: "deny" };
  });

  wc.on("render-process-gone", (_event, details) => {
    const mainWin = isMainWindow();
    if (mainWin) {
      stopActiveFileWatcher(rt);
      if (rt.isQuitting) {
        rt.terminalManager?.disposeAll();
      } else if (typeof rt.terminalManager?.disposeByOwner === "function") {
        rt.terminalManager.disposeByOwner("main");
      } else {
        rt.terminalManager?.disposeAll?.();
      }
      for (const [reqId, pending] of Array.from(rt.pendingPermissions?.entries() ?? [])) {
        if (rt.loomCore?.isPopupLoomiSession?.(pending.sessionId)) continue;
        rt.pendingPermissions.delete(reqId);
        pending.resolve(null);
      }
      for (const [reqId, pending] of Array.from(rt.pendingElicitations?.entries() ?? [])) {
        if (rt.loomCore?.isPopupLoomiSession?.(pending.sessionId)) continue;
        rt.pendingElicitations.delete(reqId);
        pending.resolve({ action: "cancel" });
      }
      void rt.speechService?.cancelActiveSessions?.("external").catch(() => {});
      rt.browserBridge?.cancelControl?.();
    } else if (isLoomiPopupWindow()) {
      wasLoomiPopup = true;
      rt.loomiPopupRecording = false;
    }
    appendRuntimeDiagnostic(
      "error",
      "renderer-crash",
      `[${options.label}] render-process-gone reason=${details.reason} exitCode=${details.exitCode}`
    );
    const popupWin = !mainWin && (wasLoomiPopup || isLoomiPopupWindow());
    const workbenchWin = !mainWin && !popupWin && workbenchWindowId !== null;
    if (workbenchWin && isDetachedWorkbenchWindowId(workbenchWindowId)) {
      rt.workbenchHub?.cancelDrag?.(workbenchWindowId);
      void rt.speechService?.cancelActiveSessions?.("external").catch(() => {});
      const bridgeState = rt.browserBridge?.getState?.();
      if (bridgeState && bridgeState.phase !== "idle" && bridgeState.sessionId) {
        const rec = rt.workbenchHub?.getState?.(workbenchWindowId);
        if (
          rec &&
          (rec.group.activeSessionId === bridgeState.sessionId ||
            rec.group.originSessionId === bridgeState.sessionId)
        ) {
          rt.browserBridge?.cancelControl?.();
        }
      }
    }
    if (rt.isQuitting || details.reason === "clean-exit" || process.env.VELOOM_SMOKE_TEST === "1") {
      if (popupWin) settlePopupOwnedPrompts();
      if (workbenchWin) {
        runWorkbenchCleanup("render-process-gone");
        if (!win.isDestroyed()) win.destroy();
      }
      return;
    }
    if (!options.allowAutoReload || win.isDestroyed()) {
      if (popupWin) settlePopupOwnedPrompts();
      if (workbenchWin) {
        runWorkbenchCleanup("render-process-gone");
        if (!win.isDestroyed()) win.destroy();
      }
      return;
    }

    const decision = tracker.recordAndCheckAutoReload();
    if (decision.shouldAutoReload) {
      setTimeout(() => {
        if (win.isDestroyed() || rt.isQuitting) return;
        if (options.reloadTarget) options.reloadTarget();
        else win.webContents.reload();
      }, 350);
      return;
    }

    if (!mainWin) {
      if (popupWin) settlePopupOwnedPrompts();
      if (workbenchWin) {
        runWorkbenchCleanup("render-process-gone");
        if (!win.isDestroyed()) win.destroy();
        return;
      }
      if (!win.isDestroyed()) win.hide();
      return;
    }

    void dialog
      .showMessageBox(win, {
        type: "error",
        title: t("rt.dialog.crashRendererTitle"),
        message: t("rt.dialog.crashRendererMsg"),
        detail: t("rt.dialog.crashRendererDetail", { reason: details.reason, code: details.exitCode }),
        buttons: [t("rt.dialog.crashReload"), t("rt.dialog.crashQuit")],
        defaultId: 0,
        cancelId: 1,
      })
      .then(({ response }) => {
        if (response === 0 && !win.isDestroyed()) {
          if (options.reloadTarget) options.reloadTarget();
          else win.webContents.reload();
        } else {
          app.quit();
        }
      })
      .catch(() => {});
  });

  let unresponsiveTimer: ReturnType<typeof setTimeout> | null = null;
  const clearUnresponsiveTimer = () => {
    if (unresponsiveTimer) {
      clearTimeout(unresponsiveTimer);
      unresponsiveTimer = null;
    }
  };
  win.on("unresponsive", () => {
    appendRuntimeDiagnostic("warn", "renderer-hang", `[${options.label}] Window became unresponsive`);
    if (rt.isQuitting || process.env.VELOOM_SMOKE_TEST === "1" || unresponsiveTimer) return;
    unresponsiveTimer = setTimeout(() => {
      unresponsiveTimer = null;
      if (win.isDestroyed() || rt.isQuitting) return;
      void dialog
        .showMessageBox(win, {
          type: "warning",
          title: t("rt.dialog.crashRendererTitle"),
          message: t("rt.dialog.crashRendererMsg"),
          buttons: [t("rt.dialog.crashContinue"), t("rt.dialog.crashReload")],
          defaultId: 0,
          cancelId: 0,
        })
        .then(({ response }) => {
          if (response === 1 && !win.isDestroyed()) {
            if (options.reloadTarget) options.reloadTarget();
            else win.webContents.reload();
          }
        })
        .catch(() => {});
    }, 15_000);
    unresponsiveTimer.unref?.();
  });

  win.on("responsive", () => {
    clearUnresponsiveTimer();
    appendRuntimeDiagnostic("info", "renderer-hang", `[${options.label}] Window recovered responsiveness`);
  });

  win.on("closed", () => {
    clearUnresponsiveTimer();
    if (wasLoomiPopup || isLoomiPopupWindow()) {
      rt.loomiPopupRecording = false;
      settlePopupOwnedPrompts();
    } else if (!isMainWindow() && workbenchWindowId !== null) {
      runWorkbenchCleanup("closed");
    }
  });

  let didFailRetry = false;
  wc.on("did-fail-load", (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3) return;
    appendRuntimeDiagnostic(
      "error",
      "renderer-load",
      `[${options.label}] did-fail-load (${errorCode}) ${errorDescription} url=${validatedURL}`
    );
    if (rt.isQuitting || process.env.VELOOM_SMOKE_TEST === "1" || win.isDestroyed()) return;
    if (!didFailRetry) {
      didFailRetry = true;
      setTimeout(() => {
        if (win.isDestroyed() || rt.isQuitting) return;
        if (options.reloadTarget) options.reloadTarget();
        else win.webContents.reload();
      }, 600).unref?.();
      return;
    }
    const safeDesc = String(errorDescription || `Error ${errorCode}`)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
    const fallbackHtml = `<!doctype html><meta charset="utf-8"><title>Veloom</title><body style="font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;background:#151517;color:#eee"><div style="text-align:center;max-width:420px;padding:24px"><h2 style="margin:0 0 8px">Veloom failed to load</h2><p style="opacity:.75;font-size:13px">${safeDesc} (${errorCode})</p></div></body>`;
    void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(fallbackHtml)}`).catch(() => {});
  });
}
