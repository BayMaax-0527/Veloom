import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { extractProviderConfigState } from "../packages/acp-gateway/src/Index.js";
import { sanitizePreferences } from "../packages/config-store/src/StoreHelpers.js";
import { GLOBAL_LOOM_ID, type LoomActionItem } from "../packages/shared/src/Types.js";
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
  const fromConfig = extractProviderConfigState("antigravity", [
    {
      id: "model",
      name: "Model",
      type: "select",
      category: "model",
      currentValue: "gemini-2.5-pro",
      options: [{ value: "gemini-2.5-pro", name: "Gemini 2.5 Pro" }],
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
    const sess = db.createSession(proj.id, "antigravity", "Mode Session");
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

test("TodoReviewHubHelpers classifies user manual todos vs AI suggestions cleanly", () => {
  const base: LoomActionItem = {
    actionId: "todo-1",
    projectId: GLOBAL_LOOM_ID,
    actionKind: "todo",
    origin: "user",
    domainScope: "work",
    status: "pending",
    dueAt: "2026-12-11T18:00:00",
    snoozedUntil: null,
    title: "周五前寄出法务盖章合同",
    shortLabel: "",
    ownerPrincipal: "owner",
    reasoningView: {
      origin: "用户自建",
      goal: "附带最新报价单附件",
      considerations: "",
      appliedRules: [],
      risks: [],
      simulationCheck: "",
    },
    compiledAnchorIds: [],
    compiledInferenceIds: [],
    compiledRuleIds: [],
    evidenceVersionIds: [],
    conflictSlotKey: null,
    threadKey: null,
    fingerprint: "user-todo-1",
    staleNeedsRefresh: false,
    staleReason: null,
    approvalHash: null,
    aiDraftText: null,
    draftText: null,
    dispatchPreview: null,
    aiExecutionPlan: null,
    executionPlan: null,
    linkedSessionId: null,
    executionSummary: null,
    producedArtifacts: [],
    decisionOptions: [],
    chosenOptionId: null,
    chosenSummary: null,
    createdAt: "2026-12-08T10:00:00.000Z",
    updatedAt: "2026-12-08T10:00:00.000Z",
  };
  assert.equal(isUserOrigin(base), true);
  assert.equal(getOriginBadgeLabel(base), "自建待办");
  assert.equal(getDetailIdentityLabel(base), "自建待办");
  assert.equal(extractUserTodoNotes(base), "附带最新报价单附件");
  const quickCtx = buildTodoQuickContext(base);
  assert.ok(quickCtx.label.includes("周五前寄出法务盖章合同"));
  assert.ok(quickCtx.text.includes("用户自建待办"));
  assert.ok(quickCtx.text.includes("附带最新报价单附件"));

  const aiAction: LoomActionItem = {
    ...base,
    actionId: "ai-1",
    actionKind: "decision",
    origin: "ai",
    title: "确认合同审批人",
  };
  assert.equal(isUserOrigin(aiAction), false);
  assert.equal(getOriginBadgeLabel(aiAction), "AI 建议");
  assert.equal(getDetailIdentityLabel(aiAction), "AI 决策建议");
});

test("sanitizePreferences preserves allowed default modes, strips blocked claude mode, and keeps Loom/proxy settings", () => {
  const prefs = sanitizePreferences({
    defaultLoomReferenceEnabled: true,
    defaultModesByProvider: { claude: "acceptEdits", antigravity: "acceptEdits", codex: "auto" },
    loomBackgroundProviderId: "gemini",
    loomBackgroundModelId: "gemini-2.5-flash",
    networkProxy: {
      enabled: true,
      url: "http://127.0.0.1:7890",
      bypass: "localhost,127.0.0.1",
    },
  });
  assert.equal(prefs.defaultLoomReferenceEnabled, true);
  assert.deepEqual(prefs.defaultModesByProvider, { antigravity: "acceptEdits", codex: "auto" });
  assert.equal(prefs.loomBackgroundProviderId, "gemini");
  assert.equal(prefs.loomBackgroundModelId, "gemini-2.5-flash");
  assert.equal(prefs.networkProxy?.enabled, true);
  assert.equal(prefs.networkProxy?.url, "http://127.0.0.1:7890");
});

test("VeloomDatabase enforces a single empty '新对话' per project and prunes legacy duplicates safely", () => {
  const dir = mkdtempSync(join(tmpdir(), "veloom-single-empty-sess-"));
  try {
    const db = new VeloomDatabase(join(dir, "veloom.db"));
    const proj = db.upsertProject("SingleEmptyTest", dir);

    // 1. First createOrReuseEmptySession creates one empty "新对话"
    const s1 = db.createOrReuseEmptySession(proj.id, "antigravity");
    assert.equal(s1.title, "新对话");

    // 2. Calling again while empty reuses the exact same session and keeps count at 1
    const s1Again = db.createOrReuseEmptySession(proj.id, "codex");
    assert.equal(s1Again.id, s1.id);
    assert.equal(s1Again.providerId, "antigravity");
    assert.equal(db.listSessions(proj.id).length, 1);

    // 3. Active turn exclusion prevents hijacking an empty session that just started executing
    const sDuringActiveTurn = db.createOrReuseEmptySession(proj.id, "codex", new Set([s1.id]));
    assert.notEqual(sDuringActiveTurn.id, s1.id);
    db.deleteSession(sDuringActiveTurn.id);

    // 4. Once a message exists in s1 (even if title stays "新对话"), a fresh empty "新对话" is created
    db.addMessage({ sessionId: s1.id, role: "user", content: "新对话", providerId: "antigravity" });
    const s2 = db.createOrReuseEmptySession(proj.id, "antigravity");
    assert.notEqual(s2.id, s1.id);
    assert.equal(db.listSessions(proj.id).length, 2);

    // 5. Legacy duplicate empty "新对话" rows are pruned to 1 while renamed/archived/pinned/real sessions survive
    const dup1 = db.createSession(proj.id, "antigravity", "新对话");
    const dup2 = db.createSession(proj.id, "antigravity", "新对话");
    const renamedEmpty = db.createSession(proj.id, "antigravity", "自定义空对话");
    const archivedEmpty = db.createSession(proj.id, "antigravity", "新对话");
    db.setSessionArchived(archivedEmpty.id, true);
    const pinnedEmpty = db.createSession(proj.id, "antigravity", "新对话");
    db.setSessionPinned(pinnedEmpty.id, true);

    const pruned = db.pruneDuplicateEmptySessions(proj.id);
    assert.equal(pruned, 3); // s2, dup1, dup2 pruned because pinnedEmpty takes top spot
    const remainingIds = new Set(db.listSessions(proj.id).map((s) => s.id));
    assert.equal(remainingIds.has(s1.id), true);
    assert.equal(remainingIds.has(renamedEmpty.id), true);
    assert.equal(remainingIds.has(archivedEmpty.id), true);
    assert.equal(remainingIds.has(pinnedEmpty.id), true);
    assert.equal(remainingIds.has(dup1.id), false);
    assert.equal(remainingIds.has(dup2.id), false);

    // 6. Clicking "新对话" when only pinnedEmpty exists still reuses it instead of creating a 2nd empty one
    const reusedPinned = db.createOrReuseEmptySession(proj.id, "antigravity");
    assert.equal(reusedPinned.id, pinnedEmpty.id);

    db.close();

    // 7. Wire-level guard: MainIpcCore + UseChatActions enforce reuse and deduplication
    const ipcSrc = readFileSync(join(process.cwd(), "apps/desktop/src/MainIpcCore.ts"), "utf8");
    assert.match(ipcSrc, /createOrReuseEmptySession/);
    assert.match(ipcSrc, /pruneDuplicateEmptySessions/);
    const actionsSrc = readFileSync(join(process.cwd(), "packages/ui/src/app/UseChatActions.ts"), "utf8");
    assert.match(actionsSrc, /creatingSession\.current/);
    assert.match(actionsSrc, /prev\.filter\(\(s\) => s\.id !== finalSession\.id\)/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
