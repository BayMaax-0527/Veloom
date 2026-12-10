import React, { useLayoutEffect, useRef, useState } from "react";

export interface ViewFilterItem {
  id: string;
  label?: string;
  title?: string;
  count?: number;
  icon?: React.ComponentType<{ size?: number }>;
  active: boolean;
  warnDot?: boolean;
  warnTitle?: string;
  separatorBefore?: boolean;
  onSelect: () => void;
}

export interface ViewFilterStripProps {
  ariaLabel: string;
  items: ViewFilterItem[];
  trailing?: React.ReactNode;
  className?: string;
}

interface ThumbRect {
  x: number;
  w: number;
  visible: boolean;
  animate: boolean;
}

const lastThumbByGroup = new Map<string, { x: number; w: number; activeId: string }>();

export function ViewFilterStrip({ ariaLabel, items, trailing, className }: ViewFilterStripProps) {
  const navRef = useRef<HTMLElement | null>(null);
  const hasMeasuredRef = useRef(false);
  const prevActiveIdRef = useRef<string | null>(null);
  const rafRef = useRef<number | null>(null);
  const [thumb, setThumb] = useState<ThumbRect>({ x: 0, w: 0, visible: false, animate: false });

  const activeId = items.find((item) => item.active)?.id ?? "__trailing__";
  const layoutSignature = items
    .map((item) => `${item.id}:${item.active ? 1 : 0}:${item.label ?? ""}:${item.count ?? ""}:${item.warnDot ? 1 : 0}`)
    .join("|");

  useLayoutEffect(() => {
    const nav = navRef.current;
    if (!nav) return;

    const findActiveEl = () =>
      nav.querySelector<HTMLElement>(
        '.vl-capsule-seg-btn[aria-current="page"], .vl-capsule-seg-btn[aria-pressed="true"], .vl-capsule-seg-more.is-active'
      );

    const applyMeasure = (shouldAnimate: boolean) => {
      const activeEl = findActiveEl();
      if (!activeEl || activeEl.offsetWidth === 0) {
        setThumb((cur) => (cur.visible ? { ...cur, visible: false, animate: false } : cur));
        return;
      }
      const nextX = activeEl.offsetLeft;
      const nextW = activeEl.offsetWidth;

      if (!hasMeasuredRef.current) {
        hasMeasuredRef.current = true;
        prevActiveIdRef.current = activeId;
        const previous = lastThumbByGroup.get(ariaLabel);
        lastThumbByGroup.set(ariaLabel, { x: nextX, w: nextW, activeId });

        if (previous && previous.activeId !== activeId && previous.w > 0) {
          setThumb({ x: previous.x, w: previous.w, visible: true, animate: false });
          if (rafRef.current !== null) window.cancelAnimationFrame(rafRef.current);
          rafRef.current = window.requestAnimationFrame(() => {
            rafRef.current = window.requestAnimationFrame(() => {
              rafRef.current = null;
              setThumb({ x: nextX, w: nextW, visible: true, animate: true });
            });
          });
          return;
        }
        setThumb({ x: nextX, w: nextW, visible: true, animate: false });
        return;
      }

      const activeChanged = prevActiveIdRef.current !== activeId;
      prevActiveIdRef.current = activeId;
      lastThumbByGroup.set(ariaLabel, { x: nextX, w: nextW, activeId });

      const nextAnimate = shouldAnimate && activeChanged;
      setThumb((cur) =>
        cur.x === nextX && cur.w === nextW && cur.visible && cur.animate === nextAnimate
          ? cur
          : { x: nextX, w: nextW, visible: true, animate: nextAnimate }
      );

      if (activeChanged && nav.scrollWidth > nav.clientWidth + 2) {
        activeEl.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "smooth" });
      }
    };

    applyMeasure(true);

    if (typeof ResizeObserver === "undefined") {
      return () => {
        if (rafRef.current !== null) window.cancelAnimationFrame(rafRef.current);
      };
    }

    const observer = new ResizeObserver(() => {
      applyMeasure(false);
    });
    observer.observe(nav);
    const activeEl = findActiveEl();
    if (activeEl) observer.observe(activeEl);

    return () => {
      observer.disconnect();
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [ariaLabel, activeId, layoutSignature, trailing]);

  const iconOnly = items.length > 0 && items.every((item) => !item.label) && !trailing;

  return (
    <nav
      ref={navRef}
      className={`vl-capsule-seg${iconOnly ? " is-icon-only" : ""}${className ? ` ${className}` : ""}`}
      aria-label={ariaLabel}
      data-thumb-ready={thumb.visible ? "true" : undefined}
    >
      <span
        className="vl-capsule-seg-thumb"
        aria-hidden="true"
        data-animate={thumb.animate ? "true" : undefined}
        style={{
          width: `${thumb.w}px`,
          transform: `translate3d(${thumb.x}px, 0, 0)`,
          opacity: thumb.visible ? 1 : 0,
        }}
      />
      {items.map((item) => {
        const IconComp = item.icon;
        const tooltip = item.warnDot && item.warnTitle ? item.warnTitle : (item.title ?? item.label);
        return (
          <React.Fragment key={item.id}>
            {item.separatorBefore && <span className="vl-capsule-seg-sep" aria-hidden="true" />}
            <button
              type="button"
              className="vl-capsule-seg-btn"
              aria-current={item.active ? "page" : undefined}
              aria-label={!item.label ? tooltip : undefined}
              title={tooltip}
              onClick={item.onSelect}
            >
              {IconComp && <IconComp size={item.label ? 13 : 15} />}
              {item.label && <span>{item.label}</span>}
              {item.warnDot && <span className="vl-capsule-seg-warn" aria-hidden="true" />}
              {typeof item.count === "number" && (
                <span className="vl-capsule-seg-count">{item.count}</span>
              )}
            </button>
          </React.Fragment>
        );
      })}
      {trailing}
    </nav>
  );
}
