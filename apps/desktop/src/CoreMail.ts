import type { MailAccountConfig } from "../../../packages/shared/src/OfficeConnectorTypes.js";
import {
  check,
  date,
  hash,
  iso,
  key,
  type Binding,
  type ReadPage,
  type ReadIndex,
  type Original,
} from "../../../packages/context-loom/src/core/Contracts.js";
import { dayMs, windowStart } from "../../../packages/context-loom/src/core/Journal.js";
import {
  connectSocket,
  IMAP_LITERAL_KEEP_BYTES,
  imapCommand,
  imapQuote,
  parseMimeHeadersMap,
  parseRawMimeMessage,
} from "./MailClient.js";

const monthNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
// UIDs prove immutable bytes, not the completeness of an earlier decoder's extraction.
// Changing the stamp also changes the evidence version, leaving historical quotations intact.
const mimeStamp = "mime-v3";
// Display names may contain other addresses. Only a single, unambiguous envelope address is an identity.
// Unsupported group and obsolete address syntax cannot establish responsibility or a receipt.
const safeId = (s?: string) => s?.trim().match(/^<[^<>\s@]+@[^<>\s@]+>$/)?.[0] ?? "";
const addr = /^[a-z\d.!#$%&'*+/=?^_{|}~+-]+@[\w-]+(?:\.[\w-]+)+$/i;
function addresses(header: string) {
  const withoutNames = header.replace(/"(?:\\.|[^"\\])*"/g, " ").replace(/\([^()]*\)/g, " ");
  if (/["():;]/.test(withoutNames)) return [];
  const values: string[] = [];
  for (const part of withoutNames.split(",")) {
    const text = part.trim();
    const mailbox = text.match(/^[^<>@]*<([^<>]+)>$/)?.[1]?.trim() ?? text;
    if (!addr.test(mailbox)) return [];
    values.push(mailbox.toLowerCase());
  }
  return values;
}

export function mailBinding(account: MailAccountConfig, kind: "mail" | "sent"): Binding {
  const fingerprint = hash(
    account.id,
    account.imapHost,
    account.imapPort,
    account.imapTls,
    account.email,
    account.username,
    account.domainScope ?? "work"
  );
  return {
    source: kind + ":" + key(fingerprint),
    fingerprint,
    category: kind,
    clearScope: key(
      account.imapHost.trim().toLowerCase(),
      account.imapPort,
      account.username.trim() || account.email.trim(),
      account.email.trim().toLowerCase()
    ),
    label: account.name + (kind === "mail" ? " · 收件箱" : " · 已发送"),
    domain: account.domainScope ?? "work",
    account: account.email.trim().toLowerCase(),
  };
}

// Date.parse also accepts bare numbers and fills in missing dates, which cannot prove a window.
function mailTime(value: string) {
  const stamp = value.trim();
  const parts = stamp.match(
    /^(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),\s*)?(\d{1,2})\s+([A-Z]{3})\s+(\d{4})\s+(\S+)\s+(\S+)(?:\s*\([^()]*\))*$/i
  );
  const clock = /^(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/;
  const zone = /^(?:(?:GMT|UTC)?[+-](?:[01]\d|2[0-3]):?[0-5]\d|UT|UTC|GMT|[ECMP][SD]T)$/i;
  if (!parts || !clock.test(parts[4]) || !zone.test(parts[5])) return NaN;
  const day = Number(parts[1]),
    year = Number(parts[3]);
  const month = monthNames.findIndex((m) => m.toLowerCase() === parts[2].toLowerCase());
  if (month < 0 || year < 1900 || !day || day > new Date(Date.UTC(year, month + 1, 0)).getUTCDate())
    return NaN;
  return Date.parse(stamp);
}

export function parseOriginal(
  raw: string,
  binding: Binding,
  namespace: string,
  uid: number,
  allowTruncatedAttachmentTail = false
): Original {
  check(!raw.endsWith("[邮件过大，剩余附件内容已跳过]"), "邮件体积过大，正文未完整读取");
  const head = raw.split(/\r?\n\r?\n/, 1)[0];
  const headers = parseMimeHeadersMap(head);
  for (const name of ["date", "from", "to", "message-id", "in-reply-to"]) {
    check((head.match(new RegExp("^" + name + "\\s*:", "gim")) ?? []).length <= 1, "邮件标识或身份重复");
  }
  const stamp = headers.get("date");
  check(stamp, "邮件缺少日期");
  const message = safeId(headers.get("message-id"));
  const replyTo = safeId(headers.get("in-reply-to"));
  if (allowTruncatedAttachmentTail) {
    const ct = headers.get("content-type") ?? "";
    const bMatch = ct.match(/boundary\s*=\s*(?:"([^"]+)"|([^;\s]+))/i);
    const boundaryToken = (bMatch?.[1] ?? bMatch?.[2] ?? "").trim();
    check(boundaryToken.length > 0, "超大单段邮件无法确认正文完整性");
    const marker = "--" + boundaryToken;
    const firstIdx = raw.indexOf(marker);
    const secondIdx = firstIdx >= 0 ? raw.indexOf(marker, firstIdx + marker.length) : -1;
    check(firstIdx >= 0 && secondIdx > firstIdx, "超大邮件正文部分尚未完整结束");
  }
  const parsed = allowTruncatedAttachmentTail
    ? parseRawMimeMessage(raw, 256000)
    : parseRawMimeMessage(raw, 256000, "complete");
  check(parsed.textBody.trim() && parsed.textBody.length < 256001, "邮件正文为空或未完整读取");
  const from = addresses(headers.get("from") || "");
  const to = addresses(headers.get("to") || "");
  const actor = from.length === 1 ? from[0] : "";
  const direct =
    to.includes(binding.account) && binding.category === "mail" && !!actor && actor !== binding.account;
  const object = namespace + "/" + uid;
  return {
    object,
    stamp: mimeStamp,
    version: hash(mimeStamp, raw),
    origin: message ? key(binding.account, message) : key(binding.source, object),
    title: parsed.subject,
    text: parsed.textBody,
    when: iso(mailTime(stamp)),
    actor,
    locator:
      binding.label + " · UID " + object.split("/").slice(-2).join("/") + (message ? " · " + message : ""),
    mail: {
      message,
      replyTo,
      recipient: to.join(", "),
      direct,
      sentBySelf: binding.category === "sent" && actor === binding.account,
      // Missing/invalid parent IDs are not evidence of independence when any thread header exists.
      standalone:
        !/^(?:in-reply-to|references|thread-index|thread-topic)\s*:/im.test(head) &&
        !/^\s*(?:re|fw|fwd|回复|答复|转发)\s*[:：]/i.test(parsed.subject),
    },
  };
}

// UID SEARCH SINCE uses INTERNALDATE. Imported archives may all have today's INTERNALDATE,
// so request only the Date header and byte count before fetching any whole message.
function declaredMessages({ lines, literals }: { lines: string[]; literals: string[] }) {
  const messages = new Map<number, { bytes: number; when: number } | null>();
  let index = 0;
  for (const [i, line] of lines.entries()) {
    // imapCommand keeps one literal for each nonempty {n}. A UID may follow the literal.
    const length = Number(line.match(/\{(\d+)\}$/)?.[1]);
    if (!length) continue;
    const raw = literals[index++];
    const head = line.match(
      /^\*\s+\d+\s+FETCH\s+\((.*)\bBODY\[HEADER\.FIELDS\s+\((?:DATE|"DATE")\)\]\s+\{\d+\}$/i
    );
    const tail = lines[i + 1]?.match(/^([^*]*)\)\s*$/);
    if (!head || !tail) continue;
    const attrs = (head[1] + " " + tail[1])
      .replace(/\b(?:FLAGS\s+\([^()]*\)|MODSEQ\s+\(\d+\))/gi, " ")
      .trim();
    const ids = Array.from(attrs.matchAll(/(?:^|\s)UID\s+(\d+)(?=\s|$)/gi));
    if (ids.length !== 1) continue;
    const uid = Number(ids[0][1]);
    const bytes = Number(attrs.match(/(?:^|\s)RFC822\.SIZE\s+(\d+)(?=\s|$)/i)?.[1]);
    const header = raw?.replace(/\r?\n[ \t]+/g, " ").match(/^DATE:[ \t]*([^\r\n]+)(?:\r?\n){1,2}$/i);
    const when = header ? mailTime(header[1]) : NaN;
    const valid =
      !messages.has(uid) &&
      attrs.split(/\s+/).length === 4 &&
      Number.isSafeInteger(bytes) &&
      bytes > 0 &&
      Number.isFinite(when) &&
      Buffer.byteLength(raw) === length &&
      bytes >= length;
    messages.set(uid, valid ? { bytes, when } : null);
  }
  return messages;
}

function mailReadSecret(account: MailAccountConfig): { mode: "xoauth2" | "password"; secret: string } {
  if (account.authType === "xoauth2") {
    const token = account.oauthAccessToken?.trim() || account.password?.trim() || "";
    return { mode: "xoauth2", secret: token };
  }
  return { mode: "password", secret: account.password ?? "" };
}

function buildImapXoauth2(username: string, accessToken: string): string {
  return Buffer.from(`user=${username}\x01auth=Bearer ${accessToken}\x01\x01`, "utf8").toString("base64");
}

const OVERSIZED_MARKER = "\n\n[邮件过大，剩余附件内容已跳过]";

/** Only IMAP EXAMINE + metadata + BODY.PEEK. No command, folder, flag or sender is accepted from inference. */
export async function* readMailbox(
  account: MailAccountConfig,
  binding: Binding,
  until: string,
  signal: AbortSignal,
  known: ReadIndex = []
): AsyncGenerator<ReadPage> {
  signal.throwIfAborted();
  const sent = binding.category === "sent";
  const from = windowStart(until);
  const cred = mailReadSecret(account);
  check(
    account.enabled &&
      account.username &&
      cred.secret &&
      !/[\r\n\0]/.test(account.username + cred.secret) &&
      account.imapHost &&
      mailBinding(account, sent ? "sent" : "mail").source === binding.source,
    "邮箱身份或授权已变更"
  );
  check(account.imapTls || ["127.0.0.1", "::1"].includes(account.imapHost), "邮箱只读连接需要 TLS");
  const socket = await connectSocket(account.imapHost, account.imapPort || 993, account.imapTls);
  const abort = () => socket.close();
  signal.addEventListener("abort", abort, { once: true });
  try {
    signal.throwIfAborted();
    let seq = 0;
    const command = async (line: string, error: string) => {
      signal.throwIfAborted();
      const res = await imapCommand(socket, "A" + ++seq, line);
      check(res.status === "OK", error);
      return res;
    };
    check(/^\* OK/i.test(await socket.readLine()), "邮箱握手失败");
    if (cred.mode === "xoauth2") {
      await command(
        "AUTHENTICATE XOAUTH2 " + buildImapXoauth2(account.username, cred.secret),
        "邮箱 XOAUTH2 认证失败"
      );
    } else {
      await command("LOGIN " + imapQuote(account.username) + " " + imapQuote(cred.secret), "邮箱登录失败");
    }
    let folder = "INBOX";
    if (sent) {
      const list = await command('LIST "" "*"', "无法核实已发送目录");
      const special = list.lines.filter((line) => /^\* LIST \([^)]*\\Sent(?:\s|\))/i.test(line));
      check(special.length <= 1, "存在多个已发送目录");
      if (special.length === 1) {
        const match = special[0]?.match(/(?:\s"([^"]+)"|\s([^\s"]+))$/);
        check(match && (match[1] || match[2]), "无法解析已发送目录");
        folder = match[1] || match[2];
      } else {
        // Fallback for IMAP servers that omit RFC 6154 SPECIAL-USE \Sent flags in LIST responses:
        // accept a single unambiguous standard Sent folder name among selectable mailboxes.
        const fallbackFolders = parseStandardSentFolders(list.lines);
        check(fallbackFolders.length <= 1, "存在多个已发送目录");
        check(fallbackFolders.length === 1, "服务器未明确标识已发送目录");
        folder = fallbackFolders[0]!;
      }
      check(!/^(INBOX|Drafts|Trash)$/i.test(folder), "已发送目录无法确认");
    }
    const selected = await command("EXAMINE " + imapQuote(folder), "无法只读打开" + binding.label);
    const validity = selected.lines.join(" ").match(/\[UIDVALIDITY\s+(\d+)\]/i)?.[1];
    check(validity, "缺少邮箱 UIDVALIDITY");
    // UIDVALIDITY has mailbox-local scope, including when SPECIAL-USE points to a replacement folder.
    const namespace = sent ? key(folder) + "/" + validity : validity;
    const since = new Date(date(from) - dayMs);
    const sinceDay = [since.getUTCDate(), monthNames[since.getUTCMonth()], since.getUTCFullYear()].join("-");
    const search = await command("UID SEARCH SINCE " + sinceDay, "查询邮件范围失败");
    const result = search.lines.filter((x) => /^\* SEARCH(?: |$)/i.test(x));
    check(result.length === 1 && /^\* SEARCH(?: \d+)*\s*$/i.test(result[0]), "邮件查询结果不完整");
    const ids = result[0]
      .trim()
      .split(/\s+/)
      .slice(2)
      .map(Number)
      .sort((a, b) => b - a);
    check(
      ids.every((uid) => Number.isSafeInteger(uid) && uid > 0 && uid <= 0xffffffff),
      "邮箱 UID 无效"
    );
    check(new Set(ids).size === ids.length, "邮件范围含有重复标识");
    // RFC 9051 identifies an immutable message by mailbox + UIDVALIDITY + UID. Re-list even on a no-op run.
    const reuse = new Map(
      known.filter((entry) => entry.stamp === mimeStamp).map((entry) => [entry.object, entry.id])
    );
    let cursor = "";
    const gaps: string[] = [];
    for (let offset = 0; offset < Math.max(1, ids.length); offset += 16) {
      const items: Original[] = [];
      const unchanged: string[] = [];
      const pending: number[] = [];
      for (const uid of ids.slice(offset, offset + 16)) {
        const stored = reuse.get(namespace + "/" + uid);
        if (stored) unchanged.push(stored);
        else pending.push(uid);
      }
      // Do not ask the shared IMAP reader to drain an entire attachment it cannot retain.
      const metadata = pending.length
        ? declaredMessages(
            await command(
              "UID FETCH " + pending.join(",") + " (UID RFC822.SIZE BODY.PEEK[HEADER.FIELDS (DATE)])",
              "未能核实邮件日期和大小，正文未读取"
            )
          )
        : undefined;
      for (const uid of pending) {
        signal.throwIfAborted();
        const entry = metadata?.get(uid);
        if (!entry) {
          gaps.push("UID " + uid + " 日期或大小未核实，正文未读取");
          continue;
        }
        const { bytes, when } = entry;
        if (when < date(from) || when > date(until)) continue;
        if (bytes > IMAP_LITERAL_KEEP_BYTES) {
          if (!sent && bytes <= 10 * 1024 * 1024) {
            const partial = await imapCommand(
              socket,
              "A" + ++seq,
              `UID FETCH ${uid} (UID BODY.PEEK[]<0.${IMAP_LITERAL_KEEP_BYTES}>)`
            );
            if (partial.status === "OK" && partial.literals.length === 1) {
              const bodyIdx = partial.lines.findIndex((line) =>
                /^\*\s+\d+\s+FETCH\s+\(.*\bBODY\[\]<0>\s+\{\d+\}$/i.test(line)
              );
              const resp = bodyIdx < 0 ? "" : partial.lines.slice(bodyIdx, bodyIdx + 2).join(" ");
              const uidMatches = Array.from(resp.matchAll(/\bUID\s+(\d+)\b/gi));
              if (uidMatches.length === 1 && Number(uidMatches[0][1]) === uid) {
                try {
                  const rawSlice = partial.literals[0].endsWith(OVERSIZED_MARKER)
                    ? partial.literals[0].slice(0, -OVERSIZED_MARKER.length)
                    : partial.literals[0];
                  const item = parseOriginal(rawSlice, binding, namespace, uid, true);
                  check(date(item.when) === when, "邮件日期与元数据不一致");
                  items.push(item);
                  gaps.push("UID " + uid + " 附件较大，已仅核实邮件正文部分");
                  continue;
                } catch {
                  // Fall through to standard oversized gap notice below when prefix lacks complete plain text.
                }
              }
            }
          }
          gaps.push("UID " + uid + " 邮件过大，正文未读取");
          continue;
        }
        const msg = await imapCommand(socket, "A" + ++seq, "UID FETCH " + uid + " (UID BODY.PEEK[])");
        // A tagged NO rejects one UID. A broken connection or protocol error is unsafe to resume in-place.
        if (msg.status === "NO") {
          gaps.push("UID " + uid + " 读取失败");
          continue;
        }
        check(msg.status === "OK", "邮箱拒绝只读查询");
        // Check the UID and byte count on the actual body response, not a preceding unsolicited FETCH.
        const body = msg.lines.findIndex((line) =>
          /^\*\s+\d+\s+FETCH\s+\(.*\bBODY\[\]\s+\{\d+\}$/i.test(line)
        );
        const response = body < 0 ? "" : msg.lines.slice(body, body + 2).join(" ");
        const received = Array.from(response.matchAll(/\bUID\s+(\d+)\b/gi));
        if (
          received.length !== 1 ||
          Number(received[0][1]) !== uid ||
          msg.literals.length !== 1 ||
          Number(response.match(/\{(\d+)\}/)?.[1]) !== bytes
        ) {
          gaps.push("UID " + uid + " 正文缺失或与元数据不符");
          continue;
        }
        try {
          const item = parseOriginal(msg.literals[0], binding, namespace, uid);
          check(date(item.when) === when, "邮件日期与元数据不一致");
          items.push(item);
        } catch {
          gaps.push("UID " + uid + " 日期或正文不完整");
        }
      }
      const next = ids[offset + 16] ? namespace + "/" + ids[offset + 16] : "";
      yield {
        source: binding.source,
        fingerprint: binding.fingerprint,
        cursor,
        next,
        items,
        unchanged,
        from,
        until,
        gaps:
          gaps.length <= 20 ? [...gaps] : [...gaps.slice(0, 19), "另有 " + (gaps.length - 19) + " 封未读"],
        complete: !next && !gaps.length,
      };
      cursor = next;
    }
  } finally {
    signal.removeEventListener("abort", abort);
    socket.close();
  }
}

const STANDARD_SENT_FOLDER_NAMES = new Set([
  "sent",
  "sent items",
  "sent messages",
  "sent mail",
  "已发送",
  "已发送邮件",
]);

function parseStandardSentFolders(lines: readonly string[]): string[] {
  const matched: string[] = [];
  for (const line of lines) {
    const m = line.match(/^\* LIST \(([^)]*)\)\s+(?:"[^"]*"|NIL)\s+(?:"([^"]+)"|([^\s"]+))$/i);
    if (!m) continue;
    const flags = m[1] ?? "";
    if (/\\(?:Noselect|NonExistent|Trash|Drafts|Junk|Archive|All)\b/i.test(flags)) continue;
    const rawName = (m[2] ?? m[3] ?? "").trim();
    if (!rawName) continue;
    const lower = rawName.toLowerCase();
    const leaf = lower.startsWith("inbox.") || lower.startsWith("inbox/") ? lower.slice(6) : lower;
    if (STANDARD_SENT_FOLDER_NAMES.has(lower) || STANDARD_SENT_FOLDER_NAMES.has(leaf)) {
      if (!matched.includes(rawName)) matched.push(rawName);
    }
  }
  return matched;
}
