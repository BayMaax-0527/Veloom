import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  BarChart3,
  Blocks,
  CheckSquare,
  Clock,
  Cpu,
  FileText,
  FolderOpen,
  History,
  Inbox,
  ListTodo,
  Loader2,
  MessageSquare,
  Moon,
  Plus,
  RefreshCw,
  Search,
  Settings,
  Sparkles,
  Sun,
} from "lucide-react";
import { LoomGraphIcon } from "./LoomGraphIcon.js";
import type {
  GlobalSearchItem,
  ProjectContentSearchResult,
  SearchLocation,
} from "../../../shared/src/Types.js";
import type { RecentPaletteRecord } from "../app/WorkspaceSessionStorage.js";

export type PaletteActionIcon =
  | "new-chat"
  | "todo"
  | "space"
  | "loom"
  | "loom-toggle"
  | "loom-refresh"
  | "inbox"
  | "project"
  | "engine"
  | "schedules"
  | "plugins"
  | "usage"
  | "settings"
  | "theme";

export interface PaletteAction {
  id: string;
  label: string;
  subtitle: string;
  keywords: string;
  icon: PaletteActionIcon;
  group?: string;
  badge?: string;
  onRun: () => void;
}

export type CommandPaletteMode = "all" | "content";

interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  projectId: string | null;
  projectRoot?: string | null;
  projectName?: string;
  loomName?: string;
  initialMode?: CommandPaletteMode;
  initialQuery?: string;
  theme: "light" | "dark";
  actions: PaletteAction[];
  recentItems?: RecentPaletteRecord[];
  loomRefreshSignal?: number;
  onOpenRecentItem?: (item: RecentPaletteRecord) => void;
  onQuickCreateTodo?: (title: string) => void;
  onQuickInboxNote?: (text: string) => void;
  onOpenSearchItem: (item: GlobalSearchItem, query: string) => void;
}

type PaletteEntry =
  | { kind: "recent"; id: string; recent: RecentPaletteRecord }
  | { kind: "action"; id: string; action: PaletteAction }
  | {
      kind: "search";
      id: string;
      item: GlobalSearchItem;
      groupOverride?: string;
      fileRelPath?: string;
      fileMatchCount?: number;
      lineTag?: string;
      isProseHit?: boolean;
      highlightRange?: [number, number];
    };

function renderHighlightedText(
  text: string,
  query: string,
  range?: [number, number],
  caseSensitive = false
): React.ReactNode {
  if (!text) return text;
  if (range && range[1] > range[0] && range[0] >= 0 && range[1] <= text.length) {
    return (
      <>
        {text.slice(0, range[0])}
        <mark className="cmdk-hl">{text.slice(range[0], range[1])}</mark>
        {text.slice(range[1])}
      </>
    );
  }
  const needle = query.trim();
  if (!needle) return text;
  const hay = caseSensitive ? text : text.toLowerCase();
  const sub = caseSensitive ? needle : needle.toLowerCase();
  const idx = hay.indexOf(sub);
  if (idx < 0) return text;
  return (
    <>
      {text.slice(0, idx)}
      <mark className="cmdk-hl">{text.slice(idx, idx + needle.length)}</mark>
      {text.slice(idx + needle.length)}
    </>
  );
}

function splitRelativePath(relPath: string): { dir: string; name: string } {
  const slash = relPath.lastIndexOf("/");
  if (slash < 0) return { dir: "", name: relPath };
  return { dir: relPath.slice(0, slash + 1), name: relPath.slice(slash + 1) };
}

function searchKindMeta(item: GlobalSearchItem): string | null {
  if (item.kind === "loom_note") return "脉络";
  if (item.kind === "quick_inbox") return "Loomi 记录";
  if (item.kind === "file" && item.path) {
    const m = /\.([a-zA-Z0-9]+)$/.exec(item.path);
    return m ? `.${m[1].toLowerCase()}` : "文件";
  }
  return null;
}

function parseInstantCommand(raw: string): { kind: "todo" | "inbox"; payload: string } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const todoMatch = /^(?:新建待办|待办|todo|t)\s+(.+)$/i.exec(trimmed);
  if (todoMatch?.[1]?.trim()) {
    return { kind: "todo", payload: todoMatch[1].trim() };
  }
  const inboxMatch = /^(?:速记|记|收集|inbox|note)\s+(.+)$/i.exec(trimmed);
  if (inboxMatch?.[1]?.trim()) {
    return { kind: "inbox", payload: inboxMatch[1].trim() };
  }
  return null;
}

function resultGroup(entry: PaletteEntry) {
  if (entry.kind === "recent") return "最近访问";
  if (entry.kind === "action") return entry.action.group || "快捷动作";
  if (entry.groupOverride) return entry.groupOverride;
  if (entry.item.kind === "todo") return "决策待办";
  if (entry.item.kind === "file") return "工作区文件";
  if (entry.item.kind === "loom_note")
    return entry.item.targetId.startsWith("doc:") ? "脉络文档" : "脉络事项";
  if (entry.item.kind === "quick_inbox") return "Loomi 记录";
  return "历史对话";
}

function ActionIcon({ icon, theme }: { icon: PaletteActionIcon; theme: "light" | "dark" }) {
  switch (icon) {
    case "new-chat":
      return <Plus size={16} />;
    case "todo":
      return <ListTodo size={16} />;
    case "space":
    case "project":
      return <FolderOpen size={16} />;
    case "loom":
      return <LoomGraphIcon size={16} />;
    case "loom-toggle":
      return <Sparkles size={16} />;
    case "loom-refresh":
      return <RefreshCw size={16} />;
    case "inbox":
      return <Inbox size={16} />;
    case "engine":
      return <Cpu size={16} />;
    case "schedules":
      return <Clock size={16} />;
    case "plugins":
      return <Blocks size={16} />;
    case "usage":
      return <BarChart3 size={16} />;
    case "settings":
      return <Settings size={16} />;
    case "theme":
      return theme === "light" ? <Moon size={16} /> : <Sun size={16} />;
  }
}

function RecentIcon({ kind }: { kind: RecentPaletteRecord["kind"] }) {
  switch (kind) {
    case "todo":
      return <ListTodo size={16} />;
    case "file":
      return <FileText size={16} />;
    case "loom":
      return <LoomGraphIcon size={16} />;
    case "schedule":
      return <Clock size={16} />;
    case "session":
    default:
      return <History size={16} />;
  }
}

export function CommandPalette({
  open,
  onClose,
  projectId,
  projectRoot = null,
  projectName,
  loomName,
  initialMode = "all",
  initialQuery = "",
  theme,
  actions,
  recentItems = [],
  loomRefreshSignal,
  onOpenRecentItem,
  onQuickCreateTodo,
  onQuickInboxNote,
  onOpenSearchItem,
}: CommandPaletteProps) {
  const [mode, setMode] = useState<CommandPaletteMode>("all");
  const [query, setQuery] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [regex, setRegex] = useState(false);
  const [globalResult, setGlobalResult] = useState<{
    projectId: string | null;
    loomName?: string;
    loomRefreshSignal?: number;
    query: string;
    items: GlobalSearchItem[] | null;
    error: string | null;
  } | null>(null);
  const [contentState, setContentState] = useState<{
    projectRoot: string;
    query: string;
    caseSensitive: boolean;
    regex: boolean;
    data: ProjectContentSearchResult | null;
    error: string | null;
  } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const trimmedQuery = query.trim();
  const globalResolved =
    globalResult?.query === query &&
    globalResult.projectId === projectId &&
    globalResult.loomName === loomName &&
    globalResult.loomRefreshSignal === loomRefreshSignal;
  const globalFailed = globalResolved && globalResult.items === null;
  const globalLoading = !globalResolved;

  const contentIdle = !projectRoot || !trimmedQuery;
  const contentResolved =
    contentIdle ||
    (contentState?.projectRoot === projectRoot &&
      contentState.query === trimmedQuery &&
      contentState.caseSensitive === caseSensitive &&
      contentState.regex === regex);
  const contentFailed = !contentIdle && contentResolved && contentState?.data === null;
  const contentLoading = !contentResolved;

  const loading = mode === "content" ? contentLoading : globalLoading;
  const failed = mode === "content" ? contentFailed : globalFailed;
  const searchError =
    mode === "content"
      ? contentFailed
        ? (contentState?.error ?? "搜索失败")
        : null
      : globalFailed
        ? (globalResult?.error ?? "搜索失败")
        : null;
  const contentResult =
    mode === "content" && !contentIdle && contentResolved ? (contentState?.data ?? null) : null;
  const searchItems = mode === "all" && globalResolved ? (globalResult?.items ?? []) : [];

  useEffect(() => {
    if (!open) return;
    setMode(projectRoot && initialMode === "content" ? "content" : "all");
    setQuery(initialQuery);
    setGlobalResult(null);
    setContentState(null);
    setActiveIndex(0);
    requestAnimationFrame(() => {
      inputRef.current?.focus();
      if (initialQuery) inputRef.current?.select();
    });
  }, [open, initialMode, initialQuery, projectRoot]);

  useEffect(() => {
    if (!projectRoot && mode === "content") {
      setMode("all");
    }
  }, [projectRoot, mode]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;

    if (mode === "content") {
      const trimmed = query.trim();
      setContentState(null);
      if (!projectRoot || !trimmed) return;
      const timer = window.setTimeout(() => {
        void window.veloom.files
          .searchContent(projectRoot, trimmed, { caseSensitive, regex, maxMatches: 180 })
          .then((res) => {
            if (!cancelled) {
              setContentState({ projectRoot, query: trimmed, caseSensitive, regex, data: res, error: null });
            }
          })
          .catch((err) => {
            if (!cancelled) {
              setContentState({
                projectRoot,
                query: trimmed,
                caseSensitive,
                regex,
                data: null,
                error: err instanceof Error ? err.message : String(err),
              });
            }
          });
      }, 150);
      return () => {
        cancelled = true;
        window.clearTimeout(timer);
      };
    }

    setGlobalResult(null);
    const timer = window.setTimeout(
      () => {
        void window.veloom.search
          .global(projectId, query)
          .then((items) => {
            if (!cancelled) {
              setGlobalResult({ projectId, loomName, loomRefreshSignal, query, items, error: null });
            }
          })
          .catch((err) => {
            if (!cancelled) {
              setGlobalResult({
                projectId,
                loomName,
                loomRefreshSignal,
                query,
                items: null,
                error: err instanceof Error ? err.message : String(err),
              });
            }
          });
      },
      query ? 90 : 0
    );

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [open, mode, projectId, projectRoot, loomName, loomRefreshSignal, query, caseSensitive, regex, attempt]);

  const entries = useMemo<PaletteEntry[]>(() => {
    const rawTrimmed = query.trim();

    if (mode === "content") {
      if (!contentResult || !rawTrimmed) return [];
      const out: PaletteEntry[] = [];
      for (const group of contentResult.files) {
        const fileName = group.relativePath.split("/").pop() || group.relativePath;
        for (const match of group.matches.slice(0, 12)) {
          const location: SearchLocation = match.location ?? {
            kind: "line",
            line: match.line,
            column: Math.max(1, match.column || 1),
            length: Math.max(0, match.matchEnd - match.matchStart) || undefined,
          };
          const locator =
            location.kind === "pdf"
              ? `P${location.page}`
              : location.kind === "ppt"
                ? `S${location.slide}`
                : location.kind === "word"
                  ? `¶${location.block}`
                  : location.kind === "mindmap"
                    ? "节点"
                    : location.kind === "spreadsheet"
                      ? location.sheet
                      : String(match.line);
          const trimmedLine = match.text.trim();
          const leadOffset = match.text.length - match.text.trimStart().length;
          const hlStart = match.matchStart - leadOffset;
          const hlEnd = match.matchEnd - leadOffset;
          const highlightRange: [number, number] | undefined =
            trimmedLine && hlEnd > hlStart && hlStart >= 0 && hlEnd <= trimmedLine.length
              ? [hlStart, hlEnd]
              : undefined;
          const isProseHit =
            location.kind !== "line" || /\.(md|markdown|txt|docx|pdf|pptx|vmap)$/i.test(fileName);
          out.push({
            kind: "search",
            id: `content:${group.filePath}:${match.line}:${match.column}:${locator}`,
            groupOverride: group.relativePath,
            fileRelPath: group.relativePath,
            fileMatchCount: group.matches.length,
            lineTag: locator,
            isProseHit,
            highlightRange,
            item: {
              id: `file-content:${group.filePath}:${match.line}`,
              kind: "file",
              title: trimmedLine || fileName,
              subtitle: group.relativePath,
              targetId: group.filePath,
              projectId: projectId ?? undefined,
              path: group.filePath,
              location,
            },
          });
        }
      }
      return out;
    }

    const q = rawTrimmed.toLowerCase();
    const instant = parseInstantCommand(rawTrimmed);

    const instantEntries: PaletteEntry[] = [];
    if (instant?.kind === "todo" && onQuickCreateTodo) {
      instantEntries.push({
        kind: "action",
        id: `instant:todo:${instant.payload}`,
        action: {
          id: "instant-todo",
          label: `新建待办：${instant.payload}`,
          subtitle: "回车添加到「Loomi · 未完成」",
          keywords: "",
          icon: "todo",
          group: "即时动作",
          badge: "Enter 创建",
          onRun: () => onQuickCreateTodo(instant.payload),
        },
      });
    } else if (instant?.kind === "inbox" && onQuickInboxNote) {
      instantEntries.push({
        kind: "action",
        id: `instant:inbox:${instant.payload}`,
        action: {
          id: "instant-inbox",
          label: `记在本机 · ${instant.payload}`,
          subtitle: "按回车保存，Loomi 仅在授权后读取",
          keywords: "",
          icon: "inbox",
          group: "即时动作",
          badge: "Enter 速记",
          onRun: () => onQuickInboxNote(instant.payload),
        },
      });
    }

    const recentEntries: PaletteEntry[] =
      !q && onOpenRecentItem
        ? recentItems.slice(0, 5).map((recent) => ({
            kind: "recent" as const,
            id: `recent:${recent.id}`,
            recent,
          }))
        : [];

    const recentIds = new Set(recentEntries.map((r) => (r.kind === "recent" ? r.recent.id : "")));

    const matchedActions = actions.filter(
      (a) =>
        !q ||
        a.label.toLowerCase().includes(q) ||
        a.subtitle.toLowerCase().includes(q) ||
        a.keywords.toLowerCase().includes(q)
    );
    if (globalFailed && q) return instantEntries;
    const ordered = (["todo", "message", "session", "file", "loom_note", "quick_inbox"] as const)
      .flatMap((kind) => searchItems.filter((item) => item.kind === kind))
      .filter((item) => q || !recentIds.has(item.id));

    const fallbackCapture: PaletteEntry[] = [];
    if (rawTrimmed.length >= 2 && !instant && !globalLoading && !globalFailed) {
      if (onQuickCreateTodo) {
        fallbackCapture.push({
          kind: "action",
          id: `capture:todo:${rawTrimmed}`,
          action: {
            id: "capture-todo",
            label: `新建待办：${rawTrimmed}`,
            subtitle: "直接将输入内容记录为一条人工待办",
            keywords: "",
            icon: "todo",
            group: "即时记录",
            badge: "快速创建",
            onRun: () => onQuickCreateTodo(rawTrimmed),
          },
        });
      }
      if (onQuickInboxNote) {
        fallbackCapture.push({
          kind: "action",
          id: `capture:inbox:${rawTrimmed}`,
          action: {
            id: "capture-inbox",
            label: `记在本机 · ${rawTrimmed}`,
            subtitle: "保存文字，Loomi 仅在授权后读取",
            keywords: "",
            icon: "inbox",
            group: "即时记录",
            badge: "Loomi 记录",
            onRun: () => onQuickInboxNote(rawTrimmed),
          },
        });
      }
    }

    return [
      ...instantEntries,
      ...recentEntries,
      ...ordered.map((item) => ({ kind: "search" as const, id: item.id, item })),
      ...matchedActions.map((action) => ({ kind: "action" as const, id: "act:" + action.id, action })),
      ...fallbackCapture,
    ];
  }, [
    actions,
    contentResult,
    globalFailed,
    globalLoading,
    mode,
    onOpenRecentItem,
    onQuickCreateTodo,
    onQuickInboxNote,
    projectId,
    query,
    recentItems,
    searchItems,
  ]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query, mode, entries.length]);

  useEffect(() => {
    if (open) document.getElementById("palette-result-" + activeIndex)?.scrollIntoView({ block: "nearest" });
  }, [open, activeIndex, entries.length]);

  if (!open) return null;

  function runEntry(entry: PaletteEntry) {
    onClose();
    if (entry.kind === "action") {
      entry.action.onRun();
    } else if (entry.kind === "recent") {
      onOpenRecentItem?.(entry.recent);
    } else {
      onOpenSearchItem(entry.item, query.trim());
    }
  }

  return (
    <div className="cmdk-backdrop" onMouseDown={onClose}>
      <div
        className="cmdk-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="全局搜索与命令面板"
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === "Escape") {
            e.preventDefault();
            onClose();
            return;
          }
          if (e.key === "Tab" && projectRoot) {
            e.preventDefault();
            setMode((cur) => (cur === "all" ? "content" : "all"));
            return;
          }
          if (e.key === "ArrowDown" && entries.length > 0) {
            e.preventDefault();
            setActiveIndex((i) => (i + 1) % entries.length);
            return;
          }
          if (e.key === "ArrowUp" && entries.length > 0) {
            e.preventDefault();
            setActiveIndex((i) => (i - 1 + entries.length) % entries.length);
            return;
          }
          if (e.key === "Enter" && entries.length > 0) {
            const targetEl = e.target as HTMLElement | null;
            if (targetEl && targetEl !== inputRef.current && targetEl.tagName === "BUTTON") return;
            e.preventDefault();
            const picked = entries[activeIndex];
            if (loading && (mode === "content" || (query.trim() && !parseInstantCommand(query.trim()))))
              return;
            if (picked) runEntry(picked);
          }
        }}
      >
        <div className="cmdk-input-row">
          {loading ? (
            <Loader2 size={18} className="cmdk-search-icon spin" />
          ) : (
            <Search size={18} className="cmdk-search-icon" />
          )}
          <input
            role="combobox"
            aria-label={mode === "content" ? "在项目文件正文中搜索" : "搜索工作台"}
            aria-expanded="true"
            aria-controls="palette-results"
            aria-activedescendant={entries.length ? "palette-result-" + activeIndex : undefined}
            ref={inputRef}
            className="cmdk-input"
            placeholder={
              mode === "content"
                ? `在「${projectName || "当前工作区"}」代码、配置与文档正文中搜索…`
                : "搜索待办、脉络、对话与文件，或输入「待办 …」「速记 …」"
            }
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIndex(0);
              setGlobalResult(null);
              setContentState(null);
            }}
          />
          {mode === "content" && (
            <>
              <div className="cmdk-content-toggles" role="group" aria-label="全文搜索选项">
                <button
                  type="button"
                  className={`cmdk-toggle-btn${caseSensitive ? " is-active" : ""}`}
                  aria-pressed={caseSensitive}
                  title="区分大小写"
                  onClick={() => setCaseSensitive((v) => !v)}
                >
                  Aa
                </button>
                <button
                  type="button"
                  className={`cmdk-toggle-btn${regex ? " is-active" : ""}`}
                  aria-pressed={regex}
                  title="使用正则表达式"
                  onClick={() => setRegex((v) => !v)}
                >
                  .*
                </button>
              </div>
              <span className="cmdk-head-sep" aria-hidden="true" />
            </>
          )}
          {projectRoot && (
            <div className="cmdk-mode-seg" role="tablist" aria-label="搜索范围">
              <button
                type="button"
                role="tab"
                aria-selected={mode === "all"}
                className={`cmdk-mode-btn${mode === "all" ? " is-active" : ""}`}
                onClick={() => setMode("all")}
              >
                全部
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={mode === "content"}
                className={`cmdk-mode-btn${mode === "content" ? " is-active" : ""}`}
                onClick={() => setMode("content")}
              >
                文件正文
              </button>
            </div>
          )}
        </div>

        {failed && (
          <div className="cmdk-error-strip" role="status">
            <span>{searchError && searchError !== "搜索失败" ? `搜索失败：${searchError}` : "搜索失败"}</span>
            <button
              type="button"
              className="vl-modal-pill-btn"
              onClick={() => {
                if (mode === "content") setContentState(null);
                else setGlobalResult(null);
                setAttempt((previous) => previous + 1);
                inputRef.current?.focus();
              }}
            >
              重新搜索
            </button>
          </div>
        )}

        <div className="cmdk-list" role="listbox" aria-label="搜索结果" id="palette-results">
          {mode === "content" && contentResult && trimmedQuery && !failed && (
            <div className="cmdk-summary-line">
              <span>工作区 · {projectName || "当前工作区"}</span>
              <span>
                {contentResult.files.length} 个文件 · {contentResult.totalMatches} 处命中
                {contentResult.truncated ? "（已截断）" : ""}
              </span>
            </div>
          )}
          {entries.length === 0
            ? !failed && (
                <div className="cmdk-empty">
                  {loading
                    ? "检索中…"
                    : mode === "content" && !query.trim()
                      ? "输入关键词跨文件检索代码、配置、Markdown、Office 与导图正文"
                      : mode === "content"
                        ? `在「${projectName || "当前项目"}」中未找到「${query.trim()}」`
                        : "未找到匹配的对话、文档或命令"}
                </div>
              )
            : entries.map((entry, idx) => {
                const isSelected = idx === activeIndex;
                const item = entry.kind === "search" ? entry.item : null;
                const action = entry.kind === "action" ? entry.action : null;
                const recent = entry.kind === "recent" ? entry.recent : null;
                const group = resultGroup(entry);
                const isContentHit = entry.kind === "search" && Boolean(entry.lineTag);
                const showGroupHead = idx === 0 || resultGroup(entries[idx - 1]) !== group;
                const fileParts =
                  entry.kind === "search" && entry.fileRelPath ? splitRelativePath(entry.fileRelPath) : null;
                const metaLabel = action?.badge ?? (item ? searchKindMeta(item) : null);

                return (
                  <React.Fragment key={entry.id}>
                    {showGroupHead && (
                      <div
                        className={`cmdk-group${idx === 0 && mode === "content" ? " is-after-summary" : ""}`}
                        role="presentation"
                      >
                        {fileParts ? (
                          <>
                            <span className="cmdk-file-group-head">
                              <FileText size={13} />
                              <span>
                                {fileParts.dir}
                                <strong>{fileParts.name}</strong>
                              </span>
                            </span>
                            <span>{entry.kind === "search" ? entry.fileMatchCount : ""}</span>
                          </>
                        ) : (
                          <span>{group}</span>
                        )}
                      </div>
                    )}
                    <button
                      id={"palette-result-" + idx}
                      type="button"
                      role="option"
                      aria-selected={isSelected}
                      tabIndex={-1}
                      className={`cmdk-item${isContentHit ? " is-content-hit" : ""}${isSelected ? " active" : ""}`}
                      onMouseMove={() => setActiveIndex(idx)}
                      onClick={() => runEntry(entry)}
                    >
                      {isContentHit && entry.kind === "search" ? (
                        <span className="cmdk-lineno">{entry.lineTag}</span>
                      ) : (
                        <span className="cmdk-item-icon">
                          {action ? (
                            <ActionIcon icon={action.icon} theme={theme} />
                          ) : recent ? (
                            <RecentIcon kind={recent.kind} />
                          ) : item?.kind === "todo" ? (
                            <CheckSquare size={16} />
                          ) : item?.kind === "quick_inbox" ? (
                            <Inbox size={16} />
                          ) : item?.kind === "file" ? (
                            <FileText size={16} />
                          ) : item?.kind === "loom_note" ? (
                            <LoomGraphIcon size={16} />
                          ) : (
                            <MessageSquare size={16} />
                          )}
                        </span>
                      )}
                      <span className="cmdk-item-texts">
                        <span
                          className={`cmdk-item-title${isContentHit && entry.kind === "search" && !entry.isProseHit ? " is-code" : ""}`}
                        >
                          {isContentHit && entry.kind === "search"
                            ? renderHighlightedText(
                                item?.title ?? "",
                                trimmedQuery,
                                entry.highlightRange,
                                caseSensitive
                              )
                            : renderHighlightedText(
                                action?.label ?? recent?.title ?? item?.title ?? "",
                                mode === "all" ? trimmedQuery : "",
                                undefined,
                                false
                              )}
                        </span>
                        {!isContentHit && (
                          <span className="cmdk-item-sub">
                            {action?.subtitle ?? recent?.subtitle ?? item?.subtitle}
                          </span>
                        )}
                        {item?.snippet && (
                          <span className="cmdk-item-snippet">
                            {renderHighlightedText(item.snippet, trimmedQuery)}
                          </span>
                        )}
                      </span>
                      {!isContentHit && metaLabel && <span className="cmdk-item-meta">{metaLabel}</span>}
                      {isSelected && <kbd className="cmdk-kbd-cap">↵</kbd>}
                    </button>
                  </React.Fragment>
                );
              })}
        </div>

        <div className="cmdk-footer">
          <div className="cmdk-footer-hints">
            <span className="cmdk-footer-hint">
              <kbd className="cmdk-kbd-cap">↑↓</kbd> 移动
            </span>
            <span className="cmdk-footer-hint">
              <kbd className="cmdk-kbd-cap">↵</kbd> {mode === "content" ? "跳转位置" : "打开"}
            </span>
            {projectRoot && (
              <span className="cmdk-footer-hint">
                <kbd className="cmdk-kbd-cap">Tab</kbd> {mode === "content" ? "返回全部" : "切换全文"}
              </span>
            )}
          </div>
          {mode === "content" ? (
            <kbd className="cmdk-kbd-cap">⌘⇧F</kbd>
          ) : (
            <span>支持「待办 …」「速记 …」即时写入</span>
          )}
        </div>
      </div>
    </div>
  );
}
