import React from "react";
import { createRoot } from "react-dom/client";
import "./styles/Theme.css";
import "./styles/LoomV2.css";
import { App } from "./App.js";
import { QuickCaptureFloatingApp } from "./components/QuickCaptureFloatingApp.js";

const isQuickCaptureWindow = window.location.hash === "#quick-capture";
if (isQuickCaptureWindow) {
  document.documentElement.classList.add("vl-float-root");
  document.body.classList.add("vl-float-root");
}

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <React.StrictMode>
      {isQuickCaptureWindow ? <QuickCaptureFloatingApp /> : <App />}
    </React.StrictMode>
  );
}
