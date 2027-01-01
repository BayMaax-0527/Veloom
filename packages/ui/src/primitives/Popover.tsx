import type React from "react";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import styles from "./Popover.module.css";

export type PopoverAlign = "start" | "end" | "center";
export type PopoverSide = "bottom" | "top";

export interface PopoverProps {
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  align?: PopoverAlign;
  side?: PopoverSide;
  /** Render the popover panel into document.body so overflow:hidden parents never clip it. */
  portal?: boolean;
  ariaLabel?: string;
  trigger: (props: {
    open: boolean;
    toggle: () => void;
    "aria-expanded": boolean;
    "aria-controls": string;
    "aria-haspopup": "dialog";
  }) => React.ReactNode;
  children: React.ReactNode | ((helpers: { close: () => void }) => React.ReactNode);
  className?: string;
  panelClassName?: string;
}

export function Popover({
  open: controlledOpen,
  defaultOpen = false,
  onOpenChange,
  align = "start",
  side = "bottom",
  portal = true,
  ariaLabel,
  trigger,
  children,
  className,
  panelClassName,
}: PopoverProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen);
  const isOpen = controlledOpen !== undefined ? controlledOpen : uncontrolledOpen;
  const anchorRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const panelId = useId();
  const [portalStyle, setPortalStyle] = useState<React.CSSProperties | undefined>(undefined);

  const setOpen = useCallback(
    (next: boolean) => {
      if (controlledOpen === undefined) setUncontrolledOpen(next);
      onOpenChange?.(next);
    },
    [controlledOpen, onOpenChange]
  );

  const close = useCallback(() => setOpen(false), [setOpen]);
  const toggle = useCallback(() => setOpen(!isOpen), [isOpen, setOpen]);

  const updatePortalPosition = useCallback(() => {
    if (!portal || !anchorRef.current) return;
    const rect = anchorRef.current.getBoundingClientRect();
    const gap = 6;
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 800;
    const width = panelRef.current?.offsetWidth ?? 0;
    const height = panelRef.current?.offsetHeight ?? 0;
    const style: React.CSSProperties = {
      position: "fixed",
      right: "auto",
      bottom: "auto",
      margin: 0,
    };
    const fitsBottom = rect.bottom + gap + height <= vh - 8;
    const fitsTop = rect.top - gap - height >= 8;
    const placeTop = side === "top" ? fitsTop || !fitsBottom : !fitsBottom && fitsTop;
    if (placeTop) {
      style.bottom = Math.max(8, vh - rect.top + gap);
      style.top = "auto";
    } else {
      const clampedHeight = height > 0 ? Math.min(height, vh - 16) : 48;
      style.top = Math.max(8, Math.min(vh - clampedHeight - 8, rect.bottom + gap));
    }
    if (align === "center") {
      style.left = Math.max(8, Math.min(vw - width - 8, (rect.left + rect.right - width) / 2));
    } else if (align === "end") {
      if (width > 0) {
        style.left = Math.max(8, Math.min(vw - width - 8, rect.right - width));
        style.right = "auto";
      } else {
        style.right = Math.max(8, vw - rect.right);
        style.left = "auto";
      }
    } else {
      const effectiveWidth = width > 0 ? width : 220;
      style.left = Math.max(8, Math.min(rect.left, vw - effectiveWidth - 8));
    }
    setPortalStyle((prev) =>
      prev &&
      prev.top === style.top &&
      prev.bottom === style.bottom &&
      prev.left === style.left &&
      prev.right === style.right
        ? prev
        : style
    );
  }, [portal, side, align]);

  useLayoutEffect(() => {
    if (!isOpen || !portal) return;
    updatePortalPosition();
    window.addEventListener("resize", updatePortalPosition);
    window.addEventListener("scroll", updatePortalPosition, true);
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(() => updatePortalPosition());
      if (panelRef.current) observer.observe(panelRef.current);
      if (anchorRef.current) observer.observe(anchorRef.current);
    }
    return () => {
      window.removeEventListener("resize", updatePortalPosition);
      window.removeEventListener("scroll", updatePortalPosition, true);
      observer?.disconnect();
    };
  }, [isOpen, portal, updatePortalPosition]);

  useEffect(() => {
    if (!isOpen || !panelRef.current) return;
    if (anchorRef.current?.contains(document.activeElement)) {
      const firstFocusable = panelRef.current.querySelector<HTMLElement>(
        'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])'
      );
      (firstFocusable ?? panelRef.current).focus({ preventScroll: true });
    }
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!anchorRef.current?.contains(target) && !panelRef.current?.contains(target)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      const focusable = anchorRef.current?.querySelector<HTMLElement>("button, [tabindex]");
      focusable?.focus();
    };
    const panelEl = panelRef.current;
    document.addEventListener("pointerdown", onPointerDown, true);
    panelEl?.addEventListener("keydown", onKeyDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      panelEl?.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [isOpen, setOpen]);

  const panelClasses = [
    styles.panel,
    portal ? styles.panelPortal : "",
    !portal ? (side === "top" ? styles.sideTop : styles.sideBottom) : "",
    !portal
      ? align === "end"
        ? styles.alignEnd
        : align === "center"
          ? styles.alignCenter
          : styles.alignStart
      : "",
    panelClassName ?? "",
  ]
    .filter(Boolean)
    .join(" ");

  const panelNode = isOpen ? (
    <div
      ref={panelRef}
      id={panelId}
      role="dialog"
      tabIndex={-1}
      aria-label={ariaLabel}
      data-vl-popover-portal={portal ? "true" : undefined}
      className={panelClasses}
      style={portal ? portalStyle : undefined}
    >
      {typeof children === "function" ? children({ close }) : children}
    </div>
  ) : null;

  return (
    <div ref={anchorRef} className={[styles.anchor, className ?? ""].filter(Boolean).join(" ")}>
      {trigger({
        open: isOpen,
        toggle,
        "aria-expanded": isOpen,
        "aria-controls": panelId,
        "aria-haspopup": "dialog",
      })}
      {portal && panelNode && typeof document !== "undefined"
        ? createPortal(panelNode, document.body)
        : panelNode}
    </div>
  );
}
