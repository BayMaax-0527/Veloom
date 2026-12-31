/**
 * Lightweight renderer pub/sub bus for `workbench_focus` events emitted by `veloom_open_workbench_view`
 * and Office draft banner "View Diff" actions.
 */

export interface WorkbenchFocusRequest {
  projectRoot: string;
  view: "file" | "changes_drafts" | "changes_git";
  path?: string;
  relativePath?: string;
  draftId?: string;
  anchor?: string;
  seq: number;
}

type Listener = (req: WorkbenchFocusRequest) => void;

const listeners = new Set<Listener>();
let nextSeq = 1;
let pendingFocus: WorkbenchFocusRequest | null = null;

export function publishWorkbenchFocus(input: Omit<WorkbenchFocusRequest, "seq">): WorkbenchFocusRequest {
  const req: WorkbenchFocusRequest = { ...input, seq: nextSeq++ };
  pendingFocus = req;
  for (const fn of listeners) {
    try {
      fn(req);
    } catch {
      // keep remaining subscribers healthy
    }
  }
  return req;
}

export function peekPendingWorkbenchFocus(): WorkbenchFocusRequest | null {
  return pendingFocus;
}

export function consumePendingWorkbenchFocus(): WorkbenchFocusRequest | null {
  const cur = pendingFocus;
  pendingFocus = null;
  return cur;
}

export function clearWorkbenchFocusState(): void {
  pendingFocus = null;
}

export function subscribeWorkbenchFocus(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
