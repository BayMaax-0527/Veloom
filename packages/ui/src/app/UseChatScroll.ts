import type { ElicitationRequestPayload, MessageRecord, PermissionRequestPayload } from "@veloom/shared";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { AppNavTab, LiveTurnState } from "./AppTypes.js";
import { useQuickTranscriptActive } from "./ChatSharedState.js";
import { scrollToRow } from "./UseTranscriptWindow.js";
import { loadSessionScrollOffset, saveSessionScrollOffset } from "./WorkspaceScenePersistence.js";

export function useChatScroll(params: {
  navTab: AppNavTab;
  activeSessionId: string | null;
  messages: MessageRecord[];
  activeLiveTurn: LiveTurnState | null;
  pendingPermission: PermissionRequestPayload | null;
  pendingElicitation: ElicitationRequestPayload | null;
  isStreaming: boolean;
  messageTarget: { sessionId: string; id: string; query: string } | null;
  setMessageTarget: React.Dispatch<
    React.SetStateAction<{ sessionId: string; id: string; query: string } | null>
  >;
}) {
  const {
    navTab,
    activeSessionId,
    messages,
    activeLiveTurn,
    pendingPermission,
    pendingElicitation,
    isStreaming,
    messageTarget,
    setMessageTarget,
  } = params;

  const quickTranscriptActive = useQuickTranscriptActive();
  const isTimelineActive = navTab === "chat" || quickTranscriptActive;
  const surfaceMode = navTab === "chat" ? "main" : "quick";

  const chatScrollRef = useRef<HTMLDivElement | null>(null);
  const chatEndRef = useRef<HTMLDivElement | null>(null);
  const stickToBottomRef = useRef(true);
  const hydratedSessionRef = useRef<string | null>(null);
  const lastSurfaceModeRef = useRef<"main" | "quick">(surfaceMode);
  const lastScrollTopRef = useRef(0);
  const programmaticScrollRef = useRef(false);
  const userDetachedRef = useRef(false);
  const [showJumpBottom, setShowJumpBottom] = useState(false);

  const setScrollTopProgrammatic = useCallback((el: HTMLDivElement, top: number) => {
    programmaticScrollRef.current = true;
    el.scrollTop = top;
    lastScrollTopRef.current = el.scrollTop;
    queueMicrotask(() => {
      programmaticScrollRef.current = false;
    });
  }, []);

  useLayoutEffect(() => {
    if (lastSurfaceModeRef.current !== surfaceMode) {
      lastSurfaceModeRef.current = surfaceMode;
      hydratedSessionRef.current = null;
    }
    if (!isTimelineActive || !activeSessionId) {
      hydratedSessionRef.current = null;
      return;
    }
    if (hydratedSessionRef.current && hydratedSessionRef.current !== activeSessionId) {
      hydratedSessionRef.current = null;
    }
    if (messageTarget?.sessionId === activeSessionId) return;
    if (document.activeElement?.closest(".elicit-card")) return;

    const el = chatScrollRef.current;
    const isInitialEntry = hydratedSessionRef.current !== activeSessionId;
    if (!isInitialEntry && !stickToBottomRef.current) return;

    const hasSessionContent =
      (messages.length > 0 && messages.every((m) => !m.sessionId || m.sessionId === activeSessionId)) ||
      Boolean(activeLiveTurn);

    if (isInitialEntry) {
      userDetachedRef.current = false;
      const savedOffset = !isStreaming ? loadSessionScrollOffset(activeSessionId) : 0;
      if (el && savedOffset > 0 && savedOffset < Math.max(0, el.scrollHeight - el.clientHeight - 40)) {
        stickToBottomRef.current = false;
        setShowJumpBottom(true);
        setScrollTopProgrammatic(el, savedOffset);
      } else {
        stickToBottomRef.current = true;
        setShowJumpBottom(false);
        if (el) {
          setScrollTopProgrammatic(el, el.scrollHeight);
        } else {
          chatEndRef.current?.scrollIntoView({ behavior: "auto" });
        }
      }
      if (hasSessionContent) {
        hydratedSessionRef.current = activeSessionId;
      }
      return;
    }

    if (isStreaming) {
      if (el) {
        setScrollTopProgrammatic(el, el.scrollHeight);
      } else {
        chatEndRef.current?.scrollIntoView({ behavior: "auto" });
      }
      return;
    }

    // For a nearby append keep native smooth tracking. A distant jump
    // must finish before virtual rows change the scrollable height.
    if (el && el.scrollHeight - el.scrollTop > el.clientHeight * 2) {
      setScrollTopProgrammatic(el, el.scrollHeight);
    } else {
      programmaticScrollRef.current = true;
      chatEndRef.current?.scrollIntoView({ behavior: "smooth" });
      window.setTimeout(() => {
        programmaticScrollRef.current = false;
      }, 360);
    }
  }, [
    isTimelineActive,
    surfaceMode,
    messages,
    activeLiveTurn,
    pendingPermission,
    pendingElicitation,
    isStreaming,
    activeSessionId,
    messageTarget?.sessionId,
    setScrollTopProgrammatic,
  ]);

  const hasTimeline = messages.length > 0 || isStreaming;

  // Keep viewport glued to bottom when post-mount assets (images, code blocks) expand content height
  useLayoutEffect(() => {
    if (!isTimelineActive || !hasTimeline) return;
    const el = chatScrollRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const onWheel = (e: WheelEvent) => {
      if (e.deltaY < -2) {
        userDetachedRef.current = true;
        stickToBottomRef.current = false;
      }
    };
    const onTouchStart = () => {
      userDetachedRef.current = false;
    };
    el.addEventListener("wheel", onWheel, { passive: true });
    el.addEventListener("touchstart", onTouchStart, { passive: true });
    let rafId = 0;
    const observer = new ResizeObserver(() => {
      if (rafId) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        if (
          !stickToBottomRef.current ||
          userDetachedRef.current ||
          messageTarget?.sessionId === activeSessionId
        ) {
          return;
        }
        if (document.activeElement?.closest(".elicit-card")) return;
        setScrollTopProgrammatic(el, el.scrollHeight);
      });
    });
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("touchstart", onTouchStart);
      observer.disconnect();
    };
  }, [isTimelineActive, activeSessionId, messageTarget?.sessionId, hasTimeline, setScrollTopProgrammatic]);

  function handleChatScroll() {
    const el = chatScrollRef.current;
    if (!el) return;
    if (hydratedSessionRef.current !== activeSessionId) return;
    const prevTop = lastScrollTopRef.current;
    const curTop = el.scrollTop;
    lastScrollTopRef.current = curTop;
    if (programmaticScrollRef.current) return;
    const distance = el.scrollHeight - curTop - el.clientHeight;
    const scrolledUp = curTop < prevTop - 4;
    if (scrolledUp) {
      userDetachedRef.current = true;
      stickToBottomRef.current = false;
    }
    const nearBottom = distance < 24 || (!userDetachedRef.current && distance < 88);
    if (nearBottom) {
      userDetachedRef.current = false;
    }
    stickToBottomRef.current = nearBottom;
    setShowJumpBottom(!nearBottom && (isStreaming || distance > 180));
    if (activeSessionId) {
      saveSessionScrollOffset(activeSessionId, nearBottom ? 0 : curTop);
    }
  }

  function scrollToBottomNow() {
    userDetachedRef.current = false;
    stickToBottomRef.current = true;
    setShowJumpBottom(false);
    setMessageTarget(null);
    if (activeSessionId) saveSessionScrollOffset(activeSessionId, 0);
    const box = chatScrollRef.current;
    if (box) {
      programmaticScrollRef.current = true;
      box.scrollTo({
        top: box.scrollHeight,
        behavior: box.scrollHeight - box.scrollTop > box.clientHeight * 2 ? "instant" : "smooth",
      });
      window.setTimeout(() => {
        programmaticScrollRef.current = false;
      }, 360);
    }
  }

  useEffect(() => {
    if (!messageTarget || !isTimelineActive || messageTarget.sessionId !== activeSessionId) return;
    const row = chatScrollRef.current?.querySelector<HTMLElement>(
      `[data-message-id="${CSS.escape(messageTarget.id)}"]`
    );
    if (!row) return;
    userDetachedRef.current = true;
    stickToBottomRef.current = false;
    hydratedSessionRef.current = activeSessionId;
    let target = row;
    const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
    const needle = messageTarget.query.toLowerCase();
    let textNode = walker.nextNode();
    while (needle && textNode) {
      const index = textNode.textContent?.toLowerCase().indexOf(needle) ?? -1;
      if (index >= 0 && textNode.parentElement) {
        const range = document.createRange();
        range.setStart(textNode, index);
        range.setEnd(textNode, index + messageTarget.query.length);
        CSS.highlights.set("message-hit", new Highlight(range));
        target = textNode.parentElement;
        break;
      }
      textNode = walker.nextNode();
    }
    if (chatScrollRef.current)
      scrollToRow(chatScrollRef.current, target, "center", needle ? "auto" : "smooth");
    row.focus({ preventScroll: true });
    return () => {
      CSS.highlights.delete("message-hit");
    };
  }, [messageTarget, messages, activeSessionId, isTimelineActive]);

  return {
    chatScrollRef,
    chatEndRef,
    stickToBottomRef,
    showJumpBottom,
    setShowJumpBottom,
    handleChatScroll,
    scrollToBottomNow,
  };
}
