import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import {
  assembleReasonWorkingMemory,
  buildAvailableDispatchChannels,
  LoomGuardrailError,
  LoomKernel,
  PostChatDistillationManager,
} from "../packages/context-loom/src/Index.js";

test("Section 6.1 #7: deleted_doc tombstone blocks old evidence recreation and allows newer decision", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "veloom-gap-tombstone-")));
  const kernel = new LoomKernel({ dataRoot: dir, projectId: "proj-tombstone" });
  try {
    const oldEv = kernel.recordEvidence({
      sourceKind: "chat_window",
      sourceLocator: "chat://s1#m1",
      channelId: "chat:s1",
      isolationKey: "chat:s1",
      eventAt: "2026-01-01T10:00:00Z",
      excerpt: "Initial draft spec.",
    });

    const created = kernel.upsertDoc({
      title: "Temp Plan",
      slug: "temp-plan",
      role: "matter",
      body: "## Scope\nTemporary planning doc.",
      semanticSummary: "Temporary plan",
      eventAt: "2026-01-01T10:00:00Z",
      evidenceVersionIds: [oldEv.record.versionId],
    });
    assert.equal(kernel.deleteDoc(created.doc.index.docId).deleted, true);

    assert.throws(
      () =>
        kernel.upsertDoc({
          title: "Temp Plan",
          slug: "temp-plan",
          role: "matter",
          body: "## Scope\nOld evidence replay.",
          semanticSummary: "Replay attempt",
          eventAt: "2026-01-01T10:00:00Z",
          evidenceVersionIds: [oldEv.record.versionId],
        }),
      (err: unknown) => err instanceof LoomGuardrailError && err.code === "DELETED_DOC_TOMBSTONE"
    );

    const futureIso = new Date(Date.now() + 60_000).toISOString();
    const newerEv = kernel.recordEvidence({
      sourceKind: "human_decision",
      sourceLocator: "decision://new",
      channelId: "veloom_todo",
      isolationKey: "decision:new",
      eventAt: futureIso,
      excerpt: "User decided to revive Temp Plan with new scope.",
    });
    const recreated = kernel.upsertDoc({
      title: "Temp Plan",
      slug: "temp-plan",
      role: "matter",
      body: "## Scope\nRevived after explicit newer decision.",
      semanticSummary: "Revived plan",
      eventAt: futureIso,
      evidenceVersionIds: [newerEv.record.versionId],
    });
    assert.equal(recreated.created, true);
  } finally {
    kernel.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Section 6.2 #7: direct rejectInference freezes same-evidence re-creation even under a brand-new ID", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "veloom-gap-reject-inf-")));
  const kernel = new LoomKernel({ dataRoot: dir, projectId: "proj-reject-inf" });
  try {
    kernel.setSelfAnchor({ ownerPrincipal: "me@test", ownerName: "Me" });
    const ev = kernel.recordEvidence({
      sourceKind: "chat_window",
      sourceLocator: "chat://s1#m1",
      channelId: "chat:s1",
      isolationKey: "chat:s1",
      eventAt: "2026-12-01T08:00:00Z",
      excerpt: "Maybe launch next Tuesday.",
    });
    const doc = kernel.upsertDoc({
      title: "Launch Schedule",
      role: "matter",
      body: "## Target\nTentative Tuesday launch.",
      semanticSummary: "Launch schedule",
      eventAt: "2026-12-01T08:00:00Z",
      evidenceVersionIds: [ev.record.versionId],
    });
    const anc = doc.doc.semantics.sectionAnchors[0];
    const inf = kernel.upsertInference({
      kind: "conclusion",
      title: "Tuesday launch locked",
      summary: "Assumed launch is locked.",
      slotKey: "launch.date",
      eventAt: "2026-12-01T08:05:00Z",
      confidence: 0.85,
      anchorRefs: [{ docId: doc.doc.index.docId, anchorId: anc.anchorId }],
      evidenceVersionIds: [ev.record.versionId],
    });
    const act = kernel.submitAction({
      actionKind: "draft",
      title: "Announce Tuesday launch",
      ownerPrincipal: "me@test",
      reasoningView: {
        origin: "Launch date inferred",
        goal: "Announce",
        considerations: "None",
        appliedRules: [],
        risks: [],
        simulationCheck: "Checked",
      },
      compiledAnchorIds: [anc.anchorId],
      compiledInferenceIds: [inf.inference.id],
      evidenceVersionIds: [ev.record.versionId],
      fingerprint: "fp-tue-launch",
      aiDraftText: "Launching Tuesday.",
    });

    const rejected = kernel.rejectInference({
      inferenceId: inf.inference.id,
      reason: "Tuesday was tentative, not locked",
    });
    assert.equal(rejected.inference.rejectedByHuman, true);
    assert.deepEqual(rejected.affectedActionIds, [act.actionId]);
    assert.equal(kernel.getAction(act.actionId)?.staleNeedsRefresh, true);

    // Attempting to recreate the same slot/title from the exact same evidence with a fresh ID must fail!
    assert.throws(
      () =>
        kernel.upsertInference({
          kind: "conclusion",
          title: "Tuesday launch locked",
          summary: "Trying again with new ID",
          slotKey: "launch.date",
          eventAt: "2026-12-01T08:10:00Z",
          confidence: 0.9,
          anchorRefs: [{ docId: doc.doc.index.docId, anchorId: anc.anchorId }],
          evidenceVersionIds: [ev.record.versionId],
        }),
      (err: unknown) => err instanceof LoomGuardrailError && err.code === "REJECTED_INFERENCE_FROZEN"
    );
  } finally {
    kernel.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Section 6.2 #2 & #3: verified dispatch receipt writes back to matter doc, clears same-thread dupes, and stales siblings on fact edit", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "veloom-gap-dispatch-wb-")));
  const kernel = new LoomKernel({ dataRoot: dir, projectId: "proj-wb" });
  try {
    kernel.setSelfAnchor({ ownerPrincipal: "me@test", ownerName: "Me" });
    const ev = kernel.recordEvidence({
      sourceKind: "chat_window",
      sourceLocator: "chat://s1#m1",
      channelId: "chat:s1",
      isolationKey: "chat:s1",
      eventAt: "2026-12-01T09:00:00Z",
      excerpt: "Client asked for Q3 quota confirmation.",
    });
    const matter = kernel.upsertDoc({
      title: "Client Quota Commitment",
      role: "matter",
      body: "## Commitment\nProposed 100 seats for Q3.",
      semanticSummary: "Client quota commitment",
      eventAt: "2026-12-01T09:00:00Z",
      evidenceVersionIds: [ev.record.versionId],
    });
    const anc = matter.doc.semantics.sectionAnchors[0];
    const inf = kernel.upsertInference({
      kind: "conclusion",
      title: "Reply to client quota inquiry",
      summary: "Draft ready",
      eventAt: "2026-12-01T09:05:00Z",
      confidence: 0.9,
      anchorRefs: [{ docId: matter.doc.index.docId, anchorId: anc.anchorId }],
      evidenceVersionIds: [ev.record.versionId],
    });

    const draftAct = kernel.submitAction({
      actionKind: "draft",
      title: "Confirm 100 seats to client",
      ownerPrincipal: "me@test",
      threadKey: "thread:client-quota",
      reasoningView: {
        origin: "Client inquiry",
        goal: "Confirm seats",
        considerations: "Based on doc",
        appliedRules: [],
        risks: [],
        simulationCheck: "Checked",
      },
      compiledAnchorIds: [anc.anchorId],
      compiledInferenceIds: [inf.inference.id],
      evidenceVersionIds: [ev.record.versionId],
      fingerprint: "fp-draft-quota",
      aiDraftText: "We confirm 100 seats for Q3.",
      dispatchPreview: {
        adapterKind: "local_workspace",
        channelLabel: "本地空间文档",
        targetLabel: "reply.md",
        actionName: "write_file",
        payload: { relativePath: "reply.md", content: "We confirm 100 seats for Q3." },
        readableFields: [{ label: "目标文件", value: "reply.md" }],
      },
    });
    const dupThreadTodo = kernel.submitAction({
      actionKind: "todo",
      title: "Follow up on same client quota thread",
      ownerPrincipal: "me@test",
      threadKey: "thread:client-quota",
      reasoningView: {
        origin: "Reminder",
        goal: "Follow up",
        considerations: "Same thread",
        appliedRules: [],
        risks: [],
        simulationCheck: "Checked",
      },
      compiledAnchorIds: [anc.anchorId],
      compiledInferenceIds: [inf.inference.id],
      evidenceVersionIds: [ev.record.versionId],
      fingerprint: "fp-dup-thread",
    });
    const siblingOtherThread = kernel.submitAction({
      actionKind: "draft",
      title: "Internal finance forecast (different thread)",
      ownerPrincipal: "me@test",
      threadKey: "thread:internal-finance",
      reasoningView: {
        origin: "Uses same quota anchor",
        goal: "Update forecast",
        considerations: "Uses 100 seats",
        appliedRules: [],
        risks: [],
        simulationCheck: "Checked",
      },
      compiledAnchorIds: [anc.anchorId],
      compiledInferenceIds: [inf.inference.id],
      evidenceVersionIds: [ev.record.versionId],
      fingerprint: "fp-sibling-finance",
      aiDraftText: "Forecasting 100 seats.",
    });

    // User makes a factual number edit (100 -> 150) before authorizing dispatch!
    const saved = kernel.saveDraftEdit({
      actionId: draftAct.actionId,
      draftText: "We confirm 150 seats for Q3.",
    });
    const attempt = kernel.issueDispatchAttempt({
      actionId: saved.actionId,
      providedApprovalHash: saved.approvalHash!,
    });
    const done = kernel.completeDispatchAttempt({
      attemptId: attempt.attemptId,
      outcome: "dispatched",
      receiptId: "rcpt_150_seats",
    });
    assert.equal(done.diffFeedback?.factOnly, true);

    // 1. Linked matter doc updated with verified receipt progress under human soft protection
    const updatedMatter = kernel.readDoc(matter.doc.index.docId, "full")!;
    assert.ok(updatedMatter.body.includes("## 推进与回执记录"));
    assert.ok(updatedMatter.body.includes("rcpt_150_seats"));
    assert.ok(updatedMatter.body.includes("150 seats"));

    // 2. Duplicate action on same threadKey auto-closed
    assert.equal(kernel.getAction(dupThreadTodo.actionId)?.status, "completed_manually");

    // 3. Sibling action on different thread sharing the same commitment anchor is marked stale!
    assert.equal(kernel.getAction(siblingOtherThread.actionId)?.staleNeedsRefresh, true);
  } finally {
    kernel.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Stage 2 Working Memory injects generic availableDispatchChannels and PostChat merges multi-turn derivatives", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "veloom-gap-channels-")));
  const kernel = new LoomKernel({ dataRoot: dir, projectId: "proj-ch" });
  try {
    const channels = buildAvailableDispatchChannels({
      plugins: [
        {
          id: "acme.notifier",
          name: "Acme Notifier",
          version: "1.0.0",
          description: "Generic CLI plugin",
          bundled: false,
          enabled: true,
          category: "connector",
          path: dir,
          skillsCount: 0,
          mcpServersCount: 0,
          cli: { command: "acme-cli" },
          dispatchActions: [
            {
              actionName: "post_update",
              label: "Acme 通道",
              description: "发送状态更新",
              argsTemplate: ["post", "--text", "{{text}}"],
              params: [{ name: "text", type: "string", required: true }],
              receiptPath: "id",
            },
          ],
        },
      ],
      mcpServers: [{ name: "calendar-mcp", enabled: true }],
    });

    assert.ok(channels.some((c) => c.adapterKind === "local_workspace"));
    assert.ok(channels.some((c) => c.adapterKind === "declared_cli" && c.pluginId === "acme.notifier"));
    assert.ok(channels.some((c) => c.adapterKind === "generic_mcp" && c.serverName === "calendar-mcp"));
    assert.ok(channels.some((c) => c.adapterKind === "manual_copy"));

    const wm = assembleReasonWorkingMemory({
      kernel,
      touchedDocIds: [],
      touchedInferenceIds: [],
      humanEditConflictNotes: [],
      availableDispatchChannels: channels,
      cycleRunId: "cycle-test",
    });
    assert.ok(wm.workingMemoryPrompt.includes("本空间可用出站通道"));
    assert.ok(wm.workingMemoryPrompt.includes("acme.notifier"));
    assert.ok(wm.workingMemoryPrompt.includes("calendar-mcp"));

    // Multi-turn PostChat derivative path merging
    let flushedFiles: string[] = [];
    const mgr = new PostChatDistillationManager({
      debounceMs: 60_000,
      onTrigger: async (snap) => {
        flushedFiles = snap.writtenWorkspaceFiles ?? [];
        return null;
      },
    });
    mgr.scheduleAfterTurn({
      projectId: "p1",
      projectRoot: dir,
      sessionId: "s1",
      sessionTitle: "Chat",
      loomReferenceEnabled: true,
      messages: [{ id: "m1", role: "user", content: "hi", createdAt: "2026-12-01T00:00:00Z" }],
      writtenWorkspaceFiles: ["notes/a.md"],
    });
    mgr.scheduleAfterTurn({
      projectId: "p1",
      projectRoot: dir,
      sessionId: "s1",
      sessionTitle: "Chat",
      loomReferenceEnabled: true,
      messages: [
        { id: "m1", role: "user", content: "hi", createdAt: "2026-12-01T00:00:00Z" },
        { id: "m2", role: "assistant", content: "done", createdAt: "2026-12-01T00:01:00Z" },
      ],
      writtenWorkspaceFiles: ["notes/b.md"],
    });
    await mgr.flushSession("p1", "s1");
    assert.deepEqual(flushedFiles.sort(), ["notes/a.md", "notes/b.md"]);
    mgr.dispose();
  } finally {
    kernel.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Per-session loomReferenceEnabled persists in VeloomDatabase and Composer/App wire explicit citations and live onUpdated without silent flush", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "veloom-gap-session-db-")));
  const db = new VeloomDatabase(join(dir, "veloom.sqlite"));
  try {
    const proj = db.upsertProject("demo", dir);
    const sess = db.createSession(proj.id, "api:test", "Test Chat");
    assert.equal(sess.loomReferenceEnabled, false);

    const toggledOn = db.updateSessionConfig(sess.id, { loomReferenceEnabled: true });
    assert.equal(toggledOn.loomReferenceEnabled, true);
    assert.equal(db.getSession(sess.id)?.loomReferenceEnabled, true);

    const toggledOff = db.updateSessionConfig(sess.id, { loomReferenceEnabled: false });
    assert.equal(toggledOff.loomReferenceEnabled, false);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }

  const composerSrc = readFileSync(join(process.cwd(), "packages/ui/src/components/Composer.tsx"), "utf8");
  const composerHelpersSrc = readFileSync(join(process.cwd(), "packages/ui/src/components/ComposerHelpers.ts"), "utf8");
  assert.ok(composerSrc.includes("lv2-composer-loom-switch"));
  assert.ok(composerSrc.includes('role="switch"'));
  assert.ok(composerSrc.includes("脉络"));
  assert.ok(composerSrc.includes("loom2:") || composerHelpersSrc.includes("loom2:"));
  assert.ok(composerSrc.includes("extractDroppedPayload"));

  const menusSrc = readFileSync(join(process.cwd(), "packages/ui/src/components/ComposerMenus.tsx"), "utf8");
  assert.ok(menusSrc.includes("添加上下文"));
  assert.ok(menusSrc.includes("文件或文件夹"));
  assert.ok(menusSrc.includes("技能与命令"));

  const appSrc = readFileSync(join(process.cwd(), "packages/ui/src/App.tsx"), "utf8");
  assert.ok(!appSrc.includes("window.veloom.sessions.flushLoom"));
  assert.ok(composerSrc.includes("loomReferenceEnabled ? buildLoomMentionCandidates"));
  const builder = readFileSync(join(process.cwd(), "apps/desktop/src/MainPromptBuilder.ts"), "utf8");
  assert.ok(builder.includes("await prepareChatMatters(rt, attachments)"));
  assert.ok(builder.includes("matters.prompt(att.id)"));
  assert.ok(builder.includes("await matters.assertCurrent()"));
  const source = readFileSync(join(process.cwd(), "apps/desktop/src/ChatMatterReferences.ts"), "utf8");
  assert.ok(source.includes("await rt.loomCore.overview"));
  assert.ok(source.includes("await rt.loomCore.documents()"));
  assert.ok(source.includes("旧版脉络引用已停用"));
  assert.ok(appSrc.includes("window.veloom.loom2.onUpdated"));

  const starSrc = readFileSync(join(process.cwd(), "packages/ui/src/components/LoomStarMapCanvas.tsx"), "utf8");
  assert.ok(starSrc.includes("core.inspect(doc.id, evidence.id)"));
  assert.ok(starSrc.includes("<mark ref={mark}"));
  assert.ok(!starSrc.includes("rejectInference"));
});
