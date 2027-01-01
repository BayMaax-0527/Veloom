import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { basename, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import Excel from "exceljs";
import { ActionDelivery } from "../apps/desktop/src/ActionDelivery.js";
import {
  calendarWriteRoute,
  eventKitPreflight,
  eventKitVerifier,
  eventKitWriter,
  parseMacCalendarWriteOutput,
  submitMacCalendarWrite,
  type MacJxaRunner,
} from "../apps/desktop/src/CoreCalendarWriteMac.js";
import { calendarBinding } from "../apps/desktop/src/CoreCalendar.js";
import { formatConfirmationFields } from "../apps/desktop/src/CoreConfirmFormat.js";
import type { DeliveryAccess } from "../apps/desktop/src/CoreDelivery.js";
import { listAttachableWorkspaceFilesFromDb } from "../apps/desktop/src/CoreDeliveryAttachables.js";
import { splitAttachments } from "../apps/desktop/src/CoreDeliveryAttachments.js";
import { submitReply, submitStandaloneMail } from "../apps/desktop/src/CoreDeliveryMail.js";
import { submitCliPluginDispatch } from "../apps/desktop/src/CoreDeliveryPlugin.js";
import { mailBinding, parseOriginal } from "../apps/desktop/src/CoreMail.js";
import { projectBinding, readProject } from "../apps/desktop/src/CoreSources.js";
import type { MainRuntime } from "../apps/desktop/src/MainRuntime.js";
import { ConfigStore } from "../packages/config-store/src/Store.js";
import { hash, iso, key, type Binding, type Original } from "../packages/context-loom/src/core/Contracts.js";
import { mailOutput } from "../packages/context-loom/src/core/DeliveryPrimitives.js";
import { actionMaterial } from "../packages/context-loom/src/lite/ActionMaterial.js";
import { liteSchema } from "../packages/context-loom/src/lite/LoomLiteSchema.js";
import type { DeliveryReview } from "../packages/shared/src/LoomDelivery.js";
import type { LiteFacets } from "../packages/shared/src/LoomLite.js";
import type { CalendarFeedConfig, MailAccountConfig } from "../packages/shared/src/OfficeConnectorTypes.js";
import type { PluginManifest } from "../packages/shared/src/PluginMarketplaceTypes.js";
import { MACOS_CALENDAR_USAGE_DESCRIPTION } from "./PackageDesktopAssets.js";
import { isolatedRoot, owner } from "./fixtures/CoreSamples.js";
import { deliveryServices } from "./fixtures/DeliveryServices.js";

async function startCustomSmtp(
  t: TestContext,
  options: { rejectRcpt?: string }
): Promise<{ port: number; commands: string[]; payloads: string[] }> {
  const commands: string[] = [];
  const payloads: string[] = [];
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    socket.setEncoding("utf8");
    socket.write("220 phase4 test smtp\r\n");
    let pending = "";
    let inData = false;
    const dataLines: string[] = [];
    socket.on("data", (chunk) => {
      pending += chunk;
      while (pending.includes("\r\n")) {
        const idx = pending.indexOf("\r\n");
        const line = pending.slice(0, idx);
        pending = pending.slice(idx + 2);
        if (inData) {
          if (line === ".") {
            inData = false;
            payloads.push(dataLines.join("\r\n"));
            socket.end("250 OK\r\n");
          } else {
            dataLines.push(line);
          }
          continue;
        }
        commands.push(line.startsWith("AUTH ") ? "AUTH" : line);
        if (line.startsWith("EHLO")) socket.write("250-test\r\n250 AUTH PLAIN\r\n");
        else if (line.startsWith("AUTH PLAIN ")) socket.write("235 OK\r\n");
        else if (line.startsWith("MAIL FROM:")) socket.write("250 OK\r\n");
        else if (line.startsWith("RCPT TO:")) {
          if (options.rejectRcpt && line.includes(options.rejectRcpt)) {
            socket.write("550 5.1.1 recipient rejected\r\n");
          } else {
            socket.write("250 OK\r\n");
          }
        } else if (line === "DATA") {
          inData = true;
          socket.write("354 send data\r\n");
        } else {
          socket.write("500 unknown\r\n");
        }
      }
    });
  });
  await new Promise<void>((done, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", done);
  });
  t.after(async () => {
    for (const s of sockets) s.destroy();
    await new Promise<void>((done) => server.close(() => done()));
  });
  return { port: (server.address() as AddressInfo).port, commands, payloads };
}

async function setupMailHarness(t: TestContext, opts: { withXlsx?: boolean; rules?: string } = {}) {
  const root = isolatedRoot(t);
  const db = new DatabaseSync(":memory:");
  db.exec(liteSchema);
  const project = { id: "proj-p4", name: "采购报价", path: join(root, "space") };
  mkdirSync(project.path);
  const notePath = join(project.path, "说明.txt");
  writeFileSync(notePath, "报价版本 V2，请财务与法务同步确认。");
  if (opts.withXlsx) {
    const book = new Excel.Workbook();
    const sheet = book.addWorksheet("明细");
    sheet.addRow(["物料", "数量", "单价"]);
    sheet.addRow(["服务器", 2, 120000]);
    await book.xlsx.writeFile(join(project.path, "报价单.xlsx"));
  }
  const ws = await projectBinding(project, "work", "", Boolean(opts.withXlsx));
  const { events, account } = await deliveryServices(t, []);
  const inbox = mailBinding(account, "mail");
  const sent = mailBinding(account, "sent");
  const bindings = [ws, inbox, sent];
  const now = Date.now();
  const selection = {
    ...owner,
    projectIds: [project.id],
    officeProjectIds: opts.withXlsx ? [project.id] : [],
    mailIds: [account.id],
    rules: opts.rules ?? "",
  };
  const access: DeliveryAccess = {
    auth: { revision: 1, engine: "test", selection, bindings },
    enabled: true,
    options: { selection, projects: [project] },
    excludedRoot: "",
  };
  for (const b of bindings) {
    db.prepare(
      "INSERT INTO sources_cursor(source_id,category,collection_state,access_tier,last_synced_at,cursor_token) VALUES(?,?,'active','full',?,?)"
    ).run(b.source, b.category, now, JSON.stringify({ at: now, fingerprint: b.fingerprint }));
  }
  const addOriginal = (b: Binding, o: Original) => {
    const id = key(b.source, b.fingerprint, o.object, o.version);
    db.prepare(
      "INSERT INTO originals(original_id,source_id,external_object,version_stamp,origin_class,actor_id,title,locator,raw_text,metadata_json,occurred_at,observed_at) VALUES(?,?,?,?,'direct',?,?,?,?,?,?,?)"
    ).run(
      id,
      b.source,
      o.object,
      o.version,
      o.actor,
      o.title,
      o.locator,
      o.text,
      JSON.stringify({ mail: o.mail, stamp: o.stamp, origin: o.origin }),
      Date.parse(o.when),
      now
    );
    return id;
  };
  const originals = new Map<string, string>();
  for await (const page of readProject(
    ws,
    project,
    iso(now + 1000),
    new AbortController().signal,
    [],
    "",
    Boolean(opts.withXlsx)
  )) {
    for (const o of page.items) originals.set(o.object, addOriginal(ws, o));
  }
  const sourceRef = addOriginal(inbox, parseOriginal(events.inbox[0], inbox, "99", 1));
  const facets: LiteFacets = {
    replyDrafts: [
      {
        id: "reply-p4",
        revision: 1,
        channel: "email",
        subject: "Re: 统计",
        recipient: "lead@example.test",
        cc: ["finance@example.test", "legal@example.test"],
        sourceRef,
        bodyText: "已附上最新报价单，请查收并确认。",
        edited: true,
        attachmentRefs: [
          originals.get(basename(notePath))!,
          ...(opts.withXlsx ? [originals.get("报价单.xlsx")!] : []),
        ],
        dependencies: [
          { originalId: sourceRef },
          { originalId: originals.get(basename(notePath))! },
          ...(opts.withXlsx ? [{ originalId: originals.get("报价单.xlsx")! }] : []),
        ],
      },
    ],
  };
  db.prepare(
    "INSERT INTO work_items(work_id,item_kind,title,created_at,updated_at) VALUES('work-p4','owner_todo','发送报价',?,?)"
  ).run(now, now);
  db.prepare(
    "INSERT INTO work_cards(card_id,work_id,work_revision,domain,dedupe_key,title,prepared_summary,facets_json,created_at,updated_at) VALUES('card-p4','work-p4',1,'work','dedupe-p4','发送报价邮件','已备好',?,?,?)"
  ).run(JSON.stringify(facets), now, now);
  const saveFacets = () =>
    db.prepare("UPDATE work_cards SET facets_json=? WHERE card_id='card-p4'").run(JSON.stringify(facets));
  const seenReviews: DeliveryReview[] = [];
  const rt = {
    dataDir: root,
    configStore: {
      listMailAccountsWithSecrets: async () => [account],
    },
  } as unknown as MainRuntime;
  const delivery = new ActionDelivery(
    rt,
    db,
    async () => access,
    () => {},
    {
      confirm: async (review) => {
        seenReviews.push(review);
        return true;
      },
    }
  );
  t.after(() => delivery.close());
  return {
    root,
    db,
    project,
    notePath,
    events,
    account,
    access,
    facets,
    originals,
    saveFacets,
    delivery,
    seenReviews,
  };
}

test("B2-02: thread reply with explicit Cc and verified .xlsx space attachment sends via SMTP and verifies in Sent", async (t) => {
  const h = await setupMailHarness(t, { withXlsx: true });
  const review = await h.delivery.deliveryReview({ id: "card-p4", proposal: "reply-p4", revision: 1 });
  assert.deepEqual(review.cc, ["finance@example.test", "legal@example.test"]);
  assert.deepEqual(review.attachmentNames, ["说明.txt", "报价单.xlsx"]);
  assert.equal(review.attachmentSizes?.length, 2);
  assert.ok((review.attachmentSizes?.[1] ?? 0) > 500);
  assert.equal(review.attachmentLimitBytes, 512 * 1024);

  const confirmText = formatConfirmationFields([review], {}).join("\n");
  assert.match(confirmText, /抄送（Cc）　finance@example\.test、legal@example\.test/);
  assert.match(confirmText, /报价单\.xlsx/);

  const accepted = await h.delivery.deliveryIssue({ reviewId: review.reviewId });
  assert.equal(accepted.status, "accepted");
  assert.equal(h.events.payloads.length, 1);
  assert.ok(h.events.smtp.includes("RCPT TO:<lead@example.test>"));
  assert.ok(h.events.smtp.includes("RCPT TO:<finance@example.test>"));
  assert.ok(h.events.smtp.includes("RCPT TO:<legal@example.test>"));
  assert.match(h.events.payloads[0], /^Cc: finance@example\.test, legal@example\.test$/m);
  assert.doesNotMatch(h.events.payloads[0], /^Bcc:/im);

  const split = splitAttachments(h.events.payloads[0]);
  assert.equal(split.files.length, 2);
  assert.deepEqual(
    split.files.map((f) => f.name),
    ["说明.txt", "报价单.xlsx"]
  );

  const verified = await h.delivery.deliveryVerify(accepted.ticket);
  assert.equal(verified.status, "verified");
});

test("B2-02: legacy draft without Cc preserves original mailOutput hash; Cc change invalidates seal and ownerProhibitsMail checks Cc", async (t) => {
  assert.equal(
    mailOutput("chen@example.test", "lead@example.test", "Re: 统计", "<ask@example.test>", "收到"),
    mailOutput("chen@example.test", "lead@example.test", "Re: 统计", "<ask@example.test>", "收到", [])
  );
  assert.notEqual(
    mailOutput("chen@example.test", "lead@example.test", "Re: 统计", "<ask@example.test>", "收到"),
    mailOutput("chen@example.test", "lead@example.test", "Re: 统计", "<ask@example.test>", "收到", [
      "cc@example.test",
    ])
  );

  const h = await setupMailHarness(t, { rules: "禁止向 legal@example.test 发送邮件" });
  assert.throws(
    () => actionMaterial(h.db, h.access.auth, { id: "card-p4", proposal: "reply-p4", revision: 1 }),
    /外发限制冲突/
  );

  const h2 = await setupMailHarness(t);
  const review = await h2.delivery.deliveryReview({ id: "card-p4", proposal: "reply-p4", revision: 1 });
  // Mutate Cc after review -> seal mismatch blocks issue before send
  h2.facets.replyDrafts![0].cc = ["other@example.test"];
  h2.saveFacets();
  await assert.rejects(() => h2.delivery.deliveryIssue({ reviewId: review.reviewId }), /已变化/);
  assert.equal(h2.events.payloads.length, 0);

  // Changing attachment bytes between review and send fails closed before permit()
  const h3 = await setupMailHarness(t);
  const review3 = await h3.delivery.deliveryReview({ id: "card-p4", proposal: "reply-p4", revision: 1 });
  writeFileSync(h3.notePath, "已被篡改的报价版本 V999");
  await assert.rejects(() => h3.delivery.deliveryIssue({ reviewId: review3.reviewId }));
  assert.equal(h3.events.payloads.length, 0);
});

test("B2-02: partial SMTP RCPT TO 550 rejection on a Cc aborts entire send before DATA and before permit()", async (t) => {
  const smtp = await startCustomSmtp(t, { rejectRcpt: "bad-cc@example.test" });
  const account: MailAccountConfig = {
    id: "smtp-partial",
    name: "局部拒收测试",
    preset: "custom",
    email: "chen@example.test",
    username: "chen@example.test",
    password: "secret",
    hasPassword: true,
    enabled: true,
    imapHost: "127.0.0.1",
    imapPort: 993,
    imapTls: false,
    smtpHost: "127.0.0.1",
    smtpPort: smtp.port,
    smtpTls: false,
    domainScope: "work",
  };
  let permitted = 0;
  const out = await submitStandaloneMail(
    account,
    {
      from: "chen@example.test",
      to: ["lead@example.test"],
      cc: ["ok-cc@example.test", "bad-cc@example.test"],
      subject: "报价同步",
      body: "请确认最新报价。",
    },
    "00000000-0000-4000-8000-000000000001",
    async () => {
      permitted++;
    },
    new AbortController().signal
  );
  assert.equal(out.status, "rejected");
  assert.equal(permitted, 0);
  assert.equal(smtp.payloads.length, 0);
  assert.ok(!smtp.commands.includes("DATA"));

  // Also test thread reply submitReply partial RCPT TO rejection
  const smtp2 = await startCustomSmtp(t, { rejectRcpt: "bad-cc@example.test" });
  const account2 = { ...account, smtpPort: smtp2.port };
  const binding = mailBinding(account2, "mail");
  const cc = ["bad-cc@example.test"];
  const thread = "<ask@example.test>";
  let replyPermitted = 0;
  const replyOut = await submitReply(
    account2,
    binding,
    {
      item: { id: "c1", revision: 1, proposal: "p1" },
      kind: "draft",
      title: "回复",
      from: "chen@example.test",
      target: "lead@example.test",
      cc,
      subject: "Re: 统计",
      thread,
      body: "收到。",
      risk: "",
      source: binding.source,
      origin: "o1",
      grant: 1,
      action: hash("reply"),
      seal: hash("seal"),
      destination: hash("dest"),
      refs: [],
      output: mailOutput("chen@example.test", "lead@example.test", "Re: 统计", thread, "收到。", cc),
      mail: { message: thread, sentSource: "sent:1", knownReplies: [], cc },
    },
    "00000000-0000-4000-8000-000000000002",
    async () => {
      replyPermitted++;
    },
    new AbortController().signal
  );
  assert.equal(replyOut.status, "rejected");
  assert.equal(replyPermitted, 0);
  assert.equal(smtp2.payloads.length, 0);
});

test("B2-02: listAttachableWorkspaceFilesFromDb blocks symlinks, outside-root paths, and respects domain", async (t) => {
  const root = isolatedRoot(t);
  const projectDir = join(root, "ws-work");
  const outsideDir = join(root, "outside");
  mkdirSync(projectDir);
  mkdirSync(outsideDir);
  writeFileSync(join(projectDir, "valid.txt"), "hello world");
  writeFileSync(join(outsideDir, "secret.txt"), "do not attach");
  try {
    symlinkSync(join(outsideDir, "secret.txt"), join(projectDir, "escape-link.txt"));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (process.platform !== "win32" || (code !== "EPERM" && code !== "EACCES")) throw err;
  }

  const project = {
    id: "p-ws-1",
    name: "测试空间",
    path: projectDir,
    createdAt: iso(Date.now()),
    updatedAt: iso(Date.now()),
    lastOpenedAt: iso(Date.now()),
  };
  const ws = await projectBinding(project, "work", "", false);
  const db = new DatabaseSync(":memory:");
  db.exec(liteSchema);
  const now = Date.now();
  db.prepare(
    "INSERT INTO sources_cursor(source_id,domain,category,collection_state,access_tier,last_synced_at,cursor_token) VALUES(?,'work','workspace','active','full',?,?)"
  ).run(ws.source, now, JSON.stringify({ at: now, fingerprint: ws.fingerprint }));
  const insertOrig = (id: string, locator: string) => {
    db.prepare(
      "INSERT INTO originals(original_id,domain,source_id,external_object,version_stamp,origin_class,actor_id,title,locator,raw_text,metadata_json,occurred_at,observed_at) VALUES(?,'work',?,?,?,'direct','owner',?,?,'text','{}',?,?)"
    ).run(id, ws.source, locator, hash("v", locator), locator, locator, now, now);
  };
  insertOrig("orig-valid", "valid.txt");
  insertOrig("orig-symlink", "escape-link.txt");
  insertOrig("orig-traversal", "../outside/secret.txt");

  const workFiles = await listAttachableWorkspaceFilesFromDb({
    db,
    projects: [project],
    selectedProjectIds: [project.id],
    excludedRoot: "",
    domain: "work",
  });
  assert.equal(workFiles.length, 1);
  assert.equal(workFiles[0].originalId, "orig-valid");
  assert.equal(workFiles[0].bytes, 11);

  const personalFiles = await listAttachableWorkspaceFilesFromDb({
    db,
    projects: [project],
    selectedProjectIds: [project.id],
    excludedRoot: "",
    domain: "personal",
  });
  assert.equal(personalFiles.length, 0);
});

test("B2-03 Exec: Feishu & WeCom templates declare dispatchActions, StorePlugins backfills, and CLI dispatch stops at accepted or unknown", async (t) => {
  const feishuManifest = JSON.parse(
    readFileSync(resolve("plugins/templates/feishu/plugin.json"), "utf8")
  ) as PluginManifest;
  const wecomManifest = JSON.parse(
    readFileSync(resolve("plugins/templates/wecom/plugin.json"), "utf8")
  ) as PluginManifest;

  assert.ok(feishuManifest.dispatchActions?.some((a) => a.actionName === "send_group_message"));
  assert.ok(feishuManifest.dispatchActions?.some((a) => a.actionName === "create_task"));
  assert.ok(wecomManifest.dispatchActions?.some((a) => a.actionName === "send_group_message"));

  // Verify StorePlugins backfills dispatchActions onto an installed plugin that lacked them
  const dataDir = isolatedRoot(t);
  const userPluginDir = join(dataDir, "plugins", "feishu-legacy");
  mkdirSync(userPluginDir, { recursive: true });
  const legacyFeishu: Record<string, unknown> = {
    ...feishuManifest,
    dispatchActions: undefined,
  };
  writeFileSync(join(userPluginDir, "plugin.json"), JSON.stringify(legacyFeishu, null, 2), "utf8");
  const store = new ConfigStore(dataDir, resolve("plugins"));
  const reloaded = (await store.listPlugins()).find((p) => p.id === feishuManifest.id);
  assert.ok(reloaded?.dispatchActions?.some((a) => a.actionName === "create_task"));

  // Build mock CLI binary supporting Feishu send_group_message, create_task & WeCom send_group_message
  const cliDir = join(dataDir, "mock-bin");
  mkdirSync(cliDir);
  const mockCliPath = join(cliDir, "mock-im-cli.mjs");
  writeFileSync(
    mockCliPath,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "auth" && args[1] === "status") {
  console.log(JSON.stringify({ authenticated: true, accountId: "mock-user" }));
  process.exit(0);
}
if (args.some((a) => a.includes("NO_RECEIPT"))) {
  console.log(JSON.stringify({ ok: true }));
  process.exit(0);
}
if (args.includes("task")) {
  console.log(JSON.stringify({ data: { task: { guid: "task-guid-98765" } } }));
} else {
  console.log(JSON.stringify({ data: { message_id: "om_msg_12345" } }));
}
`,
    "utf8"
  );
  chmodSync(mockCliPath, 0o755);

  const mockFeishu: PluginManifest = {
    ...feishuManifest,
    enabled: true,
    cli: { ...feishuManifest.cli!, command: mockCliPath },
  };

  // 1) Feishu send_group_message -> accepted (never verified without readback)
  let permits = 0;
  const msgOut = await submitCliPluginDispatch(
    {
      plugin: mockFeishu,
      actionName: "send_group_message",
      params: { chatId: "oc_group_001" },
      draftText: "请各位今天下班前同步采购清单。",
      dataDir,
    },
    async () => {
      permits++;
    },
    new AbortController().signal
  );
  assert.equal(permits, 1);
  assert.equal(msgOut.status, "accepted");
  assert.match(msgOut.result ?? "", /^[a-f0-9]{64}$/);

  // 2) Feishu create_task -> accepted + confirmation fields render task metadata
  const taskOut = await submitCliPluginDispatch(
    {
      plugin: mockFeishu,
      actionName: "create_task",
      params: { dueAt: "2026-12-25" },
      draftText: "核对供应商终版合同",
      dataDir,
    },
    async () => {
      permits++;
    },
    new AbortController().signal
  );
  assert.equal(taskOut.status, "accepted");
  const taskConfirm = formatConfirmationFields(
    [
      {
        reviewId: "r-task",
        item: { id: "c1", revision: 1, proposal: "p1" },
        kind: "draft",
        channel: "plugin_cli",
        pluginActionLabel: "创建飞书任务",
        pluginTaskMeta: {
          title: "核对供应商终版合同",
          assignee: "王敏",
          dueAt: "2026-12-25",
          listName: "Q4 采购清单",
        },
        title: "创建飞书任务",
        target: "Q4 采购清单",
        from: "飞书",
        subject: "核对供应商终版合同",
        body: "核对供应商终版合同",
        risk: "",
        expiresAt: iso(Date.now() + 60_000),
      },
    ],
    {}
  ).join("\n");
  assert.match(taskConfirm, /任务动作　创建飞书任务/);
  assert.match(taskConfirm, /负责人　王敏/);
  assert.match(taskConfirm, /目标清单　Q4 采购清单/);

  // 3) Post-permit missing receipt -> unknown (never silently re-run)
  const unknownOut = await submitCliPluginDispatch(
    {
      plugin: mockFeishu,
      actionName: "send_group_message",
      params: { chatId: "oc_group_001" },
      draftText: "测试回执缺失 NO_RECEIPT",
      dataDir,
    },
    async () => {},
    new AbortController().signal
  );
  assert.equal(unknownOut.status, "unknown");

  // 4) Pre-permit rejection (missing required parameter) -> rejected with 0 permits
  let rejectedPermits = 0;
  await assert.rejects(
    () =>
      submitCliPluginDispatch(
        {
          plugin: mockFeishu,
          actionName: "send_group_message",
          params: {},
          draftText: "缺少群 ID",
          dataDir,
        },
        async () => {
          rejectedPermits++;
        },
        new AbortController().signal
      ),
    /缺少必填参数/
  );
  assert.equal(rejectedPermits, 0);
});

test("B2-04 Write: macOS EventKit calendar write verifies zero invites, handles read-only/denied/write-only/restart & §6.1 counterexamples", async (t) => {
  const root = isolatedRoot(t);
  const db = new DatabaseSync(":memory:");
  db.exec(liteSchema);
  const now = Date.now();
  const startAt = now + 2 * 3600_000;
  const endAt = startAt + 3600_000;
  const calFeed: CalendarFeedConfig = {
    id: "mac-cal-work",
    name: "工作个人日历",
    sourceKind: "macos_calendar",
    location: "工作个人日历",
    calendarIdentifier: "CAL-UUID-WORK-001",
    sourceTitle: "iCloud",
    allowsWrite: true,
    enabled: true,
    domainScope: "work",
  };
  let activeFeeds = [calFeed];
  const calBind = calendarBinding(calFeed, "details");
  const selection = { ...owner, calendarIds: [calFeed.id] };
  const access: DeliveryAccess = {
    auth: { revision: 1, engine: "test", selection, bindings: [calBind] },
    enabled: true,
    options: { selection, projects: [] },
    excludedRoot: "",
  };
  db.prepare(
    "INSERT INTO sources_cursor(source_id,domain,category,collection_state,access_tier,last_synced_at,cursor_token) VALUES(?,'work','calendar','active','full',?,?)"
  ).run(calBind.source, now, JSON.stringify({ at: now, fingerprint: calBind.fingerprint }));

  const facets: LiteFacets = {
    events: [
      {
        id: "ev-p4-1",
        revision: 1,
        title: "采购终审沟通会",
        startAt,
        endAt,
        timezone: "Asia/Shanghai",
        location: "3楼会议室B",
        notes: "仅本人日程备忘",
        sourceLabel: "iCloud",
        targetCalendarId: calFeed.id,
        conflict: { title: "周例会", startAt, endAt: startAt + 1800_000, overlapMinutes: 30 },
      },
    ],
  };
  db.prepare(
    "INSERT INTO work_items(work_id,item_kind,title,created_at,updated_at) VALUES('work-cal','owner_todo','安排会议',?,?)"
  ).run(now, now);
  db.prepare(
    "INSERT INTO work_cards(card_id,work_id,work_revision,domain,dedupe_key,title,prepared_summary,facets_json,created_at,updated_at) VALUES('card-cal','work-cal',1,'work','dedupe-cal','确认会议日程','已备好',?,?,?)"
  ).run(JSON.stringify(facets), now, now);

  let runnerMode: "verified" | "write_only" | "readonly" | "permission" | "timeout_after_write" = "verified";
  let writeCount = 0;
  const mockRunner: MacJxaRunner = async (script, payloadJson) => {
    const req = JSON.parse(payloadJson) as {
      ticket: string;
      calendarIdentifier: string;
      title?: string;
      startMs?: number;
      endMs?: number;
      allDay?: boolean;
      timezone?: string;
      location?: string;
    };
    if (script === eventKitPreflight) {
      if (runnerMode === "readonly") return "readonly";
      if (runnerMode === "permission") return "permission";
      return JSON.stringify({
        ok: true,
        access: runnerMode === "write_only" ? "write_only" : "full",
        calendarIdentifier: req.calendarIdentifier,
        allowsContentModifications: true,
        conflictTitle: "",
      });
    }
    if (script === eventKitWriter) {
      if (runnerMode === "readonly") return "readonly";
      if (runnerMode === "permission") return "permission";
      writeCount++;
      if (runnerMode === "timeout_after_write") {
        throw new Error("osascript timed out after commit");
      }
      return JSON.stringify({
        eventIdentifier: "EK-EVENT-777",
        calendarIdentifier: req.calendarIdentifier,
        title: req.title ?? "采购终审沟通会",
        startMs: req.startMs ?? startAt,
        endMs: req.endMs ?? endAt,
        allDay: Boolean(req.allDay),
        location: req.location ?? "3楼会议室B",
        timezone: req.timezone ?? "Asia/Shanghai",
        attendeeCount: 0,
      });
    }
    if (script === eventKitVerifier) {
      if (runnerMode === "write_only") return "permission";
      return JSON.stringify({
        eventIdentifier: "EK-EVENT-777",
        calendarIdentifier: req.calendarIdentifier,
        title: "采购终审沟通会",
        startMs: startAt,
        endMs: endAt,
        allDay: false,
        location: "3楼会议室B",
        timezone: "Asia/Shanghai",
        attendeeCount: 0,
      });
    }
    throw new Error("unexpected JXA script");
  };

  const rt = {
    dataDir: root,
    configStore: {
      listMailAccountsWithSecrets: async () => [],
      listCalendarFeeds: async () => activeFeeds,
    },
  } as unknown as MainRuntime;

  const makeDelivery = (confirm: (r: DeliveryReview) => Promise<boolean> = async () => true) =>
    new ActionDelivery(
      rt,
      db,
      async () => access,
      () => {},
      {
        confirm: async (r) => confirm(r),
        calendarRunner: mockRunner,
      }
    );

  // 1) Readback verified + zero attendees + native confirmation copy
  const delivery1 = makeDelivery();
  t.after(() => delivery1.close());
  const review1 = await delivery1.deliveryReview({ id: "card-cal", proposal: "ev-p4-1", revision: 1 });
  assert.equal(review1.channel, "calendar_write");
  assert.equal(review1.calendarMeta?.calendarTitle, "工作个人日历");
  assert.match(review1.calendarMeta?.duplicateRisk ?? "", /周例会/);
  const confirmCopy = formatConfirmationFields([review1], {}).join("\n");
  assert.match(confirmCopy, /目标日历　工作个人日历/);
  assert.match(confirmCopy, /不发送参会邀请/);
  assert.match(confirmCopy, /重复与冲突风险　与「周例会」/);

  const verified = await delivery1.deliveryIssue({ reviewId: review1.reviewId });
  assert.equal(verified.status, "verified");
  assert.equal(writeCount, 1);

  // 2) Restart recovery: a fresh ActionDelivery instance preserves receipt & blocks duplicate write!
  await delivery1.close();
  const deliveryAfterRestart = makeDelivery();
  t.after(() => deliveryAfterRestart.close());
  const receipts = await deliveryAfterRestart.deliveryList();
  assert.ok(receipts.some((r) => r.ticket === verified.ticket && r.status === "verified"));
  await assert.rejects(
    () => deliveryAfterRestart.deliveryReview({ id: "card-cal", proposal: "ev-p4-1", revision: 1 }),
    /不能重复执行/
  );
  assert.equal(writeCount, 1);

  // 3) Write-only -> stops at "accepted", then later deliveryVerify upgrades to "verified"
  facets.events!.push({
    id: "ev-p4-2",
    revision: 1,
    title: "采购终审沟通会",
    startAt,
    endAt,
    timezone: "Asia/Shanghai",
    location: "3楼会议室B",
    sourceLabel: "iCloud",
    targetCalendarId: calFeed.id,
  });
  db.prepare("UPDATE work_cards SET facets_json=? WHERE card_id='card-cal'").run(JSON.stringify(facets));
  const delivery2 = new ActionDelivery(
    { ...rt, dataDir: isolatedRoot(t) } as unknown as MainRuntime,
    db,
    async () => access,
    () => {},
    { confirm: async () => true, calendarRunner: mockRunner }
  );
  t.after(() => delivery2.close());
  runnerMode = "write_only";
  const rev2 = await delivery2.deliveryReview({ id: "card-cal", proposal: "ev-p4-2", revision: 1 });
  const acc2 = await delivery2.deliveryIssue({ reviewId: rev2.reviewId });
  assert.equal(acc2.status, "accepted");
  runnerMode = "verified";
  const ver2 = await delivery2.deliveryVerify(acc2.ticket);
  assert.equal(ver2.status, "verified");

  // 4) §6.1 counterexample: target calendar swapped between review and confirmation -> blocked before write
  facets.events!.push({
    id: "ev-p4-swap",
    revision: 1,
    title: "日历切换复核测试",
    startAt: startAt + 4 * 3600_000,
    endAt: endAt + 4 * 3600_000,
    timezone: "Asia/Shanghai",
    location: "4楼会议室A",
    sourceLabel: "iCloud",
    targetCalendarId: calFeed.id,
  });
  db.prepare("UPDATE work_cards SET facets_json=? WHERE card_id='card-cal'").run(JSON.stringify(facets));
  const prevWrites = writeCount;
  const deliverySwap = makeDelivery(async () => {
    activeFeeds = [{ ...calFeed, calendarIdentifier: "CAL-UUID-OTHER-999" }];
    return true;
  });
  t.after(() => deliverySwap.close());
  const revSwap2 = await deliverySwap.deliveryReview({ id: "card-cal", proposal: "ev-p4-swap", revision: 1 });
  await assert.rejects(() => deliverySwap.deliveryIssue({ reviewId: revSwap2.reviewId }), /已变/);
  assert.equal(writeCount, prevWrites);
  activeFeeds = [calFeed];

  // 5) §6.1 counterexample: read-only calendar rejected before permit()
  const roFeed: CalendarFeedConfig = { ...calFeed, allowsWrite: false };
  assert.throws(() => calendarWriteRoute(roFeed, calBind, true), /不可写/);
  assert.throws(
    () =>
      parseMacCalendarWriteOutput(
        JSON.stringify({
          eventIdentifier: "e1",
          calendarIdentifier: "CAL-UUID-WORK-001",
          title: "bad",
          startMs: startAt,
          endMs: endAt,
          allDay: false,
          location: "",
          attendeeCount: 2,
        })
      ),
    /不应包含参会邀请/
  );

  // 6) §6.1 counterexample: post-permit timeout -> status "unknown" with zero automatic retries
  let permitCount = 0;
  runnerMode = "timeout_after_write";
  const unknownOut = await submitMacCalendarWrite({
    feed: calFeed,
    binding: calBind,
    target: {
      feedId: calFeed.id,
      calendarIdentifier: calFeed.calendarIdentifier!,
      calendarTitle: calFeed.name,
      sourceTitle: "iCloud",
      title: "超时测试",
      startIso: iso(startAt),
      endIso: iso(endAt),
      timezone: "Asia/Shanghai",
    },
    ticket: "00000000-0000-4000-8000-000000000099",
    expectedOutput: hash("expected"),
    permit: async () => {
      permitCount++;
    },
    signal: new AbortController().signal,
    runner: mockRunner,
  });
  assert.equal(permitCount, 1);
  assert.equal(unknownOut.status, "unknown");

  // 7) Non-macOS guard (without test runner on Linux) fails closed with .ics guidance
  if (process.platform !== "darwin") {
    assert.throws(() => calendarWriteRoute(calFeed, calBind, false), /\.ics/);
  }

  // 8) macOS packaging usage description check
  assert.match(MACOS_CALENDAR_USAGE_DESCRIPTION, /日历/);
  assert.match(MACOS_CALENDAR_USAGE_DESCRIPTION, /确认/);
});
