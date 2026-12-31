import type {
  WorkbenchForwardTargetSessionMode,
  WorkbenchSessionBrief,
} from "@veloom/shared/WorkbenchWindowTypes.js";
import {
  Check,
  ChevronUp,
  FileText,
  Focus,
  Loader2,
  MessageSquare,
  Plus,
  SendHorizontal,
} from "lucide-react";
import type React from "react";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { PromptAttachment } from "@veloom/shared";
import { useT } from "../app/UseLocale.js";
import { pushFloatingToast } from "./FloatingToast.js";
import styles from "./RightWorkbenchSendToAiPill.module.css";
import type { RightTabItem } from "./RightWorkbenchTypes.js";
import type { ActivePreviewSelectionScope } from "./ScopedPreviewSelection.js";

const MAX_RECENT_SESSIONS = 5;

export interface DetachedSendToAiTargetSelection {
  mode: WorkbenchForwardTargetSessionMode;
  sessionId: string | null;
  label: string;
}

export interface DetachedSendToAiTargetProps {
  targetMode: WorkbenchForwardTargetSessionMode;
  targetSessionId: string | null;
  targetLabel: string;
  mainActiveSessionId: string | null;
  mainSameProject: boolean;
  recentSessions: WorkbenchSessionBrief[];
  onSelectTarget: (target: DetachedSendToAiTargetSelection) => void;
  onSendWithTarget?: (
    target: DetachedSendToAiTargetSelection,
    attachmentOverride?: PromptAttachment
  ) => Promise<boolean> | boolean;
}

export interface RightWorkbenchSendToAiPillProps {
  activeTab: RightTabItem | null;
  activeTabId: string;
  tabSendActionRef: React.MutableRefObject<(() => Promise<boolean> | boolean) | null>;
  hasRegisteredSendAction?: boolean;
  activePreviewSelection?: ActivePreviewSelectionScope | null;
  onAskAiForSelection: (promptText: string, reference?: PromptAttachment) => void;
  onAttachFileToChat?: (attachment: PromptAttachment) => void | boolean | Promise<void | boolean>;
  detachedSendTarget?: DetachedSendToAiTargetProps | null;
}

function getFocusableMenuItems(container: HTMLElement): HTMLButtonElement[] {
  return Array.from(
    container.querySelectorAll<HTMLButtonElement>('button[role="menuitem"], button[role="menuitemradio"]')
  ).filter((btn) => !btn.disabled);
}

interface SendToAiTargetMenuProps {
  menuId: string;
  anchorRef: React.RefObject<HTMLElement | null>;
  triggerRef: React.RefObject<HTMLButtonElement | null>;
  target?: DetachedSendToAiTargetProps | null;
  selectionScopeLabel?: string | null;
  wholeFileLabel?: string | null;
  onSendScope?: (scopeMode: "selection" | "file") => void;
  onChoose?: (nextTarget: DetachedSendToAiTargetSelection) => void;
  onDismiss: (restoreFocus?: boolean) => void;
}

function SendToAiTargetMenu({
  menuId,
  anchorRef,
  triggerRef,
  target,
  selectionScopeLabel,
  wholeFileLabel,
  onSendScope,
  onChoose,
  onDismiss,
}: SendToAiTargetMenuProps) {
  const { t } = useT();
  const menuRef = useRef<HTMLDivElement | null>(null);
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;

  const visibleSessions = useMemo(
    () => (target ? target.recentSessions.slice(0, MAX_RECENT_SESSIONS) : []),
    [target]
  );

  useLayoutEffect(() => {
    const el = menuRef.current;
    const anchor = anchorRef.current ?? triggerRef.current;
    if (!el || !anchor) return;
    const anchorRect = anchor.getBoundingClientRect();
    const menuRect = el.getBoundingClientRect();
    const maxLeft = Math.max(8, window.innerWidth - menuRect.width - 8);
    const maxTop = Math.max(8, window.innerHeight - menuRect.height - 8);
    const preferredLeft = Math.max(8, anchorRect.left);
    const spaceAbove = anchorRect.top - 8;
    const preferredTop =
      spaceAbove >= menuRect.height + 6
        ? anchorRect.top - menuRect.height - 6
        : Math.min(maxTop, anchorRect.bottom + 6);
    el.style.left = `${Math.round(Math.max(8, Math.min(preferredLeft, maxLeft)))}px`;
    el.style.top = `${Math.round(Math.max(8, Math.min(preferredTop, maxTop)))}px`;
    const items = getFocusableMenuItems(el);
    const selectedItem = items.find((btn) => btn.getAttribute("aria-checked") === "true");
    (selectedItem ?? items[0])?.focus({ preventScroll: true });
  }, [anchorRef, triggerRef]);

  useEffect(() => {
    const handleOutside = (ev: Event) => {
      const evTarget = ev.target;
      if (
        evTarget instanceof Node &&
        (menuRef.current?.contains(evTarget) || triggerRef.current?.contains(evTarget))
      ) {
        return;
      }
      onDismissRef.current(false);
    };
    const handleKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        onDismissRef.current(true);
      }
    };
    const handleBlurOrResize = () => onDismissRef.current(false);
    document.addEventListener("pointerdown", handleOutside, true);
    document.addEventListener("mousedown", handleOutside, true);
    document.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("resize", handleBlurOrResize);
    window.addEventListener("blur", handleBlurOrResize);
    return () => {
      document.removeEventListener("pointerdown", handleOutside, true);
      document.removeEventListener("mousedown", handleOutside, true);
      document.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("resize", handleBlurOrResize);
      window.removeEventListener("blur", handleBlurOrResize);
    };
  }, [triggerRef]);

  const handleMenuKeyDown: React.KeyboardEventHandler<HTMLDivElement> = (ev) => {
    if (ev.key === "Escape" || ev.key === "Tab") {
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
      }
      onDismiss(ev.key === "Escape");
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(ev.key)) return;
    ev.preventDefault();
    const buttons = getFocusableMenuItems(ev.currentTarget);
    if (buttons.length === 0) return;
    const currentIdx = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const nextIdx =
      ev.key === "Home"
        ? 0
        : ev.key === "End"
          ? buttons.length - 1
          : currentIdx === -1
            ? 0
            : (currentIdx + (ev.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length;
    buttons[nextIdx]?.focus();
  };

  const newChatLabel = t("dr.wb.newChatLabel");
  const isNewChatSelected = target?.targetMode === "new_chat";
  const hasScopeSection = Boolean(selectionScopeLabel && onSendScope);

  return createPortal(
    <>
      <div
        className={styles.menuBackdrop}
        aria-hidden="true"
        onPointerDown={(ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          onDismiss(false);
        }}
        onContextMenu={(ev) => {
          ev.preventDefault();
          onDismiss(false);
        }}
      />
      <div
        ref={menuRef}
        id={menuId}
        className={styles.menu}
        role="menu"
        aria-label={target ? t("dr.wb.chooseTargetChatAria") : t("dr.sendAi.scopeMenuAria")}
        data-testid={target ? "detached-send-ai-target-menu" : "scoped-send-ai-menu"}
        onKeyDown={handleMenuKeyDown}
      >
        {hasScopeSection && (
          <>
            <button
              type="button"
              role="menuitem"
              tabIndex={-1}
              className={styles.menuItem}
              data-testid="send-ai-scope-selection"
              onClick={() => {
                onDismiss(false);
                onSendScope?.("selection");
              }}
            >
              <span className={styles.menuItemIcon} aria-hidden="true">
                <Focus size={13} />
              </span>
              <span className={styles.menuItemLabel}>{t("dr.sendAi.sendCurrentSelection")}</span>
              <span className={styles.currentBadge}>{selectionScopeLabel}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              tabIndex={-1}
              className={styles.menuItem}
              data-testid="send-ai-scope-whole-file"
              onClick={() => {
                onDismiss(false);
                onSendScope?.("file");
              }}
            >
              <span className={styles.menuItemIcon} aria-hidden="true">
                <FileText size={13} />
              </span>
              <span className={styles.menuItemLabel}>{t("dr.sendAi.sendWholeFile")}</span>
              {wholeFileLabel && <span className={styles.menuEmpty}>{wholeFileLabel}</span>}
            </button>
            {target && <div className={styles.menuSep} role="separator" />}
          </>
        )}

        {target && onChoose && (
          <>
            <button
              type="button"
              role="menuitemradio"
              aria-checked={isNewChatSelected}
              tabIndex={-1}
              className={styles.menuItem}
              data-selected={isNewChatSelected ? "true" : undefined}
              data-testid="detached-send-ai-target-new-chat"
              onClick={() => {
                onDismiss(false);
                onChoose({ mode: "new_chat", sessionId: null, label: newChatLabel });
              }}
            >
              <span className={styles.menuItemIcon} aria-hidden="true">
                <Plus size={13} />
              </span>
              <span className={styles.menuItemLabel}>{newChatLabel}</span>
              <span className={styles.menuCheckSlot} aria-hidden="true">
                {isNewChatSelected && <Check size={13} />}
              </span>
            </button>

            <div className={styles.menuSep} role="separator" />
            <div className={styles.menuSectionLabel} role="presentation">
              {t("dr.wb.recentChatsHeading")}
            </div>

            {visibleSessions.length === 0 ? (
              <div className={styles.menuEmpty} role="presentation" data-testid="detached-send-ai-no-recent">
                {t("dr.wb.noRecentChats")}
              </div>
            ) : (
              visibleSessions.map((session) => {
                const sessionLabel = session.title.trim() || newChatLabel;
                const isCurrentMain = Boolean(
                  target.mainSameProject &&
                    target.mainActiveSessionId &&
                    session.id === target.mainActiveSessionId
                );
                const isSelected =
                  (target.targetMode === "session" && target.targetSessionId === session.id) ||
                  (target.targetMode === "current" &&
                    (target.targetSessionId === session.id || (!target.targetSessionId && isCurrentMain)));

                return (
                  <button
                    key={session.id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={isSelected}
                    tabIndex={-1}
                    className={styles.menuItem}
                    data-selected={isSelected ? "true" : undefined}
                    data-testid={`detached-send-ai-target-session-${session.id}`}
                    onClick={() => {
                      onDismiss(false);
                      onChoose({ mode: "session", sessionId: session.id, label: sessionLabel });
                    }}
                  >
                    <span className={styles.menuItemIcon} aria-hidden="true">
                      <MessageSquare size={13} />
                    </span>
                    <span className={styles.menuItemLabel}>{sessionLabel}</span>
                    {isCurrentMain && (
                      <span
                        className={styles.currentBadge}
                        data-testid={`detached-send-ai-current-${session.id}`}
                      >
                        {t("dr.wb.currentChatLabel")}
                      </span>
                    )}
                    <span className={styles.menuCheckSlot} aria-hidden="true">
                      {isSelected && <Check size={13} />}
                    </span>
                  </button>
                );
              })
            )}
          </>
        )}
      </div>
    </>,
    document.body
  );
}

export function RightWorkbenchSendToAiPill({
  activeTab,
  activeTabId,
  tabSendActionRef,
  hasRegisteredSendAction,
  activePreviewSelection = null,
  onAskAiForSelection,
  onAttachFileToChat,
  detachedSendTarget,
}: RightWorkbenchSendToAiPillProps) {
  const { t } = useT();
  const menuId = useId();
  const pillRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const [sendingToAi, setSendingToAi] = useState(false);
  const [sendFeedback, setSendFeedback] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const sendFeedbackTimerRef = useRef<number | null>(null);

  useEffect(() => {
    setSendFeedback(null);
    setMenuOpen(false);
  }, [activeTabId]);

  useEffect(() => {
    if (!detachedSendTarget && !activePreviewSelection) {
      setMenuOpen(false);
    }
  }, [detachedSendTarget, activePreviewSelection]);

  useEffect(() => {
    return () => {
      if (sendFeedbackTimerRef.current) window.clearTimeout(sendFeedbackTimerRef.current);
    };
  }, []);

  const dismissMenu = useCallback((restoreFocus = false) => {
    setMenuOpen(false);
    if (restoreFocus) {
      triggerRef.current?.focus({ preventScroll: true });
    }
  }, []);

  if (!activeTab) return null;

  const changesReady =
    hasRegisteredSendAction !== undefined ? hasRegisteredSendAction : Boolean(tabSendActionRef.current);
  const registeredTabReady = hasRegisteredSendAction !== undefined ? hasRegisteredSendAction : true;

  const canSend =
    (activeTab.kind === "preview" && Boolean(onAttachFileToChat || detachedSendTarget?.onSendWithTarget)) ||
    (activeTab.kind === "changes" && Boolean(onAskAiForSelection) && changesReady) ||
    (activeTab.kind === "terminal" && Boolean(onAskAiForSelection) && registeredTabReady) ||
    (activeTab.kind === "artifact" &&
      activeTab.lang !== "veloom-ui" &&
      activeTab.lang !== "veloom-app" &&
      Boolean(onAskAiForSelection) &&
      registeredTabReady) ||
    (activeTab.kind === "browser" &&
      Boolean(activeTab.currentUrl || activeTab.initialUrl) &&
      Boolean(onAskAiForSelection) &&
      registeredTabReady);
  if (!canSend) return null;

  const activeSelection = activeTab.kind === "preview" ? activePreviewSelection : null;

  const sendLabel = activeSelection
    ? t("dr.sendAi.selectionTooltip", { scope: activeSelection.label })
    : activeTab.kind === "browser"
      ? t("dr.sendAi.browser")
      : activeTab.kind === "terminal"
        ? t("dr.sendAi.terminal")
        : activeTab.kind === "changes"
          ? t("dr.sendAi.changes")
          : t("dr.sendAi.default");

  const flashFeedback = (message: string) => {
    setSendFeedback(message);
    if (sendFeedbackTimerRef.current) window.clearTimeout(sendFeedbackTimerRef.current);
    sendFeedbackTimerRef.current = window.setTimeout(() => {
      setSendFeedback(null);
    }, 1800);
  };

  const buildWholeFileAttachment = (): PromptAttachment | null => {
    if (activeTab.kind !== "preview") return null;
    return {
      id: "file:" + activeTab.entry.path,
      kind: "file",
      name: activeTab.entry.name,
      path: activeTab.entry.path,
      relativePath: activeTab.entry.relativePath,
    };
  };

  const handleSendCurrentTab = async (
    targetOverride?: DetachedSendToAiTargetSelection,
    scopeMode: "auto" | "selection" | "file" = "auto"
  ) => {
    if (sendingToAi) return;
    setSendingToAi(true);
    try {
      let sent = false;
      const effectiveTarget: DetachedSendToAiTargetSelection | null = detachedSendTarget
        ? (targetOverride ?? {
            mode: detachedSendTarget.targetMode,
            sessionId: detachedSendTarget.targetSessionId,
            label: detachedSendTarget.targetLabel.trim() || t("dr.wb.newChatLabel"),
          })
        : null;

      const useSelection =
        activeTab.kind === "preview" &&
        Boolean(activeSelection) &&
        (scopeMode === "selection" || scopeMode === "auto");
      const previewAttachment =
        activeTab.kind === "preview"
          ? useSelection
            ? activeSelection!.buildAttachment()
            : buildWholeFileAttachment()
          : null;

      if (effectiveTarget && detachedSendTarget?.onSendWithTarget) {
        sent = Boolean(
          previewAttachment && (useSelection || scopeMode === "file")
            ? await detachedSendTarget.onSendWithTarget(effectiveTarget, previewAttachment)
            : await detachedSendTarget.onSendWithTarget(effectiveTarget)
        );
      } else if (activeTab.kind === "preview" && previewAttachment && onAttachFileToChat) {
        const res = await onAttachFileToChat(previewAttachment);
        sent = res !== false;
      } else if (tabSendActionRef.current) {
        sent = Boolean(await tabSendActionRef.current());
      }

      if (sent) {
        flashFeedback(
          effectiveTarget
            ? t("dr.wb.sentToTarget", { target: effectiveTarget.label })
            : t("dr.sendAi.sentFeedback")
        );
      }
    } catch {
      pushFloatingToast(t("dr.sendAi.failed"), {
        scope: "right",
        tone: "error",
      });
    } finally {
      setSendingToAi(false);
    }
  };

  const handleTriggerKeyDown: React.KeyboardEventHandler<HTMLButtonElement> = (ev) => {
    if (ev.key === "ArrowUp" || ev.key === "ArrowDown") {
      ev.preventDefault();
      setMenuOpen(true);
    }
  };

  if (!detachedSendTarget && !activeSelection) {
    return (
      <div className="rp-send-ai">
        <button
          type="button"
          className="rp-send-ai-btn"
          title={sendFeedback ? undefined : sendLabel}
          aria-label={sendLabel}
          disabled={sendingToAi}
          onClick={() => void handleSendCurrentTab()}
        >
          {sendingToAi ? (
            <Loader2 size={15} className="spin" />
          ) : sendFeedback ? (
            <Check size={15} />
          ) : (
            <SendHorizontal size={15} className="rp-send-ai-icon" />
          )}
        </button>
        {sendFeedback && (
          <span className="rp-send-ai-toast" role="status">
            {sendFeedback}
          </span>
        )}
      </div>
    );
  }

  if (!detachedSendTarget && activeSelection) {
    return (
      <div className="rp-send-ai">
        <div
          ref={pillRef}
          className={styles.detachedPill}
          data-testid="scoped-send-ai-pill"
          data-open={menuOpen ? "true" : undefined}
          data-sent={sendFeedback ? "true" : undefined}
        >
          <button
            type="button"
            className={styles.detachedSendBtn}
            data-testid="scoped-send-ai-btn"
            title={sendFeedback ? undefined : sendLabel}
            aria-label={sendLabel}
            disabled={sendingToAi}
            onClick={() => {
              setMenuOpen(false);
              void handleSendCurrentTab(undefined, "selection");
            }}
          >
            {sendingToAi ? (
              <Loader2 size={14} className="spin" aria-hidden="true" />
            ) : sendFeedback ? (
              <Check size={14} aria-hidden="true" />
            ) : (
              <SendHorizontal size={14} className="rp-send-ai-icon" aria-hidden="true" />
            )}
          </button>
          <span className={styles.detachedDivider} aria-hidden="true" />
          <button
            ref={triggerRef}
            type="button"
            className={styles.detachedTriggerBtn}
            data-testid="scoped-send-ai-trigger"
            aria-label={t("dr.sendAi.scopeMenuAria")}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            aria-controls={menuOpen ? menuId : undefined}
            title={menuOpen ? undefined : t("dr.sendAi.scopeMenuAria")}
            disabled={sendingToAi}
            onClick={() => setMenuOpen((prev) => !prev)}
            onKeyDown={handleTriggerKeyDown}
          >
            <ChevronUp
              size={12}
              strokeWidth={1.75}
              className={menuOpen ? styles.chevronOpen : styles.chevron}
              aria-hidden="true"
            />
          </button>
        </div>
        {sendFeedback && (
          <span className="rp-send-ai-toast" role="status">
            {sendFeedback}
          </span>
        )}
        {menuOpen && (
          <SendToAiTargetMenu
            menuId={menuId}
            anchorRef={pillRef}
            triggerRef={triggerRef}
            selectionScopeLabel={activeSelection.label}
            wholeFileLabel={activeTab.kind === "preview" ? activeTab.entry.name : null}
            onSendScope={(scopeMode) => void handleSendCurrentTab(undefined, scopeMode)}
            onDismiss={dismissMenu}
          />
        )}
      </div>
    );
  }

  const detachedTarget = detachedSendTarget!;
  const resolvedTargetLabel = detachedTarget.targetLabel.trim() || t("dr.wb.newChatLabel");
  const sendToTargetLabel = activeSelection
    ? t("dr.wb.sendSelectionToTarget", { target: resolvedTargetLabel, scope: activeSelection.label })
    : t("dr.wb.sendToTarget", { target: resolvedTargetLabel });

  const handleChooseTarget = (nextTarget: DetachedSendToAiTargetSelection) => {
    detachedTarget.onSelectTarget(nextTarget);
    void handleSendCurrentTab(nextTarget, "auto");
  };

  return (
    <div className="rp-send-ai">
      <div
        ref={pillRef}
        className={styles.detachedPill}
        data-testid="detached-send-ai-pill"
        data-open={menuOpen ? "true" : undefined}
        data-sent={sendFeedback ? "true" : undefined}
      >
        <button
          type="button"
          className={styles.detachedSendBtn}
          data-testid="detached-send-ai-btn"
          title={sendFeedback ? undefined : sendToTargetLabel}
          data-tooltip={sendFeedback || menuOpen ? undefined : sendToTargetLabel}
          data-tooltip-pos="top"
          data-tooltip-align="start"
          aria-label={sendToTargetLabel}
          disabled={sendingToAi}
          onClick={() => {
            setMenuOpen(false);
            void handleSendCurrentTab(
              {
                mode: detachedTarget.targetMode,
                sessionId: detachedTarget.targetSessionId,
                label: resolvedTargetLabel,
              },
              "auto"
            );
          }}
        >
          {sendingToAi ? (
            <Loader2 size={14} className="spin" aria-hidden="true" />
          ) : sendFeedback ? (
            <Check size={14} aria-hidden="true" />
          ) : (
            <SendHorizontal size={14} className="rp-send-ai-icon" aria-hidden="true" />
          )}
        </button>
        <span className={styles.detachedDivider} aria-hidden="true" />
        <button
          ref={triggerRef}
          type="button"
          className={styles.detachedTriggerBtn}
          data-testid="detached-send-ai-target-trigger"
          aria-label={t("dr.wb.chooseTargetChatAria")}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          aria-controls={menuOpen ? menuId : undefined}
          title={menuOpen ? undefined : t("dr.wb.chooseTargetChat")}
          data-tooltip={menuOpen ? undefined : t("dr.wb.chooseTargetChat")}
          data-tooltip-pos="top"
          data-tooltip-align="start"
          disabled={sendingToAi}
          onClick={() => setMenuOpen((prev) => !prev)}
          onKeyDown={handleTriggerKeyDown}
        >
          <ChevronUp
            size={12}
            strokeWidth={1.75}
            className={menuOpen ? styles.chevronOpen : styles.chevron}
            aria-hidden="true"
          />
        </button>
      </div>
      {sendFeedback && (
        <span className="rp-send-ai-toast" role="status" data-testid="detached-send-ai-feedback">
          {sendFeedback}
        </span>
      )}
      {menuOpen && (
        <SendToAiTargetMenu
          menuId={menuId}
          anchorRef={pillRef}
          triggerRef={triggerRef}
          target={detachedTarget}
          selectionScopeLabel={activeSelection?.label ?? null}
          wholeFileLabel={activeTab.kind === "preview" ? activeTab.entry.name : null}
          onSendScope={(scopeMode) =>
            void handleSendCurrentTab(
              {
                mode: detachedTarget.targetMode,
                sessionId: detachedTarget.targetSessionId,
                label: resolvedTargetLabel,
              },
              scopeMode
            )
          }
          onChoose={handleChooseTarget}
          onDismiss={dismissMenu}
        />
      )}
    </div>
  );
}
