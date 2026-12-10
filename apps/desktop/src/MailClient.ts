import { randomUUID } from "node:crypto";
import net from "node:net";
import tls from "node:tls";
import type {
  MailAccountConfig,
  MailConnectionTestResult,
} from "../../../packages/shared/src/OfficeConnectorTypes.js";

export interface FetchedMailMessage {
  uid: number;
  messageId: string;
  subject: string;
  from: string;
  to: string;
  date: string;
  textBody: string;
}

export interface SendMailRequest {
  to: string;
  cc?: string;
  subject: string;
  body: string;
  inReplyTo?: string;
  references?: string;
}

class LineSocket {
  private buf: Buffer = Buffer.alloc(0);
  private closed = false;
  private err: Error | null = null;
  private waiters: Array<() => void> = [];

  constructor(private socket: net.Socket) {
    this.attach(socket);
  }

  private attach(sock: net.Socket): void {
    sock.on("data", (chunk: Buffer | string) => {
      const next = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      this.buf = this.buf.length === 0 ? next : Buffer.concat([this.buf, next]);
      this.flush();
    });
    sock.on("error", (error: Error) => {
      this.err = error;
      this.flush();
    });
    sock.on("close", () => {
      this.closed = true;
      this.flush();
    });
  }

  private flush(): void {
    const list = this.waiters.splice(0);
    for (const fn of list) fn();
  }

  private waitMore(timeoutMs: number): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.err) return reject(this.err);
      if (this.closed) return reject(new Error("连接已关闭"));
      const timer = setTimeout(() => {
        const idx = this.waiters.indexOf(onWake);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(new Error("邮件服务器响应超时"));
      }, timeoutMs);
      const onWake = () => {
        clearTimeout(timer);
        if (this.err) reject(this.err);
        else resolve();
      };
      this.waiters.push(onWake);
    });
  }

  async readLine(timeoutMs = 12_000): Promise<string> {
    while (true) {
      const idx = this.buf.indexOf(0x0a);
      if (idx >= 0) {
        const line = this.buf.subarray(0, idx).toString("utf8").replace(/\r$/, "");
        this.buf = this.buf.subarray(idx + 1);
        return line;
      }
      if (this.err) throw this.err;
      if (this.closed) {
        if (this.buf.length > 0) {
          const rest = this.buf.toString("utf8").replace(/\r$/, "");
          this.buf = Buffer.alloc(0);
          return rest;
        }
        throw new Error("邮件服务器意外断开连接");
      }
      await this.waitMore(timeoutMs);
    }
  }

  /**
   * Reads EXACTLY `byteLen` bytes from the IMAP stream while capping retained
   * memory at `maxKeepBytes`. Oversized literals (>1MB attachments) are drained
   * cleanly in chunks so the stream stays synchronized and never wedges INBOX.
   */
  async readBytesCapped(byteLen: number, maxKeepBytes = 256 * 1024, timeoutMs = 20_000): Promise<{ text: string; truncated: boolean }> {
    let remaining = Math.max(0, byteLen);
    let keptBytes = 0;
    const keptChunks: Buffer[] = [];
    let truncated = false;

    while (remaining > 0) {
      if (this.buf.length === 0) {
        if (this.err) throw this.err;
        if (this.closed) throw new Error("邮件服务器在读取正文时断开连接");
        await this.waitMore(timeoutMs);
        continue;
      }
      const take = Math.min(remaining, this.buf.length);
      const chunk = this.buf.subarray(0, take);
      this.buf = this.buf.subarray(take);
      remaining -= take;
      if (keptBytes < maxKeepBytes) {
        const allow = Math.min(take, maxKeepBytes - keptBytes);
        keptChunks.push(Buffer.from(chunk.subarray(0, allow)));
        keptBytes += allow;
        if (allow < take) truncated = true;
      } else {
        truncated = true;
      }
    }
    return { text: Buffer.concat(keptChunks).toString("utf8"), truncated };
  }

  async readBytes(byteLen: number, timeoutMs = 15_000): Promise<string> {
    const res = await this.readBytesCapped(byteLen, byteLen, timeoutMs);
    return res.text;
  }

  write(data: string): void {
    this.socket.write(data);
  }

  async upgradeTls(servername: string, timeoutMs = 12_000): Promise<void> {
    this.socket.removeAllListeners("data");
    this.socket.removeAllListeners("error");
    this.socket.removeAllListeners("close");
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("STARTTLS 握手超时")), timeoutMs);
      const tlsSock = tls.connect({ socket: this.socket, servername, rejectUnauthorized: true }, () => {
        clearTimeout(timer);
        this.socket = tlsSock;
        this.attach(tlsSock);
        resolve();
      });
      tlsSock.once("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
    });
  }

  close(): void {
    try {
      this.socket.end();
      this.socket.destroy();
    } catch {
      // ignore
    }
  }
}

function connectSocket(host: string, port: number, useTls: boolean, timeoutMs = 12_000): Promise<LineSocket> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error(`连接邮件服务器 ${host}:${port} 超时`));
    }, timeoutMs);
    const onReady = () => {
      clearTimeout(timer);
      resolve(new LineSocket(sock));
    };
    const sock = useTls
      ? tls.connect({ host, port, servername: host, rejectUnauthorized: true }, onReady)
      : net.connect({ host, port }, onReady);
    sock.once("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
}

function imapQuote(str: string): string {
  return `"${str.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function decodeBytesWithCharset(bytes: Uint8Array, rawCharset?: string): string {
  const cs = (rawCharset ?? "utf-8").trim().replace(/^["']|["']$/g, "").toLowerCase();
  const normalized =
    cs === "gb2312" || cs === "gbk" || cs === "cp936" || cs === "x-gbk"
      ? "gb18030"
      : cs === "utf8"
        ? "utf-8"
        : cs || "utf-8";
  try {
    return new TextDecoder(normalized, { fatal: false }).decode(bytes);
  } catch {
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  }
}

function extractCharsetFromContentType(contentType: string): string {
  const match = /charset\s*=\s*"?([^";\s]+)"?/i.exec(contentType);
  return match?.[1] ?? "utf-8";
}

export function decodeRfc2047Header(raw: string): string {
  const unfolded = raw.replace(/\r?\n[ \t]+/g, " ");
  // RFC 2047: ignore linear whitespace solely between adjacent encoded-words
  const collapsed = unfolded.replace(/(\?=)[ \t]+(=\?)/g, "$1$2");
  return collapsed.replace(/=\?([^?]+)\?([bBqQ])\?([^?]+)\?=/g, (_m, cs: string, enc: string, text: string) => {
    try {
      if (enc.toUpperCase() === "B") {
        return decodeBytesWithCharset(Buffer.from(text, "base64"), cs);
      }
      const bytes: number[] = [];
      const q = text.replace(/_/g, " ");
      for (let i = 0; i < q.length; i += 1) {
        if (q[i] === "=" && /^[0-9A-Fa-f]{2}$/.test(q.slice(i + 1, i + 3))) {
          bytes.push(parseInt(q.slice(i + 1, i + 3), 16));
          i += 2;
        } else {
          bytes.push(q.charCodeAt(i) & 0xff);
        }
      }
      return decodeBytesWithCharset(Uint8Array.from(bytes), cs);
    } catch {
      return text;
    }
  });
}

function decodeQuotedPrintableBytes(input: string): Uint8Array {
  const softJoined = input.replace(/=\r?\n/g, "");
  const bytes: number[] = [];
  for (let i = 0; i < softJoined.length; i++) {
    if (softJoined[i] === "=" && /^[0-9A-Fa-f]{2}$/.test(softJoined.slice(i + 1, i + 3))) {
      bytes.push(parseInt(softJoined.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(softJoined.charCodeAt(i) & 0xff);
    }
  }
  return Uint8Array.from(bytes);
}

function decodeMimeLeafBody(rawBody: string, transferEnc: string, contentType: string): string {
  const enc = transferEnc.trim().toLowerCase();
  const charset = extractCharsetFromContentType(contentType);
  if (enc === "base64") {
    return decodeBytesWithCharset(Buffer.from(rawBody.replace(/\s+/g, ""), "base64"), charset);
  }
  if (enc === "quoted-printable") {
    return decodeBytesWithCharset(decodeQuotedPrintableBytes(rawBody), charset);
  }
  if (charset.toLowerCase() !== "utf-8" && charset.toLowerCase() !== "utf8" && charset.toLowerCase() !== "us-ascii") {
    return decodeBytesWithCharset(Buffer.from(rawBody, "latin1"), charset);
  }
  return rawBody;
}

function parseMimeHeadersMap(headerPart: string): Map<string, string> {
  const headers = new Map<string, string>();
  const unfoldedLines = headerPart.replace(/\r?\n([ \t]+)/g, " ").split(/\r?\n/);
  for (const line of unfoldedLines) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const val = line.slice(colon + 1).trim();
    if (!headers.has(key)) headers.set(key, val);
  }
  return headers;
}

function extractBodyFromMimeEntity(
  contentType: string,
  transferEnc: string,
  bodyPart: string,
  depth = 0
): { plain: string; html: string } {
  const ctLower = contentType.toLowerCase();
  const boundaryMatch = /boundary\s*=\s*"?([^";\r\n]+)"?/i.exec(contentType);
  if (depth < 6 && ctLower.includes("multipart/") && boundaryMatch?.[1]) {
    const boundary = boundaryMatch[1].trim();
    const parts = bodyPart.split(`--${boundary}`).slice(1);
    let plain = "";
    let html = "";
    for (const part of parts) {
      if (part.trimStart().startsWith("--")) break;
      const pSplit = part.search(/\r?\n\r?\n/);
      if (pSplit < 0) continue;
      const pHeaders = parseMimeHeadersMap(part.slice(0, pSplit));
      const pDisposition = (pHeaders.get("content-disposition") ?? "").toLowerCase();
      if (pDisposition.startsWith("attachment")) continue;
      const pCt = pHeaders.get("content-type") ?? "text/plain; charset=utf-8";
      const pEnc = pHeaders.get("content-transfer-encoding") ?? "";
      const pBody = part.slice(pSplit).replace(/^\r?\n\r?\n/, "");
      const sub = extractBodyFromMimeEntity(pCt, pEnc, pBody, depth + 1);
      if (sub.plain && !plain) plain = sub.plain;
      if (sub.html && !html) html = sub.html;
      if (plain && html) break;
    }
    return { plain, html };
  }
  if (ctLower.includes("text/plain")) {
    return { plain: decodeMimeLeafBody(bodyPart, transferEnc, contentType).trim(), html: "" };
  }
  if (ctLower.includes("text/html")) {
    return { plain: "", html: stripHtmlTags(decodeMimeLeafBody(bodyPart, transferEnc, contentType)) };
  }
  return { plain: "", html: "" };
}

function stripHtmlTags(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function parseRawMimeMessage(raw: string): Omit<FetchedMailMessage, "uid"> {
  const splitIdx = raw.search(/\r?\n\r?\n/);
  const headerPart = splitIdx >= 0 ? raw.slice(0, splitIdx) : raw;
  const bodyPart = splitIdx >= 0 ? raw.slice(splitIdx).replace(/^\r?\n\r?\n/, "") : "";

  const headers = parseMimeHeadersMap(headerPart);
  const contentType = headers.get("content-type") ?? "text/plain; charset=utf-8";
  const transferEnc = (headers.get("content-transfer-encoding") ?? "").toLowerCase();

  const extracted = extractBodyFromMimeEntity(contentType, transferEnc, bodyPart, 0);
  const textBody = extracted.plain || extracted.html;

  return {
    messageId: headers.get("message-id") || `msg-${randomUUID().slice(0, 8)}`,
    subject: decodeRfc2047Header(headers.get("subject") || "(无主题)"),
    from: decodeRfc2047Header(headers.get("from") || ""),
    to: decodeRfc2047Header(headers.get("to") || ""),
    date: headers.get("date") || new Date().toISOString(),
    textBody: textBody.slice(0, 4000),
  };
}

async function imapCommand(
  conn: LineSocket,
  tag: string,
  command: string
): Promise<{ status: "OK" | "NO" | "BAD"; lines: string[]; literals: string[] }> {
  conn.write(`${tag} ${command}\r\n`);
  const lines: string[] = [];
  const literals: string[] = [];
  while (true) {
    const line = await conn.readLine();
    if (line.startsWith(`${tag} `)) {
      const rest = line.slice(tag.length + 1).trim();
      const status = rest.startsWith("OK") ? "OK" : rest.startsWith("NO") ? "NO" : "BAD";
      return { status, lines, literals };
    }
    lines.push(line);
    const litMatch = /\{(\d+)\}$/.exec(line);
    if (litMatch) {
      const len = Number(litMatch[1]);
      if (len > 0) {
        if (len > 32 * 1024 * 1024) {
          throw new Error(`IMAP 邮件正文过大 (${Math.round(len / (1024 * 1024))} MB)，超出读取保护上限`);
        }
        const { text, truncated } = await conn.readBytesCapped(len, 512 * 1024);
        literals.push(truncated ? `${text}\n\n[邮件过大，剩余附件内容已跳过]` : text);
      }
    }
  }
}

export async function fetchRecentInboxMessages(
  account: MailAccountConfig,
  options: { sinceUid?: number; limit?: number; signal?: AbortSignal } = {}
): Promise<{ messages: FetchedMailMessage[]; maxUid: number; mailboxCount: number }> {
  if (!account.imapHost || !account.username || !account.password) {
    throw new Error("邮箱 IMAP 配置或密码不完整");
  }
  options.signal?.throwIfAborted();
  const limit = Math.max(1, Math.min(options.limit ?? 12, 25));
  const conn = await connectSocket(account.imapHost, account.imapPort || 993, account.imapTls);
  const onAbort = () => conn.close();
  options.signal?.addEventListener("abort", onAbort, { once: true });
  let seq = 1;
  const nextTag = () => `A${String(seq++).padStart(3, "0")}`;
  try {
    options.signal?.throwIfAborted();
    const greeting = await conn.readLine();
    if (!greeting.startsWith("*")) throw new Error(`IMAP 握手异常：${greeting}`);

    const login = await imapCommand(
      conn,
      nextTag(),
      `LOGIN ${imapQuote(account.username)} ${imapQuote(account.password)}`
    );
    if (login.status !== "OK") throw new Error("IMAP 登录鉴权失败，请检查账号或应用专用密码/授权码");

    const select = await imapCommand(conn, nextTag(), "SELECT INBOX");
    if (select.status !== "OK") throw new Error("无法打开 INBOX 收件箱");
    let mailboxCount = 0;
    for (const line of select.lines) {
      const m = /^\*\s+(\d+)\s+EXISTS/i.exec(line);
      if (m) mailboxCount = Number(m[1]);
    }

    const searchCmd =
      options.sinceUid && options.sinceUid > 0
        ? `UID SEARCH UID ${options.sinceUid + 1}:*`
        : "UID SEARCH ALL";
    const search = await imapCommand(conn, nextTag(), searchCmd);
    if (search.status !== "OK") throw new Error("查询 INBOX 邮件 UID 失败");
    const uids: number[] = [];
    for (const line of search.lines) {
      if (line.toUpperCase().startsWith("* SEARCH")) {
        const nums = line
          .slice("* SEARCH".length)
          .trim()
          .split(/\s+/)
          .map((n) => Number(n))
          .filter((n) => Number.isFinite(n) && n > (options.sinceUid ?? 0));
        uids.push(...nums);
      }
    }
    const sortedUids = [...new Set(uids)].sort((a, b) => a - b);
    // A new account starts with recent mail. Later polls drain the oldest unseen UIDs first.
    const targetUids = options.sinceUid ? sortedUids.slice(0, limit) : sortedUids.slice(-limit);
    const messages: FetchedMailMessage[] = [];
    let maxUid = options.sinceUid ?? 0;

    // Pre-check RFC822.SIZE so an oversized (>32MB) poison-pill message never deadlocks INBOX polling.
    const uidSizes = new Map<number, number>();
    if (targetUids.length > 0) {
      const sizeRes = await imapCommand(
        conn,
        nextTag(),
        `UID FETCH ${targetUids.join(",")} (UID RFC822.SIZE)`
      ).catch(() => null);
      if (sizeRes?.status === "OK") {
        for (const line of sizeRes.lines) {
          const uidMatch = /\bUID\s+(\d+)/i.exec(line);
          const sizeMatch = /\bRFC822\.SIZE\s+(\d+)/i.exec(line);
          if (uidMatch && sizeMatch) {
            uidSizes.set(Number(uidMatch[1]), Number(sizeMatch[1]));
          }
        }
      }
    }

    for (const uid of targetUids) {
      options.signal?.throwIfAborted();
      const declaredSize = uidSizes.get(uid);
      if (typeof declaredSize === "number" && declaredSize > 32 * 1024 * 1024) {
        // Fetch headers only so oversized attachment mail is still summarized and UID cursor advances cleanly.
        const hdrRes = await imapCommand(
          conn,
          nextTag(),
          `UID FETCH ${uid} (UID BODY.PEEK[HEADER.FIELDS (MESSAGE-ID SUBJECT FROM TO DATE)])`
        ).catch(() => null);
        if (hdrRes?.status === "OK" && hdrRes.literals.length > 0) {
          const parsedHdr = parseRawMimeMessage(`${hdrRes.literals[0]}\r\n\r\n`);
          messages.push({
            uid,
            ...parsedHdr,
            textBody: `[邮件体积过大（${Math.round(declaredSize / (1024 * 1024))} MB），已跳过正文与附件下载]`,
          });
        }
        if (uid > maxUid) maxUid = uid;
        continue;
      }
      const fetched = await imapCommand(conn, nextTag(), `UID FETCH ${uid} (UID BODY.PEEK[])`);
      if (fetched.status !== "OK") {
        throw new Error(`读取 INBOX 邮件 UID ${uid} 失败，已保留上次巡检进度`);
      }
      if (fetched.literals.length === 0) {
        // 0-byte / empty body (e.g. `{0}` or `""`): advance cursor past empty message instead of deadlocking.
        if (uid > maxUid) maxUid = uid;
        continue;
      }
      const parsed = parseRawMimeMessage(fetched.literals[0]);
      messages.push({ uid, ...parsed });
      if (uid > maxUid) maxUid = uid;
    }

    await imapCommand(conn, nextTag(), "LOGOUT").catch(() => {});
    return { messages, maxUid, mailboxCount };
  } finally {
    options.signal?.removeEventListener("abort", onAbort);
    conn.close();
  }
}

async function readSmtpReply(conn: LineSocket): Promise<{ code: number; text: string }> {
  const lines: string[] = [];
  let code = 0;
  while (true) {
    const line = await conn.readLine();
    lines.push(line);
    const m = /^(\d{3})([ -])(.*)$/.exec(line);
    if (m) {
      code = Number(m[1]);
      if (m[2] === " ") break;
    } else {
      break;
    }
  }
  return { code, text: lines.join("\n") };
}

async function smtpExpect(conn: LineSocket, command: string | null, okPrefix: number): Promise<string> {
  if (command !== null) conn.write(`${command}\r\n`);
  const reply = await readSmtpReply(conn);
  if (Math.floor(reply.code / 100) !== Math.floor(okPrefix / 100)) {
    throw new Error(`SMTP 错误 (${reply.code})：${reply.text}`);
  }
  return reply.text;
}

function stripHeaderCrlf(value: string): string {
  return value.replace(/[\r\n\0]+/g, " ").trim();
}

function encodeMimeHeaderUtf8(value: string): string {
  const clean = stripHeaderCrlf(value);
  if (/^[\x20-\x7e]*$/.test(clean)) return clean;
  return `=?UTF-8?B?${Buffer.from(clean, "utf8").toString("base64")}?=`;
}

export function buildRfc822Mail(params: {
  from: string;
  to: string;
  cc?: string;
  subject: string;
  body: string;
  inReplyTo?: string;
  references?: string;
}): { messageId: string; rawMessage: string } {
  const cleanFrom = stripHeaderCrlf(params.from);
  const cleanTo = stripHeaderCrlf(params.to);
  const cleanCc = params.cc ? stripHeaderCrlf(params.cc) : "";
  const cleanInReplyTo = params.inReplyTo ? stripHeaderCrlf(params.inReplyTo) : "";
  const cleanReferences = params.references ? stripHeaderCrlf(params.references) : "";
  const domain = cleanFrom.includes("@") ? cleanFrom.split("@")[1] : "veloom.local";
  const messageId = `<${randomUUID()}@${domain}>`;
  const headers = [
    `From: ${cleanFrom}`,
    `To: ${cleanTo}`,
    ...(cleanCc ? [`Cc: ${cleanCc}`] : []),
    `Subject: ${encodeMimeHeaderUtf8(params.subject)}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: ${messageId}`,
    ...(cleanInReplyTo ? [`In-Reply-To: ${cleanInReplyTo}`] : []),
    ...(cleanReferences ? [`References: ${cleanReferences}`] : []),
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
  ];
  const bodyB64 = Buffer.from(params.body, "utf8").toString("base64").replace(/.{1,76}/g, "$&\r\n").trimEnd();
  return {
    messageId,
    rawMessage: `${headers.join("\r\n")}\r\n\r\n${bodyB64}`,
  };
}

function extractEmailAddress(raw: string): string {
  const clean = stripHeaderCrlf(raw);
  const m = /<([^<>]+)>/.exec(clean);
  const addr = (m ? m[1] : clean).replace(/[\r\n\0<>]/g, "").trim();
  return addr;
}

export async function sendSmtpMail(
  account: MailAccountConfig,
  req: SendMailRequest
): Promise<{ messageId: string; response: string }> {
  if (!account.smtpHost || !account.username || !account.password) {
    throw new Error("邮箱 SMTP 配置或密码不完整");
  }
  const recipients = [req.to, req.cc]
    .filter(Boolean)
    .flatMap((v) => String(v).split(/[,;]+/))
    .map(extractEmailAddress)
    .filter((v) => v.includes("@"));
  if (recipients.length === 0) throw new Error("收件人邮箱地址无效");

  const conn = await connectSocket(account.smtpHost, account.smtpPort || 465, account.smtpTls);
  try {
    await smtpExpect(conn, null, 220);
    let ehlo = await smtpExpect(conn, "EHLO veloom.local", 250);
    if (!account.smtpTls && /STARTTLS/i.test(ehlo)) {
      await smtpExpect(conn, "STARTTLS", 220);
      await conn.upgradeTls(account.smtpHost);
      ehlo = await smtpExpect(conn, "EHLO veloom.local", 250);
    }

    if (/AUTH[^\r\n]*PLAIN/i.test(ehlo)) {
      const token = Buffer.from(`\u0000${account.username}\u0000${account.password}`, "utf8").toString("base64");
      await smtpExpect(conn, `AUTH PLAIN ${token}`, 235);
    } else {
      await smtpExpect(conn, "AUTH LOGIN", 334);
      await smtpExpect(conn, Buffer.from(account.username, "utf8").toString("base64"), 334);
      await smtpExpect(conn, Buffer.from(account.password, "utf8").toString("base64"), 235);
    }

    const fromAddr = extractEmailAddress(account.email || account.username);
    await smtpExpect(conn, `MAIL FROM:<${fromAddr}>`, 250);
    for (const rcpt of recipients) {
      await smtpExpect(conn, `RCPT TO:<${rcpt}>`, 250);
    }
    await smtpExpect(conn, "DATA", 354);
    const { messageId, rawMessage } = buildRfc822Mail({
      from: fromAddr,
      to: req.to,
      cc: req.cc,
      subject: req.subject,
      body: req.body,
      inReplyTo: req.inReplyTo,
      references: req.references,
    });
    const dotStuffed = rawMessage.replace(/(^|\r\n)\./g, "$1..");
    const response = await smtpExpect(conn, `${dotStuffed}\r\n.`, 250);
    await smtpExpect(conn, "QUIT", 221).catch(() => {});
    return { messageId, response };
  } finally {
    conn.close();
  }
}

export async function testMailConnection(account: MailAccountConfig): Promise<MailConnectionTestResult> {
  let imapOk = false;
  let smtpOk = false;
  let mailboxMessages: number | undefined;
  const errors: string[] = [];

  try {
    const conn = await connectSocket(account.imapHost, account.imapPort || 993, account.imapTls, 10_000);
    try {
      await conn.readLine(8_000);
      const login = await imapCommand(
        conn,
        "T01",
        `LOGIN ${imapQuote(account.username)} ${imapQuote(account.password ?? "")}`
      );
      if (login.status !== "OK") throw new Error("IMAP 账号或授权码校验失败");
      const sel = await imapCommand(conn, "T02", "SELECT INBOX");
      for (const line of sel.lines) {
        const m = /^\*\s+(\d+)\s+EXISTS/i.exec(line);
        if (m) mailboxMessages = Number(m[1]);
      }
      imapOk = sel.status === "OK";
      await imapCommand(conn, "T03", "LOGOUT").catch(() => {});
    } finally {
      conn.close();
    }
  } catch (err) {
    errors.push(`IMAP: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (account.smtpHost) {
    try {
      const conn = await connectSocket(account.smtpHost, account.smtpPort || 465, account.smtpTls, 10_000);
      try {
        await smtpExpect(conn, null, 220);
        let ehlo = await smtpExpect(conn, "EHLO veloom.local", 250);
        if (!account.smtpTls && /STARTTLS/i.test(ehlo)) {
          await smtpExpect(conn, "STARTTLS", 220);
          await conn.upgradeTls(account.smtpHost);
          ehlo = await smtpExpect(conn, "EHLO veloom.local", 250);
        }
        if (/AUTH[^\r\n]*PLAIN/i.test(ehlo)) {
          const token = Buffer.from(`\u0000${account.username}\u0000${account.password ?? ""}`, "utf8").toString("base64");
          await smtpExpect(conn, `AUTH PLAIN ${token}`, 235);
        } else {
          await smtpExpect(conn, "AUTH LOGIN", 334);
          await smtpExpect(conn, Buffer.from(account.username, "utf8").toString("base64"), 334);
          await smtpExpect(conn, Buffer.from(account.password ?? "", "utf8").toString("base64"), 235);
        }
        smtpOk = true;
        await smtpExpect(conn, "QUIT", 221).catch(() => {});
      } finally {
        conn.close();
      }
    } catch (err) {
      errors.push(`SMTP: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return {
    ok: imapOk && (!account.smtpHost || smtpOk),
    imapOk,
    smtpOk,
    mailboxMessages,
    error: errors.length > 0 ? errors.join("；") : undefined,
  };
}
