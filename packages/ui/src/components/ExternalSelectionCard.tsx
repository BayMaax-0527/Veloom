import { formatLocaleNumber, t as translate } from "@veloom/shared/I18n.js";
import {
  EXTERNAL_SELECTION_MAX_CHARS,
  type ExternalSelectionSnapshot,
  type PromptAttachment,
} from "@veloom/shared/Types.js";
import { ChevronDown, ChevronUp, Quote, X } from "lucide-react";
import { useState } from "react";
import { useT } from "../app/UseLocale.js";
import styles from "./ExternalSelectionCard.module.css";

export interface ExternalSelectionCardProps {
  snapshot: ExternalSelectionSnapshot;
  onRemove: () => void;
}

export function buildExternalSelectionChatAttachment(snapshot: ExternalSelectionSnapshot): PromptAttachment {
  return {
    id: `extsel-${snapshot.epoch}`,
    name: translate("lc.extsel.attachmentName", { appName: snapshot.appName }),
    kind: "pasted_text",
    previewText: snapshot.text,
  };
}

export function buildExternalSelectionRecordText(
  userInput: string,
  snapshot: ExternalSelectionSnapshot
): string {
  const header = snapshot.truncated
    ? translate("lc.extsel.recordHeaderTruncated", {
        appName: snapshot.appName,
        max: EXTERNAL_SELECTION_MAX_CHARS,
      })
    : translate("lc.extsel.recordHeader", { appName: snapshot.appName });
  const trimmed = userInput.trim();
  return trimmed ? `${trimmed}\n\n${header}\n${snapshot.text}` : `${header}\n${snapshot.text}`;
}

export function buildExternalSelectionTodoTitle(
  userInput: string,
  snapshot: ExternalSelectionSnapshot
): string {
  const firstLine = snapshot.text
    .split("\n")
    .map((line) => line.trim())
    .find(Boolean);
  const fallback = translate("lc.extsel.todoFallback", { appName: snapshot.appName });
  const compact = (firstLine || fallback).replace(/\s+/g, " ");
  const trimmed = userInput.trim();
  if (trimmed) {
    if (trimmed.includes(compact.slice(0, 24))) return trimmed.slice(0, 500);
    const combined = `${trimmed} — ${compact}`;
    return combined.length > 500 ? `${combined.slice(0, 499)}…` : combined;
  }
  return compact.length > 120 ? `${compact.slice(0, 119)}…` : compact;
}

export function ExternalSelectionCard({ snapshot, onRemove }: ExternalSelectionCardProps) {
  const { locale, t } = useT();
  const [expanded, setExpanded] = useState(false);
  const canToggleExpand = snapshot.text.length > 160 || snapshot.text.includes("\n");

  return (
    <section
      className={styles.card}
      aria-label={t("externalSelection.aria", { appName: snapshot.appName })}
      data-external-selection-card="true"
    >
      <div className={styles.head}>
        <div className={styles.meta}>
          <Quote size={13} className={styles.icon} aria-hidden="true" />
          <span className={styles.source}>{t("externalSelection.from", { appName: snapshot.appName })}</span>
          <span className={styles.count}>
            {t("externalSelection.chars", {
              count: formatLocaleNumber(snapshot.charCount, undefined, locale),
            })}
          </span>
          {snapshot.truncated && (
            <span className={styles.truncated} data-external-selection-truncated="true">
              {t("externalSelection.truncated", {
                max: formatLocaleNumber(EXTERNAL_SELECTION_MAX_CHARS, undefined, locale),
              })}
            </span>
          )}
        </div>
        <div className={styles.actions}>
          {canToggleExpand && (
            <button
              type="button"
              className={styles.toggleBtn}
              aria-expanded={expanded}
              onClick={() => setExpanded((prev) => !prev)}
            >
              <span>{expanded ? t("common.collapse") : t("common.preview")}</span>
              {expanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
            </button>
          )}
          <button
            type="button"
            className={styles.removeBtn}
            aria-label={t("externalSelection.removeAria")}
            title={t("externalSelection.removeAria")}
            onClick={onRemove}
          >
            <X size={13} />
          </button>
        </div>
      </div>
      <pre className={`${styles.preview}${expanded ? ` ${styles.previewExpanded}` : ""}`}>
        {snapshot.text}
      </pre>
      <div className={styles.ephemeralHint}>{t("externalSelection.ephemeralHint")}</div>
    </section>
  );
}
