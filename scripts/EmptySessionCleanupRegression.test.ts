import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import { isPureEmptyDefaultSession } from "../packages/ui/src/app/EmptySessionGuard.js";

test("VeloomDatabase populates messageCount accurately so failed turns are preserved while pure empty sessions are detectable", () => {
  const dir = mkdtempSync(join(tmpdir(), "veloom-empty-session-msgcount-"));
  try {
    const db = new VeloomDatabase(join(dir, "veloom.db"));
    const proj = db.upsertProject("EmptyGuardProj", dir);

    const emptySess = db.createSession(proj.id, "codex", "新对话");
    const failedTurnSess = db.createSession(proj.id, "codex", "新对话");
    const saved = db.addMessage({
      sessionId: failedTurnSess.id,
      role: "user",
      content: "新对话",
      providerId: "codex",
      blocks: [{ id: "err-1", type: "notice", severity: "error", title: "连接失败：API 402" }],
    });
    assert.ok(saved.id);

    const listed = db.listSessions(proj.id);
    const listedEmpty = listed.find((s) => s.id === emptySess.id)!;
    const listedFailed = listed.find((s) => s.id === failedTurnSess.id)!;

    assert.equal(listedEmpty.messageCount, 0);
    assert.equal(listedFailed.messageCount, 1);
    assert.equal(db.getSession(emptySess.id)?.messageCount, 0);
    assert.equal(db.getSession(failedTurnSess.id)?.messageCount, 1);

    assert.equal(isPureEmptyDefaultSession(listedEmpty, { hasDraft: false, isActiveTurn: false }), true);
    assert.equal(isPureEmptyDefaultSession(listedFailed, { hasDraft: false, isActiveTurn: false }), false);

    // Search query listSessions also includes accurate messageCount
    const searched = db.listSessions(proj.id, "新对话");
    assert.equal(searched.find((s) => s.id === emptySess.id)?.messageCount, 0);
    assert.equal(searched.find((s) => s.id === failedTurnSess.id)?.messageCount, 1);

    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
