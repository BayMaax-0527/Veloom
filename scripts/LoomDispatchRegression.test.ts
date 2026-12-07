import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import {
  DispatchRegistry,
  LoomGuardrailError,
  LoomKernel,
} from "../packages/context-loom/src/Index.js";
import type { PluginManifest } from "../packages/shared/src/Types.js";

const sampleReasoning = {
  origin: "评审已拍板交付 .ics 文件",
  goal: "同步最新口径并落盘导入说明",
  considerations: "已遵守对外红线",
  appliedRules: ["禁提成本"],
  risks: [],
  simulationCheck: "预演通过",
};

test("DispatchRegistry executes LocalWorkspace, GenericMCP, and Declarative CLI (dingtalk plugin.json) with zero core hardcoding, approval hash binding, unknown lock & Draft-Diff learning", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "veloom-dispatch-reg-")));
  const dataRoot = join(root, "data");
  const projectRoot = join(root, "workspace");
  mkdirSync(join(projectRoot, "docs"), { recursive: true });
  writeFileSync(join(projectRoot, "docs", "客户导入说明.md"), "旧版在线同步说明\n");

  const kernel = new LoomKernel({ dataRoot, projectId: "proj-dispatch" });
  kernel.setSelfAnchor({ ownerPrincipal: "u_me", ownerName: "Me", role: "Lead", goal: "Ship", bias: "Safe" });
  t.after(() => {
    kernel.close();
    rmSync(root, { recursive: true, force: true });
  });

  const { record: ev } = kernel.recordEvidence({
    sourceKind: "workspace_file",
    sourceLocator: "workspace:docs/客户导入说明.md",
    channelId: "workspace",
    isolationKey: "iso-guide",
    eventAt: "2026-12-03T09:00:00Z",
    isOwnerAction: true,
    excerpt: "评审确认交付离线 .ics 文件",
  });

  // Load REAL plugins/connectors/dingtalk/plugin.json to prove declarative CLI dispatch works with ZERO core hardcoding!
  const dingtalkRaw = JSON.parse(
    readFileSync(resolve("plugins/connectors/dingtalk/plugin.json"), "utf8")
  ) as PluginManifest;
  const plugins: PluginManifest[] = [
    {
      ...dingtalkRaw,
      bundled: true,
      enabled: true,
      path: resolve("plugins/connectors/dingtalk/plugin.json"),
      skillsCount: 1,
      mcpServersCount: 0,
    },
  ];
  const registry = new DispatchRegistry();

  // -------------------------------------------------------------------------
  // Track 1: LocalWorkspaceDispatchAdapter (atomic write + content hash receipt + style diff learning)
  // -------------------------------------------------------------------------
  const localAction = kernel.submitAction({
    actionKind: "draft",
    title: "修订《客户导入说明.md》",
    ownerPrincipal: "u_me",
    reasoningView: sampleReasoning,
    compiledAnchorIds: [],
    compiledInferenceIds: [],
    evidenceVersionIds: [ev.versionId],
    fingerprint: "fp-local-guide",
    aiDraftText: "本期交付离线 .ics 文件，步骤如下：1. 导入 2. 确认。\n（附内部研发排班备注）",
    dispatchPreview: {
      adapterKind: "local_workspace",
      channelLabel: "本地项目空间（版本化落盘）",
      targetLabel: "docs/客户导入说明.md",
      actionName: "save_file",
      payload: { relativePath: "docs/客户导入说明.md" },
      readableFields: [{ label: "目标文件", value: "docs/客户导入说明.md" }],
    },
  });

  // User edits out internal wording -> triggers approvalHash recalculation; old hash MUST fail!
  const staleHash = localAction.approvalHash!;
  const editedLocal = kernel.saveDraftEdit({
    actionId: localAction.actionId,
    draftText: "本期交付离线 .ics 文件，请按 3 步完成导入。",
  });
  assert.notEqual(editedLocal.approvalHash, staleHash);
  await assert.rejects(
    registry.executeAuthorizedDispatch({
      kernel,
      actionId: editedLocal.actionId,
      providedApprovalHash: staleHash,
      context: { projectRoot, plugins },
    }),
    (err: unknown) => err instanceof LoomGuardrailError && err.code === "APPROVAL_HASH_MISMATCH"
  );

  let writtenPathCaptured = "";
  const localRes = await registry.executeAuthorizedDispatch({
    kernel,
    actionId: editedLocal.actionId,
    providedApprovalHash: editedLocal.approvalHash!,
    context: {
      projectRoot,
      plugins,
      onWorkspaceFileWritten: (abs) => {
        writtenPathCaptured = abs;
      },
    },
  });
  assert.equal(localRes.action.status, "dispatched");
  assert.ok(localRes.attempt.receiptId?.startsWith("local:"));
  assert.ok(writtenPathCaptured.endsWith("客户导入说明.md"));
  assert.equal(readFileSync(join(projectRoot, "docs", "客户导入说明.md"), "utf8"), "本期交付离线 .ics 文件，请按 3 步完成导入。");
  assert.equal(localRes.diffFeedback?.changed, true);
  assert.equal(localRes.diffFeedback?.factOnly, false);

  // -------------------------------------------------------------------------
  // Track 2: GenericMcpDispatchAdapter (receipt extraction + missing receipt unknown lock)
  // -------------------------------------------------------------------------
  const mcpAction = kernel.submitAction({
    actionKind: "draft",
    title: "通过 Gmail MCP 回复客户",
    ownerPrincipal: "u_me",
    reasoningView: sampleReasoning,
    compiledAnchorIds: [],
    compiledInferenceIds: [],
    evidenceVersionIds: [ev.versionId],
    fingerprint: "fp-mcp-gmail",
    aiDraftText: "周五 18:00 前发出验收包。",
    dispatchPreview: {
      adapterKind: "generic_mcp",
      channelLabel: "Gmail MCP",
      targetLabel: "liming@beian.com",
      actionName: "send_email",
      serverName: "gmail-mcp",
      toolName: "gmail_send",
      payload: { to: "liming@beian.com", textField: "body" },
      readableFields: [{ label: "收件人", value: "liming@beian.com" }],
    },
  });

  // First attempt returns response without verifiable receipt -> MUST drop into `unknown` lock!
  const mcpUnknown = await registry.executeAuthorizedDispatch({
    kernel,
    actionId: mcpAction.actionId,
    providedApprovalHash: mcpAction.approvalHash!,
    context: {
      projectRoot,
      plugins,
      callMcpTool: async () => ({ ok: true, rawOutput: "sent maybe" }),
    },
  });
  assert.equal(mcpUnknown.action.status, "unknown");
  assert.equal(mcpUnknown.attempt.status, "unknown");

  // Reconcile as failed (verified not sent) -> unlocks with fresh approvalHash -> second attempt succeeds with real messageId!
  const unlocked = kernel.reconcileDispatchAttempt({
    attemptId: mcpUnknown.attempt.attemptId,
    resolvedStatus: "failed",
    note: "查发件箱确认未发出",
  });
  assert.equal(unlocked.action.status, "pending");

  const mcpOk = await registry.executeAuthorizedDispatch({
    kernel,
    actionId: unlocked.action.actionId,
    providedApprovalHash: unlocked.action.approvalHash!,
    context: {
      projectRoot,
      plugins,
      callMcpTool: async (srv, tool, args) => {
        assert.equal(srv, "gmail-mcp");
        assert.equal(tool, "gmail_send");
        assert.equal(args.body, "周五 18:00 前发出验收包。");
        return { ok: true, rawOutput: JSON.stringify({ messageId: "gmail_msg_42" }) };
      },
    },
  });
  assert.equal(mcpOk.action.status, "dispatched");
  assert.equal(mcpOk.attempt.receiptId, "gmail_msg_42");
  assert.ok(mcpOk.receiptEvidence);

  // -------------------------------------------------------------------------
  // Track 3: DeclaredCliDispatchAdapter (purely declarative via plugin.json!)
  // -------------------------------------------------------------------------
  // 3a. Undeclared action MUST be rejected (never blind-compose arbitrary shell!)
  const badCliAction = kernel.submitAction({
    actionKind: "draft",
    title: "尝试调用未声明 CLI 动作",
    ownerPrincipal: "u_me",
    reasoningView: sampleReasoning,
    compiledAnchorIds: [],
    compiledInferenceIds: [],
    evidenceVersionIds: [ev.versionId],
    fingerprint: "fp-bad-cli",
    aiDraftText: "rm -rf /",
    dispatchPreview: {
      adapterKind: "declared_cli",
      channelLabel: "钉钉 CLI",
      targetLabel: "北岸群",
      pluginId: "veloom.connector.dingtalk",
      actionName: "arbitrary_shell_exec",
      payload: {},
      readableFields: [],
    },
  });
  const badRes = await registry.executeAuthorizedDispatch({
    kernel,
    actionId: badCliAction.actionId,
    providedApprovalHash: badCliAction.approvalHash!,
    context: { projectRoot, plugins },
  });
  assert.equal(badRes.attempt.status, "failed");
  assert.match(badRes.attempt.errorMessage ?? "", /未在 plugin\.json 中声明/);

  // The delivery shortcut returns a confirmed message ID after resolving its initial task ID.
  const goodCliAction = kernel.submitAction({
    actionKind: "draft",
    title: "发送北岸交付群回复",
    ownerPrincipal: "u_me",
    reasoningView: sampleReasoning,
    compiledAnchorIds: [],
    compiledInferenceIds: [],
    evidenceVersionIds: [ev.versionId],
    fingerprint: "fp-good-cli",
    aiDraftText: "各位好，周五 18:00 前同步 .ics 验收包。",
    dispatchPreview: {
      adapterKind: "declared_cli",
      channelLabel: "钉钉群消息（声明式 CLI）",
      targetLabel: "北岸交付群",
      pluginId: "veloom.connector.dingtalk",
      actionName: "send_group_message",
      payload: { chatId: "cid_beian_01" },
      readableFields: [{ label: "目标群", value: "北岸交付群 (cid_beian_01)" }],
    },
  });
  let capturedCmd = "";
  let capturedArgv: string[] = [];
  const goodRes = await registry.executeAuthorizedDispatch({
    kernel,
    actionId: goodCliAction.actionId,
    providedApprovalHash: goodCliAction.approvalHash!,
    context: {
      projectRoot,
      plugins,
      runCli: async (cmd, argv) => {
        capturedCmd = cmd;
        capturedArgv = argv;
        return { stdout: JSON.stringify({ openMessageId: "dt_msg_7788", conversationId: "cid_beian_01", deliveryStatus: "delivered" }), stderr: "" };
      },
    },
  });
  assert.equal(goodRes.action.status, "dispatched");
  assert.equal(goodRes.attempt.receiptId, "dt_msg_7788");
  assert.equal(capturedCmd, "dws");
  assert.deepEqual(capturedArgv, [
    "chat", "+messages-send", "--as", "user", "--chat-id", "cid_beian_01", "--text", "各位好，周五 18:00 前同步 .ics 验收包。", "--wait-delivery", "--yes", "-f", "json",
  ]);

  const todo = kernel.submitAction({
    actionKind: "draft", title: "创建交付待办", ownerPrincipal: "u_me", reasoningView: sampleReasoning,
    compiledAnchorIds: [], compiledInferenceIds: [], evidenceVersionIds: [ev.versionId], fingerprint: "fp-cli-todo",
    aiDraftText: "确认交付", dispatchPreview: {
      adapterKind: "declared_cli", channelLabel: "钉钉待办", targetLabel: "执行人", pluginId: dingtalkRaw.id,
      actionName: "create_todo", payload: { title: "确认交付", executors: "fixture_a,fixture_b" }, readableFields: [],
    },
  });
  const reviewed = kernel.saveDraftEdit({ actionId: todo.actionId, draftText: "周五前确认交付" });
  const result = await registry.executeAuthorizedDispatch({
    kernel, actionId: reviewed.actionId, providedApprovalHash: reviewed.approvalHash!,
    context: { projectRoot, plugins, runCli: async (_cmd, argv) => {
      assert.deepEqual(argv, ["todo", "+create", "--title", "周五前确认交付", "--executors", "fixture_a,fixture_b", "--yes", "-f", "json"]);
      return { stdout: JSON.stringify({ ok: true, data: { taskId: "task-12", verified: true } }), stderr: "" };
    } },
  });
  assert.equal(result.attempt.receiptId, "task-12");
});
