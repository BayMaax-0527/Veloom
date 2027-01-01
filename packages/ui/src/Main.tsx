import {
  type DetachedWorkbenchWindowId,
  isDetachedWorkbenchWindowId,
} from "@veloom/shared/WorkbenchWindowTypes.js";
import React, { lazy, Suspense } from "react";
import { createRoot } from "react-dom/client";
import "./styles/Theme.css";
import { useT } from "./app/UseLocale.js";
import { ErrorBoundary } from "./components/ErrorBoundary.js";
import { GlobalCapsuleGlide } from "./components/GlobalCapsuleGlide.js";
import { GlobalOpticalTooltip } from "./components/GlobalOpticalTooltip.js";
import { tryGetVeloomClient, VeloomClientProvider } from "./services/VeloomClient.js";

const App = lazy(async () => ({
  default: (await import("./App.js")).App,
}));
const LoomiDialog = lazy(async () => ({
  default: (await import("./components/LoomiDialog.js")).LoomiDialog,
}));
const DetachedWorkbenchWindow = lazy(async () => ({
  default: (await import("./components/DetachedWorkbenchWindow.js")).DetachedWorkbenchWindow,
}));

window.addEventListener("error", (event) => {
  const err = event.error instanceof Error ? event.error : null;
  const message = err?.message || event.message || "Uncaught renderer error";
  void tryGetVeloomClient()
    ?.diagnostics?.reportRendererError?.({
      source: "window-error",
      message: message.slice(0, 1800),
      stack: err?.stack?.slice(0, 3800),
    })
    .catch(() => {});
});

window.addEventListener("unhandledrejection", (event) => {
  const reason = event.reason;
  const message = reason instanceof Error ? reason.message : String(reason ?? "Unhandled rejection");
  void tryGetVeloomClient()
    ?.diagnostics?.reportRendererError?.({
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
document.documentElement.dataset.platform = /mac/i.test(navigator.platform || navigator.userAgent)
  ? "darwin"
  : "other";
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
        <Suspense fallback={null}>
          <LoomiDialog />
        </Suspense>
      ) : workbenchWindowId ? (
        <Suspense fallback={null}>
          <DetachedWorkbenchWindow windowId={workbenchWindowId} />
        </Suspense>
      ) : (
        <Suspense fallback={null}>
          <App />
        </Suspense>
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
