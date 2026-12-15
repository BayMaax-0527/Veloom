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
  appWrittenTimers?: Map<string, ReturnType<typeof setTimeout>>;
}

const CASE_INSENSITIVE_FS = process.platform === "darwin" || process.platform === "win32";

function normalizeWatcherPath(filePath: string): string {
  return resolve(filePath).normalize("NFC");
}

function findMatchingKey<T>(map: Map<string, T>, normalizedPath: string): string | undefined {
  if (map.has(normalizedPath)) return normalizedPath;
  if (!CASE_INSENSITIVE_FS) return undefined;
  const lower = normalizedPath.toLowerCase();
  for (const key of map.keys()) {
    if (key.toLowerCase() === lower) return key;
  }
  return undefined;
}

function ensureWatcherMap(host: FileWatcherHost): Map<string, PooledFileWatcher> {
  if (!host.fileWatchers) {
    host.fileWatchers = new Map();
  }
  return host.fileWatchers;
}

function ensureAppWrittenTimers(host: FileWatcherHost): Map<string, ReturnType<typeof setTimeout>> {
  if (!host.appWrittenTimers) {
    host.appWrittenTimers = new Map();
  }
  return host.appWrittenTimers;
}

export function emitFileChangedDebounced(
  host: FileWatcherHost,
  filePath: string,
  emit: (event: StreamEvent) => void
): void {
  const normalized = normalizeWatcherPath(filePath);
  const watchers = ensureWatcherMap(host);
  const existingKey = findMatchingKey(watchers, normalized);
  const active = existingKey ? watchers.get(existingKey) : undefined;
  if (active) {
    if (active.timer) clearTimeout(active.timer);
    active.timer = setTimeout(() => {
      active.timer = null;
      emit({ type: "file_changed", filePath: active.filePath });
    }, 240);
    active.timer.unref?.();
    return;
  }
  const timers = ensureAppWrittenTimers(host);
  const timerKey = findMatchingKey(timers, normalized) ?? normalized;
  const prevTimer = timers.get(timerKey);
  if (prevTimer) clearTimeout(prevTimer);
  const timer = setTimeout(() => {
    timers.delete(timerKey);
    emit({ type: "file_changed", filePath: normalized });
  }, 240);
  timer.unref?.();
  timers.set(timerKey, timer);
}

function closeSinglePooledWatcher(host: FileWatcherHost, key: string): void {
  const watchers = ensureWatcherMap(host);
  const entry = watchers.get(key);
  if (!entry) return;
  if (entry.timer) clearTimeout(entry.timer);
  try {
    entry.watcher.close();
  } catch {
    // ignore watcher close error
  }
  watchers.delete(key);
  host.activeFileWatcher = watchers.values().next().value ?? null;
}

export function unwatchPooledProjectFile(host: FileWatcherHost, safeFile?: string | null): void {
  if (!safeFile) {
    stopAllPooledFileWatchers(host);
    return;
  }
  const normalized = normalizeWatcherPath(safeFile);
  const watchers = ensureWatcherMap(host);
  const key = findMatchingKey(watchers, normalized);
  if (!key) return;
  const entry = watchers.get(key);
  if (!entry) return;
  entry.refCount -= 1;
  if (entry.refCount <= 0) {
    closeSinglePooledWatcher(host, key);
  }
}

export function stopAllPooledFileWatchers(host: FileWatcherHost): void {
  const watchers = ensureWatcherMap(host);
  for (const key of [...watchers.keys()]) {
    closeSinglePooledWatcher(host, key);
  }
  const timers = host.appWrittenTimers;
  if (timers) {
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
  }
  host.activeFileWatcher = null;
}

export function watchPooledProjectFile(
  host: FileWatcherHost,
  safeFile: string,
  onDetectedChange: (normalizedPath: string) => void
): void {
  const normalized = normalizeWatcherPath(safeFile);
  const watchers = ensureWatcherMap(host);
  const existingKey = findMatchingKey(watchers, normalized);
  const existing = existingKey ? watchers.get(existingKey) : undefined;
  if (existing) {
    existing.refCount += 1;
    host.activeFileWatcher = existing;
    return;
  }
  const dir = dirname(normalized);
  const targetName = basename(normalized).normalize("NFC");
  const targetNameComparable = CASE_INSENSITIVE_FS ? targetName.toLowerCase() : targetName;
  try {
    const watcher = fsWatch(dir, (_eventType, filename) => {
      if (!watchers.has(normalized)) return;
      if (filename) {
        const seen = filename.toString().normalize("NFC");
        const comparable = CASE_INSENSITIVE_FS ? seen.toLowerCase() : seen;
        if (comparable !== targetNameComparable) return;
      }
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
