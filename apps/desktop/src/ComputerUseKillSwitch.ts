import type { BrowserWindow } from "electron";
import { veloomLogger } from "./VeloomLogger.js";

const KILL_SHORTCUT = "CommandOrControl+Shift+Escape";

interface ActiveCuaEntry {
  sessionId: string;
  label: string;
  startedAt: number;
  onKill: () => void | Promise<void>;
}

function buildOverlayDataUrl(label: string): string {
  const safeLabel = label.replace(/[<>&"']/g, "");
  const shortcutText = process.platform === "darwin" ? "⌘⇧Esc" : "Ctrl+Shift+Esc";
  const html = `<!doctype html><meta charset="utf-8"><title>Veloom CUA</title><style>
*{box-sizing:border-box;margin:0;padding:0;font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","Segoe UI",sans-serif}
html,body{background:transparent;overflow:hidden;user-select:none}
.pill{display:flex;align-items:center;justify-content:space-between;gap:10px;height:38px;padding:0 10px 0 14px;border-radius:999px;background:rgba(20,23,28,0.92);color:#f5f7fa;border:1px solid rgba(255,255,255,0.14);box-shadow:0 6px 20px rgba(0,0,0,0.28)}
.dot{width:8px;height:8px;border-radius:50%;background:#34d399;flex:none}
.txt{font-size:12px;font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:145px}
.stop{border:0;height:26px;padding:0 10px;border-radius:999px;background:#dc2626;color:#fff;font-size:11px;font-weight:600;cursor:pointer;white-space:nowrap}
.stop:hover{background:#b91c1c}
</style><div class="pill"><span class="dot"></span><span class="txt">${safeLabel || "正在操控桌面"}</span><button class="stop" type="button" onclick="document.title='VELOOM_CUA_KILL_'+Date.now()">紧急停止 (${shortcutText})</button></div>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

export class ComputerUseKillSwitch {
  private readonly active = new Map<string, ActiveCuaEntry>();
  private overlay: BrowserWindow | null = null;
  private shortcutRegistered = false;
  private readonly killListeners = new Set<(reason: string) => void>();

  isActive(): boolean {
    return this.active.size > 0;
  }

  onKill(listener: (reason: string) => void): () => void {
    this.killListeners.add(listener);
    return () => this.killListeners.delete(listener);
  }

  startActivity(sessionId: string, label: string, onKill: () => void | Promise<void>): void {
    this.active.set(sessionId, {
      sessionId,
      label: label || "正在操控桌面",
      startedAt: Date.now(),
      onKill,
    });
    this.ensureShortcut();
    this.showOverlay(label || "正在操控桌面");
  }

  endActivity(sessionId: string): void {
    this.active.delete(sessionId);
    if (this.active.size === 0) {
      this.releaseShortcut();
      this.hideOverlay();
    } else {
      const next = this.active.values().next().value;
      if (next) this.showOverlay(next.label);
    }
  }

  async trigger(reason: "hotkey" | "overlay" | "ipc" = "hotkey"): Promise<number> {
    const entries = [...this.active.values()];
    this.active.clear();
    this.releaseShortcut();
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

  private showOverlay(label: string): void {
    void import("electron")
      .then(({ BrowserWindow: ElectronWindow, screen }) => {
        if (this.active.size === 0) return;
        if (!this.overlay || this.overlay.isDestroyed()) {
          const win = new ElectronWindow({
            width: 320,
            height: 44,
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
          if (process.platform === "darwin") {
            win.setAlwaysOnTop(true, "screen-saver");
            win.setVisibleOnAllWorkspaces(true, {
              visibleOnFullScreen: true,
              skipTransformProcessType: true,
            });
          }
          win.webContents.on("page-title-updated", (_event, title) => {
            if (title.startsWith("VELOOM_CUA_KILL_")) {
              void this.trigger("overlay");
            }
          });
          win.on("closed", () => {
            if (this.overlay === win) this.overlay = null;
          });
          this.overlay = win;
        }
        const { workArea } = screen.getPrimaryDisplay();
        const x = Math.round(workArea.x + Math.max(0, (workArea.width - 320) / 2));
        const y = Math.round(workArea.y + 10);
        this.overlay.setBounds({ x, y, width: 320, height: 44 }, false);
        void this.overlay.loadURL(buildOverlayDataUrl(label));
        this.overlay.showInactive();
      })
      .catch(() => {
        // Headless / test environments without display server skip overlay silently.
      });
  }

  private hideOverlay(): void {
    if (this.overlay && !this.overlay.isDestroyed()) {
      this.overlay.hide();
    }
  }
}
