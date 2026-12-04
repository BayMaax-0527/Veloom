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
} from "../../../shared/src/Types.js";
import { MarkdownView } from "./MarkdownView.js";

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

function formatToolActionLabel(kind: string, status: string): string {
  const running = status === "in_progress" || status === "pending";
  switch (kind) {
    case "execute":
      return running ? "正在运行命令" : "运行命令";
    case "read":
      return running ? "正在读取" : "读取文件";
    case "edit":
      return running ? "正在编辑" : "编辑文件";
    case "move":
      return running ? "正在移动" : "移动文件";
    case "delete":
      return running ? "正在删除" : "删除文件";
    case "search":
      return running ? "正在检索" : "搜索内容";
    case "fetch":
      return running ? "正在获取" : "访问网页";
    default:
      return running ? "正在执行" : "调用工具";
  }
}

function extractThoughtSummary(text: string): string {
  const first = text
    .split(/\r?\n/)
    .map((l) => l.trim().replace(/^[#>*`\-•]+\s*/, ""))
    .find(Boolean);
  return first ? first.slice(0, 120) : "";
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

  return Array.from(map.values()).slice(0, 12);
}

function DeliverableIcon({ ext, name }: { ext: string; name?: string }) {
  const lower = (name ?? "").toLowerCase();
  if (
    ext === ".vmap" ||
    lower.endsWith(".mindmap.json") ||
    lower.endsWith(".vmap.json") ||
    lower.endsWith(".mm.json")
  ) {
    return <GitBranch size={18} />;
  }
  if (ext === ".xlsx" || ext === ".xls" || ext === ".csv") return <FileSpreadsheet size={18} />;
  if ([".ts", ".tsx", ".js", ".jsx", ".json", ".css", ".html", ".py", ".sh"].includes(ext)) {
    return <FileCode2 size={18} />;
  }
  return <FileText size={18} />;
}

function ToolKindIcon({ kind }: { kind: string }) {
  switch (kind) {
    case "read":
      return <FileText size={14} />;
    case "edit":
    case "move":
      return <Pencil size={14} />;
    case "delete":
      return <Trash2 size={14} />;
    case "execute":
      return <Terminal size={14} />;
    case "search":
      return <Search size={14} />;
    case "fetch":
      return <Globe size={14} />;
    case "think":
      return <Sparkles size={14} />;
    default:
      return <Wrench size={14} />;
  }
}

/** DSH-aligned frameless 24px ReasoningRow with idle-icon -> hover-chevron swap */
function ThoughtBlockView({
  text,
  isActiveTrailing,
}: {
  text: string;
  isActiveTrailing: boolean;
}) {
  const [userExpanded, setUserExpanded] = useState<boolean | null>(null);
  const expanded = userExpanded !== null ? userExpanded : isActiveTrailing;
  const preview = useMemo(() => extractThoughtSummary(text), [text]);

  return (
    <div
      className={`tl-thought${isActiveTrailing ? " is-active" : ""}${expanded ? " is-expanded" : ""}`}
      data-expanded={expanded ? "true" : undefined}
    >
      <button
        type="button"
        className="tl-disc-row"
        aria-expanded={expanded}
        onClick={() => setUserExpanded(!expanded)}
      >
        <span className="tl-disc-leading" aria-hidden="true">
          <span className="tl-disc-icon-idle">
            {isActiveTrailing ? <Loader2 size={14} className="spin" /> : <Brain size={14} />}
          </span>
          <span className="tl-disc-chevron">
            {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          </span>
        </span>
        <span className="tl-disc-title">
          {isActiveTrailing ? "思考中" : "思考过程"}
        </span>
        {preview && !expanded && (
          <>
            <span className="tl-disc-sep" aria-hidden="true" />
            <span className={`tl-thought-summary${isActiveTrailing ? " is-streaming" : ""}`}>
              <span className="tl-thought-summary-text">{preview}</span>
            </span>
          </>
        )}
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

/** DSH-aligned frameless file-mutation disclosure row + indented DiffBlock */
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
  const isCompactDiff = lineStats.added + lineStats.removed > 0 && lineStats.added + lineStats.removed <= 12;
  const [expanded, setExpanded] = useState(isCompactDiff);
  const isRunning = tool.status === "in_progress" || tool.status === "pending";
  const isFailed = tool.status === "failed";
  const hasDetails = Boolean(diffs.length > 0 || tool.outputPreview || tool.inputPreview);

  return (
    <div className="tl-tool-row-wrap" data-status={tool.status} data-expanded={expanded ? "true" : undefined}>
      <div className="tl-disc-header">
        <button
          type="button"
          className="tl-disc-row"
          disabled={!hasDetails}
          aria-expanded={hasDetails ? expanded : undefined}
          onClick={() => hasDetails && setExpanded((v) => !v)}
        >
          <span className="tl-disc-leading" aria-hidden="true">
            <span className="tl-disc-icon-idle">
              {isRunning ? (
                <Loader2 size={14} className="spin" />
              ) : isFailed ? (
                <AlertCircle size={14} className="tl-status-err" />
              ) : (
                <FileDiff size={14} />
              )}
            </span>
            {hasDetails && (
              <span className="tl-disc-chevron">
                {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              </span>
            )}
          </span>
          <span className="tl-disc-title">
            {formatToolActionLabel(tool.kind || "edit", tool.status)}
          </span>
          <span className="tl-disc-sep" aria-hidden="true" />
          <span className="tl-disc-detail">
            {primaryPath ? formatRelPath(primaryPath, projectRoot) : tool.title}
          </span>
        </button>

        <div className="tl-disc-accessory">
          {diffs.length > 0 && (
            <span className="tl-edit-stats">
              {lineStats.added > 0 && <span className="tl-stat-add">+{lineStats.added}</span>}
              {lineStats.removed > 0 && <span className="tl-stat-del">-{lineStats.removed}</span>}
            </span>
          )}
          {isFailed && <span className="tl-tool-fail-tag">失败</span>}
          {primaryPath && onOpenLocalFile && (
            <button
              type="button"
              className="tl-disc-open-link"
              title={`在右侧打开：${primaryPath}`}
              onClick={() => onOpenLocalFile(primaryPath)}
            >
              打开
            </button>
          )}
        </div>
      </div>

      {expanded && hasDetails && (
        <div className="tl-disc-body">
          <div className="tl-term-card">
            {diffs.length > 0 ? (
              diffs.map((diff, idx) => (
                <div className="tl-diff-block" key={`${diff.path}-${idx}`}>
                  {diffs.length > 1 && (
                    <div className="tl-term-header">
                      <span className="tl-term-cmd">{formatRelPath(diff.path, projectRoot)}</span>
                    </div>
                  )}
                  <div className="tl-diff-lines">
                    {diff.oldText
                      ? diff.oldText.split("\n").map((line, li) => (
                          <div className="tl-diff-line is-del" key={`o-${li}`}>
                            <span className="tl-diff-marker">-</span>
                            <span>{line}</span>
                          </div>
                        ))
                      : null}
                    {diff.newText.split("\n").map((line, li) => (
                      <div className="tl-diff-line is-add" key={`n-${li}`}>
                        <span className="tl-diff-marker">+</span>
                        <span>{line}</span>
                      </div>
                    ))}
                  </div>
                </div>
              ))
            ) : (
              <div className="tl-term-output">
                {tool.inputPreview && <pre className="tl-term-pre">{tool.inputPreview}</pre>}
                {tool.outputPreview && <pre className="tl-term-pre">{tool.outputPreview}</pre>}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/** DSH-aligned frameless DisclosureRow + TerminalBlock expansion for tool calls */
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
  const [copiedCmd, setCopiedCmd] = useState(false);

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
  const actionLabel = formatToolActionLabel(tool.kind, tool.status);

  return (
    <div className="tl-tool-row-wrap" data-status={tool.status} data-expanded={expanded ? "true" : undefined}>
      <div className="tl-disc-header">
        <button
          type="button"
          className="tl-disc-row"
          disabled={!hasDetails}
          aria-expanded={hasDetails ? expanded : undefined}
          onClick={() => hasDetails && setExpanded((v) => !v)}
        >
          <span className="tl-disc-leading" aria-hidden="true">
            <span className="tl-disc-icon-idle">
              {isRunning ? (
                <Loader2 size={14} className="spin" />
              ) : isFailed ? (
                <AlertCircle size={14} className="tl-status-err" />
              ) : (
                <ToolKindIcon kind={tool.kind} />
              )}
            </span>
            {hasDetails && (
              <span className="tl-disc-chevron">
                {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              </span>
            )}
          </span>
          <span className="tl-disc-title">{actionLabel}</span>
          {tool.title && (
            <>
              <span className="tl-disc-sep" aria-hidden="true" />
              <span className={`tl-disc-detail${tool.kind === "execute" ? " is-mono" : ""}`}>
                {tool.title}
              </span>
            </>
          )}
        </button>

        <div className="tl-disc-accessory">
          {tool.locations && tool.locations.length > 0 && (
            <span className="tl-tool-locs">
              {tool.locations.slice(0, 2).map((loc, idx) => (
                <button
                  type="button"
                  className={`tl-tool-loc${onOpenLocalFile ? " clickable" : ""}`}
                  key={`${loc.path}-${idx}`}
                  title={`点击在右侧预览：${loc.path}`}
                  onClick={() => onOpenLocalFile?.(loc.path, loc.line ?? undefined)}
                >
                  {formatRelPath(loc.path, projectRoot)}
                  {loc.line ? `:${loc.line}` : ""}
                </button>
              ))}
              {tool.locations.length > 2 && (
                <span className="tl-tool-loc">+{tool.locations.length - 2}</span>
              )}
            </span>
          )}
          {isRunning && <span className="tl-tool-running-dot" aria-label="执行中" />}
          {isFailed && <span className="tl-tool-fail-tag">失败</span>}
        </div>
      </div>

      {expanded && hasDetails && (
        <div className="tl-disc-body">
          <div className="tl-term-card">
            {tool.inputPreview && (
              <div className={`tl-term-header${tool.outputPreview ? " has-body" : ""}`}>
                <span
                  className={`tl-term-state-dot${isRunning ? " is-running" : isFailed ? " is-error" : " is-done"}`}
                  aria-hidden="true"
                />
                <pre className="tl-term-cmd">{tool.inputPreview}</pre>
                <button
                  type="button"
                  className="tl-term-copy"
                  title="复制命令或参数"
                  onClick={() => {
                    void navigator.clipboard?.writeText(tool.inputPreview || "").then(() => {
                      setCopiedCmd(true);
                      window.setTimeout(() => setCopiedCmd(false), 1400);
                    });
                  }}
                >
                  {copiedCmd ? <Check size={12} /> : <Copy size={12} />}
                </button>
              </div>
            )}
            {tool.outputPreview && (
              <div className="tl-term-output">
                <pre className="tl-term-pre">{tool.outputPreview}</pre>
              </div>
            )}
          </div>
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

function CompactionBlockView({
  block,
}: {
  block: Extract<TimelineBlock, { type: "compaction" }>;
}) {
  const [expanded, setExpanded] = useState(false);
  const running = block.status === "in_progress";
  const hasDetail = Boolean(block.summary || block.error);

  return (
    <div className="tl-compaction-row">
      <button
        type="button"
        className="tl-disc-row"
        disabled={!hasDetail}
        aria-expanded={hasDetail ? expanded : undefined}
        onClick={() => hasDetail && setExpanded((v) => !v)}
      >
        <span className="tl-disc-leading" aria-hidden="true">
          <span className="tl-disc-icon-idle">
            {running ? <Loader2 size={14} className="spin" /> : <Minimize2 size={14} />}
          </span>
          {hasDetail && (
            <span className="tl-disc-chevron">
              {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            </span>
          )}
        </span>
        <span className="tl-disc-title">
          {running ? "正在压缩会话上下文…" : "已完成上下文压缩"}
        </span>
        {block.summary && !expanded && (
          <>
            <span className="tl-disc-sep" aria-hidden="true" />
            <span className="tl-disc-detail">{block.summary}</span>
          </>
        )}
      </button>
      {expanded && hasDetail && (
        <div className="tl-thought-body">
          {block.summary}
          {block.error && <div className="tl-compaction-error">{block.error}</div>}
        </div>
      )}
    </div>
  );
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
  onRegenerate,
  onExportToSpace,
  onDistillToLoom,
}: MessageTimelineProps) {
  const [elapsedMs, setElapsedMs] = useState(0);
  const [copiedReply, setCopiedReply] = useState(false);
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
      return <CompactionBlockView key={block.id} block={block} />;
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
              title="提炼关键结论并沉淀到空间脉络"
              aria-label="沉淀到脉络"
              onClick={onDistillToLoom}
            >
              <Layers size={15} />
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
