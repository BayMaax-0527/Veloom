import { useEffect } from "react";

export const CAPSULE_GLIDE_SELECTOR = [
  ".vl-segmented",
  ".vl-loom-cfg-tabs",
  ".vl-onboarding-steps",
  ".vl-onboarding-segmented",
  ".vl-domain-toggle",
  ".cmdk-mode-seg",
  ".vl-capsule-glide",
  '[data-vl-capsule-glide="true"]',
  ".vl-capsule-seg-track",
].join(", ");

const ACTIVE_CAPSULE_CHILD_SELECTOR = [
  '[aria-selected="true"]',
  '[aria-pressed="true"]',
  '[aria-current="page"]',
  '[aria-current="step"]',
  '[data-state="active"]',
  ".is-active",
  ".active",
].join(", ");

const WATCHED_ATTRS = new Set(["aria-selected", "aria-pressed", "aria-current", "data-state", "class"]);

export interface GlideGeometry {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface CapsuleTrackState {
  activeEl: HTMLElement | null;
  x: number;
  y: number;
  w: number;
  h: number;
  measured: boolean;
  animating: boolean;
}

export interface GlideTransitionDecision {
  mode: "ready" | "animate" | "hidden" | "noop";
  next: CapsuleTrackState;
}

/**
 * Pure state machine deciding whether a capsule thumb should snap (`ready`),
 * glide (`animate`), hide (`hidden`), or leave an in-flight transition untouched (`noop`).
 */
export function resolveCapsuleGlideTransition(
  prev: CapsuleTrackState | undefined,
  activeEl: HTMLElement | null,
  geom: GlideGeometry | null,
  allowAnimate: boolean
): GlideTransitionDecision {
  if (!activeEl || !geom || geom.w <= 0 || geom.h <= 0) {
    return {
      mode: "hidden",
      next: {
        activeEl: null,
        x: prev?.x ?? 0,
        y: prev?.y ?? 0,
        w: 0,
        h: 0,
        measured: prev?.measured ?? false,
        animating: false,
      },
    };
  }

  if (
    prev &&
    prev.measured &&
    prev.activeEl === activeEl &&
    prev.x === geom.x &&
    prev.y === geom.y &&
    prev.w === geom.w &&
    prev.h === geom.h
  ) {
    return { mode: "noop", next: prev };
  }

  const activeChanged = Boolean(prev && prev.measured && prev.w > 0 && prev.activeEl !== activeEl);
  const mode: "ready" | "animate" = allowAnimate && activeChanged ? "animate" : "ready";
  return {
    mode,
    next: {
      activeEl,
      x: geom.x,
      y: geom.y,
      w: geom.w,
      h: geom.h,
      measured: true,
      animating: mode === "animate",
    },
  };
}

function hasManualThumbChild(container: HTMLElement): boolean {
  for (const child of Array.from(container.children)) {
    if (child.classList.contains("vl-capsule-seg-thumb")) return true;
  }
  return false;
}

export function isEligibleCapsuleContainer(el: Element): el is HTMLElement {
  if (!(el instanceof HTMLElement)) return false;
  if (!el.matches(CAPSULE_GLIDE_SELECTOR)) return false;
  if (el.dataset.vlCapsuleGlide === "false") return false;
  if (el.classList.contains("vl-capsule-seg-track") && hasManualThumbChild(el)) return false;
  return true;
}

export function findActiveCapsuleChild(container: HTMLElement): HTMLElement | null {
  for (const child of Array.from(container.children)) {
    if (child instanceof HTMLElement && child.matches(ACTIVE_CAPSULE_CHILD_SELECTOR)) {
      return child;
    }
  }
  return null;
}

function measureChildGeometry(container: HTMLElement, child: HTMLElement): GlideGeometry | null {
  if (child.offsetWidth > 0 && child.offsetHeight > 0 && child.offsetParent === container) {
    return {
      x: child.offsetLeft,
      y: child.offsetTop,
      w: child.offsetWidth,
      h: child.offsetHeight,
    };
  }
  const cRect = container.getBoundingClientRect();
  const aRect = child.getBoundingClientRect();
  if (aRect.width <= 0 || aRect.height <= 0) return null;
  return {
    x: Math.round((aRect.left - cRect.left - container.clientLeft + container.scrollLeft) * 100) / 100,
    y: Math.round((aRect.top - cRect.top - container.clientTop + container.scrollTop) * 100) / 100,
    w: Math.round(aRect.width * 100) / 100,
    h: Math.round(aRect.height * 100) / 100,
  };
}

function writeGlideStyles(
  container: HTMLElement,
  mode: "ready" | "animate" | "hidden",
  next: CapsuleTrackState
) {
  if (mode === "hidden") {
    container.style.setProperty("--vl-glide-o", "0");
    container.removeAttribute("data-vl-glide-ready");
    if (!container.hasAttribute("data-vl-glide")) {
      container.setAttribute("data-vl-glide", "ready");
    }
    return;
  }
  container.setAttribute("data-vl-glide", mode);
  container.setAttribute("data-vl-glide-ready", "true");
  container.style.setProperty("--vl-glide-x", `${next.x}px`);
  container.style.setProperty("--vl-glide-y", `${next.y}px`);
  container.style.setProperty("--vl-glide-w", `${next.w}px`);
  container.style.setProperty("--vl-glide-h", `${next.h}px`);
  container.style.setProperty("--vl-glide-o", "1");
}

/**
 * Installs a single document-wide controller that automatically equips every
 * matching segmented capsule container with Veloom's unified gliding pill indicator.
 */
export function installGlobalCapsuleGlide(root: Document | HTMLElement = document): () => void {
  const states = new WeakMap<HTMLElement, CapsuleTrackState>();
  const tracked = new Set<HTMLElement>();
  const observedActiveChildren = new WeakMap<HTMLElement, HTMLElement>();

  let resizeObserver: ResizeObserver | null = null;
  let rafSyncId: number | null = null;
  const pendingSnap = new Set<HTMLElement>();

  const syncContainer = (container: HTMLElement, allowAnimate: boolean) => {
    if (!container.isConnected) {
      untrackContainer(container);
      return;
    }
    const activeEl = findActiveCapsuleChild(container);
    const geom = activeEl ? measureChildGeometry(container, activeEl) : null;
    const prev = states.get(container);
    const decision = resolveCapsuleGlideTransition(prev, activeEl, geom, allowAnimate);

    if (resizeObserver) {
      const prevObserved = observedActiveChildren.get(container);
      if (prevObserved && prevObserved !== activeEl) {
        resizeObserver.unobserve(prevObserved);
        observedActiveChildren.delete(container);
      }
      if (activeEl && prevObserved !== activeEl) {
        resizeObserver.observe(activeEl);
        observedActiveChildren.set(container, activeEl);
      }
    }

    if (decision.mode === "noop") return;
    states.set(container, decision.next);
    writeGlideStyles(container, decision.mode, decision.next);
  };

  const trackContainer = (container: HTMLElement) => {
    if (tracked.has(container)) return;
    tracked.add(container);
    resizeObserver?.observe(container);
    syncContainer(container, false);
  };

  const untrackContainer = (container: HTMLElement) => {
    if (!tracked.has(container)) return;
    tracked.delete(container);
    pendingSnap.delete(container);
    if (resizeObserver) {
      resizeObserver.unobserve(container);
      const prevChild = observedActiveChildren.get(container);
      if (prevChild) {
        resizeObserver.unobserve(prevChild);
        observedActiveChildren.delete(container);
      }
    }
  };

  const scanSubtree = (node: Node) => {
    if (!(node instanceof Element)) return;
    if (isEligibleCapsuleContainer(node)) {
      trackContainer(node);
    }
    const matches = node.querySelectorAll(CAPSULE_GLIDE_SELECTOR);
    for (const match of Array.from(matches)) {
      if (isEligibleCapsuleContainer(match)) {
        trackContainer(match);
      }
    }
  };

  const pruneSubtree = (node: Node) => {
    if (!(node instanceof Element)) return;
    if (node instanceof HTMLElement && tracked.has(node)) {
      untrackContainer(node);
    }
    const matches = node.querySelectorAll(CAPSULE_GLIDE_SELECTOR);
    for (const match of Array.from(matches)) {
      if (match instanceof HTMLElement && tracked.has(match)) {
        untrackContainer(match);
      }
    }
  };

  const scheduleSnapAll = (targets: Iterable<HTMLElement>) => {
    for (const el of targets) pendingSnap.add(el);
    if (rafSyncId !== null || typeof window === "undefined") return;
    rafSyncId = window.requestAnimationFrame(() => {
      rafSyncId = null;
      const batch = Array.from(pendingSnap);
      pendingSnap.clear();
      for (const el of batch) {
        syncContainer(el, false);
      }
    });
  };

  if (typeof ResizeObserver !== "undefined") {
    resizeObserver = new ResizeObserver((entries) => {
      const affected = new Set<HTMLElement>();
      for (const entry of entries) {
        const target = entry.target;
        if (target instanceof HTMLElement) {
          if (tracked.has(target)) {
            affected.add(target);
          } else if (target.parentElement && tracked.has(target.parentElement)) {
            affected.add(target.parentElement);
          }
        }
      }
      if (affected.size > 0) {
        scheduleSnapAll(affected);
      }
    });
  }

  const rootEl = root instanceof Document ? root.documentElement : root;
  if (rootEl) scanSubtree(rootEl);

  let pendingRaf = 0;
  const pendingAdded = new Set<Node>();
  const pendingAnimate = new Set<HTMLElement>();
  const pendingChildList = new Set<HTMLElement>();
  const isIgnoredHighFreqSubtree = (node: Node | null): boolean => {
    const el = node instanceof HTMLElement ? node : node?.parentElement;
    return Boolean(el?.closest(".vl-markdown, .xterm, .cm-content"));
  };
  const flushMutations = () => {
    pendingRaf = 0;
    if (disposed) return;
    if (pendingAdded.size > 0) {
      const nodes = Array.from(pendingAdded);
      pendingAdded.clear();
      for (const node of nodes) {
        if (node.isConnected) scanSubtree(node);
      }
    }
    const animate = Array.from(pendingAnimate);
    pendingAnimate.clear();
    const childList = Array.from(pendingChildList);
    pendingChildList.clear();
    const animatedSet = new Set(animate);
    for (const container of animate) {
      if (container.isConnected) syncContainer(container, true);
    }
    for (const container of childList) {
      if (!animatedSet.has(container) && container.isConnected) {
        syncContainer(container, true);
      }
    }
  };
  const scheduleFlush = () => {
    if (!pendingRaf && !disposed) {
      pendingRaf = requestAnimationFrame(flushMutations);
    }
  };

  const mutationObserver = new MutationObserver((records) => {
    let dirty = false;

    for (const record of records) {
      if (isIgnoredHighFreqSubtree(record.target)) continue;
      if (record.type === "attributes") {
        const target = record.target;
        if (target instanceof HTMLElement) {
          if (tracked.has(target) && record.attributeName === "class") {
            if (!isEligibleCapsuleContainer(target)) {
              untrackContainer(target);
              continue;
            }
          }
          const parent = target.parentElement;
          if (parent && isEligibleCapsuleContainer(parent)) {
            if (!tracked.has(parent)) trackContainer(parent);
            pendingAnimate.add(parent);
            dirty = true;
          } else if (record.attributeName === "class" && isEligibleCapsuleContainer(target)) {
            trackContainer(target);
            pendingAnimate.add(target);
            dirty = true;
          }
        }
      } else if (record.type === "childList") {
        for (const removed of Array.from(record.removedNodes)) {
          pruneSubtree(removed);
        }
        for (const added of Array.from(record.addedNodes)) {
          if (added instanceof HTMLElement && !isIgnoredHighFreqSubtree(added)) {
            pendingAdded.add(added);
            dirty = true;
          }
        }
        if (record.target instanceof HTMLElement && isEligibleCapsuleContainer(record.target)) {
          if (!tracked.has(record.target)) trackContainer(record.target);
          pendingChildList.add(record.target);
          dirty = true;
        }
      }
    }

    if (dirty) scheduleFlush();
  });

  if (rootEl) {
    mutationObserver.observe(rootEl, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: Array.from(WATCHED_ATTRS),
    });
  }

  let disposed = false;
  const fontsReady = typeof document !== "undefined" ? document.fonts?.ready : undefined;
  void fontsReady?.then(() => {
    if (!disposed && tracked.size > 0) {
      scheduleSnapAll(tracked);
    }
  });

  return () => {
    disposed = true;
    if (pendingRaf) cancelAnimationFrame(pendingRaf);
    mutationObserver.disconnect();
    resizeObserver?.disconnect();
    if (rafSyncId !== null && typeof window !== "undefined") {
      window.cancelAnimationFrame(rafSyncId);
      rafSyncId = null;
    }
    tracked.clear();
    pendingSnap.clear();
  };
}

export function GlobalCapsuleGlide(): null {
  useEffect(() => installGlobalCapsuleGlide(document), []);
  return null;
}
