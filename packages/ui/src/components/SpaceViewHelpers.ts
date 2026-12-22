import { formatLocaleDateTime } from "@veloom/shared/I18n.js";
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
  { id: "markdown", label: "文档", title: "Markdown 文档" },
  { id: "mindmap", label: "导图", title: "思维导图" },
  { id: "office", label: "Office", title: "PDF / Word / PPT" },
  { id: "spreadsheet", label: "表格", title: "表格与数据" },
  { id: "media", label: "媒体", title: "图片与视频" },
  { id: "other", label: "其他", title: "其他文件" },
];

export const SPACE_FILTER_ITEMS: readonly SpaceCategoryMeta<SpaceCategory>[] = [
  { id: "all", label: "全部", title: "全部文件" },
  ...SPACE_FILE_CATEGORIES,
];

export const SPACE_CATEGORY_TITLES: Record<SpaceCategory, string> = {
  all: "全部文件",
  markdown: "Markdown 文档",
  mindmap: "思维导图",
  office: "PDF / Word / PPT",
  spreadsheet: "表格与数据",
  media: "图片与视频",
  other: "其他文件",
};

export const SPACE_SORT_LABELS: Record<"name" | "mtime" | "size", string> = {
  name: "名称",
  mtime: "修改时间",
  size: "大小",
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
    anchor?.mindmapNodeId && `节点 ID ${anchor.mindmapNodeId}`,
    anchor?.pageNumber != null && `第 ${anchor.pageNumber} 页`,
    anchor?.regionRect && `区域 ${JSON.stringify(anchor.regionRect)}`,
    anchor?.paragraphIndex != null && `第 ${anchor.paragraphIndex} 段`,
    anchor?.slideNumber != null && `幻灯片 ${anchor.slideNumber}`,
    anchor?.slideBlockId && `内容块 ${anchor.slideBlockId}`,
  ]
    .filter(Boolean)
    .join(" · ");
  const selection = anchor?.selectedText?.trim();
  if (!location && !selection) return `请查看项目文件 \`${file.relativePath}\`：`;
  return `关于文件 \`${file.relativePath}\` 的选区${location ? `（${location}）` : ""}：${
    selection ? `\n> ${selection.slice(0, 600)}\n` : ""
  }`;
}
