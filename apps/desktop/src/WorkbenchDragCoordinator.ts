import { randomUUID } from "node:crypto";
import { getActiveLocale } from "@veloom/shared/I18nRuntime.js";
import { EN_DELIVERY_RIGHT } from "@veloom/shared/i18n/en/DeliveryRight.js";
import { ZH_DELIVERY_RIGHT } from "@veloom/shared/i18n/zh/DeliveryRight.js";
import {
  MAX_DETACHED_WORKBENCH_WINDOWS,
  WORKBENCH_WINDOW_I18N_KEYS,
  type WorkbenchBounds,
  type WorkbenchDragMode,
  type WorkbenchDropTargetState,
  type WorkbenchDropZonesPayload,
  type WorkbenchScreenPoint,
  type WorkbenchTabItemRect,
  type WorkbenchTabStripRect,
  type WorkbenchWindowId,
} from "@veloom/shared/WorkbenchWindowTypes.js";
import * as electron from "electron";
import type { BrowserWindow } from "electron";
import { veloomLogger } from "./VeloomLogger.js";

export type WorkbenchI18nKey = (typeof WORKBENCH_WINDOW_I18N_KEYS)[keyof typeof WORKBENCH_WINDOW_I18N_KEYS];

export function tWorkbench(key: WorkbenchI18nKey, params?: Record<string, string | number>): string {
  const catalog: Record<string, string> =
    getActiveLocale() === "en-US" ? EN_DELIVERY_RIGHT : ZH_DELIVERY_RIGHT;
  const template = catalog[key] ?? ZH_DELIVERY_RIGHT[key] ?? key;
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (_match, name: string) =>
    params[name] !== undefined ? String(params[name]) : `{${name}}`
  );
}

export const DEFAULT_DETACHED_WIDTH = 720;
export const DEFAULT_DETACHED_HEIGHT = 760;
export const MIN_DETACHED_WIDTH = 420;
export const MIN_DETACHED_HEIGHT = 360;
export const TAB_STRIP_HIT_SLOP_X = 8;
export const TAB_STRIP_HIT_SLOP_Y = 12;

const GHOST_WIDTH = 264;
const GHOST_HEIGHT = 48;
const GHOST_CURSOR_OFFSET_X = 14;
const GHOST_CURSOR_OFFSET_Y = 14;
const FALLBACK_WORK_AREA: DisplayWorkArea = { x: 0, y: 0, width: 1440, height: 900 };

export interface DisplayWorkArea {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DisplayWorkAreaResolver {
  getDisplayMatching: (rect: WorkbenchBounds) => DisplayWorkArea | null;
  getDisplayNearestPoint: (point: WorkbenchScreenPoint) => DisplayWorkArea | null;
  getPrimaryWorkArea: () => DisplayWorkArea | null;
  getAllWorkAreas: () => DisplayWorkArea[];
}

export interface DropZoneCandidate {
  windowId: WorkbenchWindowId;
  contentBounds: WorkbenchBounds;
  zones: WorkbenchDropZonesPayload;
  visible: boolean;
  minimized?: boolean;
  droppable?: boolean;
}

export interface ActiveWorkbenchDragSession {
  dragId: string;
  sourceWindowId: WorkbenchWindowId;
  mode: WorkbenchDragMode;
  tabIds: string[];
  label: string;
  iconKind?: string;
  windowOffset?: WorkbenchScreenPoint;
  startedAt: number;
}

export interface WorkbenchDragGhostState {
  label: string;
  hint: string;
  tone: "default" | "accent" | "warning";
  dark: boolean;
}

export interface WorkbenchDragGhostController {
  show: (cursor: WorkbenchScreenPoint, state: WorkbenchDragGhostState) => void;
  update: (cursor: WorkbenchScreenPoint, state: WorkbenchDragGhostState) => void;
  hide: () => void;
  dispose: () => void;
}

function isValidWorkArea(area: DisplayWorkArea | null | undefined): area is DisplayWorkArea {
  return Boolean(
    area &&
      Number.isFinite(area.x) &&
      Number.isFinite(area.y) &&
      Number.isFinite(area.width) &&
      Number.isFinite(area.height) &&
      area.width > 0 &&
      area.height > 0
  );
}

export function clampBoundsToWorkArea(bounds: WorkbenchBounds, workArea: DisplayWorkArea): WorkbenchBounds {
  const safeWork = isValidWorkArea(workArea) ? workArea : FALLBACK_WORK_AREA;
  const maxWidth = Math.max(MIN_DETACHED_WIDTH, Math.round(safeWork.width));
  const maxHeight = Math.max(MIN_DETACHED_HEIGHT, Math.round(safeWork.height));
  const width = Math.min(Math.max(MIN_DETACHED_WIDTH, Math.round(bounds.width)), maxWidth);
  const height = Math.min(Math.max(MIN_DETACHED_HEIGHT, Math.round(bounds.height)), maxHeight);
  const maxX = Math.round(safeWork.x) + Math.max(0, Math.round(safeWork.width) - width);
  const maxY = Math.round(safeWork.y) + Math.max(0, Math.round(safeWork.height) - height);
  const x = Math.min(Math.max(Math.round(bounds.x), Math.round(safeWork.x)), maxX);
  const y = Math.min(Math.max(Math.round(bounds.y), Math.round(safeWork.y)), maxY);
  return { x, y, width, height };
}

export function createElectronDisplayResolver(): DisplayWorkAreaResolver {
  const getScreen = () =>
    (electron as { screen?: typeof electron.screen; default?: { screen?: typeof electron.screen } }).screen ??
    (electron as { default?: { screen?: typeof electron.screen } }).default?.screen;
  return {
    getDisplayMatching(rect: WorkbenchBounds): DisplayWorkArea | null {
      try {
        const display = getScreen()?.getDisplayMatching?.({
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          width: Math.max(1, Math.round(rect.width)),
          height: Math.max(1, Math.round(rect.height)),
        });
        return isValidWorkArea(display?.workArea) ? { ...display.workArea } : null;
      } catch {
        return null;
      }
    },
    getDisplayNearestPoint(point: WorkbenchScreenPoint): DisplayWorkArea | null {
      try {
        const display = getScreen()?.getDisplayNearestPoint?.({
          x: Math.round(point.x),
          y: Math.round(point.y),
        });
        return isValidWorkArea(display?.workArea) ? { ...display.workArea } : null;
      } catch {
        return null;
      }
    },
    getPrimaryWorkArea(): DisplayWorkArea | null {
      try {
        const display = getScreen()?.getPrimaryDisplay?.();
        return isValidWorkArea(display?.workArea) ? { ...display.workArea } : null;
      } catch {
        return null;
      }
    },
    getAllWorkAreas(): DisplayWorkArea[] {
      try {
        const displays = getScreen()?.getAllDisplays?.() ?? [];
        return displays.filter((d) => isValidWorkArea(d.workArea)).map((d) => ({ ...d.workArea }));
      } catch {
        return [];
      }
    },
  };
}

function rectIntersectsWorkArea(rect: WorkbenchBounds, workArea: DisplayWorkArea): boolean {
  const overlapX = Math.min(rect.x + rect.width, workArea.x + workArea.width) - Math.max(rect.x, workArea.x);
  const overlapY =
    Math.min(rect.y + rect.height, workArea.y + workArea.height) - Math.max(rect.y, workArea.y);
  return overlapX >= 80 && overlapY >= 48;
}

export function resolveSafeWindowBounds(options: {
  requestedBounds?: Partial<WorkbenchBounds>;
  cursorScreenPoint?: WorkbenchScreenPoint;
  fallbackBounds?: WorkbenchBounds | null;
  cascadeIndex?: number;
  displayResolver?: DisplayWorkAreaResolver;
}): WorkbenchBounds {
  const resolver = options.displayResolver ?? createElectronDisplayResolver();
  const primary = resolver.getPrimaryWorkArea() ?? FALLBACK_WORK_AREA;
  const req = options.requestedBounds;
  const fallback = options.fallbackBounds;

  const baseWidth = Math.max(
    MIN_DETACHED_WIDTH,
    Math.round(
      typeof req?.width === "number" && Number.isFinite(req.width)
        ? req.width
        : typeof fallback?.width === "number" && Number.isFinite(fallback.width)
          ? Math.min(Math.max(MIN_DETACHED_WIDTH, fallback.width), 920)
          : DEFAULT_DETACHED_WIDTH
    )
  );
  const baseHeight = Math.max(
    MIN_DETACHED_HEIGHT,
    Math.round(
      typeof req?.height === "number" && Number.isFinite(req.height)
        ? req.height
        : typeof fallback?.height === "number" && Number.isFinite(fallback.height)
          ? Math.min(Math.max(MIN_DETACHED_HEIGHT, fallback.height), 920)
          : DEFAULT_DETACHED_HEIGHT
    )
  );

  if (
    typeof req?.x === "number" &&
    typeof req?.y === "number" &&
    Number.isFinite(req.x) &&
    Number.isFinite(req.y)
  ) {
    const candidate: WorkbenchBounds = {
      x: Math.round(req.x),
      y: Math.round(req.y),
      width: baseWidth,
      height: baseHeight,
    };
    const visibleArea = resolver.getAllWorkAreas().find((area) => rectIntersectsWorkArea(candidate, area));
    const targetArea = visibleArea ?? resolver.getDisplayMatching(candidate) ?? primary;
    return clampBoundsToWorkArea(candidate, targetArea);
  }

  if (
    options.cursorScreenPoint &&
    Number.isFinite(options.cursorScreenPoint.x) &&
    Number.isFinite(options.cursorScreenPoint.y)
  ) {
    const targetArea = resolver.getDisplayNearestPoint(options.cursorScreenPoint) ?? primary;
    return clampBoundsToWorkArea(
      {
        x: Math.round(options.cursorScreenPoint.x - Math.min(baseWidth / 2, 180)),
        y: Math.round(options.cursorScreenPoint.y - 24),
        width: baseWidth,
        height: baseHeight,
      },
      targetArea
    );
  }

  const cascade = Math.max(0, Math.floor(options.cascadeIndex ?? 0));
  if (fallback && Number.isFinite(fallback.x) && Number.isFinite(fallback.y)) {
    const offset = 36 + cascade * 28;
    const candidate: WorkbenchBounds = {
      x: Math.round(fallback.x + offset),
      y: Math.round(fallback.y + Math.min(offset, 140)),
      width: baseWidth,
      height: baseHeight,
    };
    const targetArea = resolver.getDisplayMatching(candidate) ?? primary;
    return clampBoundsToWorkArea(candidate, targetArea);
  }

  return clampBoundsToWorkArea(
    {
      x: Math.round(primary.x + Math.max(0, (primary.width - baseWidth) / 2) + cascade * 28),
      y: Math.round(primary.y + Math.max(0, (primary.height - baseHeight) / 2) + cascade * 24),
      width: baseWidth,
      height: baseHeight,
    },
    primary
  );
}

function pointInRect(x: number, y: number, rect: WorkbenchTabStripRect, slopX = 0, slopY = 0): boolean {
  return (
    x >= rect.x - slopX &&
    x <= rect.x + rect.width + slopX &&
    y >= rect.y - slopY &&
    y <= rect.y + rect.height + slopY
  );
}

export function computeTabInsertIndex(localX: number, tabRects: readonly WorkbenchTabItemRect[]): number {
  if (tabRects.length === 0) return 0;
  const ordered = [...tabRects].sort((a, b) => {
    if (typeof a.index === "number" && typeof b.index === "number" && a.index !== b.index) {
      return a.index - b.index;
    }
    return a.x - b.x;
  });
  for (let i = 0; i < ordered.length; i += 1) {
    const tab = ordered[i]!;
    if (localX < tab.x + tab.width / 2) {
      return typeof tab.index === "number" ? tab.index : i;
    }
  }
  const last = ordered[ordered.length - 1]!;
  return typeof last.index === "number" ? last.index + 1 : ordered.length;
}

export function hitTestWorkbenchDropTarget(params: {
  cursor: WorkbenchScreenPoint;
  dragId: string;
  sourceWindowId: WorkbenchWindowId;
  mode: WorkbenchDragMode;
  tabIds: string[];
  candidatesFrontToBack: readonly DropZoneCandidate[];
  tabStripHitSlopX?: number;
  tabStripHitSlopY?: number;
}): WorkbenchDropTargetState {
  const slopX = params.tabStripHitSlopX ?? TAB_STRIP_HIT_SLOP_X;
  const slopY = params.tabStripHitSlopY ?? TAB_STRIP_HIT_SLOP_Y;

  for (const candidate of params.candidatesFrontToBack) {
    if (!candidate.visible || candidate.minimized) continue;
    if (params.mode === "window" && candidate.windowId === params.sourceWindowId) continue;

    const bounds = candidate.contentBounds;
    const localX = params.cursor.x - bounds.x;
    const localY = params.cursor.y - bounds.y;

    if (
      candidate.droppable !== false &&
      candidate.zones.tabStripRect &&
      pointInRect(localX, localY, candidate.zones.tabStripRect, slopX, slopY)
    ) {
      const isSelfStrip = candidate.windowId === params.sourceWindowId;
      return {
        targetWindowId: candidate.windowId,
        mode: "tabstrip",
        insertIndex: computeTabInsertIndex(localX, candidate.zones.tabRects),
        active: !isSelfStrip,
        dragId: params.dragId,
        sourceWindowId: params.sourceWindowId,
        tabIds: [...params.tabIds],
      };
    }

    if (
      candidate.droppable !== false &&
      candidate.windowId === "main" &&
      params.sourceWindowId !== "main" &&
      candidate.zones.rightEdgeDockRect &&
      pointInRect(localX, localY, candidate.zones.rightEdgeDockRect, 4, 4)
    ) {
      return {
        targetWindowId: "main",
        mode: "edge",
        active: true,
        dragId: params.dragId,
        sourceWindowId: params.sourceWindowId,
        tabIds: [...params.tabIds],
      };
    }

    // Z-order occlusion: an opaque window in front covers windows behind it.
    if (
      params.cursor.x >= bounds.x &&
      params.cursor.x <= bounds.x + bounds.width &&
      params.cursor.y >= bounds.y &&
      params.cursor.y <= bounds.y + bounds.height
    ) {
      break;
    }
  }

  return {
    targetWindowId: null,
    mode: "desktop",
    active: true,
    dragId: params.dragId,
    sourceWindowId: params.sourceWindowId,
    tabIds: [...params.tabIds],
  };
}

export function dropTargetsEqual(
  a: WorkbenchDropTargetState | null,
  b: WorkbenchDropTargetState | null
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.targetWindowId === b.targetWindowId &&
    a.mode === b.mode &&
    a.insertIndex === b.insertIndex &&
    a.active === b.active &&
    a.dragId === b.dragId &&
    a.sourceWindowId === b.sourceWindowId
  );
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function buildGhostOverlayHtml(state: WorkbenchDragGhostState): string {
  const safeLabel = escapeHtml(state.label.slice(0, 48));
  const safeHint = escapeHtml(state.hint.slice(0, 64));
  const bg = state.dark ? "rgba(28, 29, 34, 0.94)" : "rgba(255, 255, 255, 0.96)";
  const fg = state.dark ? "#f4f4f6" : "#18181b";
  const muted = state.dark ? "#a1a1aa" : "#52525b";
  const border =
    state.tone === "accent"
      ? "#3b82f6"
      : state.tone === "warning"
        ? "#f59e0b"
        : state.dark
          ? "rgba(255, 255, 255, 0.16)"
          : "rgba(24, 24, 27, 0.14)";
  const badgeBg =
    state.tone === "accent"
      ? "rgba(59, 130, 246, 0.16)"
      : state.tone === "warning"
        ? "rgba(245, 158, 11, 0.16)"
        : state.dark
          ? "rgba(255, 255, 255, 0.08)"
          : "rgba(24, 24, 27, 0.06)";
  const badgeFg = state.tone === "accent" ? "#3b82f6" : state.tone === "warning" ? "#d97706" : muted;
  return `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;padding:0;background:transparent;overflow:hidden;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;user-select:none;}
.pill{box-sizing:border-box;display:flex;align-items:center;justify-content:space-between;gap:8px;height:40px;margin:4px;padding:0 12px;border-radius:10px;background:${bg};color:${fg};border:1.5px solid ${border};box-shadow:0 8px 20px rgba(0,0,0,0.18);}
.title{font-size:12px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:132px;}
.hint{font-size:11px;font-weight:500;padding:2px 7px;border-radius:6px;background:${badgeBg};color:${badgeFg};white-space:nowrap;flex-shrink:0;}
</style></head><body><div class="pill"><span class="title">${safeLabel}</span><span class="hint">${safeHint}</span></div></body></html>`;
}

function isHeadlessDragEnv(): boolean {
  return (
    process.env.VELOOM_HEADLESS === "1" ||
    (process.env.VELOOM_SMOKE_TEST === "1" && process.env.VELOOM_INTERACTIVE_SMOKE !== "1")
  );
}

export class ElectronDragGhostOverlay implements WorkbenchDragGhostController {
  private win: BrowserWindow | null = null;
  private lastHtmlKey = "";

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
          this.lastHtmlKey = "";
        }
      });
      this.win = win;
      return win;
    } catch (error) {
      veloomLogger.warn("workbench-drag", "创建拖拽预览浮窗失败", { error });
      return null;
    }
  }

  show(cursor: WorkbenchScreenPoint, state: WorkbenchDragGhostState): void {
    if (isHeadlessDragEnv()) return;
    const win = this.ensureWindow(cursor);
    if (!win || win.isDestroyed()) return;
    const key = `${state.dark ? "d" : "l"}|${state.tone}|${state.label}|${state.hint}`;
    if (key !== this.lastHtmlKey) {
      this.lastHtmlKey = key;
      void win
        .loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(buildGhostOverlayHtml(state))}`)
        .catch(() => {});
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
    this.lastHtmlKey = "";
    if (!win || win.isDestroyed()) return;
    try {
      win.destroy();
    } catch {
      // ignore
    }
  }
}

export class WorkbenchDragCoordinator {
  private readonly dropZones = new Map<WorkbenchWindowId, WorkbenchDropZonesPayload>();
  private activeDrag: ActiveWorkbenchDragSession | null = null;
  private lastDropTarget: WorkbenchDropTargetState | null = null;
  private ghostOverlay: WorkbenchDragGhostController | null = null;
  private readonly createGhostOverlay: () => WorkbenchDragGhostController | null;

  constructor(options?: { createGhostOverlay?: () => WorkbenchDragGhostController | null }) {
    this.createGhostOverlay = options?.createGhostOverlay ?? (() => new ElectronDragGhostOverlay());
  }

  reportDropZones(payload: WorkbenchDropZonesPayload): void {
    const prev = this.dropZones.get(payload.windowId);
    const hasTabStrip = payload.tabStripRect !== null;
    const preservePrevStrip =
      payload.rightEdgeDockRect === null &&
      !hasTabStrip &&
      payload.tabRects.length === 0 &&
      Boolean(prev?.tabStripRect);
    const nextTabStripRect = preservePrevStrip
      ? prev!.tabStripRect
        ? { ...prev!.tabStripRect }
        : null
      : payload.tabStripRect
        ? { ...payload.tabStripRect }
        : null;
    const nextTabRects = preservePrevStrip
      ? prev!.tabRects.map((item) => ({ ...item }))
      : payload.tabRects.map((item) => ({ ...item }));
    const nextRightEdgeDockRect =
      payload.rightEdgeDockRect === undefined
        ? hasTabStrip
          ? null
          : prev?.rightEdgeDockRect
            ? { ...prev.rightEdgeDockRect }
            : null
        : payload.rightEdgeDockRect
          ? { ...payload.rightEdgeDockRect }
          : null;
    this.dropZones.set(payload.windowId, {
      windowId: payload.windowId,
      tabStripRect: nextTabStripRect,
      tabRects: nextTabRects,
      rightEdgeDockRect: nextRightEdgeDockRect,
    });
  }

  removeWindowDropZones(windowId: WorkbenchWindowId): void {
    this.dropZones.delete(windowId);
  }

  getDropZones(windowId: WorkbenchWindowId): WorkbenchDropZonesPayload | null {
    return this.dropZones.get(windowId) ?? null;
  }

  getActiveDrag(): ActiveWorkbenchDragSession | null {
    return this.activeDrag;
  }

  getLastDropTarget(): WorkbenchDropTargetState | null {
    return this.lastDropTarget;
  }

  private resolveGhostState(
    session: ActiveWorkbenchDragSession,
    target: WorkbenchDropTargetState,
    options: {
      dark: boolean;
      canCreateNewWindow: boolean;
      maxWindows: number;
      willMoveExistingWindow: boolean;
    }
  ): WorkbenchDragGhostState {
    if (
      target.mode === "tabstrip" &&
      target.targetWindowId &&
      target.targetWindowId !== session.sourceWindowId
    ) {
      return {
        label: session.label,
        hint: tWorkbench(WORKBENCH_WINDOW_I18N_KEYS.dragGhostMerge),
        tone: "accent",
        dark: options.dark,
      };
    }
    if (target.mode === "edge" && target.targetWindowId === "main") {
      return {
        label: session.label,
        hint: tWorkbench(WORKBENCH_WINDOW_I18N_KEYS.dragGhostDockMain),
        tone: "accent",
        dark: options.dark,
      };
    }
    if (options.willMoveExistingWindow) {
      return {
        label: session.label,
        hint: tWorkbench(WORKBENCH_WINDOW_I18N_KEYS.dragGhostMoveWindow),
        tone: "default",
        dark: options.dark,
      };
    }
    if (!options.canCreateNewWindow) {
      return {
        label: session.label,
        hint: tWorkbench(WORKBENCH_WINDOW_I18N_KEYS.dragGhostLimitReached, {
          max: options.maxWindows || MAX_DETACHED_WORKBENCH_WINDOWS,
        }),
        tone: "warning",
        dark: options.dark,
      };
    }
    return {
      label: session.label,
      hint: tWorkbench(WORKBENCH_WINDOW_I18N_KEYS.dragGhostNewWindow),
      tone: "default",
      dark: options.dark,
    };
  }

  startDrag(params: {
    sourceWindowId: WorkbenchWindowId;
    mode: WorkbenchDragMode;
    tabIds: string[];
    label: string;
    iconKind?: string;
    windowOffset?: WorkbenchScreenPoint;
    cursor: WorkbenchScreenPoint;
    candidatesFrontToBack: readonly DropZoneCandidate[];
    dark: boolean;
    canCreateNewWindow: boolean;
    maxWindows: number;
    willMoveExistingWindow: boolean;
    showGhost: boolean;
  }): { session: ActiveWorkbenchDragSession; dropTarget: WorkbenchDropTargetState } {
    this.cleanupGhost();
    const session: ActiveWorkbenchDragSession = {
      dragId: `drag-${randomUUID().slice(0, 8)}`,
      sourceWindowId: params.sourceWindowId,
      mode: params.mode,
      tabIds: [...params.tabIds],
      label: params.label,
      iconKind: params.iconKind,
      windowOffset: params.windowOffset ? { ...params.windowOffset } : undefined,
      startedAt: Date.now(),
    };
    this.activeDrag = session;
    const dropTarget = hitTestWorkbenchDropTarget({
      cursor: params.cursor,
      dragId: session.dragId,
      sourceWindowId: session.sourceWindowId,
      mode: session.mode,
      tabIds: session.tabIds,
      candidatesFrontToBack: params.candidatesFrontToBack,
    });
    this.lastDropTarget = dropTarget;
    if (params.showGhost && params.mode !== "window") {
      const isSelfStripHover =
        dropTarget.mode === "tabstrip" && dropTarget.targetWindowId === session.sourceWindowId;
      if (!isSelfStripHover) {
        this.ghostOverlay = this.createGhostOverlay();
        this.ghostOverlay?.show(params.cursor, this.resolveGhostState(session, dropTarget, params));
      }
    }
    return { session, dropTarget };
  }

  updateDrag(params: {
    sourceWindowId: WorkbenchWindowId;
    cursor: WorkbenchScreenPoint;
    candidatesFrontToBack: readonly DropZoneCandidate[];
    dark: boolean;
    canCreateNewWindow: boolean;
    maxWindows: number;
    willMoveExistingWindow: boolean;
    showGhost: boolean;
  }): { dropTarget: WorkbenchDropTargetState | null; changed: boolean } {
    const session = this.activeDrag;
    if (!session || session.sourceWindowId !== params.sourceWindowId) {
      return { dropTarget: null, changed: false };
    }
    const next = hitTestWorkbenchDropTarget({
      cursor: params.cursor,
      dragId: session.dragId,
      sourceWindowId: session.sourceWindowId,
      mode: session.mode,
      tabIds: session.tabIds,
      candidatesFrontToBack: params.candidatesFrontToBack,
    });
    const changed = !dropTargetsEqual(this.lastDropTarget, next);
    this.lastDropTarget = next;
    if (params.showGhost && session.mode !== "window") {
      const isSelfStripHover = next.mode === "tabstrip" && next.targetWindowId === session.sourceWindowId;
      if (isSelfStripHover) {
        this.ghostOverlay?.hide();
      } else {
        this.ghostOverlay ??= this.createGhostOverlay();
        this.ghostOverlay?.update(params.cursor, this.resolveGhostState(session, next, params));
      }
    }
    return { dropTarget: next, changed };
  }

  finishDrag(params: {
    sourceWindowId: WorkbenchWindowId;
    cursor: WorkbenchScreenPoint;
    candidatesFrontToBack: readonly DropZoneCandidate[];
  }): { session: ActiveWorkbenchDragSession | null; dropTarget: WorkbenchDropTargetState | null } {
    const session = this.activeDrag;
    if (!session || session.sourceWindowId !== params.sourceWindowId) {
      this.cleanupGhost();
      return { session: null, dropTarget: null };
    }
    const dropTarget = hitTestWorkbenchDropTarget({
      cursor: params.cursor,
      dragId: session.dragId,
      sourceWindowId: session.sourceWindowId,
      mode: session.mode,
      tabIds: session.tabIds,
      candidatesFrontToBack: params.candidatesFrontToBack,
    });
    this.activeDrag = null;
    this.lastDropTarget = null;
    this.cleanupGhost();
    return { session, dropTarget };
  }

  cancelDrag(onlyIfSourceWindowId?: WorkbenchWindowId): ActiveWorkbenchDragSession | null {
    const session = this.activeDrag;
    if (!session) {
      this.cleanupGhost();
      return null;
    }
    if (onlyIfSourceWindowId && session.sourceWindowId !== onlyIfSourceWindowId) {
      return null;
    }
    this.activeDrag = null;
    this.lastDropTarget = null;
    this.cleanupGhost();
    return session;
  }

  private cleanupGhost(): void {
    if (this.ghostOverlay) {
      this.ghostOverlay.dispose();
      this.ghostOverlay = null;
    }
  }

  dispose(): void {
    this.activeDrag = null;
    this.lastDropTarget = null;
    this.dropZones.clear();
    this.cleanupGhost();
  }
}

export type WorkbenchDragEndPlan =
  | { kind: "dock_main"; sourceWindowId: WorkbenchWindowId; insertIndex?: number }
  | {
      kind: "merge";
      sourceWindowId: WorkbenchWindowId;
      targetWindowId: WorkbenchWindowId;
      tabIds: string[];
      insertIndex?: number;
    }
  | { kind: "move_existing"; sourceWindowId: WorkbenchWindowId; repositionToCursor: boolean }
  | { kind: "detach_new"; sourceWindowId: WorkbenchWindowId; tabIds: string[] }
  | { kind: "noop"; targetWindowId: WorkbenchWindowId };

export function resolveWorkbenchDragEndPlan(params: {
  session: ActiveWorkbenchDragSession;
  dropTarget: WorkbenchDropTargetState;
  movingWholeDetached: boolean;
  isSourceDetached: boolean;
}): WorkbenchDragEndPlan {
  const { session, dropTarget, movingWholeDetached, isSourceDetached } = params;

  if (dropTarget.mode === "edge" && dropTarget.targetWindowId === "main") {
    if (movingWholeDetached && isSourceDetached) {
      return { kind: "dock_main", sourceWindowId: session.sourceWindowId };
    }
    return {
      kind: "merge",
      sourceWindowId: session.sourceWindowId,
      targetWindowId: "main",
      tabIds: session.tabIds,
    };
  }

  if (dropTarget.mode === "tabstrip" && dropTarget.targetWindowId) {
    if (dropTarget.targetWindowId === session.sourceWindowId) {
      return { kind: "noop", targetWindowId: session.sourceWindowId };
    }
    if (dropTarget.targetWindowId === "main" && movingWholeDetached && isSourceDetached) {
      return {
        kind: "dock_main",
        sourceWindowId: session.sourceWindowId,
        insertIndex: dropTarget.insertIndex,
      };
    }
    return {
      kind: "merge",
      sourceWindowId: session.sourceWindowId,
      targetWindowId: dropTarget.targetWindowId,
      tabIds: session.tabIds,
      insertIndex: dropTarget.insertIndex,
    };
  }

  if (movingWholeDetached && isSourceDetached) {
    return {
      kind: "move_existing",
      sourceWindowId: session.sourceWindowId,
      repositionToCursor: session.mode !== "window",
    };
  }

  return {
    kind: "detach_new",
    sourceWindowId: session.sourceWindowId,
    tabIds: session.tabIds,
  };
}

export function orderWindowIdsFrontToBack(params: {
  focusedIds: readonly WorkbenchWindowId[];
  focusOrder: readonly WorkbenchWindowId[];
  detachedIds: readonly WorkbenchWindowId[];
}): WorkbenchWindowId[] {
  const ordered: WorkbenchWindowId[] = [];
  const seen = new Set<WorkbenchWindowId>();
  const detachedSet = new Set(params.detachedIds);
  const pushUnique = (id: WorkbenchWindowId) => {
    if (seen.has(id)) return;
    seen.add(id);
    ordered.push(id);
  };
  for (const id of params.focusedIds) pushUnique(id);
  for (const id of params.focusOrder) {
    if (id === "main" || detachedSet.has(id)) pushUnique(id);
  }
  pushUnique("main");
  for (const id of params.detachedIds) pushUnique(id);
  return ordered;
}
