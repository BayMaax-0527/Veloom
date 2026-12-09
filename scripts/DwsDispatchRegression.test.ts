import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { buildValidatedCliArgs } from "../packages/context-loom/src/Index.js";
import type { PluginManifest } from "../packages/shared/src/Types.js";

const execFileAsync = promisify(execFile);

async function whichCommand(command: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("/usr/bin/which", [command], {
      env: { ...process.env, PATH: `${process.env.PATH ?? ""}:/opt/homebrew/bin:/usr/local/bin` },
      timeout: 4000,
    });
    return stdout.trim().split("\n")[0] || null;
  } catch {
    return null;
  }
}

test("installed DWS accepts bundled dispatch arguments and resolves both receipts using only a local fixture", async (t) => {
  const sandbox = "/usr/bin/sandbox-exec";
  const cli = process.platform === "darwin" && await whichCommand("dws");
  if (!cli || !await access(sandbox).then(() => true, () => false)) {
    t.skip("Requires installed DWS and the macOS loopback-only process sandbox");
    return;
  }
  const root = await mkdtemp(join(tmpdir(), "veloom-dws-contract-"));
  const replies: Record<string, unknown> = {
    send_personal_message: { openTaskId: "fixture-send-task" },
    query_message_send_status: { openMessageId: "fixture-message", openConversationId: "cid_fixture", sendStatus: "SUCCESS" },
    create_personal_todo: { taskId: "fixture-todo" },
    get_todo_detail: { todoDetailModel: { taskId: "fixture-todo", subject: "fixture-title" } },
  };
  const calls: string[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const rpc = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const tool = String(rpc.params?.name);
    calls.push(tool);
    const text = JSON.stringify({ success: tool in replies, result: replies[tool] });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text }] } }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await rm(root, { recursive: true, force: true });
  });

  const port = (server.address() as AddressInfo).port;
  const endpoint = `http://127.0.0.1:${port}`;
  const policy = `(version 1)(allow default)(deny network*)(allow network-outbound (remote ip "localhost:${port}"))`;
  const env = {
    PATH: process.env.PATH, DWS_CONFIG_DIR: join(root, "config"), DWS_KEYCHAIN_DIR: join(root, "keychain"), DWS_DISABLE_KEYCHAIN: "1",
    DWS_ALLOW_HTTP_ENDPOINTS: "1", DWS_TRUSTED_DOMAINS: "127.0.0.1,localhost,::1", HTTP_PROXY: "http://127.0.0.1:1",
    HTTPS_PROXY: "http://127.0.0.1:1", NO_PROXY: "127.0.0.1,localhost,::1",
    DINGTALK_CHAT_MCP_URL: endpoint, DINGTALK_TODO_MCP_URL: endpoint, DINGTALK_IM_MCP_URL: endpoint,
  };
  const plugin: PluginManifest = JSON.parse(await readFile("plugins/templates/dingtalk/plugin.json", "utf8"));
  for (const [name, payload, expected] of [
    ["send_group_message", { chatId: "cid_fixture", text: "fixture body" }, "fixture-message"],
    ["create_todo", { title: "fixture-title", executors: "fixture_a,fixture_b" }, "fixture-todo"],
  ] as const) {
    const spec = plugin.dispatchActions?.find((action) => action.actionName === name);
    assert.ok(spec);
    const args = buildValidatedCliArgs(spec, payload);
    const { stdout }: { stdout: string } = await execFileAsync(sandbox, ["-p", policy, cli, "--token", "local-only-fixture", ...args], {
      env, timeout: 12_000, encoding: "utf8",
    });
    let receipt: unknown = JSON.parse(stdout);
    for (const key of spec.receiptPath.split(".")) {
      assert.ok(receipt && typeof receipt === "object");
      receipt = (receipt as Record<string, unknown>)[key];
    }
    assert.equal(receipt, expected);
  }
  assert.deepEqual(calls, ["send_personal_message", "query_message_send_status", "create_personal_todo", "get_todo_detail"]);
});
