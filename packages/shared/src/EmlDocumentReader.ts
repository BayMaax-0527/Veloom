import { readFile, stat } from "node:fs/promises";
import { detectImageMime } from "./ImageMimeSniff.js";
import type { EmlAttachmentMeta, EmlPreviewData } from "./WorkspaceTypes.js";

export const MAX_EML_FILE_BYTES = 40 * 1024 * 1024;
const MAX_MIME_DEPTH = 10;
const MAX_MIME_PARTS = 256;
const MAX_INLINE_CID_IMAGE_BYTES = 5 * 1024 * 1024;
const SAFE_INLINE_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

export interface ParsedEmlAttachment extends EmlAttachmentMeta {
  bytes: Buffer;
}

export interface ParsedEmlDocument {
  preview: EmlPreviewData;
  attachments: ParsedEmlAttachment[];
}

function normalizeCharset(rawCharset?: string): string {
  const cs = (rawCharset ?? "utf-8")
    .trim()
    .replace(/^["']|["']$/g, "")
    .toLowerCase();
  if (!cs || cs === "utf8" || cs === "utf-8" || cs === "us-ascii" || cs === "ascii") return "utf-8";
  if (cs === "gb2312" || cs === "gbk" || cs === "cp936" || cs === "x-gbk" || cs === "gb_2312-80") {
    return "gb18030";
  }
  if (cs === "big5-hkscs") return "big5";
  return cs;
}

function decodeBytesWithCharset(bytes: Uint8Array, rawCharset?: string): string {
  const normalized = normalizeCharset(rawCharset);
  try {
    return new TextDecoder(normalized, { fatal: normalized === "utf-8" }).decode(bytes);
  } catch {
    if (normalized === "utf-8") {
      try {
        return new TextDecoder("gb18030", { fatal: false }).decode(bytes);
      } catch {
        return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
      }
    }
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  }
}

export function decodeRfc2047Text(raw: string): string {
  const unfolded = raw.replace(/\r?\n[ \t]+/g, " ");
  const collapsed = unfolded.replace(/(\?=)[ \t]+(=\?)/g, "$1$2");
  return collapsed.replace(
    /=\?([^?]+)\?([bBqQ])\?([^?]+)\?=/g,
    (_m, charset: string, enc: string, payload: string) => {
      try {
        if (enc.toUpperCase() === "B") {
          return decodeBytesWithCharset(Buffer.from(payload, "base64"), charset);
        }
        const bytes: number[] = [];
        const q = payload.replace(/_/g, " ");
        for (let i = 0; i < q.length; i++) {
          if (q[i] === "=" && /^[0-9a-fA-F]{2}$/.test(q.slice(i + 1, i + 3))) {
            bytes.push(Number.parseInt(q.slice(i + 1, i + 3), 16));
            i += 2;
          } else {
            bytes.push(q.charCodeAt(i) & 0xff);
          }
        }
        return decodeBytesWithCharset(Uint8Array.from(bytes), charset);
      } catch {
        return payload;
      }
    }
  );
}

function decodeQuotedPrintableBytes(input: string): Buffer {
  const softJoined = input.replace(/=[ \t]*\r?\n/g, "");
  const bytes: number[] = [];
  for (let i = 0; i < softJoined.length; i++) {
    if (softJoined[i] === "=" && /^[0-9a-fA-F]{2}$/.test(softJoined.slice(i + 1, i + 3))) {
      bytes.push(Number.parseInt(softJoined.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(softJoined.charCodeAt(i) & 0xff);
    }
  }
  return Buffer.from(bytes);
}

function decodeTransferBytes(rawBody: string, transferEncoding: string): Buffer {
  const enc = transferEncoding.trim().toLowerCase();
  if (enc === "base64") {
    return Buffer.from(rawBody.replace(/[ \t\r\n]/g, ""), "base64");
  }
  if (enc === "quoted-printable") {
    return decodeQuotedPrintableBytes(rawBody);
  }
  return Buffer.from(rawBody, "latin1");
}

function parseHeadersMap(headerPart: string): Map<string, string> {
  const headers = new Map<string, string>();
  const unfoldedLines = headerPart.replace(/\r?\n([ \t]+)/g, " ").split(/\r?\n/);
  for (const line of unfoldedLines) {
    if (!line) continue;
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const val = line.slice(colon + 1).trim();
    if (!headers.has(key)) headers.set(key, val);
  }
  return headers;
}

function decodeRfc2231Value(raw: string): string {
  const match = /^([^']*)'[^']*'(.*)$/.exec(raw);
  const charset = match ? match[1] : "utf-8";
  const encoded = match ? match[2]! : raw;
  const bytes: number[] = [];
  for (let i = 0; i < encoded.length; i++) {
    if (encoded[i] === "%" && /^[0-9a-fA-F]{2}$/.test(encoded.slice(i + 1, i + 3))) {
      bytes.push(Number.parseInt(encoded.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(encoded.charCodeAt(i) & 0xff);
    }
  }
  return decodeBytesWithCharset(Uint8Array.from(bytes), charset);
}

function parseMimeField(raw: string): { kind: string; params: Map<string, string>; fileName?: string } {
  const semi = raw.indexOf(";");
  const kind = (semi >= 0 ? raw.slice(0, semi) : raw).trim().toLowerCase();
  const params = new Map<string, string>();
  const pair = /;[ \t]*([^=;\s]+)[ \t]*=[ \t]*(?:"((?:\\.|[^"\\])*)"|([^";\s]+))[ \t]*(?=;|$)/y;
  let pos = semi;
  while (pos >= 0 && pos < raw.length) {
    pair.lastIndex = pos;
    const match = pair.exec(raw);
    if (!match) {
      const nextSemi = raw.indexOf(";", pos + 1);
      if (nextSemi < 0) break;
      pos = nextSemi;
      continue;
    }
    const key = match[1]!.toLowerCase();
    const val = match[2] !== undefined ? match[2].replace(/\\(.)/g, "$1") : (match[3] ?? "");
    params.set(key, val);
    pos = pair.lastIndex;
  }

  // Reconstruct RFC 2231 continuations (e.g. filename*0*=utf-8''...; filename*1*=...)
  const resolveNamedParam = (baseKey: "filename" | "name"): string | undefined => {
    const extSingle = params.get(`${baseKey}*`);
    if (extSingle) return decodeRfc2231Value(extSingle);
    const segments: Array<{ idx: number; val: string; extended: boolean }> = [];
    for (const [k, v] of params.entries()) {
      const m = new RegExp(`^${baseKey}\\*(\\d+)(\\*?)$`).exec(k);
      if (m) {
        segments.push({ idx: Number.parseInt(m[1]!, 10), val: v, extended: m[2] === "*" });
      }
    }
    if (segments.length > 0) {
      segments.sort((a, b) => a.idx - b.idx);
      const joined = segments.map((s) => s.val).join("");
      return segments[0]!.extended ? decodeRfc2231Value(joined) : decodeRfc2047Text(joined);
    }
    const plain = params.get(baseKey);
    return plain ? decodeRfc2047Text(plain) : undefined;
  };

  const fileName = resolveNamedParam("filename") ?? resolveNamedParam("name");
  return { kind, params, fileName };
}

function splitMultipartParts(
  body: string,
  boundary: string
): Array<{ headers: Map<string, string>; body: string }> {
  const parts: Array<{ headers: Map<string, string>; body: string }> = [];
  if (!boundary || boundary.length > 100) return parts;
  let start = -1;
  const append = (raw: string) => {
    const empty = /^\r?\n/.exec(raw);
    const split = empty ?? /\r?\n\r?\n/.exec(raw);
    if (!split) return;
    const end = split.index;
    parts.push({
      headers: parseHeadersMap(raw.slice(0, end)),
      body: raw.slice(end + split[0].length),
    });
  };

  for (const line of body.matchAll(/(?:^|\n)--([^\r\n]*)\r?(?=\n|$)/g)) {
    const candidate = line[1] ?? "";
    if (!candidate.startsWith(boundary)) continue;
    const suffix = candidate.slice(boundary.length);
    if (!/^(?:--)?[ \t]*$/.test(suffix)) continue;
    const end = line.index!;
    if (start >= 0) {
      const payloadEnd = end > 0 && body[end - 1] === "\r" ? end - 1 : end;
      append(body.slice(start, payloadEnd));
    }
    if (suffix.startsWith("--")) return parts;
    start = end + line[0].length + 1;
  }
  if (start >= 0) append(body.slice(start));
  return parts;
}

export function sanitizeEmlAttachmentFileName(rawName: string | undefined, fallbackIndex: number): string {
  const base = (rawName ?? "")
    .normalize("NFC")
    .split(/[/\\]/)
    .pop()
    ?.replace(/[\x00-\x1f\x7f<>:"|?*]/g, "_")
    .replace(/\.{2,}/g, "_")
    .replace(/^\.+/, "")
    .trim();
  if (!base) return `attachment-${fallbackIndex + 1}`;
  let out = "";
  for (const ch of base) {
    if (Buffer.byteLength(out + ch) > 180) break;
    out += ch;
  }
  return out.replace(/[. ]+$/, "").trim() || `attachment-${fallbackIndex + 1}`;
}

// ---------------------------------------------------------------------------
// Strict Offline Privacy HTML Sanitizer (0 remote network fetches, 0 scripts)
// ---------------------------------------------------------------------------

const NAMED_HTML_ENTITIES: Readonly<Record<string, string>> = {
  nbsp: " ",
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  ndash: "\u2013",
  mdash: "\u2014",
  hellip: "\u2026",
  copy: "\u00a9",
  reg: "\u00ae",
  lsquo: "\u2018",
  rsquo: "\u2019",
  ldquo: "\u201c",
  rdquo: "\u201d",
};

function decodeHtmlEntities(input: string): string {
  return input.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, raw: string) => {
    const lower = raw.toLowerCase();
    if (lower.startsWith("#x")) {
      const cp = Number.parseInt(lower.slice(2), 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    }
    if (lower.startsWith("#")) {
      const cp = Number.parseInt(lower.slice(1), 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    }
    return NAMED_HTML_ENTITIES[lower] ?? m;
  });
}

function escapeHtmlAttr(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function normalizeUrlForCheck(raw: string): string {
  return decodeHtmlEntities(raw)
    .replace(/[\x00-\x20\u00a0\u200b-\u200f\ufeff]+/g, "")
    .toLowerCase();
}

function isRemoteNetworkUrl(normalizedUrl: string): boolean {
  return (
    normalizedUrl.startsWith("http://") ||
    normalizedUrl.startsWith("https://") ||
    normalizedUrl.startsWith("//") ||
    normalizedUrl.startsWith("ftp://")
  );
}

function isAllowedInlineRasterDataUrl(normalizedUrl: string): boolean {
  return /^data:image\/(?:png|jpeg|jpg|gif|webp);base64,[a-z0-9+/=]+$/i.test(normalizedUrl);
}

function decodeCssEscapes(css: string): string {
  // Strip escaped newlines (CSS line continuations inside strings)
  let out = css.replace(/\\(?:\r\n|\r|\n|\f)/g, "");
  // Decode CSS hex escapes (\xxxxxx followed by optional single whitespace)
  out = out.replace(/\\([0-9a-fA-F]{1,6})[ \t\r\n\f]?/g, (_m, hex: string) => {
    const cp = Number.parseInt(hex, 16);
    if (!Number.isFinite(cp) || cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
      return "\ufffd";
    }
    return String.fromCodePoint(cp);
  });
  // Decode non-hex single-character backslash escapes (\r -> r, \i -> i, etc.)
  out = out.replace(/\\([^\r\n\f0-9a-fA-F])/g, "$1");
  return out;
}

function stripCssFunctionCalls(css: string, fnRegex: RegExp, onCall: (rawInner: string) => string): string {
  let result = "";
  let lastIndex = 0;
  const re = new RegExp(fnRegex.source, fnRegex.flags.includes("g") ? fnRegex.flags : `${fnRegex.flags}g`);
  let match = re.exec(css);
  while (match) {
    const start = match.index;
    const openParenEnd = start + match[0].length;
    result += css.slice(lastIndex, start);
    let depth = 1;
    let quote: string | null = null;
    let j = openParenEnd;
    while (j < css.length && depth > 0) {
      const ch = css[j]!;
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === "(") {
        depth += 1;
      } else if (ch === ")") {
        depth -= 1;
        if (depth === 0) break;
      }
      j += 1;
    }
    const inner = css.slice(openParenEnd, j);
    result += onCall(inner);
    lastIndex = j < css.length && css[j] === ")" ? j + 1 : j;
    re.lastIndex = lastIndex;
    match = re.exec(css);
  }
  result += css.slice(lastIndex);
  return result;
}

function countRemoteUrlsInCssFragment(fragment: string): number {
  const decoded = decodeHtmlEntities(fragment);
  let count = 0;
  for (const m of decoded.matchAll(/(?:https?:\/\/|ftp:\/\/|\/\/)[^\s"'(),;<>]+/gi)) {
    if (isRemoteNetworkUrl(normalizeUrlForCheck(m[0]))) {
      count += 1;
    }
  }
  return count;
}

function sanitizeCssText(css: string): { css: string; blockedCount: number } {
  let blockedCount = 0;
  // 1. Strip all CSS comments (including unclosed trailing comments)
  let out = css.replace(/\/\*[\s\S]*?(?:\*\/|$)/g, "");
  // 2. Decode CSS backslash / hex escapes before any security matching
  out = decodeCssEscapes(out);
  // 3. Strip `<` after comment/escape normalization so `</st/* */yle>` or `\3c /style` can never break out of <style>
  out = out.replace(/</g, "");
  // 4. Unconditionally strip @import rules
  out = out.replace(/@import\b[^;{}]*(?:;|$)/gi, (match) => {
    blockedCount += countRemoteUrlsInCssFragment(match);
    return "";
  });
  out = out.replace(/expression\s*\([^)]*\)/gi, "none");
  out = out.replace(/-moz-binding\s*:[^;]+;?/gi, "");
  out = out.replace(/behavior\s*:[^;]+;?/gi, "");
  // 5. Unconditionally strip image-set() / -webkit-image-set() (supporting nested url() calls)
  out = stripCssFunctionCalls(out, /(?:-webkit-)?image-set\s*\(/gi, (inner) => {
    blockedCount += countRemoteUrlsInCssFragment(inner);
    return "none";
  });
  // 6. Strip url() except allowlisted raster data:image/(png|jpeg|gif|webp);base64,...
  out = stripCssFunctionCalls(out, /\burl\s*\(/gi, (rawInner) => {
    const trimmed = rawInner.trim();
    const unquoted =
      (trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))
        ? trimmed.slice(1, -1)
        : trimmed;
    const normalized = normalizeUrlForCheck(unquoted);
    if (isRemoteNetworkUrl(normalized)) {
      blockedCount += 1;
      return "none";
    }
    if (isAllowedInlineRasterDataUrl(normalized)) {
      return `url("${unquoted.trim().replaceAll('"', "")}")`;
    }
    return "none";
  });
  // Final guarantee: zero `<` characters may exit sanitizeCssText
  out = out.replace(/</g, "");
  return { css: out, blockedCount };
}

const STRIP_CONTAINER_TAGS = new Set([
  "script",
  "iframe",
  "object",
  "embed",
  "applet",
  "frame",
  "frameset",
  "audio",
  "video",
  "svg",
  "math",
  "noscript",
  "title",
]);

const STRIP_VOID_OR_WRAPPER_TAGS = new Set([
  "html",
  "head",
  "body",
  "base",
  "meta",
  "link",
  "form",
  "input",
  "button",
  "textarea",
  "select",
  "option",
  "keygen",
  "source",
  "track",
]);

const SAFE_HTML_ATTR_NAME_RE = /^[a-z][a-z0-9-]*$/;

const URL_RESOURCE_ATTRS = new Set(["src", "srcset", "background", "poster", "data-src", "lowsrc", "dynsrc"]);

function parseHtmlAttributes(
  rawAttrSlice: string
): Array<{ name: string; value: string; hasValue: boolean }> {
  const attrs: Array<{ name: string; value: string; hasValue: boolean }> = [];
  let i = 0;
  const len = rawAttrSlice.length;
  while (i < len) {
    while (i < len && /[\s/]/.test(rawAttrSlice[i]!)) i++;
    if (i >= len) break;
    const nameStart = i;
    while (i < len && !/[\s=/>]/.test(rawAttrSlice[i]!)) i++;
    const name = rawAttrSlice.slice(nameStart, i).toLowerCase();
    if (!name) {
      i++;
      continue;
    }
    while (i < len && /\s/.test(rawAttrSlice[i]!)) i++;
    if (rawAttrSlice[i] !== "=") {
      attrs.push({ name, value: "", hasValue: false });
      continue;
    }
    i++; // skip '='
    while (i < len && /\s/.test(rawAttrSlice[i]!)) i++;
    let value = "";
    if (rawAttrSlice[i] === '"' || rawAttrSlice[i] === "'") {
      const quote = rawAttrSlice[i]!;
      i++;
      const valStart = i;
      while (i < len && rawAttrSlice[i] !== quote) i++;
      value = rawAttrSlice.slice(valStart, i);
      if (i < len && rawAttrSlice[i] === quote) i++;
    } else {
      const valStart = i;
      while (i < len && !/[\s>]/.test(rawAttrSlice[i]!)) i++;
      value = rawAttrSlice.slice(valStart, i);
    }
    attrs.push({ name, value, hasValue: true });
  }
  return attrs;
}

function findTagCloseIndex(html: string, startAfterLt: number): number {
  let state: "name" | "attr_name" | "before_val" | "unquoted_val" | "quoted_val" = "name";
  let quote: string | null = null;
  for (let i = startAfterLt; i < html.length; i++) {
    const ch = html[i]!;
    if (state === "quoted_val") {
      if (ch === quote) {
        quote = null;
        state = "attr_name";
      }
      continue;
    }
    if (ch === ">") return i;
    if (state === "name") {
      if (/\s/.test(ch)) state = "attr_name";
    } else if (state === "attr_name") {
      if (ch === "=") state = "before_val";
    } else if (state === "before_val") {
      if (/\s/.test(ch)) continue;
      if (ch === '"' || ch === "'") {
        quote = ch;
        state = "quoted_val";
      } else {
        state = "unquoted_val";
      }
    } else if (state === "unquoted_val") {
      if (/\s/.test(ch)) state = "attr_name";
    }
  }
  return -1;
}

export function sanitizeEmailHtmlOffline(
  rawHtml: string,
  inlineCidMap?: ReadonlyMap<string, string>
): { sanitizedHtml: string; blockedRemoteImagesCount: number } {
  let blockedRemoteImagesCount = 0;
  let out = "";
  let i = 0;
  const len = rawHtml.length;

  while (i < len) {
    const lt = rawHtml.indexOf("<", i);
    if (lt < 0) {
      out += rawHtml.slice(i);
      break;
    }
    if (lt > i) out += rawHtml.slice(i, lt);

    // Strip HTML comments & doctype/PI
    if (rawHtml.startsWith("<!--", lt)) {
      const endComment = rawHtml.indexOf("-->", lt + 4);
      i = endComment >= 0 ? endComment + 3 : len;
      continue;
    }
    if (rawHtml[lt + 1] === "!" || rawHtml[lt + 1] === "?") {
      const endDecl = rawHtml.indexOf(">", lt + 2);
      i = endDecl >= 0 ? endDecl + 1 : len;
      continue;
    }

    const gt = findTagCloseIndex(rawHtml, lt + 1);
    if (gt < 0) {
      // Unterminated tag — escape as text
      out += "&lt;";
      i = lt + 1;
      continue;
    }

    const inner = rawHtml.slice(lt + 1, gt);
    const trimmedInner = inner.trim();
    const isClosing = trimmedInner.startsWith("/");
    const nameMatch = /^\/?\s*([a-zA-Z][a-zA-Z0-9:-]*)/.exec(trimmedInner);
    if (!nameMatch) {
      out += "&lt;";
      i = lt + 1;
      continue;
    }
    const tagName = nameMatch[1]!.toLowerCase();
    const selfClosing = !isClosing && trimmedInner.endsWith("/");

    // Drop entire container element + contents for dangerous tags.
    if (!isClosing && STRIP_CONTAINER_TAGS.has(tagName)) {
      if (selfClosing) {
        i = gt + 1;
        continue;
      }
      const closeRe = new RegExp(`</\\s*${tagName}\\b[^>]*>`, "i");
      const rest = rawHtml.slice(gt + 1);
      const closeMatch = closeRe.exec(rest);
      i = closeMatch ? gt + 1 + closeMatch.index + closeMatch[0].length : len;
      continue;
    }

    if (STRIP_CONTAINER_TAGS.has(tagName)) {
      i = gt + 1;
      continue;
    }

    // Sanitize <style> contents to strip remote @import and url(http...).
    if (!isClosing && tagName === "style") {
      const rest = rawHtml.slice(gt + 1);
      const closeMatch = /<\/\s*style\b[^>]*>/i.exec(rest);
      const cssBody = closeMatch ? rest.slice(0, closeMatch.index) : rest;
      const cleaned = sanitizeCssText(cssBody);
      blockedRemoteImagesCount += cleaned.blockedCount;
      if (cleaned.css.trim()) {
        out += `<style>${cleaned.css}</style>`;
      }
      i = closeMatch ? gt + 1 + closeMatch.index + closeMatch[0].length : len;
      continue;
    }

    // Drop dangerous void/wrapper tags (and unwrap outer <html>/<body>), counting any remote resource refs.
    if (STRIP_VOID_OR_WRAPPER_TAGS.has(tagName)) {
      if (!isClosing && (tagName === "source" || tagName === "link" || tagName === "body")) {
        const attrSlice = trimmedInner.slice(nameMatch[0].length);
        const attrs = parseHtmlAttributes(attrSlice);
        for (const a of attrs) {
          if (
            (a.name === "src" || a.name === "srcset" || a.name === "href" || a.name === "background") &&
            isRemoteNetworkUrl(normalizeUrlForCheck(a.value))
          ) {
            blockedRemoteImagesCount += 1;
          } else if (tagName === "body" && a.name === "style") {
            const cleaned = sanitizeCssText(decodeHtmlEntities(a.value));
            blockedRemoteImagesCount += cleaned.blockedCount;
          }
        }
      }
      i = gt + 1;
      continue;
    }

    if (isClosing) {
      out += `</${tagName}>`;
      i = gt + 1;
      continue;
    }

    const attrSlice = trimmedInner.slice(nameMatch[0].length, selfClosing ? -1 : undefined);
    const attrs = parseHtmlAttributes(attrSlice);
    const safeAttrs: string[] = [];
    let blockedImgOnThisTag = false;
    const isAnchor = tagName === "a";

    for (const attr of attrs) {
      const name = attr.name;
      if (
        name.startsWith("on") ||
        name === "srcdoc" ||
        name === "formaction" ||
        name === "ping" ||
        name === "action"
      ) {
        continue;
      }

      if (URL_RESOURCE_ATTRS.has(name) || name === "xlink:href") {
        const decodedVal = decodeHtmlEntities(attr.value).trim();
        if (name === "srcset") {
          const candidates = decodedVal
            .split(",")
            .map((part) => part.trim().split(/\s+/)[0] ?? "")
            .filter(Boolean);
          const remoteHits = candidates.filter((c) => isRemoteNetworkUrl(normalizeUrlForCheck(c))).length;
          if (remoteHits > 0) {
            blockedRemoteImagesCount += remoteHits;
            blockedImgOnThisTag = true;
          }
          continue;
        }
        const normalized = normalizeUrlForCheck(decodedVal);
        if (isRemoteNetworkUrl(normalized)) {
          blockedRemoteImagesCount += 1;
          blockedImgOnThisTag = true;
          continue;
        }
        if (normalized.startsWith("cid:")) {
          const cidKey = decodedVal.slice(4).trim().replace(/^<|>$/g, "").toLowerCase();
          const resolvedDataUrl = inlineCidMap?.get(cidKey);
          if (resolvedDataUrl && name === "src") {
            safeAttrs.push(`src="${escapeHtmlAttr(resolvedDataUrl)}"`);
          }
          continue;
        }
        if (isAllowedInlineRasterDataUrl(normalized) && name === "src") {
          safeAttrs.push(`src="${escapeHtmlAttr(decodedVal)}"`);
          continue;
        }
        continue;
      }

      if (name === "href") {
        const decodedHref = decodeHtmlEntities(attr.value).trim();
        const normalized = normalizeUrlForCheck(decodedHref);
        if (
          normalized.startsWith("http://") ||
          normalized.startsWith("https://") ||
          normalized.startsWith("mailto:") ||
          normalized.startsWith("#")
        ) {
          safeAttrs.push(`href="${escapeHtmlAttr(decodedHref)}"`);
        }
        continue;
      }

      if (name === "style") {
        const decodedCss = decodeHtmlEntities(attr.value);
        const cleaned = sanitizeCssText(decodedCss);
        blockedRemoteImagesCount += cleaned.blockedCount;
        if (cleaned.css.trim()) {
          safeAttrs.push(`style="${escapeHtmlAttr(cleaned.css)}"`);
        }
        continue;
      }

      if (name === "target" || name === "rel") {
        if (isAnchor) continue;
      }

      if (!SAFE_HTML_ATTR_NAME_RE.test(name)) {
        continue;
      }

      if (attr.hasValue) {
        safeAttrs.push(`${name}="${escapeHtmlAttr(decodeHtmlEntities(attr.value))}"`);
      } else {
        safeAttrs.push(name);
      }
    }

    if (tagName === "img" && blockedImgOnThisTag) {
      safeAttrs.push('data-veloom-blocked-remote="1"');
    }
    if (isAnchor && safeAttrs.some((a) => a.startsWith("href="))) {
      safeAttrs.push('target="_blank"', 'rel="noopener noreferrer"');
    }

    const attrSuffix = safeAttrs.length > 0 ? ` ${safeAttrs.join(" ")}` : "";
    out += `<${tagName}${attrSuffix}${selfClosing ? " /" : ""}>`;
    i = gt + 1;
  }

  return { sanitizedHtml: out.trim(), blockedRemoteImagesCount };
}

function stripHtmlToPlainText(html: string): string {
  const withoutDangerous = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<(?:br|hr)\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|li|tr|h[1-6]|blockquote)>/gi, "\n")
    .replace(/<[^>]+>/g, " ");
  return decodeHtmlEntities(withoutDangerous)
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function parseEmlBuffer(raw: Buffer): ParsedEmlDocument {
  if (raw.byteLength > MAX_EML_FILE_BYTES) {
    throw new Error("邮件文件超过 40 MB 安全解析上限");
  }
  const rawText = raw.toString("latin1");
  const headerSplit = /\r?\n\r?\n/.exec(rawText);
  const topHeaders = parseHeadersMap(headerSplit ? rawText.slice(0, headerSplit.index) : rawText);
  const topBody = headerSplit ? rawText.slice(headerSplit.index + headerSplit[0].length) : "";

  const subject = decodeRfc2047Text(topHeaders.get("subject") ?? "").trim();
  const from = decodeRfc2047Text(topHeaders.get("from") ?? "").trim();
  const to = decodeRfc2047Text(topHeaders.get("to") ?? "").trim();
  const cc = decodeRfc2047Text(topHeaders.get("cc") ?? "").trim() || undefined;
  const date = decodeRfc2047Text(topHeaders.get("date") ?? "").trim() || undefined;

  const plainParts: string[] = [];
  const htmlParts: string[] = [];
  const attachments: ParsedEmlAttachment[] = [];
  const inlineCidMap = new Map<string, string>();
  let visitedParts = 0;

  const walkEntity = (headers: Map<string, string>, body: string, depth: number) => {
    if (depth > MAX_MIME_DEPTH || visitedParts >= MAX_MIME_PARTS) return;
    visitedParts += 1;

    const ct = parseMimeField(headers.get("content-type") ?? "text/plain; charset=utf-8");
    const cd = parseMimeField(headers.get("content-disposition") ?? "");
    const encoding = headers.get("content-transfer-encoding") ?? "";
    const rawCid = headers.get("content-id")?.trim();
    const contentId = rawCid ? rawCid.replace(/^<|>$/g, "").trim() : undefined;

    if (ct.kind.startsWith("multipart/")) {
      const boundary = ct.params.get("boundary") ?? "";
      const children = splitMultipartParts(body, boundary);
      for (const child of children) {
        walkEntity(child.headers, child.body, depth + 1);
      }
      return;
    }

    const fileName = cd.fileName ?? ct.fileName;
    const isExplicitAttachment = cd.kind === "attachment";
    const isTextLeaf = ct.kind === "text/plain" || ct.kind === "text/html";
    const isInline = cd.kind === "inline" || (!isExplicitAttachment && Boolean(contentId));

    const decodedBytes = decodeTransferBytes(body, encoding);

    if (isTextLeaf && !isExplicitAttachment && !fileName) {
      const decodedText = decodeBytesWithCharset(decodedBytes, ct.params.get("charset"));
      if (ct.kind === "text/plain") {
        plainParts.push(decodedText.trim());
      } else {
        htmlParts.push(decodedText);
      }
      return;
    }

    // Collect attachment (and inline CID images for offline HTML rendering)
    const index = attachments.length;
    const safeName = sanitizeEmlAttachmentFileName(fileName, index);
    attachments.push({
      index,
      fileName: safeName,
      contentType: ct.kind || "application/octet-stream",
      sizeBytes: decodedBytes.byteLength,
      ...(contentId ? { contentId } : {}),
      ...(isInline ? { isInline: true } : {}),
      bytes: decodedBytes,
    });

    if (
      contentId &&
      decodedBytes.byteLength > 0 &&
      decodedBytes.byteLength <= MAX_INLINE_CID_IMAGE_BYTES &&
      ct.kind.startsWith("image/")
    ) {
      try {
        const verifiedMime = detectImageMime(decodedBytes);
        if (SAFE_INLINE_IMAGE_MIMES.has(verifiedMime)) {
          inlineCidMap.set(
            contentId.toLowerCase(),
            `data:${verifiedMime};base64,${decodedBytes.toString("base64")}`
          );
        }
      } catch {
        // Skip invalid/non-raster inline CID image
      }
    }
  };

  walkEntity(topHeaders, topBody, 0);

  const rawHtmlCombined = htmlParts.filter((p) => p.trim().length > 0).join("\n");
  let sanitizedHtmlBody: string | undefined;
  let blockedRemoteImagesCount = 0;
  if (rawHtmlCombined) {
    const sanitized = sanitizeEmailHtmlOffline(rawHtmlCombined, inlineCidMap);
    sanitizedHtmlBody = sanitized.sanitizedHtml || undefined;
    blockedRemoteImagesCount = sanitized.blockedRemoteImagesCount;
  }

  const plainCombined = plainParts.filter(Boolean).join("\n\n").trim();
  const textBody = plainCombined || (rawHtmlCombined ? stripHtmlToPlainText(rawHtmlCombined) : "");

  const attachmentMeta: EmlAttachmentMeta[] = attachments.map(({ bytes: _bytes, ...meta }) => meta);

  return {
    preview: {
      subject,
      from,
      to,
      ...(cc ? { cc } : {}),
      ...(date ? { date } : {}),
      textBody,
      ...(sanitizedHtmlBody ? { sanitizedHtmlBody } : {}),
      blockedRemoteImagesCount,
      attachments: attachmentMeta,
    },
    attachments,
  };
}

export async function parseEmlFile(filePath: string, signal?: AbortSignal): Promise<ParsedEmlDocument> {
  const info = await stat(filePath);
  if (info.size > MAX_EML_FILE_BYTES) {
    throw new Error("邮件文件超过 40 MB 安全解析上限");
  }
  const raw = await readFile(filePath, { signal });
  return parseEmlBuffer(raw);
}

export function formatEmlForDocumentReader(preview: EmlPreviewData): {
  text: string;
  catalog: string[];
} {
  const lines: string[] = [];
  lines.push(`Subject: ${preview.subject || "(无主题)"}`);
  if (preview.from) lines.push(`From: ${preview.from}`);
  if (preview.to) lines.push(`To: ${preview.to}`);
  if (preview.cc) lines.push(`Cc: ${preview.cc}`);
  if (preview.date) lines.push(`Date: ${preview.date}`);
  if (preview.attachments.length > 0) {
    lines.push(
      `Attachments (${preview.attachments.length}): ${preview.attachments
        .map((a) => `${a.fileName} (${a.contentType}, ${a.sizeBytes} B)`)
        .join(", ")}`
    );
  }
  if (preview.blockedRemoteImagesCount > 0) {
    lines.push(`[已离线拦截 ${preview.blockedRemoteImagesCount} 个远程图片/追踪资源]`);
  }
  lines.push("", preview.textBody || "(正文为空)");
  return {
    text: lines.join("\n"),
    catalog: [`Email: ${preview.subject || "(无主题)"} (${preview.attachments.length} attachments)`],
  };
}
