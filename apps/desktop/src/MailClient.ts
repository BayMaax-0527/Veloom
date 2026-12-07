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
  private buf = "";
  private closed = false;
  private err: Error | null = null;
  private waiters: Array<() => void> = [];

  constructor(private socket: net.Socket) {
    this.attach(socket);
  }

  private attach(sock: net.Socket): void {
    sock.setEncoding("utf8");
    sock.on("data", (chunk: string) => {
      this.buf += chunk;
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
      const idx = this.buf.indexOf("\n");
      if (idx >= 0) {
        const line = this.buf.slice(0, idx).replace(/\r$/, "");
        this.buf = this.buf.slice(idx + 1);
        return line;
      }
      if (this.err) throw this.err;
      if (this.closed) {
        if (this.buf.length > 0) {
          const rest = this.buf.replace(/\r$/, "");
          this.buf = "";
          return rest;
        }
        throw new Error("邮件服务器意外断开连接");
      }
      await this.waitMore(timeoutMs);
    }
  }

  async readBytes(byteLen: number, timeoutMs = 15_000): Promise<string> {
    while (Buffer.byteLength(this.buf, "utf8") < byteLen) {
      if (this.err) throw this.err;
      if (this.closed) break;
      await this.waitMore(timeoutMs);
    }
    const raw = Buffer.from(this.buf, "utf8");
    const slice = raw.subarray(0, byteLen).toString("utf8");
    this.buf = raw.subarray(byteLen).toString("utf8");
    return slice;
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

export function decodeRfc2047Header(raw: string): string {
  const unfolded = raw.replace(/\r?\n[ \t]+/g, " ");
  return unfolded.replace(/=\?([^?]+)\?([bBqQ])\?([^?]+)\?=/g, (_m, _cs: string, enc: string, text: string) => {
    try {
      if (enc.toUpperCase() === "B") {
        return Buffer.from(text, "base64").toString("utf8");
      }
      const qp = text.replace(/_/g, " ").replace(/=([0-9A-Fa-f]{2})/g, (_h, hex: string) =>
        String.fromCharCode(parseInt(hex, 16))
      );
      return Buffer.from(qp, "latin1").toString("utf8");
    } catch {
      return text;
    }
  });
}

function decodeQuotedPrintable(input: string): string {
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
  return Buffer.from(bytes).toString("utf8");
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

  const headers = new Map<string, string>();
  const unfoldedLines = headerPart.replace(/\r?\n([ \t]+)/g, " ").split(/\r?\n/);
  for (const line of unfoldedLines) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const val = line.slice(colon + 1).trim();
    if (!headers.has(key)) headers.set(key, val);
  }

  const contentType = headers.get("content-type") ?? "text/plain; charset=utf-8";
  const transferEnc = (headers.get("content-transfer-encoding") ?? "").toLowerCase();

  let textBody = "";
  const boundaryMatch = /boundary="?([^";\s]+)"?/i.exec(contentType);
  if (boundaryMatch) {
    const boundary = boundaryMatch[1];
    const parts = bodyPart.split(`--${boundary}`).slice(1);
    let htmlFallback = "";
    for (const part of parts) {
      if (part.trim().startsWith("--")) break;
      const pSplit = part.search(/\r?\n\r?\n/);
      if (pSplit < 0) continue;
      const pHead = part.slice(0, pSplit).toLowerCase();
      const pBody = part.slice(pSplit).replace(/^\r?\n\r?\n/, "").trim();
      const pEnc = /content-transfer-encoding:\s*([^\r\n;]+)/i.exec(pHead)?.[1]?.trim() ?? "";
      const decoded =
        pEnc === "base64"
          ? Buffer.from(pBody.replace(/\s+/g, ""), "base64").toString("utf8")
          : pEnc === "quoted-printable"
            ? decodeQuotedPrintable(pBody)
            : pBody;
      if (pHead.includes("text/plain") && !textBody) textBody = decoded.trim();
      else if (pHead.includes("text/html") && !htmlFallback) htmlFallback = stripHtmlTags(decoded);
    }
    if (!textBody) textBody = htmlFallback;
  } else {
    const decoded =
      transferEnc === "base64"
        ? Buffer.from(bodyPart.replace(/\s+/g, ""), "base64").toString("utf8")
        : transferEnc === "quoted-printable"
          ? decodeQuotedPrintable(bodyPart)
          : bodyPart;
    textBody = contentType.toLowerCase().includes("text/html") ? stripHtmlTags(decoded) : decoded.trim();
  }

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
      if (len > 0 && len <= 1024 * 1024) {
        literals.push(await conn.readBytes(len));
      }
    }
  }
}

export async function fetchRecentInboxMessages(
  account: MailAccountConfig,
  options: { sinceUid?: number; limit?: number } = {}
): Promise<{ messages: FetchedMailMessage[]; maxUid: number; mailboxCount: number }> {
  if (!account.imapHost || !account.username || !account.password) {
    throw new Error("邮箱 IMAP 配置或密码不完整");
  }
  const limit = Math.max(1, Math.min(options.limit ?? 12, 25));
  const conn = await connectSocket(account.imapHost, account.imapPort || 993, account.imapTls);
  let seq = 1;
  const nextTag = () => `A${String(seq++).padStart(3, "0")}`;
  try {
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

    for (const uid of targetUids) {
      const fetched = await imapCommand(conn, nextTag(), `UID FETCH ${uid} (UID BODY.PEEK[])`);
      if (fetched.status !== "OK" || fetched.literals.length === 0) {
        throw new Error(`读取 INBOX 邮件 UID ${uid} 失败，已保留上次巡检进度`);
      }
      const parsed = parseRawMimeMessage(fetched.literals[0]);
      messages.push({ uid, ...parsed });
      if (uid > maxUid) maxUid = uid;
    }

    await imapCommand(conn, nextTag(), "LOGOUT").catch(() => {});
    return { messages, maxUid, mailboxCount };
  } finally {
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

function encodeMimeHeaderUtf8(value: string): string {
  if (/^[\x20-\x7e]*$/.test(value)) return value;
  return `=?UTF-8?B?${Buffer.from(value, "utf8").toString("base64")}?=`;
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
  const domain = params.from.includes("@") ? params.from.split("@")[1] : "veloom.local";
  const messageId = `<${randomUUID()}@${domain}>`;
  const headers = [
    `From: ${params.from}`,
    `To: ${params.to}`,
    ...(params.cc?.trim() ? [`Cc: ${params.cc.trim()}`] : []),
    `Subject: ${encodeMimeHeaderUtf8(params.subject)}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: ${messageId}`,
    ...(params.inReplyTo?.trim() ? [`In-Reply-To: ${params.inReplyTo.trim()}`] : []),
    ...(params.references?.trim() ? [`References: ${params.references.trim()}`] : []),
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
  const m = /<([^>]+)>/.exec(raw);
  return (m ? m[1] : raw).trim();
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
