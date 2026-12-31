import { separateCompactTables } from "@veloom/shared/CompactTables.js";
import { stripDocAudioComments } from "@veloom/shared/DocDictationHelpers.js";
import type {
  Code as MdastCode,
  Heading as MdastHeading,
  Image as MdastImage,
  Link as MdastLink,
  List as MdastList,
  ListItem as MdastListItem,
  Nodes,
  Table as MdastTable,
} from "mdast";
import { parseRichMarkdownAst } from "./RichFormattingPure.js";

export type TableColumnAlignment = "left" | "center" | "right" | null;

export interface RichClipboardPayload {
  html: string;
  plain: string;
}

export interface ExtractedMarkdownTable {
  headers: string[];
  rows: string[][];
  alignments: TableColumnAlignment[];
}

const UNSAFE_URL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
const HTML_BR_TAG_RE = /^<br\s*\/?>$/i;

const HEADING_STYLES: Record<number, string> = {
  1: "margin:16px 0 8px 0;font-size:20px;font-weight:600;line-height:1.35;",
  2: "margin:14px 0 6px 0;font-size:17px;font-weight:600;line-height:1.4;",
  3: "margin:12px 0 6px 0;font-size:15px;font-weight:600;line-height:1.45;",
  4: "margin:10px 0 4px 0;font-size:14px;font-weight:600;line-height:1.45;",
  5: "margin:8px 0 4px 0;font-size:13px;font-weight:600;line-height:1.5;",
  6: "margin:8px 0 4px 0;font-size:12px;font-weight:600;line-height:1.5;",
};

const PARAGRAPH_STYLE = "margin:0 0 8px 0;line-height:1.6;";
const BLOCKQUOTE_STYLE = "margin:8px 0;padding:4px 12px;border-left:3px solid #d0d7de;color:#57606a;";
const PRE_STYLE =
  "margin:8px 0;padding:10px 12px;background-color:#f6f8fa;border:1px solid #d0d7de;border-radius:4px;font-family:monospace;white-space:pre-wrap;";
const INLINE_CODE_STYLE = "font-family:monospace;background-color:#f6f8fa;padding:1px 4px;border-radius:3px;";
const LIST_STYLE = "margin:4px 0 8px 0;padding-left:20px;";
const LIST_ITEM_STYLE = "margin:2px 0;line-height:1.6;";
const HR_STYLE = "border:none;border-top:1px solid #d0d7de;margin:12px 0;";
const LINK_STYLE = "color:#2563eb;text-decoration:underline;";
const TABLE_STYLE = "border-collapse:collapse;border-spacing:0;margin:8px 0;border:1px solid #d0d7de;";
const TH_BASE_STYLE = "border:1px solid #d0d7de;padding:6px 10px;background-color:#f6f8fa;font-weight:600;";
const TD_BASE_STYLE = "border:1px solid #d0d7de;padding:6px 10px;vertical-align:top;";

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function sanitizeClipboardHref(url: string): string | null {
  const trimmed = (url || "").trim();
  if (!trimmed || UNSAFE_URL_CHARS_RE.test(trimmed)) return null;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
      if (parsed.username || parsed.password) return null;
      return parsed.href;
    } catch {
      return null;
    }
  }
  if (/^mailto:/i.test(trimmed)) {
    const rest = trimmed.slice("mailto:".length).trim();
    if (!rest || /\s/.test(rest)) return null;
    return trimmed;
  }
  return null;
}

function normalizeAlignment(align: string | null | undefined): TableColumnAlignment {
  if (align === "left" || align === "center" || align === "right") return align;
  return null;
}

function cellAlignCss(align: TableColumnAlignment, defaultAlign?: "left"): string {
  const resolved = align ?? defaultAlign;
  return resolved ? `text-align:${resolved};` : "";
}

function hasChildren(node: Nodes): node is Nodes & { children: Nodes[] } {
  return "children" in node && Array.isArray(node.children);
}

export function extractInlinePlainText(nodes: Nodes[] | undefined): string {
  if (!nodes || nodes.length === 0) return "";
  return nodes
    .map((node) => {
      switch (node.type) {
        case "text":
          return node.value;
        case "break":
          return "\n";
        case "inlineCode":
          return node.value;
        case "strong":
        case "emphasis":
        case "delete":
          return extractInlinePlainText(node.children as Nodes[]);
        case "link": {
          const link = node as MdastLink;
          const label = extractInlinePlainText(link.children as Nodes[]).trim();
          const safeHref = sanitizeClipboardHref(link.url || "");
          if (!safeHref) return label;
          if (!label || label === safeHref) return safeHref;
          return `${label} (${safeHref})`;
        }
        case "image":
          return (node as MdastImage).alt || "";
        case "html":
          return HTML_BR_TAG_RE.test(node.value.trim()) ? "\n" : node.value;
        default:
          if (hasChildren(node)) {
            return extractInlinePlainText(node.children);
          }
          return "";
      }
    })
    .join("");
}

export function formatTsvCell(value: string): string {
  const normalized = (value ?? "").replace(/\r\n?/g, "\n");
  if (/[\t\n"]/.test(normalized)) {
    return `"${normalized.replaceAll('"', '""')}"`;
  }
  return normalized;
}

export function renderTableToTsv(headers: string[], rows: string[][]): string {
  const colCount = Math.max(headers.length, ...rows.map((row) => row.length), 0);
  if (colCount === 0) return "";
  const formatRow = (cells: string[]): string => {
    const padded = Array.from({ length: colCount }, (_, idx) => formatTsvCell(cells[idx] ?? ""));
    return padded.join("\t");
  };
  const lines: string[] = [];
  if (headers.length > 0) {
    lines.push(formatRow(headers));
  }
  for (const row of rows) {
    lines.push(formatRow(row));
  }
  return lines.join("\n");
}

export function renderTableToHtml(
  headers: string[],
  rows: string[][],
  alignments: TableColumnAlignment[] = []
): string {
  const colCount = Math.max(headers.length, ...rows.map((row) => row.length), 0);
  if (colCount === 0) return "";
  const formatCellHtml = (value: string): string =>
    escapeHtml((value ?? "").replace(/\r\n?/g, "\n")).replaceAll("\n", "<br>");

  const headHtml =
    headers.length > 0
      ? `<thead><tr>${Array.from({ length: colCount }, (_, idx) => {
          const style = `${TH_BASE_STYLE}${cellAlignCss(alignments[idx] ?? null, "left")}`;
          return `<th style="${style}">${formatCellHtml(headers[idx] ?? "")}</th>`;
        }).join("")}</tr></thead>`
      : "";

  const bodyHtml =
    rows.length > 0
      ? `<tbody>${rows
          .map(
            (row) =>
              `<tr>${Array.from({ length: colCount }, (_, idx) => {
                const style = `${TD_BASE_STYLE}${cellAlignCss(alignments[idx] ?? null)}`;
                return `<td style="${style}">${formatCellHtml(row[idx] ?? "")}</td>`;
              }).join("")}</tr>`
          )
          .join("")}</tbody>`
      : "";

  return `<table style="${TABLE_STYLE}">${headHtml}${bodyHtml}</table>`;
}

export function renderTableForClipboard(
  headers: string[],
  rows: string[][],
  alignments: TableColumnAlignment[] = []
): RichClipboardPayload {
  return {
    html: renderTableToHtml(headers, rows, alignments),
    plain: renderTableToTsv(headers, rows),
  };
}

export function extractMarkdownTableData(table: MdastTable): ExtractedMarkdownTable {
  const [headRow, ...bodyRows] = table.children;
  const colCount = Math.max(headRow?.children.length ?? 0, ...bodyRows.map((row) => row.children.length), 0);
  const alignments: TableColumnAlignment[] = Array.from({ length: colCount }, (_, idx) =>
    normalizeAlignment(table.align?.[idx])
  );
  const extractRow = (cells: Array<{ children: Nodes[] }> | undefined): string[] =>
    Array.from({ length: colCount }, (_, idx) =>
      extractInlinePlainText(cells?.[idx]?.children as Nodes[] | undefined).trim()
    );
  return {
    headers: headRow ? extractRow(headRow.children) : [],
    rows: bodyRows.map((row) => extractRow(row.children)),
    alignments,
  };
}

function renderInlineHtml(nodes: Nodes[] | undefined): string {
  if (!nodes || nodes.length === 0) return "";
  return nodes
    .map((node) => {
      switch (node.type) {
        case "text":
          return escapeHtml(node.value);
        case "break":
          return "<br>";
        case "strong":
          return `<strong>${renderInlineHtml(node.children as Nodes[])}</strong>`;
        case "emphasis":
          return `<em>${renderInlineHtml(node.children as Nodes[])}</em>`;
        case "delete":
          return `<del>${renderInlineHtml(node.children as Nodes[])}</del>`;
        case "inlineCode":
          return `<code style="${INLINE_CODE_STYLE}">${escapeHtml(node.value)}</code>`;
        case "link": {
          const link = node as MdastLink;
          const inner = renderInlineHtml(link.children as Nodes[]);
          const safeHref = sanitizeClipboardHref(link.url || "");
          if (!safeHref) return inner;
          const label = inner || escapeHtml(safeHref);
          return `<a href="${escapeHtml(safeHref)}" style="${LINK_STYLE}">${label}</a>`;
        }
        case "image":
          return escapeHtml((node as MdastImage).alt || "");
        case "html":
          return HTML_BR_TAG_RE.test(node.value.trim()) ? "<br>" : escapeHtml(node.value);
        default:
          if (hasChildren(node)) {
            return renderInlineHtml(node.children);
          }
          return "";
      }
    })
    .join("");
}

function renderListItemHtml(item: MdastListItem): string {
  const prefix = typeof item.checked === "boolean" ? (item.checked ? "☑ " : "☐ ") : "";
  const children = item.children as Nodes[];
  if (children.length === 0) {
    return `<li style="${LIST_ITEM_STYLE}">${prefix}</li>`;
  }
  const first = children[0]!;
  if (first.type === "paragraph" && children.slice(1).every((child) => child.type === "list")) {
    const firstHtml = renderInlineHtml(first.children as Nodes[]);
    const nestedHtml = children
      .slice(1)
      .map((child) => renderBlockHtml(child))
      .join("");
    return `<li style="${LIST_ITEM_STYLE}">${prefix}${firstHtml}${nestedHtml}</li>`;
  }
  const inner = children
    .map((child, idx) => {
      if (idx === 0 && prefix && child.type === "paragraph") {
        return `<p style="${PARAGRAPH_STYLE}">${prefix}${renderInlineHtml(child.children as Nodes[])}</p>`;
      }
      return renderBlockHtml(child);
    })
    .join("");
  const leadingPrefix = prefix && first.type !== "paragraph" ? prefix : "";
  return `<li style="${LIST_ITEM_STYLE}">${leadingPrefix}${inner}</li>`;
}

function renderTableNodeHtml(table: MdastTable): string {
  const [headRow, ...bodyRows] = table.children;
  const colCount = Math.max(headRow?.children.length ?? 0, ...bodyRows.map((row) => row.children.length), 0);
  if (colCount === 0) return "";
  const alignments = Array.from({ length: colCount }, (_, idx) => normalizeAlignment(table.align?.[idx]));

  const headHtml = headRow
    ? `<thead><tr>${Array.from({ length: colCount }, (_, idx) => {
        const cell = headRow.children[idx];
        const style = `${TH_BASE_STYLE}${cellAlignCss(alignments[idx] ?? null, "left")}`;
        return `<th style="${style}">${renderInlineHtml(cell?.children as Nodes[] | undefined)}</th>`;
      }).join("")}</tr></thead>`
    : "";

  const bodyHtml =
    bodyRows.length > 0
      ? `<tbody>${bodyRows
          .map(
            (row) =>
              `<tr>${Array.from({ length: colCount }, (_, idx) => {
                const cell = row.children[idx];
                const style = `${TD_BASE_STYLE}${cellAlignCss(alignments[idx] ?? null)}`;
                return `<td style="${style}">${renderInlineHtml(cell?.children as Nodes[] | undefined)}</td>`;
              }).join("")}</tr>`
          )
          .join("")}</tbody>`
      : "";

  return `<table style="${TABLE_STYLE}">${headHtml}${bodyHtml}</table>`;
}

function renderBlockHtml(node: Nodes): string {
  switch (node.type) {
    case "heading": {
      const h = node as MdastHeading;
      const depth = Math.min(6, Math.max(1, h.depth));
      const style = HEADING_STYLES[depth] ?? HEADING_STYLES[3]!;
      return `<h${depth} style="${style}">${renderInlineHtml(h.children as Nodes[])}</h${depth}>`;
    }
    case "paragraph":
      return `<p style="${PARAGRAPH_STYLE}">${renderInlineHtml(node.children as Nodes[])}</p>`;
    case "blockquote":
      return `<blockquote style="${BLOCKQUOTE_STYLE}">${renderBlocksHtml(node.children as Nodes[])}</blockquote>`;
    case "code": {
      const c = node as MdastCode;
      return `<pre style="${PRE_STYLE}"><code>${escapeHtml(c.value)}</code></pre>`;
    }
    case "thematicBreak":
      return `<hr style="${HR_STYLE}">`;
    case "list": {
      const list = node as MdastList;
      const tag = list.ordered ? "ol" : "ul";
      const startAttr =
        list.ordered && typeof list.start === "number" && list.start !== 1 ? ` start="${list.start}"` : "";
      const itemsHtml = list.children.map((item) => renderListItemHtml(item)).join("");
      return `<${tag}${startAttr} style="${LIST_STYLE}">${itemsHtml}</${tag}>`;
    }
    case "table":
      return renderTableNodeHtml(node as MdastTable);
    case "html":
      return `<p style="${PARAGRAPH_STYLE}">${escapeHtml(node.value)}</p>`;
    case "definition":
      return "";
    default:
      if (hasChildren(node)) {
        return renderBlocksHtml(node.children);
      }
      return "";
  }
}

function renderBlocksHtml(nodes: Nodes[]): string {
  return nodes
    .map((node) => renderBlockHtml(node))
    .filter(Boolean)
    .join("");
}

function renderListPlainText(list: MdastList, depth: number): string {
  const indent = "  ".repeat(depth);
  const start = list.ordered && typeof list.start === "number" ? list.start : 1;
  const lines: string[] = [];

  for (let i = 0; i < list.children.length; i += 1) {
    const item = list.children[i]!;
    const bullet = list.ordered ? `${start + i}. ` : "• ";
    const taskMark = typeof item.checked === "boolean" ? (item.checked ? "[x] " : "[ ] ") : "";
    const prefix = `${indent}${bullet}${taskMark}`;
    const children = item.children as Nodes[];
    const itemLines: string[] = [];

    for (let ci = 0; ci < children.length; ci += 1) {
      const child = children[ci]!;
      if (child.type === "list") {
        const nested = renderListPlainText(child as MdastList, depth + 1);
        if (nested) itemLines.push(nested);
      } else {
        const blockText = renderBlockPlainText(child, depth + 1);
        if (!blockText) continue;
        if (itemLines.length === 0) {
          const split = blockText.split("\n");
          itemLines.push(`${prefix}${split[0] ?? ""}`);
          const continuationIndent = " ".repeat(prefix.length);
          for (const restLine of split.slice(1)) {
            itemLines.push(`${continuationIndent}${restLine}`);
          }
        } else {
          const continuationIndent = " ".repeat(indent.length + bullet.length);
          for (const line of blockText.split("\n")) {
            itemLines.push(`${continuationIndent}${line}`);
          }
        }
      }
    }

    if (itemLines.length === 0) {
      lines.push(prefix.trimEnd());
    } else {
      lines.push(itemLines.join("\n"));
    }
  }

  return lines.join("\n");
}

function renderBlockPlainText(node: Nodes, listDepth = 0): string {
  switch (node.type) {
    case "heading":
      return extractInlinePlainText((node as MdastHeading).children as Nodes[]).trim();
    case "paragraph":
      return extractInlinePlainText(node.children as Nodes[]);
    case "blockquote": {
      const inner = renderBlocksPlainText(node.children as Nodes[], listDepth);
      if (!inner) return "";
      return inner
        .split("\n")
        .map((line) => (line ? `  ${line}` : ""))
        .join("\n");
    }
    case "code":
      return (node as MdastCode).value;
    case "thematicBreak":
      return "────────";
    case "list":
      return renderListPlainText(node as MdastList, listDepth);
    case "table": {
      const extracted = extractMarkdownTableData(node as MdastTable);
      return renderTableToTsv(extracted.headers, extracted.rows);
    }
    case "html":
      return node.value;
    case "definition":
      return "";
    default:
      if (hasChildren(node)) {
        return renderBlocksPlainText(node.children, listDepth);
      }
      return "";
  }
}

function renderBlocksPlainText(nodes: Nodes[], listDepth = 0): string {
  return nodes
    .map((node) => renderBlockPlainText(node, listDepth))
    .filter((chunk) => chunk.length > 0)
    .join("\n\n");
}

// References may point to definitions after the paragraph or inside a quote.
// Resolve on this local AST so the same URL policy applies to both channels.
function resolveClipboardReferences(nodes: Nodes[]) {
  const definitions = new Map<string, string>();
  const collect = (children: Nodes[]) => {
    for (const child of children) {
      if (child.type === "definition" && !definitions.has(child.identifier))
        definitions.set(child.identifier, child.url);
      if (hasChildren(child)) collect(child.children);
    }
  };
  collect(nodes);
  if (!definitions.size) return;
  const resolve = (children: Nodes[]) => {
    for (const [index, child] of children.entries()) {
      if (child.type === "linkReference" || child.type === "imageReference") {
        const url = definitions.get(child.identifier);
        if (url)
          children[index] =
            child.type === "linkReference"
              ? { type: "link", url, children: child.children }
              : { type: "image", url, alt: child.alt };
      }
      if (hasChildren(child)) resolve(child.children);
    }
  };
  resolve(nodes);
}

export function renderRichMarkdownForClipboard(markdown: string): RichClipboardPayload {
  const raw = stripDocAudioComments(markdown || "");
  const prepared = separateCompactTables(raw);
  try {
    const ast = parseRichMarkdownAst(prepared);
    resolveClipboardReferences(ast.children);
    const html = renderBlocksHtml(ast.children as Nodes[]);
    const plain = renderBlocksPlainText(ast.children as Nodes[]);
    return { html, plain };
  } catch {
    const fallback = prepared;
    return {
      html: `<p style="${PARAGRAPH_STYLE}">${escapeHtml(fallback).replaceAll("\n", "<br>")}</p>`,
      plain: fallback,
    };
  }
}

async function writeClipboardDualChannel(html: string, plain: string): Promise<boolean> {
  if (typeof navigator === "undefined" || !navigator.clipboard) return false;
  const clipboard = navigator.clipboard;
  const ClipboardItemCtor = globalThis.ClipboardItem;

  if (
    typeof ClipboardItemCtor === "function" &&
    typeof Blob === "function" &&
    typeof clipboard.write === "function"
  ) {
    try {
      const item = new ClipboardItemCtor({
        "text/html": new Blob([html], { type: "text/html" }),
        "text/plain": new Blob([plain], { type: "text/plain" }),
      });
      await clipboard.write([item]);
      return true;
    } catch {
      // Fall back to plain-text write when rich ClipboardItem write is unsupported or denied.
    }
  }

  if (typeof clipboard.writeText === "function") {
    try {
      await clipboard.writeText(plain);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

export async function copyRichMarkdownToClipboard(
  markdown: string,
  mode: "rich" | "raw" = "rich"
): Promise<boolean> {
  if (!markdown) return false;
  if (typeof navigator === "undefined" || !navigator.clipboard) return false;
  if (mode === "raw") {
    if (typeof navigator.clipboard.writeText !== "function") return false;
    try {
      await navigator.clipboard.writeText(markdown);
      return true;
    } catch {
      return false;
    }
  }
  const { html, plain } = renderRichMarkdownForClipboard(markdown);
  return writeClipboardDualChannel(html, plain);
}

export async function copyMarkdownTableToClipboard(
  headers: string[],
  rows: string[][],
  alignments: TableColumnAlignment[] = []
): Promise<boolean> {
  const { html, plain } = renderTableForClipboard(headers, rows, alignments);
  if (!plain && !html) return false;
  return writeClipboardDualChannel(html, plain);
}
