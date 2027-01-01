import type {
  ComputerUseMonitorPhase,
  ComputerUsePendingAuthSummary,
  ComputerUseSessionGrant,
} from "@veloom/shared/ComputerUseTypes.js";
import type { BrowserWindow } from "electron";
import { veloomLogger } from "./VeloomLogger.js";

export interface KillShortcutCandidate {
  accelerator: string;
  display: string;
}

export function getKillShortcutCandidates(
  platform: NodeJS.Platform = process.platform
): readonly KillShortcutCandidate[] {
  if (platform === "darwin") {
    return [{ accelerator: "CommandOrControl+Shift+Escape", display: "⌘⇧Esc" }];
  }
  // On Windows Ctrl+Shift+Esc is OS-reserved for Task Manager; on KDE Plasma it collides with
  // System Activity. Use non-reserved accelerators with deterministic fallbacks.
  return [
    { accelerator: "CommandOrControl+Alt+Escape", display: "Ctrl+Alt+Esc" },
    { accelerator: "Control+Shift+Pause", display: "Ctrl+Shift+Pause" },
    { accelerator: "Alt+Shift+Escape", display: "Alt+Shift+Esc" },
  ];
}

export function getDefaultKillShortcutInfo(platform: NodeJS.Platform = process.platform): {
  shortcut: string;
  displayShortcut: string;
} {
  const first = getKillShortcutCandidates(platform)[0]!;
  return { shortcut: first.accelerator, displayShortcut: first.display };
}

const TOP_BAR_WIDTH = 660;
const TOP_BAR_HEIGHT_COLLAPSED = 46;
const TOP_BAR_HEIGHT_EXPANDED = 220;
const DEFAULT_IDLE_GRACE_MS = 7_000;
const DEFAULT_DONE_HOLD_MS = 1_500;

export interface ComputerUseKillSwitchOptions {
  /** Grace window after a non-turn-bound CUA call ends before hiding the top bar. */
  idleGraceMs?: number;
  /** Brief "done" dwell after a CUA turn finishes before hiding the top bar. */
  doneHoldMs?: number;
}

export interface StartActivityOptions {
  /** True when the CUA call belongs to an active Veloom conversation turn / Loomi run. */
  turnBound?: boolean;
  /** Session keys tracked in MainRuntime.activeTurns that should release this entry on turn end. */
  turnSessionIds?: readonly string[];
}

interface ActiveCuaEntry {
  sessionId: string;
  turnSessionIds: Set<string>;
  turnBound: boolean;
  inFlightCount: number;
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
  killShortcutDisplay?: string;
  killShortcutRegistered?: boolean;
}

export interface KillSwitchCallbacks {
  onFocusVeloom?: () => void;
  onRevokeGrant?: (appKey: string) => void | Promise<void>;
  isMainWindowFocused?: () => boolean;
}

function buildTopBarHtml(): string {
  const shortcutText = getDefaultKillShortcutInfo(process.platform).displayShortcut;
  const html = `<!doctype html><meta charset="utf-8"><title>Veloom CUA Bar</title><style>
*{box-sizing:border-box;margin:0;padding:0;font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC","Segoe UI",sans-serif}
html,body{background:transparent;overflow:hidden;user-select:none}
.wrap{display:flex;flex-direction:column;align-items:center;gap:6px;padding:4px 8px}
.bar{height:36px;padding:0 7px 0 11px;border-radius:999px;background:rgba(22,24,29,.90);backdrop-filter:blur(18px);-webkit-backdrop-filter:blur(18px);color:#f5f7fa;border:1px solid rgba(255,255,255,.16);box-shadow:0 12px 32px rgba(0,0,0,.34),0 0 0 1px rgba(59,113,235,.22);display:inline-flex;align-items:center;gap:8px;font-size:12px;max-width:640px;white-space:nowrap}
.bar.pending{border-color:rgba(245,158,11,.48);box-shadow:0 12px 32px rgba(0,0,0,.34),0 0 0 1px rgba(245,158,11,.45)}
.bar.stopped{border-color:rgba(242,90,90,.48);box-shadow:0 12px 32px rgba(0,0,0,.34),0 0 0 1px rgba(242,90,90,.36)}
.dot{width:6px;height:6px;border-radius:50%;background:#3b71eb;flex:none}
.dot.running{animation:dotBlink 1.2s ease-in-out infinite}
.dot.pending{background:#f59e0b;animation:dotBlink 1.2s ease-in-out infinite}
.dot.stopped{background:#f25a5a}
.dot.done{background:#22c55e}
@keyframes dotBlink{0%,100%{opacity:1}50%{opacity:.22}}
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
.pop{display:none;width:280px;padding:8px;border-radius:16px;background:rgba(26,28,34,.96);backdrop-filter:blur(18px);-webkit-backdrop-filter:blur(18px);border:1px solid rgba(255,255,255,.15);box-shadow:0 16px 36px rgba(0,0,0,.42);color:#f5f7fa;flex-direction:column;gap:6px}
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
    <button class="stop" type="button" onclick="document.title='VELOOM_CUA_KILL_'+Date.now()"><span class="sq"></span><span>紧急停止</span><kbd id="killKbd">${shortcutText}</kbd></button>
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
  const killKbd = document.getElementById("killKbd");
  const list = document.getElementById("list");
  const cntTxt = document.getElementById("cntTxt");

  if (killKbd) {
    killKbd.textContent = s.killShortcutRegistered === false
      ? "热键不可用"
      : (s.killShortcutDisplay || "${shortcutText}");
  }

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
  private readonly idleGraceMs: number;
  private readonly doneHoldMs: number;
  private overlay: BrowserWindow | null = null;
  private overlayLoaded = false;
  private popoverOpen = false;
  private pendingHideOnPopoverClose = false;
  private inAppOverlayVisible = false;
  private shortcutRegistered = false;
  private shortcutAttempted = false;
  private activeShortcut: string | null = null;
  private activeShortcutDisplay = getDefaultKillShortcutInfo(process.platform).displayShortcut;
  private idleGraceTimer: ReturnType<typeof setTimeout> | null = null;
  private doneHoldTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private readonly killListeners = new Set<(reason: string) => void>();
  private callbacks: KillSwitchCallbacks = {};
  private barState: KillSwitchBarState = {
    phase: "idle",
    label: "正在操控桌面",
    sessionGrants: [],
    pendingAuth: null,
    foregroundActive: false,
    killShortcutDisplay: getDefaultKillShortcutInfo(process.platform).displayShortcut,
    killShortcutRegistered: true,
  };

  constructor(options?: ComputerUseKillSwitchOptions) {
    this.idleGraceMs = Math.max(0, options?.idleGraceMs ?? DEFAULT_IDLE_GRACE_MS);
    this.doneHoldMs = Math.max(0, options?.doneHoldMs ?? DEFAULT_DONE_HOLD_MS);
  }

  setCallbacks(callbacks: KillSwitchCallbacks): void {
    this.callbacks = callbacks;
  }

  isActive(): boolean {
    return this.active.size > 0;
  }

  isBarVisibleIntended(): boolean {
    return this.shouldShowTopBar();
  }

  getBarState(): Readonly<KillSwitchBarState> {
    return this.barState;
  }

  getShortcutStatus(): { shortcut: string; displayShortcut: string; registered: boolean } {
    const def = getDefaultKillShortcutInfo(process.platform);
    return {
      shortcut: this.activeShortcut ?? def.shortcut,
      displayShortcut: this.activeShortcutDisplay || def.displayShortcut,
      // Report true before first registration attempt so idle UI doesn't falsely warn.
      registered: this.shortcutAttempted ? this.shortcutRegistered : true,
    };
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

  setPopoverOpenState(open: boolean): void {
    this.popoverOpen = open;
    if (!open && this.pendingHideOnPopoverClose) {
      this.pendingHideOnPopoverClose = false;
      if (!this.shouldShowTopBar()) {
        this.barState = { ...this.barState, phase: "idle" };
        this.hideOverlay();
        return;
      }
    }
    this.repositionIfOpen();
  }

  updateBarState(next: Partial<KillSwitchBarState>): void {
    this.barState = { ...this.barState, ...next };
    this.reconcileOverlayVisibility();
    this.pushBarState();
  }

  startActivity(
    sessionId: string,
    label: string,
    onKill: () => void | Promise<void>,
    options?: StartActivityOptions
  ): void {
    this.clearLifecycleTimers();
    this.pendingHideOnPopoverClose = false;
    const existing = this.active.get(sessionId);
    const nextLabel = label || existing?.label || "正在操控桌面";
    if (existing) {
      existing.inFlightCount += 1;
      existing.label = nextLabel;
      existing.onKill = onKill;
      if (options?.turnBound) existing.turnBound = true;
      for (const tid of options?.turnSessionIds ?? []) {
        if (tid) existing.turnSessionIds.add(tid);
      }
    } else {
      const turnSessionIds = new Set<string>([sessionId]);
      for (const tid of options?.turnSessionIds ?? []) {
        if (tid) turnSessionIds.add(tid);
      }
      this.active.set(sessionId, {
        sessionId,
        turnSessionIds,
        turnBound: Boolean(options?.turnBound),
        inFlightCount: 1,
        label: nextLabel,
        startedAt: Date.now(),
        onKill,
      });
    }
    this.barState = {
      ...this.barState,
      phase: this.barState.pendingAuth ? "pending_auth" : "running",
      label: nextLabel,
    };
    this.ensureShortcut();
    this.reconcileOverlayVisibility();
    this.pushBarState();
  }

  endActivity(sessionId: string): void {
    const entry = this.active.get(sessionId);
    if (!entry) return;
    entry.inFlightCount = Math.max(0, entry.inFlightCount - 1);
    if (entry.inFlightCount > 0) return;

    if (entry.turnBound) {
      // Keep the top bar & global kill-switch armed throughout the active turn so
      // multi-step CUA calls never flicker or drop emergency-stop protection between steps.
      const anyInFlight = [...this.active.values()].some((e) => e.inFlightCount > 0);
      if (!anyInFlight && !this.barState.pendingAuth && this.barState.phase === "running") {
        this.barState = { ...this.barState, label: "思考下一步…" };
        this.pushBarState();
      }
      return;
    }

    // Non-turn-bound fallback (e.g. standalone/external CLI): hold briefly across fast steps.
    this.scheduleIdleGrace();
  }

  onTurnEnded(sessionId: string): void {
    let removed = false;
    for (const [key, entry] of this.active) {
      if (key === sessionId || entry.turnSessionIds.has(sessionId)) {
        this.active.delete(key);
        removed = true;
      }
    }
    if (!removed) return;

    if (this.active.size > 0) {
      const next = this.active.values().next().value;
      if (next) {
        this.barState = { ...this.barState, label: next.label };
        this.pushBarState();
      }
      const allNonTurnIdle = [...this.active.values()].every((e) => !e.turnBound && e.inFlightCount === 0);
      if (allNonTurnIdle) this.scheduleIdleGrace();
      return;
    }

    this.finishAllActive("turn_end");
  }

  async trigger(reason: "hotkey" | "overlay" | "ipc" = "hotkey"): Promise<number> {
    const entries = [...this.active.values()];
    this.clearLifecycleTimers();
    this.pendingHideOnPopoverClose = false;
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
    this.disposed = true;
    this.clearLifecycleTimers();
    this.pendingHideOnPopoverClose = false;
    this.popoverOpen = false;
    this.active.clear();
    this.barState = {
      ...this.barState,
      phase: "idle",
      pendingAuth: null,
      foregroundActive: false,
    };
    this.releaseShortcut();
    if (this.overlay && !this.overlay.isDestroyed()) {
      this.overlay.destroy();
    }
    this.overlay = null;
    this.overlayLoaded = false;
  }

  private clearLifecycleTimers(): void {
    if (this.idleGraceTimer) {
      clearTimeout(this.idleGraceTimer);
      this.idleGraceTimer = null;
    }
    if (this.doneHoldTimer) {
      clearTimeout(this.doneHoldTimer);
      this.doneHoldTimer = null;
    }
  }

  private scheduleIdleGrace(): void {
    if (this.idleGraceTimer) clearTimeout(this.idleGraceTimer);
    if (this.idleGraceMs <= 0) {
      this.flushIdleGraceExpired();
      return;
    }
    this.idleGraceTimer = setTimeout(() => {
      this.idleGraceTimer = null;
      this.flushIdleGraceExpired();
    }, this.idleGraceMs);
    this.idleGraceTimer.unref?.();
  }

  private flushIdleGraceExpired(): void {
    let removed = false;
    for (const [key, entry] of this.active) {
      if (!entry.turnBound && entry.inFlightCount === 0) {
        this.active.delete(key);
        removed = true;
      }
    }
    if (!removed) return;
    if (this.active.size === 0) {
      this.finishAllActive("idle_grace");
    }
  }

  private finishAllActive(reason: "turn_end" | "idle_grace"): void {
    if (this.idleGraceTimer) {
      clearTimeout(this.idleGraceTimer);
      this.idleGraceTimer = null;
    }
    this.releaseShortcut();
    if (this.barState.phase === "stopped") {
      this.hideOverlay();
      return;
    }
    const holdMs = reason === "turn_end" ? this.doneHoldMs : 0;
    if (holdMs > 0) {
      this.barState = {
        ...this.barState,
        phase: "done",
        pendingAuth: null,
        label: "桌面操控已完成",
      };
      this.pushBarState();
      if (this.doneHoldTimer) clearTimeout(this.doneHoldTimer);
      this.doneHoldTimer = setTimeout(() => {
        this.doneHoldTimer = null;
        this.finalizeHideAfterCompletion();
      }, holdMs);
      this.doneHoldTimer.unref?.();
      return;
    }
    this.finalizeHideAfterCompletion();
  }

  private finalizeHideAfterCompletion(): void {
    if (this.active.size > 0 || this.barState.pendingAuth) return;
    if (this.barState.foregroundActive) {
      this.barState = { ...this.barState, phase: "done" };
      this.pushBarState();
      return;
    }
    if (this.popoverOpen) {
      this.pendingHideOnPopoverClose = true;
      this.barState = { ...this.barState, phase: "done" };
      this.pushBarState();
      return;
    }
    this.barState = { ...this.barState, phase: "idle", pendingAuth: null };
    this.hideOverlay();
  }

  private shouldShowTopBar(): boolean {
    if (this.disposed) return false;
    // When Veloom is focused and its in-app PiP monitor is visible (without urgent auth/foreground/popover),
    // avoid showing duplicate floating top-bar chrome directly over the app.
    if (
      this.inAppOverlayVisible &&
      this.callbacks.isMainWindowFocused?.() &&
      !this.barState.foregroundActive &&
      !this.barState.pendingAuth &&
      !this.popoverOpen
    ) {
      return false;
    }
    // Keep the top run-authorization & emergency-stop bar visible throughout active CUA turns,
    // idle grace windows, pending approvals, brief completion dwell, open grant popovers,
    // and foreground highlight mode, then hide cleanly once finished.
    return (
      this.active.size > 0 ||
      Boolean(this.barState.pendingAuth) ||
      this.barState.foregroundActive ||
      this.doneHoldTimer !== null ||
      (this.popoverOpen && this.pendingHideOnPopoverClose)
    );
  }

  private repositionIfOpen(): void {
    if (this.disposed || !this.overlay || this.overlay.isDestroyed()) return;
    void import("electron")
      .then(({ screen }) => {
        if (!this.disposed) this.positionOverlay(screen);
      })
      .catch(() => {});
  }

  private reconcileOverlayVisibility(): void {
    if (this.shouldShowTopBar()) {
      this.showOverlay();
    } else {
      this.hideOverlay();
    }
  }

  private ensureShortcut(): void {
    if (this.disposed || this.shortcutRegistered) return;
    void import("electron")
      .then(({ globalShortcut }) => {
        if (this.disposed || this.active.size === 0 || this.shortcutRegistered) return;
        this.shortcutAttempted = true;
        const candidates = getKillShortcutCandidates(process.platform);
        for (const candidate of candidates) {
          try {
            const ok = globalShortcut.register(candidate.accelerator, () => {
              void this.trigger("hotkey");
            });
            if (ok) {
              this.shortcutRegistered = true;
              this.activeShortcut = candidate.accelerator;
              this.activeShortcutDisplay = candidate.display;
              this.barState = {
                ...this.barState,
                killShortcutDisplay: candidate.display,
                killShortcutRegistered: true,
              };
              this.pushBarState();
              return;
            }
          } catch {
            // Try next fallback accelerator.
          }
        }
        this.shortcutRegistered = false;
        this.activeShortcut = null;
        this.activeShortcutDisplay = candidates[0]!.display;
        this.barState = {
          ...this.barState,
          killShortcutDisplay: this.activeShortcutDisplay,
          killShortcutRegistered: false,
        };
        this.pushBarState();
        veloomLogger.warn("computer-use-kill-switch", "全局紧急停止热键注册失败，请使用界面停止按钮", {
          platform: process.platform,
          tried: candidates.map((c) => c.accelerator),
        });
      })
      .catch(() => {
        this.shortcutAttempted = true;
        this.shortcutRegistered = false;
        this.activeShortcut = null;
        this.barState = {
          ...this.barState,
          killShortcutRegistered: false,
        };
        this.pushBarState();
      });
  }

  private releaseShortcut(): void {
    const accelerator = this.activeShortcut;
    if (!this.shortcutRegistered && !accelerator) return;
    this.shortcutRegistered = false;
    this.activeShortcut = null;
    if (!accelerator) return;
    void import("electron")
      .then(({ globalShortcut }) => {
        globalShortcut.unregister(accelerator);
      })
      .catch(() => {
        // ignore during shutdown
      });
  }

  private showOverlay(): void {
    if (this.disposed) return;
    void import("electron")
      .then(({ BrowserWindow: ElectronWindow, screen }) => {
        if (this.disposed || !this.shouldShowTopBar()) return;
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
              navigateOnDragDrop: false,
            },
          });
          win.webContents.on("will-navigate", (e) => e.preventDefault());
          win.webContents.on("will-attach-webview", (e) => e.preventDefault());
          win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
          if (process.platform !== "linux") {
            win.setContentProtection(true);
          }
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
              this.setPopoverOpenState(true);
            } else if (title.startsWith("VELOOM_CUA_POP_CLOSE_")) {
              this.setPopoverOpenState(false);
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
