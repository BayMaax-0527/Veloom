import { lookup as dnsLookup } from "node:dns/promises";
import net from "node:net";
import tls from "node:tls";
import { isBlockedCloudMetadataHost } from "@veloom/shared/SecurityRules.js";

export const IMAP_LITERAL_KEEP_BYTES = 512 * 1024;

export class LineSocket {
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

  hasBufferedData(): boolean {
    return this.buf.length > 0;
  }

  async readLine(timeoutMs = 12_000): Promise<string> {
    while (true) {
      const idx = this.buf.indexOf(0x0a);
      if (idx >= 0) {
        // IMAP and SMTP replies end in CRLF. A partial tagged OK left at EOF,
        // or a stray newline in a broken response, cannot acknowledge a command.
        if (idx === 0 || this.buf[idx - 1] !== 0x0d || this.buf.subarray(0, idx - 1).includes(0x0d)) {
          throw new Error("邮件服务器响应行格式错误");
        }
        const line = this.buf.subarray(0, idx - 1).toString("utf8");
        this.buf = this.buf.subarray(idx + 1);
        return line;
      }
      if (this.err) throw this.err;
      if (this.closed) {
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
  async readBytesCapped(
    byteLen: number,
    maxKeepBytes = 256 * 1024,
    timeoutMs = 20_000
  ): Promise<{ text: string; truncated: boolean }> {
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
    if (this.err) throw this.err;
    if (this.closed) throw new Error("连接已关闭");
    // Prevent STARTTLS response injection (CVE-2011-0411): no pre-TLS plaintext bytes
    // may remain buffered before upgrading the socket to TLS.
    if (this.buf.length > 0) {
      this.close();
      throw new Error("STARTTLS 升级前检测到未预期的缓冲明文数据，已中止连接以防响应注入");
    }
    this.socket.removeAllListeners("data");
    this.socket.removeAllListeners("error");
    this.socket.removeAllListeners("close");
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const tlsSock = tls.connect(
        {
          socket: this.socket,
          servername: net.isIP(servername) ? undefined : servername,
          rejectUnauthorized: true,
        },
        () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          this.socket = tlsSock;
          this.attach(tlsSock);
          resolve();
        }
      );
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          tlsSock.destroy();
        } catch {
          // ignore
        }
        reject(new Error("STARTTLS 握手超时"));
      }, timeoutMs);
      tlsSock.once("error", (e) => {
        if (settled) return;
        settled = true;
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

export async function connectSocket(
  host: string,
  port: number,
  useTls: boolean,
  timeoutMs = 12_000,
  signal?: AbortSignal
): Promise<LineSocket> {
  signal?.throwIfAborted();
  const cleanHost = host.trim();
  if (isBlockedCloudMetadataHost(cleanHost)) {
    throw new Error("安全策略已阻止连接云元数据、链路本地或保留地址");
  }
  if (!net.isIP(cleanHost.replace(/^\[|\]$/g, "")) && !isLoopbackMailHost(cleanHost)) {
    const resolved = await dnsLookup(cleanHost, { all: true, verbatim: true }).catch(() => null);
    if (resolved?.some((entry) => isBlockedCloudMetadataHost(entry.address))) {
      throw new Error("安全策略已阻止连接解析到云元数据或链路本地地址的邮件主机");
    }
    signal?.throwIfAborted();
  }
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const dispose = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    };
    const abort = () => {
      dispose();
      sock.destroy();
      reject(signal?.reason);
    };
    const onReady = () => {
      dispose();
      if (!sock.destroyed) resolve(new LineSocket(sock));
    };
    const sock = useTls
      ? tls.connect(
          {
            host: cleanHost,
            port,
            servername: net.isIP(cleanHost) ? undefined : cleanHost,
            rejectUnauthorized: true,
          },
          onReady
        )
      : net.connect({ host: cleanHost, port }, onReady);
    const timer = setTimeout(() => {
      dispose();
      sock.destroy();
      reject(new Error(`连接邮件服务器 ${cleanHost}:${port} 超时`));
    }, timeoutMs);
    signal?.addEventListener("abort", abort, { once: true });
    sock.once("error", (e) => {
      dispose();
      reject(e);
    });
  });
}

export function isLoopbackMailHost(host: string): boolean {
  const normalized = host
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  return normalized === "127.0.0.1" || normalized === "::1" || normalized === "localhost";
}

export function imapQuote(str: string): string {
  if (/[\r\n\0]/.test(str)) throw new Error("IMAP 参数包含非法换行");
  return `"${str.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

export async function imapCommand(
  conn: LineSocket,
  tag: string,
  command: string,
  keepBytes = IMAP_LITERAL_KEEP_BYTES
): Promise<{ status: "OK" | "NO" | "BAD"; lines: string[]; literals: string[] }> {
  conn.write(`${tag} ${command}\r\n`);
  return readTaggedReply(conn, tag, command, keepBytes);
}

async function readTaggedReply(
  conn: LineSocket,
  tag: string,
  command: string,
  keepBytes: number,
  remaining?: Set<string>
) {
  const lines: string[] = [];
  const literals: string[] = [];
  const isXoauth2Cmd = /^AUTHENTICATE\s+XOAUTH2\b/i.test(command);
  let sentSaslErrorAck = false;
  while (true) {
    const line = await conn.readLine();
    if (isXoauth2Cmd && (line === "+" || line.startsWith("+ ")) && !sentSaslErrorAck) {
      // RFC 7628 / Google & Microsoft XOAUTH2: on auth error the server sends a "+ <base64>"
      // SASL continuation challenge and waits for an empty CRLF before sending the tagged NO.
      sentSaslErrorAck = true;
      lines.push(line);
      conn.write("\r\n");
      continue;
    }
    if (remaining) {
      if (/^A[0-9]+ (?:OK|NO|BAD)\b/i.test(line)) {
        const matchedTag = line.split(" ", 1)[0];
        if (!remaining.delete(matchedTag)) throw new Error("邮箱返回了未知的命令标识");
        const token = line
          .slice(matchedTag.length + 1)
          .split(" ", 1)[0]
          .toUpperCase();
        const status: "OK" | "NO" | "BAD" = token === "OK" || token === "NO" ? token : "BAD";
        return { tag: matchedTag, status, lines, literals };
      }
    } else if (line.startsWith(`${tag} `)) {
      const token = line
        .slice(tag.length + 1)
        .split(" ", 1)[0]
        .toUpperCase();
      const status: "OK" | "NO" | "BAD" = token === "OK" || token === "NO" ? token : "BAD";
      return { tag, status, lines, literals };
    }
    lines.push(line);
    const litMatch = /\{(\d+)\}$/.exec(line);
    if (litMatch) {
      const len = Number(litMatch[1]);
      if (len > 0) {
        if (len > 32 * 1024 * 1024) {
          throw new Error(`IMAP 邮件正文过大 (${Math.round(len / (1024 * 1024))} MB)，超出读取保护上限`);
        }
        const { text, truncated } = await conn.readBytesCapped(len, keepBytes);
        literals.push(truncated ? `${text}\n\n[邮件过大，剩余附件内容已跳过]` : text);
      }
    }
  }
}

// Pipeline only independent, metadata-checked UID reads. The socket has one
// reader. A tagged NO belongs to one UID, not to the whole page.
export async function fetchBodyBatch(conn: LineSocket, uids: number[], nextTag: () => string) {
  const tags = uids.map(() => nextTag());
  const remaining = new Set(tags);
  const replies = new Map<number, Awaited<ReturnType<typeof imapCommand>>>();
  conn.write(uids.map((uid, i) => `${tags[i]} UID FETCH ${uid} (UID BODY.PEEK[])\r\n`).join(""));
  let ambiguous = false;
  let sawBad = false;
  for (let i = 0; i < tags.length; i++) {
    const response = await readTaggedReply(conn, tags[i], "", IMAP_LITERAL_KEEP_BYTES, remaining);
    if (response.status === "BAD") sawBad = true;
    const tagIndex = tags.indexOf(response.tag);
    const expectedUid = tagIndex >= 0 ? uids[tagIndex] : -1;
    if (response.tag !== tags[i] || response.literals.length > 1) {
      ambiguous = true;
    } else if (response.status === "NO" && response.literals.length > 0) {
      ambiguous = true;
    } else if (response.status === "OK") {
      const bodyIdx = response.lines.findIndex((line) =>
        /^\*\s+\d+\s+FETCH\s+\(.*\bBODY\[\]\s+\{\d+\}$/i.test(line)
      );
      const bodyLine = bodyIdx < 0 ? "" : response.lines.slice(bodyIdx, bodyIdx + 2).join(" ");
      const received = Array.from(bodyLine.matchAll(/\bUID\s+(\d+)\b/gi));
      if (response.literals.length !== 1 || received.length !== 1 || Number(received[0][1]) !== expectedUid) {
        ambiguous = true;
      }
    }
    if (expectedUid >= 0) replies.set(expectedUid, response);
  }
  if (sawBad) throw new Error("邮箱拒绝只读查询");
  // Some servers complete pipelined fetches out of order or interleave untagged responses.
  // Drain all tags first and re-issue ambiguous reads individually.
  if (ambiguous) replies.clear();
  return replies;
}

/**
 * Enforces STARTTLS before transmitting IMAP credentials whenever `imapTls === false`.
 * Non-loopback hosts MUST advertise and complete STARTTLS; plaintext auth is refused fail-closed.
 * Loopback hosts upgrade if the greeting advertises STARTTLS, otherwise permit local test mocks.
 */
export async function ensureImapTransportSecurity(params: {
  conn: LineSocket;
  host: string;
  imapTls: boolean;
  greeting: string;
  nextTag: () => string;
}): Promise<{ upgradedToTls: boolean }> {
  if (params.imapTls) return { upgradedToTls: false };
  const greetingHasStartTls = /\[CAPABILITY\b[^\]]*\bSTARTTLS\b/i.test(params.greeting);
  const loopback = isLoopbackMailHost(params.host);
  if (loopback && !greetingHasStartTls) {
    return { upgradedToTls: false };
  }

  let supportsStartTls = greetingHasStartTls;
  if (!supportsStartTls) {
    const cap = await imapCommand(params.conn, params.nextTag(), "CAPABILITY");
    supportsStartTls =
      cap.status === "OK" && cap.lines.some((line) => /^\*\s+CAPABILITY\b.*\bSTARTTLS\b/i.test(line));
  }
  if (!supportsStartTls) {
    throw new Error("收信服务器未提供 STARTTLS 安全连接，已拒绝明文发送邮箱凭据");
  }
  const startTls = await imapCommand(params.conn, params.nextTag(), "STARTTLS");
  if (startTls.status !== "OK") {
    throw new Error("收信服务器 STARTTLS 协商失败，已拒绝明文发送邮箱凭据");
  }
  await params.conn.upgradeTls(params.host);
  return { upgradedToTls: true };
}
