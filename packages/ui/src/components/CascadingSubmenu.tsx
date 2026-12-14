import type React from "react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

export interface FlyoutPlacementInput {
  anchorRect: { top: number; bottom: number; left: number; right: number };
  parentRect: { top: number; bottom: number; left: number; right: number };
  flyoutWidth: number;
  flyoutHeight: number;
  viewportWidth: number;
  viewportHeight: number;
  gap?: number;
  margin?: number;
  preferSide?: "right" | "left";
}

export interface FlyoutPlacementResult {
  left: number;
  top: number;
  side: "right" | "left";
}

export function computeFlyoutPosition(input: FlyoutPlacementInput): FlyoutPlacementResult {
  const gap = input.gap ?? 6;
  const margin = input.margin ?? 8;
  const preferSide = input.preferSide ?? "right";
  const { anchorRect, parentRect, flyoutWidth, flyoutHeight, viewportWidth, viewportHeight } = input;

  const rightLeft = parentRect.right + gap;
  const leftLeft = parentRect.left - gap - flyoutWidth;
  const fitsRight = rightLeft + flyoutWidth <= viewportWidth - margin;
  const fitsLeft = leftLeft >= margin;
  const spaceRight = viewportWidth - parentRect.right;
  const spaceLeft = parentRect.left;

  let side: "right" | "left";
  if (preferSide === "left") {
    side = fitsLeft || (!fitsRight && spaceLeft >= spaceRight) ? "left" : "right";
  } else {
    side = fitsRight || (!fitsLeft && spaceRight >= spaceLeft) ? "right" : "left";
  }

  const rawLeft = side === "right" ? rightLeft : leftLeft;
  const maxLeft = Math.max(margin, viewportWidth - margin - flyoutWidth);
  const left = Math.round(Math.max(margin, Math.min(rawLeft, maxLeft)));

  const rawTop = anchorRect.top - 4;
  const maxTop = Math.max(margin, viewportHeight - margin - flyoutHeight);
  const top = Math.round(Math.max(margin, Math.min(rawTop, maxTop)));

  return { left, top, side };
}

export function isWithinCascadingGroup(
  target: EventTarget | null,
  rootEl: HTMLElement | null,
  groupId: string
): boolean {
  if (!(target instanceof Node)) return false;
  if (rootEl?.contains(target)) return true;
  if (target instanceof Element) {
    return Boolean(target.closest(`[data-vl-submenu-group="${groupId}"]`));
  }
  return Boolean(target.parentElement?.closest(`[data-vl-submenu-group="${groupId}"]`));
}

export function useHoverSubmenuController<T extends string>(closeDelayMs = 140) {
  const [activeKey, setActiveKey] = useState<T | null>(null);
  const closeTimerRef = useRef<number | null>(null);

  const cancelClose = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const openSubmenu = useCallback(
    (key: T) => {
      cancelClose();
      setActiveKey(key);
    },
    [cancelClose]
  );

  const closeSubmenuImmediate = useCallback(() => {
    cancelClose();
    setActiveKey(null);
  }, [cancelClose]);

  const scheduleClose = useCallback(() => {
    cancelClose();
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      setActiveKey(null);
    }, closeDelayMs);
  }, [cancelClose, closeDelayMs]);

  useEffect(() => cancelClose, [cancelClose]);

  return {
    activeKey,
    openSubmenu,
    closeSubmenuImmediate,
    scheduleClose,
    cancelClose,
  };
}

export interface CascadingSubmenuPortalProps {
  open: boolean;
  anchorEl: HTMLElement | null;
  parentEl: HTMLElement | null;
  groupId: string;
  ariaLabel: string;
  className?: string;
  preferSide?: "right" | "left";
  zIndex?: number;
  onMouseEnter?: () => void;
  onMouseLeave?: () => void;
  children: React.ReactNode;
}

export function CascadingSubmenuPortal({
  open,
  anchorEl,
  parentEl,
  groupId,
  ariaLabel,
  className = "",
  preferSide = "right",
  zIndex = 1320,
  onMouseEnter,
  onMouseLeave,
  children,
}: CascadingSubmenuPortalProps) {
  const flyoutRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<FlyoutPlacementResult | null>(null);

  const updatePosition = useCallback(() => {
    const flyout = flyoutRef.current;
    const anchor = anchorEl;
    const parent = parentEl ?? anchorEl;
    if (!flyout || !anchor || !parent) return;
    const anchorRect = anchor.getBoundingClientRect();
    const parentRect = parent.getBoundingClientRect();
    if (anchorRect.width === 0 && anchorRect.height === 0) return;
    const next = computeFlyoutPosition({
      anchorRect,
      parentRect,
      flyoutWidth: flyout.offsetWidth || 220,
      flyoutHeight: flyout.offsetHeight || 160,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      preferSide,
    });
    setPos((prev) =>
      prev && prev.left === next.left && prev.top === next.top && prev.side === next.side ? prev : next
    );
  }, [anchorEl, parentEl, preferSide]);

  useLayoutEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    updatePosition();
    const flyout = flyoutRef.current;
    let ro: ResizeObserver | null = null;
    if (flyout && typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(() => updatePosition());
      ro.observe(flyout);
    }
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
    };
  }, [open, updatePosition]);

  if (!open || !anchorEl || typeof document === "undefined") return null;

  return createPortal(
    <div
      ref={flyoutRef}
      role="menu"
      aria-label={ariaLabel}
      data-vl-submenu-group={groupId}
      data-side={pos?.side ?? preferSide}
      className={`vl-cascading-flyout${className ? ` ${className}` : ""}`}
      style={{
        position: "fixed",
        left: pos ? pos.left : -9999,
        top: pos ? pos.top : -9999,
        zIndex,
        visibility: pos ? "visible" : "hidden",
      }}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
    >
      {children}
    </div>,
    document.body
  );
}
