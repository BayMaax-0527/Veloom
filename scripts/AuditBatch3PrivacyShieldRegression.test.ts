import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { TurnInbox } from "../packages/acp-gateway/src/TurnInbox.js";
import { generateXlsxBuffer } from "../packages/shared/src/OfficeDeliverables.js";
import { createReversiblePiiShield } from "../packages/shared/src/ReversiblePiiShield.js";
import { moveToSystemTrash } from "../packages/shared/src/SafeTrash.js";
import type { ApiProviderProfile, MessageRecord, SessionRecord } from "../packages/shared/src/Types.js";
import type { LiveSessionEntry, MainRuntime } from "../apps/desktop/src/MainRuntime.js";
import { openOfficeWriteApproval } from "../packages/workspace-mcp/src/OfficeWriteApproval.js";
import {
  guardWorkspaceDocumentResultAsync,
  unmaskWorkspaceInputAsync,
} from "../packages/workspace-mcp/src/PrivacyOutputGuard.js";

const electronMockUrl =
  "data:text/javascript," +
  encodeURIComponent(
    "export const net={},app={isReady:()=>false,getPath:()=>'/tmp',getLocale:()=>'zh-CN'},BrowserWindow={},Menu={},Tray={},ipcMain={},shell={},dialog={},globalShortcut={}," +
      "nativeTheme={},Notification={},session={},safeStorage={},screen={},nativeImage={},protocol={};"
  );
const electronHook = registerHooks({
  resolve(name, context, next) {
    return name === "electron" ? { shortCircuit: true, url: electronMockUrl } : next(name, context);
  },
});

const [
  { writeAcpTurnAccess },
  { prepareHandoff },
  { dispatchLiveAcpSteer },
  { mergeBoundDocumentScopes },
  { VETTED_LOCAL_PII_UNMASK_TOOLS, unmaskToolArgsDeep },
  { SPEECH_IPC_SCHEMAS },
  { LOOMI_USABILITY_IPC_SCHEMAS },
  { collectSessionAuthorizedPaths },
  { mergeSubagentConstraints },
  { SubagentService },
  {
    applyAcpPiiUnmasker,
    extractAttachmentPrivacySnippets,
    markSessionPrivacyTainted,
    resolveChatTurnPrivacyDecision,
    setAcpPiiUnmasker,
  },
] = await Promise.all([
  import("../apps/desktop/src/AcpTurnAccess.js"),
  import("../apps/desktop/src/ChatHandoff.js"),
  import("../apps/desktop/src/AcpTurnSteer.js"),
  import("../apps/desktop/src/DirectTurnSteer.js"),
  import("../apps/desktop/src/EgressLedgerService.js"),
  import("../apps/desktop/src/IpcSpeechSchemas.js"),
  import("../apps/desktop/src/IpcUsabilitySchemas.js"),
  import("../apps/desktop/src/MainTurnHelpers.js"),
  import("../apps/desktop/src/HistoryScopeGuard.js"),
  import("../apps/desktop/src/SubagentService.js"),
  import("../apps/desktop/src/TurnPrivacyRouter.js"),
]).finally(() => electronHook.deregister());

function makeSessionRecord(overrides: Partial<SessionRecord>): SessionRecord {
  const now = new Date().toISOString();
  return {
    id: "sess-1",
    projectId: "proj-1",
    title: "Test Session",
    providerId: "api:cloud",
    modelId: "gpt-4o",
    thoughtLevel: null,
    acpSessionId: null,
    groupId: null,
    pinned: false,
    archived: false,
    sortOrder: 0,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

test("AUD-04: extractAttachmentPrivacySnippets reads .xlsx spreadsheets via readSpreadsheet and triggers privacy routing", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "vl-aud04-"));
  t.after(async () => {
    await moveToSystemTrash(dir).catch(() => {});
  });

  const xlsxPath = join(dir, "payroll.xlsx");
  const xlsxBuf = await generateXlsxBuffer({
    title: "Payroll",
    sheets: [
      {
        name: "Employees",
        headers: ["Name", "Phone", "IDCard"],
        rows: [["Alice", "13812345678", "110101199003074518"]],
      },
    ],
  });
  await writeFile(xlsxPath, xlsxBuf);

  const snippets = await extractAttachmentPrivacySnippets([
    {
      id: "att-xlsx",
      kind: "file",
      name: "payroll.xlsx",
      path: xlsxPath,
    },
  ]);
  assert.equal(snippets.length, 1);
  assert.match(snippets[0]!, /13812345678/);

  const cloudProfile: ApiProviderProfile = {
    id: "cloud",
    name: "Cloud OpenAI",
    protocol: "openai-compatible",
    baseUrl: "https://api.openai.com/v1",
    apiKey: "sk-test",
    defaultModel: "gpt-4o",
    models: ["gpt-4o"],
    enabled: true,
  };
  const localProfile: ApiProviderProfile = {
    id: "ollama",
    name: "Local Ollama",
    protocol: "openai-compatible",
    baseUrl: "http://127.0.0.1:11434/v1",
    apiKey: "",
    defaultModel: "qwen2.5:14b",
    models: ["qwen2.5:14b"],
    enabled: true,
  };
  const fakeRt = {
    cachedPreferences: {
      privacyModeEnabled: true,
      privacyProviderId: "api:ollama",
      privacyModelId: "qwen2.5:14b",
    },
    configStore: {
      listApiProfiles: async () => [cloudProfile, localProfile],
    },
  } as unknown as MainRuntime;

  const decision = await resolveChatTurnPrivacyDecision({
    rt: fakeRt,
    sessionId: "sess-xlsx",
    projectId: "proj-1",
    currentProviderId: "api:cloud",
    currentModelId: "gpt-4o",
    currentProfile: cloudProfile,
    text: "Summarize this table",
    attachments: [{ id: "att-xlsx", kind: "file", name: "payroll.xlsx", path: xlsxPath }],
    attachedPaths: [xlsxPath],
  });
  assert.equal(decision.triggered, true);
  assert.equal(decision.routedToPrivacyModel, true);
  assert.equal(decision.targetOverride?.providerId, "api:ollama");
});

test("AUD-03: workspace-mcp /privacy-shield shares single host ReversiblePiiShield and strips raw cloud images", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "vl-aud03-"));
  t.after(async () => {
    await moveToSystemTrash(dir).catch(() => {});
  });

  const hostShield = createReversiblePiiShield();
  const bridge = await openOfficeWriteApproval(
    async () => true,
    undefined,
    undefined,
    undefined,
    undefined,
    async (req) => {
      if (req.op === "mask_output") {
        const masked = hostShield.mask(req.text);
        return {
          text: masked.text,
          shieldActive: true,
          blockRawCloudImages: true,
        };
      }
      return {
        args: unmaskToolArgsDeep(hostShield, req.args, 0, req.tool),
        shieldActive: true,
        blockRawCloudImages: true,
      };
    }
  );
  t.after(async () => {
    await bridge.close();
  });

  const docRes = await guardWorkspaceDocumentResultAsync(
    {
      outputText: "Contact phone: 13912345678 and email alice.secret@corp.example.com",
      images: [{ mimeType: "image/png", dataBase64: "iVBORw0KGgo=" }],
    },
    { turnId: "t1", privacyShield: false, blockRawCloudImages: false },
    bridge.endpoint
  );
  assert.equal(
    docRes.content.some((c) => c.type === "image"),
    false
  );
  const textBlock = docRes.content[0];
  assert.equal(textBlock?.type, "text");
  assert.ok(textBlock && textBlock.type === "text");
  assert.doesNotMatch(textBlock.text, /13912345678/);
  assert.match(textBlock.text, /\[\[VPII_/);

  const placeholderMatch = textBlock.text.match(/\[\[VPII_[^\]]+\]\]/g);
  assert.ok(placeholderMatch && placeholderMatch.length >= 2);

  const unmaskedPayload = await unmaskWorkspaceInputAsync(
    "veloom_generate_docx",
    {
      title: `Report for ${placeholderMatch[0]}`,
      markdown: `Reach out at ${placeholderMatch[1]}`,
    },
    bridge.endpoint
  );
  assert.match(unmaskedPayload.title, /13912345678|alice\.secret@corp\.example\.com/);
  assert.match(unmaskedPayload.markdown, /13912345678|alice\.secret@corp\.example\.com/);
  assert.doesNotMatch(unmaskedPayload.title, /\[\[VPII_/);
  assert.doesNotMatch(unmaskedPayload.markdown, /\[\[VPII_/);

  const authFile = join(dir, "acp-access.json");
  const entry = {
    authorizationFile: authFile,
    activeBlockRawCloudImages: true,
  } as unknown as LiveSessionEntry;
  await writeAcpTurnAccess(entry);
  const persistedAccess = JSON.parse(await readFile(authFile, "utf8")) as {
    privacyShield: boolean;
    blockRawCloudImages: boolean;
  };
  assert.equal(persistedAccess.privacyShield, false);
  assert.equal(persistedAccess.blockRawCloudImages, true);
});

test("AUD-18 & AUD-19: steer document scope binding restricts MindMap branch paths, cross-channel ACP steer dispatches, and HistoryScope commits routed provider", async () => {
  const merged = mergeBoundDocumentScopes(
    undefined,
    new Map([
      [
        "/proj/plan.vmap",
        {
          sourceId: "s1",
          revision: "rev-1",
          allowedNodeIds: ["node-a"],
        },
      ],
    ])
  );
  const fakeRt = {
    authorizedChatLocalPaths: new Set<string>(),
  } as unknown as MainRuntime;
  const authorized = collectSessionAuthorizedPaths(
    fakeRt,
    [
      {
        id: "att-vmap",
        kind: "file",
        name: "plan.vmap",
        path: "/proj/plan.vmap",
        nodeIds: ["node-a"],
        docScope: { kind: "text", label: "Branch A", excerpt: "Branch A" },
        documentRef: { sourceId: "s1", revision: "rev-1" },
      },
    ],
    [],
    () => undefined,
    merged
  );
  assert.equal(authorized.has("/proj/plan.vmap"), false);

  // Cross-channel API -> ACP privacy routing live steer dispatch
  let handledItemText = "";
  const inbox = new TurnInbox();
  const steerItem = inbox.steer("Follow-up steer for routed ACP", "user");
  const liveEntry = {
    inTurn: true,
    activeSteerHandler: async (item: { text: string }) => {
      handledItemText = item.text;
      return "handled" as const;
    },
  } as unknown as LiveSessionEntry;
  const steerRt = {
    activeTurns: new Map([["sess-routed", new AbortController()]]),
    db: {
      getSession: () => makeSessionRecord({ id: "sess-routed", providerId: "api:cloud", modelId: "gpt-4o" }),
    },
    turnInboxes: new Map([["sess-routed", inbox]]),
    liveSessions: new Map([["sess-routed", liveEntry]]),
  } as unknown as MainRuntime;
  await dispatchLiveAcpSteer(steerRt, "sess-routed", steerItem);
  assert.equal(handledItemText, "Follow-up steer for routed ACP");

  // HistoryScope commits actual routed ACP provider & CLI recipient
  let savedScope: unknown = null;
  const handoffRt = {
    db: {
      historyScope: () => undefined,
      listMessages: () => [],
      saveHistoryScope: (_id: string, scope: unknown) => {
        savedScope = scope;
      },
    },
    pendingPermissions: new Map(),
    cachedPreferences: {},
  } as unknown as MainRuntime;
  const handoff = await prepareHandoff(
    handoffRt,
    makeSessionRecord({ id: "sess-routed", providerId: "api:cloud", modelId: "gpt-4o" }),
    {
      id: "cloud",
      name: "Cloud",
      protocol: "openai-compatible",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-1",
      defaultModel: "gpt-4o",
      models: ["gpt-4o"],
      enabled: true,
    },
    [],
    [],
    "hello",
    new AbortController().signal,
    false
  );
  handoff.commit({ provider: "codex", model: "gpt-5-codex", profile: null });
  assert.deepEqual(
    {
      provider: (savedScope as { provider: string }).provider,
      model: (savedScope as { model: string }).model,
      recipient: (savedScope as { recipient: string }).recipient,
    },
    {
      provider: "codex",
      model: "gpt-5-codex",
      recipient: "cli",
    }
  );
});

test("AUD-07: SubagentService routes tainted/private spawn and fork subagents to configured Privacy Model", async () => {
  const cloudProfile: ApiProviderProfile = {
    id: "cloud",
    name: "Cloud OpenAI",
    protocol: "openai-compatible",
    baseUrl: "https://api.openai.com/v1",
    apiKey: "sk-cloud",
    defaultModel: "gpt-4o",
    models: ["gpt-4o"],
    enabled: true,
  };
  const localProfile: ApiProviderProfile = {
    id: "local",
    name: "Local Ollama",
    protocol: "openai-compatible",
    baseUrl: "http://127.0.0.1:11434/v1",
    apiKey: "",
    defaultModel: "qwen2.5-coder",
    models: ["qwen2.5-coder"],
    enabled: true,
  };

  const fakeRt = {} as MainRuntime;
  markSessionPrivacyTainted(fakeRt, "sess-parent");

  const launchedProviders: Array<{ providerId: string; modelId: string }> = [];
  const historyMessages: MessageRecord[] = [
    {
      id: "m1",
      sessionId: "sess-parent",
      role: "user",
      content: "Employee phone 13812345678",
      thought: "",
      toolCalls: [],
      providerId: "api:cloud",
      createdAt: new Date().toISOString(),
    },
  ];
  const service = new SubagentService({
    getSession: () => makeSessionRecord({ id: "sess-parent", providerId: "api:cloud", modelId: "gpt-4o" }),
    getProject: () => ({ id: "proj-1", name: "Proj", path: process.cwd() }),
    listMessages: () => historyMessages,
    getHistoryScope: () => ({
      provider: "api:cloud",
      model: "gpt-4o",
      stream: "s1",
      salt: "s1",
      recipient: "old-cloud-hash",
      exclude: [],
      materials: {},
    }),
    isPrivacyModeEnabled: () => true,
    isSessionPrivacyTainted: (sid) => sid === "sess-parent",
    resolvePrivacyTarget: async () => ({
      configured: true,
      target: {
        providerId: "api:local",
        modelId: "qwen2.5-coder",
        profile: localProfile,
      },
    }),
    listApiProfiles: async () => [cloudProfile, localProfile],
    runDirectSubagent: async (params) => {
      launchedProviders.push({ providerId: params.providerId, modelId: params.modelId });
      return { text: "done locally", stopReason: "end_turn" };
    },
  });

  const merged = mergeSubagentConstraints(
    { preferredProviderId: "api:local", preferredModelId: "qwen2.5-coder" },
    { localOnly: true }
  );
  assert.equal(merged?.preferredProviderId, "api:local");
  assert.equal(merged?.localOnly, true);

  const forkRes = await service.launchSubagent({
    parentSessionId: "sess-parent",
    providerKind: "fork",
    prompt: "Analyze sensitive payroll entries",
  });
  assert.equal(forkRes.ok, true, forkRes.error);
  await service.waitForAgent({
    parentSessionId: "sess-parent",
    agentId: forkRes.agent!.id,
    timeoutSec: 3,
  });
  assert.deepEqual(launchedProviders, [{ providerId: "api:local", modelId: "qwen2.5-coder" }]);
  await service.disposeAll();
});

test("AUD-17, AUD-20, AUD-22, AUD-23: canonical PII unmask whitelist, ACP event unmasking, and privacy IPC schemas", () => {
  for (const toolName of [
    "veloom_read_pdf",
    "veloom_edit_pdf",
    "veloom_todo_write",
    "veloom_loom_search",
    "veloom_loom_work",
    "veloom_loom_watch",
    "veloom_present",
    "veloom_ask_user",
    "veloom_save_personal_skill",
  ]) {
    assert.equal(VETTED_LOCAL_PII_UNMASK_TOOLS.has(toolName), true, `Missing vetted tool: ${toolName}`);
  }

  const shield = createReversiblePiiShield();
  const masked = shield.mask("Call 13700137000 immediately");
  const entry = { inTurn: true } as unknown as LiveSessionEntry;
  setAcpPiiUnmasker(entry, {
    shield,
    text: shield.createStreamUnmasker(),
    thought: shield.createStreamUnmasker(),
  });
  const unmaskedPlan = applyAcpPiiUnmasker(entry, {
    type: "plan_update",
    sessionId: "s1",
    planId: "p1",
    format: "items",
    entries: [{ content: masked.text, priority: "high", status: "in_progress" }],
    markdown: masked.text,
  });
  assert.equal(unmaskedPlan?.type, "plan_update");
  if (unmaskedPlan?.type === "plan_update") {
    assert.equal(unmaskedPlan.entries?.[0]?.content, "Call 13700137000 immediately");
    assert.equal(unmaskedPlan.markdown, "Call 13700137000 immediately");
  }

  const parsedRep = LOOMI_USABILITY_IPC_SCHEMAS["veloom:loomi:controlReplication"]!.parse([
    "loomi-rep-1",
    {
      text: "supplement text",
      privacyProtected: true,
    },
  ]) as [string, { privacyProtected?: boolean }];
  assert.equal(parsedRep[1].privacyProtected, true);

  const parsedSpeech = SPEECH_IPC_SCHEMAS["veloom:speech:startSession"]!.parse([
    {
      projectId: "proj-1",
      projectRoot: "/tmp/proj",
      privacyProtected: true,
      domain: "work",
    },
  ]) as [{ privacyProtected?: boolean; projectId?: string; domain?: string }];
  assert.equal(parsedSpeech[0].privacyProtected, true);
  assert.equal(parsedSpeech[0].projectId, "proj-1");
  assert.equal(parsedSpeech[0].domain, "work");
});
