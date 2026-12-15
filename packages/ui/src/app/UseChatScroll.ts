import { useEffect, useRef, useState } from "react";
import type {
  ElicitationRequestPayload,
  MessageRecord,
  PermissionRequestPayload,
} from "../../../shared/src/Types.js";
import type { AppNavTab, LiveTurnState } from "./AppTypes.js";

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
  const [showJumpBottom, setShowJumpBottom] = useState(false);

  useEffect(() => {
    if (!stickToBottomRef.current || messageTarget?.sessionId === activeSessionId) return;
    if (document.activeElement?.closest(".elicit-card")) return;
    chatEndRef.current?.scrollIntoView({ behavior: isStreaming ? "auto" : "smooth" });
  }, [
    messages,
    activeLiveTurn,
    pendingPermission,
    pendingElicitation,
    isStreaming,
    activeSessionId,
    messageTarget?.sessionId,
  ]);

  function handleChatScroll() {
    const el = chatScrollRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distance < 88;
    stickToBottomRef.current = nearBottom;
    setShowJumpBottom(!nearBottom && (isStreaming || distance > 180));
  }

  function scrollToBottomNow() {
    stickToBottomRef.current = true;
    setShowJumpBottom(false);
    setMessageTarget(null);
    chatEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }

  useEffect(() => {
    if (!messageTarget || navTab !== "chat" || messageTarget.sessionId !== activeSessionId) return;
    const row = chatScrollRef.current?.querySelector<HTMLElement>(
      `[data-message-id="${CSS.escape(messageTarget.id)}"]`
    );
    if (!row) return;
    stickToBottomRef.current = false;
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
    target.scrollIntoView({ block: "center" });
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
