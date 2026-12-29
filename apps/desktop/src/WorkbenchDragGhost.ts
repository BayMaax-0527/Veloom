import type { WorkbenchScreenPoint } from "@veloom/shared/WorkbenchWindowTypes.js";
import * as electron from "electron";
import type { BrowserWindow } from "electron";
import { veloomLogger } from "./VeloomLogger.js";

const GHOST_WIDTH = 276;
const GHOST_HEIGHT = 48;
const GHOST_CURSOR_OFFSET_X = 14;
const GHOST_CURSOR_OFFSET_Y = 14;

export type WorkbenchDragGhostVariant = "new" | "merge" | "dock" | "move" | "cross_project" | "limit";

export interface WorkbenchDragGhostState {
  label: string;
  hint: string;
  tone: "default" | "accent" | "warning";
  dark: boolean;
  variant?: WorkbenchDragGhostVariant;
  variantHints?: Partial<Record<WorkbenchDragGhostVariant, string>>;
}

export interface WorkbenchDragGhostController {
  show: (cursor: WorkbenchScreenPoint, state: WorkbenchDragGhostState) => void;
  update: (cursor: WorkbenchScreenPoint, state: WorkbenchDragGhostState) => void;
  hide: () => void;
  dispose: () => void;
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function resolveGhostColors(dark: boolean, tone: WorkbenchDragGhostState["tone"]) {
  const bg = dark ? "rgba(28, 29, 34, 0.94)" : "rgba(255, 255, 255, 0.96)";
  const fg = dark ? "#f4f4f6" : "#18181b";
  const muted = dark ? "#a1a1aa" : "#52525b";
  const border =
    tone === "accent"
      ? "#3b82f6"
      : tone === "warning"
        ? "#f59e0b"
        : dark
          ? "rgba(255, 255, 255, 0.16)"
          : "rgba(24, 24, 27, 0.14)";
  const badgeBg =
    tone === "accent"
      ? "rgba(59, 130, 246, 0.16)"
      : tone === "warning"
        ? "rgba(245, 158, 11, 0.16)"
        : dark
          ? "rgba(255, 255, 255, 0.08)"
          : "rgba(24, 24, 27, 0.06)";
  const badgeFg = tone === "accent" ? "#3b82f6" : tone === "warning" ? "#d97706" : muted;
  return { bg, fg, border, badgeBg, badgeFg };
}

export function buildGhostOverlayHtml(state: WorkbenchDragGhostState): string {
  const safeLabel = escapeHtml(state.label.slice(0, 48));
  const safeHint = escapeHtml(state.hint.slice(0, 64));
  const { bg, fg, border, badgeBg, badgeFg } = resolveGhostColors(state.dark, state.tone);
  return `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;padding:0;background:transparent;overflow:hidden;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;user-select:none;}
.pill{box-sizing:border-box;display:flex;align-items:center;justify-content:space-between;gap:8px;height:40px;margin:4px;padding:0 12px;border-radius:10px;background:${bg};color:${fg};border:1.5px solid ${border};box-shadow:0 8px 20px rgba(0,0,0,0.18);}
.title{font-size:12px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:128px;}
.hint{font-size:11px;font-weight:500;padding:2px 7px;border-radius:6px;background:${badgeBg};color:${badgeFg};white-space:nowrap;flex-shrink:0;}
</style></head><body><div class="pill"><span class="title">${safeLabel}</span><span class="hint">${safeHint}</span></div></body></html>`;
}

function buildMultiVariantGhostHtml(state: WorkbenchDragGhostState): string {
  const safeLabel = escapeHtml(state.label.slice(0, 48));
  const def = resolveGhostColors(state.dark, "default");
  const acc = resolveGhostColors(state.dark, "accent");
  const warn = resolveGhostColors(state.dark, "warning");
  const variants: WorkbenchDragGhostVariant[] = ["new", "merge", "dock", "move", "cross_project", "limit"];
  const spans = variants
    .map((v) => {
      const text = state.variantHints?.[v] ?? (v === state.variant ? state.hint : "");
      const toneClass =
        v === "merge" || v === "dock"
          ? "t-accent"
          : v === "cross_project" || v === "limit"
            ? "t-warning"
            : "t-default";
      return `<span class="hint ${toneClass}" data-v="${v}">${escapeHtml(text.slice(0, 64))}</span>`;
    })
    .join("");
  return `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;padding:0;background:transparent;overflow:hidden;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;user-select:none;}
.pill{box-sizing:border-box;display:flex;align-items:center;justify-content:space-between;gap:8px;height:40px;margin:4px;padding:0 12px;border-radius:10px;background:${def.bg};color:${def.fg};border:1.5px solid ${def.border};box-shadow:0 8px 20px rgba(0,0,0,0.18);}
.title{font-size:12px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:128px;}
.hint{display:none;font-size:11px;font-weight:500;padding:2px 7px;border-radius:6px;white-space:nowrap;flex-shrink:0;}
.t-default{background:${def.badgeBg};color:${def.badgeFg};}
.t-accent{background:${acc.badgeBg};color:${acc.badgeFg};}
.t-warning{background:${warn.badgeBg};color:${warn.badgeFg};}
</style></head><body><div class="pill"><span class="title">${safeLabel}</span>${spans}</div></body></html>`;
}

function buildVariantToggleCss(
  dark: boolean,
  tone: WorkbenchDragGhostState["tone"],
  variant: WorkbenchDragGhostVariant
): string {
  const { border } = resolveGhostColors(dark, tone);
  return `.pill{border-color:${border}!important;}.hint[data-v="${variant}"]{display:inline-block!important;}`;
}

function isHeadlessDragEnv(): boolean {
  return (
    process.env.VELOOM_HEADLESS === "1" ||
    (process.env.VELOOM_SMOKE_TEST === "1" && process.env.VELOOM_INTERACTIVE_SMOKE !== "1")
  );
}

export class ElectronDragGhostOverlay implements WorkbenchDragGhostController {
  private win: BrowserWindow | null = null;
  private loadedBaseKey = "";
  private activeVariantKey = "";
  private activeCssKeys: string[] = [];
  private latestState: WorkbenchDragGhostState | null = null;
  private pageLoaded = false;
  private loadSeq = 0;
  private cssSeq = 0;

  private ensureWindow(cursor: WorkbenchScreenPoint): BrowserWindow | null {
    if (isHeadlessDragEnv()) return null;
    if (this.win && !this.win.isDestroyed()) return this.win;
    const BrowserWindowCtor =
      (electron as { BrowserWindow?: typeof electron.BrowserWindow }).BrowserWindow ??
      (electron as { default?: { BrowserWindow?: typeof electron.BrowserWindow } }).default?.BrowserWindow;
    if (typeof BrowserWindowCtor !== "function") return null;
    try {
      const win = new BrowserWindowCtor({
        width: GHOST_WIDTH,
        height: GHOST_HEIGHT,
        x: Math.round(cursor.x + GHOST_CURSOR_OFFSET_X),
        y: Math.round(cursor.y + GHOST_CURSOR_OFFSET_Y),
        frame: false,
        transparent: true,
        resizable: false,
        movable: false,
        minimizable: false,
        maximizable: false,
        closable: false,
        focusable: false,
        skipTaskbar: true,
        hasShadow: false,
        alwaysOnTop: true,
        show: false,
        webPreferences: {
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          javascript: false,
        },
      });
      win.setIgnoreMouseEvents(true, { forward: true });
      win.setAlwaysOnTop(true, "screen-saver");
      win.once("closed", () => {
        if (this.win === win) {
          this.win = null;
          this.loadedBaseKey = "";
          this.activeVariantKey = "";
          this.activeCssKeys = [];
          this.latestState = null;
          this.pageLoaded = false;
        }
      });
      this.win = win;
      return win;
    } catch (error) {
      veloomLogger.warn("workbench-drag", "创建拖拽预览浮窗失败", { error });
      return null;
    }
  }

  private applyVariantCss(win: BrowserWindow, state: WorkbenchDragGhostState): void {
    if (!state.variant || win.isDestroyed()) return;
    const css = buildVariantToggleCss(state.dark, state.tone, state.variant);
    const seq = ++this.cssSeq;
    void win.webContents
      .insertCSS(css)
      .then((newKey) => {
        if (win.isDestroyed() || this.win !== win) return;
        if (seq !== this.cssSeq) {
          void win.webContents.removeInsertedCSS(newKey).catch(() => {});
          return;
        }
        const staleKeys = this.activeCssKeys.filter((k) => k !== newKey);
        this.activeCssKeys = [newKey];
        for (const oldKey of staleKeys) {
          void win.webContents.removeInsertedCSS(oldKey).catch(() => {});
        }
      })
      .catch(() => {});
  }

  show(cursor: WorkbenchScreenPoint, state: WorkbenchDragGhostState): void {
    if (isHeadlessDragEnv()) return;
    const win = this.ensureWindow(cursor);
    if (!win || win.isDestroyed()) return;
    this.latestState = state;

    const useMultiVariant = Boolean(state.variant && state.variantHints);
    if (useMultiVariant && state.variant) {
      const baseKey = `mv|${state.dark ? "d" : "l"}|${state.label}|${state.variantHints?.limit ?? ""}`;
      const variantKey = `${state.tone}|${state.variant}`;
      if (baseKey !== this.loadedBaseKey) {
        this.loadedBaseKey = baseKey;
        this.activeVariantKey = variantKey;
        this.activeCssKeys = [];
        this.pageLoaded = false;
        const seq = ++this.loadSeq;
        void win
          .loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(buildMultiVariantGhostHtml(state))}`)
          .then(() => {
            if (seq !== this.loadSeq || this.win !== win || win.isDestroyed()) return;
            this.pageLoaded = true;
            const current = this.latestState ?? state;
            this.activeVariantKey = `${current.tone}|${current.variant ?? state.variant}`;
            this.applyVariantCss(win, current);
          })
          .catch(() => {});
      } else if (this.pageLoaded && variantKey !== this.activeVariantKey) {
        this.activeVariantKey = variantKey;
        this.applyVariantCss(win, state);
      }
    } else {
      const key = `${state.dark ? "d" : "l"}|${state.tone}|${state.label}|${state.hint}`;
      if (key !== this.loadedBaseKey) {
        this.loadedBaseKey = key;
        this.activeVariantKey = "";
        this.activeCssKeys = [];
        this.pageLoaded = false;
        void win
          .loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(buildGhostOverlayHtml(state))}`)
          .catch(() => {});
      }
    }

    try {
      win.setBounds({
        x: Math.round(cursor.x + GHOST_CURSOR_OFFSET_X),
        y: Math.round(cursor.y + GHOST_CURSOR_OFFSET_Y),
        width: GHOST_WIDTH,
        height: GHOST_HEIGHT,
      });
      if (!isHeadlessDragEnv() && !win.isVisible()) win.showInactive();
    } catch {
      // ignore transient positioning errors
    }
  }

  update(cursor: WorkbenchScreenPoint, state: WorkbenchDragGhostState): void {
    this.show(cursor, state);
  }

  hide(): void {
    if (!this.win || this.win.isDestroyed()) return;
    try {
      this.win.hide();
    } catch {
      // ignore
    }
  }

  dispose(): void {
    const win = this.win;
    this.win = null;
    this.loadedBaseKey = "";
    this.activeVariantKey = "";
    this.activeCssKeys = [];
    this.latestState = null;
    this.pageLoaded = false;
    this.loadSeq += 1;
    this.cssSeq += 1;
    if (!win || win.isDestroyed()) return;
    try {
      win.destroy();
    } catch {
      // ignore
    }
  }
}
