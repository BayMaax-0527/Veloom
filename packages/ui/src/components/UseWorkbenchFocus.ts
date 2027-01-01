import type { FileEntry, SearchLocation } from "@veloom/shared";
import { resolveCitationLocation } from "@veloom/shared/CitationAnchor.js";
import { isPathWithinRoot, sameWorkspacePath } from "@veloom/shared/WorkspacePath.js";
import { useEffect, useRef } from "react";
import type { MarkdownEditorMode } from "./MarkdownEditor.js";
import { buildFileEntryFromPath } from "./RightWorkbenchTypes.js";
import {
  clearWorkbenchFocusState,
  consumePendingWorkbenchFocus,
  peekPendingWorkbenchFocus,
  subscribeWorkbenchFocus,
  type WorkbenchFocusRequest,
} from "./WorkbenchFocusEvents.js";

/**
 * Keeps RightWorkbenchPane synchronized with `workbench_focus` events from `veloom_open_workbench_view`
 * and Office draft banners (switches to Changes->Drafts/Git or opens a project file tab).
 */
export function useWorkbenchFocusBridge(params: {
  projectRoot: string | null;
  openOrFocusChanges: (subTab?: "git" | "drafts", replaceGuideId?: string) => void;
  openFileInTab: (
    entry: FileEntry,
    mode?: MarkdownEditorMode,
    replaceActiveGuide?: boolean,
    targetLine?: number,
    location?: SearchLocation
  ) => void;
  /** Optional gate so detached windows only claim `view: "file"` focus for files they host. */
  shouldHandleFile?: (filePath: string) => boolean;
}): void {
  const { projectRoot, openOrFocusChanges, openFileInTab, shouldHandleFile } = params;
  const prevRootRef = useRef(projectRoot);
  useEffect(() => {
    if (prevRootRef.current && prevRootRef.current !== projectRoot) clearWorkbenchFocusState();
    prevRootRef.current = projectRoot;
  }, [projectRoot]);

  const applyRef = useRef<(req: WorkbenchFocusRequest) => void>(() => {});
  applyRef.current = (req) => {
    if (projectRoot && !sameWorkspacePath(req.projectRoot, projectRoot)) return;
    // The changes tab reads its own focus request when it mounts.
    if (req.view === "changes_drafts") {
      openOrFocusChanges("drafts");
    } else if (req.view === "changes_git") {
      openOrFocusChanges("git");
    } else if (req.view === "file" && req.path && projectRoot && isPathWithinRoot(req.path, projectRoot)) {
      if (shouldHandleFile && !shouldHandleFile(req.path)) return;
      consumePendingWorkbenchFocus();
      const target = req.anchor ? resolveCitationLocation(req.path, req.anchor.trim()) : undefined;
      openFileInTab(
        buildFileEntryFromPath(req.path, projectRoot),
        "preview",
        false,
        target?.line,
        target?.location
      );
    }
  };

  useEffect(() => {
    const pending = peekPendingWorkbenchFocus();
    if (pending) applyRef.current(pending);
    return subscribeWorkbenchFocus((req) => applyRef.current(req));
  }, []);
}
