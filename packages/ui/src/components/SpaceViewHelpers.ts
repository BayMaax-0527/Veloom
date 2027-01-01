import type { ActiveCanvasState, FileEntry } from "@veloom/shared";
import { isChartFileName, isMarkdownExt, isMindMapFileName } from "@veloom/shared/AttachmentTypes.js";
import { formatLocaleDateTime, t } from "@veloom/shared/I18n.js";
import { isSpaceInboxRootDir } from "@veloom/shared/SpaceInbox.js";
import {
  isPathEqualOrWithinRoot,
  joinWorkspacePath,
  relativeWorkspacePath,
  sameWorkspacePath,
  splitRelativeSegments,
  stripTrailingSeparators,
  workspacePathCompareKey,
} from "@veloom/shared/WorkspacePath.js";
import { tryGetVeloomClient } from "../services/VeloomClient.js";
import { isExtendedMediaExt, isExtendedOfficeDocExt, isExtendedSpreadsheetExt } from "./ExtraFormatTypes.js";
import type { PromptAttachmentDocScope } from "./ScopedPreviewSelection.js";

export type SpaceCategory =
  "all" | "inbox" | "markdown" | "mindmap" | "office" | "spreadsheet" | "media" | "other";
export type SpaceFileCategory = Exclude<SpaceCategory, "all" | "inbox">;
export type SpaceTopTab = "all" | "inbox";

export const emptyCategoryCounts = (): Record<SpaceCategory, number> => ({
  all: 0,
  inbox: 0,
  markdown: 0,
  mindmap: 0,
  office: 0,
  spreadsheet: 0,
  media: 0,
  other: 0,
});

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

export interface ProjectFileDeletedEvent {
  root: string;
  path: string;
  directory: boolean;
}

export const PROJECT_FILE_DELETED_EVENT = "veloom:project-file-deleted";
const PROJECT_FILE_DELETED_CHANNEL = "veloom:project-file-deleted";
const WINDOW_EVENT_ORIGIN_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
let deleteChannel: BroadcastChannel | null | undefined;

function getDeleteBroadcastChannel(): BroadcastChannel | null {
  if (deleteChannel !== undefined) return deleteChannel;
  if (typeof BroadcastChannel === "undefined") {
    deleteChannel = null;
    return null;
  }
  try {
    deleteChannel = new BroadcastChannel(PROJECT_FILE_DELETED_CHANNEL);
  } catch {
    deleteChannel = null;
  }
  return deleteChannel;
}

export function matchesDeletedPath(targetPath: string, detail: ProjectFileDeletedEvent): boolean {
  return detail.directory
    ? isPathEqualOrWithinRoot(targetPath, detail.path)
    : sameWorkspacePath(targetPath, detail.path);
}

export function publishProjectFileDeleted(detail: ProjectFileDeletedEvent): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent<ProjectFileDeletedEvent>(PROJECT_FILE_DELETED_EVENT, { detail }));
  }
  try {
    getDeleteBroadcastChannel()?.postMessage({ origin: WINDOW_EVENT_ORIGIN_ID, detail });
  } catch {
    // Ignore cross-window broadcast failures (e.g. closed channel in tear-down).
  }
}

export function subscribeProjectFileDeleted(listener: (detail: ProjectFileDeletedEvent) => void): () => void {
  if (typeof window === "undefined") return () => {};
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<ProjectFileDeletedEvent>).detail;
    if (detail && detail.root && detail.path) listener(detail);
  };
  window.addEventListener(PROJECT_FILE_DELETED_EVENT, handler);

  let bc: BroadcastChannel | null = null;
  if (typeof BroadcastChannel !== "undefined") {
    try {
      bc = new BroadcastChannel(PROJECT_FILE_DELETED_CHANNEL);
      bc.addEventListener("message", (event: MessageEvent) => {
        const payload = event.data as { origin?: string; detail?: ProjectFileDeletedEvent } | null;
        if (!payload || payload.origin === WINDOW_EVENT_ORIGIN_ID) return;
        const detail = payload.detail;
        if (detail && detail.root && detail.path) listener(detail);
      });
    } catch {
      bc = null;
    }
  }

  // Forward optional main-process cross-window deletion push hook when available.
  const filesApi = tryGetVeloomClient()?.files as
    | { onProjectFileDeleted?: (cb: (detail: ProjectFileDeletedEvent) => void) => () => void }
    | undefined;
  const unsubIpc =
    typeof filesApi?.onProjectFileDeleted === "function"
      ? filesApi.onProjectFileDeleted((detail) => {
          if (detail && detail.root && detail.path) listener(detail);
        })
      : undefined;

  return () => {
    window.removeEventListener(PROJECT_FILE_DELETED_EVENT, handler);
    bc?.close();
    unsubIpc?.();
  };
}

export function pauseMediaElementsIn(root: HTMLElement | null): void {
  if (!root) return;
  for (const media of root.querySelectorAll<HTMLMediaElement>("audio, video")) {
    if (!media.paused) media.pause();
  }
}

export function observeHiddenMediaPause(getRoot: () => HTMLElement | null): () => void {
  const checkHidden = () => {
    const root = getRoot();
    if (!root) return;
    if (document.visibilityState === "hidden") return pauseMediaElementsIn(root);
    for (let cur: HTMLElement | null = root; cur; cur = cur.parentElement) {
      if (cur.hidden || window.getComputedStyle(cur).display === "none") {
        pauseMediaElementsIn(root);
        return;
      }
    }
  };
  document.addEventListener("visibilitychange", checkHidden);
  const root = getRoot();
  const mo = typeof MutationObserver !== "undefined" ? new MutationObserver(checkHidden) : null;
  if (mo && root) {
    for (
      let cur: HTMLElement | null = root;
      cur && cur !== document.documentElement;
      cur = cur.parentElement
    ) {
      mo.observe(cur, { attributes: true, attributeFilter: ["hidden", "style", "class"] });
    }
  }
  return () => {
    document.removeEventListener("visibilitychange", checkHidden);
    mo?.disconnect();
  };
}

export function isSpaceErrorMessage(msg: string): boolean {
  const lower = msg.toLowerCase();
  const errWords = [
    "failed",
    "conflict",
    "error",
    t("sf.space.errWordFailed", undefined, "zh-CN"),
    t("sf.space.errWordConflict", undefined, "zh-CN"),
    t("sf.space.errWordError", undefined, "zh-CN"),
  ];
  return errWords.some((w) => lower.includes(w) || msg.includes(w));
}

export function computeSpaceCategoryCounts(
  recursiveList: readonly FileEntry[],
  inboxCount: number
): Record<SpaceCategory, number> {
  const counts: Record<SpaceCategory, number> = {
    ...emptyCategoryCounts(),
    all: recursiveList.length,
    inbox: inboxCount,
  };
  for (const f of recursiveList) counts[classifyFileEntry(f)] += 1;
  return counts;
}

export function buildRequestedFileEntry(requestedFilePath: string, projectRoot: string): FileEntry {
  const rel = relativeWorkspacePath(requestedFilePath, projectRoot) ?? "";
  const canonicalPath = joinWorkspacePath(projectRoot, rel);
  const name = canonicalPath.split(/[\\/]/).filter(Boolean).pop() || rel;
  const dot = name.lastIndexOf(".");
  return {
    name,
    path: canonicalPath,
    relativePath: rel,
    isDirectory: false,
    size: 0,
    ext: dot >= 0 ? name.slice(dot).toLowerCase() : "",
  };
}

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
  if (isExtendedOfficeDocExt(entry.ext)) return "office";
  if (isExtendedSpreadsheetExt(entry.ext) || isChartFileName(entry.name)) return "spreadsheet";
  if (isExtendedMediaExt(entry.ext)) return "media";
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
  const rootClean = stripTrailingSeparators(projectRoot);
  const seen = new Set<string>([workspacePathCompareKey(rootClean)]);
  const dirs: string[] = [rootClean];
  const addDir = (dir: string) => {
    const key = workspacePathCompareKey(dir);
    if (!seen.has(key)) {
      seen.add(key);
      dirs.push(dir);
    }
  };
  for (const d of dirEntries) {
    if (d.isDirectory) addDir(d.path);
  }
  for (const f of allProjectFiles) {
    const parts = splitRelativeSegments(f.relativePath);
    if (parts.length > 1) {
      let acc = rootClean;
      for (let i = 0; i < parts.length - 1; i += 1) {
        acc = joinWorkspacePath(acc, parts[i]!);
        addDir(acc);
      }
    }
  }
  return dirs.sort((a, b) => naturalCollator.compare(a, b));
}

export function filterAndSortSpaceEntries(params: {
  isInboxTab: boolean;
  showHidden?: boolean;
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
    showHidden = false,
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
      ? showHidden
        ? dirEntries
        : dirEntries.filter((entry) => !isSpaceInboxRootDir(entry))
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
  const rel = relativeWorkspacePath(currentDir, project.path) ?? "";
  const parts = splitRelativeSegments(rel);
  const items: Array<{ label: string; path: string }> = [{ label: project.name, path: project.path }];
  let acc = project.path;
  for (const part of parts) {
    acc = joinWorkspacePath(acc, part);
    items.push({ label: part, path: acc });
  }
  return items;
}

export type SpaceAskAiHandler = (
  promptText: string,
  filePath?: string,
  options?: {
    nodeIds?: string[];
    promptIntent?: "create" | "edit";
    sourceLabel?: string;
    docScope?: PromptAttachmentDocScope;
  }
) => void;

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
  if (!location && !selection) return "";
  const quote = selection ? `\n> ${selection.slice(0, 600)}\n` : "";
  return location
    ? t("sf.cat.questionSelectionAt", { path: file.relativePath, location, quote })
    : t("sf.cat.questionSelection", { path: file.relativePath, quote });
}
