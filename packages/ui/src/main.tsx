import React from "react";
import { createRoot } from "react-dom/client";
import "./styles/theme.css";
import "./styles/loom-v2.css";
import { App } from "./App.js";

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>
  );
}
