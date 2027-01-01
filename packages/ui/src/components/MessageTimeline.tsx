import type { SearchLocation, TimelineBlock, TurnStage, UsageInfo } from "@veloom/shared";
import { t } from "@veloom/shared/I18n.js";
import { computeQuoteVersionDigest } from "@veloom/shared/SelectionQuote.js";
import {
  AlertTriangle,
  Brain,
  Check,
  CheckSquare,
  ChevronDown,
  Code2,
  Copy,
  FileDown,
  GitFork,
  Info,
  Loader2,
  Maximize2,
  MoreHorizontal,
  Play,
  RotateCcw,
  Square,
  Workflow,
} from "lucide-react";
import { lazy, memo, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { useT } from "../app/UseLocale.js";
import { tryGetVeloomClient } from "../services/VeloomClient.js";
import { LoomGraphIcon } from "./LoomGraphIcon.js";
import { MarkdownView } from "./MarkdownView.js";
import { copyRichMarkdownToClipboard } from "./markdown/RichClipboardCopy.js";
import type { PreviewArtifact } from "./RightWorkbenchTypes.js";
import { ConversationImageCard } from "./SafeMediaPreview.js";
import { registerQuoteSource } from "./SelectionQuoteUtils.js";
import type { SurfaceBridge } from "./surface/SurfaceSession.js";
import { WebCitationsView } from "./WebCitationsView.js";

const LazyAppBlock = lazy(() => import("./surface/AppBlock.js"));

import {
  CompactionBlockView,
  DeliverableIcon,
  extractDeliverables,
  extractThoughtPreview,
  formatMessageCompactTimestamp,
  formatTokenCount,
  formatToolActionLabel,
  formatToolDisplayTitle,
  LoomRecallBlockView,
  PlanBlockView,
  ThoughtBlockView,
  ToolBlockView,
} from "./MessageTimelineItems.js";

interface MessageTimelineProps {
  surface?: SurfaceBridge & { sessionId?: string; messageId?: string };
  quotable?: { sessionId: string; messageId: string; title?: string };
  blocks: TimelineBlock[];
  providerLabel: string;
  createdAt?: string | null;
  isStreaming?: boolean;
  isLatest?: boolean;
  stage?: TurnStage | null;
  stageLabel?: string;
  startedAt?: number | null;
  usage?: UsageInfo | null;
  projectRoot?: string | null;
  onOpenLocalFile?: (filePath: string, line?: number, location?: SearchLocation) => void;
  onOpenWebUrl?: (url: string) => void;
  onOpenInSpace?: (filePath: string) => void;
  onPreviewArtifact?: PreviewArtifact;
  onPreviewImage?: (img: { src: string; alt: string }) => void;
  onRegenerate?: () => void;
  retryModelSlot?: React.ReactNode;
  onForkFromMessage?: () => void;
  onExportToSpace?: () => void;
  onDistillToLoom?: () => void;
  onOpenLoomDoc?: (docId: string) => void;
  onCreateTodo?: (domainScope: "work" | "personal") => void;
}

function isProcessBlock(block: TimelineBlock): boolean {
  return (
    block.type === "thought" ||
    block.type === "tool" ||
    block.type === "compaction" ||
    block.type === "plan" ||
    block.type === "loom_recall"
  );
}

function summarizeProcessStep(
  block: TimelineBlock,
  preferLatestLine: boolean,
  projectRoot?: string | null
): string {
  switch (block.type) {
    case "thought": {
      const snippet = extractThoughtPreview(block.text, preferLatestLine);
      return snippet || t("cm.tl.thinkingEllipsis");
    }
    case "tool": {
      const action = formatToolActionLabel(block.tool.kind, block.tool.status);
      const displayTitle = formatToolDisplayTitle(block.tool, projectRoot);
      return displayTitle ? `${action} · ${displayTitle}` : action;
    }
    case "text": {
      const snippet = extractThoughtPreview(block.text, preferLatestLine);
      return snippet || t("cm.tl.streamingIntermediate");
    }
    case "plan":
      return t("cm.tl.updateExecPlan");
    case "compaction":
      return t(block.status === "in_progress" ? "cm.tl.compacting" : "cm.tl.compacted");
    case "loom_recall":
      return t("cm.tl.recallHits", { hits: block.hits.length });
    case "notice":
      return block.title;
    case "image":
      return block.alt || t("cm.tl.generatedImage");
    case "web_grounding":
      return block.grounding.citations.length > 0
        ? t("cm.tl.webSourcesCount", { count: block.grounding.citations.length })
        : t("cm.tl.webSearchStatus");
  }
}

function StreamingElapsedClock({
  startedAt,
  mode,
}: {
  startedAt: number | null;
  mode: "paren" | "plain" | "pill";
}) {
  const [elapsedMs, setElapsedMs] = useState(0);

  useEffect(() => {
    if (!startedAt) {
      setElapsedMs(0);
      return;
    }
    const update = () => setElapsedMs(Math.max(0, Date.now() - startedAt));
    update();
    const timer = window.setInterval(update, 200);
    return () => window.clearInterval(timer);
  }, [startedAt]);

  if (elapsedMs < 1000) return null;
  const label = `${(elapsedMs / 1000).toFixed(1)}s`;
  if (mode === "pill") return <span className="tl-process-elapsed">{label}</span>;
  if (mode === "paren") return <> ({label})</>;
  return <> {label}</>;
}

export const MessageTimeline = memo(function MessageTimeline({
  surface,
  quotable,
  blocks,
  providerLabel,
  createdAt = null,
  isStreaming = false,
  isLatest = false,
  stage = null,
  stageLabel,
  startedAt = null,
  usage = null,
  projectRoot = null,
  onOpenLocalFile,
  onOpenWebUrl,
  onOpenInSpace,
  onPreviewArtifact,
  onPreviewImage,
  onRegenerate,
  retryModelSlot,
  onForkFromMessage,
  onExportToSpace,
  onDistillToLoom,
  onOpenLoomDoc,
  onCreateTodo,
}: MessageTimelineProps) {
  const { t: tr, locale } = useT();
  const [copiedReply, setCopiedReply] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [processGroupOpen, setProcessGroupOpen] = useState(false);
  const [showAllDeliverables, setShowAllDeliverables] = useState(false);
  const moreAnchorRef = useRef<HTMLSpanElement | null>(null);
  const moreTriggerRef = useRef<HTMLButtonElement | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!moreMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (moreAnchorRef.current?.contains(e.target as Node)) return;
      setMoreMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setMoreMenuOpen(false);
        moreTriggerRef.current?.focus();
        return;
      }
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        const items = Array.from(
          moreAnchorRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? []
        );
        if (items.length === 0) return;
        e.preventDefault();
        const cur = items.indexOf(document.activeElement as HTMLButtonElement);
        const next =
          e.key === "ArrowDown"
            ? cur < 0
              ? 0
              : (cur + 1) % items.length
            : cur <= 0
              ? items.length - 1
              : cur - 1;
        items[next]?.focus();
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [moreMenuOpen]);

  const deliverables = useMemo(() => {
    void locale;
    return isStreaming ? [] : extractDeliverables(blocks, projectRoot);
  }, [blocks, isStreaming, projectRoot, locale]);

  const [inlineHtmlCard, setInlineHtmlCard] = useState<{
    path: string;
    name: string;
    html: string | null;
    error?: string;
  } | null>(null);
  const htmlLoadSeqRef = useRef(0);

  const toggleInlineHtmlDeliverable = async (item: { path: string; name: string }) => {
    const seq = ++htmlLoadSeqRef.current;
    if (inlineHtmlCard?.path === item.path) {
      setInlineHtmlCard(null);
      return;
    }
    const readText = tryGetVeloomClient()?.files?.readText;
    if (!projectRoot || !readText) {
      setInlineHtmlCard({ path: item.path, name: item.name, html: null, error: tr("ms.app.loadFileFailed") });
      return;
    }
    setInlineHtmlCard({ path: item.path, name: item.name, html: null });
    try {
      const res = await readText(item.path, projectRoot);
      if (seq !== htmlLoadSeqRef.current) return;
      setInlineHtmlCard({ path: item.path, name: item.name, html: res.content });
    } catch {
      if (seq !== htmlLoadSeqRef.current) return;
      setInlineHtmlCard({ path: item.path, name: item.name, html: null, error: tr("ms.app.loadFileFailed") });
    }
  };

  const markdownReply = useMemo(
    () =>
      blocks
        .filter((b): b is Extract<TimelineBlock, { type: "text" }> => b.type === "text")
        .map((b) => b.text)
        .join("\n\n"),
    [blocks]
  );
  const plainReplyText = markdownReply.trim();

  const quoteVersion = useMemo(
    () =>
      quotable && !isStreaming && plainReplyText ? computeQuoteVersionDigest(plainReplyText) : undefined,
    [quotable, isStreaming, plainReplyText]
  );

  // Fold thinking, tool calls, and any interleaved intermediate output up through the last
  // process step into a collapsible bar: live 1-line rolling progress while streaming, then a
  // compact Plan 1A toggle ("思考过程" or "思考与执行过程") once completed.
  const { leadingProcesses, trailingBlocks, foldLeadingProcesses, hasExecutionSteps } = useMemo(() => {
    let lastProcessIdx = -1;
    for (let i = blocks.length - 1; i >= 0; i -= 1) {
      if (isProcessBlock(blocks[i]!)) {
        lastProcessIdx = i;
        break;
      }
    }
    const singleFoldableExecution =
      lastProcessIdx === 0 &&
      (blocks[0]!.type === "tool" || blocks[0]!.type === "plan" || blocks[0]!.type === "compaction");
    if (lastProcessIdx < 1 && !singleFoldableExecution) {
      return {
        leadingProcesses: [] as TimelineBlock[],
        trailingBlocks: blocks,
        foldLeadingProcesses: false,
        hasExecutionSteps: false,
      };
    }
    const leading = blocks.slice(0, lastProcessIdx + 1);
    return {
      leadingProcesses: leading,
      trailingBlocks: blocks.slice(lastProcessIdx + 1),
      foldLeadingProcesses: true,
      hasExecutionSteps: leading.some((b) => b.type !== "thought"),
    };
  }, [blocks]);

  const isProcessStreaming = isStreaming && trailingBlocks.length === 0;
  const rollingStepPreview = useMemo(() => {
    void locale;
    if (!leadingProcesses.length) return "";
    const runningTool = [...leadingProcesses]
      .reverse()
      .find((b) => b.type === "tool" && (b.tool.status === "in_progress" || b.tool.status === "pending"));
    const target = runningTool ?? leadingProcesses[leadingProcesses.length - 1]!;
    return summarizeProcessStep(target, isProcessStreaming, projectRoot);
  }, [leadingProcesses, isProcessStreaming, locale, projectRoot]);

  async function handleCopyReply(mode: "rich" | "raw" = "rich") {
    if (!plainReplyText) return;
    const ok = await copyRichMarkdownToClipboard(markdownReply, mode);
    if (!ok) return;
    setCopiedReply(true);
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedReply(false);
      copyTimerRef.current = null;
    }, 1500);
  }

  function renderSingleBlock(block: TimelineBlock, isLast: boolean, inProcessGroup = false) {
    if (block.type === "loom_recall") {
      return <LoomRecallBlockView key={block.id} block={block} onOpenLoomDoc={onOpenLoomDoc} />;
    }

    if (block.type === "thought") {
      return (
        <ThoughtBlockView
          key={block.id}
          text={block.text}
          isActiveTrailing={Boolean(isStreaming && isLast)}
        />
      );
    }

    if (block.type === "tool") {
      return (
        <ToolBlockView
          key={block.id}
          tool={block.tool}
          projectRoot={projectRoot}
          onOpenLocalFile={onOpenLocalFile}
          onPreviewImage={onPreviewImage}
        />
      );
    }

    if (block.type === "plan") {
      return <PlanBlockView key={block.id} block={block} projectRoot={projectRoot} />;
    }

    if (block.type === "notice") {
      const isWarn = block.severity === "warning" || block.severity === "error";
      return (
        <div className="tl-notice" data-severity={block.severity} key={block.id}>
          {isWarn ? <AlertTriangle size={14} aria-hidden="true" /> : <Info size={14} aria-hidden="true" />}
          <div className="tl-notice-body">
            <div className="tl-notice-title">{block.title}</div>
            {block.description && <div className="tl-notice-desc">{block.description}</div>}
          </div>
        </div>
      );
    }

    if (block.type === "compaction") {
      return <CompactionBlockView key={block.id} block={block} />;
    }

    if (block.type === "image") {
      return (
        <ConversationImageCard
          key={block.id}
          block={block}
          projectRoot={projectRoot}
          onPreviewImage={onPreviewImage}
          onOpenLocalFile={onOpenLocalFile}
        />
      );
    }

    if (block.type === "web_grounding") {
      return <WebCitationsView key={block.id} grounding={block.grounding} onOpenWebUrl={onOpenWebUrl} />;
    }

    return (
      <div
        className={inProcessGroup ? "msg-body tl-process-note" : "msg-body"}
        key={block.id}
        data-chat-part={inProcessGroup ? "process-note" : "response"}
      >
        <MarkdownView
          content={block.text}
          surface={
            !inProcessGroup && surface
              ? {
                  ...surface,
                  allowApp: true,
                  owner:
                    surface.sessionId && surface.messageId
                      ? {
                          kind: "chat",
                          sessionId: surface.sessionId,
                          messageId: surface.messageId,
                          blockId: block.id,
                        }
                      : undefined,
                }
              : undefined
          }
          isStreaming={Boolean(isStreaming && isLast && !inProcessGroup)}
          projectRoot={projectRoot ?? undefined}
          trailingCursor={Boolean(isStreaming && isLast && !inProcessGroup)}
          onOpenLocalFile={onOpenLocalFile}
          onOpenWebUrl={onOpenWebUrl}
          onPreviewArtifact={onPreviewArtifact}
        />
      </div>
    );
  }

  const visibleDeliverables = showAllDeliverables ? deliverables : deliverables.slice(0, 4);

  return (
    <div
      className={`msg-assistant frameless${isStreaming ? " streaming" : ""}`}
      data-actions-reveal={isLatest ? "always" : "hover"}
    >
      {blocks.length === 0 && isStreaming ? (
        <div className="tl-running-row">
          <span className="stream-pulse-dot" />
          <span className="tl-running-text">
            {providerLabel} · {stageLabel || tr("cm.tl.thinkingAndReplying")}
            <StreamingElapsedClock startedAt={startedAt} mode="paren" />
          </span>
        </div>
      ) : (
        <div className="tl-blocks">
          {foldLeadingProcesses && (
            <div className="tl-process-summary" data-streaming={isProcessStreaming ? "true" : undefined}>
              <button
                type="button"
                className={`tl-process-toggle${!isProcessStreaming ? " is-compact" : ""}`}
                data-open={processGroupOpen ? "true" : undefined}
                aria-expanded={processGroupOpen}
                title={
                  processGroupOpen
                    ? tr(hasExecutionSteps ? "cm.tl.collapseProcess" : "cm.tl.collapseThought")
                    : tr(hasExecutionSteps ? "cm.tl.expandProcess" : "cm.tl.expandThought")
                }
                onClick={() => setProcessGroupOpen((v) => !v)}
              >
                <span className="tl-process-leading" aria-hidden="true">
                  {isProcessStreaming ? (
                    <Loader2 size={13} className="spin" />
                  ) : hasExecutionSteps ? (
                    <Workflow size={14} />
                  ) : (
                    <Brain size={14} />
                  )}
                </span>
                <span className="tl-process-label">
                  {isProcessStreaming
                    ? tr("cm.tl.processStreamingSteps", { count: leadingProcesses.length })
                    : hasExecutionSteps
                      ? tr("cm.tl.thoughtAndExecProcess")
                      : tr("cm.tl.thoughtProcess")}
                </span>
                {isProcessStreaming && !processGroupOpen && rollingStepPreview && (
                  <>
                    <span className="tl-disc-sep" aria-hidden="true" />
                    <span className="tl-process-rolling is-streaming" title={rollingStepPreview}>
                      {rollingStepPreview}
                    </span>
                  </>
                )}
                {isProcessStreaming && <StreamingElapsedClock startedAt={startedAt} mode="pill" />}
                <ChevronDown size={14} className="tl-process-chevron" aria-hidden="true" />
              </button>
              {processGroupOpen && (
                <div className="tl-process-list">
                  {leadingProcesses.map((b, idx) =>
                    renderSingleBlock(b, isProcessStreaming && idx === leadingProcesses.length - 1, true)
                  )}
                </div>
              )}
            </div>
          )}

          <div
            ref={
              quoteVersion
                ? (node) => (node ? registerQuoteSource(node, plainReplyText) : undefined)
                : undefined
            }
            data-quotable-source={quotable && !isStreaming && quoteVersion ? "chat_message" : undefined}
            data-quotable-streaming={isStreaming ? "true" : undefined}
            data-quote-id={quotable?.messageId}
            data-quote-session={quotable?.sessionId}
            data-quote-title={quotable?.title ?? providerLabel}
            data-quote-version={quoteVersion}
          >
            {trailingBlocks.map((block, index) => {
              const isLast = index === trailingBlocks.length - 1;
              const prev = index > 0 ? trailingBlocks[index - 1] : null;
              const needsResponseGap =
                (block.type === "text" && prev && prev.type !== "text") ||
                (block.type !== "text" && prev && prev.type === "text");
              return (
                <div
                  key={block.id}
                  className={`tl-flow-item${needsResponseGap ? " has-response-gap" : ""}`}
                  data-block-type={block.type}
                >
                  {renderSingleBlock(block, isLast)}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {isStreaming && blocks.length > 0 && !isProcessStreaming && (
        <div className="tl-running-row is-tail">
          <span className="stream-pulse-dot" />
          <span className="tl-running-text" data-stage={stage ?? undefined}>
            {providerLabel}
            {stageLabel ? ` · ${stageLabel}` : tr("cm.tl.generatingSuffix")}
            <StreamingElapsedClock startedAt={startedAt} mode="plain" />
          </span>
        </div>
      )}

      {deliverables.length > 0 && (onOpenLocalFile || onOpenInSpace) && (
        <div className="tl-outcome-section">
          <div
            className="tl-outcome-grid"
            data-single={visibleDeliverables.length === 1 ? "true" : undefined}
          >
            {visibleDeliverables.map((item) => (
              <div className="tl-outcome-card" key={item.path}>
                <button
                  type="button"
                  className="tl-outcome-cover"
                  onClick={() => onOpenLocalFile?.(item.path)}
                  title={tr("cm.tl.clickOpenRightPath", { path: item.path })}
                  aria-label={tr("cm.tl.openFileAria", { name: item.name })}
                />
                <span className="tl-outcome-icon" aria-hidden="true">
                  <DeliverableIcon ext={item.ext} name={item.name} />
                </span>
                <div className="tl-outcome-body">
                  <div className="tl-outcome-meta">
                    <span className="tl-outcome-name">{item.name}</span>
                    <span className="tl-outcome-desc">
                      <span className="tl-outcome-secondary">
                        {item.relPath !== item.name ? `${item.relPath} · ` : ""}
                        {item.badge}
                      </span>
                      <span className="tl-outcome-hover-hint">{tr("cm.tl.clickPreviewRightShort")}</span>
                    </span>
                  </div>
                  {(onOpenInSpace || item.ext === ".html" || item.ext === ".htm") && (
                    <div className="tl-outcome-actions">
                      {(item.ext === ".html" || item.ext === ".htm") && (
                        <button
                          type="button"
                          className="tl-outcome-icon-btn"
                          title={tr(
                            inlineHtmlCard?.path === item.path
                              ? "ms.app.collapseInline"
                              : "ms.app.expandInline"
                          )}
                          aria-label={tr(
                            inlineHtmlCard?.path === item.path
                              ? "ms.app.collapseInline"
                              : "ms.app.expandInline"
                          )}
                          aria-pressed={inlineHtmlCard?.path === item.path}
                          onClick={(e) => {
                            e.stopPropagation();
                            void toggleInlineHtmlDeliverable(item);
                          }}
                        >
                          {inlineHtmlCard?.path === item.path ? <Square size={12} /> : <Play size={13} />}
                        </button>
                      )}
                      {onOpenInSpace && (
                        <button
                          type="button"
                          className="tl-outcome-icon-btn"
                          title={tr("cm.tl.openSpaceFullscreen")}
                          aria-label={tr("cm.tl.openSpaceFullscreenAria", { name: item.name })}
                          onClick={(e) => {
                            e.stopPropagation();
                            onOpenInSpace(item.path);
                          }}
                        >
                          <Maximize2 size={14} />
                        </button>
                      )}
                    </div>
                  )}
                </div>
              </div>
            ))}
          </div>
          {inlineHtmlCard && (
            <div className="tl-outcome-inline-html">
              {inlineHtmlCard.error ? (
                <div className="tl-outcome-inline-error" role="alert">
                  {inlineHtmlCard.error}
                </div>
              ) : inlineHtmlCard.html !== null ? (
                <Suspense fallback={<div className="tl-outcome-inline-error">{tr("ms.app.loading")}</div>}>
                  <LazyAppBlock
                    code={inlineHtmlCard.html}
                    rawMode
                    fileName={inlineHtmlCard.name}
                    active
                    location={surface?.location}
                    draftKey={surface?.draftKey}
                    prefill={surface?.prefill}
                    expand={onOpenLocalFile ? () => onOpenLocalFile(inlineHtmlCard.path) : undefined}
                  />
                </Suspense>
              ) : (
                <div className="tl-outcome-inline-error">{tr("ms.app.loading")}</div>
              )}
            </div>
          )}
          {deliverables.length > 4 && (
            <button
              type="button"
              className="tl-outcome-more"
              onClick={() => setShowAllDeliverables((v) => !v)}
            >
              <span>
                {showAllDeliverables
                  ? tr("cm.tl.collapseFiles")
                  : tr("cm.tl.expandAllFiles", { count: deliverables.length })}
              </span>
              {showAllDeliverables ? (
                <ChevronDown size={13} style={{ transform: "rotate(180deg)" }} />
              ) : (
                <ChevronDown size={13} />
              )}
            </button>
          )}
        </div>
      )}

      {!isStreaming &&
        (plainReplyText || onRegenerate || retryModelSlot || onExportToSpace) &&
        (() => {
          const hasCopyRaw = Boolean(plainReplyText);
          const hasSave = Boolean(plainReplyText && onExportToSpace);
          const hasLoom = Boolean(plainReplyText && onDistillToLoom);
          const hasTodo = Boolean(plainReplyText && onCreateTodo);
          const hasFork = Boolean(onForkFromMessage);
          const hasSecondaryPrimary = hasCopyRaw || hasSave || hasLoom || hasFork;
          const hasMoreMenu = hasSecondaryPrimary || hasTodo;
          const hasAnyAction = Boolean(plainReplyText || onRegenerate || retryModelSlot || hasMoreMenu);
          const compactTime = createdAt ? formatMessageCompactTimestamp(createdAt) : "";
          const fullTimeTitle = createdAt
            ? (() => {
                const d = new Date(createdAt);
                return Number.isFinite(d.getTime()) ? d.toLocaleString(locale) : undefined;
              })()
            : undefined;
          return (
            <div className="msg-actions-bar" data-menu-open={moreMenuOpen ? "true" : undefined}>
              {plainReplyText && (
                <button
                  type="button"
                  className="msg-icon-action"
                  title={copiedReply ? tr("cm.common.copied") : tr("cm.tl.copyFullReply")}
                  aria-label={copiedReply ? tr("cm.common.copied") : tr("cm.tl.copyFullReply")}
                  onClick={() => void handleCopyReply("rich")}
                >
                  {copiedReply ? <Check size={15} /> : <Copy size={15} />}
                </button>
              )}
              {onRegenerate && retryModelSlot ? (
                <span className="msg-retry-split">
                  <button
                    type="button"
                    className="msg-icon-action msg-retry-main"
                    title={tr("cm.tl.regenerate")}
                    aria-label={tr("cm.tl.regenerate")}
                    onClick={onRegenerate}
                  >
                    <RotateCcw size={15} />
                  </button>
                  <span className="msg-retry-divider" aria-hidden="true" />
                  {retryModelSlot}
                </span>
              ) : (
                <>
                  {onRegenerate && (
                    <button
                      type="button"
                      className="msg-icon-action"
                      title={tr("cm.tl.regenerate")}
                      aria-label={tr("cm.tl.regenerate")}
                      onClick={onRegenerate}
                    >
                      <RotateCcw size={15} />
                    </button>
                  )}
                  {retryModelSlot}
                </>
              )}
              {hasMoreMenu && (
                <span className="msg-more-anchor" ref={moreAnchorRef}>
                  <button
                    ref={moreTriggerRef}
                    type="button"
                    className="msg-icon-action"
                    title={tr("cm.tl.moreActionsAria")}
                    aria-label={tr("cm.tl.moreActionsAria")}
                    aria-haspopup="menu"
                    aria-expanded={moreMenuOpen}
                    onClick={() => setMoreMenuOpen((v) => !v)}
                  >
                    <MoreHorizontal size={15} />
                  </button>
                  {moreMenuOpen && (
                    <div className="msg-more-menu" role="menu" aria-label={tr("cm.tl.moreActionsMenuAria")}>
                      {hasCopyRaw && (
                        <button
                          type="button"
                          role="menuitem"
                          className="msg-more-item"
                          onClick={() => {
                            setMoreMenuOpen(false);
                            void handleCopyReply("raw");
                          }}
                        >
                          <Code2 size={14} aria-hidden="true" />
                          <span>{tr("cm.tl.copyRawMarkdown")}</span>
                        </button>
                      )}
                      {hasSave && (
                        <button
                          type="button"
                          role="menuitem"
                          className="msg-more-item"
                          onClick={() => {
                            setMoreMenuOpen(false);
                            onExportToSpace?.();
                          }}
                        >
                          <FileDown size={14} aria-hidden="true" />
                          <span>{tr("cm.tl.saveToSpaceMenu")}</span>
                        </button>
                      )}
                      {hasLoom && (
                        <button
                          type="button"
                          role="menuitem"
                          className="msg-more-item"
                          onClick={() => {
                            setMoreMenuOpen(false);
                            onDistillToLoom?.();
                          }}
                        >
                          <LoomGraphIcon size={14} strokeWidth={1.75} />
                          <span>{tr("cm.tl.saveToLoomiMenu")}</span>
                        </button>
                      )}
                      {hasFork && (
                        <button
                          type="button"
                          role="menuitem"
                          className="msg-more-item"
                          onClick={() => {
                            setMoreMenuOpen(false);
                            onForkFromMessage?.();
                          }}
                        >
                          <GitFork size={14} aria-hidden="true" />
                          <span>{tr("cm.tl.forkMenu")}</span>
                        </button>
                      )}
                      {hasSecondaryPrimary && hasTodo && <div className="msg-more-sep" role="separator" />}
                      {hasTodo && (
                        <>
                          <button
                            type="button"
                            role="menuitem"
                            className="msg-more-item"
                            onClick={() => {
                              setMoreMenuOpen(false);
                              onCreateTodo?.("work");
                            }}
                          >
                            <CheckSquare size={14} aria-hidden="true" />
                            <span>{tr("cm.tl.turnIntoWorkTodo")}</span>
                          </button>
                          <button
                            type="button"
                            role="menuitem"
                            className="msg-more-item"
                            onClick={() => {
                              setMoreMenuOpen(false);
                              onCreateTodo?.("personal");
                            }}
                          >
                            <CheckSquare size={14} aria-hidden="true" />
                            <span>{tr("cm.tl.turnIntoPersonalTodo")}</span>
                          </button>
                        </>
                      )}
                    </div>
                  )}
                </span>
              )}

              {hasAnyAction && <span className="msg-actions-sep" aria-hidden="true" />}
              <span className="msg-end-info">
                <span>{providerLabel}</span>
                {compactTime && (
                  <>
                    <span className="msg-meta-dot" aria-hidden="true">
                      ·
                    </span>
                    <time className="msg-timestamp" dateTime={createdAt ?? undefined} title={fullTimeTitle}>
                      {compactTime}
                    </time>
                  </>
                )}
                {usage && usage.size > 0 && (
                  <>
                    <span className="msg-meta-dot" aria-hidden="true">
                      ·
                    </span>
                    <span title={tr("cm.tl.contextUsageTitle", { used: usage.used, size: usage.size })}>
                      {formatTokenCount(usage.used)} / {formatTokenCount(usage.size)}
                    </span>
                  </>
                )}
              </span>
            </div>
          );
        })()}
    </div>
  );
});
