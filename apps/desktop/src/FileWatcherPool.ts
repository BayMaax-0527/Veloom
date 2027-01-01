import { watch as fsWatch, type FSWatcher } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import type { StreamEvent } from "@veloom/shared/Types.js";
import { canonicalPathsEqualSync, toProjectRelativePosixPath } from "@veloom/shared/WinFsHelpers.js";

export interface PooledFileWatcher {
  watcher: FSWatcher;
  filePath: string;
  refCount: number;
  timer: ReturnType<typeof setTimeout> | null;
}

interface DirWatcherGroup {
  watcher: FSWatcher;
  files: Map<
    string,
    { normalized: string; targetNameComparable: string; onDetectedChange: (p: string) => void }
  >;
}

export interface FileWatcherHost {
  activeFileWatcher: PooledFileWatcher | null;
  fileWatchers?: Map<string, PooledFileWatcher>;
  appWrittenTimers?: Map<string, ReturnType<typeof setTimeout>>;
}

const dirWatchersByHost = new WeakMap<FileWatcherHost, Map<string, DirWatcherGroup>>();

const CASE_INSENSITIVE_FS = process.platform === "darwin" || process.platform === "win32";

function normalizeWatcherPath(filePath: string): string {
  return resolve(filePath).normalize("NFC");
}

function normalizeDirKey(dir: string): string {
  const norm = normalizeWatcherPath(dir);
  return CASE_INSENSITIVE_FS ? norm.toLowerCase() : norm;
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

function ensureDirWatcherMap(host: FileWatcherHost): Map<string, DirWatcherGroup> {
  let map = dirWatchersByHost.get(host);
  if (!map) {
    map = new Map();
    dirWatchersByHost.set(host, map);
  }
  return map;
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
  watchers.delete(key);
  const dirKey = normalizeDirKey(dirname(entry.filePath));
  const dirGroups = dirWatchersByHost.get(host);
  const group = dirGroups?.get(dirKey);
  if (group) {
    group.files.delete(key);
    if (group.files.size === 0) {
      dirGroups?.delete(dirKey);
      try {
        group.watcher.close();
      } catch {
        // ignore watcher close error
      }
    }
  } else {
    try {
      entry.watcher.close();
    } catch {
      // ignore watcher close error
    }
  }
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
  const dirGroups = dirWatchersByHost.get(host);
  if (dirGroups) {
    for (const group of dirGroups.values()) {
      try {
        group.watcher.close();
      } catch {
        // ignore
      }
    }
    dirGroups.clear();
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
  const dirKey = normalizeDirKey(dir);
  const targetName = basename(normalized).normalize("NFC");
  const targetNameComparable = CASE_INSENSITIVE_FS ? targetName.toLowerCase() : targetName;
  const dirGroups = ensureDirWatcherMap(host);
  try {
    let group = dirGroups.get(dirKey);
    if (!group) {
      const watcher = fsWatch(dir, (_eventType, filename) => {
        const activeGroup = dirGroups.get(dirKey);
        if (!activeGroup) return;
        const seenComparable = filename
          ? CASE_INSENSITIVE_FS
            ? filename.toString().normalize("NFC").toLowerCase()
            : filename.toString().normalize("NFC")
          : null;
        for (const [watchedKey, target] of [...activeGroup.files.entries()]) {
          if (!watchers.has(watchedKey)) continue;
          if (seenComparable && seenComparable !== target.targetNameComparable) continue;
          target.onDetectedChange(target.normalized);
        }
      });
      group = { watcher, files: new Map() };
      dirGroups.set(dirKey, group);
      watcher.on("error", () => {
        const failed = dirGroups.get(dirKey);
        if (!failed) return;
        for (const watchedKey of [...failed.files.keys()]) {
          closeSinglePooledWatcher(host, watchedKey);
        }
      });
    }
    group.files.set(normalized, { normalized, targetNameComparable, onDetectedChange });
    const entry: PooledFileWatcher = {
      watcher: group.watcher,
      filePath: normalized,
      refCount: 1,
      timer: null,
    };
    watchers.set(normalized, entry);
    host.activeFileWatcher = entry;
  } catch {
    // ignore fsWatch unsupported path
  }
}

export interface SuspendedWatchersHandle {
  /** Re-attach watchers after rename/move, remapping any path under `fromPath` to `toPath`. */
  rebase: (changes: ReadonlyArray<{ from: string; to: string }>) => void;
  /** Re-attach all suspended watchers at their original paths (e.g. when rename/move/delete failed). */
  restore: () => void;
  /** Drop watchers for deleted paths while re-attaching any sibling watchers from the same directory group. */
  discard: () => void;
}

interface SavedWatcherEntry {
  filePath: string;
  refCount: number;
  onDetectedChange: (normalizedPath: string) => void;
}

function isSameOrInsideWatcherPath(candidatePath: string, targetPath: string): boolean {
  if (canonicalPathsEqualSync(candidatePath, targetPath)) return true;
  return toProjectRelativePosixPath(targetPath, candidatePath) !== null;
}

function remapWatcherPath(filePath: string, fromPath: string, toPath: string): string | null {
  if (canonicalPathsEqualSync(filePath, fromPath)) return toPath;
  const rel = toProjectRelativePosixPath(fromPath, filePath);
  if (!rel) return null;
  const sep = toPath.includes("\\") && !toPath.includes("/") ? "\\" : "/";
  const trimmedTo = toPath.replace(/[\\/]+$/, "");
  return `${trimmedTo}${sep}${sep === "\\" ? rel.replaceAll("/", "\\") : rel}`;
}

/**
 * Releases active directory watchers (`fs.watch`) at or under `targetPath` before rename/move/delete
 * so Windows `ReadDirectoryChangesW` handles never block folder operations with `EPERM`/`EBUSY`.
 */
export function suspendWatchersUnderPath(host: FileWatcherHost, targetPath: string): SuspendedWatchersHandle {
  const normalizedTarget = normalizeWatcherPath(targetPath);
  const watchers = ensureWatcherMap(host);
  const dirGroups = dirWatchersByHost.get(host);
  const saved = new Map<string, SavedWatcherEntry>();

  const captureAndCloseEntry = (key: string, onDetectedChange: (p: string) => void) => {
    const entry = watchers.get(key);
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    if (!saved.has(key)) {
      saved.set(key, {
        filePath: entry.filePath,
        refCount: entry.refCount,
        onDetectedChange,
      });
    }
    watchers.delete(key);
  };

  if (dirGroups) {
    for (const [dirKey, group] of [...dirGroups.entries()]) {
      const sampleFile = group.files.values().next().value?.normalized;
      const groupDir = sampleFile ? dirname(sampleFile) : dirKey;
      const dirAffected = isSameOrInsideWatcherPath(groupDir, normalizedTarget);
      if (dirAffected) {
        for (const [fileKey, target] of [...group.files.entries()]) {
          captureAndCloseEntry(fileKey, target.onDetectedChange);
        }
        dirGroups.delete(dirKey);
        try {
          group.watcher.close();
        } catch {
          // ignore watcher close error
        }
        continue;
      }
      for (const [fileKey, target] of [...group.files.entries()]) {
        if (isSameOrInsideWatcherPath(target.normalized, normalizedTarget)) {
          captureAndCloseEntry(fileKey, target.onDetectedChange);
          group.files.delete(fileKey);
        }
      }
      if (group.files.size === 0) {
        dirGroups.delete(dirKey);
        try {
          group.watcher.close();
        } catch {
          // ignore watcher close error
        }
      }
    }
  }
  host.activeFileWatcher = watchers.values().next().value ?? null;

  let settled = false;
  const reattach = (filePath: string, entry: SavedWatcherEntry) => {
    for (let i = 0; i < entry.refCount; i += 1) {
      watchPooledProjectFile(host, filePath, entry.onDetectedChange);
    }
  };

  return {
    restore: () => {
      if (settled) return;
      settled = true;
      for (const entry of saved.values()) {
        reattach(entry.filePath, entry);
      }
    },
    rebase: (changes) => {
      if (settled) return;
      settled = true;
      for (const entry of saved.values()) {
        let nextPath = entry.filePath;
        for (const change of changes) {
          const remapped = remapWatcherPath(entry.filePath, change.from, change.to);
          if (remapped) {
            nextPath = remapped;
            break;
          }
        }
        reattach(nextPath, entry);
      }
    },
    discard: () => {
      if (settled) return;
      settled = true;
      for (const entry of saved.values()) {
        if (!isSameOrInsideWatcherPath(entry.filePath, normalizedTarget)) {
          reattach(entry.filePath, entry);
        }
      }
    },
  };
}
