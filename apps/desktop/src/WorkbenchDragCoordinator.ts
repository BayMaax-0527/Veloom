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
import {
  buildGhostOverlayHtml,
  ElectronDragGhostOverlay,
  resolveGhostPresentation,
  type WorkbenchDragGhostController,
  type WorkbenchDragGhostPresentation,
  type WorkbenchDragGhostState,
  type WorkbenchDragGhostVariant,
} from "./WorkbenchDragGhost.js";

export {
  buildGhostOverlayHtml,
  ElectronDragGhostOverlay,
  resolveGhostPresentation,
  type WorkbenchDragGhostController,
  type WorkbenchDragGhostPresentation,
  type WorkbenchDragGhostState,
  type WorkbenchDragGhostVariant,
};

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

const FALLBACK_WORK_AREA: DisplayWorkArea = { x: 0, y: 0, width: 1440, height: 900 };
const DRAGGED_WINDOW_MIN_VISIBLE_X = 120;
const DRAGGED_WINDOW_MIN_TITLEBAR_Y = 40;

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
  initialBounds?: WorkbenchBounds;
  grabOffset?: WorkbenchScreenPoint;
  excludeSourceFromHitTest?: boolean;
  awaitingThumbnailHide?: boolean;
  thumbnailDataUrl?: string | null;
  startedAt: number;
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

/**
 * Permissive bounds clamp used only during live user window drags so windows can
 * glide smoothly across multi-monitor edges without getting trapped inside one screen,
 * while guaranteeing the titlebar remains reachable.
 */
export function clampDraggedWindowBounds(
  bounds: WorkbenchBounds,
  workArea: DisplayWorkArea
): WorkbenchBounds {
  const safeWork = isValidWorkArea(workArea) ? workArea : FALLBACK_WORK_AREA;
  const width = Math.max(MIN_DETACHED_WIDTH, Math.round(bounds.width));
  const height = Math.max(MIN_DETACHED_HEIGHT, Math.round(bounds.height));
  const visibleX = Math.min(DRAGGED_WINDOW_MIN_VISIBLE_X, width);
  const minX = Math.round(safeWork.x) - width + visibleX;
  const maxX = Math.round(safeWork.x + safeWork.width) - visibleX;
  const minY = Math.round(safeWork.y);
  const maxY = Math.round(safeWork.y + safeWork.height) - DRAGGED_WINDOW_MIN_TITLEBAR_Y;
  const x = Math.min(Math.max(Math.round(bounds.x), minX), Math.max(minX, maxX));
  const y = Math.min(Math.max(Math.round(bounds.y), minY), Math.max(minY, maxY));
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
  excludeSourceFromHitTest?: boolean;
  dockToSpaceHint?: boolean;
  tabStripHitSlopX?: number;
  tabStripHitSlopY?: number;
}): WorkbenchDropTargetState {
  const slopX = params.tabStripHitSlopX ?? TAB_STRIP_HIT_SLOP_X;
  const slopY = params.tabStripHitSlopY ?? TAB_STRIP_HIT_SLOP_Y;

  for (const candidate of params.candidatesFrontToBack) {
    if (!candidate.visible || candidate.minimized) continue;
    if (
      (params.mode === "window" || params.excludeSourceFromHitTest) &&
      candidate.windowId === params.sourceWindowId
    ) {
      continue;
    }

    const bounds = candidate.contentBounds;
    const localX = params.cursor.x - bounds.x;
    const localY = params.cursor.y - bounds.y;

    if (
      candidate.zones.tabStripRect &&
      pointInRect(localX, localY, candidate.zones.tabStripRect, slopX, slopY)
    ) {
      if (candidate.droppable === false) {
        return {
          targetWindowId: candidate.windowId,
          mode: "tabstrip",
          active: false,
          blockedReason: "cross_project",
          dragId: params.dragId,
          sourceWindowId: params.sourceWindowId,
          tabIds: [...params.tabIds],
        };
      }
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
      candidate.windowId === "main" &&
      params.sourceWindowId !== "main" &&
      candidate.zones.rightEdgeDockRect &&
      pointInRect(localX, localY, candidate.zones.rightEdgeDockRect, slopX, slopY)
    ) {
      if (candidate.droppable === false) {
        return {
          targetWindowId: "main",
          mode: "edge",
          active: false,
          blockedReason: "cross_project",
          dragId: params.dragId,
          sourceWindowId: params.sourceWindowId,
          tabIds: [...params.tabIds],
        };
      }
      return {
        targetWindowId: "main",
        mode: "edge",
        active: true,
        dragId: params.dragId,
        sourceWindowId: params.sourceWindowId,
        tabIds: [...params.tabIds],
        ...(params.dockToSpaceHint !== undefined ? { dockToSpaceHint: params.dockToSpaceHint } : {}),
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
    (a.blockedReason ?? null) === (b.blockedReason ?? null) &&
    Boolean(a.dockToSpaceHint) === Boolean(b.dockToSpaceHint) &&
    a.dragId === b.dragId &&
    a.sourceWindowId === b.sourceWindowId
  );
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

  private buildVariantHints(maxWindows: number): Record<WorkbenchDragGhostVariant, string> {
    return {
      new: tWorkbench(WORKBENCH_WINDOW_I18N_KEYS.dragGhostNewWindow),
      merge: tWorkbench(WORKBENCH_WINDOW_I18N_KEYS.dragGhostMerge),
      dock: tWorkbench(WORKBENCH_WINDOW_I18N_KEYS.dragGhostDockMain),
      move: tWorkbench(WORKBENCH_WINDOW_I18N_KEYS.dragGhostMoveWindow),
      cross_project: tWorkbench(WORKBENCH_WINDOW_I18N_KEYS.dragGhostCrossProject),
      limit: tWorkbench(WORKBENCH_WINDOW_I18N_KEYS.dragGhostLimitReached, {
        max: maxWindows || MAX_DETACHED_WORKBENCH_WINDOWS,
      }),
    };
  }

  private resolveGhostState(
    session: ActiveWorkbenchDragSession,
    target: WorkbenchDropTargetState,
    options: {
      dark: boolean;
      canCreateNewWindow: boolean;
      maxWindows: number;
      willMoveExistingWindow: boolean;
      dockToSpaceHint?: boolean;
    }
  ): WorkbenchDragGhostState {
    const variantHints = this.buildVariantHints(options.maxWindows);
    const shared = {
      label: session.label,
      dark: options.dark,
      iconKind: session.iconKind,
      tabCount: session.tabIds.length,
      thumbnailDataUrl: session.thumbnailDataUrl ?? null,
      variantHints,
    };
    if (target.blockedReason === "cross_project") {
      return {
        ...shared,
        hint: variantHints.cross_project,
        tone: "warning",
        presentation: "tabpill",
        variant: "cross_project",
      };
    }
    if (
      target.mode === "tabstrip" &&
      target.active &&
      target.targetWindowId &&
      target.targetWindowId !== session.sourceWindowId
    ) {
      return {
        ...shared,
        hint: variantHints.merge,
        tone: "accent",
        presentation: "tabpill",
        variant: "merge",
      };
    }
    if (target.mode === "edge" && target.active && target.targetWindowId === "main") {
      return {
        ...shared,
        hint: options.dockToSpaceHint
          ? tWorkbench(WORKBENCH_WINDOW_I18N_KEYS.dragGhostDockSpace)
          : variantHints.dock,
        tone: "accent",
        presentation: "tabpill",
        variant: "dock",
      };
    }
    if (options.willMoveExistingWindow) {
      return {
        ...shared,
        hint: variantHints.move,
        tone: "default",
        presentation: "thumbnail",
        variant: "move",
      };
    }
    if (!options.canCreateNewWindow) {
      return {
        ...shared,
        hint: variantHints.limit,
        tone: "warning",
        presentation: "thumbnail",
        variant: "limit",
      };
    }
    return {
      ...shared,
      hint: variantHints.new,
      tone: "default",
      presentation: "thumbnail",
      variant: "new",
    };
  }

  setActiveThumbnail(dragId: string, dataUrl: string): void {
    if (!this.activeDrag || this.activeDrag.dragId !== dragId) return;
    this.activeDrag.thumbnailDataUrl = dataUrl;
    this.ghostOverlay?.setThumbnail?.(dataUrl);
  }

  private shouldShowGhostForTarget(
    session: ActiveWorkbenchDragSession,
    target: WorkbenchDropTargetState
  ): boolean {
    if (session.mode === "window") {
      return Boolean(
        target.blockedReason === "cross_project" ||
          (target.active &&
            (target.mode === "tabstrip" || target.mode === "edge") &&
            target.targetWindowId !== session.sourceWindowId)
      );
    }
    const isSelfStripHover = target.mode === "tabstrip" && target.targetWindowId === session.sourceWindowId;
    return !isSelfStripHover;
  }

  startDrag(params: {
    sourceWindowId: WorkbenchWindowId;
    mode: WorkbenchDragMode;
    tabIds: string[];
    label: string;
    iconKind?: string;
    windowOffset?: WorkbenchScreenPoint;
    initialBounds?: WorkbenchBounds;
    grabOffset?: WorkbenchScreenPoint;
    excludeSourceFromHitTest?: boolean;
    cursor: WorkbenchScreenPoint;
    candidatesFrontToBack: readonly DropZoneCandidate[];
    dark: boolean;
    canCreateNewWindow: boolean;
    maxWindows: number;
    willMoveExistingWindow: boolean;
    dockToSpaceHint?: boolean;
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
      initialBounds: params.initialBounds ? { ...params.initialBounds } : undefined,
      grabOffset: params.grabOffset ? { ...params.grabOffset } : undefined,
      excludeSourceFromHitTest: params.excludeSourceFromHitTest,
      thumbnailDataUrl: null,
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
      excludeSourceFromHitTest: session.excludeSourceFromHitTest,
      dockToSpaceHint: params.dockToSpaceHint,
    });
    this.lastDropTarget = dropTarget;
    if (params.showGhost && this.shouldShowGhostForTarget(session, dropTarget)) {
      this.ghostOverlay = this.createGhostOverlay();
      this.ghostOverlay?.show(params.cursor, this.resolveGhostState(session, dropTarget, params));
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
    dockToSpaceHint?: boolean;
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
      excludeSourceFromHitTest: session.excludeSourceFromHitTest,
      dockToSpaceHint: params.dockToSpaceHint,
    });
    const changed = !dropTargetsEqual(this.lastDropTarget, next);
    this.lastDropTarget = next;
    if (params.showGhost) {
      if (!this.shouldShowGhostForTarget(session, next)) {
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
      excludeSourceFromHitTest: session.excludeSourceFromHitTest,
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

  if (dropTarget.blockedReason === "cross_project") {
    if (movingWholeDetached && isSourceDetached) {
      return {
        kind: "move_existing",
        sourceWindowId: session.sourceWindowId,
        repositionToCursor: session.mode !== "window",
      };
    }
    return { kind: "noop", targetWindowId: session.sourceWindowId };
  }

  if (dropTarget.mode === "edge" && dropTarget.active && dropTarget.targetWindowId === "main") {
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
    if (dropTarget.targetWindowId === session.sourceWindowId || !dropTarget.active) {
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
