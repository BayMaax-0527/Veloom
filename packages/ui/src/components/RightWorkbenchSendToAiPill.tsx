import React, { useEffect, useRef, useState } from "react";
import { Check, Loader2, SendHorizontal } from "lucide-react";
import type { PromptAttachment } from "../../../shared/src/Types.js";
import type { RightTabItem } from "./RightWorkbenchTypes.js";

interface RightWorkbenchSendToAiPillProps {
  activeTab: RightTabItem | null;
  activeTabId: string;
  tabSendActionRef: React.MutableRefObject<(() => Promise<boolean> | boolean) | null>;
  onAskAiForSelection: (promptText: string, reference?: PromptAttachment) => void;
  onAttachFileToChat?: (attachment: PromptAttachment) => void;
}

export function RightWorkbenchSendToAiPill({
  activeTab,
  activeTabId,
  tabSendActionRef,
  onAskAiForSelection,
  onAttachFileToChat,
}: RightWorkbenchSendToAiPillProps) {
  const [sendingToAi, setSendingToAi] = useState(false);
  const [sendFeedback, setSendFeedback] = useState<string | null>(null);
  const sendFeedbackTimerRef = useRef<number | null>(null);

  useEffect(() => {
    setSendFeedback(null);
  }, [activeTabId]);

  useEffect(() => {
    return () => {
      if (sendFeedbackTimerRef.current) window.clearTimeout(sendFeedbackTimerRef.current);
    };
  }, []);

  if (!activeTab) return null;

  const canSend =
    (activeTab.kind === "preview" && Boolean(onAttachFileToChat)) ||
    (activeTab.kind === "loom_note" && Boolean(onAttachFileToChat)) ||
    (activeTab.kind === "loom2_doc" && Boolean(onAskAiForSelection)) ||
    (activeTab.kind === "loom2_action" && Boolean(onAskAiForSelection)) ||
    (activeTab.kind === "changes" && Boolean(onAskAiForSelection)) ||
    (activeTab.kind === "search" && Boolean(onAskAiForSelection)) ||
    (activeTab.kind === "terminal" && Boolean(onAskAiForSelection)) ||
    (activeTab.kind === "artifact" && Boolean(onAskAiForSelection)) ||
    (activeTab.kind === "browser" &&
      Boolean(activeTab.currentUrl || activeTab.initialUrl) &&
      Boolean(onAskAiForSelection));
  if (!canSend) return null;

  const sendLabel =
    activeTab.kind === "browser"
      ? "提取网页发给 AI"
      : activeTab.kind === "terminal"
        ? "发送终端选中或近期输出给 AI"
        : activeTab.kind === "changes"
          ? "发送当前变更 Diff 给 AI"
          : activeTab.kind === "search"
            ? "发送搜索结果给 AI"
            : "将当前内容发给 AI";

  const handleSendCurrentTab = async () => {
    if (sendingToAi) return;
    setSendingToAi(true);
    try {
      let sent = false;
      if (activeTab.kind === "preview" && onAttachFileToChat) {
        onAttachFileToChat({
          id: "file:" + activeTab.entry.path,
          kind: "file",
          name: activeTab.entry.name,
          path: activeTab.entry.path,
          relativePath: activeTab.entry.relativePath,
        });
        sent = true;
      } else if (tabSendActionRef.current) {
        sent = Boolean(await tabSendActionRef.current());
      }
      if (sent) {
        setSendFeedback("已带入当前对话");
        if (sendFeedbackTimerRef.current) window.clearTimeout(sendFeedbackTimerRef.current);
        sendFeedbackTimerRef.current = window.setTimeout(() => {
          setSendFeedback(null);
        }, 1800);
      }
    } finally {
      setSendingToAi(false);
    }
  };

  return (
    <div className="rp-send-ai">
      <button
        type="button"
        className="rp-send-ai-btn"
        title={sendFeedback ?? sendLabel}
        aria-label={sendLabel}
        disabled={sendingToAi}
        onClick={() => void handleSendCurrentTab()}
      >
        {sendingToAi ? (
          <Loader2 size={15} className="spin" />
        ) : sendFeedback ? (
          <Check size={15} />
        ) : (
          <SendHorizontal size={15} className="rp-send-ai-icon" />
        )}
      </button>
      {sendFeedback && (
        <span className="rp-send-ai-toast" role="status">
          {sendFeedback}
        </span>
      )}
    </div>
  );
}
