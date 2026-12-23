import assert from "node:assert/strict";
import test from "node:test";
import { runApiTurn, testApiProfile, type RunApiTurnOptions } from "@veloom/acp-gateway";
import type { ApiProviderProfile } from "@veloom/shared/Types.js";
import { buildApiWorkspaceToolset } from "../apps/desktop/src/WorkspaceTools.js";

const profile: ApiProviderProfile = {
  id: "openai",
  name: "OpenAI",
  protocol: "openai-compatible",
  baseUrl: "https://api.openai.com/v1",
  apiKey: "test",
  enabled: true,
  models: ["gpt-6.2-sol", "gpt-6-luna"],
  defaultModel: "gpt-6.2-sol",
  thoughtLevels: ["low", "medium", "high"],
};
const tool = {
  name: "get_sample",
  description: "Read a sample",
  inputSchema: { type: "object", properties: { label: { type: "string" } } },
};
const turn: RunApiTurnOptions = {
  profile,
  modelId: "gpt-6-luna",
  thoughtLevel: "high",
  systemPrompt: "Test system",
  messages: [{ role: "user", content: "test" }],
  nativeSearch: { enabled: false, forceDisable: true },
  tools: [tool],
  maxRetries: 0,
};
const message = (text: string) => ({
  type: "message",
  role: "assistant",
  content: [{ type: "output_text", text }],
});
const completed = (output: unknown[]) => ({
  type: "response.completed",
  response: { status: "completed", output, usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 } },
});
function stream(...events: unknown[]) {
  return new Response(events.map((event) => "data: " + JSON.stringify(event) + "\n\n").join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

test("official GPT-6: connection probe and normal turns use Responses without enabling native search", async () => {
  const probe = await testApiProfile(profile, async (url, init) => {
    assert.equal(String(url), profile.baseUrl + "/responses");
    const body = JSON.parse(String(init?.body));
    assert.equal(body.model, profile.defaultModel);
    assert.equal(body.store, false);
    assert.equal(body.tools.length, 1);
    assert.equal(body.tools[0].type, "function");
    assert.equal(body.reasoning.effort, "low");
    return stream(completed([message("OK")]));
  });
  assert.ok(probe.ok, probe.error);
  assert.equal(probe.replyPreview, "OK");
  const calls: string[] = [];
  const texts: string[] = [];
  const usage: number[] = [];
  const output = [
    { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "opaque-fixture" },
    { ...message("Looking up"), phase: "commentary", id: "msg_1" },
    { type: "function_call", id: "fc_1", call_id: "call_1", name: tool.name, arguments: '{"label":"x"}' },
  ];
  const result = await runApiTurn({
    ...turn,
    toolDispatchBudget: 1,
    callbacks: { onTextDelta: (t) => texts.push(t), onUsage: (u) => usage.push(u.used) },
    executeTool: async (name, args) => {
      calls.push(name);
      assert.deepEqual(args, { label: "x" });
      return { outputText: "sample result" };
    },
    fetchImpl: async (url, init) => {
      assert.equal(String(url), profile.baseUrl + "/responses");
      const body = JSON.parse(String(init?.body));
      assert.equal(body.model, "gpt-6-luna");
      assert.deepEqual(body.reasoning, { effort: "high" });
      assert.equal(body.instructions, "Test system");
      assert.equal(body.store, false);
      assert.equal(body.reasoning_effort, undefined);
      assert.equal(body.previous_response_id, undefined);
      assert.equal(body.input[0].content[0].text, "test");
      if (!calls.length) {
        assert.deepEqual(body.include, ["reasoning.encrypted_content"]);
        assert.deepEqual(body.tools, [
          {
            type: "function",
            name: tool.name,
            description: tool.description,
            parameters: tool.inputSchema,
            strict: false,
          },
        ]);
        return stream(
          { type: "response.output_text.delta", delta: "Looking up" },
          ...output.map((item, output_index) => ({ type: "response.output_item.done", item, output_index })),
          completed(output)
        );
      }
      assert.equal(body.tools, undefined);
      assert.deepEqual(body.input.slice(1), [
        ...output,
        { type: "function_call_output", call_id: "call_1", output: "sample result" },
      ]);
      return stream({ type: "response.output_text.delta", delta: "Done" }, completed([message("Done")]));
    },
  });
  assert.equal(result.stopReason, "end_turn");
  assert.deepEqual(calls, [tool.name]);
  assert.deepEqual(texts, ["Looking up", "Done"]);
  assert.deepEqual(usage, [14, 14]);
});

test("GPT-6 Luna: a host web_search function stays a function, tool output is local to one turn", async () => {
  for (const effort of ["high", null, "none"]) {
    let received = "";
    await runApiTurn({
      ...turn,
      thoughtLevel: effort,
      tools: [{ ...tool, name: "web_search" }],
      messages: [
        { role: "user", content: "prior" },
        { role: "assistant", content: "prior reply" },
        { role: "user", content: "now" },
      ],
      callbacks: { onTextDelta: (t) => (received += t) },
      fetchImpl: async (url, init) => {
        assert.equal(String(url), profile.baseUrl + "/responses");
        const body = JSON.parse(String(init?.body));
        assert.equal(body.input.length, 3);
        assert.equal(body.tools.length, 1);
        assert.equal(body.tools[0].type, "function");
        assert.equal(body.tools[0].name, "web_search");
        assert.equal(body.reasoning?.effort, effort ?? undefined);
        assert.ok(!JSON.stringify(body).includes("opaque-fixture"));
        return Response.json({ output: [message("Done")] });
      },
    });
    assert.equal(received, "Done");
  }
});

test("GPT-6 Luna and 6.2 Sol: normal full-access tool declarations with high reasoning", async (t) => {
  for (const modelId of profile.models) {
    const workspace = await buildApiWorkspaceToolset({
      projectRoot: process.cwd(),
      draftsDir: process.cwd(),
      projectName: "test",
      access: { providerId: "api:openai", modelId, preset: "full" },
      listMcpServers: async () => [],
      onDraft: async () => {},
      onWrite: () => {},
    });
    t.after(() => workspace.dispose());
    let requests = 0;
    let text = "";
    await runApiTurn({
      ...turn,
      modelId,
      tools: workspace.tools,
      callbacks: { onTextDelta: (delta) => (text += delta) },
      fetchImpl: async (url, init) => {
        requests++;
        assert.equal(String(url), profile.baseUrl + "/responses");
        const body = JSON.parse(String(init?.body));
        assert.equal(body.model, modelId);
        assert.equal(body.reasoning.effort, "high");
        assert.equal(body.tools.length, workspace.tools.length);
        assert.ok(workspace.tools.some((tool) => tool.name === "web_fetch"));
        for (const item of body.tools) {
          assert.equal(item.type, "function");
          assert.match(item.name, /^[-a-zA-Z0-9_]{1,64}$/);
          assert.equal(item.strict, false);
          assert.equal(item.parameters.type, "object");
        }
        return stream(completed([message("OK")]));
      },
    });
    assert.equal(requests, 1);
    assert.equal(text, "OK");
  }
});

test("GPT-6: a tool error cannot turn a failed profile probe into a text-only success", async () => {
  let attempts = 0;
  const result = await testApiProfile(profile, async (_url, init) => {
    attempts++;
    if (!JSON.parse(String(init?.body)).tools) return stream(completed([message("OK")]));
    return Response.json({ error: { message: "unsupported function tools" } }, { status: 400 });
  });
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /unsupported function tools/);
  assert.equal(attempts, 1);
});

test("GPT-6: third-party Chat Completions configuration and unrelated models keep their existing API", async () => {
  for (const [baseUrl, modelId] of [
    ["https://gateway.example.org/v1", "gpt-6-luna"],
    ["https://api.openai.com.example.org/v1", "gpt-6-luna"],
    [profile.baseUrl, "gpt-4.1"],
    [profile.baseUrl, "gpt-60"],
  ]) {
    await runApiTurn({
      ...turn,
      modelId,
      profile: { ...profile, baseUrl },
      fetchImpl: async (url, init) => {
        assert.equal(String(url), baseUrl + "/chat/completions");
        const body = JSON.parse(String(init?.body));
        assert.equal(body.tools[0].function.name, tool.name);
        return Response.json({ choices: [{ message: { content: "OK" }, finish_reason: "stop" }] });
      },
    });
  }
});
