import React, { useCallback, useLayoutEffect, useRef, useState } from "react";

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
  className?: string;
}

interface ThumbRect {
  x: number;
  w: number;
  visible: boolean;
  animate: boolean;
}

interface OverflowState {
  left: boolean;
  right: boolean;
}

const lastThumbByGroup = new Map<string, { x: number; w: number; activeId: string }>();

export function ViewFilterStrip({ ariaLabel, items, className }: ViewFilterStripProps) {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const hasMeasuredRef = useRef(false);
  const prevActiveIdRef = useRef<string | null>(null);
  const rafRef = useRef<number | null>(null);
  const [thumb, setThumb] = useState<ThumbRect>({ x: 0, w: 0, visible: false, animate: false });
  const [overflow, setOverflow] = useState<OverflowState>({ left: false, right: false });

  const activeId = items.find((item) => item.active)?.id ?? "";
  const layoutSignature = items
    .map((item) => `${item.id}:${item.active ? 1 : 0}:${item.label ?? ""}:${item.count ?? ""}:${item.warnDot ? 1 : 0}`)
    .join("|");

  const syncOverflow = useCallback(() => {
    const track = trackRef.current;
    if (!track) return;
    const maxScroll = track.scrollWidth - track.clientWidth;
    const nextLeft = maxScroll > 2 && track.scrollLeft > 2;
    const nextRight = maxScroll > 2 && track.scrollLeft < maxScroll - 2;
    setOverflow((cur) =>
      cur.left === nextLeft && cur.right === nextRight ? cur : { left: nextLeft, right: nextRight }
    );
  }, []);

  useLayoutEffect(() => {
    const track = trackRef.current;
    if (!track) return;

    const findActiveEl = () =>
      track.querySelector<HTMLElement>(
        '.vl-capsule-seg-btn[aria-current="page"], .vl-capsule-seg-btn[aria-pressed="true"]'
      );

    const applyMeasure = (shouldAnimate: boolean) => {
      syncOverflow();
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

      if (activeChanged && track.scrollWidth > track.clientWidth + 2) {
        activeEl.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "smooth" });
      }
    };

    applyMeasure(true);

    const onWheel = (event: WheelEvent) => {
      if (track.scrollWidth <= track.clientWidth + 2) return;
      if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
        track.scrollLeft += event.deltaY;
        event.preventDefault();
      }
    };
    track.addEventListener("wheel", onWheel, { passive: false });

    if (typeof ResizeObserver === "undefined") {
      return () => {
        track.removeEventListener("wheel", onWheel);
        if (rafRef.current !== null) window.cancelAnimationFrame(rafRef.current);
      };
    }

    const observer = new ResizeObserver(() => {
      applyMeasure(false);
    });
    observer.observe(track);
    const activeEl = findActiveEl();
    if (activeEl) observer.observe(activeEl);

    return () => {
      track.removeEventListener("wheel", onWheel);
      observer.disconnect();
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [ariaLabel, activeId, layoutSignature, syncOverflow]);

  const iconOnly = items.length > 0 && items.every((item) => !item.label);

  return (
    <nav
      className={`vl-capsule-seg${iconOnly ? " is-icon-only" : ""}${className ? ` ${className}` : ""}`}
      aria-label={ariaLabel}
      data-thumb-ready={thumb.visible ? "true" : undefined}
    >
      <div
        ref={trackRef}
        className="vl-capsule-seg-track"
        data-overflow-left={overflow.left ? "true" : undefined}
        data-overflow-right={overflow.right ? "true" : undefined}
        onScroll={syncOverflow}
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
      </div>
    </nav>
  );
}
