import type { SurfaceReference } from "./surface/SurfaceReferences.js";
import { Clock, CornerDownLeft, Pencil, X } from "lucide-react";
import { useT } from "../app/UseLocale.js";
import type { PromptAttachment } from "@veloom/shared";

export interface QueuedFollowUpItem {
  replay?: import("@veloom/shared/Replication.js").ReplaySelection;
  id: string;
  text: string;
  suggested?: boolean;
  panels?: readonly SurfaceReference[];
  review?: "reselect" | "draft";
  attachments: PromptAttachment[];
}

export interface ComposerFollowUpQueueProps {
  items: QueuedFollowUpItem[];
  onEdit: (item: QueuedFollowUpItem) => void;
  onRemove: (id: string) => void;
}

export function ComposerFollowUpQueue({ items, onEdit, onRemove }: ComposerFollowUpQueueProps) {
  const { t } = useT();
  if (items.length === 0) return null;
  const pending = items.filter((item) => !item.review).length;
  return (
    <div className="vl-followup-queue" role="region" aria-label={t("cm.queue.regionAria")}>
      <div className="vl-followup-queue-head">
        <Clock size={12} aria-hidden="true" />
        <span>
          {pending ? t("cm.queue.autoSendHeader", { count: pending }) : t("cm.queue.unsentDrafts")}
          {pending < items.length && t("cm.queue.editNotAutoSendSuffix")}
        </span>
      </div>
      <div className="vl-followup-queue-list">
        {items.map((item) => {
          const snippet =
            item.text.trim().replace(/\s+/g, " ") ||
            (item.attachments.length
              ? t("cm.queue.attachmentsSnippet", { count: item.attachments.length })
              : "");
          const notice =
            item.review === "reselect"
              ? t("cm.queue.reselectLoomi")
              : item.review
                ? t("cm.queue.toBeEdited")
                : "";
          return (
            <div className="vl-followup-queue-item" key={item.id}>
              <CornerDownLeft size={12} className="vl-followup-queue-arrow" aria-hidden="true" />
              <span
                className="vl-followup-queue-text"
                title={[notice, item.text].filter(Boolean).join(" · ")}
              >
                {[notice, snippet].filter(Boolean).join(" · ")}
              </span>
              {item.panels?.length ? (
                <span className="vl-followup-queue-att" title={item.panels.map((p) => p.summary).join("\n")}>
                  {t("cm.queue.panelsBadge", { count: item.panels.length })}
                </span>
              ) : null}
              {item.attachments.length > 0 && (
                <span className="vl-followup-queue-att">
                  {t("cm.queue.attachmentsBadge", { count: item.attachments.length })}
                </span>
              )}
              <button
                type="button"
                className="icon-btn-sm"
                title={t("cm.queue.editBack")}
                aria-label={t("cm.queue.editBack")}
                onClick={() => onEdit(item)}
              >
                <Pencil size={12} />
              </button>
              <button
                type="button"
                className="icon-btn-sm"
                title={item.review ? t("cm.queue.discardDraft") : t("cm.queue.cancelQueue")}
                aria-label={item.review ? t("cm.queue.discardDraft") : t("cm.queue.cancelQueue")}
                onClick={() => onRemove(item.id)}
              >
                <X size={12} />
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}
