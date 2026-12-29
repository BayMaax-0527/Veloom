import { $forEachSelectedTextNode, $getSelectionStyleValueForProperty } from "@lexical/selection";
import {
  $createImageNode,
  $isImageNode,
  addExportVisitor$,
  addImportVisitor$,
  createRootEditorSubscription$,
  type ImageNode,
  type LexicalExportVisitor,
  type MdastImportVisitor,
  realmPlugin,
} from "@mdxeditor/editor";
import {
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  $getSelection,
  $getState,
  $isElementNode,
  $isRangeSelection,
  $isRootNode,
  $isTextNode,
  $setState,
  createState,
  type ElementFormatType,
  HISTORY_PUSH_TAG,
  IS_CODE,
  type LexicalEditor,
  type LexicalNode,
} from "lexical";
import type { Html, Image, InlineCode, Root, RootContent } from "mdast";
import type { MdxJsxFlowElement, MdxJsxTextElement } from "mdast-util-mdx-jsx";
import {
  BLOCK_ANCHOR_PATTERN,
  foldRichTags,
  formatSizedImageTitle,
  type InlineFormatState,
  MD_ALIGNMENTS,
  MD_HIGHLIGHT_COLORS,
  parseAlignmentStyle,
  parseDocumentImageSize,
  sanitizeInlineTextStyle,
  type SelectionAppearance,
} from "./RichFormattingPure.js";

export * from "./RichFormattingPure.js";

export const blockAnchor = createState("veloomBlockAnchor", {
  parse: (value) => (typeof value === "string" && BLOCK_ANCHOR_PATTERN.test(value) ? value : ""),
});

// ============================================================
// Lexical Format Painter / Selection Appearance Helpers
// ============================================================

export function readInlineFormat(editor: LexicalEditor | null): InlineFormatState | undefined {
  if (!editor) return undefined;
  return editor.getEditorState().read(() => {
    const selection = $getSelection();
    if (!$isRangeSelection(selection) || selection.isCollapsed()) return undefined;
    const [start, end] = selection.isBackward()
      ? [selection.focus, selection.anchor]
      : [selection.anchor, selection.focus];
    const node = selection
      .getNodes()
      .find(
        (candidate) =>
          $isTextNode(candidate) &&
          candidate.getTextContentSize() > 0 &&
          !(
            candidate.getKey() === start.key &&
            start.type === "text" &&
            start.offset === candidate.getTextContentSize()
          ) &&
          !(candidate.getKey() === end.key && end.type === "text" && end.offset === 0)
      );
    if ($isTextNode(node)) {
      return { flags: node.getFormat(), css: node.getStyle() };
    }
    return undefined;
  });
}

export function applyInlineFormat(editor: LexicalEditor | null, { flags, css }: InlineFormatState): void {
  if (!editor) return;
  editor.update(
    () => {
      const selection = $getSelection();
      if (!$isRangeSelection(selection) || selection.isCollapsed()) return;
      $forEachSelectedTextNode((text) => {
        text.setFormat(flags).setStyle(css);
      });
      selection.setFormat(flags);
      selection.setStyle(css);
    },
    { tag: HISTORY_PUSH_TAG }
  );
}

export function readSelectionAppearance(editor: LexicalEditor | null): SelectionAppearance | undefined {
  if (!editor) return undefined;
  return editor.getEditorState().read(() => {
    const selection = $getSelection();
    if (!$isRangeSelection(selection)) return undefined;
    return {
      fontSize: $getSelectionStyleValueForProperty(selection, "font-size", ""),
      color: $getSelectionStyleValueForProperty(selection, "color", ""),
      marker: $getSelectionStyleValueForProperty(selection, "background-color", ""),
    };
  });
}

// ============================================================
// MDXEditor Realm Plugin for Rich Spans, Alignments & Sized Images
// ============================================================

const rootImportVisitor: MdastImportVisitor<Root> = {
  testNode: "root",
  priority: 10,
  visitNode({ mdastNode, lexicalParent, actions }) {
    foldRichTags(mdastNode);
    actions.visitChildren(mdastNode, lexicalParent);
  },
};

const richElementImportVisitor: MdastImportVisitor<MdxJsxTextElement | MdxJsxFlowElement> = {
  testNode: (node) =>
    (node.type === "mdxJsxTextElement" && (node.name === "span" || node.name === "mark")) ||
    (node.type === "mdxJsxFlowElement" && node.name === "div"),
  priority: 10,
  visitNode({ mdastNode, lexicalParent, actions }) {
    const attr = (name: string) =>
      mdastNode.attributes.find((entry) => entry.type === "mdxJsxAttribute" && entry.name === name)?.value;
    const style = String(attr("style") ?? "");

    if (mdastNode.type === "mdxJsxTextElement") {
      if (mdastNode.name === "mark") {
        actions.addStyle(`background-color: ${MD_HIGHLIGHT_COLORS[0].value};`);
      } else {
        actions.addStyle(sanitizeInlineTextStyle(style) || actions.getParentStyle());
      }
      actions.visitChildren(mdastNode, lexicalParent);
      return;
    }

    if (!$isElementNode(lexicalParent)) return;
    const start = lexicalParent.getChildrenSize();
    actions.visitChildren(mdastNode, lexicalParent);
    const newBlocks = lexicalParent.getChildren().slice(start);
    const alignment = parseAlignmentStyle(style);
    if (alignment) {
      newBlocks.forEach((node) => {
        if ($isElementNode(node)) {
          node.setFormat(alignment as ElementFormatType);
        }
      });
    }
    const id = String(attr("id") ?? "");
    if (
      $isRootNode(lexicalParent) &&
      newBlocks[0] &&
      BLOCK_ANCHOR_PATTERN.test(id) &&
      !lexicalParent
        .getChildren()
        .slice(0, start)
        .some((node) => $getState(node, blockAnchor) === id)
    ) {
      $setState(newBlocks[0], blockAnchor, id);
    }
  },
};

const inertHtmlImportVisitor: MdastImportVisitor<Html> = {
  testNode: "html",
  priority: -100,
  visitNode({ mdastNode, lexicalParent }) {
    if (!$isElementNode(lexicalParent)) return;
    const text = $createTextNode(mdastNode.value);
    lexicalParent.append($isRootNode(lexicalParent) ? $createParagraphNode().append(text) : text);
  },
};

const styledInlineCodeImportVisitor: MdastImportVisitor<InlineCode> = {
  testNode: "inlineCode",
  priority: 10,
  visitNode({ mdastNode, actions }) {
    actions.addAndStepInto(
      $createTextNode(mdastNode.value)
        .setFormat(actions.getParentFormatting() | IS_CODE)
        .setStyle(actions.getParentStyle())
    );
  },
};

const sizedImageImportVisitor: MdastImportVisitor<Image> = {
  testNode: "image",
  priority: 10,
  visitNode({ mdastNode, actions }) {
    const size = parseDocumentImageSize(mdastNode.title);
    if (!size) {
      actions.nextVisitor();
      return;
    }
    actions.addAndStepInto(
      $createImageNode({
        src: mdastNode.url,
        altText: mdastNode.alt ?? "",
        title: size.title,
        width: size.width,
        height: size.height,
      })
    );
  },
};

const sizedImageExportVisitor: LexicalExportVisitor<ImageNode, Image> = {
  testLexicalNode: $isImageNode,
  priority: 10,
  visitLexicalNode({ lexicalNode, mdastParent, actions }) {
    const width = lexicalNode.getWidth();
    const height = lexicalNode.getHeight();
    if (typeof width !== "number" || typeof height !== "number" || lexicalNode.getRest().length > 0) {
      actions.nextVisitor();
      return;
    }
    actions.appendToParent(mdastParent, {
      type: "image",
      url: lexicalNode.getSrc(),
      alt: lexicalNode.getAltText(),
      title: formatSizedImageTitle(lexicalNode.getTitle(), width, height),
    });
  },
};

const alignedBlockExportVisitor: LexicalExportVisitor<LexicalNode, RootContent> = {
  testLexicalNode: (node): node is LexicalNode =>
    $isRootNode(node.getParent()) &&
    (Boolean($getState(node, blockAnchor)) ||
      ($isElementNode(node) && MD_ALIGNMENTS.slice(1).some((v) => v === node.getFormatType()))),
  priority: 10,
  visitLexicalNode({ lexicalNode, mdastParent, actions }) {
    const start = mdastParent.children.length;
    actions.nextVisitor();
    if (start === mdastParent.children.length) return;
    const id = $getState(lexicalNode, blockAnchor);
    const alignment = $isElementNode(lexicalNode) ? lexicalNode.getFormatType() : "";
    const attrs =
      (id ? ` id="${id}"` : "") +
      (MD_ALIGNMENTS.slice(1).some((v) => v === alignment) ? ` style="text-align: ${alignment}"` : "");
    if (!attrs) return;
    mdastParent.children.splice(start, 0, {
      type: "html",
      value: `<div${attrs}>`,
    });
    mdastParent.children.push({ type: "html", value: "</div>" });
  },
};

function reflectBlockAnchors(editor: LexicalEditor) {
  const reflect = () =>
    editor.getEditorState().read(() => {
      for (const node of $getRoot().getChildren()) {
        const element = editor.getElementByKey(node.getKey());
        if (!element) continue;
        const anchor = $getState(node, blockAnchor);
        if (anchor) element.id = anchor;
        else if (BLOCK_ANCHOR_PATTERN.test(element.id)) element.removeAttribute("id");
      }
    });
  const stopRoot = editor.registerRootListener((root) => {
    if (root) reflect();
  });
  const stopUpdate = editor.registerUpdateListener(reflect);
  return () => {
    stopRoot();
    stopUpdate();
  };
}

export const richMarkdownPlugin = realmPlugin({
  init(realm) {
    realm.pubIn({
      [addImportVisitor$]: [
        rootImportVisitor,
        richElementImportVisitor,
        styledInlineCodeImportVisitor,
        sizedImageImportVisitor,
        inertHtmlImportVisitor,
      ],
      [addExportVisitor$]: [alignedBlockExportVisitor, sizedImageExportVisitor],
      [createRootEditorSubscription$]: reflectBlockAnchors,
    });
  },
});
