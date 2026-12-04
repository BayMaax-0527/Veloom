import React, { useEffect, useMemo, useState } from "react";
import {
  AlertCircle,
  AlertTriangle,
  Brain,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  Copy,
  ExternalLink,
  FileCode2,
  FileDiff,
  FileDown,
  FileSpreadsheet,
  FileText,
  GitBranch,
  Globe,
  Info,
  Layers,
  ListChecks,
  Loader2,
  Maximize2,
  Minimize2,
  Pencil,
  RotateCcw,
  Search,
  Sparkles,
  Terminal,
  Trash2,
  Wrench,
} from "lucide-react";
import type {
  TimelineBlock,
  ToolCallDiffPreview,
  ToolCallItem,
  TurnStage,
  UsageInfo,
} from "../../../shared/src/types.js";
import { MarkdownView } from "./MarkdownView.js";

interface MessageTimelineProps {
  blocks: TimelineBlock[];
  providerLabel: string;
  isStreaming?: boolean;
  stage?: TurnStage | null;
  stageLabel?: string;
  startedAt?: number | null;
  usage?: UsageInfo | null;
  projectRoot?: string | null;
  onOpenLocalFile?: (filePath: string, line?: number) => void;
  onOpenWebUrl?: (url: string) => void;
  onOpenInSpace?: (filePath: string) => void;
  onPreviewArtifact?: (lang: "html" | "svg", code: string) => void;
  onRegenerate?: () => void;
  onExportToSpace?: () => void;
  onDistillToLoom?: () => void;
}

interface DeliverableFileItem {
  path: string;
  name: string;
  relPath: string;
  badge: string;
  ext: string;
}

function formatRelPath(fullPath: string, projectRoot?: string | null): string {
  if (!fullPath) return "";
  if (projectRoot) {
    const normalizedRoot = projectRoot.endsWith("/") ? projectRoot : `${projectRoot}/`;
    if (fullPath.startsWith(normalizedRoot)) {
      return fullPath.slice(normalizedRoot.length);
    }
  }
  const parts = fullPath.split("/").filter(Boolean);
  return parts.length <= 2 ? fullPath : parts.slice(-2).join("/");
}

function getFileBaseName(fullPath: string): string {
  const cleaned = fullPath.replace(/\/+$/, "");
  const idx = cleaned.lastIndexOf("/");
  return idx >= 0 ? cleaned.slice(idx + 1) : cleaned;
}

function getFileExt(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot).toLowerCase() : "";
}

function formatTokenCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function formatStatusLabel(status: string): string {
  if (status === "completed") return "已完成";
  if (status === "failed") return "失败";
  if (status === "pending") return "等待中";
  return "执行中";
}

function countDiffLines(diffs: ToolCallDiffPreview[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const d of diffs) {
    if (d.oldText) {
      removed += d.oldText.split("\n").length;
    }
    if (d.newText) {
      added += d.newText.split("\n").length;
    }
  }
  return { added, removed };
}

function extractDeliverables(blocks: TimelineBlock[], projectRoot?: string | null): DeliverableFileItem[] {
  const map = new Map<string, DeliverableFileItem>();
  const normalizedRoot = projectRoot
    ? projectRoot.endsWith("/")
      ? projectRoot
      : `${projectRoot}/`
    : null;

  const isInsideWorkspace = (p: string): boolean => {
    if (!p || !p.startsWith("/")) return false;
    if (!normalizedRoot) return true;
    return p.startsWith(normalizedRoot);
  };

  const register = (rawPath: string, badge: string) => {
    const clean = rawPath.split("#")[0].trim();
    if (!clean || !isInsideWorkspace(clean)) return;
    const name = getFileBaseName(clean);
    if (!name || name.startsWith(".")) return;
    const existing = map.get(clean);
    if (existing) {
      // Prioritize stronger action badges
      if (existing.badge === "文档引用" && badge !== "文档引用") {
        existing.badge = badge;
      }
      return;
    }
    map.set(clean, {
      path: clean,
      name,
      relPath: formatRelPath(clean, projectRoot),
      badge,
      ext: getFileExt(name),
    });
  };

  for (const block of blocks) {
    if (block.type === "tool") {
      const { tool } = block;
      const isEditKind =
        tool.kind === "edit" ||
        tool.kind === "move" ||
        Boolean(tool.diffs && tool.diffs.length > 0) ||
        /write|create|edit|propose_edit/i.test(tool.name || tool.title);

      if (tool.diffs && tool.diffs.length > 0) {
        for (const diff of tool.diffs) {
          register(diff.path, diff.oldText ? "已修改" : "已新建");
        }
      }
      if (isEditKind && tool.locations && tool.locations.length > 0) {
        for (const loc of tool.locations) {
          register(loc.path, "已变更");
        }
      }
    } else if (block.type === "text" && block.text) {
      const regex = /file:\/\/(\/[^\s)\]"'>]+)/g;
      let match: RegExpExecArray | null = null;
      while ((match = regex.exec(block.text)) !== null) {
        try {
          const decoded = decodeURIComponent(match[1]);
          register(decoded, "文档引用");
        } catch {
          register(match[1], "文档引用");
        }
      }
    }
  }

  return Array.from(map.values()).slice(0, 8);
}

function DeliverableIcon({ ext, name }: { ext: string; name?: string }) {
  const lower = (name ?? "").toLowerCase();
  if (
    ext === ".vmap" ||
    lower.endsWith(".mindmap.json") ||
    lower.endsWith(".vmap.json") ||
    lower.endsWith(".mm.json")
  ) {
    return <GitBranch size={15} />;
  }
  if (ext === ".xlsx" || ext === ".xls" || ext === ".csv") return <FileSpreadsheet size={15} />;
  if ([".ts", ".tsx", ".js", ".jsx", ".json", ".css", ".html", ".py", ".sh"].includes(ext)) {
    return <FileCode2 size={15} />;
  }
  return <FileText size={15} />;
}

function ToolKindIcon({ kind }: { kind: string }) {
  switch (kind) {
    case "read":
      return <FileText size={13} />;
    case "edit":
    case "move":
      return <Pencil size={13} />;
    case "delete":
      return <Trash2 size={13} />;
    case "execute":
      return <Terminal size={13} />;
    case "search":
      return <Search size={13} />;
    case "fetch":
      return <Globe size={13} />;
    case "think":
      return <Sparkles size={13} />;
    default:
      return <Wrench size={13} />;
  }
}

function ThoughtBlockView({
  text,
  isActiveTrailing,
}: {
  text: string;
  isActiveTrailing: boolean;
}) {
  const [userExpanded, setUserExpanded] = useState<boolean | null>(null);
  const expanded = userExpanded !== null ? userExpanded : isActiveTrailing;

  return (
    <div className={`tl-thought ${isActiveTrailing ? "active" : ""}`}>
      <button
        type="button"
        className="tl-thought-toggle"
        onClick={() => setUserExpanded(!expanded)}
      >
        <span className="tl-thought-left">
          {isActiveTrailing ? <Loader2 size={13} className="spin" /> : <Brain size={13} />}
          <span>{isActiveTrailing ? `思考中…（${text.length} 字）` : `思考过程（${text.length} 字）`}</span>
        </span>
        {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
      </button>
      {expanded && (
        <div className="tl-thought-body">
          {text}
          {isActiveTrailing && <span className="stream-caret" aria-hidden="true" />}
        </div>
      )}
    </div>
  );
}

function EditDiffCardView({
  tool,
  projectRoot,
  onOpenLocalFile,
}: {
  tool: ToolCallItem;
  projectRoot?: string | null;
  onOpenLocalFile?: (filePath: string, line?: number) => void;
}) {
  const diffs = tool.diffs ?? [];
  const lineStats = useMemo(() => countDiffLines(diffs), [diffs]);
  const primaryPath = diffs[0]?.path || tool.locations?.[0]?.path || "";
  const isCompactDiff = lineStats.added + lineStats.removed > 0 && lineStats.added + lineStats.removed <= 16;
  const [expanded, setExpanded] = useState(isCompactDiff);
  const isRunning = tool.status === "in_progress" || tool.status === "pending";
  const isFailed = tool.status === "failed";
  const hasDetails = Boolean(diffs.length > 0 || tool.outputPreview || tool.inputPreview);

  return (
    <div className="tl-edit-card" data-status={tool.status}>
      <div className="tl-edit-card-head">
        <button
          type="button"
          className="tl-edit-card-main"
          disabled={!hasDetails}
          onClick={() => hasDetails && setExpanded((v) => !v)}
        >
          <span className="tl-edit-card-icon">
            {isRunning ? (
              <Loader2 size={14} className="spin" />
            ) : isFailed ? (
              <AlertCircle size={14} />
            ) : (
              <FileDiff size={14} />
            )}
          </span>
          <span className="tl-edit-card-titles">
            <span className="tl-edit-card-name">
              {primaryPath ? getFileBaseName(primaryPath) : tool.title}
            </span>
            <span className="tl-edit-card-path">
              {primaryPath ? formatRelPath(primaryPath, projectRoot) : tool.kind}
            </span>
          </span>
        </button>

        <div className="tl-edit-card-right">
          {diffs.length > 0 && (
            <span className="tl-edit-stats">
              {lineStats.added > 0 && <span className="tl-stat-add">+{lineStats.added}</span>}
              {lineStats.removed > 0 && <span className="tl-stat-del">-{lineStats.removed}</span>}
            </span>
          )}
          <span className="tl-edit-status">{formatStatusLabel(tool.status)}</span>
          {primaryPath && onOpenLocalFile && (
            <button
              type="button"
              className="tl-edit-open-btn"
              title={`在右侧打开：${primaryPath}`}
              onClick={() => onOpenLocalFile(primaryPath)}
            >
              <ExternalLink size={12} />
              <span>查看</span>
            </button>
          )}
          {hasDetails && (
            <button
              type="button"
              className="tl-edit-expand-btn"
              onClick={() => setExpanded((v) => !v)}
              aria-label="展开变更细节"
            >
              {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            </button>
          )}
        </div>
      </div>

      {expanded && hasDetails && (
        <div className="tl-edit-card-body">
          {diffs.length > 0 ? (
            diffs.map((diff, idx) => (
              <div className="tl-diff-block" key={`${diff.path}-${idx}`}>
                {diffs.length > 1 && (
                  <div className="tl-diff-path">{formatRelPath(diff.path, projectRoot)}</div>
                )}
                {diff.oldText ? <pre className="tl-tool-pre tl-diff-old">- {diff.oldText}</pre> : null}
                <pre className="tl-tool-pre tl-diff-new">+ {diff.newText}</pre>
              </div>
            ))
          ) : (
            <>
              {tool.inputPreview && <pre className="tl-tool-pre">{tool.inputPreview}</pre>}
              {tool.outputPreview && <pre className="tl-tool-pre">{tool.outputPreview}</pre>}
            </>
          )}
        </div>
      )}
    </div>
  );
}

function ToolBlockView({
  tool,
  projectRoot,
  onOpenLocalFile,
}: {
  tool: ToolCallItem;
  projectRoot?: string | null;
  onOpenLocalFile?: (filePath: string, line?: number) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const isEditCard =
    Boolean(tool.diffs && tool.diffs.length > 0) ||
    ((tool.kind === "edit" || tool.kind === "move" || tool.kind === "delete") &&
      Boolean(tool.locations && tool.locations.length > 0));

  if (isEditCard) {
    return (
      <EditDiffCardView
        tool={tool}
        projectRoot={projectRoot}
        onOpenLocalFile={onOpenLocalFile}
      />
    );
  }

  const hasDetails = Boolean(
    tool.inputPreview || tool.outputPreview || (tool.diffs && tool.diffs.length > 0)
  );
  const isRunning = tool.status === "in_progress" || tool.status === "pending";
  const isFailed = tool.status === "failed";

  return (
    <div className="tl-tool" data-status={tool.status}>
      <button
        type="button"
        className="tl-tool-head"
        disabled={!hasDetails}
        onClick={() => hasDetails && setExpanded((v) => !v)}
      >
        <span className="tl-tool-status-icon">
          {isRunning ? (
            <Loader2 size={13} className="spin" />
          ) : isFailed ? (
            <AlertCircle size={13} />
          ) : (
            <Check size={13} />
          )}
        </span>
        <span className="tl-tool-kind-icon">
          <ToolKindIcon kind={tool.kind} />
        </span>
        <span className="tl-tool-title">{tool.title}</span>

        {tool.locations && tool.locations.length > 0 && (
          <span className="tl-tool-locs">
            {tool.locations.slice(0, 2).map((loc, idx) => (
              <span
                className={`tl-tool-loc ${onOpenLocalFile ? "clickable" : ""}`}
                key={`${loc.path}-${idx}`}
                title={`点击在右侧预览：${loc.path}`}
                onClick={(e) => {
                  if (!onOpenLocalFile) return;
                  e.stopPropagation();
                  onOpenLocalFile(loc.path, loc.line ?? undefined);
                }}
              >
                {formatRelPath(loc.path, projectRoot)}
                {loc.line ? `:${loc.line}` : ""}
              </span>
            ))}
            {tool.locations.length > 2 && (
              <span className="tl-tool-loc">+{tool.locations.length - 2}</span>
            )}
          </span>
        )}

        <span className="tl-tool-right">
          <span className="tl-tool-state">{formatStatusLabel(tool.status)}</span>
          {hasDetails && (expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />)}
        </span>
      </button>

      {expanded && hasDetails && (
        <div className="tl-tool-details">
          {tool.inputPreview && (
            <div className="tl-tool-section">
              <div className="tl-tool-section-label">调用参数</div>
              <pre className="tl-tool-pre">{tool.inputPreview}</pre>
            </div>
          )}

          {tool.outputPreview && (
            <div className="tl-tool-section">
              <div className="tl-tool-section-label">返回输出</div>
              <pre className="tl-tool-pre">{tool.outputPreview}</pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function PlanBlockView({
  block,
  projectRoot,
}: {
  block: Extract<TimelineBlock, { type: "plan" }>;
  projectRoot?: string | null;
}) {
  if (block.format === "markdown") {
    return (
      <div className="tl-plan">
        <div className="tl-plan-head">
          <span className="tl-plan-title">
            <ListChecks size={13} />
            <span>执行计划</span>
          </span>
          {block.path && <span className="tl-tool-loc">{formatRelPath(block.path, projectRoot)}</span>}
        </div>
        <div className="tl-plan-markdown">{block.markdown}</div>
      </div>
    );
  }

  const entries = block.entries ?? [];
  const completedCount = entries.filter((e) => e.status === "completed").length;

  return (
    <div className="tl-plan">
      <div className="tl-plan-head">
        <span className="tl-plan-title">
          <ListChecks size={13} />
          <span>执行计划</span>
        </span>
        <span className="tl-plan-count">
          {completedCount} / {entries.length}
        </span>
      </div>
      <div className="tl-plan-list">
        {entries.map((entry, idx) => (
          <div className="tl-plan-item" data-status={entry.status} key={`${idx}-${entry.content}`}>
            <span className="tl-plan-icon">
              {entry.status === "completed" ? (
                <CheckCircle2 size={13} />
              ) : entry.status === "in_progress" ? (
                <Loader2 size={13} className="spin" />
              ) : (
                <Circle size={13} />
              )}
            </span>
            <span className="tl-plan-text">{entry.content}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

export function MessageTimeline({
  blocks,
  providerLabel,
  isStreaming = false,
  stage = null,
  stageLabel,
  startedAt = null,
  usage = null,
  projectRoot = null,
  onOpenLocalFile,
  onOpenWebUrl,
  onOpenInSpace,
  onPreviewArtifact,
  onRegenerate,
  onExportToSpace,
  onDistillToLoom,
}: MessageTimelineProps) {
  const [elapsedMs, setElapsedMs] = useState(0);
  const [copiedReply, setCopiedReply] = useState(false);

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

  function handleCopyReply() {
    if (!plainReplyText) return;
    void navigator.clipboard?.writeText(plainReplyText).then(() => {
      setCopiedReply(true);
      setTimeout(() => setCopiedReply(false), 1500);
    });
  }

  return (
    <div className={`msg-assistant frameless ${isStreaming ? "streaming" : ""}`}>
      <div className="msg-header">
        <span className="msg-header-left">
          <span className={isStreaming ? "stream-pulse-dot" : "status-dot ready"} />
          <span className="msg-provider">{providerLabel}</span>
          {isStreaming && stageLabel && (
            <>
              <span className="msg-header-sep">·</span>
              <span className="msg-stage-label" data-stage={stage ?? undefined}>
                {stageLabel}
              </span>
            </>
          )}
        </span>

        <span className="msg-header-right">
          {usage && usage.size > 0 && (
            <span className="msg-usage-pill" title={`上下文占用 ${usage.used} / ${usage.size} tokens`}>
              {formatTokenCount(usage.used)} / {formatTokenCount(usage.size)}
            </span>
          )}
          {isStreaming && elapsedLabel && <span className="msg-elapsed">{elapsedLabel}</span>}
        </span>
      </div>

      {blocks.length === 0 && isStreaming ? (
        <div className="tl-waiting">
          <Loader2 size={13} className="spin" />
          <span>{stageLabel || "正在建立连接并等待模型输出…"}</span>
        </div>
      ) : (
        <div className="tl-blocks">
          {blocks.map((block, index) => {
            const isLast = index === blocks.length - 1;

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
              const running = block.status === "in_progress";
              return (
                <div className="tl-compaction" key={block.id}>
                  <div className="tl-compaction-head">
                    {running ? <Loader2 size={13} className="spin" /> : <Minimize2 size={13} />}
                    <span>{running ? "正在压缩会话上下文…" : "已完成上下文压缩"}</span>
                  </div>
                  {block.summary && <div className="tl-compaction-summary">{block.summary}</div>}
                  {block.error && <div className="tl-compaction-error">{block.error}</div>}
                </div>
              );
            }

            return (
              <div className="msg-body" key={block.id}>
                <MarkdownView
                  content={block.text}
                  trailingCursor={Boolean(isStreaming && isLast)}
                  onOpenLocalFile={onOpenLocalFile}
                  onOpenWebUrl={onOpenWebUrl}
                  onPreviewArtifact={onPreviewArtifact}
                />
              </div>
            );
          })}
        </div>
      )}

      {deliverables.length > 0 && (onOpenLocalFile || onOpenInSpace) && (
        <div className="tl-outcome-section">
          <div className="tl-outcome-section-label">产出与相关文档</div>
          <div className="tl-outcome-grid">
            {deliverables.map((item) => (
              <div className="tl-outcome-card" key={item.path}>
                <button
                  type="button"
                  className="tl-outcome-main"
                  onClick={() => onOpenLocalFile?.(item.path)}
                  title={item.path}
                >
                  <span className="tl-outcome-icon">
                    <DeliverableIcon ext={item.ext} name={item.name} />
                  </span>
                  <span className="tl-outcome-meta">
                    <span className="tl-outcome-name">{item.name}</span>
                    <span className="tl-outcome-path">{item.relPath}</span>
                  </span>
                  <span className="tl-outcome-badge">{item.badge}</span>
                </button>
                <div className="tl-outcome-actions">
                  {onOpenLocalFile && (
                    <button
                      type="button"
                      className="tl-outcome-action-btn"
                      title="在右侧栏打开预览与编辑"
                      onClick={() => onOpenLocalFile(item.path)}
                    >
                      <ExternalLink size={12} />
                      <span>右侧打开</span>
                    </button>
                  )}
                  {onOpenInSpace && (
                    <button
                      type="button"
                      className="tl-outcome-action-btn"
                      title="在空间全屏打开"
                      onClick={() => onOpenInSpace(item.path)}
                    >
                      <Maximize2 size={12} />
                      <span>空间全屏</span>
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {!isStreaming && (plainReplyText || onRegenerate || onExportToSpace) && (
        <div className="msg-actions-bar">
          {plainReplyText && (
            <button type="button" className="msg-action-btn" onClick={handleCopyReply}>
              {copiedReply ? <Check size={12} /> : <Copy size={12} />}
              <span>{copiedReply ? "已复制" : "复制全文"}</span>
            </button>
          )}
          {plainReplyText && onExportToSpace && (
            <button
              type="button"
              className="msg-action-btn"
              title="将本条回复存为空间 Markdown 文档并打开"
              onClick={onExportToSpace}
            >
              <FileDown size={12} />
              <span>存为文档</span>
            </button>
          )}
          {plainReplyText && onDistillToLoom && (
            <button
              type="button"
              className="msg-action-btn"
              title="让 AI 提炼本条回复的关键结论并归并到当前脉络"
              onClick={onDistillToLoom}
            >
              <Layers size={12} />
              <span>沉淀到脉络</span>
            </button>
          )}
          {onRegenerate && (
            <button type="button" className="msg-action-btn" onClick={onRegenerate}>
              <RotateCcw size={12} />
              <span>重新生成</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}
