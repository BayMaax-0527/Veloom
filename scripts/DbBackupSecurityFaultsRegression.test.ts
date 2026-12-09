import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { ConfigStore } from "../packages/config-store/src/Store.js";
import { LoomKernel, withSpaceSerialLock } from "../packages/context-loom/src/Index.js";
import { readCanvasDrafts } from "../packages/shared/src/CanvasState.js";
import type { ApiProviderProfile } from "../packages/shared/src/Types.js";
import { exportSanitizedBackupBuffer, restoreSanitizedBackupBuffer } from "../apps/desktop/src/BackupArchive.js";
import { inspectHostPathsForChat } from "../apps/desktop/src/ChatAttachments.js";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import { createDirectApiLoomPhaseRunner } from "../apps/desktop/src/LoomRunner.js";
import { discardGitFile, getGitDiff } from "../apps/desktop/src/ProjectDevtools.js";
import { TaskScheduler } from "../apps/desktop/src/Scheduler.js";
import {
  isBlockedSensitiveHostPath,
  validateCliProbeRequest,
  validateElectronFetchUrl,
} from "../apps/desktop/src/SecurityRules.js";

function makeTempDir(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

test("Scheduler tick survives duplicate (task_id, scheduled_at) slot after backup restore and bad tasks", () => {
  const dir = makeTempDir("veloom-b2-sched-");
  const db = new VeloomDatabase(join(dir, "veloom.sqlite"));
  try {
    const project = db.upsertProject("P", dir);
    const task = db.upsertScheduledTask({
      name: "Daily",
      projectId: project.id,
      enabled: true,
      cron: "0 9 * * *",
      providerId: "codex",
      prompt: "run",
    });
    const slot = "2027-01-01T09:00:00.000Z";
    const run = db.createTaskRun(task, slot, null);
    assert.ok(run);
    db.finishTaskRun(run.id, task.id, { status: "succeeded", summary: "ok", output: "ok" });

    // Simulate backup restore rolling back last_scheduled_at while local scheduled_task_runs retains slot
    const raw = new DatabaseSync(join(dir, "veloom.sqlite"));
    raw.prepare("UPDATE scheduled_tasks SET last_scheduled_at = NULL, schedule_since = '2026-12-31T00:00:00.000Z', last_run_status = 'running' WHERE id = ?").run(task.id);
    raw.close();

    // recoverInterruptedTaskRuns must reset orphan last_run_status='running' too
    db.recoverInterruptedTaskRuns();
    assert.equal(db.getScheduledTask(task.id)?.lastRunStatus, "failed");

    // createTaskRun must NOT throw SQLITE_CONSTRAINT_UNIQUE; it advances last_scheduled_at safely
    const dupe = db.createTaskRun(db.getScheduledTask(task.id)!, slot, null);
    assert.equal(dupe, null);
    assert.equal(db.getScheduledTask(task.id)?.lastScheduledAt, slot);

    // Scheduler.tick must isolate errors and not crash startup
    const scheduler = new TaskScheduler({
      db,
      execute: async () => {},
      onRunUpdated: () => {},
      now: () => new Date("2027-01-01T09:05:00.000Z"),
    });
    assert.doesNotThrow(() => scheduler.tick());
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Database forkSessionFromMessage updates FTS5, LIKE escapes %/_, and compaction removes only snapshotted IDs", () => {
  const dir = makeTempDir("veloom-b2-db-");
  const db = new VeloomDatabase(join(dir, "veloom.sqlite"));
  try {
    const project = db.upsertProject("P", dir);
    const sess = db.createSession(project.id, "api:x", "源对话");
    const m1 = db.addMessage({ sessionId: sess.id, role: "user", content: "独特锚点关键词 alpha_100% 讨论" });
    const m2 = db.addMessage({ sessionId: sess.id, role: "assistant", content: "第一轮回复" });
    const m3 = db.addMessage({ sessionId: sess.id, role: "user", content: "普通对话内容" });

    const forked = db.forkSessionFromMessage(sess.id, m2.id);
    const hits = db.searchMessages("独特锚点关键词", project.id, 10);
    assert.ok(hits.some((h) => h.sessionId === forked.id), "forked session must be indexed in FTS5");

    // Escaped LIKE must not treat % as wildcard matching unrelated sessions
    const s2 = db.createSession(project.id, "api:x", "无关会话");
    db.addMessage({ sessionId: s2.id, role: "user", content: "完全不包含百分号的内容" });
    const pctHits = db.listSessions(project.id, "%");
    assert.deepEqual(new Set(pctHits.map((s) => s.id)), new Set([sess.id, forked.id]));
    assert.equal(pctHits.some((s) => s.id === s2.id), false);

    // Compaction with explicit compactedMessageIds keeps newly arrived m3 + m4 untouched
    const m4 = db.addMessage({ sessionId: sess.id, role: "assistant", content: "新到达的回复" });
    const comp = db.replaceSessionMessagesWithCompaction(sess.id, "摘要内容", 2, [m1.id, m2.id]);
    assert.equal(comp.compactedCount, 2);
    const remaining = db.listMessages(sess.id);
    assert.ok(remaining.some((m) => m.id === m3.id));
    assert.ok(remaining.some((m) => m.id === m4.id));
    assert.ok(remaining.some((m) => m.role === "system" && m.content === "摘要内容"));
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Direct API Loom phase runner throws on abort instead of silently succeeding", async () => {
  const controller = new AbortController();
  controller.abort(new Error("timeout"));
  const profile: ApiProviderProfile = {
    id: "p1",
    name: "Test",
    protocol: "openai-compatible",
    baseUrl: "https://api.test/v1",
    apiKey: "k",
    models: ["m"],
    defaultModel: "m",
    enabled: true,
  };
  const runner = createDirectApiLoomPhaseRunner({
    profile,
    signal: controller.signal,
    fetchImpl: (async () => new Response("", { status: 200 })) as typeof fetch,
  });
  await assert.rejects(
    () =>
      runner({
        phase: "distill",
        cycleRunId: "c1",
        systemPrompt: "sys",
        workingMemoryPrompt: "wm",
        allowedTools: [],
        executeTool: () => ({}),
      }),
    /timeout|abort|取消/i
  );
});

test("readCanvasDrafts skips corrupt JSON files and Backup restores cleanly over empty default personal-workspace + Loom UNIQUE rows", async () => {
  const dir = makeTempDir("veloom-b2-backup-");
  try {
    // 1. Corrupt draft file must not crash startup
    const draftsDir = join(dir, "drafts");
    mkdirSync(draftsDir, { recursive: true });
    writeFileSync(join(draftsDir, "corrupt.json"), "{broken json");
    writeFileSync(
      join(draftsDir, "valid.json"),
      JSON.stringify({
        draftId: "d1",
        targetId: "a.md",
        filePath: join(dir, "a.md"),
        originalText: "old",
        replacement: "new",
        rationale: "fix",
        status: "pending",
        createdAt: "2026-12-09T00:00:00Z",
        baseRevision: "rev1",
      })
    );
    const loaded = await readCanvasDrafts(draftsDir);
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0].draftId, "d1");

    // 2. Backup restore reconciles empty auto-created personal-workspace + Loom slug/mirror_fingerprint UNIQUE conflicts
    const src = join(dir, "src");
    const dst = join(dir, "dst");
    mkdirSync(join(dst, "personal-workspace"), { recursive: true });
    const sharedPersonalPath = join(dst, "personal-workspace");
    const srcDb = new VeloomDatabase(join(src, "veloom.sqlite"));
    const pSrc = srcDb.upsertProject("个人工作区", sharedPersonalPath);
    const srcLoom = new LoomKernel({ dataRoot: src, projectId: "default" });
    const srcEv = srcLoom.recordEvidence({
      sourceKind: "chat_window",
      sourceLocator: "test",
      channelId: "chat",
      isolationKey: "src-ev",
      eventAt: "2026-12-09T00:00:00Z",
      excerpt: "证据 1",
    });
    srcLoom.upsertDoc({
      title: "核心规范",
      role: "playbook",
      body: "# 核心规范\n\n备份版本正文",
      semanticSummary: "备份版本",
      eventAt: "2026-12-09T00:00:00Z",
      evidenceVersionIds: [srcEv.record.versionId],
    });
    srcLoom.close();
    srcDb.close();

    const { buffer } = await exportSanitizedBackupBuffer({ dataDir: src });

    // Fresh reinstall target has an auto-created empty personal-workspace with different UUID + conflicting Loom doc slug
    const dstDb = new VeloomDatabase(join(dst, "veloom.sqlite"));
    const pDst = dstDb.upsertProject("个人工作区", sharedPersonalPath);
    assert.notEqual(pDst.id, pSrc.id);
    dstDb.close();
    const dstLoom = new LoomKernel({ dataRoot: dst, projectId: "default" });
    const dstEv = dstLoom.recordEvidence({
      sourceKind: "chat_window",
      sourceLocator: "test",
      channelId: "chat",
      isolationKey: "dst-ev",
      eventAt: "2026-12-08T00:00:00Z",
      excerpt: "证据 1",
    });
    dstLoom.upsertDoc({
      title: "核心规范",
      role: "playbook",
      body: "# 核心规范\n\n本地冲突正文",
      semanticSummary: "本地版本",
      eventAt: "2026-12-08T00:00:00Z",
      evidenceVersionIds: [dstEv.record.versionId],
    });
    dstLoom.close();

    const restored = await restoreSanitizedBackupBuffer({ dataDir: dst, zipBuffer: buffer });
    assert.equal(restored.ok, true, restored.error);
    const verifyDb = new VeloomDatabase(join(dst, "veloom.sqlite"));
    assert.equal(verifyDb.getProject(pSrc.id)?.path, sharedPersonalPath);
    verifyDb.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ConfigStore refuses to wipe corrupt preferences.json on partial write and supports atomic setHiddenCliProvider", async () => {
  const dir = makeTempDir("veloom-b2-cfg-");
  try {
    const cfgDir = join(dir, "config");
    mkdirSync(cfgDir, { recursive: true });
    const store = new ConfigStore(cfgDir, join(dir, "bundled"));
    await store.setAppPreferences({ theme: "dark" });
    const p1 = await store.setHiddenCliProvider("codex", true);
    assert.ok(p1.hiddenCliProviders.includes("codex"));
    const p2 = await store.setHiddenCliProvider("codex", false);
    assert.ok(!p2.hiddenCliProviders.includes("codex"));

    // Corrupt preferences.json must abort writes instead of overwriting with defaults
    writeFileSync(join(cfgDir, "preferences.json"), "{corrupt");
    await assert.rejects(() => store.setAppPreferences({ theme: "light" }), /避免清空现有配置/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Security boundaries block probeCli shells/flags, non-HTTP electronFetch, sensitive local paths, and Git symlink/tracked-unlink bypasses", async () => {
  // 1. probeCli validation
  assert.equal(validateCliProbeRequest("dws", ["--version"]).ok, true);
  assert.equal(validateCliProbeRequest("/bin/sh", ["-c", "id"]).ok, false);
  assert.equal(validateCliProbeRequest("python3", ["-c", "print(1)"]).ok, false);
  assert.equal(validateCliProbeRequest("node", ["--eval", "process.exit()"]).ok, false);

  // 2. electronFetch URL validation
  assert.equal(validateElectronFetchUrl("https://api.example.com/v1"), "https://api.example.com/v1");
  assert.throws(() => validateElectronFetchUrl("file:///etc/passwd"), /安全策略/);
  assert.throws(() => validateElectronFetchUrl("veloom-media://abc"), /安全策略/);

  // 3. Sensitive host paths & inspectHostPathsForChat
  const dir = makeTempDir("veloom-b2-sec-");
  try {
    const dataDir = join(dir, "veloom-data");
    const wsDir = join(dataDir, "personal-workspace");
    mkdirSync(wsDir, { recursive: true });
    const secretEnv = join(wsDir, ".env");
    const dbFile = join(dataDir, "veloom.sqlite");
    const normalFile = join(wsDir, "notes.md");
    writeFileSync(secretEnv, "SECRET=1");
    writeFileSync(dbFile, "sqlite");
    writeFileSync(normalFile, "hello");

    assert.equal(isBlockedSensitiveHostPath({ realTargetPath: dbFile, dataDir, allowedDataSubdirs: [wsDir] }).blocked, true);
    assert.equal(isBlockedSensitiveHostPath({ realTargetPath: secretEnv, dataDir, allowedDataSubdirs: [wsDir] }).blocked, true);
    assert.equal(isBlockedSensitiveHostPath({ realTargetPath: normalFile, dataDir, allowedDataSubdirs: [wsDir] }).blocked, false);

    const authSet = new Set<string>();
    const intake = await inspectHostPathsForChat({
      rawPaths: [secretEnv, dbFile, normalFile],
      projectRoot: wsDir,
      authorizedLocalPaths: authSet,
      dataDir,
      allowedDataSubdirs: [wsDir],
    });
    assert.equal(intake.attachments.length, 1);
    assert.equal(intake.attachments[0].name, "notes.md");
    assert.equal(authSet.has(secretEnv), false);
    assert.equal(authSet.has(dbFile), false);

    // 4. ProjectDevtools Git symlink escape, [id] literal pathspec, and forged isUntracked=true on tracked file
    const repo = join(dir, "repo");
    const outside = join(dir, "outside.txt");
    mkdirSync(join(repo, "pages"), { recursive: true });
    writeFileSync(outside, "top-secret");
    execFileSync("git", ["init"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
    const bracketFile = join(repo, "pages", "[id].tsx");
    writeFileSync(bracketFile, "export const v = 1;\n");
    execFileSync("git", ["add", "--", "pages/[id].tsx"], { cwd: repo });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repo });
    writeFileSync(bracketFile, "export const v = 2;\n");

    // Bracket path must work literally via GIT_LITERAL_PATHSPECS=1
    const diff = await getGitDiff(repo, "pages/[id].tsx", false);
    assert.ok(diff.patch.includes("+export const v = 2;"));

    // Forged isUntracked=true on tracked file must NOT delete/trash it; must git checkout instead
    let trashed: string | null = null;
    await discardGitFile(repo, "pages/[id].tsx", true, async (p) => {
      trashed = p;
    });
    assert.equal(trashed, null);

    // Symlink escaping repo must be rejected
    symlinkSync(outside, join(repo, "escape.txt"));
    await assert.rejects(() => getGitDiff(repo, "escape.txt", false), /符号链接/);

    // Re-entrant withSpaceSerialLock must not deadlock nested calls
    const nestedVal = await withSpaceSerialLock("default", async () => {
      return withSpaceSerialLock("default", async () => 42);
    });
    assert.equal(nestedVal, 42);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
