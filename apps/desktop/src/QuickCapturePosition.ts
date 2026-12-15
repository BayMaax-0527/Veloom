export interface RectBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface WindowSize {
  width: number;
  height: number;
}

export interface QuickCaptureShadowPadding {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

/**
 * Matches `.vl-float-stage { padding: 18px 28px 40px; }` in ThemeQuickCaptureRefined.css
 * so centering aligns the visible card (not the asymmetric transparent shadow frame).
 */
export const QUICK_CAPTURE_SHADOW_PADDING: QuickCaptureShadowPadding = {
  left: 28,
  right: 28,
  top: 18,
  bottom: 40,
};

const WORK_AREA_VISIBLE_MARGIN = 8;

function hasUsableBounds(bounds: RectBounds | null | undefined): bounds is RectBounds {
  return Boolean(
    bounds &&
      Number.isFinite(bounds.x) &&
      Number.isFinite(bounds.y) &&
      Number.isFinite(bounds.width) &&
      Number.isFinite(bounds.height) &&
      bounds.width > 0 &&
      bounds.height > 0
  );
}

function clampAxis(value: number, min: number, max: number): number {
  if (min > max) return Math.round((min + max) / 2);
  return Math.round(Math.max(min, Math.min(max, value)));
}

/**
 * Dynamically centers the Quick Capture floating card at the geometric center
 * of the main application window (or the active display work area when the main
 * window is hidden/minimized/unavailable), then clamps the visible card safely
 * within the display work area. Never relies on a hardcoded screen position.
 */
export function computeQuickCaptureWindowPosition(options: {
  mainWindowBounds?: RectBounds | null;
  floatSize: WindowSize;
  workArea: RectBounds;
  padding?: QuickCaptureShadowPadding;
}): { x: number; y: number } {
  const { mainWindowBounds, floatSize, workArea } = options;
  const pad = options.padding ?? QUICK_CAPTURE_SHADOW_PADDING;
  const anchor = hasUsableBounds(mainWindowBounds) ? mainWindowBounds : workArea;

  const anchorCenterX = anchor.x + anchor.width / 2;
  const anchorCenterY = anchor.y + anchor.height / 2;

  const cardCenterOffsetX = (floatSize.width + pad.left - pad.right) / 2;
  const cardCenterOffsetY = (floatSize.height + pad.top - pad.bottom) / 2;

  const rawX = anchorCenterX - cardCenterOffsetX;
  const rawY = anchorCenterY - cardCenterOffsetY;

  const minWinX = workArea.x + WORK_AREA_VISIBLE_MARGIN - pad.left;
  const maxWinX = workArea.x + workArea.width - WORK_AREA_VISIBLE_MARGIN - (floatSize.width - pad.right);
  const minWinY = workArea.y + WORK_AREA_VISIBLE_MARGIN - pad.top;
  const maxWinY = workArea.y + workArea.height - WORK_AREA_VISIBLE_MARGIN - (floatSize.height - pad.bottom);

  return {
    x: clampAxis(rawX, minWinX, maxWinX),
    y: clampAxis(rawY, minWinY, maxWinY),
  };
}
