import { createHash, randomUUID } from "node:crypto";
import { basename } from "node:path";
import { check, hash } from "../../../packages/context-loom/src/core/Contracts.js";
import { safeLine } from "../../../packages/context-loom/src/core/DeliveryPrimitives.js";

export interface MailAttachment {
  name: string;
  bytes: Buffer;
}
const invalid = "附件名称、内容或授权版本未通过核验。";
const plain = "Content-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64";
const mixed = "Content-Type: multipart/mixed; boundary=";
const binary =
  "Content-Type: application/octet-stream\r\nContent-Transfer-Encoding: base64\r\nContent-Disposition: attachment; filename*=UTF-8''";

function validate(list: MailAttachment[]) {
  const names = new Set<string>();
  // Keep the complete RFC822 message safely within the existing bounded IMAP literal.
  let size = 0;
  for (const { name, bytes } of list) {
    check(
      safeLine(name) &&
        name === basename(name) &&
        !name.includes("\\") &&
        !names.has(name.toLowerCase()) &&
        Buffer.byteLength(name) <= 200,
      invalid
    );
    size += bytes.byteLength;
    names.add(name.toLowerCase());
  }
  check(list.length <= 4 && size <= 512 * 1024, "附件合计超过回执可核验范围，请减少文件或改用受控链接。");
}
export function attachmentOutput(base: string, list: MailAttachment[]) {
  if (!list.length) return base;
  validate(list);
  return hash(
    "mail-parts",
    base,
    list.map((f) => [f.name, createHash("sha256").update(f.bytes).digest("hex")])
  );
}

export function attachFiles(message: string, list: MailAttachment[]) {
  if (!list.length) return message;
  validate(list);
  const index = message.indexOf(plain + "\r\n\r\n");
  check(index > 0, invalid);
  const boundary = "vl-" + randomUUID();
  const separator = "\r\n--" + boundary;
  const parts = list.map(
    ({ name, bytes }) =>
      binary +
      encodeURIComponent(name).replace(/['()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase()) +
      "\r\n\r\n" +
      bytes
        .toString("base64")
        .replace(/.{1,76}/g, "$&\r\n")
        .trimEnd()
  );
  return (
    message.slice(0, index) +
    mixed +
    '"' +
    boundary +
    '"\r\n' +
    separator +
    "\r\n" +
    [message.slice(index), ...parts].join(separator + "\r\n") +
    separator +
    "--"
  );
}

// Only accept this emitter's bounded, single-body multipart shape. A different
// disposition, second text body or changed filename cannot verify as the reviewed message.
export function splitAttachments(message: string) {
  const end = message.indexOf("\r\n\r\n");
  const match = /^Content-Type: multipart\/mixed; boundary="(vl-[a-f0-9-]{36})"$/m.exec(
    message.slice(0, end)
  );
  if (!match) return { message, files: [] };
  const separator = "\r\n--" + match[1];
  const raw = message.slice(end + 2).trimEnd();
  check(raw.startsWith(separator + "\r\n" + plain + "\r\n\r\n") && raw.endsWith(separator + "--"), invalid);
  const parts = raw.slice(separator.length + 2, -separator.length - 2).split(separator + "\r\n");
  const body = parts.shift()!;
  const files = parts.map((part) => {
    check(part.startsWith(binary), invalid);
    const pos = part.indexOf("\r\n\r\n");
    check(pos > binary.length, invalid);
    const name = decodeURIComponent(part.slice(binary.length, pos));
    const encoded = part.slice(pos + 4).replaceAll("\r\n", "");
    const bytes = Buffer.from(encoded, "base64");
    check(bytes.toString("base64") === encoded, invalid);
    return { name, bytes };
  });
  validate(files);
  check(files.length, invalid);
  return {
    message:
      message.slice(0, end).replace(match[0], body.slice(0, body.indexOf("\r\n\r\n"))) +
      body.slice(body.indexOf("\r\n\r\n")),
    files,
  };
}
