import type {
  ComputerUseMonitorPhase,
  ComputerUsePendingAuthSummary,
  ComputerUseSessionGrant,
} from "@veloom/shared/ComputerUseTypes.js";
import type { BrowserWindow } from "electron";
import { veloomLogger } from "./VeloomLogger.js";

const KILL_SHORTCUT = "CommandOrControl+Shift+Escape";
const TOP_BAR_WIDTH = 660;
const TOP_BAR_HEIGHT_COLLAPSED = 46;
const TOP_BAR_HEIGHT_EXPANDED = 220;

interface ActiveCuaEntry {
  sessionId: string;
  label: string;
  startedAt: number;
  onKill: () => void | Promise<void>;
}

export interface KillSwitchBarState {
  phase: ComputerUseMonitorPhase;
  label: string;
  sessionGrants: ComputerUseSessionGrant[];
  pendingAuth: ComputerUsePendingAuthSummary | null;
  foregroundActive: boolean;
}

export interface KillSwitchCallbacks {
  onFocusVeloom?: () => void;
  onRevokeGrant?: (appKey: string) => void | Promise<void>;
  isMainWindowFocused?: () => boolean;
}

function buildTopBarHtml(): string {
  const shortcutText = process.platform === "darwin" ? "⌘⇧Esc" : "Ctrl+Shift+Esc";
  const html = `<!doctype html><meta charset="utf-8"><title>Veloom CUA Bar</title><style>
*{box-sizing:border-box;margin:0;padding:0;font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC","Segoe UI",sans-serif}
html,body{background:transparent;overflow:hidden;user-select:none}
.wrap{display:flex;flex-direction:column;align-items:center;gap:6px;padding:4px 8px}
.bar{height:36px;padding:0 7px 0 11px;border-radius:999px;background:rgba(22,24,29,.90);backdrop-filter:blur(18px);-webkit-backdrop-filter:blur(18px);color:#f5f7fa;border:1px solid rgba(255,255,255,.16);box-shadow:0 12px 32px rgba(0,0,0,.34),0 0 0 1px rgba(59,113,235,.22);display:inline-flex;align-items:center;gap:8px;font-size:12px;max-width:640px;white-space:nowrap}
.bar.pending{border-color:rgba(245,158,11,.48);box-shadow:0 12px 32px rgba(0,0,0,.34),0 0 0 1px rgba(245,158,11,.45)}
.bar.stopped{border-color:rgba(242,90,90,.48);box-shadow:0 12px 32px rgba(0,0,0,.34),0 0 0 1px rgba(242,90,90,.36)}
.dot{width:6px;height:6px;border-radius:50%;background:#3b71eb;flex:none;position:relative}
.dot.running::after{content:"";position:absolute;inset:-3px;border-radius:50%;border:1.5px solid #3b71eb;opacity:.55;animation:dotPulse 1.4s ease-out infinite}
.dot.pending{background:#f59e0b}
.dot.pending::after{content:"";position:absolute;inset:-3px;border-radius:50%;border:1.5px solid #f59e0b;opacity:.6;animation:dotPulse 1.4s ease-out infinite}
.dot.stopped{background:#f25a5a}
.dot.done{background:#22c55e}
@keyframes dotPulse{0%{transform:scale(.8);opacity:.7}100%{transform:scale(2);opacity:0}}
.btn-soft{border:1px solid rgba(255,255,255,.15);background:rgba(255,255,255,.08);color:#f5f7fa;font:inherit;font-size:11px;font-weight:500;height:24px;padding:0 9px;border-radius:999px;cursor:pointer;display:inline-flex;align-items:center;gap:5px}
.btn-soft:hover{background:rgba(255,255,255,.16)}
.btn-soft.pending{background:rgba(245,158,11,.18);border-color:rgba(245,158,11,.45);color:#ffd08a}
.sep{width:1px;height:14px;background:rgba(255,255,255,.16);flex:none}
.txt{font-size:11.5px;color:rgba(245,247,250,.85);max-width:190px;overflow:hidden;text-overflow:ellipsis}
.btn-go{border:0;height:24px;padding:0 10px;border-radius:999px;background:#3b71eb;color:#fff;font:inherit;font-size:11px;font-weight:600;cursor:pointer}
.btn-go:hover{background:#2c62db}
.stop{border:0;height:24px;padding:0 10px;border-radius:999px;background:#dc2626;color:#fff;font:inherit;font-size:11px;font-weight:600;cursor:pointer;display:inline-flex;align-items:center;gap:5px}
.stop:hover{background:#b91c1c}
.sq{width:6px;height:6px;border-radius:1.5px;background:#fff;display:inline-block}
.stop kbd{font-family:ui-monospace,Menlo,monospace;font-size:10px;opacity:.85;font-weight:500}
.pop{display:none;width:280px;padding:10px;border-radius:14px;background:rgba(26,28,34,.96);backdrop-filter:blur(18px);-webkit-backdrop-filter:blur(18px);border:1px solid rgba(255,255,255,.15);box-shadow:0 16px 36px rgba(0,0,0,.42);color:#f5f7fa;flex-direction:column;gap:6px}
.pop.open{display:flex}
.pop-head{display:flex;justify-content:space-between;font-size:11px;color:rgba(255,255,255,.62);padding:0 4px 4px;border-bottom:1px solid rgba(255,255,255,.1)}
.g-row{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:5px 6px;border-radius:8px;background:rgba(255,255,255,.06);font-size:12px}
.g-scope{font-size:10px;color:#93c5fd;display:block}
.g-rev{border:1px solid rgba(242,90,90,.35);background:rgba(242,90,90,.15);color:#fca5a5;font:inherit;font-size:10.5px;padding:2px 8px;border-radius:999px;cursor:pointer}
.g-rev:hover{background:#dc2626;color:#fff;border-color:#dc2626}
</style>
<div class="wrap">
  <div class="bar" id="bar">
    <button class="btn-soft" id="backBtn" type="button" style="display:none" onclick="document.title='VELOOM_CUA_FOCUS_'+Date.now()">← 返回 Veloom</button>
    <span class="dot running" id="dot"></span>
    <button class="btn-soft" id="authBtn" type="button" onclick="togglePop()">
      <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 1.8l5 2v4.1c0 3.3-2.1 5.6-5 6.5-2.9-.9-5-3.2-5-6.5V3.8l5-2z"/><path d="M5.8 8.2l1.5 1.5 3-3.2"/></svg>
      <span id="authTxt">桌面操控中</span><span style="opacity:.65;font-size:10px">▾</span>
    </button>
    <span class="sep"></span>
    <span class="txt" id="actTxt">正在操控桌面</span>
    <button class="btn-go" id="goBtn" type="button" style="display:none" onclick="document.title='VELOOM_CUA_FOCUS_'+Date.now()">去审批</button>
    <button class="stop" type="button" onclick="document.title='VELOOM_CUA_KILL_'+Date.now()"><span class="sq"></span><span>紧急停止</span><kbd>${shortcutText}</kbd></button>
  </div>
  <div class="pop" id="pop">
    <div class="pop-head"><span>本会话运行授权（点击可撤销）</span><span id="cntTxt">0</span></div>
    <div id="list"></div>
  </div>
</div>
<script>
let popOpen = false;
function setPopOpen(next){
  if (popOpen === next) return;
  popOpen = next;
  document.getElementById("pop").classList.toggle("open", popOpen);
  document.title = (popOpen ? "VELOOM_CUA_POP_OPEN_" : "VELOOM_CUA_POP_CLOSE_") + Date.now();
}
function togglePop(){
  setPopOpen(!popOpen);
}
window.__veloomCuaBarResetPop = function(){
  popOpen = false;
  document.getElementById("pop").classList.remove("open");
};
document.addEventListener("click", (ev) => {
  if (!popOpen) return;
  const target = ev.target;
  if (target && typeof target.closest === "function" && (target.closest("#bar") || target.closest("#pop"))) return;
  setPopOpen(false);
});
window.__veloomCuaBarUpdate = function(s){
  const bar = document.getElementById("bar");
  const dot = document.getElementById("dot");
  const backBtn = document.getElementById("backBtn");
  const authBtn = document.getElementById("authBtn");
  const authTxt = document.getElementById("authTxt");
  const actTxt = document.getElementById("actTxt");
  const goBtn = document.getElementById("goBtn");
  const list = document.getElementById("list");
  const cntTxt = document.getElementById("cntTxt");

  const isPending = Boolean(s.pendingAuth) || s.phase === "pending_auth";
  bar.className = "bar" + (isPending ? " pending" : s.phase === "stopped" ? " stopped" : "");
  dot.className = "dot" + (isPending ? " pending" : s.phase === "stopped" ? " stopped" : s.phase === "done" ? " done" : " running");
  backBtn.style.display = s.foregroundActive ? "" : "none";
  goBtn.style.display = isPending ? "" : "none";

  const grants = Array.isArray(s.sessionGrants) ? s.sessionGrants : [];
  if (isPending && s.pendingAuth) {
    authBtn.className = "btn-soft pending";
    authTxt.textContent = (s.pendingAuth.highRiskOnceOnly ? "待高危确认：" : "待授权：") + s.pendingAuth.appName;
  } else {
    authBtn.className = "btn-soft";
    const names = grants.map(g => g.appName).slice(0, 3).join(" · ");
    authTxt.textContent = names ? ("已授权：" + names) : "桌面操控授权";
  }
  actTxt.textContent = s.label || "正在操控桌面";
  cntTxt.textContent = grants.length + " 个应用";
  list.textContent = "";
  if (grants.length === 0) {
    const empty = document.createElement("div");
    empty.style.cssText = "font-size:11px;color:rgba(255,255,255,.55);padding:4px";
    empty.textContent = "当前会话暂无持久化应用授权";
    list.appendChild(empty);
  } else {
    for (const g of grants) {
      const row = document.createElement("div");
      row.className = "g-row";
      const meta = document.createElement("div");
      const nameEl = document.createElement("span");
      nameEl.textContent = g.appName;
      const scopeEl = document.createElement("span");
      scopeEl.className = "g-scope";
      scopeEl.textContent = g.scope === "always" ? "始终允许" : g.scope === "once" ? "仅本次允许" : "本会话允许";
      meta.appendChild(nameEl);
      meta.appendChild(scopeEl);
      const rev = document.createElement("button");
      rev.type = "button";
      rev.className = "g-rev";
      rev.textContent = "撤销";
      rev.onclick = () => {
        document.title = "VELOOM_CUA_REVOKE_" + encodeURIComponent(g.appKey) + "_" + Date.now();
      };
      row.appendChild(meta);
      row.appendChild(rev);
      list.appendChild(row);
    }
  }
};
</script>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

export class ComputerUseKillSwitch {
  private readonly active = new Map<string, ActiveCuaEntry>();
  private overlay: BrowserWindow | null = null;
  private overlayLoaded = false;
  private popoverOpen = false;
  private inAppOverlayVisible = false;
  private shortcutRegistered = false;
  private readonly killListeners = new Set<(reason: string) => void>();
  private callbacks: KillSwitchCallbacks = {};
  private barState: KillSwitchBarState = {
    phase: "idle",
    label: "正在操控桌面",
    sessionGrants: [],
    pendingAuth: null,
    foregroundActive: false,
  };

  setCallbacks(callbacks: KillSwitchCallbacks): void {
    this.callbacks = callbacks;
  }

  isActive(): boolean {
    return this.active.size > 0;
  }

  onKill(listener: (reason: string) => void): () => void {
    this.killListeners.add(listener);
    return () => this.killListeners.delete(listener);
  }

  setInAppOverlayVisible(visible: boolean): void {
    this.inAppOverlayVisible = visible;
    this.reconcileOverlayVisibility();
  }

  isInAppOverlayVisible(): boolean {
    return this.inAppOverlayVisible;
  }

  updateBarState(next: Partial<KillSwitchBarState>): void {
    this.barState = { ...this.barState, ...next };
    this.reconcileOverlayVisibility();
    this.pushBarState();
  }

  startActivity(sessionId: string, label: string, onKill: () => void | Promise<void>): void {
    this.active.set(sessionId, {
      sessionId,
      label: label || "正在操控桌面",
      startedAt: Date.now(),
      onKill,
    });
    this.barState = {
      ...this.barState,
      phase: this.barState.pendingAuth ? "pending_auth" : "running",
      label: label || "正在操控桌面",
    };
    this.ensureShortcut();
    this.reconcileOverlayVisibility();
    this.pushBarState();
  }

  endActivity(sessionId: string): void {
    this.active.delete(sessionId);
    if (this.active.size === 0) {
      this.releaseShortcut();
      this.barState = {
        ...this.barState,
        phase: "idle",
        pendingAuth: null,
      };
      this.popoverOpen = false;
      if (!this.barState.foregroundActive) {
        this.hideOverlay();
      } else {
        this.pushBarState();
      }
    } else {
      const next = this.active.values().next().value;
      if (next) {
        this.barState = { ...this.barState, label: next.label };
        this.pushBarState();
      }
    }
  }

  async trigger(reason: "hotkey" | "overlay" | "ipc" = "hotkey"): Promise<number> {
    const entries = [...this.active.values()];
    this.active.clear();
    this.releaseShortcut();
    this.popoverOpen = false;
    this.barState = {
      ...this.barState,
      phase: "stopped",
      pendingAuth: null,
      foregroundActive: false,
      label: "已触发紧急停止",
    };
    this.hideOverlay();
    veloomLogger.warn("computer-use-kill-switch", "已触发桌面操控紧急停止", {
      reason,
      abortedSessions: entries.map((e) => e.sessionId),
      count: entries.length,
    });
    for (const listener of this.killListeners) {
      try {
        listener(reason);
      } catch {
        // ignore listener errors
      }
    }
    await Promise.all(
      entries.map(async (entry) => {
        try {
          await entry.onKill();
        } catch {
          // ignore individual cleanup errors
        }
      })
    );
    return entries.length;
  }

  dispose(): void {
    this.active.clear();
    this.releaseShortcut();
    if (this.overlay && !this.overlay.isDestroyed()) {
      this.overlay.destroy();
    }
    this.overlay = null;
    this.overlayLoaded = false;
  }

  private shouldShowTopBar(): boolean {
    // Keep the top run-authorization & emergency-stop bar visible throughout active CUA execution,
    // pending approvals, and foreground highlight mode, then hide cleanly once finished.
    return this.active.size > 0 || Boolean(this.barState.pendingAuth) || this.barState.foregroundActive;
  }

  private reconcileOverlayVisibility(): void {
    if (this.shouldShowTopBar()) {
      this.showOverlay();
    } else {
      this.hideOverlay();
    }
  }

  private ensureShortcut(): void {
    if (this.shortcutRegistered) return;
    void import("electron")
      .then(({ globalShortcut }) => {
        if (this.active.size === 0 || this.shortcutRegistered) return;
        this.shortcutRegistered = globalShortcut.register(KILL_SHORTCUT, () => {
          void this.trigger("hotkey");
        });
      })
      .catch(() => {
        this.shortcutRegistered = false;
      });
  }

  private releaseShortcut(): void {
    if (!this.shortcutRegistered) return;
    this.shortcutRegistered = false;
    void import("electron")
      .then(({ globalShortcut }) => {
        globalShortcut.unregister(KILL_SHORTCUT);
      })
      .catch(() => {
        // ignore during shutdown
      });
  }

  private showOverlay(): void {
    void import("electron")
      .then(({ BrowserWindow: ElectronWindow, screen }) => {
        if (!this.shouldShowTopBar()) return;
        const height = this.popoverOpen ? TOP_BAR_HEIGHT_EXPANDED : TOP_BAR_HEIGHT_COLLAPSED;
        if (!this.overlay || this.overlay.isDestroyed()) {
          this.overlayLoaded = false;
          const win = new ElectronWindow({
            width: TOP_BAR_WIDTH,
            height,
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
            },
          });
          win.setContentProtection(true);
          if (process.platform === "darwin") {
            win.setAlwaysOnTop(true, "screen-saver");
            win.setVisibleOnAllWorkspaces(true, {
              visibleOnFullScreen: true,
              skipTransformProcessType: true,
            });
          }
          win.webContents.once("did-finish-load", () => {
            this.overlayLoaded = true;
            this.pushBarState();
          });
          win.webContents.on("page-title-updated", (_event, title) => {
            if (title.startsWith("VELOOM_CUA_KILL_")) {
              void this.trigger("overlay");
            } else if (title.startsWith("VELOOM_CUA_FOCUS_")) {
              this.callbacks.onFocusVeloom?.();
            } else if (title.startsWith("VELOOM_CUA_POP_OPEN_")) {
              this.popoverOpen = true;
              this.positionOverlay(screen);
            } else if (title.startsWith("VELOOM_CUA_POP_CLOSE_")) {
              this.popoverOpen = false;
              this.positionOverlay(screen);
            } else if (title.startsWith("VELOOM_CUA_REVOKE_")) {
              const body = title.slice("VELOOM_CUA_REVOKE_".length);
              const lastUnderscore = body.lastIndexOf("_");
              const encodedKey = lastUnderscore > 0 ? body.slice(0, lastUnderscore) : body;
              try {
                const appKey = decodeURIComponent(encodedKey);
                if (appKey) void this.callbacks.onRevokeGrant?.(appKey);
              } catch {
                // ignore malformed title token
              }
            }
          });
          win.on("closed", () => {
            if (this.overlay === win) {
              this.overlay = null;
              this.overlayLoaded = false;
            }
          });
          this.overlay = win;
          void win.loadURL(buildTopBarHtml());
        }
        this.positionOverlay(screen);
        this.overlay.showInactive();
        this.pushBarState();
      })
      .catch(() => {
        // Headless / test environments without display server skip overlay silently.
      });
  }

  private positionOverlay(screen: typeof import("electron").screen): void {
    if (!this.overlay || this.overlay.isDestroyed()) return;
    const { workArea } = screen.getPrimaryDisplay();
    const grantRows = Math.max(1, this.barState.sessionGrants.length);
    const expandedHeight = Math.min(280, Math.max(TOP_BAR_HEIGHT_EXPANDED, 108 + grantRows * 46));
    const height = this.popoverOpen ? expandedHeight : TOP_BAR_HEIGHT_COLLAPSED;
    const x = Math.round(workArea.x + Math.max(0, (workArea.width - TOP_BAR_WIDTH) / 2));
    const y = Math.round(workArea.y + 8);
    this.overlay.setBounds({ x, y, width: TOP_BAR_WIDTH, height }, false);
  }

  private pushBarState(): void {
    if (!this.overlay || this.overlay.isDestroyed() || !this.overlayLoaded) return;
    const json = JSON.stringify(this.barState);
    void this.overlay.webContents
      .executeJavaScript(`window.__veloomCuaBarUpdate && window.__veloomCuaBarUpdate(${json});`, true)
      .catch(() => {});
  }

  private hideOverlay(): void {
    this.popoverOpen = false;
    if (this.overlay && !this.overlay.isDestroyed()) {
      if (this.overlayLoaded) {
        void this.overlay.webContents
          .executeJavaScript("window.__veloomCuaBarResetPop && window.__veloomCuaBarResetPop();", true)
          .catch(() => {});
      }
      this.overlay.hide();
    }
  }
}
