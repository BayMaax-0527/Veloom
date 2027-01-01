import type { SelectionQuotePayload, SelectionQuoteSaveTarget } from "@veloom/shared/SelectionQuote.js";
import { AlertCircle, BookmarkPlus, CheckSquare, MessagesSquare, MoreHorizontal, Quote } from "lucide-react";
import { type RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useT } from "../app/UseLocale.js";
import styles from "./SelectionActionPopover.module.css";
import { inspectDomSelection, type SelectionInspectResult } from "./SelectionQuoteUtils.js";

export interface SelectionActionPopoverProps {
  containerRef: RefObject<HTMLElement | null>;
  defaultDomain?: "work" | "personal";
  disabled?: boolean;
  onQuoteFollowUp: (quotes: SelectionQuotePayload[]) => void;
  onSidechatQuote?: (payload: { quoteText: string; sourceMessageId?: string }) => void;
  onSaveQuote?: (
    quote: SelectionQuotePayload,
    target: SelectionQuoteSaveTarget,
    domain: "work" | "personal"
  ) => Promise<void> | void;
}

export function SelectionActionPopover({
  containerRef,
  defaultDomain = "work",
  disabled = false,
  onQuoteFollowUp,
  onSidechatQuote,
  onSaveQuote,
}: SelectionActionPopoverProps) {
  const { t } = useT();
  const [state, setState] = useState<SelectionInspectResult>({ kind: "none" });
  const [menuOpen, setMenuOpen] = useState(false);
  const [pendingTarget, setPendingTarget] = useState<SelectionQuoteSaveTarget | null>(null);
  const [saving, setSaving] = useState(false);
  const popoverRef = useRef<HTMLDivElement>(null);
  const [coords, setCoords] = useState<{ top: number; left: number; menuUp: boolean; menuLeft: boolean }>({
    top: 12,
    left: 12,
    menuUp: false,
    menuLeft: false,
  });

  const dismiss = useCallback(() => {
    setState({ kind: "none" });
    setMenuOpen(false);
    setPendingTarget(null);
  }, []);

  const refreshSelection = useCallback(() => {
    if (disabled) {
      dismiss();
      return;
    }
    const root = containerRef.current;
    if (!root) {
      dismiss();
      return;
    }
    const result = inspectDomSelection(window.getSelection(), root);
    if (result.kind === "none") {
      dismiss();
    } else {
      setState(result);
    }
  }, [containerRef, disabled, dismiss]);

  useEffect(() => {
    if (disabled) {
      dismiss();
      return;
    }
    const root = containerRef.current;
    if (!root) return;

    const onMouseUp = () => {
      refreshSelection();
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key === "Escape") return;
      if (event.shiftKey || event.key === "Shift") {
        refreshSelection();
      }
    };
    const onSelectionChange = () => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed) {
        if (!menuOpen) dismiss();
      }
    };
    const onScroll = () => {
      dismiss();
    };
    const onPointerDown = (event: MouseEvent) => {
      if (popoverRef.current?.contains(event.target as Node | null)) return;
      dismiss();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (pendingTarget) {
        event.stopPropagation();
        setPendingTarget(null);
        return;
      }
      if (menuOpen) {
        event.stopPropagation();
        setMenuOpen(false);
        return;
      }
      if (state.kind !== "none") {
        event.stopPropagation();
        dismiss();
      }
    };

    root.addEventListener("mouseup", onMouseUp);
    root.addEventListener("keyup", onKeyUp);
    root.addEventListener("scroll", onScroll, true);
    document.addEventListener("selectionchange", onSelectionChange);
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("scroll", onScroll, true);

    return () => {
      root.removeEventListener("mouseup", onMouseUp);
      root.removeEventListener("keyup", onKeyUp);
      root.removeEventListener("scroll", onScroll, true);
      document.removeEventListener("selectionchange", onSelectionChange);
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [containerRef, disabled, dismiss, menuOpen, pendingTarget, refreshSelection, state.kind]);

  useLayoutEffect(() => {
    if (state.kind === "none") return;
    const vw = typeof window !== "undefined" ? window.innerWidth : 1200;
    const vh = typeof window !== "undefined" ? window.innerHeight : 800;
    const popRect = popoverRef.current?.getBoundingClientRect();
    const popW = popRect && popRect.width > 0 ? popRect.width : 220;
    const popH = popRect && popRect.height > 0 ? popRect.height : 36;
    const rawTop = state.rect.top - popH - 8;
    const placeBelow = rawTop < 12;
    const top = placeBelow
      ? Math.max(12, Math.min(vh - popH - 12, state.rect.bottom + 8))
      : Math.max(12, Math.min(vh - popH - 12, rawTop));
    const rawLeft = state.rect.left + state.rect.width / 2 - popW / 2;
    const left = Math.max(12, Math.min(vw - popW - 12, rawLeft));
    const menuUp = top + popH + 200 > vh - 12;
    const menuLeft = left + popW - 196 < 12;
    setCoords((prev) =>
      prev.top === top && prev.left === left && prev.menuUp === menuUp && prev.menuLeft === menuLeft
        ? prev
        : { top, left, menuUp, menuLeft }
    );
  }, [state]);

  if (state.kind === "none") return null;

  const { top, left, menuUp, menuLeft } = coords;

  async function confirmSave(domain: "work" | "personal") {
    if (state.kind !== "ready" || state.quotes.length !== 1 || !pendingTarget || !onSaveQuote || saving) {
      return;
    }
    setSaving(true);
    try {
      await onSaveQuote(state.quotes[0], pendingTarget, domain);
      window.getSelection()?.removeAllRanges();
      dismiss();
    } finally {
      setSaving(false);
    }
  }

  return (
    <div
      ref={popoverRef}
      className={styles.popover}
      style={{ top, left }}
      role="toolbar"
      aria-label={t("cm.quote.toolbarAria")}
      data-selection-popover="true"
    >
      {state.kind === "unreliable" ? (
        <span className={styles.unreliable} role="status">
          <AlertCircle size={14} aria-hidden="true" />
          <span>{state.reason}</span>
        </span>
      ) : (
        <>
          <button
            type="button"
            className={styles.primaryBtn}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              onQuoteFollowUp(state.quotes);
              window.getSelection()?.removeAllRanges();
              dismiss();
            }}
          >
            <Quote size={13} aria-hidden="true" />
            <span>{t("quote.ask")}</span>
          </button>

          {onSidechatQuote && (
            <button
              type="button"
              className={styles.secondaryBtn}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                const quoteText = state.quotes
                  .map((q) => q.text)
                  .join("\n\n")
                  .trim();
                const firstChat = state.quotes.find((q) => q.sourceKind === "chat_message");
                onSidechatQuote({
                  quoteText,
                  sourceMessageId: firstChat?.sourceId,
                });
                window.getSelection()?.removeAllRanges();
                dismiss();
              }}
            >
              <MessagesSquare size={13} aria-hidden="true" />
              <span>{t("apt.sidechat.popoverBtn")}</span>
            </button>
          )}

          {onSaveQuote && (
            <div className={styles.menuWrap}>
              <button
                type="button"
                className={styles.menuTrigger}
                aria-label={t("cm.quote.moreActionsAria")}
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  setMenuOpen((prev) => !prev);
                  setPendingTarget(null);
                }}
              >
                <MoreHorizontal size={14} aria-hidden="true" />
              </button>

              {menuOpen && (
                <div
                  className={`${styles.menu}${menuUp ? ` ${styles.menuUp}` : ""}${menuLeft ? ` ${styles.menuLeft}` : ""}`}
                  role="menu"
                  aria-label={t("cm.quote.saveMenuAria")}
                >
                  {state.quotes.length > 1 ? (
                    <div className={styles.menuHint}>{t("cm.quote.crossMsgSaveHint")}</div>
                  ) : pendingTarget ? (
                    <div className={styles.domainConfirm}>
                      <div className={styles.domainTitle}>
                        {pendingTarget === "todo"
                          ? t("cm.quote.confirmTodoDomain")
                          : t("cm.quote.confirmLoomiDomain")}
                      </div>
                      <div className={styles.domainRow}>
                        <button
                          type="button"
                          className={`${styles.domainBtn}${defaultDomain === "work" ? ` ${styles.domainBtnPreferred}` : ""}`}
                          disabled={saving}
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => void confirmSave("work")}
                        >
                          {t("quote.workDomain")}
                        </button>
                        <button
                          type="button"
                          className={`${styles.domainBtn}${defaultDomain === "personal" ? ` ${styles.domainBtnPreferred}` : ""}`}
                          disabled={saving}
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => void confirmSave("personal")}
                        >
                          {t("quote.personalDomain")}
                        </button>
                      </div>
                      <button
                        type="button"
                        className={styles.cancelBtn}
                        disabled={saving}
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => setPendingTarget(null)}
                      >
                        {t("common.cancel")}
                      </button>
                    </div>
                  ) : (
                    <>
                      <button
                        type="button"
                        role="menuitem"
                        className={styles.menuItem}
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => setPendingTarget("todo")}
                      >
                        <span className={styles.menuItemLabel}>
                          <CheckSquare size={13} aria-hidden="true" />
                          <span>{t("quote.saveTodo")}</span>
                        </span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className={styles.menuItem}
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => setPendingTarget("loomi")}
                      >
                        <span className={styles.menuItemLabel}>
                          <BookmarkPlus size={13} aria-hidden="true" />
                          <span>{t("quote.saveLoomi")}</span>
                        </span>
                      </button>
                    </>
                  )}
                </div>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
