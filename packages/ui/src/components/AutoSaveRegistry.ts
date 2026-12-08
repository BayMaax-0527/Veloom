import { useCallback, useEffect, useRef, useState } from "react";

type FlushHandler = () => Promise<void> | void;

const flushHandlers = new Set<FlushHandler>();

export function registerAutoSaveFlush(handler: FlushHandler): () => void {
  flushHandlers.add(handler);
  return () => {
    flushHandlers.delete(handler);
  };
}

export async function flushAllAutoSaves(): Promise<void> {
  if (flushHandlers.size === 0) return;
  const tasks = [...flushHandlers].map((fn) => Promise.resolve().then(() => fn()));
  await Promise.allSettled(tasks);
}

export interface UseDebouncedAutoSaveOptions {
  dirty: boolean;
  /** Change trigger value (e.g., draft string, serialized form key, or edit version) */
  changeKey: unknown;
  enabled?: boolean;
  delayMs?: number;
  onSave: () => Promise<void>;
  onError?: (error: unknown) => void;
}

/**
 * Serialized debounced auto-save hook:
 * - Debounces rapid keystrokes (`delayMs`, default 650ms)
 * - Prevents overlapping saves and automatically triggers one trailing save if edits arrive mid-flight
 * - Flushes immediately on unmount, tab hide, window close (`flushAllAutoSaves`), or explicit `flushNow()`
 */
export function useDebouncedAutoSave({
  dirty,
  changeKey,
  enabled = true,
  delayMs = 650,
  onSave,
  onError,
}: UseDebouncedAutoSaveOptions) {
  const [saving, setSaving] = useState(false);
  const [lastSavedAt, setLastSavedAt] = useState<number | null>(null);

  const dirtyRef = useRef(dirty);
  const enabledRef = useRef(enabled);
  const onSaveRef = useRef(onSave);
  const onErrorRef = useRef(onError);
  const timerRef = useRef<number | null>(null);
  const inFlightRef = useRef<Promise<void> | null>(null);
  const rerunRef = useRef(false);
  const mountedRef = useRef(true);

  dirtyRef.current = dirty;
  enabledRef.current = enabled;
  onSaveRef.current = onSave;
  onErrorRef.current = onError;

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const runSave = useCallback(async () => {
    clearTimer();
    if (!enabledRef.current || !dirtyRef.current) return;
    if (inFlightRef.current) {
      rerunRef.current = true;
      await inFlightRef.current;
      return;
    }

    const work = (async () => {
      if (mountedRef.current) setSaving(true);
      try {
        await onSaveRef.current();
        if (mountedRef.current) setLastSavedAt(Date.now());
      } catch (err) {
        onErrorRef.current?.(err);
      } finally {
        inFlightRef.current = null;
        if (mountedRef.current) setSaving(false);
        if (rerunRef.current) {
          rerunRef.current = false;
          if (enabledRef.current && dirtyRef.current) {
            void runSave();
          }
        }
      }
    })();

    inFlightRef.current = work;
    await work;
  }, [clearTimer]);

  // Schedule debounced save whenever dirty & changeKey updates
  useEffect(() => {
    if (!enabled || !dirty) {
      clearTimer();
      return;
    }
    clearTimer();
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      void runSave();
    }, delayMs);
    return clearTimer;
  }, [dirty, changeKey, enabled, delayMs, clearTimer, runSave]);

  // Register global flush handler (for window close / tab switches) and flush on unmount / visibility hidden
  useEffect(() => {
    mountedRef.current = true;
    const unregister = registerAutoSaveFlush(() => runSave());
    const onVisChange = () => {
      if (document.visibilityState === "hidden" && enabledRef.current && dirtyRef.current) {
        void runSave();
      }
    };
    document.addEventListener("visibilitychange", onVisChange);
    return () => {
      mountedRef.current = false;
      unregister();
      document.removeEventListener("visibilitychange", onVisChange);
      clearTimer();
      if (enabledRef.current && dirtyRef.current) {
        void runSave();
      }
    };
  }, [clearTimer, runSave]);

  return {
    saving,
    lastSavedAt,
    flushNow: runSave,
  };
}
