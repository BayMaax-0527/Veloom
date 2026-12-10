import React, { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  Check,
  CheckSquare,
  ChevronDown,
  Copy,
  Download,
  FileDown,
  GitFork,
  Info,
  Layers,
  Maximize2,
  RotateCcw,
} from "lucide-react";
import type {
  TimelineBlock,
  TurnStage,
  UsageInfo,
} from "../../../shared/src/Types.js";
import { MarkdownView } from "./MarkdownView.js";
import {
  CompactionBlockView,
  DeliverableIcon,
  LoomRecallBlockView,
  PlanBlockView,
  ThoughtBlockView,
  ToolBlockView,
  extractDeliverables,
  formatTokenCount,
} from "./MessageTimelineItems.js";

interface MessageTimelineProps {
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
  onPreviewArtifact?: (lang: "html" | "svg", code: string) => void;
  onPreviewImage?: (img: { src: string; alt: string }) => void;
  onRegenerate?: () => void;
  onForkFromMessage?: () => void;
  onExportToSpace?: () => void;
  onDistillToLoom?: () => void;
  onOpenLoomDoc?: (docId: string) => void;
  onCreateTodo?: (domainScope: "work" | "personal") => void;
}

function isProcessBlock(block: TimelineBlock): boolean {
  return block.type === "thought" || block.type === "tool" || block.type === "compaction";
}

export function MessageTimeline({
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
  onForkFromMessage,
  onExportToSpace,
  onDistillToLoom,
  onOpenLoomDoc,
  onCreateTodo,
}: MessageTimelineProps) {
  const [elapsedMs, setElapsedMs] = useState(0);
  const [copiedReply, setCopiedReply] = useState(false);
  const [todoPickerOpen, setTodoPickerOpen] = useState(false);
  const [savedImgBlockIds, setSavedImgBlockIds] = useState<Record<string, string>>({});
  const [processGroupOpen, setProcessGroupOpen] = useState(false);
  const [showAllDeliverables, setShowAllDeliverables] = useState(false);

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

  // Split leading process blocks from final response blocks to support DSH TurnProcessNodeView folding
  // when a finished turn ran >= 4 steps (keeping 1-3 steps directly visible as ultra-light 24px rows).
  const { leadingProcesses, trailingBlocks, foldLeadingProcesses } = useMemo(() => {
    const firstTextIdx = blocks.findIndex((b) => b.type === "text");
    if (isStreaming || firstTextIdx < 4) {
      return { leadingProcesses: [] as TimelineBlock[], trailingBlocks: blocks, foldLeadingProcesses: false };
    }
    const prefix = blocks.slice(0, firstTextIdx);
    if (!prefix.every(isProcessBlock)) {
      return { leadingProcesses: [] as TimelineBlock[], trailingBlocks: blocks, foldLeadingProcesses: false };
    }
    return {
      leadingProcesses: prefix,
      trailingBlocks: blocks.slice(firstTextIdx),
      foldLeadingProcesses: true,
    };
  }, [blocks, isStreaming]);

  const processToolCount = useMemo(
    () => leadingProcesses.filter((b) => b.type === "tool").length,
    [leadingProcesses]
  );

  function handleCopyReply() {
    if (!plainReplyText) return;
    void navigator.clipboard?.writeText(plainReplyText).then(() => {
      setCopiedReply(true);
      setTimeout(() => setCopiedReply(false), 1500);
    });
  }

  function renderSingleBlock(block: TimelineBlock, isLast: boolean) {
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
      const src = block.dataBase64
        ? `data:${block.mimeType || "image/png"};base64,${block.dataBase64}`
        : block.url || "";
      if (!src) return null;
      const alt = block.alt || "AI 生成图片";
      const savedRel = savedImgBlockIds[block.id];
      return (
        <div className="tl-image-card" key={block.id}>
          <button
            type="button"
            className="tl-image-preview-btn"
            title="点击查看大图"
            onClick={() => onPreviewImage?.({ src, alt })}
          >
            <img src={src} alt={alt} />
          </button>
          <div className="tl-image-actions">
            <span>{savedRel ? `已存入 ${savedRel}` : alt}</span>
            <div className="tl-image-actions-btns">
              {projectRoot && block.dataBase64 && (
                <button
                  type="button"
                  className="btn-ghost btn-sm"
                  onClick={() => {
                    const ext = block.mimeType?.includes("jpeg") ? "jpg" : block.mimeType?.includes("webp") ? "webp" : "png";
                    void window.veloom.files
                      .saveImageAsset({
                        projectRoot,
                        fileName: `chat-image-${Date.now()}.${ext}`,
                        mimeType: block.mimeType || "image/png",
                        dataBase64: block.dataBase64!,
                      })
                      .then((res) => {
                        setSavedImgBlockIds((prev) => ({ ...prev, [block.id]: res.relativePath }));
                      })
                      .catch(() => {});
                  }}
                >
                  <Download size={12} />
                  {savedRel ? "再次保存" : "存入空间"}
                </button>
              )}
            </div>
          </div>
        </div>
      );
    }

    return (
      <div className="msg-body" key={block.id} data-chat-part="response">
        <MarkdownView
          content={block.text}
          trailingCursor={Boolean(isStreaming && isLast)}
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
            <div className="tl-process-summary">
              <button
                type="button"
                className="tl-process-toggle"
                data-open={processGroupOpen ? "true" : undefined}
                aria-expanded={processGroupOpen}
                onClick={() => setProcessGroupOpen((v) => !v)}
              >
                <span className="tl-process-label">
                  已完成 {leadingProcesses.length} 步过程
                  {processToolCount > 0 ? `（含 ${processToolCount} 次工具调用）` : ""}
                </span>
                <ChevronDown size={14} className="tl-process-chevron" />
              </button>
              {processGroupOpen && (
                <div className="tl-process-list">
                  {leadingProcesses.map((b) => renderSingleBlock(b, false))}
                </div>
              )}
            </div>
          )}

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
      )}

      {isStreaming && blocks.length > 0 && (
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
          <div className="tl-outcome-grid" data-single={visibleDeliverables.length === 1 ? "true" : undefined}>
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
              <span>
                {showAllDeliverables ? "收起部分文件" : `展开全部 ${deliverables.length} 个文件`}
              </span>
              {showAllDeliverables ? <ChevronDown size={13} style={{ transform: "rotate(180deg)" }} /> : <ChevronDown size={13} />}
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
              title="提炼关键结论并沉淀到个人脉络"
              aria-label="沉淀到脉络"
              onClick={onDistillToLoom}
            >
              <Layers size={15} />
            </button>
          )}
          {plainReplyText && onCreateTodo && (
            <span className="vl-msg-todo-anchor">
              <button
                type="button"
                className="msg-icon-action"
                title="将此回复转为待办（可选工作/个人）"
                aria-label="转为待办"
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
