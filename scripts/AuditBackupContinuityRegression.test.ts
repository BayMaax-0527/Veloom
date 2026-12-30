import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import JSZip from "jszip";
import {
  exportBackupBuffer,
  inspectBackupBuffer,
  restoreBackupBuffer,
} from "../apps/desktop/src/BackupArchive.js";
import { copyProjectHistory } from "../apps/desktop/src/BackupIdentity.js";
import { runtimeArchive } from "../apps/desktop/src/BackupRuntime.js";
import { checkBackupSizes, readBackupArchiveZip } from "../apps/desktop/src/BackupZipIo.js";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import {
  createTurnCheckpointRecorder,
  rewindSessionFilesToMessage,
} from "../apps/desktop/src/TurnCheckpointService.js";
import { isolatedRoot } from "./fixtures/CoreSamples.js";

const providerId = "api:demo";
const privateMarker = "sk-" + "EXAMPLE_ONLY_NO_VALUE_000000";
async function createExample(t: TestContext, initial = "first") {
  const root = isolatedRoot(t);
  const dataDir = join(root, "data"),
    source = join(root, "alpha"),
    target = join(root, "beta");
  mkdirSync(source);
  mkdirSync(target);
  const path = join(dataDir, "veloom.sqlite"),
    db = new VeloomDatabase(path);
  try {
    const projectId = db.upsertProject("甲", source).id;
    const sessionId = db.createSession(projectId, providerId, "笔记 " + privateMarker).id;
    const first = db.addMessage({ sessionId, role: "user", content: "周报 " + privateMarker, providerId });
    const reply = db.addMessage({ sessionId, role: "assistant", content: "初稿", providerId });
    const file = join(source, "note.md");
    writeFileSync(file, initial);
    const recorder = createTurnCheckpointRecorder({
      db: db.getRawDatabase(),
      dataDir,
      sessionId,
      turnId: "t1",
      anchorMessageId: first.id,
    });
    await recorder.captureBeforeWrite(file);
    writeFileSync(file, "second");
    const task = db.upsertScheduledTask({
      projectId,
      name: "日报 " + privateMarker,
      providerId,
      enabled: false,
      cron: "0 8 * * *",
      prompt: "日报 " + privateMarker,
    });
    const run = db.createTaskRun(task, null, null);
    assert.ok(run);
    const panel = {
      owner: { kind: "chat" as const, blockId: "b", messageId: reply.id, sessionId },
      slot: 0,
      digest: "a".repeat(64),
    };
    db.surface({ ...panel, save: { revision: 0, changes: { memo: privateMarker } } });
    const pack = await exportBackupBuffer({ dataDir, scope: "project", projectId });
    return {
      root,
      dataDir,
      source,
      target,
      path,
      projectId,
      sessionId,
      first,
      reply,
      file,
      task,
      run,
      panel,
      pack,
    };
  } finally {
    db.close();
  }
}

test("F01 two restores at another path preserve source additions and import schedules and panels once", async (t) => {
  const x = await createExample(t);
  const local = new VeloomDatabase(x.path);
  local.addMessage({ sessionId: x.sessionId, role: "user", content: "仅留原项目", providerId });
  local.close();
  for (let i = 0; i < 2; i++) {
    const result = await restoreBackupBuffer({
      dataDir: x.dataDir,
      zipBuffer: x.pack.buffer,
      targetProjectPath: x.target,
    });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.restoredProjects?.[0]?.path, x.target);
  }
  const db = new VeloomDatabase(x.path);
  try {
    assert.equal(db.listSessions(x.projectId).length, 1);
    assert.equal(db.getSession(x.sessionId)?.projectId, x.projectId);
    assert.equal(db.listMessages(x.sessionId).at(-1)?.content, "仅留原项目");
    const copy = db.listProjects().find((p) => p.path === x.target)!;
    const sessions = db.listSessions(copy.id);
    assert.equal(sessions.length, 1);
    assert.notEqual(sessions[0]!.id, x.sessionId);
    const messages = db.listMessages(sessions[0]!.id);
    assert.equal(messages.length, 2);
    assert.notEqual(messages[0]!.id, x.first.id);
    assert.equal(
      db.surface({
        ...x.panel,
        owner: { ...x.panel.owner, sessionId: sessions[0]!.id, messageId: messages[1]!.id },
      }).revision,
      1
    );
    const raw = db.getRawDatabase();
    assert.equal(
      raw.prepare("SELECT count(*) n FROM scheduled_tasks WHERE project_id=? AND enabled=0").get(copy.id)?.n,
      1
    );
    assert.equal(raw.prepare("SELECT count(*) n FROM scheduled_task_runs").get()?.n, 2);
    assert.equal(
      raw.prepare("SELECT file_path FROM turn_checkpoints WHERE session_id=?").get(sessions[0]!.id)
        ?.file_path,
      join(x.target, "note.md")
    );
    assert.equal(raw.prepare("PRAGMA foreign_key_check").get(), undefined);
  } finally {
    db.close();
  }
});

test("F05 restoring an older revision cannot downgrade a form or an already finished job", async (t) => {
  const x = await createExample(t);
  const local = new VeloomDatabase(x.path);
  local.surface({ ...x.panel, save: { revision: 1, changes: { memo: "新输入" } } });
  local.finishTaskRun(x.run.id, x.task.id, { status: "succeeded", summary: "成功", output: "新交付" });
  local.close();
  const result = await restoreBackupBuffer({ dataDir: x.dataDir, zipBuffer: x.pack.buffer });
  assert.equal(result.ok, true, result.error);
  const db = new VeloomDatabase(x.path);
  try {
    db.recoverInterruptedTaskRuns();
    assert.equal(db.getTaskRun(x.run.id)?.status, "succeeded");
    assert.equal(db.getTaskRun(x.run.id)?.output, "新交付");
    assert.equal(db.surface(x.panel).revision, 2);
    assert.equal(db.surface(x.panel).changes.memo, "新输入");
  } finally {
    db.close();
  }
});

test("F06 F07 global and project scope and sanitization apply to all selected records, including snapshot content", async (t) => {
  const x = await createExample(t, privateMarker);
  const db = new VeloomDatabase(x.path);
  try {
    const archived = db.createSession(x.projectId, providerId, "归档引用").id;
    db.addMessage({ sessionId: archived, role: "assistant", content: "归档内容", providerId });
    db.getRawDatabase()
      .prepare("UPDATE sessions SET archived=1,loom_reference_enabled=1 WHERE id=?")
      .run(archived);
    for (const scope of ["project", "global"] as const)
      for (const conversationScope of ["none", "loom_only", "all"] as const) {
        const archive = await runtimeArchive(
          {
            dataDir: x.dataDir,
            db,
            configStore: { withBackupLock: (fn) => fn() },
            cachedPreferences: { autoBackup: { conversationScope } },
            loomCore: {
              refresh: async () => {},
              cancel: async () => {},
              snapshot: async () => {
                throw Error("unused");
              },
              restore: async () => "",
            },
          },
          scope === "project" ? { scope, projectId: x.projectId } : { scope }
        );
        const { archive: entries } = await readBackupArchiveZip(archive.buffer, false);
        const data = JSON.parse(
          entries.get(scope === "project" ? "state/project.json" : "state/workspace.json")!.toString()
        ).tables;
        const count = conversationScope === "all" ? 1 : 0;
        const referenced = conversationScope === "none" ? 0 : 1;
        assert.equal(data.sessions.length, count + referenced);
        assert.equal(data.messages.length, count * 2 + referenced);
        if (referenced)
          assert.equal(
            data.messages.find((m: { session_id: string }) => m.session_id === archived)?.content,
            "归档内容"
          );
        assert.equal(data.surface_states.length, count);
        assert.equal(data.turn_checkpoints.length, count);
        for (const bytes of entries.values()) assert.ok(!bytes.includes(privateMarker));
        assert.equal(
          [...entries.keys()].some((k) => k.endsWith(".blob")),
          false
        );
        if (count) assert.ok(archive.notice);
      }
    const encrypted = await exportBackupBuffer({
      dataDir: x.dataDir,
      scope: "project",
      projectId: x.projectId,
      encrypted: true,
      passphrase: "archive-demo-pass",
    });
    const fresh = join(x.root, "fresh");
    const restored = await restoreBackupBuffer({
      dataDir: fresh,
      zipBuffer: encrypted.buffer,
      passphrase: "archive-demo-pass",
    });
    assert.ok(restored.ok, restored.error);
    const other = new VeloomDatabase(join(fresh, "veloom.sqlite"));
    try {
      assert.equal(other.surface(x.panel).changes.memo, privateMarker);
      assert.ok(other.getSession(x.sessionId)?.title.includes(privateMarker));
    } finally {
      other.close();
    }
  } finally {
    db.close();
  }
});

for (const scenario of ["branch", "fresh"]) {
  test("F08 F09 file rewind resolves the selected anchor and original bytes in " + scenario, async (t) => {
    const x = await createExample(t);
    const dataDir = scenario === "fresh" ? join(x.root, "fresh") : x.dataDir;
    if (scenario === "branch") {
      const db = new VeloomDatabase(x.path);
      db.replaceTurnFrom({
        expectedIds: [x.first.id, x.reply.id],
        fromIndex: 0,
        user: { sessionId: x.sessionId, providerId, role: "user", content: "更新版" },
        assistant: { sessionId: x.sessionId, providerId, role: "assistant", content: "完成" },
      });
      db.close();
    }
    const result = await restoreBackupBuffer({ dataDir, zipBuffer: x.pack.buffer });
    assert.ok(result.ok, result.error);
    const db = new VeloomDatabase(join(dataDir, "veloom.sqlite"));
    try {
      const session = db.listSessions(x.projectId).find((s) => scenario === "fresh" || s.id !== x.sessionId)!;
      const undo = await rewindSessionFilesToMessage({
        db: db.getRawDatabase(),
        dataDir,
        sessionId: session.id,
        anchorMessageId: db.listMessages(session.id)[0]!.id,
        projectRoot: x.source,
      });
      assert.deepEqual(undo.skipped, []);
      assert.equal(undo.restored.length, 1);
      assert.equal(readFileSync(x.file, "utf8"), "first");
    } finally {
      db.close();
    }
  });
}

test("F03 F09 split project data is reassembled before import, missing parts or damaged snapshots cannot publish", async (t) => {
  const x = await createExample(t);
  const zip = await JSZip.loadAsync(x.pack.buffer);
  const state = "state/project.json";
  const data = await zip.file(state)!.async("nodebuffer");
  const manifest = JSON.parse(await zip.file("manifest.json")!.async("string"));
  const parts = [state + ".part1of2", state + ".part2of2"];
  const blob = manifest.files.find((k: string) => k.endsWith(".blob"));
  manifest.files = [...parts, blob];
  manifest.fileCount = manifest.files.length;
  const entry = zip.file("manifest.json", JSON.stringify(manifest)).file(parts[0]!, data.subarray(0, 100));
  const encode = () => entry.generateAsync({ type: "nodebuffer" });
  await assert.rejects(async () => inspectBackupBuffer(await encode()), /清单不完整/);
  await assert.rejects(async () => readBackupArchiveZip(await encode(), false));
  const missingPartZip = await JSZip.loadAsync(await encode());
  missingPartZip.file(
    "manifest.json",
    JSON.stringify({ ...manifest, files: [parts[0]!, blob], fileCount: 2 })
  );
  await assert.rejects(
    async () => inspectBackupBuffer(await missingPartZip.generateAsync({ type: "nodebuffer" })),
    /分块缺失/
  );
  entry.file(parts[1]!, data.subarray(100));
  assert.equal((await inspectBackupBuffer(await encode())).scope, "project");
  const combined = await readBackupArchiveZip(await encode(), false);
  assert.ok(combined.archive.get(state)!.equals(data));
  entry.file(blob, "modified");
  const restored = await restoreBackupBuffer({ dataDir: x.dataDir, zipBuffer: await encode() });
  assert.equal(restored.ok, false);
  assert.equal(readFileSync(x.file, "utf8"), "second");
  assert.throws(() => checkBackupSizes([128 * 1024 * 1024 + 1], 10));
  assert.throws(() => checkBackupSizes(Array(5).fill(128 * 1024 * 1024), 10));
});

test("audit follow-up: encrypted global metadata-only backup stays unredacted and copyProjectHistory handles edge cases", async (t) => {
  const x = await createExample(t);
  const encryptedMeta = await exportBackupBuffer({
    dataDir: x.dataDir,
    scope: "global",
    conversationScope: "none",
    encrypted: true,
    passphrase: "archive-demo-pass",
  });
  const fresh = join(x.root, "fresh-meta");
  const restored = await restoreBackupBuffer({
    dataDir: fresh,
    zipBuffer: encryptedMeta.buffer,
    passphrase: "archive-demo-pass",
  });
  assert.equal(restored.ok, true, restored.error);
  const db = new VeloomDatabase(join(fresh, "veloom.sqlite"));
  try {
    const tasks = db.listScheduledTasks(x.projectId);
    assert.equal(tasks.length, 1);
    assert.ok(tasks[0]!.prompt.includes(privateMarker));
    assert.equal(db.listSessions(x.projectId).length, 0);
  } finally {
    db.close();
  }

  const tables = {
    projects: [{ id: "p1", name: "orig", path: "" }],
    conversation_groups: [],
    sessions: [{ id: "s1", project_id: "p1", title: "t", history_scope_json: null }],
    messages: [{ id: "m1", session_id: "s1", attachments_json: "{malformed" }],
    scheduled_tasks: [],
    scheduled_task_runs: [],
    scheduled_mcp_read_grants: [],
    turn_checkpoints: [{ id: "c1", session_id: "s1", file_path: "/etc/passwd" }],
  };
  copyProjectHistory(tables, "p2", "", x.target);
  assert.deepEqual(tables.turn_checkpoints, []);
  assert.equal(tables.messages[0]!.attachments_json, "{malformed");
});
