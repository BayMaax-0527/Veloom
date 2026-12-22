import type { SelectionQuotePayload } from "@veloom/shared/SelectionQuote.js";
import { Quote, X } from "lucide-react";
import { useState } from "react";
import { useT } from "../app/UseLocale.js";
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
  const { t } = useT();
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});

  if (!items.length) return null;

  return (
    <div className={styles.bar} role="group" aria-label={t("cc.quote.groupAria")} data-selection-quotes="">
      {items.map(({ id, quote }) => {
        const expanded = Boolean(expandedIds[id]);
        const isMultiline = quote.text.includes("\n") || quote.text.length > 96;
        const sourceLabel =
          quote.sourceTitle ||
          (quote.sourceKind === "loomi_turn" ? t("cc.quote.sourceLoomi") : t("cc.quote.sourceChat"));
        return (
          <div key={id} className={styles.card} data-quote-source-id={quote.sourceId}>
            <div className={styles.head}>
              <span className={styles.meta}>
                <Quote size={12} aria-hidden="true" />
                <span className={styles.sourceTitle}>{t("cc.quote.prefix", { source: sourceLabel })}</span>
                <span>
                  {t("cc.quote.charCount", { count: quote.text.length })}
                  {quote.truncated ? t("cc.quote.truncated") : ""}
                </span>
              </span>
              <span className={styles.actions}>
                {isMultiline && (
                  <button
                    type="button"
                    className={styles.toggleBtn}
                    onClick={() => setExpandedIds((prev) => ({ ...prev, [id]: !prev[id] }))}
                  >
                    {expanded ? t("cc.quote.collapse") : t("cc.quote.expand")}
                  </button>
                )}
                <button
                  type="button"
                  className={styles.removeBtn}
                  disabled={disabled}
                  aria-label={t("cc.quote.removeAria", { source: sourceLabel })}
                  title={t("cc.quote.removeTooltip")}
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
