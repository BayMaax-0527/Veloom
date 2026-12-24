import type { SidechatThread } from "@veloom/shared";
import { ArrowUp, Check, Copy, CornerDownLeft, MessagesSquare, Quote, Square, X } from "lucide-react";
import type React from "react";
import { useEffect, useRef, useState } from "react";
import { useT } from "../app/UseLocale.js";
import { Badge, Button } from "../primitives/Index.js";
import { MarkdownView } from "./MarkdownView.js";
import styles from "./SidechatTab.module.css";

export interface SidechatTabProps {
  thread: SidechatThread | null;
  active: boolean;
  projectRoot?: string | null;
  onSendMessage: (sidechatId: string, text: string) => Promise<{ ok: boolean; error?: string } | void>;
  onStop: (sidechatId: string) => Promise<{ ok: boolean; stopped: boolean } | void>;
  onCloseThread?: (sidechatId: string) => Promise<{ ok: boolean; closed: boolean } | void>;
  onInsertToComposer: (text: string) => void;
  onCloseTab: () => void;
  onOpenLocalFile?: (filePath: string, line?: number) => void;
  onOpenWebUrl?: (url: string) => void;
}

export function SidechatTab({
  thread,
  active,
  projectRoot,
  onSendMessage,
  onStop,
  onInsertToComposer,
  onCloseTab,
  onOpenLocalFile,
  onOpenWebUrl,
}: SidechatTabProps) {
  const { t } = useT();
  const [draft, setDraft] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [sendErrorState, setSendErrorState] = useState<{ threadId: string; message: string } | null>(null);
  const [insertedMsgId, setInsertedMsgId] = useState<string | null>(null);
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);

  const endRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const sendError = sendErrorState && sendErrorState.threadId === thread?.id ? sendErrorState.message : null;
  const isRunning = Boolean(thread?.running || submitting);
  const lastMsg = thread?.messages.at(-1);
  const streamSignature = `${thread?.messages.length ?? 0}:${lastMsg?.content.length ?? 0}:${lastMsg?.status ?? ""}`;

  useEffect(() => {
    if (!active || !streamSignature) return;
    endRef.current?.scrollIntoView({ block: "end" });
  }, [active, streamSignature]);

  const handleSubmit = async () => {
    if (!thread || isRunning) return;
    const text = draft.trim();
    if (!text) return;
    setDraft("");
    setSendErrorState(null);
    setSubmitting(true);
    try {
      const res = await onSendMessage(thread.id, text);
      if (res && !res.ok && res.error) {
        setSendErrorState({ threadId: thread.id, message: res.error });
      }
    } catch (err) {
      setSendErrorState({
        threadId: thread.id,
        message: err instanceof Error ? err.message : t("apt.sidechat.sendFailedToast"),
      });
    } finally {
      setSubmitting(false);
    }
  };

  const handleStop = async () => {
    if (!thread || stopping) return;
    setStopping(true);
    try {
      await onStop(thread.id);
    } finally {
      setStopping(false);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void handleSubmit();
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
    void navigator.clipboard?.writeText(clean).then(() => {
      setCopiedMsgId(msgId);
      window.setTimeout(() => {
        setCopiedMsgId((cur) => (cur === msgId ? null : cur));
      }, 1500);
    });
  };

  return (
    <section
      className={[styles.tabRoot, !active ? styles.tabRootHidden : ""].filter(Boolean).join(" ")}
      aria-label={t("apt.sidechat.tabAria")}
    >
      <header className={styles.header}>
        <div className={styles.headerCopy}>
          <span className={styles.headerIcon} aria-hidden="true">
            <MessagesSquare size={15} />
          </span>
          <span className={styles.headerTitle}>{thread?.title || t("apt.sidechat.tabTitle")}</span>
          {thread?.running ? (
            <Badge tone="accent" size="sm" dot>
              {t("apt.sidechat.streamingBadge")}
            </Badge>
          ) : null}
        </div>
        <div className={styles.headerActions}>
          <Button
            variant="ghost"
            size="sm"
            iconOnly
            title={t("apt.sidechat.closeTabAria")}
            aria-label={t("apt.sidechat.closeTabAria")}
            onClick={onCloseTab}
          >
            <X size={14} />
          </Button>
        </div>
      </header>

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
                <div key={msg.id} className={styles.msgUserRow}>
                  <div className={styles.msgUserBubble}>{msg.content}</div>
                </div>
              );
            }

            const msgStreaming = msg.status === "streaming";
            const canInsert = Boolean(msg.content.trim()) && !msgStreaming;
            const isInserted = insertedMsgId === msg.id;
            const isCopied = copiedMsgId === msg.id;

            return (
              <article
                key={msg.id}
                className={[styles.msgAssistantCard, msgStreaming ? styles.msgAssistantStreaming : ""]
                  .filter(Boolean)
                  .join(" ")}
              >
                {msg.thought?.trim() ? (
                  <details className={styles.thoughtDetails}>
                    <summary className={styles.thoughtSummary}>{t("apt.sidechat.thoughtLabel")}</summary>
                    <pre className={styles.thoughtBody}>{msg.thought}</pre>
                  </details>
                ) : null}

                {msg.content ? (
                  <MarkdownView
                    content={msg.content}
                    isStreaming={msgStreaming}
                    projectRoot={projectRoot ?? undefined}
                    onOpenLocalFile={onOpenLocalFile}
                    onOpenWebUrl={onOpenWebUrl}
                  />
                ) : null}

                {msgStreaming ? (
                  <div className={styles.streamingRow} role="status">
                    <span className={styles.streamingDot} aria-hidden="true" />
                    <span>{t("apt.sidechat.streamingBadge")}</span>
                  </div>
                ) : null}

                {msg.status === "error" && msg.error ? (
                  <div className={styles.msgError} role="alert">
                    {msg.error}
                  </div>
                ) : null}

                {!msgStreaming && (canInsert || msg.status === "cancelled") ? (
                  <div className={styles.msgFooter}>
                    <div>
                      {msg.status === "cancelled" ? (
                        <Badge tone="neutral" size="sm">
                          {t("apt.sidechat.cancelledBadge")}
                        </Badge>
                      ) : null}
                    </div>
                    {canInsert ? (
                      <div className={styles.msgFooterActions}>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => handleCopyReply(msg.id, msg.content)}
                        >
                          {isCopied ? (
                            <Check size={12} aria-hidden="true" />
                          ) : (
                            <Copy size={12} aria-hidden="true" />
                          )}
                          <span>{isCopied ? t("apt.sidechat.copiedBtn") : t("apt.sidechat.copyBtn")}</span>
                        </Button>
                        <button
                          type="button"
                          className={styles.insertBtn}
                          onClick={() => handleInsertReply(msg.id, msg.content)}
                        >
                          {isInserted ? (
                            <Check size={12} aria-hidden="true" />
                          ) : (
                            <CornerDownLeft size={12} aria-hidden="true" />
                          )}
                          <span>
                            {isInserted ? t("apt.sidechat.insertedBtn") : t("apt.sidechat.insertBtn")}
                          </span>
                        </button>
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </article>
            );
          })
        )}
        <div ref={endRef} />
      </div>

      {thread ? (
        <div className={styles.composerWrap}>
          {sendError ? (
            <div className={styles.sendError} role="alert">
              {sendError}
            </div>
          ) : null}
          <div className={styles.composerBox}>
            <textarea
              ref={textareaRef}
              className={styles.textarea}
              aria-label={t("apt.sidechat.inputAria")}
              placeholder={t("apt.sidechat.inputPlaceholder")}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={handleKeyDown}
              rows={2}
            />
            <div className={styles.composerActions}>
              {isRunning ? (
                <Button variant="danger" size="sm" loading={stopping} onClick={() => void handleStop()}>
                  <Square size={11} aria-hidden="true" />
                  <span>{t("apt.sidechat.stopBtn")}</span>
                </Button>
              ) : (
                <Button
                  variant="primary"
                  size="sm"
                  disabled={!draft.trim()}
                  onClick={() => void handleSubmit()}
                >
                  <ArrowUp size={13} aria-hidden="true" />
                  <span>{t("apt.sidechat.sendBtn")}</span>
                </Button>
              )}
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}
