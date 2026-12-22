import React from "react";
import { createRoot } from "react-dom/client";
import "./styles/Theme.css";
import { LoomiDialog } from "./components/LoomiDialog.js";
import { App } from "./App.js";
import { useT } from "./app/UseLocale.js";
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

const popup = window.location.hash === "#loomi";
if (popup) document.documentElement.dataset.loomiPopup = "true";

function RootEntry() {
  const { t } = useT();
  return (
    <ErrorBoundary variant="page" title={popup ? t("ah.main.loomiDialogError") : t("ah.main.appError")}>
      {popup ? <LoomiDialog /> : <App />}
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
