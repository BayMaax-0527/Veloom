import assert from "node:assert/strict";
import { mkdtemp, realpath } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import type { MainRuntime } from "../apps/desktop/src/MainRuntime.js";
import { askSingleEdit } from "../apps/desktop/src/TaskAuthorization.js";
import { DEFAULT_PERMISSION_POLICY } from "../packages/config-store/src/StoreHelpers.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import type { ApiProviderProfile, PermissionRequestPayload } from "../packages/shared/src/Types.js";

const stub =
  "data:text/javascript," +
  encodeURIComponent(
    "export const net={},app={},BrowserWindow={},Menu={},Tray={},ipcMain={},shell={},dialog={},globalShortcut={}," +
      "nativeTheme={},session={},safeStorage={},screen={},nativeImage={},protocol={};" +
      "export class Notification { static isSupported() { return false; } }"
  );
const hook = registerHooks({
  resolve(name, context, next) {
    if (name === "./ComputerUseMonitorHub.js")
      return {
        shortCircuit: true,
        url:
          "data:text/javascript," +
          encodeURIComponent(
            "export class ComputerUseMonitorHub {onPendingAuth(){} onAuthResolved(){} dispose(){}}"
          ),
      };
    return name === "electron" ? { shortCircuit: true, url: stub } : next(name, context);
  },
});
const { net } = (await import(stub)) as { net: { fetch: typeof fetch } };
const { compactSessionHistory } = await import("../apps/desktop/src/SettingsSystemIpc.js");
const { isolateCodex } = await import("../apps/desktop/src/MainIpcCliAgents.js");
const { BackupDatabaseTransaction, exportDatabase, readBackupDatabases } = await import(
  "../apps/desktop/src/BackupDatabase.js"
);
const { BackupFileTransaction } = await import("../apps/desktop/src/BackupFiles.js");
hook.deregister();

function fixture(t: TestContext) {
  const db = new VeloomDatabase(":memory:");
  t.after(() => db.close());
  const project = db.upsertProject("fixture", process.cwd());
  const session = db.createSession(project.id, "api:p", "source");
  const id = session.id;
  const profile: ApiProviderProfile = {
    id: "p",
    name: "fixture",
    protocol: "openai-compatible",
    baseUrl: "https://example.invalid/v1",
    apiKey: "test-only",
    enabled: true,
    defaultModel: "m",
    models: ["m"],
  };
  const profiles = [profile, { ...profile, id: "other", baseUrl: "https://other.invalid/v1" }];
  const cards: PermissionRequestPayload[] = [];
  const requests: string[] = [];
  const policy = {
    ...DEFAULT_PERMISSION_POLICY,
    rememberSessionApprovals: true,
    requireConfirmForShell: true,
    shellAllowPatterns: [],
  };
  const decision = { choose: "allow_once", after: () => {}, notices: [] as string[] };
  const rt = {
    db,
    configStore: { listApiProfiles: async () => profiles, getPermissionPolicy: async () => policy },
    activeTurns: new Map(),
    pendingPermissions: new Map(),
    pendingElicitations: new Map(),
    apiSessionApprovedPermissions: new Map(),
    liveSessions: new Map(),
    liveSessionRevision: 0,
    sessionRevisions: new Map(),
    sessionConfigUpdates: new Map(),
    deferredSessionReloads: new Set(),
    cachedPreferences: {
      agent: { autoCompactKeepRecentMessages: 2, autoCompactEnabled: true },
      notifications: {},
    },
    mainWindow: {
      isDestroyed: () => false,
      webContents: {
        isDestroyed: () => false,
        send: (_channel: string, event: { type: string; request: PermissionRequestPayload }) => {
          if (event.type === "notice") decision.notices.push(JSON.stringify(event));
          if (event.type !== "permission_request") return;
          const card = event.request;
          cards.push(card);
          const item = rt.pendingPermissions.get(card.requestId);
          assert.ok(item, "even synchronous responses must see a pending request");
          rt.pendingPermissions.delete(card.requestId);
          item.resolve(decision.choose);
          decision.after();
        },
      },
    },
  } as unknown as MainRuntime;
  net.fetch = async (url, init) => {
    requests.push(String(url) + " " + String(init?.body));
    assert.equal(init?.redirect, "error");
    return new Response('data: {"choices":[{"delta":{"content":"SUMMARY"}}]}\n\ndata: [DONE]\n\n', {
      headers: { "content-type": "text/event-stream" },
    });
  };
  function pair(count: number, length = 0) {
    for (let n = 0; n < count; n++)
      for (const role of ["user", "assistant"] as const) {
        db.addMessage({
          sessionId: id,
          role,
          content: role + n + "_" + "x".repeat(length) + "TAIL" + n,
          providerId: session.providerId,
        });
      }
  }
  return { db, project, session, id, profile, profiles, cards, requests, policy, decision, rt, pair };
}

test("T13 single edits never inherit application or session access", async () => {
  const p = { kind: "edit", title: "check target", summary: "single file", permKey: "one" };
  assert.equal(await askSingleEdit(p, undefined), false);
  assert.equal(await askSingleEdit(p, async () => true, AbortSignal.abort()), false);
  let count = 0;
  const controller = new AbortController();
  assert.equal(
    await askSingleEdit(
      p,
      async (req) => {
        count++;
        assert.ok(req.onceOnly);
        controller.abort();
        return true;
      },
      controller.signal
    ),
    false
  );
  assert.equal(
    await askSingleEdit(p, async () => {
      count++;
      return true;
    }),
    true
  );
  assert.equal(count, 2);
});

import { readdir } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { scopedHistory } from "../apps/desktop/src/ConversationHistory.js";
import {
  DESKTOP_MIGRATIONS,
  getMigrationBackupDir,
  runDesktopMigrations,
} from "../apps/desktop/src/DatabaseMigrations.js";

test("C09 only a verified Codex CLI can use the temporary adapter, with no silent fallback", () => {
  const provider = {
    id: "codex",
    cliVersion: "codex-cli 0.172.0",
    cliPath: "/fixture/codex",
    launchCommand: "official",
    label: "Codex",
    ready: true,
  } as Parameters<typeof isolateCodex>[0];
  const isolated = isolateCodex(provider, "/fixture");
  assert.ok(isolated.launchArgs?.[0]?.endsWith("CodexEphemeral.mjs"));
  assert.equal(isolated.launchCommand, process.execPath);
  assert.equal(isolateCodex(provider, "/fixture", false), provider);
  for (const cliVersion of ["", "0.172.1", "0.172.0-dev"]) {
    const blocked = isolateCodex({ ...provider, cliVersion }, "/fixture");
    assert.equal(blocked.ready, false);
    assert.equal(blocked.launchCommand, null);
  }
});

test("C06 C10 migrate a populated v4 workspace, reopen it, then merge an older backup without widening history", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "VeloomHistory")));
  t.after(async () => {
    await moveToSystemTrash(root);
  });
  const path = join(root, "veloom.sqlite");
  const raw = new DatabaseSync(path);
  try {
    runDesktopMigrations(raw, { steps: DESKTOP_MIGRATIONS.filter((s) => s.version <= 4) });
    assert.ok(
      !raw
        .prepare("PRAGMA table_info(sessions)")
        .all()
        .some((c) => c.name === "history_scope_json")
    );
    raw.exec(`
    INSERT INTO projects (id,name,path,created_at,last_opened_at) VALUES ('p','fixture','/fixture','1','1');
    INSERT INTO sessions (id,project_id,provider_id,title,created_at,updated_at,acp_session_id) VALUES ('s','p','api:p','fixture','1','1','shared');
    INSERT INTO messages (id,session_id,role,content,created_at) VALUES ('m','s','user','EXCLUDED','1');
  `);
  } finally {
    raw.close();
  }
  const old = exportDatabase(root, { conversationScope: "all" })!;
  const db = new VeloomDatabase(path);
  try {
    assert.equal(db.historyScope("s")?.recipient, "unverified");
    assert.ok((await readdir(getMigrationBackupDir(path))).some((file) => file.startsWith("veloom-pre-v5-")));
    db.saveHistoryScope("s", {
      provider: "api:p",
      model: "m",
      recipient: "local-only-binding",
      stream: "old-stream",
      exclude: ["m"],
      materials: {},
    });
    db.addMessage({ sessionId: "s", role: "user", content: "CURRENT" });
  } finally {
    db.close();
  }
  const snapshot = exportDatabase(root, { conversationScope: "all" })!;
  assert.doesNotMatch(JSON.stringify(snapshot), /local-only-binding|old-stream/);
  for (const backup of [old, snapshot]) {
    const tx = new BackupDatabaseTransaction(new BackupFileTransaction());
    const input = readBackupDatabases(
      new Map([["state/workspace.json", Buffer.from(JSON.stringify(backup))]])
    );
    try {
      tx.prepare(root, input);
      tx.commit();
    } finally {
      await tx.close(false);
    }
    const reopened = new VeloomDatabase(path);
    try {
      const scope = reopened.historyScope("s");
      assert.equal(scope?.recipient, "unverified");
      assert.notEqual(scope?.stream, "old-stream");
      assert.equal(reopened.listMessages("s").length, 2);
      assert.deepEqual(
        scopedHistory(reopened.listMessages("s"), scope).map((m) => m.content),
        ["CURRENT"]
      );
    } finally {
      reopened.close();
    }
  }
});

test("C03 C10 a restored CLI scope needs a confirmed destination before compression", async (t) => {
  const { db, rt, id, pair } = fixture(t);
  pair(5);
  db.updateSessionConfig(id, { providerId: "codex", modelId: "gpt-6-luna" });
  db.saveHistoryScope(id, {
    provider: "codex",
    model: "gpt-6-luna",
    recipient: "unverified",
    stream: "restored",
    materials: {},
    exclude: [],
  });
  let calls = 0;
  Object.assign(rt, {
    cliAgentInstaller: {
      loadCachedDynamicRecipes: async () => {
        calls++;
        throw new Error("unexpected launch");
      },
    },
  });
  const result = await compactSessionHistory(rt, id);
  assert.equal(result.ok, false);
  assert.equal(calls, 0);
  assert.equal(db.listMessages(id).length, 10);
});

test("T02 T05 retries retain restrictions without transferring full access or an API preset to ACP", async () => {
  const { retryAccess } = await import("../packages/shared/src/TaskAccess.js");
  const { DEFAULT_IPC_ARGS_SCHEMAS: schemas } = await import("../apps/desktop/src/IpcSchemas.js");
  const chosen = {
    providerId: "api:a",
    modelId: "m",
    preset: "full" as const,
    readOnly: true,
    noDesktop: true,
  };
  const retry = schemas["veloom:chat:retryFromMessage"];
  const args = ["s", "msg", undefined, undefined];
  const restricted = { ...chosen, preset: "ask" };
  assert.deepEqual(retry.parse([...args, retryAccess(chosen)]), [...args, restricted]);
  assert.equal(retry.safeParse([...args, chosen]).success, false);
  const next = { providerId: "api:b", modelId: "n" };
  assert.equal(retryAccess(chosen, { providerId: "codex", modelId: "luna" }), undefined);
  const request = { sessionId: "s", messageId: "msg", mode: "new_branch", target: next };
  const switched = schemas["veloom:chat:retryWithModel"];
  assert.deepEqual(switched.parse([{ ...request, access: retryAccess(chosen, next) }]), [
    { ...request, access: { ...restricted, ...next } },
  ]);
  for (const preset of ["full", "assist"]) {
    assert.equal(switched.safeParse([{ ...request, access: { ...chosen, ...next, preset } }]).success, false);
  }
});
