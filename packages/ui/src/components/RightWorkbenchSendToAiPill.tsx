import type React from "react";
import { useEffect, useRef, useState } from "react";
import { Check, Link2, Loader2, SendHorizontal } from "lucide-react";
import type { PromptAttachment } from "../../../shared/src/Types.js";
import { useT } from "../app/UseLocale.js";
import { pushFloatingToast } from "./FloatingToast.js";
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

  const canSend =
    (activeTab.kind === "preview" && Boolean(onAttachFileToChat)) ||
    (activeTab.kind === "loom2_doc" && Boolean(onAskAiForSelection)) ||
    (activeTab.kind === "loom2_action" && Boolean(onAskAiForSelection)) ||
    (activeTab.kind === "changes" && Boolean(onAskAiForSelection)) ||
    (activeTab.kind === "terminal" && Boolean(onAskAiForSelection)) ||
    (activeTab.kind === "artifact" &&
      activeTab.lang !== "veloom-ui" &&
      activeTab.lang !== "veloom-app" &&
      Boolean(onAskAiForSelection)) ||
    (activeTab.kind === "browser" &&
      Boolean(activeTab.currentUrl || activeTab.initialUrl) &&
      Boolean(onAskAiForSelection));
  if (!canSend) return null;

  const sendLabel =
    activeTab.kind === "loom2_doc"
      ? t("dr.sendAi.loomDoc")
      : activeTab.kind === "browser"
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
      pushFloatingToast(activeTab.kind === "loom2_doc" ? t("dr.sendAi.loomFailed") : t("dr.sendAi.failed"), {
        scope: "right",
        tone: "error",
      });
    } finally {
      setSendingToAi(false);
    }
  };

  return (
    <div className={activeTab.kind === "loom2_doc" ? "rp-send-ai is-matter" : "rp-send-ai"}>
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
        ) : activeTab.kind === "loom2_doc" ? (
          <Link2 size={16} />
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
