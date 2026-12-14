import React from "react";
import { createRoot } from "react-dom/client";
import "./styles/Theme.css";
import { App } from "./App.js";
import { ErrorBoundary } from "./components/ErrorBoundary.js";
import { GlobalOpticalTooltip } from "./components/GlobalOpticalTooltip.js";
import { QuickCaptureFloatingApp } from "./components/QuickCaptureFloatingApp.js";
import { VeloomClientProvider } from "./services/VeloomClient.js";

const isQuickCaptureWindow = window.location.hash === "#quick-capture";
if (isQuickCaptureWindow) {
  document.documentElement.classList.add("vl-float-root");
  document.body.classList.add("vl-float-root");
}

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
          <GlobalOpticalTooltip />
        </ErrorBoundary>
      </VeloomClientProvider>
    </React.StrictMode>
  );
}
