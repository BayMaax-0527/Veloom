import type { SelectionQuotePayload } from "@veloom/shared/SelectionQuote.js";
import { Quote, X } from "lucide-react";
import { useState } from "react";
import styles from "./SelectionQuoteBar.module.css";

export interface StagedQuoteItem {
  id: string;
  quote: SelectionQuotePayload;
}

export interface SelectionQuoteBarProps {
  items: readonly StagedQuoteItem[];
  disabled?: boolean;
  onRemove: (id: string) => void;
}

export function SelectionQuoteBar({ items, disabled = false, onRemove }: SelectionQuoteBarProps) {
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});

  if (!items.length) return null;

  return (
    <div className={styles.bar} role="group" aria-label="已引用正文材料" data-selection-quotes="">
      {items.map(({ id, quote }) => {
        const expanded = Boolean(expandedIds[id]);
        const isMultiline = quote.text.includes("\n") || quote.text.length > 96;
        const sourceLabel =
          quote.sourceTitle || (quote.sourceKind === "loomi_turn" ? "Loomi 正文" : "对话回复");
        return (
          <div key={id} className={styles.card} data-quote-source-id={quote.sourceId}>
            <div className={styles.head}>
              <span className={styles.meta}>
                <Quote size={12} aria-hidden="true" />
                <span className={styles.sourceTitle}>引用 · {sourceLabel}</span>
                <span>
                  {quote.text.length} 字{quote.truncated ? "（已截断）" : ""}
                </span>
              </span>
              <span className={styles.actions}>
                {isMultiline && (
                  <button
                    type="button"
                    className={styles.toggleBtn}
                    onClick={() => setExpandedIds((prev) => ({ ...prev, [id]: !prev[id] }))}
                  >
                    {expanded ? "收起" : "展开"}
                  </button>
                )}
                <button
                  type="button"
                  className={styles.removeBtn}
                  disabled={disabled}
                  aria-label={`移除引用 ${sourceLabel}`}
                  title="移除这条引文，保留手写内容"
                  onClick={() => onRemove(id)}
                >
                  <X size={13} aria-hidden="true" />
                </button>
              </span>
            </div>
            <pre className={`${styles.excerpt}${expanded ? ` ${styles.excerptExpanded}` : ""}`}>
              {quote.text}
            </pre>
          </div>
        );
      })}
    </div>
  );
}
