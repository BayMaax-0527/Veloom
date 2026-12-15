import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseIcsEvents } from "../apps/desktop/src/CalendarSense.js";
import { clearRichTextSearchCache, searchWorkspaceRichDocs } from "../apps/desktop/src/FullTextIndexer.js";
import {
  buildRfc822Mail,
  decodeRfc2047Header,
  fetchRecentInboxMessages,
  sendSmtpMail,
  testMailConnection,
} from "../apps/desktop/src/MailClient.js";
import { ConfigStore, type SecretCodec } from "../packages/config-store/src/Store.js";
import { hasSameMailCredentialBinding } from "../packages/shared/src/OfficeConnectorTypes.js";
import type { MailAccountConfig } from "../packages/shared/src/Types.js";

function createFakeCodec(): SecretCodec {
  return {
    isAvailable: () => true,
    encrypt: (plain) => Buffer.from(`sealed:${plain}`, "utf8").toString("base64"),
    decrypt: (cipher) => {
      const decoded = Buffer.from(cipher, "base64").toString("utf8");
      if (!decoded.startsWith("sealed:")) throw new Error("corrupt cipher");
      return decoded.slice("sealed:".length);
    },
  };
}

function startMockImapServer(
  rawMessage: string,
  uids = [101],
  failures = new Set<number>()
): Promise<{ port: number; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = net.createServer((socket) => {
      socket.setEncoding("utf8");
      socket.write("* OK Mock IMAP Ready\r\n");
      let buf = "";
      socket.on("data", (chunk: string) => {
        buf += chunk;
        let idx: number;
        while ((idx = buf.indexOf("\r\n")) >= 0) {
          const line = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const [tag, cmd, ...rest] = line.split(" ");
          const upper = (cmd || "").toUpperCase();
          if (upper === "LOGIN") {
            socket.write(`${tag} OK LOGIN completed\r\n`);
          } else if (upper === "SELECT") {
            socket.write(`* ${uids.length} EXISTS\r\n`);
            socket.write(`${tag} OK [READ-ONLY] SELECT completed\r\n`);
          } else if (upper === "UID" && rest[0]?.toUpperCase() === "SEARCH") {
            const range = Number(rest[2]?.split(":")[0]) || 0;
            const result = uids.filter((uid) => uid >= range).reverse();
            // RFC 3501 can include the last UID for an otherwise empty n:* range.
            socket.write(`* SEARCH ${result.length ? result.join(" ") : (uids.at(-1) ?? "")}\r\n`);
            socket.write(`${tag} OK SEARCH completed\r\n`);
          } else if (upper === "UID" && rest[0]?.toUpperCase() === "FETCH") {
            const uid = Number(rest[1]);
            if (failures.has(uid)) {
              socket.write(`${tag} NO transient fetch error\r\n`);
              continue;
            }
            const bytes = Buffer.byteLength(rawMessage, "utf8");
            socket.write(`* 1 FETCH (UID ${uid} BODY[] {${bytes}}\r\n${rawMessage})\r\n`);
            socket.write(`${tag} OK FETCH completed\r\n`);
          } else if (upper === "LOGOUT") {
            socket.write("* BYE\r\n");
            socket.write(`${tag} OK LOGOUT completed\r\n`);
            socket.end();
          } else {
            socket.write(`${tag} OK\r\n`);
          }
        }
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as net.AddressInfo;
      resolve({
        port: addr.port,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

function startMockSmtpServer(): Promise<{
  port: number;
  received: string[];
  close: () => Promise<void>;
}> {
  const received: string[] = [];
  return new Promise((resolve) => {
    const server = net.createServer((socket) => {
      socket.setEncoding("utf8");
      socket.write("220 mock.smtp.local ESMTP Ready\r\n");
      let buf = "";
      let inData = false;
      let dataBuf = "";
      socket.on("data", (chunk: string) => {
        buf += chunk;
        while (true) {
          if (inData) {
            const endIdx = buf.indexOf("\r\n.\r\n");
            if (endIdx < 0) return;
            dataBuf += buf.slice(0, endIdx);
            buf = buf.slice(endIdx + 5);
            received.push(dataBuf);
            dataBuf = "";
            inData = false;
            socket.write("250 2.0.0 Queued OK\r\n");
            continue;
          }
          const idx = buf.indexOf("\r\n");
          if (idx < 0) return;
          const line = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const upper = line.toUpperCase();
          if (upper.startsWith("EHLO")) {
            socket.write("250-mock.smtp.local\r\n250 AUTH PLAIN LOGIN\r\n");
          } else if (upper.startsWith("AUTH PLAIN")) {
            socket.write("235 2.7.0 Authentication successful\r\n");
          } else if (upper.startsWith("MAIL FROM:") || upper.startsWith("RCPT TO:")) {
            socket.write("250 2.1.0 OK\r\n");
          } else if (upper === "DATA") {
            inData = true;
            socket.write("354 End data with <CR><LF>.<CR><LF>\r\n");
          } else if (upper === "QUIT") {
            socket.write("221 2.0.0 Bye\r\n");
            socket.end();
          } else {
            socket.write("250 OK\r\n");
          }
        }
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as net.AddressInfo;
      resolve({
        port: addr.port,
        received,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

test("Pure-Node IMAP + SMTP client round-trips UTF-8 mail, UID cursors, and connection test", async () => {
  const sample = buildRfc822Mail({
    from: "alice@example.com",
    to: "owner@example.com",
    subject: "Q2 客户报价评审确认",
    body: "请于本周五前确认最终报价方案并同步给客户。",
  });
  const imap = await startMockImapServer(sample.rawMessage);
  const smtp = await startMockSmtpServer();
  try {
    const account: MailAccountConfig = {
      id: "mail-1",
      name: "测试工作邮箱",
      preset: "custom",
      email: "owner@example.com",
      imapHost: "127.0.0.1",
      imapPort: imap.port,
      imapTls: false,
      smtpHost: "127.0.0.1",
      smtpPort: smtp.port,
      smtpTls: false,
      username: "owner@example.com",
      password: "app-secret-password",
      hasPassword: true,
      enabled: true,
    };

    const probe = await testMailConnection(account);
    assert.equal(probe.ok, true);
    assert.equal(probe.imapOk, true);
    assert.equal(probe.smtpOk, true);
    assert.equal(probe.mailboxMessages, 1);

    const fetched = await fetchRecentInboxMessages(account, { sinceUid: 0, limit: 5 });
    assert.equal(fetched.messages.length, 1);
    assert.equal(fetched.maxUid, 101);
    assert.equal(fetched.messages[0].subject, "Q2 客户报价评审确认");
    assert.match(fetched.messages[0].textBody, /本周五前确认最终报价方案/);

    const sent = await sendSmtpMail(account, {
      to: "alice@example.com",
      subject: "Re: Q2 客户报价评审确认",
      body: "已确认，方案 A 作为最终报价。",
    });
    assert.match(sent.messageId, /^<.+@example\.com>$/);
    assert.equal(smtp.received.length, 1);
    assert.match(decodeRfc2047Header(smtp.received[0]), /Re: Q2 客户报价评审确认/);
  } finally {
    await imap.close();
    await smtp.close();
  }
});

test("ConfigStore encrypts mail passwords at rest and masks them from renderer", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "veloom-mail-store-")));
  try {
    const store = new ConfigStore(dir, join(dir, "bundled"), createFakeCodec());
    const saved = await store.upsertMailAccount({
      name: "主邮箱",
      preset: "gmail",
      email: "boss@company.com",
      imapHost: "imap.gmail.com",
      imapPort: 993,
      imapTls: true,
      smtpHost: "smtp.gmail.com",
      smtpPort: 465,
      smtpTls: true,
      username: "boss@company.com",
      password: "super-secret-app-pass",
      enabled: true,
    });
    assert.equal(saved.password, "");
    assert.equal(saved.hasPassword, true);

    const diskRaw = await readFile(join(dir, "mail-accounts.json"), "utf8");
    assert.ok(!diskRaw.includes("super-secret-app-pass"), "plaintext password must never hit disk");
    assert.ok(diskRaw.includes("enc:v1:"), "password must be stored encrypted");

    // Re-saving without password must preserve existing encrypted secret
    await store.upsertMailAccount({
      id: saved.id,
      name: "主邮箱(已改名)",
      preset: "gmail",
      email: "boss@company.com",
      imapHost: "imap.gmail.com",
      imapPort: 993,
      imapTls: true,
      smtpHost: "smtp.gmail.com",
      smtpPort: 465,
      smtpTls: true,
      username: "boss@company.com",
      password: "",
      enabled: true,
    });
    const hydrated = await store.listMailAccountsWithSecrets();
    assert.equal(hydrated[0].password, "super-secret-app-pass");
    for (const change of [
      { email: "other@example.invalid" },
      { username: "other" },
      { imapHost: "imap.example.invalid" },
      { imapPort: 143 },
      { imapTls: false },
      { smtpHost: "smtp.example.invalid" },
      { smtpPort: 587 },
      { smtpTls: false },
    ]) {
      assert.equal(hasSameMailCredentialBinding(saved, { ...saved, ...change }), false);
      await store.upsertMailAccount({ ...saved, password: "local-fixture" });
      assert.equal((await store.upsertMailAccount({ ...saved, ...change, password: "" })).hasPassword, false);
      assert.equal((await store.listMailAccountsWithSecrets())[0].password, "");
    }
    assert.equal(hasSameMailCredentialBinding(saved, { ...saved, imapHost: "  IMAP.GMAIL.COM  " }), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ICS parser extracts unfolded events, attendees, and respects time window", () => {
  const now = Date.UTC(2026, 11, 7, 10, 0, 0);
  const ics = [
    "BEGIN:VCALENDAR",
    "BEGIN:VEVENT",
    "UID:evt-1@veloom",
    "DTSTART:20261208T020000Z",
    "DTEND:20261208T030000Z",
    "SUMMARY:Q2 客户续约",
    " 评审例会",
    "ATTENDEE;CN=张三:mailto:zhangsan@company.com",
    "LOCATION:会议室 A",
    "END:VEVENT",
    "BEGIN:VEVENT",
    "UID:evt-old@veloom",
    "DTSTART:20261001T020000Z",
    "SUMMARY:过期旧会议",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");

  const events = parseIcsEvents(ics, now);
  assert.equal(events.length, 1);
  assert.equal(events[0].summary, "Q2 客户续约评审例会");
  assert.equal(events[0].attendees[0], "张三 <zhangsan@company.com>");
});

test("VTT and SRT meeting transcripts are indexed natively in full-text search", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "veloom-transcript-")));
  clearRichTextSearchCache();
  try {
    const vtt = [
      "WEBVTT",
      "",
      "00:00:01.000 --> 00:00:04.200",
      "<v 张明>本周五前必须完成方案初稿交付</v>",
      "",
      "00:00:08.000 --> 00:00:12.000",
      "<v 李四>收到，我来同步星辰客户法务条款</v>",
    ].join("\n");
    const srt = [
      "1",
      "00:00:01,000 --> 00:00:03,500",
      "主持人：确认下周二上午十点评审",
      "",
      "2",
      "00:00:04,000 --> 00:00:06,200",
      "王五：报价维持方案A不变",
    ].join("\n");

    await writeFile(join(dir, "Q2启动会录音转写.vtt"), vtt, "utf8");
    await writeFile(join(dir, "客户沟通字幕.srt"), srt, "utf8");

    const hits = await searchWorkspaceRichDocs(dir, "星辰客户", { maxHits: 10, maxHitsPerFile: 2 });
    assert.ok(hits.some((h) => h.relativePath === "Q2启动会录音转写.vtt" && h.kindLabel === "字幕稿"));
    const srtHits = await searchWorkspaceRichDocs(dir, "报价维持方案A", { maxHits: 10, maxHitsPerFile: 2 });
    assert.ok(srtHits.some((h) => h.relativePath === "客户沟通字幕.srt" && h.kindLabel === "字幕稿"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
