import { documentStamp } from "./DocumentIdentity.js";
import { createHash, randomUUID } from "node:crypto";
import { open, stat, unlink } from "node:fs/promises";
import { dirname, extname, join } from "node:path";
import { renameWithWinRetry } from "./WinFsHelpers.js";

function safeFromCodePoint(code: number, fallback: string): string {
  if (!Number.isInteger(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
    return fallback;
  }
  return String.fromCodePoint(code);
}

/**
 * Single-pass XML entity decoder (prevents double-decoding `&amp;lt;` or `&#38;lt;` into `<`).
 */
export function decodeXmlEntities(text: string): string {
  return text.replace(/&(?:#x([0-9a-fA-F]+)|#(\d+)|(lt|gt|quot|apos|amp));/g, (match, hex, dec, named) => {
    if (hex) return safeFromCodePoint(parseInt(hex, 16), match);
    if (dec) return safeFromCodePoint(parseInt(dec, 10), match);
    switch (named) {
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "quot":
        return '"';
      case "apos":
        return "'";
      case "amp":
        return "&";
      default:
        return match;
    }
  });
}

/**
 * Single-pass HTML entity decoder (named + decimal + hex numeric references, no double-decoding).
 */
export function decodeHtmlEntities(input: string): string {
  return input.replace(
    /&(?:#x([0-9a-fA-F]+)|#(\d+)|(nbsp|amp|lt|gt|quot|apos));/gi,
    (match, hex, dec, named) => {
      if (hex) return safeFromCodePoint(parseInt(hex, 16), "");
      if (dec) return safeFromCodePoint(parseInt(dec, 10), "");
      switch (String(named).toLowerCase()) {
        case "nbsp":
          return " ";
        case "amp":
          return "&";
        case "lt":
          return "<";
        case "gt":
          return ">";
        case "quot":
          return '"';
        case "apos":
          return "'";
        default:
          return match;
      }
    }
  );
}

/**
 * Stack-based OPC/OOXML part path resolver. Resolves relative targets (including
 * multi-level `../` segments) against `baseDir` without forcing a `ppt/` prefix.
 */
export function normalizeOfficePartPath(target: string, baseDir = "ppt"): string {
  const cleaned = target.trim().replace(/\\/g, "/");
  if (!cleaned) return "";
  let raw: string;
  if (cleaned.startsWith("/")) {
    raw = cleaned.replace(/^\/+/, "");
  } else {
    const cleanBase = baseDir.replace(/^\/+|\/+$/g, "");
    const stripped = cleaned.replace(/^\.\//, "");
    raw = cleanBase && !stripped.startsWith(`${cleanBase}/`) ? `${cleanBase}/${stripped}` : stripped;
  }
  const parts: string[] = [];
  for (const seg of raw.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") parts.pop();
    else parts.push(seg);
  }
  return parts.join("/");
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/**
 * Adjusts a non-negative UTF-16 start offset so it never lands on the trailing low surrogate
 * of a surrogate pair (advancing by +1 past the split pair).
 */
export function snapUtf16StartOffset(str: string, offset: number): number {
  const len = str.length;
  let s = Math.max(0, Math.min(len, Math.trunc(offset)));
  if (s > 0 && s < len && isLowSurrogate(str.charCodeAt(s)) && isHighSurrogate(str.charCodeAt(s - 1))) {
    s += 1;
  }
  return s;
}

/**
 * UTF-16 surrogate-pair-safe slice: never splits a high/low surrogate pair at either edge.
 * Supports negative indices (same as `String.prototype.slice`). When a 1-unit slice lands
 * directly on a high surrogate, extends end by +1 so pagination always makes forward progress.
 */
export function safeSliceUtf16(str: string, start = 0, end = str.length): string {
  const len = str.length;
  let s = start < 0 ? Math.max(0, len + Math.trunc(start)) : Math.min(len, Math.trunc(start));
  let e = end < 0 ? Math.max(0, len + Math.trunc(end)) : Math.min(len, Math.trunc(end));
  if (e <= s) return "";
  if (s > 0 && s < len && isLowSurrogate(str.charCodeAt(s)) && isHighSurrogate(str.charCodeAt(s - 1))) {
    s += 1;
  }
  if (e <= s) return "";
  if (e < len && isHighSurrogate(str.charCodeAt(e - 1)) && isLowSurrogate(str.charCodeAt(e))) {
    if (e - s === 1 && e + 1 <= len) {
      e += 1;
    } else {
      e -= 1;
    }
  }
  return str.slice(s, e);
}

/**
 * Extracts speaker notes body text from a PPTX `notesSlide*.xml`, strictly targeting
 * the `<p:ph type="body">` shape, stripping `<a:fld>` fields (such as slide numbers),
 * and preserving paragraph line breaks.
 */
export function extractSlideNotesBodyText(noteXml: string): string {
  const shapes = Array.from(noteXml.matchAll(/<p:sp\b[^>]*>[\s\S]*?<\/p:sp>/g), (m) => m[0]);
  const bodyShape =
    shapes.find((sp) => /<p:ph\b[^>]*\btype=["']body["']/i.test(sp)) ??
    shapes.find((sp) => !/<p:ph\b[^>]*\btype=["'](?:sldNum|sldImg|hdr|ftr|dt)["']/i.test(sp));
  const scope = bodyShape ?? noteXml;
  const txBody = /<p:txBody\b[^>]*>([\s\S]*?)<\/p:txBody>/.exec(scope)?.[1] ?? scope;
  const lines: string[] = [];
  for (const pm of txBody.matchAll(/<a:p(?:\s[^>]*)?(?<!\/)>([\s\S]*?)<\/a:p>/g)) {
    const cleanedPara = pm[1]!.replace(/<a:fld\b[^>]*>[\s\S]*?<\/a:fld>/g, "");
    const parts: string[] = [];
    const tokenRe = /<a:t(?:\s[^>]*)?(?<!\/)>([\s\S]*?)<\/a:t>|<a:br\b[^>]*\/>/g;
    let tm: RegExpExecArray | null;
    while ((tm = tokenRe.exec(cleanedPara)) !== null) {
      parts.push(tm[1] !== undefined ? decodeXmlEntities(tm[1]) : "\n");
    }
    lines.push(parts.join(""));
  }
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines.join("\n");
}

/** Encodes multi-line speaker notes into one `<a:p>` paragraph per line. */
export function buildNotesParagraphsXml(notesText: string): string {
  return notesText
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) =>
      line.length > 0
        ? `<a:p><a:r><a:rPr lang="zh-CN"/><a:t>${encodeXmlText(line)}</a:t></a:r></a:p>`
        : '<a:p><a:endParaRPr lang="zh-CN"/></a:p>'
    )
    .join("");
}

const CLONEABLE_SINGLE_OWNER_REL_SUFFIXES = new Set([
  "/chart",
  "/comments",
  "/chartstyle",
  "/chartcolorstyle",
  "/chartusershapes",
]);

const UNCLONEABLE_SINGLE_OWNER_REL_SUFFIXES = new Set([
  "/diagramdata",
  "/diagramlayout",
  "/diagramquickstyle",
  "/diagramcolors",
  "/diagramdrawing",
  "/oleobject",
  "/package",
  "/vmldrawing",
  "/control",
  "/customxml",
  "/tags",
  "/slideupdateinfo",
  "/handoutmaster",
]);

export function classifySlideRelOwnership(relType: string): {
  kind: "notes" | "cloneable" | "uncloneable" | "shared";
  shortName: string;
} {
  const clean = relType.trim().toLowerCase().replace(/\/+$/, "");
  const slash = clean.lastIndexOf("/");
  const suffix = slash >= 0 ? clean.slice(slash) : `/${clean}`;
  const shortName = suffix.slice(1);
  if (suffix === "/notesslide") return { kind: "notes", shortName };
  if (CLONEABLE_SINGLE_OWNER_REL_SUFFIXES.has(suffix)) return { kind: "cloneable", shortName };
  if (UNCLONEABLE_SINGLE_OWNER_REL_SUFFIXES.has(suffix)) return { kind: "uncloneable", shortName };
  return { kind: "shared", shortName };
}

export function stripSlideElementsReferencingRIds(slideXml: string, rIds: ReadonlySet<string>): string {
  if (rIds.size === 0) return slideXml;
  const escaped = [...rIds].map((id) => id.replace(/[.*+?^$()|[\]\\{}]/g, "\\$&")).join("|");
  const refRe = new RegExp(`=["'](?:${escaped})["']`);
  return slideXml
    .replace(/<mc:AlternateContent\b[^>]*>[\s\S]*?<\/mc:AlternateContent>/g, (blk) =>
      refRe.test(blk) ? "" : blk
    )
    .replace(/<p:graphicFrame\b[^>]*>[\s\S]*?<\/p:graphicFrame>/g, (blk) => (refRe.test(blk) ? "" : blk))
    .replace(/<p:tags\b[^>]*?(?:\/>|>[\s\S]*?<\/p:tags>)/g, (blk) => (refRe.test(blk) ? "" : blk));
}

export function encodeXmlText(text: string): string {
  return String(text ?? "")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * Expands a self-closing `<Relationships .../>` tag before inserting a child `<Relationship .../>`.
 */
export function appendXmlRelationship(relsXml: string, relationshipTag: string): string {
  if (/<\/Relationships>/i.test(relsXml)) {
    return relsXml.replace(/<\/Relationships>/i, `${relationshipTag}</Relationships>`);
  }
  return relsXml.replace(
    /<Relationships\b([^>]*?)\/>/i,
    `<Relationships$1>${relationshipTag}</Relationships>`
  );
}

export async function writeBufferAtomically(targetPath: string, data: Buffer, recheck?: () => Promise<void>) {
  const existingMode = await stat(targetPath)
    .then((s) => s.mode & 0o777)
    .catch(() => 0o600);
  const tmpPath = join(dirname(targetPath), `.veloom-tmp-${randomUUID().slice(0, 8)}${extname(targetPath)}`);
  try {
    const fh = await open(tmpPath, "wx", existingMode);
    try {
      await fh.writeFile(data);
      await fh.sync();
    } finally {
      await fh.close();
    }
    // A rename preserves the staged inode. Bind the receipt to it, never to a later external writer.
    const { sourceId } = await documentStamp(tmpPath, targetPath);
    const revision = createHash("sha256").update(data).digest("hex");
    await recheck?.();
    await renameWithWinRetry(tmpPath, targetPath);
    return { sourceId, revision };
  } catch (err) {
    await unlink(tmpPath).catch(() => {}); // iron-rule-3-allow: atomic-temp
    throw err;
  }
}

export type OfficeWrite = Awaited<ReturnType<typeof writeBufferAtomically>>;

// Map unchanged edges back to their original runs. Apply edits right-to-left so offsets stay valid.
export function replaceRunText(
  nodes: { text: string; textStart: number; textEnd: number }[],
  matches: { start: number; end: number }[],
  find: string,
  replace: string
) {
  const text = nodes.map((n) => n.text);
  const a = Array.from(find),
    b = Array.from(replace);
  let left = 0,
    right = 0;
  while (left < Math.min(a.length, b.length) && a[left] === b[left]) left++;
  while (left + right < Math.min(a.length, b.length) && a.at(-1 - right) === b.at(-1 - right)) right++;
  const prefix = a.slice(0, left).join("").length;
  const suffix = a.slice(a.length - right).join("").length;
  const middle = b.slice(left, b.length - right).join("");
  for (let r = matches.length - 1; r >= 0; r--) {
    const start = matches[r].start + prefix,
      end = matches[r].end - suffix;
    let consumed = 0;
    for (const [i, node] of nodes.entries()) {
      if (node.textStart === node.textEnd) continue;
      if (start === end) {
        if (start < node.textStart || start > node.textEnd || (!left && start === node.textEnd)) continue;
        const index = start - node.textStart;
        text[i] = text[i].slice(0, index) + middle + text[i].slice(index);
        break;
      }
      if (node.textEnd <= start || node.textStart >= end) continue;
      const from = Math.max(0, start - node.textStart),
        to = Math.min(node.text.length, end - node.textStart);
      const width = Array.from(node.text.slice(from, to)).length;
      // Equal-length edits have a one-to-one character mapping across styled runs.
      const replacement =
        a.length === b.length
          ? b.slice(left + consumed, left + consumed + width).join("")
          : consumed
            ? ""
            : middle;
      text[i] = text[i].slice(0, from) + replacement + text[i].slice(to);
      consumed += width;
    }
  }
  return text;
}
