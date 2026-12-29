import type React from "react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { isImeComposing } from "../../app/ImeGuard.js";
import { useT } from "../../app/UseLocale.js";
import { tryGetVeloomClient } from "../../services/VeloomClient.js";
import {
  applyTextareaChange,
  type HeadingItem,
  type MarkdownEditorMode,
  readingPositions,
} from "./MarkdownEditorHelpers.js";
import type { RichMarkdownSurfaceHandle } from "./RichMarkdownSurface.js";

export function usePreviewReadingPosition(
  previewRef: React.RefObject<HTMLDivElement | null>,
  documentFilePath: string | undefined,
  compact: boolean,
  mode: MarkdownEditorMode
) {
  useLayoutEffect(() => {
    if ((mode !== "preview" && mode !== "split") || !documentFilePath) return;
    const pane = previewRef.current;
    if (!pane) return;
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
      if (readingPositions.size > 128) {
        readingPositions.delete(readingPositions.keys().next().value!);
      }
    };
    pane.addEventListener("scroll", remember, { passive: true });
    return () => {
      remember();
      observer.disconnect();
      pane.removeEventListener("scroll", remember);
    };
  }, [previewRef, documentFilePath, compact, mode]);
}

export interface UseMarkdownSourceOpsParams {
  draft: string;
  headerLength?: number;
  mode: MarkdownEditorMode;
  isMarkdown: boolean;
  projectRoot?: string;
  documentFilePath?: string;
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
  previewRef: React.RefObject<HTMLDivElement | null>;
  richRef: React.RefObject<RichMarkdownSurfaceHandle | null>;
  setMode: (mode: MarkdownEditorMode) => void;
  setShowFind: (show: boolean) => void;
  commitChange: (next: string, forceHistory?: boolean) => void;
  handleSave: () => Promise<boolean>;
  handleUndo: () => void;
  handleRedo: () => void;
  updateSelection: (text: string) => void;
  flashToast: (msg: string, duration?: number) => void;
}

export function useMarkdownSourceOps({
  draft,
  headerLength = 0,
  mode,
  isMarkdown,
  projectRoot,
  documentFilePath,
  textareaRef,
  previewRef,
  richRef,
  setMode,
  setShowFind,
  commitChange,
  handleSave,
  handleUndo,
  handleRedo,
  updateSelection,
  flashToast,
}: UseMarkdownSourceOpsParams) {
  const { t } = useT();
  const [findQuery, setFindQuery] = useState("");
  const [replaceQuery, setReplaceQuery] = useState("");
  const [activeMatchIdx, setActiveMatchIdx] = useState(0);
  const selectedSource = useRef<{ text: string; start: number; body: string } | null>(null);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const documentFilePathRef = useRef(documentFilePath);
  documentFilePathRef.current = documentFilePath;
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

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

  function changeSource(text: string, forceHistory = false) {
    commitChange(applyTextareaChange(draftRef.current, text), forceHistory);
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
    const wrapBody = selected || fallback;
    const next = text.slice(0, start) + prefix + wrapBody + suffix + text.slice(end);
    changeSource(next, true);
    focusSelection(start + prefix.length, start + prefix.length + wrapBody.length);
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

  function handleSourceImageUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    if (file.size > 10_000_000) {
      flashToast(t("mr.source.imageTooLarge"));
      return;
    }
    const startDocPath = documentFilePathRef.current;
    const isStillActive = () => mountedRef.current && documentFilePathRef.current === startDocPath;
    const reader = new FileReader();
    reader.onload = () => {
      if (!isStillActive() || typeof reader.result !== "string") return;
      const dataUrl = reader.result;
      const alt = file.name
        .replace(/\.[^.]+$/, "")
        .replace(/[\r\n[\]()\\]+/g, " ")
        .replace(/\s+/g, " ")
        .trim();
      const saveImageAsset = tryGetVeloomClient()?.files?.saveImageAsset;
      if (projectRoot && saveImageAsset) {
        void saveImageAsset({
          projectRoot,
          fileName: file.name || "image.png",
          mimeType: file.type || "image/png",
          dataBase64: dataUrl,
          documentPath: startDocPath ?? null,
        })
          .then((saved) => {
            if (!isStillActive()) return;
            insertSnippet(`![${alt}](${saved.markdownPath})\n`);
            flashToast(t("mr.source.imageSavedTo", { path: saved.relativePath }));
          })
          .catch(() => {
            if (!isStillActive()) return;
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
      root.dispatchEvent(new Event("markdown:reveal"));
      const nodes = Array.from(root.querySelectorAll<HTMLElement>("h1,h2,h3,h4,h5,h6"));
      const target =
        nodes[index] && nodes[index].textContent?.trim() === item.text
          ? nodes[index]
          : (nodes.find((el) => el.textContent?.trim() === item.text) ?? nodes[index]);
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
    const next = draft.replace(new RegExp(escaped, "gi"), () => replaceQuery);
    commitChange(next, true);
  }

  function handleEditorKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (isImeComposing(e)) return;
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
      applyWrap("**", "**", t("mr.source.sampleBold"));
      return;
    }
    if (isMarkdown && mod && e.key.toLowerCase() === "i") {
      e.preventDefault();
      applyWrap("*", "*", t("mr.source.sampleItalic"));
      return;
    }
    if (isMarkdown && mod && e.key.toLowerCase() === "u") {
      e.preventDefault();
      applyWrap("<u>", "</u>", t("mr.source.sampleUnderline"));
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
    selectedSource.current = {
      text: selected.trim(),
      start: el.selectionStart + selected.length - selected.trimStart().length,
      body: draft,
    };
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
    const text = currentPreviewSelection();
    const selection = window.getSelection();
    selectedSource.current = null;
    if (text && selection?.rangeCount) {
      const range = selection.getRangeAt(0);
      const container = range.startContainer;
      const element =
        container.nodeType === Node.TEXT_NODE ? container.parentElement : (container as Element);
      const leaf = element?.closest<HTMLElement>("[data-md-start]");
      if (leaf && previewRef.current?.contains(leaf) && leaf.contains(range.endContainer)) {
        const prefix = range.cloneRange();
        prefix.selectNodeContents(leaf);
        prefix.setEnd(range.startContainer, range.startOffset);
        const base = Number(leaf.dataset.mdStart) + headerLength;
        const end = Number(leaf.dataset.mdEnd) + headerLength;
        const start =
          base + prefix.toString().length + range.toString().length - range.toString().trimStart().length;
        if (draft.slice(base, end) === leaf.textContent && draft.slice(start, start + text.length) === text) {
          selectedSource.current = { text, start, body: draft };
        }
      }
    }
    updateSelection(text);
  }

  function selectedSourceStart(text: string) {
    const saved = selectedSource.current;
    return saved?.text === text.trim() && saved.body === draft ? saved.start : undefined;
  }

  return {
    findQuery,
    setFindQuery,
    replaceQuery,
    setReplaceQuery,
    activeMatchIdx,
    matchOffsets,
    changeSource,
    applyWrap,
    applyLinePrefix,
    insertSnippet,
    handleSourceImageUpload,
    jumpToHeading,
    jumpToOffset,
    jumpMatch,
    handleReplaceCurrent,
    handleReplaceAll,
    handleEditorKeyDown,
    handleEditorSelect,
    currentPreviewSelection,
    selectedSourceStart,
    syncPreviewSelection,
  };
}
