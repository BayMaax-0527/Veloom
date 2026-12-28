import { useEffect, useRef } from "react";
import type { ProjectRecord } from "../../../shared/src/Types.js";
import type { AppNavTab } from "./AppTypes.js";

const NAV_TABS: AppNavTab[] = ["chat", "loom", "space", "schedules", "plugins"];

/** Desktop keyboard shortcuts suite (Cmd/Ctrl + N, 1-5, \, Shift+F). */
export function useAppKeyboardShortcuts(opts: {
  navTab: AppNavTab;
  activeProject: ProjectRecord | null;
  activeProjectId: string | null;
  activeSessionId?: string | null;
  setNavTab: (tab: AppNavTab) => Promise<boolean> | void;
  setShowRightPane: React.Dispatch<React.SetStateAction<boolean>>;
  onToggleLoomiRightPane?: () => void;
  onOpenSidechat?: () => Promise<unknown> | void;
  handleNewSession: () => Promise<void> | void;
  openPaletteWith: (opts?: { mode?: "all" | "content"; query?: string }) => void;
}) {
  const optsRef = useRef(opts);
  optsRef.current = opts;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.defaultPrevented) return;
      const targetEl = e.target instanceof HTMLElement ? e.target : null;
      if (targetEl?.closest(".xterm")) return;
      if (
        document.querySelector(
          '[aria-modal="true"], [role="alertdialog"], [role="dialog"][data-state="open"], .cmdk-backdrop, .cmd-palette-backdrop'
        )
      )
        return;
      const {
        navTab,
        activeProject,
        activeSessionId,
        setNavTab,
        setShowRightPane,
        onToggleLoomiRightPane,
        onOpenSidechat,
        handleNewSession,
        openPaletteWith,
      } = optsRef.current;
      const key = e.key.toLowerCase();
      if (e.altKey && !e.shiftKey && (e.code === "KeyS" || key === "s" || key === "ß")) {
        if (navTab === "chat" && activeSessionId && onOpenSidechat) {
          e.preventDefault();
          void onOpenSidechat();
        }
      } else if (!e.shiftKey && !e.altKey && key === "n") {
        e.preventDefault();
        void handleNewSession();
      } else if (!e.shiftKey && !e.altKey && key === "\\") {
        e.preventDefault();
        if (navTab === "chat") setShowRightPane((v) => !v);
        else if ((navTab === "loom" || navTab === "todo") && onToggleLoomiRightPane) {
          onToggleLoomiRightPane();
        }
      } else if (e.shiftKey && !e.altKey && key === "f") {
        e.preventDefault();
        openPaletteWith({ mode: activeProject ? "content" : "all" });
      } else if (!e.shiftKey && !e.altKey && key >= "1" && key <= "5") {
        const target = NAV_TABS[Number(key) - 1];
        if (target) {
          e.preventDefault();
          void setNavTab(target);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
}
