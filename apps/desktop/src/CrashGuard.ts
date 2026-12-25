import { join } from "node:path";
import { pathToFileURL } from "node:url";
import * as electron from "electron";
import { app, dialog, shell, type BrowserWindow } from "electron";
import { t } from "@veloom/shared/I18nRuntime.js";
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
import { stopActiveFileWatcher } from "./MainRuntimeWorkspace.js";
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
    appendRuntimeDiagnostic("error", "uncaughtException", summary);
    veloomLogger.error("process", "未捕获的主进程异常", { origin, error });

    if (isBenignTransientError(error) || rt.isQuitting) {
      return;
    }

    if (process.env.VELOOM_SMOKE_TEST === "1") {
      app.exit(1);
      return;
    }

    const now = Date.now();
    if (
      now - lastUncaughtDialogAt > 60_000 &&
      app.isReady?.() &&
      rt.mainWindow &&
      !rt.mainWindow.isDestroyed()
    ) {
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
            app.relaunch();
            app.quit();
          }
        })
        .catch(() => {});
    }
  });
}

export interface WindowResilienceOptions {
  label: string;
  devUrl?: string | null;
  allowAutoReload?: boolean;
  reloadTarget?: () => void;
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
      rt.terminalManager?.disposeAll();
    } else if (isLoomiPopupWindow()) {
      rt.loomiPopupRecording = false;
    }
    appendRuntimeDiagnostic(
      "error",
      "renderer-crash",
      `[${options.label}] render-process-gone reason=${details.reason} exitCode=${details.exitCode}`
    );
    if (rt.isQuitting || details.reason === "clean-exit" || process.env.VELOOM_SMOKE_TEST === "1") {
      return;
    }
    if (!options.allowAutoReload || win.isDestroyed()) return;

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
          rt.isQuitting = true;
          app.quit();
        }
      })
      .catch(() => {});
  });

  win.on("unresponsive", () => {
    appendRuntimeDiagnostic("warn", "renderer-hang", `[${options.label}] Window became unresponsive`);
  });

  win.on("responsive", () => {
    appendRuntimeDiagnostic("info", "renderer-hang", `[${options.label}] Window recovered responsiveness`);
  });

  wc.on("did-fail-load", (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3) return;
    appendRuntimeDiagnostic(
      "error",
      "renderer-load",
      `[${options.label}] did-fail-load (${errorCode}) ${errorDescription} url=${validatedURL}`
    );
  });
}
