import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { restoreConfig, sanitizeConfig } from "../apps/desktop/src/BackupConfig.js";
import { calendarBinding } from "../apps/desktop/src/CoreCalendar.js";
import { macSnapshot, parseMacCalendarList } from "../apps/desktop/src/CoreCalendarMac.js";
import { prepareCli } from "../apps/desktop/src/CoreConnectorCli.js";
import {
  createPkcePair,
  decodeJwtPayloadEmail,
  detectSmtpAuthRestriction,
  MAIL_OAUTH_REFRESH_LEEWAY_MS,
  MailOAuthCredentialManager,
  MailOAuthError,
  runMailBrowserOAuthFlow,
  type MailOAuthStore,
} from "../apps/desktop/src/MailOAuth.js";
import { extractOptionProbeItems, probePluginSettingOptions } from "../apps/desktop/src/PluginOptionProbe.js";
import { ConfigStore } from "../packages/config-store/src/Store.js";
import {
  buildCalendarIcs,
  escapeIcsText,
  foldIcsLineUtf8,
  isValidAttendeeEmail,
} from "../packages/shared/src/CalendarIcsBuilder.js";
import {
  canDispatchMail,
  type CalendarFeedConfig,
  type MailAccountConfig,
} from "../packages/shared/src/OfficeConnectorTypes.js";
import {
  formatMultiGroupSenseId,
  MAX_CONNECTOR_GROUPS_PER_ACCOUNT,
  parseMultiGroupSenseId,
  parseMultiSelectSetting,
  serializeMultiSelectSetting,
} from "../packages/shared/src/PluginMarketplaceTypes.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";

function makeFakeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.sig`;
}

function makeOAuthAccount(overrides: Partial<MailAccountConfig> = {}): MailAccountConfig {
  return {
    id: "mail-oauth-1",
    name: "工作 Gmail",
    preset: "gmail",
    email: "alice@example.com",
    imapHost: "imap.gmail.com",
    imapPort: 993,
    imapTls: true,
    smtpHost: "smtp.gmail.com",
    smtpPort: 465,
    smtpTls: true,
    username: "alice@example.com",
    authType: "xoauth2",
    oauthProvider: "google",
    oauthClientId: "test-client-id.apps.googleusercontent.com",
    oauthAccessToken: "old-access-token",
    oauthRefreshToken: "refresh-token-v1",
    oauthScopes: ["https://mail.google.com/"],
    oauthExpiresAt: new Date(Date.now() + 30_000).toISOString(),
    hasOauthRefreshToken: true,
    oauthNeedsReauth: false,
    capabilities: { inbox: true, sent: true, smtp: true },
    hasPassword: true,
    enabled: true,
    domainScope: "work",
    ...overrides,
  };
}

function makeMemoryOAuthStore(initial: MailAccountConfig[]): {
  store: MailOAuthStore;
  accounts: MailAccountConfig[];
  updates: Array<{ id: string; patch: Record<string, unknown> }>;
} {
  const accounts = initial.map((a) => ({ ...a }));
  const updates: Array<{ id: string; patch: Record<string, unknown> }> = [];
  const store: MailOAuthStore = {
    async listMailAccountsWithSecrets() {
      return accounts.map((a) => ({ ...a }));
    },
    async upsertMailAccount(input) {
      const idx = accounts.findIndex((a) => a.id === input.id);
      const next: MailAccountConfig = {
        ...makeOAuthAccount(),
        ...input,
        id: input.id ?? `mail-oauth-${accounts.length + 1}`,
        hasPassword: Boolean(input.oauthRefreshToken || input.oauthAccessToken || input.password),
      };
      if (idx >= 0) accounts[idx] = next;
      else accounts.push(next);
      return { ...next };
    },
    async updateMailOAuthTokens(id, patch) {
      updates.push({ id, patch: { ...patch } });
      const idx = accounts.findIndex((a) => a.id === id);
      if (idx < 0) return null;
      const cur = accounts[idx]!;
      const next: MailAccountConfig = {
        ...cur,
        ...(patch.oauthAccessToken !== undefined
          ? { oauthAccessToken: patch.oauthAccessToken ?? undefined }
          : {}),
        ...(patch.oauthRefreshToken !== undefined
          ? { oauthRefreshToken: patch.oauthRefreshToken ?? undefined }
          : {}),
        ...(patch.oauthExpiresAt !== undefined ? { oauthExpiresAt: patch.oauthExpiresAt } : {}),
        ...(patch.oauthScopes !== undefined ? { oauthScopes: patch.oauthScopes } : {}),
        ...(patch.oauthNeedsReauth !== undefined ? { oauthNeedsReauth: patch.oauthNeedsReauth } : {}),
        ...(patch.capabilities !== undefined ? { capabilities: patch.capabilities } : {}),
        ...(patch.lastError !== undefined ? { lastError: patch.lastError } : {}),
      };
      next.hasOauthRefreshToken = Boolean(next.oauthRefreshToken?.trim());
      next.hasPassword = Boolean(next.oauthRefreshToken?.trim() || next.oauthAccessToken?.trim());
      accounts[idx] = next;
      return { ...next };
    },
  };
  return { store, accounts, updates };
}

test("B2-01 PKCE, JWT email decoding, and Exchange Online SMTP AUTH restriction classification", () => {
  const pkce = createPkcePair();
  assert.equal(pkce.method, "S256");
  assert.ok(pkce.verifier.length >= 43);
  assert.ok(pkce.challenge.length >= 43);
  assert.notEqual(pkce.verifier, pkce.challenge);

  const jwt = makeFakeJwt({ email: "Alice@Example.COM" });
  assert.equal(decodeJwtPayloadEmail(jwt), "alice@example.com");
  assert.equal(
    decodeJwtPayloadEmail(makeFakeJwt({ preferred_username: "bob@contoso.com" })),
    "bob@contoso.com"
  );
  assert.equal(decodeJwtPayloadEmail("not-a-jwt"), null);

  assert.ok(
    detectSmtpAuthRestriction("535 5.7.139 Authentication unsuccessful, SmtpClientAuthentication is disabled")
  );
  assert.equal(detectSmtpAuthRestriction("ECONNREFUSED 127.0.0.1:587"), null);

  assert.equal(canDispatchMail(makeOAuthAccount()), true);
  assert.equal(canDispatchMail(makeOAuthAccount({ oauthNeedsReauth: true })), false);
  assert.equal(
    canDispatchMail(makeOAuthAccount({ capabilities: { inbox: true, sent: true, smtp: false } })),
    false
  );
});

test("B2-01 runMailBrowserOAuthFlow completes loopback PKCE flow and rejects state/email mismatch and cancel", async () => {
  const seenTokenForm: Record<string, string> = {};
  const mockFetch = (async (url: string | URL, init?: RequestInit) => {
    const href = typeof url === "string" ? url : url.toString();
    if (href.includes("/token")) {
      const params = new URLSearchParams(String(init?.body ?? ""));
      for (const [k, v] of params.entries()) seenTokenForm[k] = v;
      return new Response(
        JSON.stringify({
          access_token: "fresh-access-123",
          refresh_token: "fresh-refresh-456",
          expires_in: 3600,
          scope: "https://mail.google.com/ openid email",
          id_token: makeFakeJwt({ email: "alice@example.com" }),
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    return new Response("{}", { status: 404 });
  }) as typeof fetch;

  // 1. Happy path + wrong state ignored before real state arrives
  const res = await runMailBrowserOAuthFlow({
    input: { preset: "gmail", emailHint: "alice@example.com", clientId: "cid-1" },
    fetchImpl: mockFetch,
    timeoutMs: 5_000,
    openExternal: async (authUrlStr) => {
      const authUrl = new URL(authUrlStr);
      assert.equal(authUrl.searchParams.get("code_challenge_method"), "S256");
      const redirectUri = authUrl.searchParams.get("redirect_uri")!;
      assert.match(redirectUri, /^http:\/\/127\.0\.0\.1:\d+\/oauth\/callback$/);
      const state = authUrl.searchParams.get("state")!;

      // Spoofed state must be rejected with HTTP 400 and not resolve flow
      const badRes = await fetch(`${redirectUri}?code=evil&state=wrong-state`);
      assert.equal(badRes.status, 400);

      // Valid callback
      const okRes = await fetch(`${redirectUri}?code=good-code&state=${encodeURIComponent(state)}`);
      assert.equal(okRes.status, 200);
    },
  });
  assert.equal(res.provider, "google");
  assert.equal(res.tokens.email, "alice@example.com");
  assert.equal(res.tokens.accessToken, "fresh-access-123");
  assert.equal(res.tokens.refreshToken, "fresh-refresh-456");
  assert.equal(seenTokenForm.grant_type, "authorization_code");
  assert.equal(seenTokenForm.code, "good-code");
  assert.ok(seenTokenForm.code_verifier && seenTokenForm.code_verifier.length >= 43);

  // 2. Email hint mismatch rejected cleanly
  await assert.rejects(
    () =>
      runMailBrowserOAuthFlow({
        input: { preset: "gmail", emailHint: "other@example.com", clientId: "cid-1" },
        fetchImpl: mockFetch,
        timeoutMs: 5_000,
        openExternal: async (authUrlStr) => {
          const authUrl = new URL(authUrlStr);
          const redirectUri = authUrl.searchParams.get("redirect_uri")!;
          const state = authUrl.searchParams.get("state")!;
          await fetch(`${redirectUri}?code=good-code&state=${encodeURIComponent(state)}`);
        },
      }),
    /不一致/
  );

  // 3. User cancel (error=access_denied)
  await assert.rejects(
    () =>
      runMailBrowserOAuthFlow({
        input: { preset: "outlook", clientId: "cid-ms" },
        fetchImpl: mockFetch,
        timeoutMs: 5_000,
        openExternal: async (authUrlStr) => {
          const authUrl = new URL(authUrlStr);
          const redirectUri = authUrl.searchParams.get("redirect_uri")!;
          const state = authUrl.searchParams.get("state")!;
          await fetch(`${redirectUri}?error=access_denied&state=${encodeURIComponent(state)}`);
        },
      }),
    /取消|拒绝|授权/
  );
});

test("B2-01 MailOAuthCredentialManager single-flight refresh, rotation, permanent revocation vs transient error", async () => {
  const nowMs = Date.now();
  const initial = makeOAuthAccount({
    oauthExpiresAt: new Date(nowMs + MAIL_OAUTH_REFRESH_LEEWAY_MS - 10_000).toISOString(),
  });
  const { store, accounts, updates } = makeMemoryOAuthStore([initial]);

  let tokenCalls = 0;
  let mode: "rotate" | "transient" | "revoked" = "rotate";
  const mockFetch = (async () => {
    tokenCalls += 1;
    await new Promise((r) => setTimeout(r, 25));
    if (mode === "rotate") {
      return new Response(
        JSON.stringify({
          access_token: "rotated-access-v2",
          refresh_token: "rotated-refresh-v2",
          expires_in: 3600,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    if (mode === "transient") {
      return new Response(JSON.stringify({ error: "temporarily_unavailable" }), {
        status: 503,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ error: "invalid_grant", error_description: "Token revoked" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;

  const manager = new MailOAuthCredentialManager(store, mockFetch, () => nowMs);

  // Concurrent callers share a single in-flight refresh and rotate refresh token atomically
  const [r1, r2, r3] = await Promise.all([
    manager.ensureFreshAccount(accounts[0]!),
    manager.ensureFreshAccount(accounts[0]!),
    manager.ensureFreshAccount(accounts[0]!),
  ]);
  assert.equal(tokenCalls, 1, "Single-flight lock must coalesce concurrent refreshes into 1 HTTP call");
  assert.equal(r1.oauthAccessToken, "rotated-access-v2");
  assert.equal(r2.oauthRefreshToken, "rotated-refresh-v2");
  assert.equal(r3.oauthNeedsReauth, false);
  assert.equal(updates.length, 1);

  // Transient error preserves refresh token and does NOT mark permanent reauth
  mode = "transient";
  await assert.rejects(
    () => manager.ensureFreshAccount(accounts[0]!, { forceRefresh: true }),
    (err: unknown) => err instanceof MailOAuthError && err.permanent === false
  );
  assert.equal(accounts[0]!.oauthRefreshToken, "rotated-refresh-v2");
  assert.equal(accounts[0]!.oauthNeedsReauth, false);

  // Permanent invalid_grant marks oauthNeedsReauth=true and stops future refresh HTTP calls
  mode = "revoked";
  await assert.rejects(
    () => manager.ensureFreshAccount(accounts[0]!, { forceRefresh: true }),
    (err: unknown) => err instanceof MailOAuthError && err.permanent === true
  );
  assert.equal(accounts[0]!.oauthNeedsReauth, true);
  const callsAfterRevoke = tokenCalls;
  await assert.rejects(
    () => manager.ensureFreshAccount(accounts[0]!),
    (err: unknown) => err instanceof MailOAuthError && err.permanent === true
  );
  assert.equal(tokenCalls, callsAfterRevoke, "Revoked account must not retry token endpoint");
});

test("B2-01 Backup sanitize/restore scrubs OAuth refresh tokens and flags oauthNeedsReauth on new machine", () => {
  const rawAccounts = [
    {
      id: "mail-bak-1",
      name: "OAuth Gmail",
      preset: "gmail",
      email: "backup-user@example.com",
      imapHost: "imap.gmail.com",
      imapPort: 993,
      imapTls: true,
      smtpHost: "smtp.gmail.com",
      smtpPort: 465,
      smtpTls: true,
      username: "backup-user@example.com",
      authType: "xoauth2",
      oauthProvider: "google",
      oauthClientId: "cid-backup",
      oauthAccessToken: "secret-access-token",
      oauthRefreshToken: "secret-refresh-token",
      encryptedOauthRefreshToken: "enc-v1:secret-cipher",
      oauthScopes: ["https://mail.google.com/"],
      capabilities: { inbox: true, sent: true, smtp: true },
      enabled: true,
      domainScope: "work",
    },
  ];
  const sanitized = sanitizeConfig("mail-accounts.json", rawAccounts) as Array<Record<string, unknown>>;
  const sanitizedStr = JSON.stringify(sanitized);
  assert.ok(!sanitizedStr.includes("secret-refresh-token"), "Backup must never leak raw refresh token");
  assert.ok(!sanitizedStr.includes("secret-access-token"), "Backup must never leak raw access token");
  assert.ok(!sanitizedStr.includes("enc-v1:secret-cipher"), "Backup must never leak encrypted refresh token");

  // Restore onto clean machine (no existing mail-accounts.json) -> flags oauthNeedsReauth=true
  const cleanRestore = restoreConfig("mail-accounts.json", Buffer.from(sanitizedStr, "utf8"));
  const cleanParsed = JSON.parse(cleanRestore.contents.toString("utf8")) as Array<Record<string, unknown>>;
  assert.equal(cleanParsed.length, 1);
  assert.equal(cleanParsed[0]!.authType, "xoauth2");
  assert.equal(cleanParsed[0]!.oauthNeedsReauth, true);
  assert.equal(cleanParsed[0]!.encryptedOauthRefreshToken, "");

  // Restore onto same machine with matching binding -> preserves local encryptedOauthRefreshToken
  const sameDeviceRestore = restoreConfig(
    "mail-accounts.json",
    Buffer.from(sanitizedStr, "utf8"),
    Buffer.from(JSON.stringify(rawAccounts), "utf8")
  );
  const sameParsed = JSON.parse(sameDeviceRestore.contents.toString("utf8")) as Array<
    Record<string, unknown>
  >;
  assert.equal(sameParsed[0]!.encryptedOauthRefreshToken, "enc-v1:secret-cipher");
  assert.ok(!sameParsed[0]!.oauthNeedsReauth);
});

test("B2-03 optionProbe extraction, duplicate-name disambiguation, account mismatch guard, and multi-group expansion", async (t) => {
  // 1. Extraction + duplicate-name disambiguation + unsafe ID rejection
  const probeSpec = {
    argsTemplate: ["chat", "+chat-list", "--format", "json"],
    itemsPath: "chats",
    valuePath: "chatId",
    labelPath: "title",
    orgPath: "orgName",
    identityKindPath: "identity",
    maxItems: 10,
  };
  const extracted = extractOptionProbeItems(
    JSON.stringify({
      chats: [
        { chatId: "cid_alpha_0001", title: "研发讨论群", orgName: "一事业部", identity: "user" },
        { chatId: "cid_beta_0002", title: "研发讨论群", orgName: "二事业部", identity: "bot" },
        { chatId: "--evil-flag", title: "注入测试" },
      ],
      nextCursor: "cursor-page-2",
    }),
    probeSpec
  );
  assert.equal(extracted.items.length, 2);
  assert.equal(extracted.nextCursor, "cursor-page-2");
  assert.equal(extracted.items[0]!.identityKind, "user");
  assert.equal(extracted.items[1]!.identityKind, "bot");
  assert.ok(extracted.items[0]!.subtitle?.includes("一事业部"));
  assert.ok(extracted.items[1]!.subtitle?.includes("二事业部"));
  assert.notEqual(extracted.items[0]!.subtitle, extracted.items[1]!.subtitle);

  // 2. Serialization & 10-group cap + account isolation
  const twelve = Array.from({ length: 12 }, (_, idx) => ({
    id: `grp_${idx + 1}`,
    label: `群 ${idx + 1}`,
    account: idx < 11 ? "corp-a" : "corp-b",
  }));
  const rawSetting = JSON.stringify(twelve);
  const corpA = parseMultiSelectSetting(rawSetting, {
    account: "corp-a",
    maxItems: MAX_CONNECTOR_GROUPS_PER_ACCOUNT,
  });
  const corpB = parseMultiSelectSetting(rawSetting, {
    account: "corp-b",
    maxItems: MAX_CONNECTOR_GROUPS_PER_ACCOUNT,
  });
  assert.equal(corpA.length, 10, "Must enforce 10-group cap per account");
  assert.equal(corpB.length, 1, "Other account entries must remain isolated");
  assert.equal(corpB[0]!.id, "grp_12");
  assert.deepEqual(parseMultiGroupSenseId(formatMultiGroupSenseId("group_messages", "cid_1")), {
    baseSenseId: "group_messages",
    groupId: "cid_1",
  });

  // 3. End-to-end prepareCli multi-group expansion + trusted optionProbe with mid-probe account switch rejection
  const root = await mkdtemp(join(tmpdir(), "veloom-b203-"));
  t.after(async () => {
    await moveToSystemTrash(root);
  });
  const bundledPluginsDir = resolve(process.cwd(), "plugins");
  const fakeBinDir = join(root, "bin");
  await mkdir(fakeBinDir, { recursive: true });
  const counterFile = join(root, "auth-call-count.txt");
  const flipFlagFile = join(root, "flip-account.flag");
  const fakeDwsPath = join(fakeBinDir, process.platform === "win32" ? "dws.cmd" : "dws");
  const dwsJsBody = [
    `import { existsSync, readFileSync, writeFileSync } from "node:fs";`,
    `const args = process.argv.slice(2);`,
    `if (args[0] === "--version") { console.log("0.3.0"); process.exit(0); }`,
    `if (args[0] === "auth" && args[1] === "status") {`,
    `  const cFile = ${JSON.stringify(counterFile)};`,
    `  const fFile = ${JSON.stringify(flipFlagFile)};`,
    `  let n = 0;`,
    `  try { n = Number(readFileSync(cFile, "utf8")) || 0; } catch {}`,
    `  writeFileSync(cFile, String(n + 1));`,
    `  const flip = existsSync(fFile) && n >= 1;`,
    `  console.log(JSON.stringify({ authenticated: true, user: { name: flip ? "other-user" : "alice", unionId: flip ? "u2" : "u1" } }));`,
    `  process.exit(0);`,
    `}`,
    `if (args[0] === "chat" && args[1] === "+chat-list") {`,
    `  console.log(JSON.stringify({ chats: [{ openConversationId: "cid_1", title: "项目群", corpName: "总部" }, { openConversationId: "cid_2", title: "项目群", corpName: "分部" }] }));`,
    `  process.exit(0);`,
    `}`,
    `console.log("{}");`,
  ].join("\n");
  if (process.platform === "win32") {
    await writeFile(join(fakeBinDir, "dws-impl.mjs"), dwsJsBody, "utf8");
    await writeFile(fakeDwsPath, `@echo off\r\nnode "${join(fakeBinDir, "dws-impl.mjs")}" %*\r\n`, "utf8");
  } else {
    await writeFile(fakeDwsPath, `#!/usr/bin/env node\n${dwsJsBody}\n`, "utf8");
    await chmod(fakeDwsPath, 0o755);
  }

  const dingtalkTpl = JSON.parse(
    await readFile(join(bundledPluginsDir, "templates", "dingtalk", "plugin.json"), "utf8")
  ) as Record<string, unknown>;
  const userDir = join(root, "plugins", "veloom.connector.dingtalk");
  await mkdir(userDir, { recursive: true });
  await writeFile(join(userDir, "plugin.json"), JSON.stringify(dingtalkTpl, null, 2), "utf8");
  const selectedThree = serializeMultiSelectSetting([
    { id: "cid_1", label: "产品群", org: "总部" },
    { id: "cid_2", label: "研发群", org: "总部" },
    { id: "cid_3", label: "客户群", org: "华东" },
  ]);
  await writeFile(
    join(root, "plugins.state.json"),
    JSON.stringify({
      enabled: { "veloom.connector.dingtalk": true },
      settings: {
        "veloom.connector.dingtalk": {
          cliCommand: fakeDwsPath,
          selectedGroups: selectedThree,
        },
      },
    }),
    "utf8"
  );

  const store = new ConfigStore(root, bundledPluginsDir);
  const plugins = await store.listPlugins();
  const dingtalk = plugins.find((p) => p.id === "veloom.connector.dingtalk")!;
  assert.ok(dingtalk);

  const host = {
    bundledPluginsDir,
    dataDir: root,
    configStore: store as never,
    extensionConnections: undefined as never,
  };
  const prepared = await prepareCli(
    host,
    { instance: "cli:veloom.connector.dingtalk", label: dingtalk.name, kind: "cli" },
    dingtalk
  );
  const groupSpecs = prepared.specs.filter((s) => s.senseId.startsWith("group_messages::"));
  assert.equal(groupSpecs.length, 3, "Three selected groups must expand into 3 independent ReadSpecs");
  assert.deepEqual(
    groupSpecs.map((s) => s.senseId),
    ["group_messages::cid_1", "group_messages::cid_2", "group_messages::cid_3"]
  );
  assert.deepEqual(
    groupSpecs.map((s) => s.settingsOverride?.defaultGroupId),
    ["cid_1", "cid_2", "cid_3"]
  );

  // Trusted optionProbe happy path
  const probeOk = await probePluginSettingOptions({
    host,
    plugin: dingtalk,
    request: { pluginId: dingtalk.id, settingKey: "selectedGroups" },
  });
  assert.equal(probeOk.ok, true);
  assert.equal(probeOk.items.length, 2);
  assert.ok(probeOk.items[0]!.subtitle?.includes("总部"));
  assert.ok(probeOk.items[1]!.subtitle?.includes("分部"));

  // Undeclared settingKey rejected
  const probeDenied = await probePluginSettingOptions({
    host,
    plugin: dingtalk,
    request: { pluginId: dingtalk.id, settingKey: "notDeclared" },
  });
  assert.equal(probeDenied.ok, false);

  // Account switch during probe rejected cleanly
  await writeFile(counterFile, "0", "utf8");
  await writeFile(flipFlagFile, "1", "utf8");
  const probeMismatch = await probePluginSettingOptions({
    host,
    plugin: dingtalk,
    request: { pluginId: dingtalk.id, settingKey: "selectedGroups" },
  });
  assert.equal(probeMismatch.ok, false);
  assert.match(probeMismatch.error ?? "", /账号|切换|核实|变化/);
});

test("B2-04 macOS EventKit list parsing, immutable calendarIdentifier binding across rename, and RFC 5545 .ics export", () => {
  // 1. parseMacCalendarList + permission denial
  const okList = parseMacCalendarList(
    JSON.stringify({
      calendars: [
        {
          calendarIdentifier: "EK-UUID-WORK-001",
          title: "工作日程",
          sourceTitle: "iCloud",
          sourceIdentifier: "SRC-1",
          allowsContentModifications: true,
          isSubscribed: false,
        },
        {
          calendarIdentifier: "EK-UUID-HOLIDAY-002",
          title: "中国节假日",
          sourceTitle: "已订阅",
          sourceIdentifier: "SRC-2",
          allowsContentModifications: false,
          isSubscribed: true,
        },
      ],
    })
  );
  assert.equal(okList.ok, true);
  assert.equal(okList.calendars.length, 2);
  const workCal = okList.calendars.find((c) => c.calendarIdentifier === "EK-UUID-WORK-001")!;
  const holidayCal = okList.calendars.find((c) => c.calendarIdentifier === "EK-UUID-HOLIDAY-002")!;
  assert.equal(workCal.allowsContentModifications, true);
  assert.equal(holidayCal.allowsContentModifications, false);

  const denied = parseMacCalendarList("permission");
  assert.equal(denied.ok, false);
  assert.equal(denied.permissionDenied, true);

  // 2. macSnapshot missing & ambiguous handling
  const decRange = {
    from: Date.parse("2026-12-01T00:00:00.000Z"),
    until: Date.parse("2026-12-31T00:00:00.000Z"),
    asOf: Date.parse("2026-12-15T00:00:00.000Z"),
  };
  assert.throws(() => macSnapshot("missing", decRange), /找不到|删除|重命名/);
  assert.throws(() => macSnapshot("ambiguous", decRange), /唯一同名/);

  // 3. calendarBinding stays identical after calendar rename when calendarIdentifier is bound
  const feedBefore: CalendarFeedConfig = {
    id: "cal-1",
    name: "工作",
    sourceKind: "macos_calendar",
    location: "旧工作名称",
    calendarIdentifier: "EK-UUID-WORK-001",
    sourceTitle: "iCloud",
    allowsWrite: true,
    enabled: true,
    domainScope: "work",
  };
  const feedRenamed: CalendarFeedConfig = {
    ...feedBefore,
    location: "新工作名称（已重命名）",
  };
  const b1 = calendarBinding(feedBefore, "details");
  const b2 = calendarBinding(feedRenamed, "details");
  assert.equal(b1.fingerprint, b2.fingerprint, "Binding fingerprint must remain stable across rename");
  assert.equal(b1.clearScope, b2.clearScope, "Clear boundary scope must remain stable across rename");

  // 4. CalendarIcsBuilder: RFC 5545 CRLF, UTF-8 <=75 octet folding, timezone, all-day exclusive DTEND, attendees
  const longChineseDesc =
    "项目评审会议纪要与议程说明，包含逗号,分号;反斜杠\\和换行\n第二行用于测试超长中文字符及表情符号🚀的按字节折行逻辑不会切碎多字节UTF8编码。";
  const built = buildCalendarIcs({
    uidSeed: "evt-phase3-1",
    title: "Q4 采购与研发联合评审会（超长中文标题验证折行逻辑不会破坏字符编码）",
    startIso: "2026-07-15T14:30:00.000Z",
    endIso: "2026-07-15T15:30:00.000Z",
    timezone: "Asia/Shanghai",
    location: "A座 1201, 会议室; 东区",
    description: longChineseDesc,
    attendeeEmails: ["alice@example.com", "不是邮箱的张三", "bob@contoso.org"],
  });
  assert.ok(built.ics.includes("\r\n"), "Must use CRLF line endings");
  assert.ok(!built.ics.replaceAll("\r\n", "").includes("\n"), "Must not contain bare LF");
  assert.ok(built.ics.includes("BEGIN:VCALENDAR\r\n"));
  assert.ok(built.ics.includes("BEGIN:VEVENT\r\n"));
  assert.ok(built.ics.includes("DTSTART;TZID=Asia/Shanghai:20260715T223000\r\n"));
  assert.ok(built.ics.includes("DTEND;TZID=Asia/Shanghai:20260715T233000\r\n"));
  assert.ok(built.ics.includes("ATTENDEE;RSVP=FALSE:mailto:alice@example.com\r\n"));
  assert.ok(built.ics.includes("ATTENDEE;RSVP=FALSE:mailto:bob@contoso.org\r\n"));
  assert.ok(!built.ics.includes("不是邮箱的张三"), "Non-email display names must never become ATTENDEE");

  for (const line of built.ics.split("\r\n")) {
    const octets = Buffer.byteLength(line, "utf8");
    assert.ok(octets <= 75, `Folded line exceeded 75 octets (${octets}): ${line}`);
    assert.ok(!line.includes("\uFFFD"), "UTF-8 folding must never produce replacement characters");
  }
  const unfolded = built.ics.replaceAll("\r\n ", "");
  assert.ok(unfolded.includes(escapeIcsText("A座 1201, 会议室; 东区")));
  assert.ok(unfolded.includes("🚀"));

  // Multi-day all-day event uses VALUE=DATE with exclusive next-day DTEND
  const allDay = buildCalendarIcs({
    uidSeed: "evt-allday-1",
    title: "年度团建",
    startIso: "2026-10-01T00:00:00.000Z",
    endIso: "2026-10-03T00:00:00.000Z",
    allDay: true,
    timezone: "UTC",
  });
  assert.ok(allDay.ics.includes("DTSTART;VALUE=DATE:20261001\r\n"));
  assert.ok(allDay.ics.includes("DTEND;VALUE=DATE:20261004\r\n"));
  assert.equal(isValidAttendeeEmail("user@company.cn"), true);
  assert.equal(isValidAttendeeEmail("张三"), false);
  assert.ok(Buffer.byteLength(foldIcsLineUtf8(`SUMMARY:${"中".repeat(40)}`).split("\r\n")[0]!, "utf8") <= 75);
});
