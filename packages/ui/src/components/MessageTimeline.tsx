import type { SurfaceBridge } from "./surface/SurfaceSession.js";
import type { PreviewArtifact } from "./RightWorkbenchTypes.js";
import { t } from "@veloom/shared/I18n.js";
import { computeQuoteVersionDigest } from "@veloom/shared/SelectionQuote.js";
import { useEffect, useMemo, useState } from "react";
import { useT } from "../app/UseLocale.js";
import {
  AlertTriangle,
  Check,
  CheckSquare,
  ChevronDown,
  Copy,
  FileDown,
  GitFork,
  Info,
  Loader2,
  Maximize2,
  RotateCcw,
} from "lucide-react";
import type { TimelineBlock, TurnStage, UsageInfo } from "../../../shared/src/Types.js";
import { LoomGraphIcon } from "./LoomGraphIcon.js";
import { MarkdownView } from "./MarkdownView.js";
import { ConversationImageCard } from "./SafeMediaPreview.js";
import { WebCitationsView } from "./WebCitationsView.js";
import {
  CompactionBlockView,
  DeliverableIcon,
  LoomRecallBlockView,
  PlanBlockView,
  ThoughtBlockView,
  ToolBlockView,
  extractDeliverables,
  extractThoughtPreview,
  formatTokenCount,
  formatToolActionLabel,
} from "./MessageTimelineItems.js";

interface MessageTimelineProps {
  surface?: SurfaceBridge & { sessionId?: string; messageId?: string };
  quotable?: { sessionId: string; messageId: string; title?: string };
  blocks: TimelineBlock[];
  providerLabel: string;
  isStreaming?: boolean;
  isLatest?: boolean;
  stage?: TurnStage | null;
  stageLabel?: string;
  startedAt?: number | null;
  usage?: UsageInfo | null;
  projectRoot?: string | null;
  onOpenLocalFile?: (filePath: string, line?: number) => void;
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

function summarizeProcessStep(block: TimelineBlock, preferLatestLine: boolean): string {
  switch (block.type) {
    case "thought": {
      const snippet = extractThoughtPreview(block.text, preferLatestLine);
      return snippet || t("cm.tl.thinkingEllipsis");
    }
    case "tool": {
      const action = formatToolActionLabel(block.tool.kind, block.tool.status);
      return block.tool.title ? `${action} · ${block.tool.title}` : action;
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

export function MessageTimeline({
  surface,
  quotable,
  blocks,
  providerLabel,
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
  const [elapsedMs, setElapsedMs] = useState(0);
  const [copiedReply, setCopiedReply] = useState(false);
  const [todoPickerOpen, setTodoPickerOpen] = useState(false);
  const [processGroupOpen, setProcessGroupOpen] = useState(false);
  const [showAllDeliverables, setShowAllDeliverables] = useState(false);

  useEffect(() => {
    if (!todoPickerOpen) return;
    const onDown = (e: MouseEvent) => {
      if ((e.target as HTMLElement | null)?.closest(".vl-msg-todo-anchor")) return;
      setTodoPickerOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setTodoPickerOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [todoPickerOpen]);

  useEffect(() => {
    if (!isStreaming || !startedAt) {
      setElapsedMs(0);
      return;
    }
    const update = () => setElapsedMs(Math.max(0, Date.now() - startedAt));
    update();
    const timer = window.setInterval(update, 200);
    return () => window.clearInterval(timer);
  }, [isStreaming, startedAt]);

  const elapsedLabel = elapsedMs >= 1000 ? `${(elapsedMs / 1000).toFixed(1)}s` : "";

  const deliverables = useMemo(() => {
    void locale;
    return isStreaming ? [] : extractDeliverables(blocks, projectRoot);
  }, [blocks, isStreaming, projectRoot, locale]);

  const plainReplyText = useMemo(
    () =>
      blocks
        .filter((b): b is Extract<TimelineBlock, { type: "text" }> => b.type === "text")
        .map((b) => b.text)
        .join("\n\n")
        .trim(),
    [blocks]
  );

  const quoteVersion = useMemo(
    () =>
      quotable && !isStreaming && plainReplyText ? computeQuoteVersionDigest(plainReplyText) : undefined,
    [quotable, isStreaming, plainReplyText]
  );

  // Fold thinking, tool calls, and any interleaved intermediate output up through the last
  // process step into a single-line collapsible bar (both while streaming and after completion)
  // so long multi-step turns stay compact until the final summary renders below.
  const { leadingProcesses, trailingBlocks, foldLeadingProcesses } = useMemo(() => {
    let lastProcessIdx = -1;
    for (let i = blocks.length - 1; i >= 0; i -= 1) {
      if (isProcessBlock(blocks[i]!)) {
        lastProcessIdx = i;
        break;
      }
    }
    if (lastProcessIdx < 1) {
      return { leadingProcesses: [] as TimelineBlock[], trailingBlocks: blocks, foldLeadingProcesses: false };
    }
    return {
      leadingProcesses: blocks.slice(0, lastProcessIdx + 1),
      trailingBlocks: blocks.slice(lastProcessIdx + 1),
      foldLeadingProcesses: true,
    };
  }, [blocks]);

  const processToolCount = useMemo(
    () => leadingProcesses.filter((b) => b.type === "tool").length,
    [leadingProcesses]
  );

  const isProcessStreaming = isStreaming && trailingBlocks.length === 0;
  const rollingStepPreview = useMemo(() => {
    void locale;
    if (!leadingProcesses.length) return "";
    const runningTool = [...leadingProcesses]
      .reverse()
      .find((b) => b.type === "tool" && (b.tool.status === "in_progress" || b.tool.status === "pending"));
    const target = runningTool ?? leadingProcesses[leadingProcesses.length - 1]!;
    return summarizeProcessStep(target, isProcessStreaming);
  }, [leadingProcesses, isProcessStreaming, locale]);

  function handleCopyReply() {
    if (!plainReplyText) return;
    void navigator.clipboard?.writeText(plainReplyText).then(() => {
      setCopiedReply(true);
      setTimeout(() => setCopiedReply(false), 1500);
    });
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
          {isWarn ? <AlertTriangle size={13} /> : <Info size={13} />}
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
            {elapsedLabel ? ` (${elapsedLabel})` : ""}
          </span>
        </div>
      ) : (
        <div className="tl-blocks">
          {foldLeadingProcesses && (
            <div className="tl-process-summary" data-streaming={isProcessStreaming ? "true" : undefined}>
              <button
                type="button"
                className="tl-process-toggle"
                data-open={processGroupOpen ? "true" : undefined}
                aria-expanded={processGroupOpen}
                title={processGroupOpen ? tr("cm.tl.collapseProcess") : tr("cm.tl.expandProcess")}
                onClick={() => setProcessGroupOpen((v) => !v)}
              >
                {isProcessStreaming && (
                  <span className="tl-process-leading" aria-hidden="true">
                    <Loader2 size={13} className="spin" />
                  </span>
                )}
                <span className="tl-process-label">
                  {isProcessStreaming
                    ? tr("cm.tl.processStreamingSteps", { count: leadingProcesses.length })
                    : processToolCount > 0
                      ? tr("cm.tl.processDoneWithTools", {
                          steps: leadingProcesses.length,
                          tools: processToolCount,
                        })
                      : tr("cm.tl.processDoneSteps", { steps: leadingProcesses.length })}
                </span>
                {!processGroupOpen && rollingStepPreview && (
                  <>
                    <span className="tl-disc-sep" aria-hidden="true" />
                    <span
                      className={`tl-process-rolling${isProcessStreaming ? " is-streaming" : ""}`}
                      title={rollingStepPreview}
                    >
                      {rollingStepPreview}
                    </span>
                  </>
                )}
                {isProcessStreaming && elapsedLabel && (
                  <span className="tl-process-elapsed">{elapsedLabel}</span>
                )}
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
            {elapsedLabel ? ` ${elapsedLabel}` : ""}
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
                  {onOpenInSpace && (
                    <div className="tl-outcome-actions">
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
                    </div>
                  )}
                </div>
              </div>
            ))}
          </div>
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

      {!isStreaming && (plainReplyText || onRegenerate || onExportToSpace) && (
        <div className="msg-actions-bar">
          {plainReplyText && (
            <button
              type="button"
              className="msg-icon-action"
              title={copiedReply ? tr("cm.common.copied") : tr("cm.tl.copyFullReply")}
              aria-label={copiedReply ? tr("cm.common.copied") : tr("cm.tl.copyFullReply")}
              onClick={handleCopyReply}
            >
              {copiedReply ? <Check size={15} /> : <Copy size={15} />}
            </button>
          )}
          {plainReplyText && onExportToSpace && (
            <button
              type="button"
              className="msg-icon-action"
              title={tr("cm.tl.saveSpaceMdTitle")}
              aria-label={tr("cm.tl.saveDocAria")}
              onClick={onExportToSpace}
            >
              <FileDown size={15} />
            </button>
          )}
          {plainReplyText && onDistillToLoom && (
            <button
              type="button"
              className="msg-icon-action"
              title={tr("cm.tl.saveLoomiTitle")}
              aria-label={tr("cm.tl.saveLoomiAria")}
              onClick={onDistillToLoom}
            >
              <LoomGraphIcon size={15} strokeWidth={1.75} />
            </button>
          )}
          {plainReplyText && onCreateTodo && (
            <span className="vl-msg-todo-anchor">
              <button
                type="button"
                className="msg-icon-action"
                title={tr("cm.tl.createTodoTitle")}
                aria-label={tr("cm.tl.createTodoAria")}
                aria-haspopup="menu"
                aria-expanded={todoPickerOpen}
                onClick={() => setTodoPickerOpen((v) => !v)}
              >
                <CheckSquare size={15} />
              </button>
              {todoPickerOpen && (
                <span
                  className="vl-msg-todo-popover"
                  role="menu"
                  aria-label={tr("cm.tl.selectTodoDomainAria")}
                >
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setTodoPickerOpen(false);
                      onCreateTodo("work");
                    }}
                  >
                    {tr("cm.tl.workTodo")}
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setTodoPickerOpen(false);
                      onCreateTodo("personal");
                    }}
                  >
                    {tr("cm.tl.personalTodo")}
                  </button>
                </span>
              )}
            </span>
          )}
          {onForkFromMessage && (
            <button
              type="button"
              className="msg-icon-action"
              title={tr("cm.tl.forkTitle")}
              aria-label={tr("cm.tl.forkAria")}
              onClick={onForkFromMessage}
            >
              <GitFork size={15} />
            </button>
          )}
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

          <span className="msg-end-info">
            <span>{providerLabel}</span>
            {usage && usage.size > 0 && (
              <span title={tr("cm.tl.contextUsageTitle", { used: usage.used, size: usage.size })}>
                {formatTokenCount(usage.used)} / {formatTokenCount(usage.size)}
              </span>
            )}
          </span>
        </div>
      )}
    </div>
  );
}
