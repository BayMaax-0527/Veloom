import type React from "react";
import { createContext } from "react";
import type { IconKey } from "@mdxeditor/editor";
import {
  AlignCenter,
  AlignJustify,
  AlignLeft,
  AlignRight,
  ArrowDownToLine,
  ArrowLeftToLine,
  ArrowRightToLine,
  ArrowUpToLine,
  Bold,
  Check,
  CheckSquare,
  ChevronDown,
  Code,
  Code2,
  Columns2,
  Copy,
  Edit3,
  Ellipsis,
  EllipsisVertical,
  ExternalLink,
  FileDiff,
  FilePen,
  FileText,
  Heading2,
  Highlighter,
  ImagePlus,
  Info,
  Italic,
  Link2,
  List,
  ListOrdered,
  Minus,
  Paperclip,
  Plus,
  Quote,
  Redo2,
  Settings,
  SquareCode,
  Strikethrough,
  Subscript,
  Superscript,
  Table2,
  Trash2,
  Underline,
  Undo2,
  Unlink,
  X,
  type LucideIcon,
} from "lucide-react";
import type { DocumentAiStatus } from "../DocumentAiStatusCapsule.js";

export const RICH_TOOL_PRIORITY = [
  "bold",
  "italic",
  "paragraph",
  "list-bullet",
  "list-number",
  "undo",
  "redo",
  "underline",
  "highlight",
  "color",
  "link",
  "attachment",
  "image",
  "table",
  "align",
  "size",
  "strikethrough",
  "code",
  "list-check",
  "codeblock",
  "hr",
  "paint",
  "clear",
] as const;

const EDITOR_ICONS: Record<IconKey, LucideIcon> = {
  undo: Undo2,
  redo: Redo2,
  format_bold: Bold,
  format_italic: Italic,
  format_underlined: Underline,
  code: Code,
  strikeThrough: Strikethrough,
  superscript: Superscript,
  subscript: Subscript,
  format_list_bulleted: List,
  format_list_numbered: ListOrdered,
  format_list_checked: CheckSquare,
  format_highlight: Highlighter,
  link: Link2,
  add_photo: ImagePlus,
  table: Table2,
  horizontal_rule: Minus,
  frontmatter: FilePen,
  frame_source: SquareCode,
  arrow_drop_down: ChevronDown,
  admonition: Info,
  rich_text: FileText,
  difference: FileDiff,
  markdown: Code2,
  open_in_new: ExternalLink,
  link_off: Unlink,
  edit: Edit3,
  content_copy: Copy,
  more_horiz: Ellipsis,
  more_vert: EllipsisVertical,
  close: X,
  settings: Settings,
  delete_big: Trash2,
  delete_small: Trash2,
  format_align_center: AlignCenter,
  format_align_left: AlignLeft,
  format_align_right: AlignRight,
  add_row: Plus,
  add_column: Columns2,
  insert_col_left: ArrowLeftToLine,
  insert_row_above: ArrowUpToLine,
  insert_row_below: ArrowDownToLine,
  insert_col_right: ArrowRightToLine,
  check: Check,
};

export function renderEditorIcon(name: IconKey) {
  const Glyph = EDITOR_ICONS[name] ?? Ellipsis;
  return <Glyph size={14} strokeWidth={1.8} aria-hidden="true" />;
}

const TOOLBAR_LABELS_ZH: Record<string, string> = {
  Undo: "撤销",
  Redo: "重做",
  "Undo {{shortcut}}": "撤销 {{shortcut}}",
  "Redo {{shortcut}}": "重做 {{shortcut}}",
  Bold: "加粗",
  "Remove bold": "取消加粗",
  Italic: "斜体",
  "Remove italic": "取消斜体",
  Underline: "下划线",
  "Remove underline": "取消下划线",
  "Inline code": "行内代码",
  "Bulleted list": "无序列表",
  "Numbered list": "有序列表",
  "Check list": "任务列表",
  "Create link": "插入链接",
  "Insert link": "插入链接",
  "Insert image": "插入图片",
  "Insert table": "插入表格",
  "Insert code block": "插入代码块",
  "Insert Code Block": "插入代码块",
  "Insert Table": "插入表格",
  "Edit link": "编辑链接",
  "Remove link": "移除链接",
  "Copy link": "复制链接",
  "Delete table": "删除表格",
  "Column menu": "列操作",
  "Row menu": "行操作",
  "Insert a row above this one": "在上方插入行",
  "Insert a row below this one": "在下方插入行",
  "Delete this row": "删除此行",
  "Insert a column to the left of this one": "在左侧插入列",
  "Insert a column to the right of this one": "在右侧插入列",
  "Delete this column": "删除此列",
  "Text alignment": "对齐方式",
  "Select code block language": "选择代码语言",
  "Delete code block": "删除代码块",
  "Delete image": "删除图片",
  "Edit image": "编辑图片",
  "Align left": "左对齐",
  "Align center": "居中",
  "Align right": "右对齐",
};

export function translateZh(
  _key: string,
  label: string,
  values?: Record<string, string | number>
): string {
  const template = TOOLBAR_LABELS_ZH[label] ?? label;
  return template.replace(/\{\{(\w+)\}\}/g, (token, name) => String(values?.[name] ?? token));
}

export function loadImageFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    if (!/^image\/(?:png|jpeg|webp|gif|bmp)$/i.test(file.type) || file.size > 8_000_000) {
      reject(new Error("请选择 8 MB 以内的 PNG、JPEG、WebP、GIF 或 BMP 图片。"));
      return;
    }
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("读取图片失败。"));
    reader.onload = () => {
      if (typeof reader.result === "string") resolve(reader.result);
      else reject(new Error("读取图片失败。"));
    };
    reader.readAsDataURL(file);
  });
}

export const PARAGRAPH_OPTIONS = [
  { id: "block-paragraph", label: "正文" },
  { id: "block-h1", label: "标题 1" },
  { id: "block-h2", label: "标题 2" },
  { id: "block-h3", label: "标题 3" },
  { id: "block-h4", label: "标题 4" },
  { id: "block-h5", label: "标题 5" },
  { id: "block-h6", label: "标题 6" },
  { id: "block-quote", label: "引用" },
] as const;

export const ALIGN_OPTIONS = [
  { id: "align-left", label: "左对齐", icon: AlignLeft },
  { id: "align-center", label: "居中对齐", icon: AlignCenter },
  { id: "align-right", label: "右对齐", icon: AlignRight },
  { id: "align-justify", label: "两端对齐", icon: AlignJustify },
] as const;

export const SLASH_INSERT_OPTIONS = [
  { id: "h2", label: "二级标题", icon: Heading2 },
  { id: "bullet", label: "无序列表", icon: List },
  { id: "number", label: "有序列表", icon: ListOrdered },
  { id: "check", label: "任务清单", icon: CheckSquare },
  { id: "quote", label: "引用块", icon: Quote },
  { id: "link", label: "插入链接", icon: Link2 },
  { id: "attachment", label: "插入附件 / 文件", icon: Paperclip },
  { id: "image", label: "插入图片", icon: ImagePlus },
  { id: "table", label: "插入表格", icon: Table2 },
  { id: "code", label: "插入代码块", icon: Code2 },
  { id: "hr", label: "插入分隔线", icon: Minus },
] as const;

export interface SurfaceBridge {
  isolateResources?: boolean;
  containerRef: React.RefObject<HTMLDivElement | null>;
  documentTitle: string;
  compact: boolean;
  showFind: boolean;
  onCloseFind: () => void;
  onSelectionChange?: (selectedText: string) => void;
  toolbarHost: HTMLDivElement | null;
  onAskHere?: (selectedText: string) => void;
  onAskAiForSelection?: (selectedText: string, instruction?: string) => void;
  inlineAiStatus?: DocumentAiStatus | null;
  onBrowseAiChanges?: () => void;
  onOpenInlineAiReply?: () => void;
  onCopyBlockLink?: (anchor: string) => void;
  onOpenAttachmentPicker?: () => void;
}

export const SurfaceBridgeContext = createContext<SurfaceBridge | null>(null);

export type OpenDropdown = "paragraph" | "size" | "color" | "highlight" | "align" | null;
export type FloatDropdown = "paragraph" | "size" | "color" | "highlight" | "align" | "more" | null;

export interface SelectionFormatFlags {
  bold: boolean;
  italic: boolean;
  underline: boolean;
  strikethrough: boolean;
  code: boolean;
}

export interface SelectionSnapshot {
  text: string;
  range: Range;
  editable: HTMLElement;
  rect: { left: number; top: number; bottom: number; width: number };
}

export interface EmptyLineCaret {
  x: number;
  y: number;
  menuX: number;
  menuY: number;
}

export function getEditableFromNode(node: Node | null, root: HTMLElement | null): HTMLElement | null {
  if (!root || !node) return null;
  const el = node instanceof Element ? node : node.parentElement;
  const editable = el?.closest<HTMLElement>("[contenteditable]");
  if (!editable || !editable.isContentEditable) return null;
  if (!editable.closest(".vl-mdx-page") || !root.contains(editable)) return null;
  return editable;
}
