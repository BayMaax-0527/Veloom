import assert from "node:assert/strict";
import test from "node:test";
import {
  buildApiProviderConfigState,
  fetchApiModels,
  runApiTurn,
  testApiProfile,
} from "../packages/acp-gateway/src/ApiClient.js";
import { buildGeminiUrl } from "../packages/acp-gateway/src/ApiClientStream.js";
import { inspectNativeSearchCapability } from "../packages/acp-gateway/src/ApiNativeSearch.js";
import { isBlockedCliCommand } from "../packages/shared/src/BlockedProviders.js";
import { modelSupportsVision } from "../packages/shared/src/ModelRegistry.js";
import {
  API_VENDOR_CATALOG,
  detectProtocolFromUrl,
  findVendorPresetByBaseUrl,
  sanitizeDraftBaseUrl,
} from "../packages/ui/src/components/ApiProviderCatalog.js";
import { resolveProviderBrand } from "../packages/ui/src/components/ProviderBrandResolver.js";

const preset = (id: string) => {
  const vendor = API_VENDOR_CATALOG.find((v) => v.id === id);
  assert.ok(vendor);
  return { ...vendor, enabled: true, apiKey: "", defaultModel: vendor.models[0] };
};

test("cloud presets have routable base URLs, unambiguous brands and active starter models", () => {
  const retired = new Set([
    "deepseek-chat",
    "deepseek-reasoner",
    "kimi-k2-0711-preview",
    "moonshot-v1-128k",
    "qwen-turbo",
    "qwq-plus",
    "step-1-8k",
    "step-2-16k",
    "o3-mini",
    "gpt-4.1",
    "gpt-4o",
    "gemini-2.5-flash",
    "gemini-2.5-pro",
    "codestral-latest",
    "local-model",
  ]);
  for (const vendor of API_VENDOR_CATALOG) {
    if (vendor.isCustom) continue;
    assert.equal(findVendorPresetByBaseUrl(vendor.baseUrl)?.id, vendor.id);
    for (const legacy of vendor.legacyBaseUrls ?? []) {
      assert.equal(findVendorPresetByBaseUrl(legacy + "/")?.id, vendor.id);
      assert.equal(sanitizeDraftBaseUrl(legacy, vendor.protocol).url, legacy);
    }
    assert.equal(new Set(vendor.models).size, vendor.models.length);
    for (const id of vendor.models) assert.ok(!retired.has(id), id);
    if (vendor.group === "local") continue;
    assert.match(vendor.baseUrl, /^https:\/\//);
    assert.equal(resolveProviderBrand({ kind: "api", baseUrl: vendor.baseUrl }), vendor.brandId, vendor.id);
    assert.ok(vendor.models[0], vendor.id);
  }
  assert.deepEqual(preset("lmstudio").models, []);
  assert.equal(preset("gemini").defaultModel, "gemini-3.8-flash");
  const cfg = buildApiProviderConfigState(preset("gemini"));
  assert.ok(cfg.thoughtLevelsByModel?.["gemini-4-neon"].some((o) => o.value === "xhigh"));
  assert.ok(!cfg.thoughtLevelsByModel?.["gemini-4-carbon"].some((o) => o.value === "xhigh"));
  assert.equal(modelSupportsVision("deepseek-v4-pro"), false);
});

test("official OpenAI starter models test with tools on Responses", async () => {
  const profile = preset("openai");
  assert.equal(profile.defaultModel, "gpt-6-luna");
  for (const model of profile.models) {
    const probe = await testApiProfile({ ...profile, defaultModel: model }, async (url, init) => {
      assert.equal(String(url), "https://api.openai.com/v1/responses");
      const body = JSON.parse(String(init?.body));
      assert.equal(body.model, model);
      assert.equal(body.tools[0].type, "function");
      assert.equal(body.reasoning.effort, "low");
      return Response.json({
        status: "completed",
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "OK" }] }],
      });
    });
    assert.ok(probe.ok, probe.error);
  }
});

test("Google compatible and native URLs stay distinct and the streaming suffix is added only once", () => {
  const base = preset("gemini").baseUrl;
  for (const suffix of ["/openai/", "/openai/models", "/openai/chat/completions"]) {
    assert.equal(detectProtocolFromUrl(base + suffix), "openai-compatible");
  }
  const path = "/models/gemini-4-carbon:streamGenerateContent?alt=sse";
  assert.equal(detectProtocolFromUrl(base + path), "gemini");
  assert.equal(sanitizeDraftBaseUrl(base + path, "gemini").url, base);
  assert.equal(buildGeminiUrl(base + path, path, ""), base + path);
});

test("OpenCode chat lists respect protocol and restricted free tier without filtering unrelated gateways", async () => {
  const data = [
    { id: "gpt-5", api: { responses: {} } },
    { id: "vectors", type: "embedding" },
    { id: "glm-5.3-flash", type: "chat", api: { "chat-completions": {} } },
    {
      id: "free",
      api: { "chat-completions": {} },
      cost: { text: { input: { price: 0 }, output: { price: 0 } } },
    },
    { id: "legacy" },
  ];
  for (const id of ["opencode", "opencode-go"]) {
    const profile = preset(id);
    for (const baseUrl of [
      profile.baseUrl,
      ...(profile.legacyBaseUrls ?? []),
      "https://opencode.ai.example/inference/openai/v1",
    ]) {
      const listed = await fetchApiModels({ ...profile, baseUrl }, async (url) => {
        assert.equal(String(url), baseUrl + "/models");
        return Response.json({ data });
      });
      assert.ok(listed.ok, listed.error);
      assert.deepEqual(
        listed.models,
        new URL(baseUrl).hostname === "opencode.ai"
          ? ["glm-5.3-flash", "legacy"]
          : data.map((m) => m.id).sort()
      );
    }
  }
});

test("OpenRouter preserves reasoning_details for tool results on JSON and SSE, scoped to that host", async () => {
  const blocks = [
    { type: "reasoning.summary", summary: "sample", index: 0 },
    { type: "reasoning.encrypted", data: "test-signature", index: 1 },
  ];
  const tool = { name: "example", description: "example", inputSchema: { type: "object", properties: {} } };
  for (const streaming of [true, false]) {
    for (const official of [true, false]) {
      const profile = preset("openrouter");
      if (!official) profile.baseUrl = "https://openrouter.ai.example/api/v1";
      let calls = 0;
      await runApiTurn({
        profile,
        modelId: profile.defaultModel,
        thoughtLevel: null,
        systemPrompt: "test",
        messages: [{ role: "user", content: "test" }],
        tools: [tool],
        maxRetries: 0,
        maxToolRounds: 2,
        executeTool: async () => ({ outputText: "sample result" }),
        fetchImpl: async (_url, init) => {
          calls++;
          const body = JSON.parse(String(init?.body));
          assert.equal(body.messages[0].role, "system");
          if (calls === 2) {
            const assistant = body.messages.find((m: { role: string }) => m.role === "assistant");
            assert.deepEqual(assistant.reasoning_details, official ? blocks : undefined);
            assert.equal(assistant.reasoning_content, official ? undefined : "plain");
            assert.equal(body.messages.at(-1).role, "tool");
            return Response.json({ choices: [{ message: { content: "OK" }, finish_reason: "stop" }] });
          }
          const tool_calls = [{ id: "a1", type: "function", function: { name: tool.name, arguments: "{}" } }];
          if (!streaming)
            return Response.json({
              choices: [
                {
                  message: { tool_calls, reasoning_details: blocks, reasoning_content: "plain" },
                  finish_reason: "tool_calls",
                },
              ],
            });
          const events = [
            { delta: { reasoning_details: [blocks[0]], reasoning_content: "plain" } },
            { delta: { reasoning_details: [blocks[1]], tool_calls }, finish_reason: "tool_calls" },
          ];
          return new Response(
            events.map((c) => "data: " + JSON.stringify({ choices: [c] }) + "\n\n").join(""),
            { headers: { "content-type": "text/event-stream" } }
          );
        },
      });
      assert.equal(calls, 2);
    }
  }
});

test("OpenRouter SSE coalesces streaming reasoning_details deltas, OpenCode filters after /v1 retry, and default GPT-6/Gemini-4 keep native search", async () => {
  const openRouter = { ...preset("openrouter"), apiKey: "k" };
  let capturedAssistant: Record<string, unknown> | undefined;
  let calls = 0;
  await runApiTurn({
    profile: openRouter,
    modelId: openRouter.defaultModel,
    thoughtLevel: null,
    systemPrompt: "test",
    messages: [{ role: "user", content: "test" }],
    tools: [{ name: "ping", description: "ping", inputSchema: { type: "object", properties: {} } }],
    maxRetries: 0,
    maxToolRounds: 2,
    executeTool: async () => ({ outputText: "pong" }),
    fetchImpl: async (_url, init) => {
      calls += 1;
      const body = JSON.parse(String(init?.body));
      if (calls === 2) {
        capturedAssistant = body.messages.find((m: { role: string }) => m.role === "assistant");
        return Response.json({ choices: [{ message: { content: "done" }, finish_reason: "stop" }] });
      }
      const events = [
        { delta: { reasoning_details: [{ type: "reasoning.text", index: 0, text: "Step 1: " }] } },
        {
          delta: {
            reasoning_details: [{ type: "reasoning.text", index: 0, text: "check", signature: "sig-0" }],
          },
        },
        {
          delta: {
            reasoning_details: [{ type: "reasoning.encrypted", index: 1, data: "enc" }],
            tool_calls: [{ id: "tc1", type: "function", function: { name: "ping", arguments: "{}" } }],
          },
          finish_reason: "tool_calls",
        },
      ];
      return new Response(events.map((c) => "data: " + JSON.stringify({ choices: [c] }) + "\n\n").join(""), {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  assert.deepEqual(capturedAssistant?.reasoning_details, [
    { type: "reasoning.text", index: 0, text: "Step 1: check", signature: "sig-0" },
    { type: "reasoning.encrypted", index: 1, data: "enc" },
  ]);

  // OpenCode model filter still applies after /v1 404 retry
  const seenUrls: string[] = [];
  const listed = await fetchApiModels(
    { protocol: "openai-compatible", baseUrl: "https://opencode.ai/inference/openai", apiKey: "k" },
    async (url) => {
      const s = String(url);
      seenUrls.push(s);
      if (s.endsWith("/openai/models")) return new Response("not found", { status: 404 });
      return Response.json({
        data: [
          {
            id: "free-only",
            type: "chat",
            api: { "chat-completions": true },
            cost: { text: { input: { price: 0 }, output: { price: 0 } } },
          },
          {
            id: "paid-chat",
            type: "chat",
            api: { "chat-completions": true },
            cost: { text: { input: { price: 1 }, output: { price: 2 } } },
          },
        ],
      });
    }
  );
  assert.equal(listed.ok, true);
  assert.equal(listed.normalizedBaseUrl, "https://opencode.ai/inference/openai/v1");
  assert.deepEqual(listed.models, ["paid-chat"]);
  assert.equal(seenUrls.length, 2);

  // Gemini query-string stripping & Google OpenAI subpaths
  assert.equal(
    sanitizeDraftBaseUrl(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-4-carbon:generateContent?alt=sse&key=abc",
      "gemini"
    ).url,
    "https://generativelanguage.googleapis.com/v1beta"
  );
  assert.equal(
    detectProtocolFromUrl("https://generativelanguage.googleapis.com/v1beta/openai/completions"),
    "openai-compatible"
  );

  // Native search stays enabled for GPT-6 and Gemini 4 starter models
  const openaiCap = inspectNativeSearchCapability({ profile: preset("openai"), modelId: "gpt-6-luna" });
  assert.equal(openaiCap.supported, true);
  assert.equal(openaiCap.mode, "openai_responses_web_search");
  const geminiCap = inspectNativeSearchCapability({ profile: preset("gemini"), modelId: "gemini-4-carbon" });
  assert.equal(geminiCap.supported, true);
  assert.equal(geminiCap.mode, "gemini_google_search");
  assert.equal(geminiCap.supportsMixedFunctionTools, true);

  // BlockedProviders blocks uv + ==version forms
  assert.equal(isBlockedCliCommand("uv", ["tool", "install", "claude-code==1.2.3"]), true);
});
