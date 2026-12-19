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
import { useEffect, useMemo, useRef, useState } from "react";
import { getVeloomClient } from "../services/VeloomClient.js";
import styles from "./ComputerUseLiveOverlay.module.css";

export interface ComputerUseLiveOverlayProps {
  snapshot: ComputerUseMonitorSnapshot;
}

const DEFAULT_WIDTH = 312;
const MIN_WIDTH = 260;
const MAX_WIDTH = 640;
const AUTO_MINIMIZE_AFTER_DONE_MS = 15_000;

function stepIcon(step: ComputerUseMonitorStep) {
  switch (step.category) {
    case "pointer":
      return <MousePointerClick size={12} />;
    case "keyboard":
      return <Keyboard size={12} />;
    case "screenshot":
      return <Camera size={12} />;
    case "auth":
      return <ShieldCheck size={12} />;
    default:
      return <Monitor size={12} />;
  }
}

export function ComputerUseLiveOverlay({ snapshot }: ComputerUseLiveOverlayProps) {
  const client = getVeloomClient();
  const [minimized, setMinimized] = useState(false);
  const [dismissedSession, setDismissedSession] = useState<string | null>(null);
  const [selectedWindowId, setSelectedWindowId] = useState<string | null>(null);
  const [stepsOpen, setStepsOpen] = useState(false);
  const [width, setWidth] = useState(DEFAULT_WIDTH);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const [keyVisible, setKeyVisible] = useState(false);
  const [doneCountdown, setDoneCountdown] = useState<number | null>(null);
  const pipRef = useRef<HTMLElement | null>(null);
  const lastSessionRef = useRef<string | null>(null);
  const lastPhaseRef = useRef<string>("idle");

  // Re-open automatically when a new session starts running.
  useEffect(() => {
    if (snapshot.sessionId && snapshot.sessionId !== lastSessionRef.current) {
      lastSessionRef.current = snapshot.sessionId;
      setDismissedSession(null);
      setSelectedWindowId(null);
      setMinimized(false);
      setStepsOpen(false);
    }
    if (snapshot.phase === "running" && lastPhaseRef.current !== "running") {
      setMinimized(false);
    }
    lastPhaseRef.current = snapshot.phase;
  }, [snapshot.phase, snapshot.sessionId]);

  // Auto-collapse to compact review pill 15s after turn finishes.
  useEffect(() => {
    if (snapshot.phase !== "done" || minimized) {
      setDoneCountdown(null);
      return;
    }
    const deadline = Date.now() + AUTO_MINIMIZE_AFTER_DONE_MS;
    setDoneCountdown(15);
    const interval = window.setInterval(() => {
      const rem = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
      setDoneCountdown(rem);
      if (rem <= 0) {
        window.clearInterval(interval);
        setMinimized(true);
      }
    }, 1000);
    return () => window.clearInterval(interval);
  }, [minimized, snapshot.phase]);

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

  const hasContent =
    snapshot.phase !== "idle" &&
    (snapshot.windows.length > 0 || snapshot.steps.length > 0 || Boolean(snapshot.pendingAuth));
  const isDismissed = Boolean(dismissedSession && dismissedSession === snapshot.sessionId);
  const shouldRenderExpanded = hasContent && !minimized && !isDismissed;
  const shouldRenderMini = hasContent && (minimized || isDismissed);

  // Inform Main process so the top floating bar avoids double-displaying when PiP is expanded.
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

  if (!hasContent) return null;

  const isRunning = snapshot.phase === "running";
  const isPending = snapshot.phase === "pending_auth";
  const isStopped = snapshot.phase === "stopped";
  const isDone = snapshot.phase === "done";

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

  const appLabel = activeWindow?.appName || snapshot.activeAppName || "桌面应用";
  const winTitleTooltip = activeWindow?.title ? `${appLabel} · ${activeWindow.title}` : appLabel;
  const recentSteps = snapshot.steps.slice(-12);
  const pointerCue =
    snapshot.pointerCue &&
    isRunning &&
    (!activeWindow || snapshot.pointerCue.windowId === activeWindow.windowId)
      ? snapshot.pointerCue
      : null;
  const showKeyCue =
    keyVisible &&
    snapshot.keyCue &&
    isRunning &&
    (!snapshot.keyCue.windowId || !activeWindow || snapshot.keyCue.windowId === activeWindow.windowId);

  const stageChip = isPending
    ? "等待授权"
    : isStopped
      ? "已停止"
      : isDone && doneCountdown !== null
        ? `${doneCountdown}s 后收起`
        : null;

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

    const onMove = (ev: PointerEvent) => {
      const maxLeft = Math.max(12, window.innerWidth - rect.width - 12);
      const maxTop = Math.max(48, window.innerHeight - rect.height - 12);
      setPos({
        left: Math.min(Math.max(12, originLeft + (ev.clientX - startX)), maxLeft),
        top: Math.min(Math.max(48, originTop + (ev.clientY - startY)), maxTop),
      });
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  }

  function handleStartResize(e: React.PointerEvent<HTMLDivElement>) {
    e.stopPropagation();
    const startX = e.clientX;
    const startW = width;
    const onMove = (ev: PointerEvent) => {
      const next = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, startW - (ev.clientX - startX)));
      setWidth(next);
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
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

  async function handleEmergencyStop() {
    if (isDone) {
      setMinimized(true);
      return;
    }
    await client?.computerUse?.emergencyStop?.().catch(() => {});
  }

  if (shouldRenderMini) {
    return (
      <button
        type="button"
        className={styles.miniPill}
        data-cua-live-mini="true"
        onClick={() => {
          setDismissedSession(null);
          setMinimized(false);
        }}
      >
        <span className={dotClass} />
        <span>
          {isDone
            ? `回看桌面操控 · ${appLabel}`
            : isPending
              ? `等待授权 · ${appLabel}`
              : `操控中 · ${appLabel}`}
        </span>
        <span className={styles.miniExpand}>展开</span>
      </button>
    );
  }

  const shortcutHint =
    typeof navigator !== "undefined" && /mac/i.test(navigator.platform) ? "⌘⇧Esc" : "Ctrl+Shift+Esc";

  return (
    <section
      ref={pipRef}
      className={pipClass}
      data-cua-live-overlay="true"
      aria-label="Computer Use 实时监控"
      style={{
        width: `${width}px`,
        ...(pos ? { left: `${pos.left}px`, top: `${pos.top}px`, right: "auto", bottom: "auto" } : {}),
      }}
    >
      <div className={styles.resizeHandle} title="拖拉缩放浮窗大小" onPointerDown={handleStartResize} />

      <div className={styles.head} onPointerDown={handleStartDrag} title="拖动调整浮窗位置">
        <div className={styles.headLeft}>
          <span className={dotClass} />
          {snapshot.windows.length > 1 ? (
            <div className={styles.tabs} role="tablist" aria-label="监控窗口切换">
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
            title="放到台前查看真实窗口（显示蓝色外框与模拟指针）"
            aria-label="唤到前台"
            onClick={() => void handleBringToFront()}
          >
            <ExternalLink size={14} />
          </button>
          <button
            type="button"
            className={styles.iconBtn}
            title="收起为胶囊"
            aria-label="收起浮窗"
            onClick={() => setMinimized(true)}
          >
            <Minus size={14} />
          </button>
          <button
            type="button"
            className={styles.iconBtn}
            title="本会话关闭浮窗（顶部急停条持续兜底）"
            aria-label="关闭浮窗"
            onClick={() => setDismissedSession(snapshot.sessionId || "cua")}
          >
            <X size={14} />
          </button>
        </div>
      </div>

      <div className={styles.stage}>
        {activeWindow?.frameDataUrl ? (
          <img
            src={activeWindow.frameDataUrl}
            alt={`${appLabel} 实时窗口预览`}
            className={styles.frameImg}
            draggable={false}
          />
        ) : (
          <div className={styles.stagePlaceholder}>
            <Monitor size={18} />
            <span>{isPending ? `等待确认操控「${appLabel}」` : `正在连接「${appLabel}」窗口画面…`}</span>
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

          {pointerCue && (pointerCue.gesture.kind === "click" || pointerCue.gesture.kind === "drag") && (
            <div
              key={pointerCue.id}
              className={styles.rippleWrap}
              style={{ left: `${pointerCue.normX * 100}%`, top: `${pointerCue.normY * 100}%` }}
            >
              <div className={styles.rippleRing} />
              <div className={styles.rippleRingOuter} />
            </div>
          )}

          {pointerCue && (
            <div
              className={`${styles.pointer} ${pointerCue.gesture.kind !== "move" ? styles.pointerClick : ""}`}
              style={{
                left: `${(pointerCue.gesture.kind === "drag" && typeof pointerCue.normToX === "number" ? pointerCue.normToX : pointerCue.normX) * 100}%`,
                top: `${(pointerCue.gesture.kind === "drag" && typeof pointerCue.normToY === "number" ? pointerCue.normToY : pointerCue.normY) * 100}%`,
              }}
            >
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
          {recentSteps.map((step, idx) => (
            <div
              key={step.id}
              className={`${styles.stepRow} ${idx === recentSteps.length - 1 && isRunning ? styles.stepRowActive : ""}`}
            >
              {stepIcon(step)}
              <span className={styles.stepApp}>{step.appName}</span>
              <span className={styles.stepLabel}>{step.label}</span>
            </div>
          ))}
        </div>
      )}

      <div className={styles.foot}>
        <button
          type="button"
          className={styles.actionBtn}
          onClick={() => setStepsOpen((prev) => !prev)}
          aria-expanded={stepsOpen}
          title="点击展开或收起单步操作记录"
        >
          {stepsOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          <span className={styles.actionText}>{snapshot.activeLabel || "准备执行桌面操控…"}</span>
          {snapshot.steps.length > 0 && <span className={styles.stepCount}>{snapshot.steps.length} 步</span>}
        </button>
        <button
          type="button"
          className={`${styles.stopBtn} ${isDone ? styles.stopBtnDone : ""}`}
          title={isDone ? "收起为回看胶囊" : `立即停止桌面操控 (${shortcutHint})`}
          onClick={() => void handleEmergencyStop()}
        >
          {!isDone && <span className={styles.stopSquare} />}
          <span>{isDone ? "收起" : "停止"}</span>
        </button>
      </div>
    </section>
  );
}
