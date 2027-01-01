import React, { type CSSProperties, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useT } from "../app/UseLocale.js";

export interface ChatTurnRailItem {
  /** 1-based display turn number */
  turn: number;
  /** Message ID of the user message anchoring this turn */
  messageId: string;
  /** Compact single-line user prompt summary */
  prompt: string;
  /** Compact plain-text assistant response preview */
  response: string;
  /** Whether this turn is currently streaming */
  streaming?: boolean;
}

interface ChatTurnNavigatorProps {
  items: readonly ChatTurnRailItem[];
  scrollContainerRef: React.RefObject<HTMLDivElement | null>;
  onJumpToTurn?: (item: ChatTurnRailItem) => void;
}

const TURN_SPACING_PX = 10;
const RAIL_INSET_PX = 6;
const FADE_PX = 24;

function preferredScrollBehavior(): ScrollBehavior {
  return typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
    ? "auto"
    : "smooth";
}

export function ChatTurnNavigator({ items, scrollContainerRef, onJumpToTurn }: ChatTurnNavigatorProps) {
  const { t } = useT();
  const [activeTurn, setActiveTurn] = useState<number | null>(() =>
    items.length > 0 ? items[items.length - 1].turn : null
  );
  const [previewTurn, setPreviewTurn] = useState<number | null>(null);
  const [railScrollTop, setRailScrollTop] = useState(0);
  const [railViewHeight, setRailViewHeight] = useState(0);

  const railScrollerRef = useRef<HTMLDivElement | null>(null);
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const pointerInsideRef = useRef(false);
  const focusInsideRef = useRef(false);
  const keyFocusRafRef = useRef(0);
  const previewId = useId();
  const hasEnoughItems = items.length >= 2;

  useEffect(() => {
    return () => {
      if (keyFocusRafRef.current) window.cancelAnimationFrame(keyFocusRafRef.current);
    };
  }, []);

  const totalHeight = useMemo(
    () => (items.length > 0 ? items.length * TURN_SPACING_PX + RAIL_INSET_PX * 2 : 0),
    [items.length]
  );

  // Sync active turn from transcript scroll position (reads itemsRef so observers survive streaming deltas)
  const computeActiveTurn = useCallback(() => {
    const scroller = scrollContainerRef.current;
    const currentItems = itemsRef.current;
    if (!scroller || currentItems.length < 2) return;
    const scrollerRect = scroller.getBoundingClientRect();
    const anchorY = scrollerRect.top + Math.min(120, scrollerRect.height * 0.28);

    // If scrolled right to the bottom, always highlight the latest turn
    const distToBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
    if (distToBottom < 36) {
      setActiveTurn(currentItems[currentItems.length - 1].turn);
      return;
    }

    const anchors = scroller.querySelectorAll<HTMLElement>("[data-turn-anchor]");
    let lo = 0,
      hi = anchors.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (anchors[mid].getBoundingClientRect().top <= anchorY) lo = mid + 1;
      else hi = mid;
    }
    const id = anchors[Math.max(0, lo - 1)]?.dataset.turnAnchor;
    const chosen = currentItems.find((it) => it.messageId === id)?.turn ?? currentItems[0].turn;
    setActiveTurn(chosen);
  }, [scrollContainerRef]);

  useEffect(() => {
    const scroller = scrollContainerRef.current;
    if (!scroller || !hasEnoughItems) return;

    let rafId = 0;
    const onScroll = () => {
      if (rafId) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        computeActiveTurn();
      });
    };

    computeActiveTurn();
    scroller.addEventListener("scroll", onScroll, { passive: true });
    const ro = new ResizeObserver(onScroll);
    ro.observe(scroller);
    const chatContainer = scroller.querySelector<HTMLElement>(".chat-container");
    const mo = chatContainer ? new MutationObserver(onScroll) : null;
    if (chatContainer && mo) mo.observe(chatContainer, { childList: true });
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      scroller.removeEventListener("scroll", onScroll);
      ro.disconnect();
      mo?.disconnect();
    };
  }, [computeActiveTurn, hasEnoughItems, scrollContainerRef]);

  // Track inner rail scroller height for fade masks & preview clamping
  useEffect(() => {
    const el = railScrollerRef.current;
    if (!el) return;
    const update = () => {
      setRailViewHeight(el.clientHeight);
      setRailScrollTop(el.scrollTop);
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [items.length]);

  // Keep active mark centered in the fade-free band when pointer and keyboard focus are elsewhere
  useEffect(() => {
    const el = railScrollerRef.current;
    if (
      !el ||
      pointerInsideRef.current ||
      focusInsideRef.current ||
      activeTurn === null ||
      railViewHeight <= 0
    )
      return;
    const idx = items.findIndex((i) => i.turn === activeTurn);
    if (idx < 0) return;
    const center = RAIL_INSET_PX + idx * TURN_SPACING_PX + TURN_SPACING_PX / 2;
    const cur = el.scrollTop;
    if (center >= cur + FADE_PX && center <= cur + railViewHeight - FADE_PX) return;
    const maxScroll = Math.max(0, totalHeight - railViewHeight);
    const nextTop = Math.max(0, Math.min(maxScroll, center - railViewHeight / 2));
    // Long animated pans race the user's first pointer/keyboard action.
    el.scrollTo({
      top: nextTop,
      behavior: Math.abs(nextTop - cur) > railViewHeight ? "instant" : preferredScrollBehavior(),
    });
  }, [activeTurn, items, railViewHeight, totalHeight]);

  const handleNavigate = useCallback(
    (item: ChatTurnRailItem) => {
      const scroller = scrollContainerRef.current;
      if (scroller && !onJumpToTurn) {
        const el = scroller.querySelector<HTMLElement>(`[data-turn-anchor="${CSS.escape(item.messageId)}"]`);
        if (el) {
          el.scrollIntoView({ behavior: preferredScrollBehavior(), block: "start" });
        }
      }
      setActiveTurn(item.turn);
      onJumpToTurn?.(item);
    },
    [onJumpToTurn, scrollContainerRef]
  );

  if (items.length < 2) return null;

  const previewIndex = previewTurn === null ? -1 : items.findIndex((i) => i.turn === previewTurn);
  const preview = previewIndex >= 0 ? items[previewIndex] : null;
  const rawPreviewCenterY =
    previewIndex >= 0
      ? RAIL_INSET_PX + previewIndex * TURN_SPACING_PX + TURN_SPACING_PX / 2 - railScrollTop
      : 0;
  const previewHalfH = 52;
  const previewCenterY =
    railViewHeight > previewHalfH * 2
      ? Math.max(previewHalfH, Math.min(railViewHeight - previewHalfH, rawPreviewCenterY))
      : rawPreviewCenterY;

  const start = Math.max(0, Math.floor(railScrollTop / TURN_SPACING_PX) - 12);
  const fadeTop = railScrollTop > 1;
  const fadeBottom = railViewHeight > 0 && railScrollTop < totalHeight - railViewHeight - 1;

  return (
    <div className="vl-turn-slot" aria-hidden={false}>
      <nav
        className="vl-turn-frame"
        style={{ height: totalHeight }}
        aria-label={t("cc.turnNav.aria")}
        onPointerEnter={() => {
          pointerInsideRef.current = true;
        }}
        onPointerLeave={() => {
          pointerInsideRef.current = false;
          setPreviewTurn(null);
        }}
        onFocus={() => {
          focusInsideRef.current = true;
        }}
        onBlur={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
            focusInsideRef.current = false;
            setPreviewTurn(null);
          }
        }}
      >
        <div
          ref={railScrollerRef}
          className={`vl-turn-scroller${fadeTop ? " is-fade-top" : ""}${fadeBottom ? " is-fade-bottom" : ""}`}
          onScroll={(e) => setRailScrollTop(e.currentTarget.scrollTop)}
        >
          <div className="vl-turn-marks" style={{ height: totalHeight }}>
            {items.slice(start, start + Math.ceil(railViewHeight / TURN_SPACING_PX) + 28).map((item, i) => {
              const idx = start + i;
              const isActive = item.turn === activeTurn;
              const isPreview = item.turn === previewTurn;
              const top = RAIL_INSET_PX + idx * TURN_SPACING_PX;
              return (
                <button
                  key={item.messageId}
                  type="button"
                  className={`vl-turn-mark${isActive ? " is-active" : isPreview ? " is-preview" : ""}${item.streaming ? " is-busy" : ""}`}
                  style={{ transform: `translateY(${top}px)` }}
                  aria-label={t("cc.turnNav.jumpAria", { turn: item.turn })}
                  aria-current={isActive ? "true" : undefined}
                  aria-describedby={isPreview ? previewId : undefined}
                  onPointerEnter={() => setPreviewTurn(item.turn)}
                  onMouseEnter={() => setPreviewTurn(item.turn)}
                  onPointerMove={() => setPreviewTurn(item.turn)}
                  onClick={() => handleNavigate(item)}
                  onKeyDown={(event) => {
                    const position =
                      event.key === "Home"
                        ? 0
                        : event.key === "End"
                          ? items.length - 1
                          : event.key === "ArrowUp"
                            ? idx - 1
                            : event.key === "ArrowDown"
                              ? idx + 1
                              : -1;
                    const rail = railScrollerRef.current;
                    const next = items[position];
                    if (!rail || !next) return;
                    event.preventDefault();
                    rail.scrollTop = RAIL_INSET_PX + position * TURN_SPACING_PX - rail.clientHeight / 2;
                    setRailScrollTop(rail.scrollTop);
                    if (keyFocusRafRef.current) window.cancelAnimationFrame(keyFocusRafRef.current);
                    keyFocusRafRef.current = window.requestAnimationFrame(() => {
                      keyFocusRafRef.current = 0;
                      rail
                        .querySelector<HTMLElement>(`[data-rail-index="${position}"]`)
                        ?.focus({ preventScroll: true });
                    });
                  }}
                  data-rail-index={idx}
                  onFocus={() => setPreviewTurn(item.turn)}
                  onBlur={() => setPreviewTurn(null)}
                />
              );
            })}
          </div>
        </div>

        {preview && (
          <div
            id={previewId}
            role="tooltip"
            className="vl-turn-preview"
            style={{ "--turn-preview-center": `${previewCenterY}px` } as CSSProperties}
          >
            <div className="vl-turn-preview-prompt">
              {preview.prompt || t("cc.turnNav.turnFallback", { turn: preview.turn })}
            </div>
            {preview.response && <div className="vl-turn-preview-response">{preview.response}</div>}
          </div>
        )}
      </nav>
    </div>
  );
}
