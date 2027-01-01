import { isPathEqualOrWithinRoot, sameWorkspacePath } from "@veloom/shared/WorkspacePath.js";
import type React from "react";
import { useCallback, useEffect } from "react";
import { useProjectPathChange } from "../app/ProjectPathChanges.js";
import { clearEditorDraft, migrateEditorDraft } from "./EditorDrafts.js";
import { renamePreviewTabsForPathChange, resolveTabsAfterFileDeleted } from "./RightWorkbenchTabActions.js";
import { filterTabsForSession, type RightTabItem } from "./RightWorkbenchTypes.js";
import { subscribeProjectFileDeleted } from "./SpaceViewHelpers.js";

/**
 * Coordinates project path renames/moves and deletions across RightWorkbenchPane
 * tabs, editor recovery drafts, and per-session remembered active tab IDs.
 */
export function useRightWorkbenchPathEvents(params: {
  projectRoot: string | null;
  tabsRef: React.MutableRefObject<RightTabItem[]>;
  activeTabIdRef: React.MutableRefObject<string>;
  activeSessionIdRef: React.MutableRefObject<string | null | undefined>;
  activeTabBySessionRef: React.MutableRefObject<Map<string, string>>;
  setTabs: React.Dispatch<React.SetStateAction<RightTabItem[]>>;
  setActiveTabId: React.Dispatch<React.SetStateAction<string>>;
}) {
  const {
    projectRoot,
    tabsRef,
    activeTabIdRef,
    activeSessionIdRef,
    activeTabBySessionRef,
    setTabs,
    setActiveTabId,
  } = params;

  const handleFileRenamed = useCallback(
    (oldPath: string, newPath: string, isDirectory: boolean) => {
      if (!projectRoot) return;
      const change = { root: projectRoot, from: oldPath, to: newPath, directory: isDirectory };
      const outcome = renamePreviewTabsForPathChange(
        tabsRef.current,
        activeTabIdRef.current,
        projectRoot,
        change
      );
      if (!outcome.changed) return;
      for (const m of outcome.draftMigrations) {
        migrateEditorDraft(m.oldPath, m.newPath, "md");
        migrateEditorDraft(m.oldPath, m.newPath, "map");
      }
      for (const p of outcome.draftClears) {
        clearEditorDraft(p, "md");
        clearEditorDraft(p, "map");
      }
      for (const { oldId, newId } of outcome.renamedTabIds) {
        for (const [sid, remembered] of activeTabBySessionRef.current) {
          if (remembered === oldId) activeTabBySessionRef.current.set(sid, newId);
        }
      }
      const nextActiveId = outcome.nextActiveId;
      const applyRename = (prev: RightTabItem[]) =>
        renamePreviewTabsForPathChange(prev, activeTabIdRef.current, projectRoot, change).nextTabs;
      setTabs((prev) => applyRename(prev));
      if (nextActiveId) setActiveTabId(nextActiveId);
    },
    [projectRoot, tabsRef, activeTabIdRef, activeTabBySessionRef, setTabs, setActiveTabId]
  );

  const handleFileDeleted = useCallback(
    (targetPath: string, isDirectory: boolean) => {
      const currentSessionId = activeSessionIdRef.current;
      const prevActiveId = activeTabIdRef.current;
      const outcome = resolveTabsAfterFileDeleted(
        tabsRef.current,
        prevActiveId,
        currentSessionId,
        targetPath,
        isDirectory
      );
      if (!outcome.changed) return;
      tabsRef.current = outcome.nextTabs;
      activeTabIdRef.current = outcome.nextActiveId;
      for (const deletedPath of outcome.deletedPaths) {
        clearEditorDraft(deletedPath, "md");
        clearEditorDraft(deletedPath, "map");
      }
      const matchesDeleted = (t: RightTabItem) => {
        if (t.kind !== "preview") return false;
        return isDirectory
          ? isPathEqualOrWithinRoot(t.entry.path, targetPath)
          : sameWorkspacePath(t.entry.path, targetPath);
      };
      setTabs((prev) => {
        const filtered = prev.filter((t) => !matchesDeleted(t));
        if (outcome.createdGuide && filterTabsForSession(filtered, currentSessionId).length === 0) {
          return [...filtered, outcome.createdGuide];
        }
        return filtered;
      });
      if (outcome.nextActiveId !== prevActiveId) {
        setActiveTabId(outcome.nextActiveId);
      }
    },
    [tabsRef, activeTabIdRef, activeSessionIdRef, setTabs, setActiveTabId]
  );

  useProjectPathChange(({ root, from, to, directory }) => {
    if (sameWorkspacePath(root, projectRoot)) handleFileRenamed(from, to, directory);
  });

  useEffect(() => {
    if (!projectRoot) return;
    return subscribeProjectFileDeleted((detail) => {
      if (sameWorkspacePath(detail.root, projectRoot)) handleFileDeleted(detail.path, detail.directory);
    });
  }, [projectRoot, handleFileDeleted]);

  return { handleFileRenamed, handleFileDeleted };
}
