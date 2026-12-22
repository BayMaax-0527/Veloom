import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { openCli, prepareCli } from "../apps/desktop/src/CoreConnectorCli.js";
import { Session } from "../apps/desktop/src/CoreConnectorSession.js";
import { DEFAULT_IPC_ARGS_SCHEMAS } from "../apps/desktop/src/IpcSchemas.js";
import { testMailConnection } from "../apps/desktop/src/MailClient.js";
import { buildDeclarativeSenseArgv } from "../apps/desktop/src/PluginCliAuth.js";
import { extractOptionProbeItems, probePluginSettingOptions } from "../apps/desktop/src/PluginOptionProbe.js";
import { ConfigStore } from "../packages/config-store/src/Store.js";
import { buildCalendarIcs } from "../packages/shared/src/CalendarIcsBuilder.js";
import { serializeMultiSelectSetting } from "../packages/shared/src/PluginMarketplaceTypes.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import { redactSensitiveLogText, redactStructuredMeta } from "../packages/shared/src/StructuredLogger.js";

function listenServer(onSocket: (socket: import("node:net").Socket) => void) {
  const server = createServer(onSocket);
  return new Promise<{ server: import("node:net").Server; port: number }>((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      resolvePromise({ server, port: (server.address() as AddressInfo).port });
    });
  });
}

test("Phase 3 Audit: IMAP '+' and SMTP '334' XOAUTH2 SASL error continuations fail immediately without hanging", async () => {
  const imapSteps: string[] = [];
  const imap = await listenServer((socket) => {
    socket.write("* OK Fake IMAP ready\r\n");
    let buf = "";
    let awaitingContinuation = false;
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      while (buf.includes("\r\n")) {
        const idx = buf.indexOf("\r\n");
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        imapSteps.push(line);
        if (awaitingContinuation) {
          awaitingContinuation = false;
          socket.write("T01 NO Invalid XOAUTH2 token\r\n");
        } else if (line.includes("AUTHENTICATE XOAUTH2")) {
          awaitingContinuation = true;
          socket.write("+ eyJzdGF0dXMiOiI0MDEiLCJzY2hlbWVzIjoiQmVhcmVyIn0=\r\n");
        }
      }
    });
  });

  try {
    const started = Date.now();
    const res = await testMailConnection({
      id: "m-imap-err",
      name: "Fake IMAP",
      preset: "gmail",
      email: "alice@example.com",
      imapHost: "127.0.0.1",
      imapPort: imap.port,
      imapTls: false,
      smtpHost: "",
      smtpPort: 2525,
      smtpTls: false,
      username: "alice@example.com",
      authType: "xoauth2",
      oauthProvider: "google",
      oauthAccessToken: "expired-token",
      hasPassword: true,
      enabled: true,
      domainScope: "work",
    });
    assert.equal(res.ok, false);
    assert.ok(Date.now() - started < 4000, "IMAP XOAUTH2 error continuation must not hang");
    assert.match(res.error ?? "", /IMAP|OAuth|XOAUTH2/);
    assert.ok(imapSteps.includes(""), "Client must send empty CRLF after IMAP '+' error continuation");
  } finally {
    imap.server.close();
  }

  // Now test IMAP OK + SMTP 334 XOAUTH2 error continuation with tenant SMTP AUTH disabled
  const imapOk = await listenServer((socket) => {
    socket.write("* OK IMAP ready\r\n");
    let buf = "";
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      while (buf.includes("\r\n")) {
        const idx = buf.indexOf("\r\n");
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const tag = line.split(" ")[0] ?? "T01";
        if (line.includes("AUTHENTICATE XOAUTH2")) {
          socket.write(`${tag} OK AUTHENTICATE completed\r\n`);
        } else if (line.includes("SELECT INBOX")) {
          socket.write("* 3 EXISTS\r\n");
          socket.write(`${tag} OK SELECT completed\r\n`);
        } else if (line.includes("LIST")) {
          socket.write('* LIST (\\HasNoChildren) "/" "INBOX"\r\n');
          socket.write(`${tag} OK LIST completed\r\n`);
        } else if (line.includes("LOGOUT")) {
          socket.write("* BYE\r\n");
          socket.write(`${tag} OK LOGOUT\r\n`);
          socket.end();
        }
      }
    });
  });

  const smtpSteps: string[] = [];
  const smtpRestrict = await listenServer((socket) => {
    socket.write("220 fake-smtp ready\r\n");
    let buf = "";
    let awaitingEmpty = false;
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      while (buf.includes("\r\n")) {
        const idx = buf.indexOf("\r\n");
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        smtpSteps.push(line);
        if (awaitingEmpty) {
          awaitingEmpty = false;
          socket.write(
            "535 5.7.139 Authentication unsuccessful, SmtpClientAuthentication is disabled for the Tenant.\r\n"
          );
        } else if (line.startsWith("EHLO")) {
          socket.write("250-fake-smtp\r\n250 AUTH XOAUTH2\r\n");
        } else if (line.startsWith("AUTH XOAUTH2")) {
          awaitingEmpty = true;
          socket.write("334 eyJzdGF0dXMiOiI0MDEifQ==\r\n");
        } else if (line.startsWith("QUIT")) {
          socket.write("221 bye\r\n");
          socket.end();
        }
      }
    });
  });

  try {
    const started = Date.now();
    const res = await testMailConnection({
      id: "m-smtp-334",
      name: "Fake Outlook",
      preset: "outlook",
      email: "bob@contoso.com",
      imapHost: "127.0.0.1",
      imapPort: imapOk.port,
      imapTls: false,
      smtpHost: "127.0.0.1",
      smtpPort: smtpRestrict.port,
      smtpTls: false,
      username: "bob@contoso.com",
      authType: "xoauth2",
      oauthProvider: "microsoft",
      oauthAccessToken: "valid-imap-token",
      hasPassword: true,
      enabled: true,
      domainScope: "work",
    });
    assert.equal(res.ok, true, "IMAP succeeds while SMTP restriction degrades gracefully");
    assert.ok(Date.now() - started < 4000, "SMTP 334 continuation must not hang");
    assert.equal(res.capabilities?.inbox, true);
    assert.equal(res.capabilities?.smtp, false);
    assert.match(res.capabilities?.smtpRestrictedReason ?? "", /SMTP|只读/);
    assert.ok(smtpSteps.includes(""), "Client must send empty CRLF after SMTP 334 challenge");
  } finally {
    imapOk.server.close();
    smtpRestrict.server.close();
  }
});

test("Phase 3 Audit: PluginOptionProbe supports --query substitution, numeric nextCursor/hasMore=false, and Feishu identityKind", () => {
  const argvWithQuery = buildDeclarativeSenseArgv(
    ["chat", "+list", "--query", "{{query}}", "--page-token", "{{cursor}}"],
    { settings: {}, query: "研发", cursor: "p2" }
  );
  assert.deepEqual(argvWithQuery, ["chat", "+list", "--query", "研发", "--page-token", "p2"]);

  const argvEmptyQuery = buildDeclarativeSenseArgv(
    ["chat", "+list", "--query", "{{query}}", "--page-token", "{{cursor}}"],
    { settings: {} }
  );
  assert.deepEqual(argvEmptyQuery, ["chat", "+list"]);

  const parsedStopped = extractOptionProbeItems(
    JSON.stringify({
      hasMore: false,
      nextCursor: 0,
      items: [
        { chat_id: "oc_1", name: "产品研发群", owner_id_type: "open_id" },
        { chat_id: "oc_2", name: "机器人播报群", owner_id_type: "app_id" },
      ],
    }),
    {
      argsTemplate: ["im", "+chat-list"],
      itemsPath: "items",
      valuePath: "chat_id",
      labelPath: "name",
      identityKindPath: "owner_id_type",
      cursorPath: "nextCursor",
    }
  );
  assert.equal(parsedStopped.nextCursor, null, "hasMore=false must suppress nextCursor even if 0");
  assert.equal(parsedStopped.items[0]?.identityKind, "user");
  assert.equal(parsedStopped.items[1]?.identityKind, "bot");

  const parsedMore = extractOptionProbeItems(
    JSON.stringify({
      hasMore: true,
      nextCursor: 42,
      items: [{ chat_id: "oc_3", name: "测试群" }],
    }),
    {
      argsTemplate: ["im", "+chat-list"],
      itemsPath: "items",
      valuePath: "chat_id",
      labelPath: "name",
      cursorPath: "nextCursor",
    }
  );
  assert.equal(parsedMore.nextCursor, "42", "Positive integer nextCursor must stringify cleanly");
});

test("Phase 3 Audit: StorePlugins backfills template-owned fields on upgrade while preserving user settings", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "veloom-phase3-upgrade-"));
  t.after(async () => {
    await moveToSystemTrash(root).catch(() => {});
  });
  const bundledDir = resolve("plugins");
  const userDingtalkDir = join(root, "plugins", "veloom.connector.dingtalk");
  await mkdir(userDingtalkDir, { recursive: true });
  await writeFile(
    join(userDingtalkDir, "plugin.json"),
    JSON.stringify(
      {
        id: "veloom.connector.dingtalk",
        name: "钉钉连接器",
        version: "0.9.0",
        description: "legacy",
        category: "connector",
        cli: { command: "dws" },
        settingsSchema: [{ key: "defaultGroupId", label: "旧群 ID", kind: "text" }],
        senseSources: [],
      },
      null,
      2
    ),
    "utf8"
  );
  await writeFile(
    join(root, "plugins.state.json"),
    JSON.stringify({
      enabled: { "veloom.connector.dingtalk": true },
      settings: { "veloom.connector.dingtalk": { defaultGroupId: "cid_legacy_1" } },
    }),
    "utf8"
  );

  const store = new ConfigStore(root, bundledDir);
  const plugins = await store.listPlugins();
  const dt = plugins.find((p) => p.id === "veloom.connector.dingtalk");
  assert.ok(dt, "DingTalk plugin should load");
  assert.ok(
    dt.settingsSchema?.some((f) => f.key === "selectedGroups" && f.kind === "multi_select"),
    "Template upgrade must backfill selectedGroups multi_select schema"
  );
  assert.ok((dt.senseSources?.length ?? 0) > 0, "Template upgrade must backfill senseSources");
  assert.equal(
    dt.settings?.defaultGroupId,
    "cid_legacy_1",
    "Template upgrade must preserve user's existing plugin settings"
  );
});

test("Phase 3 Audit: CoreConnectorCli isolates multi-account selectedGroups in openCli and preserves legacy defaultGroupId", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "veloom-phase3-cli-iso-"));
  t.after(async () => {
    await moveToSystemTrash(root).catch(() => {});
  });
  const binDir = join(root, "bin");
  await mkdir(binDir, { recursive: true });
  const fakeDws = join(binDir, "dws");
  await writeFile(
    fakeDws,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("1.0.70"); process.exit(0); }
if (args.includes("auth") && args.includes("status")) {
  console.log(JSON.stringify({ authenticated: true, user: { name: "alice", unionId: "u-a" } }));
  process.exit(0);
}
if (args.includes("profile") && args.includes("list")) {
  console.log(JSON.stringify({ profiles: [{ profile: "corp-a", current: true }] }));
  process.exit(0);
}
if (args.includes("chat") && (args.includes("+chat-list") || args.includes("+chat-search"))) {
  const qIdx = args.indexOf("--query");
  const qVal = qIdx >= 0 ? args[qIdx + 1] : "";
  if (args.includes("+chat-search") && qVal !== "研发") {
    console.log(JSON.stringify({ chats: [] }));
    process.exit(0);
  }
  console.log(JSON.stringify({ chats: [{ openConversationId: "cid_a1", title: "A公司研发群", corpName: "总部" }] }));
  process.exit(0);
}
console.log(JSON.stringify({ items: [] }));
`,
    "utf8"
  );
  await chmod(fakeDws, 0o755);

  const bundledDir = resolve("plugins");
  const dingtalkTpl = JSON.parse(
    await readFile(join(bundledDir, "templates", "dingtalk", "plugin.json"), "utf8")
  ) as Record<string, unknown>;
  const userDir = join(root, "plugins", "veloom.connector.dingtalk");
  await mkdir(userDir, { recursive: true });
  await writeFile(join(userDir, "plugin.json"), JSON.stringify(dingtalkTpl, null, 2), "utf8");

  const selected = serializeMultiSelectSetting([
    { id: "cid_a1", label: "A公司研发群", account: "corp-a" },
    { id: "cid_b1", label: "B公司机密群", account: "corp-b" },
  ]);
  await writeFile(
    join(root, "plugins.state.json"),
    JSON.stringify({
      enabled: { "veloom.connector.dingtalk": true },
      settings: {
        "veloom.connector.dingtalk": {
          cliCommand: fakeDws,
          profile: "corp-a",
          selectedGroups: selected,
          defaultGroupId: "cid_legacy_keep",
        },
      },
    }),
    "utf8"
  );

  const store = new ConfigStore(root, bundledDir);
  const plugins = await store.listPlugins();
  const dt = plugins.find((p) => p.id === "veloom.connector.dingtalk")!;
  const host = {
    dataDir: root,
    bundledPluginsDir: bundledDir,
    configStore: store as never,
    extensionConnections: undefined as never,
  };
  const prepared = await prepareCli(
    host,
    { instance: `cli:${"a".repeat(32)}`, label: dt.name, kind: "cli" },
    dt
  );
  const specIds = prepared.specs.map((s) => s.senseId);
  assert.ok(specIds.includes("group_messages::cid_a1"), "Should include corp-a group");
  assert.ok(specIds.includes("group_messages::cid_b1"), "Should include corp-b group in prepared specs");
  assert.ok(specIds.includes("group_messages"), "Should preserve legacy defaultGroupId when not duplicated");

  const session = new Session(AbortSignal.timeout(8000));
  const capabilities = await openCli(prepared, session);
  const openedTools = capabilities.map((cap) => cap.option.grant?.tool ?? "");
  assert.ok(openedTools.includes("group_messages::cid_a1"), "Authenticated corp-a must open its own group");
  assert.ok(
    !openedTools.includes("group_messages::cid_b1"),
    "Authenticated corp-a must NOT open corp-b's group"
  );

  const probe = await probePluginSettingOptions({
    host,
    plugin: dt,
    request: { pluginId: dt.id, settingKey: "selectedGroups", profile: "corp-a", query: "研发" },
  });
  assert.equal(probe.ok, true);
  assert.equal(probe.items.length, 1);
  assert.equal(probe.items[0]?.value, "cid_a1");
});

test("Phase 3 Audit: CalendarIcsBuilder handles endIsExclusive, UTC 'Z', and non-UTC VTIMEZONE", () => {
  const exclusiveAllDay = buildCalendarIcs({
    uidSeed: "evt-excl-1",
    title: "单日全天",
    startIso: "2026-10-01T00:00:00.000Z",
    endIso: "2026-10-02T00:00:00.000Z",
    allDay: true,
    endIsExclusive: true,
    timezone: "UTC",
  });
  assert.ok(exclusiveAllDay.ics.includes("DTSTART;VALUE=DATE:20261001\r\n"));
  assert.ok(
    exclusiveAllDay.ics.includes("DTEND;VALUE=DATE:20261002\r\n"),
    "endIsExclusive=true must not double-increment DTEND"
  );

  const utcTimed = buildCalendarIcs({
    uidSeed: "evt-utc-1",
    title: "UTC Sync",
    startIso: "2026-07-15T14:30:00.000Z",
    endIso: "2026-07-15T15:30:00.000Z",
    timezone: "UTC",
  });
  assert.ok(utcTimed.ics.includes("DTSTART:20260715T143000Z\r\n"));
  assert.ok(!utcTimed.ics.includes("TZID=UTC"));

  const zonedTimed = buildCalendarIcs({
    uidSeed: "evt-shanghai-1",
    title: "Shanghai Sync",
    startIso: "2026-07-15T14:30:00.000Z",
    endIso: "2026-07-15T15:30:00.000Z",
    timezone: "Asia/Shanghai",
  });
  assert.ok(zonedTimed.ics.includes("BEGIN:VTIMEZONE\r\n"));
  assert.ok(zonedTimed.ics.includes("TZID:Asia/Shanghai\r\n"));
  assert.ok(zonedTimed.ics.includes("TZOFFSETTO:+0800\r\n"));
  assert.ok(zonedTimed.ics.includes("END:VTIMEZONE\r\n"));
});

test("Phase 3 Audit: StructuredLogger redacts OAuth tokens/codes/verifiers and IPC schemas stay strict", () => {
  const sample =
    "AUTH XOAUTH2 dXNlcj1hQGIuY29tAWF1dGg9QmVhcmVyIHNlY3JldAEB http://127.0.0.1:9999/cb?code=4/0AxyzSecret&state=s1 code_verifier=ver_secret_123 refresh_token=rt_secret_456";
  const redacted = redactSensitiveLogText(sample);
  assert.ok(!redacted.includes("dXNlcj1h"));
  assert.ok(!redacted.includes("4/0AxyzSecret"));
  assert.ok(!redacted.includes("ver_secret_123"));
  assert.ok(!redacted.includes("rt_secret_456"));

  const objRedacted = redactStructuredMeta({
    oauthAccessToken: "at-secret",
    oauthRefreshToken: "rt-secret",
    encryptedOauthAccessToken: "enc-secret",
    ok: true,
  }) as Record<string, unknown>;
  assert.equal(objRedacted.oauthAccessToken, "[REDACTED]");
  assert.equal(objRedacted.oauthRefreshToken, "[REDACTED]");
  assert.equal(objRedacted.encryptedOauthAccessToken, "[REDACTED]");
  assert.equal(objRedacted.ok, true);

  // Strict IPC validation blocks forged renderer OAuth token fields
  const mailSchema = DEFAULT_IPC_ARGS_SCHEMAS["veloom:ext:upsertMailAccount"]!;
  const forged = mailSchema.safeParse([
    {
      name: "Work",
      preset: "gmail",
      email: "a@example.com",
      imapHost: "imap.gmail.com",
      imapPort: 993,
      imapTls: true,
      smtpHost: "smtp.gmail.com",
      smtpPort: 465,
      smtpTls: true,
      username: "a@example.com",
      enabled: true,
      oauthAccessToken: "forged-token",
    },
  ]);
  assert.equal(forged.success, false, "Renderer must not inject oauthAccessToken via upsertMailAccount");

  const permSchema = DEFAULT_IPC_ARGS_SCHEMAS["veloom:cua:openPermissionSettings"]!;
  assert.equal(permSchema.safeParse(["calendars"]).success, true);
});
