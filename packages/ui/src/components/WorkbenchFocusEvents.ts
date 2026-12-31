/**
 * Lightweight renderer pub/sub bus for `workbench_focus` events emitted by `veloom_open_workbench_view`.
 * Mirrors the minimal footprint of `DocumentCompareEvents.ts` so `RightWorkbenchPane.tsx` stays lean.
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

export function publishWorkbenchFocus(input: Omit<WorkbenchFocusRequest, "seq">): WorkbenchFocusRequest {
  const req: WorkbenchFocusRequest = { ...input, seq: nextSeq++ };
  for (const fn of listeners) {
    try {
      fn(req);
    } catch {
      // keep remaining subscribers healthy
    }
  }
  return req;
}

export function subscribeWorkbenchFocus(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
