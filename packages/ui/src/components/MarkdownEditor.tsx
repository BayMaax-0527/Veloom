import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  AlignCenter,
  ArrowLeft,
  Bold,
  Check,
  CheckSquare,
  ChevronDown,
  ChevronUp,
  Code,
  Code2,
  Columns2,
  Copy,
  Download,
  Edit3,
  FileDiff,
  FileText,
  Heading1,
  Heading2,
  Heading3,
  Highlighter,
  ImagePlus,
  Italic,
  Link2,
  List,
  ListOrdered,
  ListTree,
  Minus,
  Paperclip,
  Printer,
  Quote,
  Redo2,
  Replace,
  RotateCcw,
  Save,
  Search,
  Sparkles,
  MessageCircle,
  Strikethrough,
  Table2,
  Underline,
  Undo2,
  Wand2,
  X,
} from "lucide-react";
import { applyTextReplacement } from "../../../shared/src/text-drafts.js";
import type { CanvasDraftRecord } from "../../../shared/src/types.js";
import { MarkdownView } from "./MarkdownView.js";
import {
  RichMarkdownSurface,
  type RichMarkdownSurfaceHandle,
} from "./markdown/RichMarkdownSurface.js";
import type { MarkdownExportFormat } from "./markdown/export.js";
import {
  computeManualRevisions,
  replaceRevisionText,
  type ManualRevision,
} from "./markdown/revisions.js";
import { RevisionReviewLayer } from "./markdown/RevisionReviewLayer.js";
import { EditorToolStrip, ResponsiveToolbarActions, type ToolbarActionItem } from "./EditorTools.js";
import { DocumentAiStatusCapsule, type DocumentAiStatus } from "./DocumentAiStatusCapsule.js";
import { useEditorDraft, type DraftEditMode } from "./editorDrafts.js";
import {
  WorkspaceAttachmentPicker,
  type PickedAttachmentItem,
} from "./WorkspaceAttachmentPicker.js";

const SOURCE_TOOL_PRIORITY = [
  "undo",
  "redo",
  "bold",
  "italic",
  "h1",
  "h2",
  "list",
  "link",
  "attachment",
  "code",
  "table",
  "h3",
  "underline",
  "strike",
  "highlight",
  "list-ordered",
  "check",
  "quote",
  "codeblock",
  "image",
  "align",
  "hr",
] as const;

const readingPositions = new Map<string, number>();

export type MarkdownEditorMode = "preview" | "rich" | "edit" | "split";

interface Props {
  value: string;
  documentTitle?: string;
  documentFilePath?: string;
  projectRoot?: string;
  isMarkdown?: boolean;
  separateFrontmatter?: boolean;
  compact?: boolean;
  fileActions?: React.ReactNode;
  onBack?: () => void;
  backLabel?: string;
  initialMode?: MarkdownEditorMode;
  placeholder?: string;
  onSave: (nextContent: string) => Promise<void>;
  onDirtyChange?: (dirty: boolean) => void;
  onSelectionChange?: (selectedText: string) => void;
  onAskAiForSelection?: (selectedText: string, instruction?: string) => void;
  onAskHere?: (selectedText: string) => void;
  onCreateFromDocument?: () => void;
  onOpenLocalFile?: (filePath: string) => void;
  onOpenWebUrl?: (url: string) => void;
  aiDrafts?: CanvasDraftRecord[];
  inlineAiStatus?: DocumentAiStatus | null;
  onOpenInlineAiReply?: () => void;
  onAcceptAiDraft?: (draft: CanvasDraftRecord, nextContent: string) => Promise<void>;
  onRejectAiDraft?: (draftId: string) => Promise<void>;
  onRefineAiDraft?: (draft: CanvasDraftRecord, instruction: string) => void;
}

interface HeadingItem {
  level: number;
  text: string;
  line: number;
  offset: number;
}

function extractHeadings(markdown: string): HeadingItem[] {
  const lines = markdown.split("\n");
  const out: HeadingItem[] = [];
  let inFence = false;
  let offset = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
    } else if (!inFence) {
      const m = /^(#{1,6})\s+(.+?)\s*#*$/.exec(line);
      if (m) {
        const cleanText = m[2]
          .replace(/<[^>]+>/g, "")
          .replace(/[*_~`==]/g, "")
          .trim();
        out.push({
          level: m[1].length,
          text: cleanText || m[2].trim(),
          line: i + 1,
          offset,
        });
      }
    }
    offset += line.length + 1;
  }
  return out;
}

// Textarea selection offsets count a CRLF pair as one character.
function sourceOffset(source: string, displayOffset: number): number {
  let rawOffset = displayOffset;
  for (let i = 0; i < rawOffset; i++) {
    if (source[i] === "\r" && source[i + 1] === "\n") { i++; rawOffset++; }
  }
  return rawOffset;
}

function applyTextareaChange(source: string, text: string): string {
  if (!source.includes("\r")) return text;
  const shown = source.replace(/\r\n?/g, "\n");
  if (shown === text) return source;

  // Keep the untouched prefix and suffix byte-for-byte, including mixed line endings.
  let start = 0;
  let oldEnd = shown.length;
  let newEnd = text.length;
  while (start < oldEnd && start < newEnd && shown[start] === text[start]) start++;
  while (oldEnd > start && newEnd > start && shown[oldEnd - 1] === text[newEnd - 1]) { oldEnd--; newEnd--; }
  const lineEnd = source.match(/\r\n|\r|\n/)?.[0] ?? "\n";
  const inserted = text.slice(start, newEnd).replace(/\n/g, lineEnd);
  return source.slice(0, sourceOffset(source, start)) + inserted + source.slice(sourceOffset(source, oldEnd));
}

function resolveMode(
  requested: MarkdownEditorMode,
  isMarkdown: boolean
): MarkdownEditorMode {
  if (!isMarkdown) {
    return requested === "preview" ? "preview" : "edit";
  }
  return requested;
}

function estimateReadingMinutes(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  const cjk = (trimmed.match(/[\u4e00-\u9fff]/g) ?? []).length;
  const words = (trimmed.replace(/[\u4e00-\u9fff]/g, " ").match(/[A-Za-z0-9_]+/g) ?? []).length;
  return Math.max(1, Math.ceil((cjk + words) / 350));
}

function computeRelativeMarkdownHref(
  targetAbsPath: string,
  documentFilePath?: string,
  projectRoot?: string
): string {
  const normTarget = targetAbsPath.replaceAll("\\", "/");
  const baseDir = documentFilePath
    ? documentFilePath.replaceAll("\\", "/").replace(/\/[^/]+$/, "")
    : projectRoot?.replaceAll("\\", "/").replace(/\/+$/, "") || "";
  if (!baseDir) return normTarget;
  const fromParts = baseDir.split("/").filter(Boolean);
  const toParts = normTarget.split("/").filter(Boolean);
  let common = 0;
  while (common < fromParts.length && common < toParts.length && fromParts[common] === toParts[common]) {
    common += 1;
  }
  const ups = Array.from({ length: fromParts.length - common }, () => "..");
  const rel = [...ups, ...toParts.slice(common)].join("/");
  const prefixed = rel.startsWith(".") ? rel : `./${rel}`;
  return prefixed.replace(/ /g, "%20");
}

function formatPickedAttachmentsAsMarkdown(
  items: PickedAttachmentItem[],
  documentFilePath?: string,
  projectRoot?: string
): string {
  const normRoot = projectRoot?.replaceAll("\\", "/").replace(/\/+$/, "") || "";
  const formatted = items.map((item) => {
    const safeLabel = item.label.replace(/[[\]]/g, "");
    if (!item.isExternal && (item.absPath || (normRoot && !item.target.startsWith("/")))) {
      const absTarget = item.absPath || `${normRoot}/${item.target.replace(/^\.\//, "")}`;
      const href = computeRelativeMarkdownHref(absTarget, documentFilePath, projectRoot);
      if (item.isImage) {
        const alt = safeLabel.replace(/\.[^.]+$/, "");
        return `![${alt}](${href})`;
      }
      return `[${safeLabel}](${href})`;
    }
    const rawAbs = item.absPath || item.target;
    const encoded = encodeURI(rawAbs.replaceAll("\\", "/"));
    const fileUrl = encoded.startsWith("file://") ? encoded : `file://${encoded}`;
    return `[${safeLabel}](${fileUrl})`;
  });

  if (formatted.length === 1) return `${formatted[0]}\n`;
  return `${formatted.map((line) => `- ${line}`).join("\n")}\n`;
}

export function MarkdownEditor(props: Props) {
  return <MarkdownEditorDocument key={props.documentFilePath ?? props.documentTitle} {...props} />;
}

function MarkdownEditorDocument({
  value,
  documentTitle = "未命名文档",
  documentFilePath,
  projectRoot,
  isMarkdown = true,
  separateFrontmatter = false,
  compact = false,
  fileActions,
  onBack,
  backLabel = "返回文件列表",
  initialMode = "preview",
  placeholder = "开始编写 Markdown 内容…",
  onSave,
  onDirtyChange,
  onSelectionChange,
  onAskAiForSelection,
  onAskHere,
  onCreateFromDocument,
  onOpenLocalFile,
  onOpenWebUrl,
  aiDrafts = [],
  inlineAiStatus = null,
  onOpenInlineAiReply,
  onAcceptAiDraft,
  onRejectAiDraft,
  onRefineAiDraft,
}: Props) {
  const [requestedMode, setMode] = useState<MarkdownEditorMode>(() =>
    resolveMode(initialMode, isMarkdown)
  );
  const [draft, setDraft] = useState(value);
  const [past, setPast] = useState<string[]>([]);
  const [future, setFuture] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [showAttachmentPicker, setShowAttachmentPicker] = useState(false);
  const [savedTip, setSavedTip] = useState(false);
  const [copiedAll, setCopiedAll] = useState(false);
  const [selectedText, setSelectedText] = useState("");
  const [browseAiSignal, setBrowseAiSignal] = useState(0);
  const [browsedAi, setBrowsedAi] = useState(false);

  const effectiveAiStatus = useMemo<DocumentAiStatus | null>(() => {
    if (inlineAiStatus) return inlineAiStatus;
    if (aiDrafts.length > 0) return { phase: "ready", count: aiDrafts.length };
    return null;
  }, [inlineAiStatus, aiDrafts.length]);

  useEffect(() => {
    if (aiDrafts.length === 0) setBrowsedAi(false);
  }, [aiDrafts.length]);

  const handleBrowseAiChanges = useCallback(() => {
    setBrowsedAi(true);
    setBrowseAiSignal((n) => n + 1);
  }, []);

  const recovery = useEditorDraft(documentFilePath, "md", value);
  const recoverableDraft = recovery.candidate?.content !== draft ? recovery.candidate : undefined;
  const recoveryPending = !!recoverableDraft || (recovery.checking && draft === value);
  const mode = recoveryPending ? "preview" : requestedMode;
  const currentDraft = useRef(value);
  const source = useRef(value);
  const [toolbarHost, setToolbarHost] = useState<HTMLDivElement | null>(null);

  // Track Changes (Revision Mode) state
  const [revisionBase, setRevisionBase] = useState<string | null>(null);
  const [revisionExitModal, setRevisionExitModal] = useState(false);

  // Utility panels
  const [showOutline, setShowOutline] = useState(false);
  const [showFind, setShowFind] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [replaceQuery, setReplaceQuery] = useState("");
  const [activeMatchIdx, setActiveMatchIdx] = useState(0);

  // Export menu & toast
  const [exporting, setExporting] = useState(false);
  const [toastText, setToastText] = useState<string | null>(null);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const previewRef = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const pane = previewRef.current;
    if (!pane || !documentFilePath) return;
    const key = (compact ? "side:" : "page:") + documentFilePath;
    const position = readingPositions.get(key) ?? 0;
    let restored = position === 0;
    const restore = () => {
      if (restored || !pane.clientHeight) return;
      pane.scrollTop = position;
      restored = true;
    };
    restore();
    const observer = new ResizeObserver(restore);
    if (!restored) observer.observe(pane);
    const remember = () => {
      if (!pane.clientHeight || !restored) return;
      readingPositions.delete(key);
      readingPositions.set(key, pane.scrollTop);
      if (readingPositions.size > 128) readingPositions.delete(readingPositions.keys().next().value!);
    };
    pane.addEventListener("scroll", remember, { passive: true });
    return () => {
      remember();
      observer.disconnect();
      pane.removeEventListener("scroll", remember);
    };
  }, [documentFilePath, compact, mode]);

  const bodyHostRef = useRef<HTMLDivElement | null>(null);
  const richRef = useRef<RichMarkdownSurfaceHandle | null>(null);
  const fileImageInputRef = useRef<HTMLInputElement | null>(null);
  const lastPushAtRef = useRef<number>(0);

  const flashToast = useCallback((msg: string, duration = 2600) => {
    setToastText(msg);
    setTimeout(() => {
      setToastText((cur) => (cur === msg ? null : cur));
    }, duration);
  }, []);

  // Keep edits entered while an earlier save is still awaiting the filesystem.
  useLayoutEffect(() => {
    if (value === source.current) return;
    const previouslyClean = currentDraft.current === source.current;
    source.current = value;
    if (!previouslyClean && currentDraft.current !== value) return;
    currentDraft.current = value;
    setDraft(value);
    setPast([]);
    setFuture([]);
    setSelectedText("");
  }, [value]);

  useEffect(() => {
    setMode(resolveMode(initialMode, isMarkdown));
  }, [initialMode, isMarkdown]);

  const dirty = draft !== value;
  const setLocalDraft = useCallback((next: string, editMode?: DraftEditMode) => {
    const previous = currentDraft.current;
    currentDraft.current = next;
    if (next !== source.current) recovery.record(next, editMode ?? (mode === "preview" ? "edit" : mode));
    else recovery.forget(previous);
    setDraft(next);
  }, [recovery.record, recovery.forget, mode]);

  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, value, onDirtyChange]);

  // Slice the original file header verbatim, including custom YAML, comments, BOM and CRLFs.
  const header = separateFrontmatter && isMarkdown
    ? /^(?:\uFEFF)?---[ \t]*\r?\n(?:[\s\S]*?\r?\n)?(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(draft)?.[0] ?? ""
    : "";
  const body = draft.slice(header.length);
  const headings = useMemo(() => isMarkdown ? extractHeadings(body).map((h) => ({
    ...h, offset: h.offset + header.length, line: h.line + (header.match(/\n/g)?.length ?? 0),
  })) : [], [body, header, isMarkdown]);
  const minHeadingLevel = useMemo(
    () => (headings.length > 0 ? Math.min(...headings.map((h) => h.level)) : 1),
    [headings]
  );

  const manualRevisions = useMemo(
    () => (revisionBase !== null ? computeManualRevisions(revisionBase, draft) : []),
    [revisionBase, draft]
  );

  const matchOffsets = useMemo(() => {
    if (!findQuery) return [];
    const needle = findQuery.toLowerCase();
    const hay = draft.toLowerCase();
    const hits: number[] = [];
    let pos = 0;
    while (pos <= hay.length - needle.length) {
      const idx = hay.indexOf(needle, pos);
      if (idx === -1) break;
      hits.push(idx);
      pos = idx + Math.max(1, needle.length);
    }
    return hits;
  }, [draft, findQuery]);

  useEffect(() => {
    if (activeMatchIdx >= matchOffsets.length) {
      setActiveMatchIdx(0);
    }
  }, [matchOffsets.length, activeMatchIdx]);

  const updateSelection = useCallback(
    (text: string) => {
      const trimmed = text.trim();
      setSelectedText(trimmed);
      onSelectionChange?.(trimmed);
    },
    [onSelectionChange]
  );

  const commitChange = useCallback(
    (next: string, forceHistory = false, editMode?: DraftEditMode) => {
      if (next === draft) return;
      const now = Date.now();
      if (forceHistory || now - lastPushAtRef.current > 700) {
        setPast((p) => [...p.slice(-59), draft]);
        lastPushAtRef.current = now;
      }
      setFuture([]);
      setLocalDraft(next, editMode);
    },
    [draft, setLocalDraft]
  );

  const handleUndo = useCallback(() => {
    if (past.length === 0) return;
    const prev = past[past.length - 1];
    setPast((p) => p.slice(0, -1));
    setFuture((f) => [draft, ...f.slice(0, 59)]);
    setLocalDraft(prev);
  }, [past, draft, setLocalDraft]);

  const handleRedo = useCallback(() => {
    if (future.length === 0) return;
    const next = future[0];
    setFuture((f) => f.slice(1));
    setPast((p) => [...p.slice(-59), draft]);
    setLocalDraft(next);
  }, [future, draft, setLocalDraft]);

  const handleSave = useCallback(async () => {
    if (!dirty || saving) return;
    setSaving(true);
    try {
      await onSave(draft);
      if (currentDraft.current === draft) recovery.forget(draft);
      if (revisionBase !== null) {
        setRevisionBase(draft);
      }
      setSavedTip(true);
      setTimeout(() => setSavedTip(false), 1600);
    } catch (error) {
      flashToast(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  }, [dirty, saving, onSave, draft, recovery.forget, revisionBase, flashToast]);

  const handleCopyMarkdown = useCallback(() => {
    void navigator.clipboard?.writeText(draft).then(() => {
      setCopiedAll(true);
      flashToast("已复制全文 Markdown", 1800);
      setTimeout(() => setCopiedAll(false), 1600);
    });
  }, [draft, flashToast]);

  const handleCopyBlockLink = useCallback(
    (anchor: string) => {
      const target = documentFilePath ? `file://${encodeURI(documentFilePath)}#${anchor}` : `#${anchor}`;
      void navigator.clipboard?.writeText(target).then(() => {
        flashToast("已复制段落链接", 2000);
      });
    },
    [documentFilePath, flashToast]
  );

  // Track Changes (Revision Mode) controls
  const toggleRevisionMode = useCallback(() => {
    if (revisionBase === null) {
      if (mode === "preview") setMode(isMarkdown ? "rich" : "edit");
      setRevisionBase(draft);
      flashToast("已开启修订模式，后续修改将高亮追踪");
      return;
    }
    if (manualRevisions.length > 0) {
      setRevisionExitModal(true);
    } else {
      setRevisionBase(null);
    }
  }, [revisionBase, mode, isMarkdown, draft, manualRevisions.length, flashToast]);

  const resolveSingleRevision = useCallback(
    (change: ManualRevision, accept: boolean) => {
      if (revisionBase === null) return;
      if (accept) {
        if (revisionBase.slice(change.offset, change.offset + change.original.length) !== change.original) {
          flashToast("修订基准已变化，请核对最新修改");
          return;
        }
        setRevisionBase(
          replaceRevisionText(revisionBase, change.offset, change.original, change.replacement)
        );
      } else {
        if (draft.slice(change.draftOffset, change.draftOffset + change.replacement.length) !== change.replacement) {
          flashToast("正文已变化，请核对最新修改");
          return;
        }
        const restored = replaceRevisionText(
          draft,
          change.draftOffset,
          change.replacement,
          change.original
        );
        commitChange(restored, true);
      }
    },
    [revisionBase, draft, commitChange, flashToast]
  );

  const acceptAllRevisions = useCallback(() => {
    if (revisionBase === null) return;
    setRevisionBase(draft);
    flashToast("已接受全部修订");
  }, [revisionBase, draft, flashToast]);

  const rejectAllRevisions = useCallback(() => {
    if (revisionBase === null) return;
    commitChange(revisionBase, true);
    flashToast("已还原全部修订为起点内容");
  }, [revisionBase, commitChange, flashToast]);

  const handleExport = useCallback(
    async (format: MarkdownExportFormat) => {
      if (exporting) return;
      setExporting(true);
      try {
        const { exportMarkdownToFile } = await import("./markdown/export.js");
        const res = await exportMarkdownToFile(documentTitle, format === "markdown" ? draft : body, format, {
          documentFilePath,
          projectRoot,
        });
        if (res.canceled) return;
        if (res.ok) {
          const labelMap: Record<MarkdownExportFormat, string> = {
            html: "HTML",
            docx: "Word (.docx)",
            pdf: "PDF",
            markdown: "Markdown",
            print: "打印",
          };
          flashToast(format === "print" ? "已打开打印窗口" : `已导出 ${labelMap[format]}`);
        } else if (res.error) {
          flashToast(`导出失败：${res.error}`, 4000);
        }
      } catch (error) {
        flashToast(`导出失败：${error instanceof Error ? error.message : String(error)}`, 4000);
      } finally {
        setExporting(false);
      }
    },
    [documentTitle, draft, body, exporting, documentFilePath, projectRoot, flashToast]
  );

  function changeSource(text: string, forceHistory = false) {
    commitChange(applyTextareaChange(draft, text), forceHistory);
  }

  function focusSelection(start: number, end: number) {
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(start, end);
    });
  }

  function applyWrap(prefix: string, suffix: string, fallback: string) {
    const el = textareaRef.current;
    if (!el) return;
    const text = el.value;
    const start = el.selectionStart;
    const end = el.selectionEnd;
    const selected = text.slice(start, end);
    const body = selected || fallback;
    const next = text.slice(0, start) + prefix + body + suffix + text.slice(end);
    changeSource(next, true);
    focusSelection(start + prefix.length, start + prefix.length + body.length);
  }

  function applyLinePrefix(prefix: string) {
    const el = textareaRef.current;
    if (!el) return;
    const text = el.value;
    const start = el.selectionStart;
    const end = el.selectionEnd;
    const lineStart = text.lastIndexOf("\n", start - 1) + 1;
    const lineEndIdx = text.indexOf("\n", end);
    const lineEnd = lineEndIdx === -1 ? text.length : lineEndIdx;
    const block = text.slice(lineStart, lineEnd);
    const transformed = block
      .split("\n")
      .map((line) => (line.startsWith(prefix) ? line.slice(prefix.length) : `${prefix}${line}`))
      .join("\n");
    const next = text.slice(0, lineStart) + transformed + text.slice(lineEnd);
    changeSource(next, true);
    focusSelection(lineStart, lineStart + transformed.length);
  }

  function insertSnippet(snippet: string) {
    const el = textareaRef.current;
    if (!el) return;
    const text = el.value;
    const start = el.selectionStart;
    const end = el.selectionEnd;
    const needLeadingNewline = start > 0 && text[start - 1] !== "\n" ? "\n" : "";
    const inserted = `${needLeadingNewline}${snippet}`;
    const next = text.slice(0, start) + inserted + text.slice(end);
    changeSource(next, true);
    focusSelection(start + inserted.length, start + inserted.length);
  }

  function handleInsertPickedAttachments(items: PickedAttachmentItem[]) {
    if (items.length === 0) return;
    const snippet = formatPickedAttachmentsAsMarkdown(items, documentFilePath, projectRoot);
    if (mode === "rich" && richRef.current) {
      richRef.current.insertMarkdown(snippet);
    } else {
      insertSnippet(snippet);
    }
    flashToast(
      items.length === 1
        ? `已插入附件：${items[0].label}`
        : `已插入 ${items.length} 份附件`
    );
  }

  function handleSourceImageUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    if (file.size > 10_000_000) {
      flashToast("图片超过 10 MB 限制");
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result !== "string") return;
      const dataUrl = reader.result;
      const alt = file.name.replace(/\.[^.]+$/, "");
      if (projectRoot && window.veloom?.files?.saveImageAsset) {
        void window.veloom.files
          .saveImageAsset({
            projectRoot,
            fileName: file.name || "image.png",
            mimeType: file.type || "image/png",
            dataBase64: dataUrl,
            documentPath: documentFilePath ?? null,
          })
          .then((saved) => {
            insertSnippet(`![${alt}](${saved.markdownPath})\n`);
            flashToast(`图片已保存至 ${saved.relativePath}`);
          })
          .catch(() => {
            insertSnippet(`![${alt}](${dataUrl})\n`);
          });
        return;
      }
      insertSnippet(`![${alt}](${dataUrl})\n`);
    };
    reader.readAsDataURL(file);
  }

  function jumpToOffset(offset: number, length = 0, content = draft) {
    if (mode === "preview") {
      setMode("edit");
    }
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      const before = content.slice(0, offset).replace(/\r\n?/g, "\n");
      const match = content.slice(offset, offset + length).replace(/\r\n?/g, "\n");
      el.setSelectionRange(before.length, before.length + match.length);
      const lineNum = before.split("\n").length;
      el.scrollTop = Math.max(0, (lineNum - 4) * 22);
    });
  }

  function jumpToHeading(index: number, item: HeadingItem) {
    if (mode === "rich") {
      richRef.current?.scrollToHeading(index, item.text);
      return;
    }
    if (mode === "preview") {
      const root = previewRef.current;
      if (!root) return;
      const nodes = Array.from(root.querySelectorAll<HTMLElement>("h1,h2,h3,h4,h5,h6"));
      const target =
        nodes[index] && nodes[index].textContent?.trim() === item.text
          ? nodes[index]
          : nodes.find((el) => el.textContent?.trim() === item.text) ?? nodes[index];
      if (!target) return;
      target.scrollIntoView({ behavior: "smooth", block: "center" });
      target.tabIndex = -1;
      target.focus({ preventScroll: true });
      target.classList.remove("vl-heading-flash");
      void target.offsetWidth;
      target.classList.add("vl-heading-flash");
      setTimeout(() => target.classList.remove("vl-heading-flash"), 1400);
      return;
    }
    jumpToOffset(item.offset, item.text.length + item.level + 1);
  }

  function jumpMatch(delta: number) {
    if (matchOffsets.length === 0) return;
    const nextIdx = (activeMatchIdx + delta + matchOffsets.length) % matchOffsets.length;
    setActiveMatchIdx(nextIdx);
    jumpToOffset(matchOffsets[nextIdx], findQuery.length);
  }

  function handleReplaceCurrent() {
    if (!findQuery || matchOffsets.length === 0) return;
    const idx = matchOffsets[activeMatchIdx] ?? matchOffsets[0];
    const next = draft.slice(0, idx) + replaceQuery + draft.slice(idx + findQuery.length);
    commitChange(next, true);
    jumpToOffset(idx, replaceQuery.length, next);
  }

  function handleReplaceAll() {
    if (!findQuery || matchOffsets.length === 0) return;
    const escaped = findQuery.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const next = draft.replace(new RegExp(escaped, "gi"), replaceQuery);
    commitChange(next, true);
  }

  function handleEditorKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.key.toLowerCase() === "s") {
      e.preventDefault();
      void handleSave();
      return;
    }
    if (mod && e.key.toLowerCase() === "f") {
      e.preventDefault();
      setShowFind(true);
      return;
    }
    if (mod && e.key.toLowerCase() === "z" && !e.shiftKey) {
      e.preventDefault();
      handleUndo();
      return;
    }
    if (mod && ((e.key.toLowerCase() === "z" && e.shiftKey) || e.key.toLowerCase() === "y")) {
      e.preventDefault();
      handleRedo();
      return;
    }
    if (isMarkdown && mod && e.key.toLowerCase() === "b") {
      e.preventDefault();
      applyWrap("**", "**", "加粗文本");
      return;
    }
    if (isMarkdown && mod && e.key.toLowerCase() === "i") {
      e.preventDefault();
      applyWrap("*", "*", "斜体文本");
      return;
    }
    if (isMarkdown && mod && e.key.toLowerCase() === "u") {
      e.preventDefault();
      applyWrap("<u>", "</u>", "下划线文本");
      return;
    }
    if (isMarkdown && mod && e.key.toLowerCase() === "e") {
      e.preventDefault();
      applyWrap("`", "`", "code");
      return;
    }
    if (e.key === "Tab") {
      e.preventDefault();
      const el = e.currentTarget;
      const start = el.selectionStart;
      const end = el.selectionEnd;
      const next = el.value.slice(0, start) + "  " + el.value.slice(end);
      changeSource(next);
      focusSelection(start + 2, start + 2);
    }
  }

  function handleEditorSelect() {
    const el = textareaRef.current;
    if (!el) return;
    const selected = el.value.slice(el.selectionStart, el.selectionEnd);
    updateSelection(selected);
  }

  function currentPreviewSelection(fallback = "") {
    const selected = window.getSelection();
    if (!selected?.rangeCount || selected.isCollapsed) return fallback;
    const preview = previewRef.current;
    if (!preview?.contains(selected.anchorNode) || !preview.contains(selected.focusNode)) return "";
    return selected.toString().trim();
  }

  function syncPreviewSelection() {
    updateSelection(currentPreviewSelection());
  }

  const lineCount = useMemo(() => (body ? body.split("\n").length : 0), [body]);
  const readingMinutes = useMemo(() => estimateReadingMinutes(body), [body]);
  const isSourceEditing = mode === "edit" || mode === "split";
  const isRichMode = isMarkdown && mode === "rich";
  const revisionActive = revisionBase !== null;

  return (
    <div className={`mde-root ${compact ? "compact" : ""}`} onKeyDownCapture={(event) => {
      if (!event.nativeEvent.isComposing && event.currentTarget.getClientRects().length &&
        (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        event.stopPropagation();
        void handleSave();
      }
    }}>
      <header className="editor-header" aria-label="文档工具栏">
        <div className="editor-header-start">
          {mode !== "preview" ? (
            <button
              type="button"
              className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
              title="返回阅读"
              aria-label="返回阅读"
              onClick={() => setMode("preview")}
            >
              <ArrowLeft size={15} />
            </button>
          ) : onBack ? (
            <button
              type="button"
              className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
              title={backLabel}
              aria-label={backLabel}
              onClick={onBack}
            >
              <ArrowLeft size={15} />
            </button>
          ) : null}
          <span className="vl-capsule-pill vl-capsule-identity editor-identity" title={documentTitle}>
            <FileText size={14} />
            <strong>{documentTitle}</strong>
            {dirty && <span className="dp-dirty-dot" title="有未保存修改">●</span>}
          </span>
        </div>
        {isRichMode && <div className="editor-rich-seat" ref={setToolbarHost} />}
        {isSourceEditing && <EditorToolStrip label="更多源码格式" priority={SOURCE_TOOL_PRIORITY}>
          <button
            type="button"
            data-tool-id="undo"
            className="mde-fmt-btn"
            disabled={past.length === 0}
            title="撤销 (Cmd+Z)"
            onClick={handleUndo}
          >
            <Undo2 size={13} />
          </button>
          <button
            type="button"
            data-tool-id="redo"
            className="mde-fmt-btn"
            disabled={future.length === 0}
            title="重做 (Cmd+Shift+Z)"
            onClick={handleRedo}
          >
            <Redo2 size={13} />
          </button>

          {isMarkdown && (
            <>
              <span className="mde-fmt-sep" />
              <button type="button" data-tool-id="h1" className="mde-fmt-btn" title="一级标题" onClick={() => applyLinePrefix("# ")}>
                <Heading1 size={13} />
              </button>
              <button type="button" data-tool-id="h2" className="mde-fmt-btn" title="二级标题" onClick={() => applyLinePrefix("## ")}>
                <Heading2 size={13} />
              </button>
              <button type="button" data-tool-id="h3" className="mde-fmt-btn" title="三级标题" onClick={() => applyLinePrefix("### ")}>
                <Heading3 size={13} />
              </button>

              <span className="mde-fmt-sep" />
              <button
                type="button"
                data-tool-id="bold"
                className="mde-fmt-btn"
                title="粗体 (Cmd+B)"
                onClick={() => applyWrap("**", "**", "加粗文本")}
              >
                <Bold size={13} />
              </button>
              <button
                type="button"
                data-tool-id="italic"
                className="mde-fmt-btn"
                title="斜体 (Cmd+I)"
                onClick={() => applyWrap("*", "*", "斜体文本")}
              >
                <Italic size={13} />
              </button>
              <button
                type="button"
                data-tool-id="underline"
                className="mde-fmt-btn"
                title="下划线 (Cmd+U)"
                onClick={() => applyWrap("<u>", "</u>", "下划线文本")}
              >
                <Underline size={13} />
              </button>
              <button
                type="button"
                data-tool-id="strike"
                className="mde-fmt-btn"
                title="删除线"
                onClick={() => applyWrap("~~", "~~", "删除文本")}
              >
                <Strikethrough size={13} />
              </button>
              <button
                type="button"
                data-tool-id="highlight"
                className="mde-fmt-btn"
                title="文字高亮"
                onClick={() => applyWrap("==", "==", "重点高亮")}
              >
                <Highlighter size={13} />
              </button>
              <button
                type="button"
                data-tool-id="code"
                className="mde-fmt-btn"
                title="行内代码 (Cmd+E)"
                onClick={() => applyWrap("`", "`", "code")}
              >
                <Code size={13} />
              </button>

              <span className="mde-fmt-sep" />
              <button
                type="button"
                data-tool-id="align"
                className="mde-fmt-btn"
                title="居中对齐块"
                onClick={() => applyWrap('<div style="text-align: center">\n\n', "\n\n</div>", "居中内容")}
              >
                <AlignCenter size={13} />
              </button>
              <button type="button" data-tool-id="list" className="mde-fmt-btn" title="无序列表" onClick={() => applyLinePrefix("- ")}>
                <List size={13} />
              </button>
              <button type="button" data-tool-id="list-ordered" className="mde-fmt-btn" title="有序列表" onClick={() => applyLinePrefix("1. ")}>
                <ListOrdered size={13} />
              </button>
              <button
                type="button"
                data-tool-id="check"
                className="mde-fmt-btn"
                title="待办清单"
                onClick={() => applyLinePrefix("- [ ] ")}
              >
                <CheckSquare size={13} />
              </button>
              <button type="button" data-tool-id="quote" className="mde-fmt-btn" title="引用" onClick={() => applyLinePrefix("> ")}>
                <Quote size={13} />
              </button>
              <button
                type="button"
                data-tool-id="codeblock"
                className="mde-fmt-btn"
                title="代码块"
                onClick={() => insertSnippet("```\n\n```\n")}
              >
                <Code2 size={13} />
              </button>
              <button
                type="button"
                data-tool-id="table"
                className="mde-fmt-btn"
                title="插入表格"
                onClick={() => insertSnippet("| 列 1 | 列 2 | 列 3 |\n| :--- | :--- | :--- |\n| 内容 | 内容 | 内容 |\n")}
              >
                <Table2 size={13} />
              </button>
              <button
                type="button"
                data-tool-id="link"
                className="mde-fmt-btn"
                title="插入链接"
                onClick={() => applyWrap("[", "](https://)", "链接文字")}
              >
                <Link2 size={13} />
              </button>
              <button
                type="button"
                data-tool-id="attachment"
                className="mde-fmt-btn"
                title="插入附件 / 参考文件（项目内分类搜索或系统文件浏览）"
                onClick={() => setShowAttachmentPicker(true)}
              >
                <Paperclip size={13} />
              </button>
              <button
                type="button"
                data-tool-id="image"
                className="mde-fmt-btn"
                title="插入本地图片"
                onClick={() => fileImageInputRef.current?.click()}
              >
                <ImagePlus size={13} />
              </button>
              <button
                type="button"
                data-tool-id="hr"
                className="mde-fmt-btn"
                title="分隔线"
                onClick={() => insertSnippet("---\n")}
              >
                <Minus size={13} />
              </button>

            </>
          )}
        </EditorToolStrip>}
        <div className="editor-header-actions">
          {effectiveAiStatus && (
            <DocumentAiStatusCapsule
              status={effectiveAiStatus}
              inToolbar
              next={browsedAi}
              onBrowseChanges={handleBrowseAiChanges}
              onOpenReply={onOpenInlineAiReply}
            />
          )}
          {(() => {
            const exportSubmenu: ToolbarActionItem[] = isMarkdown
              ? ([
                  ["docx", "导出 Word"],
                  ["pdf", "导出 PDF"],
                  ["html", "导出 HTML"],
                  ["markdown", "另存 Markdown"],
                  ["print", "打印文档"],
                ] as const).map(([format, label]) => ({
                  id: `export-${format}`,
                  label,
                  icon: format === "print" ? <Printer size={14} /> : <Download size={14} />,
                  disabled: exporting,
                  onSelect: () => void handleExport(format),
                }))
              : [];

            const headerItems: ToolbarActionItem[] = [
              ...(onCreateFromDocument
                ? [
                    {
                      id: "create-from-doc",
                      label: "以此创作",
                      icon: <Wand2 size={14} />,
                      display: "pill" as const,
                      priority: 10,
                      menuOnly: mode !== "preview",
                      onSelect: () => {
                        void (async () => {
                          if (dirty) await handleSave();
                          onCreateFromDocument();
                        })();
                      },
                    },
                  ]
                : []),
              ...(onAskHere
                ? [
                    {
                      id: "ask-here",
                      label: "在此询问",
                      icon: <Sparkles size={14} />,
                      display: "pill" as const,
                      priority: 15,
                      menuOnly: mode !== "preview",
                      onSelect: () => onAskHere(mode === "preview" ? currentPreviewSelection(selectedText) : selectedText),
                    },
                  ]
                : []),
              ...(isMarkdown
                ? [
                    {
                      id: "outline",
                      label: "标题大纲",
                      icon: <ListTree size={15} />,
                      display: "icon" as const,
                      priority: 20,
                      menuOnly: mode !== "preview",
                      active: showOutline,
                      activeHint: "标题大纲已打开",
                      onSelect: () => setShowOutline(!showOutline),
                    },
                  ]
                : []),
              ...(isMarkdown && mode !== "rich" && mode !== "preview"
                ? [
                    {
                      id: "mode-rich",
                      label: "可视化编辑",
                      icon: <Edit3 size={14} />,
                      menuOnly: true,
                      disabled: recoveryPending,
                      onSelect: () => setMode("rich"),
                    },
                  ]
                : []),
              ...(mode !== "edit"
                ? [
                    {
                      id: "mode-source",
                      label: "源码编辑",
                      icon: <Code2 size={14} />,
                      menuOnly: true,
                      disabled: recoveryPending,
                      onSelect: () => setMode("edit"),
                    },
                  ]
                : []),
              ...(isMarkdown && mode !== "split"
                ? [
                    {
                      id: "mode-split",
                      label: "分栏预览",
                      icon: <Columns2 size={14} />,
                      menuOnly: true,
                      disabled: recoveryPending,
                      onSelect: () => setMode("split"),
                    },
                  ]
                : []),
              {
                id: "find",
                label: "查找与替换",
                icon: <Search size={14} />,
                menuOnly: true,
                disabled: recoveryPending,
                active: showFind,
                activeHint: "查找栏已打开",
                onSelect: () => {
                  if (mode === "preview") setMode(isMarkdown ? "rich" : "edit");
                  setShowFind(!showFind);
                },
              },
              ...(isMarkdown
                ? [
                    {
                      id: "revision",
                      label: revisionActive ? "管理修订" : "开启修订",
                      icon: <FileDiff size={14} />,
                      menuOnly: true,
                      disabled: recoveryPending,
                      active: revisionActive,
                      activeHint: "修订模式已开启",
                      onSelect: toggleRevisionMode,
                    },
                  ]
                : []),
              {
                id: "copy-all",
                label: copiedAll ? "已复制全文" : "复制全文",
                icon: copiedAll ? <Check size={14} /> : <Copy size={14} />,
                menuOnly: true,
                dividerBefore: true,
                onSelect: handleCopyMarkdown,
              },
              ...(exportSubmenu.length > 0
                ? [
                    {
                      id: "export",
                      label: "导出与打印",
                      icon: <Download size={14} />,
                      menuOnly: true,
                      submenu: exportSubmenu,
                    },
                  ]
                : []),
            ];

            const primaryButton = (
              <>
                {mode === "preview" && (
                  <button
                    type="button"
                    className="vl-capsule-pill vl-capsule-primary"
                    disabled={recoveryPending}
                    title="编辑"
                    onClick={() => setMode(isMarkdown ? "rich" : "edit")}
                  >
                    <Edit3 size={14} />
                    <span>编辑</span>
                  </button>
                )}
                {(mode !== "preview" || dirty) && (
                  <button
                    type="button"
                    className="vl-capsule-pill vl-capsule-primary"
                    disabled={!dirty || saving}
                    title="保存 (Cmd+S)"
                    onClick={() => void handleSave()}
                  >
                    <Save size={14} />
                    <span>{saving ? "保存中…" : savedTip ? "已保存" : "保存"}</span>
                  </button>
                )}
              </>
            );

            return (
              <ResponsiveToolbarActions
                items={headerItems}
                primary={primaryButton}
                menuLabel="更多文档操作"
                extraMenuChildren={fileActions}
              />
            );
          })()}
        </div>
      </header>
                    <input
                ref={fileImageInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp,image/gif,image/bmp"
                style={{ display: "none" }}
                onChange={handleSourceImageUpload}
              />
      {toastText && <div role="status" className="editor-notice">{toastText}</div>}
      {recovery.error && <div role="alert" className="disk-conflict-banner">本地草稿空间不足，请保存文件以保留修改。</div>}

      {/* Auto-Recovered Unsaved Local Draft Banner */}
      {recoverableDraft && (
        <div className="vl-draft-recovery-banner">
          <span>
            检测到上次未保存的本地草稿（{new Date(recoverableDraft.savedAt).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })}）
          </span>
          <div style={{ display: "flex", gap: 6 }}>
            <button
              type="button"
              className="btn-primary mm-tool-btn"
              onClick={() => {
                const restoredMode = isMarkdown ? recoverableDraft.mode ?? "edit" : "edit";
                commitChange(recoverableDraft.content, true, restoredMode);
                setMode(restoredMode);
                flashToast("已恢复未保存草稿");
              }}
            >
              <RotateCcw size={11} />
              <span>恢复草稿</span>
            </button>
            <button
              type="button"
              className="btn-ghost mm-tool-btn"
              onClick={() => {
                recovery.forget(recoverableDraft.content);
              }}
            >
              忽略
            </button>
          </div>
        </div>
      )}

      {/* Track Changes + Inline AI Draft Review Layer */}
      {(revisionActive || aiDrafts.length > 0) && (
        <RevisionReviewLayer
          hostRef={bodyHostRef}
          body={draft}
          revisionActive={revisionActive}
          revisions={manualRevisions}
          onResolve={resolveSingleRevision}
          onAcceptAll={acceptAllRevisions}
          onRejectAll={rejectAllRevisions}
          onExitRevision={toggleRevisionMode}
          aiDrafts={aiDrafts}
          browseAiSignal={browseAiSignal}
          hideAiBanner={Boolean(effectiveAiStatus)}
          onAcceptAiDraft={async (aiDraft) => {
            try {
              const nextContent = applyTextReplacement(draft, aiDraft.originalText, aiDraft.replacement);
              if (onAcceptAiDraft) await onAcceptAiDraft(aiDraft, nextContent);
              commitChange(nextContent, true);
              flashToast("已采纳 AI 修订并写回文件");
            } catch (error) {
              flashToast(error instanceof Error ? error.message : String(error));
            }
          }}
          onRejectAiDraft={async (draftId) => {
            try {
              if (onRejectAiDraft) await onRejectAiDraft(draftId);
              flashToast("已拒绝该条 AI 修订");
            } catch (error) {
              flashToast(error instanceof Error ? error.message : String(error));
            }
          }}
          onRefineAiDraft={onRefineAiDraft}
        />
      )}

      {/* Source Find & Replace Bar (Rich mode uses MDXEditor's built-in visual search bar) */}
      {showFind && !isRichMode && (
        <div className="mde-find-bar">
          <div className="mde-find-row">
            <input
              className="text-input mm-input"
              style={{ flex: 1 }}
              placeholder="查找内容…"
              value={findQuery}
              onChange={(e) => setFindQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") jumpMatch(e.shiftKey ? -1 : 1);
                if (e.key === "Escape") setShowFind(false);
              }}
              autoFocus
            />
            <span className="mde-find-count">
              {findQuery
                ? matchOffsets.length > 0
                  ? `${activeMatchIdx + 1} / ${matchOffsets.length}`
                  : "0 / 0"
                : ""}
            </span>
            <button
              type="button"
              className="icon-btn-sm"
              disabled={matchOffsets.length === 0}
              onClick={() => jumpMatch(-1)}
              title="上一个"
            >
              <ChevronUp size={13} />
            </button>
            <button
              type="button"
              className="icon-btn-sm"
              disabled={matchOffsets.length === 0}
              onClick={() => jumpMatch(1)}
              title="下一个"
            >
              <ChevronDown size={13} />
            </button>
            <button type="button" className="icon-btn-sm" onClick={() => setShowFind(false)} title="关闭">
              <X size={13} />
            </button>
          </div>
          <div className="mde-find-row">
            <input
              className="text-input mm-input"
              style={{ flex: 1 }}
              placeholder="替换为…"
              value={replaceQuery}
              onChange={(e) => setReplaceQuery(e.target.value)}
            />
            <button
              type="button"
              className="btn-ghost mm-tool-btn"
              disabled={!findQuery || matchOffsets.length === 0}
              onClick={handleReplaceCurrent}
            >
              <Replace size={11} />
              <span>替换</span>
            </button>
            <button
              type="button"
              className="btn-ghost mm-tool-btn"
              disabled={!findQuery || matchOffsets.length === 0}
              onClick={handleReplaceAll}
            >
              <span>全部</span>
            </button>
          </div>
        </div>
      )}

      {/* Main Editor + Optional Outline + Split Preview */}
      <div
        ref={bodyHostRef}
        className={`mde-body mode-${mode} ${showOutline ? "with-outline" : ""} ${revisionActive ? "in-revision" : ""}`}
      >
        {showOutline && (
          <aside className="mde-outline">
            <div className="mde-outline-title">标题大纲 ({headings.length})</div>
            {headings.length === 0 ? (
              <div className="sched-hint" style={{ padding: "6px 8px" }}>
                暂无 Markdown 标题
              </div>
            ) : (
              <div className="mde-outline-list">
                {headings.map((h, i) => (
                  <button
                    type="button"
                    key={`${h.line}-${i}`}
                    className="mde-outline-item"
                    style={{ paddingLeft: `${8 + Math.max(0, h.level - minHeadingLevel) * 10}px` }}
                    onClick={() => jumpToHeading(i, h)}
                    title={`第 ${h.line} 行`}
                  >
                    {h.text}
                  </button>
                ))}
              </div>
            )}
          </aside>
        )}

        {isRichMode && (
          <RichMarkdownSurface
            ref={richRef}
            value={body}
            documentTitle={documentTitle}
            toolbarHost={toolbarHost}
            onAskHere={onAskHere}
            inlineAiStatus={effectiveAiStatus}
            onBrowseAiChanges={handleBrowseAiChanges}
            onOpenInlineAiReply={onOpenInlineAiReply}
            documentFilePath={documentFilePath}
            projectRoot={projectRoot}
            compact={compact}
            placeholder={placeholder}
            showFind={showFind}
            onCloseFind={() => setShowFind(false)}
            onChange={(next) => {
              const separator = header && next && !header.endsWith("\n") ? (header.includes("\r\n") ? "\r\n" : "\n") : "";
              commitChange(header + separator + next, false);
            }}
            onSaveShortcut={() => void handleSave()}
            onOpenFindShortcut={() => setShowFind(true)}
            onSelectionChange={updateSelection}
            onAskAiForSelection={onAskAiForSelection}
            onCopyBlockLink={handleCopyBlockLink}
            onOpenAttachmentPicker={() => setShowAttachmentPicker(true)}
            onOpenLocalFile={onOpenLocalFile}
            onOpenWebUrl={onOpenWebUrl}
          />
        )}

        {(mode === "edit" || mode === "split") && (
          <textarea
            ref={textareaRef}
            className="mde-textarea"
            value={draft}
            placeholder={placeholder}
            spellCheck={false}
            onChange={(e) => changeSource(e.target.value)}
            onKeyDown={handleEditorKeyDown}
            onSelect={handleEditorSelect}
            onMouseUp={handleEditorSelect}
          />
        )}

        {(mode === "preview" || mode === "split") && (
          <div ref={previewRef} className="mde-preview" tabIndex={0} onMouseUp={syncPreviewSelection} onKeyUp={syncPreviewSelection}>
            {isMarkdown ? (
              <MarkdownView
                content={body || "（空文档）"}
                documentFilePath={documentFilePath}
                projectRoot={projectRoot}
                onOpenLocalFile={onOpenLocalFile}
                onOpenWebUrl={onOpenWebUrl}
              />
            ) : (
              <pre className="space-code-view">{draft}</pre>
            )}
          </div>
        )}
      </div>

      {/* Inline AI Anchor Selection Bar (in Preview / Source / Split; Rich mode has floating bar) */}
      {selectedText && (onAskAiForSelection || onAskHere) && !isRichMode && (
        <div className="selection-bar">
          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            已选中 {selectedText.length} 字
          </span>
          {onAskHere && <button type="button" className="btn-ghost mm-tool-btn" onMouseDown={(e) => e.preventDefault()}
            onClick={() => onAskHere(mode === "preview" ? currentPreviewSelection(selectedText) : selectedText)}><MessageCircle size={12} />在此询问</button>}
          {onAskAiForSelection && <button
            type="button"
            className="btn-primary mm-tool-btn"
            onClick={() => onAskAiForSelection(selectedText)}
          >
            <Sparkles size={12} />
            <span>定点让 AI 修改</span>
          </button>}
        </div>
      )}

      {/* Subtle Footer Status Bar */}
      <div className="mde-statusbar">
        <span>
          {lineCount} 行 · {body.length} 字
          {isMarkdown && readingMinutes > 0 ? ` · 约 ${readingMinutes} 分钟阅读` : ""}
        </span>
        <span>
          {revisionActive && manualRevisions.length > 0
            ? `${manualRevisions.length} 处修订待审 · `
            : ""}
          {dirty ? "● 未保存（Cmd+S 保存）" : "已与本地文件同步"}
        </span>
      </div>

      {/* Confirm Exit Revision Mode Modal */}
      <WorkspaceAttachmentPicker
        open={showAttachmentPicker}
        mode="insert"
        title="插入附件 / 参考文件"
        subtitle="项目内可按分类挑选或搜索；项目外点击右侧直接弹出系统文件浏览器"
        projectRoot={projectRoot}
        excludeFilePath={documentFilePath}
        onClose={() => setShowAttachmentPicker(false)}
        onPickItems={handleInsertPickedAttachments}
      />

      {revisionExitModal && (
        <div
          className="mm-modal-backdrop"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setRevisionExitModal(false);
          }}
        >
          <div className="mm-modal-box" role="dialog" aria-modal="true" aria-label="关闭修订模式">
            <div className="mm-modal-head">
              <span>关闭修订模式</span>
              <button
                type="button"
                className="icon-btn-sm"
                onClick={() => setRevisionExitModal(false)}
              >
                <X size={14} />
              </button>
            </div>
            <div className="mm-modal-body">
              当前仍有 <strong>{manualRevisions.length}</strong> 处尚未逐条处理的修订。关闭修订模式后，当前正文修改会保留在草稿中，仅清除修订标记。
            </div>
            <div className="mm-modal-foot">
              <button
                type="button"
                className="btn-ghost"
                onClick={() => setRevisionExitModal(false)}
              >
                继续审阅
              </button>
              <button
                type="button"
                className="btn-primary"
                onClick={() => {
                  setRevisionBase(null);
                  setRevisionExitModal(false);
                }}
              >
                保留修改并关闭
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
