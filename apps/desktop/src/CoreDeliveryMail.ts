import { once } from "node:events";
import net from "node:net";
import tls from "node:tls";
import { type Binding, check, hash, key } from "@veloom/context-loom/core/Contracts.js";
import {
  type DeliveryMaterial,
  type DeliveryOutcome,
  mailbox,
  mailOutput,
  normalizeAndValidateCc,
  type SourceCheck,
  type Verification,
} from "@veloom/context-loom/core/DeliveryPrimitives.js";
import { mailAddress } from "@veloom/context-loom/lite/ActionAddress";
import { type MailAccountConfig, normalizeMailConnection } from "@veloom/shared/OfficeConnectorTypes.js";
import {
  attachFiles,
  attachmentOutput,
  type MailAttachment,
  splitAttachments,
} from "./CoreDeliveryAttachments.js";
import { mailBinding, outboundMessageId, parseOriginal, sentMailbox } from "./CoreMail.js";
import {
  buildRfc822Mail,
  connectSocket,
  IMAP_LITERAL_KEEP_BYTES,
  imapCommand,
  imapQuote,
  parseMimeHeadersMap,
  parseRawMimeMessage,
} from "./MailClient.js";
import { ensureImapTransportSecurity } from "./MailImapTlsHelpers.js";

type Account = MailAccountConfig;
export type SubmitGate = () => Promise<void>;
export type Outcome = { status: DeliveryOutcome; result?: string };
const loopback = (host: string) => host === "127.0.0.1" || host === "::1";
const VERIFY_SENT_KEEP_BYTES = 1024 * 1024;
const OVERSIZED_MARKER = "\n\n[邮件过大，剩余附件内容已跳过]";
export const SMTP_CONNECT_TIMEOUT_MS = 12_000;
export const SMTP_STEP_TIMEOUT_MS = 15_000;

export interface SmtpTimeoutOptions {
  connectTimeoutMs?: number;
  stepTimeoutMs?: number;
}

/**
 * Collects the union of SMTP AUTH mechanisms across all `250-AUTH` / `250 AUTH` lines,
 * supporting both RFC 4954 space syntax (`250-AUTH PLAIN LOGIN`) and legacy/enterprise
 * `=` syntax (`250-AUTH=PLAIN LOGIN`, common on Exchange/Coremail/QQ/163).
 */
export function parseSmtpAuthMechanisms(capabilities: string): string[] {
  const mechanisms = new Set<string>();
  for (const match of capabilities.matchAll(/^250[ -]AUTH(?:\s*=\s*|\s+)([^\r\n]+)/gim)) {
    for (const token of match[1].toUpperCase().split(/[\s=]+/)) {
      if (token) mechanisms.add(token);
    }
  }
  return [...mechanisms];
}

function mailSecret(a: Account): { mode: "xoauth2" | "password"; secret: string } {
  if (a.authType === "xoauth2" && a.oauthAccessToken?.trim()) {
    return { mode: "xoauth2", secret: a.oauthAccessToken.trim() };
  }
  return { mode: "password", secret: a.password ?? "" };
}

export function buildXoauth2Token(username: string, accessToken: string): string {
  return Buffer.from(`user=${username}\x01auth=Bearer ${accessToken}\x01\x01`, "utf8").toString("base64");
}

export function checkAccount(a: Account, b: Binding) {
  const cred = mailSecret(a);
  check(
    (b.category === "mail" || b.category === "sent") &&
      a.enabled &&
      (a.hasPassword || cred.mode === "xoauth2") &&
      a.username &&
      cred.secret &&
      !/[\r\n\0]/.test(a.username + cred.secret) &&
      a.imapHost &&
      (a.imapTls || loopback(a.imapHost)) &&
      mailBinding(a, b.category).source === b.source &&
      mailbox(a.email) &&
      a.email.toLowerCase() === b.account,
    "原邮箱账户或读取授权已改变"
  );
}

export function mailRoute(a: Account, b: Binding) {
  checkAccount(a, b);
  check(!a.oauthNeedsReauth, "邮箱 OAuth 授权已失效，请重新登录后再发信");
  check(
    a.capabilities?.smtp !== false,
    a.capabilities?.smtpRestrictedReason || "当前邮箱发信权限受限，仅支持只读"
  );
  check(
    b.category === "mail" &&
      a.smtpHost &&
      Number.isInteger(a.smtpPort) &&
      a.smtpPort > 0 &&
      a.smtpPort <= 65535,
    "原邮箱未配置可核实的发信服务"
  );
  return hash("smtp", b.fingerprint, a.id, normalizeMailConnection(a));
}

type Command = (line: string, keepBytes?: number) => Promise<Awaited<ReturnType<typeof imapCommand>>>;

function uid(value: string) {
  check(/^[1-9]\d{0,9}$/.test(value) && Number(value) <= 0xffffffff, "邮箱定位无效");
  return value;
}

async function openMailbox<T>(
  a: Account,
  sent: boolean,
  signal: AbortSignal,
  use: (query: Command, namespace: string) => Promise<T>
) {
  signal.throwIfAborted();
  const socket = await connectSocket(a.imapHost, a.imapPort || 993, a.imapTls, undefined, signal);
  const close = () => socket.close();
  signal.addEventListener("abort", close, { once: true });
  try {
    let seq = 0;
    const query: Command = async (line, keepBytes) => {
      signal.throwIfAborted();
      const reply = await imapCommand(socket, "D" + ++seq, line, keepBytes);
      check(reply.status === "OK", "未取得邮箱只读核验结果");
      return reply;
    };
    signal.throwIfAborted();
    check(/^\* OK(?: |$)/i.test(await socket.readLine()), "无法核实邮箱服务");
    const cred = mailSecret(a);
    if (cred.mode === "xoauth2") {
      await query("AUTHENTICATE XOAUTH2 " + buildXoauth2Token(a.username, cred.secret));
    } else {
      await query("LOGIN " + imapQuote(a.username) + " " + imapQuote(cred.secret));
    }
    let folder = "INBOX";
    if (sent) {
      const list = await query('LIST "" "*"');
      folder = sentMailbox(list);
    }
    const selected = await query("EXAMINE " + imapQuote(folder));
    const ids = selected.lines.join(" ").match(/\[UIDVALIDITY\s+\d+\]/gi);
    check(ids?.length === 1, "邮箱目录版本缺失或不唯一");
    const validity = uid(ids[0].match(/\d+/)![0]);
    return await use(query, sent ? key(folder) + "/" + validity : validity);
  } finally {
    signal.removeEventListener("abort", close);
    close();
  }
}

async function fetchUid(
  query: Command,
  id: string,
  options: { keepBytes?: number; allowPartialFallback?: boolean } = {}
) {
  const keepBytes = options.keepBytes ?? IMAP_LITERAL_KEEP_BYTES;
  const { lines, literals } = await query("UID FETCH " + uid(id) + " (UID BODY.PEEK[])", keepBytes);
  const n = lines.findIndex((line) => /^\*\s+\d+\s+FETCH\s+\(.*\bBODY\[\]\s+\{\d+\}$/i.test(line));
  const response = n >= 0 ? lines.slice(n, n + 2).join(" ") : "";
  const ids = Array.from(response.matchAll(/\bUID\s+(\d+)\b/gi));
  const declaredLen = Number(response.match(/\{(\d+)\}/)?.[1]);
  if (
    options.allowPartialFallback &&
    ids.length === 1 &&
    ids[0][1] === id &&
    declaredLen > keepBytes &&
    declaredLen <= 10 * 1024 * 1024
  ) {
    const partial = await query(`UID FETCH ${uid(id)} (UID BODY.PEEK[]<0.${keepBytes}>)`, keepBytes);
    const pIdx = partial.lines.findIndex((line) =>
      /^\*\s+\d+\s+FETCH\s+\(.*\bBODY\[\]<0>\s+\{\d+\}$/i.test(line)
    );
    const pResp = pIdx >= 0 ? partial.lines.slice(pIdx, pIdx + 2).join(" ") : "";
    const pIds = Array.from(pResp.matchAll(/\bUID\s+(\d+)\b/gi));
    const pLen = Number(pResp.match(/\{(\d+)\}/)?.[1]);
    if (pIds.length === 1 && pIds[0][1] === id && partial.literals.length === 1 && pLen === keepBytes) {
      const rawSlice = partial.literals[0].endsWith(OVERSIZED_MARKER)
        ? partial.literals[0].slice(0, -OVERSIZED_MARKER.length)
        : partial.literals[0];
      check(
        Buffer.byteLength(rawSlice) === keepBytes && !rawSlice.includes("\ufffd"),
        "原邮件定位或内容无法核实"
      );
      return rawSlice;
    }
  }
  check(
    ids.length === 1 &&
      ids[0][1] === id &&
      literals.length === 1 &&
      declaredLen === Buffer.byteLength(literals[0]) &&
      !literals[0].includes("\ufffd"),
    "原邮件定位或内容无法核实"
  );
  return literals[0];
}

/** A historical check may fetch one previously read UID. Never list messages or search for substitutes. */
export async function historicalMail(
  a: Account,
  b: Binding,
  object: string,
  version: string,
  signal: AbortSignal
) {
  checkAccount(a, b);
  const id = uid(object.split("/").at(-1) ?? "");
  return openMailbox(a, b.category === "sent", signal, async (query, namespace) => {
    check(object === namespace + "/" + id, "原邮箱目录已经变化");
    const raw = await fetchUid(query, id);
    check(Buffer.byteLength(raw) <= 512000, "邮件过大，停止本次核对");
    const original = parseOriginal(raw, b, namespace, Number(id));
    check(original.object === object && original.version === version, "原邮件版本已变化");
    return original;
  });
}

async function search(query: Command, criteria: string) {
  const result = await query("UID SEARCH " + criteria);
  // Folder counters can arrive unsolicited. Do not discard a second damaged SEARCH
  // line, an error or an unsupported response and then trust a partial UID set.
  const rows = result.lines.filter((s) => !/^\* \d{1,10} (?:EXISTS|RECENT|EXPUNGE)$/i.test(s));
  check(
    !result.literals.length &&
      rows.length === 1 &&
      rows[0].length <= 512 &&
      /^\* SEARCH(?: \d+)* *$/i.test(rows[0]),
    "无法完整核实邮件记录"
  );
  const ids = rows[0].trim().split(/\s+/).slice(2).map(uid);
  check(ids.length <= 32 && new Set(ids).size === ids.length, "邮件回执存在多义，请在原邮箱核实");
  return ids;
}

function strictHeaders(raw: string) {
  const head = raw.split(/\r?\n\r?\n/, 1)[0];
  const headers = parseMimeHeadersMap(head, true);
  for (const key of [
    "from",
    "to",
    "cc",
    "sender",
    "reply-to",
    "message-id",
    "subject",
    "references",
    "in-reply-to",
    "content-type",
  ]) {
    check((head.match(new RegExp("^" + key + "\\s*:", "gim")) ?? []).length <= 1, "邮件身份或标题不唯一");
  }
  check(!/^Resent-/im.test(head), "重发邮件需要手动确认回复对象");
  return headers;
}

export function singleAddress(value = "", preserveLocal = false) {
  const stripped = value
    .replace(/"(?:\\.|[^"\\])*"/g, " ")
    .replace(/\([^()]*\)/g, " ")
    .trim();
  check(!/["():;,]/.test(stripped), "邮件标头中不是唯一的收件对象");
  const address = (stripped.match(/^[^<>@]*<([^<>]+)>$/)?.[1] ?? stripped).trim();
  check(mailbox(address), "邮件标头中不是唯一的收件对象");
  return preserveLocal ? mailAddress(address) : address.toLowerCase();
}

function addressList(value = "", preserveLocal = false): string[] {
  const stripped = value
    .replace(/"(?:\\.|[^"\\])*"/g, " ")
    .replace(/\([^()]*\)/g, " ")
    .trim();
  if (!stripped) return [];
  check(!/["():;]/.test(stripped), "邮件收件人或抄送标头格式无效");
  const parts = stripped.split(",");
  check(parts.length > 0 && parts.every((part) => part.trim().length > 0), "邮件收件人或抄送标头格式无效");
  return parts.map((part) => singleAddress(part, preserveLocal));
}

// Only the signed original and its unambiguous immediate parent are anchors. A sibling
// can address the parent instead of replying to the specific message we plan to answer.
function threadAnchors(headers: Map<string, string>, message: string) {
  const ambiguous = "原来信的上级邮件不明确，请在原邮箱核实";
  const valid = (id: string) => id.startsWith("<") && id.endsWith(">") && mailbox(id.slice(1, -1));
  check(valid(message), "原邮件标识无法核实");
  const parse = (field: string) => {
    const value = headers.get(field);
    if (value === undefined) return [];
    check(value.length <= 8192, ambiguous);
    const ids = value.split(/[ \t]+/);
    check(
      ids.length <= 32 && ids.every((id) => valid(id) && id.toLowerCase() !== message.toLowerCase()),
      ambiguous
    );
    return ids;
  };
  const direct = parse("in-reply-to"),
    last = parse("references").at(-1);
  check(direct.length <= 1 && (!direct.length || !last || direct[0] === last), ambiguous);
  const parent = direct[0] ?? last;
  return parent ? [message, parent] : [message];
}

// A single read-only query covers both headers. Compare only against the immutable
// inbox UIDs whose exact versions are signed and were just fetched. No follow-up
// bodies, date sweeps or subject-based guesses are allowed.
async function verifyThread(query: Command, anchors: string[], reviewed: Set<string>) {
  const fields = anchors.map(
    (id) => "OR HEADER In-Reply-To " + imapQuote(id) + " HEADER References " + imapQuote(id)
  );
  const ids = await search(query, fields.length === 1 ? fields[0] : "OR " + fields.join(" "));
  check(
    ids.length === reviewed.size && ids.every((id) => reviewed.has(id)),
    "原邮件线程有新来信或无法完整核实，请先更新脉络"
  );
}

/** Validate only the cited UIDs and the relevant thread. No recent-inbox sweep or fallback sender. */
export async function verifyMailSource(
  a: Account,
  b: Binding,
  refs: SourceCheck[],
  m: DeliveryMaterial,
  signal: AbortSignal
) {
  checkAccount(a, b);
  check(!m.mail || m.refs[0]?.source === m.source, "原邮件来源不一致");
  const thread = m.source === b.source ? m.mail : undefined;
  if (thread)
    check(
      b.category === "mail" &&
        refs.length &&
        refs[0] === m.refs[0] &&
        refs.every((ref) => m.refs.includes(ref)),
      "原邮件定位不一致"
    );
  await openMailbox(a, b.category === "sent", signal, async (query, namespace) => {
    let anchors: string[] = [];
    const reviewed = new Set<string>();
    for (const ref of refs) {
      const id = uid(ref.object.split("/").at(-1) ?? "");
      check(
        ref.source === b.source && ref.object === namespace + "/" + id && ref.stamp,
        "邮箱目录版本已改变"
      );
      const raw = await fetchUid(query, id, { allowPartialFallback: b.category === "mail" });
      check(hash(ref.stamp, raw) === ref.version, "原邮件版本已改变");
      if (!thread) continue;
      const h = ref === m.refs[0] ? strictHeaders(raw) : parseMimeHeadersMap(raw.split(/\r?\n\r?\n/, 1)[0]);
      if (ref === m.refs[0]) {
        const expectedTarget = m.target.toLowerCase();
        check(
          h.get("message-id") === thread.message &&
            singleAddress(h.get("from")) === expectedTarget &&
            (!h.has("reply-to") || singleAddress(h.get("reply-to")) === expectedTarget) &&
            (!h.has("sender") || singleAddress(h.get("sender")) === expectedTarget),
          "原发件人、指定回复地址或线程不一致"
        );
        anchors = threadAnchors(h, thread.message);
      }
      // IMAP HEADER is a case-insensitive substring search. Keep the angle brackets
      // to avoid partial matches and apply the same predicate to signed references.
      if (
        ["in-reply-to", "references"].some((field) =>
          anchors.some((anchor) => h.get(field)?.toLowerCase().includes(anchor.toLowerCase()))
        )
      )
        reviewed.add(id);
    }
    if (thread) await verifyThread(query, anchors, reviewed);
  });
  if (thread) {
    check(mailBinding(a, "sent").source === thread.sentSource, "原邮箱的已发送范围已变化");
    await openMailbox(a, true, signal, async (query, namespace) => {
      const ids = await search(query, "HEADER In-Reply-To " + imapQuote(thread.message));
      check(ids.length === thread.knownReplies.length, "原邮件的回复情况已变化，请先更新脉络");
      for (const id of ids) {
        const raw = await fetchUid(query, id, { keepBytes: VERIFY_SENT_KEEP_BYTES });
        check(
          thread.knownReplies.includes(hash(namespace + "/" + id, hash(m.refs[0].stamp, raw))),
          "原邮件已有未核实的新回复"
        );
      }
    });
  }
}

function readOutput(source: string, expectedId: string, allowStandalone = false) {
  const { message: raw, files } = splitAttachments(source);
  if (files.length) strictHeaders(source);
  const h = strictHeaders(raw);
  const parsed = parseRawMimeMessage(raw, 30000, "complete");
  const thread = h.get("in-reply-to");
  const validThread = thread ? h.get("references") === thread : allowStandalone && !h.has("references");
  check(
    h.get("message-id") === expectedId &&
      validThread &&
      !h.has("bcc") &&
      !h.has("reply-to") &&
      !h.has("sender") &&
      /^text\/plain;\s*charset="?utf-8"?$/i.test(h.get("content-type") ?? "") &&
      /^base64$/i.test(h.get("content-transfer-encoding") ?? ""),
    "已发送邮件与签发对象无法一一核对"
  );
  const encoded = raw.slice(raw.search(/\r?\n\r?\n/)).replace(/[ \t\r\n]/g, "");
  const text = Buffer.from(encoded, "base64").toString("utf8");
  check(
    parsed.textBody === text.trim() && Buffer.from(text).toString("base64") === encoded,
    "已发送邮件的正文不完整"
  );
  const fromAddr = singleAddress(h.get("from"), !thread);
  const ccAddrs = h.has("cc") ? addressList(h.get("cc"), true) : [];
  if (thread) {
    const toAddr = singleAddress(h.get("to"), false);
    return attachmentOutput(
      mailOutput(fromAddr, toAddr, parsed.subject, thread, text, ccAddrs.length ? ccAddrs : undefined),
      files
    );
  }
  const toAddrs = addressList(h.get("to"), true);
  check(toAddrs.length > 0, "已发送邮件缺少有效收件人");
  return attachmentOutput(hash("mail-standalone", fromAddr, toAddrs, ccAddrs, parsed.subject, text), files);
}

export async function verifyMailResult(
  a: Account,
  b: Binding,
  v: Verification | Pick<Verification, "ticket" | "route">,
  signal: AbortSignal
) {
  check(mailRoute(a, b) === v.route, "原邮箱设置已变化");
  const id = outboundMessageId(v.ticket, b.account);
  return openMailbox(a, true, signal, async (query) => {
    const found = await search(query, "HEADER Message-ID " + imapQuote(id));
    check(found.length === 1, "原邮箱暂未找到唯一的发送回执，请稍后复查，不会重发");
    return readOutput(await fetchUid(query, found[0], { keepBytes: VERIFY_SENT_KEEP_BYTES }), id, true);
  });
}

function shouldAutoAppendSent(a: Account): boolean {
  const explicit = (a as Account & { appendSentCopy?: boolean }).appendSentCopy;
  if (explicit === true) return true;
  if (explicit === false || !a.imapHost) return false;
  if (loopback(a.imapHost) || a.imapHost.trim().toLowerCase() === "localhost") return false;
  if (/^(?:gmail|outlook|office365|hotmail|icloud|yahoo)$/i.test(a.preset || "")) return false;
  if (
    /(?:gmail\.com|googlemail\.com|outlook\.com|office365\.com|icloud\.com|mail\.me\.com)$/i.test(a.smtpHost)
  )
    return false;
  return true;
}

export async function appendSentCopyBestEffort(
  a: Account,
  rawMessage: string,
  messageId: string,
  outerSignal: AbortSignal
): Promise<boolean> {
  const bounded = AbortSignal.any([outerSignal, AbortSignal.timeout(5000)]);
  if (bounded.aborted || !a.imapHost) return false;
  const socket = await connectSocket(a.imapHost, a.imapPort || 993, a.imapTls, undefined, bounded).catch(
    () => undefined
  );
  if (!socket) return false;
  const close = () => socket.close();
  bounded.addEventListener("abort", close, { once: true });
  try {
    let seq = 0;
    const cmd = async (line: string) => {
      bounded.throwIfAborted();
      return imapCommand(socket, "S" + ++seq, line);
    };
    const greeting = await socket.readLine();
    if (!/^\* OK(?: |$)/i.test(greeting)) return false;
    await ensureImapTransportSecurity({
      conn: socket,
      host: a.imapHost,
      imapTls: a.imapTls,
      greeting,
      nextTag: () => "S" + ++seq,
    });
    const cred = mailSecret(a);
    const loginRes =
      cred.mode === "xoauth2"
        ? await cmd("AUTHENTICATE XOAUTH2 " + buildXoauth2Token(a.username, cred.secret))
        : await cmd("LOGIN " + imapQuote(a.username) + " " + imapQuote(cred.secret));
    if (loginRes.status !== "OK") return false;
    const list = await cmd('LIST "" "*"');
    if (list.status !== "OK") return false;
    const folder = sentMailbox(list);
    const sel = await cmd("SELECT " + imapQuote(folder));
    if (sel.status !== "OK") return false;
    const existing = await cmd("UID SEARCH HEADER Message-ID " + imapQuote(messageId));
    if (existing.status === "OK") {
      const searchLine = existing.lines.find((s) => /^\* SEARCH(?: |$)/i.test(s));
      if (searchLine && searchLine.trim().split(/\s+/).length > 2) return false;
    }
    const tag = "S" + ++seq;
    const normalized = rawMessage.replace(/\r?\n/g, "\r\n");
    const bytes = Buffer.byteLength(normalized, "utf8");
    socket.write(`${tag} APPEND ${imapQuote(folder)} (\\Seen) {${bytes}}\r\n`);
    const cont = await socket.readLine();
    if (!cont.startsWith("+")) return false;
    socket.write(normalized + "\r\n");
    for (let i = 0; i < 32; i++) {
      bounded.throwIfAborted();
      const line = await socket.readLine();
      if (line.startsWith(tag + " ")) return /^OK\b/i.test(line.slice(tag.length + 1));
    }
    return false;
  } catch {
    return false;
  } finally {
    bounded.removeEventListener("abort", close);
    close();
  }
}

// Require a complete CRLF-terminated reply for exactly one command. A disconnected
// server's partial "250" is not acceptance. Never relay remote text or SMTP credentials.
function conversation(socket: net.Socket, signal: AbortSignal, defaultStepTimeoutMs = SMTP_STEP_TIMEOUT_MS) {
  let closing = false;
  let awaiting: { done: (lines: string[]) => void; fail: (e: Error) => void } | undefined;
  let stepTimer: ReturnType<typeof setTimeout> | undefined;
  let data = "";
  const clearStepTimer = () => {
    if (stepTimer !== undefined) {
      clearTimeout(stepTimer);
      stepTimer = undefined;
    }
  };
  const failWith = (err: Error) => {
    closing = true;
    clearStepTimer();
    const current = awaiting;
    awaiting = undefined;
    current?.fail(err);
    socket.destroy();
  };
  const error = () => failWith(new Error("发信服务连接中断"));
  const onTimeout = () => failWith(new Error("发信服务响应超时"));
  const receive = (chunk: Buffer) => {
    if (!awaiting) return error();
    data += chunk.toString("utf8");
    if (data.length > 32000 || /\r[^\n]|(?:^|[^\r])\n/.test(data)) return error();
    if (!data.endsWith("\r\n")) return;
    const lines = data.slice(0, -2).split("\r\n");
    if (lines.some((s) => !/^\d{3}[ -]/.test(s) || s.slice(0, 3) !== lines[0].slice(0, 3))) return error();
    if (lines.at(-1)?.[3] === "-") return;
    if (lines.slice(0, -1).some((s) => s[3] !== "-")) return error();
    clearStepTimer();
    const current = awaiting;
    awaiting = undefined;
    data = "";
    current.done(lines);
  };
  const awaitReply = (send: string | null, timeoutMs: number): Promise<string[]> => {
    signal.throwIfAborted();
    check(!closing && !awaiting && !socket.destroyed, "发信连接不可用");
    const boundedMs = Math.max(50, Math.floor(timeoutMs));
    socket.setTimeout(boundedMs);
    return new Promise<string[]>((done, fail) => {
      awaiting = { done, fail };
      stepTimer = setTimeout(onTimeout, boundedMs);
      if (send !== null) socket.write(send);
    });
  };
  signal.addEventListener("abort", error, { once: true });
  socket.setTimeout(Math.max(50, Math.floor(defaultStepTimeoutMs)));
  socket.on("close", error).on("error", error).on("timeout", onTimeout).on("data", receive);
  return {
    detach() {
      clearStepTimer();
      socket.setTimeout(0);
      socket.off("close", error).off("error", error).off("timeout", onTimeout).off("data", receive);
      signal.removeEventListener("abort", error);
    },
    async expect(command: string | null, code: number, timeoutMs = defaultStepTimeoutMs) {
      const lines = await awaitReply(command !== null ? command + "\r\n" : null, timeoutMs);
      if (Number(lines[0].slice(0, 3)) !== code) {
        if (/^[45]/.test(lines[0])) throw new Refused();
        throw new Error("未收到完整的发信回执");
      }
      return lines.join("\n");
    },
    async authXoauth2(token: string, timeoutMs = defaultStepTimeoutMs) {
      let lines = await awaitReply("AUTH XOAUTH2 " + token + "\r\n", timeoutMs);
      if (Number(lines[0].slice(0, 3)) === 334) {
        lines = await awaitReply("\r\n", timeoutMs);
      }
      if (Number(lines[0].slice(0, 3)) !== 235) {
        if (/^[45]/.test(lines[0])) throw new Refused();
        throw new Error("未收到完整的发信回执");
      }
      return lines.join("\n");
    },
  };
}
class Refused extends Error {}

/** Exactly one RFC 5322 reply to the original author. Attachments are host-verified
 * byte snapshots, never renderer-provided paths or arbitrary headers. */
export async function submitReply(
  a: Account,
  b: Binding,
  m: DeliveryMaterial,
  ticket: string,
  permit: SubmitGate,
  signal: AbortSignal,
  files: MailAttachment[] = [],
  timeouts?: SmtpTimeoutOptions
): Promise<Outcome> {
  check(mailRoute(a, b) && m.mail && b.account === m.from && mailbox(m.target), "原邮箱或收件人不可用");
  const ccList = normalizeAndValidateCc(m.mail.cc ?? m.cc ?? [], {
    from: m.from,
    to: [m.target],
    normalize: mailAddress,
  });
  const id = outboundMessageId(ticket, m.from);
  const generated = buildRfc822Mail({
    from: m.from,
    to: m.target,
    cc: ccList.length ? ccList.join(", ") : undefined,
    subject: m.subject,
    body: m.body,
    inReplyTo: m.mail.message,
    references: m.mail.message,
  });
  const payload = attachFiles(
    generated.rawMessage.replace("Message-ID: " + generated.messageId, "Message-ID: " + id),
    files
  );
  check(
    readOutput(payload, id) === m.output &&
      payload.split("\r\n").every((line) => Buffer.byteLength(line) < 998),
    "实际邮件内容与审阅稿不一致"
  );
  signal.throwIfAborted();
  const connectTimeoutMs = Math.max(50, Math.floor(timeouts?.connectTimeoutMs ?? SMTP_CONNECT_TIMEOUT_MS));
  const stepTimeoutMs = Math.max(50, Math.floor(timeouts?.stepTimeoutMs ?? SMTP_STEP_TIMEOUT_MS));
  const tlsEndpoint = {
    host: a.smtpHost,
    servername: net.isIP(a.smtpHost) ? undefined : a.smtpHost,
    rejectUnauthorized: true,
  };
  let socket: net.Socket = a.smtpTls
    ? tls.connect({ ...tlsEndpoint, port: a.smtpPort })
    : net.connect({ host: a.smtpHost, port: a.smtpPort });
  let smtp = conversation(socket, signal, stepTimeoutMs);
  let sent = false;
  try {
    await smtp.expect(null, 220, connectTimeoutMs);
    let capabilities = await smtp.expect("EHLO veloom.local", 250);
    const upgrade = /^250[ -]STARTTLS\s*$/im.test(capabilities);
    // An explicit local relay may be plaintext-only. If it advertises STARTTLS,
    // require the upgrade and certificate validation before any authentication.
    if (!a.smtpTls && (upgrade || !loopback(a.smtpHost))) {
      check(upgrade, "发信服务未提供安全连接");
      await smtp.expect("STARTTLS", 220);
      smtp.detach();
      socket = tls.connect({ ...tlsEndpoint, socket });
      const tlsSignal = AbortSignal.any([signal, AbortSignal.timeout(connectTimeoutMs)]);
      await once(socket, "secureConnect", { signal: tlsSignal });
      smtp = conversation(socket, signal, stepTimeoutMs);
      capabilities = await smtp.expect("EHLO veloom.local", 250);
    }
    const auth = parseSmtpAuthMechanisms(capabilities);
    const encode = (value: string) => Buffer.from(value).toString("base64");
    const cred = mailSecret(a);
    if (cred.mode === "xoauth2") {
      check(auth.includes("XOAUTH2"), "发信服务不支持 XOAUTH2 认证");
      await smtp.authXoauth2(buildXoauth2Token(a.username, cred.secret));
    } else if (auth.includes("PLAIN")) {
      await smtp.expect("AUTH PLAIN " + encode("\0" + a.username + "\0" + cred.secret), 235);
    } else {
      check(auth.includes("LOGIN"), "发信服务未提供支持的认证方式");
      await smtp.expect("AUTH LOGIN", 334);
      await smtp.expect(encode(a.username), 334);
      await smtp.expect(encode(cred.secret), 235);
    }
    await smtp.expect("MAIL FROM:<" + m.from + ">", 250);
    for (const rcpt of [m.target, ...ccList]) {
      await smtp.expect("RCPT TO:<" + rcpt + ">", 250);
    }
    await smtp.expect("DATA", 354);
    await permit();
    signal.throwIfAborted();
    sent = true;
    await smtp.expect(payload.replace(/(^|\r\n)\./g, "$1..") + "\r\n.", 250);
    if (shouldAutoAppendSent(a)) await appendSentCopyBestEffort(a, payload, id, signal);
    return { status: "accepted", result: m.output };
  } catch (error) {
    return { status: sent && !(error instanceof Refused) ? "unknown" : "rejected" };
  } finally {
    smtp.detach();
    socket.destroy();
  }
}

export interface StandaloneMailInput {
  from: string;
  to: string[];
  cc?: string[];
  subject: string;
  body: string;
  inReplyTo?: string;
}

/**
 * Approval-gated standalone or multi-recipient SMTP dispatch supporting XOAUTH2, PLAIN, LOGIN and CC.
 * Strictly requires TLS (except loopback) and invokes `permit()` immediately before DATA transmission.
 */
export async function submitStandaloneMail(
  a: Account,
  input: StandaloneMailInput,
  ticket: string,
  permit: SubmitGate,
  signal: AbortSignal,
  files: MailAttachment[] = [],
  expectedOutput?: string,
  timeouts?: SmtpTimeoutOptions
): Promise<Outcome> {
  const cred = mailSecret(a);
  check(
    a.enabled &&
      a.smtpHost &&
      Number.isInteger(a.smtpPort) &&
      a.smtpPort > 0 &&
      a.smtpPort <= 65535 &&
      a.username &&
      cred.secret &&
      !/[\r\n\0]/.test(a.username + cred.secret),
    "发信账户配置或凭据不完整"
  );
  check(
    mailbox(input.from) && input.from.toLowerCase() === a.email.toLowerCase(),
    "发件人地址与授权邮箱不符"
  );
  const toList = [...new Set(input.to.map((s) => s.trim()).filter(Boolean))];
  check(toList.length > 0 && toList.every(mailbox), "收件人邮箱地址无效");
  const ccList = normalizeAndValidateCc(input.cc ?? [], {
    from: input.from,
    to: toList,
    normalize: mailAddress,
  });
  check(input.subject.trim() && !/[\r\n\0]/.test(input.subject) && input.body.trim(), "邮件主题或正文无效");
  const id = outboundMessageId(ticket, input.from);
  const generated = buildRfc822Mail({
    from: input.from,
    to: toList.join(", "),
    cc: ccList.length ? ccList.join(", ") : undefined,
    subject: input.subject,
    body: input.body,
    inReplyTo: input.inReplyTo,
    references: input.inReplyTo,
  });
  const payload = attachFiles(
    generated.rawMessage.replace("Message-ID: " + generated.messageId, "Message-ID: " + id),
    files
  );
  const outputHash = input.inReplyTo
    ? readOutput(payload, id, true)
    : attachmentOutput(
        hash(
          "mail-standalone",
          mailAddress(input.from),
          toList.map(mailAddress),
          ccList.map(mailAddress),
          input.subject,
          input.body
        ),
        files
      );
  check(
    payload.split("\r\n").every((line) => Buffer.byteLength(line) < 998),
    "邮件行长度超过 RFC 5322 限制"
  );
  if (expectedOutput !== undefined || files.length > 0) {
    check(expectedOutput === outputHash, "附件或邮件正文与审阅内容不一致");
    check(readOutput(payload, id, true) === expectedOutput, "附件或邮件正文与审阅内容不一致");
  }
  signal.throwIfAborted();
  const connectTimeoutMs = Math.max(50, Math.floor(timeouts?.connectTimeoutMs ?? SMTP_CONNECT_TIMEOUT_MS));
  const stepTimeoutMs = Math.max(50, Math.floor(timeouts?.stepTimeoutMs ?? SMTP_STEP_TIMEOUT_MS));
  const tlsEndpoint = {
    host: a.smtpHost,
    servername: net.isIP(a.smtpHost) ? undefined : a.smtpHost,
    rejectUnauthorized: true,
  };
  let socket: net.Socket = a.smtpTls
    ? tls.connect({ ...tlsEndpoint, port: a.smtpPort })
    : net.connect({ host: a.smtpHost, port: a.smtpPort });
  let smtp = conversation(socket, signal, stepTimeoutMs);
  let sent = false;
  try {
    await smtp.expect(null, 220, connectTimeoutMs);
    let capabilities = await smtp.expect("EHLO veloom.local", 250);
    const upgrade = /^250[ -]STARTTLS\s*$/im.test(capabilities);
    if (!a.smtpTls && (upgrade || !loopback(a.smtpHost))) {
      check(upgrade, "发信服务未提供安全连接");
      await smtp.expect("STARTTLS", 220);
      smtp.detach();
      socket = tls.connect({ ...tlsEndpoint, socket });
      const tlsSignal = AbortSignal.any([signal, AbortSignal.timeout(connectTimeoutMs)]);
      await once(socket, "secureConnect", { signal: tlsSignal });
      smtp = conversation(socket, signal, stepTimeoutMs);
      capabilities = await smtp.expect("EHLO veloom.local", 250);
    }
    const auth = parseSmtpAuthMechanisms(capabilities);
    const encode = (value: string) => Buffer.from(value).toString("base64");
    if (cred.mode === "xoauth2") {
      check(auth.includes("XOAUTH2"), "发信服务不支持 XOAUTH2 认证");
      await smtp.authXoauth2(buildXoauth2Token(a.username, cred.secret));
    } else if (auth.includes("PLAIN")) {
      await smtp.expect("AUTH PLAIN " + encode("\0" + a.username + "\0" + cred.secret), 235);
    } else {
      check(auth.includes("LOGIN"), "发信服务未提供支持的认证方式");
      await smtp.expect("AUTH LOGIN", 334);
      await smtp.expect(encode(a.username), 334);
      await smtp.expect(encode(cred.secret), 235);
    }
    await smtp.expect("MAIL FROM:<" + input.from + ">", 250);
    for (const rcpt of [...new Set([...toList, ...ccList])]) {
      await smtp.expect("RCPT TO:<" + rcpt + ">", 250);
    }
    await smtp.expect("DATA", 354);
    await permit();
    signal.throwIfAborted();
    sent = true;
    await smtp.expect(payload.replace(/(^|\r\n)\./g, "$1..") + "\r\n.", 250);
    if (shouldAutoAppendSent(a)) await appendSentCopyBestEffort(a, payload, id, signal);
    return { status: "accepted", result: outputHash };
  } catch (error) {
    return sent && !(error instanceof Refused)
      ? { status: "unknown", result: outputHash }
      : { status: "rejected" };
  } finally {
    smtp.detach();
    socket.destroy();
  }
}
