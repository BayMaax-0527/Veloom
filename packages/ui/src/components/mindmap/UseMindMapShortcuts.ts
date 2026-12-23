import { useEffect } from "react";
import type { MindMapNode } from "../../../../shared/src/Mindmap.js";
import type { InteractionMode, ModalDialog, RelationSelection } from "./MindMapTypes.js";

export interface UseMindMapShortcutsParams {
  surfaceRef: React.RefObject<HTMLDivElement | null>;
  dialog: ModalDialog;
  editing: boolean;
  relation: RelationSelection | null;
  selected: string[];
  mode: InteractionMode;
  primaryNode: MindMapNode | null;
  onSaveNow: () => void;
  onCloseDialog: () => void;
  onEscapeCanvas: () => void;
  onRemoveActiveRelation: () => void;
  onUndo: () => void;
  onRedo: () => void;
  onAddNode: (asSibling: boolean) => void;
  onStartRename: (nodeId: string) => void;
  onRemoveSelectedNodes: () => void;
}

export function useMindMapShortcuts(params: UseMindMapShortcutsParams): void {
  const {
    surfaceRef,
    dialog,
    editing,
    relation,
    selected,
    mode,
    primaryNode,
    onSaveNow,
    onCloseDialog,
    onEscapeCanvas,
    onRemoveActiveRelation,
    onUndo,
    onRedo,
    onAddNode,
    onStartRename,
    onRemoveSelectedNodes,
  } = params;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        e.isComposing ||
        !surfaceRef.current?.getClientRects().length ||
        !(e.target instanceof globalThis.Node) ||
        !surfaceRef.current?.contains(e.target)
      ) {
        return;
      }
      const targetEl = e.target as HTMLElement | null;
      const inEditable = Boolean(targetEl?.matches("input, textarea, [contenteditable='true']"));

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        if (!dialog) onSaveNow();
        return;
      }
      if (dialog) {
        if (e.key === "Escape") onCloseDialog();
        return;
      }
      if (e.key === "Escape") {
        onEscapeCanvas();
        return;
      }
      if (
        inEditable ||
        !editing ||
        targetEl?.closest(".mm-follow-bar") ||
        targetEl?.closest(".mm-ai-review-panel")
      )
        return;

      if (relation && (e.key === "Delete" || e.key === "Backspace")) {
        e.preventDefault();
        onRemoveActiveRelation();
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z") {
        e.preventDefault();
        if (e.shiftKey) onRedo();
        else onUndo();
        return;
      }
      if (selected.length === 0) return;

      if (e.key === "Tab" && !e.shiftKey) {
        e.preventDefault();
        onAddNode(false);
      } else if (e.key === "Enter" && !mode) {
        e.preventDefault();
        onAddNode(true);
      } else if (e.key === "F2" && primaryNode) {
        e.preventDefault();
        onStartRename(primaryNode.id);
      } else if (e.key === "Backspace" || e.key === "Delete") {
        e.preventDefault();
        onRemoveSelectedNodes();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    surfaceRef,
    dialog,
    editing,
    onSaveNow,
    onCloseDialog,
    onEscapeCanvas,
    relation,
    onRemoveActiveRelation,
    onRedo,
    onUndo,
    selected,
    onAddNode,
    mode,
    primaryNode,
    onStartRename,
    onRemoveSelectedNodes,
  ]);
}
