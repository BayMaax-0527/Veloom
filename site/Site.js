(() => {
  const STORAGE_KEY = "veloom-site-theme";
  const root = document.documentElement;

  function applyTheme(theme) {
    root.setAttribute("data-theme", theme);
    const btn = document.querySelector("[data-theme-toggle]");
    if (btn) {
      const isDark = theme === "dark";
      btn.setAttribute("aria-pressed", String(isDark));
      const label = isDark
        ? btn.getAttribute("data-label-light") || "Switch to light mode"
        : btn.getAttribute("data-label-dark") || "Switch to dark mode";
      btn.setAttribute("aria-label", label);
      btn.setAttribute("title", label);
    }
  }

  const saved = (() => {
    try {
      return window.localStorage.getItem(STORAGE_KEY);
    } catch {
      return null;
    }
  })();

  const preferredDark =
    window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
  applyTheme(saved === "dark" || saved === "light" ? saved : preferredDark ? "dark" : "light");

  const toggleBtn = document.querySelector("[data-theme-toggle]");
  if (toggleBtn) {
    toggleBtn.addEventListener("click", () => {
      const next = root.getAttribute("data-theme") === "dark" ? "light" : "dark";
      applyTheme(next);
      try {
        window.localStorage.setItem(STORAGE_KEY, next);
      } catch {
        // Ignore storage errors in restricted environments
      }
    });
  }

  const tabs = Array.from(document.querySelectorAll("[data-showcase-tab]"));
  const panels = Array.from(document.querySelectorAll("[data-showcase-panel]"));

  function activateTab(id) {
    for (const tab of tabs) {
      const selected = tab.getAttribute("data-showcase-tab") === id;
      tab.setAttribute("aria-selected", String(selected));
      tab.setAttribute("tabindex", selected ? "0" : "-1");
    }
    for (const panel of panels) {
      const active = panel.getAttribute("data-showcase-panel") === id;
      panel.setAttribute("data-active", String(active));
      panel.hidden = !active;
    }
  }

  for (const tab of tabs) {
    tab.addEventListener("click", () => {
      const id = tab.getAttribute("data-showcase-tab");
      if (id) activateTab(id);
    });
    tab.addEventListener("keydown", (event) => {
      const idx = tabs.indexOf(tab);
      if (idx < 0) return;
      let nextIdx = -1;
      if (event.key === "ArrowRight") nextIdx = (idx + 1) % tabs.length;
      else if (event.key === "ArrowLeft") nextIdx = (idx - 1 + tabs.length) % tabs.length;
      else if (event.key === "Home") nextIdx = 0;
      else if (event.key === "End") nextIdx = tabs.length - 1;
      if (nextIdx >= 0) {
        event.preventDefault();
        const nextTab = tabs[nextIdx];
        const nextId = nextTab.getAttribute("data-showcase-tab");
        if (nextId) {
          activateTab(nextId);
          nextTab.focus();
        }
      }
    });
  }

  for (const copyBtn of document.querySelectorAll("[data-copy-target]")) {
    copyBtn.addEventListener("click", async () => {
      const targetId = copyBtn.getAttribute("data-copy-target");
      const target = targetId ? document.getElementById(targetId) : null;
      if (!target) return;
      const text = target.textContent ? target.textContent.trim() : "";
      if (!text) return;
      try {
        await navigator.clipboard.writeText(text);
        const original = copyBtn.getAttribute("data-copy-label") || copyBtn.textContent || "Copy";
        const copied = copyBtn.getAttribute("data-copied-label") || "Copied";
        copyBtn.textContent = copied;
        window.setTimeout(() => {
          copyBtn.textContent = original;
        }, 1600);
      } catch {
        // Fallback silently if clipboard API is unavailable
      }
    });
  }
})();
