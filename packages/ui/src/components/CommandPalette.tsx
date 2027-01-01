import type { GlobalSearchItem, ProjectContentSearchResult, SearchLocation } from "@veloom/shared";
import { getLoomiDisplayName, type LoomiAppearanceConfig } from "@veloom/shared";
import { formatSessionTitle, t as translate, type VeloomLocale } from "@veloom/shared/I18n.js";
import {
  BarChart3,
  Blocks,
  CheckSquare,
  Clock,
  Cpu,
  FileText,
  FolderOpen,
  History,
  ListTodo,
  Loader2,
  MessageSquare,
  Moon,
  NotebookPen,
  Plus,
  RefreshCw,
  Search,
  Settings,
  Sparkles,
  Sun,
} from "lucide-react";
import React, { useEffect, useMemo, useRef, useState } from "react";
import { useT } from "../app/UseLocale.js";
import type { RecentPaletteRecord } from "../app/WorkspaceSessionStorage.js";
import { getVeloomClient, tryGetVeloomClient } from "../services/VeloomClient.js";
import { LoomiNavIcon } from "./LoomiNavIcon.js";
import { formatAcceleratorLabel } from "./LoomiShortcut.js";

export type PaletteActionIcon =
  | "new-chat"
  | "todo"
  | "space"
  | "loom"
  | "loom-toggle"
  | "loom-refresh"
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
  loomiAppearance?: LoomiAppearanceConfig;
  initialMode?: CommandPaletteMode;
  initialQuery?: string;
  theme: "light" | "dark";
  actions: PaletteAction[];
  recentItems?: RecentPaletteRecord[];
  loomRefreshSignal?: number;
  onOpenRecentItem?: (item: RecentPaletteRecord) => void;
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

function searchKindMeta(item: GlobalSearchItem, loomiName: string, locale: VeloomLocale): string | null {
  if (item.kind === "loom_note" || item.kind === "todo") return loomiName;
  if (item.kind === "quick_inbox") return translate("palette.group.quickInbox", undefined, locale);
  if (item.kind === "file" && item.path) {
    const m = /\.([a-zA-Z0-9]+)$/.exec(item.path);
    return m ? `.${m[1].toLowerCase()}` : translate("palette.metaFile", undefined, locale);
  }
  return null;
}

function resultGroup(entry: PaletteEntry, loomiName: string, locale: VeloomLocale) {
  if (entry.kind === "recent") return translate("palette.group.recent", undefined, locale);
  if (entry.kind === "action")
    return entry.action.group || translate("palette.group.actions", undefined, locale);
  if (entry.groupOverride) return entry.groupOverride;
  if (entry.item.kind === "todo") return translate("palette.group.todo", { loomiName }, locale);
  if (entry.item.kind === "file") return translate("palette.group.files", undefined, locale);
  if (entry.item.kind === "loom_note")
    return entry.item.targetId.startsWith("doc:")
      ? translate("palette.group.docs", { loomiName }, locale)
      : translate("palette.group.matters", { loomiName }, locale);
  if (entry.item.kind === "quick_inbox") return translate("palette.group.quickInbox", undefined, locale);
  return translate("palette.group.sessions", undefined, locale);
}

function ActionIcon({
  icon,
  theme,
  loomiAppearance,
}: {
  icon: PaletteActionIcon;
  theme: "light" | "dark";
  loomiAppearance?: LoomiAppearanceConfig;
}) {
  switch (icon) {
    case "new-chat":
      return <Plus size={16} />;
    case "todo":
      return <ListTodo size={16} />;
    case "space":
    case "project":
      return <FolderOpen size={16} />;
    case "loom":
      return <LoomiNavIcon appearance={loomiAppearance} size={16} />;
    case "loom-toggle":
      return <Sparkles size={16} />;
    case "loom-refresh":
      return <RefreshCw size={16} />;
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

function RecentIcon({
  kind,
  loomiAppearance,
}: {
  kind: RecentPaletteRecord["kind"];
  loomiAppearance?: LoomiAppearanceConfig;
}) {
  switch (kind) {
    case "todo":
      return <ListTodo size={16} />;
    case "file":
      return <FileText size={16} />;
    case "loom":
      return <LoomiNavIcon appearance={loomiAppearance} size={16} />;
    case "schedule":
      return <Clock size={16} />;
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
  loomiAppearance,
  initialMode = "all",
  initialQuery = "",
  theme,
  actions,
  recentItems = [],
  loomRefreshSignal,
  onOpenRecentItem,
  onOpenSearchItem,
}: CommandPaletteProps) {
  const { locale, t } = useT();
  const loomiName = getLoomiDisplayName(loomiAppearance);
  const [mode, setMode] = useState<CommandPaletteMode>("all");
  const [query, setQuery] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [regex, setRegex] = useState(false);
  const [globalResult, setGlobalResult] = useState<{
    projectId: string | null;
    loomRefreshSignal?: number;
    query: string;
    attempt: number;
    items: GlobalSearchItem[] | null;
    error: string | null;
  } | null>(null);
  const [contentState, setContentState] = useState<{
    projectRoot: string;
    query: string;
    caseSensitive: boolean;
    regex: boolean;
    attempt: number;
    data: ProjectContentSearchResult | null;
    error: string | null;
  } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [selectionState, setSelectionState] = useState<{ key: string; index: number }>({
    key: "",
    index: 0,
  });
  const inputRef = useRef<HTMLInputElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const skipRestoreFocusRef = useRef(false);

  const trimmedQuery = query.trim();
  const globalResolved =
    globalResult?.query === query &&
    globalResult.projectId === projectId &&
    globalResult.loomRefreshSignal === loomRefreshSignal &&
    globalResult.attempt === attempt;
  const globalFailed = globalResolved && globalResult.items === null;
  const globalLoading = !globalResolved;

  const contentIdle = !projectRoot || !trimmedQuery;
  const contentResolved =
    contentIdle ||
    (contentState?.projectRoot === projectRoot &&
      contentState.query === trimmedQuery &&
      contentState.caseSensitive === caseSensitive &&
      contentState.regex === regex &&
      contentState.attempt === attempt);
  const contentFailed = !contentIdle && contentResolved && contentState?.data === null;
  const contentLoading = !contentResolved;

  const loading = mode === "content" ? contentLoading : globalLoading;
  const failed = mode === "content" ? contentFailed : globalFailed;
  const searchError =
    mode === "content"
      ? contentFailed
        ? (contentState?.error ?? t("palette.searchFailed"))
        : null
      : globalFailed
        ? (globalResult?.error ?? t("palette.searchFailed"))
        : null;
  const contentResult =
    mode === "content" && !contentIdle && contentResolved ? (contentState?.data ?? null) : null;
  const searchItems = mode === "all" && globalResolved ? (globalResult?.items ?? []) : [];

  useEffect(() => {
    if (!open) {
      const shouldSkip = skipRestoreFocusRef.current;
      skipRestoreFocusRef.current = false;
      const prev = previousFocusRef.current;
      previousFocusRef.current = null;
      if (!shouldSkip && prev && prev.isConnected) {
        requestAnimationFrame(() => prev.focus());
      }
      return;
    }
    skipRestoreFocusRef.current = false;
    previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setMode(projectRoot && initialMode === "content" ? "content" : "all");
    setQuery(initialQuery);
    setGlobalResult(null);
    setContentState(null);
    setSelectionState({ key: "", index: 0 });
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
        void getVeloomClient()
          .files.searchContent(projectRoot, trimmed, { caseSensitive, regex, maxMatches: 180 })
          .then((res) => {
            if (!cancelled) {
              setContentState({
                projectRoot,
                query: trimmed,
                caseSensitive,
                regex,
                attempt,
                data: res,
                error: null,
              });
            }
          })
          .catch((err) => {
            if (!cancelled) {
              setContentState({
                projectRoot,
                query: trimmed,
                caseSensitive,
                regex,
                attempt,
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
    let pending = false;
    const timer = window.setTimeout(
      () => {
        pending = true;
        void getVeloomClient()
          .search.global(projectId, query)
          .then((items) => {
            if (!cancelled) {
              setGlobalResult({ projectId, loomRefreshSignal, query, attempt, items, error: null });
            }
          })
          .catch((err) => {
            if (!cancelled) {
              setGlobalResult({
                projectId,
                loomRefreshSignal,
                query,
                attempt,
                items: null,
                error: err instanceof Error ? err.message : String(err),
              });
            }
          })
          .finally(() => {
            pending = false;
          });
      },
      query ? 90 : 0
    );

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      if (pending)
        void tryGetVeloomClient()
          ?.search?.cancelGlobal?.()
          .catch(() => {});
    };
  }, [open, mode, projectId, projectRoot, loomRefreshSignal, query, caseSensitive, regex, attempt]);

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
                    ? t("palette.locatorNode")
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
    const ordered =
      globalFailed && q
        ? []
        : (["todo", "message", "session", "file", "loom_note", "quick_inbox"] as const)
            .flatMap((kind) => searchItems.filter((item) => item.kind === kind))
            .filter((item) => q || !recentIds.has(item.id));

    return [
      ...recentEntries,
      ...ordered.map((item) => ({ kind: "search" as const, id: item.id, item })),
      ...matchedActions.map((action) => ({ kind: "action" as const, id: "act:" + action.id, action })),
    ];
  }, [
    actions,
    contentResult,
    globalFailed,
    mode,
    onOpenRecentItem,
    projectId,
    query,
    recentItems,
    searchItems,
    t,
  ]);

  const selectionKey = `${mode}:${query}:${entries.length}`;
  const activeIndex = selectionState.key === selectionKey ? selectionState.index : 0;
  const setActiveIndex = (next: number | ((prev: number) => number)) => {
    setSelectionState((prev) => {
      const base = prev.key === selectionKey ? prev.index : 0;
      const index = typeof next === "function" ? next(base) : next;
      return { key: selectionKey, index };
    });
  };

  useEffect(() => {
    if (open && entries.length > 0) {
      document.getElementById("palette-result-" + activeIndex)?.scrollIntoView({ block: "nearest" });
    }
  }, [open, activeIndex, entries.length]);

  if (!open) return null;

  function runEntry(entry: PaletteEntry) {
    skipRestoreFocusRef.current = true;
    previousFocusRef.current = null;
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
        ref={dialogRef}
        className="cmdk-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={t("palette.dialogAria")}
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (e.key === "Escape") {
            e.preventDefault();
            onClose();
            return;
          }
          if (e.key === "Tab") {
            if (!e.shiftKey && projectRoot && document.activeElement === inputRef.current) {
              e.preventDefault();
              setMode((cur) => (cur === "all" ? "content" : "all"));
              return;
            }
            const focusables = dialogRef.current
              ? Array.from(
                  dialogRef.current.querySelectorAll<HTMLElement>(
                    'button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])'
                  )
                ).filter((el) => el.offsetParent !== null)
              : [];
            if (focusables.length > 0) {
              e.preventDefault();
              const idx = focusables.indexOf(document.activeElement as HTMLElement);
              const nextIdx = e.shiftKey
                ? idx <= 0
                  ? focusables.length - 1
                  : idx - 1
                : (idx + 1) % focusables.length;
              focusables[nextIdx]?.focus();
            }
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
            if (loading && (mode === "content" || (Boolean(query.trim()) && picked?.kind !== "action")))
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
            aria-label={mode === "content" ? t("palette.placeholderContent") : t("palette.placeholderAll")}
            aria-expanded="true"
            aria-controls="palette-results"
            aria-activedescendant={entries.length ? "palette-result-" + activeIndex : undefined}
            ref={inputRef}
            className="cmdk-input"
            placeholder={mode === "content" ? t("palette.placeholderContent") : t("palette.placeholderAll")}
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
              <div className="cmdk-content-toggles" role="group" aria-label={t("palette.contentOptionsAria")}>
                <button
                  type="button"
                  className={`cmdk-toggle-btn${caseSensitive ? " is-active" : ""}`}
                  aria-pressed={caseSensitive}
                  title={t("palette.caseSensitive")}
                  onClick={() => setCaseSensitive((v) => !v)}
                >
                  Aa
                </button>
                <button
                  type="button"
                  className={`cmdk-toggle-btn${regex ? " is-active" : ""}`}
                  aria-pressed={regex}
                  title={t("palette.useRegex")}
                  onClick={() => setRegex((v) => !v)}
                >
                  .*
                </button>
              </div>
              <span className="cmdk-head-sep" aria-hidden="true" />
            </>
          )}
          {projectRoot && (
            <div className="cmdk-mode-seg" role="tablist" aria-label={t("palette.searchScopeAria")}>
              <button
                type="button"
                role="tab"
                aria-selected={mode === "all"}
                className={`cmdk-mode-btn${mode === "all" ? " is-active" : ""}`}
                onClick={() => setMode("all")}
              >
                {t("palette.scopeAll")}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={mode === "content"}
                className={`cmdk-mode-btn${mode === "content" ? " is-active" : ""}`}
                onClick={() => setMode("content")}
              >
                {t("palette.scopeContent")}
              </button>
            </div>
          )}
        </div>

        {failed && (
          <div className="cmdk-error-strip" role="status">
            <span>
              {searchError && searchError !== t("palette.searchFailed")
                ? t("palette.searchFailedWith", { error: searchError })
                : t("palette.searchFailed")}
            </span>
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
              {t("palette.retrySearch")}
            </button>
          </div>
        )}

        <div className="cmdk-list" role="listbox" aria-label={t("palette.resultsAria")} id="palette-results">
          {mode === "content" && contentResult && trimmedQuery && !failed && (
            <div className="cmdk-summary-line">
              <span>{t("palette.summarySpace", { name: projectName || t("palette.currentSpace") })}</span>
              <span>
                {t("palette.summaryMatches", {
                  files: contentResult.files.length,
                  matches: contentResult.totalMatches,
                })}
                {contentResult.truncated ? t("palette.truncated") : ""}
              </span>
            </div>
          )}
          {entries.length === 0
            ? !failed && (
                <div className="cmdk-empty">
                  {loading
                    ? t("palette.searching")
                    : mode === "content" && !query.trim()
                      ? t("palette.emptyContentPrompt")
                      : mode === "content"
                        ? t("palette.emptyContentNoMatch", {
                            space: projectName || t("palette.currentSpace"),
                            query: query.trim(),
                          })
                        : t("palette.emptyAllNoMatch")}
                </div>
              )
            : entries.map((entry, idx) => {
                const isSelected = idx === activeIndex;
                const item = entry.kind === "search" ? entry.item : null;
                const action = entry.kind === "action" ? entry.action : null;
                const recent = entry.kind === "recent" ? entry.recent : null;
                const group = resultGroup(entry, loomiName, locale);
                const isContentHit = entry.kind === "search" && Boolean(entry.lineTag);
                const showGroupHead = idx === 0 || resultGroup(entries[idx - 1], loomiName, locale) !== group;
                const fileParts =
                  entry.kind === "search" && entry.fileRelPath ? splitRelativePath(entry.fileRelPath) : null;
                const metaLabel = action?.badge ?? (item ? searchKindMeta(item, loomiName, locale) : null);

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
                            <ActionIcon icon={action.icon} theme={theme} loomiAppearance={loomiAppearance} />
                          ) : recent ? (
                            <RecentIcon kind={recent.kind} loomiAppearance={loomiAppearance} />
                          ) : item?.kind === "todo" ? (
                            <CheckSquare size={16} />
                          ) : item?.kind === "quick_inbox" ? (
                            <NotebookPen size={16} />
                          ) : item?.kind === "file" ? (
                            <FileText size={16} />
                          ) : item?.kind === "loom_note" ? (
                            <LoomiNavIcon appearance={loomiAppearance} size={16} />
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
                                action?.label ??
                                  (recent
                                    ? recent.kind === "session"
                                      ? formatSessionTitle(recent.title, locale)
                                      : recent.title
                                    : item?.kind === "session"
                                      ? formatSessionTitle(item.title, locale)
                                      : (item?.title ?? "")),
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
              <kbd className="cmdk-kbd-cap">↑↓</kbd> {t("palette.hintMove")}
            </span>
            <span className="cmdk-footer-hint">
              <kbd className="cmdk-kbd-cap">↵</kbd>{" "}
              {mode === "content" ? t("palette.hintJump") : t("palette.hintOpen")}
            </span>
            {projectRoot && (
              <span className="cmdk-footer-hint">
                <kbd className="cmdk-kbd-cap">Tab</kbd>{" "}
                {mode === "content" ? t("palette.hintBackAll") : t("palette.hintSwitchContent")}
              </span>
            )}
          </div>
          {mode === "content" ? (
            <kbd className="cmdk-kbd-cap">{formatAcceleratorLabel("CommandOrControl+Shift+F")}</kbd>
          ) : (
            <span className="cmdk-footer-hint">
              <kbd className="cmdk-kbd-cap">Esc</kbd> {t("cc.common.close")}
            </span>
          )}
        </div>
      </div>
    </div>
  );
}
