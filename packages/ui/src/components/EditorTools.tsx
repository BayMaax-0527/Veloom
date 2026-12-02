import React, { Children, Fragment, isValidElement, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Ellipsis } from "lucide-react";
import "./editor-tools.css";

export function EditorMenu({ label, children, format = false }: { label: string; children: React.ReactNode; format?: boolean }) {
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
      const host = root.current.closest(".mde-root, .mm-wrap, .dp-root");
      if (!host || e.target.closest(".mde-root, .mm-wrap, .dp-root") !== host) return;
      setOpen(false);
      trigger.current?.focus();
    };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", escape);
    return () => { document.removeEventListener("pointerdown", close); document.removeEventListener("keydown", escape); };
  }, [open]);
  return <div ref={root} className="editor-menu">
    <button ref={trigger} type="button" className="editor-icon" title={label} aria-label={label} aria-expanded={open}
      onMouseDown={(e) => e.preventDefault()} onClick={() => setOpen(!open)}><Ellipsis size={16} /></button>
    {open && <div className={`editor-popover ${format ? "editor-format-popover" : ""}`} role="group" aria-label={label}
      onClick={(e) => {
        const button = (e.target as Element).closest("button");
        if (button && !button.closest(".vl-rich-menu-wrap, .mm-dropdown-wrap")) setOpen(false);
        if (button?.matches(".vl-rich-menu-item, .mm-menu-item")) setOpen(false);
      }}>{children}</div>}
  </div>;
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

/** The caller orders controls by priority. Save and navigation have their own reserved space. */
export function EditorToolStrip({ children, label, className = "" }: { children: React.ReactNode; label: string; className?: string }) {
  const seat = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = seat.current;
    if (!el) return;
    const measure = () => setWidth(el.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const items = commands(children);
  const all = items.length * 30 <= width;
  const count = all ? items.length : Math.max(0, Math.floor((width - 32) / 30));
  const render = (element: React.ReactElement, index: number) =>
    <div key={element.key ?? index} className="editor-command">{element}</div>;
  return <div className={`editor-tool-seat ${className}`} ref={seat} role="toolbar" aria-label={label}>
    {items.slice(0, count).map(render)}
    {!all && <EditorMenu label={label} format>{items.slice(count).map(render)}</EditorMenu>}
  </div>;
}
