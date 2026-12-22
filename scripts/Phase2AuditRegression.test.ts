import assert from "node:assert/strict";
import test from "node:test";
import {
  clearNativeSearchCapabilityCache,
  decorateOpenAiChatRequestForSearch,
  inspectNativeSearchCapability,
  runApiTurn,
} from "../packages/acp-gateway/src/Index.js";
import { createDefaultWebSearchStoredConfig } from "../packages/shared/src/WebSearchTypes.js";
import type { ApiProviderProfile } from "../packages/shared/src/Types.js";
import { VeloomDatabase } from "../apps/desktop/src/Database.js";
import { safeSearchHttpRequest, validateSearchEndpointTarget } from "../apps/desktop/src/WebSearchHttp.js";
import {
  buildAccountFingerprint,
  buildWebSearchStatusSnapshot,
  resolveWebSearchTurnPlan,
} from "../apps/desktop/src/WebSearchPolicy.js";

function makeProfile(overrides: Partial<ApiProviderProfile> = {}): ApiProviderProfile {
  return {
    id: "openai-audit",
    name: "OpenAI",
    protocol: "openai-compatible",
    baseUrl: "https://api.openai.com/v1",
    apiKey: "sk-test-audit",
    models: ["gpt-4.1"],
    defaultModel: "gpt-4.1",
    enabled: true,
    ...overrides,
  };
}

test("Phase 2 audit: OpenAI Responses deduplicates streaming item.id and response.completed call_id", async () => {
  clearNativeSearchCapabilityCache();
  const executedCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
  let round = 0;

  const res = await runApiTurn({
    profile: makeProfile(),
    modelId: "gpt-4.1",
    thoughtLevel: null,
    systemPrompt: "test",
    messages: [{ role: "user", content: "check file" }],
    tools: [
      {
        name: "list_project_files",
        kind: "search",
        description: "list",
        inputSchema: { type: "object", properties: {} },
      },
    ],
    executeTool: async (name, args) => {
      executedCalls.push({ name, args });
      return { outputText: JSON.stringify([{ path: "README.md" }]) };
    },
    nativeSearch: { enabled: true, displayCompliant: true },
    fetchImpl: async () => {
      round += 1;
      if (round === 1) {
        const events = [
          {
            type: "response.output_item.added",
            item: {
              type: "function_call",
              id: "fc_item_1",
              call_id: "call_abc_1",
              name: "list_project_files",
              arguments: "",
            },
          },
          {
            type: "response.function_call_arguments.delta",
            item_id: "fc_item_1",
            delta: '{"subdir":"."}',
          },
          {
            type: "response.output_item.done",
            item: {
              type: "function_call",
              id: "fc_item_1",
              call_id: "call_abc_1",
              name: "list_project_files",
              arguments: '{"subdir":"."}',
            },
          },
          {
            type: "response.completed",
            response: {
              output: [
                {
                  type: "function_call",
                  id: "fc_item_1",
                  call_id: "call_abc_1",
                  name: "list_project_files",
                  arguments: '{"subdir":"."}',
                },
              ],
              usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
            },
          },
        ];
        return new Response(
          events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n",
          {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          }
        );
      }
      const doneEv = {
        type: "response.completed",
        response: {
          output: [{ type: "message", content: [{ type: "output_text", text: "Done." }] }],
          usage: { input_tokens: 12, output_tokens: 4, total_tokens: 16 },
        },
      };
      return new Response(`data: ${JSON.stringify(doneEv)}\n\ndata: [DONE]\n\n`, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    },
  });

  assert.equal(res.stopReason, "end_turn");
  assert.equal(executedCalls.length, 1, "function_call must execute exactly once, not twice");
  assert.deepEqual(executedCalls[0], { name: "list_project_files", args: { subdir: "." } });
});

test("Phase 2 audit: WebSearchHttp fails closed on custom endpoint under proxy and blocks HTTPS->HTTP downgrade", async () => {
  let lookupCalled = false;
  await assert.rejects(
    () =>
      validateSearchEndpointTarget("https://custom.searx.example.org/search", {
        isCustomEndpoint: true,
        proxyActive: true,
        lookupImpl: async () => {
          lookupCalled = true;
          return [{ address: "1.1.1.1" }];
        },
      }),
    /代理模式/
  );
  assert.equal(lookupCalled, false, "proxy mode custom hostname must fail closed before local DNS");

  await assert.rejects(
    () =>
      safeSearchHttpRequest({
        url: "https://searx.example.org/search?q=test",
        isCustomEndpoint: true,
        lookupImpl: async () => [{ address: "1.1.1.1" }],
        fetchImpl: async () =>
          new Response("", {
            status: 302,
            headers: { location: "http://searx.example.org/search?q=test" },
          }),
      }),
    /HTTPS 降级/
  );
});

test("Phase 2 audit: Perplexity Agent unsupported, proxied Sonar omits disable_search, per_call rejects native, account fingerprint hashes key", () => {
  clearNativeSearchCapabilityCache();
  const agentCap = inspectNativeSearchCapability({
    profile: makeProfile({ baseUrl: "https://api.perplexity.ai/agent" }),
    modelId: "sonar-pro",
  });
  assert.equal(agentCap.supported, false);
  assert.equal(agentCap.available, false);

  const proxiedSonarCap = inspectNativeSearchCapability({
    profile: makeProfile({ baseUrl: "https://openrouter.ai/api/v1" }),
    modelId: "perplexity/sonar-pro",
  });
  assert.equal(proxiedSonarCap.canDisableSearch, false);
  const body: Record<string, unknown> = { model: "perplexity/sonar-pro" };
  decorateOpenAiChatRequestForSearch(body, proxiedSonarCap, { enabled: false, forceDisable: true });
  assert.equal("disable_search" in body, false);

  const cfg = createDefaultWebSearchStoredConfig();
  cfg.providers.brave = { enabled: true, apiKey: "brave-test-key" };
  const openaiProfile = makeProfile();

  // Explicit per_call strictly rejects non-previewable native service
  const perCallNative = resolveWebSearchTurnPlan({
    providerId: "api:openai-audit",
    modelId: "gpt-4.1",
    profile: openaiProfile,
    config: cfg,
    request: { enabled: true, approvalMode: "per_call", preferredServiceId: "native:openai" },
  });
  assert.equal(perCallNative.allowed, false);
  assert.match(perCallNative.blockedReason ?? "", /逐次确认|预览/);

  // Omitting approvalMode allows single-turn native search
  const singleTurnNative = resolveWebSearchTurnPlan({
    providerId: "api:openai-audit",
    modelId: "gpt-4.1",
    profile: openaiProfile,
    config: cfg,
    request: { enabled: true, preferredServiceId: "native:openai" },
  });
  assert.equal(singleTurnNative.allowed, true);
  assert.equal(singleTurnNative.selectedService?.kind, "native");

  // localOnly status snapshot marks native services unavailable
  const localOnlySnap = buildWebSearchStatusSnapshot({
    providerId: "api:openai-audit",
    modelId: "gpt-4.1",
    profile: openaiProfile,
    config: cfg,
    sessionGrant: null,
    localOnlyMaterial: true,
  });
  const nativeInSnap = localOnlySnap.services.find((s) => s.kind === "native");
  assert.equal(nativeInSnap?.available, false);

  // Changing API key changes account fingerprint
  const fp1 = buildAccountFingerprint(makeProfile({ apiKey: "sk-key-1" }));
  const fp2 = buildAccountFingerprint(makeProfile({ apiKey: "sk-key-2" }));
  assert.notEqual(fp1, fp2);
});

test("Phase 2 audit: replaceTurnFrom preserves branch_origin_message_id and DatabaseUsage rolls up searchCount", () => {
  const db = new VeloomDatabase(":memory:");
  try {
    const project = db.upsertProject("AuditProj", "/tmp/audit-proj");
    const parent = db.createSession(project.id, "api:p1", "原会话");
    const u1 = db.addMessage({ sessionId: parent.id, role: "user", content: "问题一", providerId: "api:p1" });
    db.addMessage({ sessionId: parent.id, role: "assistant", content: "回答一", providerId: "api:p1" });

    const forked = db.forkSessionForModelRetry({
      sessionId: parent.id,
      messageId: u1.id,
      target: { providerId: "api:p2", modelId: "gpt-4.1" },
      targetLabel: "OpenAI · gpt-4.1",
    });
    const forkedMsgs = db.listMessages(forked.session.id);
    const oldAnchorId = forked.anchorUserMessageId;
    assert.equal(db.getSession(forked.session.id)?.branchOriginMessageId, oldAnchorId);

    // Perform an in-place replacement of the anchor user turn on the forked branch
    db.replaceTurnFrom({
      expectedIds: forkedMsgs.map((m) => m.id),
      fromIndex: forkedMsgs.length - 1,
      expectedProviderId: "api:p2",
      user: { sessionId: forked.session.id, role: "user", content: "问题一", providerId: "api:p2" },
      assistant: { sessionId: forked.session.id, role: "assistant", content: "新回答", providerId: "api:p2" },
    });

    const updatedMsgs = db.listMessages(forked.session.id);
    const newUserId = updatedMsgs.find((m) => m.role === "user")?.id;
    assert.ok(newUserId && newUserId !== oldAnchorId);
    assert.equal(db.getSession(forked.session.id)?.branchOriginMessageId, newUserId);

    // Usage search_count aggregation
    db.recordUsageEvent({
      sessionId: parent.id,
      projectId: project.id,
      source: "chat",
      providerId: "api:p1",
      modelId: "gpt-4.1",
      tokensReported: true,
      inputTokens: 100,
      outputTokens: 50,
      totalTokens: 150,
      searchCount: 3,
      durationMs: 420,
    });
    const stats = db.getUsageStats("all", project.id);
    assert.equal(stats.totals.searchCount, 3);
    assert.equal(stats.recentEvents[0]?.searchCount, 3);
  } finally {
    db.close();
  }
});
