import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlignCenter,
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
  Eye,
  FileCode2,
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
  Printer,
  Quote,
  Redo2,
  Replace,
  RotateCcw,
  Save,
  Search,
  Sparkles,
  Strikethrough,
  Table2,
  Underline,
  Undo2,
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

export type MarkdownEditorMode = "preview" | "rich" | "edit" | "split";

interface Props {
  value: string;
  documentTitle?: string;
  documentFilePath?: string;
  projectRoot?: string;
  isMarkdown?: boolean;
  compact?: boolean;
  initialMode?: MarkdownEditorMode;
  placeholder?: string;
  onSave: (nextContent: string) => Promise<void>;
  onDirtyChange?: (dirty: boolean) => void;
  onSelectionChange?: (selectedText: string) => void;
  onAskAiForSelection?: (selectedText: string, instruction?: string) => void;
  onOpenLocalFile?: (filePath: string) => void;
  onOpenWebUrl?: (url: string) => void;
  aiDrafts?: CanvasDraftRecord[];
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

interface StoredDraft {
  content: string;
  savedAt: number;
}

function draftStorageKey(filePath?: string): string | null {
  return filePath ? `veloom:md-draft:${filePath}` : null;
}

function readStoredDraft(filePath?: string): StoredDraft | null {
  const key = draftStorageKey(filePath);
  if (!key) return null;
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredDraft>;
    if (typeof parsed.content === "string" && typeof parsed.savedAt === "number") {
      return { content: parsed.content, savedAt: parsed.savedAt };
    }
  } catch {
    // ignore
  }
  return null;
}

function writeStoredDraft(filePath: string | undefined, content: string): void {
  const key = draftStorageKey(filePath);
  if (!key) return;
  try {
    window.localStorage.setItem(key, JSON.stringify({ content, savedAt: Date.now() }));
  } catch {
    // ignore quota errors
  }
}

function clearStoredDraft(filePath?: string): void {
  const key = draftStorageKey(filePath);
  if (!key) return;
  try {
    window.localStorage.removeItem(key);
  } catch {
    // ignore
  }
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

function resolveMode(
  requested: MarkdownEditorMode,
  isMarkdown: boolean,
  compact: boolean
): MarkdownEditorMode {
  if (!isMarkdown) {
    return requested === "preview" ? "preview" : "edit";
  }
  if (compact && requested === "split") return "rich";
  return requested;
}

function estimateReadingMinutes(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  const cjk = (trimmed.match(/[\u4e00-\u9fff]/g) ?? []).length;
  const words = (trimmed.replace(/[\u4e00-\u9fff]/g, " ").match(/[A-Za-z0-9_]+/g) ?? []).length;
  return Math.max(1, Math.ceil((cjk + words) / 350));
}

export function MarkdownEditor({
  value,
  documentTitle = "未命名文档",
  documentFilePath,
  projectRoot,
  isMarkdown = true,
  compact = false,
  initialMode = "preview",
  placeholder = "开始编写 Markdown 内容…",
  onSave,
  onDirtyChange,
  onSelectionChange,
  onAskAiForSelection,
  onOpenLocalFile,
  onOpenWebUrl,
  aiDrafts = [],
  onAcceptAiDraft,
  onRejectAiDraft,
  onRefineAiDraft,
}: Props) {
  const [mode, setMode] = useState<MarkdownEditorMode>(() =>
    resolveMode(initialMode, isMarkdown, compact)
  );
  const [draft, setDraft] = useState(value);
  const [past, setPast] = useState<string[]>([]);
  const [future, setFuture] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [savedTip, setSavedTip] = useState(false);
  const [copiedAll, setCopiedAll] = useState(false);
  const [selectedText, setSelectedText] = useState("");

  // Auto-recovered unsaved draft banner
  const [recoverableDraft, setRecoverableDraft] = useState<StoredDraft | null>(null);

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
  const [exportOpen, setExportOpen] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [toastText, setToastText] = useState<string | null>(null);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const previewRef = useRef<HTMLDivElement | null>(null);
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

  // Sync external file updates cleanly & detect recoverable draft
  useEffect(() => {
    setDraft(value);
    setPast([]);
    setFuture([]);
    setSelectedText("");
    setRevisionBase(null);
    setRevisionExitModal(false);

    const stored = readStoredDraft(documentFilePath);
    if (stored && stored.content !== value) {
      setRecoverableDraft(stored);
    } else {
      setRecoverableDraft(null);
    }
  }, [value, documentFilePath]);

  useEffect(() => {
    setMode(resolveMode(initialMode, isMarkdown, compact));
  }, [initialMode, isMarkdown, compact]);

  // Debounced auto-save draft to localStorage while dirty
  const dirty = draft !== value;
  useEffect(() => {
    if (!documentFilePath) return;
    if (!dirty) {
      clearStoredDraft(documentFilePath);
      return;
    }
    const timer = setTimeout(() => {
      writeStoredDraft(documentFilePath, draft);
    }, 350);
    return () => clearTimeout(timer);
  }, [documentFilePath, draft, dirty]);

  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  // Close export popover when clicking outside
  useEffect(() => {
    if (!exportOpen) return;
    const onDown = (e: MouseEvent) => {
      if ((e.target as HTMLElement | null)?.closest(".vl-md-export-wrap")) return;
      setExportOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [exportOpen]);

  const headings = useMemo(() => (isMarkdown ? extractHeadings(draft) : []), [draft, isMarkdown]);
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
    (next: string, forceHistory = false) => {
      if (next === draft) return;
      const now = Date.now();
      if (forceHistory || now - lastPushAtRef.current > 700) {
        setPast((p) => [...p.slice(-59), draft]);
        lastPushAtRef.current = now;
      }
      setFuture([]);
      setDraft(next);
    },
    [draft]
  );

  const handleUndo = useCallback(() => {
    if (past.length === 0) return;
    const prev = past[past.length - 1];
    setPast((p) => p.slice(0, -1));
    setFuture((f) => [draft, ...f.slice(0, 59)]);
    setDraft(prev);
  }, [past, draft]);

  const handleRedo = useCallback(() => {
    if (future.length === 0) return;
    const next = future[0];
    setFuture((f) => f.slice(1));
    setPast((p) => [...p.slice(-59), draft]);
    setDraft(next);
  }, [future, draft]);

  const handleSave = useCallback(async () => {
    if (!dirty || saving) return;
    setSaving(true);
    try {
      await onSave(draft);
      clearStoredDraft(documentFilePath);
      setRecoverableDraft(null);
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
  }, [dirty, saving, onSave, draft, documentFilePath, revisionBase, flashToast]);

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
      setExportOpen(false);
      if (exporting) return;
      setExporting(true);
      try {
        const { exportMarkdownToFile } = await import("./markdown/export.js");
        const res = await exportMarkdownToFile(documentTitle, draft, format, {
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
    [documentTitle, draft, exporting, documentFilePath, projectRoot, flashToast]
  );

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
    const start = el.selectionStart;
    const end = el.selectionEnd;
    const selected = draft.slice(start, end);
    const body = selected || fallback;
    const next = draft.slice(0, start) + prefix + body + suffix + draft.slice(end);
    commitChange(next, true);
    focusSelection(start + prefix.length, start + prefix.length + body.length);
  }

  function applyLinePrefix(prefix: string) {
    const el = textareaRef.current;
    if (!el) return;
    const start = el.selectionStart;
    const end = el.selectionEnd;
    const lineStart = draft.lastIndexOf("\n", start - 1) + 1;
    const lineEndIdx = draft.indexOf("\n", end);
    const lineEnd = lineEndIdx === -1 ? draft.length : lineEndIdx;
    const block = draft.slice(lineStart, lineEnd);
    const transformed = block
      .split("\n")
      .map((line) => (line.startsWith(prefix) ? line.slice(prefix.length) : `${prefix}${line}`))
      .join("\n");
    const next = draft.slice(0, lineStart) + transformed + draft.slice(lineEnd);
    commitChange(next, true);
    focusSelection(lineStart, lineStart + transformed.length);
  }

  function insertSnippet(snippet: string) {
    const el = textareaRef.current;
    if (!el) return;
    const start = el.selectionStart;
    const end = el.selectionEnd;
    const needLeadingNewline = start > 0 && draft[start - 1] !== "\n" ? "\n" : "";
    const inserted = `${needLeadingNewline}${snippet}`;
    const next = draft.slice(0, start) + inserted + draft.slice(end);
    commitChange(next, true);
    focusSelection(start + inserted.length, start + inserted.length);
  }

  function handleSourceImageUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    if (file.size > 8_000_000) {
      flashToast("图片超过 8 MB 限制");
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") {
        const alt = file.name.replace(/\.[^.]+$/, "");
        insertSnippet(`![${alt}](${reader.result})\n`);
      }
    };
    reader.readAsDataURL(file);
  }

  function jumpToOffset(offset: number, length = 0) {
    if (mode === "preview") {
      setMode("edit");
    }
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(offset, offset + length);
      const lineNum = draft.slice(0, offset).split("\n").length;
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
    jumpToOffset(idx, replaceQuery.length);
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
      const next = draft.slice(0, start) + "  " + draft.slice(end);
      commitChange(next, false);
      focusSelection(start + 2, start + 2);
    }
  }

  function handleEditorSelect() {
    const el = textareaRef.current;
    if (!el) return;
    const selected = el.value.slice(el.selectionStart, el.selectionEnd);
    updateSelection(selected);
  }

  function handlePreviewMouseUp() {
    const selected = window.getSelection()?.toString() ?? "";
    updateSelection(selected);
  }

  const lineCount = useMemo(() => (draft ? draft.split("\n").length : 0), [draft]);
  const readingMinutes = useMemo(() => estimateReadingMinutes(draft), [draft]);
  const isSourceEditing = mode === "edit" || mode === "split";
  const isRichMode = isMarkdown && mode === "rich";
  const revisionActive = revisionBase !== null;

  return (
    <div className={`mde-root ${compact ? "compact" : ""}`}>
      {/* Mode & Action Toolbar */}
      <div className="mde-toolbar">
        <div className="mde-mode-group">
          <button
            type="button"
            className={`mde-mode-btn ${mode === "preview" ? "active" : ""}`}
            onClick={() => setMode("preview")}
            title="阅读预览"
          >
            <Eye size={12} />
            <span>阅读</span>
          </button>
          {isMarkdown && (
            <button
              type="button"
              className={`mde-mode-btn ${mode === "rich" ? "active" : ""}`}
              onClick={() => setMode("rich")}
              title="所见即所得富文本编辑"
            >
              <Edit3 size={12} />
              <span>可视化</span>
            </button>
          )}
          <button
            type="button"
            className={`mde-mode-btn ${mode === "edit" ? "active" : ""}`}
            onClick={() => setMode("edit")}
            title={isMarkdown ? "Markdown 源码编辑" : "源码编辑"}
          >
            <Code2 size={12} />
            <span>{isMarkdown ? "源码" : "编辑"}</span>
          </button>
          {!compact && isMarkdown && (
            <button
              type="button"
              className={`mde-mode-btn ${mode === "split" ? "active" : ""}`}
              onClick={() => setMode("split")}
              title="左右分栏（源码 + 实时预览）"
            >
              <Columns2 size={12} />
              <span>分栏</span>
            </button>
          )}
        </div>

        <div className="mde-toolbar-right">
          {toastText && <span className="vl-md-export-toast">{toastText}</span>}

          {isMarkdown && (
            <button
              type="button"
              className={`icon-btn-sm ${revisionActive ? "active" : ""}`}
              title={revisionActive ? "修订模式已开启（点击管理/关闭）" : "开启修订模式（追踪并逐条审阅改动）"}
              onClick={toggleRevisionMode}
            >
              <FileDiff size={13} />
            </button>
          )}

          {isMarkdown && (
            <button
              type="button"
              className={`icon-btn-sm ${showOutline ? "active" : ""}`}
              title="标题大纲"
              onClick={() => setShowOutline((v) => !v)}
            >
              <ListTree size={13} />
            </button>
          )}

          <button
            type="button"
            className={`icon-btn-sm ${showFind ? "active" : ""}`}
            title="查找与替换 (Cmd+F)"
            onClick={() => {
              if (mode === "preview") setMode(isMarkdown ? "rich" : "edit");
              setShowFind((v) => !v);
            }}
          >
            <Search size={13} />
          </button>

          <button
            type="button"
            className="icon-btn-sm"
            title={copiedAll ? "已复制全文" : "复制全文 Markdown"}
            onClick={handleCopyMarkdown}
          >
            {copiedAll ? <Check size={13} /> : <Copy size={13} />}
          </button>

          {isMarkdown && (
            <div className="vl-md-export-wrap">
              <button
                type="button"
                className={`icon-btn-sm ${exportOpen ? "active" : ""}`}
                title="导出与打印（Word / PDF / HTML / Markdown）"
                disabled={exporting}
                onClick={() => setExportOpen((v) => !v)}
              >
                <Download size={13} />
              </button>
              {exportOpen && (
                <div className="vl-rich-popover vl-md-export-menu">
                  <div className="vl-rich-menu-head">导出与打印</div>
                  <button
                    type="button"
                    className="vl-rich-menu-item"
                    onClick={() => void handleExport("docx")}
                  >
                    <FileText size={13} />
                    <span>导出 Word (.docx)</span>
                  </button>
                  <button
                    type="button"
                    className="vl-rich-menu-item"
                    onClick={() => void handleExport("pdf")}
                  >
                    <FileText size={13} />
                    <span>导出 PDF (.pdf)</span>
                  </button>
                  <button
                    type="button"
                    className="vl-rich-menu-item"
                    onClick={() => void handleExport("html")}
                  >
                    <FileCode2 size={13} />
                    <span>导出网页 (.html)</span>
                  </button>
                  <button
                    type="button"
                    className="vl-rich-menu-item"
                    onClick={() => void handleExport("markdown")}
                  >
                    <Code2 size={13} />
                    <span>另存 Markdown (.md)</span>
                  </button>
                  <div className="vl-rich-menu-sep" />
                  <button
                    type="button"
                    className="vl-rich-menu-item"
                    onClick={() => void handleExport("print")}
                  >
                    <Printer size={13} />
                    <span>打印文档…</span>
                  </button>
                </div>
              )}
            </div>
          )}

          <button
            type="button"
            className={dirty ? "btn-primary mm-tool-btn" : "btn-ghost mm-tool-btn"}
            disabled={!dirty || saving}
            onClick={() => void handleSave()}
            title="保存 (Cmd+S)"
          >
            <Save size={12} />
            <span>{saving ? "保存中…" : savedTip ? "已保存" : dirty ? "保存" : "已保存"}</span>
          </button>
        </div>
      </div>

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
                commitChange(recoverableDraft.content, true);
                setRecoverableDraft(null);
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
                clearStoredDraft(documentFilePath);
                setRecoverableDraft(null);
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

      {/* Formatting Toolbar (for Source / Split modes; Rich mode mounts its own MDXEditor toolbar) */}
      {isSourceEditing && (
        <div className="mde-format-bar">
          <button
            type="button"
            className="mde-fmt-btn"
            disabled={past.length === 0}
            title="撤销 (Cmd+Z)"
            onClick={handleUndo}
          >
            <Undo2 size={13} />
          </button>
          <button
            type="button"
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
              <button type="button" className="mde-fmt-btn" title="一级标题" onClick={() => applyLinePrefix("# ")}>
                <Heading1 size={13} />
              </button>
              <button type="button" className="mde-fmt-btn" title="二级标题" onClick={() => applyLinePrefix("## ")}>
                <Heading2 size={13} />
              </button>
              <button type="button" className="mde-fmt-btn" title="三级标题" onClick={() => applyLinePrefix("### ")}>
                <Heading3 size={13} />
              </button>

              <span className="mde-fmt-sep" />
              <button
                type="button"
                className="mde-fmt-btn"
                title="粗体 (Cmd+B)"
                onClick={() => applyWrap("**", "**", "加粗文本")}
              >
                <Bold size={13} />
              </button>
              <button
                type="button"
                className="mde-fmt-btn"
                title="斜体 (Cmd+I)"
                onClick={() => applyWrap("*", "*", "斜体文本")}
              >
                <Italic size={13} />
              </button>
              <button
                type="button"
                className="mde-fmt-btn"
                title="下划线 (Cmd+U)"
                onClick={() => applyWrap("<u>", "</u>", "下划线文本")}
              >
                <Underline size={13} />
              </button>
              <button
                type="button"
                className="mde-fmt-btn"
                title="删除线"
                onClick={() => applyWrap("~~", "~~", "删除文本")}
              >
                <Strikethrough size={13} />
              </button>
              <button
                type="button"
                className="mde-fmt-btn"
                title="文字高亮"
                onClick={() => applyWrap("==", "==", "重点高亮")}
              >
                <Highlighter size={13} />
              </button>
              <button
                type="button"
                className="mde-fmt-btn"
                title="行内代码 (Cmd+E)"
                onClick={() => applyWrap("`", "`", "code")}
              >
                <Code size={13} />
              </button>

              <span className="mde-fmt-sep" />
              <button
                type="button"
                className="mde-fmt-btn"
                title="居中对齐块"
                onClick={() => applyWrap('<div style="text-align: center">\n\n', "\n\n</div>", "居中内容")}
              >
                <AlignCenter size={13} />
              </button>
              <button type="button" className="mde-fmt-btn" title="无序列表" onClick={() => applyLinePrefix("- ")}>
                <List size={13} />
              </button>
              <button type="button" className="mde-fmt-btn" title="有序列表" onClick={() => applyLinePrefix("1. ")}>
                <ListOrdered size={13} />
              </button>
              <button
                type="button"
                className="mde-fmt-btn"
                title="待办清单"
                onClick={() => applyLinePrefix("- [ ] ")}
              >
                <CheckSquare size={13} />
              </button>
              <button type="button" className="mde-fmt-btn" title="引用" onClick={() => applyLinePrefix("> ")}>
                <Quote size={13} />
              </button>
              <button
                type="button"
                className="mde-fmt-btn"
                title="代码块"
                onClick={() => insertSnippet("```\n\n```\n")}
              >
                <Code2 size={13} />
              </button>
              <button
                type="button"
                className="mde-fmt-btn"
                title="插入表格"
                onClick={() => insertSnippet("| 列 1 | 列 2 | 列 3 |\n| :--- | :--- | :--- |\n| 内容 | 内容 | 内容 |\n")}
              >
                <Table2 size={13} />
              </button>
              <button
                type="button"
                className="mde-fmt-btn"
                title="插入链接"
                onClick={() => applyWrap("[", "](https://)", "链接文字")}
              >
                <Link2 size={13} />
              </button>
              <button
                type="button"
                className="mde-fmt-btn"
                title="插入本地图片"
                onClick={() => fileImageInputRef.current?.click()}
              >
                <ImagePlus size={13} />
              </button>
              <button
                type="button"
                className="mde-fmt-btn"
                title="分隔线"
                onClick={() => insertSnippet("---\n")}
              >
                <Minus size={13} />
              </button>
              <input
                ref={fileImageInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp,image/gif,image/bmp"
                style={{ display: "none" }}
                onChange={handleSourceImageUpload}
              />
            </>
          )}
        </div>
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
            value={draft}
            documentFilePath={documentFilePath}
            projectRoot={projectRoot}
            compact={compact}
            placeholder={placeholder}
            showFind={showFind}
            onCloseFind={() => setShowFind(false)}
            onChange={(next) => commitChange(next, false)}
            onSaveShortcut={() => void handleSave()}
            onOpenFindShortcut={() => setShowFind(true)}
            onSelectionChange={updateSelection}
            onAskAiForSelection={onAskAiForSelection}
            onCopyBlockLink={handleCopyBlockLink}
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
            onChange={(e) => commitChange(e.target.value, false)}
            onKeyDown={handleEditorKeyDown}
            onSelect={handleEditorSelect}
            onMouseUp={handleEditorSelect}
          />
        )}

        {(mode === "preview" || mode === "split") && (
          <div ref={previewRef} className="mde-preview" onMouseUp={handlePreviewMouseUp}>
            {isMarkdown ? (
              <MarkdownView
                content={draft || "（空文档，切换到「可视化」或「源码」开始编写）"}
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
      {selectedText && onAskAiForSelection && !isRichMode && (
        <div className="selection-bar">
          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            已选中 {selectedText.length} 字
          </span>
          <button
            type="button"
            className="btn-primary mm-tool-btn"
            onClick={() => onAskAiForSelection(selectedText)}
          >
            <Sparkles size={12} />
            <span>定点让 AI 修改</span>
          </button>
        </div>
      )}

      {/* Subtle Footer Status Bar */}
      <div className="mde-statusbar">
        <span>
          {lineCount} 行 · {draft.length} 字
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
