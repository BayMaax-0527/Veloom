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

export type SpaceCategory = "all" | "markdown" | "mindmap" | "office" | "spreadsheet" | "media" | "other";
export type SpaceFileCategory = Exclude<SpaceCategory, "all">;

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
    return t("sf.cat.allTitle");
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
