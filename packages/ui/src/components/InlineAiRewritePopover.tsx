import type React from "react";
import { useEffect, useRef, useState } from "react";
import { ArrowUp, ChevronRight, FolderOpen, X } from "lucide-react";
import { isImeComposing } from "../app/ImeGuard.js";
import { useT } from "../app/UseLocale.js";

export interface InlineAiRewritePopoverProps {
  label?: string;
  source: string;
  scope: string;
  excerpt: string;
  placeholder?: string;
  disabled?: boolean;
  requesting?: boolean;
  initialValue?: string;
  onSubmit: (instruction: string) => void | Promise<void>;
  onDismiss: () => void;
  className?: string;
  style?: React.CSSProperties;
}

/**
 * Compact anchored single-row AI rewrite pill aligned with EverCalc final SelectionRewritePopover:
 * [FolderOpen source popover] [borderless input] [circular ArrowUp send] [ChevronRight collapse]
 */
export function InlineAiRewritePopover({
  label,
  source,
  scope,
  excerpt,
  placeholder,
  disabled = false,
  requesting = false,
  initialValue = "",
  onSubmit,
  onDismiss,
  className,
  style,
}: InlineAiRewritePopoverProps) {
  const { t } = useT();
  const resolvedLabel = label ?? t("sf.rewrite.defaultLabel");
  const resolvedPlaceholder = placeholder ?? t("sf.rewrite.defaultPlaceholder");
  const [instruction, setInstruction] = useState(initialValue);
  const [sourceOpen, setSourceOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const id = window.requestAnimationFrame(() => {
      inputRef.current?.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(id);
  }, []);

  useEffect(() => {
    if (!sourceOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setSourceOpen(false);
      }
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => window.removeEventListener("pointerdown", onPointerDown, true);
  }, [sourceOpen]);

  const trimmedExcerpt = excerpt.replace(/\s+/gu, " ").trim();
  const displayExcerpt = trimmedExcerpt.length > 160 ? `${trimmedExcerpt.slice(0, 160)}…` : trimmedExcerpt;
  const canSend = !disabled && !requesting && Boolean(instruction.trim());

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSend) return;
    const next = instruction.trim();
    setInstruction("");
    setSourceOpen(false);
    void onSubmit(next);
  };

  return (
    <div
      ref={rootRef}
      className={`vl-inline-rewrite-popover${className ? ` ${className}` : ""}`}
      style={style}
      role="dialog"
      aria-label={resolvedLabel}
      onPointerDown={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (isImeComposing(e)) return;
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          if (sourceOpen) setSourceOpen(false);
          else onDismiss();
        }
      }}
    >
      <form className="vl-inline-rewrite-form" onSubmit={handleSubmit} aria-busy={requesting}>
        <div className="vl-inline-rewrite-source-wrap">
          <button
            type="button"
            className={`vl-inline-rewrite-btn${sourceOpen ? " is-active" : ""}`}
            title={t("sf.rewrite.source")}
            aria-label={t("sf.rewrite.source")}
            aria-haspopup="menu"
            aria-expanded={sourceOpen}
            onClick={() => setSourceOpen((v) => !v)}
          >
            <FolderOpen size={15} aria-hidden="true" />
          </button>
          {sourceOpen && (
            <div className="vl-inline-rewrite-source-menu" role="menu" aria-label={t("sf.rewrite.source")}>
              <div className="vl-inline-rewrite-source-head">{t("sf.rewrite.source")}</div>
              <div className="vl-inline-rewrite-source-meta">{source}</div>
              <div className="vl-inline-rewrite-source-scope">{scope}</div>
              {displayExcerpt && <div className="vl-inline-rewrite-source-excerpt">{displayExcerpt}</div>}
              <div className="vl-inline-rewrite-source-sep" />
              <button
                type="button"
                role="menuitem"
                className="vl-inline-rewrite-source-clear"
                onClick={() => {
                  setSourceOpen(false);
                  onDismiss();
                }}
              >
                <X size={13} />
                <span>{t("sf.rewrite.clearSource")}</span>
              </button>
            </div>
          )}
        </div>

        <input
          ref={inputRef}
          type="text"
          className="vl-inline-rewrite-field"
          aria-label={t("sf.rewrite.instructionAria")}
          placeholder={resolvedPlaceholder}
          value={instruction}
          readOnly={requesting}
          onChange={(e) => setInstruction(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && isImeComposing(e)) {
              e.preventDefault();
            }
          }}
        />

        <button
          type="submit"
          className="vl-inline-rewrite-btn vl-inline-rewrite-send"
          title={t("sf.rewrite.sendTitle")}
          aria-label={t("sf.rewrite.sendAria")}
          disabled={!canSend}
        >
          <ArrowUp size={15} strokeWidth={2.2} aria-hidden="true" />
        </button>

        <button
          type="button"
          className="vl-inline-rewrite-btn"
          title={t("sf.rewrite.collapseTitle")}
          aria-label={t("sf.rewrite.collapseAria")}
          onClick={onDismiss}
        >
          <ChevronRight size={15} aria-hidden="true" />
        </button>
      </form>
    </div>
  );
}
