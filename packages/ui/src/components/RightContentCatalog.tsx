import type React from "react";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AtSign,
  CheckSquare,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  FileCode2,
  FileImage,
  FileSpreadsheet,
  FileText,
  Folder,
  FolderOpen,
  GitBranch,
  Layers,
  Presentation,
  RefreshCw,
  Search,
  Sparkles,
  X,
} from "lucide-react";
import { libraryTitle, privateText, safeCaption } from "../../../shared/src/LibraryAccess.js";
import type {
  FileEntry,
  LoomActionItem,
  LoomDocSummaryCard,
  PromptAttachment,
} from "../../../shared/src/Types.js";
import { useT } from "../app/UseLocale.js";
import { findDocuments, findMatters, isOutput, statusLabel, type LoomCatalog } from "./LoomCatalog.js";
import { LOOM_ROLE_LABEL } from "./LoomRoleLabels.js";
import {
  classifyFileEntry,
  naturalCollator,
  SPACE_FILE_CATEGORIES,
  type SpaceFileCategory,
} from "./SpaceViewHelpers.js";
import { OPEN_STATUSES } from "./TodoReviewHubHelpers.js";

interface RightContentCatalogProps {
  projectRoot: string | null;
  projectName?: string | null;
  loom2Docs?: LoomDocSummaryCard[];
  loomCatalog?: LoomCatalog | null;
  loom2Actions?: LoomActionItem[];
  activeFilePath?: string | null;
  activeLoom2DocId?: string | null;
  activeLoom2ActionId?: string | null;
  fileChangedSignal?: { filePath: string; seq: number } | null;
  onOpenFile: (entry: FileEntry, mode?: "preview" | "edit" | "split") => void;
  onOpenLoom2Doc?: (docId: string, title: string, anchor?: string) => void;
  onOpenLoom2Action?: (actionId: string, title: string) => void;
  onRefreshLoom?: () => Promise<void> | void;
  onAttachFileToChat?: (attachment: PromptAttachment) => void;
  onOpenFileTree?: () => void;
}

type CategoryKey = "loom" | "matters" | "todo" | SpaceFileCategory;

interface CatalogItem {
  id: string;
  kind: "file" | "loom2_doc" | "loom2_action";
  title: string;
  subtitle?: string;
  fileEntry?: FileEntry;
  loom2DocId?: string;
  anchor?: string;
  loom2ActionId?: string;
}

interface CatalogSection {
  key: CategoryKey;
  label: string;
  title?: string;
  items: CatalogItem[];
}

function getParentDirLabel(relativePath: string): string | undefined {
  const idx = relativePath.lastIndexOf("/");
  if (idx <= 0) return undefined;
  return relativePath.slice(0, idx);
}

function CategoryIcon({ category }: { category: CategoryKey }) {
  switch (category) {
    case "markdown":
      return <FileText size={14} />;
    case "mindmap":
      return <GitBranch size={14} />;
    case "office":
      return <Presentation size={14} />;
    case "spreadsheet":
      return <FileSpreadsheet size={14} />;
    case "media":
      return <FileImage size={14} />;
    case "loom":
      return <Sparkles size={14} />;
    case "matters":
      return <Layers size={14} />;
    case "todo":
      return <CheckSquare size={14} />;
    case "other":
      return <FileCode2 size={14} />;
  }
}

function highlightText(text: string, query: string): React.ReactNode {
  if (!query) return text;
  const idx = text.toLowerCase().indexOf(query.toLowerCase());
  if (idx === -1) return text;
  return (
    <>
      {text.slice(0, idx)}
      <mark className="rft-mark">{text.slice(idx, idx + query.length)}</mark>
      {text.slice(idx + query.length)}
    </>
  );
}

export function RightContentCatalog({
  projectRoot,
  projectName,
  loom2Docs = [],
  loomCatalog,
  loom2Actions = [],
  activeFilePath,
  activeLoom2DocId,
  activeLoom2ActionId,
  fileChangedSignal,
  onOpenFile,
  onOpenLoom2Doc,
  onOpenLoom2Action,
  onRefreshLoom,
  onAttachFileToChat,
  onOpenFileTree,
}: RightContentCatalogProps) {
  const { t } = useT();
  const [files, setFiles] = useState<FileEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [query, setQuery] = useState("");
  const [collapsed, setCollapsed] = useState<Partial<Record<CategoryKey, boolean>>>({});

  const loadFiles = useCallback(async () => {
    if (!projectRoot) {
      setFiles([]);
      return;
    }
    setLoading(true);
    try {
      const list = await window.veloom.files.listProjectFiles(projectRoot, false);
      setFiles(list);
    } catch {
      setFiles([]);
    } finally {
      setLoading(false);
    }
  }, [projectRoot]);

  useEffect(() => {
    void loadFiles();
  }, [loadFiles]);

  useEffect(() => {
    if (!fileChangedSignal || !projectRoot) return;
    if (fileChangedSignal.filePath.startsWith(projectRoot)) {
      void loadFiles();
    }
  }, [fileChangedSignal?.seq, fileChangedSignal?.filePath, projectRoot, loadFiles]);

  const trimmedQuery = query.trim();
  const lowerQuery = trimmedQuery.toLowerCase();

  const sections = useMemo<CatalogSection[]>(() => {
    const buckets: Record<CategoryKey, CatalogItem[]> = {
      loom: [],
      matters: [],
      todo: [],
      markdown: [],
      mindmap: [],
      office: [],
      spreadsheet: [],
      media: [],
      other: [],
    };

    for (const f of files) {
      const cat = classifyFileEntry(f);
      if (lowerQuery) {
        const hit =
          f.name.toLowerCase().includes(lowerQuery) || f.relativePath.toLowerCase().includes(lowerQuery);
        if (!hit) continue;
      }
      buckets[cat].push({
        id: `file:${f.path}`,
        kind: "file",
        title: f.name,
        subtitle: getParentDirLabel(f.relativePath),
        fileEntry: f,
      });
    }

    for (const { id } of SPACE_FILE_CATEGORIES) {
      buckets[id].sort((a, b) => naturalCollator.compare(a.title, b.title));
    }

    if (loom2Docs.length > 0) {
      const hits =
        lowerQuery && loomCatalog
          ? new Map(findDocuments(loomCatalog, lowerQuery).map((hit) => [hit.doc.id, hit]))
          : undefined;
      for (const d of loom2Docs) {
        const doc = loomCatalog?.library.get(d.docId);
        const title = doc ? libraryTitle(doc) : d.title;
        const hit = hits?.get(d.docId);
        const number = hit?.anchor && loomCatalog?.paragraphs.get(hit.anchor)?.number;
        const masked = loomCatalog?.privateDocs.has(d.docId);
        const label = number ? t("dr.cat.paragraphN", { n: number }) : LOOM_ROLE_LABEL[d.role];
        let summary = masked ? t("dr.sensitivePossible") : d.semanticSummary;
        if (hit?.anchor && !masked) {
          // A narrow row only has room for a few words before the match.
          const start = hit.snippet.toLowerCase().indexOf(lowerQuery);
          summary = start > 6 ? "…" + hit.snippet.slice(start - 6) : hit.snippet;
        }
        const subtitle = summary ? label + " · " + summary : label;
        if (
          lowerQuery &&
          !hit &&
          !title.toLowerCase().includes(lowerQuery) &&
          !subtitle.toLowerCase().includes(lowerQuery)
        )
          continue;
        buckets.loom.push({
          id: `loom2:${d.docId}`,
          kind: "loom2_doc",
          title,
          subtitle,
          loom2DocId: d.docId,
          anchor: hit?.anchor,
        });
      }
    }

    if (loomCatalog) {
      buckets.matters = findMatters(loomCatalog, lowerQuery).map((m) => ({
        id: "matter:" + m.id,
        kind: "loom2_doc",
        title: safeCaption(m.title, t("dr.sensitiveMatter")),
        loom2DocId: m.id,
        subtitle: loomCatalog.privateMatter(m)
          ? t("dr.sensitivePossible")
          : [statusLabel[m.status], m.summary].filter(Boolean).join(" · "),
      }));
    }
    const openActions = loom2Actions.filter((a) => OPEN_STATUSES.has(a.status));
    if (openActions.length > 0) {
      const actionItems: CatalogItem[] = openActions.map((a) => {
        const task = loomCatalog?.tasks.get(a.actionId);
        const count = task?.proposals.filter((p) => isOutput(p) && p.state !== "changed").length;
        const summary = [count ? t("dr.cat.draftCount", { count }) : "", task?.primary.due]
          .filter(Boolean)
          .join(" · ");
        const detail = [a.reasoningView?.goal, a.shortLabel].find((s) => s && s !== a.title);
        return {
          id: `todo:${a.actionId}`,
          kind: "loom2_action",
          title: safeCaption(a.title, t("titlebar.bcTodoSensitive")),
          subtitle:
            (task && loomCatalog?.privateTask(task)) ||
            a.reasoningView?.risks?.length ||
            privateText(a.title + "\n" + (detail ?? ""))
              ? t("dr.sensitivePossible")
              : summary || detail,
          loom2ActionId: a.actionId,
        };
      });
      buckets.todo = lowerQuery
        ? actionItems.filter(
            (item) =>
              item.title.toLowerCase().includes(lowerQuery) ||
              (item.subtitle?.toLowerCase().includes(lowerQuery) ?? false)
          )
        : actionItems;
    }

    const defs: Array<{ key: CategoryKey; label: string; title?: string }> = [
      { key: "todo", label: t("dr.cat.todoAndDrafts") },
      { key: "matters", label: t("dr.loomMatters") },
      { key: "loom", label: loomCatalog?.legacy ? t("dr.loomMatters") : t("dr.loomDocs") },
      ...SPACE_FILE_CATEGORIES.map((cat) => ({
        key: cat.id,
        label: cat.label,
        title: cat.title,
      })),
    ];

    return defs.map((d) => ({ ...d, items: buckets[d.key] })).filter((s) => s.items.length > 0);
  }, [files, lowerQuery, loom2Docs, loom2Actions, loomCatalog, t]);

  const totalCount = useMemo(() => sections.reduce((sum, s) => sum + s.items.length, 0), [sections]);

  const allCollapsed = useMemo(
    () => sections.length > 0 && sections.every((s) => Boolean(collapsed[s.key])),
    [sections, collapsed]
  );

  function toggleAllCategories() {
    if (allCollapsed) {
      setCollapsed({});
    } else {
      const next: Partial<Record<CategoryKey, boolean>> = {};
      for (const s of sections) next[s.key] = true;
      setCollapsed(next);
    }
  }

  async function handleRefresh() {
    await Promise.all([loadFiles(), onRefreshLoom ? Promise.resolve(onRefreshLoom()) : Promise.resolve()]);
  }

  if (
    !projectRoot &&
    !loom2Docs.length &&
    !loomCatalog?.matters.size &&
    !loom2Actions.some((a) => OPEN_STATUSES.has(a.status))
  ) {
    return (
      <div className="rft-empty">
        <Layers size={22} />
        <div>{t("dr.cat.emptyNoProject")}</div>
      </div>
    );
  }

  return (
    <div className="rcat-root">
      <div className="rp-subtoolbar rcat-toolbar" role="toolbar" aria-label={t("dr.cat.toolbarAria")}>
        <span
          className="vl-capsule-pill vl-capsule-identity rcat-identity"
          title={projectRoot || t("dr.cat.loomMemory")}
        >
          <Folder size={13} />
          <span className="vl-capsule-title">
            {projectName || (projectRoot ? projectRoot.split("/").pop() : t("dr.contentCatalog"))}
          </span>
        </span>
        <div className="vl-capsule-search rcat-search-capsule">
          <Search size={13} className="vl-capsule-search-icon" />
          <input
            className="rcat-search-input"
            aria-label={t("dr.cat.filterAria")}
            placeholder={t("dr.cat.filterPlaceholder")}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") setQuery("");
            }}
          />
          {query && (
            <button
              type="button"
              className="vl-capsule-search-clear"
              title={t("dr.cat.clearFilter")}
              aria-label={t("dr.cat.clearFilter")}
              onClick={() => setQuery("")}
            >
              <X size={12} />
            </button>
          )}
        </div>
        <div className="rp-subtoolbar-actions">
          {sections.length > 0 && (
            <button
              type="button"
              className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
              title={allCollapsed ? t("dr.cat.expandAll") : t("dr.cat.collapseAll")}
              aria-label={allCollapsed ? t("dr.cat.expandAll") : t("dr.cat.collapseAll")}
              onClick={toggleAllCategories}
            >
              {allCollapsed ? <ChevronsUpDown size={13} /> : <ChevronsDownUp size={13} />}
            </button>
          )}
          <button
            type="button"
            className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
            title={t("dr.cat.refreshCatalog")}
            aria-label={t("dr.cat.refreshCatalog")}
            onClick={() => void handleRefresh()}
          >
            <RefreshCw size={13} className={loading ? "spin" : undefined} />
          </button>
        </div>
      </div>

      <div className="rcat-scroll">
        {loading && totalCount === 0 ? (
          <div className="rft-sub-note">{t("dr.cat.indexing")}</div>
        ) : sections.length === 0 ? (
          <div className="rft-empty">
            <Layers size={20} />
            <div>
              {trimmedQuery ? t("dr.cat.noMatch", { query: trimmedQuery }) : t("dr.cat.emptyIndexed")}
            </div>
            {!trimmedQuery && onOpenFileTree && (
              <button type="button" className="btn-ghost" onClick={onOpenFileTree}>
                {t("dr.cat.openFileTree")}
              </button>
            )}
          </div>
        ) : (
          <div className="rcat-groups">
            {sections.map((section) => {
              const isCollapsed = !trimmedQuery && Boolean(collapsed[section.key]);
              return (
                <section className="rcat-group" key={section.key}>
                  <button
                    type="button"
                    className="rcat-cat-btn"
                    title={section.title ?? section.label}
                    aria-expanded={!isCollapsed}
                    onClick={() =>
                      setCollapsed((prev) => ({
                        ...prev,
                        [section.key]: !prev[section.key],
                      }))
                    }
                  >
                    <span className="rcat-cat-chevron">
                      {isCollapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                    </span>
                    <span className="rcat-cat-ico">
                      <CategoryIcon category={section.key} />
                    </span>
                    <span className="rcat-cat-label">{section.label}</span>
                    <span className="rcat-cat-count">{section.items.length}</span>
                  </button>

                  {!isCollapsed && (
                    <div className="rcat-items">
                      {section.items.map((item) => {
                        const isActive =
                          (item.kind === "file" &&
                            Boolean(activeFilePath) &&
                            item.fileEntry?.path === activeFilePath) ||
                          (item.kind === "loom2_doc" &&
                            Boolean(activeLoom2DocId) &&
                            item.loom2DocId === activeLoom2DocId) ||
                          (item.kind === "loom2_action" &&
                            Boolean(activeLoom2ActionId) &&
                            item.loom2ActionId === activeLoom2ActionId);

                        return (
                          <div key={item.id} className={`rcat-item-row ${isActive ? "active" : ""}`}>
                            <button
                              type="button"
                              className="rcat-item-btn"
                              title={
                                item.kind === "file"
                                  ? item.fileEntry?.relativePath
                                  : item.subtitle || item.title
                              }
                              onClick={() => {
                                if (item.kind === "file" && item.fileEntry) {
                                  onOpenFile(item.fileEntry);
                                } else if (item.kind === "loom2_doc" && item.loom2DocId) {
                                  onOpenLoom2Doc?.(item.loom2DocId, item.title, item.anchor);
                                } else if (item.kind === "loom2_action" && item.loom2ActionId) {
                                  onOpenLoom2Action?.(item.loom2ActionId, item.title);
                                }
                              }}
                            >
                              <span className="rcat-item-texts">
                                <span className="rcat-item-title">
                                  {highlightText(item.title, trimmedQuery)}
                                </span>
                                {item.subtitle && (
                                  <span className="rcat-item-sub">
                                    {highlightText(item.subtitle, trimmedQuery)}
                                  </span>
                                )}
                              </span>
                            </button>

                            {item.kind === "file" && item.fileEntry && projectRoot && (
                              <div className="rcat-item-actions">
                                {onAttachFileToChat && (
                                  <button
                                    type="button"
                                    className="icon-btn-xs"
                                    title={t("dr.cat.attachToChat")}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      const fe = item.fileEntry!;
                                      onAttachFileToChat({
                                        id: `file-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                                        kind: "file",
                                        name: fe.name,
                                        path: fe.path,
                                        relativePath: fe.relativePath,
                                      });
                                    }}
                                  >
                                    <AtSign size={12} />
                                  </button>
                                )}
                                <button
                                  type="button"
                                  className="icon-btn-xs"
                                  title={t("dr.cat.revealInFinder")}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    void window.veloom.files.revealInFinder(
                                      item.fileEntry!.path,
                                      projectRoot
                                    );
                                  }}
                                >
                                  <FolderOpen size={12} />
                                </button>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </section>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
