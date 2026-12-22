import { isSafeCitationHttpUrl, type WebSearchGroundingPayload } from "@veloom/shared/WebSearchTypes.js";
import { AlertTriangle, ChevronDown, ChevronRight, ExternalLink, Globe, Info } from "lucide-react";
import { useState } from "react";
import { useT } from "../app/UseLocale.js";
import styles from "./WebCitationsView.module.css";

export interface WebCitationsViewProps {
  grounding: WebSearchGroundingPayload;
  onOpenWebUrl?: (url: string) => void;
}

function hostFromUrl(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

export function WebCitationsView({ grounding, onOpenWebUrl }: WebCitationsViewProps) {
  const { t } = useT();
  const [expanded, setExpanded] = useState(false);

  const safeCitations = grounding.citations.filter((c) => isSafeCitationHttpUrl(c.url));
  const safeSuggestions = (grounding.searchSuggestions ?? []).filter((s) => isSafeCitationHttpUrl(s.url));

  const hasRetentionNotice = Boolean(!grounding.persistAllowed || grounding.retentionNotice);

  if (
    !grounding.unverifiedNotice &&
    !grounding.fallbackNote &&
    !hasRetentionNotice &&
    safeCitations.length === 0 &&
    safeSuggestions.length === 0
  ) {
    return null;
  }

  function openSafeUrl(url: string) {
    if (!isSafeCitationHttpUrl(url)) return;
    onOpenWebUrl?.(url);
  }

  return (
    <div className={styles.wrap} data-web-grounding={grounding.provider}>
      {grounding.unverifiedNotice && (
        <div className={styles.unverified} role="status">
          <AlertTriangle size={14} />
          <span>{grounding.unverifiedNotice}</span>
        </div>
      )}

      {grounding.fallbackUsed && grounding.fallbackNote && (
        <div className={styles.fallbackNote}>
          <Info size={13} />
          <span>{grounding.fallbackNote}</span>
        </div>
      )}

      {(safeCitations.length > 0 || safeSuggestions.length > 0 || hasRetentionNotice) && (
        <div className={styles.card}>
          {(safeCitations.length > 0 || safeSuggestions.length > 0) && (
            <button
              type="button"
              className={styles.summaryBtn}
              aria-expanded={expanded}
              onClick={() => setExpanded((prev) => !prev)}
            >
              <span className={styles.summaryLeft}>
                <Globe size={13} />
                <span>
                  {t("cm.webCite.summary", {
                    count: safeCitations.length,
                    service: grounding.serviceLabel,
                  })}
                </span>
                {grounding.searchCount > 0 && (
                  <span className={styles.summaryMeta}>
                    {t("cm.webCite.searchCount", { count: grounding.searchCount })}
                  </span>
                )}
              </span>
              {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            </button>
          )}

          {!expanded && safeCitations.length > 0 && (
            <div className={styles.inlinePills}>
              {safeCitations.slice(0, 6).map((item) => (
                <button
                  type="button"
                  key={`${item.index}-${item.url}`}
                  className={styles.pill}
                  title={`${item.title} (${item.url})`}
                  onClick={() => openSafeUrl(item.url)}
                >
                  <span>[{item.index}]</span>
                  <span>{item.title || hostFromUrl(item.url)}</span>
                </button>
              ))}
            </div>
          )}

          {expanded && safeCitations.length > 0 && (
            <div className={styles.list}>
              {safeCitations.map((item) => (
                <div className={styles.item} key={`${item.index}-${item.url}`}>
                  <button type="button" className={styles.itemLink} onClick={() => openSafeUrl(item.url)}>
                    <span>
                      [{item.index}] {item.title || item.url}
                    </span>
                    <ExternalLink size={12} />
                  </button>
                  <div className={styles.itemMeta}>
                    {hostFromUrl(item.url)}
                    {item.fetchedAt ? ` · ${item.fetchedAt.slice(0, 19).replace("T", " ")}` : ""}
                  </div>
                  {item.snippet && <p className={styles.itemSnippet}>{item.snippet}</p>}
                </div>
              ))}
            </div>
          )}

          {safeSuggestions.length > 0 && (
            <div
              className={styles.suggestions}
              role="region"
              aria-label={t("cm.webCite.googleSuggestionsAria")}
            >
              <span className={styles.suggestionsLabel}>{t("cm.webCite.googleSuggestionsLabel")}</span>
              {safeSuggestions.map((chip) => (
                <button
                  type="button"
                  key={chip.url}
                  className={styles.chip}
                  onClick={() => openSafeUrl(chip.url)}
                >
                  <span>{chip.label}</span>
                  <ExternalLink size={11} />
                </button>
              ))}
            </div>
          )}

          {(!grounding.persistAllowed || grounding.retentionNotice) && (
            <div className={styles.retention}>
              {grounding.retentionNotice ?? t("cm.webCite.retentionNotice")}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
