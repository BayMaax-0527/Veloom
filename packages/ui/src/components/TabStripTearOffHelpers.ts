import {
  extractLowerExt,
  isChartFileName,
  isMindMapFileName,
  PDF_EXTS,
  PPT_EXTS,
  SPREADSHEET_EXTS,
  WORD_EXTS,
} from "@veloom/shared/AttachmentTypes.js";
import { t as translate } from "@veloom/shared/I18n.js";
import { isImageMediaExt } from "@veloom/shared/MediaPortals.js";
import {
  MAX_DETACHED_WORKBENCH_WINDOWS,
  type WorkbenchDragEndResult,
  type WorkbenchDragMode,
  type WorkbenchDropTargetState,
  type WorkbenchDropZonesPayload,
  type WorkbenchScreenPoint,
  type WorkbenchTabItemRect,
  type WorkbenchTabStripRect,
  type WorkbenchTransferSnapshotMap,
  type WorkbenchWindowId,
} from "@veloom/shared/WorkbenchWindowTypes.js";
import { tryGetVeloomClient } from "../services/VeloomClient.js";
import { pushFloatingToast } from "./FloatingToast.js";
import { rollbackMigratingTerminals } from "./UseWorkbenchDockSync.js";

export interface TearOffTabItem {
  id: string;
  kind: string;
  title: string;
}

export interface DragDropPreparationResult {
  ok: boolean;
  transferSnapshots?: WorkbenchTransferSnapshotMap;
  migratedTerminalTabIds?: string[];
  hadPrompt?: boolean;
}

export interface FrameHandle {
  id: number;
  viaRaf: boolean;
}

export function isTabDetachable(tab: TearOffTabItem): boolean {
  return tab.kind !== "guide" && tab.kind !== "agent";
}

export function resolveTabDragIconKind(tab: {
  kind: string;
  lang?: string;
  entry?: { name: string; ext: string };
}): string {
  if (tab.kind === "preview" && tab.entry) {
    if (isMindMapFileName(tab.entry.name)) return "mindmap";
    if (isChartFileName(tab.entry.name)) return "chart";
    const ext = (tab.entry.ext || extractLowerExt(tab.entry.name)).toLowerCase();
    if (SPREADSHEET_EXTS.has(ext) || ext === ".xls") return "spreadsheet";
    if (WORD_EXTS.has(ext)) return "word";
    if (PPT_EXTS.has(ext)) return "ppt";
    if (PDF_EXTS.has(ext)) return "pdf";
    if (isImageMediaExt(ext)) return "image";
    return "file";
  }
  if (tab.kind === "artifact" && tab.lang === "veloom-chart") return "chart";
  return tab.kind;
}

export function measurePreviewBodyRect(stripEl: HTMLElement | null): WorkbenchTabStripRect | null {
  if (!stripEl) return null;
  const pane = stripEl.closest(".right-pane");
  if (!pane) return null;
  const body = pane.querySelector<HTMLElement>(".rp-content-shell");
  return toDropRect(body?.getBoundingClientRect());
}

export function computeLocalInsertIndex(
  clientX: number,
  tabRects: readonly { left: number; width: number }[]
): number {
  for (let i = 0; i < tabRects.length; i += 1) {
    const rect = tabRects[i];
    if (rect && clientX < rect.left + rect.width / 2) return i;
  }
  return tabRects.length;
}

export function resolveReorderTargetIndex(
  fromIndex: number,
  insertIndex: number,
  tabCount: number
): number | null {
  if (tabCount <= 1 || fromIndex < 0 || fromIndex >= tabCount) return null;
  const clampedInsert = Math.max(0, Math.min(tabCount, insertIndex));
  if (clampedInsert === fromIndex || clampedInsert === fromIndex + 1) return null;
  const target = clampedInsert > fromIndex ? clampedInsert - 1 : clampedInsert;
  return Math.max(0, Math.min(tabCount - 1, target));
}

function toDropRect(rect: DOMRect | null | undefined): WorkbenchTabStripRect | null {
  if (!rect) return null;
  if (
    !Number.isFinite(rect.left) ||
    !Number.isFinite(rect.top) ||
    !Number.isFinite(rect.width) ||
    !Number.isFinite(rect.height)
  ) {
    return null;
  }
  const width = Math.max(0, Math.round(rect.width));
  const height = Math.max(0, Math.round(rect.height));
  if (width === 0 || height === 0) return null;
  return { x: Math.round(rect.left), y: Math.round(rect.top), width, height };
}

export function buildDropZonesPayload(
  windowId: WorkbenchWindowId,
  stripEl: HTMLElement | null,
  tabs: readonly TearOffTabItem[],
  slotEls: ReadonlyMap<string, HTMLElement>
): WorkbenchDropZonesPayload {
  const tabStripRect = toDropRect(stripEl?.getBoundingClientRect());
  if (!tabStripRect) return { windowId, tabStripRect: null, tabRects: [] };

  const tabRects: WorkbenchTabItemRect[] = [];
  const limit = Math.min(tabs.length, 200);
  for (let i = 0; i < limit; i += 1) {
    const tab = tabs[i];
    if (!tab) continue;
    const rect = toDropRect(slotEls.get(tab.id)?.getBoundingClientRect());
    if (rect) tabRects.push({ ...rect, tabId: tab.id, index: i });
  }
  return { windowId, tabStripRect, tabRects };
}

export function isPointerOutsideStripVertically(
  clientY: number,
  startY: number,
  stripRect: DOMRect | null | undefined,
  slopPx: number,
  fallbackDeltaPx: number
): boolean {
  if (stripRect && stripRect.height > 0) {
    return clientY < stripRect.top - slopPx || clientY > stripRect.bottom + slopPx;
  }
  return Math.abs(clientY - startY) > fallbackDeltaPx;
}

export function isPointerInsideStripReentryBand(
  clientX: number,
  clientY: number,
  startY: number,
  stripRect: DOMRect | null | undefined,
  reentrySlopY = 14,
  reentrySlopX = 16,
  fallbackDeltaPx = 18
): boolean {
  if (stripRect && stripRect.height > 0 && stripRect.width > 0) {
    return (
      clientY >= stripRect.top - reentrySlopY &&
      clientY <= stripRect.bottom + reentrySlopY &&
      clientX >= stripRect.left - reentrySlopX &&
      clientX <= stripRect.right + reentrySlopX
    );
  }
  return Math.abs(clientY - startY) <= fallbackDeltaPx;
}

export function isCloseButtonTarget(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest('.rp-tab-close, [data-tab-close="true"]'));
}

export function isInteractiveStripChild(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    Boolean(
      target.closest(
        'button, a, input, select, textarea, [role="tab"], [role="tablist"], [role="menu"], .rp-tab, .rp-tab-slot, .rp-strip-controls, .rp-add-btn'
      )
    )
  );
}

export function trySetPointerCapture(el: HTMLElement | null, pointerId: number): boolean {
  if (!el || typeof el.setPointerCapture !== "function") return false;
  try {
    el.setPointerCapture(pointerId);
    return true;
  } catch {
    return false;
  }
}

export function tryReleasePointerCapture(el: HTMLElement | null, pointerId: number): void {
  if (!el || typeof el.releasePointerCapture !== "function") return;
  try {
    el.releasePointerCapture(pointerId);
  } catch {
    // Ignore when capture was already released or element unmounted.
  }
}

export function scheduleAnimationFrame(cb: () => void): FrameHandle {
  if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
    return { id: window.requestAnimationFrame(cb), viaRaf: true };
  }
  return { id: globalThis.setTimeout(cb, 16) as unknown as number, viaRaf: false };
}

export function cancelScheduledFrame(handle: FrameHandle | null): void {
  if (!handle) return;
  if (handle.viaRaf && typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") {
    window.cancelAnimationFrame(handle.id);
  } else {
    globalThis.clearTimeout(handle.id);
  }
}

export function attachWindowDragListeners(handlers: {
  onMove: (ev: PointerEvent) => void;
  onUp: (ev: PointerEvent) => void;
  onCancel: (ev: PointerEvent) => void;
  onEscape: (ev: KeyboardEvent) => void;
}): () => void {
  if (typeof window === "undefined") return () => {};
  const onKeyDown = (ev: KeyboardEvent) => {
    if (ev.key === "Escape") handlers.onEscape(ev);
  };
  window.addEventListener("pointermove", handlers.onMove);
  window.addEventListener("pointerup", handlers.onUp);
  window.addEventListener("pointercancel", handlers.onCancel);
  window.addEventListener("keydown", onKeyDown, true);
  return () => {
    window.removeEventListener("pointermove", handlers.onMove);
    window.removeEventListener("pointerup", handlers.onUp);
    window.removeEventListener("pointercancel", handlers.onCancel);
    window.removeEventListener("keydown", onKeyDown, true);
  };
}

export function extractDropScreenPoint(ev?: PointerEvent | null): WorkbenchScreenPoint | undefined {
  if (!ev) return undefined;
  if (!Number.isFinite(ev.screenX) || !Number.isFinite(ev.screenY)) return undefined;
  if (ev.screenX === 0 && ev.screenY === 0) return undefined;
  return { x: Math.round(ev.screenX), y: Math.round(ev.screenY) };
}

function surfaceDragEndError(mode: WorkbenchDragMode, res: WorkbenchDragEndResult): void {
  if (res.ok || res.errorCode === "no_active_drag") return;
  if (res.errorCode === "max_windows_reached") {
    pushFloatingToast(translate("dr.wb.maxWindowsReached", { max: MAX_DETACHED_WORKBENCH_WINDOWS }), {
      scope: "right",
      tone: "error",
    });
    return;
  }
  const errorText = res.error || res.errorCode || "unknown";
  const message =
    mode === "window"
      ? translate("dr.wb.dockFailed", { error: errorText })
      : translate("dr.wb.mergeFailed", { error: errorText });
  pushFloatingToast(message, { scope: "right", tone: "error" });
}

export interface DispatchIpcDragEndParams {
  sourceWindowId: WorkbenchWindowId;
  mode: WorkbenchDragMode;
  cancelled: boolean;
  startPromise: Promise<unknown> | null;
  lastMovePromise?: Promise<unknown> | null;
  flushFinalMove?: boolean;
  getDropTarget?: () => WorkbenchDropTargetState | null;
  dropCursorScreenPoint?: WorkbenchScreenPoint;
  prepareDrop?: (
    dropTarget: WorkbenchDropTargetState | null
  ) => Promise<DragDropPreparationResult> | DragDropPreparationResult;
  resolveSnapshots?: () => Promise<WorkbenchTransferSnapshotMap | undefined>;
}

export function dispatchIpcDragEnd({
  sourceWindowId,
  mode,
  cancelled,
  startPromise,
  lastMovePromise,
  flushFinalMove = false,
  getDropTarget,
  dropCursorScreenPoint,
  prepareDrop,
  resolveSnapshots,
}: DispatchIpcDragEndParams): void {
  const wb = tryGetVeloomClient()?.workbench;
  if (!wb?.dragEnd) return;
  const run = async () => {
    if (startPromise) {
      try {
        await startPromise;
      } catch {
        // Proceed to close drag session even if dragStart failed.
      }
    }
    if (lastMovePromise) {
      try {
        await lastMovePromise;
      } catch {
        // Ignore transient dragMove errors before dragEnd.
      }
    }

    let effectiveCancelled = cancelled;
    let transferSnapshots: WorkbenchTransferSnapshotMap | undefined;
    let migratedTerminalTabIds: string[] = [];
    let preserveDropPoint = false;

    if (!effectiveCancelled && prepareDrop) {
      let resolvedDropTarget = getDropTarget?.() ?? null;
      if (flushFinalMove && wb.dragMove) {
        try {
          const finalMove = await wb.dragMove({
            sourceWindowId,
            ...(dropCursorScreenPoint ? { cursorScreenPoint: dropCursorScreenPoint } : {}),
          });
          if (finalMove && finalMove.dropTarget !== undefined) {
            resolvedDropTarget = finalMove.dropTarget;
          }
        } catch {
          // Fall back to last observed dropTarget if final hit-test fails.
        }
      }
      try {
        const prep = await prepareDrop(resolvedDropTarget);
        if (!prep.ok) {
          effectiveCancelled = true;
        } else {
          transferSnapshots = prep.transferSnapshots;
          migratedTerminalTabIds = prep.migratedTerminalTabIds ?? [];
          preserveDropPoint = Boolean(prep.hadPrompt);
        }
      } catch {
        effectiveCancelled = true;
      }
    } else if (!effectiveCancelled && resolveSnapshots) {
      try {
        transferSnapshots = await resolveSnapshots();
      } catch {
        transferSnapshots = undefined;
      }
    }

    let res: WorkbenchDragEndResult | undefined;
    try {
      res = await wb.dragEnd({
        sourceWindowId,
        cancelled: effectiveCancelled,
        ...(preserveDropPoint && dropCursorScreenPoint ? { cursorScreenPoint: dropCursorScreenPoint } : {}),
        ...(transferSnapshots && !effectiveCancelled ? { transferSnapshots } : {}),
      });
    } catch {
      res = undefined;
    }

    if (!effectiveCancelled && res && !res.ok) {
      surfaceDragEndError(mode, res);
    }

    if (
      migratedTerminalTabIds.length > 0 &&
      (effectiveCancelled ||
        !res ||
        !res.ok ||
        res.action === "cancelled" ||
        res.action === "noop" ||
        res.action === "moved")
    ) {
      rollbackMigratingTerminals(migratedTerminalTabIds);
    }
  };
  void run();
}
