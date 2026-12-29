import type { Nodes, Root } from "mdast";
import { parseRichMarkdownAst } from "./RichFormattingPure.js";

export interface MarkdownSnapshot {
  source: string;
  blocks: Root["children"];
}

// Reference/footnote definitions and blank-line-crossing HTML/rich-tag blocks can
// retroactively change earlier AST nodes, so documents containing them fall back
// to a full single-pass parse while ordinary inline links, citations, checkboxes,
// code brackets, comparisons, and autolinks keep incremental streaming fast.
const RETROACTIVE_MARKDOWN_RE =
  /^[ ]{0,3}(?:\[[^\]]+\]:|<(?:\/?(?:div|pre|script|style|textarea|span|u|sub|sup|mark)\b|!--|\?|!))/im;

// Reparse the still-open tail with the same GFM parser. Only reuse a prefix
// closed by a blank line and a new, unindented block.
export function parseStreamingMarkdown(source: string, prior?: MarkdownSnapshot): MarkdownSnapshot {
  if (prior && source.startsWith(prior.source) && !RETROACTIVE_MARKDOWN_RE.test(source)) {
    const { blocks } = prior;
    for (let i = blocks.length - 1; i >= 1; i--) {
      const before = blocks[i - 1];
      const next = blocks[i];
      const point = next.position?.start;
      const end = before.position?.end.offset;
      if (
        (before.type !== "paragraph" && before.type !== "heading") ||
        (next.type !== "paragraph" && next.type !== "list" && next.type !== "heading") ||
        point?.column !== 1 ||
        point.offset === undefined ||
        end === undefined
      )
        continue;
      const gap = source.slice(end, point.offset);
      if (gap !== "\n\n" && gap !== "\r\n\r\n") continue;
      const tail = parseRichMarkdownAst(source.slice(point.offset)).children;
      // Offset only fresh nodes. Reused positions still refer to the same source.
      const offset = point.offset;
      const seen = new Set<object>();
      const shift = (node: Nodes) => {
        if (node.position) {
          for (const p of [node.position.start, node.position.end]) {
            if (seen.has(p)) continue;
            seen.add(p);
            p.line += point.line - 1;
            if (p.offset !== undefined) p.offset += offset;
          }
        }
        if ("children" in node) node.children.forEach(shift);
      };
      tail.forEach(shift);
      return { source, blocks: blocks.slice(0, i).concat(tail) };
    }
  }
  return { source, blocks: parseRichMarkdownAst(source).children };
}

const plainTypes = new Set([
  "paragraph",
  "heading",
  "list",
  "listItem",
  "blockquote",
  "thematicBreak",
  "text",
  "break",
  "strong",
  "emphasis",
  "delete",
  "inlineCode",
]);
const plain = new WeakMap<Nodes, boolean>();

// Only reuse inert markup. Links, attachments and interactive surfaces must
// always see the current session, permissions, locale and callbacks.
export function plainMarkdown(node: Nodes): boolean {
  const cached = plain.get(node);
  if (cached !== undefined) return cached;
  const ok =
    plainTypes.has(node.type) &&
    !("checked" in node && typeof node.checked === "boolean") &&
    (!("children" in node) || node.children.every(plainMarkdown));
  plain.set(node, ok);
  return ok;
}
