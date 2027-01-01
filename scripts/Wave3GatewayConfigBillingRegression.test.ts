import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  buildGeminiUrl,
  buildOpenAiUrl,
  openAiUsage,
  setHeaderCaseInsensitive,
} from "../packages/acp-gateway/src/ApiClientStream.js";
import { requestCompletion } from "../packages/acp-gateway/src/ApiClientProviders.js";
import { ApiMaterials } from "../packages/acp-gateway/src/ApiMaterials.js";
import { buildCuratedWithRegistryEnrichment } from "../packages/acp-gateway/src/CliAgentCatalog.js";
import { readMcpFile } from "../packages/config-store/src/StoreMcp.js";
import { upsertMailAccountOp } from "../packages/config-store/src/StoreConnectors.js";
import { readApiProfilesOp } from "../packages/config-store/src/StoreProfiles.js";
import { updateWebSearchConfigOp } from "../packages/config-store/src/StoreWebSearch.js";
import { estimateModelCostUsd } from "../packages/shared/src/ModelRegistry.js";
import { isBackgroundPausedByBudget } from "../packages/shared/src/SecurityRules.js";
import type { ApiProviderProfile, McpServerConfig, SessionGoalState } from "../packages/shared/src/Types.js";
import { DirectUsageCounter, resolveTurnCostsByCurrency } from "../apps/desktop/src/DirectUsageCounter.js";
import { GoalDriver } from "../apps/desktop/src/GoalDriver.js";
import { McpCatalogCache } from "../apps/desktop/src/McpCatalogCache.js";
import {
  classifyProfilePrivacyTier,
  isFailoverEligibleError,
  resolveFailoverCandidates,
} from "../apps/desktop/src/ModelFailoverRouter.js";

function makeProfile(overrides: Partial<ApiProviderProfile> = {}): ApiProviderProfile {
  return {
    id: "p1",
    name: "Test Profile",
    protocol: "openai-compatible",
    baseUrl: "https://api.openai.com/v1",
    apiKey: "sk-test-secret-1234567890",
    defaultModel: "gpt-4.1",
    models: ["gpt-4.1"],
    enabled: true,
    ...overrides,
  };
}

function sse(...frames: object[]): Response {
  return new Response(
    `${frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("")}data: [DONE]\n\n`,
    { headers: { "content-type": "text/event-stream" } }
  );
}

async function makeTempDir(t: TestContext, prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("P2-R2-D-P0-2 & P2-4: ModelFailoverRouter enforces strict loopback tier, header auth, 402, and anchored status regex", () => {
  assert.equal(classifyProfilePrivacyTier({ baseUrl: "http://127.0.0.1:11434/v1" }), "local");
  assert.equal(classifyProfilePrivacyTier({ baseUrl: "http://localhost:1234/v1" }), "local");
  assert.equal(classifyProfilePrivacyTier({ baseUrl: "http://[::1]:11434/v1" }), "local");
  // LAN / mDNS / 0.0.0.0 must be classified as cloud to match PrivacyRouting.isLocalOnlyModelEndpoint
  assert.equal(classifyProfilePrivacyTier({ baseUrl: "http://192.168.1.50:8000/v1" }), "cloud");
  assert.equal(classifyProfilePrivacyTier({ baseUrl: "http://10.0.0.5:8000/v1" }), "cloud");
  assert.equal(classifyProfilePrivacyTier({ baseUrl: "http://172.16.0.10:8000/v1" }), "cloud");
  assert.equal(classifyProfilePrivacyTier({ baseUrl: "http://server.local:8000/v1" }), "cloud");
  assert.equal(classifyProfilePrivacyTier({ baseUrl: "http://0.0.0.0:8000/v1" }), "cloud");

  // Header-authed cloud profile included; credentialsUnavailable excluded
  const primary = makeProfile({ id: "p-primary", apiKey: "sk-1" });
  const headerAuthed = makeProfile({
    id: "p-header",
    apiKey: "",
    headers: { "X-Api-Key": "custom-secret" },
    models: ["gpt-4.1-mini"],
    defaultModel: "gpt-4.1-mini",
  });
  const unavailable = makeProfile({
    id: "p-unavail",
    apiKey: "sk-2",
    credentialsUnavailable: true,
    models: ["gpt-4o"],
    defaultModel: "gpt-4o",
  });
  const candidates = resolveFailoverCandidates({
    primaryProfile: primary,
    primaryModelId: "gpt-4.1",
    allProfiles: [primary, headerAuthed, unavailable],
    routing: {
      fallbackChain: [
        { profileId: "p-header", modelId: "gpt-4.1-mini" },
        { profileId: "p-unavail", modelId: "gpt-4o" },
      ],
    },
  });
  assert.deepEqual(
    candidates.map((c) => c.profile.id),
    ["p-primary", "p-header"]
  );

  // HTTP 402 eligible; bare numbers like "400ms" or request IDs must not falsely classify
  const err402 = Object.assign(new Error("Payment required"), { status: 402 });
  assert.equal(isFailoverEligibleError(err402), true);
  assert.equal(isFailoverEligibleError(new Error("Request timed out after 400ms")), true);
  assert.equal(isFailoverEligibleError(new Error("Bad input payload id 503999")), false);
  assert.equal(isFailoverEligibleError(new Error("HTTP 401 Unauthorized")), false);
});

test("P2-R2-D-P1-1 & P1-2: OpenAI/Gemini reasoning cost semantics, local endpoint skip, searchCostAmount & unverified budget guard", () => {
  // OpenAI o3 includes reasoning_tokens inside completion_tokens -> must not double-bill
  const o3NoDouble = estimateModelCostUsd(
    "o3",
    { inputTokens: 0, outputTokens: 1_000_000, thoughtTokens: 500_000 },
    { thoughtTokensIncludedInOutput: true }
  );
  const o3GeminiStyle = estimateModelCostUsd(
    "o3",
    { inputTokens: 0, outputTokens: 1_000_000, thoughtTokens: 500_000 },
    { thoughtTokensIncludedInOutput: false }
  );
  assert.equal(o3NoDouble, 8);
  assert.equal(o3GeminiStyle, 12);

  // Local loopback endpoint must never bill fake USD
  assert.equal(
    estimateModelCostUsd(
      "deepseek-r1",
      { inputTokens: 1_000_000, outputTokens: 1_000_000 },
      { baseUrl: "http://127.0.0.1:11434/v1" }
    ),
    null
  );

  // resolveTurnCostsByCurrency handles protocol-aware thoughts, tiny search fee, and searchCostAmount
  const resolved = resolveTurnCostsByCurrency({
    modelId: "o3",
    protocol: "openai-compatible",
    baseUrl: "https://api.openai.com/v1",
    inputTokens: 0,
    outputTokens: 1_000_000,
    thoughtTokens: 500_000,
    searchCount: 1,
    costsByCurrency: { USD: 0.005 },
  });
  assert.equal(resolved.costEstimated, true);
  assert.equal(resolved.costsByCurrency.USD, 8.005);

  const counter = new DirectUsageCounter();
  counter.add({ used: 100, size: 1000, inputTokens: 60, outputTokens: 40, searchCostAmount: 0.025 });
  assert.equal(counter.totals.costsByCurrency.USD, 0.025);

  // Unverified turns pause background work when allowUnpricedBackground is false
  assert.equal(
    isBackgroundPausedByBudget({
      todayUsd: 0,
      monthUsd: 0,
      todayUnverified: 1,
      monthUnverified: 1,
      dailyLimitUsd: 5,
      monthlyLimitUsd: 20,
      dailyExceeded: false,
      monthlyExceeded: false,
      pauseBackgroundOnLimit: true,
      allowUnpricedBackground: false,
    }),
    true
  );
  assert.equal(
    isBackgroundPausedByBudget({
      todayUsd: 0,
      monthUsd: 0,
      todayUnverified: 1,
      monthUnverified: 1,
      dailyLimitUsd: 5,
      monthlyLimitUsd: 20,
      dailyExceeded: false,
      monthlyExceeded: false,
      pauseBackgroundOnLimit: true,
      allowUnpricedBackground: true,
    }),
    false
  );
});

test("P2-R2-D-P1-1, P2-3 & P3-1: openAiUsage numeric cost, query-param URL join & case-insensitive headers", () => {
  const usageNumeric = openAiUsage(
    { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cost: 0.00412 },
    "openrouter/test"
  );
  assert.deepEqual(usageNumeric?.cost, { amount: 0.00412, currency: "USD" });

  const usageDetails = openAiUsage(
    {
      prompt_tokens: 10,
      completion_tokens: 5,
      total_tokens: 15,
      cost_details: { upstream_inference_cost: 0.01 },
    },
    "openrouter/test"
  );
  assert.deepEqual(usageDetails?.cost, { amount: 0.01, currency: "USD" });

  assert.equal(
    buildOpenAiUrl(
      "https://my.openai.azure.com/openai/deployments/gpt-5?api-version=2025-01-01-preview",
      "/chat/completions"
    ),
    "https://my.openai.azure.com/openai/deployments/gpt-5/chat/completions?api-version=2025-01-01-preview"
  );
  assert.equal(
    buildGeminiUrl(
      "https://proxy.example.com/v1beta?key=abc",
      "/models/gemini-2.5-flash:streamGenerateContent?alt=sse"
    ),
    "https://proxy.example.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?key=abc&alt=sse"
  );

  const hdrs: Record<string, string> = { authorization: "Bearer old", "X-Other": "1" };
  setHeaderCaseInsensitive(hdrs, "Authorization", "Bearer new");
  assert.deepEqual(hdrs, { "X-Other": "1", Authorization: "Bearer new" });
});

test("P2-R2-D-P1-3, P2-2 & P2-3: parallel tool_calls collision, Responses arg preservation/redaction & Gemini JSON fallback", async () => {
  const profile = makeProfile();
  const completion = await requestCompletion({
    profile,
    modelId: "gpt-4.1",
    thoughtLevel: null,
    systemPrompt: "",
    messages: [{ role: "user", content: "hi" }],
    wireMessages: [{ role: "user", content: "hi" }],
    features: { streamUsage: false },
    fetchImpl: async () =>
      sse(
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  { index: 0, id: "call_a", function: { name: "read_file", arguments: '{"p":"a"}' } },
                ],
              },
            },
          ],
        },
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  { index: 0, id: "call_b", function: { name: "read_file", arguments: '{"p":"b"}' } },
                ],
              },
            },
          ],
        },
        {
          choices: [
            { delta: { tool_calls: [{ function: { arguments: "" } }] }, finish_reason: "tool_calls" },
          ],
        }
      ),
  });
  assert.equal(completion.calls?.length, 2);
  assert.deepEqual(
    completion.calls?.map((c) => [c.id, c.name, c.rawJson]),
    [
      ["call_a", "read_file", '{"p":"a"}'],
      ["call_b", "read_file", '{"p":"b"}'],
    ]
  );

  // Responses API preserves streamed args when response.completed sends empty arguments
  const respProfile = makeProfile({
    baseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-6-mini",
    models: ["gpt-6-mini"],
  });
  const respCompletion = await requestCompletion({
    profile: respProfile,
    modelId: "gpt-6-mini",
    thoughtLevel: null,
    systemPrompt: "",
    messages: [{ role: "user", content: "hi" }],
    wireMessages: [{ role: "user", content: "hi" }],
    features: { streamUsage: false },
    fetchImpl: async () =>
      new Response(
        [
          {
            type: "response.output_item.added",
            item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "glob_files", arguments: "" },
          },
          { type: "response.function_call_arguments.delta", item_id: "fc_1", delta: '{"pattern":"*.ts"}' },
          {
            type: "response.completed",
            response: {
              output: [
                { type: "function_call", id: "fc_1", call_id: "call_1", name: "glob_files", arguments: "" },
              ],
            },
          },
        ]
          .map((e) => `data: ${JSON.stringify(e)}\n\n`)
          .join(""),
        { headers: { "content-type": "text/event-stream" } }
      ),
  });
  assert.equal(respCompletion.calls?.[0]?.rawJson, '{"pattern":"*.ts"}');

  // Responses API redacts secrets in non-streaming error JSON
  await assert.rejects(
    () =>
      requestCompletion({
        profile: respProfile,
        modelId: "gpt-6-mini",
        thoughtLevel: null,
        systemPrompt: "",
        messages: [{ role: "user", content: "hi" }],
        wireMessages: [{ role: "user", content: "hi" }],
        features: { streamUsage: false },
        fetchImpl: async () =>
          Response.json({ error: { message: "Invalid key sk-1234567890abcdefghijklmnop" } }),
      }),
    (err: Error) => !err.message.includes("sk-1234567890abcdefghijklmnop")
  );

  // Gemini non-SSE JSON fallback
  const gemProfile = makeProfile({
    protocol: "gemini",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    defaultModel: "gemini-2.5-flash",
    models: ["gemini-2.5-flash"],
  });
  const gemCompletion = await requestCompletion({
    profile: gemProfile,
    modelId: "gemini-2.5-flash",
    thoughtLevel: null,
    systemPrompt: "",
    messages: [{ role: "user", content: "hi" }],
    wireMessages: [{ role: "user", parts: [{ text: "hi" }] }],
    features: { streamUsage: false },
    fetchImpl: async () =>
      Response.json({
        candidates: [{ content: { parts: [{ text: "hello json" }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 },
      }),
  });
  assert.equal(gemCompletion.stopReason, "STOP");
  assert.deepEqual(gemCompletion.assistant, { role: "model", parts: [{ text: "hello json" }] });
});

test("P2-R2-D-P3-1: ApiMaterials.recover triggers on Gemini payload-size error", () => {
  const materials = new ApiMaterials({}, "gemini-2.5-flash");
  materials.message({
    role: "user",
    content: "review",
    materials: [{ sourceId: "doc1", revision: "1", text: "a".repeat(500) }],
  });
  const recovered = materials.recover(new Error("Request payload size exceeds the limit: 20971520 bytes"));
  assert.equal(recovered, true);
});

test("P2-R2-D-P1-6: CliAgentCatalog preserves exact semver npm pins while keeping clean executable names", () => {
  const { dynamicRecipes } = buildCuratedWithRegistryEnrichment([
    { id: "dirac", name: "Dirac", distribution: { npx: { package: "dirac-cli@0.6.8", args: ["--acp"] } } },
    {
      id: "kilo",
      name: "Kilo",
      distribution: { npx: { package: "@kilocode/cli@7.11.2", args: ["acp"] } },
    },
  ]);
  assert.equal(dynamicRecipes[0]?.installOptions[0]?.packageName, "dirac-cli@0.6.8");
  assert.equal(dynamicRecipes[0]?.probeCommand, "dirac");
  assert.equal(dynamicRecipes[1]?.installOptions[0]?.packageName, "@kilocode/cli@7.11.2");
  assert.equal(dynamicRecipes[1]?.probeCommand, "kilo");
});

test("P2-R2-D-P2-5: McpCatalogCache stays stable across OAuth Bearer token rotations", async (t) => {
  const dir = await makeTempDir(t, "veloom-mcp-oauth-cache-");
  const cache = new McpCatalogCache(dir);
  const srv1: McpServerConfig = {
    id: "oauth-mcp",
    name: "OAuth MCP",
    source: "user",
    transport: "http",
    url: "https://mcp.example.com/sse",
    headers: { Authorization: "Bearer token-v1" },
    enabled: true,
  };
  const srv2: McpServerConfig = {
    ...srv1,
    headers: { Authorization: "Bearer token-v2-rotated" },
  };
  cache.setCachedTools(srv1, [{ name: "search", inputSchema: { type: "object" } }]);
  assert.equal(cache.getCachedTools(srv2)?.[0]?.name, "search");
  cache.recordFailure(srv1, "err 1", 1000);
  assert.equal(cache.checkAvailability(srv2, 2000).allowed, false);
});

test("P2-R2-D-P2-6: corrupt MCP, connector, web-search and API profile JSON files are quarantined instead of overwritten", async (t) => {
  const dir = await makeTempDir(t, "veloom-config-quarantine-");
  const mcpPath = join(dir, "mcp.json");
  const mailPath = join(dir, "mail.json");
  const calPath = join(dir, "cal.json");
  const wsPath = join(dir, "web-search.json");
  const apiPath = join(dir, "api-profiles.json");
  for (const p of [mcpPath, mailPath, calPath, wsPath, apiPath]) {
    await writeFile(p, "{corrupt-json", "utf8");
  }
  await assert.rejects(() => readMcpFile(mcpPath, true), /隔离备份/);
  await assert.rejects(
    () =>
      upsertMailAccountOp(
        { mailAccountsPath: mailPath, calendarFeedsPath: calPath, serialize: (op) => op() },
        {
          name: "A",
          preset: "custom",
          email: "a@example.com",
          imapHost: "imap.example.com",
          imapPort: 993,
          imapTls: true,
          smtpHost: "smtp.example.com",
          smtpPort: 465,
          smtpTls: true,
          username: "a",
          enabled: true,
        }
      ),
    /隔离备份/
  );
  await assert.rejects(() => updateWebSearchConfigOp(wsPath, undefined, (op) => op(), {}), /隔离备份/);
  await assert.rejects(() => readApiProfilesOp(apiPath, undefined, true, true), /隔离备份/);

  const entries = await readdir(dir);
  for (const base of ["mcp.json", "mail.json", "web-search.json", "api-profiles.json"]) {
    assert.ok(
      entries.some((f) => f.startsWith(`${base}.corrupt-`)),
      `missing quarantine backup for ${base}`
    );
  }
  const backup = entries.find((f) => f.startsWith("mcp.json.corrupt-"))!;
  assert.equal(await readFile(join(dir, backup), "utf8"), "{corrupt-json");
});

test("P2-R2-D-P3-1: GoalDriver calls onGoalRetired when updateGoal completes a replication goal", () => {
  const retired: string[] = [];
  let saved: SessionGoalState | null = null;
  const driver = new GoalDriver({
    getPersistedGoal: () => saved as unknown as Record<string, unknown> | null,
    setPersistedGoal: (_sid, g) => {
      saved = g as unknown as SessionGoalState | null;
    },
    sessionExists: () => true,
    isTurnActive: () => false,
    isQuitting: () => false,
    waitForTreeWork: async () => {},
    launchFullTurn: () => {},
    onGoalRetired: (_sid, goalId) => {
      retired.push(goalId);
    },
  });
  const created = driver.createGoal("s1", "replicate sheet", 5, {
    replication: { mode: "replicate" },
  });
  assert.equal(created.ok, true);
  const completed = driver.updateGoal("s1", {
    expectedRevision: created.goal!.revision,
    status: "complete",
  });
  assert.equal(completed.ok, true);
  assert.deepEqual(retired, [created.goal!.id]);
});
