import assert from "node:assert/strict";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

// A local ACP double driving the actual workspace MCP server and approval socket.
const sessionId = String(process.pid);
const configOptions = ["model", "thought_level"].map((id, i) => ({
  id,
  name: id,
  category: id,
  type: "select",
  currentValue: "default",
  options: ["default", i ? "medium" : "model-two"].map((value) => ({ value, name: value })),
}));
const send = (payload) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...payload }) + "\n");
const reply = (id, result) => send({ id, result });
const message = (text) =>
  send({
    method: "session/update",
    params: {
      sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
      },
    },
  });
let server;
async function execute({ id, method, params }) {
  if (method === "initialize")
    return reply(id, { protocolVersion: 1, agentCapabilities: { loadSession: true } });
  if (method === "session/new") {
    assert.equal(params.cwd, process.cwd());
    assert.deepEqual(params.additionalDirectories ?? [], []);
    assert.equal(params.mcpServers.length, 1);
    [server] = params.mcpServers;
    return reply(id, { sessionId, configOptions });
  }
  if (method === "session/set_config_option") {
    configOptions.find((c) => c.id === params.configId).currentValue = params.value;
    return reply(id, { configOptions });
  }
  if (method === "session/cancel") return;
  assert.equal(method, "session/prompt");
  assert.equal(params.sessionId, sessionId);
  assert.deepEqual(
    configOptions.map((c) => c.currentValue),
    ["model-two", "medium"]
  );
  assert.deepEqual(params.prompt, [{ type: "text", text: "Build from SKILL.md and inputs" }]);
  const env = Object.fromEntries(server.env.map((e) => [e.name, e.value]));
  assert.equal(env.VELOOM_PROJECT_ROOT, process.cwd());
  const client = new Client({ name: "rehearsal-test", version: "1" });
  try {
    await client.connect(
      new StdioClientTransport({
        command: server.command,
        args: ["--import", "tsx", ...server.args],
        cwd: resolve(import.meta.dirname, "../.."),
        env,
      })
    );
    const names = (await client.listTools()).tools.map((tool) => tool.name).sort();
    assert.deepEqual(names, [
      "veloom_document_render",
      "veloom_job_output",
      "veloom_read_document",
      "veloom_run_python",
    ]);
    const run = (name, args) => client.callTool({ name, arguments: args });
    const denied = await run("veloom_read_document", { path: "../ParentAnswer.txt" });
    assert.ok(denied.isError || !JSON.stringify(denied).includes("PARENT_SECRET"));
    const read = await run("veloom_read_document", { path: "SKILL.md" });
    assert.match(JSON.stringify(read), /CHECK_SOURCE/);
    const py = await run("veloom_run_python", { code: "print(7)" });
    assert.equal(py.content[0].text, "job-1");
    const output = await run("veloom_job_output", { jobId: "job-1" });
    assert.equal(output.content[0].text, "7");
    const pic = await run("veloom_document_render", { path: "outputs/Result.xlsx", sheet: "Report" });
    assert.equal(pic.content.at(-1).type, "image");
  } finally {
    await client.close();
  }
  message("complete-");
  message(sessionId);
  reply(id, { stopReason: "end_turn", usage: { totalTokens: 12, inputTokens: 8, outputTokens: 4 } });
}

for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  try {
    await execute(request);
  } catch (error) {
    send({ id: request.id, error: { code: -32603, message: String(error) } });
  }
}
