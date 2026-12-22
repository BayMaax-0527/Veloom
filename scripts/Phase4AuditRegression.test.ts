import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmodSync, linkSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { promisify } from "node:util";
import {
  calendarEventOutputHash,
  eventKitPreflight,
  submitMacCalendarWrite,
  type MacJxaRunner,
} from "../apps/desktop/src/CoreCalendarWriteMac.js";
import { calendarBinding } from "../apps/desktop/src/CoreCalendar.js";
import { formatConfirmationFields } from "../apps/desktop/src/CoreConfirmFormat.js";
import { listAttachableWorkspaceFilesFromDb } from "../apps/desktop/src/CoreDeliveryAttachables.js";
import { signedFile } from "../apps/desktop/src/CoreDeliveryFile.js";
import { cliDispatchRoute, submitCliPluginDispatch } from "../apps/desktop/src/CoreDeliveryPlugin.js";
import { buildRfc822Mail } from "../apps/desktop/src/MailClient.js";
import { projectBinding, readProject } from "../apps/desktop/src/CoreSources.js";
import { hash, iso } from "../packages/context-loom/src/core/Contracts.js";
import {
  canonicalCalendarTimezone,
  normalizeAndValidateCc,
} from "../packages/context-loom/src/core/DeliveryPrimitives.js";
import { ActionJournal } from "../packages/context-loom/src/lite/ActionJournal.js";
import { liteCommand } from "../packages/context-loom/src/lite/LoomCommandSchema.js";
import { liteSchema } from "../packages/context-loom/src/lite/LoomLiteSchema.js";
import type { DeliveryReview } from "../packages/shared/src/LoomDelivery.js";
import type { CalendarFeedConfig } from "../packages/shared/src/OfficeConnectorTypes.js";
import type { PluginManifest } from "../packages/shared/src/PluginMarketplaceTypes.js";
import { isolatedRoot } from "./fixtures/CoreSamples.js";

test("Phase 4 Audit: workspace attachments block protected sensitive files, custom patterns, and hardlinks", async (t) => {
  const root = isolatedRoot(t);
  const dataDir = join(root, "data");
  mkdirSync(dataDir, { recursive: true });
  const project = {
    id: "proj-sec",
    name: "财务目录",
    path: join(root, "ws"),
    createdAt: new Date().toISOString(),
    lastOpenedAt: new Date().toISOString(),
  };
  mkdirSync(join(project.path, "payroll"), { recursive: true });
  writeFileSync(join(project.path, "quote.md"), "# 报价单\n正文正常。");
  writeFileSync(join(project.path, ".env"), "SECRET_KEY=super-secret");
  writeFileSync(join(project.path, "cert.pem"), "-----BEGIN PRIVATE KEY-----");
  writeFileSync(join(project.path, "payroll", "salaries.txt"), "Alice: 100000");
  writeFileSync(join(project.path, "orig.txt"), "shared inode");
  linkSync(join(project.path, "orig.txt"), join(project.path, "hardlink.txt"));

  const ws = await projectBinding(project, "work", dataDir, false);
  const db = new DatabaseSync(":memory:");
  db.exec(liteSchema);
  db.prepare(
    "INSERT INTO sources_cursor(source_id,category,domain,collection_state,access_tier,cursor_token,last_synced_at) VALUES(?,?,?,?,?,?,?)"
  ).run(
    ws.source,
    "workspace",
    "work",
    "active",
    "full",
    JSON.stringify({ fingerprint: ws.fingerprint, at: Date.now() }),
    Date.now()
  );

  const insertOrig = (id: string, locator: string, version: string) => {
    const now = Date.now();
    db.prepare(
      "INSERT INTO originals(original_id,source_id,domain,external_object,version_stamp,origin_class,channel_kind,locator,title,raw_text,metadata_json,occurred_at,observed_at,active) VALUES(?,?,?,?,?,'owner','human',?,?,?, '{}', ?, ?, 1)"
    ).run(id, ws.source, "work", locator, version, locator, locator, "x", now, now);
  };

  let quoteVersion = "";
  for await (const page of readProject(
    ws,
    project,
    new Date().toISOString(),
    new AbortController().signal,
    [],
    dataDir,
    false
  )) {
    for (const item of page.items) {
      if (item.locator === "quote.md") quoteVersion = item.version;
    }
  }
  assert.ok(quoteVersion, "quote.md should be indexed");

  insertOrig("orig-quote", "quote.md", quoteVersion);
  insertOrig("orig-env", ".env", hash("v-env"));
  insertOrig("orig-pem", "cert.pem", hash("v-pem"));
  insertOrig("orig-payroll", "payroll/salaries.txt", hash("v-pay"));
  insertOrig("orig-hardlink", "hardlink.txt", hash("v-hl"));

  const files = await listAttachableWorkspaceFilesFromDb({
    db,
    projects: [project],
    selectedProjectIds: [project.id],
    excludedRoot: dataDir,
    protectedFilePatterns: ["**/payroll/**"],
    domain: "work",
  });
  const locators = files.map((f) => f.locator);
  assert.deepEqual(locators, ["quote.md"], "Only safe non-hardlinked non-protected files may be listed");

  // Direct signedFile verification must also reject protected files even if locator was forged
  await assert.rejects(
    () =>
      signedFile(
        {
          project,
          binding: ws,
          excludedRoot: dataDir,
          office: false,
          protectedFilePatterns: ["**/payroll/**"],
        },
        {
          source: ws.source,
          object: "payroll/salaries.txt",
          locator: "payroll/salaries.txt",
          version: hash("v-pay"),
          when: iso(Date.now()),
        }
      ),
    /敏感文件安全策略保护/
  );
  await assert.rejects(
    () =>
      signedFile(
        { project, binding: ws, excludedRoot: dataDir, office: false },
        {
          source: ws.source,
          object: ".env",
          locator: ".env",
          version: hash("v-env"),
          when: iso(Date.now()),
        }
      ),
    /敏感文件安全策略保护/
  );
});

test("Phase 4 Audit: RFC 5322 folds long Cc/To headers under 998 octets and normalizeAndValidateCc enforces limits", () => {
  const longCcs = Array.from(
    { length: 10 },
    (_, i) => `very.long.department.recipient.number.${i}@subdomain.enterprise-example.com`
  );
  const built = buildRfc822Mail({
    from: "sender@example.com",
    to: "primary@example.com",
    cc: longCcs.join(", "),
    subject: "Long Cc Test",
    body: "Hello team",
  });
  const lines = built.rawMessage.split("\r\n");
  assert.ok(
    lines.every((line) => Buffer.byteLength(line, "utf8") < 998),
    "Every RFC 5322 line must be < 998 octets"
  );
  assert.ok(built.rawMessage.includes(",\r\n "), "Long Cc header must fold across continuation lines");

  const normalized = normalizeAndValidateCc(["Alice@Example.com", "alice@example.com", "bob@example.com"], {
    from: "me@example.com",
    to: ["lead@example.com"],
  });
  assert.deepEqual(normalized, ["Alice@Example.com", "bob@example.com"]);
  assert.throws(
    () => normalizeAndValidateCc(["me@example.com"], { from: "me@example.com", to: ["lead@example.com"] }),
    /发件账号相同/
  );
  assert.throws(
    () => normalizeAndValidateCc(["LEAD@example.com"], { from: "me@example.com", to: ["lead@example.com"] }),
    /主收件人重复/
  );
});

test("Phase 4 Audit: Calendar write preflight rejects before permit(), allDay hashes local dates, and local_only citations keep verify working", async (t) => {
  const root = isolatedRoot(t);
  const feed: CalendarFeedConfig = {
    id: "cal-mac-1",
    name: "个人工作",
    sourceKind: "macos_calendar",
    location: "个人工作",
    calendarIdentifier: "EK-UUID-001",
    sourceTitle: "iCloud",
    allowsWrite: true,
    enabled: true,
    domainScope: "work",
  };
  const binding = calendarBinding(feed, "details");

  // 1) Preflight readonly refusal MUST NOT burn permit() or return "unknown"
  let permitCalls = 0;
  const readonlyRunner: MacJxaRunner = async (script) => {
    if (script === eventKitPreflight) return "readonly";
    throw new Error("Writer should never run when preflight returns readonly");
  };
  const rejectedOut = await submitMacCalendarWrite({
    feed,
    binding,
    target: {
      feedId: feed.id,
      calendarIdentifier: feed.calendarIdentifier!,
      calendarTitle: feed.name,
      sourceTitle: "iCloud",
      title: "只读测试",
      startIso: "2026-12-23T02:00:00.000Z",
      endIso: "2026-12-23T03:00:00.000Z",
      timezone: "Asia/Shanghai",
    },
    ticket: "00000000-0000-4000-8000-000000000101",
    expectedOutput: hash("unused"),
    permit: async () => {
      permitCalls += 1;
    },
    signal: new AbortController().signal,
    runner: readonlyRunner,
  });
  assert.equal(permitCalls, 0, "Preflight refusal must fail BEFORE calling permit()");
  assert.equal(rejectedOut.status, "rejected", "Pre-save refusal must return rejected, never unknown");

  // 2) All-day event output hash matches EventKit inclusive local date range & canonicalizes Etc/UTC
  assert.equal(canonicalCalendarTimezone("Etc/UTC"), "UTC");
  assert.equal(canonicalCalendarTimezone("GMT"), "UTC");
  const expectedAllDayHash = calendarEventOutputHash(
    binding.source,
    "国庆放假",
    "2026-10-01T00:00:00.000Z",
    "2026-10-02T00:00:00.000Z",
    true,
    "Etc/UTC",
    ""
  );
  const readbackAllDayHash = calendarEventOutputHash(
    binding.source,
    "国庆放假",
    "2026-10-01T00:00:00.000Z",
    "2026-10-01T23:59:59.000Z",
    true,
    "UTC",
    ""
  );
  assert.equal(
    readbackAllDayHash,
    expectedAllDayHash,
    "All-day exclusive midnight and inclusive 23:59:59 must hash identically"
  );

  // 3) ActionJournal persists calendarTimezone and allows local_only supporting citations on deliveryVerify
  const history = new DatabaseSync(":memory:");
  history.exec(liteSchema);
  history
    .prepare(
      "INSERT INTO sources_cursor(source_id,category,domain,collection_state,access_tier,cursor_token,last_synced_at) VALUES(?,?,?,?,?,?,?)"
    )
    .run(binding.source, "calendar", "work", "active", "full", "{}", Date.now());
  history
    .prepare(
      "INSERT INTO sources_cursor(source_id,category,domain,collection_state,access_tier,cursor_token,last_synced_at) VALUES(?,?,?,?,?,?,?)"
    )
    .run("cal:local-busy", "calendar", "work", "active", "local_only", "{}", Date.now());

  const journal = new ActionJournal(root, history);
  t.after(() => journal.close());
  const now = Date.now();
  const calRoute = hash("route-cal");
  const mat = {
    item: { id: "card-1", proposal: "ev-1", revision: 1 },
    kind: "draft" as const,
    channel: "calendar_write" as const,
    title: "日程",
    target: "个人工作",
    from: "iCloud",
    subject: "国庆放假",
    body: "日程：国庆放假",
    risk: "",
    source: binding.source,
    origin: "turn-1",
    grant: 1,
    action: hash("act-1"),
    seal: hash("seal-1"),
    output: expectedAllDayHash,
    destination: hash("dest-1"),
    refs: [{ source: "cal:local-busy", object: "o1", version: "v1", locator: "loc", when: iso(now) }],
    calendarWrite: {
      feedId: feed.id,
      calendarIdentifier: feed.calendarIdentifier!,
      calendarTitle: feed.name,
      sourceTitle: "iCloud",
      title: "国庆放假",
      startIso: "2026-10-01T00:00:00.000Z",
      endIso: "2026-10-02T00:00:00.000Z",
      allDay: true,
      timezone: "Asia/Shanghai",
    },
  };
  const authRes = journal.handle(
    {
      op: "authorize",
      item: mat.item,
      seal: mat.seal,
      route: calRoute,
      window: { notBefore: iso(now), expiresAt: iso(now + 60_000) },
    },
    () => mat
  );
  const ticket = authRes.receipt!.ticket;
  const claimed = journal.handle({ op: "claim", ticket, seal: mat.seal, route: calRoute }, () => mat);
  journal.handle({ op: "permit", ticket, nonce: claimed.nonce!, seal: mat.seal, route: calRoute }, () => mat);
  journal.handle(
    {
      op: "finish",
      ticket,
      nonce: claimed.nonce!,
      status: "accepted",
      result: expectedAllDayHash,
      calendarEventId: "EK-1",
    },
    () => mat
  );
  const ver = journal.handle({ op: "verification", ticket }, () => mat).verification!;
  assert.equal(ver.calendar, true);
  assert.equal(ver.calendarTimezone, "Asia/Shanghai");

  // 4) Real Darwin JXA preflight syntax smoke (read-only, nonexistent UUID -> never mutates any calendar)
  if (process.platform === "darwin") {
    const { stdout } = await promisify(execFile)(
      "/usr/bin/osascript",
      [
        "-l",
        "JavaScript",
        "-e",
        eventKitPreflight,
        JSON.stringify({
          calendarIdentifier: "__VELOOM_NONEXISTENT_CALENDAR_UUID__",
          startMs: now,
          endMs: now + 3600_000,
        }),
      ],
      { env: {}, timeout: 8000 }
    );
    const out = stdout.trim();
    assert.ok(
      out === "permission" || out === "missing",
      `Read-only EventKit preflight on macOS should return 'permission' or 'missing', got: ${out}`
    );
  }
});

test("Phase 4 Audit: CLI dispatch validates params pre-confirm, checks live authProbe pre-permit, and shows group/identity/origin in confirm copy", async (t) => {
  const root = isolatedRoot(t);
  const binDir = join(root, "bin");
  mkdirSync(binDir, { recursive: true });
  const fakeCli = join(binDir, "feishu-cli");
  writeFileSync(
    fakeCli,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes("auth") && args.includes("status")) {
  console.log(JSON.stringify({ authenticated: true, accountId: "bob@other-org" }));
  process.exit(0);
}
console.log(JSON.stringify({ data: { message_id: "msg_1" } }));
`,
    "utf8"
  );
  chmodSync(fakeCli, 0o755);

  const plugin: PluginManifest = {
    id: "veloom.connector.feishu",
    name: "飞书连接器",
    version: "0.2.0",
    description: "",
    category: "connector",
    enabled: true,
    bundled: false,
    path: join(root, "plugin.json"),
    skillsCount: 0,
    mcpServersCount: 0,
    settings: { cliCommand: fakeCli },
    cli: {
      command: "feishu-cli",
      authProbe: {
        statusArgs: ["auth", "status", "--format", "json"],
        authenticatedPath: "authenticated",
      },
    },
    dispatchActions: [
      {
        actionName: "send_group_message",
        label: "发送飞书群消息",
        params: [
          { name: "chatId", type: "string", required: true, pattern: "^oc_[A-Za-z0-9]+$" },
          { name: "text", type: "string", required: true, maxLength: 1000 },
        ],
        draftParam: "text",
        argsTemplate: ["im", "+messages-send", "--chat-id", "{{chatId}}", "--text", "{{text}}"],
        receiptPath: "data.message_id",
      },
    ],
  };

  // Missing required chatId fails in cliDispatchRoute BEFORE confirmation
  assert.throws(
    () =>
      cliDispatchRoute(plugin, "send_group_message", {
        params: {},
        draftText: "你好",
        account: "alice@corp",
      }),
    /缺少必填参数/
  );

  // Live authProbe mismatch fails BEFORE permit()
  let permitCount = 0;
  const out = await submitCliPluginDispatch(
    {
      plugin,
      actionName: "send_group_message",
      params: { chatId: "oc_12345" },
      draftText: "测试消息",
      dataDir: root,
      expectedAccount: "alice@corp",
    },
    async () => {
      permitCount += 1;
    },
    new AbortController().signal
  );
  assert.equal(permitCount, 0, "Account mismatch in authProbe must abort BEFORE calling permit()");
  assert.equal(out.status, "rejected");

  // Confirmation copy includes chatId, identityKind, and originSnippet
  const review: DeliveryReview = {
    reviewId: "00000000-0000-4000-8000-000000000201",
    item: { id: "card-1", proposal: "draft-1", revision: 1 },
    kind: "draft",
    channel: "plugin_cli",
    pluginActionLabel: "发送飞书群消息",
    pluginTargetMeta: {
      chatId: "oc_12345",
      groupName: "研发同步群",
      identityKind: "bot",
      originSnippet: "请同步本周发布计划",
    },
    title: "群回复",
    from: "飞书 · alice@corp",
    target: "研发同步群",
    subject: "发布计划同步",
    body: "本周五 18:00 发布。",
    risk: "",
    expiresAt: iso(Date.now() + 300_000),
  };
  const copy = formatConfirmationFields([review], {}, "zh-CN").join("\n");
  assert.match(copy, /oc_12345/);
  assert.match(copy, /机器人身份/);
  assert.match(copy, /请同步本周发布计划/);

  // liteCommand edit supports both targetCalendarId and taskMeta
  assert.equal(
    liteCommand.safeParse({
      op: "edit",
      cardId: "card-1",
      productId: "ev-1",
      revision: 1,
      bodyText: "备注",
      targetCalendarId: "cal-mac-1",
    }).success,
    true
  );
  assert.equal(
    liteCommand.safeParse({
      op: "edit",
      cardId: "card-1",
      productId: "task-1",
      revision: 1,
      bodyText: "跟进供应商合同",
      taskMeta: { assignee: "ou_123", dueAt: "2026-12-30", tasklist: "采购清单" },
    }).success,
    true
  );
});
