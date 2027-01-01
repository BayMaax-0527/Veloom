import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  buildApiProviderConfigState,
  normalizeMcpInputSchema,
  pauseActiveToolTimeout,
  runApiTurn,
  withToolTimeout,
} from "@veloom/acp-gateway";
import { DOCUMENT_CONVERT_TARGET_FORMATS } from "@veloom/shared/OfficeEditTypes.js";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import type { ApiProviderProfile } from "@veloom/shared/Types.js";
import { HOST_WORKSPACE_TOOL_NAMES } from "@veloom/workspace-mcp/OfficeWriteApproval.js";
import type { LiveSessionEntry, MainRuntime } from "../apps/desktop/src/MainRuntime.js";
import { LoomLiteDb } from "../packages/context-loom/src/lite/LoomLiteDb.js";

const electronMockUrl =
  "data:text/javascript," +
  encodeURIComponent(
    "export const net={},app={isReady:()=>false,getPath:()=>'/tmp',getLocale:()=>'zh-CN'},BrowserWindow={fromWebContents:()=>null},Menu={},Tray={},ipcMain={},shell={},dialog={}," +
      "globalShortcut={},nativeTheme={},Notification={},session={},safeStorage={},screen={},nativeImage={},protocol={};"
  );
registerHooks({
  resolve(name, context, next) {
    return name === "electron" ? { shortCircuit: true, url: electronMockUrl } : next(name, context);
  },
});

const [
  { createAcpHostWorkspaceToolHandler },
  { resolveCompactionTarget },
  { executeDirect },
  { DirectUsageCounter },
  { loomQuery },
  { INTERACTIVE_ACP_HOST_TOOLS },
  { handleAcpPermissionRequest },
  { BASE_WORKSPACE_TOOLS },
] = await Promise.all([
  import("../apps/desktop/src/AcpHostWorkspaceTools.js"),
  import("../apps/desktop/src/ChatRecipient.js"),
  import("../apps/desktop/src/DirectModelTurn.js"),
  import("../apps/desktop/src/DirectUsageCounter.js"),
  import("../apps/desktop/src/LiteTools.js"),
  import("../apps/desktop/src/MainAcpConfig.js"),
  import("../apps/desktop/src/MainAcpPrompts.js"),
  import("../apps/desktop/src/WorkspaceToolSchemas.js"),
]);

test("AUD-40 & AUD-41: ACP workspace-mcp registers browser/goal/todo & 10 convert formats, blocks hard-readOnly plan exit, and enforces autoApproveProjectReads", async () => {
  assert.deepEqual(DOCUMENT_CONVERT_TARGET_FORMATS, [
    "pdf",
    "docx",
    "xlsx",
    "pptx",
    "html",
    "txt",
    "odt",
    "ods",
    "odp",
    "csv",
  ]);
  for (const toolName of [
    "veloom_todo_write",
    "veloom_create_goal",
    "veloom_browser_navigate",
    "veloom_browser_snapshot",
    "veloom_browser_act",
    "veloom_browser_scroll_wait",
    "veloom_browser_extract",
    "veloom_browser_screenshot",
    "veloom_browser_request_human",
  ]) {
    assert.equal(HOST_WORKSPACE_TOOL_NAMES.includes(toolName as never), true, `Missing ${toolName}`);
  }
  assert.equal(INTERACTIVE_ACP_HOST_TOOLS.includes("todo"), true);
  assert.equal(INTERACTIVE_ACP_HOST_TOOLS.includes("browser"), true);

  const dir = await mkdtemp(join(tmpdir(), "veloom-aud41-"));
  try {
    let askedReadPermission = 0;
    const turnCtrl = new AbortController();
    const entry = {
      inTurn: true,
      providerId: "codex-acp",
      projectPath: dir,
      activeTaskAccess: {
        preset: "strict",
        readOnly: true,
        noCommands: true,
        noExtensions: true,
        noDesktop: true,
        noNetwork: true,
      },
      activePlanMode: true,
      approvedPermissionKeys: new Set<string>(),
      turnWrittenFiles: new Set<string>(),
      configState: { currentModelId: "gpt-5" },
    } as unknown as LiveSessionEntry;

    const rt = {
      dataDir: dir,
      activeTurns: new Map([["s1", turnCtrl]]),
      liveSessions: new Map([["s1", entry]]),
      pendingPermissions: new Map(),
      pendingElicitations: new Map(),
      apiSessionApprovedPermissions: new Map(),
      cachedPreferences: {
        privacyMode: { enabled: false },
        projectReadOnlyMounts: {},
        notifications: { permissionNeededInBackground: false },
      },
      sessionWorkflows: {
        getPlanMode: () => true,
        setPlanMode: () => {},
        setApprovalPending: () => {},
        clearApprovalPending: () => {},
      },
      configStore: {
        getPermissionPolicy: async () => ({
          autoApproveProjectReads: false,
          autoApproveProjectWrites: false,
          rememberSessionApprovals: false,
          protectedFilePatterns: [],
          trustedExternalReadDirs: [],
        }),
      },
      mainWindow: {
        isDestroyed: () => false,
        isFocused: () => true,
        webContents: {
          isDestroyed: () => false,
          send: (_channel: string, ev: { type?: string; request?: { requestId: string } }) => {
            if (ev.type === "permission_request" && ev.request) {
              askedReadPermission += 1;
              const pending = rt.pendingPermissions.get(ev.request.requestId);
              pending?.resolve(null);
            }
          },
        },
      },
    } as unknown as MainRuntime;

    const handler = createAcpHostWorkspaceToolHandler({
      rt,
      sessionId: "s1",
      project: { id: "p1", name: "Proj", path: dir },
      entry,
    });

    const exitRes = await handler("veloom_exit_plan_mode", { plan: "# Plan" }, turnCtrl.signal);
    assert.equal(exitRes.isError, true);
    assert.match(exitRes.outputText, /只读/);

    const skillRes = await handler("veloom_read_skill", { name: "demo" }, turnCtrl.signal);
    assert.equal(skillRes.isError, true);

    const globRes = await handler("glob_project_files", { pattern: "**/*" }, turnCtrl.signal);
    assert.equal(globRes.isError, true);
    assert.equal(askedReadPermission, 1);

    const permOutcome = await handleAcpPermissionRequest(
      {
        rt,
        sessionId: "s1",
        providerId: "codex-acp",
        projectPath: dir,
        foreground: false,
        entry,
        getClientSessionId: () => "acp-1",
        officeGuard: { permission: () => null } as never,
        mcpTracker: {
          resolveMcpApproval: () => ({ server: "veloom-workspace", tool: "veloom_exit_plan_mode" }),
        } as never,
      },
      {
        sessionId: "acp-1",
        toolCall: { toolCallId: "tc1", title: "veloom_exit_plan_mode", kind: "other" },
        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
      }
    );
    assert.equal(permOutcome.outcome.outcome, "cancelled");
  } finally {
    await moveToSystemTrash(dir);
  }
});

test("AUD-42: loomQuery supports structured meeting_brief, calendar, and original modes for Chat and Scheduled tasks", async () => {
  const store = new LoomLiteDb(":memory:");
  try {
    const now = Date.now();
    store.source({
      source_id: "cal:work:primary",
      domain: "work",
      category: "calendar",
      access_tier: "full",
      collection_state: "active",
      project_scope_id: null,
    });
    const startIso = new Date(now + 20 * 60_000).toISOString();
    const endIso = new Date(now + 50 * 60_000).toISOString();
    const meetingOrigId = store.ingest({
      source_id: "cal:work:primary",
      domain: "work",
      external_object: "evt-42",
      version_stamp: "1",
      title: "Architecture Review",
      raw_text: "Architecture Review with Dana",
      locator: "evt-42",
      actor_name: "Dana",
      origin_class: "direct",
      observed_at: now,
      occurred_at: now + 20 * 60_000,
      ingest_status: "processed",
      metadata_json: JSON.stringify({
        calendar: {
          start: startIso,
          end: endIso,
          cancelled: false,
          attendees: [{ name: "Dana", email: "dana@example.com" }],
        },
      }),
    });

    const accessFn = async () =>
      ({
        enabled: true,
        auth: {
          revision: 1,
          engine: "api:openai:gpt-5",
          selection: {
            name: "Owner",
            role: "Lead",
            rules: "",
            projectIds: ["p1"],
            mailIds: [],
            captures: false,
          },
          bindings: [
            {
              source: "ws:work:p1",
              domain: "work",
              category: "workspace",
              account: "p1",
              label: "Proj",
              fingerprint: "fp1",
              localOnly: false,
            },
            {
              source: "cal:work:primary",
              domain: "work",
              category: "calendar",
              account: "primary",
              label: "Work Calendar",
              fingerprint: "fp2",
              localOnly: false,
            },
          ],
        },
      }) as never;

    const rt = {
      db: {
        getSession: () => ({ projectId: "p1", loomReferenceEnabled: true, archived: false }),
      },
    } as unknown as MainRuntime;

    const briefJson = JSON.parse(
      await loomQuery(
        store,
        accessFn,
        rt,
        { showMessageBox: async () => ({ response: 0, checkboxChecked: false }) },
        "p1",
        "s1",
        "veloom_loom_search",
        { mode: "meeting_brief" }
      )
    ) as { mode: string; meeting?: { title: string } };
    assert.equal(briefJson.mode, "meeting_brief");
    assert.equal(briefJson.meeting?.title, "Architecture Review");

    const calJson = JSON.parse(
      await loomQuery(
        store,
        accessFn,
        rt,
        { showMessageBox: async () => ({ response: 0, checkboxChecked: false }) },
        "p1",
        "s1",
        "veloom_loom_search",
        {
          mode: "calendar",
          calendarFrom: new Date(now).toISOString(),
          calendarUntil: new Date(now + 2 * 3600_000).toISOString(),
        }
      )
    ) as { events: Array<{ id: string }> };
    assert.equal(calJson.events.length, 1);
    assert.equal(calJson.events[0]?.id, meetingOrigId);

    const origJson = JSON.parse(
      await loomQuery(
        store,
        accessFn,
        rt,
        { showMessageBox: async () => ({ response: 0, checkboxChecked: false }) },
        "p1",
        "s1",
        "veloom_loom_search",
        {
          mode: "original",
          original: meetingOrigId,
        }
      )
    ) as { id: string; text: string };
    assert.equal(origJson.id, meetingOrigId);
    assert.match(origJson.text, /Architecture Review with Dana/);
  } finally {
    store.close();
  }
});

test("AUD-43 & AUD-46: gpt-4o /v1/responses omits reasoning/encrypted_content, thoughtLevelsByModel isolates non-reasoning models, and normalizeMcpInputSchema expands local $ref with cycle guard", async () => {
  const profile: ApiProviderProfile = {
    id: "openai",
    name: "OpenAI",
    protocol: "openai-compatible",
    baseUrl: "https://api.openai.com/v1",
    apiKey: "sk-test",
    models: ["gpt-4o", "gpt-5"],
    defaultModel: "gpt-4o",
    thoughtLevels: ["low", "medium", "high"],
    enabled: true,
  };
  const cfg = buildApiProviderConfigState(profile);
  assert.deepEqual(cfg.thoughtLevelsByModel?.["gpt-4o"], []);
  assert.equal(cfg.thoughtLevelsByModel?.["gpt-5"]?.length, 3);
  assert.equal(cfg.currentThoughtLevel, null);

  let sentResponsesBody: Record<string, unknown> | null = null;
  await runApiTurn({
    profile,
    modelId: "gpt-4o",
    thoughtLevel: "medium",
    systemPrompt: "Be concise.",
    messages: [{ role: "user", content: "Search latest release" }],
    nativeSearch: { enabled: true },
    fetchImpl: async (_url, init) => {
      sentResponsesBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      const sse = [
        'data: {"type":"response.output_text.delta","delta":"Done"}',
        'data: {"type":"response.completed","response":{"status":"completed","output":[],"usage":{"input_tokens":10,"output_tokens":5,"total_tokens":15}}}',
        "",
      ].join("\n\n");
      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
    },
  });
  assert.ok(sentResponsesBody);
  assert.equal("reasoning" in sentResponsesBody!, false);
  assert.equal("include" in sentResponsesBody!, false);

  const expanded = normalizeMcpInputSchema({
    type: "object",
    $defs: {
      Filter: {
        type: "object",
        properties: {
          tag: { type: "string" },
          nested: { $ref: "#/$defs/CycleNode" },
        },
        required: ["tag"],
      },
      CycleNode: {
        type: "object",
        properties: {
          self: { $ref: "#/$defs/CycleNode" },
        },
      },
    },
    properties: {
      filter: { $ref: "#/$defs/Filter", description: "Query filter" },
    },
    required: ["filter"],
  });
  const filterProp = (expanded.properties as Record<string, Record<string, unknown>>).filter!;
  assert.equal("$ref" in filterProp, false);
  assert.equal(filterProp.type, "object");
  assert.equal(filterProp.description, "Query filter");
  const nestedSelf = (
    (filterProp.properties as Record<string, Record<string, unknown>>).nested!.properties as Record<
      string,
      Record<string, unknown>
    >
  ).self!;
  assert.equal("$ref" in nestedSelf, false);
  assert.equal(nestedSelf.type, "object");
});

test("AUD-44 & AUD-45: veloom_run_command sets timeoutMs:0, pauseActiveToolTimeout excludes interactive approval wait, and Steer cut-in coalesces consecutive user turns without leaking veloomRead JSON", async () => {
  const cmdDef = BASE_WORKSPACE_TOOLS.find((t) => t.name === "veloom_run_command");
  assert.equal(cmdDef?.timeoutMs, 0);

  const res = await withToolTimeout(undefined, 60, async () => {
    await pauseActiveToolTimeout(async () => {
      await new Promise((r) => setTimeout(r, 110));
    });
    await new Promise((r) => setTimeout(r, 15));
    return { outputText: "approved-and-completed" };
  });
  assert.equal(res.isError ?? false, false);
  assert.equal(res.outputText, "approved-and-completed");

  const profile: ApiProviderProfile = {
    id: "deepseek",
    name: "DeepSeek",
    protocol: "openai-compatible",
    baseUrl: "https://api.deepseek.com/v1",
    apiKey: "sk-test",
    models: ["deepseek-reasoner"],
    defaultModel: "deepseek-reasoner",
    enabled: true,
  };
  const wireBodies: Array<Array<{ role: string; content: unknown }>> = [];
  const deltas: string[] = [];
  let callIdx = 0;
  const listeners = new Set<(snap: { nextStep: Array<{ kind: string }> }) => void>();
  let steerQueued = false;
  const fakeInbox = {
    get hasNextStep() {
      return steerQueued;
    },
    get hasUserSteer() {
      return steerQueued;
    },
    onChange(fn: (snap: { nextStep: Array<{ kind: string }> }) => void) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    claimStep() {
      if (!steerQueued) return [];
      steerQueued = false;
      return [{ id: "steer-1", kind: "steer" as const, text: "Focus on Q4 instead", createdAt: Date.now() }];
    },
    settleClaims() {},
    returnClaims() {},
  };

  await runApiTurn({
    profile,
    modelId: "deepseek-reasoner",
    thoughtLevel: null,
    systemPrompt: "Assistant",
    messages: [
      {
        role: "user",
        content: "Analyze report",
        materials: [
          {
            sourceId: "doc-1",
            revision: "rev-1",
            label: "large.txt",
            text: "A".repeat(200_000),
          },
        ],
      },
    ],
    inbox: fakeInbox as never,
    abortOnMidStreamSteer: true,
    callbacks: {
      onTextDelta: (chunk) => deltas.push(chunk),
    },
    fetchImpl: async (_url, init) => {
      callIdx += 1;
      const parsed = JSON.parse(String(init?.body ?? "{}")) as {
        messages: Array<{ role: string; content: unknown }>;
      };
      wireBodies.push(parsed.messages);
      if (callIdx === 1) {
        steerQueued = true;
        for (const fn of listeners) fn({ nextStep: [{ kind: "steer" }] });
        const sse = [
          'data: {"choices":[{"delta":{"content":"{\\"veloomRead\\":{\\"start\\":1"}}]}',
          "data: [DONE]",
          "",
        ].join("\n\n");
        return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      const sse = [
        'data: {"choices":[{"delta":{"content":"Q4 analysis ready."}, "finish_reason":"stop"}]}',
        "data: [DONE]",
        "",
      ].join("\n\n");
      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
    },
  });

  assert.equal(callIdx, 2);
  assert.equal(deltas.join("").includes("veloomRead"), false);
  const secondMsgs = wireBodies[1]!;
  for (let i = 1; i < secondMsgs.length; i += 1) {
    assert.notEqual(
      secondMsgs[i]?.role === "user" && secondMsgs[i - 1]?.role === "user",
      true,
      "Adjacent role:user wire messages must be coalesced"
    );
  }
});

test("AUD-47 & AUD-75: executeDirect routes visionFallback & pre-first-token failover, resolveCompactionTarget honors lightModel, and DirectUsageCounter avoids double-counting searchCostAmount", async () => {
  const textOnlyPrimary: ApiProviderProfile = {
    id: "primary-text",
    name: "PrimaryText",
    protocol: "openai-compatible",
    baseUrl: "https://api.deepseek.com/v1",
    apiKey: "sk-1",
    models: ["deepseek-chat"],
    defaultModel: "deepseek-chat",
    enabled: true,
  };
  const visionDown: ApiProviderProfile = {
    id: "vision-primary",
    name: "VisionDown",
    protocol: "openai-compatible",
    baseUrl: "https://api.openai.com/v1",
    apiKey: "sk-2",
    models: ["gpt-4o"],
    defaultModel: "gpt-4o",
    enabled: true,
  };
  const visionBackup: ApiProviderProfile = {
    id: "vision-backup",
    name: "VisionBackup",
    protocol: "openai-compatible",
    baseUrl: "https://api.openai.com/v1",
    apiKey: "sk-3",
    models: ["gpt-4.1-mini"],
    defaultModel: "gpt-4.1-mini",
    enabled: true,
  };

  const attemptedModels: string[] = [];
  const rt = {
    cachedPreferences: {
      locale: "en-US",
      agent: { maxToolRounds: 4 },
      modelRouting: {
        visionFallbackProfileId: "vision-primary",
        visionFallbackModelId: "gpt-4o",
        lightProfileId: "vision-backup",
        lightModelId: "gpt-4.1-mini",
        fallbackChain: [{ profileId: "vision-backup", modelId: "gpt-4.1-mini" }],
      },
    },
    configStore: {
      listApiProfiles: async () => [textOnlyPrimary, visionDown, visionBackup],
    },
  } as unknown as MainRuntime;

  await executeDirect(
    rt,
    { providerId: "api:primary-text", modelId: "deepseek-chat", thoughtLevel: null, modeId: null },
    textOnlyPrimary,
    {
      chatSessionKey: "s-vision",
      systemPrompt: "Inspect image",
      messages: [
        {
          role: "user",
          content: "What is in this screenshot?",
          images: [
            {
              mimeType: "image/png",
              dataBase64:
                "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
            },
          ],
        },
      ],
      signal: new AbortController().signal,
      callbacks: {},
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { model: string };
        attemptedModels.push(body.model);
        if (body.model === "gpt-4o") {
          const err = Object.assign(new Error("HTTP 503 Service Unavailable"), { status: 503 });
          throw err;
        }
        const sse = [
          'data: {"choices":[{"delta":{"content":"Screenshot inspected."},"finish_reason":"stop"}]}',
          "data: [DONE]",
          "",
        ].join("\n\n");
        return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
      },
    }
  );
  assert.equal(attemptedModels[0], "gpt-4o");
  assert.equal(attemptedModels.at(-1), "gpt-4.1-mini");

  const compactTarget = resolveCompactionTarget({
    rt: {
      ...rt,
      cachedPreferences: {
        ...rt.cachedPreferences,
        privacyMode: { enabled: false },
      },
    } as unknown as MainRuntime,
    session: { id: "s1", projectId: "p1", providerId: "codex-acp", modelId: "gpt-5" },
    profiles: [textOnlyPrimary, visionDown, visionBackup],
    acpProviders: [],
    transcript: "Normal discussion",
    hasLocalOnlyMaterial: false,
    allowedCli: () => true,
  });
  assert.equal(compactTarget?.kind, "api");
  if (compactTarget?.kind === "api") {
    assert.equal(compactTarget.modelId, "gpt-4.1-mini");
  }

  const counter = new DirectUsageCounter();
  counter.add({
    used: 1000,
    size: 128000,
    inputTokens: 800,
    outputTokens: 200,
    totalTokens: 1000,
    cost: { amount: 0.0062, currency: "USD" },
    searchCostAmount: 0.005,
  });
  assert.equal(Math.round((counter.totals.costsByCurrency.USD ?? 0) * 1_000_000), 6200);
});
