import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { extractProviderConfigState } from "../packages/acp-gateway/src/Index.js";
import { sanitizePreferences } from "../packages/config-store/src/StoreHelpers.js";
import { LoomKernel } from "../packages/context-loom/src/Index.js";
import { GLOBAL_LOOM_ID } from "../packages/shared/src/Types.js";
import {
  buildTodoQuickContext,
  extractUserTodoNotes,
  getDetailIdentityLabel,
  getOriginBadgeLabel,
  isUserOrigin,
} from "../packages/ui/src/components/TodoReviewHubHelpers.js";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";

test("ACP extractProviderConfigState reads official modes from both configOptions and session_mode", () => {
  // 1. Via configOptions (category="mode")
  const fromConfig = extractProviderConfigState("claude", [
    {
      id: "model",
      name: "Model",
      type: "select",
      category: "model",
      currentValue: "claude-sonnet-4",
      options: [{ value: "claude-sonnet-4", name: "Sonnet 4" }],
    },
    {
      id: "mode",
      name: "Mode",
      type: "select",
      category: "mode",
      currentValue: "acceptEdits",
      options: [
        { value: "default", name: "Default", description: "Ask before edits" },
        { value: "acceptEdits", name: "Accept Edits", description: "Auto-accept file edits" },
        { value: "bypassPermissions", name: "Bypass Permissions" },
      ],
    },
  ]);
  assert.equal(fromConfig.modeSource, "config_option");
  assert.equal(fromConfig.modeConfigId, "mode");
  assert.equal(fromConfig.currentModeId, "acceptEdits");
  assert.equal(fromConfig.modes?.length, 3);

  // 2. Via NewSessionResponse.modes (session/set_mode)
  const fromSessionModes = extractProviderConfigState(
    "codex",
    [
      {
        id: "model",
        name: "Model",
        type: "select",
        category: "model",
        currentValue: "gpt-5",
        options: [{ value: "gpt-5", name: "GPT-5" }],
      },
    ],
    {
      currentModeId: "auto",
      availableModes: [
        { id: "read-only", name: "Read Only", description: "Cannot modify files" },
        { id: "auto", name: "Auto", description: "Approve workspace edits" },
        { id: "full-access", name: "Full Access", description: "Unrestricted" },
      ],
    }
  );
  assert.equal(fromSessionModes.modeSource, "session_mode");
  assert.equal(fromSessionModes.modeConfigId, null);
  assert.equal(fromSessionModes.currentModeId, "auto");
  assert.equal(fromSessionModes.modes?.length, 3);

  // 3. Subsequent config_option_update preserves session_mode state
  const afterUpdate = extractProviderConfigState(
    "codex",
    [
      {
        id: "model",
        name: "Model",
        type: "select",
        category: "model",
        currentValue: "gpt-5-mini",
        options: [{ value: "gpt-5-mini", name: "GPT-5 Mini" }],
      },
    ],
    undefined,
    fromSessionModes
  );
  assert.equal(afterUpdate.currentModelId, "gpt-5-mini");
  assert.equal(afterUpdate.modeSource, "session_mode");
  assert.equal(afterUpdate.currentModeId, "auto");
  assert.equal(afterUpdate.modes?.length, 3);
});

test("VeloomDatabase persists session modeId and copies it on fork", () => {
  const dir = mkdtempSync(join(tmpdir(), "veloom-mode-db-"));
  try {
    const db = new VeloomDatabase(join(dir, "veloom.sqlite"));
    const proj = db.upsertProject("ModeTest", dir);
    const sess = db.createSession(proj.id, "claude", "Mode Session");
    const updated = db.updateSessionConfig(sess.id, { modeId: "acceptEdits" });
    assert.equal(updated.modeId, "acceptEdits");
    assert.equal(db.getSession(sess.id)?.modeId, "acceptEdits");

    const msg = db.addMessage({ sessionId: sess.id, role: "user", content: "hello" });
    const forked = db.forkSessionFromMessage(sess.id, msg.id);
    assert.equal(forked.modeId, "acceptEdits");
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("LoomKernel supports manual todos, work/personal domain switching, and snooze", () => {
  const dir = mkdtempSync(join(tmpdir(), "veloom-todo-ops-"));
  try {
    const kernel = new LoomKernel({ dataRoot: dir, projectId: GLOBAL_LOOM_ID });
    const created = kernel.createManualTodo({
      title: "周五前寄出法务盖章合同",
      domainScope: "work",
      notes: "附带最新报价单附件",
      dueAt: "2026-12-11T18:00:00",
    });
    assert.equal(created.actionKind, "todo");
    assert.equal(created.origin, "user");
    assert.equal(isUserOrigin(created), true);
    assert.equal(getOriginBadgeLabel(created), "自建待办");
    assert.equal(getDetailIdentityLabel(created), "自建待办");
    assert.equal(extractUserTodoNotes(created), "附带最新报价单附件");
    const quickCtx = buildTodoQuickContext(created);
    assert.ok(quickCtx.label.includes("周五前寄出法务盖章合同"));
    assert.ok(quickCtx.text.includes("用户自建待办"));
    assert.ok(quickCtx.text.includes("附带最新报价单附件"));
    assert.equal(created.domainScope, "work");
    assert.equal(created.dueAt, "2026-12-11T18:00:00");
    assert.equal(created.snoozedUntil, null);

    // AI-generated todo keeps distinct origin="ai"
    const ev = kernel.recordEvidence({
      sourceKind: "chat_window",
      sourceLocator: "chat:legal-review",
      channelId: "chat",
      isolationKey: "work-legal",
      eventAt: "2026-12-08T10:00:00.000Z",
      isOwnerAction: true,
      excerpt: "法务同事询问周五前需要由哪位负责人终审合同。",
    });
    const aiAction = kernel.submitAction({
      actionKind: "decision",
      title: "确认合同审批人",
      ownerPrincipal: "owner",
      reasoningView: {
        origin: "邮件同步",
        goal: "确认法务终审人",
        considerations: "需在周五前完成",
        appliedRules: [],
        risks: [],
        simulationCheck: "通过",
      },
      compiledAnchorIds: [],
      compiledInferenceIds: [],
      evidenceVersionIds: [ev.record.versionId],
      fingerprint: "ai-decision-test",
    });
    assert.equal(aiAction.origin, "ai");
    assert.equal(isUserOrigin(aiAction), false);
    assert.equal(getOriginBadgeLabel(aiAction), "AI 建议");
    assert.equal(getDetailIdentityLabel(aiAction), "AI 决策建议");

    // Edit existing manual todo (title, domain, due date, notes)
    const edited = kernel.updateManualTodo({
      actionId: created.actionId,
      title: "周五前寄出法务盖章合同（含附件）",
      domainScope: "work",
      notes: "附带最新报价单与签署页扫描件",
      dueAt: "2026-12-12T18:00:00",
    });
    assert.equal(edited.title, "周五前寄出法务盖章合同（含附件）");
    assert.equal(edited.dueAt, "2026-12-12T18:00:00");
    assert.equal(extractUserTodoNotes(edited), "附带最新报价单与签署页扫描件");

    // Switch domain to personal and verify human correction ledger entry
    const switched = kernel.updateActionDomain(created.actionId, "personal");
    assert.equal(switched.domainScope, "personal");
    const ledger = kernel.listFeedbackLedger(10);
    assert.ok(ledger.some((f) => f.actionId === created.actionId && f.summary.includes("个人")));

    // Snooze and unsnooze
    const snoozeIso = "2026-12-10T09:00:00.000Z";
    const snoozed = kernel.snoozeAction(created.actionId, snoozeIso);
    assert.equal(snoozed.snoozedUntil, snoozeIso);
    const cleared = kernel.snoozeAction(created.actionId, null);
    assert.equal(cleared.snoozedUntil, null);
    kernel.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sanitizePreferences preserves default modes, default Loom toggle, background engine, and proxy", () => {
  const prefs = sanitizePreferences({
    defaultLoomReferenceEnabled: true,
    defaultModesByProvider: { claude: "acceptEdits", codex: "auto" },
    loomBackgroundProviderId: "gemini",
    loomBackgroundModelId: "gemini-2.5-flash",
    networkProxy: {
      enabled: true,
      url: "http://127.0.0.1:7890",
      bypass: "localhost,127.0.0.1",
    },
  });
  assert.equal(prefs.defaultLoomReferenceEnabled, true);
  assert.deepEqual(prefs.defaultModesByProvider, { claude: "acceptEdits", codex: "auto" });
  assert.equal(prefs.loomBackgroundProviderId, "gemini");
  assert.equal(prefs.loomBackgroundModelId, "gemini-2.5-flash");
  assert.equal(prefs.networkProxy?.enabled, true);
  assert.equal(prefs.networkProxy?.url, "http://127.0.0.1:7890");
});
