import { Check, ChevronRight, MessageSquare } from "lucide-react";
import { useT } from "../app/UseLocale.js";

export type DocumentAiPhase = "running" | "ready" | "reply";

export interface DocumentAiStatus {
  phase: DocumentAiPhase;
  count: number;
  sessionId?: string;
  label?: string;
  requestId?: string;
}

interface DocumentAiStatusCapsuleProps {
  status: DocumentAiStatus | null;
  local?: boolean;
  next?: boolean;
  inToolbar?: boolean;
  expanded?: boolean;
  onBrowseChanges?: () => void;
  onOpenReply?: () => void;
  className?: string;
}

/**
 * In-place AI revision status capsule aligned 1:1 with EverCalc PR #279 (faa7b0aa1) DocumentAiNotice:
 * - running: animated 3-dot wave + "正在改写"
 * - ready: green animated check + "查看本处修改" / "查看 N 处修改" / "下一处 · 余 N 处"
 * - reply: chat glyph + "查看改写回复"
 */
export function DocumentAiStatusCapsule({
  status,
  local = false,
  next = false,
  inToolbar = false,
  expanded,
  onBrowseChanges,
  onOpenReply,
  className,
}: DocumentAiStatusCapsuleProps) {
  const { t } = useT();
  if (!status) return null;

  const { phase, count } = status;
  let text = phase === "running" ? t("sf.aiStatus.running") : t("sf.aiStatus.viewReply");
  if (phase === "ready") {
    text = local
      ? t("sf.aiStatus.viewLocalChange")
      : next && count > 1
        ? t("sf.aiStatus.nextRemaining", { count })
        : t("sf.aiStatus.viewChanges", { count: Math.max(1, count) });
  }
  const actionTitle =
    phase === "ready"
      ? next && !local
        ? t("sf.aiStatus.actionNext")
        : t("sf.aiStatus.actionView")
      : t("sf.aiStatus.actionChat");

  const handleClick = () => {
    if (phase === "ready" && onBrowseChanges) {
      onBrowseChanges();
    } else if (onOpenReply) {
      onOpenReply();
    }
  };

  return (
    <button
      type="button"
      className={`vl-doc-ai-capsule${inToolbar ? " is-toolbar" : ""}${className ? ` ${className}` : ""}`}
      data-phase={phase}
      aria-expanded={phase === "ready" ? expanded : undefined}
      aria-label={t("sf.aiStatus.ariaLabel", { text, action: actionTitle })}
      title={actionTitle}
      onClick={handleClick}
    >
      <span className="vl-doc-ai-signal" key={phase} aria-hidden="true">
        {phase === "running" ? (
          <>
            <i />
            <i />
            <i />
          </>
        ) : phase === "ready" ? (
          <Check size={12} strokeWidth={2.5} />
        ) : (
          <MessageSquare size={12} />
        )}
      </span>
      <span role="status">{text}</span>
      <ChevronRight size={12} className="vl-doc-ai-arrow" aria-hidden="true" />
    </button>
  );
}
