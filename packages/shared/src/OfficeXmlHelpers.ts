import { randomUUID } from "node:crypto";
import { open, rename, stat, unlink } from "node:fs/promises";
import { dirname, extname, join } from "node:path";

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

export async function writeBufferAtomically(
  targetPath: string,
  data: Buffer,
  recheck?: () => Promise<void>
): Promise<void> {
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
    await recheck?.();
    await rename(tmpPath, targetPath);
  } catch (err) {
    await unlink(tmpPath).catch(() => {}); // iron-rule-3-allow: atomic-temp
    throw err;
  }
}
