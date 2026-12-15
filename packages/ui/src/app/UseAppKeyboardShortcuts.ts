import { tryGetVeloomClient } from "../services/VeloomClient.js";
import { useEffect } from "react";
import type { ProjectRecord } from "../../../shared/src/Types.js";
import type { AppNavTab } from "./AppTypes.js";

const NAV_TABS: AppNavTab[] = ["chat", "todo", "space", "loom", "schedules", "plugins"];

/** Desktop keyboard shortcuts suite (Cmd/Ctrl + N, 1-6, \, Shift+F, Shift+L). */
export function useAppKeyboardShortcuts(opts: {
  navTab: AppNavTab;
  activeProject: ProjectRecord | null;
  activeProjectId: string | null;
  setNavTab: (tab: AppNavTab) => Promise<boolean> | void;
  setShowRightPane: React.Dispatch<React.SetStateAction<boolean>>;
  handleNewSession: () => Promise<void> | void;
  openPaletteWith: (opts?: { mode?: "all" | "content"; query?: string }) => void;
}) {
  const {
    navTab,
    activeProject,
    activeProjectId,
    setNavTab,
    setShowRightPane,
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
      } else if (e.shiftKey && !e.altKey && key === "f") {
        e.preventDefault();
        openPaletteWith({ mode: activeProject ? "content" : "all" });
      } else if (e.shiftKey && !e.altKey && key === "l") {
        e.preventDefault();
        void tryGetVeloomClient()?.quickInbox?.openWindow(activeProjectId);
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
    activeProjectId,
    setNavTab,
    setShowRightPane,
    handleNewSession,
    openPaletteWith,
  ]);
}
