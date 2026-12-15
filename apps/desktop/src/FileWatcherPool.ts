import { watch as fsWatch, type FSWatcher } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import type { StreamEvent } from "../../../packages/shared/src/Types.js";

export interface PooledFileWatcher {
  watcher: FSWatcher;
  filePath: string;
  refCount: number;
  timer: ReturnType<typeof setTimeout> | null;
}

export interface FileWatcherHost {
  activeFileWatcher: PooledFileWatcher | null;
  fileWatchers?: Map<string, PooledFileWatcher>;
}

const appWrittenTimers = new Map<string, ReturnType<typeof setTimeout>>();

function ensureWatcherMap(host: FileWatcherHost): Map<string, PooledFileWatcher> {
  if (!host.fileWatchers) {
    host.fileWatchers = new Map();
  }
  return host.fileWatchers;
}

export function emitFileChangedDebounced(
  host: FileWatcherHost,
  filePath: string,
  emit: (event: StreamEvent) => void
): void {
  const normalized = resolve(filePath);
  const watchers = ensureWatcherMap(host);
  const active = watchers.get(normalized);
  if (active) {
    if (active.timer) clearTimeout(active.timer);
    active.timer = setTimeout(() => {
      active.timer = null;
      emit({ type: "file_changed", filePath: active.filePath });
    }, 240);
    active.timer.unref?.();
    return;
  }
  const prevTimer = appWrittenTimers.get(normalized);
  if (prevTimer) clearTimeout(prevTimer);
  const timer = setTimeout(() => {
    appWrittenTimers.delete(normalized);
    emit({ type: "file_changed", filePath: normalized });
  }, 240);
  timer.unref?.();
  appWrittenTimers.set(normalized, timer);
}

function closeSinglePooledWatcher(host: FileWatcherHost, normalized: string): void {
  const watchers = ensureWatcherMap(host);
  const entry = watchers.get(normalized);
  if (!entry) return;
  if (entry.timer) clearTimeout(entry.timer);
  try {
    entry.watcher.close();
  } catch {
    // ignore watcher close error
  }
  watchers.delete(normalized);
  host.activeFileWatcher = watchers.values().next().value ?? null;
}

export function unwatchPooledProjectFile(host: FileWatcherHost, safeFile?: string | null): void {
  if (!safeFile) {
    stopAllPooledFileWatchers(host);
    return;
  }
  const normalized = resolve(safeFile);
  const watchers = ensureWatcherMap(host);
  const entry = watchers.get(normalized);
  if (!entry) return;
  entry.refCount -= 1;
  if (entry.refCount <= 0) {
    closeSinglePooledWatcher(host, normalized);
  }
}

export function stopAllPooledFileWatchers(host: FileWatcherHost): void {
  const watchers = ensureWatcherMap(host);
  for (const key of [...watchers.keys()]) {
    closeSinglePooledWatcher(host, key);
  }
  host.activeFileWatcher = null;
}

export function watchPooledProjectFile(
  host: FileWatcherHost,
  safeFile: string,
  onDetectedChange: (normalizedPath: string) => void
): void {
  const normalized = resolve(safeFile);
  const watchers = ensureWatcherMap(host);
  const existing = watchers.get(normalized);
  if (existing) {
    existing.refCount += 1;
    host.activeFileWatcher = existing;
    return;
  }
  const dir = dirname(normalized);
  const targetNameNfc = basename(normalized).normalize("NFC");
  try {
    const watcher = fsWatch(dir, (_eventType, filename) => {
      if (!watchers.has(normalized)) return;
      if (filename && filename.toString().normalize("NFC") !== targetNameNfc) return;
      onDetectedChange(normalized);
    });
    watcher.on("error", () => {
      closeSinglePooledWatcher(host, normalized);
    });
    const entry: PooledFileWatcher = { watcher, filePath: normalized, refCount: 1, timer: null };
    watchers.set(normalized, entry);
    host.activeFileWatcher = entry;
  } catch {
    // ignore fsWatch unsupported path
  }
}
