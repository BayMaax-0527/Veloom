import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  exportSanitizedBackupBuffer,
  restoreSanitizedBackupBuffer,
} from "../apps/desktop/src/BackupArchive.js";
import { exportDatabase } from "../apps/desktop/src/BackupDatabase.js";
import { buildApiChatHistory } from "../apps/desktop/src/ChatImageHistory.js";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import {
  buildConversationHandoff,
  CANCELLED_ASSISTANT_NOTICE_TITLE,
  FAILED_USER_TURN_BLOCK_ID,
  isCancelledAssistantMessage,
  isFailedUserTurnMessage,
} from "../apps/desktop/src/DatabaseMessages.js";
import { DEFAULT_APP_PREFERENCES } from "../packages/config-store/src/StoreHelpers.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";

test("Batch 2 (P0-8): replaceTurnFrom on an older turn automatically archives full prior conversation into a backup branch session", async () => {
  const dir = mkdtempSync(join(tmpdir(), "veloom-batch2-replace-"));
  const db = new VeloomDatabase(join(dir, "veloom.sqlite"));
  try {
    const project = db.upsertProject("医院方案", join(dir, "workspace"));
    const session = db.createSession(project.id, "api:demo", "门诊采购核对");

    const u1 = db.addMessage({
      sessionId: session.id,
      role: "user",
      content: "第一轮提问：请核对 9 份耗材清单",
      providerId: "api:demo",
    });
    const a1 = db.addMessage({
      sessionId: session.id,
      role: "assistant",
      content: "第一轮回答：已收到 9 份清单",
      providerId: "api:demo",
    });
    const u2 = db.addMessage({
      sessionId: session.id,
      role: "user",
      content: "第二轮追问：补充急诊科 5 份预算附件",
      providerId: "api:demo",
    });
    const a2 = db.addMessage({
      sessionId: session.id,
      role: "assistant",
      content: "第二轮回答：已合并急诊科 5 份预算",
      providerId: "api:demo",
    });

    let createdBackupId: string | null = null;
    db.replaceTurnFrom({
      expectedIds: [u1.id, a1.id, u2.id, a2.id],
      fromIndex: 0,
      user: {
        sessionId: session.id,
        role: "user",
        content: "第一轮改写后：请核对 17 份耗材清单",
        providerId: "api:demo",
      },
      assistant: {
        sessionId: session.id,
        role: "assistant",
        content: "第一轮新回答：已按 17 份清单重算",
        providerId: "api:demo",
      },
      onBackupSessionCreated: (backup) => {
        createdBackupId = backup.id;
      },
    });

    assert.ok(createdBackupId, "Expected automatic backup branch session when replacing an older turn");
    const backupSession = db.getSession(createdBackupId!);
    assert.ok(backupSession);
    assert.match(backupSession.title, /（重发前备份）$/);
    assert.equal(backupSession.loomReferenceEnabled, false);

    const backupMsgs = db.listMessages(backupSession.id);
    assert.equal(backupMsgs.length, 4);
    assert.equal(backupMsgs[2]?.content, "第二轮追问：补充急诊科 5 份预算附件");
    assert.equal(backupMsgs[3]?.content, "第二轮回答：已合并急诊科 5 份预算");

    // Replacing the LATEST turn (no subsequent user turns) must NOT spawn extra backup sessions
    const activeMsgs = db.listMessages(session.id);
    assert.equal(activeMsgs.length, 2);
    let latestBackupTriggered = false;
    db.replaceTurnFrom({
      expectedIds: activeMsgs.map((m) => m.id),
      fromIndex: 0,
      user: {
        sessionId: session.id,
        role: "user",
        content: "第一轮再次微调：请核对 18 份耗材清单",
        providerId: "api:demo",
      },
      assistant: {
        sessionId: session.id,
        role: "assistant",
        content: "第一轮最新回答：已按 18 份清单重算",
        providerId: "api:demo",
      },
      onBackupSessionCreated: () => {
        latestBackupTriggered = true;
      },
    });
    assert.equal(latestBackupTriggered, false);
  } finally {
    db.close();
    await moveToSystemTrash(dir).catch(() => {});
  }
});

test("Batch 2 (P0-9 + P1-23): Backup export respects conversationScope and restore splits diverged session histories instead of mixing conflicting turns", async () => {
  const dir = mkdtempSync(join(tmpdir(), "veloom-batch2-backup-"));
  const dbPath = join(dir, "veloom.sqlite");
  let db = new VeloomDatabase(dbPath);
  try {
    const project = db.upsertProject("投委会评审", join(dir, "proj"));
    const loomSess = db.createSession(project.id, "api:demo", "预算核对");
    db.updateSessionConfig(loomSess.id, { loomReferenceEnabled: true });
    const privateSess = db.createSession(project.id, "api:demo", "私密草稿");

    const m1 = db.addMessage({
      sessionId: loomSess.id,
      role: "user",
      content: "旧版输入：本批次共 9 份申请",
      providerId: "api:demo",
    });
    const m2 = db.addMessage({
      sessionId: loomSess.id,
      role: "assistant",
      content: "旧版回复：已登记 9 份",
      providerId: "api:demo",
    });
    db.addMessage({
      sessionId: privateSess.id,
      role: "user",
      content: "未开启脉络引用的会话消息",
      providerId: "api:demo",
    });

    // P1-23: Verify explicit conversationScope filtering ("none" vs "loom_only" vs "all")
    assert.equal(DEFAULT_APP_PREFERENCES.autoBackup?.conversationScope, "loom_only");
    const noneSnap = exportDatabase(dir, { conversationScope: "none" });
    assert.equal(noneSnap?.tables.sessions.length, 0);
    assert.equal(noneSnap?.tables.messages.length, 0);

    const loomOnlySnap = exportDatabase(dir, { conversationScope: "loom_only" });
    assert.equal(loomOnlySnap?.tables.sessions.length, 1);
    assert.equal(loomOnlySnap?.tables.sessions[0]?.id, loomSess.id);

    const allSnap = exportDatabase(dir, { conversationScope: "all" });
    assert.equal(allSnap?.tables.sessions.length, 2);

    // Export full backup archive while loomSess contains "9 份"
    db.close();
    const archive = await exportSanitizedBackupBuffer({
      dataDir: dir,
      conversationScope: "loom_only",
    });

    // Reopen DB and rewrite loomSess in-place to "17 份" (diverging message UUIDs!)
    db = new VeloomDatabase(dbPath);
    db.replaceTurnFrom({
      expectedIds: [m1.id, m2.id],
      fromIndex: 0,
      user: {
        sessionId: loomSess.id,
        role: "user",
        content: "新版输入：本批次改为 17 份申请",
        providerId: "api:demo",
      },
      assistant: {
        sessionId: loomSess.id,
        role: "assistant",
        content: "新版回复：已登记 17 份",
        providerId: "api:demo",
      },
    });
    db.close();

    // Restore older backup ("9 份") onto the same workspace where local has "17 份"
    const restored = await restoreSanitizedBackupBuffer({
      dataDir: dir,
      zipBuffer: archive.buffer,
    });
    assert.equal(restored.ok, true);

    db = new VeloomDatabase(dbPath);
    const activeMsgs = db.listMessages(loomSess.id);
    assert.equal(activeMsgs.length, 2, "Active session must NEVER mix old and new diverged messages");
    assert.equal(activeMsgs[0]?.content, "新版输入：本批次改为 17 份申请");
    assert.equal(activeMsgs[1]?.content, "新版回复：已登记 17 份");

    const allSessions = db.listSessions(project.id);
    const splitBranch = allSessions.find((s) => s.title.endsWith("（备份恢复分支）"));
    assert.ok(
      splitBranch,
      "Expected diverged backup history to be isolated into a separate backup branch session"
    );
    assert.equal(splitBranch.loomReferenceEnabled, false);
    const splitMsgs = db.listMessages(splitBranch.id);
    assert.equal(splitMsgs.length, 2);
    assert.equal(splitMsgs[0]?.content, "旧版输入：本批次共 9 份申请");
    assert.equal(splitMsgs[1]?.content, "旧版回复：已登记 9 份");
  } finally {
    try {
      db.close();
    } catch {
      // ignore already closed
    }
    await moveToSystemTrash(dir).catch(() => {});
  }
});

test("Batch 2 (P1-24): Failed unanswered user prompts are excluded from model history & Loom chat source, while cancelled turns preserve [生成已中止] notice", async () => {
  const dir = mkdtempSync(join(tmpdir(), "veloom-batch2-turnstatus-"));
  const db = new VeloomDatabase(join(dir, "veloom.sqlite"));
  try {
    const project = db.upsertProject("上下文隔离测试", join(dir, "ws"));
    const session = db.createSession(project.id, "api:demo", "状态隔离");
    db.updateSessionConfig(session.id, { loomReferenceEnabled: true });

    const okUser = db.addMessage({
      sessionId: session.id,
      role: "user",
      content: "有效提问：帮我总结第一季度营收",
      providerId: "api:demo",
    });
    const okAssistant = db.addMessage({
      sessionId: session.id,
      role: "assistant",
      content: "第一季度营收为 1200 万元。",
      providerId: "api:demo",
    });
    const failedUser = db.addMessage({
      sessionId: session.id,
      role: "user",
      content: "失败提问：这条因为 400 错误失败了，不应进入下一轮上下文",
      providerId: "api:demo",
    });
    db.markMessageBlocks(failedUser.id, [
      {
        id: FAILED_USER_TURN_BLOCK_ID,
        type: "notice",
        severity: "warning",
        title: "发送失败",
        description: "HTTP 400 Bad Request",
      },
    ]);
    const cancelledAssistant = db.addMessage({
      sessionId: session.id,
      role: "assistant",
      content: "半截输出…",
      blocks: [
        { id: "txt-1", type: "text", text: "半截输出…" },
        {
          id: "notice-cancelled",
          type: "notice",
          severity: "info",
          title: CANCELLED_ASSISTANT_NOTICE_TITLE,
          description: "该回复在生成中途被停止，内容可能不完整。",
        },
      ],
      providerId: "api:demo",
    });

    const listed = db.listMessages(session.id);
    const failedReloaded = listed.find((m) => m.id === failedUser.id)!;
    const cancelledReloaded = listed.find((m) => m.id === cancelledAssistant.id)!;
    assert.equal(isFailedUserTurnMessage(failedReloaded), true);
    assert.equal(isFailedUserTurnMessage(okUser), false);
    assert.equal(isCancelledAssistantMessage(cancelledReloaded), true);
    assert.equal(isCancelledAssistantMessage(okAssistant), false);

    // Failed user turn must NOT enter Direct API chat history
    const apiHistory = await buildApiChatHistory(listed, (m) => db.getMessageAttachmentsForPrompt(m), {
      projectRoot: project.path,
      authorizedLocalPaths: new Set(),
      assertInsideProject: async (p) => p,
    });
    assert.equal(
      apiHistory.some((entry) => entry.content.includes("失败提问")),
      false
    );
    assert.equal(
      apiHistory.some((entry) => entry.content.includes("有效提问")),
      true
    );

    // Failed user turn must NOT enter ACP conversation handoff
    const handoff = buildConversationHandoff(listed) ?? "";
    assert.equal(handoff.includes("失败提问"), false);
    assert.equal(handoff.includes("有效提问"), true);

    // Failed user turn must NOT enter Loom chat source rows
    const loomRows = db.matterChatRows(session.id, "2000-01-01T00:00:00.000Z", "2099-01-01T00:00:00.000Z", 0);
    assert.equal(
      loomRows.some((r) => r.id === failedUser.id),
      false
    );
    assert.equal(
      loomRows.some((r) => r.id === okUser.id),
      true
    );
  } finally {
    db.close();
    await moveToSystemTrash(dir).catch(() => {});
  }
});
