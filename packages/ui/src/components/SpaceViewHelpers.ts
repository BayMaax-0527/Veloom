import { formatLocaleDateTime, t } from "@veloom/shared/I18n.js";
import {
  isChartFileName,
  isMarkdownExt,
  isMindMapFileName,
  isOfficeDocExt,
  isSpreadsheetExt,
} from "../../../shared/src/AttachmentTypes.js";
import { isPreviewableMediaExt } from "../../../shared/src/MediaPortals.js";
import type { ActiveCanvasState, FileEntry } from "../../../shared/src/Types.js";

export type SpaceCategory =
  "all" | "inbox" | "markdown" | "mindmap" | "office" | "spreadsheet" | "media" | "other";
export type SpaceFileCategory = Exclude<SpaceCategory, "all" | "inbox">;
export type SpaceTopTab = "all" | "inbox";

export interface SpaceCategoryMeta<TId extends SpaceCategory = SpaceCategory> {
  id: TId;
  label: string;
  title: string;
}

export type CanvasAnchor = Partial<Omit<ActiveCanvasState, "filePath" | "targetId" | "title" | "revision">>;

/**
 * Single Source of Truth for file content classification across both Space (`空间`)
 * and Right Workbench Content Catalog (`内容索引`).
 */
export const SPACE_FILE_CATEGORIES: readonly SpaceCategoryMeta<SpaceFileCategory>[] = [
  {
    id: "markdown",
    get label() {
      return t("sf.cat.markdown");
    },
    get title() {
      return t("sf.cat.markdownTitle");
    },
  },
  {
    id: "mindmap",
    get label() {
      return t("sf.cat.mindmap");
    },
    get title() {
      return t("sf.cat.mindmapTitle");
    },
  },
  {
    id: "office",
    get label() {
      return t("sf.cat.office");
    },
    get title() {
      return t("sf.cat.officeTitle");
    },
  },
  {
    id: "spreadsheet",
    get label() {
      return t("sf.cat.spreadsheet");
    },
    get title() {
      return t("sf.cat.spreadsheetTitle");
    },
  },
  {
    id: "media",
    get label() {
      return t("sf.cat.media");
    },
    get title() {
      return t("sf.cat.mediaTitle");
    },
  },
  {
    id: "other",
    get label() {
      return t("sf.cat.other");
    },
    get title() {
      return t("sf.cat.otherTitle");
    },
  },
];

export const SPACE_TOP_TABS: readonly SpaceCategoryMeta<SpaceTopTab>[] = [
  {
    id: "all",
    get label() {
      return t("sf.cat.project");
    },
    get title() {
      return t("sf.cat.projectTitle");
    },
  },
  {
    id: "inbox",
    get label() {
      return t("sf.cat.inbox");
    },
    get title() {
      return t("sf.cat.inboxTitle");
    },
  },
];

export const SPACE_FILTER_ITEMS: readonly SpaceCategoryMeta<SpaceCategory>[] = [
  {
    id: "all",
    get label() {
      return t("sf.cat.all");
    },
    get title() {
      return t("sf.cat.allTitle");
    },
  },
  ...SPACE_FILE_CATEGORIES,
];

export const SPACE_CATEGORY_TITLES: Record<SpaceCategory, string> = {
  get all() {
    return t("sf.cat.projectTitle");
  },
  get inbox() {
    return t("sf.cat.inboxTitle");
  },
  get markdown() {
    return t("sf.cat.markdownTitle");
  },
  get mindmap() {
    return t("sf.cat.mindmapTitle");
  },
  get office() {
    return t("sf.cat.officeTitle");
  },
  get spreadsheet() {
    return t("sf.cat.spreadsheetTitle");
  },
  get media() {
    return t("sf.cat.mediaTitle");
  },
  get other() {
    return t("sf.cat.otherTitle");
  },
};

export const SPACE_SORT_LABELS: Record<"name" | "mtime" | "size", string> = {
  get name() {
    return t("sf.cat.sortName");
  },
  get mtime() {
    return t("sf.cat.sortMtime");
  },
  get size() {
    return t("sf.cat.sortSize");
  },
};

export function classifyFileEntry(entry: FileEntry): SpaceFileCategory {
  if (isMindMapFileName(entry.name)) {
    return "mindmap";
  }
  if (isMarkdownExt(entry.ext)) return "markdown";
  if (isOfficeDocExt(entry.ext)) return "office";
  if (isSpreadsheetExt(entry.ext) || isChartFileName(entry.name)) return "spreadsheet";
  if (isPreviewableMediaExt(entry.ext)) return "media";
  return "other";
}

export function formatBytes(size: number): string {
  if (size <= 0) return "";
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatModifiedTime(mtimeMs?: number): string {
  if (!mtimeMs) return "";
  try {
    return formatLocaleDateTime(mtimeMs, {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}

export const naturalCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

export function collectProjectDirs(
  projectRoot: string | null,
  dirEntries: readonly FileEntry[],
  allProjectFiles: readonly FileEntry[]
): string[] {
  if (!projectRoot) return [];
  const set = new Set<string>([projectRoot]);
  for (const d of dirEntries) {
    if (d.isDirectory) set.add(d.path);
  }
  for (const f of allProjectFiles) {
    const idx = f.relativePath.lastIndexOf("/");
    if (idx > 0) {
      const parts = f.relativePath.slice(0, idx).split("/");
      let acc = projectRoot.replace(/\/$/, "");
      for (const p of parts) {
        acc = `${acc}/${p}`;
        set.add(acc);
      }
    }
  }
  return Array.from(set).sort((a, b) => naturalCollator.compare(a, b));
}

export function filterAndSortSpaceEntries(params: {
  isInboxTab: boolean;
  inboxEntries: readonly FileEntry[];
  dirEntries: readonly FileEntry[];
  allProjectFiles: readonly FileEntry[];
  searchQuery: string;
  sortBy: "name" | "mtime" | "size";
  sortDir: "asc" | "desc";
  userPickedSort: boolean;
}): FileEntry[] {
  const {
    isInboxTab,
    inboxEntries,
    dirEntries,
    allProjectFiles,
    searchQuery,
    sortBy,
    sortDir,
    userPickedSort,
  } = params;
  const q = searchQuery.trim().toLowerCase();
  const base: readonly FileEntry[] = isInboxTab
    ? q
      ? inboxEntries.filter(
          (f) => f.name.toLowerCase().includes(q) || f.relativePath.toLowerCase().includes(q)
        )
      : inboxEntries
    : !q
      ? dirEntries
      : allProjectFiles.filter(
          (f) => f.name.toLowerCase().includes(q) || f.relativePath.toLowerCase().includes(q)
        );
  if (isInboxTab && !userPickedSort) {
    return [...base].sort(
      (a, b) => (b.mtimeMs ?? 0) - (a.mtimeMs ?? 0) || naturalCollator.compare(a.name, b.name)
    );
  }
  const factor = sortDir === "asc" ? 1 : -1;
  return [...base].sort((a, b) => {
    if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
    if (sortBy === "size") return (a.size - b.size) * factor || naturalCollator.compare(a.name, b.name);
    if (sortBy === "mtime") {
      return ((a.mtimeMs ?? 0) - (b.mtimeMs ?? 0)) * factor || naturalCollator.compare(a.name, b.name);
    }
    return naturalCollator.compare(a.name, b.name) * factor;
  });
}

export function buildSpaceBreadcrumbs(
  project: { name: string; path: string } | null,
  currentDir: string | null
): Array<{ label: string; path: string }> {
  if (!project || !currentDir) return [];
  const rel = currentDir.startsWith(project.path)
    ? currentDir.slice(project.path.length).replace(/^\/+/, "")
    : "";
  const parts = rel ? rel.split("/") : [];
  const items: Array<{ label: string; path: string }> = [{ label: project.name, path: project.path }];
  let acc = project.path;
  for (const part of parts) {
    acc = `${acc.replace(/\/$/, "")}/${part}`;
    items.push({ label: part, path: acc });
  }
  return items;
}

export function fileQuestion(file: FileEntry, anchor?: CanvasAnchor): string {
  const location = [
    anchor?.sheetRange,
    anchor?.mindmapNodePath?.join(" / "),
    anchor?.mindmapNodeId && t("sf.cat.anchorNodeId", { id: anchor.mindmapNodeId }),
    anchor?.pageNumber != null && t("sf.cat.anchorPage", { page: anchor.pageNumber }),
    anchor?.regionRect && t("sf.cat.anchorRegion", { rect: JSON.stringify(anchor.regionRect) }),
    anchor?.paragraphIndex != null && t("sf.cat.anchorPara", { index: anchor.paragraphIndex }),
    anchor?.slideNumber != null && t("sf.cat.anchorSlide", { slide: anchor.slideNumber }),
    anchor?.slideBlockId && t("sf.cat.anchorBlock", { blockId: anchor.slideBlockId }),
  ]
    .filter(Boolean)
    .join(" · ");
  const selection = anchor?.selectedText?.trim();
  if (!location && !selection) return t("sf.cat.questionFile", { path: file.relativePath });
  const quote = selection ? `\n> ${selection.slice(0, 600)}\n` : "";
  return location
    ? t("sf.cat.questionSelectionAt", { path: file.relativePath, location, quote })
    : t("sf.cat.questionSelection", { path: file.relativePath, quote });
}
