import type {
  ComputerUseMonitorSnapshot,
  ComputerUseMonitorStep,
  ComputerUseMonitorWindow,
} from "@veloom/shared/ComputerUseTypes";
import {
  Camera,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Keyboard,
  Minus,
  Monitor,
  MousePointerClick,
  ShieldCheck,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useT } from "../app/UseLocale.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import styles from "./ComputerUseLiveOverlay.module.css";

export interface ComputerUseLiveOverlayProps {
  snapshot: ComputerUseMonitorSnapshot;
  rightOffset?: number;
}

const DEFAULT_WIDTH = 312;
const MIN_WIDTH = 260;
const MAX_WIDTH = 640;
const AUTO_CLOSE_AFTER_DONE_MS = 15_000;
const AUTO_CLOSE_AFTER_STOPPED_MS = 6_000;

interface PointerVisualState {
  id: string;
  x: number;
  y: number;
  clicking: boolean;
  ripple: { key: string; x: number; y: number } | null;
}

function stepIcon(step: ComputerUseMonitorStep) {
  switch (step.category) {
    case "pointer":
      return <MousePointerClick size={11} />;
    case "keyboard":
      return <Keyboard size={11} />;
    case "screenshot":
      return <Camera size={11} />;
    case "auth":
      return <ShieldCheck size={11} />;
    default:
      return <Monitor size={11} />;
  }
}

function formatStepElapsed(stepAt: number, baseAt: number): string {
  const sec = Math.max(0, Math.round((stepAt - baseAt) / 1000));
  return `${String(sec).padStart(2, "0")}s`;
}

export function ComputerUseLiveOverlay({ snapshot, rightOffset = 20 }: ComputerUseLiveOverlayProps) {
  const { t } = useT();
  const client = getVeloomClient();
  const [minimized, setMinimized] = useState(false);
  const [dismissedRunKey, setDismissedRunKey] = useState<string | null>(null);
  const [selectedWindowId, setSelectedWindowId] = useState<string | null>(null);
  const [stepsOpen, setStepsOpen] = useState(false);
  const [width, setWidth] = useState(DEFAULT_WIDTH);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const [hovered, setHovered] = useState(false);
  const [keyVisible, setKeyVisible] = useState(false);
  const [closeCountdown, setCloseCountdown] = useState<number | null>(null);
  const [pointerVisual, setPointerVisual] = useState<PointerVisualState | null>(null);
  const pipRef = useRef<HTMLElement | null>(null);
  const lastRunKeyRef = useRef<string | null>(null);

  const currentRunKey = `${snapshot.sessionId || "cua"}:${snapshot.runId ?? 0}`;
  const hasContent =
    snapshot.phase !== "idle" &&
    (snapshot.windows.length > 0 || snapshot.steps.length > 0 || Boolean(snapshot.pendingAuth));
  const isRunning = snapshot.phase === "running";
  const isPending = snapshot.phase === "pending_auth";
  const isStopped = snapshot.phase === "stopped";
  const isDone = snapshot.phase === "done";
  const isFinished = isDone || isStopped;

  const handleClose = useCallback(() => {
    setDismissedRunKey(currentRunKey);
    setMinimized(false);
    setStepsOpen(false);
    setCloseCountdown(null);
    if (isFinished) {
      void client?.computerUse?.dismissMonitor?.().catch(() => {});
    }
  }, [client, currentRunKey, isFinished]);

  // Reset local visibility state on idle or when a brand-new execution run starts.
  useEffect(() => {
    if (snapshot.phase === "idle") {
      lastRunKeyRef.current = null;
      setDismissedRunKey(null);
      setMinimized(false);
      setSelectedWindowId(null);
      setStepsOpen(false);
      setCloseCountdown(null);
      setPointerVisual(null);
      return;
    }
    if (currentRunKey !== lastRunKeyRef.current && (isRunning || isPending)) {
      lastRunKeyRef.current = currentRunKey;
      setDismissedRunKey(null);
      setSelectedWindowId(null);
      setMinimized(false);
      setStepsOpen(false);
    }
  }, [currentRunKey, isPending, isRunning, snapshot.phase]);

  // Clamp dragged position inside viewport when window resizes.
  useEffect(() => {
    if (!pos) return;
    const onResize = () => {
      const el = pipRef.current;
      const rectW = el?.offsetWidth ?? width;
      const rectH = el?.offsetHeight ?? 260;
      const maxLeft = Math.max(12, window.innerWidth - rectW - 12);
      const maxTop = Math.max(48, window.innerHeight - rectH - 12);
      setPos((prev) =>
        prev
          ? {
              left: Math.min(Math.max(12, prev.left), maxLeft),
              top: Math.min(Math.max(48, prev.top), maxTop),
            }
          : null
      );
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [pos, width]);

  const isDismissed = Boolean(dismissedRunKey && dismissedRunKey === currentRunKey);
  const shouldRenderExpanded = hasContent && !minimized && !isDismissed;
  const shouldRenderMini = hasContent && minimized && !isDismissed;

  // Auto-close cleanly after done (15s) or stopped (6s); pause while pointer hovers expanded PiP.
  useEffect(() => {
    if (!hasContent || !isFinished || isDismissed || (hovered && !minimized)) {
      setCloseCountdown(null);
      return;
    }
    const durationMs = isStopped ? AUTO_CLOSE_AFTER_STOPPED_MS : AUTO_CLOSE_AFTER_DONE_MS;
    const deadline = Date.now() + durationMs;
    setCloseCountdown(Math.ceil(durationMs / 1000));
    const interval = window.setInterval(() => {
      const rem = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
      setCloseCountdown(rem);
      if (rem <= 0) {
        window.clearInterval(interval);
        handleClose();
      }
    }, 1000);
    return () => window.clearInterval(interval);
  }, [handleClose, hasContent, hovered, isDismissed, isFinished, isStopped, minimized]);

  // Brief visibility window for keycap / redacted text badge.
  useEffect(() => {
    if (!snapshot.keyCue) {
      setKeyVisible(false);
      return;
    }
    setKeyVisible(true);
    const timer = window.setTimeout(() => setKeyVisible(false), 1800);
    return () => window.clearTimeout(timer);
  }, [snapshot.keyCue]);

  // Inform Main process about expanded PiP state.
  useEffect(() => {
    void client?.computerUse?.setOverlayVisible?.(shouldRenderExpanded).catch(() => {});
  }, [client, shouldRenderExpanded]);

  useEffect(() => {
    return () => {
      void client?.computerUse?.setOverlayVisible?.(false).catch(() => {});
    };
  }, [client]);

  const activeWindow: ComputerUseMonitorWindow | null = useMemo(() => {
    if (snapshot.windows.length === 0) return null;
    if (selectedWindowId) {
      const found = snapshot.windows.find((w) => w.windowId === selectedWindowId);
      if (found) return found;
    }
    if (snapshot.activeWindowId) {
      const target = snapshot.windows.find((w) => w.windowId === snapshot.activeWindowId);
      if (target) return target;
    }
    return snapshot.windows[0] ?? null;
  }, [selectedWindowId, snapshot.activeWindowId, snapshot.windows]);

  const pointerCue =
    snapshot.pointerCue &&
    isRunning &&
    (!activeWindow || snapshot.pointerCue.windowId === activeWindow.windowId)
      ? snapshot.pointerCue
      : null;

  // Two-phase simulated pointer motion: glide to origin, press + dual-ring ripple, then drag/release.
  useEffect(() => {
    if (!pointerCue) {
      setPointerVisual(null);
      return;
    }
    const timers: number[] = [];
    const { id, normX, normY, normToX, normToY, gesture } = pointerCue;
    setPointerVisual({ id, x: normX, y: normY, clicking: false, ripple: null });

    if (gesture.kind === "click") {
      timers.push(
        window.setTimeout(() => {
          setPointerVisual({
            id,
            x: normX,
            y: normY,
            clicking: true,
            ripple: { key: id, x: normX, y: normY },
          });
        }, 140)
      );
      timers.push(
        window.setTimeout(() => {
          setPointerVisual((prev) => (prev && prev.id === id ? { ...prev, clicking: false } : prev));
        }, 380)
      );
    } else if (gesture.kind === "drag" && typeof normToX === "number" && typeof normToY === "number") {
      const releaseDelay = 160 + Math.min(820, Math.max(340, gesture.durationMs || 420));
      timers.push(
        window.setTimeout(() => {
          setPointerVisual({
            id,
            x: normToX,
            y: normToY,
            clicking: true,
            ripple: { key: id, x: normX, y: normY },
          });
        }, 160)
      );
      timers.push(
        window.setTimeout(() => {
          setPointerVisual((prev) => (prev && prev.id === id ? { ...prev, clicking: false } : prev));
        }, releaseDelay)
      );
    }
    return () => {
      for (const t of timers) window.clearTimeout(t);
    };
  }, [pointerCue]);

  const pointerCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (!hasContent || isDismissed) {
      pointerCleanupRef.current?.();
      pointerCleanupRef.current = null;
    }
    return () => {
      pointerCleanupRef.current?.();
      pointerCleanupRef.current = null;
    };
  }, [hasContent, isDismissed]);

  if (!hasContent || isDismissed) return null;

  const dotClass = `${styles.dot} ${
    isRunning
      ? styles.dotRunning
      : isPending
        ? styles.dotPending
        : isStopped
          ? styles.dotStopped
          : styles.dotDone
  }`;

  const pipClass = `${styles.pip} ${
    isRunning ? styles.pipRunning : isPending ? styles.pipPending : isStopped ? styles.pipStopped : ""
  }`;

  const appLabel = activeWindow?.appName || snapshot.activeAppName || t("sp.cua.desktopAppFallback");
  const winTitleTooltip = activeWindow?.title ? `${appLabel} · ${activeWindow.title}` : appLabel;
  const recentSteps = snapshot.steps.slice(-12);
  const firstStepAt = recentSteps[0]?.at ?? Date.now();
  const showKeyCue =
    keyVisible &&
    snapshot.keyCue &&
    isRunning &&
    (!snapshot.keyCue.windowId || !activeWindow || snapshot.keyCue.windowId === activeWindow.windowId);

  const stageChip = isPending
    ? t("sp.cua.stagePending")
    : isStopped
      ? closeCountdown !== null
        ? t("sp.cua.stageStoppedCountdown", { seconds: closeCountdown })
        : t("sp.cua.stageStopped")
      : isDone && closeCountdown !== null
        ? t("sp.cua.stageDoneCountdown", { seconds: closeCountdown })
        : null;

  function attachWindowPointerDrag(onMove: (ev: PointerEvent) => void) {
    pointerCleanupRef.current?.();
    const cleanup = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", cleanup);
      window.removeEventListener("pointercancel", cleanup);
      window.removeEventListener("blur", cleanup);
      if (pointerCleanupRef.current === cleanup) pointerCleanupRef.current = null;
    };
    pointerCleanupRef.current = cleanup;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", cleanup);
    window.addEventListener("pointercancel", cleanup);
    window.addEventListener("blur", cleanup);
  }

  function handleStartDrag(e: React.PointerEvent<HTMLDivElement>) {
    if ((e.target as HTMLElement).closest("button")) return;
    const el = pipRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const startX = e.clientX;
    const startY = e.clientY;
    const originLeft = rect.left;
    const originTop = rect.top;
    el.setPointerCapture?.(e.pointerId);

    attachWindowPointerDrag((ev: PointerEvent) => {
      const maxLeft = Math.max(12, window.innerWidth - rect.width - 12);
      const maxTop = Math.max(48, window.innerHeight - rect.height - 12);
      setPos({
        left: Math.min(Math.max(12, originLeft + (ev.clientX - startX)), maxLeft),
        top: Math.min(Math.max(48, originTop + (ev.clientY - startY)), maxTop),
      });
    });
  }

  function handleStartResize(e: React.PointerEvent<HTMLDivElement>) {
    e.stopPropagation();
    const startX = e.clientX;
    const startW = width;
    attachWindowPointerDrag((ev: PointerEvent) => {
      const next = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, startW - (ev.clientX - startX)));
      setWidth(next);
    });
  }

  async function handleBringToFront() {
    if (!activeWindow && !snapshot.activeAppName) return;
    await client?.computerUse
      ?.bringWindowToFront?.({
        appId: activeWindow?.appId || undefined,
        appName: appLabel,
        windowId:
          activeWindow?.windowId && activeWindow.windowId !== "__cua_latest__"
            ? activeWindow.windowId
            : undefined,
      })
      .catch(() => {});
  }

  async function handleFooterAction() {
    if (isFinished) {
      handleClose();
      return;
    }
    await client?.computerUse?.emergencyStop?.().catch(() => {});
  }

  if (shouldRenderMini) {
    return (
      <div className={styles.miniPillWrap} data-cua-live-mini="true" style={{ right: `${rightOffset}px` }}>
        <button type="button" className={styles.miniPillMain} onClick={() => setMinimized(false)}>
          <span className={dotClass} />
          <span>
            {isDone
              ? t("sp.cua.miniDone", { app: appLabel })
              : isStopped
                ? t("sp.cua.miniStopped", { app: appLabel })
                : isPending
                  ? t("sp.cua.miniPending", { app: appLabel })
                  : t("sp.cua.miniRunning", { app: appLabel })}
          </span>
          <span className={styles.miniExpand}>{t("sp.cua.expand")}</span>
        </button>
        <button
          type="button"
          className={styles.miniCloseBtn}
          aria-label={t("sp.cua.closeMiniAria")}
          title={t("sp.cua.closeMonitorTitle")}
          onClick={handleClose}
        >
          <X size={12} />
        </button>
      </div>
    );
  }

  const shortcutHint =
    typeof navigator !== "undefined" && /mac/i.test(navigator.platform) ? "⌘⇧Esc" : "Ctrl+Shift+Esc";

  return (
    <section
      ref={pipRef}
      className={pipClass}
      data-cua-live-overlay="true"
      aria-label={t("sp.cua.overlayAria")}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      style={{
        width: `${width}px`,
        ...(pos
          ? { left: `${pos.left}px`, top: `${pos.top}px`, right: "auto", bottom: "auto" }
          : { right: `${rightOffset}px` }),
      }}
    >
      <div
        className={styles.resizeHandle}
        title={t("sp.cua.resizeTitle")}
        onPointerDown={handleStartResize}
      />

      <div className={styles.head} onPointerDown={handleStartDrag} title={t("sp.cua.dragTitle")}>
        <div className={styles.headLeft}>
          <span className={dotClass} />
          {snapshot.windows.length > 1 ? (
            <div className={styles.tabs} role="tablist" aria-label={t("sp.cua.windowTabsAria")}>
              {snapshot.windows.map((win) => {
                const isSelected = activeWindow?.windowId === win.windowId;
                return (
                  <button
                    key={win.windowId}
                    type="button"
                    role="tab"
                    aria-selected={isSelected}
                    className={`${styles.tab} ${isSelected ? styles.tabActive : ""}`}
                    onClick={() => setSelectedWindowId(win.windowId)}
                    title={win.title ? `${win.appName} · ${win.title}` : win.appName}
                  >
                    {win.isTarget && isRunning && <span className={styles.tabDot} />}
                    <span>{win.appName}</span>
                  </button>
                );
              })}
            </div>
          ) : (
            <span className={styles.singleTitle} title={winTitleTooltip}>
              {appLabel}
            </span>
          )}
        </div>
        <div className={styles.headActions}>
          <button
            type="button"
            className={styles.iconBtn}
            title={t("sp.cua.bringFrontTitle")}
            aria-label={t("sp.cua.bringFrontAria")}
            onClick={() => void handleBringToFront()}
          >
            <ExternalLink size={14} />
          </button>
          <button
            type="button"
            className={styles.iconBtn}
            title={t("sp.cua.minimizeTitle")}
            aria-label={t("sp.cua.minimizeAria")}
            onClick={() => setMinimized(true)}
          >
            <Minus size={14} />
          </button>
          <button
            type="button"
            className={styles.iconBtn}
            title={t("sp.cua.closeOverlayTitle")}
            aria-label={t("sp.cua.closeOverlayAria")}
            onClick={handleClose}
          >
            <X size={14} />
          </button>
        </div>
      </div>

      <div className={styles.stage}>
        {activeWindow?.frameDataUrl ? (
          <img
            src={activeWindow.frameDataUrl}
            alt={t("sp.cua.frameAlt", { app: appLabel })}
            className={styles.frameImg}
            draggable={false}
          />
        ) : (
          <div className={styles.stagePlaceholder}>
            <Monitor size={18} />
            <span>
              {isPending
                ? t("sp.cua.waitingConfirm", { app: appLabel })
                : t("sp.cua.connectingFrame", { app: appLabel })}
            </span>
          </div>
        )}

        <div className={styles.overlayLayer}>
          {pointerCue &&
            pointerCue.gesture.kind === "drag" &&
            typeof pointerCue.normToX === "number" &&
            typeof pointerCue.normToY === "number" && (
              <svg className={styles.dragSvg} viewBox="0 0 100 100" preserveAspectRatio="none">
                <line
                  x1={pointerCue.normX * 100}
                  y1={pointerCue.normY * 100}
                  x2={pointerCue.normToX * 100}
                  y2={pointerCue.normToY * 100}
                  stroke="currentColor"
                  strokeWidth="1"
                  strokeDasharray="2.4 1.8"
                  strokeLinecap="round"
                />
                <circle cx={pointerCue.normX * 100} cy={pointerCue.normY * 100} r="1.4" fill="currentColor" />
                <circle
                  cx={pointerCue.normToX * 100}
                  cy={pointerCue.normToY * 100}
                  r="1.9"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="0.9"
                />
              </svg>
            )}

          {pointerVisual?.ripple && (
            <div
              key={pointerVisual.ripple.key}
              className={styles.rippleWrap}
              style={{
                left: `${pointerVisual.ripple.x * 100}%`,
                top: `${pointerVisual.ripple.y * 100}%`,
              }}
            >
              <div className={styles.rippleRing} />
              <div className={styles.rippleRingOuter} />
            </div>
          )}

          {pointerVisual && (
            <div
              className={`${styles.pointer} ${pointerVisual.clicking ? styles.pointerClick : ""}`}
              style={{
                left: `${pointerVisual.x * 100}%`,
                top: `${pointerVisual.y * 100}%`,
              }}
            >
              <span className={styles.pointerHalo} />
              <svg viewBox="0 0 24 24" width="20" height="20" fill="none">
                <path
                  d="M5.5 3.2L19.2 12.1L12.6 13.7L9.3 19.8L5.5 3.2Z"
                  fill="currentColor"
                  stroke="var(--vl-on-vivid)"
                  strokeWidth="1.8"
                  strokeLinejoin="round"
                />
              </svg>
            </div>
          )}

          {showKeyCue && snapshot.keyCue && (
            <div className={styles.keyBadge}>
              <span>{snapshot.keyCue.label}</span>
              <kbd className={styles.keyBadgeKbd}>{snapshot.keyCue.badge}</kbd>
            </div>
          )}

          {stageChip && <span className={styles.statusChip}>{stageChip}</span>}
        </div>
      </div>

      {stepsOpen && recentSteps.length > 0 && (
        <div className={styles.stepsDrawer} data-cua-steps-drawer="true">
          {recentSteps.map((step, idx) => {
            const isActiveStep = idx === recentSteps.length - 1 && isRunning;
            return (
              <div key={step.id} className={`${styles.stepRow} ${isActiveStep ? styles.stepRowActive : ""}`}>
                <span className={`${styles.stepIcon} ${isActiveStep ? styles.stepIconActive : ""}`}>
                  {stepIcon(step)}
                </span>
                <span className={styles.stepApp}>{step.appName}</span>
                <span className={styles.stepLabel}>{step.label}</span>
                <span className={styles.stepTime}>{formatStepElapsed(step.at, firstStepAt)}</span>
              </div>
            );
          })}
        </div>
      )}

      <div className={styles.foot}>
        <button
          type="button"
          className={styles.actionBtn}
          onClick={() => setStepsOpen((prev) => !prev)}
          aria-expanded={stepsOpen}
          title={t("sp.cua.toggleStepsTitle")}
        >
          {stepsOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          <span className={styles.actionText}>{snapshot.activeLabel || t("sp.cua.preparingAction")}</span>
          {snapshot.steps.length > 0 && (
            <span className={styles.stepCount}>
              {t("sp.cua.stepsCount", { count: snapshot.steps.length })}
            </span>
          )}
        </button>
        <button
          type="button"
          className={`${styles.stopBtn} ${isFinished ? styles.stopBtnDone : ""}`}
          title={
            isFinished ? t("sp.cua.closeMonitorTitle") : t("sp.cua.stopNowTitle", { shortcut: shortcutHint })
          }
          onClick={() => void handleFooterAction()}
        >
          {!isFinished && (
            <svg className={styles.stopSquare} viewBox="0 0 6 6" aria-hidden="true">
              <rect width="6" height="6" rx="1.5" fill="currentColor" />
            </svg>
          )}
          <span>{isFinished ? t("common.close") : t("common.stop")}</span>
        </button>
      </div>
    </section>
  );
}
