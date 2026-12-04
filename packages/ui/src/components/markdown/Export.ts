import {
  AlignmentType,
  BorderStyle,
  Document,
  ExternalHyperlink,
  HeadingLevel,
  ImageRun,
  LevelFormat,
  Packer,
  Paragraph,
  ShadingType,
  Table,
  TableCell,
  TableRow,
  TextRun,
  WidthType,
  type IRunOptions,
} from "docx";
import type { Nodes, Table as MdastTable, List as MdastList, Code as MdastCode, Heading as MdastHeading, Link as MdastLink, Image as MdastImage } from "mdast";
import type { MdxJsxFlowElement, MdxJsxTextElement } from "mdast-util-mdx-jsx";
import {
  isRelativeDocumentImage,
  isSafeDocumentImage,
  isSafeDocumentUrl,
  parseAlignmentStyle,
  parseDocumentImageSize,
  parseRichMarkdownAst,
  resolveDocumentImagePreviewUrl,
  sanitizeInlineTextStyle,
  type MdAlignment,
} from "./RichFormatting.js";

export type MarkdownExportFormat = "html" | "docx" | "pdf" | "markdown" | "print";

export interface MarkdownExportResult {
  ok: boolean;
  filePath?: string;
  canceled?: boolean;
  error?: string;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function safeFileBaseName(title: string): string {
  const cleaned = (title || "document")
    .replace(/\.(?:md|markdown|txt)$/i, "")
    .replace(/[\\/:*?"<>|]+/g, "_")
    .trim();
  return cleaned || "document";
}

function getJsxAttr(node: MdxJsxFlowElement | MdxJsxTextElement, name: string): string {
  const attr = node.attributes.find((a) => a.type === "mdxJsxAttribute" && a.name === name);
  return typeof attr?.value === "string" ? attr.value : "";
}

// ============================================================
// 1. Standalone HTML Rendering (Safe AST → HTML)
// ============================================================

function renderInlineHtml(nodes: Nodes[]): string {
  return nodes
    .map((node) => {
      switch (node.type) {
        case "text":
          return escapeHtml(node.value);
        case "break":
          return "<br/>";
        case "strong":
          return `<strong>${renderInlineHtml(node.children as Nodes[])}</strong>`;
        case "emphasis":
          return `<em>${renderInlineHtml(node.children as Nodes[])}</em>`;
        case "delete":
          return `<del>${renderInlineHtml(node.children as Nodes[])}</del>`;
        case "inlineCode":
          return `<code>${escapeHtml(node.value)}</code>`;
        case "link": {
          const link = node as MdastLink;
          const inner = renderInlineHtml(link.children as Nodes[]) || escapeHtml(link.url);
          if (isSafeDocumentUrl(link.url)) {
            return `<a href="${escapeHtml(link.url)}" target="_blank" rel="noreferrer">${inner}</a>`;
          }
          return inner;
        }
        case "image": {
          const img = node as MdastImage;
          const safeSrc = isSafeDocumentImage(img.url);
          if (!safeSrc) return escapeHtml(img.alt || "[图片]");
          const sized = parseDocumentImageSize(img.title);
          const dimAttrs = sized ? ` width="${sized.width}" height="${sized.height}"` : "";
          const titleAttr = sized?.title
            ? ` title="${escapeHtml(sized.title)}"`
            : img.title && !sized
              ? ` title="${escapeHtml(img.title)}"`
              : "";
          return `<img src="${escapeHtml(safeSrc)}" alt="${escapeHtml(img.alt || "")}"${dimAttrs}${titleAttr}/>`;
        }
        case "html":
          return escapeHtml(node.value);
        default: {
          // highlight mark from mdast-util-highlight-mark
          if ((node as { type: string }).type === "highlight") {
            const children = ((node as { children?: Nodes[] }).children ?? []) as Nodes[];
            return `<mark>${renderInlineHtml(children)}</mark>`;
          }
          if (node.type === "mdxJsxTextElement") {
            const el = node as MdxJsxTextElement;
            const inner = renderInlineHtml(el.children as Nodes[]);
            if (el.name === "u" || el.name === "sub" || el.name === "sup" || el.name === "mark") {
              return `<${el.name}>${inner}</${el.name}>`;
            }
            if (el.name === "span") {
              const safeStyle = sanitizeInlineTextStyle(getJsxAttr(el, "style"));
              return safeStyle ? `<span style="${escapeHtml(safeStyle)}">${inner}</span>` : inner;
            }
            return inner;
          }
          if ("children" in node && Array.isArray(node.children)) {
            return renderInlineHtml(node.children as Nodes[]);
          }
          return "";
        }
      }
    })
    .join("");
}

function renderBlockHtml(nodes: Nodes[]): string {
  return nodes
    .map((node) => {
      switch (node.type) {
        case "heading": {
          const h = node as MdastHeading;
          const depth = Math.min(6, Math.max(1, h.depth));
          return `<h${depth}>${renderInlineHtml(h.children as Nodes[])}</h${depth}>`;
        }
        case "paragraph":
          return `<p>${renderInlineHtml(node.children as Nodes[])}</p>`;
        case "blockquote":
          return `<blockquote>${renderBlockHtml(node.children as Nodes[])}</blockquote>`;
        case "thematicBreak":
          return "<hr/>";
        case "code": {
          const c = node as MdastCode;
          const langAttr = c.lang ? ` data-lang="${escapeHtml(c.lang)}"` : "";
          return `<pre${langAttr}><code>${escapeHtml(c.value)}</code></pre>`;
        }
        case "list": {
          const list = node as MdastList;
          const tag = list.ordered ? "ol" : "ul";
          const startAttr = list.ordered && list.start && list.start !== 1 ? ` start="${list.start}"` : "";
          const items = list.children
            .map((item) => {
              const check =
                typeof item.checked === "boolean"
                  ? `<input type="checkbox" disabled${item.checked ? " checked" : ""}/> `
                  : "";
              const body = renderBlockHtml(item.children as Nodes[]);
              const cls = typeof item.checked === "boolean" ? ' class="task-item"' : "";
              return `<li${cls}>${check}${body}</li>`;
            })
            .join("");
          return `<${tag}${startAttr}>${items}</${tag}>`;
        }
        case "table": {
          const tbl = node as MdastTable;
          const aligns = tbl.align ?? [];
          const [headRow, ...bodyRows] = tbl.children;
          const thead = headRow
            ? `<thead><tr>${headRow.children
                .map((cell, ci) => {
                  const align = aligns[ci] ? ` style="text-align:${aligns[ci]}"` : "";
                  return `<th${align}>${renderInlineHtml(cell.children as Nodes[])}</th>`;
                })
                .join("")}</tr></thead>`
            : "";
          const tbody = bodyRows.length
            ? `<tbody>${bodyRows
                .map(
                  (row) =>
                    `<tr>${row.children
                      .map((cell, ci) => {
                        const align = aligns[ci] ? ` style="text-align:${aligns[ci]}"` : "";
                        return `<td${align}>${renderInlineHtml(cell.children as Nodes[])}</td>`;
                      })
                      .join("")}</tr>`
                )
                .join("")}</tbody>`
            : "";
          return `<table>${thead}${tbody}</table>`;
        }
        case "mdxJsxFlowElement": {
          const el = node as MdxJsxFlowElement;
          const align = parseAlignmentStyle(getJsxAttr(el, "style"));
          const inner = renderBlockHtml(el.children as Nodes[]);
          return align ? `<div style="text-align:${align}">${inner}</div>` : inner;
        }
        case "html":
          return `<p>${escapeHtml(node.value)}</p>`;
        default:
          if ("children" in node && Array.isArray(node.children)) {
            return renderBlockHtml(node.children as Nodes[]);
          }
          return "";
      }
    })
    .join("\n");
}

export function renderRichMarkdownToHtml(markdown: string): string {
  const root = parseRichMarkdownAst(markdown);
  return renderBlockHtml(root.children as Nodes[]);
}

export function buildStandaloneDocumentHtml(title: string, markdown: string): string {
  const safeTitle = escapeHtml(title || "未命名文档");
  const bodyHtml = renderRichMarkdownToHtml(markdown);
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data: https: http:;"/>
<title>${safeTitle}</title>
<style>
:root{color:#16191d;background:#ffffff;font:15px/1.75 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",system-ui,sans-serif}
body{margin:0;padding:0;background:#ffffff;color:#16191d}
article{max-width:860px;margin:0 auto;padding:36px 28px 56px;overflow-wrap:anywhere}
.doc-title{margin:0 0 24px;padding-bottom:14px;border-bottom:1px solid #d9dce0;font-size:26px;line-height:1.35;font-weight:700}
h1,h2,h3,h4,h5,h6{line-height:1.38;font-weight:650;margin:1.4em 0 0.55em;break-after:avoid}
h1{font-size:24px}h2{font-size:20px}h3{font-size:17px}h4{font-size:15.5px}
p{margin:0.55em 0 0.85em}
a{color:#111111;text-decoration:underline;text-underline-offset:2px}
mark{background:#fae399;color:inherit;padding:0 0.14em;border-radius:3px}
blockquote{margin:0.8em 0;padding:4px 0 4px 14px;border-left:2.5px solid #c9cdd4;color:#525966}
hr{border:0;border-top:1px solid #e2e5ea;margin:20px 0}
pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#f4f5f7;border:1px solid #e5e7eb;border-radius:8px;padding:12px 14px;font:13px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace;margin:14px 0}
:not(pre)>code{padding:1px 5px;border-radius:4px;background:#f4f5f7;border:1px solid #e5e7eb;font:0.875em ui-monospace,SFMono-Regular,Menlo,monospace}
ul,ol{padding-left:1.6em;margin:0.55em 0 0.85em}
li{margin:0.25em 0}
li.task-item{list-style:none;margin-left:-1.3em}
li.task-item>p{display:inline;margin:0}
table{border-collapse:collapse;width:100%;max-width:100%;margin:16px 0;font-size:14px}
th,td{border:1px solid #d9dce0;padding:7px 11px;text-align:left;vertical-align:top}
th{background:#f4f5f7;font-weight:600}
thead{display:table-header-group}
tr,img{break-inside:avoid}
img{max-width:100%;height:auto;border-radius:6px;display:block;margin:10px 0}
@page{size:A4;margin:15mm}
@media print{article{padding:0;max-width:none}a{color:inherit}}
</style>
</head>
<body>
<article>
<h1 class="doc-title">${safeTitle}</h1>
${bodyHtml}
</article>
</body>
</html>`;
}

// ============================================================
// 2. Real Structured Word (.docx) Generation (AST → docx)
// ============================================================

const DOCX_FONT = {
  ascii: "Microsoft YaHei",
  hAnsi: "Microsoft YaHei",
  eastAsia: "Microsoft YaHei",
};
const DOCX_LANG = { value: "zh-CN", eastAsia: "zh-CN" };
const DOCX_HEADINGS = [
  HeadingLevel.HEADING_1,
  HeadingLevel.HEADING_2,
  HeadingLevel.HEADING_3,
  HeadingLevel.HEADING_4,
  HeadingLevel.HEADING_5,
  HeadingLevel.HEADING_6,
] as const;
const DOCX_BORDER_EDGE = { style: BorderStyle.SINGLE, size: 4, color: "C9CDD4" };
const DOCX_CELL_BORDERS = {
  top: DOCX_BORDER_EDGE,
  bottom: DOCX_BORDER_EDGE,
  left: DOCX_BORDER_EDGE,
  right: DOCX_BORDER_EDGE,
};
const ORDERED_LIST_REF = "veloom-ordered";

const ORDERED_NUMBERING_CONFIG = {
  reference: ORDERED_LIST_REF,
  levels: Array.from({ length: 9 }, (_, level) => ({
    level,
    format: LevelFormat.DECIMAL,
    text: `%${level + 1}.`,
    alignment: AlignmentType.START,
    style: { paragraph: { indent: { left: 480 + 360 * level, hanging: 300 } } },
  })),
};

type DocxInline = TextRun | ExternalHyperlink | ImageRun;

function toDocxAlign(align?: string | null) {
  switch (align) {
    case "center":
      return AlignmentType.CENTER;
    case "right":
      return AlignmentType.RIGHT;
    case "justify":
      return AlignmentType.JUSTIFIED;
    case "left":
      return AlignmentType.LEFT;
    default:
      return undefined;
  }
}

function cssRuleValue(cssText: string, prop: string): string | undefined {
  const prefix = `${prop.toLowerCase()}:`;
  for (const raw of cssText.split(";")) {
    const trimmed = raw.trim();
    if (trimmed.toLowerCase().startsWith(prefix)) {
      return trimmed.slice(prefix.length).trim();
    }
  }
  return undefined;
}

function hex6(color?: string): string | undefined {
  const m = /^#([\da-f]{6})$/i.exec((color || "").trim());
  return m ? m[1].toUpperCase() : undefined;
}

function decodeDataUrlImage(url: string): {
  type: "png" | "jpg" | "gif" | "bmp";
  bytes: Uint8Array;
} | null {
  const m = /^data:image\/(png|jpeg|jpg|gif|bmp);base64,([A-Za-z0-9+/=]+)$/i.exec(url.trim());
  if (!m) return null;
  const rawType = m[1].toLowerCase();
  const type = rawType === "jpeg" ? "jpg" : (rawType as "png" | "jpg" | "gif" | "bmp");
  try {
    const bin = atob(m[2]);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    return { type, bytes };
  } catch {
    return null;
  }
}

function astInlineToDocx(
  nodes: Nodes[],
  style: IRunOptions = { font: DOCX_FONT, language: DOCX_LANG }
): DocxInline[] {
  return nodes.flatMap<DocxInline>((node) => {
    switch (node.type) {
      case "text":
        return node.value ? [new TextRun({ ...style, text: node.value })] : [];
      case "break":
        return [new TextRun({ ...style, break: 1 })];
      case "strong":
        return astInlineToDocx(node.children as Nodes[], { ...style, bold: true });
      case "emphasis":
        return astInlineToDocx(node.children as Nodes[], { ...style, italics: true });
      case "delete":
        return astInlineToDocx(node.children as Nodes[], { ...style, strike: true });
      case "inlineCode":
        return [
          new TextRun({
            ...style,
            text: node.value,
            font: "Courier New",
            shading: style.shading ?? { type: ShadingType.CLEAR, fill: "F4F5F7" },
          }),
        ];
      case "link": {
        const link = node as MdastLink;
        const inner = astInlineToDocx(link.children as Nodes[], { ...style, underline: {} });
        if (/^(?:https?:\/\/|mailto:)/i.test(link.url)) {
          return [new ExternalHyperlink({ link: link.url, children: inner })];
        }
        return inner;
      }
      case "image": {
        const img = node as MdastImage;
        const decoded = decodeDataUrlImage(img.url);
        if (!decoded) {
          return img.alt ? [new TextRun({ ...style, text: `[图片: ${img.alt}]` })] : [];
        }
        const sized = parseDocumentImageSize(img.title);
        const width = Math.min(sized?.width || 480, 580);
        const height = sized ? Math.max(1, Math.round((sized.height * width) / sized.width)) : Math.round(width * 0.62);
        return [
          new ImageRun({
            type: decoded.type,
            data: decoded.bytes,
            transformation: { width, height },
            altText: {
              title: img.alt || "图片",
              description: img.alt || "图片",
              name: img.alt || "图片",
            },
          }),
        ];
      }
      case "html":
        return node.value ? [new TextRun({ ...style, text: node.value })] : [];
      default: {
        if ((node as { type: string }).type === "highlight") {
          const children = ((node as { children?: Nodes[] }).children ?? []) as Nodes[];
          return astInlineToDocx(children, {
            ...style,
            shading: { type: ShadingType.CLEAR, fill: "FAE399" },
          });
        }
        if (node.type === "mdxJsxTextElement") {
          const el = node as MdxJsxTextElement;
          let next: IRunOptions = style;
          if (el.name === "u") next = { ...style, underline: {} };
          else if (el.name === "sub") next = { ...style, subScript: true };
          else if (el.name === "sup") next = { ...style, superScript: true };
          else if (el.name === "mark") {
            next = { ...style, shading: { type: ShadingType.CLEAR, fill: "FAE399" } };
          } else if (el.name === "span") {
            const safeStyle = sanitizeInlineTextStyle(getJsxAttr(el, "style"));
            const fontSize = cssRuleValue(safeStyle, "font-size");
            const px = fontSize ? parseFloat(fontSize) : NaN;
            const col = hex6(cssRuleValue(safeStyle, "color"));
            const bg = hex6(cssRuleValue(safeStyle, "background-color"));
            next = {
              ...style,
              ...(px > 0 ? { size: Math.round(px * 1.5) } : {}),
              ...(col ? { color: col } : {}),
              ...(bg ? { shading: { type: ShadingType.CLEAR, fill: bg } } : {}),
            };
          }
          return astInlineToDocx(el.children as Nodes[], next);
        }
        if ("children" in node && Array.isArray(node.children)) {
          return astInlineToDocx(node.children as Nodes[], style);
        }
        return [];
      }
    }
  });
}

function astBlocksToDocx(
  nodes: Nodes[],
  inheritedAlign?: MdAlignment,
  listDepth = 0,
  nextInstance?: () => number
): (Paragraph | Table)[] {
  let localInstance = 0;
  const allocateInstance = nextInstance ?? (() => ++localInstance);

  return nodes.flatMap<Paragraph | Table>((node) => {
    switch (node.type) {
      case "heading": {
        const h = node as MdastHeading;
        const levelIdx = Math.min(6, Math.max(1, h.depth)) - 1;
        return [
          new Paragraph({
            alignment: toDocxAlign(inheritedAlign),
            heading: DOCX_HEADINGS[levelIdx],
            keepNext: true,
            children: astInlineToDocx(h.children as Nodes[]),
          }),
        ];
      }
      case "paragraph":
        return [
          new Paragraph({
            alignment: toDocxAlign(inheritedAlign),
            children: astInlineToDocx(node.children as Nodes[]),
          }),
        ];
      case "blockquote": {
        const innerBlocks = astBlocksToDocx(
          node.children as Nodes[],
          inheritedAlign,
          listDepth,
          allocateInstance
        );
        // Wrap single/multiple paragraphs with left quote border
        return innerBlocks.map((blk) => {
          if (blk instanceof Table) return blk;
          return blk;
        }).length > 0
          ? (node.children as Nodes[]).flatMap((child) => {
              if (child.type === "paragraph") {
                return [
                  new Paragraph({
                    alignment: toDocxAlign(inheritedAlign),
                    indent: { left: 360 },
                    border: { left: DOCX_BORDER_EDGE },
                    children: astInlineToDocx(child.children as Nodes[], {
                      font: DOCX_FONT,
                      language: DOCX_LANG,
                      color: "525966",
                    }),
                  }),
                ];
              }
              return astBlocksToDocx([child], inheritedAlign, listDepth, allocateInstance);
            })
          : [];
      }
      case "thematicBreak":
        return [
          new Paragraph({
            border: { bottom: DOCX_BORDER_EDGE },
            children: [new TextRun({ text: "" })],
          }),
        ];
      case "code": {
        const c = node as MdastCode;
        const lines = (c.value || "").split("\n");
        return lines.map(
          (line) =>
            new Paragraph({
              shading: { type: ShadingType.CLEAR, fill: "F4F5F7" },
              indent: { left: 200, right: 200 },
              spacing: { before: 40, after: 40, line: 280 },
              children: [
                new TextRun({
                  text: line || " ",
                  font: "Courier New",
                  size: 19,
                }),
              ],
            })
        );
      }
      case "list": {
        const list = node as MdastList;
        const ordered = Boolean(list.ordered);
        const instance = ordered ? allocateInstance() : 0;
        const level = Math.min(listDepth, 8);
        return list.children.flatMap<Paragraph | Table>((item) => {
          const nestedLists = item.children.filter((c) => c.type === "list") as Nodes[];
          const nonList = item.children.filter((c) => c.type !== "list") as Nodes[];
          const inlineNodes: Nodes[] = nonList.flatMap((c) =>
            c.type === "paragraph" ? (c.children as Nodes[]) : [c]
          );
          const taskPrefix =
            typeof item.checked === "boolean"
              ? [new TextRun({ font: DOCX_FONT, language: DOCX_LANG, text: item.checked ? "☑ " : "☐ " })]
              : [];
          const listProps =
            typeof item.checked === "boolean"
              ? { indent: { left: 360 + level * 320 } }
              : ordered
                ? { numbering: { reference: ORDERED_LIST_REF, level, instance } }
                : { bullet: { level } };

          return [
            new Paragraph({
              alignment: toDocxAlign(inheritedAlign),
              ...listProps,
              children: [...taskPrefix, ...astInlineToDocx(inlineNodes)],
            }),
            ...astBlocksToDocx(nestedLists, inheritedAlign, listDepth + 1, allocateInstance),
          ];
        });
      }
      case "table": {
        const tbl = node as MdastTable;
        const aligns = tbl.align ?? [];
        const rows = tbl.children.map((row, rIdx) => {
          const isHeader = rIdx === 0;
          return new TableRow({
            tableHeader: isHeader,
            cantSplit: true,
            children: row.children.map((cell, cIdx) =>
              new TableCell({
                borders: DOCX_CELL_BORDERS,
                shading: isHeader ? { type: ShadingType.CLEAR, fill: "F4F5F7" } : undefined,
                children: [
                  new Paragraph({
                    alignment: toDocxAlign(aligns[cIdx]),
                    children: astInlineToDocx(cell.children as Nodes[], {
                      font: DOCX_FONT,
                      language: DOCX_LANG,
                      bold: isHeader,
                    }),
                  }),
                ],
              })
            ),
          });
        });
        return rows.length > 0
          ? [new Table({ rows, width: { size: 100, type: WidthType.PERCENTAGE } })]
          : [];
      }
      case "mdxJsxFlowElement": {
        const el = node as MdxJsxFlowElement;
        const nextAlign = parseAlignmentStyle(getJsxAttr(el, "style")) ?? inheritedAlign;
        return astBlocksToDocx(el.children as Nodes[], nextAlign, listDepth, allocateInstance);
      }
      case "html":
        return [
          new Paragraph({
            alignment: toDocxAlign(inheritedAlign),
            children: [new TextRun({ font: DOCX_FONT, language: DOCX_LANG, text: node.value })],
          }),
        ];
      default:
        return [];
    }
  });
}

export async function buildDocumentDocxBase64(title: string, markdown: string): Promise<string> {
  const root = parseRichMarkdownAst(markdown);
  const blocks = astBlocksToDocx(root.children as Nodes[]);
  const doc = new Document({
    title: title || "未命名文档",
    creator: "Veloom",
    styles: {
      default: {
        document: {
          run: { font: DOCX_FONT, language: DOCX_LANG, size: 21 },
          paragraph: { spacing: { after: 120, line: 340 } },
        },
      },
    },
    numbering: { config: [ORDERED_NUMBERING_CONFIG] },
    sections: [
      {
        properties: {
          page: { size: { width: 11906, height: 16838 } },
        },
        children: [
          new Paragraph({
            heading: HeadingLevel.TITLE,
            children: [new TextRun({ font: DOCX_FONT, language: DOCX_LANG, text: title || "未命名文档" })],
          }),
          ...blocks,
        ],
      },
    ],
  });
  return Packer.toBase64String(doc);
}

// ============================================================
// 3. Print Helper & Unified Export Dispatcher
// ============================================================

function printStandaloneHtml(html: string): Promise<MarkdownExportResult> {
  return new Promise((resolve) => {
    const iframe = document.createElement("iframe");
    iframe.style.position = "fixed";
    iframe.style.right = "0";
    iframe.style.bottom = "0";
    iframe.style.width = "0";
    iframe.style.height = "0";
    iframe.style.border = "0";
    iframe.style.opacity = "0";
    iframe.setAttribute("aria-hidden", "true");
    document.body.appendChild(iframe);

    const cleanup = () => {
      setTimeout(() => {
        iframe.remove();
      }, 600);
    };

    try {
      const win = iframe.contentWindow;
      const doc = iframe.contentDocument ?? win?.document;
      if (!win || !doc) {
        cleanup();
        resolve({ ok: false, error: "无法创建打印视图" });
        return;
      }
      doc.open();
      doc.write(html);
      doc.close();
      setTimeout(() => {
        try {
          win.focus();
          win.print();
          cleanup();
          resolve({ ok: true });
        } catch (err) {
          cleanup();
          resolve({ ok: false, error: err instanceof Error ? err.message : String(err) });
        }
      }, 120);
    } catch (err) {
      cleanup();
      resolve({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });
}

export async function inlineLocalImagesForExport(
  markdown: string,
  documentFilePath?: string,
  projectRoot?: string
): Promise<string> {
  if (!documentFilePath || !projectRoot || !markdown.includes("![")) return markdown;
  const imageRegex = /!\[([^\]]*)\]\(([^)\s]+)([^)]*)\)/g;
  const matches = Array.from(markdown.matchAll(imageRegex));
  if (matches.length === 0) return markdown;

  const replacements = new Map<string, string>();
  for (const m of matches) {
    const rawUrl = m[2];
    if (!rawUrl || replacements.has(rawUrl) || !isRelativeDocumentImage(rawUrl)) continue;
    const dataUrl = await resolveDocumentImagePreviewUrl(rawUrl, documentFilePath, projectRoot);
    if (dataUrl) replacements.set(rawUrl, dataUrl);
  }
  if (replacements.size === 0) return markdown;

  return markdown.replace(imageRegex, (full, alt: string, url: string, tail: string) => {
    const resolved = replacements.get(url);
    return resolved ? `![${alt}](${resolved}${tail})` : full;
  });
}

export async function exportMarkdownToFile(
  title: string,
  markdown: string,
  format: MarkdownExportFormat,
  options?: { documentFilePath?: string; projectRoot?: string }
): Promise<MarkdownExportResult> {
  const baseName = safeFileBaseName(title);
  const resolvedMarkdown =
    format === "markdown"
      ? markdown
      : await inlineLocalImagesForExport(markdown, options?.documentFilePath, options?.projectRoot);

  if (format === "print") {
    const html = buildStandaloneDocumentHtml(title || baseName, resolvedMarkdown);
    return printStandaloneHtml(html);
  }

  const veloom = window.veloom;
  if (!veloom?.files) {
    return { ok: false, error: "导出服务不可用" };
  }

  try {
    if (format === "markdown") {
      return await veloom.files.saveExportFile({
        defaultFileName: `${baseName}.md`,
        filters: [{ name: "Markdown", extensions: ["md", "markdown"] }],
        textContent: markdown,
      });
    }

    if (format === "html") {
      const html = buildStandaloneDocumentHtml(title || baseName, resolvedMarkdown);
      return await veloom.files.saveExportFile({
        defaultFileName: `${baseName}.html`,
        filters: [{ name: "HTML 网页", extensions: ["html", "htm"] }],
        textContent: html,
      });
    }

    if (format === "pdf") {
      const html = buildStandaloneDocumentHtml(title || baseName, resolvedMarkdown);
      return await veloom.files.exportHtmlToPdf({
        defaultFileName: `${baseName}.pdf`,
        html,
      });
    }

    if (format === "docx") {
      const base64 = await buildDocumentDocxBase64(title || baseName, resolvedMarkdown);
      return await veloom.files.saveExportFile({
        defaultFileName: `${baseName}.docx`,
        filters: [{ name: "Word 文档", extensions: ["docx"] }],
        dataBase64: base64,
      });
    }

    return { ok: false, error: `不支持的导出格式: ${format}` };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
