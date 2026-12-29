import {
  type DetachedWorkbenchWindowId,
  isDetachedWorkbenchWindowId,
} from "@veloom/shared/WorkbenchWindowTypes.js";
import React from "react";
import { createRoot } from "react-dom/client";
import "./styles/Theme.css";
import { LoomiDialog } from "./components/LoomiDialog.js";
import { App } from "./App.js";
import { useT } from "./app/UseLocale.js";
import { DetachedWorkbenchWindow } from "./components/DetachedWorkbenchWindow.js";
import { ErrorBoundary } from "./components/ErrorBoundary.js";
import { GlobalCapsuleGlide } from "./components/GlobalCapsuleGlide.js";
import { GlobalOpticalTooltip } from "./components/GlobalOpticalTooltip.js";
import { VeloomClientProvider } from "./services/VeloomClient.js";

window.addEventListener("error", (event) => {
  const err = event.error instanceof Error ? event.error : null;
  const message = err?.message || event.message || "Uncaught renderer error";
  void window.veloom?.diagnostics
    ?.reportRendererError?.({
      source: "window-error",
      message: message.slice(0, 1800),
      stack: err?.stack?.slice(0, 3800),
    })
    .catch(() => {});
});

window.addEventListener("unhandledrejection", (event) => {
  const reason = event.reason;
  const message = reason instanceof Error ? reason.message : String(reason ?? "Unhandled rejection");
  void window.veloom?.diagnostics
    ?.reportRendererError?.({
      source: "unhandled-rejection",
      message: message.slice(0, 1800),
      stack: reason instanceof Error ? reason.stack?.slice(0, 3800) : undefined,
    })
    .catch(() => {});
});

function parseDetachedWorkbenchWindowId(hash: string): DetachedWorkbenchWindowId | null {
  if (!hash.startsWith("#workbench")) return null;
  const queryIdx = hash.indexOf("?");
  if (queryIdx < 0) return null;
  const params = new URLSearchParams(hash.slice(queryIdx + 1));
  const raw = params.get("windowId")?.trim() ?? "";
  return isDetachedWorkbenchWindowId(raw) ? raw : null;
}

const popup = window.location.hash === "#loomi";
const workbenchWindowId = popup ? null : parseDetachedWorkbenchWindowId(window.location.hash);
if (popup) document.documentElement.dataset.loomiPopup = "true";
if (workbenchWindowId) document.documentElement.dataset.workbenchWindow = "true";

function RootEntry() {
  const { t } = useT();
  const boundaryTitle = popup
    ? t("ah.main.loomiDialogError")
    : workbenchWindowId
      ? t("dr.wb.windowTitle")
      : t("ah.main.appError");
  return (
    <ErrorBoundary variant="page" title={boundaryTitle}>
      {popup ? (
        <LoomiDialog />
      ) : workbenchWindowId ? (
        <DetachedWorkbenchWindow windowId={workbenchWindowId} />
      ) : (
        <App />
      )}
      <GlobalCapsuleGlide />
      <GlobalOpticalTooltip />
    </ErrorBoundary>
  );
}

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <React.StrictMode>
      <VeloomClientProvider>
        <RootEntry />
      </VeloomClientProvider>
    </React.StrictMode>
  );
}
