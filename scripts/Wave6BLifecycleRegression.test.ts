import assert from "node:assert/strict";
import { createHash, sign as cryptoSign, generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  loadPersistedAgentRuntimeState,
  savePersistedAgentRuntimeState,
} from "../apps/desktop/src/AgentStatePersistence.js";
import { AgentTeamBoard } from "../apps/desktop/src/AgentTeamBoard.js";
import { AppAutoUpdater } from "../apps/desktop/src/AppAutoUpdater.js";
import {
  dismissStartupRecoveryNotice,
  readStartupRecoveryNotice,
  writeStartupRecoveryNotice,
} from "../apps/desktop/src/DatabaseSchema.js";
import { LocalCliSocketServer, resolveLocalCliEndpoint } from "../apps/desktop/src/DeepLinkAndLocalCli.js";
import { GoalDriver } from "../apps/desktop/src/GoalDriver.js";
import { sweepLongTermStorage } from "../apps/desktop/src/StorageHygiene.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "veloom-w6b-"));
  try {
    await fn(dir);
  } finally {
    await moveToSystemTrash(dir).catch(() => {});
  }
}

test("P2-R3-B-P2-4: POSIX LocalCli socket uses short 0o700 tmpdir path and destroys idle clients on stop", async () => {
  if (process.platform === "win32") return;
  await withTempDir(async (dir) => {
    const endpoint = resolveLocalCliEndpoint(dir, "darwin");
    assert.ok(endpoint.startsWith(tmpdir()), `expected endpoint under tmpdir, got ${endpoint}`);
    assert.ok(
      Buffer.byteLength(endpoint, "utf8") < 104,
      `expected sun_path < 104 bytes, got ${Buffer.byteLength(endpoint, "utf8")}`
    );

    const server = new LocalCliSocketServer({
      dataDir: dir,
      onDeepLink: () => {},
      getStatus: () => ({ ok: true }),
    });
    const started = await server.start();
    const idleClient = connect(started.endpoint);
    await new Promise<void>((resolve, reject) => {
      idleClient.once("connect", resolve);
      idleClient.once("error", reject);
    });

    const t0 = Date.now();
    await server.stop();
    const elapsed = Date.now() - t0;
    idleClient.destroy();
    assert.ok(elapsed < 1500, `stop() should not stall on idle socket, took ${elapsed}ms`);
  });
});

test("P2-R3-B-P2-2: AppAutoUpdater dedupes checkForUpdates, retries from error, and flags unsupported platform", async () => {
  await withTempDir(async (dir) => {
    const payload = Buffer.from("veloom-update-ok");
    const sha256 = createHash("sha256").update(payload).digest("hex");
    let checkCalls = 0;
    let downloadCalls = 0;
    const manifest = {
      version: "0.9.0",
      releaseDate: "2027-01-01",
      platforms: {
        "darwin-arm64": {
          url: "https://updates.example.invalid/veloom.bin",
          sha256,
          size: payload.byteLength,
        },
      },
    };
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const manifestText = JSON.stringify(manifest);
    const sigB64 = cryptoSign(null, Buffer.from(manifestText, "utf8"), privateKey).toString("base64");
    const updater = new AppAutoUpdater({
      currentVersion: "0.2.0",
      dataDir: dir,
      feedUrl: "https://updates.example.invalid/latest.json",
      publicKey: publicKeyPem,
      platformKey: "darwin-arm64",
      fetchImpl: async (url) => {
        if (String(url).endsWith("latest.json")) {
          checkCalls += 1;
          await new Promise((r) => setTimeout(r, 20));
          return new Response(manifestText, {
            status: 200,
            headers: { "content-type": "application/json", "x-veloom-signature": sigB64 },
          });
        }
        downloadCalls += 1;
        if (downloadCalls === 1) {
          return new Response("boom", { status: 503 });
        }
        return new Response(payload, { status: 200 });
      },
    });
    const [c1, c2] = await Promise.all([updater.checkForUpdates(), updater.checkForUpdates()]);
    assert.equal(checkCalls, 1);
    assert.equal(c1.state, "available");
    assert.equal(c2.state, "available");

    const firstTry = await updater.downloadAvailableUpdate();
    assert.equal(firstTry.state, "error");

    const retryTry = await updater.downloadAvailableUpdate();
    assert.equal(retryTry.state, "downloaded");
    assert.ok(retryTry.downloadedPath);

    const unsupportedUpdater = new AppAutoUpdater({
      currentVersion: "0.2.0",
      dataDir: dir,
      feedUrl: "https://updates.example.invalid/latest.json",
      publicKey: publicKeyPem,
      platformKey: "linux-riscv64",
      fetchImpl: async () =>
        new Response(manifestText, {
          status: 200,
          headers: { "content-type": "application/json", "x-veloom-signature": sigB64 },
        }),
    });
    const unsup = await unsupportedUpdater.checkForUpdates();
    assert.equal(unsup.state, "error");
    assert.match(unsup.error ?? "", /linux-riscv64/);
  });
});

test("P2-R3-B-P2-2: StorageHygiene sweeps stale .tmp and superseded version dirs under updates/", async () => {
  await withTempDir(async (dir) => {
    const oldMs = Date.now() - 20 * 24 * 60 * 60 * 1000;
    const oldDate = new Date(oldMs);
    const v1Dir = join(dir, "updates", "0.1.0");
    const v2Dir = join(dir, "updates", "0.2.0");
    mkdirSync(v1Dir, { recursive: true });
    mkdirSync(v2Dir, { recursive: true });
    const oldTmp = join(v2Dir, "pkg.bin.tmp");
    const oldPkg = join(v1Dir, "pkg.bin");
    const latestPkg = join(v2Dir, "pkg.bin");
    writeFileSync(oldTmp, "tmp");
    writeFileSync(oldPkg, "old");
    writeFileSync(latestPkg, "new");
    utimesSync(oldTmp, oldDate, oldDate);
    utimesSync(oldPkg, oldDate, oldDate);
    utimesSync(v1Dir, oldDate, oldDate);

    const report = await sweepLongTermStorage({ dataDir: dir, skipOsTmpdir: true });
    assert.ok(report.trashedUpdates >= 2);
    assert.equal(existsSync(oldTmp), false);
    assert.equal(existsSync(v1Dir), false);
    assert.equal(existsSync(latestPkg), true);
  });
});

test("P2-R3-B-P1-4: AgentStatePersistence and AgentTeamBoard normalize in_progress tasks to pending", async () => {
  await withTempDir(async (dir) => {
    await savePersistedAgentRuntimeState(dir, {
      version: 1,
      subagents: [],
      teamBoards: [
        {
          sessionId: "s1",
          tasks: [{ id: "t1", title: "Task", status: "in_progress", owner: "a1" }],
          messages: [],
          updatedAt: 123,
        },
      ],
    });
    const loaded = loadPersistedAgentRuntimeState(dir);
    assert.equal(loaded.teamBoards[0]?.tasks[0]?.status, "pending");

    const board = new AgentTeamBoard();
    board.hydrateFromSnapshot([
      {
        sessionId: "s2",
        tasks: [{ id: "t2", title: "Direct", status: "in_progress" }],
      },
    ]);
    assert.equal(board.getBoard("s2").tasks[0]?.status, "pending");
  });
});

test("P2-R2-C-P2-2: StartupRecoveryNotice write -> read -> dismiss round-trip", async () => {
  await withTempDir(async (dir) => {
    assert.equal(readStartupRecoveryNotice(dir), null);
    writeStartupRecoveryNotice(dir, {
      kind: "db_corrupted_quarantined",
      dbPath: join(dir, "veloom.sqlite"),
      quarantinedPath: join(dir, "backups", "corrupted", "veloom.sqlite"),
      backupDir: join(dir, "backups", "migrations"),
      error: "malformed",
      occurredAt: "2027-01-01T00:00:00.000Z",
    });
    const notice = readStartupRecoveryNotice(dir);
    assert.equal(notice?.kind, "db_corrupted_quarantined");
    assert.equal(notice?.error, "malformed");
    const dismissed = await dismissStartupRecoveryNotice(dir);
    assert.equal(dismissed, true);
    assert.equal(readStartupRecoveryNotice(dir), null);
  });
});

test("P2-R3-B-P1-4: GoalDriver.disposeAll emits null for previously cached sessions", () => {
  const updates: Array<{ sessionId: string; goal: unknown }> = [];
  const driver = new GoalDriver({
    getPersistedGoal: () => null,
    setPersistedGoal: () => {},
    sessionExists: () => true,
    onGoalUpdated: (payload) => updates.push(payload),
  });
  driver.createGoal("s-goal", "Ship it");
  updates.length = 0;
  driver.disposeAll();
  assert.deepEqual(
    updates.map((u) => [u.sessionId, u.goal]),
    [["s-goal", null]]
  );
});
