/**
 * Lightweight renderer-local pub/sub bus for `file_changed` push events so
 * simultaneous multi-file updates in the same React 18 batch frame are never
 * lost behind a single `{ filePath, seq }` React state slot.
 */

type FileChangeListener = (filePath: string) => void;

const listeners = new Set<FileChangeListener>();

export function publishFileChanged(filePath: string): void {
  if (!filePath) return;
  for (const listener of listeners) {
    listener(filePath);
  }
}

export function subscribeFileChanged(listener: FileChangeListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
