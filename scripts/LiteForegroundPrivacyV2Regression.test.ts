import assert from "node:assert/strict";
import { readdir, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import type { Binding } from "@veloom/context-loom/core/Contracts";
import { actOnCard } from "@veloom/context-loom/lite/LoomConversation";
import { LoomLiteDb } from "@veloom/context-loom/lite/LoomLiteDb";
import { searchLoom } from "@veloom/context-loom/lite/LoomSearch";
import { getWork, insertTurn, permitted, steps } from "@veloom/context-loom/lite/LoomWork";
import type { ApiProviderProfile } from "@veloom/shared";
import type { LiteFacets } from "@veloom/shared/LoomLite.js";
import { computeQuoteVersionDigest } from "@veloom/shared/SelectionQuote.js";
import type { GlobalSearchItem, MessageRecord } from "@veloom/shared/Types.js";
import { captureBinding, readCaptures } from "../apps/desktop/src/CoreCaptures.js";
import {
  laneIdentity,
  pairedReaderSources,
  planReaders,
  primaryLaneReaderSources,
} from "../apps/desktop/src/CoreRoutes.js";
import { presentTool } from "../apps/desktop/src/LoomiContext.js";
import type { MainRuntime } from "../apps/desktop/src/MainRuntime.js";
import { resolveQuickInboxDir } from "../apps/desktop/src/QuickInbox.js";
import { dayEntries } from "../apps/desktop/src/QuickInboxStorage.js";
import { DEFAULT_PERMISSION_POLICY } from "../packages/config-store/src/StoreHelpers.js";
import type { AgentSelection, AgentTurnTarget } from "../packages/ui/src/app/UseProactiveAgent.js";
import { isolatedRoot, noon } from "./fixtures/CoreSamples.js";
import { completion, findAccess, net, profile, runtime } from "./LoomCoreWorkerTestHarness.js";

const {
  IDLE_CONSOLIDATION_MIN_INTERVAL_MS,
  PRE_URGENT_STALE_SOURCE_MS,
  findStaleUrgentSources,
  recordDeliveryFeedback,
  resolveFactMutationFocusSource,
  shouldRunIdleConsolidation,
} = await import("../apps/desktop/src/LiteDeliveryFeedback.js");
const { computeLoomiExecutionScopes } = await import("../apps/desktop/src/LoomiExecution.js");
const { LiteAssistant } = await import("../apps/desktop/src/LiteAssistant.js");
const { selectFiles } = await import("../apps/desktop/src/LoomiFiles.js");
const { saveVerifiedSelectionQuote } = await import("../apps/desktop/src/SelectionQuoteHost.js");
const { syncLiteSources } = await import("../apps/desktop/src/LiteSources.js");

async function loadSecondaryActions() {
  const cssHook = registerHooks({
    load(url, context, next) {
      if (url.endsWith(".css")) {
        return { shortCircuit: true, format: "module", source: "export default {};" };
      }
      return next(url, context);
    },
  });
  try {
    return await import("../packages/ui/src/app/UseChatSecondaryActions.js");
  } finally {
    cssHook.deregister();
  }
}

function ingestWork(
  store: LoomLiteDb,
  source_id: string,
  external_object: string,
  title: string,
  raw_text: string,
  origin_class: "direct" | "owner" | "group_or_cc",
  at: number,
  metadata_json?: string
) {
  return store.ingest({
    source_id,
    domain: "work",
    external_object,
    version_stamp: "1",
    title,
    raw_text,
    locator: `${source_id}:${external_object}`,
    origin_class,
    metadata_json,
    observed_at: at,
    occurred_at: at,
    ingest_status: "processed",
  });
}

function invokeTool(name: string, args: unknown) {
  const tool_calls = [{ id: `tc_${name}`, function: { name, arguments: JSON.stringify(args) } }];
  return Response.json({
    choices: [{ message: { role: "assistant", tool_calls }, finish_reason: "tool_calls" }],
  });
}

async function setupForegroundHarness(t: TestContext) {
  const { rt, selection, settings } = await runtime(t, 143);
  const originalListProfiles = rt.configStore.listApiProfiles.bind(rt.configStore);
  Object.assign(rt, {
    activeTurns: new Map(),
    loomiStreams: new Map(),
    liveSessions: new Map(),
    pendingPermissions: new Map(),
    pendingElicitations: new Map(),
    deferredSessionReloads: new Set(),
    apiSessionApprovedPermissions: new Map(),
    extensionConnections: new AbortController(),
    canvasRuntimeDir: join(rt.dataDir, "canvas"),
    draftsDir: join(rt.dataDir, "drafts"),
    liveSessionRevision: 0,
    activeProjectId: "demo",
    mainWindow: { webContents: { send() {} }, isDestroyed: () => false },
    loomiPopup: { webContents: { send() {} }, isDestroyed: () => false },
  });
  Object.assign(rt.cachedPreferences, {
    defaultProviderId: `api:${profile.id}`,
    defaultModelId: profile.defaultModel,
    notifications: {},
  });
  Object.assign(rt.configStore, {
    listApiProfiles: async () =>
      (await originalListProfiles()).map((p) =>
        p.id === profile.id ? { ...p, models: [p.defaultModel, "gpt-test-pro"] } : p
      ),
    listSkills: async () => [],
    listPlugins: async () => [],
    listMcpServersWithAuth: async () => [],
    getPermissionPolicy: async () => DEFAULT_PERMISSION_POLICY,
  });
  Object.assign(rt.db, { getProject: (id: string) => rt.db.listProjects().find((p) => p.id === id) });
  const getAccess = () => findAccess(rt, selection, 1, true);
  const agent = new LiteAssistant(rt, getAccess, () => {});
  t.after(() => {
    if (agent.store.db.isOpen) agent.close();
  });
  const initialAccess = await getAccess();
  syncLiteSources(agent.store, initialAccess);
  const mailSource = initialAccess.auth.bindings.find((b) => b.category === "mail")!.source;
  return { rt, agent, settings, mailSource, getAccess };
}

test("Phase 1 P0: SelectionQuote local_only isolation never touches QuickInbox and tags external/AI clips with captureRole", async (t) => {
  const dir = isolatedRoot(t);
  const store = new LoomLiteDb(join(dir, "lite.sqlite"));
  t.after(() => store.close());

  const now = Date.parse(noon);
  const addSource = (
    source_id: string,
    category: "calendar" | "mail" | "agent_decision" | "workspace",
    access_tier: "full" | "local_only",
    project_scope_id?: string
  ) =>
    store.source({
      source_id,
      domain: "work",
      category,
      collection_state: "active",
      access_tier,
      project_scope_id,
    });
  const addOrig = (
    source_id: string,
    external_object: string,
    title: string,
    raw_text: string,
    origin_class: "direct" | "owner"
  ) =>
    store.ingest({
      source_id,
      domain: "work",
      external_object,
      version_stamp: "v1",
      title,
      raw_text,
      locator: `${source_id}:${external_object}`,
      origin_class,
      observed_at: now,
      occurred_at: now,
      ingest_status: "processed",
    });

  addSource("cal:busy-private", "calendar", "local_only");
  const localOrigId = addOrig(
    "cal:busy-private",
    "cal-secret-1",
    "私密日程",
    "下午三点私密体检预约 PRIVATE_CLINIC_77",
    "direct"
  );
  const localTurnText = "本机日程核对：下午三点有私密体检预约 PRIVATE_CLINIC_77。";
  insertTurn(store.db, "turn-local-1", "work", "assistant_reply", localTurnText, now + 100, [
    { originalId: localOrigId },
  ]);

  addSource("mail:work-full", "mail", "full");
  const fullOrigId = addOrig(
    "mail:work-full",
    "mail-full-1",
    "供应商通知",
    "星海服务器批次顺延至下周三交付。",
    "direct"
  );
  const proactiveText = "星海服务器批次顺延至下周三交付，请关注验收排期。";
  insertTurn(store.db, "turn-proactive-1", "work", "assistant_proactive", proactiveText, now + 200, [
    { originalId: fullOrigId },
  ]);

  addSource("owner:work:shared", "agent_decision", "full");
  const pureUserOrig = addOrig(
    "owner:work:shared",
    "user-msg-1",
    "本人对话",
    "周四前我要完成内部预算复盘",
    "owner"
  );
  const userTurnText = "周四前我要完成内部预算复盘";
  insertTurn(store.db, "turn-user-1", "work", "user", userTurnText, now + 300, [
    { originalId: pureUserOrig },
  ]);

  addSource("workspace:proj-local", "workspace", "local_only", "proj-local");
  const localChatMsg: MessageRecord = {
    id: "chat-local-m1",
    sessionId: "sess-local",
    providerId: "codex",
    role: "assistant",
    content: "仅本机项目纪要：核心算法参数 ALPHA_LOCAL_999。",
    thought: "",
    toolCalls: [],
    createdAt: noon,
  };

  const capturedInboxCalls: Array<{ domain: string; id?: string }> = [];
  const fakeRt = {
    dataDir: dir,
    db: {
      getProject: () => null,
      listProjects: () => [],
      getSession: (id: string) =>
        id === "sess-local" ? { id: "sess-local", projectId: "proj-local", archived: false } : null,
      listMessages: (id: string) => (id === "sess-local" ? [localChatMsg] : []),
    },
    configStore: { getPermissionPolicy: async () => ({ protectedFilePatterns: [] }) },
    loomCore: { captureSaved: (domain: string, id?: string) => capturedInboxCalls.push({ domain, id }) },
  } as unknown as MainRuntime;

  const saveTurnQuote = (requestId: string, sourceId: string, fullText: string, excerpt: string) =>
    saveVerifiedSelectionQuote(fakeRt, store, {
      requestId,
      target: "loomi",
      domain: "work",
      quote: {
        sourceKind: "loomi_turn",
        sourceId,
        domain: "work",
        startOffset: fullText.indexOf(excerpt),
        endOffset: fullText.indexOf(excerpt) + excerpt.length,
        text: excerpt,
        versionDigest: computeQuoteVersionDigest(fullText),
      },
    });
  const savedLocal = await saveTurnQuote(
    "req-local-loomi",
    "turn-local-1",
    localTurnText,
    "下午三点有私密体检预约 PRIVATE_CLINIC_77"
  );
  assert.equal(savedLocal.ok, true);
  assert.equal(capturedInboxCalls.length, 0, "local_only quote must NEVER trigger QuickInbox capture");
  const inboxFiles = await readdir(resolveQuickInboxDir(dir, "default")).catch(() => []);
  assert.deepEqual(inboxFiles, [], "QuickInbox directory must have zero files after local_only save");

  const storedLocalOrig = store.db
    .prepare(
      "SELECT o.source_id, o.origin_class, s.access_tier FROM originals o JOIN sources_cursor s USING(source_id) WHERE o.original_id=?"
    )
    .get(savedLocal.id!) as { source_id: string; origin_class: string; access_tier: string };
  assert.equal(storedLocalOrig.source_id, "owner:work:local");
  assert.equal(storedLocalOrig.access_tier, "local_only");
  assert.equal(storedLocalOrig.origin_class, "group_or_cc");
  assert.equal(searchLoom(store.db, "PRIVATE_CLINIC_77", { domain: "work", external: true }).length, 0);
  assert.ok(searchLoom(store.db, "PRIVATE_CLINIC_77", { domain: "work", external: false }).length >= 1);

  const chatExcerpt = "核心算法参数 ALPHA_LOCAL_999";
  const savedLocalChat = await saveVerifiedSelectionQuote(fakeRt, store, {
    requestId: "req-local-chat-loomi",
    target: "loomi",
    domain: "work",
    quote: {
      sourceKind: "chat_message",
      sourceId: localChatMsg.id,
      sessionId: "sess-local",
      startOffset: localChatMsg.content.indexOf(chatExcerpt),
      endOffset: localChatMsg.content.indexOf(chatExcerpt) + chatExcerpt.length,
      text: chatExcerpt,
      versionDigest: computeQuoteVersionDigest(localChatMsg.content),
    },
  });
  assert.equal(savedLocalChat.ok, true);
  assert.equal(capturedInboxCalls.length, 0);
  assert.equal(searchLoom(store.db, "ALPHA_LOCAL_999", { domain: "work", external: true }).length, 0);
  assert.ok(searchLoom(store.db, "ALPHA_LOCAL_999", { domain: "work", external: false }).length >= 1);

  const savedProactive = await saveTurnQuote(
    "req-full-proactive",
    "turn-proactive-1",
    proactiveText,
    proactiveText.slice(0, 15)
  );
  const savedUserNote = await saveTurnQuote("req-full-user", "turn-user-1", userTurnText, userTurnText);
  assert.equal(savedProactive.ok && savedUserNote.ok, true);
  assert.equal(capturedInboxCalls.length, 2);

  assert.throws(
    () =>
      dayEntries(
        "### 09:30 · 工作 <!-- cap_000000000001 --> <!-- at=2026-12-08T09:30:00.000+08:00 --> <!-- role=forged -->\n\n文本\n",
        true
      ),
    /分隔不完整/
  );

  const items = [];
  for await (const page of readCaptures(
    captureBinding("work"),
    dir,
    new Date(Date.now() + 60_000).toISOString(),
    new AbortController().signal
  )) {
    assert.deepEqual(page.gaps, []);
    items.push(...page.items);
  }
  const clipItem = items.find((p) => p.object === savedProactive.id) as
    | ((typeof items)[number] & { captureRole?: string })
    | undefined;
  const userItem = items.find((p) => p.object === savedUserNote.id) as
    | ((typeof items)[number] & { captureRole?: string })
    | undefined;
  assert.equal(clipItem?.captureRole, "external_clip");
  assert.equal(userItem?.captureRole, undefined);
});

test("Phase 1 P0: LoomiExecution dual-scope preserves history & card focus across model/thought switches while isolating credentials and keeping local_only out of cloud history", async (t) => {
  const { rt, agent, settings, mailSource } = await setupForegroundHarness(t);
  const db = agent.store.db;

  const baseParams = {
    providerId: `api:${profile.id}`,
    modelId: "gpt-a",
    thoughtLevel: "medium" as const,
    modeId: null,
    credentialFingerprint: "cred-1",
    projectScope: ["demo", "/tmp/demo"] as [string, string],
    domain: "work" as const,
    ownerName: "张经理",
    bindings: [] as Binding[],
    paused: [] as string[],
  };
  const s1 = computeLoomiExecutionScopes(baseParams);
  const s2 = computeLoomiExecutionScopes({
    ...baseParams,
    modelId: "gpt-b",
    thoughtLevel: "high",
    modeId: "architect",
    paused: [mailSource],
  });
  assert.notEqual(s1.poolSessionKey, s2.poolSessionKey);
  assert.equal(s1.historyGrantScope, s2.historyGrantScope);
  assert.notEqual(
    s1.historyGrantScope,
    computeLoomiExecutionScopes({ ...baseParams, credentialFingerprint: "cred-2" }).historyGrantScope
  );

  const now = Date.now() - 5000;
  const mailOrig = ingestWork(
    agent.store,
    mailSource,
    "m-proactive",
    "采购询价",
    "供应商来信询问是否采用分期结算方案 PROACTIVE_MARKER_701",
    "direct",
    now
  );
  const addEvidenceFact = (
    fact_kind: "constraint" | "decision",
    topic_key: string,
    narrative: string,
    at: number
  ) =>
    agent.store.fact(
      {
        domain: "work",
        basis_kind: "evidence",
        fact_kind,
        topic_key,
        narrative,
        valid_from: at,
        citations_json: JSON.stringify([{ originalId: mailOrig }]),
      },
      at
    );
  addEvidenceFact(
    "constraint",
    "星海采购",
    "公司采购制度：星海采购单笔上限 95 万元 EVIDENCE_RULE_95",
    now - 1000
  );
  const cardInspectFactId = addEvidenceFact(
    "decision",
    "其他专题",
    "法务批复：质保金比例锁定 10% INSPECT_FACT_10",
    now - 900
  );
  db.prepare(
    "INSERT INTO work_items(work_id,domain,item_kind,origin,progress_state,title,topic_key,citations_json,evidence_orig_id,created_at,updated_at) VALUES ('w_star','work','owner_todo','inferred','open','核对星海报价','星海采购',?,?,?,?)"
  ).run(JSON.stringify([{ originalId: mailOrig }]), mailOrig, now, now);

  insertTurn(
    db,
    "turn-bg-proactive",
    "work",
    "assistant_proactive",
    "主动汇报：供应商询问分期方案 BG_REPORT_881",
    now + 100,
    [{ originalId: mailOrig }]
  );
  const bgCardId = agent.store.card(
    {
      turn_id: "turn-bg-proactive",
      work_id: "w_star",
      work_revision: 1,
      domain: "work",
      title: "星海采购方案",
      dedupe_key: "bg-card-star",
      prepared_summary: "请选择结算方式",
      facets_json: JSON.stringify({
        advice: {
          summary: "分期对比",
          options: [
            { id: "opt_split", title: "分两期结算 OPT_CHOSEN_332" },
            { id: "opt_full", title: "一次性付清" },
          ],
        },
        memoryInspect: [cardInspectFactId],
      } satisfies LiteFacets),
      citations_json: JSON.stringify([{ originalId: mailOrig }]),
      card_state: "open",
    },
    now + 100
  );
  await actOnCard(
    agent.store,
    { op: "choose", cardId: bgCardId, optionId: "opt_split" },
    {
      now: now + 200,
      owner: "张经理",
      role: "采购",
      infer: async () => JSON.stringify({}),
    }
  );

  agent.store.source({
    source_id: "owner:work:local",
    domain: "work",
    category: "agent_decision",
    collection_state: "active",
    access_tier: "local_only",
  });
  const secretOrig = ingestWork(
    agent.store,
    "owner:work:local",
    "sec-1",
    "本机备忘",
    "绝密底价 LOCAL_SECRET_NEVER_LEAK",
    "owner",
    now + 250
  );
  insertTurn(
    db,
    "turn-local-secret",
    "work",
    "assistant_proactive",
    "仅本机提醒 LOCAL_SECRET_NEVER_LEAK",
    now + 260,
    [{ originalId: secretOrig }]
  );

  const sentPayloads: string[] = [];
  net.fetch = async (_, init) => {
    sentPayloads.push(String(init?.body));
    if (sentPayloads.length === 1) {
      return invokeTool("veloom_present", {
        title: "首轮对比表",
        facets: {
          tables: [
            { title: "对比", columns: [{ key: "vendor", label: "厂商" }], rows: [{ vendor: "星海" }] },
          ],
        },
      });
    }
    return completion("首轮表格已生成 FIRST_TURN_REPLY_611");
  };
  const firstRes = await agent.command({
    op: "chat",
    requestId: "fg-turn-1",
    projectId: "demo",
    focusedCardId: bgCardId,
    text: "帮我先列一张简短表格",
  });
  assert.ok("replyId" in firstRes && firstRes.replyId);
  assert.ok(sentPayloads[0]!.includes("EVIDENCE_RULE_95"));
  assert.ok(sentPayloads[0]!.includes("INSPECT_FACT_10"));
  assert.ok(sentPayloads[0]!.includes("BG_REPORT_881"));
  assert.ok(sentPayloads[0]!.includes("OPT_CHOSEN_332"));
  assert.ok(!sentPayloads[0]!.includes("LOCAL_SECRET_NEVER_LEAK"));

  const standaloneCard = db
    .prepare("SELECT card_id, facets_json FROM work_cards WHERE turn_id=?")
    .get(firstRes.replyId) as { card_id: string; facets_json: string };
  const firstTableId = (JSON.parse(standaloneCard.facets_json) as LiteFacets).tables![0]!.id;

  // Switch modelId & thoughtLevel -> card focus & history continuity remain intact
  rt.cachedPreferences.defaultThoughtLevel = "high";
  net.fetch = async (_, init) => {
    sentPayloads.push(String(init?.body));
    if (sentPayloads.length === 3) {
      return invokeTool("veloom_present", {
        title: "二轮对比表",
        facets: {
          tables: [
            {
              id: firstTableId,
              title: "对比",
              columns: [{ key: "vendor", label: "厂商" }],
              rows: [{ vendor: "星海二期" }],
            },
          ],
        },
      });
    }
    return completion("切模型后已续改完成");
  };
  const secondRes = await agent.command({
    op: "chat",
    requestId: "fg-turn-2-switched-model",
    projectId: "demo",
    providerId: `api:${profile.id}`,
    modelId: "gpt-test-pro",
    focusedCardId: standaloneCard.card_id,
    productId: firstTableId,
    productRevision: 1,
    text: "请把厂商名字改成星海二期",
  });
  assert.ok("replyId" in secondRes && secondRes.replyId);
  assert.ok(sentPayloads[2]!.includes("FIRST_TURN_REPLY_611"));

  // Pure Q&A retains $.question = 1, while deliverable generation clears $.question on O1
  net.fetch = async () => completion("纯问答不落库");
  await agent.command({
    op: "chat",
    requestId: "fg-pure-qa",
    projectId: "demo",
    text: "纯提问独特词位 QA_ONLY_TOKEN_902？",
  });
  assert.equal(searchLoom(db, "QA_ONLY_TOKEN_902", { domain: "work" }).length, 0);

  const projectFile = join(rt.db.listProjects()[0]!.path, "note.md");
  await writeFile(projectFile, "背景材料");
  selectFiles(rt.mainWindow!.webContents, [projectFile]);
  let deliverableCalls = 0;
  net.fetch = async () => {
    deliverableCalls += 1;
    return deliverableCalls === 1
      ? invokeTool("veloom_generate_xlsx", {
          path: "deliverable.xlsx",
          sheets: [{ name: "预算", headers: ["项目"], rows: [["星海"]] }],
        })
      : completion("表格文件已落盘");
  };
  await agent.command({
    op: "chat",
    requestId: "fg-deliverable-turn",
    text: "请正式生成星海预算表 DELIVERABLE_MANDATE_404",
    attachments: [{ id: "att-1", kind: "file", name: "note.md", path: projectFile }],
  });
  const mandateOrig = db
    .prepare("SELECT metadata_json FROM originals WHERE raw_text LIKE '%DELIVERABLE_MANDATE_404%' LIMIT 1")
    .get() as { metadata_json: string } | undefined;
  assert.ok(mandateOrig);
  assert.equal(JSON.parse(mandateOrig.metadata_json).question, undefined);

  // Rotating API credential still strictly isolates previous foreground turns
  settings.apiKey = "rotated-new-secret";
  const afterRotatePayloads: string[] = [];
  net.fetch = async (_, init) => {
    afterRotatePayloads.push(String(init?.body));
    return completion("新密钥独立上下文");
  };
  await agent.command({
    op: "chat",
    requestId: "fg-after-key-rotate",
    projectId: "demo",
    text: "新会话检查",
  });
  assert.ok(!afterRotatePayloads[0]!.includes("FIRST_TURN_REPLY_611"));
});

test("Phase 1 P0/P1: presentTool schema & CoreRoutes laneIdentity equivalence helpers", () => {
  type SchemaNode = { properties?: Record<string, SchemaNode>; items?: SchemaNode; anyOf?: SchemaNode[] };
  const props = (presentTool.inputSchema as SchemaNode).properties ?? {};
  assert.ok(
    props.memoryOps?.items?.properties?.factKind && props.memoryOps?.items?.properties?.supersessionKey
  );
  assert.ok(props.workOps?.items?.properties?.itemKind && props.workOps?.items?.properties?.attribution);
  assert.ok(props.workDecisions?.items?.properties?.notify);
  const facetProps = props.facets?.properties ?? {};
  const intentSchema = facetProps.filePlans?.items?.properties?.intent;
  const hasIntentOp =
    Boolean(intentSchema?.properties?.op) ||
    (Array.isArray(intentSchema?.anyOf) &&
      intentSchema.anyOf.length >= 5 &&
      intentSchema.anyOf.every((branch) => Boolean(branch.properties?.op)));
  assert.ok(
    facetProps.advice?.properties?.options &&
      facetProps.replyDrafts?.items?.properties?.bodyText &&
      facetProps.replyDrafts?.items?.properties?.cc &&
      hasIntentOp &&
      facetProps.events?.items?.properties?.startAt &&
      facetProps.artifacts?.items?.properties?.content
  );

  const makeApi = (id: string, baseUrl: string, apiKey: string, models: string[]): ApiProviderProfile => ({
    id,
    name: id,
    protocol: "openai-compatible",
    baseUrl,
    apiKey,
    models,
    defaultModel: models[0]!,
    enabled: true,
  });
  const makeMailBinding = (
    source: string,
    category: "mail" | "sent",
    account: string,
    fingerprint: string
  ): Binding => ({ source, category, label: source, account, domain: "work", fingerprint });
  const cloudProfile = makeApi("cloud-main", "https://api.cloud.example/v1", "sk-cloud-shared", [
    "model-s2",
    "model-s1-fast",
  ]);
  const isolatedLocalProfile = makeApi(
    "isolated-local",
    "https://gateway.internal.example/v1",
    "sk-private-isolated",
    ["private-reader"]
  );
  const bindings: Binding[] = [
    makeMailBinding("mail:corp", "mail", "me@corp.example", "fp-corp"),
    makeMailBinding("sent:corp", "sent", "me@corp.example", "fp-corp"),
    makeMailBinding("mail:secret", "mail", "sec@corp.example", "fp-sec"),
    makeMailBinding("sent:secret", "sent", "sec@corp.example", "fp-sec"),
  ];
  const routes = planReaders(
    { loomBackgroundProviderId: "api:cloud-main", loomBackgroundModelId: "model-s2" } as Parameters<
      typeof planReaders
    >[0],
    [cloudProfile, isolatedLocalProfile],
    {
      name: "张经理",
      role: "",
      rules: "",
      projectIds: [],
      mailIds: ["corp", "secret"],
      captures: false,
      readers: [
        { source: "mail:corp", provider: "api:cloud-main", model: "model-s1-fast" },
        { source: "mail:secret", provider: "api:isolated-local", model: "private-reader" },
      ],
    },
    bindings
  );
  assert.notEqual(
    laneIdentity(routes.approved.get("mail:corp")!),
    laneIdentity(routes.approved.get("mail:secret")!)
  );
  const primaryLane = primaryLaneReaderSources(routes, bindings);
  assert.equal(primaryLane.has("mail:corp"), true);
  assert.equal(primaryLane.has("mail:secret"), false);
  const paired = pairedReaderSources(routes, bindings);
  assert.deepEqual(paired.get("mail:corp"), ["sent:corp"]);
  assert.deepEqual(paired.get("sent:corp"), ["mail:corp"]);
  assert.equal(paired.get("mail:secret"), undefined);
});

test("Phase 1 P0/P1: LiteDeliveryFeedback flowback, undo focus, consolidation/urgent gates & timeline fact navigation", async (t) => {
  const { agent, mailSource } = await setupForegroundHarness(t);
  const { store } = agent;
  const db = store.db;
  const now = Date.now() - 10_000;

  db.prepare("UPDATE sources_cursor SET last_synced_at=? WHERE source_id=?").run(
    now - PRE_URGENT_STALE_SOURCE_MS - 60_000,
    mailSource
  );
  const incomingOrig = ingestWork(
    store,
    mailSource,
    "m-flow-1",
    "合同确认",
    "请确认附件合同修订并回信。",
    "direct",
    now - 1000
  );

  db.prepare(
    "INSERT INTO work_items(work_id,domain,item_kind,origin,progress_state,title,topic_key,next_check_at,next_steps_json,citations_json,evidence_orig_id,created_at,updated_at) VALUES ('w_flow','work','owner_todo','inferred','open','回复合同修订','合同修订',?,?,?,?,?,?)"
  ).run(
    now - 500,
    JSON.stringify({ urgent: true, notifyAt: now - 500, reason: "客户催促确认" }),
    JSON.stringify([{ originalId: incomingOrig }]),
    incomingOrig,
    now - 1000,
    now - 1000
  );
  assert.deepEqual(findStaleUrgentSources(db, now), [mailSource]);
  assert.deepEqual(findStaleUrgentSources(db, now, { alreadySynced: [mailSource] }), []);

  const cardId = store.card(
    {
      work_id: "w_flow",
      work_revision: 1,
      domain: "work",
      title: "回复合同修订",
      status_badge: "待发信",
      dedupe_key: "flowback-card-1",
      prepared_summary: "已准备修订与回信",
      facets_json: JSON.stringify({
        filePlans: [
          {
            id: "plan-1",
            revision: 2,
            fileRef: incomingOrig,
            title: "修订违约条款",
            intent: { op: "replace_text", before: "30%", after: "10%" },
            verified: true,
            seal: "a".repeat(64),
            edited: true,
          },
        ],
        replyDrafts: [
          {
            id: "draft-1",
            revision: 3,
            sourceRef: incomingOrig,
            subject: "Re: 合同确认",
            bodyText: "已按讨论修订条款，请查收确认。",
            channel: "email",
            recipient: "client@example.com",
            deliveryAvailable: true,
            edited: true,
          },
        ],
      } satisfies LiteFacets),
      citations_json: JSON.stringify([{ originalId: incomingOrig }]),
      card_state: "open",
    },
    now
  );

  const stepA = recordDeliveryFeedback(store, { cardId, productId: "plan-1", revision: 2 }, now + 100);
  assert.equal(stepA.statusBadge, "部分已交付");
  let parsedFacets = JSON.parse(
    String(db.prepare("SELECT facets_json FROM work_cards WHERE card_id=?").get(cardId)?.facets_json)
  ) as LiteFacets;
  assert.equal(parsedFacets.filePlans?.[0]?.verified, false);
  assert.equal(parsedFacets.filePlans?.[0]?.seal, undefined);
  assert.equal(parsedFacets.filePlans?.[0]?.revision, 2);
  assert.equal(parsedFacets.replyDrafts?.[0]?.deliveryAvailable, true);

  const stepB = recordDeliveryFeedback(store, { cardId, productId: "draft-1", revision: 3 }, now + 200);
  assert.equal(stepB.statusBadge, "已发信");
  parsedFacets = JSON.parse(
    String(db.prepare("SELECT facets_json FROM work_cards WHERE card_id=?").get(cardId)?.facets_json)
  ) as LiteFacets;
  assert.equal(parsedFacets.replyDrafts?.[0]?.deliveryAvailable, false);
  assert.equal(parsedFacets.replyDrafts?.[0]?.revision, 3);

  const updatedWork = getWork(db, "w_flow")!;
  assert.equal(updatedWork.progress_state, "open", "outbound reply must NOT blindly force work to done");
  assert.equal(steps(updatedWork).notifyAt, undefined);
  assert.ok(
    JSON.parse(updatedWork.citations_json).some(
      (c: { originalId?: string }) => c.originalId === stepB.receiptOriginalId
    )
  );

  // Undo fact mutation focus when citations[0] is external mailSource and citations[1] is owner:work:shared
  store.source({
    source_id: "owner:work:shared",
    domain: "work",
    category: "agent_decision",
    collection_state: "active",
    access_tier: "full",
  });
  const ownerCorrOrig = ingestWork(
    store,
    "owner:work:shared",
    "fg-corr-1",
    "本人对话",
    "付款账期统一按 45 天执行",
    "owner",
    now + 300
  );
  const mixedCiteFactId = store.fact(
    {
      domain: "work",
      basis_kind: "owner",
      fact_kind: "constraint",
      topic_key: "付款账期",
      supersession_key: "payment-term",
      narrative: "付款账期统一按 45 天执行",
      correction_note: "付款账期统一按 45 天执行",
      valid_from: now,
      citations_json: JSON.stringify([{ originalId: incomingOrig }, { originalId: ownerCorrOrig }]),
    },
    now + 300
  );
  store.undoCorrection(mixedCiteFactId, now + 400);
  assert.equal(resolveFactMutationFocusSource(db, "undo", mixedCiteFactId), "owner:work:shared");

  for (let i = 0; i < 16; i += 1) {
    ingestWork(
      store,
      mailSource,
      `batch-m-${i}`,
      `进展邮件 ${i}`,
      `项目阶段汇报第 ${i} 期`,
      "group_or_cc",
      now + 500 + i,
      JSON.stringify({ reviewPending: 1 })
    );
  }
  const checkIdle = (offset: number, hasActiveForeground: boolean) =>
    shouldRunIdleConsolidation({ db, now: now + offset, lastConsolidationAt: now, hasActiveForeground });
  assert.equal(checkIdle(IDLE_CONSOLIDATION_MIN_INTERVAL_MS - 1000, false), false);
  assert.equal(checkIdle(IDLE_CONSOLIDATION_MIN_INTERVAL_MS + 1000, true), false);
  assert.equal(checkIdle(IDLE_CONSOLIDATION_MIN_INTERVAL_MS + 1000, false), true);

  // Timeline search includeFacts: !deliverablesOnly & read-only Memory Inspect projection
  const orphanOrig = ingestWork(
    store,
    mailSource,
    "m-orphan-fact",
    "归档规范通知",
    "北极星项目归档材料须同步上传双份校验哈希。",
    "group_or_cc",
    now + 590
  );
  const orphanFactId = store.fact(
    {
      domain: "work",
      basis_kind: "evidence",
      fact_kind: "decision",
      topic_key: "北极星归档规范",
      narrative: "北极星项目归档材料须同步上传双份校验哈希 ORPHAN_FACT_772",
      valid_from: now,
      citations_json: JSON.stringify([{ originalId: orphanOrig, quote: "双份校验哈希" }]),
    },
    now + 600
  );

  const searchWithFacts = await agent.command({
    op: "search",
    query: "ORPHAN_FACT_772",
    deliverablesOnly: false,
  });
  assert.ok("search" in searchWithFacts && searchWithFacts.search);
  const factHit = searchWithFacts.search.hits.find((h) => h.kind === "fact");
  assert.ok(factHit, "timeline search with deliverablesOnly=false must return narrative_facts hits");
  assert.equal(factHit.targetId, `fact:${orphanFactId}`);
  assert.equal(factHit.cardId, `fact-inspect:${orphanFactId}`);

  const searchDeliverablesOnly = await agent.command({
    op: "search",
    query: "ORPHAN_FACT_772",
    deliverablesOnly: true,
  });
  assert.ok("search" in searchDeliverablesOnly && searchDeliverablesOnly.search);
  assert.equal(searchDeliverablesOnly.search.hits.filter((h) => h.kind === "fact").length, 0);

  const viewAfterSearch = await agent.command({ op: "view" });
  const inspectCard = viewAfterSearch.cards.find((c) => c.id === `fact-inspect:${orphanFactId}`);
  assert.ok(inspectCard);
  assert.equal(inspectCard.state, "superseded");
  assert.equal(inspectCard.facts[0]?.id, orphanFactId);

  const { createChatSecondaryActions } = await loadSecondaryActions();
  const focusedSelections: Array<AgentSelection | undefined> = [];
  const rightPaneScopes: Array<{ scope: string | null; open: boolean }> = [];
  const noop = () => {};
  const noopKeys = [
    "setSearchQuery setActiveProjectId setActiveSessionId setSessions setMessages setAttachments",
    "setCompactingSession setPendingPermissionsBySession setErrorText setMessageTarget setShowRightPane",
    "setRequestedFilePath recordVisit openSpaceFile openInboxDate focusTodoAction flashSessionToast",
  ]
    .join(" ")
    .split(" ");
  const nullKeys = "activeProject activeProjectId activeSessionId pendingPermission".split(" ");
  const nullRefKeys = "displayedProjectId activeSessionRef pendingJumpSessionIdRef".split(" ");
  const baseSecondary = Object.fromEntries([
    ...noopKeys.map((k) => [k, noop]),
    ...nullKeys.map((k) => [k, null]),
    ...nullRefKeys.map((k) => [k, { current: null }]),
  ]);
  const secondary = createChatSecondaryActions({
    ...(baseSecondary as unknown as Parameters<typeof createChatSecondaryActions>[0]),
    navTab: "chat",
    activeProjectPathRef: { current: undefined },
    searchQuery: "",
    isStreaming: false,
    sendingRef: { current: new Set() },
    compactingSession: false,
    stickToBottomRef: { current: true },
    setRightPaneOpenForScope: (scope, next) => {
      rightPaneScopes.push({ scope, open: typeof next === "function" ? next(false) : next });
    },
    setNavTab: async () => true,
    focusLoomSelection: (sel?: AgentSelection) => focusedSelections.push(sel),
    focusLoomTurn: async (_target: AgentTurnTarget) => ({ found: true }),
  });

  const globalFactItem: GlobalSearchItem = {
    id: `loom2:fact:${orphanFactId}`,
    kind: "loom_note",
    targetId: `fact:${orphanFactId}`,
    title: "北极星归档规范",
    subtitle: "脉络记忆 · 工作",
    cardId: `fact-inspect:${orphanFactId}`,
    createdAt: now + 600,
  };
  await secondary.handleOpenSearchItem(globalFactItem, "ORPHAN_FACT_772");
  assert.deepEqual(focusedSelections, [
    { cardId: `fact-inspect:${orphanFactId}`, workId: undefined, productId: undefined, basis: true },
  ]);
  assert.deepEqual(rightPaneScopes, [{ scope: "loomi", open: true }]);
  assert.ok(permitted(db, { domain: "work", citations_json: JSON.stringify([{ originalId: orphanOrig }]) }));
});
