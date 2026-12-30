import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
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
  type Authorization,
  type Binding,
  type ReadPage,
} from "../packages/context-loom/src/core/Contracts.js";
import { LoomLiteDb } from "../packages/context-loom/src/lite/LoomLiteDb.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import type { LiteFacets } from "../packages/shared/src/LoomLite.js";
import type { PluginManifest } from "../packages/shared/src/PluginMarketplaceTypes.js";
import { ActionDelivery } from "../apps/desktop/src/ActionDelivery.js";
import { openCli, prepareCli } from "../apps/desktop/src/CoreConnectorCli.js";
import { cliOutput, program, safeConnectorCustomEnv } from "../apps/desktop/src/CoreConnectorProcess.js";
import { readRows } from "../apps/desktop/src/CoreConnectorRows.js";
import { bindingFor, Session } from "../apps/desktop/src/CoreConnectorSession.js";
import type { DeliveryAccess } from "../apps/desktop/src/CoreDelivery.js";
import { toLiteOriginal } from "../apps/desktop/src/LiteSources.js";
import type { MainRuntime } from "../apps/desktop/src/MainRuntime.js";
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
  t.after(async () => {
    await moveToSystemTrash(dir).catch(() => {});
  });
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

  // Verify cold-start identity discovery finds "陈澈" via autoDetectedLocalCliPlugins even when listPlugins() & listSkills() are empty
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

test("Barrier 1 & 3: DingTalk group chat S0 auto-binds Original.dispatch -> ActionDelivery executes dws send_group_message to accepted receipt with replay guard", async (t) => {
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
  assert.equal(s0Pages[0]!.items.length, 1);
  const ingestedItem = s0Pages[0]!.items[0]!;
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

  // Persist ingested group chat into LoomLiteDb and deliver via ActionDelivery
  const clock = Date.parse(noon);
  const store = new LoomLiteDb(join(dir, "loom-lite.sqlite"));
  t.after(() => store.close());
  const selection = {
    ...emptySelection,
    ...owner,
    connectors: [chatCap.option.grant!],
  };
  const auth: Authorization = {
    bindings: [cliBinding],
    engine: fixtureModel,
    revision: 1,
    selection,
  };
  const access: DeliveryAccess = {
    enabled: true,
    auth,
    options: { projects: [], selection },
    excludedRoot: join(dir, "excluded"),
  };

  store.source({
    source_id: cliBinding.source,
    category: "cli",
    domain: "work",
    collection_state: "active",
    access_tier: "full",
    last_synced_at: clock,
    cursor_token: JSON.stringify({ at: clock, fingerprint: cliBinding.fingerprint }),
  });
  const origId = store.ingest(toLiteOriginal(cliBinding, ingestedItem, clock));

  const replyBody = "收到，按本批压测并发120组上报。";
  const facets: LiteFacets = {
    replyDrafts: [
      {
        id: "draft-b13",
        revision: 1,
        sourceRef: origId,
        channel: "plugin",
        recipient: cliBinding.label,
        subject: "容灾演练",
        bodyText: replyBody,
        dependencies: [{ originalId: origId }],
      },
    ],
  };
  store.db
    .prepare(
      "INSERT INTO work_items(work_id,domain,item_kind,title,citations_json,created_at,updated_at) VALUES('work-b13','work','owner_todo','容灾演练',?,?,?)"
    )
    .run(JSON.stringify([{ originalId: origId }]), clock, clock);
  const cardId = store.card(
    {
      card_id: "card-b13",
      work_id: "work-b13",
      work_revision: 1,
      domain: "work",
      dedupe_key: "dedupe-b13",
      title: "容灾演练",
      prepared_summary: "压测并发120组已获批准，可在群内直接回复确认。",
      citations_json: JSON.stringify([{ originalId: origId }]),
      facets_json: JSON.stringify(facets),
      card_state: "open",
    },
    clock
  );

  let approvedViews = 0;
  const runtime = {
    dataDir: dir,
    bundledPluginsDir: BUNDLED_PLUGINS_DIR,
    configStore: {
      listMailAccountsWithSecrets: async () => [],
      listPlugins: async () => [plugin],
      listMcpServers: async () => [],
    },
  } as unknown as MainRuntime;
  const delivery = new ActionDelivery(
    runtime,
    store.db,
    async () => access,
    () => {},
    {
      now: () => clock,
      confirm: async (view) => {
        approvedViews += 1;
        assert.equal(view.channel, "plugin_cli");
        assert.equal(view.body, replyBody);
        return true;
      },
    }
  );
  t.after(() => delivery.close());

  const review = await delivery.deliveryReview({ id: cardId, revision: 1, proposal: "draft-b13" });
  const receipt = await delivery.deliveryIssue({ reviewId: review.reviewId });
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
    replyBody,
    "--profile",
    "work_org",
    "--wait-delivery",
    "--yes",
    "-f",
    "json",
  ]);

  // Replay guard blocks duplicate review, and manual-readback plugin receipt refuses remote deliveryVerify
  await assert.rejects(delivery.deliveryReview({ id: cardId, revision: 1, proposal: "draft-b13" }), /重复/);
  await assert.rejects(delivery.deliveryVerify(receipt.ticket), /原位置核对/);
});
