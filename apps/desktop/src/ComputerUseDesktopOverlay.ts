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
 * - Pure ambient rim mist (1.5px glass-bevel rim + soft 4px-blur slow-drifting conic mist)
 * - Restrained virtual pointer, single-ring click ripple, thin drag trajectory, and keycap toast
 */

const BORDER_PAD = 18;

interface DesktopOverlayPayload {
  phase: ComputerUseMonitorPhase;
  appName: string;
  pointerCue: ComputerUsePointerCue | null;
  keyCue: ComputerUseKeyCue | null;
}

export function buildDesktopOverlayHtml(): string {
  const html = `<!doctype html><meta charset="utf-8"><title>Veloom CUA Desktop Overlay</title><style>
@property --mist-angle{syntax:"<angle>";initial-value:0deg;inherits:false}
*{box-sizing:border-box;margin:0;padding:0;font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC","Segoe UI",sans-serif;-webkit-font-smoothing:antialiased}
html,body{width:100vw;height:100vh;background:transparent;overflow:hidden;user-select:none;pointer-events:none}
.frame{position:fixed;inset:${BORDER_PAD}px;border-radius:14px;pointer-events:none}
.mist-glow{position:absolute;inset:-4px;border-radius:18px;padding:4px;background:conic-gradient(from var(--mist-angle),rgba(96,146,232,.08) 0deg,rgba(86,140,236,.42) 55deg,rgba(128,152,236,.24) 115deg,rgba(96,146,232,.06) 200deg,rgba(110,168,232,.28) 290deg,rgba(96,146,232,.08) 360deg);-webkit-mask:linear-gradient(#000 0 0) content-box,linear-gradient(#000 0 0);-webkit-mask-composite:xor;mask-composite:exclude;filter:blur(4px);opacity:.85;animation:mistSpin 12s linear infinite;transition:opacity .3s ease}
.mist-rim{position:absolute;inset:-1.5px;border-radius:15.5px;padding:1.5px;background:conic-gradient(from var(--mist-angle),rgba(120,152,212,.22) 0deg,rgba(94,146,238,.62) 60deg,rgba(148,166,224,.32) 130deg,rgba(120,152,212,.16) 220deg,rgba(112,164,234,.44) 300deg,rgba(120,152,212,.22) 360deg);-webkit-mask:linear-gradient(#000 0 0) content-box,linear-gradient(#000 0 0);-webkit-mask-composite:xor;mask-composite:exclude;animation:mistSpin 12s linear infinite;transition:opacity .3s ease}
@keyframes mistSpin{to{--mist-angle:360deg}}
.frame.pending .mist-glow{background:conic-gradient(from var(--mist-angle),rgba(230,158,48,.08),rgba(235,162,52,.42) 80deg,rgba(230,158,48,.08) 220deg,rgba(235,162,52,.26) 310deg,rgba(230,158,48,.08))}
.frame.pending .mist-rim{background:conic-gradient(from var(--mist-angle),rgba(220,152,48,.22),rgba(238,165,52,.62) 80deg,rgba(220,152,48,.16) 220deg,rgba(238,165,52,.42) 310deg,rgba(220,152,48,.22))}
.frame.done .mist-glow{opacity:.35;animation:none;background:rgba(46,168,108,.30)}
.frame.done .mist-rim{animation:none;background:rgba(46,168,108,.42)}
.frame.stopped .mist-glow{opacity:.45;animation:none;background:rgba(218,72,72,.38)}
.frame.stopped .mist-rim{animation:none;background:rgba(218,72,72,.56)}
.stage{position:absolute;inset:0;border-radius:14px;overflow:hidden}
.drag-svg{position:absolute;inset:0;width:100%;height:100%}
.cursor{position:absolute;left:50%;top:50%;transform:translate(-4px,-3px);transition:left .34s cubic-bezier(.22,1,.36,1),top .34s cubic-bezier(.22,1,.36,1),opacity .2s;opacity:0;filter:drop-shadow(0 2px 5px rgba(15,23,42,.28));display:flex;align-items:flex-start;gap:4px}
.cursor.visible{opacity:1}
.cursor.clicking svg{transform:scale(.84);transition:transform .11s ease}
.halo{position:absolute;left:-4px;top:-4px;width:12px;height:12px;border-radius:50%;background:radial-gradient(circle,rgba(71,118,214,.24) 0%,rgba(71,118,214,0) 70%);opacity:.7}
.ctag{margin-top:13px;padding:1.5px 7px;border-radius:999px;background:rgba(20,23,30,.82);color:rgba(248,250,252,.94);border:.75px solid rgba(255,255,255,.14);font-size:9.5px;font-weight:500;box-shadow:0 2px 8px rgba(15,23,42,.18);white-space:nowrap}
.ripple{position:absolute;width:0;height:0}
.r1{position:absolute;left:-18px;top:-18px;width:36px;height:36px;border-radius:50%;border:1.25px solid rgba(71,118,214,.65);background:rgba(71,118,214,.08);opacity:0}
.ripple.fire .r1{animation:rout .54s cubic-bezier(.16,1,.3,1) forwards}
@keyframes rout{0%{transform:scale(.32);opacity:.85}100%{transform:scale(1.72);opacity:0}}
.key{position:absolute;left:50%;bottom:14px;transform:translateX(-50%) translateY(6px);padding:4px 11px;border-radius:999px;background:rgba(20,23,30,.84);color:#f7f9fc;border:.75px solid rgba(255,255,255,.14);font-size:11px;font-weight:500;display:inline-flex;align-items:center;gap:6px;opacity:0;transition:opacity .18s ease,transform .18s ease;white-space:nowrap}
.key.visible{opacity:1;transform:translateX(-50%) translateY(0)}
.key kbd{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:10.5px;padding:1px 5px;border-radius:4px;background:rgba(255,255,255,.14)}
@media (prefers-reduced-motion:reduce){.mist-glow,.mist-rim{animation:none}.cursor{transition:none}}
</style>
<div class="frame" id="frame">
  <div class="mist-glow" aria-hidden="true"></div>
  <div class="mist-rim" aria-hidden="true"></div>
  <div class="stage">
    <svg class="drag-svg" id="dragSvg" viewBox="0 0 100 100" preserveAspectRatio="none"></svg>
    <div class="ripple" id="ripple"><div class="r1"></div></div>
    <div class="cursor" id="cursor">
      <div class="halo"></div>
      <svg viewBox="0 0 24 24" width="22" height="22" fill="none"><path d="M5.5 3.2L19.2 12.1L12.6 13.7L9.3 19.8L5.5 3.2Z" fill="#1D2433" stroke="#FFFFFF" stroke-width="1.8" stroke-linejoin="round"/></svg>
      <span class="ctag">Veloom</span>
    </div>
    <div class="key" id="keyBadge"></div>
  </div>
</div>
<script>
let lastPtrId = "", lastKeyId = "", keyTimer = null, clickTimer = null;
window.__veloomCuaOverlayUpdate = function(d) {
  const frame = document.getElementById("frame");
  const cursor = document.getElementById("cursor");
  const ripple = document.getElementById("ripple");
  const dragSvg = document.getElementById("dragSvg");
  const keyBadge = document.getElementById("keyBadge");

  const phaseCls = d.phase === "pending_auth" ? "pending" : d.phase === "stopped" ? "stopped" : d.phase === "done" ? "done" : "";
  frame.className = "frame" + (phaseCls ? " " + phaseCls : "");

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
          setTimeout(() => cursor.classList.remove("clicking"), 220);
        }, 120);
      } else if (ptr.gesture && ptr.gesture.kind === "drag" && typeof ptr.normToX === "number" && typeof ptr.normToY === "number") {
        const x1 = (ptr.normX * 100).toFixed(2), y1 = (ptr.normY * 100).toFixed(2);
        const x2 = (ptr.normToX * 100).toFixed(2), y2 = (ptr.normToY * 100).toFixed(2);
        dragSvg.innerHTML = '<line x1="'+x1+'" y1="'+y1+'" x2="'+x2+'" y2="'+y2+'" stroke="rgba(71,118,214,0.72)" stroke-width="0.65" stroke-dasharray="2.2 1.8" stroke-linecap="round"/><circle cx="'+x1+'" cy="'+y1+'" r="1.0" fill="rgba(71,118,214,0.72)"/><circle cx="'+x2+'" cy="'+y2+'" r="1.4" fill="none" stroke="rgba(71,118,214,0.72)" stroke-width="0.65"/>';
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
    // On Linux, Electron cannot reliably exclude overlay windows from screen captures
    // (setContentProtection is unsupported), so skip rendering the desktop highlight overlay.
    if (process.platform === "linux") return;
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
