import React from "react";
import { Clock, CornerDownLeft, Pencil, X } from "lucide-react";
import type { PromptAttachment } from "../../../shared/src/Types.js";

export interface QueuedFollowUpItem {
  id: string;
  text: string;
  attachments: PromptAttachment[];
}

export interface ComposerFollowUpQueueProps {
  items: QueuedFollowUpItem[];
  onEdit: (item: QueuedFollowUpItem) => void;
  onRemove: (id: string) => void;
}

export function ComposerFollowUpQueue({ items, onEdit, onRemove }: ComposerFollowUpQueueProps) {
  if (items.length === 0) return null;
  return (
    <div className="vl-followup-queue" role="region" aria-label="待发送排队消息">
      <div className="vl-followup-queue-head">
        <Clock size={12} aria-hidden="true" />
        <span>当前回复完成后将依次自动发送（{items.length}）</span>
      </div>
      <div className="vl-followup-queue-list">
        {items.map((item) => {
          const snippet = item.text.trim().replace(/\s+/g, " ") || `（${item.attachments.length} 个附件）`;
          return (
            <div className="vl-followup-queue-item" key={item.id}>
              <CornerDownLeft size={12} className="vl-followup-queue-arrow" aria-hidden="true" />
              <span className="vl-followup-queue-text" title={item.text}>
                {snippet}
              </span>
              {item.attachments.length > 0 && (
                <span className="vl-followup-queue-att">+{item.attachments.length} 附件</span>
              )}
              <button
                type="button"
                className="icon-btn-sm"
                title="撤回输入框编辑"
                aria-label="撤回输入框编辑"
                onClick={() => onEdit(item)}
              >
                <Pencil size={12} />
              </button>
              <button
                type="button"
                className="icon-btn-sm"
                title="取消排队"
                aria-label="取消排队"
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
