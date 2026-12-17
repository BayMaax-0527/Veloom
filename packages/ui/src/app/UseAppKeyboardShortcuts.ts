import { useEffect } from "react";
import type { ProjectRecord } from "../../../shared/src/Types.js";
import type { AppNavTab } from "./AppTypes.js";

const NAV_TABS: AppNavTab[] = ["chat", "loom", "space", "loom", "schedules", "plugins"];

/** Desktop keyboard shortcuts suite (Cmd/Ctrl + N, 1-6, \, Shift+F). */
export function useAppKeyboardShortcuts(opts: {
  navTab: AppNavTab;
  activeProject: ProjectRecord | null;
  activeProjectId: string | null;
  setNavTab: (tab: AppNavTab) => Promise<boolean> | void;
  setShowRightPane: React.Dispatch<React.SetStateAction<boolean>>;
  onToggleVeloRightPane?: () => void;
  handleNewSession: () => Promise<void> | void;
  openPaletteWith: (opts?: { mode?: "all" | "content"; query?: string }) => void;
}) {
  const {
    navTab,
    activeProject,
    setNavTab,
    setShowRightPane,
    onToggleVeloRightPane,
    handleNewSession,
    openPaletteWith,
  } = opts;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey)) return;
      const key = e.key.toLowerCase();
      if (!e.shiftKey && !e.altKey && key === "n") {
        e.preventDefault();
        void handleNewSession();
      } else if (!e.shiftKey && !e.altKey && key === "\\") {
        e.preventDefault();
        if (navTab === "chat") setShowRightPane((v) => !v);
        else if ((navTab === "loom" || navTab === "todo") && onToggleVeloRightPane) {
          onToggleVeloRightPane();
        }
      } else if (e.shiftKey && !e.altKey && key === "f") {
        e.preventDefault();
        openPaletteWith({ mode: activeProject ? "content" : "all" });
      } else if (!e.shiftKey && !e.altKey && key >= "1" && key <= "6") {
        const target = NAV_TABS[Number(key) - 1];
        if (target) {
          e.preventDefault();
          void setNavTab(target);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    navTab,
    activeProject,
    setNavTab,
    setShowRightPane,
    onToggleVeloRightPane,
    handleNewSession,
    openPaletteWith,
  ]);
}
