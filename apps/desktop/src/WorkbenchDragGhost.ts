import type { WorkbenchScreenPoint } from "@veloom/shared/WorkbenchWindowTypes.js";
import type { BrowserWindow } from "electron";
import * as electron from "electron";
import { veloomLogger } from "./VeloomLogger.js";

const GHOST_WIN_WIDTH = 280;
const GHOST_WIN_HEIGHT = 200;
const GHOST_ANCHOR_X = 140;
const GHOST_ANCHOR_Y = 28;

const SAFE_DATA_IMAGE_RE = /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/;

export type WorkbenchDragGhostVariant = "new" | "merge" | "dock" | "move" | "cross_project" | "limit";
export type WorkbenchDragGhostPresentation = "thumbnail" | "tabpill";

export interface WorkbenchDragGhostState {
  label: string;
  hint: string;
  tone: "default" | "accent" | "warning";
  dark: boolean;
  presentation?: WorkbenchDragGhostPresentation;
  variant?: WorkbenchDragGhostVariant;
  variantHints?: Partial<Record<WorkbenchDragGhostVariant, string>>;
  iconKind?: string;
  tabCount?: number;
  thumbnailDataUrl?: string | null;
}

export interface WorkbenchDragGhostController {
  show: (cursor: WorkbenchScreenPoint, state: WorkbenchDragGhostState) => void;
  update: (cursor: WorkbenchScreenPoint, state: WorkbenchDragGhostState) => void;
  setThumbnail?: (dataUrl: string) => void;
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

function sanitizeThumbnailDataUrl(url: string | null | undefined): string | null {
  if (!url || url.length > 512_000) return null;
  return SAFE_DATA_IMAGE_RE.test(url) ? url : null;
}

export function resolveGhostPresentation(state: WorkbenchDragGhostState): WorkbenchDragGhostPresentation {
  if (state.presentation) return state.presentation;
  if (state.variant === "merge" || state.variant === "dock" || state.variant === "cross_project") {
    return "tabpill";
  }
  return "thumbnail";
}

function renderKindIconSvg(iconKind: string | undefined, dark: boolean): string {
  const kind = (iconKind ?? "file").toLowerCase();
  const c = (light: string, darkCol: string) => (dark ? darkCol : light);
  switch (kind) {
    case "spreadsheet":
      return `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="${c("#15803d", "#4ade80")}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="2.5" width="12" height="11" rx="2"/><path d="M2 6.2h12M6.2 6.2v7.3M10.2 6.2v7.3"/></svg>`;
    case "word":
      return `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="${c("#2563eb", "#60a5fa")}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M4 2h5.5L13 5.5V14H4a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1Z"/><path d="M5.5 8h5M5.5 10.6h3.8"/></svg>`;
    case "ppt":
      return `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="${c("#ea580c", "#fb923c")}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="12" height="8.5" rx="1.6"/><path d="M5.5 14h5M8 11.5V14"/></svg>`;
    case "pdf":
      return `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="${c("#dc2626", "#f87171")}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M4 2h5.5L13 5.5V14H4a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1Z"/><path d="M5.5 9.5h5"/></svg>`;
    case "mindmap":
      return `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="${c("#6366f1", "#818cf8")}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="4" cy="4" r="1.6"/><circle cx="12" cy="5.5" r="1.6"/><circle cx="12" cy="11.5" r="1.6"/><path d="M4 5.6V11a1.5 1.5 0 0 0 1.5 1.5h4.9M5.6 4.4 10.4 5.2"/></svg>`;
    case "chart":
      return `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="${c("#0d9488", "#2dd4bf")}" stroke-width="1.5" stroke-linecap="round"><path d="M3 13V8.5M8 13V4M13 13V6.5"/></svg>`;
    case "terminal":
      return `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="${c("#3f3f46", "#d4d4d8")}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="m3.5 5 3.5 3-3.5 3M8.5 11h4"/></svg>`;
    case "browser":
      return `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="${c("#0284c7", "#38bdf8")}" stroke-width="1.5"><circle cx="8" cy="8" r="5.5"/><path d="M2.8 8h10.4M8 2.5c1.6 1.5 2.4 3.4 2.4 5.5S9.6 12 8 13.5C6.4 12 5.6 10.1 5.6 8S6.4 4 8 2.5Z"/></svg>`;
    case "files":
      return `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="${c("#d97706", "#fbbf24")}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M2.2 4.5a1.5 1.5 0 0 1 1.5-1.5h2.6l1.3 1.5h4.7a1.5 1.5 0 0 1 1.5 1.5v5.5a1.5 1.5 0 0 1-1.5 1.5H3.7a1.5 1.5 0 0 1-1.5-1.5Z"/></svg>`;
    case "changes":
      return `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="${c("#059669", "#34d399")}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M4 2h5.5L13 5.5V14H4a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1Z"/><path d="M8 7v3.6M6.2 8.8h3.6M6.2 12h3.6"/></svg>`;
    case "image":
      return `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="${c("#d97706", "#f59e0b")}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="2.2" y="2.8" width="11.6" height="10.4" rx="1.8"/><circle cx="6" cy="6.2" r="1"/><path d="m3.5 11.8 3-3 2.2 2.2 1.8-1.8 2 2.6"/></svg>`;
    case "sidechat":
      return `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="${c("#4f46e5", "#818cf8")}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3 4.2A1.7 1.7 0 0 1 4.7 2.5h6.6A1.7 1.7 0 0 1 13 4.2v5a1.7 1.7 0 0 1-1.7 1.7H6.8L4 13.2v-2.3H4.7A1.7 1.7 0 0 1 3 9.2Z"/></svg>`;
    case "subagent":
      return `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="${c("#7c3aed", "#a78bfa")}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="2.8" y="4.5" width="10.4" height="8" rx="2"/><path d="M8 2.2v2.3M6 8.3h.01M10 8.3h.01"/></svg>`;
    case "artifact":
      return `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="${c("#0891b2", "#22d3ee")}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M2 8s2.4-4 6-4 6 4 6 4-2.4 4-6 4-6-4-6-4Z"/><circle cx="8" cy="8" r="1.7"/></svg>`;
    default:
      return `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="${c("#52525b", "#a1a1aa")}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M4 2h5.5L13 5.5V14H4a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1Z"/><path d="M5.5 8h5M5.5 10.6h3.5"/></svg>`;
  }
}

function renderDockGlyphSvg(dark: boolean): string {
  const stroke = dark ? "#a1a1aa" : "#71717a";
  return `<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="${stroke}" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><rect x="2.2" y="2.8" width="11.6" height="10.4" rx="2"/><path d="M2.2 6h11.6"/></svg>`;
}

export function buildGhostOverlayHtml(state: WorkbenchDragGhostState): string {
  const safeLabel = escapeHtml(state.label.slice(0, 48));
  const iconSvg = renderKindIconSvg(state.iconKind, state.dark);
  const dockSvg = renderDockGlyphSvg(state.dark);
  const count = typeof state.tabCount === "number" && state.tabCount > 1 ? state.tabCount : 0;
  const countBadge = count > 1 ? `<span class="count-badge">${count}</span>` : "";
  const limitHint = escapeHtml((state.variantHints?.limit ?? state.hint ?? "").slice(0, 32));
  const crossHint = escapeHtml((state.variantHints?.cross_project ?? state.hint ?? "").slice(0, 32));
  const safeThumb = sanitizeThumbnailDataUrl(state.thumbnailDataUrl);

  const cardBg = state.dark ? "#1b1d22" : "#ffffff";
  const headerBg = state.dark ? "#23262d" : "#f5f6f8";
  const bodyBg = state.dark ? "#15171b" : "#fafbfc";
  const pillBg = state.dark ? "rgba(34, 36, 42, 0.97)" : "rgba(255, 255, 255, 0.98)";
  const fg = state.dark ? "#f4f4f6" : "#18181b";
  const muted = state.dark ? "#9ca3af" : "#71717a";
  const border = state.dark ? "rgba(255, 255, 255, 0.16)" : "rgba(24, 24, 27, 0.12)";
  const sep = state.dark ? "rgba(255, 255, 255, 0.08)" : "rgba(24, 24, 27, 0.07)";
  const skel = state.dark ? "rgba(255, 255, 255, 0.07)" : "rgba(24, 24, 27, 0.06)";
  const badgeBg = state.dark ? "rgba(255, 255, 255, 0.10)" : "rgba(24, 24, 27, 0.06)";
  const warnBg = state.dark ? "rgba(245, 158, 11, 0.20)" : "rgba(245, 158, 11, 0.14)";
  const warnFg = state.dark ? "#fbbf24" : "#b45309";
  const thumbBgStyle = safeThumb ? `background-image:url("${safeThumb}");opacity:1;` : "";

  return `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;padding:0;background:transparent;overflow:hidden;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;user-select:none;width:${GHOST_WIN_WIDTH}px;height:${GHOST_WIN_HEIGHT}px;position:relative;}
.thumb-card{position:absolute;left:24px;top:16px;display:none;flex-direction:column;box-sizing:border-box;width:232px;height:148px;border-radius:10px;overflow:hidden;background:${cardBg};color:${fg};border:1px solid ${border};box-shadow:0 10px 24px rgba(0,0,0,0.20),0 2px 6px rgba(0,0,0,0.08);}
.thumb-head{display:flex;align-items:center;gap:6px;height:24px;padding:0 8px;background:${headerBg};border-bottom:1px solid ${sep};flex-shrink:0;}
.thumb-title{flex:1;min-width:0;font-size:11px;font-weight:500;color:${fg};white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.thumb-limit{display:none;align-items:center;font-size:10px;font-weight:600;padding:1px 6px;border-radius:5px;background:${warnBg};color:${warnFg};white-space:nowrap;flex-shrink:0;}
.thumb-body{position:relative;flex:1;min-height:0;background:${bodyBg};overflow:hidden;}
.thumb-skel{position:absolute;inset:12px 14px;display:flex;flex-direction:column;gap:8px;opacity:0.9;}
.skel-bar{height:7px;border-radius:4px;background:${skel};}
.skel-bar.w1{width:62%;height:9px;}
.skel-bar.w2{width:90%;}
.skel-bar.w3{width:78%;}
.skel-bar.w4{width:50%;}
.thumb-img{position:absolute;inset:0;background-size:cover;background-position:top center;background-repeat:no-repeat;opacity:0;transition:opacity 80ms ease-out;${thumbBgStyle}}
.tab-pill{position:absolute;left:28px;top:14px;display:none;align-items:center;gap:7px;box-sizing:border-box;width:224px;height:28px;padding:0 10px;border-radius:8px;background:${pillBg};color:${fg};border:1px solid ${border};box-shadow:0 6px 18px rgba(0,0,0,0.16),0 1px 4px rgba(0,0,0,0.08);}
.icon{display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;}
.pill-title{flex:1;min-width:0;font-size:12px;font-weight:500;color:${fg};white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.pill-dock{display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;opacity:0.55;}
.pill-warn{display:none;align-items:center;font-size:10px;font-weight:600;padding:1px 6px;border-radius:5px;background:${warnBg};color:${warnFg};white-space:nowrap;flex-shrink:0;}
.count-badge{display:inline-flex;align-items:center;justify-content:center;min-width:16px;height:16px;padding:0 4px;border-radius:999px;background:${badgeBg};color:${muted};font-size:10px;font-weight:600;flex-shrink:0;}
</style></head><body>
<div class="thumb-card"><div class="thumb-head"><span class="icon">${iconSvg}</span><span class="thumb-title">${safeLabel}</span>${countBadge}<span class="thumb-limit">${limitHint}</span></div><div class="thumb-body"><div class="thumb-skel"><div class="skel-bar w1"></div><div class="skel-bar w2"></div><div class="skel-bar w3"></div><div class="skel-bar w4"></div></div><div class="thumb-img"></div></div></div>
<div class="tab-pill"><span class="icon">${iconSvg}</span><span class="pill-title">${safeLabel}</span>${countBadge}<span class="pill-warn">${crossHint}</span><span class="pill-dock">${dockSvg}</span></div>
</body></html>`;
}

function buildPresentationToggleCss(state: WorkbenchDragGhostState): string {
  const presentation = resolveGhostPresentation(state);
  const accentBorder = state.dark ? "rgba(96, 165, 250, 0.55)" : "rgba(59, 130, 246, 0.45)";
  const warnBorder = "#f59e0b";
  if (presentation === "tabpill") {
    if (state.variant === "cross_project") {
      return `.tab-pill{display:flex!important;border-color:${warnBorder}!important;border-width:1.5px!important;}.thumb-card{display:none!important;}.pill-warn{display:inline-flex!important;}.pill-dock{display:none!important;}`;
    }
    return `.tab-pill{display:flex!important;border-color:${accentBorder}!important;}.thumb-card{display:none!important;}.pill-warn{display:none!important;}.pill-dock{display:inline-flex!important;}`;
  }
  if (state.variant === "limit") {
    return `.thumb-card{display:flex!important;border-color:${warnBorder}!important;}.tab-pill{display:none!important;}.thumb-limit{display:inline-flex!important;}`;
  }
  return `.thumb-card{display:flex!important;}.tab-pill{display:none!important;}.thumb-limit{display:none!important;}`;
}

function resolveGhostBounds(cursor: WorkbenchScreenPoint) {
  return {
    x: Math.round(cursor.x - GHOST_ANCHOR_X),
    y: Math.round(cursor.y - GHOST_ANCHOR_Y),
    width: GHOST_WIN_WIDTH,
    height: GHOST_WIN_HEIGHT,
  };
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
  private activeVisualKey = "";
  private activeVisualCssKeys: string[] = [];
  private thumbnailCssKey: string | null = null;
  private pendingThumbnailUrl: string | null = null;
  private latestState: WorkbenchDragGhostState | null = null;
  private pageLoaded = false;
  private loadSeq = 0;
  private cssSeq = 0;
  private thumbSeq = 0;

  private ensureWindow(cursor: WorkbenchScreenPoint): BrowserWindow | null {
    if (isHeadlessDragEnv()) return null;
    if (this.win && !this.win.isDestroyed()) return this.win;
    const BrowserWindowCtor =
      (electron as { BrowserWindow?: typeof electron.BrowserWindow }).BrowserWindow ??
      (electron as { default?: { BrowserWindow?: typeof electron.BrowserWindow } }).default?.BrowserWindow;
    if (typeof BrowserWindowCtor !== "function") return null;
    try {
      const initialBounds = resolveGhostBounds(cursor);
      const win = new BrowserWindowCtor({
        ...initialBounds,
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
      if (!(process.platform === "linux" && process.env.XDG_SESSION_TYPE === "wayland")) {
        win.setIgnoreMouseEvents(true, { forward: true });
      }
      win.setAlwaysOnTop(true, "screen-saver");
      win.once("closed", () => {
        if (this.win === win) {
          this.win = null;
          this.loadedBaseKey = "";
          this.activeVisualKey = "";
          this.activeVisualCssKeys = [];
          this.thumbnailCssKey = null;
          this.pendingThumbnailUrl = null;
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

  private applyVisualCss(win: BrowserWindow, state: WorkbenchDragGhostState): void {
    if (win.isDestroyed()) return;
    const css = buildPresentationToggleCss(state);
    const seq = ++this.cssSeq;
    void win.webContents
      .insertCSS(css)
      .then((newKey) => {
        if (win.isDestroyed() || this.win !== win) return;
        if (seq !== this.cssSeq) {
          void win.webContents.removeInsertedCSS(newKey).catch(() => {});
          return;
        }
        const staleKeys = this.activeVisualCssKeys.filter((k) => k !== newKey);
        this.activeVisualCssKeys = [newKey];
        for (const oldKey of staleKeys) {
          void win.webContents.removeInsertedCSS(oldKey).catch(() => {});
        }
      })
      .catch(() => {});
  }

  private applyThumbnailCss(win: BrowserWindow, dataUrl: string): void {
    const safeUrl = sanitizeThumbnailDataUrl(dataUrl);
    if (!safeUrl || win.isDestroyed()) return;
    const seq = ++this.thumbSeq;
    const prevKey = this.thumbnailCssKey;
    const css = `.thumb-img{background-image:url("${safeUrl}")!important;opacity:1!important;}`;
    void win.webContents
      .insertCSS(css)
      .then((newKey) => {
        if (win.isDestroyed() || this.win !== win) return;
        if (seq !== this.thumbSeq) {
          void win.webContents.removeInsertedCSS(newKey).catch(() => {});
          return;
        }
        this.thumbnailCssKey = newKey;
        if (prevKey && prevKey !== newKey) {
          void win.webContents.removeInsertedCSS(prevKey).catch(() => {});
        }
      })
      .catch(() => {});
  }

  setThumbnail(dataUrl: string): void {
    const safeUrl = sanitizeThumbnailDataUrl(dataUrl);
    if (!safeUrl) return;
    this.pendingThumbnailUrl = safeUrl;
    if (this.win && !this.win.isDestroyed() && this.pageLoaded) {
      this.applyThumbnailCss(this.win, safeUrl);
    }
  }

  show(cursor: WorkbenchScreenPoint, state: WorkbenchDragGhostState): void {
    if (isHeadlessDragEnv()) return;
    const presentation = resolveGhostPresentation(state);
    const win = this.ensureWindow(cursor);
    if (!win || win.isDestroyed()) return;
    this.latestState = state;
    if (state.thumbnailDataUrl) {
      const safe = sanitizeThumbnailDataUrl(state.thumbnailDataUrl);
      if (safe) this.pendingThumbnailUrl = safe;
    }

    const baseKey = `${state.dark ? "d" : "l"}|${state.label}|${state.iconKind ?? ""}|${state.tabCount ?? 1}|${state.variantHints?.limit ?? ""}|${state.variantHints?.cross_project ?? ""}`;
    const visualKey = `${presentation}|${state.variant ?? ""}|${state.tone}`;

    if (baseKey !== this.loadedBaseKey) {
      this.loadedBaseKey = baseKey;
      this.activeVisualKey = visualKey;
      this.activeVisualCssKeys = [];
      this.thumbnailCssKey = null;
      this.pageLoaded = false;
      const seq = ++this.loadSeq;
      const stateWithThumb = this.pendingThumbnailUrl
        ? { ...state, thumbnailDataUrl: this.pendingThumbnailUrl }
        : state;
      void win
        .loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(buildGhostOverlayHtml(stateWithThumb))}`)
        .then(() => {
          if (seq !== this.loadSeq || this.win !== win || win.isDestroyed()) return;
          this.pageLoaded = true;
          const current = this.latestState ?? state;
          const curPres = resolveGhostPresentation(current);
          this.activeVisualKey = `${curPres}|${current.variant ?? ""}|${current.tone}`;
          this.applyVisualCss(win, current);
          if (this.pendingThumbnailUrl) {
            this.applyThumbnailCss(win, this.pendingThumbnailUrl);
          }
        })
        .catch(() => {});
    } else if (this.pageLoaded && visualKey !== this.activeVisualKey) {
      this.activeVisualKey = visualKey;
      this.applyVisualCss(win, state);
    }

    try {
      win.setBounds(resolveGhostBounds(cursor), false);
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
    this.activeVisualKey = "";
    this.activeVisualCssKeys = [];
    this.thumbnailCssKey = null;
    this.pendingThumbnailUrl = null;
    this.latestState = null;
    this.pageLoaded = false;
    this.loadSeq += 1;
    this.cssSeq += 1;
    this.thumbSeq += 1;
    if (!win || win.isDestroyed()) return;
    try {
      win.destroy();
    } catch {
      // ignore
    }
  }
}
