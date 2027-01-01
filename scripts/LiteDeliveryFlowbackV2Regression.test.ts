import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import type { LoomLiteDb } from "@veloom/context-loom/lite/LoomLiteDb";
import { getWork, permitted, steps } from "@veloom/context-loom/lite/LoomWork";
import type { LiteFacets } from "@veloom/shared/LoomLite.js";
import type { GlobalSearchItem } from "@veloom/shared/Types.js";
import { DEFAULT_PERMISSION_POLICY } from "../packages/config-store/src/StoreHelpers.js";
import type { AgentSelection, AgentTurnTarget } from "../packages/ui/src/app/UseProactiveAgent.js";
import { findAccess, profile, runtime } from "./LoomCoreWorkerTestHarness.js";

const {
  IDLE_CONSOLIDATION_MIN_INTERVAL_MS,
  PRE_URGENT_STALE_SOURCE_MS,
  findStaleUrgentSources,
  recordDeliveryFeedback,
  resolveFactMutationFocusSource,
  shouldRunIdleConsolidation,
} = await import("../apps/desktop/src/LiteDeliveryFeedback.js");
const { LiteAssistant } = await import("../apps/desktop/src/LiteAssistant.js");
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
