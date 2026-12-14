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
// 2. Real Structured Word (.docx) Generation (lazy-loaded AST → docx)
// ============================================================

export async function buildDocumentDocxBase64(title: string, markdown: string): Promise<string> {
  const { renderMarkdownDocxBase64 } = await import("./ExportDocx.js");
  return renderMarkdownDocxBase64(title, markdown);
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
