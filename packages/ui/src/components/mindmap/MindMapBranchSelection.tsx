import { useLayoutEffect, useSyncExternalStore } from "react";
import {
  MIND_MAP_BRANCH_ERROR,
  validMindMapBranch,
  type MindMapDocument,
} from "../../../../shared/src/Mindmap.js";
import type { PromptAttachment } from "../../../../shared/src/Types.js";

// A branch may disappear in an open editor before its autosave reaches the desktop.
const editors = new Set<{ path: string; doc: MindMapDocument | null }>();
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useLiveMindMap(path: string, doc: MindMapDocument | null) {
  useLayoutEffect(() => {
    const editor = { path, doc };
    editors.add(editor);
    for (const listener of listeners) listener();
    return () => {
      editors.delete(editor);
      for (const listener of listeners) listener();
    };
  }, [path, doc]);
}

export function invalidMindMapBranch(reference: PromptAttachment) {
  if (reference.nodeIds === undefined) return false;
  for (const editor of editors) {
    if (editor.path === reference.path && (!editor.doc || !validMindMapBranch(editor.doc, reference.nodeIds)))
      return true;
  }
  return false;
}

export function MindMapBranchLabel({ reference, label }: { reference: PromptAttachment; label: string }) {
  const invalid = useSyncExternalStore(
    subscribe,
    () => invalidMindMapBranch(reference),
    () => false
  );
  return invalid ? <span role="alert">{MIND_MAP_BRANCH_ERROR}</span> : <span>{label}</span>;
}
