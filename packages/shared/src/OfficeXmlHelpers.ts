import { documentStamp } from "./DocumentIdentity.js";
import { createHash, randomUUID } from "node:crypto";
import { open, stat, unlink } from "node:fs/promises";
import { dirname, extname, join } from "node:path";
import { renameWithWinRetry } from "./WinFsHelpers.js";

function safeFromCodePoint(code: number, fallback: string): string {
  if (!Number.isInteger(code) || code < 0 || code > 0x10ffff) return fallback;
  return String.fromCodePoint(code);
}

/**
 * Single-pass XML entity decoder (prevents double-decoding `&amp;lt;` into `<`).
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
