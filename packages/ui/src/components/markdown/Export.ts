import { getActiveLocale, t } from "@veloom/shared/I18n.js";
import { stripDocAudioComments } from "@veloom/shared/DocDictationHelpers.js";
import type {
  Nodes,
  Table as MdastTable,
  List as MdastList,
  Code as MdastCode,
  Heading as MdastHeading,
  Link as MdastLink,
  Image as MdastImage,
} from "mdast";
import type { MdxJsxFlowElement, MdxJsxTextElement } from "mdast-util-mdx-jsx";
import { tryGetVeloomClient } from "../../services/VeloomClient.js";
import {
  isRelativeDocumentImage,
  isSafeDocumentImage,
  isSafeRemoteHttpsImage,
  isSafeStandaloneExportUrl,
  parseAlignmentStyle,
  parseDocumentImageSize,
  parseRichMarkdownAst,
  resolveDocumentImagePreviewUrl,
  sanitizeInlineTextStyle,
} from "./RichFormattingPure.js";

export type MarkdownExportFormat = "html" | "docx" | "pdf" | "png" | "markdown" | "print";

export interface MarkdownExportResult {
  ok: boolean;
  filePath?: string;
  canceled?: boolean;
  error?: string;
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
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
          if (isSafeStandaloneExportUrl(link.url)) {
            return `<a href="${escapeHtml(link.url)}" target="_blank" rel="noreferrer">${inner}</a>`;
          }
          if (/^file:\/\//i.test((link.url || "").trim())) {
            return `<code>${inner}</code>`;
          }
          return inner;
        }
        case "image": {
          const img = node as MdastImage;
          const safeSrc = isSafeDocumentImage(img.url);
          if (!safeSrc) return escapeHtml(img.alt || t("mr.export.imageFallback"));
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
  const root = parseRichMarkdownAst(stripDocAudioComments(markdown));
  return renderBlockHtml(root.children as Nodes[]);
}

export function buildStandaloneDocumentHtml(title: string, markdown: string): string {
  const safeTitle = escapeHtml(title || t("mr.doc.untitled"));
  const bodyHtml = renderRichMarkdownToHtml(markdown);
  return `<!doctype html>
<html lang="${getActiveLocale()}">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; object-src 'none';"/>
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

const PRINT_TRIGGER_SCRIPT =
  'addEventListener("load",function(){Promise.all(Array.from(document.images,function(i){return i.complete?0:(i.decode?i.decode().catch(function(){}):0)})).finally(function(){requestAnimationFrame(function(){try{focus();print();parent.postMessage("veloom:print-ok","*");}catch(e){parent.postMessage("veloom:print-err","*");}})})},{once:true});';
const PRINT_TRIGGER_SCRIPT_SHA256 = "e8zYLjS9ZFLpI2DkhUdq1hguiJtHdjZpOMDAc45XvKs=";
const STANDALONE_DOC_CSP_META =
  "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; object-src 'none';\"/>";
const SANDBOXED_PRINT_CSP_META = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; script-src 'sha256-${PRINT_TRIGGER_SCRIPT_SHA256}'; base-uri 'none'; form-action 'none'; object-src 'none';"/>`;

export function buildSandboxedPrintHtml(html: string): string {
  const withCsp = html.includes(STANDALONE_DOC_CSP_META)
    ? html.replace(STANDALONE_DOC_CSP_META, SANDBOXED_PRINT_CSP_META)
    : `${SANDBOXED_PRINT_CSP_META}${html}`;
  const scriptTag = `<script>${PRINT_TRIGGER_SCRIPT}</script>`;
  const bodyCloseIdx = withCsp.search(/<\/body\s*>/i);
  if (bodyCloseIdx >= 0) {
    return `${withCsp.slice(0, bodyCloseIdx)}${scriptTag}${withCsp.slice(bodyCloseIdx)}`;
  }
  return `${withCsp}${scriptTag}`;
}

const PRINT_FALLBACK_TIMEOUT_MS = 20_000;

export function printStandaloneHtml(html: string): Promise<MarkdownExportResult> {
  return new Promise((resolve) => {
    const iframe = document.createElement("iframe");
    iframe.setAttribute("sandbox", "allow-modals allow-scripts");
    iframe.setAttribute("referrerpolicy", "no-referrer");
    iframe.style.position = "fixed";
    iframe.style.right = "0";
    iframe.style.bottom = "0";
    iframe.style.width = "0";
    iframe.style.height = "0";
    iframe.style.border = "0";
    iframe.style.opacity = "0";
    iframe.setAttribute("aria-hidden", "true");

    let settled = false;
    let removeTimer: ReturnType<typeof setTimeout> | null = null;
    let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
    const finish = (result: MarkdownExportResult) => {
      if (settled) return;
      settled = true;
      if (fallbackTimer !== null) {
        clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }
      iframe.onerror = null;
      window.removeEventListener("message", onMessage);
      window.removeEventListener("beforeunload", onUnload);
      removeTimer = setTimeout(() => {
        removeTimer = null;
        iframe.remove();
      }, 600);
      resolve(result);
    };

    const onUnload = () => {
      if (fallbackTimer !== null) {
        clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }
      if (removeTimer !== null) clearTimeout(removeTimer);
      iframe.onerror = null;
      iframe.remove();
    };

    const onMessage = (event: MessageEvent) => {
      if (!iframe.contentWindow || event.source !== iframe.contentWindow || event.origin !== "null") {
        return;
      }
      if (event.data === "veloom:print-ok") {
        finish({ ok: true });
      } else if (event.data === "veloom:print-err") {
        finish({ ok: false, error: t("mr.export.printViewFailed") });
      }
    };

    iframe.onerror = () => {
      finish({ ok: false, error: t("mr.export.printViewFailed") });
    };
    window.addEventListener("message", onMessage);
    window.addEventListener("beforeunload", onUnload, { once: true });
    fallbackTimer = setTimeout(() => {
      finish({ ok: false, error: t("mr.export.printViewFailed") });
    }, PRINT_FALLBACK_TIMEOUT_MS);
    try {
      iframe.srcdoc = buildSandboxedPrintHtml(html);
      document.body.appendChild(iframe);
    } catch (err) {
      finish({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });
}

function splitMarkdownImageDestination(rawDest: string): { url: string; tail: string } {
  const trimmed = rawDest.trim();
  if (trimmed.startsWith("<")) {
    const closeIdx = trimmed.indexOf(">");
    if (closeIdx > 1) {
      return {
        url: trimmed.slice(1, closeIdx).trim(),
        tail: trimmed.slice(closeIdx + 1),
      };
    }
  }
  const trailingTitle = /\s+((?:"[^"]*"|'[^']*'))\s*$/.exec(trimmed);
  if (trailingTitle) {
    return {
      url: trimmed.slice(0, trailingTitle.index).trim(),
      tail: ` ${trailingTitle[1]}`,
    };
  }
  return { url: trimmed, tail: "" };
}

async function rasterizeDataUrlToPng(dataUrl: string): Promise<string | null> {
  if (typeof document === "undefined" || typeof Image === "undefined") return null;
  if (!/^data:image\/(?:webp|svg\+xml|avif|x-icon);base64,/i.test(dataUrl.trim())) return dataUrl;
  try {
    const img = new Image();
    img.src = dataUrl;
    if (typeof img.decode === "function") {
      await img.decode();
    } else {
      await new Promise<void>((resolve, reject) => {
        img.onload = () => resolve();
        img.onerror = () => reject(new Error("image load failed"));
      });
    }
    const width = Math.max(1, img.naturalWidth || img.width || 640);
    const height = Math.max(1, img.naturalHeight || img.height || 400);
    const canvas = document.createElement("canvas");
    canvas.width = Math.min(4096, width);
    canvas.height = Math.min(4096, Math.max(1, Math.round((height * canvas.width) / width)));
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    const pngUrl = canvas.toDataURL("image/png");
    return pngUrl.startsWith("data:image/png;base64,") ? pngUrl : null;
  } catch {
    return null;
  }
}

export interface InlineExportImageOptions {
  forDocx?: boolean;
  /** Remote HTTPS images are NEVER fetched during export unless explicitly confirmed by caller. */
  allowRemoteImages?: boolean;
  fetchRemoteImage?: (url: string) => Promise<string | null>;
  rasterizeToPng?: (dataUrl: string) => Promise<string | null>;
}

export async function inlineLocalImagesForExport(
  markdown: string,
  documentFilePath?: string,
  projectRoot?: string,
  options?: InlineExportImageOptions
): Promise<string> {
  if (!markdown || !markdown.includes("![")) return markdown;

  const fetchRemote =
    options?.fetchRemoteImage ??
    (async (remoteUrl: string) => {
      const fn = tryGetVeloomClient()?.files?.fetchRemoteImageDataUrl;
      if (typeof fn !== "function") return null;
      const res = await fn(remoteUrl).catch(() => null);
      return res?.dataUrl ?? null;
    });
  const rasterize = options?.rasterizeToPng ?? rasterizeDataUrlToPng;
  const resolvedCache = new Map<string, string | null>();
  const MAX_REMOTE_EXPORT_IMAGES = 24;
  const MAX_REMOTE_EXPORT_CHARS = 32_000_000;
  let remoteFetchedCount = 0;
  let remoteFetchedChars = 0;

  const resolveImageUrl = async (rawUrl: string): Promise<string | null> => {
    const clean = rawUrl.trim();
    if (!clean) return null;
    const cacheKey = `${options?.forDocx ? "docx:" : "std:"}${clean}`;
    if (resolvedCache.has(cacheKey)) return resolvedCache.get(cacheKey) ?? null;

    let dataUrl: string | null = null;
    const safeInlineDataUrl = isSafeDocumentImage(clean);
    if (safeInlineDataUrl) {
      dataUrl = safeInlineDataUrl;
    } else if (/^https?:\/\//i.test(clean)) {
      if (options?.allowRemoteImages) {
        const safeHttpsUrl = isSafeRemoteHttpsImage(clean);
        if (
          safeHttpsUrl &&
          remoteFetchedCount < MAX_REMOTE_EXPORT_IMAGES &&
          remoteFetchedChars < MAX_REMOTE_EXPORT_CHARS
        ) {
          remoteFetchedCount += 1;
          const fetched = await fetchRemote(safeHttpsUrl);
          const verifiedDataUrl = fetched ? isSafeDocumentImage(fetched) : null;
          if (verifiedDataUrl && remoteFetchedChars + verifiedDataUrl.length <= MAX_REMOTE_EXPORT_CHARS) {
            remoteFetchedChars += verifiedDataUrl.length;
            dataUrl = verifiedDataUrl;
          }
        }
      }
    } else if (documentFilePath && projectRoot && isRelativeDocumentImage(clean)) {
      dataUrl = await resolveDocumentImagePreviewUrl(clean, documentFilePath, projectRoot);
    }

    if (dataUrl && options?.forDocx && /^data:image\/(?:webp|svg\+xml|avif|x-icon);base64,/i.test(dataUrl)) {
      const converted = await rasterize(dataUrl);
      if (converted) dataUrl = converted;
    }

    resolvedCache.set(cacheKey, dataUrl);
    return dataUrl;
  };

  const lines = markdown.split(/\r?\n/);
  const outLines: string[] = [];
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;

  for (const line of lines) {
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0]!;
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen) {
        inFence = false;
      }
      outLines.push(line);
      continue;
    }
    if (inFence) {
      outLines.push(line);
      continue;
    }

    // 1) Process Markdown image spans ![alt](...) supporting spaces and <...>
    let lineAfterMd = "";
    let cursor = 0;
    while (cursor < line.length) {
      const bangIdx = line.indexOf("![", cursor);
      if (bangIdx < 0) {
        lineAfterMd += line.slice(cursor);
        break;
      }
      const altClose = line.indexOf("](", bangIdx + 2);
      if (altClose < 0) {
        lineAfterMd += line.slice(cursor);
        break;
      }
      let parenDepth = 1;
      let inAngle = false;
      let quoteChar = "";
      let j = altClose + 2;
      for (; j < line.length && parenDepth > 0; j += 1) {
        const ch = line[j]!;
        if (quoteChar) {
          if (ch === quoteChar && line[j - 1] !== "\\") quoteChar = "";
          continue;
        }
        if (inAngle) {
          if (ch === ">") inAngle = false;
          continue;
        }
        if (ch === "<" && j === altClose + 2) {
          inAngle = true;
          continue;
        }
        if (ch === '"' || ch === "'") {
          quoteChar = ch;
          continue;
        }
        if (ch === "(") parenDepth += 1;
        else if (ch === ")") parenDepth -= 1;
      }
      if (parenDepth !== 0) {
        lineAfterMd += line.slice(cursor, altClose + 2);
        cursor = altClose + 2;
        continue;
      }
      lineAfterMd += line.slice(cursor, bangIdx);
      const alt = line.slice(bangIdx + 2, altClose);
      const rawDest = line.slice(altClose + 2, j - 1);
      const { url, tail } = splitMarkdownImageDestination(rawDest);
      const inlined = await resolveImageUrl(url);
      if (inlined) {
        lineAfterMd += `![${alt}](${inlined}${tail})`;
      } else if (/[ ()]/.test(url) && !rawDest.trim().startsWith("<")) {
        lineAfterMd += `![${alt}](<${url}>${tail})`;
      } else {
        lineAfterMd += line.slice(bangIdx, j);
      }
      cursor = j;
    }

    // Keep raw HTML <img> tags inert (matching MarkdownView / RichMarkdownSurface) instead of reviving them.
    outLines.push(lineAfterMd);
  }

  return outLines.join("\n");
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
      : await inlineLocalImagesForExport(markdown, options?.documentFilePath, options?.projectRoot, {
          forDocx: format === "docx",
        });

  if (format === "print") {
    const html = buildStandaloneDocumentHtml(title || baseName, resolvedMarkdown);
    return printStandaloneHtml(html);
  }

  const veloom = tryGetVeloomClient();
  if (!veloom?.files) {
    return { ok: false, error: t("mr.export.serviceUnavailable") };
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
        filters: [{ name: t("mr.export.filterHtml"), extensions: ["html", "htm"] }],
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

    if (format === "png") {
      const html = buildStandaloneDocumentHtml(title || baseName, resolvedMarkdown);
      return await veloom.files.exportHtmlToPng({
        defaultFileName: `${baseName}.png`,
        html,
      });
    }

    if (format === "docx") {
      const base64 = await buildDocumentDocxBase64(title || baseName, resolvedMarkdown);
      return await veloom.files.saveExportFile({
        defaultFileName: `${baseName}.docx`,
        filters: [{ name: t("mr.export.filterDocx"), extensions: ["docx"] }],
        dataBase64: base64,
      });
    }

    return { ok: false, error: t("mr.export.unsupportedFormat", { format }) };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
