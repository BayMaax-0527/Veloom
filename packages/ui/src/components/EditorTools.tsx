import React, { Children, Fragment, isValidElement, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ChevronDown, Ellipsis } from "lucide-react";
import "./editor-tools.css";

export function EditorMenu({
  label,
  children,
  format = false,
  className = "",
}: {
  label: string;
  children: React.ReactNode;
  format?: boolean;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: PointerEvent) => {
      if (e.target instanceof Node && !root.current?.contains(e.target)) setOpen(false);
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || !root.current?.getClientRects().length || !(e.target instanceof Element)) return;
      const host = root.current.closest(".mde-root, .mm-wrap, .dp-root, .rb-root, .rcat-root, .rft-root, .office-wrap, .pdf-wrap");
      if (!host || e.target.closest(".mde-root, .mm-wrap, .dp-root, .rb-root, .rcat-root, .rft-root, .office-wrap, .pdf-wrap") !== host) return;
      setOpen(false);
      trigger.current?.focus();
    };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);

  const triggerClass = format
    ? "editor-strip-more"
    : `vl-capsule-pill vl-capsule-neutral vl-capsule-icon editor-menu-trigger ${className}`.trim();

  return (
    <div ref={root} className="editor-menu">
      <button
        ref={trigger}
        type="button"
        className={triggerClass}
        title={label}
        aria-label={label}
        aria-expanded={open}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => setOpen(!open)}
      >
        {format ? <ChevronDown size={14} /> : <Ellipsis size={15} />}
      </button>
      {open && (
        <div
          className={`editor-popover ${format ? "editor-format-popover" : ""}`}
          role="group"
          aria-label={label}
          onClick={(e) => {
            const button = (e.target as Element).closest("button");
            if (button && !button.closest(".vl-rich-menu-wrap, .mm-dropdown-wrap")) setOpen(false);
            if (button?.matches(".vl-rich-menu-item, .mm-menu-item")) setOpen(false);
          }}
        >
          {children}
        </div>
      )}
    </div>
  );
}

function commands(children: React.ReactNode): React.ReactElement[] {
  const result: React.ReactElement[] = [];
  Children.forEach(children, (child) => {
    if (!isValidElement<{ className?: string; children?: React.ReactNode }>(child)) return;
    const name = child.props.className;
    if (child.type === Fragment || name === "mm-btn-group") result.push(...commands(child.props.children));
    else if (name !== "mde-fmt-sep") result.push(child);
  });
  return result;
}

/**
 * Floating capsule tool strip with space-aware overflow folding.
 * Measures available rail width and folds overflow controls cleanly into a chevron popover
 * (visually distinct from the right-side `···` document menu).
 */
export function EditorToolStrip({
  children,
  label,
  className = "",
}: {
  children: React.ReactNode;
  label: string;
  className?: string;
}) {
  const rail = useRef<HTMLDivElement>(null);
  const [metrics, setMetrics] = useState({ width: 0, compact: false });

  useLayoutEffect(() => {
    const el = rail.current;
    if (!el) return;
    const measure = () => {
      const compact = Boolean(el.closest(".right-pane, .mde-root.compact, .mm-wrap.compact"));
      setMetrics({ width: el.clientWidth, compact });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const items = commands(children);
  const pitch = metrics.compact ? 24 : 30;
  const chromePadding = metrics.compact ? 8 : 10;
  const avail = Math.max(0, metrics.width - chromePadding);
  const all = items.length * pitch <= avail;
  const count = all ? items.length : Math.max(0, Math.floor((avail - pitch) / pitch));

  const render = (element: React.ReactElement, index: number) => (
    <div key={element.key ?? index} className="editor-command">
      {element}
    </div>
  );

  return (
    <div className={`editor-tool-rail ${className}`.trim()} ref={rail}>
      <div className="vl-capsule-view editor-tool-seat" role="toolbar" aria-label={label}>
        {items.slice(0, count).map(render)}
        {!all && <EditorMenu label={label} format>{items.slice(count).map(render)}</EditorMenu>}
      </div>
    </div>
  );
}
