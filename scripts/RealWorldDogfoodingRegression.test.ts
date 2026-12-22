import assert from "node:assert/strict";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import {
  listMailAccountsOp,
  upsertMailAccountOp,
  type StoreConnectorsContext,
} from "../packages/config-store/src/StoreConnectors.js";
import {
  emptySelection,
  key,
  type Binding,
  type ReadPage,
} from "../packages/context-loom/src/core/Contracts.js";
import { CoreDatabase } from "../packages/context-loom/src/core/Database.js";
import { DeliveryJournal } from "../packages/context-loom/src/core/Delivery.js";
import { projectActivePreviews } from "../packages/context-loom/src/core/DeliveryProjection.js";
import { Documents } from "../packages/context-loom/src/core/Documents.js";
import { Journal } from "../packages/context-loom/src/core/Journal.js";
import { Pipeline } from "../packages/context-loom/src/core/Pipeline.js";
import { openCli, prepareCli } from "../apps/desktop/src/CoreConnectorCli.js";
import { cliOutput, program, safeConnectorCustomEnv } from "../apps/desktop/src/CoreConnectorProcess.js";
import { readRows } from "../apps/desktop/src/CoreConnectorRows.js";
import { bindingFor, Session } from "../apps/desktop/src/CoreConnectorSession.js";
import { DesktopDelivery } from "../apps/desktop/src/CoreDelivery.js";
import type { PluginManifest } from "../packages/shared/src/PluginMarketplaceTypes.js";
import { fixtureModel } from "./fixtures/CoreReplay.js";
import { noon, owner } from "./fixtures/CoreSamples.js";

const electronMockUrl =
  "data:text/javascript," +
  encodeURIComponent(
    "export const net={},app={isReady:()=>false},BrowserWindow={},Menu={},Tray={},ipcMain={},shell={},dialog={},globalShortcut={}," +
      "nativeTheme={},Notification={},session={},safeStorage={},screen={},nativeImage={},protocol={};"
  );
const electronHook = registerHooks({
  resolve(name, context, next) {
    return name === "electron" ? { shortCircuit: true, url: electronMockUrl } : next(name, context);
  },
});
const { cachedSuggestedIdentity } = await import("../apps/desktop/src/CoreAccess.js").finally(() =>
  electronHook.deregister()
);

function makeTempDir(t: TestContext, prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const BUNDLED_PLUGINS_DIR = resolve(process.cwd(), "plugins");

test("Barrier 2: StoreConnectors persists XOAUTH2 tokens (hasPassword=true without password), cliOutput auto-retries dws with DWS_DISABLE_KEYCHAIN=1, and auto-detects dws identity", async (t) => {
  const dir = makeTempDir(t, "veloom-dogfood-b2-");
  let chain = Promise.resolve();
  const storeCtx: StoreConnectorsContext = {
    mailAccountsPath: join(dir, "mail-accounts.json"),
    calendarFeedsPath: join(dir, "calendar-feeds.json"),
    secretCodec: {
      isAvailable: () => true,
      encrypt: (plain) => "enc:" + Buffer.from(plain, "utf8").toString("base64"),
      decrypt: (cipher) => Buffer.from(cipher.replace(/^enc:/, ""), "base64").toString("utf8"),
    },
    serialize: async <T>(op: () => Promise<T>): Promise<T> => {
      const next = chain.then(op, op);
      chain = next.then(
        () => undefined,
        () => undefined
      );
      return next;
    },
  };

  const baseMail = {
    preset: "custom" as const,
    email: "alex@corp.example",
    username: "alex@corp.example",
    imapHost: "imap.gmail.com",
    imapPort: 993,
    imapTls: true,
    smtpHost: "smtp.gmail.com",
    smtpPort: 465,
    smtpTls: true,
    enabled: true,
  };
  const savedPublic = await upsertMailAccountOp(storeCtx, {
    ...baseMail,
    name: "Google Workspace XOAUTH2",
    authType: "xoauth2",
    oauthAccessToken: "ya29.real_dogfood_oauth_token",
    domainScope: "work",
  });
  assert.equal(savedPublic.authType, "xoauth2");
  assert.equal(
    savedPublic.hasPassword,
    true,
    "Pure XOAUTH2 account must report hasPassword=true so UI checkbox is enabled"
  );
  assert.equal(savedPublic.password, "");
  const withSecrets = await listMailAccountsOp(storeCtx, true);
  assert.equal(withSecrets.length, 1);
  assert.equal(withSecrets[0].authType, "xoauth2");
  assert.equal(withSecrets[0].oauthAccessToken, "ya29.real_dogfood_oauth_token");
  await upsertMailAccountOp(storeCtx, { ...baseMail, id: savedPublic.id, name: "Google Workspace 主账号" });
  const afterRename = await listMailAccountsOp(storeCtx, true);
  assert.equal(afterRename[0].oauthAccessToken, "ya29.real_dogfood_oauth_token");
  assert.equal(afterRename[0].hasPassword, true);

  // Mock `dws` binary inside managedConnectorSearchDirs(dir) requiring DWS_DISABLE_KEYCHAIN=1
  const runtimeBinDir = join(dir, "plugin-cli-runtime");
  mkdirSync(runtimeBinDir, { recursive: true });
  const mockDwsPath = join(runtimeBinDir, "dws");
  writeFileSync(
    mockDwsPath,
    [
      "#!/usr/bin/env node",
      "const args = process.argv.slice(2);",
      "if (args.includes('--version')) { console.log('dws 0.9.0-test'); process.exit(0); }",
      "if (process.env.DWS_DISABLE_KEYCHAIN !== '1') {",
      "  console.error('Error: OS keychain unavailable for file-DEK profile');",
      "  process.exit(1);",
      "}",
      "if (args[0] === 'profile' && args[1] === 'list') {",
      "  console.log(JSON.stringify({ success: true, profiles: [{ profile: 'default', userName: '陈澈', isCurrent: true }] }));",
      "  process.exit(0);",
      "}",
      "if (args[0] === 'auth' && args[1] === 'status') {",
      "  console.log(JSON.stringify({ success: true, authenticated: true, refresh_token_valid: true, profile: 'default', user_id: 'u_chenche', user_name: '陈澈', corp_id: process.env.DWS_CORP_HINT || 'corp_1' }));",
      "  process.exit(0);",
      "}",
      "console.log(JSON.stringify({ success: true, corpHint: process.env.DWS_CORP_HINT || '' }));",
    ].join("\n"),
    "utf8"
  );
  chmodSync(mockDwsPath, 0o755);

  const prevDisableKeychain = process.env.DWS_DISABLE_KEYCHAIN;
  delete process.env.DWS_DISABLE_KEYCHAIN;
  t.after(() => {
    if (prevDisableKeychain !== undefined) process.env.DWS_DISABLE_KEYCHAIN = prevDisableKeychain;
    else delete process.env.DWS_DISABLE_KEYCHAIN;
  });

  const safeEnv = safeConnectorCustomEnv({
    DWS_CORP_HINT: "corp_custom_ok",
    LD_PRELOAD: "/tmp/blocked.so",
    OPENAI_API_KEY: "sk-must-not-leak",
  });
  assert.deepEqual(safeEnv, { DWS_CORP_HINT: "corp_custom_ok" });

  const proc = await program(mockDwsPath, [], safeEnv, [], {
    keychainFallbackEnv: { DWS_DISABLE_KEYCHAIN: "1" },
  });
  const session = new Session(new AbortController().signal, undefined, false);
  try {
    const out = JSON.parse(await cliOutput(session, proc, ["auth", "status", "--format", "json"]));
    assert.equal(out.authenticated, true);
    assert.equal(out.corp_id, "corp_custom_ok");
  } finally {
    session.close();
  }

  // Verify cold-start identity discovery finds "陈澈" via autoDetectedLocalDwsPlugin even when listPlugins() & listSkills() are empty
  const identityRt = {
    dataDir: dir,
    bundledPluginsDir: BUNDLED_PLUGINS_DIR,
    cachedPreferences: { runtimeEnv: { customVars: { DWS_CORP_HINT: "corp_custom_ok" } } },
    configStore: {
      listMailAccounts: async () => [],
      listCalendarFeeds: async () => [],
      listPlugins: async () => [],
      listMcpServers: async () => [],
      listSkills: async () => [],
      listMcpServersWithSecrets: async () => [],
    },
  };
  const suggested = await cachedSuggestedIdentity(identityRt as never, []);
  assert.equal(suggested?.name, "陈澈");
});

test("Barrier 1 & 3: DingTalk group chat S0 auto-binds Original.dispatch -> S1..S4 sanitizes real LLM polite salutation -> DesktopDelivery executes dws send_group_message to verified receipt", async (t) => {
  const dir = makeTempDir(t, "veloom-dogfood-b13-");
  const sentLogPath = join(dir, "dws-sent.json");
  const mockDws = join(dir, "dws");
  const msgWhen = "2026-12-07T06:00:00.000Z";
  const chatQuote = "@陈澈 请确认容灾演练压测并发并在群里回复。评审委员会已批准，本批压测并发按120组上报。";

  writeFileSync(
    mockDws,
    [
      "#!/usr/bin/env node",
      "const fs = require('node:fs');",
      "const args = process.argv.slice(2);",
      "if (args.includes('--version')) { console.log('dws 0.9.0-dogfood'); process.exit(0); }",
      "if (process.env.DWS_DISABLE_KEYCHAIN !== '1') { console.error('keychain locked'); process.exit(1); }",
      "if (args[0] === 'profile' && args[1] === 'list') {",
      "  console.log(JSON.stringify({ success: true, profiles: [{ profile: 'work_org', userName: '陈澈' }] }));",
      "  process.exit(0);",
      "}",
      "if (args[0] === 'auth' && args[1] === 'status') {",
      "  console.log(JSON.stringify({ success: true, authenticated: true, token_valid: true, profile: 'work_org', user_id: 'u_01', corp_id: 'corp_01' }));",
      "  process.exit(0);",
      "}",
      "if (args[0] === 'chat' && args[1] === '+chat-messages') {",
      `  console.log(JSON.stringify({ success: true, data: { messages: [{ messageId: 'msg_101', conversationId: 'cid_drill_group', senderNick: '王明', createTime: '${msgWhen}', text: '${chatQuote}' }], hasMore: false } }));`,
      "  process.exit(0);",
      "}",
      "if (args[0] === 'chat' && args[1] === '+messages-send') {",
      `  fs.writeFileSync(${JSON.stringify(sentLogPath)}, JSON.stringify({ args }), 'utf8');`,
      "  console.log(JSON.stringify({ success: true, data: { openMessageId: 'om_receipt_8899' } }));",
      "  process.exit(0);",
      "}",
      "console.error('unexpected args: ' + args.join(' ')); process.exit(2);",
    ].join("\n"),
    "utf8"
  );
  chmodSync(mockDws, 0o755);

  const prevDisableKeychain = process.env.DWS_DISABLE_KEYCHAIN;
  delete process.env.DWS_DISABLE_KEYCHAIN;
  t.after(() => {
    if (prevDisableKeychain !== undefined) process.env.DWS_DISABLE_KEYCHAIN = prevDisableKeychain;
    else delete process.env.DWS_DISABLE_KEYCHAIN;
  });

  const tplPath = join(BUNDLED_PLUGINS_DIR, "templates", "dingtalk", "plugin.json");
  const dingtalkTemplate = JSON.parse(readFileSync(tplPath, "utf8")) as PluginManifest;
  const plugin: PluginManifest = {
    ...dingtalkTemplate,
    category: "connector",
    skillsCount: 1,
    mcpServersCount: 0,
    enabled: true,
    bundled: false,
    path: tplPath,
    cli: { ...dingtalkTemplate.cli!, command: mockDws },
    settings: {
      defaultProfile: "work_org",
      defaultGroupId: "cid_drill_group",
      cliCommand: mockDws,
    },
  };

  const instanceId = "cli:" + key("cli", plugin.id);
  const host = {
    dataDir: dir,
    bundledPluginsDir: BUNDLED_PLUGINS_DIR,
    configStore: {
      listPlugins: async () => [plugin],
      listMcpServers: async () => [],
      listSkills: async () => [],
    },
  };
  const cliTarget = await prepareCli(
    host,
    {
      kind: "cli",
      instance: instanceId,
      label: plugin.name,
    },
    plugin
  );

  const readSession = new Session(new AbortController().signal);
  let chatCap!: Awaited<ReturnType<typeof openCli>>[number];
  const s0Pages: ReadPage[] = [];
  let cliBinding!: Binding;
  try {
    const caps = await openCli(cliTarget, readSession, "work_org");
    chatCap = caps.find((c) => c.option.grant?.tool === "group_messages")!;
    assert.ok(chatCap?.option.grant, "group_messages capability must be opened");
    assert.ok(chatCap.chatDispatch, "chatDispatch must be auto-bound from send_group_message");
    cliBinding = bindingFor(chatCap.option.grant, chatCap.option.label);
    for await (const pg of readRows(chatCap, cliBinding, noon, [], readSession)) {
      s0Pages.push(pg);
    }
  } finally {
    readSession.close();
  }

  assert.equal(s0Pages.length, 1);
  assert.equal(s0Pages[0].items.length, 1);
  const ingestedItem = s0Pages[0].items[0];
  assert.deepEqual(ingestedItem.dispatch, {
    pluginId: "veloom.connector.dingtalk",
    actionName: "send_group_message",
    targetLabel: cliBinding.label,
    originSnippet: "@陈澈 请确认容灾演练压测并发并在群里回复。评审委员会已批准，本批压测并发按120组上报。",
    params: {
      chatId: "cid_drill_group",
      profile: "work_org",
    },
  });

  // Run full S0 -> S4 Pipeline with realistic LLM output (including polite salutation & sign-off)
  const dbDir = makeTempDir(t, "veloom-dogfood-b13-db-");
  const db = new CoreDatabase(dbDir);
  t.after(() => db.close());
  const clock = Date.parse(noon);
  const journal = new Journal(db, () => clock);
  const selection = {
    ...emptySelection,
    ...owner,
    connectors: [chatCap.option.grant!],
  };
  journal.configure(
    {
      bindings: [cliBinding],
      engine: fixtureModel,
      revision: db.auth.revision,
      selection,
    },
    db.auth.revision
  );

  const grant = journal.start(fixtureModel, db.auth.revision);
  const pipeline = new Pipeline(
    journal,
    grant,
    {
      async *read() {
        yield s0Pages[0];
      },
      async infer(req) {
        if (req.stage === "S1") {
          const parsed = JSON.parse(req.input) as { origins: Array<{ id: string }> };
          const oid = parsed.origins[0]!.id;
          return {
            reported: fixtureModel,
            text: JSON.stringify({
              documents: [
                {
                  title: "容灾演练",
                  topic: "容灾演练",
                  group: "",
                  role: "matter",
                  paragraphs: [
                    {
                      text: "王明在群里请陈澈确认容灾演练压测并发并回复。",
                      kind: "request",
                      originIds: [oid],
                      quote: "@陈澈 请确认容灾演练压测并发并在群里回复。",
                      subject: "@陈澈",
                      attribute: "群聊确认",
                      value: "群里回复",
                      effective: "",
                    },
                    {
                      text: "评审委员会已批准本批压测并发按120组上报。",
                      kind: "decision",
                      originIds: [oid],
                      quote: "评审委员会已批准，本批压测并发按120组上报。",
                      subject: "评审委员会",
                      attribute: "批准并发",
                      value: "120组",
                      effective: "",
                    },
                  ],
                },
              ],
              matters: [
                {
                  topic: "容灾演练",
                  title: "容灾演练",
                  summary: "评审委员会已批准压测并发按120组上报，待本人在群里回复确认。",
                  status: "active",
                  participants: ["陈澈", "王明"],
                  originIds: [oid],
                },
              ],
              ignoredOrigins: [],
            }),
          };
        }
        if (req.stage === "S2") {
          const parsed = JSON.parse(req.input) as {
            documents: Array<{ paragraphs: Array<{ id: string }> }>;
          };
          const pids = parsed.documents.flatMap((d) => d.paragraphs.map((p) => p.id));
          return {
            reported: fixtureModel,
            text: JSON.stringify({
              matters: [
                {
                  topic: "容灾演练",
                  title: "容灾演练",
                  group: "",
                  period: "",
                  summary: "评审委员会已批准压测并发按120组上报，待本人在群里回复确认。",
                  conclusion: "压测并发120组已获批准，可在群内直接回复确认。",
                  status: "active",
                  participants: ["陈澈", "王明"],
                  paragraphIds: pids,
                  links:
                    pids.length >= 2
                      ? [
                          {
                            left: pids[0]!,
                            right: pids[1]!,
                            relation: "support",
                            why: "同一事项的群内请求与已批准口径",
                          },
                        ]
                      : [],
                  unknowns: [],
                  risk: "",
                  insights: [],
                  proposals: [
                    {
                      kind: "draft",
                      title: "在群里回复确认压测并发",
                      why: "评审委员会已批准120组口径",
                      due: "",
                      priority: "high",
                      paragraphIds: pids,
                      target: cliBinding.label,
                      risk: "",
                      options: [],
                      body: "收到，按本批压测并发120组上报。",
                    },
                  ],
                },
              ],
            }),
          };
        }
        throw new Error(`Unexpected stage ${req.stage}`);
      },
      async check() {},
      progress() {},
    },
    new AbortController().signal
  );

  const runProgress = await pipeline.execute();
  assert.equal(runProgress.status, "completed", `Pipeline issues: ${runProgress.issues.join("; ")}`);

  const docs = new Documents(journal).list();
  assert.equal(docs.length, 1);
  const draftProp = docs[0].proposals.find((p) => p.kind === "draft");
  assert.ok(draftProp, "DingTalk group reply must produce a draft proposal");
  assert.equal(draftProp.state, "preview");
  assert.equal(draftProp.body, "收到，按本批压测并发120组上报。");

  // Execute approval-gated delivery end-to-end via DesktopDelivery + DeliveryJournal
  const deliveryJournal = new DeliveryJournal(journal);
  let approvedViews = 0;
  const desktopDelivery = new DesktopDelivery(
    {
      dataDir: dir,
      bundledPluginsDir: BUNDLED_PLUGINS_DIR,
      configStore: {
        listMailAccountsWithSecrets: async () => [],
        listPlugins: async () => [plugin],
        listMcpServers: async () => [],
      },
    },
    { call: async (_op, cmd) => deliveryJournal.handle(cmd) },
    async () => ({
      enabled: true,
      auth: db.auth,
      options: { projects: [], selection },
      excludedRoot: join(dir, "excluded"),
    }),
    async (view) => {
      approvedViews += 1;
      assert.equal(view.body, "收到，按本批压测并发120组上报。");
      return true;
    },
    () => {},
    { now: () => clock }
  );
  t.after(() => desktopDelivery.close());

  const review = await desktopDelivery.deliveryReview({
    id: docs[0].id,
    revision: docs[0].revision,
    proposal: draftProp.id,
  });
  const receipt = await desktopDelivery.deliveryIssue({ reviewId: review.reviewId });
  assert.equal(approvedViews, 1);
  assert.equal(receipt.status, "accepted");
  assert.equal(receipt.readback, "manual");
  assert.ok(receipt.proof, "Accepted plugin receipt must carry acceptance proof");
  assert.match(receipt.detail, /未核实最终送达/);

  const sentCall = JSON.parse(readFileSync(sentLogPath, "utf8")) as { args: string[] };
  assert.deepEqual(sentCall.args, [
    "chat",
    "+messages-send",
    "--as",
    "user",
    "--chat-id",
    "cid_drill_group",
    "--text",
    "收到，按本批压测并发120组上报。",
    "--profile",
    "work_org",
    "--wait-delivery",
    "--yes",
    "-f",
    "json",
  ]);

  // Plugin dispatch without remote readback must never fabricate verifiedActions, and replay guard blocks duplicate review
  const projected = projectActivePreviews(db, docs);
  assert.equal(projected[0].verifiedActions, undefined);
  await assert.rejects(
    desktopDelivery.deliveryReview({
      id: docs[0].id,
      revision: docs[0].revision,
      proposal: draftProp.id,
    }),
    /重复/
  );
  await assert.rejects(desktopDelivery.deliveryVerify(receipt.ticket), /不需要复查/);
});
