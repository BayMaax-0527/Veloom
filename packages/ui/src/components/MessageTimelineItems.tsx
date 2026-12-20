import { useMemo, useState } from "react";
import {
  AlertCircle,
  BarChart3,
  Brain,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  Copy,
  FileCode2,
  FileDiff,
  FileSpreadsheet,
  FileText,
  GitBranch,
  Globe,
  ListChecks,
  Loader2,
  Lock,
  Minimize2,
  Pencil,
  Search,
  Sparkles,
  Terminal,
  Trash2,
  Wrench,
} from "lucide-react";
import { ToolImagesGrid } from "./SafeMediaPreview.js";
import type { TimelineBlock, ToolCallDiffPreview, ToolCallItem } from "../../../shared/src/Types.js";

export interface DeliverableFileItem {
  path: string;
  name: string;
  relPath: string;
  badge: string;
  ext: string;
}

export function formatRelPath(fullPath: string, projectRoot?: string | null): string {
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

export function formatTokenCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

export function formatToolActionLabel(kind: string, status: string): string {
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

export function extractThoughtPreview(text: string, preferLatest = false): string {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim().replace(/^[#>*`\-•]+\s*/, ""))
    .filter(Boolean);
  if (!lines.length) return "";
  const chosen = preferLatest ? lines[lines.length - 1]! : lines[0]!;
  return chosen.slice(0, 120);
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

export function extractDeliverables(
  blocks: TimelineBlock[],
  projectRoot?: string | null
): DeliverableFileItem[] {
  const map = new Map<string, DeliverableFileItem>();
  const normalizedRoot = projectRoot ? (projectRoot.endsWith("/") ? projectRoot : `${projectRoot}/`) : null;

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
      const toolLabel = `${tool.name || ""} ${tool.title || ""}`;
      const isGenerate = /generate|create|chart_render/i.test(toolLabel);
      const isEditKind =
        tool.kind === "edit" ||
        tool.kind === "move" ||
        Boolean(tool.diffs && tool.diffs.length > 0) ||
        /write|create|edit|generate|propose_edit|chart_render/i.test(toolLabel);

      if (tool.diffs && tool.diffs.length > 0) {
        for (const diff of tool.diffs) {
          register(diff.path, diff.oldText ? "已修改" : "已新建");
        }
      }
      if (isEditKind && tool.locations && tool.locations.length > 0) {
        for (const loc of tool.locations) {
          register(loc.path, isGenerate ? "已新建" : "已变更");
        }
      } else if (isEditKind && tool.outputPreview) {
        try {
          const parsed = JSON.parse(tool.outputPreview) as { path?: unknown };
          if (typeof parsed?.path === "string" && parsed.path.trim().startsWith("/")) {
            register(parsed.path.trim(), isGenerate ? "已新建" : "已变更");
          }
        } catch {
          const m = /"path"\s*:\s*"(\/[^"]+)"/.exec(tool.outputPreview);
          if (m?.[1]) register(m[1], isGenerate ? "已新建" : "已变更");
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

export function DeliverableIcon({ ext, name }: { ext: string; name?: string }) {
  if (ext === ".vmap" || (name ?? "").toLowerCase().endsWith(".vmap")) {
    return <GitBranch size={18} />;
  }
  if (ext === ".vchart" || (name ?? "").toLowerCase().endsWith(".vchart")) {
    return <BarChart3 size={18} />;
  }
  if (ext === ".xlsx" || ext === ".xlsm" || ext === ".xls" || ext === ".csv" || ext === ".tsv")
    return <FileSpreadsheet size={18} />;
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

/** Single-line rolling ReasoningRow with always-visible lightweight expand/collapse chevron */
export function ThoughtBlockView({ text, isActiveTrailing }: { text: string; isActiveTrailing: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const preview = useMemo(() => extractThoughtPreview(text, isActiveTrailing), [text, isActiveTrailing]);

  return (
    <div
      className={`tl-thought${isActiveTrailing ? " is-active" : ""}${expanded ? " is-expanded" : ""}`}
      data-expanded={expanded ? "true" : undefined}
    >
      <button
        type="button"
        className="tl-disc-row"
        aria-expanded={expanded}
        title={expanded ? "收起思考过程" : "展开思考过程"}
        onClick={() => setExpanded((v) => !v)}
      >
        <span className="tl-disc-leading" aria-hidden="true">
          <span className="tl-disc-icon-idle">
            {isActiveTrailing ? <Loader2 size={14} className="spin" /> : <Brain size={14} />}
          </span>
          <span className="tl-disc-chevron">
            {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          </span>
        </span>
        <span className="tl-disc-title">{isActiveTrailing ? "思考中" : "思考过程"}</span>
        {preview && !expanded && (
          <>
            <span className="tl-disc-sep" aria-hidden="true" />
            <span className={`tl-thought-summary${isActiveTrailing ? " is-streaming" : ""}`}>
              <span className="tl-thought-summary-text">{preview}</span>
            </span>
          </>
        )}
        <ChevronDown
          size={14}
          className="tl-disc-trailing-chevron"
          data-open={expanded ? "true" : undefined}
          aria-hidden="true"
        />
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
  onPreviewImage,
}: {
  tool: ToolCallItem;
  projectRoot?: string | null;
  onOpenLocalFile?: (filePath: string, line?: number) => void;
  onPreviewImage?: (img: { src: string; alt: string }) => void;
}) {
  const diffs = tool.diffs ?? [];
  const toolImages = tool.images ?? [];
  const lineStats = useMemo(() => countDiffLines(diffs), [diffs]);
  const primaryPath = diffs[0]?.path || tool.locations?.[0]?.path || "";
  const isCompactDiff = lineStats.added + lineStats.removed > 0 && lineStats.added + lineStats.removed <= 12;
  const [expanded, setExpanded] = useState(isCompactDiff);
  const isRunning = tool.status === "in_progress" || tool.status === "pending";
  const isFailed = tool.status === "failed";
  const hasDetails = Boolean(
    diffs.length > 0 || tool.outputPreview || tool.inputPreview || toolImages.length > 0
  );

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
          <span className="tl-disc-title">{formatToolActionLabel(tool.kind || "edit", tool.status)}</span>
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
          {toolImages.length > 0 && (
            <button
              type="button"
              className="tl-tool-loc clickable"
              title="点击展开或收起工具截图"
              onClick={() => setExpanded((v) => !v)}
            >
              {toolImages.length} 张截图
            </button>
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
            <ToolImagesGrid
              images={toolImages}
              toolTitle={tool.title}
              projectRoot={projectRoot}
              onPreviewImage={onPreviewImage}
            />
          </div>
        </div>
      )}
    </div>
  );
}

/** DSH-aligned frameless DisclosureRow + TerminalBlock expansion for tool calls */
export function ToolBlockView({
  tool,
  projectRoot,
  onOpenLocalFile,
  onPreviewImage,
}: {
  tool: ToolCallItem;
  projectRoot?: string | null;
  onOpenLocalFile?: (filePath: string, line?: number) => void;
  onPreviewImage?: (img: { src: string; alt: string }) => void;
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
        onPreviewImage={onPreviewImage}
      />
    );
  }

  const toolImages = tool.images ?? [];
  const hasDetails = Boolean(
    tool.inputPreview || tool.outputPreview || (tool.diffs && tool.diffs.length > 0) || toolImages.length > 0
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
              {tool.locations.length > 2 && <span className="tl-tool-loc">+{tool.locations.length - 2}</span>}
            </span>
          )}
          {toolImages.length > 0 && (
            <button
              type="button"
              className="tl-tool-loc clickable"
              title="点击展开或收起工具中间截图"
              onClick={() => setExpanded((v) => !v)}
            >
              {toolImages.length} 张截图
            </button>
          )}
          {isRunning && <span className="tl-tool-running-dot" aria-label="执行中" />}
          {isFailed && <span className="tl-tool-fail-tag">失败</span>}
        </div>
      </div>

      {expanded && hasDetails && (
        <div className="tl-disc-body">
          <div className="tl-term-card">
            {tool.inputPreview && (
              <div
                className={`tl-term-header${tool.outputPreview || toolImages.length > 0 ? " has-body" : ""}`}
              >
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
            <ToolImagesGrid
              images={toolImages}
              toolTitle={tool.title}
              projectRoot={projectRoot}
              onPreviewImage={onPreviewImage}
            />
          </div>
        </div>
      )}
    </div>
  );
}

export function PlanBlockView({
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

export function CompactionBlockView({ block }: { block: Extract<TimelineBlock, { type: "compaction" }> }) {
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
        <span className="tl-disc-title">{running ? "正在压缩会话上下文…" : "已完成上下文压缩"}</span>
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

export function LoomRecallBlockView({
  block,
  onOpenLoomDoc,
}: {
  block: Extract<TimelineBlock, { type: "loom_recall" }>;
  onOpenLoomDoc?: (docId: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const hitCount = block.hits.length;
  const clueCount = block.linkedClues.length;
  if (hitCount === 0 && clueCount === 0) return null;

  const previewTitles = block.hits
    .slice(0, 2)
    .map((h) => `《${h.title}》`)
    .join("、");

  return (
    <div className="tl-loom-recall">
      <button
        type="button"
        className="tl-disc-row"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
      >
        <span className="tl-disc-leading" aria-hidden="true">
          <span className="tl-disc-icon-idle">
            <Sparkles size={13} />
          </span>
          <span className="tl-disc-chevron">
            {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          </span>
        </span>
        <span className="tl-disc-title">
          参考了 {hitCount} 篇脉络{clueCount > 0 ? ` · ${clueCount} 条关联线索` : ""}
        </span>
        {previewTitles && !expanded && (
          <>
            <span className="tl-disc-sep" aria-hidden="true" />
            <span className="tl-disc-detail">{previewTitles}</span>
          </>
        )}
      </button>
      {expanded && (
        <div className="tl-loom-recall-body">
          <div className="tl-loom-recall-chips">
            {block.hits.map((hit) => (
              <button
                key={hit.docId}
                type="button"
                className="tl-loom-recall-chip"
                onClick={() => onOpenLoomDoc?.(hit.docId)}
                title={`打开脉络文档《${hit.title}》`}
              >
                {hit.confidential && <Lock size={11} aria-label="高敏" />}
                <span>《{hit.title}》</span>
              </button>
            ))}
          </div>
          {block.linkedClues.length > 0 && (
            <div className="tl-loom-recall-clues">
              {block.linkedClues.map((clue) => (
                <button
                  key={`${clue.docId}:${clue.linkLabel}`}
                  type="button"
                  className="tl-loom-recall-clue"
                  onClick={() => onOpenLoomDoc?.(clue.docId)}
                  title={`打开关联线索文档《${clue.title}》`}
                >
                  <span>
                    ↳ 经《{clue.viaDocTitle}》{clue.linkLabel ? `· ${clue.linkLabel}` : ""} →
                  </span>
                  {clue.confidential && <Lock size={11} aria-label="高敏" />}
                  <strong>《{clue.title}》</strong>
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
