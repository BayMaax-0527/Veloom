import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { buildApiWorkspaceToolset } from "../apps/desktop/src/WorkspaceTools.js";

test("all forged legacy phases expose zero Loom tools through direct API and stdio workspace MCP", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "veloom-phase-reg-")));
  const dataRoot = join(root, "data");
  const projectRoot = join(root, "workspace");
  const draftsDir = join(root, "drafts");
  mkdirSync(projectRoot, { recursive: true });
  mkdirSync(draftsDir, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const denied = [
    "loom_get_user_context",
    "loom_list_clusters",
    "loom_list_doc_links",
    "loom_read_doc",
    "loom_read_evidence",
    "loom_search_docs",
    "loom_traverse_inferences",
    "loom_upsert_doc",
    "loom_link_docs",
    "loom_unlink_docs",
    "loom_record_evidence",
    "loom_submit_action",
    "veloom_loom_read_note",
    "veloom_loom_update_summary",
  ];
  for (const phase of ["chat_read", "distill", "reason", "consolidate"]) {
    const forged = {
      loomDir: dataRoot,
      loomKernel: {
        dataRoot,
        projectId: "proj-phase",
        phase,
        allowExplicitChatWrites: true,
        forcedIsolationKey: "iso-plan",
        cycleRunId: "run-1",
      },
    };
    const api = await buildApiWorkspaceToolset({
      projectRoot,
      projectName: "PhaseTest",
      draftsDir,
      ...forged,
      authorize: async () => true,
      listMcpServers: async () => [],
      onDraft: async () => assert.fail("draft"),
      onWrite: () => assert.fail("write"),
    });
    const client = new Client({ name: "phase-mcp-test", version: "1" });
    try {
      const names = api.tools.map((x) => x.name).filter((n) => /^(veloom_)?loom_/.test(n));
      assert.deepEqual(names, []);
      await client.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: ["--import", "tsx", "packages/workspace-mcp/src/Server.ts"],
          env: {
            VELOOM_PROJECT_ROOT: projectRoot,
            VELOOM_CANVAS_STATE_FILE: join(root, "active.json"),
            VELOOM_LOOM_DATA_ROOT: dataRoot,
            VELOOM_PROJECT_ID: "proj-phase",
            VELOOM_LOOM_PHASE: phase,
            VELOOM_LOOM_WRITES: "1",
            VELOOM_LOOM_DIR: dataRoot,
          },
        })
      );
      const list = await client.listTools();
      assert.ok(list.tools.some((x) => x.name === "veloom_get_canvas_selection"));
      assert.deepEqual(
        list.tools.map((x) => x.name).filter((n) => /^(veloom_)?loom_/.test(n)),
        names
      );
      for (const name of denied) {
        const args = { query: "测试主线", title: "非法写入", content: "bad" };
        const direct = await api.executeTool(name, args);
        assert.equal(direct.isError, true);
        assert.ok(!direct.outputText.includes("正常推进"));
        const result = await client.callTool({ name, arguments: args });
        assert.equal(result.isError, true);
        assert.ok(!JSON.stringify(result).includes("正常推进"));
      }
    } finally {
      await api.dispose();
      await client.close();
    }
  }
  assert.deepEqual(readdirSync(projectRoot), []);
  assert.deepEqual(readdirSync(draftsDir), []);
});
