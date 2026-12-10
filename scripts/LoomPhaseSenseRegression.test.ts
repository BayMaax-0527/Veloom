import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  collectChatSessionWindowDelta,
  collectWorkspaceFileDeltas,
  filterReadOnlyToolNames,
  listExternalSources,
  LoomKernel,
  upsertExternalSource,
} from "../packages/context-loom/src/Index.js";
import { buildApiWorkspaceToolset } from "../apps/desktop/src/WorkspaceTools.js";

test("L1 SenseCollector aggregates chat session windows, hashes workspace files, excludes images/videos, and filters external write tools", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "veloom-sense-reg-"));
  const dataRoot = join(root, "data");
  const projectRoot = join(root, "workspace");
  mkdirSync(projectRoot, { recursive: true });
  const kernel = new LoomKernel({ dataRoot, projectId: "proj-sense" });
  t.after(() => {
    kernel.close();
    rmSync(root, { recursive: true, force: true });
  });

  // 1. Chat session window aggregation + shared cursor dedup + derivative path capture
  const msgs = [
    { id: "m1", role: "user" as const, content: "帮我整理北岸导入说明", createdAt: "2026-12-03T10:00:00Z" },
    {
      id: "m2",
      role: "assistant" as const,
      content: "已把导入说明草稿写进空间文件",
      createdAt: "2026-12-03T10:01:00Z",
      writtenWorkspaceFiles: ["docs/客户导入说明.md"],
    },
  ];
  const firstWindow = collectChatSessionWindowDelta(kernel, {
    sessionId: "sess-1",
    sessionTitle: "北岸交付整理",
    messages: msgs,
  });
  assert.ok(firstWindow.delta);
  assert.equal(firstWindow.delta.sourceLocator, "session/sess-1#m1-m2");
  assert.deepEqual(firstWindow.derivativeFilePaths, ["docs/客户导入说明.md"]);

  // Advance shared cursor (as Post-Chat Auto-Distillation would) -> Scheduled Fast Cycle sees 0 delta!
  kernel.setIngestCursor(firstWindow.delta.sourceKey, firstWindow.nextCursorValue!);
  const secondWindow = collectChatSessionWindowDelta(kernel, {
    sessionId: "sess-1",
    sessionTitle: "北岸交付整理",
    messages: msgs,
  });
  assert.equal(secondWindow.delta, null);

  // Append 1 new turn -> window captures ONLY #m3-m3
  msgs.push({ id: "m3", role: "user", content: "再确认一下测试凭证状态", createdAt: "2026-12-03T10:05:00Z" });
  const thirdWindow = collectChatSessionWindowDelta(kernel, {
    sessionId: "sess-1",
    sessionTitle: "北岸交付整理",
    messages: msgs,
  });
  assert.equal(thirdWindow.delta?.sourceLocator, "session/sess-1#m3-m3");

  // 2. Workspace files: MD + MindMap (.vmap only) parsed cleanly, legacy .mindmap.json treated as plain JSON, PNG/MP4 strictly ignored, unchanged skipped, ZERO raw file copied into Loom docs/
  mkdirSync(join(projectRoot, "docs"), { recursive: true });
  writeFileSync(join(projectRoot, "docs", "客户导入说明.md"), "# 客户导入说明\n\n仅交付 .ics 离线文件。\n");
  writeFileSync(
    join(projectRoot, "roadmap.vmap"),
    JSON.stringify({ title: "北岸路线图", nodes: [{ id: "1", data: { label: "周五验收", note: "18:00 前发出" } }] })
  );
  writeFileSync(
    join(projectRoot, "strategy.vmap"),
    JSON.stringify({ title: "季度策略", nodes: [{ id: "1", data: { label: "组织升级", note: "Q3 复盘" } }] })
  );
  writeFileSync(
    join(projectRoot, "legacy.mindmap.json"),
    JSON.stringify({ title: "旧版导图", nodes: [{ id: "1", data: { label: "仅按普通JSON读取" } }] })
  );
  writeFileSync(join(projectRoot, "screenshot.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  writeFileSync(join(projectRoot, "demo.mp4"), Buffer.from([0x00, 0x00, 0x00, 0x18]));

  const fileDeltas1 = await collectWorkspaceFileDeltas(kernel, projectRoot);
  assert.equal(fileDeltas1.length, 4);
  assert.ok(fileDeltas1.some((f) => f.delta.sourceLocator === "workspace:docs/客户导入说明.md"));
  assert.ok(
    fileDeltas1.some(
      (f) => f.delta.sourceLocator === "workspace:roadmap.vmap" && f.delta.excerpt.includes("周五验收") && !f.delta.excerpt.includes('"nodes"')
    )
  );
  assert.ok(
    fileDeltas1.some(
      (f) => f.delta.sourceLocator === "workspace:strategy.vmap" && f.delta.excerpt.includes("组织升级") && !f.delta.excerpt.includes('"nodes"')
    )
  );
  assert.ok(
    fileDeltas1.some(
      (f) => f.delta.sourceLocator === "workspace:legacy.mindmap.json" && f.delta.excerpt.includes('"nodes"')
    )
  );
  assert.equal(readdirSync(kernel.paths.docsDir).length, 0, "Raw workspace files MUST NOT be copied into Loom docs/");

  for (const fd of fileDeltas1) {
    kernel.setIngestCursor(fd.sourceKey, fd.mtimeIso, fd.contentHash);
  }
  const fileDeltas2 = await collectWorkspaceFileDeltas(kernel, projectRoot);
  assert.equal(fileDeltas2.length, 0, "Unchanged workspace files MUST yield 0 delta (0 Token skip)");

  // 3. External read-only tool filter strips all mutating/outbound tools
  const safeTools = filterReadOnlyToolNames([
    "gmail_search_messages",
    "gmail_read_thread",
    "gmail_send_email",
    "dingtalk_list_todo",
    "dingtalk_post_message",
    "calendar_delete_event",
    "github_get_issue",
    "github_create_comment",
  ]);
  assert.deepEqual(safeTools, ["gmail_search_messages", "gmail_read_thread", "dingtalk_list_todo", "github_get_issue"]);

  upsertExternalSource(kernel, {
    sourceId: "src-gmail",
    pluginId: "plugin.gmail",
    displayName: "Gmail MCP",
    sourceType: "mcp",
    enabled: true,
    scopeInstruction: "仅关注北岸客户往来邮件",
    allowedReadTools: ["gmail_search_messages", "gmail_send_email"],
    enhancedCollectorId: null,
  });
  const stored = listExternalSources(kernel);
  assert.equal(stored.length, 1);
  assert.deepEqual(stored[0]!.allowedReadTools, ["gmail_search_messages"]);
});

test("L3 PhaseActionRouter enforces identical phase-scoped tool subsets across Direct API and stdio workspace-mcp", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "veloom-phase-reg-")));
  const dataRoot = join(root, "data");
  const projectRoot = join(root, "workspace");
  const draftsDir = join(root, "drafts");
  mkdirSync(projectRoot, { recursive: true });
  mkdirSync(draftsDir, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const seedKernel = new LoomKernel({ dataRoot, projectId: "proj-phase" });
  seedKernel.setSelfAnchor({ ownerPrincipal: "u_me", ownerName: "Me", role: "Lead", goal: "Ship", bias: "Safe" });
  const { record: ev } = seedKernel.recordEvidence({
    sourceKind: "workspace_file",
    sourceLocator: "workspace:plan.md",
    channelId: "workspace",
    isolationKey: "iso-plan",
    eventAt: "2026-12-03T10:00:00Z",
    isOwnerAction: true,
    excerpt: "测试阶段隔离",
  });
  seedKernel.upsertDoc({
    title: "测试主线",
    role: "matter",
    body: "# 测试主线\n\n## 现状\n- 正常推进",
    semanticSummary: "正常推进",
    eventAt: "2026-12-03T10:00:00Z",
    evidenceVersionIds: [ev.versionId],
  });
  seedKernel.close();

  // 1. Direct API: chat_read exposes ONLY the 7 read-only loom_* primitives (zero write tools!)
  const apiChat = await buildApiWorkspaceToolset({
    projectRoot,
    projectName: "PhaseTest",
    draftsDir,
    loomKernel: { dataRoot, projectId: "proj-phase", phase: "chat_read" },
    authorize: async () => true,
    listMcpServers: async () => [],
    onDraft: async () => {},
    onWrite: () => {},
  });
  t.after(() => apiChat.dispose());
  const apiChatLoomTools = apiChat.tools.map((tool) => tool.name).filter((n) => n.startsWith("loom_")).sort();
  assert.deepEqual(apiChatLoomTools, [
    "loom_get_user_context",
    "loom_list_clusters",
    "loom_list_doc_links",
    "loom_read_doc",
    "loom_read_evidence",
    "loom_search_docs",
    "loom_traverse_inferences",
  ]);
  const readRes = await apiChat.executeTool("loom_search_docs", { query: "测试主线" });
  assert.notEqual(readRes.isError, true);
  assert.match(readRes.outputText, /测试主线/);
  // Calling write tool in chat_read is denied
  const writeDenied = await apiChat.executeTool("loom_upsert_doc", { title: "非法写入" });
  assert.equal(writeDenied.isError, true);

  // 2. Direct API: distill allows upsert_doc, forbids submit_action
  const apiDistill = await buildApiWorkspaceToolset({
    projectRoot,
    projectName: "PhaseTest",
    draftsDir,
    loomKernel: { dataRoot, projectId: "proj-phase", phase: "distill", forcedIsolationKey: "iso-plan" },
    listMcpServers: async () => [],
    onDraft: async () => {},
    onWrite: () => {},
  });
  t.after(() => apiDistill.dispose());
  const distillNames = apiDistill.tools.map((tool) => tool.name).filter((n) => n.startsWith("loom_"));
  assert.ok(distillNames.includes("loom_upsert_doc"));
  assert.ok(distillNames.includes("loom_link_docs"));
  assert.ok(distillNames.includes("loom_unlink_docs"));
  assert.ok(distillNames.includes("loom_record_evidence"));
  assert.ok(!distillNames.includes("loom_submit_action"));

  // 3. Direct API: reason allows submit_action, forbids upsert_doc
  const apiReason = await buildApiWorkspaceToolset({
    projectRoot,
    projectName: "PhaseTest",
    draftsDir,
    loomKernel: { dataRoot, projectId: "proj-phase", phase: "reason", cycleRunId: "run-1" },
    listMcpServers: async () => [],
    onDraft: async () => {},
    onWrite: () => {},
  });
  t.after(() => apiReason.dispose());
  const reasonNames = apiReason.tools.map((tool) => tool.name).filter((n) => n.startsWith("loom_"));
  assert.ok(reasonNames.includes("loom_submit_action"));
  assert.ok(reasonNames.includes("loom_list_doc_links"));
  assert.ok(!reasonNames.includes("loom_upsert_doc"));
  assert.ok(!reasonNames.includes("loom_link_docs"));
  assert.ok(!reasonNames.includes("loom_unlink_docs"));

  // 4. Real stdio workspace-mcp server: chat_read exposes the EXACT SAME 6 read-only tools!
  const client = new Client({ name: "phase-mcp-test", version: "1" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ["--import", "tsx", "packages/workspace-mcp/src/server.ts"],
      env: {
        VELOOM_LOOM_DATA_ROOT: dataRoot,
        VELOOM_PROJECT_ID: "proj-phase",
        VELOOM_LOOM_PHASE: "chat_read",
      },
    })
  );
  t.after(() => client.close());
  const listed = await client.listTools();
  const mcpLoomNames = listed.tools.map((tool) => tool.name).filter((n) => n.startsWith("loom_")).sort();
  assert.deepEqual(mcpLoomNames, apiChatLoomTools);
  const mcpCall = await client.callTool({ name: "loom_search_docs", arguments: { query: "测试主线" } });
  assert.notEqual(mcpCall.isError, true);
  assert.match((mcpCall.content as Array<{ text: string }>)[0]!.text, /测试主线/);
});
