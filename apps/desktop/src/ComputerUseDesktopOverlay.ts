import type {
  ComputerUseKeyCue,
  ComputerUseMonitorPhase,
  ComputerUsePointerCue,
  ComputerUseWindowBounds,
} from "@veloom/shared/ComputerUseTypes.js";
import type { BrowserWindow } from "electron";

/**
 * Click-through, screenshot-excluded native desktop overlay drawn tightly around a foreground
 * Computer Use target window:
 * - Animated cobalt-blue glowing border + top-left status pill
 * - 60fps virtual pointer with glow halo & Veloom badge
 * - Dual-ring click ripples, dashed drag trajectory, and keycap toast
 */

const BORDER_PAD = 18;

interface DesktopOverlayPayload {
  phase: ComputerUseMonitorPhase;
  appName: string;
  pointerCue: ComputerUsePointerCue | null;
  keyCue: ComputerUseKeyCue | null;
}

function buildDesktopOverlayHtml(): string {
  const html = `<!doctype html><meta charset="utf-8"><title>Veloom CUA Desktop Overlay</title><style>
*{box-sizing:border-box;margin:0;padding:0;font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC","Segoe UI",sans-serif}
html,body{width:100vw;height:100vh;background:transparent;overflow:hidden;user-select:none;pointer-events:none}
.frame{position:fixed;inset:${BORDER_PAD}px;border-radius:14px;pointer-events:none}
.ring{position:absolute;inset:-3px;border-radius:17px;border:2.5px solid #3b71eb;box-shadow:0 0 0 1px rgba(122,170,255,.65) inset,0 0 16px 2px rgba(59,113,235,.48),0 0 34px 4px rgba(59,113,235,.22);animation:breathe 2.4s ease-in-out infinite;transition:border-color .22s,box-shadow .22s}
.ring.pending{border-color:#f59e0b;box-shadow:0 0 0 1px rgba(255,197,141,.65) inset,0 0 16px 2px rgba(245,158,11,.45),0 0 32px 4px rgba(245,158,11,.20)}
.ring.stopped{border-color:#dc2626;animation:none;box-shadow:0 0 16px 2px rgba(220,38,38,.40)}
.ring.done{border-color:rgba(59,113,235,.55);animation:none;box-shadow:0 0 12px 1px rgba(59,113,235,.22)}
@keyframes breathe{0%,100%{box-shadow:0 0 0 1px rgba(122,170,255,.62) inset,0 0 14px 2px rgba(59,113,235,.44),0 0 30px 3px rgba(59,113,235,.18)}50%{box-shadow:0 0 0 1.5px rgba(147,197,253,.85) inset,0 0 22px 4px rgba(59,113,235,.66),0 0 42px 6px rgba(59,113,235,.28)}}
.tag{position:absolute;top:-11px;left:14px;height:22px;padding:0 9px;border-radius:999px;background:#2563eb;color:#fff;font-size:10.5px;font-weight:600;display:inline-flex;align-items:center;gap:5px;box-shadow:0 4px 12px rgba(37,99,235,.42)}
.tag.pending{background:#d97706}
.tag.stopped{background:#dc2626}
.tag.done{background:rgba(37,99,235,.86)}
.tag-dot{width:6px;height:6px;border-radius:50%;background:rgba(255,255,255,.82)}
.stage{position:absolute;inset:0;border-radius:14px;overflow:hidden}
.drag-svg{position:absolute;inset:0;width:100%;height:100%}
.cursor{position:absolute;left:50%;top:50%;transform:translate(-4px,-3px);transition:left .34s cubic-bezier(.22,1,.36,1),top .34s cubic-bezier(.22,1,.36,1),opacity .2s;opacity:0;filter:drop-shadow(0 3px 6px rgba(15,23,42,.42));display:flex;align-items:flex-start;gap:4px}
.cursor.visible{opacity:1}
.cursor.clicking svg{transform:scale(.82);transition:transform .12s ease}
.halo{position:absolute;left:-6px;top:-6px;width:16px;height:16px;border-radius:50%;background:radial-gradient(circle,rgba(59,113,235,.55) 0%,rgba(59,113,235,0) 70%);animation:pointerGlow 1.6s ease-in-out infinite}
@keyframes pointerGlow{0%,100%{transform:scale(.9);opacity:.65}50%{transform:scale(1.45);opacity:1}}
.ctag{margin-top:14px;padding:2px 7px;border-radius:999px;background:#2563eb;color:#fff;font-size:10px;font-weight:600;box-shadow:0 2px 8px rgba(37,99,235,.4);white-space:nowrap}
.ripple{position:absolute;width:0;height:0}
.r1,.r2{position:absolute;left:-24px;top:-24px;width:48px;height:48px;border-radius:50%;border:2px solid #3b71eb;background:rgba(59,113,235,.22);opacity:0}
.r2{border-width:1.5px;background:transparent;border-color:#7aaaff}
.ripple.fire .r1{animation:rout .62s cubic-bezier(.16,1,.3,1) forwards}
.ripple.fire .r2{animation:rout .78s cubic-bezier(.16,1,.3,1) .1s forwards}
@keyframes rout{0%{transform:scale(.32);opacity:.95}100%{transform:scale(1.85);opacity:0}}
.key{position:absolute;left:50%;bottom:16px;transform:translateX(-50%) translateY(6px);padding:5px 13px;border-radius:999px;background:rgba(15,17,21,.86);color:#f9fafb;border:1px solid rgba(255,255,255,.16);font-size:12px;font-weight:500;display:inline-flex;align-items:center;gap:6px;opacity:0;transition:opacity .18s,transform .18s;backdrop-filter:blur(8px);white-space:nowrap}
.key.visible{opacity:1;transform:translateX(-50%) translateY(0)}
.key kbd{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;padding:1px 5px;border-radius:4px;background:rgba(255,255,255,.16)}
@media (prefers-reduced-motion:reduce){.ring{animation:none}.cursor{transition:none}}
</style>
<div class="frame">
  <div class="ring" id="ring"></div>
  <div class="tag" id="tag"><span class="tag-dot"></span><span id="tagTxt">Veloom 操控中</span></div>
  <div class="stage">
    <svg class="drag-svg" id="dragSvg" viewBox="0 0 100 100" preserveAspectRatio="none"></svg>
    <div class="ripple" id="ripple"><div class="r1"></div><div class="r2"></div></div>
    <div class="cursor" id="cursor">
      <div class="halo"></div>
      <svg viewBox="0 0 24 24" width="24" height="24" fill="none"><path d="M5.5 3.2L19.2 12.1L12.6 13.7L9.3 19.8L5.5 3.2Z" fill="#3B71EB" stroke="#FFFFFF" stroke-width="1.9" stroke-linejoin="round"/></svg>
      <span class="ctag">Veloom</span>
    </div>
    <div class="key" id="keyBadge"></div>
  </div>
</div>
<script>
let lastPtrId = "", lastKeyId = "", keyTimer = null, clickTimer = null;
window.__veloomCuaOverlayUpdate = function(d) {
  const ring = document.getElementById("ring");
  const tag = document.getElementById("tag");
  const tagTxt = document.getElementById("tagTxt");
  const cursor = document.getElementById("cursor");
  const ripple = document.getElementById("ripple");
  const dragSvg = document.getElementById("dragSvg");
  const keyBadge = document.getElementById("keyBadge");

  const phaseCls = d.phase === "pending_auth" ? "pending" : d.phase === "stopped" ? "stopped" : d.phase === "done" ? "done" : "";
  ring.className = "ring" + (phaseCls ? " " + phaseCls : "");
  tag.className = "tag" + (phaseCls ? " " + phaseCls : "");
  tagTxt.textContent = d.phase === "stopped" ? "已紧急停止" : d.phase === "pending_auth" ? ("等待授权 · " + d.appName) : d.phase === "done" ? ("已完成 · " + d.appName) : ("Veloom 操控中 · " + d.appName);

  const ptr = d.pointerCue;
  if (ptr && d.phase === "running") {
    if (ptr.id !== lastPtrId) {
      lastPtrId = ptr.id;
      clearTimeout(clickTimer);
      cursor.classList.add("visible");
      cursor.classList.remove("clicking");
      cursor.style.left = (ptr.normX * 100) + "%";
      cursor.style.top = (ptr.normY * 100) + "%";
      dragSvg.innerHTML = "";
      ripple.classList.remove("fire");
      if (ptr.gesture && ptr.gesture.kind === "click") {
        clickTimer = setTimeout(() => {
          cursor.classList.add("clicking");
          ripple.style.left = (ptr.normX * 100) + "%";
          ripple.style.top = (ptr.normY * 100) + "%";
          void ripple.offsetWidth;
          ripple.classList.add("fire");
          setTimeout(() => cursor.classList.remove("clicking"), 240);
        }, 120);
      } else if (ptr.gesture && ptr.gesture.kind === "drag" && typeof ptr.normToX === "number" && typeof ptr.normToY === "number") {
        const x1 = (ptr.normX * 100).toFixed(2), y1 = (ptr.normY * 100).toFixed(2);
        const x2 = (ptr.normToX * 100).toFixed(2), y2 = (ptr.normToY * 100).toFixed(2);
        dragSvg.innerHTML = '<line x1="'+x1+'" y1="'+y1+'" x2="'+x2+'" y2="'+y2+'" stroke="#3b71eb" stroke-width="0.95" stroke-dasharray="2.4 1.8" stroke-linecap="round"/><circle cx="'+x1+'" cy="'+y1+'" r="1.3" fill="#3b71eb"/><circle cx="'+x2+'" cy="'+y2+'" r="1.8" fill="none" stroke="#3b71eb" stroke-width="0.9"/>';
        clickTimer = setTimeout(() => {
          cursor.classList.add("clicking");
          cursor.style.left = x2 + "%";
          cursor.style.top = y2 + "%";
          ripple.style.left = x1 + "%";
          ripple.style.top = y1 + "%";
          void ripple.offsetWidth;
          ripple.classList.add("fire");
          setTimeout(() => cursor.classList.remove("clicking"), Math.min(900, Math.max(260, ptr.gesture.durationMs || 420)));
        }, 160);
      }
    }
  } else if (d.phase !== "running") {
    cursor.classList.remove("visible");
    dragSvg.innerHTML = "";
  }

  const kc = d.keyCue;
  if (kc && kc.id !== lastKeyId && d.phase === "running") {
    lastKeyId = kc.id;
    clearTimeout(keyTimer);
    keyBadge.textContent = "";
    const s = document.createElement("span");
    s.textContent = kc.label || "";
    const k = document.createElement("kbd");
    k.textContent = kc.badge || "";
    keyBadge.appendChild(s);
    keyBadge.appendChild(k);
    keyBadge.classList.add("visible");
    keyTimer = setTimeout(() => keyBadge.classList.remove("visible"), 1800);
  }
};
</script>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

export class ComputerUseDesktopOverlay {
  private win: BrowserWindow | null = null;
  private loaded = false;
  private pendingPayload: DesktopOverlayPayload | null = null;
  private hideTimer: ReturnType<typeof setTimeout> | null = null;

  show(bounds: ComputerUseWindowBounds, payload: DesktopOverlayPayload): void {
    if (
      !Number.isFinite(bounds.width) ||
      !Number.isFinite(bounds.height) ||
      bounds.width < 80 ||
      bounds.height < 80
    ) {
      return;
    }
    if (this.hideTimer) {
      clearTimeout(this.hideTimer);
      this.hideTimer = null;
    }
    this.pendingPayload = payload;
    void import("electron")
      .then(({ BrowserWindow: ElectronWindow }) => {
        if (!this.pendingPayload) return;
        const rect = {
          x: Math.round(bounds.x - BORDER_PAD),
          y: Math.round(bounds.y - BORDER_PAD),
          width: Math.round(bounds.width + BORDER_PAD * 2),
          height: Math.round(bounds.height + BORDER_PAD * 2),
        };
        if (!this.win || this.win.isDestroyed()) {
          this.loaded = false;
          const overlay = new ElectronWindow({
            ...rect,
            show: false,
            frame: false,
            transparent: true,
            resizable: false,
            movable: false,
            minimizable: false,
            maximizable: false,
            fullscreenable: false,
            skipTaskbar: true,
            alwaysOnTop: true,
            focusable: false,
            hasShadow: false,
            webPreferences: {
              sandbox: true,
              contextIsolation: true,
              nodeIntegration: false,
              webviewTag: false,
              navigateOnDragDrop: false,
            },
          });
          overlay.webContents.on("will-navigate", (e) => e.preventDefault());
          overlay.webContents.on("will-attach-webview", (e) => e.preventDefault());
          overlay.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
          overlay.setIgnoreMouseEvents(true, { forward: true });
          // Prevent this highlight overlay from appearing in ScreenCaptureKit / model screenshots.
          overlay.setContentProtection(true);
          if (process.platform === "darwin") {
            overlay.setAlwaysOnTop(true, "floating");
            overlay.setVisibleOnAllWorkspaces(true, {
              visibleOnFullScreen: true,
              skipTransformProcessType: true,
            });
          }
          overlay.webContents.once("did-finish-load", () => {
            this.loaded = true;
            if (this.pendingPayload) this.pushPayload(this.pendingPayload);
          });
          overlay.on("closed", () => {
            if (this.win === overlay) {
              this.win = null;
              this.loaded = false;
            }
          });
          this.win = overlay;
          void overlay.loadURL(buildDesktopOverlayHtml());
        } else {
          this.win.setBounds(rect, false);
        }
        if (this.loaded && this.pendingPayload) {
          this.pushPayload(this.pendingPayload);
        }
        this.win.showInactive();
      })
      .catch(() => {
        // Headless / test environments skip native desktop overlay silently.
      });
  }

  hideSoon(delayMs = 0): void {
    if (this.hideTimer) {
      clearTimeout(this.hideTimer);
      this.hideTimer = null;
    }
    if (delayMs <= 0) {
      this.pendingPayload = null;
      if (this.win && !this.win.isDestroyed()) this.win.hide();
      return;
    }
    this.hideTimer = setTimeout(() => {
      this.hideTimer = null;
      this.pendingPayload = null;
      if (this.win && !this.win.isDestroyed()) this.win.hide();
    }, delayMs);
    this.hideTimer.unref?.();
  }

  dispose(): void {
    if (this.hideTimer) {
      clearTimeout(this.hideTimer);
      this.hideTimer = null;
    }
    this.pendingPayload = null;
    this.loaded = false;
    if (this.win && !this.win.isDestroyed()) {
      this.win.destroy();
    }
    this.win = null;
  }

  private pushPayload(payload: DesktopOverlayPayload): void {
    if (!this.win || this.win.isDestroyed() || !this.loaded) return;
    const json = JSON.stringify(payload);
    void this.win.webContents
      .executeJavaScript(`window.__veloomCuaOverlayUpdate && window.__veloomCuaOverlayUpdate(${json});`, true)
      .catch(() => {});
  }
}
