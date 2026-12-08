import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseIcsEvents } from "../apps/desktop/src/CalendarSense.js";
import { clearRichTextSearchCache, searchWorkspaceRichDocs } from "../apps/desktop/src/FullTextIndexer.js";
import { collectOptedInExternalSources } from "../apps/desktop/src/LoomExternalSense.js";
import {
  bindReviewedMailAccount,
  buildNativeMailDispatchChannels,
  executeNativeMailDispatch,
  exportActionDeliverableToProject,
} from "../apps/desktop/src/LoomDeliverableOps.js";
import {
  buildRfc822Mail,
  decodeRfc2047Header,
  fetchRecentInboxMessages,
  sendSmtpMail,
  testMailConnection,
} from "../apps/desktop/src/MailClient.js";
import { readOfficePreviewData } from "../apps/desktop/src/OfficePreview.js";
import { ConfigStore, type SecretCodec } from "../packages/config-store/src/Store.js";
import {
  collectWorkspaceFileDeltas,
  DispatchRegistry,
  LoomKernel,
  normalizeSubtitleTranscript,
  runCoalaFastCycle,
} from "../packages/context-loom/src/Index.js";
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

function startMockImapServer(rawMessage: string, uids = [101], failures = new Set<number>()): Promise<{ port: number; close: () => Promise<void> }> {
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
            socket.write(`* SEARCH ${result.length ? result.join(" ") : uids.at(-1) ?? ""}\r\n`);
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

test("IMAP drains a backlog in ascending batches and retains its cursor on a failed FETCH", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "veloom-mail-backlog-"));
  const store = new ConfigStore(root, join(root, "plugins"), createFakeCodec());
  const kernel = new LoomKernel({ dataRoot: root, projectId: "inbox" });
  const uids = Array.from({ length: 15 }, (_, i) => 101 + i);
  const failures = new Set([104]);
  const imap = await startMockImapServer("Subject: Fixture\r\nMessage-ID: <fixture@example.invalid>\r\n\r\nFixture body", uids, failures);
  t.after(async () => { await imap.close(); kernel.close(); await rm(root, { recursive: true, force: true }); });
  const account = await store.upsertMailAccount({
    email: "fixture@example.invalid", name: "Fixture", preset: "custom", username: "fixture", password: "fixture",
    imapHost: "127.0.0.1", imapPort: imap.port, imapTls: false, smtpHost: "", smtpPort: 465, smtpTls: true, enabled: true,
  });
  const key = `mail:${account.id}`;
  kernel.setIngestCursor(key, "100");
  const poll = () => collectOptedInExternalSources({ kernel, configStore: store, fetchImpl: fetch });
  assert.equal((await poll()).length, 0);
  assert.match((await store.listMailAccounts())[0].lastError ?? "", /UID 104/);
  assert.equal(kernel.getIngestCursor(key)?.cursorValue, "100");
  failures.clear();
  for (const batch of [uids.slice(0, 10), uids.slice(10)]) {
    const before = kernel.getIngestCursor(key)?.cursorValue;
    const items = await poll();
    assert.deepEqual(items.map((m) => Number(m.sourceKey.split(":").at(-1))), batch);
    assert.equal(kernel.getIngestCursor(key)?.cursorValue, before);
    await runCoalaFastCycle({ kernel, projectRoot: root, externalPluginItems: items, triggerSource: "post_chat",
      runner: async () => ({ summaryText: "", toolCallsExecuted: 0 }) });
    assert.equal(kernel.getIngestCursor(key)?.cursorValue, String(batch.at(-1)));
  }
  assert.deepEqual(await poll(), []);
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
      { email: "other@example.invalid" }, { username: "other" }, { imapHost: "imap.example.invalid" },
      { imapPort: 143 }, { imapTls: false }, { smtpHost: "smtp.example.invalid" }, { smtpPort: 587 }, { smtpTls: false },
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

test("Native mail dispatch preserves approvalHash guardrails & deliverable export writes DOCX/PPTX/MD", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "veloom-loom-office-")));
  const dataRoot = join(dir, ".data");
  const smtp = await startMockSmtpServer();
  const kernel = new LoomKernel({ dataRoot, projectId: "proj-office" });
  try {
    const account: MailAccountConfig = {
      id: "mail-smtp",
      name: "工作邮箱",
      preset: "custom",
      email: "owner@company.com",
      imapHost: "127.0.0.1",
      imapPort: 993,
      imapTls: false,
      smtpHost: "127.0.0.1",
      smtpPort: smtp.port,
      smtpTls: false,
      username: "owner@company.com",
      password: "secret",
      hasPassword: true,
      enabled: true,
    };
    const channels = buildNativeMailDispatchChannels([account]);
    assert.equal(channels.length, 1);
    assert.equal(channels[0].adapterKind, "native_channel");
    assert.ok(channels[0].requiredParams?.includes("accountId"));
    assert.ok(channels[0].description.includes(account.id));

    const ev = kernel.recordEvidence({
      sourceKind: "external_plugin",
      sourceLocator: "mail://owner@company.com/INBOX#101",
      channelId: "mail:mail-smtp",
      isolationKey: "mail:101",
      eventAt: new Date().toISOString(),
      excerpt: "客户希望确认下周二方案评审时间与最终报价。",
    });

    const submitted = kernel.submitAction({
      actionKind: "draft",
      ownerPrincipal: "owner",
      shortLabel: "回复客户方案评审邮件",
      title: "回复客户确认 Q2 方案评审时间与报价",
      reasoningView: {
        goal: "尽快确认下周二方案评审与报价区间",
        origin: "客户发来邮件询问下周二评审时间",
        considerations: "会议临近，需明确报价与首年维保范围",
        appliedRules: [],
        risks: ["需同步确认维保起止日期"],
        simulationCheck: "口径清晰无冲突",
      },
      compiledInferenceIds: [],
      compiledAnchorIds: [],
      evidenceVersionIds: [ev.record.versionId],
      fingerprint: "fp-mail-reply-1",
      aiDraftText: "您好，我们确认下周二上午 10 点进行方案评审，报价维持方案 A。",
      dispatchPreview: {
        adapterKind: "native_channel",
        channelLabel: channels[0].channelLabel,
        targetLabel: "client@partner.com",
        actionName: "send_mail",
        payload: {
          accountId: account.id,
          to: "client@partner.com",
          subject: "Re: Q2 方案评审时间确认",
        },
        readableFields: [
          { label: "收件人", value: "client@partner.com" },
          { label: "主题", value: "Re: Q2 方案评审时间确认" },
        ],
      },
    });
    const original = kernel.saveDraftEdit({
      actionId: submitted.actionId,
      draftText: "您好，确认下周二上午 10:00 评审，报价采用方案 A（含首年维保）。",
    });
    assert.ok(original.approvalHash);

    const registry = new DispatchRegistry();
    const replacement = { ...account, id: "mail-replacement", email: "replacement@company.com" };
    const attempt = (accounts: MailAccountConfig[]) => registry.executeAuthorizedDispatch({
      kernel, actionId: original.actionId, providedApprovalHash: original.approvalHash!,
      context: { projectRoot: dir, plugins: [], executeNativeChannel: (p) => executeNativeMailDispatch({ accounts, ...p }) },
    });
    for (const accounts of [[replacement], [{ ...account, enabled: false }, replacement], [account, replacement]]) {
      const rejected = await attempt(accounts);
      assert.equal(rejected.attempt.status, "failed");
      assert.match(rejected.attempt.errorMessage ?? "", /重新选择/);
      assert.equal(smtp.received.length, 0);
    }
    const preview = bindReviewedMailAccount(submitted.dispatchPreview, [replacement], replacement.id);
    assert.equal(preview.payload.accountId, replacement.id);
    assert.ok(preview.readableFields.some((field) => field.value.includes(replacement.email)));
    const saved = kernel.saveDraftEdit({ actionId: original.actionId, draftText: original.draftText!, dispatchPreview: preview });
    assert.notEqual(original.approvalHash, saved.approvalHash);
    const dispatched = await registry.executeAuthorizedDispatch({
      kernel,
      actionId: saved.actionId,
      providedApprovalHash: saved.approvalHash!,
      context: {
        projectRoot: dir,
        plugins: [],
        executeNativeChannel: (p) => executeNativeMailDispatch({ accounts: [replacement], ...p }),
      },
    });
    assert.equal(dispatched.attempt.status, "dispatched");
    assert.ok(dispatched.attempt.receiptId?.includes("@company.com"));
    assert.equal(smtp.received.length, 1);
    assert.match(smtp.received[0], /From: replacement@company\.com/);

    // Export full proposal deliverables (.md, .docx, .pptx) from action card
    const docxRes = await exportActionDeliverableToProject({
      projectRoot: dir,
      action: dispatched.action,
      input: { actionId: saved.actionId, format: "docx" },
    });
    assert.equal(docxRes.ok, true);
    assert.ok(docxRes.path?.endsWith(".docx"));
    const docxPreview = await readOfficePreviewData(docxRes.path!, join(dir, ".cache"));
    assert.equal(docxPreview.kind, "word");

    const pptxRes = await exportActionDeliverableToProject({
      projectRoot: dir,
      action: dispatched.action,
      input: { actionId: saved.actionId, format: "pptx" },
    });
    assert.equal(pptxRes.ok, true);
    const pptPreview = await readOfficePreviewData(pptxRes.path!, join(dir, ".cache"));
    assert.equal(pptPreview.kind, "ppt");
  } finally {
    kernel.close();
    await smtp.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("VTT and SRT meeting transcripts are ingested natively as equal workspace files and indexed in full-text search", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "veloom-transcript-")));
  const dataRoot = join(dir, ".data");
  const kernel = new LoomKernel({ dataRoot, projectId: "proj-transcript" });
  clearRichTextSearchCache();
  try {
    const vtt = [
      "WEBVTT",
      "",
      "00:00:01.000 --> 00:00:04.200",
      "<v 张明>本周五前必须完成方案初稿交付</v>",
      "",
      "00:00:04.500 --> 00:00:07.800",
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

    const cleanedVtt = normalizeSubtitleTranscript(vtt);
    assert.ok(!cleanedVtt.includes("WEBVTT"));
    assert.ok(!cleanedVtt.includes("-->"));
    assert.equal(cleanedVtt.split("\n").length, 2, "consecutive duplicate subtitle cues should deduplicate");
    assert.match(cleanedVtt, /张明: 本周五前必须完成方案初稿交付/);
    assert.match(cleanedVtt, /李四: 收到，我来同步星辰客户法务条款/);

    const cleanedSrt = normalizeSubtitleTranscript(srt);
    assert.ok(!cleanedSrt.includes("-->"));
    assert.match(cleanedSrt, /报价维持方案A不变/);

    await writeFile(join(dir, "Q2启动会录音转写.vtt"), vtt, "utf8");
    await writeFile(join(dir, "客户沟通字幕.srt"), srt, "utf8");

    const deltas = await collectWorkspaceFileDeltas(kernel, dir);
    assert.equal(deltas.length, 2);
    const vttDelta = deltas.find((d) => d.delta.sourceLocator === "workspace:Q2启动会录音转写.vtt")?.delta;
    const srtDelta = deltas.find((d) => d.delta.sourceLocator === "workspace:客户沟通字幕.srt")?.delta;
    assert.ok(vttDelta && vttDelta.sourceKind === "workspace_file");
    assert.ok(srtDelta && srtDelta.sourceKind === "workspace_file");
    assert.match(vttDelta.excerpt, /星辰客户法务条款/);
    assert.ok(!vttDelta.excerpt.includes("-->"));
    assert.match(srtDelta.excerpt, /报价维持方案A不变/);

    const hits = await searchWorkspaceRichDocs(dir, "星辰客户", { maxHits: 10, maxHitsPerFile: 2 });
    assert.ok(hits.some((h) => h.relativePath === "Q2启动会录音转写.vtt" && h.kindLabel === "字幕稿"));
  } finally {
    kernel.close();
    await rm(dir, { recursive: true, force: true });
  }
});
