import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  buildCuratedWithRegistryEnrichment,
  buildApiProviderInfo,
} from "../packages/acp-gateway/src/Index.js";
import { sanitizeCliOverrideEntry } from "../packages/config-store/src/StoreHelpers.js";
import {
  resolveProviderBrand,
  matchBrandByModelId,
  type ProviderBrandId,
} from "../packages/ui/src/components/ProviderBrandResolver.js";
import { PROVIDER_BRAND_SVGS } from "../packages/ui/src/components/ProviderBrandSvgData.js";
import { ProviderBrandIcon } from "../packages/ui/src/components/ProviderBrandIcon.js";

test("resolveProviderBrand maps curated CLI agents and ACP Registry vendors accurately", () => {
  assert.equal(resolveProviderBrand({ id: "antigravity", kind: "acp", vendor: "Google" }), "antigravity");
  assert.equal(resolveProviderBrand({ id: "codex", kind: "acp", vendor: "OpenAI" }), "openai");
  assert.equal(resolveProviderBrand({ id: "claude", kind: "acp", vendor: "Anthropic" }), null);
  assert.equal(resolveProviderBrand({ id: "qwen", kind: "acp", vendor: "Alibaba Cloud" }), "qwen");
  assert.equal(resolveProviderBrand({ id: "kimi", kind: "acp", vendor: "Moonshot AI" }), "kimi");
  assert.equal(resolveProviderBrand({ id: "copilot", kind: "acp", vendor: "GitHub" }), "copilot");
  assert.equal(resolveProviderBrand({ id: "opencode", kind: "acp", vendor: "OpenCode" }), "opencode");
  assert.equal(resolveProviderBrand({ id: "cursor", kind: "acp", vendor: "Cursor" }), "cursor");
  assert.equal(resolveProviderBrand({ id: "glm-acp-agent", kind: "acp", vendor: "Zhipu" }), "zhipu");
  assert.equal(resolveProviderBrand({ id: "minimax-code", kind: "acp", vendor: "MiniMax" }), "minimax");
  assert.equal(resolveProviderBrand({ id: "grok-build", kind: "acp", vendor: "xAI" }), "xai");
  assert.equal(resolveProviderBrand({ id: "mistral-vibe", kind: "acp", vendor: "Mistral" }), "mistral");
  // Unknown dynamic ACP agent returns null so UI uses its official ACP Registry iconUrl
  assert.equal(resolveProviderBrand({ id: "devin", kind: "acp", label: "Devin", vendor: "Cognition" }), null);
});

test("resolveProviderBrand resolves API profiles by Base URL, native protocol, profile name, and model ID", () => {
  const deepseekInfo = buildApiProviderInfo({
    id: "deepseek",
    name: "DeepSeek API",
    protocol: "openai-compatible",
    baseUrl: "https://api.deepseek.com/v1",
    apiKey: "sk-test",
    defaultModel: "deepseek-chat",
    models: ["deepseek-chat", "deepseek-reasoner"],
    enabled: true,
  });
  assert.equal(resolveProviderBrand(deepseekInfo), "deepseek");

  const geminiInfo = buildApiProviderInfo({
    id: "gemini",
    name: "Google Gemini API",
    protocol: "gemini",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    apiKey: "key",
    defaultModel: "gemini-2.5-pro",
    models: ["gemini-2.5-pro"],
    enabled: true,
  });
  assert.equal(resolveProviderBrand(geminiInfo), "gemini");

  const ollamaInfo = buildApiProviderInfo({
    id: "ollama",
    name: "Local Runner",
    protocol: "openai-compatible",
    baseUrl: "http://127.0.0.1:11434/v1",
    apiKey: "",
    defaultModel: "llama3.3",
    models: ["llama3.3"],
    enabled: true,
  });
  assert.equal(resolveProviderBrand(ollamaInfo), "ollama");

  // Native Gemini protocol on custom proxy domain resolves to gemini; blocked Anthropic protocol resolves to null
  assert.equal(
    resolveProviderBrand({
      id: "api:corp-proxy",
      kind: "api",
      label: "Company Gateway",
      protocol: "api-gemini",
      cliPath: "https://gateway.internal.example/gemini",
    }),
    "gemini"
  );
  assert.equal(
    resolveProviderBrand({
      id: "api:blocked-proxy",
      kind: "api",
      label: "Company Gateway",
      protocol: "api-anthropic",
      cliPath: "https://gateway.internal.example/anthropic",
    }),
    null
  );

  // Named relay resolves by label
  assert.equal(
    resolveProviderBrand({
      id: "api:relay-ds",
      kind: "api",
      label: "DeepSeek 中转站",
      protocol: "api-openai",
      cliPath: "https://relay.example.com/v1",
    }),
    "deepseek"
  );

  // Unnamed generic OpenAI-compatible relay resolves dynamically from active model ID
  assert.equal(
    resolveProviderBrand({
      id: "api:generic-relay",
      kind: "api",
      label: "我的中转",
      protocol: "api-openai",
      cliPath: "https://relay.example.com/v1",
      modelId: "deepseek/deepseek-r1",
    }),
    "deepseek"
  );
  assert.equal(
    resolveProviderBrand({
      id: "api:generic-relay",
      kind: "api",
      label: "我的中转",
      protocol: "api-openai",
      cliPath: "https://relay.example.com/v1",
      modelId: "claude-sonnet-4-5",
    }),
    null
  );
  assert.equal(matchBrandByModelId("gpt-4.1"), "openai");
  assert.equal(matchBrandByModelId("google/gemini-2.5-pro"), "gemini");
  assert.equal(matchBrandByModelId("qwen-max"), "qwen");
  assert.equal(matchBrandByModelId("unknown-private-model"), null);
});

test("ACP Registry enrichment and CliOverride sanitization preserve safe https iconUrls and reject unsafe ones", () => {
  const { curatedIconUrls, dynamicRecipes } = buildCuratedWithRegistryEnrichment([
    {
      id: "codex-acp",
      name: "Codex",
      icon: "https://cdn.agentclientprotocol.com/registry/v1/latest/codex-acp.svg",
    },
    {
      id: "devin",
      name: "Devin",
      website: "https://devin.ai",
      icon: "https://cdn.agentclientprotocol.com/registry/v1/latest/devin.svg",
      distribution: { npx: { package: "devin-acp" } },
    },
    {
      id: "bad-agent",
      name: "Bad",
      website: "https://bad.example.com",
      icon: "javascript:alert(1)",
      distribution: { npx: { package: "bad-acp" } },
    },
  ]);

  assert.equal(
    curatedIconUrls.get("codex"),
    "https://cdn.agentclientprotocol.com/registry/v1/latest/codex-acp.svg"
  );
  const devin = dynamicRecipes.find((r) => r.id === "devin");
  assert.equal(devin?.iconUrl, "https://cdn.agentclientprotocol.com/registry/v1/latest/devin.svg");
  const bad = dynamicRecipes.find((r) => r.id === "bad-agent");
  assert.equal(bad?.iconUrl, null);

  assert.equal(
    sanitizeCliOverrideEntry({ iconUrl: "https://cdn.agentclientprotocol.com/registry/v1/latest/devin.svg" })
      ?.iconUrl,
    "https://cdn.agentclientprotocol.com/registry/v1/latest/devin.svg"
  );
  assert.equal(sanitizeCliOverrideEntry({ iconUrl: "http://insecure.example/icon.svg" }), null);
});

test("ProviderBrandIcon renders valid non-colliding SVGs for every brand and falls back cleanly", () => {
  const allBrands = Object.keys(PROVIDER_BRAND_SVGS) as ProviderBrandId[];
  assert.ok(allBrands.length >= 20);
  for (const brandId of allBrands) {
    const html = renderToStaticMarkup(React.createElement(ProviderBrandIcon, { brandId, size: 15 }));
    assert.ok(
      html.includes("<svg") && html.includes('viewBox="0 0 24 24"'),
      `Missing valid svg for ${brandId}`
    );
  }

  // Duplicate gradient icons receive distinct gradient IDs via React useId()
  const pairHtml = renderToStaticMarkup(
    React.createElement(
      React.Fragment,
      null,
      React.createElement(ProviderBrandIcon, { brandId: "gemini", size: 14 }),
      React.createElement(ProviderBrandIcon, { brandId: "gemini", size: 14 })
    )
  );
  const gradIds = [...pairHtml.matchAll(/<linearGradient[^>]*id="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(gradIds.length, 6);
  assert.equal(new Set(gradIds).size, 6, "Gradient IDs must not collide across instances");

  // Unknown API and CLI render crisp fallback icons
  const fallbackApi = renderToStaticMarkup(
    React.createElement(ProviderBrandIcon, {
      provider: { id: "api:custom", kind: "api", label: "Custom", cliPath: "https://custom.local/v1" },
      size: 14,
    })
  );
  assert.ok(fallbackApi.includes("vl-brand-fallback"));
});
