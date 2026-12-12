import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { LoomKernel, runCoalaFastCycle, type LoomPhaseRunner } from "../packages/context-loom/src/Index.js";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import { CoreDatabase } from "../packages/context-loom/src/core/Database.js";
import { isolatedRoot } from "./fixtures/CoreSamples.js";

const eventAt = "2026-12-03T10:00:00Z";
const reasoningView = { origin: "巡检", goal: "验收", considerations: "记录结果", appliedRules: [], risks: [], simulationCheck: "已核对" };
function session(id: string) {
  return { sessionId: id, sessionTitle: id, messages: [{ id: "msg-" + id, role: "user" as const, content: id, createdAt: eventAt }] };
}
function docArgs(title: string, evidenceId: string) {
  return { title, role: "matter", body: "## 交付\n本周验收", semanticSummary: "本周验收", eventAt, evidenceVersionIds: [evidenceId] };
}
function actionArgs(evidenceId: string) {
  return {
    actionKind: "todo" as const, title: "复核本周交付", ownerPrincipal: "owner", reasoningView,
    compiledAnchorIds: [], compiledInferenceIds: [], evidenceVersionIds: [evidenceId], fingerprint: "weekly-delivery",
  };
}
function evidenceIdIn(prompt: string) {
  const id = /evidenceVersionId: (ev_\w+)/.exec(prompt)?.[1];
  assert.ok(id);
  return id;
}

for (const failurePhase of ["distill", "reason"]) {
  test(`an interrupted ${failurePhase} resumes only unfinished stages and preserves writes after reopen`, async (t) => {
    const root = mkdtempSync(join(tmpdir(), "veloom-retry-"));
    const options = { dataRoot: root, projectId: "retry" };
    let kernel = new LoomKernel(options);
    t.after(() => { kernel.close(); rmSync(root, { recursive: true, force: true }); });
    kernel.setSelfAnchor({ ownerName: "主人", ownerPrincipal: "owner" });
    const base = { projectRoot: root, triggerSource: "post_chat" as const };
    let fail = true;
    let evidence = "";
    const calls: string[] = [];
    const cycleIds = new Set<string>();
    const runner: LoomPhaseRunner = async (req) => {
      cycleIds.add(req.cycleRunId);
      calls.push(req.phase);
      if (req.phase === "distill") {
        evidence = evidenceIdIn(req.workingMemoryPrompt);
        const second = req.workingMemoryPrompt.includes("session/second#");
        req.executeTool("loom_upsert_doc", docArgs(second ? "第二个来源" : "第一个来源", evidence));
        if (fail && second && failurePhase === "distill") throw new Error("阶段中断");
      } else {
        assert.match(req.workingMemoryPrompt, /touchedDocs=2/);
        req.executeTool("loom_submit_action", actionArgs(evidence));
        if (fail && failurePhase === "reason") throw new Error("阶段中断");
      }
      return { summaryText: "", toolCallsExecuted: 1 };
    };
    await assert.rejects(runCoalaFastCycle({ ...base, kernel, runner, chatSessions: [session("first"), session("second")] }), /阶段中断/);
    assert.equal(kernel.countDocs(), 2);
    kernel.close();
    kernel = new LoomKernel(options);
    fail = false;
    calls.length = 0;
    const report = await runCoalaFastCycle({ ...base, kernel, runner });
    assert.deepEqual(calls, failurePhase === "distill" ? ["distill", "reason"] : ["reason"]);
    assert.equal(cycleIds.size, 1);
    assert.equal(report.recordedEvidenceIds.length, 2);
    assert.equal(report.touchedDocIds.length, 2);
    assert.equal(report.submittedActionIds.length, 1);
    assert.equal(kernel.countDocs(), 2);
    assert.equal(kernel.listActions().length, 1);
    assert.equal((await runCoalaFastCycle({ ...base, kernel, runner, chatSessions: [session("first"), session("second")] })).skippedZeroToken, true);
  });
}

test("stdio MCP cannot acquire the matter store, even when handed old phase and write variables", async t => {
  const root = isolatedRoot(t);
  const client = new Client({ name: "loom-cycle-regression", version: "1" });
  const bundled = resolve("dist/workspace-mcp/server.js");
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: existsSync(bundled) ? [bundled] : ["--import", "tsx", resolve("packages/workspace-mcp/src/Server.ts")],
      env: {
        VELOOM_PROJECT_ID: "global", VELOOM_LOOM_DATA_ROOT: root, VELOOM_PROJECT_ROOT: root,
        VELOOM_LOOM_PHASE: "distill", VELOOM_LOOM_WRITES: "1", VELOOM_LOOM_DIR: root,
      },
    }));
    const capabilities = client.getServerCapabilities();
    assert.ok(capabilities);
    if (capabilities.tools) assert.deepEqual((await client.listTools()).tools.filter(t => /^(veloom_)?loom_/.test(t.name)), []);
    else await assert.rejects(client.listTools(), { code: -32601 });
    for (const name of ["loom_record_evidence", "loom_upsert_doc", "loom_submit_action", "veloom_loom_upsert_note"]) {
      const result = await client.callTool({ name, arguments: {} }).catch(e => {
        assert.equal(e.code, -32601);
        return { isError: true };
      });
      assert.equal(result.isError, true);
    }
    assert.ok(!existsSync(join(root, "looms")));
    assert.ok(!existsSync(join(root, "loom-core")));
  } finally { await client.close(); }
});

test("new storage never resumes an old dispatch, isolated legacy recovery still protects duplicate issuance", (t) => {
  const root = mkdtempSync(join(tmpdir(), "veloom-issued-"));
  const db = new VeloomDatabase(join(root, "app.sqlite"));
  const project = db.upsertProject("派发", root);
  const opts = { dataRoot: root, projectId: project.id };
  let kernel = new LoomKernel(opts);
  t.after(() => { kernel.close(); db.close(); rmSync(root, { recursive: true, force: true }); });
  const evidence = kernel.recordEvidence({
    sourceKind: "workspace_file", sourceLocator: "work", channelId: "local", isolationKey: "work", eventAt, excerpt: "交付本周完成",
  }).record;
  const draft = kernel.submitAction({ ...actionArgs(evidence.versionId), actionKind: "draft", aiDraftText: "请验收" });
  const issue = { actionId: draft.actionId, providedApprovalHash: draft.approvalHash! };
  const attempt = kernel.issueDispatchAttempt(issue);
  const reader = new LoomKernel(opts);
  assert.equal(reader.getDispatchAttempt(attempt.attemptId)?.status, "issued");
  assert.throws(() => reader.issueDispatchAttempt(issue));
  reader.close();
  kernel.close();
  new CoreDatabase(root).close();
  new CoreDatabase(root).close();
  kernel = new LoomKernel(opts);
  assert.equal(kernel.getAction(draft.actionId)?.status, "issued");
  kernel.recoverInterruptedDispatches();
  assert.equal(kernel.getAction(draft.actionId)?.status, "unknown");
  assert.equal(kernel.getActiveUnknownAttempt(draft.actionId)?.attemptId, attempt.attemptId);
  assert.throws(() => kernel.issueDispatchAttempt(issue));
  assert.throws(() => kernel.saveDraftEdit({ actionId: draft.actionId, draftText: "修改后发送" }));
  const result = kernel.reconcileDispatchAttempt({ attemptId: attempt.attemptId, resolvedStatus: "dispatched", receiptId: "verified-receipt" });
  assert.equal(result.action.status, "dispatched");
  assert.equal(result.attempt.receiptId, "verified-receipt");
  assert.throws(() => kernel.issueDispatchAttempt(issue));
});

test("a pre-journal interrupted receipt can resume without replacing its evidence ID", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "veloom-old-receipt-"));
  const kernel = new LoomKernel({ dataRoot: root, projectId: "legacy" });
  t.after(() => { kernel.close(); rmSync(root, { recursive: true, force: true }); });
  const item = session("legacy-chat");
  const archived = kernel.recordEvidence({
    sourceKind: "chat_window", channelId: "veloom_chat", sourceLocator: "session/legacy-chat#m1-m1",
    isolationKey: "chat:legacy-chat:m1-1", eventAt, actorPrincipal: "owner", isOwnerAction: true,
    excerpt: "会话《legacy-chat》轮次窗口 m1-m1：\n[用户] legacy-chat",
    metadata: { startMessageIndex: 1, endMessageIndex: 1, sessionId: "legacy-chat" },
  }).record;
  const runner: LoomPhaseRunner = async () => ({ summaryText: "", toolCallsExecuted: 0 });
  const report = await runCoalaFastCycle({ kernel, projectRoot: root, triggerSource: "post_chat", chatSessions: [item], runner });
  assert.deepEqual(report.recordedEvidenceIds, [archived.versionId]);
  assert.equal(report.stage1DistillRuns, 1);
  assert.equal(report.stage2ReasonRan, true);
  assert.equal(kernel.db.prepare("SELECT count(*) AS n FROM loom_evidence").get()!.n, 1);
});

test("setSelfAnchor partial patch preserves non-empty identity fields while allowing role and goal updates", (t) => {
  const root = mkdtempSync(join(tmpdir(), "veloom-anchor-patch-"));
  const kernel = new LoomKernel({ dataRoot: root, projectId: "anchor" });
  t.after(() => { kernel.close(); rmSync(root, { recursive: true, force: true }); });
  kernel.setSelfAnchor({
    ownerPrincipal: "alice@corp.local",
    ownerName: "Alice",
    ownerAliases: ["小爱"],
    role: "PM",
    goal: "Q2",
    bias: "先验证后推进",
  });
  const updated = kernel.setSelfAnchor({ ownerName: "   ", ownerPrincipal: "", role: "产品负责人", goal: "" });
  assert.equal(updated.ownerPrincipal, "alice@corp.local");
  assert.equal(updated.ownerName, "Alice");
  assert.deepEqual(updated.ownerAliases, ["小爱"]);
  assert.equal(updated.role, "产品负责人");
  assert.equal(updated.goal, "");
  assert.equal(updated.bias, "先验证后推进");
});
