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
  groupKey?: string;
  items: ViewFilterItem[];
  className?: string;
}

export interface ThumbRect {
  x: number;
  w: number;
  visible: boolean;
  animate: boolean;
}

export interface StoredThumbSnapshot {
  x: number;
  w: number;
  activeId: string;
  scrollLeft: number;
}

interface OverflowState {
  left: boolean;
  right: boolean;
}

const lastThumbByGroup = new Map<string, StoredThumbSnapshot>();

/**
 * Computes the next steady-state thumb rect without ever stripping `animate: true`
 * during an in-flight CSS transition when ResizeObserver reports identical geometry.
 */
export function resolveSteadyThumbUpdate(
  cur: ThumbRect,
  nextX: number,
  nextW: number,
  shouldAnimate: boolean,
  activeChanged: boolean,
): ThumbRect {
  if (cur.visible && cur.x === nextX && cur.w === nextW) {
    return cur;
  }
  const nextAnimate = shouldAnimate && activeChanged;
  return { x: nextX, w: nextW, visible: true, animate: nextAnimate };
}

/**
 * Decides whether a freshly mounted strip should kick off a cross-remount glide
 * from the previous instance's stored snapshot.
 */
export function shouldStartCrossRemountGlide(
  previous: StoredThumbSnapshot | undefined,
  activeId: string,
): previous is StoredThumbSnapshot {
  return Boolean(previous && previous.activeId !== activeId && previous.w > 0);
}

export function clearViewFilterThumbCacheForTest(): void {
  lastThumbByGroup.clear();
}

export function getViewFilterThumbSnapshotForTest(key: string): StoredThumbSnapshot | undefined {
  return lastThumbByGroup.get(key);
}

export function ViewFilterStrip({ ariaLabel, groupKey, items, className }: ViewFilterStripProps) {
  const storageKey = groupKey ?? ariaLabel;
  const trackRef = useRef<HTMLDivElement | null>(null);
  const thumbRef = useRef<HTMLSpanElement | null>(null);
  const hasMeasuredRef = useRef(false);
  const prevActiveIdRef = useRef<string | null>(null);
  const pendingEntryRef = useRef<{ activeId: string; fromX: number; fromW: number } | null>(null);
  const rafRef = useRef<number | null>(null);
  const [thumb, setThumb] = useState<ThumbRect>({ x: 0, w: 0, visible: false, animate: false });
  const thumbStateRef = useRef<ThumbRect>(thumb);
  thumbStateRef.current = thumb;
  const [overflow, setOverflow] = useState<OverflowState>({ left: false, right: false });

  const activeId = items.find((item) => item.active)?.id ?? "";
  const activeIdRef = useRef(activeId);
  activeIdRef.current = activeId;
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
    const curSnap = lastThumbByGroup.get(storageKey);
    if (curSnap && curSnap.activeId === activeIdRef.current) {
      curSnap.scrollLeft = track.scrollLeft;
    }
  }, [storageKey]);

  // Preserve the live in-flight visual thumb position synchronously during layout unmount
  // (guaranteed to run BEFORE the replacement ViewFilterStrip's useLayoutEffect mounts)
  // so switches across remounted toolbars (Plugins, Loom, Office) glide continuously.
  useLayoutEffect(() => {
    return () => {
      const track = trackRef.current;
      const thumbEl = thumbRef.current;
      const currentActiveId = activeIdRef.current;
      if (!currentActiveId) return;
      const curState = thumbStateRef.current;
      let liveX = curState.x;
      let liveW = curState.w;
      if (thumbEl && typeof window !== "undefined") {
        const cs = window.getComputedStyle(thumbEl);
        const parsedW = Number.parseFloat(cs.width);
        if (Number.isFinite(parsedW) && parsedW > 0) liveW = parsedW;
        if (cs.transform && cs.transform !== "none" && typeof DOMMatrixReadOnly !== "undefined") {
          try {
            const matrix = new DOMMatrixReadOnly(cs.transform);
            if (Number.isFinite(matrix.m41)) liveX = matrix.m41;
          } catch {
            // keep curState.x
          }
        }
      }
      if (liveW > 0) {
        lastThumbByGroup.set(storageKey, {
          x: liveX,
          w: liveW,
          activeId: currentActiveId,
          scrollLeft: track?.scrollLeft ?? 0,
        });
      }
    };
  }, [storageKey]);

  useLayoutEffect(() => {
    const track = trackRef.current;
    if (!track) return;

    const findActiveEl = () =>
      track.querySelector<HTMLElement>(
        '.vl-capsule-seg-btn[aria-current="page"], .vl-capsule-seg-btn[aria-pressed="true"]'
      );

    const scheduleEntrySlide = () => {
      if (rafRef.current !== null) window.cancelAnimationFrame(rafRef.current);
      rafRef.current = window.requestAnimationFrame(() => {
        rafRef.current = window.requestAnimationFrame(() => {
          rafRef.current = null;
          pendingEntryRef.current = null;
          const liveEl = findActiveEl();
          if (!liveEl || liveEl.offsetWidth === 0) {
            setThumb((cur) => (cur.visible ? { ...cur, visible: false, animate: false } : cur));
            return;
          }
          const liveX = liveEl.offsetLeft;
          const liveW = liveEl.offsetWidth;
          lastThumbByGroup.set(storageKey, {
            x: liveX,
            w: liveW,
            activeId,
            scrollLeft: track.scrollLeft,
          });
          setThumb({ x: liveX, w: liveW, visible: true, animate: true });
          if (track.scrollWidth > track.clientWidth + 2) {
            liveEl.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "smooth" });
          }
        });
      });
    };

    const applyMeasure = (shouldAnimate: boolean) => {
      syncOverflow();

      // Never allow ResizeObserver's immediate frame-1 callback to snap/cancel a pending entry glide.
      if (!shouldAnimate && pendingEntryRef.current !== null) {
        return;
      }

      const activeEl = findActiveEl();
      if (!activeEl || activeEl.offsetWidth === 0) {
        pendingEntryRef.current = null;
        setThumb((cur) => (cur.visible ? { ...cur, visible: false, animate: false } : cur));
        return;
      }
      const nextX = activeEl.offsetLeft;
      const nextW = activeEl.offsetWidth;

      if (!hasMeasuredRef.current) {
        hasMeasuredRef.current = true;
        prevActiveIdRef.current = activeId;
        const previous = lastThumbByGroup.get(storageKey);

        if (shouldStartCrossRemountGlide(previous, activeId)) {
          if (previous.scrollLeft > 0) {
            track.scrollLeft = previous.scrollLeft;
          }
          pendingEntryRef.current = { activeId, fromX: previous.x, fromW: previous.w };
          lastThumbByGroup.set(storageKey, {
            x: nextX,
            w: nextW,
            activeId,
            scrollLeft: track.scrollLeft,
          });
          setThumb({ x: previous.x, w: previous.w, visible: true, animate: false });
          scheduleEntrySlide();
          return;
        }

        lastThumbByGroup.set(storageKey, {
          x: nextX,
          w: nextW,
          activeId,
          scrollLeft: track.scrollLeft,
        });
        setThumb({ x: nextX, w: nextW, visible: true, animate: false });
        return;
      }

      if (pendingEntryRef.current !== null) {
        pendingEntryRef.current.activeId = activeId;
        prevActiveIdRef.current = activeId;
        lastThumbByGroup.set(storageKey, {
          x: nextX,
          w: nextW,
          activeId,
          scrollLeft: track.scrollLeft,
        });
        scheduleEntrySlide();
        return;
      }

      const activeChanged = prevActiveIdRef.current !== activeId;
      prevActiveIdRef.current = activeId;
      lastThumbByGroup.set(storageKey, {
        x: nextX,
        w: nextW,
        activeId,
        scrollLeft: track.scrollLeft,
      });

      setThumb((cur) => resolveSteadyThumbUpdate(cur, nextX, nextW, shouldAnimate, activeChanged));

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
        if (rafRef.current !== null) {
          window.cancelAnimationFrame(rafRef.current);
          rafRef.current = null;
        }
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
  }, [storageKey, activeId, layoutSignature, syncOverflow]);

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
          ref={thumbRef}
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
