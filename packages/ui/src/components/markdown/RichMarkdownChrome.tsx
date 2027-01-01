import { $createHeadingNode, $createQuoteNode, type HeadingTagType } from "@lexical/rich-text";
import { $patchStyleText } from "@lexical/selection";
import {
  activeEditor$,
  applyFormat$,
  applyListType$,
  convertSelectionToNode$,
  currentBlockType$,
  currentListType$,
  currentSelection$,
  editorInTable$,
  insertCodeBlock$,
  insertTable$,
  insertThematicBreak$,
  openLinkEditDialog$,
  openNewImageDialog$,
  useCellValue,
  useEditorSearch,
  usePublisher,
} from "@mdxeditor/editor";
import {
  $createParagraphNode,
  $getSelection,
  $isRangeSelection,
  type ElementFormatType,
  FORMAT_ELEMENT_COMMAND,
  getNearestEditorFromDOMNode,
  HISTORY_PUSH_TAG,
  IS_HIGHLIGHT,
  REDO_COMMAND,
  type TextFormatType,
  UNDO_COMMAND,
} from "lexical";
import { ChevronDown, ChevronUp, Replace, X } from "lucide-react";
import type React from "react";
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { isImeComposing } from "../../app/ImeGuard.js";
import { useT } from "../../app/UseLocale.js";
import { BlockActionsOverlay } from "./BlockActionsOverlay.js";
import {
  applyInlineFormat,
  type InlineFormatState,
  MD_ALIGNMENTS,
  MD_HIGHLIGHT_COLORS,
  MD_TEXT_COLORS,
  readInlineFormat,
  readSelectionAppearance,
} from "./RichFormatting.js";
import {
  type EmptyLineCaret,
  type FloatDropdown,
  getEditableFromNode,
  type OpenDropdown,
  PARAGRAPH_OPTIONS,
  type SelectionSnapshot,
  SurfaceBridgeContext,
} from "./RichMarkdownConfig.js";
import { RichMarkdownSelectionOverlay } from "./RichMarkdownSelectionOverlay.js";
import { RichMarkdownTopToolbar } from "./RichMarkdownTopToolbar.js";

function VisualSearchBar({ onClose }: { onClose: () => void }) {
  const { t } = useT();
  const search = useEditorSearch();
  const latestRef = useRef(search);
  latestRef.current = search;

  const [query, setQuery] = useState("");
  const [replacement, setReplacement] = useState("");

  const escaped = useMemo(() => query.normalize("NFKD").replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), [query]);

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

  const [replaceExpanded, setReplaceExpanded] = useState(false);
  const synced = search.search === escaped;
  const total = synced ? search.total : 0;

  return (
    <div className="mde-find-bar" role="search">
      <div className="mde-find-row">
        <input
          className="text-input mm-input"
          style={{ flex: 1 }}
          placeholder={t("mr.find.placeholderInDoc")}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !isImeComposing(e)) {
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
          title={t("mr.common.prev")}
          aria-label={t("mr.common.prev")}
        >
          <ChevronUp size={13} />
        </button>
        <button
          type="button"
          className="icon-btn-sm"
          disabled={!synced || total === 0}
          onClick={() => search.next()}
          title={t("mr.common.next")}
          aria-label={t("mr.common.next")}
        >
          <ChevronDown size={13} />
        </button>
        <button
          type="button"
          className={`icon-btn-sm${replaceExpanded ? " active" : ""}`}
          aria-expanded={replaceExpanded}
          aria-pressed={replaceExpanded}
          onClick={() => setReplaceExpanded((v) => !v)}
          title={t("mr.find.replacePlaceholder")}
          aria-label={t("mr.find.replacePlaceholder")}
        >
          <Replace size={13} />
        </button>
        <button
          type="button"
          className="icon-btn-sm"
          onClick={onClose}
          title={t("mr.find.closeFind")}
          aria-label={t("mr.find.closeFind")}
        >
          <X size={13} />
        </button>
      </div>
      {replaceExpanded && (
        <div className="mde-find-row">
          <input
            className="text-input mm-input"
            style={{ flex: 1 }}
            placeholder={t("mr.find.replacePlaceholder")}
            value={replacement}
            onChange={(e) => setReplacement(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !isImeComposing(e) && synced && total > 0) {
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
            <span>{t("mr.common.replace")}</span>
          </button>
          <button
            type="button"
            className="btn-ghost mm-tool-btn"
            disabled={!query || !synced || total === 0}
            onClick={() => search.replaceAll(replacement)}
          >
            <span>{t("mr.common.all")}</span>
          </button>
        </div>
      )}
    </div>
  );
}

export function RichEditorChrome() {
  const { t } = useT();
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
        target?.closest("[data-vl-slash-menu]") ||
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
    [
      bridge,
      convertBlock,
      applyList,
      openLinkDialog,
      openImageDialog,
      insertTable,
      insertCodeBlock,
      insertHr,
      inTable,
    ]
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
              !scrollerRect || (rect.bottom >= scrollerRect.top + 4 && rect.top <= scrollerRect.bottom - 4);
            if (inView && rect.height > 0) {
              const compactOffset = editable.closest(".mde-root.compact") ? 26 : 28;
              const minLeft = scrollerRect ? scrollerRect.left + 2 : 8;
              setEmptyCaret({
                x: Math.max(minLeft, rect.left - compactOffset),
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
      if (
        isImeComposing(e) ||
        !(e.target instanceof Node) ||
        !bridge.containerRef.current?.getClientRects().length
      ) {
        return;
      }
      if (
        !bridge.containerRef.current.contains(e.target) &&
        !floatBarRef.current?.contains(e.target) &&
        !bridge.toolbarHost?.contains(e.target)
      ) {
        return;
      }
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

  const currentParagraphId = `block-${blockType || "paragraph"}`;
  const currentParagraphLabel = t(
    PARAGRAPH_OPTIONS.find((p) => p.id === currentParagraphId)?.labelKey ?? "mr.block.paragraph"
  );
  const currentSize = appearance?.fontSize?.replace("px", "") || "";
  const activeColor = MD_TEXT_COLORS.find((c) => c.value === appearance?.color);
  const hasHighlight = selection?.hasFormat("highlight") ?? false;
  const activeHighlight = hasHighlight
    ? (MD_HIGHLIGHT_COLORS.find((c) => c.value === appearance?.marker) ?? MD_HIGHLIGHT_COLORS[0])
    : undefined;
  const formats = {
    bold: selection?.hasFormat("bold") ?? false,
    italic: selection?.hasFormat("italic") ?? false,
    underline: selection?.hasFormat("underline") ?? false,
    strikethrough: selection?.hasFormat("strikethrough") ?? false,
    code: selection?.hasFormat("code") ?? false,
  };

  const isWideFloat = selectionLayout === "wide";
  const isNarrowFloat = selectionLayout === "narrow";
  const estFloatWidth = rewriteMode ? 384 : isNarrowFloat ? 260 : isWideFloat ? 492 : 408;
  const floatStyle: React.CSSProperties | undefined = selectionSnap
    ? {
        position: "fixed",
        left: `${Math.max(12, Math.min(window.innerWidth - estFloatWidth - 12, rewriteMode ? selectionSnap.rect.left : selectionSnap.rect.left + selectionSnap.rect.width / 2 - estFloatWidth / 2))}px`,
        top: `${
          rewriteMode
            ? Math.min(window.innerHeight - 64, selectionSnap.rect.bottom + 8)
            : selectionSnap.rect.top > 76
              ? selectionSnap.rect.top - 44
              : selectionSnap.rect.bottom + 8
        }px`,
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
    const buttons = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));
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

      <RichMarkdownTopToolbar
        toolbarHost={bridge.toolbarHost}
        openMenu={openMenu}
        setOpenMenu={setOpenMenu}
        inTable={inTable}
        currentParagraphId={currentParagraphId}
        currentParagraphLabel={currentParagraphLabel}
        currentSize={currentSize}
        formats={formats}
        activeColor={activeColor}
        activeHighlight={activeHighlight}
        listType={listType}
        painting={painting}
        onOpenAttachmentPicker={bridge.onOpenAttachmentPicker}
        applyCommand={applyCommand}
        openLinkDialog={openLinkDialog}
        openImageDialog={bridge.isolateResources ? undefined : openImageDialog}
        insertTable={insertTable}
        insertCodeBlock={insertCodeBlock}
        insertHr={insertHr}
      />

      {/* Visual Find & Replace Bar */}
      {bridge.showFind && <VisualSearchBar onClose={bridge.onCloseFind} />}

      <RichMarkdownSelectionOverlay
        isolateResources={bridge.isolateResources}
        documentTitle={bridge.documentTitle}
        emptyCaret={emptyCaret}
        slashPoint={slashPoint}
        setSlashPoint={setSlashPoint}
        selectionSnap={selectionSnap}
        setSelectionSnap={setSelectionSnap}
        rewriteMode={rewriteMode}
        setRewriteMode={setRewriteMode}
        floatStyle={floatStyle}
        floatBarRef={floatBarRef}
        selectionLayout={selectionLayout}
        floatMenu={floatMenu}
        setFloatMenu={setFloatMenu}
        inTable={inTable}
        currentParagraphId={currentParagraphId}
        currentParagraphLabel={currentParagraphLabel}
        currentSize={currentSize}
        formats={formats}
        activeColor={activeColor}
        activeHighlight={activeHighlight}
        submittedAnchor={submittedAnchor}
        setSubmittedAnchor={setSubmittedAnchor}
        inlineAiStatus={bridge.inlineAiStatus}
        onBrowseAiChanges={bridge.onBrowseAiChanges}
        onOpenInlineAiReply={bridge.onOpenInlineAiReply}
        onAskHere={bridge.onAskHere}
        hasAskAiForSelection={Boolean(bridge.onAskAiForSelection)}
        applyCommand={applyCommand}
        openLinkDialog={openLinkDialog}
        runSlashInsert={runSlashInsert}
        onInlineRewriteSubmit={handleInlineRewriteSubmit}
        onFloatKeyNav={handleFloatKeyNav}
      />
    </>
  );
}
