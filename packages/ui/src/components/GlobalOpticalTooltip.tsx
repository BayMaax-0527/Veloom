import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

const COLD_SHOW_DELAY_MS = 110;
const WARM_WINDOW_MS = 280;
const TOOLTIP_GAP_PX = 7;
const VIEWPORT_MARGIN_PX = 8;
const SINGLE_GLYPH_RE = /^[×✕+−\-·•…@?‹›←→↑↓]$/;

interface TooltipState {
  target: HTMLElement;
  text: string;
  placement: "top" | "bottom";
  align: "center" | "start" | "end";
}

function readVisibleText(el: HTMLElement): string {
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  let out = "";
  let node: Node | null;
  while ((node = walker.nextNode())) {
    const chunk = node.textContent?.trim();
    if (!chunk) continue;
    const parent = node.parentElement;
    if (!parent) continue;
    if (parent.closest("[aria-hidden='true'], .sr-only, svg")) continue;
    out += chunk;
    if (out.length > 2) return out;
  }
  return out;
}

function isStandaloneIconButton(el: HTMLElement): boolean {
  if (el.tagName !== "BUTTON" && el.getAttribute("role") !== "button") return false;
  const visibleText = readVisibleText(el);
  const hasSvg = Boolean(el.querySelector("svg"));
  if (!hasSvg && !SINGLE_GLYPH_RE.test(visibleText)) return false;
  if (visibleText.length > 0 && !SINGLE_GLYPH_RE.test(visibleText)) return false;
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0 && rect.width <= 72 && rect.height <= 64;
}

function readTooltipText(el: HTMLElement, explicitOnly: boolean): string {
  const explicit = el.getAttribute("data-tooltip")?.trim();
  if (explicit) return explicit;
  if (explicitOnly) return "";
  const nativeTitle = el.getAttribute("title")?.trim();
  if (nativeTitle) return nativeTitle;
  const stashed = el.dataset.vlStashedTitle?.trim();
  if (stashed) return stashed;
  return el.getAttribute("aria-label")?.trim() || "";
}

function isExpandedPopupTrigger(el: HTMLElement): boolean {
  if (el.getAttribute("aria-expanded") !== "true") return false;
  const popup = el.getAttribute("aria-haspopup");
  return Boolean(popup && popup !== "false");
}

function resolveTooltipCandidate(raw: EventTarget | null): { target: HTMLElement; text: string } | null {
  if (!(raw instanceof Element)) return null;
  const explicitEl = raw.closest<HTMLElement>("[data-tooltip]");
  if (explicitEl) {
    if (isExpandedPopupTrigger(explicitEl)) return null;
    const text = readTooltipText(explicitEl, true);
    if (text) return { target: explicitEl, text };
  }
  const btn = raw.closest<HTMLElement>('button, [role="button"]');
  if (!btn) return null;
  if (isExpandedPopupTrigger(btn)) return null;
  const isDisabled = btn.matches(":disabled") || btn.getAttribute("aria-disabled") === "true";
  if (isDisabled) {
    const explicit = btn.getAttribute("data-tooltip")?.trim();
    const title = btn.getAttribute("title")?.trim() || btn.dataset.vlStashedTitle?.trim();
    const reason = explicit || title || "";
    return reason ? { target: btn, text: reason } : null;
  }
  if (!isStandaloneIconButton(btn)) return null;
  const text = readTooltipText(btn, false);
  return text ? { target: btn, text } : null;
}

function stashNativeTitle(el: HTMLElement): void {
  const nativeTitle = el.getAttribute("title");
  if (!nativeTitle) return;
  if (!el.hasAttribute("aria-label") && !el.hasAttribute("aria-labelledby")) {
    el.setAttribute("aria-label", nativeTitle);
    el.dataset.vlAddedAriaLabel = "true";
  }
  el.dataset.vlStashedTitle = nativeTitle;
  el.removeAttribute("title");
}

function restoreNativeTitle(el: HTMLElement | null): void {
  if (!el) return;
  if (el.dataset.vlAddedAriaLabel === "true") {
    el.removeAttribute("aria-label");
    delete el.dataset.vlAddedAriaLabel;
  }
  const stashed = el.dataset.vlStashedTitle;
  if (stashed !== undefined) {
    if (!el.hasAttribute("title") && el.isConnected) {
      el.setAttribute("title", stashed);
    }
    delete el.dataset.vlStashedTitle;
  }
}

function linkAriaDescribedBy(el: HTMLElement, tooltipId: string): void {
  if (!("vlPrevAriaDescribedBy" in el.dataset)) {
    el.dataset.vlPrevAriaDescribedBy = el.getAttribute("aria-describedby") ?? "__none__";
  }
  const current = el.getAttribute("aria-describedby")?.split(/\s+/).filter(Boolean) ?? [];
  if (!current.includes(tooltipId)) {
    current.push(tooltipId);
    el.setAttribute("aria-describedby", current.join(" "));
  }
}

function restoreAriaDescribedBy(el: HTMLElement | null, tooltipId: string): void {
  if (!el || !("vlPrevAriaDescribedBy" in el.dataset)) return;
  const prev = el.dataset.vlPrevAriaDescribedBy;
  delete el.dataset.vlPrevAriaDescribedBy;
  if (prev === "__none__" || !prev) {
    const remaining = (el.getAttribute("aria-describedby") ?? "")
      .split(/\s+/)
      .filter((id) => id && id !== tooltipId);
    if (remaining.length > 0) el.setAttribute("aria-describedby", remaining.join(" "));
    else el.removeAttribute("aria-describedby");
  } else {
    el.setAttribute("aria-describedby", prev);
  }
}

export function GlobalOpticalTooltip() {
  const tooltipId = `vl-optical-tooltip-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const [active, setActive] = useState<TooltipState | null>(null);
  const [coords, setCoords] = useState<{ left: number; top: number; side: "top" | "bottom"; ready: boolean }>(
    {
      left: 0,
      top: 0,
      side: "top",
      ready: false,
    }
  );

  const tipRef = useRef<HTMLDivElement | null>(null);
  const hoveredRef = useRef<HTMLElement | null>(null);
  const timerRef = useRef<number | null>(null);
  const lastVisibleAtRef = useRef<number>(0);
  const observerRef = useRef<MutationObserver | null>(null);

  useEffect(() => {
    function clearTimer() {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    }

    function stopObserver() {
      observerRef.current?.disconnect();
      observerRef.current = null;
    }

    function hide(markWarm: boolean) {
      clearTimer();
      stopObserver();
      restoreAriaDescribedBy(hoveredRef.current, tooltipId);
      restoreNativeTitle(hoveredRef.current);
      hoveredRef.current = null;
      setActive((prev) => {
        if (prev && markWarm) {
          lastVisibleAtRef.current = Date.now();
        }
        return null;
      });
    }

    function showFor(target: HTMLElement, text: string, immediate: boolean) {
      clearTimer();
      stopObserver();

      if (hoveredRef.current && hoveredRef.current !== target) {
        restoreAriaDescribedBy(hoveredRef.current, tooltipId);
        restoreNativeTitle(hoveredRef.current);
      }
      hoveredRef.current = target;
      stashNativeTitle(target);

      const posAttr = target.getAttribute("data-tooltip-pos");
      const placement: "top" | "bottom" = posAttr === "top" ? "top" : "bottom";
      const alignAttr = target.getAttribute("data-tooltip-align");
      const align: "center" | "start" | "end" =
        alignAttr === "start" ? "start" : alignAttr === "end" ? "end" : "center";

      const observer = new MutationObserver(() => {
        if (!target.isConnected || isExpandedPopupTrigger(target)) {
          hide(false);
          return;
        }
        const explicit = Boolean(target.getAttribute("data-tooltip"));
        const nextText = readTooltipText(target, explicit);
        stashNativeTitle(target);
        if (!nextText) {
          hide(false);
          return;
        }
        setActive((cur) => (cur && cur.target === target ? { ...cur, text: nextText } : cur));
      });
      observer.observe(target, {
        attributes: true,
        attributeFilter: [
          "data-tooltip",
          "title",
          "aria-label",
          "aria-expanded",
          "aria-haspopup",
          "disabled",
        ],
      });
      observerRef.current = observer;

      const commit = () => {
        timerRef.current = null;
        if (!target.isConnected || hoveredRef.current !== target) return;
        if (isExpandedPopupTrigger(target)) return;
        setCoords((prev) => ({ ...prev, ready: false }));
        setActive({ target, text, placement, align });
      };

      const isWarm = Date.now() - lastVisibleAtRef.current < WARM_WINDOW_MS;
      if (immediate || isWarm) {
        commit();
      } else {
        timerRef.current = window.setTimeout(commit, COLD_SHOW_DELAY_MS);
      }
    }

    const onPointerOver = (event: PointerEvent) => {
      if (event.pointerType === "touch") return;
      const resolved = resolveTooltipCandidate(event.target);
      if (!resolved) {
        if (hoveredRef.current) hide(true);
        return;
      }
      if (hoveredRef.current === resolved.target) return;
      showFor(resolved.target, resolved.text, false);
    };

    const onPointerOut = (event: PointerEvent) => {
      const current = hoveredRef.current;
      if (!current) return;
      const related = event.relatedTarget;
      if (related instanceof Node && current.contains(related)) return;
      if (related instanceof Element) {
        const next = resolveTooltipCandidate(related);
        if (next && next.target === current) return;
      }
      hide(true);
    };

    const onFocusIn = (event: FocusEvent) => {
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      if (!target.matches(":focus-visible")) return;
      const resolved = resolveTooltipCandidate(target);
      if (!resolved) return;
      showFor(resolved.target, resolved.text, true);
    };

    const onFocusOut = () => {
      if (hoveredRef.current) hide(false);
    };

    const onDismissImmediate = () => {
      if (hoveredRef.current || timerRef.current !== null) hide(false);
    };

    document.addEventListener("pointerover", onPointerOver, true);
    document.addEventListener("pointerout", onPointerOut, true);
    document.addEventListener("focusin", onFocusIn, true);
    document.addEventListener("focusout", onFocusOut, true);
    document.addEventListener("pointerdown", onDismissImmediate, true);
    document.addEventListener("scroll", onDismissImmediate, true);
    document.addEventListener("keydown", onDismissImmediate, true);
    document.addEventListener("mouseleave", onDismissImmediate);
    window.addEventListener("blur", onDismissImmediate);
    window.addEventListener("resize", onDismissImmediate);
    window.addEventListener("wheel", onDismissImmediate, { passive: true });

    return () => {
      hide(false);
      document.removeEventListener("pointerover", onPointerOver, true);
      document.removeEventListener("pointerout", onPointerOut, true);
      document.removeEventListener("focusin", onFocusIn, true);
      document.removeEventListener("focusout", onFocusOut, true);
      document.removeEventListener("pointerdown", onDismissImmediate, true);
      document.removeEventListener("scroll", onDismissImmediate, true);
      document.removeEventListener("keydown", onDismissImmediate, true);
      document.removeEventListener("mouseleave", onDismissImmediate);
      window.removeEventListener("blur", onDismissImmediate);
      window.removeEventListener("resize", onDismissImmediate);
      window.removeEventListener("wheel", onDismissImmediate);
    };
  }, [tooltipId]);

  useEffect(() => {
    if (!active) return;
    linkAriaDescribedBy(active.target, tooltipId);
    return () => {
      restoreAriaDescribedBy(active.target, tooltipId);
    };
  }, [active, tooltipId]);

  useLayoutEffect(() => {
    if (!active || !tipRef.current || !active.target.isConnected) return;
    const anchorRect = active.target.getBoundingClientRect();
    const tipRect = tipRef.current.getBoundingClientRect();
    if (anchorRect.width === 0 && anchorRect.height === 0) return;

    const topCandidate = anchorRect.top - tipRect.height - TOOLTIP_GAP_PX;
    const bottomCandidate = anchorRect.bottom + TOOLTIP_GAP_PX;
    const fitsTop = topCandidate >= VIEWPORT_MARGIN_PX;
    const fitsBottom = bottomCandidate + tipRect.height <= window.innerHeight - VIEWPORT_MARGIN_PX;

    let side: "top" | "bottom" = active.placement;
    if (side === "top" && !fitsTop && fitsBottom) side = "bottom";
    else if (side === "bottom" && !fitsBottom && fitsTop) side = "top";

    const rawTop = side === "top" ? topCandidate : bottomCandidate;
    const top = Math.max(
      VIEWPORT_MARGIN_PX,
      Math.min(rawTop, window.innerHeight - tipRect.height - VIEWPORT_MARGIN_PX)
    );

    let rawLeft: number;
    if (active.align === "start") rawLeft = anchorRect.left;
    else if (active.align === "end") rawLeft = anchorRect.right - tipRect.width;
    else rawLeft = anchorRect.left + (anchorRect.width - tipRect.width) / 2;

    const left = Math.max(
      VIEWPORT_MARGIN_PX,
      Math.min(rawLeft, window.innerWidth - tipRect.width - VIEWPORT_MARGIN_PX)
    );

    setCoords({ left, top, side, ready: true });
    lastVisibleAtRef.current = Date.now();
  }, [active]);

  if (!active) return null;

  return createPortal(
    <div
      ref={tipRef}
      id={tooltipId}
      role="tooltip"
      className={`vl-optical-tooltip${coords.ready ? " is-visible" : ""}`}
      data-side={coords.side}
      style={{
        left: `${Math.round(coords.left)}px`,
        top: `${Math.round(coords.top)}px`,
      }}
    >
      {active.text}
    </div>,
    document.body
  );
}
