import type { EnterKeyMode, ProviderId, SearchLocation, SidechatThread } from "@veloom/shared";
import { ArrowUp, Check, Copy, CornerDownLeft, MessagesSquare, Quote, Square } from "lucide-react";
import type React from "react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { resolveProviderDisplayLabel, useWorkbenchComposerContext } from "../app/AppTypes.js";
import { isImeComposing } from "../app/ImeGuard.js";
import { useT } from "../app/UseLocale.js";
import { pushFloatingToast } from "./FloatingToast.js";
import { MarkdownView } from "./MarkdownView.js";
import { formatMessageCompactTimestamp, ThoughtBlockView } from "./MessageTimelineItems.js";
import { copyRichMarkdownToClipboard } from "./markdown/RichClipboardCopy.js";
import styles from "./SidechatTab.module.css";
import { SpeechInlineOverlays, SpeechMicButton, SpeechVoiceCapsule } from "./SpeechVoiceBar.js";
import { useSpeechRecorder } from "./UseSpeechRecorder.js";

export interface SidechatTabProps {
  thread: SidechatThread | null;
  active: boolean;
  projectRoot?: string | null;
  enterKeyMode?: EnterKeyMode;
  getProviderLabel?: (providerId: ProviderId | null | undefined) => string;
  onSendMessage: (sidechatId: string, text: string) => Promise<{ ok: boolean; error?: string } | void>;
  onStop: (sidechatId: string) => Promise<{ ok: boolean; stopped: boolean } | void>;
  onInsertToComposer: (text: string) => void;
  /** @deprecated No-op retained for existing test callers. */
  onCloseTab?: () => void;
  onOpenLocalFile?: (filePath: string, line?: number, location?: SearchLocation) => void;
  onOpenWebUrl?: (url: string) => void;
}

export function SidechatTab({
  thread,
  active,
  projectRoot,
  enterKeyMode,
  getProviderLabel,
  onSendMessage,
  onStop,
  onInsertToComposer,
  onOpenLocalFile,
  onOpenWebUrl,
}: SidechatTabProps) {
  const { locale, t } = useT();
  const workbenchCtx = useWorkbenchComposerContext();
  const effectiveEnterKeyMode: EnterKeyMode = enterKeyMode ?? workbenchCtx.enterKeyMode ?? "enter";
  const formatProviderLabel =
    getProviderLabel ?? workbenchCtx.getProviderLabel ?? ((id) => resolveProviderDisplayLabel([], id));
  const [draft, setDraft] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [sendErrorState, setSendErrorState] = useState<{ threadId: string; message: string } | null>(null);
  const [insertedMsgId, setInsertedMsgId] = useState<string | null>(null);
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);

  const endRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const mountedRef = useRef(true);
  const threadIdRef = useRef<string | null>(thread?.id ?? null);
  threadIdRef.current = thread?.id ?? null;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const sendError = sendErrorState && sendErrorState.threadId === thread?.id ? sendErrorState.message : null;
  const isRunning = Boolean(thread?.running || submitting);
  const speech = useSpeechRecorder({
    value: draft,
    onChange: setDraft,
    scopeKey: thread?.id,
    projectRoot,
    textareaRef,
    disabled: isRunning || !thread || !active,
    active,
    onNotice: (message) => pushFloatingToast(message),
  });
  const isSpeechCapsuleActive = speech.phase === "recording" || speech.phase === "finalizing";

  const lastMsg = thread?.messages.at(-1);
  const streamSignature = `${thread?.messages.length ?? 0}:${lastMsg?.content.length ?? 0}:${lastMsg?.thought?.length ?? 0}:${lastMsg?.status ?? ""}`;

  useEffect(() => {
    if (!active || !streamSignature) return;
    endRef.current?.scrollIntoView({ block: "end" });
  }, [active, streamSignature]);

  const speechActive = speech.active;
  const speechPhase = speech.phase;
  const cancelSpeech = speech.cancel;
  const stopSpeech = speech.stop;

  useEffect(() => {
    if (!thread && speechActive) {
      void cancelSpeech();
    } else if (!active && speechPhase === "starting") {
      void cancelSpeech();
    } else if (!active && speechPhase === "recording") {
      void stopSpeech();
    }
  }, [thread, active, speechActive, speechPhase, cancelSpeech, stopSpeech]);

  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    if (!draft) {
      el.style.height = "";
      return;
    }
    el.style.height = "auto";
    el.style.height = `${Math.min(Math.max(el.scrollHeight, 36), 160)}px`;
  }, [draft, active, thread?.id]);

  const handleSubmit = async () => {
    if (!thread || isRunning || speech.active) return;
    const rawDraft = draft;
    const text = rawDraft.trim();
    if (!text) return;
    const targetThreadId = thread.id;
    setSendErrorState(null);
    setSubmitting(true);
    try {
      const res = await onSendMessage(targetThreadId, text);
      if (!mountedRef.current) return;
      if (res && !res.ok) {
        setSendErrorState({
          threadId: targetThreadId,
          message: res.error || t("apt.sidechat.sendFailedToast"),
        });
        if (threadIdRef.current === targetThreadId) {
          setDraft((cur) => (cur.trim() ? cur : rawDraft));
        }
        return;
      }
      if (threadIdRef.current === targetThreadId) {
        setDraft((cur) => (cur === rawDraft || cur.trim() === text ? "" : cur));
      }
    } catch (err) {
      if (!mountedRef.current) return;
      setSendErrorState({
        threadId: targetThreadId,
        message: err instanceof Error ? err.message : t("apt.sidechat.sendFailedToast"),
      });
      if (threadIdRef.current === targetThreadId) {
        setDraft((cur) => (cur.trim() ? cur : rawDraft));
      }
    } finally {
      if (mountedRef.current) setSubmitting(false);
    }
  };

  const handleStop = async () => {
    if (!thread || stopping) return;
    const targetThreadId = thread.id;
    setStopping(true);
    try {
      const res = await onStop(targetThreadId);
      if (mountedRef.current && res && !res.ok) {
        setSendErrorState({
          threadId: targetThreadId,
          message: t("error.actionFailed"),
        });
      }
    } catch (err) {
      if (mountedRef.current) {
        setSendErrorState({
          threadId: targetThreadId,
          message: err instanceof Error ? err.message : t("error.actionFailed"),
        });
      }
    } finally {
      if (mountedRef.current) setStopping(false);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (isImeComposing(e)) return;
    if (e.key === "Enter") {
      const shouldSend =
        effectiveEnterKeyMode === "cmd_enter" ? e.metaKey || e.ctrlKey : !e.shiftKey && !e.altKey;
      if (shouldSend) {
        e.preventDefault();
        void handleSubmit();
      }
    }
  };

  const handleInsertReply = (msgId: string, content: string) => {
    const clean = content.trim();
    if (!clean) return;
    onInsertToComposer(clean);
    setInsertedMsgId(msgId);
    window.setTimeout(() => {
      setInsertedMsgId((cur) => (cur === msgId ? null : cur));
    }, 1600);
  };

  const handleCopyReply = (msgId: string, content: string) => {
    const clean = content.trim();
    if (!clean) return;
    void copyRichMarkdownToClipboard(clean, "rich").then((ok) => {
      if (!ok) return;
      setCopiedMsgId(msgId);
      window.setTimeout(() => {
        setCopiedMsgId((cur) => (cur === msgId ? null : cur));
      }, 1500);
    });
  };

  let lastAssistantId: string | null = null;
  if (thread) {
    for (let i = thread.messages.length - 1; i >= 0; i -= 1) {
      if (thread.messages[i]?.role === "assistant") {
        lastAssistantId = thread.messages[i]!.id;
        break;
      }
    }
  }

  return (
    <section
      className={[styles.tabRoot, !active ? styles.tabRootHidden : ""].filter(Boolean).join(" ")}
      aria-label={t("apt.sidechat.tabAria")}
    >
      {thread?.quoteText?.trim() ? (
        <div className={styles.quoteBar}>
          <div className={styles.quotePill} title={thread.quoteText}>
            <Quote size={13} className={styles.quoteIcon} aria-hidden="true" />
            <span className={styles.quoteText}>{thread.quoteText}</span>
          </div>
        </div>
      ) : null}

      <div className={styles.messagesScroll}>
        {!thread ? (
          <div className={styles.emptyState}>
            <span className={styles.emptyIcon} aria-hidden="true">
              <MessagesSquare size={18} />
            </span>
            <h4 className={styles.emptyTitle}>{t("apt.sidechat.closedTitle")}</h4>
          </div>
        ) : thread.messages.length === 0 ? (
          <div className={styles.emptyState}>
            <span className={styles.emptyIcon} aria-hidden="true">
              <MessagesSquare size={18} />
            </span>
            <h4 className={styles.emptyTitle}>{t("apt.sidechat.emptyTitle")}</h4>
            <p className={styles.emptyHint}>{t("apt.sidechat.emptyHint")}</p>
          </div>
        ) : (
          thread.messages.map((msg) => {
            if (msg.role === "user") {
              return (
                <div key={msg.id} className="msg-row user">
                  <div className={`msg-bubble-user ${styles.userBubble}`}>{msg.content}</div>
                </div>
              );
            }

            const msgStreaming = msg.status === "streaming";
            const hasThought = Boolean(msg.thought?.trim());
            const hasContent = Boolean(msg.content);
            const isThinkingOnly = msgStreaming && hasThought && !hasContent;
            const canAct = Boolean(msg.content.trim()) && !msgStreaming;
            const isLatestAssistant = msg.id === lastAssistantId;
            const isInserted = insertedMsgId === msg.id;
            const isCopied = copiedMsgId === msg.id;
            const compactTime = msg.createdAt ? formatMessageCompactTimestamp(msg.createdAt) : "";
            const fullTimeTitle = msg.createdAt
              ? (() => {
                  const d = new Date(msg.createdAt);
                  return Number.isFinite(d.getTime()) ? d.toLocaleString(locale) : undefined;
                })()
              : undefined;
            const metaParts: string[] = [];
            if (thread.providerId) metaParts.push(formatProviderLabel(thread.providerId));
            const showCancelled = msg.status === "cancelled";

            return (
              <div
                key={msg.id}
                className="msg-row"
                data-actions-reveal={isLatestAssistant ? "always" : "hover"}
              >
                <article className={`msg-assistant frameless${msgStreaming ? " streaming" : ""}`}>
                  {msgStreaming && !hasThought && !hasContent ? (
                    <div className="tl-running-row" role="status">
                      <span className="stream-pulse-dot" aria-hidden="true" />
                      <span className="tl-running-text">{t("apt.sidechat.streamingBadge")}</span>
                    </div>
                  ) : (
                    <div className="tl-blocks">
                      <div>
                        {hasThought ? (
                          <div className="tl-flow-item" data-block-type="thought">
                            <ThoughtBlockView text={msg.thought!} isActiveTrailing={isThinkingOnly} />
                          </div>
                        ) : null}

                        {hasContent ? (
                          <div
                            className={`tl-flow-item${hasThought ? " has-response-gap" : ""}`}
                            data-block-type="text"
                          >
                            <div className="msg-body">
                              <MarkdownView
                                content={msg.content}
                                isStreaming={msgStreaming}
                                trailingCursor={msgStreaming}
                                projectRoot={projectRoot ?? undefined}
                                onOpenLocalFile={onOpenLocalFile}
                                onOpenWebUrl={onOpenWebUrl}
                              />
                            </div>
                          </div>
                        ) : null}
                      </div>
                    </div>
                  )}

                  {msgStreaming && hasContent ? (
                    <div className="tl-running-row is-tail" role="status">
                      <span className="stream-pulse-dot" aria-hidden="true" />
                      <span className="tl-running-text">{t("apt.sidechat.streamingBadge")}</span>
                    </div>
                  ) : null}

                  {msg.status === "error" && msg.error ? (
                    <div className={styles.msgError} role="alert">
                      {msg.error}
                    </div>
                  ) : null}

                  {!msgStreaming && (canAct || showCancelled) ? (
                    <div className="msg-actions-bar">
                      {canAct ? (
                        <>
                          <button
                            type="button"
                            className={`msg-icon-action${isCopied ? ` ${styles.iconActionConfirmed}` : ""}`}
                            title={isCopied ? t("apt.sidechat.copiedBtn") : t("apt.sidechat.copyBtn")}
                            aria-label={isCopied ? t("apt.sidechat.copiedBtn") : t("apt.sidechat.copyBtn")}
                            onClick={() => handleCopyReply(msg.id, msg.content)}
                          >
                            {isCopied ? (
                              <Check size={15} aria-hidden="true" />
                            ) : (
                              <Copy size={15} aria-hidden="true" />
                            )}
                          </button>
                          <button
                            type="button"
                            className={`msg-icon-action${isInserted ? ` ${styles.iconActionConfirmed}` : ""}`}
                            title={isInserted ? t("apt.sidechat.insertedBtn") : t("apt.sidechat.insertBtn")}
                            aria-label={
                              isInserted ? t("apt.sidechat.insertedBtn") : t("apt.sidechat.insertBtn")
                            }
                            onClick={() => handleInsertReply(msg.id, msg.content)}
                          >
                            {isInserted ? (
                              <Check size={15} aria-hidden="true" />
                            ) : (
                              <CornerDownLeft size={15} aria-hidden="true" />
                            )}
                          </button>
                        </>
                      ) : null}

                      {canAct && (metaParts.length > 0 || compactTime || showCancelled) ? (
                        <span className="msg-actions-sep" aria-hidden="true" />
                      ) : null}

                      {metaParts.length > 0 || compactTime || showCancelled ? (
                        <span className="msg-end-info">
                          {metaParts.length > 0 ? <span>{metaParts.join(" · ")}</span> : null}
                          {metaParts.length > 0 && compactTime ? (
                            <span className="msg-meta-dot" aria-hidden="true">
                              ·
                            </span>
                          ) : null}
                          {compactTime ? (
                            <time
                              className="msg-timestamp"
                              dateTime={new Date(msg.createdAt).toISOString()}
                              title={fullTimeTitle}
                            >
                              {compactTime}
                            </time>
                          ) : null}
                          {showCancelled ? (
                            <>
                              {metaParts.length > 0 || compactTime ? (
                                <span className="msg-meta-dot" aria-hidden="true">
                                  ·
                                </span>
                              ) : null}
                              <span>{t("apt.sidechat.cancelledBadge")}</span>
                            </>
                          ) : null}
                        </span>
                      ) : null}
                    </div>
                  ) : null}
                </article>
              </div>
            );
          })
        )}
        <div ref={endRef} />
      </div>

      {thread ? (
        <div className={`composer-wrap ${styles.composerWrap}`}>
          {sendError ? (
            <div className={styles.sendError} role="alert">
              {sendError}
            </div>
          ) : null}
          <div className={`composer-box ${styles.sideComposerBox}`}>
            <SpeechInlineOverlays speech={speech} compact />
            <textarea
              ref={textareaRef}
              className={`composer-textarea ${styles.sideTextarea}`}
              aria-label={t("apt.sidechat.inputAria")}
              placeholder={t("apt.sidechat.inputPlaceholder")}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={handleKeyDown}
              rows={1}
            />
            <div className="composer-footer">
              <div className="composer-tools-left" />
              <div className={`composer-controls-right${isSpeechCapsuleActive ? " is-speech-active" : ""}`}>
                {isSpeechCapsuleActive ? (
                  <SpeechVoiceCapsule speech={speech} size="panel" />
                ) : (
                  <SpeechMicButton speech={speech} disabled={isRunning} />
                )}

                {isRunning ? (
                  <button
                    type="button"
                    className="composer-send-circle is-stop"
                    title={t("apt.sidechat.stopBtn")}
                    aria-label={t("apt.sidechat.stopBtn")}
                    disabled={stopping}
                    onClick={() => void handleStop()}
                  >
                    <Square size={12} fill="currentColor" aria-hidden="true" />
                  </button>
                ) : (
                  <button
                    type="button"
                    className="composer-send-circle"
                    title={t("apt.sidechat.sendBtn")}
                    aria-label={t("apt.sidechat.sendBtn")}
                    disabled={!draft.trim() || speech.active}
                    onClick={() => void handleSubmit()}
                  >
                    <ArrowUp size={16} strokeWidth={2.2} aria-hidden="true" />
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}
