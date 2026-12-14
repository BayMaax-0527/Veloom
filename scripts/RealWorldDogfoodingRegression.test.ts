import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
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
  type StoredOriginal,
} from "../packages/context-loom/src/core/Contracts.js";
import { CoreDatabase } from "../packages/context-loom/src/core/Database.js";
import { DeliveryJournal } from "../packages/context-loom/src/core/Delivery.js";
import { deliveryMaterial, fileTarget } from "../packages/context-loom/src/core/DeliveryMaterial.js";
import { projectActivePreviews } from "../packages/context-loom/src/core/DeliveryProjection.js";
import { Documents } from "../packages/context-loom/src/core/Documents.js";
import {
  canonicalTopicStem,
  groupObservations,
  type Claim,
  type Observation,
} from "../packages/context-loom/src/core/Evidence.js";
import { Journal } from "../packages/context-loom/src/core/Journal.js";
import { Pipeline, PIPELINE_MAX_CALLS } from "../packages/context-loom/src/core/Pipeline.js";
import { draftRequest, prioritize, sanitizeModelDraftOutput, validateDraft } from "../packages/context-loom/src/core/Preview.js";
import { analyze, judge } from "../packages/context-loom/src/core/Reasoning.js";
import { concisePlan } from "../packages/context-loom/src/core/Writing.js";
import { openCli, prepareCli } from "../apps/desktop/src/CoreConnectorCli.js";
import { cliOutput, program, safeConnectorCustomEnv } from "../apps/desktop/src/CoreConnectorProcess.js";
import { readRows } from "../apps/desktop/src/CoreConnectorRows.js";
import { bindingFor, matchesSafePattern, Session } from "../apps/desktop/src/CoreConnectorSession.js";
import { DesktopDelivery } from "../apps/desktop/src/CoreDelivery.js";
import { projectBinding, readProject } from "../apps/desktop/src/CoreSources.js";
import type { PluginManifest } from "../packages/shared/src/PluginMarketplaceTypes.js";
import { fixtureModel } from "./fixtures/CoreReplay.js";
import { noon, original, owner, workspace } from "./fixtures/CoreSamples.js";

const electronMockUrl = "data:text/javascript," + encodeURIComponent(
  "export const net={},app={isReady:()=>false},BrowserWindow={},Menu={},Tray={},ipcMain={},shell={},dialog={},globalShortcut={}," +
  "nativeTheme={},Notification={},session={},safeStorage={},screen={},nativeImage={},protocol={};"
);
const electronHook = registerHooks({
  resolve(name, context, next) {
    return name === "electron" ? { shortCircuit: true, url: electronMockUrl } : next(name, context);
  },
});
const { cachedSuggestedIdentity } = await import("../apps/desktop/src/CoreAccess.js").finally(() => electronHook.deregister());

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
      chain = next.then(() => undefined, () => undefined);
      return next;
    },
  };

  const baseMail = {
    preset: "custom" as const, email: "alex@corp.example", username: "alex@corp.example",
    imapHost: "imap.gmail.com", imapPort: 993, imapTls: true,
    smtpHost: "smtp.gmail.com", smtpPort: 465, smtpTls: true, enabled: true,
  };
  const savedPublic = await upsertMailAccountOp(storeCtx, {
    ...baseMail, name: "Google Workspace XOAUTH2", authType: "xoauth2",
    oauthAccessToken: "ya29.real_dogfood_oauth_token", domainScope: "work",
  });
  assert.equal(savedPublic.authType, "xoauth2");
  assert.equal(savedPublic.hasPassword, true, "Pure XOAUTH2 account must report hasPassword=true so UI checkbox is enabled");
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

  const proc = await program(mockDwsPath, [], safeEnv);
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
  const cliTarget = await prepareCli(host, {
    kind: "cli",
    instance: instanceId,
    label: plugin.name,
  }, plugin);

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
          return {
            reported: fixtureModel,
            text: JSON.stringify({
              results: [{
                block: 1,
                status: "facts",
                reason: "",
                claims: [
                  {
                    topic: "容灾演练",
                    period: "",
                    group: "",
                    subject: "@陈澈",
                    attribute: "群聊确认",
                    value: "群里回复",
                    kind: "request",
                    quote: "@陈澈 请确认容灾演练压测并发并在群里回复。",
                    effective: "",
                  },
                  {
                    topic: "容灾演练",
                    period: "",
                    group: "",
                    subject: "评审委员会",
                    attribute: "批准并发",
                    value: "120组",
                    kind: "decision",
                    quote: "评审委员会已批准，本批压测并发按120组上报。",
                    effective: "",
                  },
                ],
              }],
            }),
          };
        }
        if (req.stage === "S2") {
          const parsedInput = JSON.parse(req.input) as { composition?: boolean; units?: Array<{ unit: number }> };
          if (parsedInput.composition && parsedInput.units) {
            return {
              reported: fixtureModel,
              text: JSON.stringify({
                paragraphs: [{
                  units: parsedInput.units.map((u) => u.unit),
                  text: "评审委员会针对容灾演练确定压测并发口径为120组，目前需陈澈在群内给出回复确认。",
                }],
              }),
            };
          }
          if (parsedInput.units) {
            return {
              reported: fixtureModel,
              text: JSON.stringify({
                paragraphs: parsedInput.units.map((u) => ({
                  unit: u.unit,
                  text: u.unit === 1
                    ? "关于容灾演练压测并发，目前需要陈澈在群内给出回复确认。"
                    : "评审委员会针对容灾演练确定压测并发口径为120组。",
                })),
              }),
            };
          }
          return {
            reported: fixtureModel,
            text: JSON.stringify({
              summary: "评审委员会已批准压测并发按120组上报，待本人在群里回复确认。",
              refs: [1, 2],
              links: [{ left: 1, right: 2, relation: "support", why: "同一事项的群内请求与已批准口径" }],
              unknowns: [],
              calculations: [],
            }),
          };
        }
        if (req.stage === "S3") {
          return {
            reported: fixtureModel,
            text: JSON.stringify({
              conclusion: "压测并发120组已获批准，可在群内直接回复确认。",
              refs: [1, 2],
              reasons: [],
              actions: [{
                kind: "draft",
                title: "在群里回复确认压测并发",
                why: "评审委员会已批准120组口径",
                request: 1,
                refs: [1, 2],
                target: 1,
                due: "",
                priority: "high",
                options: [],
                cost: "low",
                risk: "",
              }],
            }),
          };
        }
        if (req.stage === "S4") {
          return {
            reported: fixtureModel,
            text: JSON.stringify({
              body: "王总，您好：\n收到，我们将按本批压测并发120组上报。\n祝好",
              before: "",
              after: "",
              risk: "",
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

  // Unverified timeline promise must STILL be preserved so validateDraft rejects it
  const promised = sanitizeModelDraftOutput({ body: "王总，您好：\n我会再确认。", before: "", after: "", risk: "" }, "draft") as { body: string };
  assert.match(promised.body, /我会再确认/);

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
  assert.equal(receipt.status, "verified");

  const sentCall = JSON.parse(readFileSync(sentLogPath, "utf8")) as { args: string[] };
  assert.deepEqual(sentCall.args, [
    "chat", "+messages-send",
    "--as", "user",
    "--chat-id", "cid_drill_group",
    "--text", "收到，按本批压测并发120组上报。",
    "--profile", "work_org",
    "--wait-delivery", "--yes", "-f", "json",
  ]);

  // Verified plugin dispatch preview must retire cleanly from active UI projection
  const projected = projectActivePreviews(db, docs);
  assert.equal(projected[0].proposals.length, 0);
  assert.deepEqual(projected[0].verifiedActions, ["draft"]);
});

test("Barrier 4: Grounded workspace content patch succeeds end-to-end while ungrounded numbers and format-only content mutations fail closed", async (t) => {
  // 1-arg fileTarget keeps strict format-only guard
  assert.throws(() => fileTarget("− 预算1200万元\n+ 预算980万元"), /格式/);
  assert.deepEqual(fileTarget("− 预算1200万元\n+ 预算980万元", true), {
    before: "预算1200万元",
    after: "预算980万元",
  });

  const parentDir = makeTempDir(t, "veloom-dogfood-b4-");
  const projDir = join(parentDir, "workspace");
  const excludedRoot = join(parentDir, "excluded");
  const dbDir = join(parentDir, "db");
  mkdirSync(projDir, { recursive: true });
  mkdirSync(excludedRoot, { recursive: true });
  mkdirSync(dbDir, { recursive: true });

  const fileMtime = new Date("2026-12-07T04:00:00.000Z");
  const budgetFile = join(projDir, "预算表.md");
  writeFileSync(
    budgetFile,
    "# 年度预算\n\n基础架构组 2026年四季度 容灾演练。当前预算总额为1200万元。\n",
    "utf8"
  );
  utimesSync(budgetFile, fileMtime, fileMtime);
  const memoFile = join(projDir, "核定通知.md");
  writeFileSync(
    memoFile,
    "基础架构组 2026年四季度 容灾演练。财务核定同期重复统计，原预算总额1200万元应更正为980万元。陈澈，请将预算表中的预算总额更新为980万元。\n",
    "utf8"
  );
  utimesSync(memoFile, fileMtime, fileMtime);

  const project = { id: "proj-b4", name: "项目文档", path: projDir };
  const wsBinding = await projectBinding(project, "work", excludedRoot, false);
  const readPages: ReadPage[] = [];
  for await (const pg of readProject(wsBinding, project, noon, new AbortController().signal, [], excludedRoot)) {
    readPages.push(pg);
  }
  assert.equal(readPages[0].items.length, 2);

  const db = new CoreDatabase(dbDir);
  t.after(() => db.close());
  const clock = Date.parse(noon);
  const journal = new Journal(db, () => clock);
  const selection = { ...emptySelection, ...owner, projectIds: [project.id] };
  journal.configure(
    {
      bindings: [wsBinding],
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
        yield readPages[0];
      },
      async infer(req) {
        if (req.stage === "S1") {
          const parsed = JSON.parse(req.input) as { blocks: Array<{ block: number; title: string; content: string }> };
          return {
            reported: fixtureModel,
            text: JSON.stringify({
              results: parsed.blocks.map((b) => {
                if (b.title.includes("预算表")) {
                  return {
                    block: b.block,
                    status: "facts",
                    reason: "",
                    claims: [{
                      topic: "容灾演练",
                      period: "2026年四季度",
                      group: "基础架构组",
                      subject: "",
                      attribute: "预算总额",
                      value: "1200万元",
                      kind: "fact",
                      quote: "当前预算总额为1200万元。",
                      effective: "",
                    }],
                  };
                }
                return {
                  block: b.block,
                  status: "facts",
                  reason: "",
                  claims: [
                    {
                      topic: "容灾演练",
                      period: "2026年四季度",
                      group: "基础架构组",
                      subject: "财务",
                      attribute: "预算总额",
                      value: "980万元",
                      kind: "correction",
                      quote: "财务核定同期重复统计，原预算总额1200万元应更正为980万元。",
                      effective: "",
                    },
                    {
                      topic: "容灾演练",
                      period: "2026年四季度",
                      group: "基础架构组",
                      subject: "陈澈",
                      attribute: "文件更新",
                      value: "980万元",
                      kind: "request",
                      quote: "陈澈，请将预算表中的预算总额更新为980万元。",
                      effective: "",
                    },
                  ],
                };
              }),
            }),
          };
        }
        if (req.stage === "S2") {
          const parsedInput = JSON.parse(req.input) as {
            composition?: boolean;
            units?: Array<{ unit: number }>;
            facts?: Array<{ n: number; kind: string }>;
          };
          if (parsedInput.composition && parsedInput.units) {
            return {
              reported: fixtureModel,
              text: JSON.stringify({
                paragraphs: [{
                  units: parsedInput.units.map((u) => u.unit),
                  text: "基础架构组容灾演练的预算总额起初记录为1200万元，经财务排查重复统计后订正为980万元，目前需陈澈把预算表更新为980万元。",
                }],
              }),
            };
          }
          if (parsedInput.units) {
            return {
              reported: fixtureModel,
              text: JSON.stringify({
                paragraphs: parsedInput.units.map((u) => ({
                  unit: u.unit,
                  text: "基础架构组容灾演练预算经财务核定由1200万元订正为980万元，需陈澈同步更新预算表。",
                })),
              }),
            };
          }
          const s2Facts = parsedInput.facts!;
          const nFact = s2Facts.find((f) => f.kind === "fact")!.n;
          const nCorr = s2Facts.find((f) => f.kind === "correction")!.n;
          const nReq = s2Facts.find((f) => f.kind === "request")!.n;
          return {
            reported: fixtureModel,
            text: JSON.stringify({
              summary: "财务核定原预算总额1200万元有误，更正为980万元，待更新预算表。",
              refs: [1, 2, 3],
              links: [
                { left: nFact, right: nCorr, relation: "correction", why: "财务核定原值重复统计，更正为980万元" },
                { left: nCorr, right: nReq, relation: "sequence", why: "按核定值更新预算表" },
              ],
              unknowns: [],
              calculations: [{ label: "预算核减差额", op: "difference", left: nFact, right: nCorr }],
            }),
          };
        }
        if (req.stage === "S3") {
          const idxFile = (JSON.parse(req.input) as { facts: Array<{ n: number; title: string }> }).facts
            .find((f) => f.title.includes("预算表"))!.n;
          const idxReq = (JSON.parse(req.input) as { myRequests: number[] }).myRequests[0];
          return {
            reported: fixtureModel,
            text: JSON.stringify({
              conclusion: "财务已更正预算为980万元，需更新预算表。",
              refs: [1, 2, 3],
              reasons: [],
              actions: [{
                kind: "patch",
                title: "将预算表中的预算总额更新为980万元",
                why: "财务已核定更正为980万元",
                request: idxReq,
                refs: [1, 2, 3],
                target: idxFile,
                due: "",
                priority: "high",
                options: [],
                cost: "low",
                risk: "",
              }],
            }),
          };
        }
        if (req.stage === "S4") {
          return {
            reported: fixtureModel,
            text: JSON.stringify({
              body: "",
              before: "当前预算总额为1200万元。",
              after: "当前预算总额为980万元。",
              risk: "",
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

  const progress = await pipeline.execute();
  assert.equal(progress.status, "completed", `Pipeline issues: ${progress.issues.join("; ")}`);

  const docs = new Documents(journal).list();
  assert.equal(docs.length, 1);
  const patchProp = docs[0].proposals.find((p) => p.kind === "patch")!;
  assert.ok(patchProp, "Grounded workspace content patch proposal must be generated");
  assert.equal(patchProp.state, "preview");
  assert.equal(patchProp.body, "− 当前预算总额为1200万元。\n+ 当前预算总额为980万元。");
  assert.match(patchProp.risk, /实质内容/);

  const mat = deliveryMaterial(journal, {
    id: docs[0].id,
    revision: docs[0].revision,
    proposal: patchProp.id,
  });
  assert.deepEqual(mat.patch, {
    before: "当前预算总额为1200万元。",
    after: "当前预算总额为980万元。",
  });

  // Execute patch delivery end-to-end onto disk
  const deliveryJournal = new DeliveryJournal(journal);
  const desktopDelivery = new DesktopDelivery(
    {
      dataDir: parentDir,
      configStore: {
        listMailAccountsWithSecrets: async () => [],
      },
    },
    { call: async (_op, cmd) => deliveryJournal.handle(cmd) },
    async () => ({
      enabled: true,
      auth: db.auth,
      options: { projects: [project], selection },
      excludedRoot,
    }),
    async () => true,
    () => {},
    {
      now: () => clock,
      trash: async (p) => rmSync(p, { recursive: true, force: true }),
    }
  );
  t.after(() => desktopDelivery.close());

  const review = await desktopDelivery.deliveryReview({
    id: docs[0].id,
    revision: docs[0].revision,
    proposal: patchProp.id,
  });
  const receipt = await desktopDelivery.deliveryIssue({ reviewId: review.reviewId });
  assert.equal(receipt.status, "verified");
  assert.equal(
    readFileSync(budgetFile, "utf8"),
    "# 年度预算\n\n基础架构组 2026年四季度 容灾演练。当前预算总额为980万元。\n"
  );
  assert.equal(projectActivePreviews(db, docs)[0].proposals.length, 0);

  // Also verify S4 validateDraft rejects ungrounded number on content patch
  const mkObs = (quote: string, kind: Claim["kind"], title: string, subject = ""): Observation => {
    const id = key(title, quote);
    const o: StoredOriginal = {
      ...original(quote, title, { when: noon }),
      ...workspace,
      collected: noon,
      id,
    };
    const claim: Claim = {
      topic: "容灾演练",
      period: "2026年四季度",
      group: "基础架构组",
      subject,
      attribute: "预算",
      value: quote,
      kind,
      quote,
      effective: "",
      start: 0,
      end: quote.length,
    };
    return {
      original: o,
      claim,
      alternatives: [id],
      view: {
        ...claim,
        id,
        origin: id,
        source: o.source,
        type: kind,
        version: o.version,
        actor: "",
        when: noon,
        title: o.title,
        locator: o.locator,
        positions: [o.locator],
      },
    };
  };
  const fFile = mkObs("当前预算总额为1200万元。", "fact", "预算表.md");
  const fReqContent = mkObs("陈澈，请将预算表中的预算总额更新为980万元。", "request", "通知.md", "陈澈");
  const contentCtx = {
    matter: { id: "m-test", topic: "容灾演练", period: "2026年四季度", group: "基础架构组", facts: [fFile, fReqContent] },
    me: owner,
    decisions: [],
    rulings: [],
    notes: [],
    at: noon,
    coverage: [],
  };
  const contentAnalysis = analyze(contentCtx, {
    summary: "要求将预算总额更新为980万元。",
    refs: [1, 2],
    links: [{ left: 1, right: 2, relation: "sequence", why: "更新要求" }],
    unknowns: [],
    calculations: [],
  });
  const contentJudgment = judge(contentCtx, contentAnalysis, {
    conclusion: "需更新预算表。",
    refs: [1, 2],
    reasons: [],
    actions: [{
      kind: "patch",
      title: "更新预算表为980万元",
      why: "按通知更新",
      request: 2,
      refs: [1, 2],
      target: 1,
      due: "",
      priority: "high",
      options: [],
      cost: "low",
      risk: "",
    }],
  });
  const [contentIntent] = prioritize(contentCtx, contentAnalysis, contentJudgment);
  assert.match(draftRequest(contentCtx, contentAnalysis, contentIntent).system, /局部内容更新/);
  assert.throws(
    () => validateDraft(contentCtx, contentIntent, {
      body: "",
      before: "当前预算总额为1200万元。",
      after: "当前预算总额为850万元。",
      risk: "",
    }, contentAnalysis),
    /数字|数量/
  );
});

test("Barrier 5 & 3b: canonicalTopicStem merges cross-source topic variants, concisePlan merges multi-line wrapped sections, and budget/safety guards stay intact", () => {
  assert.equal(PIPELINE_MAX_CALLS, 40);
  assert.equal(matchesSafePattern("(a+)+$", "aaaaaaaa"), false, "ReDoS pattern must fail closed");
  assert.equal(matchesSafePattern("[invalid", "cid_1"), false, "Invalid regex pattern must fail closed");
  assert.equal(matchesSafePattern("^[A-Za-z0-9_]+$", "cid_1"), true);
  assert.deepEqual(
    sanitizeModelDraftOutput({ body: "王总：\n收到，我会按此口径整理。\n祝好" }, "draft"),
    { body: "收到，按此口径整理。" }
  );
  assert.equal(canonicalTopicStem("容灾演练方案"), "容灾演练");
  assert.equal(canonicalTopicStem("容灾演练会议纪要"), "容灾演练");
  assert.equal(canonicalTopicStem("容灾演练进展"), "容灾演练");
  assert.equal(canonicalTopicStem("项目方案"), "项目方案", "Short 2-char generic stems must not over-collapse");

  const makeFact = (category: Binding["category"], source: string, origin: string, grp: string, per: string, topic: string, quote: string): Observation => {
    const id = key(source, origin, quote);
    const o: StoredOriginal = { ...original(quote, origin, { when: noon }), source, category, account: "acc1", domain: "work", collected: noon, id };
    const claim: Claim = { group: grp, period: per, topic, subject: "", attribute: "进展", value: quote, kind: "fact", quote, effective: "", start: 0, end: quote.length };
    return {
      original: o, claim, alternatives: [id],
      view: { ...claim, id, origin: id, source, type: "fact", version: o.version, actor: "", when: noon, title: o.title, locator: o.locator, positions: [o.locator] },
    };
  };

  // Cross-source with partial scope + different doc suffixes
  const docObs = makeFact("workspace", "workspace:w1", "容灾演练方案.md", "基础架构组", "2026Q4", "容灾演练方案", "容灾演练方案初稿已完成。");
  const mailObs = makeFact("mail", "mail:m1", "msg-1", "基础架构组", "", "容灾演练会议纪要", "容灾演练会议纪要确认压测窗口。");
  const cliObs = makeFact("cli", "cli:c1", "chat-1", "", "", "容灾演练进展", "容灾演练进展：主备切换耗时30秒。");
  const groupedScoped = groupObservations([docObs, mailObs, cliObs]);
  assert.equal(groupedScoped.length, 1, "Cross-source observations sharing canonical stem must merge into 1 Matter");
  assert.equal(groupedScoped[0].facts.length, 3);
  assert.equal(groupedScoped[0].group, "基础架构组");
  assert.equal(groupedScoped[0].period, "2026Q4");

  // Unscoped workspace + CLI observation sharing specific 4+ char topic stem
  const unscopedDoc = makeFact("workspace", "workspace:w1", "订单中心迁移方案.md", "", "", "订单中心迁移方案", "订单中心迁移方案定于周五评审。");
  const unscopedCli = makeFact("cli", "cli:c1", "chat-2", "", "", "订单中心迁移", "订单中心迁移压测脚本已准备。");
  const groupedUnscoped = groupObservations([unscopedDoc, unscopedCli]);
  assert.equal(groupedUnscoped.length, 1, "Unscoped workspace + CLI connector sharing >=4-char topic stem must cluster");
  assert.equal(groupedUnscoped[0].facts.length, 2);

  // Multi-line wrapped 4-section LLM plan output normalizes cleanly in concisePlan
  const wrappedPlan = [
    "**目标**：完成容灾演练方案汇总与压测复核",
    "**路径**：",
    "- 核对主备切换耗时与网关错误率",
    "- 汇总各服务负责人反馈后更新台账",
    "**待确认**：压测窗口是否避开周五晚高峰",
    "**风险**：部分下游服务尚未提供回滚预案",
  ].join("\n");
  const normalizedPlan = concisePlan(wrappedPlan);
  assert.equal(normalizedPlan.split("\n").length, 4);
  assert.equal(
    normalizedPlan,
    [
      "目标　完成容灾演练方案汇总与压测复核",
      "路径　核对主备切换耗时与网关错误率；汇总各服务负责人反馈后更新台账",
      "需决定　压测窗口是否避开周五晚高峰",
      "风险　部分下游服务尚未提供回滚预案",
    ].join("\n")
  );
});
