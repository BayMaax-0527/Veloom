import { useEffect, useMemo, useRef, useState } from "react";
import {
  BarChart3,
  FileDiff,
  FileText,
  FolderOpen,
  GitBranch,
  Globe,
  Layers,
  Search,
  Sparkles,
  Terminal,
  X,
} from "lucide-react";
import type { FileEntry, LoomDocSummaryCard } from "@veloom/shared";
import { isChartFileName, isMindMapFileName } from "@veloom/shared/AttachmentTypes";
import { useT } from "../app/UseLocale.js";
import { tryGetVeloomClient } from "../services/VeloomClient.js";

/** Retained for compatibility with any tab strip icon reference. */
export function GuideCompassGlyph({ size = 16, className }: { size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true" className={className}>
      <path
        d="M8 14C11.3137 14 14 11.3137 14 8C14 4.68629 11.3137 2 8 2C4.68629 2 2 4.68629 2 8C2 11.3137 4.68629 14 8 14Z"
        stroke="currentColor"
      />
      <path
        d="M10.6101 5.39014L8.99014 8.99014L5.39014 10.6101L7.01014 7.01014L10.6101 5.39014Z"
        fill="currentColor"
      />
    </svg>
  );
}

const LOCAL_FILE_EXT_RE =
  /\.(?:md|markdown|vmap|vchart|json|jsonc|jsonl|ts|tsx|js|jsx|mjs|cjs|css|scss|html|htm|py|go|rs|java|c|cpp|h|sh|sql|yaml|yml|toml|xml|txt|log|csv|tsv|xlsx?|docx?|pptx?|pdf|png|jpe?g|webp|gif|svg|mp4|mov|mp3|wav)$/i;

function looksLikeUrl(raw: string): boolean {
  const s = raw.trim();
  if (!s || /\s/.test(s)) return false;
  if (/^https?:\/\//i.test(s)) return true;
  if (/^(?:localhost|127\.0\.0\.1)(?::\d+)?(?:\/.*)?$/i.test(s)) return true;
  if (LOCAL_FILE_EXT_RE.test(s)) return false;
  return /^[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:\/.*)?$/i.test(s);
}

function normalizeUrl(raw: string): string {
  const s = raw.trim();
  if (/^https?:\/\//i.test(s)) return s;
  if (/^(?:localhost|127\.0\.0\.1)(?::\d+)?(?:\/.*)?$/i.test(s)) return `http://${s}`;
  return `https://${s}`;
}

type OmniboxSuggestion =
  | { id: string; kind: "url"; label: string; subtitle: string; url: string }
  | { id: string; kind: "file"; label: string; subtitle: string; entry: FileEntry }
  | { id: string; kind: "loom"; label: string; subtitle: string; doc: LoomDocSummaryCard }
  | { id: string; kind: "global_search"; label: string; subtitle: string; query: string };

interface RightWorkbenchGuideProps {
  tabId: string;
  active: boolean;
  projectRoot: string | null;
  pendingDraftsCount: number;
  loom2Docs: LoomDocSummaryCard[];
  onOpenFile: (entry: FileEntry, replaceGuideId: string) => void;
  onOpenFiles: (replaceGuideId: string) => void;
  onOpenCatalog: (replaceGuideId: string) => void;
  onOpenBrowser: (url: string, replaceGuideId: string) => void;
  onOpenChanges: (subTab: "git" | "drafts", replaceGuideId: string) => void;
  onOpenTerminal: (replaceGuideId: string) => void;
  onOpenLoom2Doc: (docId: string, title: string, replaceGuideId: string) => void;
  onOpenGlobalSearch?: (query?: string) => void;
}

export function RightWorkbenchGuide({
  tabId,
  active,
  projectRoot,
  pendingDraftsCount,
  loom2Docs,
  onOpenFile,
  onOpenFiles,
  onOpenCatalog,
  onOpenBrowser,
  onOpenChanges,
  onOpenTerminal,
  onOpenLoom2Doc,
  onOpenGlobalSearch,
}: RightWorkbenchGuideProps) {
  const { t } = useT();
  const [query, setQuery] = useState("");
  const [files, setFiles] = useState<FileEntry[]>([]);
  const [focused, setFocused] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!active || !projectRoot) return;
    let cancelled = false;
    const client = tryGetVeloomClient();
    if (!client) return;
    void client.files
      .listProjectFiles(projectRoot, false)
      .then((list: FileEntry[]) => {
        if (!cancelled) setFiles(list.filter((entry) => !entry.isDirectory));
      })
      .catch(() => {
        if (!cancelled) setFiles([]);
      });
    return () => {
      cancelled = true;
    };
  }, [active, projectRoot]);

  useEffect(() => {
    const onPointerDown = (event: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) {
        setFocused(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    return () => document.removeEventListener("mousedown", onPointerDown);
  }, []);

  const suggestions = useMemo<OmniboxSuggestion[]>(() => {
    const raw = query.trim();
    if (!raw) return [];
    const q = raw.toLowerCase();
    const out: OmniboxSuggestion[] = [];

    if (looksLikeUrl(raw)) {
      const url = normalizeUrl(raw);
      out.push({
        id: `url:${url}`,
        kind: "url",
        label: t("dr.guide.openWeb", { url: raw }),
        subtitle: url,
        url,
      });
    }

    const matchedFiles = files
      .filter((f) => f.name.toLowerCase().includes(q) || f.relativePath.toLowerCase().includes(q))
      .sort((a, b) => {
        const aStarts = a.name.toLowerCase().startsWith(q) ? 0 : 1;
        const bStarts = b.name.toLowerCase().startsWith(q) ? 0 : 1;
        if (aStarts !== bStarts) return aStarts - bStarts;
        return a.relativePath.length - b.relativePath.length;
      })
      .slice(0, 6);

    for (const entry of matchedFiles) {
      out.push({
        id: `file:${entry.path}`,
        kind: "file",
        label: entry.name,
        subtitle: entry.relativePath,
        entry,
      });
    }

    const matchedDocs = loom2Docs
      .filter(
        (doc) =>
          doc.title.toLowerCase().includes(q) ||
          doc.semanticSummary.toLowerCase().includes(q) ||
          doc.tags.some((tag) => tag.toLowerCase().includes(q))
      )
      .slice(0, 3);

    for (const doc of matchedDocs) {
      out.push({
        id: `loom:${doc.docId}`,
        kind: "loom",
        label: doc.title,
        subtitle: doc.docId.startsWith("doc:") ? t("dr.loomDocs") : t("dr.loomMatters"),
        doc,
      });
    }

    if (onOpenGlobalSearch && !looksLikeUrl(raw)) {
      out.push({
        id: `global:${raw}`,
        kind: "global_search",
        label: t("dr.guide.globalSearchItem", { query: raw }),
        subtitle: t("dr.guide.globalSearchSub"),
        query: raw,
      });
    }

    return out;
  }, [files, loom2Docs, onOpenGlobalSearch, query, t]);

  useEffect(() => {
    if (query !== undefined || suggestions.length >= 0) {
      setActiveIndex(0);
    }
  }, [query, suggestions.length]);

  const executeSuggestion = (item: OmniboxSuggestion) => {
    setFocused(false);
    setQuery("");
    if (item.kind === "url") {
      onOpenBrowser(item.url, tabId);
    } else if (item.kind === "file") {
      onOpenFile(item.entry, tabId);
    } else if (item.kind === "loom") {
      onOpenLoom2Doc(item.doc.docId, item.doc.title, tabId);
    } else {
      onOpenGlobalSearch?.(item.query);
    }
  };

  const hasLoomTile = loom2Docs.length > 0;
  const showDropdown = focused && suggestions.length > 0;

  return (
    <div className="rp-pane-slot rp-guide" style={{ display: active ? "flex" : "none" }}>
      <div className="rp-guide-inner">
        {/* Top Floating Pill Omnibox (Search Files or Enter URL) */}
        <div className="rp-guide-omnibox-wrap" ref={wrapRef}>
          <div className={`rp-guide-omnibox${focused ? " is-focused" : ""}`}>
            <Search size={16} className="rp-guide-omnibox-icon" aria-hidden="true" />
            <input
              ref={inputRef}
              type="text"
              role="combobox"
              aria-controls="rp-guide-suggest-listbox"
              className="rp-guide-omnibox-input"
              placeholder={t("dr.guide.omniboxPlaceholder")}
              aria-label={t("dr.guide.omniboxPlaceholder")}
              aria-expanded={showDropdown}
              value={query}
              onFocus={() => setFocused(true)}
              onChange={(e) => {
                setQuery(e.target.value);
                setFocused(true);
              }}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return;
                if (e.key === "Escape") {
                  if (query) {
                    setQuery("");
                  } else {
                    setFocused(false);
                    inputRef.current?.blur();
                  }
                  return;
                }
                if (e.key === "ArrowDown" && suggestions.length > 0) {
                  e.preventDefault();
                  setActiveIndex((i) => (i + 1) % suggestions.length);
                  return;
                }
                if (e.key === "ArrowUp" && suggestions.length > 0) {
                  e.preventDefault();
                  setActiveIndex((i) => (i - 1 + suggestions.length) % suggestions.length);
                  return;
                }
                if (e.key === "Enter") {
                  const trimmed = query.trim();
                  if (!trimmed) return;
                  e.preventDefault();
                  if (suggestions[activeIndex]) {
                    executeSuggestion(suggestions[activeIndex]);
                  } else if (looksLikeUrl(trimmed)) {
                    setFocused(false);
                    setQuery("");
                    onOpenBrowser(normalizeUrl(trimmed), tabId);
                  } else {
                    setFocused(false);
                    setQuery("");
                    onOpenGlobalSearch?.(trimmed);
                  }
                }
              }}
            />
            {query && (
              <button
                type="button"
                className="rp-guide-omnibox-clear"
                data-tooltip={t("dr.guide.clearInput")}
                aria-label={t("dr.guide.clearInput")}
                onClick={() => {
                  setQuery("");
                  inputRef.current?.focus();
                }}
              >
                <X size={13} />
              </button>
            )}
          </div>

          {showDropdown && (
            <div
              id="rp-guide-suggest-listbox"
              className="rp-guide-suggest"
              role="listbox"
              aria-label={t("dr.guide.suggestAria")}
            >
              {suggestions.map((item, idx) => (
                <button
                  key={item.id}
                  type="button"
                  role="option"
                  aria-selected={idx === activeIndex}
                  className={`rp-guide-suggest-item${idx === activeIndex ? " is-active" : ""}`}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => executeSuggestion(item)}
                >
                  <span className="rp-guide-suggest-ico" aria-hidden="true">
                    {item.kind === "url" ? (
                      <Globe size={14} />
                    ) : item.kind === "loom" ? (
                      <Sparkles size={14} />
                    ) : item.kind === "global_search" ? (
                      <Search size={14} />
                    ) : isMindMapFileName(item.entry.name) ? (
                      <GitBranch size={14} />
                    ) : isChartFileName(item.entry.name) ? (
                      <BarChart3 size={14} />
                    ) : (
                      <FileText size={14} />
                    )}
                  </span>
                  <span className="rp-guide-suggest-texts">
                    <span className="rp-guide-suggest-label">{item.label}</span>
                    {item.subtitle !== item.label && (
                      <span className="rp-guide-suggest-sub">{item.subtitle}</span>
                    )}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Section Header + 2-Column Soft Rounded Tile Grid */}
        <div className="rp-guide-section">
          <div className="rp-guide-section-head">
            <span className="rp-guide-section-title">{t("dr.guide.openSection")}</span>
            {onOpenGlobalSearch && (
              <button
                type="button"
                className="rp-guide-section-action"
                title={t("dr.guide.fullTextTooltip")}
                onClick={() => onOpenGlobalSearch()}
              >
                <Search size={12} />
                <span>{t("dr.guide.fullText")}</span>
              </button>
            )}
          </div>

          <div className="rp-guide-grid">
            <button
              type="button"
              className="rp-guide-tile"
              title={t("dr.guide.filesTooltip")}
              onClick={() => onOpenFiles(tabId)}
            >
              <span className="rp-guide-tile-top">
                <FolderOpen size={16} strokeWidth={1.75} />
              </span>
              <span className="rp-guide-tile-label">{t("dr.localFiles")}</span>
            </button>

            <button
              type="button"
              className="rp-guide-tile"
              title={t("dr.guide.catalogTooltip")}
              onClick={() => onOpenCatalog(tabId)}
            >
              <span className="rp-guide-tile-top">
                <Layers size={16} strokeWidth={1.75} />
              </span>
              <span className="rp-guide-tile-label">{t("dr.contentCatalog")}</span>
            </button>

            <button
              type="button"
              className="rp-guide-tile"
              title={
                pendingDraftsCount > 0
                  ? t("dr.guide.changesTooltipCount", { count: pendingDraftsCount })
                  : t("dr.guide.changesTooltip")
              }
              onClick={() => onOpenChanges(pendingDraftsCount > 0 ? "drafts" : "git", tabId)}
            >
              <span className="rp-guide-tile-top">
                <FileDiff size={16} strokeWidth={1.75} />
                {pendingDraftsCount > 0 && (
                  <span
                    className="rp-guide-tile-dot"
                    role="img"
                    aria-label={t("dr.guide.pendingDraftsAria", { count: pendingDraftsCount })}
                  />
                )}
              </span>
              <span className="rp-guide-tile-label">{t("dr.guide.changes")}</span>
            </button>

            <button
              type="button"
              className="rp-guide-tile"
              title={t("dr.guide.terminalTooltip")}
              onClick={() => onOpenTerminal(tabId)}
            >
              <span className="rp-guide-tile-top">
                <Terminal size={16} strokeWidth={1.75} />
              </span>
              <span className="rp-guide-tile-label">{t("dr.guide.terminal")}</span>
            </button>

            {hasLoomTile && (
              <button
                type="button"
                className="rp-guide-tile"
                title={t("dr.guide.loomTooltip")}
                onClick={() => onOpenLoom2Doc(loom2Docs[0].docId, loom2Docs[0].title, tabId)}
              >
                <span className="rp-guide-tile-top">
                  <Sparkles size={16} strokeWidth={1.75} />
                </span>
                <span className="rp-guide-tile-label">
                  {loom2Docs[0].docId.startsWith("doc:") ? t("dr.loomDocs") : t("dr.loomMatters")}
                </span>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
