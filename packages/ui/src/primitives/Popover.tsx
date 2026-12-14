import React, { useCallback, useEffect, useId, useRef, useState } from "react";
import styles from "./Popover.module.css";

export type PopoverAlign = "start" | "end";
export type PopoverSide = "bottom" | "top";

export interface PopoverProps {
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  align?: PopoverAlign;
  side?: PopoverSide;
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
  ariaLabel,
  trigger,
  children,
  className,
  panelClassName,
}: PopoverProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen);
  const isOpen = controlledOpen !== undefined ? controlledOpen : uncontrolledOpen;
  const anchorRef = useRef<HTMLDivElement>(null);
  const panelId = useId();

  const setOpen = useCallback(
    (next: boolean) => {
      if (controlledOpen === undefined) setUncontrolledOpen(next);
      onOpenChange?.(next);
    },
    [controlledOpen, onOpenChange]
  );

  const close = useCallback(() => setOpen(false), [setOpen]);
  const toggle = useCallback(() => setOpen(!isOpen), [isOpen, setOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!anchorRef.current?.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setOpen(false);
        const focusable = anchorRef.current?.querySelector<HTMLElement>("button, [tabindex]");
        focusable?.focus();
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [isOpen, setOpen]);

  const panelClasses = [
    styles.panel,
    side === "top" ? styles.sideTop : styles.sideBottom,
    align === "end" ? styles.alignEnd : styles.alignStart,
    panelClassName ?? "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div ref={anchorRef} className={[styles.anchor, className ?? ""].filter(Boolean).join(" ")}>
      {trigger({
        open: isOpen,
        toggle,
        "aria-expanded": isOpen,
        "aria-controls": panelId,
        "aria-haspopup": "dialog",
      })}
      {isOpen ? (
        <div id={panelId} role="dialog" aria-label={ariaLabel} className={panelClasses}>
          {typeof children === "function" ? children({ close }) : children}
        </div>
      ) : null}
    </div>
  );
}
