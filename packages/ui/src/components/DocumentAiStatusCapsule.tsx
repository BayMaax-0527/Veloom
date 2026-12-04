import React from "react";
import { Check, ChevronRight, MessageSquare } from "lucide-react";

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
  onBrowseChanges,
  onOpenReply,
  className,
}: DocumentAiStatusCapsuleProps) {
  if (!status) return null;

  const { phase, count } = status;
  let text = phase === "running" ? "正在改写" : "查看改写回复";
  if (phase === "ready") {
    text = local
      ? "查看本处修改"
      : next && count > 1
        ? `下一处 · 余 ${count} 处`
        : `查看 ${Math.max(1, count)} 处修改`;
  }
  const actionTitle =
    phase === "ready"
      ? next && !local
        ? "查看下一处修改"
        : "查看修改"
      : "查看对话";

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
      aria-label={`${text}，${actionTitle}`}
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
      <span role="status" className="vl-doc-ai-label">
        {text}
      </span>
      <ChevronRight size={12} className="vl-doc-ai-arrow" aria-hidden="true" />
    </button>
  );
}
