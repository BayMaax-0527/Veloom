import { AlertCircle, CheckCircle2, Info, X } from "lucide-react";
import type React from "react";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useT } from "../app/UseLocale.js";

export type ToastTone = "info" | "success" | "error";
export type ToastScope = "app" | "right";

export interface FloatingToastAction {
  label: string;
  onClick: () => void;
}

export interface FloatingToastOptions {
  tone?: ToastTone;
  durationMs?: number;
  scope?: ToastScope;
  action?: FloatingToastAction;
}

interface FloatingToastItem {
  id: number;
  text: string;
  tone: ToastTone;
  scope: ToastScope;
  durationMs: number;
  createdAt: number;
  action?: FloatingToastAction;
}

type ToastListener = (items: FloatingToastItem[]) => void;

const MAX_TOASTS_PER_SCOPE = 3;
const DEFAULT_DURATION_MS = 2800;
const ERROR_DURATION_MS = 4500;

let nextToastId = 1;
let storeItems: FloatingToastItem[] = [];
const listeners = new Set<ToastListener>();
const timers = new Map<number, number>();
const hoveredIds = new Set<number>();

function emitStore() {
  const snapshot = storeItems.slice();
  for (const fn of listeners) fn(snapshot);
}

function clearToastTimer(id: number) {
  const handle = timers.get(id);
  if (handle !== undefined) {
    window.clearTimeout(handle);
    timers.delete(id);
  }
}

export function dismissFloatingToast(id: number) {
  clearToastTimer(id);
  hoveredIds.delete(id);
  const next = storeItems.filter((item) => item.id !== id);
  if (next.length !== storeItems.length) {
    storeItems = next;
    emitStore();
  }
}

function scheduleDismiss(id: number, delayMs: number) {
  clearToastTimer(id);
  if (delayMs <= 0 || typeof window === "undefined") return;
  const handle = window.setTimeout(() => {
    timers.delete(id);
    if (hoveredIds.has(id)) return;
    dismissFloatingToast(id);
  }, delayMs);
  timers.set(id, handle);
}

export function pushFloatingToast(rawText: string, opts?: FloatingToastOptions): number {
  const text = rawText.trim();
  if (!text) return 0;
  const tone: ToastTone = opts?.tone ?? "info";
  const scope: ToastScope = opts?.scope ?? "app";
  const durationMs =
    opts?.durationMs ?? (opts?.action ? 5200 : tone === "error" ? ERROR_DURATION_MS : DEFAULT_DURATION_MS);

  // Deduplicate identical active message in the same scope by refreshing its timer
  const existing = storeItems.find(
    (item) => item.scope === scope && item.text === text && item.tone === tone
  );
  if (existing) {
    existing.durationMs = durationMs;
    existing.createdAt = Date.now();
    existing.action = opts?.action;
    scheduleDismiss(existing.id, durationMs);
    emitStore();
    return existing.id;
  }

  const id = nextToastId++;
  const nextItem: FloatingToastItem = {
    id,
    text,
    tone,
    scope,
    durationMs,
    createdAt: Date.now(),
    action: opts?.action,
  };

  const sameScope = storeItems.filter((item) => item.scope === scope);
  const otherScope = storeItems.filter((item) => item.scope !== scope);
  const trimmedSame = sameScope.slice(-(MAX_TOASTS_PER_SCOPE - 1));
  for (const dropped of sameScope.slice(0, Math.max(0, sameScope.length - (MAX_TOASTS_PER_SCOPE - 1)))) {
    clearToastTimer(dropped.id);
    hoveredIds.delete(dropped.id);
  }

  storeItems = [...otherScope, ...trimmedSame, nextItem];
  scheduleDismiss(id, durationMs);
  emitStore();
  return id;
}

const ToastScopeContext = createContext<ToastScope>("app");

export function ToastScopeProvider({ scope, children }: { scope: ToastScope; children: React.ReactNode }) {
  return <ToastScopeContext.Provider value={scope}>{children}</ToastScopeContext.Provider>;
}

export function useFloatingToast() {
  const scope = useContext(ToastScopeContext);
  const show = useCallback(
    (text: string, opts?: Omit<FloatingToastOptions, "scope"> & { scope?: ToastScope }) =>
      pushFloatingToast(text, { ...opts, scope: opts?.scope ?? scope }),
    [scope]
  );
  const info = useCallback(
    (text: string, durationMs?: number) => pushFloatingToast(text, { tone: "info", durationMs, scope }),
    [scope]
  );
  const success = useCallback(
    (text: string, durationMs?: number) => pushFloatingToast(text, { tone: "success", durationMs, scope }),
    [scope]
  );
  const error = useCallback(
    (text: string, durationMs?: number) => pushFloatingToast(text, { tone: "error", durationMs, scope }),
    [scope]
  );

  return useMemo(() => ({ scope, show, info, success, error }), [scope, show, info, success, error]);
}

export function FloatingToastViewport({ scope }: { scope: ToastScope }) {
  const { t } = useT();
  const [items, setItems] = useState<FloatingToastItem[]>(() =>
    storeItems.filter((item) => item.scope === scope)
  );
  const mountedRef = useRef(true);
  const localHoveredRef = useRef<Set<number>>(new Set());

  useEffect(() => {
    mountedRef.current = true;
    const listener: ToastListener = (all) => {
      if (!mountedRef.current) return;
      setItems(all.filter((item) => item.scope === scope));
    };
    listeners.add(listener);
    listener(storeItems);
    return () => {
      mountedRef.current = false;
      listeners.delete(listener);
      for (const id of localHoveredRef.current) {
        hoveredIds.delete(id);
        if (storeItems.some((item) => item.id === id)) {
          scheduleDismiss(id, 1400);
        }
      }
      localHoveredRef.current.clear();
    };
  }, [scope]);

  return (
    <div className={`vl-toast-viewport is-${scope}`} aria-live="polite" aria-relevant="additions text">
      {items.map((item) => (
        <div
          key={item.id}
          role={item.tone === "error" ? "alert" : "status"}
          className={`vl-floating-toast is-${item.tone}`}
          onMouseEnter={() => {
            localHoveredRef.current.add(item.id);
            hoveredIds.add(item.id);
            clearToastTimer(item.id);
          }}
          onMouseLeave={() => {
            localHoveredRef.current.delete(item.id);
            hoveredIds.delete(item.id);
            scheduleDismiss(item.id, 1400);
          }}
          onFocus={() => {
            localHoveredRef.current.add(item.id);
            hoveredIds.add(item.id);
            clearToastTimer(item.id);
          }}
          onBlur={(e) => {
            if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
            localHoveredRef.current.delete(item.id);
            hoveredIds.delete(item.id);
            scheduleDismiss(item.id, 1400);
          }}
        >
          <span className="vl-floating-toast-icon" aria-hidden="true">
            {item.tone === "error" ? (
              <AlertCircle size={14} />
            ) : item.tone === "success" ? (
              <CheckCircle2 size={14} />
            ) : (
              <Info size={14} />
            )}
          </span>
          <span className="vl-floating-toast-text">{item.text}</span>
          {item.action && (
            <button
              type="button"
              className="vl-floating-toast-action"
              onClick={() => {
                const fn = item.action!.onClick;
                dismissFloatingToast(item.id);
                fn();
              }}
            >
              {item.action.label}
            </button>
          )}
          <button
            type="button"
            className="vl-floating-toast-close"
            title={t("cm.toast.closeNotice")}
            aria-label={t("cm.toast.closeNotice")}
            onClick={() => dismissFloatingToast(item.id)}
          >
            <X size={13} />
          </button>
        </div>
      ))}
    </div>
  );
}
