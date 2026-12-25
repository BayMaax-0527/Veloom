import assert from "node:assert/strict";
import { mkdtemp, realpath, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import { isCancelledAssistantMessage } from "../apps/desktop/src/DatabaseMessages.js";
import type { MainRuntime } from "../apps/desktop/src/MainRuntime.js";
import { DEFAULT_PERMISSION_POLICY } from "../packages/config-store/src/StoreHelpers.js";
import { formatAttachmentKindLabel } from "../packages/shared/src/AttachmentTypes.js";
import { getBlockedClaudePolicyReason } from "../packages/shared/src/BlockedProviders.js";
import { getActiveLocale, setActiveLocale } from "../packages/shared/src/I18n.js";
import { formatUserFacingLoomIssue } from "../packages/shared/src/LoomIssueFormatter.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import { checkTaskAccess } from "../packages/shared/src/TaskAccess.js";
import type {
  ApiProviderProfile,
  PermissionRequestPayload,
  ProviderInfo,
  StreamEvent,
} from "../packages/shared/src/Types.js";
import {
  buildWelcomeContextSnapshot,
  buildWelcomeGreetingPrompt,
} from "../packages/shared/src/WelcomeGreetingHelpers.js";
import {
  extractCuaTargetAppName,
  isComputerUsePermissionRequest,
} from "../packages/ui/src/components/ComputerUseAuthCard.js";

const electronStub =
  "data:text/javascript," +
  encodeURIComponent(
    "export const net={},app={},BrowserWindow={},Menu={},Tray={},ipcMain={},shell={},dialog={},globalShortcut={}," +
      "nativeTheme={},session={},safeStorage={},screen={},nativeImage={},protocol={};" +
      "export class Notification { static isSupported() { return false; } }"
  );
const hook = registerHooks({
  resolve(name, context, next) {
    return name === "electron" ? { shortCircuit: true, url: electronStub } : next(name, context);
  },
});
const { BackupDatabaseTransaction, exportDatabase, readBackupDatabases } = await import(
  "../apps/desktop/src/BackupDatabase.js"
);
const { BackupFileTransaction } = await import("../apps/desktop/src/BackupFiles.js");
const { localExcerpt } = await import("../apps/desktop/src/ChatHandoff.js");
const { briefForcedSearchError, saveCancelledAssistant } = await import(
  "../apps/desktop/src/ChatTurnPersistence.js"
);
const { requestDirectPermission } = await import("../apps/desktop/src/DirectPermission.js");
const { isolateCodex } = await import("../apps/desktop/src/MainIpcCliAgents.js");
const { generateApiAutoSessionTitle } = await import("../apps/desktop/src/SessionAutoTitle.js");
const { extractUnambiguousSearchMcpQuery } = await import("../apps/desktop/src/WorkspaceTools.js");
const { executeWorkspaceOfficeGenerate } = await import("../apps/desktop/src/WorkspaceToolsCommand.js");
const { hostSearchProviderLabel } = await import("../apps/desktop/src/WorkspaceWebSearch.js");
hook.deregister();

async function tempDir(t: TestContext, prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  t.after(async () => {
    await moveToSystemTrash(dir).catch(() => {});
  });
  return dir;
}

function makeProfile(overrides: Partial<ApiProviderProfile> = {}): ApiProviderProfile {
  return {
    id: "p",
    name: "Test API",
    protocol: "openai-compatible",
    baseUrl: "https://api.openai.com/v1",
    apiKey: "test-key",
    enabled: true,
    defaultModel: "gpt-4o",
    models: ["gpt-4o"],
    ...overrides,
  };
}

test("C-P0-2: saveCancelledAssistant commits unverified scope and prepends handoff notice", (t) => {
  const db = new VeloomDatabase(":memory:");
  t.after(() => db.close());
  const project = db.upsertProject("p", process.cwd());
  const session = db.createSession(project.id, "api:b", "cancel-test");
  const events: StreamEvent[] = [];
  let committed = false;
  const rt = {
    db,
    mainWindow: {
      isDestroyed: () => false,
      webContents: { send: (_ch: string, ev: StreamEvent) => events.push(ev) },
    },
  } as unknown as MainRuntime;

  const saved = saveCancelledAssistant({
    rt,
    sessionId: session.id,
    providerId: "api:b",
    rawBlocks: [{ id: "t1", type: "text", text: "partial output" }],
    handoffNotice: {
      id: "handoff-s1",
      type: "notice",
      severity: "info",
      title: "带入本机摘录",
      description: "api:b",
    },
    commitCancelled: () => {
      committed = true;
      db.saveHistoryScope(session.id, {
        provider: "api:b",
        model: "m-b",
        stream: "s1",
        salt: "salt-1",
        recipient: "unverified",
        exclude: [],
        materials: {},
      });
    },
  });

  assert.equal(committed, true);
  assert.equal(db.historyScope(session.id)?.recipient, "unverified");
  assert.equal(saved.blocks?.[0]?.type, "notice");
  assert.equal(saved.blocks?.[0]?.id, "handoff-s1");
  assert.equal(isCancelledAssistantMessage(saved), true);
  assert.equal(events.at(-1)?.type, "turn_completed");
});

test("C-P0-3: forkSessionForModelRetry preserves original anchor providerId and seeds unverified scope", (t) => {
  const db = new VeloomDatabase(":memory:");
  t.after(() => db.close());
  const project = db.upsertProject("p", process.cwd());
  const source = db.createSession(project.id, "api:a", "origin");
  db.updateSessionConfig(source.id, { modelId: "model-a" });
  const anchor = db.addMessage({
    sessionId: source.id,
    role: "user",
    content: "Sensitive source question",
    providerId: "api:a",
  });
  db.addMessage({
    sessionId: source.id,
    role: "assistant",
    content: "Origin reply",
    providerId: "api:a",
  });
  assert.equal(db.historyScope(source.id), null);

  const forked = db.forkSessionForModelRetry({
    sessionId: source.id,
    messageId: anchor.id,
    target: { providerId: "api:b", modelId: "model-b" },
    targetLabel: "Model B",
  });
  const forkedMessages = db.listMessages(forked.session.id);
  assert.equal(forkedMessages.length, 1);
  assert.equal(forkedMessages[0]?.providerId, "api:a");
  const forkedScope = db.historyScope(forked.session.id);
  assert.ok(forkedScope);
  assert.equal(forkedScope.provider, "api:a");
  assert.equal(forkedScope.recipient, "unverified");
});

test("C-P1-4: forkSessionFromMessage across an independent-start boundary sets unverified scope for re-confirmation", (t) => {
  const db = new VeloomDatabase(":memory:");
  t.after(() => db.close());
  const project = db.upsertProject("p", process.cwd());
  const source = db.createSession(project.id, "api:b", "boundary-fork");
  db.updateSessionConfig(source.id, { modelId: "m-b" });
  const m1 = db.addMessage({ sessionId: source.id, role: "user", content: "old q", providerId: "api:a" });
  const m2 = db.addMessage({
    sessionId: source.id,
    role: "assistant",
    content: "old a",
    providerId: "api:a",
  });
  const m3 = db.addMessage({ sessionId: source.id, role: "user", content: "new q", providerId: "api:b" });
  db.saveHistoryScope(source.id, {
    provider: "api:b",
    model: "m-b",
    stream: "s-2",
    salt: "salt-2",
    recipient: "hash-b",
    exclude: [m1.id, m2.id],
    materials: {},
    summary: { through: m2.id, text: "older summary" },
  });

  const forked = db.forkSessionFromMessage(source.id, m2.id);
  const scope = db.historyScope(forked.id);
  assert.ok(scope);
  assert.equal(scope.recipient, "unverified");
  assert.equal(scope.summary, undefined);
  assert.deepEqual(scope.exclude, []);
  assert.notEqual(m3.id, m2.id);
});

test("C-P1-5: @conversation mention snapshot respects scopedHistory exclusions", (t) => {
  const db = new VeloomDatabase(":memory:");
  t.after(() => db.close());
  const project = db.upsertProject("p", process.cwd());
  const source = db.createSession(project.id, "api:b", "secret-chat");
  const excluded = db.addMessage({
    sessionId: source.id,
    role: "user",
    content: "SECRET_BEFORE_INDEPENDENT_START",
    providerId: "api:a",
  });
  db.addMessage({
    sessionId: source.id,
    role: "user",
    content: "VISIBLE_AFTER_BOUNDARY",
    providerId: "api:b",
  });
  db.saveHistoryScope(source.id, {
    provider: "api:b",
    model: "m-b",
    stream: "s-b",
    salt: "salt-b",
    recipient: "hash-b",
    exclude: [excluded.id],
    materials: {},
  });

  const target = db.createSession(project.id, "api:b", "target-chat");
  const saved = db.addMessage({
    sessionId: target.id,
    role: "user",
    content: "Refer to previous chat",
    attachments: [{ id: "att-1", kind: "conversation", name: source.title, sessionId: source.id }],
    providerId: "api:b",
  });
  const promptAtts = db.getMessageAttachmentsForPrompt(saved);
  const resolvedText = promptAtts[0]?.resolvedReferenceText ?? "";
  assert.match(resolvedText, /VISIBLE_AFTER_BOUNDARY/);
  assert.doesNotMatch(resolvedText, /SECRET_BEFORE_INDEPENDENT_START/);
});

test("C-P0-4 & C-P1-9: BackupDatabase preserves summary-less boundary, fails closed on corrupt scope, and v5 migration is idempotent", async (t) => {
  const dir = await tempDir(t, "veloom-backup-audit-");
  const localPath = join(dir, "veloom.sqlite");

  const localDb = new VeloomDatabase(localPath);
  const project = localDb.upsertProject("proj", dir);
  const sess = localDb.createSession(project.id, "api:b", "merge-test");
  localDb.updateSessionConfig(sess.id, { modelId: "m-b" });
  const m1 = localDb.addMessage({ sessionId: sess.id, role: "user", content: "m1" });
  const m2 = localDb.addMessage({ sessionId: sess.id, role: "assistant", content: "m2" });
  // Local has summary-less independent start with [m2, m1] ordering
  localDb.saveHistoryScope(sess.id, {
    provider: "api:b",
    model: "m-b",
    stream: "local-s",
    salt: "local-salt",
    recipient: "local-hash",
    exclude: [m2.id, m1.id],
    materials: {},
  });
  localDb.close();

  // Build snapshot whose scope has the SAME exclude set [m1, m2] PLUS an older summary
  const snapshot = exportDatabase(dir, { conversationScope: "all" })!;
  const backupWithSummary = structuredClone(snapshot);
  const sessRow = backupWithSummary.tables.sessions?.find((r) => r.id === sess.id);
  assert.ok(sessRow);
  sessRow.history_scope_json = JSON.stringify({
    provider: "api:b",
    model: "m-b",
    stream: "old-s",
    salt: "old-salt",
    recipient: "old-hash",
    exclude: [m1.id, m2.id],
    materials: {},
    summary: { through: m2.id, text: "SHOULD_NOT_RESURRECT" },
  });

  const tx = new BackupDatabaseTransaction(new BackupFileTransaction());
  const parsed = readBackupDatabases(
    new Map([["state/workspace.json", Buffer.from(JSON.stringify(backupWithSummary))]])
  );
  try {
    tx.prepare(dir, parsed);
    tx.commit();
  } finally {
    await tx.close(false);
  }

  const mergedDb = new VeloomDatabase(localPath);
  const mergedScope = mergedDb.historyScope(sess.id);
  mergedDb.close();
  assert.ok(mergedScope);
  assert.equal(mergedScope.summary, undefined);

  // Corrupt history_scope_json: exportDatabase fails closed (null) and readBackupDatabases rejects corrupt scope
  const corruptSql = new DatabaseSync(localPath);
  corruptSql.prepare("UPDATE sessions SET history_scope_json = ? WHERE id = ?").run("{corrupt", sess.id);
  corruptSql.close();
  const safeExport = exportDatabase(dir, { conversationScope: "all" })!;
  const exportedSession = safeExport.tables.sessions?.find((r) => r.id === sess.id);
  assert.equal(JSON.parse(String(exportedSession?.history_scope_json ?? "null"))?.recipient, "unverified");

  const corruptSnapshot = structuredClone(safeExport);
  const badRow = corruptSnapshot.tables.sessions?.find((r) => r.id === sess.id);
  assert.ok(badRow);
  badRow.history_scope_json = "{corrupt";
  assert.throws(
    () =>
      readBackupDatabases(new Map([["state/workspace.json", Buffer.from(JSON.stringify(corruptSnapshot))]])),
    /无法确认历史范围/
  );

  // v5 migration idempotency when column already exists on user_version = 4
  const v4Path = join(dir, "v4-precol.db");
  const v4Db = new VeloomDatabase(v4Path);
  v4Db.close();
  const rawV4 = new DatabaseSync(v4Path);
  rawV4.exec("DELETE FROM schema_migrations WHERE version >= 5; PRAGMA user_version = 4;");
  rawV4.close();
  const upgraded = new VeloomDatabase(v4Path);
  assert.equal(upgraded.listProjects().length, 0);
  upgraded.close();
});

test("C-P0-5: isolateCodex preserves needs_login, validates exact 0.172.0, and checks adapter existence", async (t) => {
  const emptyRoot = await tempDir(t, "veloom-no-codex-adapter-");
  const baseCodex: ProviderInfo = {
    id: "codex",
    label: "Codex",
    vendor: "OpenAI",
    protocol: "acp-adapter",
    cliInstalled: true,
    ready: true,
    cliPath: "/usr/local/bin/codex",
    cliVersion: "codex-cli 0.172.0",
    authStatus: "needs_login",
    adapterAvailable: true,
    launchCommand: "codex-acp",
    launchArgs: [],
  };

  // Needs login stays ready: false even when version matches
  const needsLogin = isolateCodex(baseCodex, emptyRoot, true, false);
  assert.equal(needsLogin.ready, false);
  assert.equal(needsLogin.launchCommand, process.execPath);

  // Missing CodexEphemeral.mjs fails closed when requireAdapterExists=true
  const missingAdapter = isolateCodex({ ...baseCodex, authStatus: "authenticated" }, emptyRoot, true, true);
  assert.equal(missingAdapter.ready, false);
  assert.equal(missingAdapter.adapterAvailable, false);
  assert.equal(missingAdapter.launchCommand, null);

  // Version boundary rejects 0.172.0-beta and 10.172.0
  const beta = isolateCodex({ ...baseCodex, cliVersion: "0.172.0-beta.1" }, emptyRoot, true, false);
  assert.equal(beta.ready, false);
  assert.equal(beta.launchCommand, null);
  const major10 = isolateCodex({ ...baseCodex, cliVersion: "10.172.0" }, emptyRoot, true, false);
  assert.equal(major10.ready, false);
});

test("P-P0-2: forced non-disableable search models are blocked on brief and skipped in auto-title", async () => {
  const forcedProfile = makeProfile({
    defaultModel: "gpt-4o-search-preview",
    models: ["gpt-4o-search-preview"],
  });
  const err = briefForcedSearchError(forcedProfile, "gpt-4o-search-preview");
  assert.ok(err);
  assert.match(err, /gpt-4o-search-preview/);

  const perplexityProfile = makeProfile({
    baseUrl: "https://api.perplexity.ai",
    defaultModel: "sonar",
    models: ["sonar"],
  });
  assert.equal(briefForcedSearchError(perplexityProfile, "sonar"), null);

  let fetched = 0;
  const autoTitle = await generateApiAutoSessionTitle({
    profile: forcedProfile,
    modelId: "gpt-4o-search-preview",
    userText: "Summarize our private budget review",
    assistantText: "Budget summary",
    fetchImpl: (async () => {
      fetched += 1;
      throw new Error("should not call network for forced-search model");
    }) as typeof fetch,
  });
  assert.equal(autoTitle.title, null);
  assert.equal(fetched, 0);
});

test("P-P1-2, P-P2-6 & P-L-3: Search MCP query extraction, office collision before permit, and full access model binding", async (t) => {
  // P-P1-2: unambiguous scalar search query vs opaque payload
  assert.equal(
    extractUnambiguousSearchMcpQuery({ query: "latest typescript 5.9", count: 5 }),
    "latest typescript 5.9"
  );
  assert.equal(extractUnambiguousSearchMcpQuery({ q: "veloom release" }), "veloom release");
  assert.equal(extractUnambiguousSearchMcpQuery({ query: "public", filter: { secret: true } }), undefined);
  assert.equal(extractUnambiguousSearchMcpQuery({ query: "a", url: "https://evil.invalid" }), undefined);

  // P-L-3: full preset requires non-null matching modelId when target modelId is known
  assert.throws(
    () => checkTaskAccess({ preset: "full", providerId: "api:p", modelId: null }, "api:p", "gpt-5"),
    /模型|授权|任务/
  );
  assert.doesNotThrow(() =>
    checkTaskAccess({ preset: "full", providerId: "api:p", modelId: "gpt-5" }, "api:p", "gpt-5")
  );

  // P-P2-6: Office generate resolves collision suffix (-2) BEFORE calling permit()
  const projectRoot = await tempDir(t, "veloom-office-permit-");
  const existing = join(projectRoot, "report.docx");
  await writeFile(existing, "already-here");
  let permittedPath = "";
  let permittedKey = "";
  const res = await executeWorkspaceOfficeGenerate({
    name: "veloom_generate_docx",
    args: { path: "report.docx", title: "Weekly", markdown: "# Hello" },
    projectRoot,
    resolveProjectTarget: async (raw) => join(projectRoot, raw),
    permit: async (perm) => {
      permittedPath = perm.file?.path ?? "";
      permittedKey = perm.permKey;
      return false;
    },
    denied: () => ({ outputText: "denied", isError: true }),
    onWrite: () => {},
  });
  assert.equal(res.isError, true);
  assert.equal(permittedPath, join(projectRoot, "report-2.docx"));
  assert.match(permittedKey, /report-2\.docx/);
});

test("Batch 6C: desktop and shared runtime helpers honor en-US locale parity and structured CUA metadata", async (t) => {
  const prevLocale = getActiveLocale();
  t.after(() => setActiveLocale(prevLocale));
  setActiveLocale("en-US");

  assert.equal(formatAttachmentKindLabel("plan.vmap"), "Mind Map");
  assert.equal(formatAttachmentKindLabel("sales.vchart"), "Chart");
  assert.equal(formatAttachmentKindLabel("photo.png"), "Image");
  assert.equal(formatAttachmentKindLabel("bundle.zip"), "Archive");
  assert.match(
    formatUserFacingLoomIssue("S1 · The operation was aborted due to timeout"),
    /^Extract · Model response timed out/
  );
  assert.match(
    getBlockedClaudePolicyReason(),
    /Claude CLI and Anthropic \/ Claude model access are disabled/
  );
  assert.equal(hostSearchProviderLabel("duckduckgo"), "DuckDuckGo (No key)");

  const excerpt = localExcerpt([
    {
      id: "1",
      sessionId: "s",
      role: "user",
      content: "earlier",
      thought: "",
      toolCalls: [],
      providerId: "api:p",
      createdAt: "2026-01-01T00:00:00Z",
    },
    {
      id: "2",
      sessionId: "s",
      role: "assistant",
      content: "reply",
      thought: "",
      toolCalls: [],
      providerId: "api:p",
      createdAt: "2026-01-01T00:00:01Z",
    },
    {
      id: "3",
      sessionId: "s",
      role: "user",
      content: "latest",
      thought: "",
      toolCalls: [],
      providerId: "api:p",
      createdAt: "2026-01-01T00:00:02Z",
    },
  ]);
  assert.match(excerpt, /^\[Local excerpt/);

  const snapshot = buildWelcomeContextSnapshot({
    projectName: "Veloom",
    now: new Date("2026-12-22T10:00:00Z"),
  });
  const enPrompt = buildWelcomeGreetingPrompt(snapshot, [], "en-US");
  assert.doesNotMatch(enPrompt.systemPrompt, /[\u4e00-\u9fff]/);
  assert.doesNotMatch(enPrompt.workingMemoryPrompt, /[\u4e00-\u9fff]/);

  const codexMismatch = isolateCodex(
    {
      id: "codex",
      label: "Codex",
      vendor: "OpenAI",
      protocol: "acp-adapter",
      cliInstalled: true,
      ready: true,
      cliPath: "/usr/local/bin/codex",
      cliVersion: "0.171.0",
      adapterAvailable: true,
      launchCommand: "codex-acp",
      launchArgs: [],
    },
    process.cwd(),
    true,
    false
  );
  assert.match(codexMismatch.label, /ephemeral session verified only on CLI 0\.172\.0/);

  // DirectPermission renders English option labels and propagates structured CUA metadata
  const cards: PermissionRequestPayload[] = [];
  const pendingPermissions = new Map<string, { sessionId: string; resolve: (v: string | null) => void }>();
  const controller = new AbortController();
  const rt = {
    activeTurns: new Map([["s-en", controller]]),
    liveSessionRevision: 1,
    sessionRevisions: new Map([["s-en", 1]]),
    apiSessionApprovedPermissions: new Map(),
    pendingPermissions,
    cachedPreferences: { notifications: { permissionNeededInBackground: false } },
    configStore: {
      getPermissionPolicy: async () => ({ ...DEFAULT_PERMISSION_POLICY, rememberSessionApprovals: true }),
    },
    mainWindow: {
      isDestroyed: () => false,
      isFocused: () => true,
      webContents: {
        send: (_ch: string, ev: StreamEvent) => {
          if (ev.type === "permission_request") {
            cards.push(ev.request);
            pendingPermissions.get(ev.request.requestId)?.resolve("allow_once");
          }
        },
      },
    },
  } as unknown as MainRuntime;

  const granted = await requestDirectPermission(rt, "s-en", {
    kind: "execute",
    title: 'Allow desktop control of "Calculator"',
    summary: "Click button",
    permKey: "cua_app::calculator",
    grantTask: () => {},
    cua: { targetApp: "Calculator", highRisk: false },
  });
  assert.equal(granted, true);
  assert.equal(cards.length, 1);
  assert.deepEqual(
    cards[0]?.options.map((o) => o.name),
    ["Allow for this task", "Allow once", "Allow similar actions in this session", "Deny"]
  );
  assert.equal(isComputerUsePermissionRequest(cards[0]!), true);
  assert.equal(extractCuaTargetAppName(cards[0]!.title, cards[0]!.cua), "Calculator");
  assert.equal(
    isComputerUsePermissionRequest({
      requestId: "r2",
      sessionId: "s-en",
      title: 'High-risk confirmation: control "Keychain Access"',
      kind: "execute",
      summary: "Access keychain",
      options: [],
    }),
    false
  );
  assert.equal(
    isComputerUsePermissionRequest({
      requestId: "r3",
      sessionId: "s-en",
      title: 'High-risk confirmation: control "Keychain Access"',
      kind: "execute",
      summary: "Access keychain",
      options: [],
      cua: { targetApp: "Keychain Access", highRisk: true },
    }),
    true
  );
  assert.equal(
    extractCuaTargetAppName('High-risk confirmation: control "Keychain Access"'),
    "Keychain Access"
  );
});
