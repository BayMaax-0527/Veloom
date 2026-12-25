import type React from "react";
import { useEffect, useRef, useState } from "react";
import { Check, Loader2, SendHorizontal } from "lucide-react";
import type { PromptAttachment } from "../../../shared/src/Types.js";
import { useT } from "../app/UseLocale.js";
import { pushFloatingToast } from "./FloatingToast.js";
import type { RightTabItem } from "./RightWorkbenchTypes.js";

interface RightWorkbenchSendToAiPillProps {
  activeTab: RightTabItem | null;
  activeTabId: string;
  tabSendActionRef: React.MutableRefObject<(() => Promise<boolean> | boolean) | null>;
  hasRegisteredSendAction?: boolean;
  onAskAiForSelection: (promptText: string, reference?: PromptAttachment) => void;
  onAttachFileToChat?: (attachment: PromptAttachment) => void;
}

export function RightWorkbenchSendToAiPill({
  activeTab,
  activeTabId,
  tabSendActionRef,
  hasRegisteredSendAction,
  onAskAiForSelection,
  onAttachFileToChat,
}: RightWorkbenchSendToAiPillProps) {
  const { t } = useT();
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

  const changesReady =
    hasRegisteredSendAction !== undefined ? hasRegisteredSendAction : Boolean(tabSendActionRef.current);
  const registeredTabReady = hasRegisteredSendAction !== undefined ? hasRegisteredSendAction : true;

  const canSend =
    (activeTab.kind === "preview" && Boolean(onAttachFileToChat)) ||
    (activeTab.kind === "changes" && Boolean(onAskAiForSelection) && changesReady) ||
    (activeTab.kind === "terminal" && Boolean(onAskAiForSelection) && registeredTabReady) ||
    (activeTab.kind === "artifact" &&
      activeTab.lang !== "veloom-ui" &&
      activeTab.lang !== "veloom-app" &&
      Boolean(onAskAiForSelection) &&
      registeredTabReady) ||
    (activeTab.kind === "browser" &&
      Boolean(activeTab.currentUrl || activeTab.initialUrl) &&
      Boolean(onAskAiForSelection) &&
      registeredTabReady);
  if (!canSend) return null;

  const sendLabel =
    activeTab.kind === "browser"
      ? t("dr.sendAi.browser")
      : activeTab.kind === "terminal"
        ? t("dr.sendAi.terminal")
        : activeTab.kind === "changes"
          ? t("dr.sendAi.changes")
          : t("dr.sendAi.default");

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
        setSendFeedback(t("dr.sendAi.sentFeedback"));
        if (sendFeedbackTimerRef.current) window.clearTimeout(sendFeedbackTimerRef.current);
        sendFeedbackTimerRef.current = window.setTimeout(() => {
          setSendFeedback(null);
        }, 1800);
      }
    } catch {
      pushFloatingToast(t("dr.sendAi.failed"), {
        scope: "right",
        tone: "error",
      });
    } finally {
      setSendingToAi(false);
    }
  };

  return (
    <div className="rp-send-ai">
      <button
        type="button"
        className="rp-send-ai-btn"
        title={sendFeedback ? undefined : sendLabel}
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
