import {
  type Binding,
  check,
  date,
  hash,
  iso,
  key,
  type Original,
  type ReadIndex,
  type ReadPage,
} from "@veloom/context-loom/core/Contracts.js";
import { dayMs, windowStart } from "@veloom/context-loom/core/WindowAging.js";
import type { MailAccountConfig } from "@veloom/shared/OfficeConnectorTypes.js";
import {
  connectSocket,
  decodeRfc2047Header,
  IMAP_LITERAL_KEEP_BYTES,
  imapCommand,
  imapQuote,
  parseMimeHeadersMap,
  parseRawMimeMessage,
} from "./MailClient.js";
import { fetchBodyBatch } from "./MailImapTlsHelpers.js";

const monthNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
// UIDs prove immutable bytes, not the completeness of an earlier decoder's extraction.
// Changing the stamp also changes the evidence version, leaving historical quotations intact.
const mimeStamp = "mime-v3";
// Display names may contain other addresses. Only a single, unambiguous envelope address is an identity.
export const outboundMessageId = (ticket: string, from: string) =>
  "<veloom." + ticket + "@" + from.split("@")[1] + ">";
// Unsupported group and obsolete address syntax cannot establish responsibility or a receipt.
const safeId = (s?: string) => s?.trim().match(/^<[^<>\s@]+@[^<>\s@]+>$/)?.[0] ?? "";
const addr = /^[a-z\d.!#$%&'*+/=?^_{|}~+-]+@[\w-]+(?:\.[\w-]+)+$/i;
function canonicalAddress(value: string) {
  const at = value.lastIndexOf("@");
  return at < 0 ? value : value.slice(0, at) + value.slice(at).toLowerCase();
}
function addresses(header: string, exactLocal = false) {
  const withoutNames = header.replace(/"(?:\\.|[^"\\])*"/g, " ").replace(/\([^()]*\)/g, " ");
  if (/["():;]/.test(withoutNames)) return [];
  const values: string[] = [];
  for (const part of withoutNames.split(",")) {
    const text = part.trim();
    const mailbox = text.match(/^[^<>@]*<([^<>]+)>$/)?.[1]?.trim() ?? text;
    if (!addr.test(mailbox)) return [];
    values.push(exactLocal ? canonicalAddress(mailbox) : mailbox.toLowerCase());
  }
  return values;
}

type ExtendedMailMeta = NonNullable<Original["mail"]> & {
  cc?: string[];
};

const HIDDEN_NAME_CHARS = /[\x00-\x1f\x7f-\x9f\u061c\u200b\u200e\u200f\u202a-\u202e\u2066-\u2069\uFEFF]/gu;

function extractSenderDisplayName(
  rawFromHeader: string | undefined,
  verifiedActor: string
): string | undefined {
  if (!rawFromHeader || !verifiedActor) return undefined;
  const trimmed = rawFromHeader.trim();
  if (!trimmed.endsWith(">")) return undefined;
  const angleIdx = trimmed.lastIndexOf("<");
  if (angleIdx <= 0) return undefined;
  let phrase = trimmed.slice(0, angleIdx).trim();
  if (!phrase) return undefined;
  if (phrase.startsWith('"') && phrase.endsWith('"') && phrase.length >= 2) {
    phrase = phrase
      .slice(1, -1)
      .replace(/\\(["\\])/g, "$1")
      .trim();
  }
  let decoded = decodeRfc2047Header(phrase)
    .replace(HIDDEN_NAME_CHARS, "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
  if (decoded.startsWith('"') && decoded.endsWith('"') && decoded.length >= 2) {
    decoded = decoded
      .slice(1, -1)
      .replace(/\\(["\\])/g, "$1")
      .trim();
  }
  if (
    !decoded ||
    decoded.length > 80 ||
    decoded.includes("@") ||
    /[<>]/.test(decoded) ||
    decoded.toLowerCase() === verifiedActor.toLowerCase()
  ) {
    return undefined;
  }
  return decoded;
}

function extractEnvelopeCc(
  rawCcHeader: string | undefined,
  toList: readonly string[],
  actor: string,
  account: string,
  isSentMailbox: boolean
): string[] | undefined {
  const parsedCc = rawCcHeader ? addresses(rawCcHeader) : [];
  const toPeers =
    !isSentMailbox && (toList.length > 1 || (toList.length === 1 && !toList.includes(account))) ? toList : [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const candidate of [...toPeers, ...parsedCc]) {
    if (!candidate || candidate === account || candidate === actor) continue;
    if (isSentMailbox && toList.includes(candidate)) continue;
    if (!seen.has(candidate)) {
      seen.add(candidate);
      out.push(candidate);
      if (out.length >= 20) break;
    }
  }
  return out.length > 0 ? out : undefined;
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
  for (const name of ["date", "from", "to", "cc", "message-id", "in-reply-to"]) {
    check((head.match(new RegExp("^" + name + "\\s*:", "gim")) ?? []).length <= 1, "邮件标识或身份重复");
  }
  const stamp = headers.get("date");
  check(stamp, "邮件缺少日期");
  const message = safeId(headers.get("message-id"));
  const replyTo = safeId(headers.get("in-reply-to"));
  const threadRoot = safeId(headers.get("references")?.trim().split(/\s+/, 1)[0]);
  const submitted = headers.get("auto-submitted")?.split(";", 1)[0].trim().toLowerCase();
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
  const fromRaw = headers.get("from") || "";
  const from = addresses(fromRaw);
  const to = addresses(headers.get("to") || "");
  const actor = from.length === 1 ? from[0] : "";
  const sentBySelf = binding.category === "sent" && actor === binding.account;
  const senderName = extractSenderDisplayName(fromRaw, actor);
  const cc = extractEnvelopeCc(headers.get("cc"), to, actor, binding.account, sentBySelf);
  const direct =
    to.includes(binding.account) && binding.category === "mail" && !!actor && actor !== binding.account;
  const object = namespace + "/" + uid;
  const mailMeta: ExtendedMailMeta = {
    message,
    replyTo,
    ...(headers.has("reply-to") ? { replyAddresses: addresses(headers.get("reply-to")!, true) } : {}),
    ...(threadRoot ? { threadRoot } : {}),
    ...(submitted && submitted !== "no" ? { autoSubmitted: true } : {}),
    ...(senderName ? { senderName } : {}),
    ...(cc ? { cc } : {}),
    // Reply-all peers in cc include other To addresses. Preserve the actual header separately.
    ...(headers.has("cc") ? { headerCc: addresses(headers.get("cc")!) } : {}),
    recipient: to.join(", "),
    direct,
    sentBySelf,
    // Missing/invalid parent IDs are not evidence of independence when any thread header exists.
    standalone:
      !/^(?:in-reply-to|references|thread-index|thread-topic)\s*:/im.test(head) &&
      !/^\s*(?:re|fw|fwd|回复|答复|转发)\s*[:：]/i.test(parsed.subject),
  };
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
    mail: mailMeta,
  };
}

// UID SEARCH SINCE uses INTERNALDATE. Imported archives may all have today's INTERNALDATE,
// so verify both dates and the byte count before fetching any whole message.
function declaredMessages({ lines, literals }: { lines: string[]; literals: string[] }) {
  const messages = new Map<number, { bytes: number; when: number; arrival: number } | null>();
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
    const internal = attrs.match(
      /(?:^|\s)INTERNALDATE "([ \d]\d)-([A-Z]{3})-(\d{4}) (\d{2}:\d{2}:\d{2} [+-]\d{4})"(?=\s|$)/i
    );
    const arrival = internal ? mailTime(internal.slice(1).join(" ")) : NaN;
    const ids = Array.from(attrs.matchAll(/(?:^|\s)UID\s+(\d+)(?=\s|$)/gi));
    if (ids.length !== 1) continue;
    const uid = Number(ids[0][1]);
    const bytes = Number(attrs.match(/(?:^|\s)RFC822\.SIZE\s+(\d+)(?=\s|$)/i)?.[1]);
    const header = raw?.replace(/\r?\n[ \t]+/g, " ").match(/^DATE:[ \t]*([^\r\n]+)(?:\r?\n){1,2}$/i);
    const when = header ? mailTime(header[1]) : NaN;
    const valid =
      !messages.has(uid) &&
      Number.isFinite(arrival) &&
      attrs.replace(internal![0], " ").trim().split(/\s+/).length === 4 &&
      Number.isSafeInteger(bytes) &&
      bytes > 0 &&
      Number.isFinite(when) &&
      Buffer.byteLength(raw) === length &&
      bytes >= length;
    messages.set(uid, valid ? { bytes, when, arrival } : null);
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

export type MailRestriction = {
  kind: "sender" | "thread" | "recipient";
  cursor?: { namespace: string; uid: number };
  onCursor?(cursor: { namespace: string; uid: number }): void;
  clearedAt?: number;
  target: string;
  start: number;
  live: () => void;
  sentThread?: true;
};

export function validMailRestriction(kind: MailRestriction["kind"], target: string) {
  return kind === "sender" || kind === "recipient"
    ? addr.test(target)
    : /^<[a-z0-9_.+~-]+@[a-z0-9.-]+>$/i.test(target);
}

// IMAP FROM and HEADER use substring search. Confirm a single exact address / root
// on the immutable UID before asking for a body, including when a display name matches.
function inScope(raw: string, restriction: MailRestriction) {
  const fields = parseMimeHeadersMap(raw);
  const one = (name: string) => (raw.match(new RegExp("^" + name + "\\s*:", "gim")) ?? []).length <= 1;
  if (restriction.kind === "sender" || restriction.kind === "recipient") {
    const sender = restriction.kind === "sender";
    const field = sender ? "from" : "to";
    const candidates = addresses(fields.get(field) || "", true);
    if (!one(field) || !candidates.length || (sender && candidates.length !== 1)) return undefined;
    return candidates.includes(canonicalAddress(restriction.target));
  }
  const root = fields.get("references")?.split(/\s+/, 1)[0] ?? fields.get("in-reply-to");
  return one("references") && one("in-reply-to") && safeId(root) === restriction.target;
}

async function restrictedUID(
  uid: number,
  restriction: MailRestriction,
  command: (line: string, error: string) => Promise<{ lines: string[]; literals: string[] }>
) {
  const fields =
    restriction.kind === "sender"
      ? "FROM"
      : restriction.kind === "recipient"
        ? "TO"
        : "IN-REPLY-TO REFERENCES";
  const result = await command(
    "UID FETCH " + uid + " (UID BODY.PEEK[HEADER.FIELDS (" + fields + ")])",
    "无法按授权对象核实邮件标识"
  );
  const [line, tail] = result.lines;
  const header = result.literals[0];
  const head = line?.match(/^\* \d+ FETCH \((.*?)BODY\[HEADER\.FIELDS \(([^)]*)\)\] \{(\d+)\}$/i);
  check(
    head &&
      tail?.endsWith(")") &&
      result.literals.length === 1 &&
      head[2].replaceAll('"', "").toUpperCase() === fields &&
      (head[1] + " " + tail.slice(0, -1)).trim().toUpperCase() === "UID " + uid &&
      Buffer.byteLength(header) === Number(head[3]),
    "邮件标识或响应范围不一致"
  );
  return inScope(header, restriction);
}

// Keep the server's wire name intact (including IMAP4rev1 modified UTF-7).
// LIST may use a quoted string with escapes, an atom, or an octet-counted literal.
export function sentMailbox(list: { lines: string[]; literals: string[] }) {
  let literal = 0;
  let folder: string | undefined;
  for (const line of list.lines) {
    const length = Number(line.match(/\{(\d+)\}$/)?.[1]);
    const value = length ? list.literals[literal++] : undefined;
    const attrs = line
      .match(/^\* LIST \(([^)]*)\) /i)?.[1]
      .toLowerCase()
      .split(/\s+/);
    if (!attrs?.includes("\\sent")) continue;
    check(folder === undefined, "存在多个已发送目录");
    check(!attrs.includes("\\noselect"), "已发送目录不可用");
    const match = line.match(
      /^\* LIST \([^)]*\) (?:NIL|"(?:[^"\\]|\\["\\])") (?:"((?:[^"\\]|\\["\\])*)"|([^\s"{}()]+)|\{\d+\})(?: \(.*\))?$/i
    );
    check(match, "无法解析已发送目录");
    folder = match[1]?.replace(/\\(["\\])/g, "$1") ?? match[2] ?? value;
    check(
      folder &&
        (!length || Buffer.byteLength(folder) === length) &&
        !/[\r\n\0\uFFFD]/.test(folder) &&
        !/^(INBOX|Drafts|Trash)$/i.test(folder),
      "已发送目录无法确认"
    );
  }
  check(folder, "服务器未明确标识已发送目录");
  return folder;
}

/** Only IMAP EXAMINE + metadata + BODY.PEEK. A restricted search uses a verified address or message ID, never a raw IMAP expression. */
export async function* readMailbox(
  account: MailAccountConfig,
  binding: Binding,
  until: string,
  signal: AbortSignal,
  known: ReadIndex = [],
  restriction?: MailRestriction,
  onVersion?: (value: string) => void
): AsyncGenerator<ReadPage> {
  signal.throwIfAborted();
  const sent = binding.category === "sent";
  if (restriction) {
    restriction.live();
    check(
      (sent
        ? restriction.kind === "recipient" || (restriction.sentThread && restriction.kind === "thread")
        : restriction.kind === "sender" || restriction.kind === "thread") &&
        validMailRestriction(restriction.kind, restriction.target) &&
        Number.isSafeInteger(restriction.start),
      "仅允许精确收件对象"
    );
  }
  const from = restriction ? iso(restriction.start) : windowStart(until);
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
  const socket = await connectSocket(
    account.imapHost,
    account.imapPort || 993,
    account.imapTls,
    undefined,
    signal
  );
  const abort = () => socket.close();
  signal.addEventListener("abort", abort, { once: true });
  try {
    signal.throwIfAborted();
    let seq = 0;
    const command = async (line: string, error: string) => {
      signal.throwIfAborted();
      restriction?.live();
      const res = await imapCommand(socket, "A" + ++seq, line);
      signal.throwIfAborted();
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
      folder = sentMailbox(list);
    }
    const selected = await command("EXAMINE " + imapQuote(folder), "无法只读打开" + binding.label);
    const validity = selected.lines.join(" ").match(/\[UIDVALIDITY\s+(\d+)\]/i)?.[1];
    check(validity, "缺少邮箱 UIDVALIDITY");
    // UIDVALIDITY has mailbox-local scope, including when SPECIAL-USE points to a replacement folder.
    const namespace = sent ? key(folder) + "/" + validity : validity;
    if (onVersion) {
      const next = selected.lines.join(" ").match(/\[UIDNEXT\s+(\d+)\]/i)?.[1];
      const count = selected.lines.find((line) => /^\* \d+ EXISTS$/i.test(line));
      if (next && count) {
        onVersion(key(namespace, next, count));
        return;
      }
    }
    const since = new Date(date(from) - dayMs);
    const sinceDay = [since.getUTCDate(), monthNames[since.getUTCMonth()], since.getUTCFullYear()].join("-");
    const saved = restriction?.cursor;
    const lastUid = saved?.namespace === namespace ? saved.uid : 0;
    check(Number.isSafeInteger(lastUid) && lastUid >= 0 && lastUid <= 0xffffffff, "邮箱游标无效");
    const after = lastUid && lastUid < 0xffffffff ? " UID " + (lastUid + 1) + ":*" : "";
    const match = restriction && imapQuote(restriction.target);
    const by = !restriction
      ? ""
      : restriction.kind === "sender"
        ? " FROM " + match
        : restriction.kind === "recipient"
          ? " TO " + match
          : " OR HEADER IN-REPLY-TO " + match + " HEADER REFERENCES " + match;
    const search = await command("UID SEARCH SINCE " + sinceDay + by + after, "查询邮件范围失败");
    const result = search.lines.filter((x) => /^\* SEARCH(?: |$)/i.test(x));
    check(result.length === 1 && /^\* SEARCH(?: \d+)*\s*$/i.test(result[0]), "邮件查询结果不完整");
    const matches = result[0]
      .trim()
      .split(/\s+/)
      .slice(2)
      .map(Number)
      .sort((a, b) => (restriction ? a - b : b - a));
    check(
      matches.every((uid) => Number.isSafeInteger(uid) && uid > 0 && uid <= 0xffffffff),
      "邮箱 UID 无效"
    );
    check(new Set(matches).size === matches.length, "邮件范围含有重复标识");
    // N:* can also match the previous highest UID when the mailbox has no UID >= N.
    const ids = matches.filter((id) => id > lastUid);
    if (onVersion) {
      onVersion(key(namespace, ids));
      return;
    }
    // RFC 9051 identifies an immutable message by mailbox + UIDVALIDITY + UID. Re-list even on a no-op run.
    const reuse = new Map(
      known.filter((entry) => entry.stamp === mimeStamp).map((entry) => [entry.object, entry.id])
    );
    let cursor = "";
    let deferred = false;
    const gaps: string[] = [];
    for (let offset = 0; offset < Math.max(1, ids.length); offset += 16) {
      const items: Original[] = [];
      const unchanged: string[] = [];
      const pending: number[] = [];
      for (const uid of ids.slice(offset, offset + 16)) {
        const stored = reuse.get(namespace + "/" + uid);
        if (stored) unchanged.push(stored);
        else {
          const matched = !restriction || (await restrictedUID(uid, restriction, command));
          if (matched) pending.push(uid);
          else if (matched === undefined) gaps.push("UID " + uid + " 邮件对象无法确认");
        }
      }
      // Do not ask the shared IMAP reader to drain an entire attachment it cannot retain.
      const metadata = pending.length
        ? declaredMessages(
            await command(
              "UID FETCH " +
                pending.join(",") +
                " (UID RFC822.SIZE BODY.PEEK[HEADER.FIELDS (DATE)] INTERNALDATE)",
              "未能核实邮件日期和大小，正文未读取"
            )
          )
        : undefined;
      let bodies = new Map<number, Awaited<ReturnType<typeof imapCommand>>>();
      for (const uid of pending) {
        signal.throwIfAborted();
        const entry = metadata?.get(uid);
        if (!entry) {
          gaps.push("UID " + uid + " 日期或大小未核实，正文未读取");
          continue;
        }
        const { bytes, when, arrival } = entry;
        const delivery = sent ? when : arrival;
        if (delivery > date(until)) {
          deferred = true;
          continue;
        }
        // Incoming scoped observations follow delivery, not the sender's clock.
        // Never pull imported archives outside the normal lookback or revive a cleared header.
        if (
          delivery < date(from) ||
          when <= (restriction?.clearedAt ?? 0) ||
          (!sent && when < Math.min(date(from), date(windowStart(until))))
        )
          continue;
        const accept = (item: Original) => {
          check(date(item.when) === when, "邮件日期与元数据不一致");
          if (delivery !== when) {
            // Keep the ordinary history timestamp for the journal's clear watermark.
            if (restriction || when > date(until)) {
              item.locator += " · 信头日期 " + item.when;
              item.when = iso(delivery);
            } else item.locator += " · 到达时间 " + iso(delivery);
          }
          if (restriction?.kind === "sender") item.actor = canonicalAddress(restriction.target);
          items.push(item);
        };
        if (bytes > IMAP_LITERAL_KEEP_BYTES) {
          if (!restriction && !sent && bytes <= 10 * 1024 * 1024) {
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
                  accept(item);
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
        restriction?.live();
        // Scoped reads re-check their grant before every command and stay serial.
        if (!restriction && !bodies.has(uid)) {
          const group: number[] = [];
          for (const candidate of pending.slice(pending.indexOf(uid), pending.indexOf(uid) + 8)) {
            const info = metadata?.get(candidate);
            if (!info || info.bytes > IMAP_LITERAL_KEEP_BYTES) break;
            const delivered = sent ? info.when : info.arrival;
            if (
              delivered > date(until) ||
              delivered < date(from) ||
              info.when <= 0 ||
              (!sent && info.when < Math.min(date(from), date(windowStart(until))))
            )
              break;
            group.push(candidate);
          }
          if (group.length > 1) bodies = await fetchBodyBatch(socket, group, () => "A" + ++seq);
        }
        const msg =
          bodies.get(uid) ??
          (await imapCommand(socket, "A" + ++seq, "UID FETCH " + uid + " (UID BODY.PEEK[])"));
        bodies.delete(uid);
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
          if (restriction)
            check(inScope(msg.literals[0].split(/\r?\n\r?\n/, 1)[0], restriction), "邮件对象与只读授权不符");
          const item = parseOriginal(msg.literals[0], binding, namespace, uid);
          if (restriction?.kind === "recipient") {
            const fields = parseMimeHeadersMap(msg.literals[0].split(/\r?\n\r?\n/, 1)[0]);
            const sender = addresses(fields.get("from") ?? "", true);
            check(
              sender.length === 1 && sender[0] === canonicalAddress(account.email.trim()) && item.mail,
              "无法核实发件账号"
            );
            item.mail.recipient = addresses(fields.get("to") ?? "", true).join(", ");
          }
          accept(item);
        } catch {
          gaps.push("UID " + uid + " 日期或正文不完整");
        }
      }
      const next = ids[offset + 16] ? namespace + "/" + ids[offset + 16] : "";
      signal.throwIfAborted();
      restriction?.live();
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
      // The consumer has accepted this whole page. A gap or a future UID blocks the watermark.
      signal.throwIfAborted();
      restriction?.live();
      if (restriction?.onCursor && !deferred && !gaps.length) {
        const uid = ids[Math.min(offset + 16, ids.length) - 1];
        if (uid) restriction.onCursor({ namespace, uid });
      }
      cursor = next;
    }
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  } finally {
    signal.removeEventListener("abort", abort);
    socket.close();
  }
}

// Same read-only session and identity checks as collection. Never FETCH a message.
export async function mailboxChanges(
  account: MailAccountConfig,
  binding: Binding,
  until: string,
  signal: AbortSignal
) {
  let version = "";
  const probe = readMailbox(account, binding, until, signal, [], undefined, (value) => {
    version = value;
  });
  const result = await probe.next();
  check(result.done && version, "未取得邮箱变化标识");
  signal.throwIfAborted();
  return {
    status: "complete" as const,
    changes: [{ object: key(binding.source, "mailbox"), version, when: until }],
  };
}
