import { formatSessionTitle } from "@veloom/shared/I18n.js";
import type { PreviewArtifact } from "../components/RightWorkbenchTypes.js";
import {
  AlertTriangle,
  ArrowDown,
  Check,
  Copy,
  GitFork,
  MessageSquare,
  Pencil,
  RotateCcw,
  ShieldAlert,
} from "lucide-react";
import type React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ComputerUseMonitorSnapshot } from "../../../shared/src/ComputerUseTypes.js";
import { getRenderableBlocks } from "../../../shared/src/Timeline.js";
import type {
  ElicitationDecisionPayload,
  ElicitationRequestPayload,
  MessageRecord,
  ModelRetryExecuteRequest,
  PermissionRequestPayload,
  ProjectRecord,
  ProviderId,
  SessionBranchLink,
  SessionRecord,
  TimelineBlock,
  UsageInfo,
} from "@veloom/shared/Types.js";
import {
  AttachmentTypeGlyph,
  attachmentCategory,
  attachmentMetaText,
  historyLabels,
} from "../components/ChatAttachments.js";
import { ChatInPageSearchBar } from "../components/ChatInPageSearchBar.js";
import { parseSessionReferenceSegments } from "../components/ComposerHelpers.js";
import { ChatTurnNavigator, type ChatTurnRailItem } from "../components/ChatTurnNavigator.js";
import { ComputerUseAuthCard, isComputerUsePermissionRequest } from "../components/ComputerUseAuthCard.js";
import { ElicitationCard } from "../components/ElicitationCard.js";
import { MessageTimeline } from "../components/MessageTimeline.js";
import { BranchOriginBanner, ChildBranchesStrip, ModelRetryMenu } from "../components/ModelRetryMenu.js";
import type { SelectionQuotePayload, SelectionQuoteSaveTarget } from "@veloom/shared/SelectionQuote.js";
import { SelectionActionPopover } from "../components/SelectionActionPopover.js";
import { getVeloomClient, tryGetVeloomClient } from "../services/VeloomClient.js";
import { buildChatTurnRailItems, type LiveTurnState } from "./AppTypes.js";
import { useT } from "./UseLocale.js";

export interface AppChatTimelineProps {
  inline?: boolean;
  messages: MessageRecord[];
  activeLiveTurn: LiveTurnState | null;
  activeUsage: UsageInfo | null;
  activeProject: ProjectRecord | null;
  activeSession: SessionRecord | null;
  pendingPermission: PermissionRequestPayload | null;
  pendingElicitation: ElicitationRequestPayload | null;
  pendingElicitationCount?: number;
  cuaMonitor?: ComputerUseMonitorSnapshot;
  isStreaming: boolean;
  loomEnabled: boolean;
  errorText: string | null;
  showJumpBottom: boolean;
  messageTargetId: string | null;
  chatScrollRef: React.RefObject<HTMLDivElement | null>;
  chatEndRef: React.RefObject<HTMLDivElement | null>;
  stickToBottomRef: React.MutableRefObject<boolean>;
  getProviderLabel: (providerId: ProviderId | null | undefined) => string;
  onScroll: () => void;
  onScrollToBottom: () => void;
  onPreviewMessageImage: (img: { src: string; alt: string }) => void;
  onOpenLocalFile: (filePath: string, line?: number) => void;
  onOpenWebUrl: (url: string) => void;
  onOpenInSpace: (filePath: string) => void;
  onPreviewArtifact: PreviewArtifact;
  surface?: import("../components/surface/SurfaceSession.js").SurfaceBridge;
  onRegenerate: (messageId: string) => void;
  onRetryWithModel?: (req: ModelRetryExecuteRequest) => Promise<boolean>;
  onJumpToSessionMessage?: (sessionId: string, messageId: string | null) => void | Promise<void>;
  sessionsCount?: number;
  onEditResend: (messageId: string, nextText: string) => Promise<boolean>;
  onForkFromMessage?: (messageId: string) => void;
  onExportMessageToSpace: (messageId: string) => void;
  onDistillToLoom: (content: string, title: string) => void;
  onOpenLoomDoc?: (docId: string) => void;
  onCreateTodoFromMessage?: (content: string, title: string, domainScope: "work" | "personal") => void;
  defaultQuoteDomain?: "work" | "personal";
  onQuoteFollowUp?: (quotes: SelectionQuotePayload[]) => void;
  onSidechatQuote?: (payload: { quoteText: string; sourceMessageId?: string }) => void;
  onSaveQuote?: (
    quote: SelectionQuotePayload,
    target: SelectionQuoteSaveTarget,
    domain: "work" | "personal"
  ) => Promise<void> | void;
  onPermissionDecision: (optionId: string | null) => void;
  onElicitationDecision: (requestId: string, decision: ElicitationDecisionPayload) => Promise<void> | void;
  onOpenExternalUrl: (url: string) => Promise<boolean> | void;
  actionCardsSlot?: React.ReactNode;
}

export function AppChatTimeline(props: AppChatTimelineProps) {
  const { locale, t } = useT();
  const {
    inline = false,
    messages: originalMessages,
    activeLiveTurn,
    activeUsage,
    activeProject,
    activeSession,
    pendingPermission,
    pendingElicitation,
    pendingElicitationCount = 1,
    cuaMonitor,
    isStreaming,
    loomEnabled,
    errorText,
    showJumpBottom,
    messageTargetId,
    chatScrollRef,
    chatEndRef,
    stickToBottomRef,
    getProviderLabel,
    onScroll,
    onScrollToBottom,
    onPreviewMessageImage,
    onOpenLocalFile,
    onOpenWebUrl,
    onOpenInSpace,
    onPreviewArtifact,
    onRegenerate,
    onRetryWithModel,
    onJumpToSessionMessage,
    sessionsCount = 0,
    onEditResend,
    onForkFromMessage,
    onExportMessageToSpace,
    onDistillToLoom,
    onOpenLoomDoc,
    onCreateTodoFromMessage,
    defaultQuoteDomain,
    onQuoteFollowUp,
    onSidechatQuote,
    onSaveQuote,
    onPermissionDecision,
    onElicitationDecision,
    onOpenExternalUrl,
    actionCardsSlot,
  } = props;
  const permissionLines = useMemo(() => {
    const raw = pendingPermission?.summary;
    if (!raw || !raw.trim()) return [];
    const lines = raw.split(/\r?\n/);
    while (lines.length > 0 && !lines[lines.length - 1]?.trim()) lines.pop();
    return lines;
  }, [pendingPermission?.summary]);

  const messages = useMemo(() => originalMessages.map(historyLabels), [originalMessages]);
  const [editingUserMsgId, setEditingUserMsgId] = useState<string | null>(null);
  const [editingUserMsgText, setEditingUserMsgText] = useState("");
  const [copiedUserMsgId, setCopiedUserMsgId] = useState<string | null>(null);
  const [flashedTurnMsgId, setFlashedTurnMsgId] = useState<string | null>(null);
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findIndex, setFindIndex] = useState(0);
  const [findMatchedMsgId, setFindMatchedMsgId] = useState<string | null>(null);
  const [childBranches, setChildBranches] = useState<SessionBranchLink[]>([]);
  const flashTimerRef = useRef<number | null>(null);

  useEffect(() => {
    const sid = activeSession?.id;
    const client = tryGetVeloomClient();
    if (!sid || !client?.sessions?.listBranches) {
      setChildBranches([]);
      return;
    }
    let cancelled = false;
    const refreshCount = sessionsCount;
    void client.sessions
      .listBranches(sid)
      .then((list) => {
        if (!cancelled && refreshCount >= 0) setChildBranches(list);
      })
      .catch(() => {
        if (!cancelled) setChildBranches([]);
      });
    return () => {
      cancelled = true;
    };
  }, [activeSession?.id, sessionsCount]);

  const branchesByMessageId = useMemo(() => {
    const map = new Map<string, SessionBranchLink[]>();
    for (const branch of childBranches) {
      const list = map.get(branch.parentMessageId) ?? [];
      list.push(branch);
      map.set(branch.parentMessageId, list);
    }
    return map;
  }, [childBranches]);

  // Cmd/Ctrl+F opens in-conversation search when viewing main chat timeline
  useEffect(() => {
    if (inline) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== "f") return;
      const target = e.target;
      if (
        target instanceof Element &&
        target.closest(
          ".right-pane, .vl-modal-backdrop, .vl-pasted-preview-backdrop, .cmdk-backdrop, .mde-root, .cm-editor"
        )
      ) {
        return;
      }
      e.preventDefault();
      setFindOpen(true);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [inline]);

  useEffect(() => {
    setFindMatchedMsgId(null);
    setFindIndex(0);
  }, [activeSession?.id]);

  const handleJumpToSearchMatch = useCallback(
    (msgId: string) => {
      stickToBottomRef.current = false;
      setFindMatchedMsgId(msgId);
      const container = chatScrollRef.current;
      const el = container?.querySelector(`[data-message-id="${CSS.escape(msgId)}"]`) as HTMLElement | null;
      el?.scrollIntoView({ behavior: "smooth", block: "center" });
    },
    [chatScrollRef, stickToBottomRef]
  );

  const turnRailItems = useMemo<ChatTurnRailItem[]>(
    () => buildChatTurnRailItems(messages, activeLiveTurn, locale),
    [messages, activeLiveTurn, locale]
  );

  const handleJumpToTurn = useCallback(
    (item: ChatTurnRailItem) => {
      stickToBottomRef.current = false;
      setFlashedTurnMsgId(item.messageId);
      if (flashTimerRef.current) window.clearTimeout(flashTimerRef.current);
      flashTimerRef.current = window.setTimeout(() => {
        setFlashedTurnMsgId((cur) => (cur === item.messageId ? null : cur));
      }, 900);
    },
    [stickToBottomRef]
  );

  const submitEditResend = async (messageId: string) => {
    const textToSend = editingUserMsgText;
    if (!textToSend.trim()) return;
    // Close the edit textarea immediately so the user sees the live regeneration stream cleanly
    setEditingUserMsgId(null);
    setEditingUserMsgText("");
    const ok = await onEditResend(messageId, textToSend);
    if (!ok && !isStreaming) {
      setEditingUserMsgId(messageId);
      setEditingUserMsgText(textToSend);
    }
  };

  let lastUserIdx = -1;
  let lastAssistantIdx = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (lastUserIdx < 0 && messages[i].role === "user") lastUserIdx = i;
    if (lastAssistantIdx < 0 && messages[i].role !== "user") lastAssistantIdx = i;
    if (lastUserIdx >= 0 && lastAssistantIdx >= 0) break;
  }

  const effectiveSearchTargetId = findOpen && findMatchedMsgId ? findMatchedMsgId : messageTargetId;

  return (
    <div className="chat-transcript-frame">
      {!inline && (
        <ChatInPageSearchBar
          open={findOpen}
          query={findQuery}
          activeIndex={findIndex}
          messages={messages}
          onChangeQuery={setFindQuery}
          onChangeActiveIndex={setFindIndex}
          onClose={() => {
            setFindOpen(false);
            setFindMatchedMsgId(null);
          }}
          onJumpToMessage={handleJumpToSearchMatch}
        />
      )}
      {onQuoteFollowUp && (
        <SelectionActionPopover
          containerRef={chatScrollRef}
          defaultDomain={defaultQuoteDomain}
          disabled={isStreaming}
          onQuoteFollowUp={onQuoteFollowUp}
          onSidechatQuote={onSidechatQuote}
          onSaveQuote={onSaveQuote}
        />
      )}
      <div className="chat-scroll" ref={chatScrollRef} onScroll={onScroll}>
        <div className="chat-container">
          {activeSession?.parentSessionId && onJumpToSessionMessage && (
            <BranchOriginBanner session={activeSession} onJumpToParent={onJumpToSessionMessage} />
          )}
          {inline && messages.length === 0 && !activeLiveTurn && (
            <div className="vl-quick-empty">
              <div className="vl-quick-empty-title">{t("ah.timeline.quickEmptyTitle")}</div>
              <div className="vl-quick-empty-sub">{t("ah.timeline.quickEmptySub")}</div>
            </div>
          )}
          {messages.map((m, idx) =>
            m.role === "user" ? (
              <div
                className="msg-row user"
                key={m.id}
                data-message-id={m.id}
                data-turn-anchor={m.id}
                data-turn-flash={flashedTurnMsgId === m.id ? "true" : undefined}
                data-actions-reveal={idx === lastUserIdx ? "always" : "hover"}
                data-search-target={effectiveSearchTargetId === m.id || undefined}
                tabIndex={0}
              >
                {editingUserMsgId === m.id ? (
                  <div className="msg-user-edit-box">
                    <textarea
                      className="msg-user-edit-textarea"
                      value={editingUserMsgText}
                      onChange={(e) => setEditingUserMsgText(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing) return;
                        if (e.key === "Enter" && !e.shiftKey) {
                          e.preventDefault();
                          void submitEditResend(m.id);
                        } else if (e.key === "Escape") {
                          setEditingUserMsgId(null);
                        }
                      }}
                      autoFocus
                    />
                    <div className="msg-user-edit-actions">
                      <button
                        type="button"
                        className="btn-ghost mm-tool-btn"
                        onClick={() => setEditingUserMsgId(null)}
                      >
                        {t("ah.cancel")}
                      </button>
                      <button
                        type="button"
                        className="btn-primary mm-tool-btn"
                        disabled={!editingUserMsgText.trim() || isStreaming}
                        onClick={() => void submitEditResend(m.id)}
                      >
                        {t("ah.timeline.saveAndResend")}
                      </button>
                    </div>
                  </div>
                ) : (
                  <>
                    {m.attachments && m.attachments.length > 0 && (
                      <div className="msg-user-attachments">
                        {m.attachments.map((att, index) => {
                          if (att.kind === "image" && att.dataBase64) {
                            const src = `data:${att.mimeType || "image/png"};base64,${att.dataBase64}`;
                            return (
                              <button
                                type="button"
                                className="msg-user-att-thumb"
                                key={att.id}
                                title={t("ah.timeline.viewOriginalImageTitle", { name: att.name })}
                                aria-label={t("ah.timeline.viewOriginalImageAria", { name: att.name })}
                                onClick={() => onPreviewMessageImage({ src, alt: att.name })}
                              >
                                <img src={src} alt={att.name} />
                              </button>
                            );
                          }
                          const cat = attachmentCategory(att);
                          const displayTitle = att.isDirectory ? `${att.name}/` : att.name;
                          const meta =
                            att.kind === "loom_note"
                              ? att.sourceLabel
                                ? t("ah.timeline.reviewOnly")
                                : t("ah.timeline.turnReference")
                              : attachmentMetaText(att);
                          const canOpen = Boolean(att.path && activeProject);
                          const handleOpenAtt = () => {
                            if (!att.path || !activeProject) return;
                            if (att.isExternal || att.isDirectory) {
                              void getVeloomClient()
                                .files.revealInFinder(att.path, activeProject.path)
                                .catch(() => {});
                            } else {
                              onOpenLocalFile(att.path);
                            }
                          };
                          return canOpen ? (
                            <button
                              type="button"
                              className="msg-user-att-card is-clickable"
                              key={att.id}
                              title={att.path || att.relativePath || att.name}
                              onClick={handleOpenAtt}
                            >
                              <span className={`vl-att-file-icon is-${cat}`} aria-hidden="true">
                                <AttachmentTypeGlyph attachment={att} size={15} />
                              </span>
                              <span className="msg-user-att-body">
                                <span className="msg-user-att-name">{displayTitle}</span>
                                <span className="msg-user-att-meta">{meta}</span>
                              </span>
                            </button>
                          ) : (
                            <div
                              className="msg-user-att-card"
                              key={att.kind === "loom_note" ? JSON.stringify([att.id, index]) : att.id}
                              title={att.path || att.relativePath || att.name}
                            >
                              <span className={`vl-att-file-icon is-${cat}`} aria-hidden="true">
                                <AttachmentTypeGlyph attachment={att} size={15} />
                              </span>
                              <span className="msg-user-att-body">
                                <span className="msg-user-att-name">{displayTitle}</span>
                                <span className="msg-user-att-meta">{meta}</span>
                              </span>
                            </div>
                          );
                        })}
                      </div>
                    )}
                    {m.content && (
                      <div className="msg-bubble-user">
                        {parseSessionReferenceSegments(m.content).map((seg, segIdx) =>
                          seg.type === "text" ? (
                            <span key={segIdx}>{seg.text}</span>
                          ) : onJumpToSessionMessage ? (
                            <button
                              key={`${seg.sessionId}:${segIdx}`}
                              type="button"
                              className="vl-user-session-ref-pill is-clickable"
                              title={`@${seg.title}`}
                              onClick={() => void onJumpToSessionMessage(seg.sessionId, null)}
                            >
                              <MessageSquare size={12} aria-hidden="true" />
                              <span>@{seg.title}</span>
                            </button>
                          ) : (
                            <span
                              key={`${seg.sessionId}:${segIdx}`}
                              className="vl-user-session-ref-pill"
                              title={`@${seg.title}`}
                            >
                              <MessageSquare size={12} aria-hidden="true" />
                              <span>@{seg.title}</span>
                            </span>
                          )
                        )}
                      </div>
                    )}
                    {m.blocks?.some((b) => b.type === "notice" && b.id === "turn-failed") && (
                      <div
                        className="tl-notice"
                        data-severity="warning"
                        style={{ alignSelf: "flex-end", marginTop: 4 }}
                      >
                        <AlertTriangle size={14} aria-hidden="true" />
                        <div className="tl-notice-body">
                          <div className="tl-notice-title">{t("ah.timeline.turnFailedNotice")}</div>
                        </div>
                        {!isStreaming && (
                          <button
                            type="button"
                            className="btn-ghost mm-tool-btn"
                            style={{ marginLeft: 8, padding: "2px 8px" }}
                            onClick={() => onRegenerate(m.id)}
                          >
                            <RotateCcw size={12} />
                            <span>{t("ah.retry")}</span>
                          </button>
                        )}
                      </div>
                    )}
                    <div className="msg-actions-bar user-side">
                      {m.content && (
                        <button
                          type="button"
                          className="msg-icon-action"
                          title={copiedUserMsgId === m.id ? t("ah.copied") : t("ah.copy")}
                          aria-label={copiedUserMsgId === m.id ? t("ah.copied") : t("ah.copy")}
                          onClick={() => {
                            void navigator.clipboard?.writeText(m.content).then(() => {
                              setCopiedUserMsgId(m.id);
                              setTimeout(() => setCopiedUserMsgId(null), 1400);
                            });
                          }}
                        >
                          {copiedUserMsgId === m.id ? <Check size={14} /> : <Copy size={14} />}
                        </button>
                      )}
                      {!isStreaming && onForkFromMessage && (
                        <button
                          type="button"
                          className="msg-icon-action"
                          title={t("ah.timeline.forkTitle")}
                          aria-label={t("ah.timeline.forkAria")}
                          onClick={() => onForkFromMessage(m.id)}
                        >
                          <GitFork size={14} />
                        </button>
                      )}
                      {!isStreaming && (
                        <button
                          type="button"
                          className="msg-icon-action"
                          title={t("ah.editAndResend")}
                          aria-label={t("ah.timeline.editResendAria")}
                          onClick={() => {
                            setEditingUserMsgId(m.id);
                            setEditingUserMsgText(m.content);
                          }}
                        >
                          <Pencil size={14} />
                        </button>
                      )}
                    </div>
                  </>
                )}
                {/* The optimistic row has no host verdict. Wait until the saved row or the first output. */}
                {(!m.id.startsWith("local-") ||
                  idx < messages.length - 1 ||
                  !!activeLiveTurn?.blocks.length) &&
                  m.attachments?.some(
                    // i18n-allow-cjk: protocol-sentinel
                    (a) => a.kind === "loom_note" && a.sourceLabel === "可能含敏感信息"
                  ) && (
                    <div className="lc lc-alert" role="note" style={{ alignSelf: "flex-start", margin: 0 }}>
                      <ShieldAlert size={16} aria-hidden="true" />
                      <strong>{t("ah.timeline.sensitiveReplyWarning")}</strong>
                    </div>
                  )}
                {onJumpToSessionMessage && branchesByMessageId.get(m.id)?.length ? (
                  <ChildBranchesStrip
                    branches={branchesByMessageId.get(m.id)!}
                    onJumpToBranch={onJumpToSessionMessage}
                  />
                ) : null}
              </div>
            ) : (
              <div
                className="msg-row"
                key={m.id}
                data-message-id={m.id}
                data-search-target={effectiveSearchTargetId === m.id || undefined}
                tabIndex={0}
              >
                <MessageTimeline
                  blocks={getRenderableBlocks(m)}
                  quotable={
                    m.role === "assistant" && m.sessionId === activeSession?.id
                      ? { sessionId: m.sessionId, messageId: m.id, title: getProviderLabel(m.providerId) }
                      : undefined
                  }
                  surface={
                    m.role === "assistant" && m.sessionId === activeSession?.id
                      ? { ...props.surface, messageId: m.id, sessionId: m.sessionId }
                      : undefined
                  }
                  providerLabel={
                    m.role === "system" ? t("ah.timeline.contextSummary") : getProviderLabel(m.providerId)
                  }
                  createdAt={m.createdAt}
                  isLatest={idx === lastAssistantIdx && !activeLiveTurn}
                  projectRoot={activeProject?.path ?? null}
                  onOpenLocalFile={onOpenLocalFile}
                  onOpenWebUrl={onOpenWebUrl}
                  onOpenInSpace={onOpenInSpace}
                  onPreviewArtifact={onPreviewArtifact}
                  onPreviewImage={onPreviewMessageImage}
                  onForkFromMessage={
                    !isStreaming && onForkFromMessage ? () => onForkFromMessage(m.id) : undefined
                  }
                  onRegenerate={!isStreaming && m.role === "assistant" ? () => onRegenerate(m.id) : undefined}
                  retryModelSlot={
                    !isStreaming && m.role === "assistant" && activeSession && onRetryWithModel ? (
                      <ModelRetryMenu
                        sessionId={activeSession.id}
                        messageId={m.id}
                        currentProviderId={m.providerId ?? activeSession.providerId}
                        currentModelId={activeSession.modelId}
                        disabled={isStreaming}
                        onRetryWithModel={onRetryWithModel}
                      />
                    ) : undefined
                  }
                  onExportToSpace={
                    !isStreaming && m.role === "assistant" ? () => onExportMessageToSpace(m.id) : undefined
                  }
                  onDistillToLoom={
                    loomEnabled && !isStreaming && m.role === "assistant"
                      ? () =>
                          onDistillToLoom(
                            m.content,
                            activeSession?.title
                              ? formatSessionTitle(activeSession.title, locale)
                              : t("ah.timeline.chatReply")
                          )
                      : undefined
                  }
                  onOpenLoomDoc={onOpenLoomDoc}
                  onCreateTodo={
                    !isStreaming && m.role === "assistant" && onCreateTodoFromMessage
                      ? (domainScope) =>
                          onCreateTodoFromMessage(
                            m.content,
                            activeSession?.title
                              ? formatSessionTitle(activeSession.title, locale)
                              : t("ah.timeline.chatReply"),
                            domainScope
                          )
                      : undefined
                  }
                />
              </div>
            )
          )}

          {activeLiveTurn &&
            (() => {
              const matchesSession =
                Boolean(cuaMonitor) &&
                cuaMonitor!.steps.length > 0 &&
                (cuaMonitor!.phase === "running" ||
                  cuaMonitor!.phase === "pending_auth" ||
                  cuaMonitor!.phase === "done") &&
                (!cuaMonitor!.sessionId || !activeSession?.id || cuaMonitor!.sessionId === activeSession.id);
              const liveBlocks: TimelineBlock[] = matchesSession
                ? [
                    ...activeLiveTurn.blocks,
                    ...cuaMonitor!.steps.slice(-8).map(
                      (step): TimelineBlock => ({
                        id: `cua-live-${step.id}`,
                        type: "tool",
                        tool: {
                          toolCallId: `cua-live-${step.id}`,
                          name: `cua:${step.method}`,
                          title: `${step.appName} · ${step.label}`,
                          kind: "execute",
                          status:
                            step.status === "done"
                              ? "completed"
                              : step.status === "error"
                                ? "failed"
                                : "in_progress",
                        },
                      })
                    ),
                  ]
                : activeLiveTurn.blocks;
              return (
                <div className="msg-row">
                  <MessageTimeline
                    blocks={liveBlocks}
                    surface={{}}
                    providerLabel={getProviderLabel(activeLiveTurn.providerId)}
                    isStreaming
                    isLatest
                    stage={activeLiveTurn.stage}
                    stageLabel={activeLiveTurn.stageLabel}
                    startedAt={activeLiveTurn.startedAt}
                    usage={activeUsage}
                    projectRoot={activeProject?.path ?? null}
                    onOpenLocalFile={onOpenLocalFile}
                    onOpenWebUrl={onOpenWebUrl}
                    onPreviewArtifact={onPreviewArtifact}
                    onPreviewImage={onPreviewMessageImage}
                    onOpenLoomDoc={onOpenLoomDoc}
                  />
                </div>
              );
            })()}

          {pendingPermission &&
            (isComputerUsePermissionRequest(pendingPermission) ? (
              <ComputerUseAuthCard request={pendingPermission} onDecision={onPermissionDecision} />
            ) : (
              <div className="perm-card">
                <div className="perm-title">
                  <ShieldAlert size={15} />
                  <span>{t("permission.chatTitle", { title: pendingPermission.title })}</span>
                </div>
                {permissionLines.length > 0 && (
                  <div className="perm-summary">
                    {permissionLines.length > 1 ? (
                      <>
                        <div className="perm-summary-lead">{permissionLines[0]}</div>
                        <div className="perm-summary-detail">{permissionLines.slice(1, 4).join("\n")}</div>
                      </>
                    ) : (
                      permissionLines[0]
                    )}
                    {permissionLines.length > 4 && (
                      <details>
                        <summary>{t("lc.viewDetails")}</summary>
                        <div className="perm-summary-detail">{permissionLines.slice(4).join("\n")}</div>
                      </details>
                    )}
                  </div>
                )}
                <div className="perm-actions">
                  {(() => {
                    const rejectOpts = pendingPermission.options.filter((o) => o.kind.startsWith("reject"));
                    const hasRejectOnce = rejectOpts.some((o) => o.kind === "reject_once");
                    const allowOpts = pendingPermission.options.filter((o) => !o.kind.startsWith("reject"));
                    const primaryAllow =
                      allowOpts.find((o) => o.kind === "allow_once") ?? allowOpts[0] ?? null;
                    const secondaryAllows = allowOpts.filter((o) => o !== primaryAllow);
                    return (
                      <>
                        {rejectOpts.map((opt) => (
                          <button
                            type="button"
                            key={opt.optionId}
                            className="vl-modal-text-btn is-danger"
                            onClick={() => onPermissionDecision(opt.optionId)}
                          >
                            {opt.name}
                          </button>
                        ))}
                        {!hasRejectOnce && (
                          <button
                            type="button"
                            className="vl-modal-text-btn is-danger"
                            onClick={() => onPermissionDecision(null)}
                          >
                            {t("permission.cancelThis")}
                          </button>
                        )}
                        {secondaryAllows.map((opt) => (
                          <button
                            type="button"
                            key={opt.optionId}
                            className="vl-modal-pill-btn"
                            onClick={() => onPermissionDecision(opt.optionId)}
                          >
                            {opt.name}
                          </button>
                        ))}
                        {primaryAllow && (
                          <button
                            type="button"
                            key={primaryAllow.optionId}
                            className="vl-modal-pill-btn is-primary"
                            onClick={() => onPermissionDecision(primaryAllow.optionId)}
                          >
                            {primaryAllow.name}
                          </button>
                        )}
                      </>
                    );
                  })()}
                </div>
              </div>
            ))}

          {pendingElicitation && (
            <ElicitationCard
              key={pendingElicitation.requestId}
              request={pendingElicitation}
              queueCount={pendingElicitationCount}
              onDecision={onElicitationDecision}
              onOpenExternalUrl={onOpenExternalUrl}
            />
          )}

          {actionCardsSlot}

          {errorText && <div className="error-banner">{errorText}</div>}
          <div ref={chatEndRef} />
        </div>
      </div>

      {!inline && (
        <ChatTurnNavigator
          items={turnRailItems}
          scrollContainerRef={chatScrollRef}
          onJumpToTurn={handleJumpToTurn}
        />
      )}

      {showJumpBottom && (
        <div className="jump-bottom-wrap">
          <button
            type="button"
            className={`jump-bottom-btn${isStreaming ? " is-streaming-pill" : ""}`}
            title={t("chat.jumpBottom")}
            aria-label={t("chat.jumpBottom")}
            onClick={onScrollToBottom}
          >
            <ArrowDown size={15} />
            {isStreaming && <span>{t("chat.jumpBottom")}</span>}
          </button>
        </div>
      )}
    </div>
  );
}
