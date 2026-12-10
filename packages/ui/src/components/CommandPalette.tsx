import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  BarChart3,
  Blocks,
  CaseSensitive,
  CheckSquare,
  Clock,
  Cpu,
  FileCode2,
  FileText,
  FolderOpen,
  History,
  Inbox,
  Layers,
  ListTodo,
  Loader2,
  MessageSquare,
  Moon,
  Plus,
  RefreshCw,
  Regex,
  Search,
  Settings,
  Sparkles,
  Sun,
} from "lucide-react";
import type { GlobalSearchItem, ProjectContentSearchResult, SearchLocation } from "../../../shared/src/Types.js";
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
  onOpenRecentItem?: (item: RecentPaletteRecord) => void;
  onQuickCreateTodo?: (title: string) => void;
  onQuickInboxNote?: (text: string) => void;
  onOpenSearchItem: (item: GlobalSearchItem, query: string) => void;
}

type PaletteEntry =
  | { kind: "recent"; id: string; recent: RecentPaletteRecord }
  | { kind: "action"; id: string; action: PaletteAction }
  | { kind: "search"; id: string; item: GlobalSearchItem; groupOverride?: string; lineTag?: string };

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
  if (entry.item.kind === "loom_note") return "个人脉络";
  if (entry.item.kind === "quick_inbox") return "快速收集";
  return "历史对话";
}

function ActionIcon({ icon, theme }: { icon: PaletteActionIcon; theme: "light" | "dark" }) {
  switch (icon) {
    case "new-chat":
      return <Plus size={14} />;
    case "todo":
      return <ListTodo size={14} />;
    case "space":
    case "project":
      return <FolderOpen size={14} />;
    case "loom":
      return <Layers size={14} />;
    case "loom-toggle":
      return <Sparkles size={14} />;
    case "loom-refresh":
      return <RefreshCw size={14} />;
    case "inbox":
      return <Inbox size={14} />;
    case "engine":
      return <Cpu size={14} />;
    case "schedules":
      return <Clock size={14} />;
    case "plugins":
      return <Blocks size={14} />;
    case "usage":
      return <BarChart3 size={14} />;
    case "settings":
      return <Settings size={14} />;
    case "theme":
      return theme === "light" ? <Moon size={14} /> : <Sun size={14} />;
  }
}

function RecentIcon({ kind }: { kind: RecentPaletteRecord["kind"] }) {
  switch (kind) {
    case "todo":
      return <ListTodo size={14} />;
    case "file":
      return <FileText size={14} />;
    case "loom":
      return <Layers size={14} />;
    case "schedule":
      return <Clock size={14} />;
    case "session":
    default:
      return <History size={14} />;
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
    globalResult.loomName === loomName;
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
        ? contentState?.error ?? "搜索失败"
        : null
      : globalFailed
        ? globalResult?.error ?? "搜索失败"
        : null;
  const contentResult = mode === "content" && !contentIdle && contentResolved ? contentState?.data ?? null : null;
  const searchItems = mode === "all" && globalResolved ? globalResult?.items ?? [] : [];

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
    const timer = window.setTimeout(() => {
      void window.veloom.search
        .global(projectId, query)
        .then((items) => {
          if (!cancelled) {
            setGlobalResult({ projectId, loomName, query, items, error: null });
          }
        })
        .catch((err) => {
          if (!cancelled) {
            setGlobalResult({
              projectId,
              loomName,
              query,
              items: null,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        });
    }, query ? 90 : 0);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [open, mode, projectId, projectRoot, loomName, query, caseSensitive, regex, attempt]);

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
                      : `L${match.line}`;
          out.push({
            kind: "search",
            id: `content:${group.filePath}:${match.line}:${match.column}:${locator}`,
            groupOverride: `${group.relativePath}（${group.matches.length} 处）`,
            lineTag: locator,
            item: {
              id: `file-content:${group.filePath}:${match.line}`,
              kind: "file",
              title: match.text.trim() || fileName,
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
          subtitle: "回车立即添加到「待办 · 工作事项」",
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
          label: `速记入脉络：${instant.payload}`,
          subtitle: "回车立即投入快速收集箱并排入后台整理",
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
            label: `速记入脉络：${rawTrimmed}`,
            subtitle: "直接将输入内容投入快速收集箱",
            keywords: "",
            icon: "inbox",
            group: "即时记录",
            badge: "快速收集",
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
      >
        <div className="cmdk-input-row">
          {loading ? (
            <Loader2 size={15} className="cmdk-search-icon spin" />
          ) : (
            <Search size={15} className="cmdk-search-icon" />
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
                ? `在「${projectName || "当前项目"}」所有代码、配置与文档正文中搜索…`
                : "搜索待办/对话/文件与正文/命令，或输入「待办 …」「速记 …」…"
            }
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIndex(0);
              setGlobalResult(null);
              setContentState(null);
            }}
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
                e.preventDefault();
                const picked = entries[activeIndex];
                if (loading && (mode === "content" || (query.trim() && !parseInstantCommand(query.trim())))) return;
                if (picked) runEntry(picked);
              }
            }}
          />
          {mode === "content" && (
            <div className="cmdk-content-toggles" role="group" aria-label="全文搜索选项">
              <button
                type="button"
                className={`cmdk-toggle-btn${caseSensitive ? " is-active" : ""}`}
                aria-pressed={caseSensitive}
                title="区分大小写"
                onClick={() => setCaseSensitive((v) => !v)}
              >
                <CaseSensitive size={14} />
              </button>
              <button
                type="button"
                className={`cmdk-toggle-btn${regex ? " is-active" : ""}`}
                aria-pressed={regex}
                title="使用正则表达式"
                onClick={() => setRegex((v) => !v)}
              >
                <Regex size={14} />
              </button>
            </div>
          )}
          <kbd className="cmdk-kbd">Esc</kbd>
        </div>

        <div className="cmdk-scope">
          {projectRoot ? (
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
          ) : (
            <span>全局对话</span>
          )}
          <span className="cmdk-scope-meta">
            {mode === "content"
              ? contentResult && query.trim()
                ? `${contentResult.files.length} 个文件 · ${contentResult.totalMatches} 处命中${contentResult.truncated ? "（已截断）" : ""}`
                : `${projectName || "当前工作区"} · 跨代码、配置与文档正文检索`
              : projectName
                ? `工作区 · ${projectName} · Tab 切换文件正文`
                : "支持「待办 标题」「速记 内容」即时写入"}
          </span>
        </div>

        {failed && (
          <div className="cmdk-scope cmdk-scope-error" role="status">
            <span>{searchError && searchError !== "搜索失败" ? `搜索失败：${searchError}` : "搜索失败"}</span>
            <button
              type="button"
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
          {entries.length === 0 ? (
            !failed && (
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
          ) : (
            entries.map((entry, idx) => {
              const isSelected = idx === activeIndex;
              const item = entry.kind === "search" ? entry.item : null;
              const action = entry.kind === "action" ? entry.action : null;
              const recent = entry.kind === "recent" ? entry.recent : null;
              const group = resultGroup(entry);
              const isContentHit = entry.kind === "search" && Boolean(entry.lineTag);
              return (
                <React.Fragment key={entry.id}>
                  {(idx === 0 || resultGroup(entries[idx - 1]) !== group) && (
                    <div className="cmdk-group" role="presentation">
                      {group}
                    </div>
                  )}
                  <button
                    id={"palette-result-" + idx}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    tabIndex={-1}
                    className={`cmdk-item ${isSelected ? "active" : ""}`}
                    onMouseMove={() => setActiveIndex(idx)}
                    onClick={() => runEntry(entry)}
                  >
                    <span className="cmdk-item-icon">
                      {isContentHit ? (
                        <FileCode2 size={14} />
                      ) : action ? (
                        <ActionIcon icon={action.icon} theme={theme} />
                      ) : recent ? (
                        <RecentIcon kind={recent.kind} />
                      ) : item?.kind === "todo" ? (
                        <CheckSquare size={14} />
                      ) : item?.kind === "quick_inbox" ? (
                        <Inbox size={14} />
                      ) : item?.kind === "file" ? (
                        <FileText size={14} />
                      ) : item?.kind === "loom_note" ? (
                        <Layers size={14} />
                      ) : (
                        <MessageSquare size={14} />
                      )}
                    </span>
                    <span className="cmdk-item-texts">
                      <span className={`cmdk-item-title${isContentHit ? " is-mono" : ""}`}>
                        {action?.label ?? recent?.title ?? item?.title}
                      </span>
                      {!isContentHit && (
                        <span className="cmdk-item-sub">
                          {action?.subtitle ?? recent?.subtitle ?? item?.subtitle}
                        </span>
                      )}
                      {item?.snippet && <span className="cmdk-item-snippet">{item.snippet}</span>}
                    </span>
                    {entry.kind === "search" && entry.lineTag ? (
                      <span className="cmdk-item-tag is-mono">{entry.lineTag}</span>
                    ) : (
                      action?.badge && <span className="cmdk-item-tag">{action.badge}</span>
                    )}
                  </button>
                </React.Fragment>
              );
            })
          )}
        </div>

        <div className="cmdk-footer">
          <span>
            {mode === "content"
              ? "↑↓ 选择 · Enter 跳转对应行 · Tab 返回全局搜索 · ⌘⇧F"
              : "↑↓ 选择 · Enter 执行 · Tab 切换全文搜索 · ⌘K"}
          </span>
        </div>
      </div>
    </div>
  );
}
