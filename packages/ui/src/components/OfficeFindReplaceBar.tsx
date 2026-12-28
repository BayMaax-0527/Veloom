import { ChevronDown, ChevronUp, Replace, Search, X } from "lucide-react";
import type React from "react";
import { useEffect, useRef, useState } from "react";
import { isImeComposing } from "../app/ImeGuard.js";
import { useT } from "../app/UseLocale.js";
import styles from "./OfficeFindReplaceBar.module.css";

export interface OfficeFindReplaceBarProps {
  compact?: boolean;
  query: string;
  onQueryChange: (value: string) => void;
  matchCount: number;
  activeMatchIdx: number;
  onPrev: () => void;
  onNext: () => void;
  onClose: () => void;
  showReplace?: boolean;
  defaultExpandReplace?: boolean;
  replaceValue?: string;
  onReplaceValueChange?: (value: string) => void;
  onReplaceCurrent?: () => void;
  onReplaceAll?: () => void;
  optionLabel?: string;
  optionChecked?: boolean;
  onOptionChange?: (checked: boolean) => void;
  busy?: boolean;
  focusNonce?: number;
}

export function OfficeFindReplaceBar({
  compact = false,
  query,
  onQueryChange,
  matchCount,
  activeMatchIdx,
  onPrev,
  onNext,
  onClose,
  showReplace = false,
  defaultExpandReplace = false,
  replaceValue = "",
  onReplaceValueChange,
  onReplaceCurrent,
  onReplaceAll,
  optionLabel,
  optionChecked = true,
  onOptionChange,
  busy = false,
  focusNonce = 0,
}: OfficeFindReplaceBarProps) {
  const { t } = useT();
  const findInputRef = useRef<HTMLInputElement | null>(null);
  const [replaceExpanded, setReplaceExpanded] = useState(defaultExpandReplace);

  useEffect(() => {
    if (defaultExpandReplace) setReplaceExpanded(true);
  }, [defaultExpandReplace, focusNonce]);

  useEffect(() => {
    void focusNonce;
    const raf = window.requestAnimationFrame(() => {
      findInputRef.current?.focus();
      findInputRef.current?.select();
    });
    return () => window.cancelAnimationFrame(raf);
  }, [focusNonce]);

  const handleFindKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposing(e)) return;
    if (e.key === "Enter") {
      e.preventDefault();
      if (e.shiftKey) onPrev();
      else onNext();
    } else if (e.key === "Escape") {
      e.preventDefault();
      onClose();
    }
  };

  const handleReplaceKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposing(e)) return;
    if (e.key === "Enter") {
      e.preventDefault();
      if (e.shiftKey || e.metaKey || e.ctrlKey) onReplaceAll?.();
      else onReplaceCurrent?.();
    } else if (e.key === "Escape") {
      e.preventDefault();
      onClose();
    }
  };

  const countText = query.trim() ? (matchCount > 0 ? `${activeMatchIdx + 1} / ${matchCount}` : "0 / 0") : "";

  return (
    <div
      className={`${styles.bar}${compact ? ` ${styles.barCompact}` : ""}`}
      role="search"
      aria-label={t("sf.officeEdit.find.aria")}
    >
      <div className={styles.row}>
        <label className={styles.inputWrap}>
          <Search size={12} className={styles.ico} aria-hidden="true" />
          <input
            ref={findInputRef}
            type="text"
            className={styles.input}
            placeholder={t("sf.officeEdit.find.placeholder")}
            aria-label={t("sf.officeEdit.find.placeholder")}
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
            onKeyDown={handleFindKeyDown}
          />
        </label>
        <span className={styles.count} aria-live="polite">
          {countText}
        </span>
        <button
          type="button"
          className="icon-btn-sm"
          disabled={matchCount === 0}
          title={t("sf.officeEdit.find.prev")}
          aria-label={t("sf.officeEdit.find.prev")}
          onClick={onPrev}
        >
          <ChevronUp size={13} />
        </button>
        <button
          type="button"
          className="icon-btn-sm"
          disabled={matchCount === 0}
          title={t("sf.officeEdit.find.next")}
          aria-label={t("sf.officeEdit.find.next")}
          onClick={onNext}
        >
          <ChevronDown size={13} />
        </button>
        {showReplace && (
          <button
            type="button"
            className={`icon-btn-sm${replaceExpanded ? ` ${styles.toggleActive}` : ""}`}
            aria-expanded={replaceExpanded}
            aria-pressed={replaceExpanded}
            title={t("sf.officeEdit.find.replacePlaceholder")}
            aria-label={t("sf.officeEdit.find.replacePlaceholder")}
            onClick={() => setReplaceExpanded((v) => !v)}
          >
            <Replace size={13} />
          </button>
        )}
        <button
          type="button"
          className="icon-btn-sm"
          title={t("sf.officeEdit.find.close")}
          aria-label={t("sf.officeEdit.find.close")}
          onClick={onClose}
        >
          <X size={13} />
        </button>
      </div>

      {showReplace && replaceExpanded && (
        <>
          <div className={styles.row}>
            <label className={styles.inputWrap}>
              <Replace size={12} className={styles.ico} aria-hidden="true" />
              <input
                type="text"
                className={styles.input}
                placeholder={t("sf.officeEdit.find.replacePlaceholder")}
                aria-label={t("sf.officeEdit.find.replacePlaceholder")}
                value={replaceValue}
                disabled={busy}
                onChange={(e) => onReplaceValueChange?.(e.target.value)}
                onKeyDown={handleReplaceKeyDown}
              />
            </label>
            <button
              type="button"
              className={styles.actionBtn}
              disabled={busy || !query || matchCount === 0}
              onClick={onReplaceCurrent}
            >
              {t("sf.officeEdit.find.replaceOne")}
            </button>
            <button
              type="button"
              className={`${styles.actionBtn} ${styles.actionPrimary}`}
              disabled={busy || !query || matchCount === 0}
              onClick={onReplaceAll}
            >
              {t("sf.officeEdit.find.replaceAll")}
            </button>
          </div>
          {optionLabel && onOptionChange && (
            <div className={styles.optionRow}>
              <label className={styles.checkLabel}>
                <input
                  type="checkbox"
                  className={styles.checkbox}
                  checked={optionChecked}
                  onChange={(e) => onOptionChange(e.target.checked)}
                />
                <span>{optionLabel}</span>
              </label>
            </div>
          )}
        </>
      )}
    </div>
  );
}
