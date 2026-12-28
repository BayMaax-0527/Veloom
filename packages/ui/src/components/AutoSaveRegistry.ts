import { useCallback, useEffect, useRef, useState } from "react";

export type AutoSaveScope =
  | "todo"
  | "loom"
  | "space"
  | "workbench"
  | `workbench:${string}`
  | "loomPane"
  | "schedule"
  | "settings"
  | "default";

type FlushHandler = () => Promise<boolean>;
const flushHandlers = new Map<FlushHandler, AutoSaveScope>();
const pendingFlushes = new Map<Promise<boolean>, AutoSaveScope>();

export function registerAutoSaveFlush(handler: FlushHandler, scope: AutoSaveScope = "default"): () => void {
  flushHandlers.set(handler, scope);
  return () => {
    flushHandlers.delete(handler);
  };
}

export function trackPendingAutoSaveFlush(
  work: Promise<boolean>,
  scope: AutoSaveScope = "default"
): Promise<boolean> {
  pendingFlushes.set(work, scope);
  const cleanup = () => {
    pendingFlushes.delete(work);
  };
  void work.then(cleanup, cleanup);
  return work;
}

export async function flushAllAutoSaves(scope?: AutoSaveScope): Promise<boolean> {
  // Project changes unmount the entire right pane. A source change affects its Loom editors only.
  // A single-tab workbench flush (`workbench:<path>`) only flushes that tab (plus unscoped `"workbench"`).
  const applies = (s: AutoSaveScope) => {
    if (!scope) return true;
    if (s === scope) return true;
    if (scope === "workbench") return s === "loomPane" || s.startsWith("workbench:");
    if (scope.startsWith("workbench:")) return s === "workbench";
    return false;
  };
  const targets = scope
    ? [...flushHandlers.entries()].filter(([, s]) => applies(s)).map(([fn]) => fn)
    : [...flushHandlers.keys()];
  const inflight = scope
    ? [...pendingFlushes.entries()].filter(([, s]) => applies(s)).map(([p]) => p)
    : [...pendingFlushes.keys()];
  const results = await Promise.allSettled([...targets.map((flush) => flush()), ...inflight]);
  // Also settle any new unmount-triggered flushes spawned while awaiting
  const trailing = scope
    ? [...pendingFlushes.entries()].filter(([, s]) => applies(s)).map(([p]) => p)
    : [...pendingFlushes.keys()];
  const trailingResults = trailing.length > 0 ? await Promise.allSettled(trailing) : [];
  return [...results, ...trailingResults].every((result) => result.status === "fulfilled" && result.value);
}

export interface UseDebouncedAutoSaveOptions {
  dirty: boolean;
  changeKey: unknown;
  /** Optional synchronous readers so flushes never drop edits entered before React commits state. */
  isDirty?: () => boolean;
  getChangeKey?: () => unknown;
  enabled?: boolean;
  failWhenDisabled?: boolean;
  autoEnabled?: boolean;
  delayMs?: number;
  scope?: AutoSaveScope;
  onSave: () => Promise<void>;
  onBlockedFlush?: () => void;
  onError?: (error: unknown) => void;
}

export function useDebouncedAutoSave(options: UseDebouncedAutoSaveOptions) {
  const { dirty, changeKey, enabled = true, autoEnabled = true, delayMs = 650, scope = "default" } = options;
  const [saving, setSaving] = useState(false);
  const [lastSavedAt, setLastSavedAt] = useState<number | null>(null);
  const latest = useRef(options);
  latest.current = options;
  const timer = useRef<number | null>(null);
  const inFlight = useRef<Promise<boolean> | null>(null);
  const mounted = useRef(true);

  const clearTimer = useCallback(() => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = null;
  }, []);

  const flushNow = useCallback((): Promise<boolean> => {
    clearTimer();
    if (inFlight.current) return inFlight.current;
    const checkDirty = () => (latest.current.isDirty ? latest.current.isDirty() : latest.current.dirty);
    const readKey = () =>
      latest.current.getChangeKey ? latest.current.getChangeKey() : latest.current.changeKey;
    if (!checkDirty()) return Promise.resolve(true);
    if (latest.current.enabled === false) {
      if (latest.current.failWhenDisabled) {
        latest.current.onBlockedFlush?.();
        return Promise.resolve(false);
      }
      return Promise.resolve(true);
    }

    // Every caller, including navigation, waits for edits made during the first write.
    const work = Promise.resolve().then(async () => {
      if (mounted.current) setSaving(true);
      try {
        let savedKey: unknown;
        do {
          const snapshot = latest.current;
          savedKey = readKey();
          await snapshot.onSave();
        } while (checkDirty() && latest.current.enabled !== false && !Object.is(readKey(), savedKey));
        if (checkDirty() && !Object.is(readKey(), savedKey)) {
          if (latest.current.enabled === false && latest.current.failWhenDisabled) {
            latest.current.onBlockedFlush?.();
          }
          return false;
        }
        if (mounted.current) setLastSavedAt(Date.now());
        return true;
      } catch (error) {
        if (!(error instanceof DOMException && error.name === "AbortError")) latest.current.onError?.(error);
        return false;
      } finally {
        inFlight.current = null;
        pendingFlushes.delete(work);
        if (mounted.current) setSaving(false);
      }
    });
    inFlight.current = work;
    return trackPendingAutoSaveFlush(work, latest.current.scope ?? "default");
  }, [clearTimer]);

  useEffect(() => {
    if (enabled && autoEnabled && dirty)
      timer.current = window.setTimeout(() => {
        void flushNow();
      }, delayMs);
    return clearTimer;
  }, [enabled, autoEnabled, dirty, changeKey, delayMs, clearTimer, flushNow]);

  useEffect(() => {
    mounted.current = true;
    const unregister = registerAutoSaveFlush(flushNow, scope);
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") void flushNow();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      mounted.current = false;
      unregister();
      document.removeEventListener("visibilitychange", onVisibilityChange);
      void flushNow();
    };
  }, [flushNow, scope]);

  return { saving, lastSavedAt, flushNow };
}
