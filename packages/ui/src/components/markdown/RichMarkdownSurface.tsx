import React, {
  createContext,
  forwardRef,
  useCallback,
  useContext,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

const RICH_TOOL_PRIORITY = [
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
import {
  MDXEditor,
  activeEditor$,
  addTopAreaChild$,
  applyFormat$,
  applyListType$,
  codeBlockPlugin,
  codeMirrorPlugin,
  convertSelectionToNode$,
  currentBlockType$,
  currentListType$,
  currentSelection$,
  editImageToolbarComponent$,
  editorInTable$,
  headingsPlugin,
  imagePlugin,
  insertCodeBlock$,
  insertTable$,
  insertThematicBreak$,
  linkDialogPlugin,
  linkPlugin,
  listsPlugin,
  markdownShortcutPlugin,
  openLinkEditDialog$,
  openNewImageDialog$,
  quotePlugin,
  realmPlugin,
  searchPlugin,
  tablePlugin,
  thematicBreakPlugin,
  useCellValue,
  useEditorSearch,
  usePublisher,
  type IconKey,
  type MDXEditorMethods,
} from "@mdxeditor/editor";
import "@mdxeditor/editor/style.css";
import {
  $createParagraphNode,
  $getSelection,
  $isRangeSelection,
  FORMAT_ELEMENT_COMMAND,
  HISTORY_PUSH_TAG,
  IS_HIGHLIGHT,
  REDO_COMMAND,
  UNDO_COMMAND,
  getNearestEditorFromDOMNode,
  type ElementFormatType,
  type TextFormatType,
} from "lexical";
import { $createHeadingNode, $createQuoteNode, type HeadingTagType } from "@lexical/rich-text";
import { $patchStyleText } from "@lexical/selection";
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
  ChevronUp,
  Code,
  Code2,
  Columns2,
  Copy,
  Edit3,
  Ellipsis,
  EllipsisVertical,
  Eraser,
  ExternalLink,
  FileDiff,
  FilePen,
  FileText,
  Heading,
  Heading2,
  Highlighter,
  ImagePlus,
  Info,
  Italic,
  Link2,
  List,
  ListOrdered,
  Minus,
  PaintRoller,
  Palette,
  Paperclip,
  Plus,
  Quote,
  Redo2,
  Replace,
  Send,
  Settings,
  Sparkles,
  SquareCode,
  Strikethrough,
  Subscript,
  Superscript,
  Table2,
  Trash2,
  Type,
  Underline,
  Undo2,
  Unlink,
  X,
  type LucideIcon,
} from "lucide-react";
import {
  MD_ALIGNMENTS,
  MD_FONT_SIZES,
  MD_HIGHLIGHT_COLORS,
  MD_TEXT_COLORS,
  applyInlineFormat,
  isSafeDocumentUrl,
  readInlineFormat,
  readSelectionAppearance,
  resolveDocumentImagePreviewUrl,
  richMarkdownPlugin,
  type InlineFormatState,
} from "./RichFormatting.js";
import { VeloomImageDialog, VeloomImageTools } from "./ImageControls.js";
import { createVeloomLinkDialog } from "./LinkControls.js";
import { VELOOM_CODE_LANGUAGES, VeloomCodeBlock } from "./CodeBlockSurface.js";
import { EditorToolStrip } from "../EditorTools.js";
import { DocumentAiStatusCapsule, type DocumentAiStatus } from "../DocumentAiStatusCapsule.js";
import { InlineAiRewritePopover } from "../InlineAiRewritePopover.js";
import { MessageCircle } from "lucide-react";
import { BlockActionsOverlay } from "./BlockActionsOverlay.js";

export interface RichMarkdownSurfaceHandle {
  scrollToHeading: (index: number, text: string) => void;
  scrollToAnchor: (anchorId: string) => void;
  insertMarkdown: (markdown: string) => void;
  getMarkdown: () => string;
  getHostElement: () => HTMLDivElement | null;
}

interface RichMarkdownSurfaceProps {
  value: string;
  documentTitle?: string;
  documentFilePath?: string;
  projectRoot?: string;
  compact?: boolean;
  placeholder?: string;
  showFind: boolean;
  onCloseFind: () => void;
  onChange: (nextMarkdown: string) => void;
  onSaveShortcut: () => void;
  onOpenFindShortcut: () => void;
  onSelectionChange?: (selectedText: string) => void;
  toolbarHost: HTMLDivElement | null;
  onAskHere?: (selectedText: string) => void;
  onAskAiForSelection?: (selectedText: string, instruction?: string) => void;
  inlineAiStatus?: DocumentAiStatus | null;
  onBrowseAiChanges?: () => void;
  onOpenInlineAiReply?: () => void;
  onCopyBlockLink?: (anchor: string) => void;
  onOpenAttachmentPicker?: () => void;
  onOpenLocalFile?: (filePath: string) => void;
  onOpenWebUrl?: (url: string) => void;
}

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

function renderEditorIcon(name: IconKey) {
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

function translateZh(_key: string, label: string, values?: Record<string, string | number>): string {
  const template = TOOLBAR_LABELS_ZH[label] ?? label;
  return template.replace(/\{\{(\w+)\}\}/g, (token, name) => String(values?.[name] ?? token));
}

function loadImageFileAsDataUrl(file: File): Promise<string> {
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

const PARAGRAPH_OPTIONS = [
  { id: "block-paragraph", label: "正文" },
  { id: "block-h1", label: "标题 1" },
  { id: "block-h2", label: "标题 2" },
  { id: "block-h3", label: "标题 3" },
  { id: "block-h4", label: "标题 4" },
  { id: "block-h5", label: "标题 5" },
  { id: "block-h6", label: "标题 6" },
  { id: "block-quote", label: "引用" },
] as const;

const ALIGN_OPTIONS = [
  { id: "align-left", label: "左对齐", icon: AlignLeft },
  { id: "align-center", label: "居中对齐", icon: AlignCenter },
  { id: "align-right", label: "右对齐", icon: AlignRight },
  { id: "align-justify", label: "两端对齐", icon: AlignJustify },
] as const;

const SLASH_INSERT_OPTIONS = [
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

interface SurfaceBridge {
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

const SurfaceBridgeContext = createContext<SurfaceBridge | null>(null);

type OpenDropdown = "paragraph" | "size" | "color" | "highlight" | "align" | null;
type FloatDropdown = "paragraph" | "size" | "color" | "highlight" | "align" | "more" | null;

interface SelectionSnapshot {
  text: string;
  range: Range;
  editable: HTMLElement;
  rect: { left: number; top: number; bottom: number; width: number };
}

interface EmptyLineCaret {
  x: number;
  y: number;
  menuX: number;
  menuY: number;
}

function getEditableFromNode(node: Node | null, root: HTMLElement | null): HTMLElement | null {
  if (!root || !node) return null;
  const el = node instanceof Element ? node : node.parentElement;
  const editable = el?.closest<HTMLElement>("[contenteditable]");
  if (!editable || !editable.isContentEditable) return null;
  if (!editable.closest(".vl-mdx-page") || !root.contains(editable)) return null;
  return editable;
}

function VisualSearchBar({ onClose }: { onClose: () => void }) {
  const search = useEditorSearch();
  const latestRef = useRef(search);
  latestRef.current = search;

  const [query, setQuery] = useState("");
  const [replacement, setReplacement] = useState("");

  const escaped = useMemo(
    () => query.normalize("NFKD").replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
    [query]
  );

  useEffect(() => {
    latestRef.current.openSearch();
    return () => {
      latestRef.current.setSearch("");
      latestRef.current.closeSearch();
    };
  }, []);

  useEffect(() => {
    latestRef.current.setSearch(escaped);
  }, [escaped]);

  useEffect(() => {
    search.currentRange?.startContainer.parentElement?.scrollIntoView({
      block: "nearest",
      inline: "nearest",
    });
  }, [search.currentRange]);

  const synced = search.search === escaped;
  const total = synced ? search.total : 0;

  return (
    <div className="mde-find-bar">
      <div className="mde-find-row">
        <input
          className="text-input mm-input"
          style={{ flex: 1 }}
          placeholder="在文档中查找…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing) {
              e.preventDefault();
              if (synced && total > 0) (e.shiftKey ? search.prev : search.next)();
            }
            if (e.key === "Escape") onClose();
          }}
          autoFocus
        />
        <span className="mde-find-count">
          {query ? (total > 0 ? `${search.cursor} / ${total}` : "0 / 0") : ""}
        </span>
        <button
          type="button"
          className="icon-btn-sm"
          disabled={!synced || total === 0}
          onClick={() => search.prev()}
          title="上一个"
        >
          <ChevronUp size={13} />
        </button>
        <button
          type="button"
          className="icon-btn-sm"
          disabled={!synced || total === 0}
          onClick={() => search.next()}
          title="下一个"
        >
          <ChevronDown size={13} />
        </button>
        <button type="button" className="icon-btn-sm" onClick={onClose} title="关闭查找">
          <X size={13} />
        </button>
      </div>
      <div className="mde-find-row">
        <input
          className="text-input mm-input"
          style={{ flex: 1 }}
          placeholder="替换为…"
          value={replacement}
          onChange={(e) => setReplacement(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing && synced && total > 0) {
              e.preventDefault();
              search.replace(replacement);
            }
          }}
        />
        <button
          type="button"
          className="btn-ghost mm-tool-btn"
          disabled={!query || !synced || total === 0}
          onClick={() => search.replace(replacement)}
        >
          <Replace size={11} />
          <span>替换</span>
        </button>
        <button
          type="button"
          className="btn-ghost mm-tool-btn"
          disabled={!query || !synced || total === 0}
          onClick={() => search.replaceAll(replacement)}
        >
          <span>全部</span>
        </button>
      </div>
    </div>
  );
}

function RichEditorChrome() {
  const bridge = useContext(SurfaceBridgeContext);
  const editor = useCellValue(activeEditor$);
  const selection = useCellValue(currentSelection$);
  const blockType = useCellValue(currentBlockType$);
  const listType = useCellValue(currentListType$);
  const inTable = useCellValue(editorInTable$);

  const applyFormat = usePublisher(applyFormat$);
  const applyList = usePublisher(applyListType$);
  const convertBlock = usePublisher(convertSelectionToNode$);
  const openLinkDialog = usePublisher(openLinkEditDialog$);
  const openImageDialog = usePublisher(openNewImageDialog$);
  const insertTable = usePublisher(insertTable$);
  const insertCodeBlock = usePublisher(insertCodeBlock$);
  const insertHr = usePublisher(insertThematicBreak$);

  const [openMenu, setOpenMenu] = useState<OpenDropdown>(null);
  const [floatMenu, setFloatMenu] = useState<FloatDropdown>(null);
  const [appearance, setAppearance] = useState(() => readSelectionAppearance(editor));
  const [selectionSnap, setSelectionSnap] = useState<SelectionSnapshot | null>(null);
  const [emptyCaret, setEmptyCaret] = useState<EmptyLineCaret | null>(null);
  const [rewriteMode, setRewriteMode] = useState(false);
  const [submittedAnchor, setSubmittedAnchor] = useState<{ left: number; top: number } | null>(null);
  const [selectionLayout, setSelectionLayout] = useState<"wide" | "compact" | "narrow">("wide");
  const [painting, setPainting] = useState(false);
  const [slashPoint, setSlashPoint] = useState<{ x: number; y: number } | null>(null);

  const painterFormatRef = useRef<InlineFormatState | null>(null);
  const draggingRef = useRef(false);
  const floatBarRef = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    if (!editor) return;
    const sync = () => setAppearance(readSelectionAppearance(editor));
    sync();
    return editor.registerUpdateListener(sync);
  }, [editor]);

  useEffect(() => {
    if (!openMenu && !floatMenu && !slashPoint) return;
    const handlePointerDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target?.closest(".vl-rich-menu-wrap") ||
        target?.closest(".vl-slash-menu") ||
        target?.closest(".vl-empty-plus-btn")
      ) {
        return;
      }
      setOpenMenu(null);
      setFloatMenu(null);
      setSlashPoint(null);
    };
    document.addEventListener("mousedown", handlePointerDown);
    return () => document.removeEventListener("mousedown", handlePointerDown);
  }, [openMenu, floatMenu, slashPoint]);

  const applyCommand = useCallback(
    (cmd: string) => {
      const toggles: TextFormatType[] = ["bold", "italic", "underline", "strikethrough", "code"];
      if (toggles.includes(cmd as TextFormatType)) {
        applyFormat(cmd as TextFormatType);
        return;
      }
      if (cmd === "undo") {
        editor?.dispatchCommand(UNDO_COMMAND, undefined);
        return;
      }
      if (cmd === "redo") {
        editor?.dispatchCommand(REDO_COMMAND, undefined);
        return;
      }
      if (cmd === "clear") {
        applyInlineFormat(editor, { flags: 0, css: "" });
        return;
      }
      if (cmd === "paint") {
        const captured = readInlineFormat(editor);
        if (captured) {
          painterFormatRef.current = captured;
          setPainting(true);
        }
        return;
      }
      if (cmd === "cancel-paint") {
        painterFormatRef.current = null;
        setPainting(false);
        return;
      }

      const [category, value] = cmd.split("-");
      if (category === "block") {
        if (inTable) return;
        if (value === "paragraph") convertBlock($createParagraphNode);
        else if (value === "quote") convertBlock($createQuoteNode);
        else convertBlock(() => $createHeadingNode(value as HeadingTagType));
        return;
      }
      if (category === "list") {
        if (inTable) return;
        const target = value as "bullet" | "number" | "check";
        applyList(listType === target ? "" : target);
        return;
      }
      if (category === "align") {
        if (!inTable && MD_ALIGNMENTS.includes(value as (typeof MD_ALIGNMENTS)[number])) {
          editor?.dispatchCommand(FORMAT_ELEMENT_COMMAND, value as ElementFormatType);
        }
        return;
      }
      if (category === "size" || category === "color" || category === "marker") {
        editor?.update(
          () => {
            const range = $getSelection();
            if (!$isRangeSelection(range)) return;
            if (category === "marker") {
              const marker = MD_HIGHLIGHT_COLORS.find((c) => c.id === value);
              range.formatText("highlight", marker ? IS_HIGHLIGHT : 0);
              $patchStyleText(range, {
                "background-color": marker && marker.id !== "yellow" ? marker.value : null,
              });
            } else if (category === "size") {
              $patchStyleText(range, {
                "font-size": value === "default" ? null : `${value}px`,
              });
            } else {
              const colorEntry = MD_TEXT_COLORS.find((c) => c.id === value);
              $patchStyleText(range, { color: colorEntry ? colorEntry.value : null });
            }
          },
          { tag: HISTORY_PUSH_TAG }
        );
      }
    },
    [editor, applyFormat, applyList, convertBlock, inTable, listType]
  );

  const runSlashInsert = useCallback(
    (id: string) => {
      setSlashPoint(null);
      setEmptyCaret(null);
      if (id === "h2") convertBlock(() => $createHeadingNode("h2"));
      else if (id === "bullet") applyList("bullet");
      else if (id === "number") applyList("number");
      else if (id === "check") applyList("check");
      else if (id === "quote") convertBlock($createQuoteNode);
      else if (id === "link") openLinkDialog();
      else if (id === "attachment") bridge?.onOpenAttachmentPicker?.();
      else if (id === "image") openImageDialog();
      else if (id === "table" && !inTable) insertTable({ rows: 2, columns: 2 });
      else if (id === "code") insertCodeBlock({ language: "text" });
      else if (id === "hr") insertHr();
    },
    [convertBlock, applyList, openLinkDialog, openImageDialog, insertTable, insertCodeBlock, insertHr, inTable]
  );

  // Track text selection & empty-line caret for Floating Toolbar, '+' button, Format Painter & '/' Slash Menu
  useEffect(() => {
    if (!bridge) return;
    let raf = 0;

    const refreshSelection = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        if (draggingRef.current) return;
        if (!bridge.containerRef.current?.getClientRects().length) {
          setSelectionSnap(null);
          setEmptyCaret(null);
          setFloatMenu(null);
          setSlashPoint(null);
          return;
        }
        const activeEl = document.activeElement;
        if (rewriteMode || activeEl?.closest(".vl-selection-float, .vl-inline-rewrite-popover")) return;

        const sel = document.getSelection();
        const root = bridge.containerRef.current;
        if (!sel || !sel.rangeCount) {
          setSelectionSnap(null);
          setEmptyCaret(null);
          setRewriteMode(false);
          setFloatMenu(null);
          bridge.onSelectionChange?.("");
          return;
        }
        const editable = getEditableFromNode(sel.anchorNode, root);
        if (!editable || editable !== getEditableFromNode(sel.focusNode, root)) {
          setSelectionSnap(null);
          setEmptyCaret(null);
          bridge.onSelectionChange?.("");
          return;
        }
        const range = sel.getRangeAt(0);
        const scroller = root?.querySelector(".mdxeditor-root-contenteditable");
        const scrollerRect = scroller?.getBoundingClientRect();

        if (sel.isCollapsed) {
          setSelectionSnap(null);
          setRewriteMode(false);
          setFloatMenu(null);
          bridge.onSelectionChange?.("");

          // Check if caret is on an empty top-level paragraph -> show '+' button
          const startNode = range.startContainer;
          const p = (startNode instanceof Element ? startNode : startNode.parentElement)?.closest("p");
          if (
            p &&
            editable.classList.contains("vl-mdx-page") &&
            p.parentElement === editable &&
            !p.textContent?.trim()
          ) {
            const rect = p.getBoundingClientRect();
            const inView =
              !scrollerRect ||
              (rect.bottom >= scrollerRect.top + 4 && rect.top <= scrollerRect.bottom - 4);
            if (inView && rect.height > 0) {
              setEmptyCaret({
                x: Math.max(8, rect.left - 28),
                y: rect.top + Math.max(0, (rect.height - 22) / 2),
                menuX: Math.min(rect.left, window.innerWidth - 200),
                menuY: Math.min(rect.bottom + 4, window.innerHeight - 310),
              });
              return;
            }
          }
          setEmptyCaret(null);
          return;
        }

        setEmptyCaret(null);
        const text = sel.toString().trim();
        if (!text) {
          setSelectionSnap(null);
          bridge.onSelectionChange?.("");
          return;
        }
        const rect = range.getBoundingClientRect();
        if (!rect.width && !rect.height) {
          setSelectionSnap(null);
          return;
        }
        bridge.onSelectionChange?.(text);
        setSelectionSnap({
          text,
          range: range.cloneRange(),
          editable,
          rect: { left: rect.left, top: rect.top, bottom: rect.bottom, width: rect.width },
        });
      });
    };

    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Element | null;
      if (
        target?.closest(".vl-selection-float") ||
        target?.closest(".vl-inline-rewrite-popover") ||
        target?.closest(".vl-doc-ai-local-anchor") ||
        target?.closest(".vl-rich-toolbar") ||
        target?.closest(".vl-empty-plus-btn")
      ) {
        return;
      }
      draggingRef.current = true;
      setRewriteMode(false);
      setFloatMenu(null);
    };

    const onPointerUp = () => {
      const wasDragging = draggingRef.current;
      draggingRef.current = false;
      if (wasDragging && painterFormatRef.current) {
        const captured = painterFormatRef.current;
        const sel = document.getSelection();
        const editable = getEditableFromNode(sel?.anchorNode ?? null, bridge.containerRef.current);
        if (sel && !sel.isCollapsed && editable) {
          painterFormatRef.current = null;
          setPainting(false);
          const targetEditor = getNearestEditorFromDOMNode(editable);
          requestAnimationFrame(() => applyInlineFormat(targetEditor, captured));
          return;
        }
      }
      refreshSelection();
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || !(e.target instanceof Node) || !bridge.containerRef.current?.getClientRects().length) return;
      if (!bridge.containerRef.current.contains(e.target) && !floatBarRef.current?.contains(e.target)
        && !bridge.toolbarHost?.contains(e.target)) return;
      if (e.key === "Escape") {
        if (painterFormatRef.current) {
          painterFormatRef.current = null;
          setPainting(false);
          return;
        }
        if (slashPoint) {
          setSlashPoint(null);
          return;
        }
        if (rewriteMode) {
          setRewriteMode(false);
          return;
        }
        if (document.activeElement?.closest(".vl-selection-float")) {
          e.preventDefault();
          selectionSnap?.editable.focus({ preventScroll: true });
          return;
        }
      }
      if (e.key === "F10" && e.altKey && !e.shiftKey && selectionSnap) {
        e.preventDefault();
        floatBarRef.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus({
          preventScroll: true,
        });
        return;
      }
      if (e.key === "/" && !e.metaKey && !e.ctrlKey && !e.altKey) {
        const sel = document.getSelection();
        const root = bridge.containerRef.current;
        if (!sel || !sel.rangeCount || !sel.isCollapsed) return;
        const editable = getEditableFromNode(sel.anchorNode, root);
        if (!editable) return;
        const startNode = sel.getRangeAt(0).startContainer;
        const p = (startNode instanceof Element ? startNode : startNode.parentElement)?.closest("p");
        if (p && p.parentElement === editable && !p.textContent?.trim()) {
          e.preventDefault();
          const rect = p.getBoundingClientRect();
          setSlashPoint({
            x: Math.min(rect.left, window.innerWidth - 200),
            y: Math.min(rect.bottom + 4, window.innerHeight - 310),
          });
        }
      }
    };

    const scroller = bridge.containerRef.current?.querySelector(".mdxeditor-root-contenteditable");
    const onScroll = () => {
      setSubmittedAnchor(null);
      refreshSelection();
    };
    const visibility = new ResizeObserver(([entry]) => {
      if (entry && (!entry.contentRect.width || !entry.contentRect.height)) refreshSelection();
    });
    if (bridge.containerRef.current) visibility.observe(bridge.containerRef.current);
    document.addEventListener("selectionchange", refreshSelection);
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("pointerup", onPointerUp);
    document.addEventListener("keydown", onKeyDown);
    scroller?.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      cancelAnimationFrame(raf);
      visibility.disconnect();
      document.removeEventListener("selectionchange", refreshSelection);
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("pointerup", onPointerUp);
      document.removeEventListener("keydown", onKeyDown);
      scroller?.removeEventListener("scroll", onScroll);
    };
  }, [bridge, slashPoint, rewriteMode, selectionSnap]);

  useLayoutEffect(() => {
    const pane = bridge?.containerRef.current;
    if (!pane) return;
    const measure = () => {
      const w = pane.clientWidth;
      setSelectionLayout(w >= 508 ? "wide" : w >= 414 ? "compact" : "narrow");
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(pane);
    return () => ro.disconnect();
  }, [bridge]);

  useEffect(() => {
    if (!bridge?.inlineAiStatus) setSubmittedAnchor(null);
  }, [bridge?.inlineAiStatus]);

  if (!bridge) return null;

  const preventFocusLoss = (e: React.MouseEvent) => e.preventDefault();
  const currentParagraphId = `block-${blockType || "paragraph"}`;
  const currentParagraphLabel =
    PARAGRAPH_OPTIONS.find((p) => p.id === currentParagraphId)?.label ?? "正文";
  const currentSize = appearance?.fontSize?.replace("px", "") || "";
  const activeColor = MD_TEXT_COLORS.find((c) => c.value === appearance?.color);
  const hasHighlight = selection?.hasFormat("highlight") ?? false;
  const activeHighlight = hasHighlight
    ? MD_HIGHLIGHT_COLORS.find((c) => c.value === appearance?.marker) ?? MD_HIGHLIGHT_COLORS[0]
    : undefined;

  const isWideFloat = selectionLayout === "wide";
  const isNarrowFloat = selectionLayout === "narrow";
  const estFloatWidth = rewriteMode ? 384 : isNarrowFloat ? 260 : isWideFloat ? 492 : 408;
  const floatStyle: React.CSSProperties | undefined = selectionSnap
    ? {
        position: "fixed",
        left: `${Math.max(12, Math.min(window.innerWidth - estFloatWidth - 12, rewriteMode ? selectionSnap.rect.left : selectionSnap.rect.left + selectionSnap.rect.width / 2 - estFloatWidth / 2))}px`,
        top: `${rewriteMode
          ? Math.min(window.innerHeight - 64, selectionSnap.rect.bottom + 8)
          : selectionSnap.rect.top > 76
            ? selectionSnap.rect.top - 44
            : selectionSnap.rect.bottom + 8}px`,
        zIndex: 1200,
      }
    : undefined;

  function handleInlineRewriteSubmit(instruction: string) {
    if (!selectionSnap || !bridge?.onAskAiForSelection) return;
    const text = selectionSnap.text;
    const anchorPos = {
      left: Math.max(12, Math.min(window.innerWidth - 180, selectionSnap.rect.left)),
      top: Math.min(window.innerHeight - 48, selectionSnap.rect.bottom + 8),
    };
    setRewriteMode(false);
    setSelectionSnap(null);
    setSubmittedAnchor(anchorPos);
    bridge.onAskAiForSelection(text, instruction.trim() || undefined);
  }

  function handleFloatKeyNav(e: React.KeyboardEvent<HTMLDivElement>) {
    if (floatMenu || rewriteMode || e.altKey || e.ctrlKey || e.metaKey) return;
    const keys = ["ArrowLeft", "ArrowRight", "Home", "End"];
    if (!keys.includes(e.key)) return;
    const buttons = Array.from(
      e.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")
    );
    const idx = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (idx === -1) return;
    const next =
      e.key === "Home"
        ? 0
        : e.key === "End"
          ? buttons.length - 1
          : (idx + (e.key === "ArrowRight" ? 1 : -1) + buttons.length) % buttons.length;
    e.preventDefault();
    buttons[next]?.focus({ preventScroll: true });
  }

  return (
    <>
      {/* Left-Gutter Block Actions Handle (Hover any top-level block) */}
      <BlockActionsOverlay onCopyBlockLink={bridge.onCopyBlockLink} />

      {/* Top Rich Formatting Bar */}
      {bridge.toolbarHost && createPortal(<EditorToolStrip className="vl-rich-toolbar" label="更多文字格式" priority={RICH_TOOL_PRIORITY} labeledThreshold={560}>
        <button
          type="button"
          data-tool-id="undo"
          className="mde-fmt-btn"
          title="撤销 (Cmd+Z)"
          onMouseDown={preventFocusLoss}
          onClick={() => applyCommand("undo")}
        >
          <Undo2 size={13} />
        </button>
        <button
          type="button"
          data-tool-id="redo"
          className="mde-fmt-btn"
          title="重做 (Cmd+Shift+Z)"
          onMouseDown={preventFocusLoss}
          onClick={() => applyCommand("redo")}
        >
          <Redo2 size={13} />
        </button>

        <span className="mde-fmt-sep" />

        {/* Paragraph Style */}
        <div className="vl-rich-menu-wrap" data-tool-id="paragraph">
          <button
            type="button"
            className={`mde-fmt-btn vl-fmt-pill ${openMenu === "paragraph" ? "active" : ""}`}
            disabled={inTable}
            title="段落样式"
            onMouseDown={preventFocusLoss}
            onClick={() => setOpenMenu((m) => (m === "paragraph" ? null : "paragraph"))}
          >
            <Heading size={12} />
            <span>{currentParagraphLabel}</span>
            <ChevronDown size={11} />
          </button>
          {openMenu === "paragraph" && (
            <div className="vl-rich-popover">
              {PARAGRAPH_OPTIONS.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  className={`vl-rich-menu-item ${currentParagraphId === opt.id ? "active" : ""}`}
                  onMouseDown={preventFocusLoss}
                  onClick={() => {
                    applyCommand(opt.id);
                    setOpenMenu(null);
                  }}
                >
                  <span>{opt.label}</span>
                  {currentParagraphId === opt.id && <Check size={12} />}
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Font Size */}
        <div className="vl-rich-menu-wrap" data-tool-id="size">
          <button
            type="button"
            className={`mde-fmt-btn vl-fmt-pill ${openMenu === "size" ? "active" : ""}`}
            title="字号"
            onMouseDown={preventFocusLoss}
            onClick={() => setOpenMenu((m) => (m === "size" ? null : "size"))}
          >
            <Type size={12} />
            <span>{currentSize ? `${currentSize}` : "字号"}</span>
            <ChevronDown size={11} />
          </button>
          {openMenu === "size" && (
            <div className="vl-rich-popover">
              <button
                type="button"
                className={`vl-rich-menu-item ${!currentSize ? "active" : ""}`}
                onMouseDown={preventFocusLoss}
                onClick={() => {
                  applyCommand("size-default");
                  setOpenMenu(null);
                }}
              >
                <span>默认字号</span>
                {!currentSize && <Check size={12} />}
              </button>
              {MD_FONT_SIZES.map((sz) => (
                <button
                  key={sz}
                  type="button"
                  className={`vl-rich-menu-item ${currentSize === String(sz) ? "active" : ""}`}
                  onMouseDown={preventFocusLoss}
                  onClick={() => {
                    applyCommand(`size-${sz}`);
                    setOpenMenu(null);
                  }}
                >
                  <span>{sz} px</span>
                  {currentSize === String(sz) && <Check size={12} />}
                </button>
              ))}
            </div>
          )}
        </div>

        <span className="mde-fmt-sep" />

        {/* Inline Marks */}
        <button
          type="button"
          data-tool-id="bold"
          className={`mde-fmt-btn ${selection?.hasFormat("bold") ? "active" : ""}`}
          title="加粗 (Cmd+B)"
          onMouseDown={preventFocusLoss}
          onClick={() => applyCommand("bold")}
        >
          <Bold size={13} />
        </button>
        <button
          type="button"
          data-tool-id="italic"
          className={`mde-fmt-btn ${selection?.hasFormat("italic") ? "active" : ""}`}
          title="斜体 (Cmd+I)"
          onMouseDown={preventFocusLoss}
          onClick={() => applyCommand("italic")}
        >
          <Italic size={13} />
        </button>
        <button
          type="button"
          data-tool-id="underline"
          className={`mde-fmt-btn ${selection?.hasFormat("underline") ? "active" : ""}`}
          title="下划线 (Cmd+U)"
          onMouseDown={preventFocusLoss}
          onClick={() => applyCommand("underline")}
        >
          <Underline size={13} />
        </button>
        <button
          type="button"
          data-tool-id="strikethrough"
          className={`mde-fmt-btn ${selection?.hasFormat("strikethrough") ? "active" : ""}`}
          title="删除线"
          onMouseDown={preventFocusLoss}
          onClick={() => applyCommand("strikethrough")}
        >
          <Strikethrough size={13} />
        </button>
        <button
          type="button"
          data-tool-id="code"
          className={`mde-fmt-btn ${selection?.hasFormat("code") ? "active" : ""}`}
          title="行内代码"
          onMouseDown={preventFocusLoss}
          onClick={() => applyCommand("code")}
        >
          <Code size={13} />
        </button>

        {/* Text Color */}
        <div className="vl-rich-menu-wrap" data-tool-id="color" data-active={Boolean(activeColor) || undefined}>
          <button
            type="button"
            className={`mde-fmt-btn ${openMenu === "color" ? "active" : ""}`}
            title="文字颜色"
            onMouseDown={preventFocusLoss}
            onClick={() => setOpenMenu((m) => (m === "color" ? null : "color"))}
          >
            <Palette size={13} style={activeColor ? { color: activeColor.value } : undefined} />
          </button>
          {openMenu === "color" && (
            <div className="vl-rich-popover">
              <button
                type="button"
                className={`vl-rich-menu-item ${!activeColor ? "active" : ""}`}
                onMouseDown={preventFocusLoss}
                onClick={() => {
                  applyCommand("color-default");
                  setOpenMenu(null);
                }}
              >
                <Eraser size={12} />
                <span>默认颜色</span>
              </button>
              {MD_TEXT_COLORS.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  className={`vl-rich-menu-item ${activeColor?.id === c.id ? "active" : ""}`}
                  onMouseDown={preventFocusLoss}
                  onClick={() => {
                    applyCommand(`color-${c.id}`);
                    setOpenMenu(null);
                  }}
                >
                  <span className="vl-color-dot" style={{ backgroundColor: c.value }} />
                  <span>{c.name}</span>
                  {activeColor?.id === c.id && <Check size={12} />}
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Highlight */}
        <div className="vl-rich-menu-wrap" data-tool-id="highlight" data-active={Boolean(activeHighlight) || undefined}>
          <button
            type="button"
            className={`mde-fmt-btn ${openMenu === "highlight" || activeHighlight ? "active" : ""}`}
            title="文字高亮"
            onMouseDown={preventFocusLoss}
            onClick={() => setOpenMenu((m) => (m === "highlight" ? null : "highlight"))}
          >
            <Highlighter
              size={13}
              style={
                activeHighlight
                  ? { backgroundColor: activeHighlight.value, borderRadius: 2, padding: 1 }
                  : undefined
              }
            />
          </button>
          {openMenu === "highlight" && (
            <div className="vl-rich-popover">
              <button
                type="button"
                className={`vl-rich-menu-item ${!activeHighlight ? "active" : ""}`}
                onMouseDown={preventFocusLoss}
                onClick={() => {
                  applyCommand("marker-none");
                  setOpenMenu(null);
                }}
              >
                <Eraser size={12} />
                <span>无高亮</span>
              </button>
              {MD_HIGHLIGHT_COLORS.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  className={`vl-rich-menu-item ${activeHighlight?.id === c.id ? "active" : ""}`}
                  onMouseDown={preventFocusLoss}
                  onClick={() => {
                    applyCommand(`marker-${c.id}`);
                    setOpenMenu(null);
                  }}
                >
                  <span className="vl-color-dot" style={{ backgroundColor: c.value }} />
                  <span>{c.name}高亮</span>
                  {activeHighlight?.id === c.id && <Check size={12} />}
                </button>
              ))}
            </div>
          )}
        </div>

        <span className="mde-fmt-sep" />

        {/* Alignment */}
        <div className="vl-rich-menu-wrap" data-tool-id="align">
          <button
            type="button"
            className={`mde-fmt-btn ${openMenu === "align" ? "active" : ""}`}
            disabled={inTable}
            title="对齐方式"
            onMouseDown={preventFocusLoss}
            onClick={() => setOpenMenu((m) => (m === "align" ? null : "align"))}
          >
            <AlignLeft size={13} />
          </button>
          {openMenu === "align" && (
            <div className="vl-rich-popover">
              {ALIGN_OPTIONS.map((a) => {
                const IconComp = a.icon;
                return (
                  <button
                    key={a.id}
                    type="button"
                    className="vl-rich-menu-item"
                    onMouseDown={preventFocusLoss}
                    onClick={() => {
                      applyCommand(a.id);
                      setOpenMenu(null);
                    }}
                  >
                    <IconComp size={13} />
                    <span>{a.label}</span>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* Lists */}
        <button
          type="button"
          data-tool-id="list-bullet"
          className={`mde-fmt-btn ${listType === "bullet" ? "active" : ""}`}
          disabled={inTable}
          title="无序列表"
          onMouseDown={preventFocusLoss}
          onClick={() => applyCommand("list-bullet")}
        >
          <List size={13} />
        </button>
        <button
          type="button"
          data-tool-id="list-number"
          className={`mde-fmt-btn ${listType === "number" ? "active" : ""}`}
          disabled={inTable}
          title="有序列表"
          onMouseDown={preventFocusLoss}
          onClick={() => applyCommand("list-number")}
        >
          <ListOrdered size={13} />
        </button>
        <button
          type="button"
          data-tool-id="list-check"
          className={`mde-fmt-btn ${listType === "check" ? "active" : ""}`}
          disabled={inTable}
          title="任务清单"
          onMouseDown={preventFocusLoss}
          onClick={() => applyCommand("list-check")}
        >
          <CheckSquare size={13} />
        </button>

        <span className="mde-fmt-sep" />

        {/* Quick Inserts */}
        <button
          type="button"
          data-tool-id="link"
          className="mde-fmt-btn"
          title="插入链接"
          onMouseDown={preventFocusLoss}
          onClick={() => openLinkDialog()}
        >
          <Link2 size={13} />
        </button>
        {bridge.onOpenAttachmentPicker && (
          <button
            type="button"
            data-tool-id="attachment"
            className="mde-fmt-btn"
            title="插入附件 / 参考文件（项目内分类搜索或系统文件浏览）"
            onMouseDown={preventFocusLoss}
            onClick={() => bridge.onOpenAttachmentPicker?.()}
          >
            <Paperclip size={13} />
          </button>
        )}
        <button
          type="button"
          data-tool-id="image"
          className="mde-fmt-btn"
          title="插入图片（支持本地文件或项目相对路径）"
          onMouseDown={preventFocusLoss}
          onClick={() => openImageDialog()}
        >
          <ImagePlus size={13} />
        </button>
        <button
          type="button"
          data-tool-id="table"
          className="mde-fmt-btn"
          disabled={inTable}
          title="插入表格"
          onMouseDown={preventFocusLoss}
          onClick={() => insertTable({ rows: 2, columns: 2 })}
        >
          <Table2 size={13} />
        </button>
        <button
          type="button"
          data-tool-id="codeblock"
          className="mde-fmt-btn"
          title="插入代码块"
          onMouseDown={preventFocusLoss}
          onClick={() => insertCodeBlock({ language: "text" })}
        >
          <Code2 size={13} />
        </button>
        <button
          type="button"
          data-tool-id="hr"
          className="mde-fmt-btn"
          title="插入分隔线"
          onMouseDown={preventFocusLoss}
          onClick={() => insertHr()}
        >
          <Minus size={13} />
        </button>

        <span className="mde-fmt-sep" />

        {/* Format Painter & Clear Format */}
        <button
          type="button"
          data-tool-id="paint"
          data-active={painting || undefined}
          className={`mde-fmt-btn ${painting ? "active" : ""}`}
          title={
            painting
              ? "格式刷已就绪：拖选目标文字即可应用（Esc 退出）"
              : "格式刷（先选中样本文字再点击）"
          }
          onMouseDown={preventFocusLoss}
          onClick={() => applyCommand(painting ? "cancel-paint" : "paint")}
        >
          <PaintRoller size={13} />
        </button>
        <button
          type="button"
          data-tool-id="clear"
          className="mde-fmt-btn"
          title="清除所选文字格式"
          onMouseDown={preventFocusLoss}
          onClick={() => applyCommand("clear")}
        >
          <Eraser size={13} />
        </button>
      </EditorToolStrip>, bridge.toolbarHost)}

      {painting && (
        <div className="vl-paint-pill" style={{ margin: "6px 12px 0", width: "fit-content" }}>
          格式刷已激活 · 拖选文字应用
          <button
            type="button"
            className="icon-btn-sm"
            onClick={() => applyCommand("cancel-paint")}
            title="取消格式刷"
          >
            <X size={11} />
          </button>
        </div>
      )}

      {/* Visual Find & Replace Bar */}
      {bridge.showFind && <VisualSearchBar onClose={bridge.onCloseFind} />}

      {/* Empty-line Left '+' Quick Insert Handle */}
      {emptyCaret &&
        !slashPoint &&
        createPortal(
          <button
            type="button"
            className="vl-empty-plus-btn"
            style={{ position: "fixed", left: emptyCaret.x, top: emptyCaret.y, zIndex: 1180 }}
            title="在此插入块（或按 /）"
            aria-label="在此插入"
            onMouseDown={preventFocusLoss}
            onClick={() => setSlashPoint({ x: emptyCaret.menuX, y: emptyCaret.menuY })}
          >
            <Plus size={13} />
          </button>,
          document.body
        )}

      {/* Floating Selection Toolbar or Anchored Inline AI Rewrite Popover (EverCalc final parity) */}
      {selectionSnap &&
        floatStyle &&
        (rewriteMode ? (
          createPortal(
            <InlineAiRewritePopover
              label="AI 改写选区"
              source={`${bridge.documentTitle || "未命名文档"} · 当前编辑草稿`}
              scope="改写范围 · 所选文字"
              excerpt={selectionSnap.text}
              style={floatStyle}
              onSubmit={handleInlineRewriteSubmit}
              onDismiss={() => {
                setRewriteMode(false);
                selectionSnap.editable.focus({ preventScroll: true });
              }}
            />,
            document.body
          )
        ) : (
          createPortal(
            <div
              ref={floatBarRef}
              className="vl-selection-float"
              data-layout={selectionLayout}
              style={floatStyle}
              role="toolbar"
              aria-label="选区格式与 AI 改写"
              aria-keyshortcuts="Alt+F10"
              onKeyDown={handleFloatKeyNav}
            >
              <div className="vl-selection-row">
                {!isNarrowFloat && (
                  <>
                    <div className="vl-selection-group" role="group" aria-label="段落样式和字号">
                      <div className="vl-rich-menu-wrap">
                        <button
                          type="button"
                          className={`vl-selection-btn${isWideFloat ? " is-dropdown" : ""}${floatMenu === "paragraph" ? " active" : ""}`}
                          disabled={inTable}
                          title="段落样式"
                          aria-label="段落样式"
                          onMouseDown={preventFocusLoss}
                          onClick={() => setFloatMenu((m) => (m === "paragraph" ? null : "paragraph"))}
                        >
                          {isWideFloat ? (
                            <>
                              <span>{currentParagraphLabel}</span>
                              <ChevronDown size={11} />
                            </>
                          ) : (
                            <Heading size={15} />
                          )}
                        </button>
                        {floatMenu === "paragraph" && (
                          <div className="vl-rich-popover">
                            {PARAGRAPH_OPTIONS.map((opt) => (
                              <button
                                key={opt.id}
                                type="button"
                                className={`vl-rich-menu-item ${currentParagraphId === opt.id ? "active" : ""}`}
                                onMouseDown={preventFocusLoss}
                                onClick={() => {
                                  applyCommand(opt.id);
                                  setFloatMenu(null);
                                }}
                              >
                                <span>{opt.label}</span>
                              </button>
                            ))}
                          </div>
                        )}
                      </div>

                      <div className="vl-rich-menu-wrap">
                        <button
                          type="button"
                          className={`vl-selection-btn${isWideFloat ? " is-dropdown" : ""}${floatMenu === "size" ? " active" : ""}`}
                          title="字号"
                          aria-label="字号"
                          onMouseDown={preventFocusLoss}
                          onClick={() => setFloatMenu((m) => (m === "size" ? null : "size"))}
                        >
                          {isWideFloat ? (
                            <>
                              <span>{currentSize || "字号"}</span>
                              <ChevronDown size={11} />
                            </>
                          ) : (
                            <Type size={15} />
                          )}
                        </button>
                        {floatMenu === "size" && (
                          <div className="vl-rich-popover">
                            <button
                              type="button"
                              className={`vl-rich-menu-item ${!currentSize ? "active" : ""}`}
                              onMouseDown={preventFocusLoss}
                              onClick={() => {
                                applyCommand("size-default");
                                setFloatMenu(null);
                              }}
                            >
                              <span>默认字号</span>
                            </button>
                            {MD_FONT_SIZES.map((sz) => (
                              <button
                                key={sz}
                                type="button"
                                className={`vl-rich-menu-item ${currentSize === String(sz) ? "active" : ""}`}
                                onMouseDown={preventFocusLoss}
                                onClick={() => {
                                  applyCommand(`size-${sz}`);
                                  setFloatMenu(null);
                                }}
                              >
                                <span>{sz} px</span>
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    </div>
                    <span className="vl-selection-divider" aria-hidden="true" />
                  </>
                )}

                <div className="vl-selection-group" role="group" aria-label="文字格式">
                  <button
                    type="button"
                    className={`vl-selection-btn ${selection?.hasFormat("bold") ? "active" : ""}`}
                    title="加粗"
                    aria-label="加粗"
                    aria-pressed={selection?.hasFormat("bold") ?? false}
                    onMouseDown={preventFocusLoss}
                    onClick={() => applyCommand("bold")}
                  >
                    <Bold size={15} />
                  </button>
                  <button
                    type="button"
                    className={`vl-selection-btn ${selection?.hasFormat("italic") ? "active" : ""}`}
                    title="斜体"
                    aria-label="斜体"
                    aria-pressed={selection?.hasFormat("italic") ?? false}
                    onMouseDown={preventFocusLoss}
                    onClick={() => applyCommand("italic")}
                  >
                    <Italic size={15} />
                  </button>
                  {!isNarrowFloat && (
                    <button
                      type="button"
                      className={`vl-selection-btn ${selection?.hasFormat("strikethrough") ? "active" : ""}`}
                      title="删除线"
                      aria-label="删除线"
                      aria-pressed={selection?.hasFormat("strikethrough") ?? false}
                      onMouseDown={preventFocusLoss}
                      onClick={() => applyCommand("strikethrough")}
                    >
                      <Strikethrough size={15} />
                    </button>
                  )}
                  <button
                    type="button"
                    className={`vl-selection-btn ${selection?.hasFormat("underline") ? "active" : ""}`}
                    title="下划线"
                    aria-label="下划线"
                    aria-pressed={selection?.hasFormat("underline") ?? false}
                    onMouseDown={preventFocusLoss}
                    onClick={() => applyCommand("underline")}
                  >
                    <Underline size={15} />
                  </button>
                  <button
                    type="button"
                    className="vl-selection-btn"
                    title="插入链接"
                    aria-label="插入链接"
                    onMouseDown={preventFocusLoss}
                    onClick={() => {
                      setSelectionSnap(null);
                      openLinkDialog();
                    }}
                  >
                    <Link2 size={15} />
                  </button>
                </div>

                <span className="vl-selection-divider" aria-hidden="true" />

                <div className="vl-selection-group" role="group" aria-label="颜色与对齐">
                  {!isNarrowFloat && (
                    <div className="vl-rich-menu-wrap">
                      <button
                        type="button"
                        className={`vl-selection-btn${floatMenu === "color" ? " active" : ""}`}
                        title="文字颜色"
                        aria-label="文字颜色"
                        onMouseDown={preventFocusLoss}
                        onClick={() => setFloatMenu((m) => (m === "color" ? null : "color"))}
                      >
                        <Palette size={15} style={activeColor ? { color: activeColor.value } : undefined} />
                      </button>
                      {floatMenu === "color" && (
                        <div className="vl-rich-popover">
                          <button
                            type="button"
                            className="vl-rich-menu-item"
                            onMouseDown={preventFocusLoss}
                            onClick={() => {
                              applyCommand("color-default");
                              setFloatMenu(null);
                            }}
                          >
                            <Eraser size={12} />
                            <span>默认</span>
                          </button>
                          {MD_TEXT_COLORS.map((c) => (
                            <button
                              key={c.id}
                              type="button"
                              className="vl-rich-menu-item"
                              onMouseDown={preventFocusLoss}
                              onClick={() => {
                                applyCommand(`color-${c.id}`);
                                setFloatMenu(null);
                              }}
                            >
                              <span className="vl-color-dot" style={{ backgroundColor: c.value }} />
                              <span>{c.name}</span>
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  )}

                  <div className="vl-rich-menu-wrap">
                    <button
                      type="button"
                      className={`vl-selection-btn ${activeHighlight || floatMenu === "highlight" ? "active" : ""}`}
                      title="文字高亮"
                      aria-label="文字高亮"
                      onMouseDown={preventFocusLoss}
                      onClick={() => setFloatMenu((m) => (m === "highlight" ? null : "highlight"))}
                    >
                      <span
                        className="vl-selection-marker-chip"
                        style={activeHighlight ? { backgroundColor: activeHighlight.value } : undefined}
                      >
                        <Highlighter size={14} />
                      </span>
                    </button>
                    {floatMenu === "highlight" && (
                      <div className="vl-rich-popover">
                        <button
                          type="button"
                          className="vl-rich-menu-item"
                          onMouseDown={preventFocusLoss}
                          onClick={() => {
                            applyCommand("marker-none");
                            setFloatMenu(null);
                          }}
                        >
                          <Eraser size={12} />
                          <span>无高亮</span>
                        </button>
                        {MD_HIGHLIGHT_COLORS.map((c) => (
                          <button
                            key={c.id}
                            type="button"
                            className="vl-rich-menu-item"
                            onMouseDown={preventFocusLoss}
                            onClick={() => {
                              applyCommand(`marker-${c.id}`);
                              setFloatMenu(null);
                            }}
                          >
                            <span className="vl-color-dot" style={{ backgroundColor: c.value }} />
                            <span>{c.name}</span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>

                  {!isNarrowFloat && (
                    <div className="vl-rich-menu-wrap">
                      <button
                        type="button"
                        className={`vl-selection-btn${floatMenu === "align" ? " active" : ""}`}
                        disabled={inTable}
                        title="对齐方式"
                        aria-label="对齐方式"
                        onMouseDown={preventFocusLoss}
                        onClick={() => setFloatMenu((m) => (m === "align" ? null : "align"))}
                      >
                        <AlignLeft size={15} />
                      </button>
                      {floatMenu === "align" && (
                        <div className="vl-rich-popover">
                          {ALIGN_OPTIONS.map((a) => {
                            const IconComp = a.icon;
                            return (
                              <button
                                key={a.id}
                                type="button"
                                className="vl-rich-menu-item"
                                onMouseDown={preventFocusLoss}
                                onClick={() => {
                                  applyCommand(a.id);
                                  setFloatMenu(null);
                                }}
                              >
                                <IconComp size={13} />
                                <span>{a.label}</span>
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  )}
                </div>

                <span className="vl-selection-divider" aria-hidden="true" />

                <div className="vl-selection-group" role="group" aria-label="更多与 AI">
                  <div className="vl-rich-menu-wrap">
                    <button
                      type="button"
                      className={`vl-selection-btn${floatMenu === "more" ? " active" : ""}`}
                      title="更多选区操作"
                      aria-label="更多选区操作"
                      onMouseDown={preventFocusLoss}
                      onClick={() => setFloatMenu((m) => (m === "more" ? null : "more"))}
                    >
                      <Ellipsis size={15} />
                    </button>
                    {floatMenu === "more" && (
                      <div className="vl-rich-popover is-align-end">
                        {isNarrowFloat && (
                          <button
                            type="button"
                            className={`vl-rich-menu-item ${selection?.hasFormat("strikethrough") ? "active" : ""}`}
                            onMouseDown={preventFocusLoss}
                            onClick={() => {
                              applyCommand("strikethrough");
                              setFloatMenu(null);
                            }}
                          >
                            <Strikethrough size={13} />
                            <span>删除线</span>
                          </button>
                        )}
                        <button
                          type="button"
                          className={`vl-rich-menu-item ${selection?.hasFormat("code") ? "active" : ""}`}
                          onMouseDown={preventFocusLoss}
                          onClick={() => {
                            applyCommand("code");
                            setFloatMenu(null);
                          }}
                        >
                          <Code size={13} />
                          <span>行内代码</span>
                        </button>
                        <button
                          type="button"
                          className="vl-rich-menu-item"
                          disabled={inTable}
                          onMouseDown={preventFocusLoss}
                          onClick={() => {
                            applyCommand("list-bullet");
                            setFloatMenu(null);
                          }}
                        >
                          <List size={13} />
                          <span>无序列表</span>
                        </button>
                        <button
                          type="button"
                          className="vl-rich-menu-item"
                          disabled={inTable}
                          onMouseDown={preventFocusLoss}
                          onClick={() => {
                            applyCommand("list-number");
                            setFloatMenu(null);
                          }}
                        >
                          <ListOrdered size={13} />
                          <span>有序列表</span>
                        </button>
                        <div className="vl-rich-menu-sep" />
                        <button
                          type="button"
                          className="vl-rich-menu-item"
                          onMouseDown={preventFocusLoss}
                          onClick={() => {
                            applyCommand("paint");
                            setFloatMenu(null);
                          }}
                        >
                          <PaintRoller size={13} />
                          <span>格式刷</span>
                        </button>
                        <button
                          type="button"
                          className="vl-rich-menu-item"
                          onMouseDown={preventFocusLoss}
                          onClick={() => {
                            applyCommand("clear");
                            setFloatMenu(null);
                          }}
                        >
                          <Eraser size={13} />
                          <span>清除格式</span>
                        </button>
                        {bridge.onAskHere && (
                          <>
                            <div className="vl-rich-menu-sep" />
                            <button
                              type="button"
                              className="vl-rich-menu-item"
                              onMouseDown={preventFocusLoss}
                              onClick={() => {
                                const t = selectionSnap.text;
                                setFloatMenu(null);
                                bridge.onAskHere?.(t);
                              }}
                            >
                              <MessageCircle size={13} />
                              <span>在此询问</span>
                            </button>
                          </>
                        )}
                      </div>
                    )}
                  </div>

                  {bridge.onAskAiForSelection && (
                    <button
                      type="button"
                      className={isNarrowFloat ? "vl-selection-btn" : "vl-selection-ai-btn"}
                      title="AI 改写选区"
                      aria-label="AI 改写选区"
                      onMouseDown={preventFocusLoss}
                      onClick={() => {
                        setFloatMenu(null);
                        setRewriteMode(true);
                      }}
                    >
                      <Sparkles size={14} />
                      {!isNarrowFloat && <span>AI 改写</span>}
                    </button>
                  )}
                </div>
              </div>
            </div>,
            document.body
          )
        ))}

      {/* In-Place Selection AI Modification Status Capsule (EverCalc PR #279 faa7b0aa1) */}
      {submittedAnchor &&
        bridge.inlineAiStatus &&
        !selectionSnap &&
        createPortal(
          <div
            className="vl-doc-ai-local-anchor"
            style={{
              position: "fixed",
              left: submittedAnchor.left,
              top: submittedAnchor.top,
              zIndex: 1190,
            }}
          >
            <DocumentAiStatusCapsule
              status={bridge.inlineAiStatus}
              local
              onBrowseChanges={() => {
                setSubmittedAnchor(null);
                bridge.onBrowseAiChanges?.();
              }}
              onOpenReply={() => {
                bridge.onOpenInlineAiReply?.();
              }}
            />
          </div>,
          document.body
        )}

      {/* Empty-line '/' or '+' Quick Insert Popover */}
      {slashPoint &&
        createPortal(
          <div
            className="vl-rich-popover vl-slash-menu"
            style={{ position: "fixed", left: slashPoint.x, top: slashPoint.y, zIndex: 1210 }}
          >
            <div className="vl-rich-menu-head">快速插入块</div>
            {SLASH_INSERT_OPTIONS.map((item) => {
              const IconComp = item.icon;
              return (
                <button
                  key={item.id}
                  type="button"
                  className="vl-rich-menu-item"
                  disabled={item.id === "table" && inTable}
                  onMouseDown={preventFocusLoss}
                  onClick={() => runSlashInsert(item.id)}
                >
                  <IconComp size={13} />
                  <span>{item.label}</span>
                </button>
              );
            })}
          </div>,
          document.body
        )}
    </>
  );
}

const veloomEditorUiPlugin = realmPlugin({
  init(realm) {
    realm.pub(addTopAreaChild$, RichEditorChrome);
    realm.pub(editImageToolbarComponent$, VeloomImageTools);
  },
  update(realm) {
    realm.pub(editImageToolbarComponent$, VeloomImageTools);
  },
});

export const RichMarkdownSurface = forwardRef<RichMarkdownSurfaceHandle, RichMarkdownSurfaceProps>(
  function RichMarkdownSurface(
    {
      value,
      documentTitle = "未命名文档",
      documentFilePath,
      projectRoot,
      compact = false,
      placeholder = "开始编写内容，空行点击左侧 + 或输入 / 可快速插入块…",
      showFind,
      onCloseFind,
      onChange,
      onSaveShortcut,
      onOpenFindShortcut,
      onSelectionChange,
      toolbarHost, onAskHere, onAskAiForSelection,
      inlineAiStatus,
      onBrowseAiChanges,
      onOpenInlineAiReply,
      onCopyBlockLink,
      onOpenAttachmentPicker,
      onOpenLocalFile,
      onOpenWebUrl,
    },
    ref
  ) {
    const editorRef = useRef<MDXEditorMethods | null>(null);
    const containerRef = useRef<HTMLDivElement | null>(null);
    const lastExternalValueRef = useRef(value);
    const fileContextRef = useRef({ documentFilePath, projectRoot });
    fileContextRef.current = { documentFilePath, projectRoot };
    const linkCallbacksRef = useRef({ onOpenLocalFile, onOpenWebUrl });
    linkCallbacksRef.current = { onOpenLocalFile, onOpenWebUrl };
    const [parseError, setParseError] = useState(false);

    useLayoutEffect(() => {
      const instance = editorRef.current;
      if (
        instance &&
        lastExternalValueRef.current !== value &&
        instance.getMarkdown() !== value
      ) {
        instance.setMarkdown(value);
      }
      lastExternalValueRef.current = value;
    }, [value]);

    const flashElement = (target: HTMLElement) => {
      target.scrollIntoView({ behavior: "smooth", block: "center" });
      target.tabIndex = -1;
      target.focus({ preventScroll: true });
      target.classList.remove("vl-heading-flash");
      void target.offsetWidth;
      target.classList.add("vl-heading-flash");
      setTimeout(() => target.classList.remove("vl-heading-flash"), 1400);
    };

    useImperativeHandle(
      ref,
      () => ({
        scrollToHeading(index: number, text: string) {
          const root = containerRef.current?.querySelector(".vl-mdx-page");
          if (!root) return;
          const nodes = Array.from(root.querySelectorAll<HTMLElement>("h1,h2,h3,h4,h5,h6"));
          const normalized = text.trim();
          const target =
            nodes[index] && nodes[index].textContent?.trim() === normalized
              ? nodes[index]
              : nodes.find((el) => el.textContent?.trim() === normalized) ?? nodes[index];
          if (target) flashElement(target);
        },
        scrollToAnchor(anchorId: string) {
          const root = containerRef.current?.querySelector(".vl-mdx-page");
          if (!root || !anchorId) return;
          const el = root.querySelector<HTMLElement>(`#${CSS.escape(anchorId)}`);
          if (el) flashElement(el);
        },
        insertMarkdown(markdown: string) {
          const instance = editorRef.current;
          if (!instance || !markdown) return;
          instance.focus(undefined, { defaultSelection: "rootEnd" });
          instance.insertMarkdown(markdown);
        },
        getMarkdown() {
          return editorRef.current?.getMarkdown() ?? value;
        },
        getHostElement() {
          return containerRef.current;
        },
      }),
      [value]
    );

    const CustomLinkDialog = useMemo(
      () =>
        createVeloomLinkDialog({
          onOpenWebUrl: (url) => linkCallbacksRef.current.onOpenWebUrl?.(url),
          onOpenLocalFile: (rawPath) => {
            const cb = linkCallbacksRef.current.onOpenLocalFile;
            if (!cb) return;
            const trimmed = rawPath.trim();
            if (trimmed.startsWith("/")) {
              cb(trimmed);
              return;
            }
            const { documentFilePath: docPath, projectRoot: rootDir } = fileContextRef.current;
            const baseDir = docPath
              ? docPath.replace(/\/[^/]+$/, "")
              : rootDir?.replace(/\/+$/, "") || "";
            if (!baseDir) {
              cb(trimmed);
              return;
            }
            const stack: string[] = [];
            for (const seg of `${baseDir}/${trimmed}`.split("/")) {
              if (!seg || seg === ".") continue;
              if (seg === "..") stack.pop();
              else stack.push(seg);
            }
            cb(`/${stack.join("/")}`);
          },
        }),
      []
    );

    const plugins = useMemo(
      () => [
        headingsPlugin(),
        listsPlugin(),
        quotePlugin(),
        thematicBreakPlugin(),
        linkPlugin({ validateUrl: isSafeDocumentUrl }),
        linkDialogPlugin({ LinkDialog: CustomLinkDialog }),
        imagePlugin({
          ImageDialog: VeloomImageDialog,
          imageUploadHandler: async (file) => {
            const dataUrl = await loadImageFileAsDataUrl(file);
            const { documentFilePath: docPath, projectRoot: rootDir } = fileContextRef.current;
            if (rootDir && window.veloom?.files?.saveImageAsset) {
              try {
                const saved = await window.veloom.files.saveImageAsset({
                  projectRoot: rootDir,
                  fileName: file.name || "image.png",
                  mimeType: file.type || "image/png",
                  dataBase64: dataUrl,
                  documentPath: docPath ?? null,
                });
                return saved.markdownPath;
              } catch {
                // fallback to inline data URL if asset write fails
              }
            }
            return dataUrl;
          },
          allowSetImageDimensions: true,
          imagePreviewHandler: async (src) => {
            const { documentFilePath: docPath, projectRoot: rootDir } = fileContextRef.current;
            return (await resolveDocumentImagePreviewUrl(src, docPath, rootDir)) ?? "data:,";
          },
        }),
        tablePlugin(),
        codeBlockPlugin({
          defaultCodeBlockLanguage: "text",
          codeBlockEditorDescriptors: [{ priority: 2, match: () => true, Editor: VeloomCodeBlock }],
        }),
        codeMirrorPlugin({ codeBlockLanguages: VELOOM_CODE_LANGUAGES }),
        markdownShortcutPlugin(),
        searchPlugin(),
        richMarkdownPlugin(),
        veloomEditorUiPlugin(),
      ],
      [CustomLinkDialog]
    );

    const bridgeValue = useMemo<SurfaceBridge>(
      () => ({
        containerRef,
        documentTitle,
        compact,
        showFind,
        onCloseFind,
        onSelectionChange,
        toolbarHost, onAskHere, onAskAiForSelection,
        inlineAiStatus,
        onBrowseAiChanges,
        onOpenInlineAiReply,
        onCopyBlockLink,
        onOpenAttachmentPicker,
      }),
      [
        documentTitle,
        compact,
        showFind,
        onCloseFind,
        onSelectionChange,
        toolbarHost, onAskHere, onAskAiForSelection,
        inlineAiStatus,
        onBrowseAiChanges,
        onOpenInlineAiReply,
        onCopyBlockLink,
        onOpenAttachmentPicker,
      ]
    );

    const handleKeyDownCapture = (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (!(e.metaKey || e.ctrlKey) || e.nativeEvent.isComposing) return;
      const key = e.key.toLowerCase();
      if (key === "s") {
        e.preventDefault();
        onSaveShortcut();
      } else if (key === "f") {
        e.preventDefault();
        onOpenFindShortcut();
      }
    };

    if (parseError) {
      return (
        <div className="vl-mdx-fallback">
          <div className="vl-mdx-fallback-banner">
            <span>当前文档包含可视化编辑器暂不支持的语法，已安全切回源码编辑。</span>
            <button
              type="button"
              className="btn-ghost mm-tool-btn"
              onClick={() => setParseError(false)}
            >
              重试可视化模式
            </button>
          </div>
          <textarea
            className="mde-textarea"
            value={value}
            spellCheck={false}
            onChange={(e) => onChange(e.target.value)}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
                e.preventDefault();
                onSaveShortcut();
              }
            }}
          />
        </div>
      );
    }

    return (
      <div
        ref={containerRef}
        className="vl-mdx-host"
        onKeyDownCapture={handleKeyDownCapture}
      >
        <SurfaceBridgeContext.Provider value={bridgeValue}>
          <MDXEditor
            ref={editorRef}
            className="vl-mdx-editor mdxeditor-full-height"
            markdown={value}
            placeholder={placeholder}
            suppressHtmlProcessing
            translation={translateZh}
            iconComponentFor={renderEditorIcon}
            contentEditableClassName="vl-mdx-page"
            onChange={(next, initialNormalization) => {
              if (initialNormalization) return;
              lastExternalValueRef.current = next;
              onChange(next);
            }}
            onError={() => setParseError(true)}
            plugins={plugins}
          />
        </SurfaceBridgeContext.Provider>
      </div>
    );
  }
);
