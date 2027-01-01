import { dirnameWorkspacePath, resolvePathWithinRoot } from "@veloom/shared/WorkspacePath.js";
import type { Html, Nodes, Parent, Root } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { highlightMarkFromMarkdown } from "mdast-util-highlight-mark";
import type { MdxJsxFlowElement, MdxJsxTextElement } from "mdast-util-mdx-jsx";
import { gfm } from "micromark-extension-gfm";
import { highlightMark } from "micromark-extension-highlight-mark";
import { tryGetVeloomClient } from "../../services/VeloomClient.js";

export const MD_FONT_SIZES = [12, 14, 16, 18, 20, 24, 28, 32] as const;

export const MD_TEXT_COLORS = [
  { id: "red", nameKey: "mr.color.red", value: "#a92b3a" },
  { id: "orange", nameKey: "mr.color.orange", value: "#8c4810" },
  { id: "green", nameKey: "mr.color.green", value: "#216347" },
  { id: "blue", nameKey: "mr.color.blue", value: "#23519f" },
  { id: "purple", nameKey: "mr.color.purple", value: "#693696" },
  { id: "gray", nameKey: "mr.color.gray", value: "#525966" },
] as const;

export const MD_HIGHLIGHT_COLORS = [
  { id: "yellow", nameKey: "mr.color.yellow", value: "#fae399" },
  { id: "green", nameKey: "mr.color.green", value: "#cef0d7" },
  { id: "blue", nameKey: "mr.color.blue", value: "#d1e6ff" },
  { id: "pink", nameKey: "mr.color.pink", value: "#f6d4e4" },
  { id: "purple", nameKey: "mr.color.purple", value: "#e8dcf8" },
] as const;

export const MD_ALIGNMENTS = ["left", "center", "right", "justify"] as const;
export type MdAlignment = (typeof MD_ALIGNMENTS)[number];

export interface InlineFormatState {
  flags: number;
  css: string;
}

export interface SelectionAppearance {
  fontSize: string;
  color: string;
  marker: string;
}

// Compatible with both Veloom and EverCalc image size title markers
const IMAGE_SIZE_SUFFIX = /(?:^| )\[(?:veloom|evercalc)-image-size=([1-9]\d{0,5})x([1-9]\d{0,5})\]$/u;

export function parseDocumentImageSize(title: string | null | undefined):
  | {
      title: string;
      width: number;
      height: number;
    }
  | undefined {
  if (!title) return undefined;
  const match = IMAGE_SIZE_SUFFIX.exec(title);
  if (!match) return undefined;
  return {
    title: title.slice(0, match.index),
    width: Number(match[1]),
    height: Number(match[2]),
  };
}

export function formatSizedImageTitle(
  title: string | undefined,
  width: number,
  height: number
): string | undefined {
  const w = Math.round(width);
  const h = Math.round(height);
  if (!(w > 0 && h > 0)) return title;
  const cleaned = parseDocumentImageSize(title)?.title ?? title ?? "";
  const suffix = `[veloom-image-size=${w}x${h}]`;
  return cleaned ? `${cleaned} ${suffix}` : suffix;
}

/**
 * Strictly allowlists safe inline CSS properties matching the editor palette.
 * Returns normalized CSS string (e.g. "font-size: 18px; color: #23519f;") or "".
 */
export function sanitizeInlineTextStyle(input: string): string {
  if (!input) return "";
  return input
    .split(";")
    .map((rule) => rule.trim().toLowerCase())
    .flatMap((rule) => {
      const size = /^font-size:\s*(\d+)px$/.exec(rule)?.[1];
      const color = /^color:\s*(#[\da-f]{6})$/.exec(rule)?.[1];
      const background = /^background-color:\s*(#[\da-f]{6})$/.exec(rule)?.[1];
      if (size && MD_FONT_SIZES.some((v) => String(v) === size)) {
        return [`font-size: ${size}px;`];
      }
      if (color && MD_TEXT_COLORS.some((c) => c.value === color)) {
        return [`color: ${color};`];
      }
      if (background && MD_HIGHLIGHT_COLORS.some((c) => c.value === background)) {
        return [`background-color: ${background};`];
      }
      return [];
    })
    .join(" ");
}

export function parseAlignmentStyle(input: string): MdAlignment | null {
  const m = /^text-align:\s*(left|center|right|justify)\s*;?$/i.exec((input || "").trim());
  if (!m) return null;
  const align = m[1].toLowerCase() as MdAlignment;
  return MD_ALIGNMENTS.includes(align) ? align : null;
}

export function parseInlineCssObject(cssText: string): Record<string, string> {
  const out: Record<string, string> = {};
  const safe = sanitizeInlineTextStyle(cssText);
  if (!safe) return out;
  for (const part of safe.split(";")) {
    const idx = part.indexOf(":");
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k === "font-size") out.fontSize = v;
    else if (k === "color") out.color = v;
    else if (k === "background-color") out.backgroundColor = v;
  }
  return out;
}

export const BLOCK_ANCHOR_PATTERN =
  /^(?:vl|ec)-block-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isBlockAnchor(value: string): boolean {
  return BLOCK_ANCHOR_PATTERN.test(value);
}

const UNSAFE_DOCUMENT_URL_CHARS_RE =
  /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;

function isSafeHttpWebUrl(trimmed: string): boolean {
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password) return false;
    return true;
  } catch {
    return false;
  }
}

export function isSafeDocumentUrl(url: string): boolean {
  const trimmed = (url || "").trim();
  if (!trimmed || UNSAFE_DOCUMENT_URL_CHARS_RE.test(trimmed)) return false;
  if (/^https?:\/\//i.test(trimmed)) return isSafeHttpWebUrl(trimmed);
  if (/^(?:mailto:|file:\/\/|#|\/|\.\.?\/)/i.test(trimmed)) return true;
  return false;
}

/**
 * Strict URL allowlist for standalone exported HTML documents: permits only
 * valid HTTP(S) without embedded credentials, `mailto:`, and `#fragment` anchors.
 * Explicitly blocks `file://` (including UNC shares) and all unknown URI schemes.
 */
export function isSafeStandaloneExportUrl(url: string): boolean {
  const trimmed = (url || "").trim();
  if (!trimmed || UNSAFE_DOCUMENT_URL_CHARS_RE.test(trimmed)) return false;
  if (/^https?:\/\//i.test(trimmed)) return isSafeHttpWebUrl(trimmed);
  if (/^(?:mailto:|#)/i.test(trimmed)) return true;
  return false;
}

export function isRelativeDocumentImage(url: string): boolean {
  const trimmed = (url || "").trim();
  if (!trimmed || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(trimmed)) return false;
  if (trimmed.includes("\\") || trimmed.startsWith("/")) return false;
  return /\.(?:png|jpe?g|webp|gif|bmp|svg)(?:[?#].*)?$/i.test(trimmed);
}

const UNSAFE_REMOTE_IMAGE_URL_CHARS_RE =
  /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;

export function isRemoteDocumentImage(url: string): string | null {
  const trimmed = (url || "").trim();
  if (!trimmed || !/^https?:\/\//i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") return trimmed;
  } catch {
    return null;
  }
  return null;
}

export function isSafeRemoteHttpsImage(url: string): string | null {
  const trimmed = (url || "").trim();
  if (!trimmed || UNSAFE_REMOTE_IMAGE_URL_CHARS_RE.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

export function getRemoteImageDisplayHost(url: string): string {
  const trimmed = (url || "").trim().replace(UNSAFE_REMOTE_IMAGE_URL_CHARS_RE, "");
  try {
    const parsed = new URL(trimmed);
    return parsed.host || trimmed.slice(0, 64);
  } catch {
    return trimmed.slice(0, 64);
  }
}

export function isSafeDocumentImage(url: string): string | null {
  const trimmed = (url || "").trim();
  if (!trimmed) return null;
  if (/^data:image\/(?:png|jpeg|jpg|webp|gif|bmp|avif|x-icon|svg\+xml);base64,/i.test(trimmed)) {
    return trimmed;
  }
  return null;
}

export function isAcceptedDocumentImageSource(url: string): string | null {
  const safe = isSafeDocumentImage(url);
  if (safe) return safe;
  if (isRelativeDocumentImage(url)) return url.trim();
  return null;
}

/**
 * Resolves a relative image path against a Markdown file's directory while strictly confining
 * the result within projectRoot (prevents directory traversal).
 */
export function resolveRelativeLocalImagePath(
  src: string,
  documentFilePath?: string,
  projectRoot?: string
): string | null {
  if (!projectRoot || !isRelativeDocumentImage(src)) return null;
  const rawClean = src.trim().split(/[?#]/)[0] || "";
  let cleanSrc = rawClean;
  try {
    cleanSrc = decodeURIComponent(rawClean);
  } catch {
    cleanSrc = rawClean;
  }
  const baseDir = documentFilePath ? dirnameWorkspacePath(documentFilePath) : projectRoot;
  return resolvePathWithinRoot(cleanSrc, baseDir, projectRoot, true);
}

export const MAX_LOCAL_IMAGE_CACHE_ENTRIES = 64;
export const MAX_LOCAL_IMAGE_CACHE_BYTES = 48 * 1024 * 1024;

const localImageDataUrlCache = new Map<string, string>();
let localImageDataUrlCacheBytes = 0;

function imageCacheEntryBytes(value: string): number {
  return value.length * 2;
}

function normalizeCachePath(raw: string): string {
  return raw.replaceAll("\\", "/");
}

export function getLocalImageDataUrlCacheStats(): { entries: number; bytes: number } {
  return { entries: localImageDataUrlCache.size, bytes: localImageDataUrlCacheBytes };
}

export function setLocalImageDataUrlCacheEntry(localPath: string, dataUrl: string): void {
  const key = normalizeCachePath(localPath);
  const existing = localImageDataUrlCache.get(key);
  if (existing !== undefined) {
    localImageDataUrlCacheBytes -= imageCacheEntryBytes(existing);
    localImageDataUrlCache.delete(key);
  }
  const entryBytes = imageCacheEntryBytes(dataUrl);
  if (entryBytes > MAX_LOCAL_IMAGE_CACHE_BYTES) {
    return;
  }
  while (
    localImageDataUrlCache.size > 0 &&
    (localImageDataUrlCache.size >= MAX_LOCAL_IMAGE_CACHE_ENTRIES ||
      localImageDataUrlCacheBytes + entryBytes > MAX_LOCAL_IMAGE_CACHE_BYTES)
  ) {
    const oldestKey = localImageDataUrlCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldestVal = localImageDataUrlCache.get(oldestKey);
    if (oldestVal !== undefined) localImageDataUrlCacheBytes -= imageCacheEntryBytes(oldestVal);
    localImageDataUrlCache.delete(oldestKey);
  }
  localImageDataUrlCache.set(key, dataUrl);
  localImageDataUrlCacheBytes += entryBytes;
}

export function getLocalImageDataUrlCacheEntry(localPath: string): string | undefined {
  const key = normalizeCachePath(localPath);
  const cached = localImageDataUrlCache.get(key);
  if (cached === undefined) return undefined;
  localImageDataUrlCache.delete(key);
  localImageDataUrlCache.set(key, cached);
  return cached;
}

export function invalidateLocalImageDataUrlCache(pathPrefix?: string): void {
  if (!pathPrefix) {
    localImageDataUrlCache.clear();
    localImageDataUrlCacheBytes = 0;
    return;
  }
  const norm = normalizeCachePath(pathPrefix).replace(/\/+$/, "");
  const prefix = `${norm}/`;
  for (const [key, val] of localImageDataUrlCache.entries()) {
    if (key === norm || key.startsWith(prefix)) {
      localImageDataUrlCacheBytes -= imageCacheEntryBytes(val);
      localImageDataUrlCache.delete(key);
    }
  }
}

export async function resolveDocumentImagePreviewUrl(
  src: string,
  documentFilePath?: string,
  projectRoot?: string
): Promise<string | null> {
  const direct = isSafeDocumentImage(src);
  if (direct) return direct;
  const localPath = resolveRelativeLocalImagePath(src, documentFilePath, projectRoot);
  if (!localPath || !projectRoot) return null;
  const cached = getLocalImageDataUrlCacheEntry(localPath);
  if (cached) return cached;
  try {
    const res = await tryGetVeloomClient()?.files?.readImageDataUrl?.(localPath, projectRoot);
    if (res?.dataUrl) {
      setLocalImageDataUrlCacheEntry(localPath, res.dataUrl);
      return res.dataUrl;
    }
  } catch {
    // ignore unreadable image
  }
  return null;
}

type RichTag = {
  name: "span" | "div" | "u" | "sub" | "sup" | "mark";
  style: string;
  anchor: string;
};

function parseOpeningRichTag(html: string): RichTag | null {
  const trimmed = html.trim();
  const simple = /^<(u|sub|sup|mark)>$/i.exec(trimmed)?.[1]?.toLowerCase() as
    | "u"
    | "sub"
    | "sup"
    | "mark"
    | undefined;
  if (simple) return { name: simple, style: "", anchor: "" };

  const span = /^<span\s+style=(?:"([^"]*)"|'([^']*)')\s*>$/i.exec(trimmed);
  if (span) {
    const safeStyle = sanitizeInlineTextStyle(span[1] ?? span[2] ?? "");
    return safeStyle ? { name: "span", style: safeStyle, anchor: "" } : null;
  }

  const div = /^<div((?:\s+(?:id|style)=(?:"[^"]*"|'[^']*'))+)\s*>$/i.exec(trimmed);
  if (!div) return null;
  const attrs = Object.fromEntries(
    Array.from(div[1].matchAll(/(id|style)=(?:"([^"]*)"|'([^']*)')/gi), ([, k, dbl, sgl]) => [
      (k ?? "").toLowerCase(),
      dbl ?? sgl ?? "",
    ])
  );
  const alignment = parseAlignmentStyle(attrs.style ?? "");
  const anchor = BLOCK_ANCHOR_PATTERN.test(attrs.id ?? "") ? attrs.id : "";
  return alignment || anchor
    ? { name: "div", style: alignment ? `text-align: ${alignment}` : "", anchor }
    : null;
}

type TagFrame = { opener: Html; tag: RichTag; children: Nodes[] };

/**
 * Folds raw HTML rich formatting tags (<span>, <div style="text-align">, <u>, <sub>, <sup>, <mark>)
 * into MDAST MDX JSX nodes so both MDXEditor and custom renderers handle them cleanly.
 */
export function foldRichTags(parent: Parent): void {
  const output: Nodes[] = [];
  const stack: TagFrame[] = [];
  const append = (node: Nodes) => (stack.at(-1)?.children ?? output).push(node);

  for (const node of parent.children as Nodes[]) {
    if ("children" in node && Array.isArray(node.children)) {
      foldRichTags(node as Parent);
    }
    const tag = node.type === "html" ? parseOpeningRichTag(node.value) : null;
    if (tag && node.type === "html") {
      stack.push({ opener: node, tag, children: [] });
      continue;
    }
    const frame = stack.at(-1);
    if (frame && node.type === "html" && node.value.trim().toLowerCase() === `</${frame.tag.name}>`) {
      stack.pop();
      const attributes = [
        ...(frame.tag.anchor
          ? [{ type: "mdxJsxAttribute" as const, name: "id", value: frame.tag.anchor }]
          : []),
        ...(frame.tag.style
          ? [{ type: "mdxJsxAttribute" as const, name: "style", value: frame.tag.style }]
          : []),
      ];
      const wrapper = {
        type: frame.tag.name === "div" ? "mdxJsxFlowElement" : "mdxJsxTextElement",
        name: frame.tag.name,
        attributes,
        children: frame.children,
        position:
          frame.opener.position && node.position
            ? { start: frame.opener.position.start, end: node.position.end }
            : undefined,
      } as MdxJsxFlowElement | MdxJsxTextElement;
      append(wrapper);
      continue;
    }
    append(node);
  }

  while (stack.length) {
    const frame = stack.pop()!;
    append(frame.opener);
    frame.children.forEach(append);
  }

  parent.children = output as Parent["children"];
}

export function parseRichMarkdownAst(markdown: string): Root {
  const root = fromMarkdown(markdown || "", {
    extensions: [gfm(), highlightMark()],
    mdastExtensions: [gfmFromMarkdown(), highlightMarkFromMarkdown],
  });
  foldRichTags(root);
  return root;
}
