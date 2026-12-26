import { scrollToRow } from "./UseTranscriptWindow.js";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type {
  ElicitationRequestPayload,
  MessageRecord,
  PermissionRequestPayload,
} from "../../../shared/src/Types.js";
import type { AppNavTab, LiveTurnState } from "./AppTypes.js";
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

  const chatScrollRef = useRef<HTMLDivElement | null>(null);
  const chatEndRef = useRef<HTMLDivElement | null>(null);
  const stickToBottomRef = useRef(true);
  const hydratedSessionRef = useRef<string | null>(null);
  const [showJumpBottom, setShowJumpBottom] = useState(false);

  useLayoutEffect(() => {
    if (navTab !== "chat" || !activeSessionId) {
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
      const savedOffset = !isStreaming ? loadSessionScrollOffset(activeSessionId) : 0;
      if (el && savedOffset > 0 && savedOffset < Math.max(0, el.scrollHeight - el.clientHeight - 40)) {
        stickToBottomRef.current = false;
        setShowJumpBottom(true);
        el.scrollTop = savedOffset;
      } else {
        stickToBottomRef.current = true;
        setShowJumpBottom(false);
        if (el) {
          el.scrollTop = el.scrollHeight;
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
        el.scrollTop = el.scrollHeight;
      } else {
        chatEndRef.current?.scrollIntoView({ behavior: "auto" });
      }
      return;
    }

    // For a nearby append keep native smooth tracking. A distant jump
    // must finish before virtual rows change the scrollable height.
    if (el && el.scrollHeight - el.scrollTop > el.clientHeight * 2) el.scrollTop = el.scrollHeight;
    else chatEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [
    navTab,
    messages,
    activeLiveTurn,
    pendingPermission,
    pendingElicitation,
    isStreaming,
    activeSessionId,
    messageTarget?.sessionId,
  ]);

  const hasTimeline = messages.length > 0 || isStreaming;

  // Keep viewport glued to bottom when post-mount assets (images, code blocks) expand content height
  useLayoutEffect(() => {
    if (navTab !== "chat" || !hasTimeline) return;
    const el = chatScrollRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let rafId = 0;
    const observer = new ResizeObserver(() => {
      if (rafId) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        if (!stickToBottomRef.current || messageTarget?.sessionId === activeSessionId) return;
        if (document.activeElement?.closest(".elicit-card")) return;
        el.scrollTop = el.scrollHeight;
      });
    });
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      observer.disconnect();
    };
  }, [navTab, activeSessionId, messageTarget?.sessionId, hasTimeline]);

  function handleChatScroll() {
    const el = chatScrollRef.current;
    if (!el) return;
    if (hydratedSessionRef.current !== activeSessionId) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distance < 88;
    stickToBottomRef.current = nearBottom;
    setShowJumpBottom(!nearBottom && (isStreaming || distance > 180));
    if (activeSessionId) {
      saveSessionScrollOffset(activeSessionId, nearBottom ? 0 : el.scrollTop);
    }
  }

  function scrollToBottomNow() {
    stickToBottomRef.current = true;
    setShowJumpBottom(false);
    setMessageTarget(null);
    if (activeSessionId) saveSessionScrollOffset(activeSessionId, 0);
    const box = chatScrollRef.current;
    if (box)
      box.scrollTo({
        top: box.scrollHeight,
        behavior: box.scrollHeight - box.scrollTop > box.clientHeight * 2 ? "instant" : "smooth",
      });
  }

  useEffect(() => {
    if (!messageTarget || navTab !== "chat" || messageTarget.sessionId !== activeSessionId) return;
    const row = chatScrollRef.current?.querySelector<HTMLElement>(
      `[data-message-id="${CSS.escape(messageTarget.id)}"]`
    );
    if (!row) return;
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
  }, [messageTarget, messages, activeSessionId, navTab]);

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
