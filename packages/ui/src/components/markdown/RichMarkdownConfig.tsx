import type React from "react";
import { createContext } from "react";
import type { IconKey } from "@mdxeditor/editor";
import { t, type I18nKey, type VeloomLocale } from "@veloom/shared/I18n.js";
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

const TOOLBAR_LABEL_KEYS: Record<string, I18nKey> = {
  Undo: "mr.format.undo",
  Redo: "mr.format.redo",
  "Undo {{shortcut}}": "mr.format.undoDynamic",
  "Redo {{shortcut}}": "mr.format.redoDynamic",
  Bold: "mr.format.bold",
  "Remove bold": "mr.format.removeBold",
  Italic: "mr.format.italic",
  "Remove italic": "mr.format.removeItalic",
  Underline: "mr.format.underline",
  "Remove underline": "mr.format.removeUnderline",
  "Inline code": "mr.format.inlineCode",
  "Bulleted list": "mr.block.bulletList",
  "Numbered list": "mr.block.numberList",
  "Check list": "mr.block.checkList",
  "Create link": "mr.insert.link",
  "Insert link": "mr.insert.link",
  "Insert image": "mr.insert.image",
  "Insert table": "mr.insert.table",
  "Insert code block": "mr.insert.codeBlock",
  "Insert Code Block": "mr.insert.codeBlock",
  "Insert Table": "mr.insert.table",
  "Edit link": "mr.link.edit",
  "Remove link": "mr.link.remove",
  "Copy link": "mr.link.copy",
  "Delete table": "mr.table.delete",
  "Column menu": "mr.table.columnMenu",
  "Row menu": "mr.table.rowMenu",
  "Insert a row above this one": "mr.table.insertRowAbove",
  "Insert a row below this one": "mr.table.insertRowBelow",
  "Delete this row": "mr.table.deleteRow",
  "Insert a column to the left of this one": "mr.table.insertColLeft",
  "Insert a column to the right of this one": "mr.table.insertColRight",
  "Delete this column": "mr.table.deleteCol",
  "Text alignment": "mr.align.label",
  "Select code block language": "mr.code.selectLanguage",
  "Delete code block": "mr.code.delete",
  "Delete image": "mr.image.delete",
  "Edit image": "mr.image.edit",
  "Align left": "mr.align.left",
  "Align center": "mr.align.center",
  "Align right": "mr.align.right",
};

export function translateZh(
  _key: string,
  label: string,
  values?: Record<string, string | number>,
  localeOverride?: VeloomLocale
): string {
  const i18nKey = TOOLBAR_LABEL_KEYS[label];
  if (i18nKey) {
    return t(i18nKey, values, localeOverride);
  }
  return label.replace(/\{\{(\w+)\}\}/g, (token, name) => String(values?.[name] ?? token));
}

export function loadImageFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    if (!/^image\/(?:png|jpeg|webp|gif|bmp)$/i.test(file.type) || file.size > 8_000_000) {
      reject(new Error(t("mr.image.invalidFile")));
      return;
    }
    const reader = new FileReader();
    reader.onerror = () => reject(new Error(t("mr.image.readFailed")));
    reader.onload = () => {
      if (typeof reader.result === "string") resolve(reader.result);
      else reject(new Error(t("mr.image.readFailed")));
    };
    reader.readAsDataURL(file);
  });
}

export const PARAGRAPH_OPTIONS = [
  { id: "block-paragraph", labelKey: "mr.block.paragraph" },
  { id: "block-h1", labelKey: "mr.block.h1" },
  { id: "block-h2", labelKey: "mr.block.h2" },
  { id: "block-h3", labelKey: "mr.block.h3" },
  { id: "block-h4", labelKey: "mr.block.h4" },
  { id: "block-h5", labelKey: "mr.block.h5" },
  { id: "block-h6", labelKey: "mr.block.h6" },
  { id: "block-quote", labelKey: "mr.block.quote" },
] as const;

export const ALIGN_OPTIONS = [
  { id: "align-left", labelKey: "mr.align.left", icon: AlignLeft },
  { id: "align-center", labelKey: "mr.align.centerFull", icon: AlignCenter },
  { id: "align-right", labelKey: "mr.align.right", icon: AlignRight },
  { id: "align-justify", labelKey: "mr.align.justify", icon: AlignJustify },
] as const;

export const SLASH_INSERT_OPTIONS = [
  { id: "h2", labelKey: "mr.block.heading2", icon: Heading2 },
  { id: "bullet", labelKey: "mr.block.bulletList", icon: List },
  { id: "number", labelKey: "mr.block.numberList", icon: ListOrdered },
  { id: "check", labelKey: "mr.block.taskList", icon: CheckSquare },
  { id: "quote", labelKey: "mr.block.quoteBlock", icon: Quote },
  { id: "link", labelKey: "mr.insert.link", icon: Link2 },
  { id: "attachment", labelKey: "mr.insert.attachment", icon: Paperclip },
  { id: "image", labelKey: "mr.insert.image", icon: ImagePlus },
  { id: "table", labelKey: "mr.insert.table", icon: Table2 },
  { id: "code", labelKey: "mr.insert.codeBlock", icon: Code2 },
  { id: "hr", labelKey: "mr.insert.divider", icon: Minus },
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
