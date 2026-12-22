import type { SurfaceBridge } from "./surface/SurfaceSession.js";
import type { PreviewArtifact } from "./RightWorkbenchTypes.js";
import { computeQuoteVersionDigest } from "@veloom/shared/SelectionQuote.js";
import { useEffect, useMemo, useState } from "react";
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
      return snippet || "正在思考…";
    }
    case "tool": {
      const action = formatToolActionLabel(block.tool.kind, block.tool.status);
      return block.tool.title ? `${action} · ${block.tool.title}` : action;
    }
    case "text": {
      const snippet = extractThoughtPreview(block.text, preferLatestLine);
      return snippet || "正在输出中间过程…";
    }
    case "plan":
      return "更新执行计划";
    case "compaction":
      return block.status === "in_progress" ? "正在压缩会话上下文…" : "已完成上下文压缩";
    case "loom_recall":
      return `参考了 ${block.hits.length} 篇脉络`;
    case "notice":
      return block.title;
    case "image":
      return block.alt || "生成图片";
    case "web_grounding":
      return block.grounding.citations.length > 0
        ? `已检索 ${block.grounding.citations.length} 条网页来源`
        : "网页检索状态";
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

  const deliverables = useMemo(
    () => (isStreaming ? [] : extractDeliverables(blocks, projectRoot)),
    [blocks, isStreaming, projectRoot]
  );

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
    if (!leadingProcesses.length) return "";
    const runningTool = [...leadingProcesses]
      .reverse()
      .find((b) => b.type === "tool" && (b.tool.status === "in_progress" || b.tool.status === "pending"));
    const target = runningTool ?? leadingProcesses[leadingProcesses.length - 1]!;
    return summarizeProcessStep(target, isProcessStreaming);
  }, [leadingProcesses, isProcessStreaming]);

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
            {providerLabel} · {stageLabel || "正在思考并生成回复…"}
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
                title={processGroupOpen ? "收起思考与执行过程" : "展开思考与执行过程"}
                onClick={() => setProcessGroupOpen((v) => !v)}
              >
                {isProcessStreaming && (
                  <span className="tl-process-leading" aria-hidden="true">
                    <Loader2 size={13} className="spin" />
                  </span>
                )}
                <span className="tl-process-label">
                  {isProcessStreaming
                    ? `思考与执行 · ${leadingProcesses.length} 步`
                    : `已完成 ${leadingProcesses.length} 步过程${
                        processToolCount > 0 ? `（含 ${processToolCount} 次工具调用）` : ""
                      }`}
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
            {stageLabel ? ` · ${stageLabel}` : " · 生成中…"}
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
                  title={`点击在右侧打开：${item.path}`}
                  aria-label={`打开 ${item.name}`}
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
                      <span className="tl-outcome-hover-hint">点击在右侧预览</span>
                    </span>
                  </div>
                  {onOpenInSpace && (
                    <div className="tl-outcome-actions">
                      <button
                        type="button"
                        className="tl-outcome-icon-btn"
                        title="在空间全屏打开"
                        aria-label={`在空间全屏打开 ${item.name}`}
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
              <span>{showAllDeliverables ? "收起部分文件" : `展开全部 ${deliverables.length} 个文件`}</span>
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
              title={copiedReply ? "已复制" : "复制全文"}
              aria-label={copiedReply ? "已复制" : "复制全文"}
              onClick={handleCopyReply}
            >
              {copiedReply ? <Check size={15} /> : <Copy size={15} />}
            </button>
          )}
          {plainReplyText && onExportToSpace && (
            <button
              type="button"
              className="msg-icon-action"
              title="存为空间 Markdown 文档"
              aria-label="存为文档"
              onClick={onExportToSpace}
            >
              <FileDown size={15} />
            </button>
          )}
          {plainReplyText && onDistillToLoom && (
            <button
              type="button"
              className="msg-icon-action"
              title="将这条回复存入 Loomi 记录"
              aria-label="存入 Loomi 记录"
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
                title="将此回复转为待办（可选工作/个人）"
                aria-label="转为待办"
                aria-haspopup="menu"
                aria-expanded={todoPickerOpen}
                onClick={() => setTodoPickerOpen((v) => !v)}
              >
                <CheckSquare size={15} />
              </button>
              {todoPickerOpen && (
                <span className="vl-msg-todo-popover" role="menu" aria-label="选择待办归属">
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setTodoPickerOpen(false);
                      onCreateTodo("work");
                    }}
                  >
                    工作待办
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setTodoPickerOpen(false);
                      onCreateTodo("personal");
                    }}
                  >
                    个人待办
                  </button>
                </span>
              )}
            </span>
          )}
          {onForkFromMessage && (
            <button
              type="button"
              className="msg-icon-action"
              title="从此节点分支新建对话"
              aria-label="分支新建对话"
              onClick={onForkFromMessage}
            >
              <GitFork size={15} />
            </button>
          )}
          {onRegenerate && (
            <button
              type="button"
              className="msg-icon-action"
              title="重新生成"
              aria-label="重新生成"
              onClick={onRegenerate}
            >
              <RotateCcw size={15} />
            </button>
          )}
          {retryModelSlot}

          <span className="msg-end-info">
            <span>{providerLabel}</span>
            {usage && usage.size > 0 && (
              <span title={`上下文占用 ${usage.used} / ${usage.size} tokens`}>
                {formatTokenCount(usage.used)} / {formatTokenCount(usage.size)}
              </span>
            )}
          </span>
        </div>
      )}
    </div>
  );
}
