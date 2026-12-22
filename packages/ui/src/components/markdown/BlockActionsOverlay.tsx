import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  $createCodeBlockNode,
  contentEditableWrapperElement$,
  rootEditor$,
  useCellValue,
} from "@mdxeditor/editor";
import {
  $createNodeSelection,
  $createParagraphNode,
  $getNearestNodeFromDOMNode,
  $getNodeByKey,
  $getRoot,
  $getSelection,
  $getState,
  $isElementNode,
  $isNodeSelection,
  $isParagraphNode,
  $setSelection,
  $setState,
  SKIP_DOM_SELECTION_TAG,
  type LexicalNode,
} from "lexical";
import { $insertList, type ListType } from "@lexical/list";
import {
  $createHeadingNode,
  $createQuoteNode,
  $isHeadingNode,
  $isQuoteNode,
  type HeadingTagType,
} from "@lexical/rich-text";
import { $setBlocksType } from "@lexical/selection";
import {
  AlignLeft,
  ArrowDown,
  ArrowUp,
  CheckSquare,
  ChevronRight,
  Code2,
  GripVertical,
  Heading,
  Link2,
  List,
  ListOrdered,
  Plus,
  Quote,
  Repeat2,
  Trash2,
} from "lucide-react";
import { useT } from "../../app/UseLocale.js";
import { blockAnchor } from "./RichFormatting.js";
import {
  CascadingSubmenuPortal,
  isWithinCascadingGroup,
  useHoverSubmenuController,
} from "../CascadingSubmenu.js";

const HEADING_TAGS = ["h1", "h2", "h3", "h4", "h5", "h6"] as const;
const LIST_TAGS = ["bullet", "number", "check"] as const;

const CONVERT_OPTIONS = [
  { id: "paragraph", labelKey: "mr.block.paragraph", icon: AlignLeft },
  { id: "h1", labelKey: "mr.block.h1", icon: Heading },
  { id: "h2", labelKey: "mr.block.h2", icon: Heading },
  { id: "h3", labelKey: "mr.block.h3", icon: Heading },
  { id: "h4", labelKey: "mr.block.h4", icon: Heading },
  { id: "h5", labelKey: "mr.block.h5", icon: Heading },
  { id: "h6", labelKey: "mr.block.h6", icon: Heading },
  { id: "bullet", labelKey: "mr.block.bulletList", icon: List },
  { id: "number", labelKey: "mr.block.numberList", icon: ListOrdered },
  { id: "check", labelKey: "mr.block.checkList", icon: CheckSquare },
  { id: "quote", labelKey: "mr.block.quote", icon: Quote },
  { id: "code", labelKey: "mr.block.codeBlock", icon: Code2 },
] as const;

interface SelectedBlockInfo {
  element: HTMLElement;
  key: string;
  style: string | null;
  canMoveUp: boolean;
  canMoveDown: boolean;
}

function getTopBlockAt(root: HTMLElement | null, target: EventTarget | null): HTMLElement | null {
  if (!root || !(target instanceof globalThis.Node) || !root.contains(target)) return null;
  let el = target instanceof Element ? target : target.parentElement;
  while (el && el !== root && el.parentElement !== root) {
    el = el.parentElement;
  }
  if (!(el instanceof HTMLElement) || el === root) return null;
  if (el.tagName === "P" && !el.textContent?.trim()) return null;
  return el;
}

function getBlockStyle(node: LexicalNode): string | null {
  if ($isParagraphNode(node)) return "paragraph";
  if ($isHeadingNode(node)) return node.getTag();
  if ($isQuoteNode(node)) return "quote";
  return null;
}

function convertBlockNode(node: LexicalNode, targetFormat: string): void {
  if (!$isElementNode(node) || !getBlockStyle(node)) return;
  if (targetFormat === "code") {
    node.replace($createCodeBlockNode({ code: node.getTextContent(), language: "text" })).selectNext();
    return;
  }
  const selection = node.select(0, node.getChildrenSize());
  if ((LIST_TAGS as readonly string[]).includes(targetFormat)) {
    $insertList(targetFormat as ListType);
    return;
  }
  if (targetFormat === "paragraph") $setBlocksType(selection, $createParagraphNode);
  else if (targetFormat === "quote") $setBlocksType(selection, $createQuoteNode);
  else if ((HEADING_TAGS as readonly string[]).includes(targetFormat)) {
    $setBlocksType(selection, () => $createHeadingNode(targetFormat as HeadingTagType));
  }
}

export function BlockActionsOverlay({ onCopyBlockLink }: { onCopyBlockLink?: (anchor: string) => void }) {
  const { t } = useT();
  const editor = useCellValue(rootEditor$);
  const wrapper = useCellValue(contentEditableWrapperElement$);
  const [hovered, setHovered] = useState<HTMLElement | null>(null);
  const [selected, setSelected] = useState<SelectedBlockInfo | null>(null);
  const convertSubmenu = useHoverSubmenuController<"convert">(140);
  const [handlePos, setHandlePos] = useState<{ top: number; left: number } | null>(null);
  const [menuPos, setMenuPos] = useState<{ top: number; left: number } | null>(null);
  const handleBtnRef = useRef<HTMLButtonElement | null>(null);
  const blockMenuRef = useRef<HTMLDivElement | null>(null);
  const convertTriggerRef = useRef<HTMLButtonElement | null>(null);
  const menuGroupId = `block-menu-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;

  const currentEl = selected?.element ?? hovered;

  const openForElement = (element: HTMLElement) => {
    if (!editor || !editor.isEditable()) return;
    const block = editor.getEditorState().read(() => {
      const node = $getNearestNodeFromDOMNode(element);
      if (!node || node.getParent() !== $getRoot()) return null;
      return {
        element,
        key: node.getKey(),
        style: getBlockStyle(node),
        canMoveUp: Boolean(node.getPreviousSibling()),
        canMoveDown: Boolean(node.getNextSibling()),
      };
    });
    if (!block) return;

    document.getSelection()?.removeAllRanges();
    editor.update(
      () => {
        const sel = $createNodeSelection();
        sel.add(block.key);
        $setSelection(sel);
      },
      { tag: SKIP_DOM_SELECTION_TAG }
    );

    setHovered(element);
    setSelected(block);
    convertSubmenu.closeSubmenuImmediate();

    const btnRect = handleBtnRef.current?.getBoundingClientRect() ?? element.getBoundingClientRect();
    setMenuPos({
      left: Math.max(10, Math.min(window.innerWidth - 210, btnRect.left)),
      top: Math.max(10, Math.min(window.innerHeight - 280, btnRect.bottom + 4)),
    });
  };

  const closeMenu = () => {
    if (!selected || !editor) return;
    const prevKey = selected.key;
    setSelected(null);
    convertSubmenu.closeSubmenuImmediate();
    setMenuPos(null);
    if (!wrapper?.matches(":hover")) setHovered(null);
    editor.update(
      () => {
        const sel = $getSelection();
        if ($isNodeSelection(sel) && sel.has(prevKey)) $setSelection(null);
      },
      { tag: SKIP_DOM_SELECTION_TAG }
    );
  };

  useEffect(() => {
    if (!editor || !wrapper) return;
    const onMove = (e: PointerEvent) => {
      if (selected || e.pointerType === "touch") return;
      const root = editor.getRootElement();
      const target = e.target;
      if (
        target === wrapper ||
        (target instanceof Element && target.closest(".vl-block-handle, .vl-block-menu"))
      ) {
        return;
      }
      setHovered(getTopBlockAt(root, target));
    };
    const onLeave = () => {
      if (!selected) setHovered(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "F10" && e.altKey && e.shiftKey) {
        const el = getTopBlockAt(editor.getRootElement(), document.getSelection()?.anchorNode ?? null);
        if (el) {
          e.preventDefault();
          openForElement(el);
        }
      }
    };

    wrapper.addEventListener("pointermove", onMove);
    wrapper.addEventListener("pointerleave", onLeave);
    wrapper.addEventListener("keydown", onKeyDown);
    return () => {
      wrapper.removeEventListener("pointermove", onMove);
      wrapper.removeEventListener("pointerleave", onLeave);
      wrapper.removeEventListener("keydown", onKeyDown);
    };
  }, [editor, wrapper, selected]);

  // Dismiss menu on outside click or Escape
  useEffect(() => {
    if (!selected) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target?.closest(".vl-block-handle") ||
        isWithinCascadingGroup(e.target, blockMenuRef.current, menuGroupId)
      )
        return;
      closeMenu();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (convertSubmenu.activeKey !== null) {
          convertSubmenu.closeSubmenuImmediate();
        } else {
          closeMenu();
        }
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [
    selected,
    editor,
    wrapper,
    convertSubmenu.activeKey,
    convertSubmenu.closeSubmenuImmediate,
    menuGroupId,
  ]);

  // Track handle position relative to wrapper
  useLayoutEffect(() => {
    if (!currentEl?.isConnected || !wrapper) {
      setHandlePos(null);
      return;
    }
    const update = () => {
      if (!currentEl.isConnected) return;
      const row = currentEl.getBoundingClientRect();
      const wrapRect = wrapper.getBoundingClientRect();
      const lh = Number.parseFloat(getComputedStyle(currentEl).lineHeight) || row.height;
      const vOffset = Math.max(0, (Math.min(lh, row.height) - 24) / 2);
      const compactOffset = wrapper.closest(".mde-root.compact") ? 26 : 28;
      setHandlePos({
        top: Math.round(row.top - wrapRect.top + vOffset),
        left: Math.round(row.left - wrapRect.left - compactOffset),
      });
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(currentEl);
    ro.observe(wrapper);
    const scroller = wrapper.closest(".mdxeditor-root-contenteditable");
    scroller?.addEventListener("scroll", update, { passive: true });
    return () => {
      ro.disconnect();
      scroller?.removeEventListener("scroll", update);
    };
  }, [currentEl, wrapper]);

  useLayoutEffect(() => {
    if (!selected) return;
    selected.element.setAttribute("data-editor-block-selected", "");
    return () => selected.element.removeAttribute("data-editor-block-selected");
  }, [selected]);

  function executeAction(actionId: string) {
    if (!editor || !selected) return;
    const key = selected.key;
    setSelected(null);
    setHovered(null);
    convertSubmenu.closeSubmenuImmediate();
    setMenuPos(null);

    if (actionId === "copy-link") {
      const anchor = editor.getEditorState().read(() => {
        const node = $getNodeByKey(key);
        return node ? $getState(node, blockAnchor) || `vl-block-${crypto.randomUUID()}` : "";
      });
      if (!anchor) return;
      editor.update(
        () => {
          const node = $getNodeByKey(key);
          if (node) {
            $setState(node, blockAnchor, anchor);
            if ($isElementNode(node)) node.selectStart();
          }
        },
        { discrete: true }
      );
      onCopyBlockLink?.(anchor);
      return;
    }

    editor.update(() => {
      const node = $getNodeByKey(key);
      if (!node || node.getParent() !== $getRoot()) return;
      if (actionId === "below") {
        node.insertAfter($createParagraphNode()).selectStart();
      } else if (actionId === "up") {
        node.getPreviousSibling()?.insertBefore(node);
        if ($isElementNode(node)) node.selectStart();
      } else if (actionId === "down") {
        node.getNextSibling()?.insertAfter(node);
        if ($isElementNode(node)) node.selectStart();
      } else if (actionId === "delete") {
        node.selectNext();
        node.remove();
        if (!$getRoot().getChildrenSize()) {
          $getRoot().append($createParagraphNode()).selectEnd();
        }
      } else {
        convertBlockNode(node, actionId);
      }
    });
    editor.focus();
  }

  if (!currentEl?.isConnected || !wrapper || !editor?.isEditable() || !handlePos) return null;

  return (
    <>
      {createPortal(
        <div className="vl-block-handle" style={{ top: handlePos.top, left: handlePos.left }}>
          <button
            ref={handleBtnRef}
            type="button"
            className={`vl-block-handle-btn ${selected ? "active" : ""}`}
            title={t("mr.blockAction.handleTitle")}
            aria-label={t("mr.blockAction.handleAria")}
            aria-haspopup="menu"
            aria-expanded={Boolean(selected)}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => (selected ? closeMenu() : openForElement(currentEl))}
          >
            <GripVertical size={14} />
          </button>
        </div>,
        wrapper
      )}

      {selected &&
        menuPos &&
        createPortal(
          <div
            ref={blockMenuRef}
            className="vl-rich-popover vl-block-menu"
            style={{ position: "fixed", left: menuPos.left, top: menuPos.top, zIndex: 1245 }}
            role="menu"
            onMouseEnter={convertSubmenu.cancelClose}
            onMouseLeave={convertSubmenu.scheduleClose}
          >
            {selected.style && (
              <div className="vl-block-sub-trigger">
                <button
                  ref={convertTriggerRef}
                  type="button"
                  aria-haspopup="menu"
                  aria-expanded={convertSubmenu.activeKey === "convert"}
                  className={`vl-rich-menu-item${convertSubmenu.activeKey === "convert" ? " active" : ""}`}
                  onMouseDown={(e) => e.preventDefault()}
                  onMouseEnter={() => convertSubmenu.openSubmenu("convert")}
                  onClick={() => {
                    if (convertSubmenu.activeKey === "convert") convertSubmenu.closeSubmenuImmediate();
                    else convertSubmenu.openSubmenu("convert");
                  }}
                >
                  <Repeat2 size={13} />
                  <span style={{ flex: 1 }}>{t("mr.blockAction.turnInto")}</span>
                  <ChevronRight size={12} />
                </button>
                <CascadingSubmenuPortal
                  open={convertSubmenu.activeKey === "convert"}
                  anchorEl={convertTriggerRef.current}
                  parentEl={blockMenuRef.current}
                  groupId={menuGroupId}
                  ariaLabel={t("mr.blockAction.turnIntoAria")}
                  zIndex={1260}
                  onMouseEnter={convertSubmenu.cancelClose}
                  onMouseLeave={convertSubmenu.scheduleClose}
                >
                  {CONVERT_OPTIONS.map((opt) => {
                    const IconComp = opt.icon;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        className={`vl-rich-menu-item ${selected.style === opt.id ? "active" : ""}`}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => {
                          convertSubmenu.closeSubmenuImmediate();
                          executeAction(opt.id);
                        }}
                      >
                        <IconComp size={13} />
                        <span>{t(opt.labelKey)}</span>
                      </button>
                    );
                  })}
                </CascadingSubmenuPortal>
              </div>
            )}

            <button
              type="button"
              className="vl-rich-menu-item"
              onMouseDown={(e) => e.preventDefault()}
              onMouseEnter={convertSubmenu.scheduleClose}
              onClick={() => executeAction("below")}
            >
              <Plus size={13} />
              <span>{t("mr.blockAction.insertBelow")}</span>
            </button>
            <button
              type="button"
              className="vl-rich-menu-item"
              disabled={!selected.canMoveUp}
              onMouseDown={(e) => e.preventDefault()}
              onMouseEnter={convertSubmenu.scheduleClose}
              onClick={() => executeAction("up")}
            >
              <ArrowUp size={13} />
              <span>{t("mr.blockAction.moveUp")}</span>
            </button>
            <button
              type="button"
              className="vl-rich-menu-item"
              disabled={!selected.canMoveDown}
              onMouseDown={(e) => e.preventDefault()}
              onMouseEnter={convertSubmenu.scheduleClose}
              onClick={() => executeAction("down")}
            >
              <ArrowDown size={13} />
              <span>{t("mr.blockAction.moveDown")}</span>
            </button>
            {onCopyBlockLink && (
              <button
                type="button"
                className="vl-rich-menu-item"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => executeAction("copy-link")}
              >
                <Link2 size={13} />
                <span>{t("mr.blockAction.copyLink")}</span>
              </button>
            )}
            <div className="vl-rich-menu-sep" />
            <button
              type="button"
              className="vl-rich-menu-item danger"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => executeAction("delete")}
            >
              <Trash2 size={13} />
              <span>{t("mr.blockAction.deleteBlock")}</span>
            </button>
          </div>,
          document.body
        )}
    </>
  );
}
