import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";

test("a project from an existing database retains its history and scheduled settings when hidden and reopened", () => {
  const dir = mkdtempSync(join(tmpdir(), "veloom-project-history-"));
  const file = join(dir, "veloom.sqlite");
  const created = "2026-01-02T03:04:05.000Z";
  let db: VeloomDatabase | undefined;
  try {
    const old = new DatabaseSync(file);
    try {
      old.exec(`CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL, last_opened_at TEXT NOT NULL)`);
      old
        .prepare("INSERT INTO projects VALUES (?, ?, ?, ?, ?)")
        .run("old", "原项目名", dir, created, created);
    } finally {
      old.close();
    }
    db = new VeloomDatabase(file);
    const [project] = db.listProjects();
    assert.equal(project.id, "old");
    const session = db.createSession(project.id, "codex", "会话");
    const message = db.addMessage({ sessionId: session.id, role: "user", content: "历史记录" });
    const input = {
      projectId: project.id,
      name: "已启用",
      cron: "0 9 * * *",
      prompt: "报告",
      providerId: "codex",
    } as const;
    const enabled = db.upsertScheduledTask({ ...input, enabled: true });
    const disabled = db.upsertScheduledTask({ ...input, name: "已停用", enabled: false });
    db.grantScheduledRead(enabled.id, "read-note");
    const run = db.createTaskRun(enabled, null, null);
    assert.ok(run);
    db.finishTaskRun(run.id, enabled.id, { status: "succeeded", summary: "完成", output: "报告内容" });
    db.hideProject(project.id);
    db.close();
    db = undefined;

    db = new VeloomDatabase(file);
    assert.deepEqual(db.listProjects(), []);
    assert.equal(db.listProjects({ includeHidden: true })[0]?.id, project.id);
    assert.deepEqual(db.searchMessages("历史记录"), []);
    assert.deepEqual(
      db.listAllEnabledScheduledTasks().map((t) => t.id),
      []
    );
    const reopened = db.upsertProject("目录名", dir);
    assert.equal(reopened.id, project.id);
    assert.equal(reopened.name, project.name);
    assert.equal(reopened.createdAt, created);
    assert.deepEqual(db.listProjects(), [reopened]);
    assert.deepEqual(
      db.listAllEnabledScheduledTasks().map((t) => t.id),
      [enabled.id]
    );
    assert.equal(db.listSessions(project.id)[0]?.id, session.id);
    assert.deepEqual(
      db.listMessages(session.id).map((m) => [m.id, m.content]),
      [[message.id, message.content]]
    );
    assert.deepEqual(
      db.searchMessages("历史记录").map((hit) => hit.messageId),
      [message.id]
    );
    assert.equal(db.getScheduledTask(enabled.id)?.enabled, true);
    assert.equal(db.getScheduledTask(disabled.id)?.enabled, false);
    assert.equal(db.listTaskRuns(enabled.id)[0]?.output, "报告内容");
    assert.equal(db.hasScheduledReadGrant(enabled.id, "read-note"), true);
  } finally {
    db?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("global search selects the newest match per session before limiting FTS and literal results", () => {
  const db = new VeloomDatabase(":memory:");
  try {
    const large = db.upsertProject("甲项目", "/a");
    const small = db.upsertProject("乙项目", "/b");
    const crowded = db.createSession(large.id, "codex", "甲对话");
    const single = db.createSession(small.id, "codex", "乙对话");
    const singleHit = db.addMessage({ sessionId: single.id, role: "user", content: "Äpfel 10%" });
    let lastId = "";
    for (let i = 0; i < 31; i++) {
      lastId = db.addMessage({ sessionId: crowded.id, role: "user", content: `Äpfel ${i}%` }).id;
    }
    const unrelated = db.createSession(small.id, "codex", "其他对话");
    db.addMessage({ sessionId: unrelated.id, role: "user", content: "无匹配项" });

    // FTS case folds Ä; SQLite LIKE only folds ASCII. A literal '%' exercises the substring path.
    for (const query of ["äpfel", "%"]) {
      assert.deepEqual(
        db.searchMessages(query, large.id, 10).map((h) => h.messageId),
        [lastId, singleHit.id]
      );
      assert.deepEqual(
        db.searchMessages(query, small.id, 10).map((h) => h.sessionId),
        [single.id, crowded.id]
      );
      assert.deepEqual(
        db.searchMessages(query, large.id, 1).map((h) => h.sessionId),
        [crowded.id]
      );
    }
  } finally {
    db.close();
  }
});
