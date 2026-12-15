import React from "react";
import { createRoot } from "react-dom/client";
import "./styles/Theme.css";
import { App } from "./App.js";
import { ErrorBoundary } from "./components/ErrorBoundary.js";
import { GlobalCapsuleGlide } from "./components/GlobalCapsuleGlide.js";
import { GlobalOpticalTooltip } from "./components/GlobalOpticalTooltip.js";
import { QuickCaptureFloatingApp } from "./components/QuickCaptureFloatingApp.js";
import { VeloomClientProvider } from "./services/VeloomClient.js";

const isQuickCaptureWindow = window.location.hash === "#quick-capture";
if (isQuickCaptureWindow) {
  document.documentElement.classList.add("vl-float-root");
  document.body.classList.add("vl-float-root");
}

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

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <React.StrictMode>
      <VeloomClientProvider>
        <ErrorBoundary
          variant="page"
          title={isQuickCaptureWindow ? "随手记浮窗遇到异常" : "Veloom 主界面遇到异常"}
        >
          {isQuickCaptureWindow ? <QuickCaptureFloatingApp /> : <App />}
          <GlobalCapsuleGlide />
          <GlobalOpticalTooltip />
        </ErrorBoundary>
      </VeloomClientProvider>
    </React.StrictMode>
  );
}
