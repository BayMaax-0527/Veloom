import type React from "react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

export interface FloatingSelectionAnchor {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

export interface FloatingSelectionBarProps {
  /** Static viewport-relative anchor rect (optional when `getAnchor` is provided). */
  anchor?: FloatingSelectionAnchor | null;
  /** Recomputes the viewport-relative anchor rect on mount, scroll, resize, and layout changes. */
  getAnchor?: () => FloatingSelectionAnchor | null;
  /** Scrollable host container used to track scrolling and hide when scrolled out of view. */
  boundaryRef?: React.RefObject<HTMLElement | null>;
  /** Optional inner content element (e.g. zoomed PDF canvas box) whose resize triggers repositioning. */
  observeRef?: React.RefObject<HTMLElement | null>;
  /** Key whose changes trigger an immediate position re-measurement (e.g. selection text or mode). */
  repositionKey?: string | number | boolean | null;
  ariaLabel?: string;
  className?: string;
  children: React.ReactNode;
}

const GAP_PX = 8;
const EDGE_MARGIN_PX = 12;

export function rectToFloatingAnchor(rect: DOMRect | null | undefined): FloatingSelectionAnchor | null {
  if (!rect) return null;
  if (rect.width === 0 && rect.height === 0 && rect.top === 0 && rect.left === 0) return null;
  return { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right };
}

export function getWindowSelectionAnchor(): FloatingSelectionAnchor | null {
  if (typeof window === "undefined") return null;
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
  return rectToFloatingAnchor(sel.getRangeAt(0).getBoundingClientRect());
}

function isRealLayoutViewport(): boolean {
  if (typeof document === "undefined") return false;
  const r = document.documentElement.getBoundingClientRect();
  return r.width > 0 || r.height > 0;
}

function isHostHidden(el: HTMLElement | null): boolean {
  if (!el) return false;
  if (!el.isConnected) return true;
  if (typeof el.checkVisibility === "function") {
    if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) {
      return true;
    }
  }
  for (let cur: HTMLElement | null = el; cur; cur = cur.parentElement) {
    if (cur.hidden) return true;
    if (typeof window !== "undefined") {
      const style = window.getComputedStyle(cur);
      if (style.display === "none" || style.visibility === "hidden") return true;
    }
  }
  if (isRealLayoutViewport()) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return true;
  }
  return false;
}

/**
 * Shared floating nearby selection capsule used across PDF, Excel, Word, PPT,
 * Markdown (preview/source), and Code viewers.
 * Renders via portal right above (or below) the user's selection instead of
 * consuming a bottom full-width strip that competes with the quick-chat launcher.
 */
export function FloatingSelectionBar({
  anchor = null,
  getAnchor,
  boundaryRef,
  observeRef,
  repositionKey,
  ariaLabel,
  className = "",
  children,
}: FloatingSelectionBarProps) {
  const originRef = useRef<HTMLSpanElement | null>(null);
  const barRef = useRef<HTMLDivElement | null>(null);
  const getAnchorRef = useRef(getAnchor);
  getAnchorRef.current = getAnchor;
  const [layout, setLayout] = useState<{
    top: number;
    left: number;
    maxWidth?: number;
    narrow: boolean;
    visible: boolean;
  }>({
    top: -9999,
    left: -9999,
    maxWidth: undefined,
    narrow: false,
    visible: false,
  });

  const updatePosition = useCallback(() => {
    const bar = barRef.current;
    if (!bar) return;

    const boundaryEl = boundaryRef?.current ?? null;
    const hostEl = boundaryEl ?? originRef.current?.parentElement ?? null;
    if (isHostHidden(hostEl)) {
      setLayout((prev) =>
        prev.visible || prev.top !== -9999
          ? { top: -9999, left: -9999, maxWidth: undefined, narrow: false, visible: false }
          : prev
      );
      return;
    }

    const rawAnchor = getAnchorRef.current ? getAnchorRef.current() : anchor;
    const barRect = bar.getBoundingClientRect();
    const rawBarW = barRect.width || 240;
    const barH = barRect.height || 38;
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 800;

    const bRect = boundaryEl ? boundaryEl.getBoundingClientRect() : null;
    const hasRealBoundary = Boolean(bRect && bRect.width > 0 && bRect.height > 0);
    const boundaryMaxWidth =
      hasRealBoundary && bRect ? Math.floor(Math.min(640, Math.max(160, bRect.width - 16))) : undefined;
    const narrow = Boolean(boundaryMaxWidth !== undefined && boundaryMaxWidth < 460);
    const barW = boundaryMaxWidth !== undefined ? Math.min(rawBarW, boundaryMaxWidth) : rawBarW;

    if (!rawAnchor) {
      if (hasRealBoundary && bRect) {
        const minL = Math.max(EDGE_MARGIN_PX, bRect.left + 8);
        const maxL = Math.min(vw - barW - EDGE_MARGIN_PX, bRect.right - barW - 8);
        const centered = Math.round(bRect.left + (bRect.width - barW) / 2);
        const left =
          maxL >= minL
            ? Math.max(minL, Math.min(maxL, centered))
            : Math.max(EDGE_MARGIN_PX, Math.min(vw - barW - EDGE_MARGIN_PX, centered));
        const top = Math.max(56, Math.min(vh - barH - 20, Math.round(bRect.top + 16)));
        setLayout({ top, left, maxWidth: boundaryMaxWidth, narrow, visible: true });
      } else if (isRealLayoutViewport() && boundaryEl) {
        // Real viewport where boundary collapsed to 0x0 — keep hidden instead of parking top-left
        setLayout((prev) =>
          prev.visible || prev.top !== -9999
            ? { top: -9999, left: -9999, maxWidth: undefined, narrow: false, visible: false }
            : prev
        );
      } else {
        // Standalone / jsdom fallback
        setLayout({ top: 64, left: 24, maxWidth: boundaryMaxWidth, narrow, visible: true });
      }
      return;
    }

    if (hasRealBoundary && bRect) {
      // Hide gracefully when the anchored selection scrolls completely outside the stage viewport
      if (rawAnchor.bottom < bRect.top + 2 || rawAnchor.top > bRect.bottom - 2) {
        setLayout((prev) =>
          prev.visible || prev.top !== -9999
            ? { top: -9999, left: -9999, maxWidth: undefined, narrow: false, visible: false }
            : prev
        );
        return;
      }
    }

    const minLeft = hasRealBoundary && bRect ? Math.max(EDGE_MARGIN_PX, bRect.left + 8) : EDGE_MARGIN_PX;
    const maxLeft =
      hasRealBoundary && bRect
        ? Math.min(vw - barW - EDGE_MARGIN_PX, bRect.right - barW - 8)
        : vw - barW - EDGE_MARGIN_PX;
    const centerLeft = (rawAnchor.left + rawAnchor.right) / 2 - barW / 2;
    const left = Math.round(
      maxLeft >= minLeft
        ? Math.max(minLeft, Math.min(maxLeft, centerLeft))
        : Math.max(minLeft, Math.min(vw - barW - EDGE_MARGIN_PX, centerLeft))
    );

    const minTop = hasRealBoundary && bRect ? Math.max(52, bRect.top + 8) : 52;
    const maxTop =
      hasRealBoundary && bRect ? Math.min(vh - barH - 16, bRect.bottom - barH - 8) : vh - barH - 16;

    const aboveTop = rawAnchor.top - barH - GAP_PX;
    const belowTop = rawAnchor.bottom + GAP_PX;
    const chosenTop = aboveTop >= minTop ? aboveTop : belowTop <= maxTop ? belowTop : aboveTop;
    const top = Math.round(Math.max(minTop, Math.min(Math.max(minTop, maxTop), chosenTop)));

    setLayout({ top, left, maxWidth: boundaryMaxWidth, narrow, visible: true });
  }, [anchor, boundaryRef]);

  useLayoutEffect(() => {
    updatePosition();
  }, [updatePosition, repositionKey]);

  useEffect(() => {
    let raf = 0;
    const schedule = () => {
      if (raf) return;
      raf = window.requestAnimationFrame(() => {
        raf = 0;
        updatePosition();
      });
    };
    const boundaryEl = boundaryRef?.current ?? null;
    const hostEl = boundaryEl ?? originRef.current?.parentElement ?? null;
    updatePosition();

    boundaryEl?.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("scroll", schedule, { passive: true, capture: true });
    window.addEventListener("resize", schedule, { passive: true });

    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(schedule) : null;
    if (barRef.current && ro) ro.observe(barRef.current);
    if (hostEl && ro) ro.observe(hostEl);
    const observedEl = observeRef?.current ?? null;
    if (observedEl && ro && observedEl !== hostEl && observedEl !== barRef.current) {
      ro.observe(observedEl);
    }

    const io = typeof IntersectionObserver !== "undefined" ? new IntersectionObserver(schedule) : null;
    if (hostEl && io) io.observe(hostEl);

    // Watch ancestor visibility toggles (e.g. .vl-preserved-page[hidden] when leaving Space)
    const mo =
      typeof MutationObserver !== "undefined"
        ? new MutationObserver(() => {
            updatePosition();
          })
        : null;
    if (mo && hostEl) {
      for (
        let cur: HTMLElement | null = hostEl;
        cur && cur !== document.documentElement;
        cur = cur.parentElement
      ) {
        mo.observe(cur, { attributes: true, attributeFilter: ["hidden", "style", "class"] });
      }
    }

    return () => {
      if (raf) window.cancelAnimationFrame(raf);
      boundaryEl?.removeEventListener("scroll", schedule);
      window.removeEventListener("scroll", schedule, true);
      window.removeEventListener("resize", schedule);
      ro?.disconnect();
      io?.disconnect();
      mo?.disconnect();
    };
  }, [boundaryRef, observeRef, updatePosition]);

  const handleMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement | null;
    if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA")) return;
    e.preventDefault();
    e.stopPropagation();
  };

  const portalNode = (
    <div
      ref={barRef}
      role="toolbar"
      aria-label={ariaLabel}
      aria-hidden={!layout.visible || undefined}
      className={`vl-doc-selection-float${layout.visible ? "" : " is-hidden"}${layout.narrow ? " is-narrow" : ""}${className ? ` ${className}` : ""}`}
      style={{
        top: layout.top,
        left: layout.left,
        ...(layout.maxWidth !== undefined ? { maxWidth: layout.maxWidth } : {}),
      }}
      onMouseDown={handleMouseDown}
    >
      {children}
    </div>
  );

  return (
    <>
      <span ref={originRef} className="vl-doc-selection-origin" aria-hidden="true" />
      {typeof document === "undefined" ? portalNode : createPortal(portalNode, document.body)}
    </>
  );
}
