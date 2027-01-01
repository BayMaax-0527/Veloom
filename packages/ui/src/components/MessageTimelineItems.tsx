import type { TimelineBlock, ToolCallDiffPreview, ToolCallItem } from "@veloom/shared";
import { type I18nKey, t } from "@veloom/shared/I18n.js";
import {
  fileUrlToWorkspacePath,
  isAbsoluteWorkspacePath,
  isPathWithinRoot,
  workspacePathCompareKey,
} from "@veloom/shared/WorkspacePath.js";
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
import { useMemo, useState } from "react";
import { useT } from "../app/UseLocale.js";
import { ToolImagesGrid } from "./SafeMediaPreview.js";

export interface DeliverableFileItem {
  path: string;
  name: string;
  relPath: string;
  badge: string;
  ext: string;
}

export function formatRelPath(fullPath: string, projectRoot?: string | null): string {
  if (!fullPath) return "";
  const normalizedPath = fullPath.replace(/\\/g, "/");
  if (projectRoot) {
    const cleanRoot = projectRoot.replace(/\\/g, "/").replace(/\/+$/, "");
    const normalizedRoot = `${cleanRoot}/`;
    if (normalizedPath.startsWith(normalizedRoot)) {
      return normalizedPath.slice(normalizedRoot.length);
    }
  }
  const parts = normalizedPath.split("/").filter(Boolean);
  return parts.length <= 2 ? normalizedPath : parts.slice(-2).join("/");
}

function getFileBaseName(fullPath: string): string {
  const cleaned = fullPath.trim().replace(/[\\/]+$/, "");
  if (!cleaned) return "";
  const idx = Math.max(cleaned.lastIndexOf("/"), cleaned.lastIndexOf("\\"));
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

const COMPACT_TS_DAY_MS = 86_400_000;

/**
 * Formats a compact message timestamp relative to `now`:
 * - Within 1 month (< 30 days): `DD,HH:MM`
 * - Over 1 month (< 365 days): `MM-DD,HH:MM`
 * - Over 1 year (>= 365 days): `YY,MM-DD,HH:MM`
 */
export function formatMessageCompactTimestamp(
  createdAt: string | number | Date | null | undefined,
  now: Date = new Date()
): string {
  if (createdAt === null || createdAt === undefined || createdAt === "") return "";
  const date = createdAt instanceof Date ? createdAt : new Date(createdAt);
  const ts = date.getTime();
  if (!Number.isFinite(ts)) return "";
  const pad2 = (n: number) => String(n).padStart(2, "0");
  const yy = pad2(date.getFullYear() % 100);
  const mm = pad2(date.getMonth() + 1);
  const dd = pad2(date.getDate());
  const hh = pad2(date.getHours());
  const mi = pad2(date.getMinutes());
  const diffMs = Math.abs(now.getTime() - ts);
  if (diffMs >= 365 * COMPACT_TS_DAY_MS) {
    return `${yy},${mm}-${dd},${hh}:${mi}`;
  }
  if (diffMs >= 30 * COMPACT_TS_DAY_MS) {
    return `${mm}-${dd},${hh}:${mi}`;
  }
  return `${dd},${hh}:${mi}`;
}

const BUILTIN_TOOL_LABEL_KEYS: Readonly<Record<string, I18nKey>> = {
  veloom_edit_xlsx: "cm.tl.toolName.xlsx",
  veloom_generate_xlsx: "cm.tl.toolName.xlsx",
  veloom_edit_docx: "cm.tl.toolName.docx",
  veloom_generate_docx: "cm.tl.toolName.docx",
  veloom_edit_pptx: "cm.tl.toolName.pptx",
  veloom_generate_pptx: "cm.tl.toolName.pptx",
  veloom_read_document: "cm.tl.toolName.document",
  veloom_read_pdf: "cm.tl.toolName.pdf",
  veloom_edit_pdf: "cm.tl.toolName.pdf",
  veloom_transcribe_audio: "cm.tl.toolName.audioTranscribe",
  veloom_run_python: "cm.tl.toolName.python",
  veloom_browser_navigate: "cm.tl.toolName.browser",
  veloom_browser_snapshot: "cm.tl.toolName.browser",
  veloom_browser_act: "cm.tl.toolName.browser",
  veloom_browser_scroll_wait: "cm.tl.toolName.browser",
  veloom_browser_extract: "cm.tl.toolName.browser",
  veloom_browser_screenshot: "cm.tl.toolName.browser",
  veloom_browser_request_human: "cm.tl.toolName.browser",
  veloom_generate_mindmap: "cm.tl.toolName.mindmap",
  veloom_propose_edit: "cm.tl.toolName.proposal",
  veloom_propose_mindmap_edit: "cm.tl.toolName.mindmap",
  veloom_run_command: "cm.tl.toolName.command",
  read_project_file: "cm.tl.toolName.file",
  edit_project_file: "cm.tl.toolName.file",
  write_project_file: "cm.tl.toolName.file",
  search_project_files: "cm.tl.toolName.file",
  list_project_files: "cm.tl.toolName.file",
  web_fetch: "cm.tl.toolName.web",
  web_search: "cm.tl.toolName.webSearch",
};

export function formatToolDisplayTitle(tool: ToolCallItem, projectRoot?: string | null): string {
  const rawTitle = (tool.title || tool.name || "").trim();
  const normalized = rawTitle
    .toLowerCase()
    .replace(/^mcp__[^_]+(?:-[^_]+)*__/, "")
    .replace(/^[^/:]+[/:]/, "");
  const mappedKey = BUILTIN_TOOL_LABEL_KEYS[rawTitle.toLowerCase()] ?? BUILTIN_TOOL_LABEL_KEYS[normalized];
  const primaryPath = tool.diffs?.[0]?.path ?? tool.locations?.[0]?.path;
  if (mappedKey) {
    if (primaryPath) {
      const base = getFileBaseName(formatRelPath(primaryPath, projectRoot));
      if (base) return base;
    }
    return t(mappedKey);
  }
  return rawTitle;
}

export function formatToolActionLabel(kind: string, status: string): string {
  const running = status === "in_progress" || status === "pending";
  switch (kind) {
    case "execute":
      return t(running ? "cm.tl.tool.execRunning" : "cm.tl.tool.exec");
    case "read":
      return t(running ? "cm.tl.tool.readRunning" : "cm.tl.tool.read");
    case "edit":
      return t(running ? "cm.tl.tool.editRunning" : "cm.tl.tool.edit");
    case "move":
      return t(running ? "cm.tl.tool.moveRunning" : "cm.tl.tool.move");
    case "delete":
      return t(running ? "cm.tl.tool.deleteRunning" : "cm.tl.tool.delete");
    case "search":
      return t(running ? "cm.tl.tool.searchRunning" : "cm.tl.tool.search");
    case "fetch":
      return t(running ? "cm.tl.tool.fetchRunning" : "cm.tl.tool.fetch");
    default:
      return t(running ? "cm.tl.tool.defaultRunning" : "cm.tl.tool.default");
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

  const isInsideWorkspace = (p: string): boolean => {
    if (!isAbsoluteWorkspacePath(p)) return false;
    if (!projectRoot) return true;
    return isPathWithinRoot(p, projectRoot);
  };

  const docRefBadge = t("cm.tl.badgeDocRef");
  const register = (rawPath: string, badge: string) => {
    const clean = rawPath.split("#")[0].trim();
    if (!clean || !isInsideWorkspace(clean)) return;
    const name = getFileBaseName(clean);
    if (!name || name.startsWith(".")) return;
    const key = workspacePathCompareKey(clean);
    const existing = map.get(key);
    if (existing) {
      if (existing.badge === docRefBadge && badge !== docRefBadge) {
        existing.badge = badge;
      }
      return;
    }
    map.set(key, {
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
      // Office previews can be truncated after their status fields. Read only the
      // tool's result header, never a matching string in an arbitrary document.
      const officeEdit = /^veloom_edit_(?:xlsx|docx|pptx)$/.test(tool.name ?? "");
      const header = officeEdit ? (tool.outputPreview?.trimStart() ?? "") : "";
      if (
        officeEdit &&
        (tool.status === "failed" || /^\{\s*"ok"\s*:\s*true,\s*"changed"\s*:\s*false\b/.test(header))
      )
        continue;
      const proposal =
        tool.name === "veloom_propose_edit" ||
        tool.name === "veloom_propose_mindmap_edit" ||
        /^\{\s*"ok"\s*:\s*true,\s*"staged"\s*:\s*true\b/.test(header);
      if (proposal) {
        for (const loc of tool.locations ?? []) register(loc.path, t("cm.tl.toolName.proposal"));
        for (const diff of tool.diffs ?? []) register(diff.path, t("cm.tl.toolName.proposal"));
        continue;
      }
      const isPresent = /present_files/i.test(toolLabel);
      const isGenerate = /generate|create|chart_render/i.test(toolLabel);
      const isEditKind =
        tool.kind === "edit" ||
        tool.kind === "move" ||
        isPresent ||
        Boolean(tool.diffs && tool.diffs.length > 0) ||
        /write|create|edit|generate|propose_edit|chart_render/i.test(toolLabel);

      if (tool.diffs && tool.diffs.length > 0) {
        for (const diff of tool.diffs) {
          register(diff.path, t(diff.oldText ? "cm.tl.badgeModified" : "cm.tl.badgeCreated"));
        }
      }
      if (isEditKind && tool.locations && tool.locations.length > 0) {
        for (const loc of tool.locations) {
          register(loc.path, t(isPresent || isGenerate ? "cm.tl.badgeCreated" : "cm.tl.badgeChanged"));
        }
      } else if (isEditKind && tool.outputPreview) {
        try {
          const parsed = JSON.parse(tool.outputPreview) as { path?: unknown };
          const candidate = typeof parsed?.path === "string" ? parsed.path.trim() : "";
          if (candidate && isAbsoluteWorkspacePath(candidate)) {
            register(candidate, t(isGenerate ? "cm.tl.badgeCreated" : "cm.tl.badgeChanged"));
          }
        } catch {
          const m = /"path"\s*:\s*"((?:[^"\\]|\\.)+)"/.exec(tool.outputPreview);
          if (m?.[1]) {
            const unescaped = m[1].replace(/\\\\/g, "\\").replace(/\\"/g, '"');
            if (isAbsoluteWorkspacePath(unescaped)) {
              register(unescaped, t(isGenerate ? "cm.tl.badgeCreated" : "cm.tl.badgeChanged"));
            }
          }
        }
      }
    } else if (block.type === "text" && block.text) {
      const regex = /file:\/\/\/[^\s)\]"'>]+/g;
      let match: RegExpExecArray | null = null;
      while ((match = regex.exec(block.text)) !== null) {
        const resolved = fileUrlToWorkspacePath(match[0], projectRoot ?? undefined);
        if (resolved) register(resolved, docRefBadge);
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
  if ([".ts", ".tsx", ".js", ".jsx", ".json", ".css", ".html", ".htm", ".py", ".sh"].includes(ext)) {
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

/** ReasoningRow: 1-line rolling preview while streaming; compact "思考过程" trigger once completed */
export function ThoughtBlockView({ text, isActiveTrailing }: { text: string; isActiveTrailing: boolean }) {
  const { t: tr } = useT();
  const [expanded, setExpanded] = useState(false);
  const preview = useMemo(
    () => (isActiveTrailing ? extractThoughtPreview(text, true) : ""),
    [text, isActiveTrailing]
  );

  return (
    <div
      className={`tl-thought${isActiveTrailing ? " is-active" : ""}${expanded ? " is-expanded" : ""}`}
      data-expanded={expanded ? "true" : undefined}
    >
      <button
        type="button"
        className={`tl-disc-row${!isActiveTrailing ? " is-compact" : ""}`}
        aria-expanded={expanded}
        title={expanded ? tr("cm.tl.collapseThought") : tr("cm.tl.expandThought")}
        onClick={() => setExpanded((v) => !v)}
      >
        <span className="tl-disc-leading tl-thought-leading" aria-hidden="true">
          {isActiveTrailing ? <Loader2 size={14} className="spin" /> : <Brain size={14} />}
        </span>
        <span className="tl-disc-title">
          {isActiveTrailing ? tr("cm.tl.thinking") : tr("cm.tl.thoughtProcess")}
        </span>
        {isActiveTrailing && preview && !expanded && (
          <>
            <span className="tl-disc-sep" aria-hidden="true" />
            <span className="tl-thought-summary is-streaming">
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
  const { t: tr } = useT();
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
            {primaryPath
              ? formatRelPath(primaryPath, projectRoot)
              : formatToolDisplayTitle(tool, projectRoot)}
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
              title={tr("cm.tl.toggleToolShots")}
              onClick={() => setExpanded((v) => !v)}
            >
              {tr(toolImages.length === 1 ? "cm.tl.screenshotOne" : "cm.tl.screenshotsCount", {
                count: toolImages.length,
              })}
            </button>
          )}
          {isFailed && <span className="tl-tool-fail-tag">{tr("cm.common.failed")}</span>}
          {primaryPath && onOpenLocalFile && (
            <button
              type="button"
              className="tl-disc-open-link"
              title={tr("cm.tl.openRightPath", { path: primaryPath })}
              onClick={() => onOpenLocalFile(primaryPath)}
            >
              {tr("cm.common.open")}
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
  const { t: tr } = useT();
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
          {formatToolDisplayTitle(tool, projectRoot) && (
            <>
              <span className="tl-disc-sep" aria-hidden="true" />
              <span
                className={`tl-disc-detail${tool.kind === "execute" ? " is-mono" : ""}`}
                title={tool.title}
              >
                {formatToolDisplayTitle(tool, projectRoot)}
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
                  title={tr("cm.tl.clickPreviewRight", { path: loc.path })}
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
              title={tr("cm.tl.toggleToolMidShots")}
              onClick={() => setExpanded((v) => !v)}
            >
              {tr(toolImages.length === 1 ? "cm.tl.screenshotOne" : "cm.tl.screenshotsCount", {
                count: toolImages.length,
              })}
            </button>
          )}
          {isRunning && (
            <span className="tl-tool-running-dot" role="img" aria-label={tr("cm.tl.executing")} />
          )}
          {isFailed && <span className="tl-tool-fail-tag">{tr("cm.common.failed")}</span>}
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
                  title={tr("cm.tl.copyCmdOrArgs")}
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
  const { t: tr } = useT();
  if (block.format === "markdown") {
    return (
      <div className="tl-plan">
        <div className="tl-plan-head">
          <span className="tl-plan-title">
            <ListChecks size={13} />
            <span>{tr("cm.tl.execPlan")}</span>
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
          <span>{tr("cm.tl.execPlan")}</span>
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
  const { t: tr } = useT();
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
        <span className="tl-disc-title">{running ? tr("cm.tl.compacting") : tr("cm.tl.compacted")}</span>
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
          {block.error && (
            <div className="tl-compaction-error" role="alert">
              {block.error}
            </div>
          )}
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
  const { t: tr } = useT();
  const [expanded, setExpanded] = useState(false);
  const hitCount = block.hits.length;
  const clueCount = block.linkedClues.length;
  if (hitCount === 0 && clueCount === 0) return null;

  const previewTitles = block.hits
    .slice(0, 2)
    .map((h) => tr("cm.tl.quotedTitle", { title: h.title }))
    .join(tr("cm.common.listSep"));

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
          {clueCount > 0
            ? tr("cm.tl.recallWithClues", { hits: hitCount, clues: clueCount })
            : tr("cm.tl.recallHits", { hits: hitCount })}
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
                title={tr("cm.tl.openLoomDocTitle", { title: hit.title })}
              >
                {hit.confidential && <Lock size={11} aria-label={tr("cm.common.confidential")} />}
                <span>{tr("cm.tl.quotedTitle", { title: hit.title })}</span>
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
                  title={tr("cm.tl.openClueDocTitle", { title: clue.title })}
                >
                  <span>
                    {clue.linkLabel
                      ? tr("cm.tl.viaDocWithLabel", { title: clue.viaDocTitle, label: clue.linkLabel })
                      : tr("cm.tl.viaDoc", { title: clue.viaDocTitle })}
                  </span>
                  {clue.confidential && <Lock size={11} aria-label={tr("cm.common.confidential")} />}
                  <strong>{tr("cm.tl.quotedTitle", { title: clue.title })}</strong>
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
