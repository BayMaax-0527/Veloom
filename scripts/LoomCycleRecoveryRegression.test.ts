import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { isolatedRoot } from "./fixtures/CoreSamples.js";

test("stdio MCP cannot acquire the matter store, even when handed old phase and write variables", async (t) => {
  const root = isolatedRoot(t);
  const client = new Client({ name: "loom-cycle-regression", version: "1" });
  const bundled = resolve("dist/workspace-mcp/server.js");
  try {
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: existsSync(bundled)
          ? [bundled]
          : ["--import", "tsx", resolve("packages/workspace-mcp/src/Server.ts")],
        env: {
          VELOOM_PROJECT_ID: "global",
          VELOOM_LOOM_DATA_ROOT: root,
          VELOOM_PROJECT_ROOT: root,
          VELOOM_LOOM_PHASE: "distill",
          VELOOM_LOOM_WRITES: "1",
          VELOOM_LOOM_DIR: root,
        },
      })
    );
    const capabilities = client.getServerCapabilities();
    assert.ok(capabilities);
    if (capabilities.tools)
      assert.deepEqual(
        (await client.listTools()).tools.filter((t) => /^(veloom_)?loom_/.test(t.name)),
        []
      );
    else await assert.rejects(client.listTools(), { code: -32601 });
    for (const name of [
      "loom_record_evidence",
      "loom_upsert_doc",
      "loom_submit_action",
      "veloom_loom_upsert_note",
    ]) {
      const result = await client.callTool({ name, arguments: {} }).catch((e) => {
        assert.equal(e.code, -32601);
        return { isError: true };
      });
      assert.equal(result.isError, true);
    }
    assert.ok(!existsSync(join(root, "looms")));
    assert.ok(!existsSync(join(root, "loom-core")));
  } finally {
    await client.close();
  }
});
