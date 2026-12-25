import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runApiTurn, testApiProfile } from "@veloom/acp-gateway";
import { ConfigStore } from "@veloom/config-store";
import { sanitizeBlocksForPersistence } from "@veloom/shared/Timeline.js";
import type {
  ApiProviderProfile,
  ScheduledTaskPermissions,
  ScheduledTaskRecord,
  TimelineBlock,
  WebSearchGroundingPayload,
} from "@veloom/shared/Types.js";
import {
  createDefaultWebSearchStoredConfig,
  GOOGLE_CSE_SUNSET_ISO,
  WEB_SEARCH_TEST_QUERY,
} from "@veloom/shared/WebSearchTypes.js";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import { restoreConfig, sanitizeConfig } from "../apps/desktop/src/BackupConfig.js";
import { allowsScheduledTool, taskPermissions } from "../apps/desktop/src/TaskPermissions.js";
import {
  buildAccountFingerprint,
  buildModelInstanceKey,
  isSearchEngineSerpUrl,
  resolveWebSearchTurnPlan,
  WebSearchSessionGrantRegistry,
} from "../apps/desktop/src/WebSearchPolicy.js";
import {
  checkSearchOffBypass,
  executeHostWebSearch,
  executeWorkspaceWebSearchTool,
  safeSearchHttpRequest,
  testHostWebSearch,
  validateSearchEndpointTarget,
} from "../apps/desktop/src/WorkspaceWebSearch.js";

function makeProfile(
  overrides: Partial<ApiProviderProfile> & Pick<ApiProviderProfile, "protocol" | "baseUrl" | "defaultModel">
): ApiProviderProfile {
  return {
    id: overrides.id ?? `prof-${overrides.protocol}`,
    name: overrides.name ?? `Test ${overrides.protocol}`,
    protocol: overrides.protocol,
    baseUrl: overrides.baseUrl,
    apiKey: overrides.apiKey ?? "test-key-123",
    models: overrides.models ?? [overrides.defaultModel],
    defaultModel: overrides.defaultModel,
    enabled: overrides.enabled ?? true,
  };
}

function makeScheduledTask(
  overrides?: Omit<Partial<ScheduledTaskRecord>, "permissions"> & {
    permissions?: Partial<ScheduledTaskPermissions>;
  }
): ScheduledTaskRecord {
  const now = new Date().toISOString();
  const { permissions, ...rest } = overrides ?? {};
  return {
    id: "task-1",
    projectId: "proj-1",
    name: "Daily Brief",
    prompt: "Check updates",
    cron: "0 9 * * 1-5",
    providerId: "api:openai",
    modelId: "gpt-4.1",
    thoughtLevel: null,
    mindmapPath: null,
    docPaths: [],
    externalPaths: [],
    loom: null,
    dingtalk: null,
    scheduleSince: now,
    lastScheduledAt: null,
    collectionCursor: null,
    collectionPendingUntil: null,
    lastRunAt: null,
    lastRunStatus: null,
    enabled: true,
    createdAt: now,
    updatedAt: now,
    ...rest,
    permissions: taskPermissions(permissions),
  };
}

test("B1-01: OpenAI Responses API streams text, url_citation offsets, search fee, and flags HTTP 200 failed search", async () => {
  const openaiProfile = makeProfile({
    id: "openai-main",
    name: "OpenAI Official",
    protocol: "openai-compatible",
    baseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-4.1",
  });

  const capturedUrls: string[] = [];
  const capturedBodies: Record<string, unknown>[] = [];
  const groundings: WebSearchGroundingPayload[] = [];
  let text = "";
  let searchFeeRecorded = 0;

  const res = await runApiTurn({
    profile: openaiProfile,
    modelId: "gpt-4.1",
    thoughtLevel: null,
    systemPrompt: "",
    messages: [{ role: "user", content: "What is RFC 9110?" }],
    nativeSearch: { enabled: true, displayCompliant: true },
    retrySleep: async () => {},
    callbacks: {
      onTextDelta: (d) => {
        text += d;
      },
      onWebGrounding: (g) => groundings.push(g),
      onUsage: (u) => {
        if (u.searchCount) searchFeeRecorded += u.searchCount;
      },
    },
    fetchImpl: async (url, init) => {
      capturedUrls.push(String(url));
      capturedBodies.push(JSON.parse(String(init?.body ?? "{}")));
      const events = [
        { type: "response.web_search_call.searching", item_id: "ws_1" },
        { type: "response.web_search_call.completed", item_id: "ws_1" },
        { type: "response.output_text.delta", delta: "RFC 9110 defines HTTP Semantics." },
        {
          type: "response.output_text.annotation.added",
          annotation: {
            type: "url_citation",
            title: "RFC 9110: HTTP Semantics",
            url: "https://www.rfc-editor.org/rfc/rfc9110",
            start_index: 0,
            end_index: 8,
          },
        },
        {
          type: "response.completed",
          response: {
            status: "completed",
            usage: { input_tokens: 120, output_tokens: 30, total_tokens: 150 },
            output: [
              { type: "web_search_call", id: "ws_1", status: "completed", action: { query: "RFC 9110" } },
            ],
          },
        },
      ];
      return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n", {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });

  assert.equal(res.stopReason, "end_turn");
  assert.ok(capturedUrls[0]?.endsWith("/responses"));
  assert.ok(Array.isArray(capturedBodies[0]?.tools));
  assert.ok(
    ((capturedBodies[0]?.tools as Array<{ type?: string }>) ?? []).some((t) => t.type === "web_search")
  );
  assert.equal(text, "RFC 9110 defines HTTP Semantics.");
  assert.equal(groundings.length, 1);
  assert.equal(groundings[0]?.citations[0]?.startOffset, 0);
  assert.equal(groundings[0]?.citations[0]?.endOffset, 8);
  assert.equal(groundings[0]?.searchCount, 1);
  assert.equal(groundings[0]?.unverifiedNotice, undefined);
  assert.equal(searchFeeRecorded, 1);

  // HTTP 200 with failed web_search_call MUST emit explicit unverifiedNotice (B1-05)
  const failedGroundings: WebSearchGroundingPayload[] = [];
  await runApiTurn({
    profile: openaiProfile,
    modelId: "gpt-4.1",
    thoughtLevel: null,
    systemPrompt: "",
    messages: [{ role: "user", content: "Check latest news" }],
    nativeSearch: { enabled: true, displayCompliant: true },
    retrySleep: async () => {},
    callbacks: { onWebGrounding: (g) => failedGroundings.push(g) },
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          status: "completed",
          output: [
            { type: "web_search_call", id: "ws_fail", status: "failed" },
            { type: "message", content: [{ type: "output_text", text: "Unable to verify live data." }] },
          ],
          usage: { input_tokens: 50, output_tokens: 10, total_tokens: 60 },
        }),
        { headers: { "content-type": "application/json" } }
      ),
  });
  assert.equal(failedGroundings.length, 1);
  assert.ok(failedGroundings[0]?.unverifiedNotice?.includes("未能联网核实"));
});

test("B1-01: Gemini googleSearch emits grounding + Google suggestions and strips unapproved grounding on persistence", async () => {
  const geminiProfile = makeProfile({
    id: "gemini-main",
    name: "Google Gemini",
    protocol: "gemini",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    defaultModel: "gemini-2.5-flash",
  });

  const bodies: Record<string, unknown>[] = [];
  const groundings: WebSearchGroundingPayload[] = [];
  await runApiTurn({
    profile: geminiProfile,
    modelId: "gemini-2.5-flash",
    thoughtLevel: null,
    systemPrompt: "",
    messages: [{ role: "user", content: "Latest Node LTS" }],
    nativeSearch: { enabled: true, displayCompliant: true, allowGroundingPersistence: false },
    retrySleep: async () => {},
    callbacks: { onWebGrounding: (g) => groundings.push(g) },
    fetchImpl: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body ?? "{}")));
      const frame = {
        candidates: [
          {
            content: { parts: [{ text: "Node.js 24 is Active LTS." }] },
            groundingMetadata: {
              webSearchQueries: ["Node.js LTS release schedule"],
              groundingChunks: [
                { web: { uri: "https://nodejs.org/en/about/previous-releases", title: "Node.js Releases" } },
              ],
              groundingSupports: [
                {
                  segment: { text: "Node.js 24 is Active LTS.", startIndex: 0, endIndex: 24 },
                  groundingChunkIndices: [0],
                },
              ],
              searchEntryPoint: {
                renderedContent:
                  '<a href="https://www.google.com/search?q=Node+LTS">Node LTS</a><a href="javascript:alert(1)">Bad</a>',
              },
            },
            finishReason: "STOP",
          },
        ],
      };
      return new Response(`data: ${JSON.stringify(frame)}\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });

  assert.ok(
    ((bodies[0]?.tools as Array<Record<string, unknown>>) ?? []).some((t) => "googleSearch" in t),
    "Gemini request must inject googleSearch tool"
  );
  assert.equal(groundings.length, 1);
  assert.equal(groundings[0]?.persistAllowed, false);
  assert.equal(groundings[0]?.citations.length, 1);
  assert.equal(groundings[0]?.searchSuggestions?.length, 1);
  assert.ok(groundings[0]?.searchSuggestions?.[0]?.url.startsWith("https://www.google.com/"));

  // Persisting blocks MUST redact unapproved Gemini grounding (zero citations, queries, or suggestions stored)
  const blocks: TimelineBlock[] = [
    { id: "t1", type: "text", text: "Node.js 24 is Active LTS." },
    { id: "g1", type: "web_grounding", grounding: groundings[0]! },
  ];
  const persisted = sanitizeBlocksForPersistence(blocks);
  assert.equal(persisted[0]?.type, "text");
  const persistedGrounding = persisted.find((b) => b.type === "web_grounding");
  if (persistedGrounding && persistedGrounding.type === "web_grounding") {
    assert.equal(persistedGrounding.grounding.persistAllowed, false);
    assert.equal(persistedGrounding.grounding.citations.length, 0);
    assert.equal(persistedGrounding.grounding.queries, undefined);
    assert.equal(persistedGrounding.grounding.searchSuggestions, undefined);
    assert.equal(persistedGrounding.grounding.searchSuggestionsHtml, undefined);
    assert.ok(persistedGrounding.grounding.retentionNotice);
  }
  const serialized = JSON.stringify(persisted);
  assert.equal(serialized.includes("nodejs.org"), false);
  assert.equal(serialized.includes("Node.js LTS release schedule"), false);
  assert.equal(serialized.includes("google.com/search"), false);

  // Non-display-compliant surfaces (e.g. Loomi background / SQLite) MUST disable Gemini native search
  const cfg = createDefaultWebSearchStoredConfig();
  const nonCompliantPlan = resolveWebSearchTurnPlan({
    providerId: "api:gemini-main",
    modelId: "gemini-2.5-flash",
    profile: geminiProfile,
    config: cfg,
    request: { enabled: true },
    displayCompliant: false,
  });
  assert.equal(nonCompliantPlan.allowed, false);
});

test("B1-01 & B1-04: Perplexity Sonar sends disable_search: true when off and connectivity test forces search OFF", async () => {
  const pplxProfile = makeProfile({
    id: "pplx",
    name: "Perplexity",
    protocol: "openai-compatible",
    baseUrl: "https://api.perplexity.ai",
    defaultModel: "sonar",
  });

  const bodies: Record<string, unknown>[] = [];
  await runApiTurn({
    profile: pplxProfile,
    modelId: "sonar",
    thoughtLevel: null,
    systemPrompt: "",
    messages: [{ role: "user", content: "Offline question" }],
    nativeSearch: { enabled: false, forceDisable: true },
    retrySleep: async () => {},
    fetchImpl: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body ?? "{}")));
      return new Response(
        'data: {"choices":[{"delta":{"content":"No web search used."},"finish_reason":"stop"}]}\n\n',
        { headers: { "content-type": "text/event-stream" } }
      );
    },
  });
  assert.equal(bodies[0]?.disable_search, true);

  // Connectivity test MUST force search off (disable_search: true for Perplexity)
  const testBodies: Record<string, unknown>[] = [];
  const probeRes = await testApiProfile(pplxProfile, async (_url, init) => {
    testBodies.push(JSON.parse(String(init?.body ?? "{}")));
    return new Response('data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\n', {
      headers: { "content-type": "text/event-stream" },
    });
  });
  assert.equal(probeRes.ok, true);
  assert.equal(testBodies[0]?.disable_search, true);
});

test("B1-02: Host web_search handles refusal (0 requests), Brave/DuckDuckGo/CAPTCHA/Google CSE sunset & separate web_fetch gate", async () => {
  const cfg = createDefaultWebSearchStoredConfig();
  cfg.providers.brave = { enabled: true, apiKey: "brave-secret-token" };
  cfg.providers.duckduckgo = { enabled: true };
  cfg.providers.google_cse = { enabled: true, apiKey: "gcse-key", searchEngineId: "cx-123" };

  // 1) User denies per-call approval -> ZERO outbound HTTP requests
  let httpCalls = 0;
  const denied = await executeWorkspaceWebSearchTool({
    args: { query: "TypeScript 5.8 release notes" },
    provider: "brave",
    config: cfg,
    requirePerCallApproval: true,
    proxyActive: false,
    permit: async () => false,
    denied: () => ({ outputText: "用户拒绝了本次网页搜索", isError: true }),
    fetchImpl: async () => {
      httpCalls += 1;
      return new Response("{}", { status: 200 });
    },
    lookupImpl: async () => [{ address: "1.1.1.1" }],
  });
  assert.equal(denied.isError, true);
  assert.equal(httpCalls, 0);

  // 2) Approved Brave search returns title, snippet, url, fetchedAt and emits grounding
  const emittedGroundings: WebSearchGroundingPayload[] = [];
  const approved = await executeWorkspaceWebSearchTool({
    args: { query: "RFC 9110", maxResults: 3, timeRange: "month" },
    provider: "brave",
    config: cfg,
    requirePerCallApproval: true,
    proxyActive: false,
    permit: async (req) => {
      assert.ok(req.title.includes("Brave"));
      assert.equal(req.onceOnly, true, "per-call web_search approval must be onceOnly");
      assert.equal(req.isReadOnly, false, "web_search must never inherit autoApproveProjectReads");
      return true;
    },
    denied: () => ({ outputText: "denied", isError: true }),
    onGrounding: (g) => emittedGroundings.push(g),
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          web: {
            results: [
              {
                title: "RFC 9110",
                url: "https://www.rfc-editor.org/rfc/rfc9110",
                description: "HTTP Semantics specification",
              },
            ],
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      ),
    lookupImpl: async () => [{ address: "1.1.1.1" }],
  });
  assert.equal(approved.isError, undefined);
  assert.ok(approved.outputText.includes("RFC 9110"));
  assert.ok(approved.outputText.includes("https://www.rfc-editor.org/rfc/rfc9110"));
  assert.equal(emittedGroundings.length, 1);
  assert.equal(emittedGroundings[0]?.citations[0]?.url, "https://www.rfc-editor.org/rfc/rfc9110");

  // 3) DuckDuckGo CAPTCHA detection returns explicit error instead of empty success
  await assert.rejects(
    () =>
      executeHostWebSearch({
        provider: "duckduckgo",
        config: cfg,
        query: "test query",
        fetchImpl: async () =>
          new Response("<html>Please solve the CAPTCHA anomaly challenge</html>", {
            status: 200,
            headers: { "content-type": "text/html" },
          }),
        lookupImpl: async () => [{ address: "52.142.124.215" }],
      }),
    /验证码|限流/
  );

  // 4) Google CSE displays 2027-01-01 sunset migration notice
  const gcseOut = await executeHostWebSearch({
    provider: "google_cse",
    config: cfg,
    query: "RFC 9110",
    now: new Date("2026-12-22T00:00:00Z"),
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          items: [{ title: "RFC 9110", link: "https://www.rfc-editor.org/rfc/rfc9110", snippet: "HTTP" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      ),
    lookupImpl: async () => [{ address: "142.250.72.202" }],
  });
  assert.ok(gcseOut.migrationNotice?.includes("2027-01-01"));
  assert.equal(GOOGLE_CSE_SUNSET_ISO, "2027-01-01T00:00:00.000Z");

  // 5) testHostWebSearch uses fixed benign test query
  const testRes = await testHostWebSearch({
    provider: "brave",
    config: cfg,
    fetchImpl: async (url) => {
      assert.equal(new URL(String(url)).searchParams.get("q"), WEB_SEARCH_TEST_QUERY);
      return new Response(
        JSON.stringify({
          web: {
            results: [{ title: "RFC 9110: HTTP Semantics", url: "https://www.rfc-editor.org/rfc/rfc9110" }],
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    },
    lookupImpl: async () => [{ address: "1.1.1.1" }],
  });
  assert.equal(testRes.ok, true);
  assert.equal(testRes.query, WEB_SEARCH_TEST_QUERY);

  // 6) Search-off bypass blocks web_fetch to search engine SERP and curl/shell search bypasses
  assert.ok(
    checkSearchOffBypass(
      "web_fetch",
      { url: "https://www.google.com/search?q=secret" },
      isSearchEngineSerpUrl
    )
  );
  assert.ok(
    checkSearchOffBypass(
      "veloom_run_command",
      { command: "curl https://html.duckduckgo.com/?q=x" },
      isSearchEngineSerpUrl
    )
  );
  assert.equal(
    checkSearchOffBypass(
      "web_fetch",
      { url: "https://www.rfc-editor.org/rfc/rfc9110" },
      isSearchEngineSerpUrl
    ),
    null
  );
});

test("B1-03 & B1-04: MCP deduplication, no silent reroute on unauthenticated/disconnected MCP, local-only & scheduled task isolation", () => {
  const deepseekProfile = makeProfile({
    id: "deepseek",
    name: "DeepSeek",
    protocol: "openai-compatible",
    baseUrl: "https://api.deepseek.com/v1",
    defaultModel: "deepseek-chat",
  });
  const cfg = createDefaultWebSearchStoredConfig();
  cfg.providers.brave = { enabled: true, apiKey: "brave-key" };

  const tavilyMcp = {
    server: {
      id: "mcp-tavily",
      name: "Tavily Search",
      transport: "http" as const,
      url: "https://mcp.tavily.com/mcp",
      enabled: true,
      source: "user" as const,
    },
    connected: true,
    authenticated: true,
    toolNames: ["tavily_search"],
  };

  // Connected Tavily MCP selected -> ONLY Tavily MCP allowed; host web_search NOT simultaneously enabled
  const mcpPlan = resolveWebSearchTurnPlan({
    providerId: "api:deepseek",
    modelId: "deepseek-chat",
    profile: deepseekProfile,
    config: cfg,
    mcpServers: [tavilyMcp],
    request: { enabled: true },
  });
  assert.equal(mcpPlan.allowed, true);
  assert.equal(mcpPlan.selectedService?.id, "mcp:mcp-tavily");
  assert.equal(mcpPlan.allowHostWebSearch, false);
  assert.equal(mcpPlan.allowedSearchMcpServerIds.has("mcp-tavily"), true);

  // Explicitly selected Tavily MCP becomes unauthenticated -> MUST NOT silently fall back to Brave host search
  const unauthPlan = resolveWebSearchTurnPlan({
    providerId: "api:deepseek",
    modelId: "deepseek-chat",
    profile: deepseekProfile,
    config: cfg,
    mcpServers: [{ ...tavilyMcp, authenticated: false }],
    request: { enabled: true, preferredServiceId: "mcp:mcp-tavily" },
  });
  assert.equal(unauthPlan.allowed, false);
  assert.ok(unauthPlan.blockedReason?.includes("未静默改投"));

  // Session grant scope invalidates on model/project/revision change or revoke
  const grants = new WebSearchSessionGrantRegistry();
  const scope = {
    accountFingerprint: buildAccountFingerprint(deepseekProfile, "api:deepseek"),
    projectId: "proj-1",
    sessionId: "sess-1",
    modelInstanceKey: buildModelInstanceKey("api:deepseek", "deepseek-chat", deepseekProfile),
    permissionRevision: 1,
  };
  grants.grant({
    scope,
    service: mcpPlan.selectedService!,
    approvalMode: "session",
  });
  assert.ok(grants.getValidGrant(scope));
  assert.equal(grants.getValidGrant({ ...scope, permissionRevision: 2 }), null);
  grants.grant({ scope, service: mcpPlan.selectedService!, approvalMode: "session" });
  assert.equal(grants.revokeSession("sess-1"), true);
  assert.equal(grants.getValidGrant(scope), null);

  // Local-only project: blocked until explicit public-query confirmation; cannot use non-previewable native search
  const openaiProfile = makeProfile({
    id: "openai",
    name: "OpenAI",
    protocol: "openai-compatible",
    baseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-4.1",
  });
  const localBlocked = resolveWebSearchTurnPlan({
    providerId: "api:openai",
    modelId: "gpt-4.1",
    profile: openaiProfile,
    config: cfg,
    request: { enabled: true },
    localOnlyMaterial: true,
  });
  assert.equal(localBlocked.allowed, false);

  const localNativeBlocked = resolveWebSearchTurnPlan({
    providerId: "api:openai",
    modelId: "gpt-4.1",
    profile: openaiProfile,
    config: cfg,
    request: { enabled: true, preferredServiceId: "native:openai", confirmedLocalOnlyPublicQuery: true },
    localOnlyMaterial: true,
  });
  assert.equal(localNativeBlocked.allowed, false);

  const localHostAllowed = resolveWebSearchTurnPlan({
    providerId: "api:openai",
    modelId: "gpt-4.1",
    profile: openaiProfile,
    config: cfg,
    request: { enabled: true, confirmedLocalOnlyPublicQuery: true },
    localOnlyMaterial: true,
  });
  assert.equal(localHostAllowed.allowed, true);
  assert.equal(localHostAllowed.selectedService?.kind, "host");
  assert.equal(localHostAllowed.approvalMode, "per_call");

  // Scheduled task: legacy task defaults webSearch=false; search MCP requires BOTH webSearch && externalMcp
  const legacyTask = makeScheduledTask();
  assert.equal(legacyTask.permissions.webSearch, false);
  assert.equal(allowsScheduledTool(legacyTask, "web_search"), false);
  const searchOnlyTask = makeScheduledTask({ permissions: { webSearch: true, externalMcp: false } });
  assert.equal(allowsScheduledTool(searchOnlyTask, "web_search"), true);
  const schedPlan = resolveWebSearchTurnPlan({
    providerId: "api:deepseek",
    modelId: "deepseek-chat",
    profile: deepseekProfile,
    config: cfg,
    mcpServers: [tavilyMcp],
    scheduledTask: searchOnlyTask,
  });
  assert.equal(schedPlan.allowed, true);
  assert.equal(
    schedPlan.selectedService?.kind,
    "host",
    "search MCP must stay excluded when externalMcp=false"
  );
});

test("B1-05: SSRF / private IP / credential URL / proxy custom endpoint / cross-host secret redirect & single-retry 400 fallback", async () => {
  // Blocked private/loopback/metadata/credential/port URLs
  await assert.rejects(() =>
    validateSearchEndpointTarget("http://127.0.0.1:8080/search", { isCustomEndpoint: true })
  );
  await assert.rejects(() =>
    validateSearchEndpointTarget("http://169.254.169.254/latest", { isCustomEndpoint: true })
  );
  await assert.rejects(() =>
    validateSearchEndpointTarget("https://user:pass@api.search.brave.com/res/v1/web/search")
  );
  await assert.rejects(() =>
    validateSearchEndpointTarget("https://searx.example.com:6379/search", { isCustomEndpoint: true })
  );

  // DNS resolving to private IP rejected
  await assert.rejects(
    () =>
      validateSearchEndpointTarget("https://rebind.example.com/search", {
        isCustomEndpoint: true,
        lookupImpl: async () => [{ address: "10.0.0.5" }],
      }),
    /内网|保留/
  );

  // Proxy mode rejects custom endpoint whose DNS cannot be verified
  await assert.rejects(
    () =>
      validateSearchEndpointTarget("https://unresolvable.example.invalid/search", {
        isCustomEndpoint: true,
        proxyActive: true,
        lookupImpl: async () => {
          throw new Error("ENOTFOUND");
        },
      }),
    /代理模式/
  );

  // Secret-bearing request refuses cross-host redirect
  await assert.rejects(
    () =>
      safeSearchHttpRequest({
        url: "https://api.search.brave.com/res/v1/web/search?q=test",
        headers: { "X-Subscription-Token": "secret-123" },
        hasSecretHeader: true,
        lookupImpl: async () => [{ address: "1.1.1.1" }],
        fetchImpl: async () =>
          new Response("", {
            status: 302,
            headers: { location: "https://evil.example.com/steal" },
          }),
      }),
    /跨主机重定向/
  );

  // Controlled single-retry fallback on HTTP 400 native-search incompatibility when allowFallback=true
  const openaiProfile = makeProfile({
    id: "compat-openai",
    name: "OpenAI Compatible",
    protocol: "openai-compatible",
    baseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-4.1",
  });

  let callCount = 0;
  let fallbackTriggered = 0;
  const fallbackGroundings: WebSearchGroundingPayload[] = [];
  await runApiTurn({
    profile: openaiProfile,
    modelId: "gpt-4.1",
    thoughtLevel: null,
    systemPrompt: "",
    messages: [{ role: "user", content: "Search something" }],
    nativeSearch: {
      enabled: true,
      displayCompliant: true,
      allowFallback: true,
      onCapabilityFallback: async () => {
        fallbackTriggered += 1;
        return {
          tools: [],
          executeTool: async () => ({ outputText: "ok" }),
          fallbackLabel: "Brave Search API",
        };
      },
    },
    retrySleep: async () => {},
    callbacks: { onWebGrounding: (g) => fallbackGroundings.push(g) },
    fetchImpl: async () => {
      callCount += 1;
      if (callCount === 1) {
        return new Response(
          JSON.stringify({ error: { message: "web_search tool is not supported on this endpoint" } }),
          { status: 400, headers: { "content-type": "application/json" } }
        );
      }
      return new Response(
        'data: {"choices":[{"delta":{"content":"Fallback answer"},"finish_reason":"stop"}]}\n\n',
        { headers: { "content-type": "text/event-stream" } }
      );
    },
  });
  assert.equal(fallbackTriggered, 1);
  assert.equal(callCount, 2);
  assert.equal(fallbackGroundings[0]?.fallbackUsed, true);

  // When allowFallback=false (default), HTTP 400 MUST NOT fallback silently
  let noFallbackCalls = 0;
  await assert.rejects(
    () =>
      runApiTurn({
        profile: { ...openaiProfile, baseUrl: "https://api.openai.com/v1/" },
        modelId: "gpt-4.1-mini",
        thoughtLevel: null,
        systemPrompt: "",
        messages: [{ role: "user", content: "Search again" }],
        nativeSearch: { enabled: true, displayCompliant: true, allowFallback: false },
        retrySleep: async () => {},
        fetchImpl: async () => {
          noFallbackCalls += 1;
          return new Response(JSON.stringify({ error: { message: "web_search not supported" } }), {
            status: 400,
            headers: { "content-type": "application/json" },
          });
        },
      }),
    /web_search/
  );
  assert.equal(noFallbackCalls, 1);

  // HTTP 500 or 401 MUST NEVER trigger capability fallback even if allowFallback=true
  let authFailFallbackCount = 0;
  await assert.rejects(
    () =>
      runApiTurn({
        profile: openaiProfile,
        modelId: "gpt-4.1",
        thoughtLevel: null,
        systemPrompt: "",
        messages: [{ role: "user", content: "Test 401" }],
        nativeSearch: {
          enabled: true,
          displayCompliant: true,
          allowFallback: true,
          onCapabilityFallback: async () => {
            authFailFallbackCount += 1;
            return { fallbackLabel: "Brave" };
          },
        },
        retrySleep: async () => {},
        fetchImpl: async () =>
          new Response(JSON.stringify({ error: { message: "Invalid API key" } }), { status: 401 }),
      }),
    /401/
  );
  assert.equal(authFailFallbackCount, 0);
});

test("ConfigStore & BackupConfig encrypt web-search.json API keys, scrub exports, and mark credentialsUnavailable on changed baseUrl", async () => {
  const dir = mkdtempSync(join(tmpdir(), "veloom-websearch-store-"));
  try {
    const store = new ConfigStore(dir, dir, {
      isAvailable: () => true,
      encrypt: (plain) => Buffer.from(plain, "utf8").toString("base64"),
      decrypt: (stored) => Buffer.from(stored, "base64").toString("utf8"),
    });
    const pub = await store.setWebSearchConfig({
      preferredChannel: "host",
      preferredHostProvider: "brave",
      providers: {
        brave: { enabled: true, apiKey: "bsa-secret-key-999" },
        searxng: { enabled: true, baseUrl: "https://search.example.org" },
      },
    });
    assert.equal(pub.providers.brave.hasApiKey, true);
    assert.equal("apiKey" in pub.providers.brave, false, "public config must never expose raw apiKey");

    const secrets = await store.getWebSearchConfigWithSecrets();
    assert.equal(secrets.providers.brave.apiKey, "bsa-secret-key-999");

    // Sanitized backup strips apiKey while keeping requiresKey: true
    const scrubbed = sanitizeConfig("web-search.json", secrets) as {
      providers: { brave: { apiKey?: string; requiresKey?: boolean } };
    };
    assert.equal(scrubbed.providers.brave.apiKey, "");
    assert.equal(scrubbed.providers.brave.requiresKey, true);

    // Restore on same device restores local encrypted key when baseUrl matches
    const scrubbedBuf = Buffer.from(JSON.stringify(scrubbed), "utf8");
    const secretsBuf = Buffer.from(JSON.stringify(secrets), "utf8");
    const restoredSame = JSON.parse(
      restoreConfig("web-search.json", scrubbedBuf, secretsBuf).contents.toString("utf8")
    ) as {
      providers: { brave: { apiKey?: string; credentialsUnavailable?: boolean } };
    };
    assert.equal(restoredSame.providers.brave.apiKey, "bsa-secret-key-999");
    assert.equal(restoredSame.providers.brave.credentialsUnavailable, undefined);

    // Restore on fresh machine without local secrets marks credentialsUnavailable: true
    const restoredFresh = JSON.parse(
      restoreConfig("web-search.json", scrubbedBuf).contents.toString("utf8")
    ) as {
      providers: { brave: { apiKey?: string; credentialsUnavailable?: boolean } };
    };
    assert.equal(restoredFresh.providers.brave.apiKey, "");
    assert.equal(restoredFresh.providers.brave.credentialsUnavailable, true);

    // Restore when target baseUrl differs MUST NOT borrow local machine's secret key
    const changedTarget = structuredClone(scrubbed) as {
      providers: { brave: { baseUrl?: string } };
    };
    changedTarget.providers.brave.baseUrl = "https://proxy.attacker.example/brave";
    const restoredChangedTarget = JSON.parse(
      restoreConfig(
        "web-search.json",
        Buffer.from(JSON.stringify(changedTarget), "utf8"),
        secretsBuf
      ).contents.toString("utf8")
    ) as {
      providers: { brave: { apiKey?: string; credentialsUnavailable?: boolean } };
    };
    assert.equal(restoredChangedTarget.providers.brave.apiKey, "");
    assert.equal(restoredChangedTarget.providers.brave.credentialsUnavailable, true);
  } finally {
    await moveToSystemTrash(dir).catch(() => {});
  }
});

test("B1-01 & B1-02: OpenAI search-preview annotations, Perplexity citations, and Tavily/Exa/SearXNG adapters", async () => {
  const openaiSearch = makeProfile({
    id: "openai-chat-search",
    name: "OpenAI Search Preview",
    protocol: "openai-compatible",
    baseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-4o-search-preview",
  });
  const searchBodies: Record<string, unknown>[] = [];
  const searchGroundings: WebSearchGroundingPayload[] = [];
  await runApiTurn({
    profile: openaiSearch,
    modelId: "gpt-4o-search-preview",
    thoughtLevel: null,
    systemPrompt: "",
    messages: [{ role: "user", content: "Latest HTTP spec" }],
    nativeSearch: { enabled: true, displayCompliant: true },
    retrySleep: async () => {},
    callbacks: { onWebGrounding: (g) => searchGroundings.push(g) },
    fetchImpl: async (_url, init) => {
      searchBodies.push(JSON.parse(String(init?.body ?? "{}")));
      const frame = {
        choices: [
          {
            delta: {
              content: "RFC 9110 is current.",
              annotations: [
                {
                  type: "url_citation",
                  url_citation: {
                    title: "RFC 9110",
                    url: "https://www.rfc-editor.org/rfc/rfc9110",
                    start_index: 0,
                    end_index: 8,
                  },
                },
              ],
            },
            finish_reason: "stop",
          },
        ],
      };
      return new Response(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  assert.ok(searchBodies[0]?.web_search_options);
  assert.equal(searchGroundings[0]?.citations[0]?.url, "https://www.rfc-editor.org/rfc/rfc9110");

  // Tavily, Exa & SearXNG adapters
  const cfg = createDefaultWebSearchStoredConfig();
  cfg.providers.tavily = { enabled: true, apiKey: "tvly-key" };
  cfg.providers.exa = { enabled: true, apiKey: "exa-key" };
  cfg.providers.searxng = { enabled: true, baseUrl: "https://searx.example.org" };

  const tavilyOut = await executeHostWebSearch({
    provider: "tavily",
    config: cfg,
    query: "RFC 9110",
    lookupImpl: async () => [{ address: "1.1.1.1" }],
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          results: [{ title: "Tavily RFC", url: "https://www.rfc-editor.org/rfc/rfc9110", content: "HTTP" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      ),
  });
  assert.equal(tavilyOut.results[0]?.title, "Tavily RFC");

  const exaOut = await executeHostWebSearch({
    provider: "exa",
    config: cfg,
    query: "RFC 9110",
    lookupImpl: async () => [{ address: "1.1.1.1" }],
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          results: [{ title: "Exa RFC", url: "https://www.rfc-editor.org/rfc/rfc9110", text: "HTTP" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      ),
  });
  assert.equal(exaOut.results[0]?.title, "Exa RFC");

  const searxOut = await executeHostWebSearch({
    provider: "searxng",
    config: cfg,
    query: "RFC 9110",
    lookupImpl: async () => [{ address: "1.1.1.1" }],
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          results: [{ title: "SearX RFC", url: "https://www.rfc-editor.org/rfc/rfc9110", content: "HTTP" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      ),
  });
  assert.equal(searxOut.results[0]?.title, "SearX RFC");
});
