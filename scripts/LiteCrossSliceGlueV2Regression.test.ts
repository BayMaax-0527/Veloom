import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { parseCommand } from "@veloom/context-loom/lite/LoomCommandSchema";
import { askDraft } from "@veloom/context-loom/lite/LoomDraftReading";
import { LoomLiteDb } from "@veloom/context-loom/lite/LoomLiteDb";
import { prepareWork } from "@veloom/context-loom/lite/LoomPrepare";
import { withSupplement } from "@veloom/context-loom/lite/LoomTemporary";
import { getWork, insertTurn, type LiteIO, type Original } from "@veloom/context-loom/lite/LoomWork";
import { DEFAULT_PERMISSION_POLICY } from "../packages/config-store/src/StoreHelpers.js";
import { isolatedRoot } from "./fixtures/CoreSamples.js";
import { findAccess, profile, runtime } from "./LoomCoreWorkerTestHarness.js";

const { LiteAssistant } = await import("../apps/desktop/src/LiteAssistant.js");
const { syncLiteSources } = await import("../apps/desktop/src/LiteSources.js");

async function setupAssistantHarness(t: TestContext) {
  const { rt, selection } = await runtime(t, 143);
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
    quietHours: { enabled: false, start: "22:00", end: "07:30" },
  });
  Object.assign(rt.configStore, {
    listApiProfiles: async () => await originalListProfiles(),
    listSkills: async () => [],
    listPlugins: async () => [],
    listMcpServersWithAuth: async () => [],
    getPermissionPolicy: async () => DEFAULT_PERMISSION_POLICY,
  });
  Object.assign(rt.db, { getProject: (id: string) => rt.db.listProjects().find((p) => p.id === id) });
  const getAccess = () => findAccess(rt, selection, 1, true);
  const notifications: string[] = [];
  const agent = new LiteAssistant(rt, getAccess, (reason) => notifications.push(reason));
  t.after(() => {
    if (agent.store.db.isOpen) agent.close();
  });
  const initialAccess = await getAccess();
  syncLiteSources(agent.store, initialAccess);
  return { rt, agent, initialAccess, notifications };
}

test("Cross-slice glue: Tier-2 fuzzy supplement candidate projection & 1-click approve/decline in LiteAssistant", async (t) => {
  const { rt, agent, initialAccess, notifications } = await setupAssistantHarness(t);
  const { store } = agent;
  const project = initialAccess.options.projects[0]!;
  await mkdir(join(project.path, "contracts"), { recursive: true });
  await writeFile(join(project.path, "contracts", "Q4框架采购协议.md"), "# Q4 框架协议\n违约金比例 5%\n");
  await writeFile(join(project.path, "contracts", ".env.secret"), "SECRET=123\n");

  const mailSource = initialAccess.auth.bindings.find((b) => b.category === "mail")!.source;
  const now = Date.now();
  const untilIso = new Date(now + 3600_000).toISOString();
  const clueQuote = "请核对本机 Q4 框架采购 协议里的违约金比例条款";
  const origId = store.ingest({
    source_id: mailSource,
    domain: "work",
    external_object: "m-supp-glue-1",
    version_stamp: "1",
    title: "法务条款确认",
    raw_text: `张经理您好，${clueQuote}，今晚前反馈。`,
    locator: "mail:m-supp-glue-1",
    origin_class: "direct",
    actor_id: "legal@partner.com",
    actor_name: "法务顾问",
    observed_at: now,
    occurred_at: now,
    ingest_status: "processed",
  });
  const origRow = store.db
    .prepare("SELECT * FROM originals WHERE original_id=?")
    .get(origId) as unknown as Original;

  const summary = withSupplement(
    store,
    { domain: "work", os: [origRow], now },
    "收到法务来信询问 Q4 协议违约金条款。",
    [{ originalId: origId, quote: clueQuote }],
    {
      fileKeywords: ["Q4", "采购"],
      purpose: "核实 Q4 框架采购协议违约金比例",
      until: untilIso,
      originalId: "O1",
      quote: clueQuote,
    }
  );
  assert.match(summary, /申请号 /);

  insertTurn(store.db, "turn-supp-1", "work", "assistant_proactive", summary, now, [
    { originalId: origId, quote: clueQuote },
  ]);
  const cardId = store.card(
    {
      domain: "work",
      dedupe_key: "glue-supp-card-1",
      turn_id: "turn-supp-1",
      title: "法务条款核实",
      status_badge: "待核实",
      prepared_summary: summary,
      facets_json: JSON.stringify({ advice: { summary: "需核对本机协议条款" } }),
      citations_json: JSON.stringify([{ originalId: origId, quote: clueQuote }]),
      card_state: "open",
    },
    now
  );

  const viewBefore = await agent.command({ op: "view" });
  assert.ok(viewBefore.supplementCandidates && viewBefore.supplementCandidates.length === 1);
  const candidate = viewBefore.supplementCandidates[0]!;
  assert.equal(candidate.relativePath, "contracts/Q4框架采购协议.md");
  assert.equal(candidate.cardId, cardId);
  const cardView = viewBefore.cards.find((c) => c.id === cardId);
  assert.equal(cardView?.supplementCandidates?.length, 1);

  // Validate parseCommand accepts approve_supplement directly on LiteRequest
  const parsedApprove = parseCommand({
    op: "approve_supplement",
    id: candidate.id,
    code: candidate.code,
    candidateId: candidate.id,
    cardId,
    projectId: candidate.projectId,
    relativePath: candidate.relativePath,
    domain: "work",
  });
  assert.equal(parsedApprove.op, "approve_supplement");

  const viewAfterApprove = await agent.command(parsedApprove);
  assert.equal(viewAfterApprove.supplementCandidates, undefined);
  assert.ok(notifications.includes("supplement"));

  const tempGrant = store.db
    .prepare("SELECT * FROM sources_cursor WHERE category='temporary' AND domain='work'")
    .get() as { access_tier: string; plan_cache_json: string } | undefined;
  assert.ok(tempGrant, "1-click approve_supplement must create a single-read temporary grant");
  assert.equal(tempGrant.access_tier, "local_only");
  const plan = JSON.parse(tempGrant.plan_cache_json) as { once: boolean; retain: boolean; target: string };
  assert.equal(plan.once, true);
  assert.equal(plan.retain, false);
  assert.equal(plan.target, "contracts/Q4框架采购协议.md");

  // Also verify quietEnd gating when quietHours.enabled === false
  const internalIo = (agent as unknown as { io: (s: unknown) => LiteIO }).io({
    access: initialAccess,
    controller: new AbortController(),
    token: "t-check",
    remainingCalls: 4,
    handle: async () => ({ text: "{}", reported: profile.defaultModel }),
  });
  assert.equal(internalIo.quietEnd, undefined, "disabled quietHours must leave quietEnd undefined");
  rt.cachedPreferences.quietHours = { enabled: true, start: "22:00", end: "07:30" };
  const enabledIo = (agent as unknown as { io: (s: unknown) => LiteIO }).io({
    access: initialAccess,
    controller: new AbortController(),
    token: "t-check-2",
    remainingCalls: 4,
    handle: async () => ({ text: "{}", reported: profile.defaultModel }),
  });
  assert.equal(enabledIo.quietEnd, "07:30");
});

test("Cross-slice glue: LoomPrepare cross-channel verified_alias voice & LoomDraftReading multi-op allowedIntent", async (t) => {
  const dir = isolatedRoot(t);
  const store = new LoomLiteDb(join(dir, "glue-prep.sqlite"));
  t.after(() => store.close());
  const now = Date.parse("2026-06-15T10:00:00.000Z");

  for (const [source_id, category] of [
    ["mail:acct", "mail"],
    ["cli:im", "cli"],
    ["workspace:proj", "workspace"],
  ] as const) {
    store.source({
      source_id,
      domain: "work",
      category,
      collection_state: "active",
      access_tier: "full",
    });
  }

  // Colleague Chen sends a mail, while owner previously replied to Chen ONLY on IM (verified via audience.email)
  const imFromChen = store.ingest({
    source_id: "cli:im",
    domain: "work",
    external_object: "im-chen-1",
    version_stamp: "1",
    title: "钉钉私聊",
    raw_text: "老张，下周评审材料我先发你邮箱。",
    locator: "cli:im:1",
    origin_class: "direct",
    actor_id: "im_hash_chen",
    actor_name: "陈总监",
    thread_key: "dm-chen",
    metadata_json: JSON.stringify({ audience: { email: "chen@corp.com", direct: true } }),
    occurred_at: now - 7200_000,
    observed_at: now - 7200_000,
    ingest_status: "processed",
  });
  assert.ok(imFromChen);

  store.ingest({
    source_id: "cli:im",
    domain: "work",
    external_object: "im-owner-reply-chen",
    version_stamp: "1",
    title: "钉钉私聊",
    raw_text: "收到陈总，我看完后今天下班前给你明确结论。",
    locator: "cli:im:2",
    origin_class: "owner",
    actor_id: "owner",
    actor_name: "张经理",
    recipient_scope: "im_hash_chen",
    thread_key: "dm-chen",
    metadata_json: JSON.stringify({ audience: { direct: true, sentBySelf: true } }),
    occurred_at: now - 3600_000,
    observed_at: now - 3600_000,
    ingest_status: "processed",
  });

  const mailFromChen = store.ingest({
    source_id: "mail:acct",
    domain: "work",
    external_object: "mail-chen-1",
    version_stamp: "1",
    title: "评审材料请查收",
    raw_text: "请确认评审排期。",
    locator: "mail:acct:1",
    origin_class: "direct",
    actor_id: "chen@corp.com",
    actor_name: "陈总监",
    thread_key: "mail-thread-chen",
    metadata_json: JSON.stringify({
      mail: { account: "me@corp.com", senderName: "陈总监", direct: true },
    }),
    occurred_at: now - 600_000,
    observed_at: now - 600_000,
    ingest_status: "processed",
  });

  store.db
    .prepare(
      "INSERT INTO work_items(work_id,domain,item_kind,origin,progress_state,title,topic_key,counterparty_id,counterparty_name,thread_key,next_steps_json,citations_json,evidence_orig_id,created_at,updated_at) VALUES ('w_chen','work','owner_todo','inferred','open','回复陈总监评审排期','评审排期','chen@corp.com','陈总监','mail-thread-chen',?,?,?,? ,?)"
    )
    .run(
      JSON.stringify({ facets: ["replyDrafts"] }),
      JSON.stringify([{ originalId: mailFromChen, quote: "请确认评审排期。" }]),
      mailFromChen,
      now - 600_000,
      now - 600_000
    );

  let capturedVoice: Array<{ to: string; text: string; genericVoice?: boolean }> = [];
  const prepIo: LiteIO = {
    now,
    owner: "张经理",
    role: "",
    rules: "",
    infer: async (req) => {
      const parsedInput = JSON.parse(req.input) as {
        context: { voice?: Array<{ to: string; text: string; genericVoice?: boolean }> };
      };
      capturedVoice = parsedInput.context.voice ?? [];
      return JSON.stringify({
        proactiveMessageMd: "已按您对陈总监的沟通口吻备好回信草稿。",
        card: {
          title: "回复陈总监评审排期",
          statusBadge: "待发信",
          facets: {
            replyDrafts: [
              {
                sourceRef: "O1",
                subject: "Re: 评审材料请查收",
                bodyText: "收到陈总，今天下班前给您确认排期结论。",
                attachmentRefs: [],
              },
            ],
          },
        },
      });
    },
  };

  await prepareWork(store, prepIo, getWork(store.db, "w_chen")!);
  assert.equal(capturedVoice.length, 1, "cross-channel verified_alias IM reply must be injected into voice");
  assert.match(capturedVoice[0]!.text, /收到陈总/);
  assert.equal(
    capturedVoice[0]!.genericVoice,
    undefined,
    "verified_alias voice is person-specific, not generic"
  );

  // Verify LoomDraftReading askDraft continuation exposes full v2 allowedIntent arrays
  const sheetOrigId = store.ingest({
    source_id: "workspace:proj",
    domain: "work",
    external_object: "budget.xlsx",
    version_stamp: "1",
    title: "budget.xlsx",
    raw_text: "sheet preview",
    locator: "budget.xlsx",
    origin_class: "owner",
    occurred_at: now,
    observed_at: now,
    ingest_status: "processed",
  });
  const sheetOrig = {
    ...(store.db
      .prepare("SELECT * FROM originals WHERE original_id=?")
      .get(sheetOrigId) as unknown as Original),
    category: "workspace",
  };
  let secondCallAllowedIntent: unknown;
  let draftCalls = 0;
  await askDraft(
    {
      now,
      owner: "张经理",
      role: "",
      rules: "",
      remainingCalls: () => 3,
      readFile: async (_id, offset) => ({
        offset,
        length: 20,
        next: 20,
        sheets: [{ name: "Sheet1", rows: [] }],
      }),
      infer: async (req) => {
        draftCalls += 1;
        if (draftCalls === 1) return JSON.stringify({ readMore: [{ id: "O1", offset: 10 }] });
        const parsed = JSON.parse(req.input) as {
          context: { files: Record<string, { allowedIntent?: unknown }> };
        };
        secondCallAllowedIntent = parsed.context.files.O1?.allowedIntent;
        return JSON.stringify({ done: true });
      },
    },
    "测试续读",
    {
      files: {
        O1: {
          offset: 0,
          length: 20,
          next: 10,
          sheets: [{ name: "Sheet1", rows: [] }],
          fileRef: "O1",
          allowedIntent: ["move_detail", "update_cells", "append_detail_row"],
        },
      },
    },
    [sheetOrig]
  );
  assert.deepEqual(secondCallAllowedIntent, ["move_detail", "update_cells", "append_detail_row"]);
});
