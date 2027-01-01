import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createLoomerMcpServer } from "@loomer/core/mcp";
import { combineMemoryBackups, MEMORY_BACKUP_FORMAT } from "@loomer/core/memory";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import {
  type DeliveryAccess,
  type DeliveryRuntime,
  routeDeliveryTarget,
} from "../apps/desktop/src/CoreDeliveryRouting.js";
import { hasDuePreMeetingBrief } from "../apps/desktop/src/LiteAssistantOps.js";
import { resolveBriefExportBundle } from "../apps/desktop/src/LoomiBriefExport.js";
import {
  computeMcpConnectionFingerprint,
  computeMcpServerFingerprint,
} from "../apps/desktop/src/McpCatalogCache.js";
import { resolveTurnOfficeConnectorScope } from "../apps/desktop/src/OfficeConnectorTools.js";
import { resolveTrustedCliCommandOverride } from "../apps/desktop/src/CoreConnectorCli.js";
import { buildScheduledPrompt } from "../apps/desktop/src/ScheduledContext.js";
import { key } from "../packages/context-loom/src/core/Contracts.js";
import { makeContext } from "../packages/context-loom/src/lite/LoomContextBuilder.js";
import { updateWork } from "../packages/context-loom/src/lite/LoomConversation.js";
import { resolveEntityAliases } from "../packages/context-loom/src/lite/LoomEntityAliases.js";
import { LoomLiteDb } from "../packages/context-loom/src/lite/LoomLiteDb.js";
import { unbindEntityAlias } from "../packages/context-loom/src/lite/LoomMemoryDrawer.js";
import {
  createManualStylePreference,
  registerOutboundFollowUp,
  resolveOutboundFollowUpOnInboundReply,
  surfaceOverdueFollowUpDrafts,
} from "../packages/context-loom/src/lite/LoomOutboundFollowUp.js";
import { publishPreMeetingBriefForMeeting } from "../packages/context-loom/src/lite/LoomPreMeetingPush.js";
import { insertTurn, original } from "../packages/context-loom/src/lite/LoomWork.js";
import { standaloneRecipient } from "../packages/loomer/src/delivery/ActionScope.js";

async function makeTempDir(t: TestContext, prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(async () => {
    await moveToSystemTrash(dir).catch(() => {});
  });
  return dir;
}

test("AUD-12: routeDeliveryTarget routes plugin_mcp via ConfigStore.listMcpServersWithAuth", async () => {
  let calledWithAuth = 0;
  const serverId = "feishu-mcp";
  const bindingResource = `mcp:${key("mcp", "user", serverId)}`;
  const rt: DeliveryRuntime = {
    dataDir: "/tmp/vl-aud12",
    configStore: {
      listMailAccountsWithSecrets: async () => [],
      listMcpServersWithAuth: async () => {
        calledWithAuth += 1;
        return [
          {
            id: serverId,
            name: "Feishu MCP",
            source: "user",
            transport: "http",
            url: "https://mcp.example.com/sse",
            enabled: true,
            headers: { Authorization: "Bearer refreshed-token" },
          },
        ];
      },
    },
  };
  const access: DeliveryAccess = {
    enabled: true,
    excludedRoot: "/tmp/vl-aud12",
    options: {
      projects: [],
      selection: {
        name: "Owner",
        role: "PM",
        rules: "",
        projectIds: [],
        personalProjectIds: [],
        mailIds: [],
        calendarIds: [],
        chatIds: [],
        captures: false,
        connectors: [
          {
            kind: "mcp",
            instance: bindingResource,
            tool: "send_group_message",
            account: "acct-1",
            revision: "1",
            domain: "work",
          },
        ],
      },
    },
    auth: {
      revision: 1,
      engine: "api:openai:gpt-5",
      selection: {
        name: "Owner",
        role: "PM",
        rules: "",
        projectIds: [],
        personalProjectIds: [],
        mailIds: [],
        calendarIds: [],
        chatIds: [],
        captures: false,
        connectors: [
          {
            kind: "mcp",
            instance: bindingResource,
            tool: "send_group_message",
            account: "acct-1",
            revision: "1",
            domain: "work",
          },
        ],
      },
      bindings: [
        {
          source: "mcp:feishu:1",
          domain: "work",
          category: "mcp",
          account: "acct-1",
          resource: bindingResource,
          label: "Feishu MCP",
          fingerprint: "fp1",
          localOnly: false,
        },
      ],
    },
  };

  const routed = await routeDeliveryTarget({
    rt,
    scope: async () => access,
    signal: new AbortController().signal,
    m: {
      item: { id: "card-1", proposal: "prop-1", revision: 1 },
      kind: "draft",
      title: "Send Feishu Update",
      source: "mcp:feishu:1",
      origin: "orig-1",
      grant: 1,
      destination: "dest-1",
      refs: [],
      from: "Feishu MCP",
      target: "Team Chat",
      subject: "Update",
      body: "Hello team",
      risk: "",
      action: "act-1",
      output: "out-1",
      seal: "a".repeat(64),
      pluginDispatch: {
        kind: "mcp",
        pluginId: serverId,
        actionName: "send_group_message",
        params: { chatId: "oc_123" },
      },
    },
  });

  assert.equal(calledWithAuth, 1);
  assert.equal(routed.kind, "mcp-dispatch");
});

test("AUD-16: unbindEntityAlias blocks cloud (external=true) re-merging without leaking local_only text, and makeContext matches manual file/recipient style rules", () => {
  const store = new LoomLiteDb(":memory:");
  try {
    const now = Date.now();
    store.source({
      source_id: "im:work:1",
      domain: "work",
      category: "cli",
      collection_state: "active",
      access_tier: "full",
      project_scope_id: null,
    });
    store.ingest({
      source_id: "im:work:1",
      domain: "work",
      external_object: "msg-1",
      version_stamp: "1",
      title: "DM",
      raw_text: "Sync on Q1 budget",
      locator: "msg-1",
      origin_class: "direct",
      actor_id: "ou_same_person_candidate",
      actor_name: "Alice",
      observed_at: now - 5_000,
      occurred_at: now - 5_000,
      ingest_status: "processed",
      metadata_json: JSON.stringify({
        audience: { actorId: "ou_same_person_candidate", email: "alice@corp.example" },
      }),
    });

    // Before unbind: Rule 1 merges ou_same_person_candidate <-> alice@corp.example in cloud turns
    const beforeCloud = resolveEntityAliases(store.db, { domain: "work", external: true, now });
    assert.equal(beforeCloud.areVerifiedSameEntity("ou_same_person_candidate", "alice@corp.example"), true);

    // Owner unbinds the two entities (stored under local_only `owner:work:local`)
    unbindEntityAlias(store, "work", "ou_same_person_candidate", "alice@corp.example", now);

    const afterCloud = resolveEntityAliases(store.db, { domain: "work", external: true, now });
    assert.equal(afterCloud.areVerifiedSameEntity("ou_same_person_candidate", "alice@corp.example"), false);

    // Manual file style rule ("weekly.md") normalizes to file:md:weekly and matches foreground chat extraTargets
    const ruleFactId = createManualStylePreference(store, {
      domain: "work",
      scopeTarget: "weekly.md",
      styleCategory: "structure",
      text: "Always open with a 3-bullet executive summary.",
      now,
    });
    const promptOrigId = store.ingest({
      source_id: "im:work:1",
      domain: "work",
      external_object: "msg-2",
      version_stamp: "1",
      title: "Prompt",
      raw_text: "Draft this week's update",
      locator: "msg-2",
      origin_class: "owner",
      observed_at: now,
      occurred_at: now,
      ingest_status: "processed",
    });
    const item = original(store.db, promptOrigId, "work", false)!;
    const ctx = makeContext(
      store,
      {
        now,
        owner: "Owner",
        role: "PM",
        infer: async () => "{}",
      },
      "work",
      [item],
      "Draft this week's update",
      { extraTargets: ["docs/weekly.md"] }
    );
    assert.equal(
      ctx.facts.some((f) => f.fact_id === ruleFactId),
      true
    );
    assert.equal(
      ctx.facts.some((f) => f.topic_key === "alias_unbind"),
      false
    );
  } finally {
    store.close();
  }
});

test("AUD-33 & AUD-73: hasDuePreMeetingBrief uses hashed dedupe_key + hasBriefableSignal, export includes brief events, manual brief crosses domains & skips empty DB turns, and unmuting resets next_check_at", async () => {
  const store = new LoomLiteDb(":memory:");
  try {
    const now = Date.now();
    store.source({
      source_id: "cal:personal:1",
      domain: "personal",
      category: "calendar",
      collection_state: "active",
      access_tier: "full",
      project_scope_id: null,
    });

    // Empty DB: manual fallbackToNextMeeting MUST NOT insert an empty turn
    const emptyRes = await publishPreMeetingBriefForMeeting(store, {
      domain: "work",
      now,
      external: false,
      fallbackToNextMeeting: true,
    });
    assert.equal(emptyRes.published, false);
    assert.equal((store.db.prepare("SELECT count(*) AS n FROM agent_turns").get() as { n: number }).n, 0);

    // Insert upcoming personal meeting with attendees (15 min away)
    const startIso = new Date(now + 15 * 60_000).toISOString();
    const endIso = new Date(now + 45 * 60_000).toISOString();
    const meetingOrigId = store.ingest({
      source_id: "cal:personal:1",
      domain: "personal",
      external_object: "ev-personal-1",
      version_stamp: "1",
      title: "Family Dentist Appointment",
      raw_text: "Checkup",
      locator: "ev-personal-1",
      origin_class: "direct",
      observed_at: now - 10_000,
      occurred_at: now - 10_000,
      ingest_status: "processed",
      metadata_json: JSON.stringify({
        calendar: {
          start: startIso,
          end: endIso,
          cancelled: 0,
          allDay: 0,
          attendees: ["dr.smith@clinic.example"],
        },
      }),
    });

    assert.equal(hasDuePreMeetingBrief(store.db, now), true);

    // Command-palette manual brief starting from domain="work" falls back to personal meeting
    const pub = await publishPreMeetingBriefForMeeting(store, {
      domain: "work",
      now,
      external: false,
      fallbackToNextMeeting: true,
    });
    assert.equal(pub.published, true);
    assert.ok(pub.turnId);

    // Hashed dedupe_key now matches: hasDuePreMeetingBrief MUST return false (no 30s infinite loop!)
    assert.equal(hasDuePreMeetingBrief(store.db, now), false);

    // Brief export MUST include the pre-meeting calendar event even though card_state is 'dismissed'
    const exported = resolveBriefExportBundle(store.db, { mode: "turn", turnId: pub.turnId });
    assert.equal(exported.ok, true);
    if (exported.ok) {
      assert.equal(exported.bundle.events.length, 1);
      assert.equal(exported.bundle.events[0]?.title, "Family Dentist Appointment");
    }

    // Unmuting a muted work item increments revision, schedules next_check_at <= now, and reopens dismissed card
    store.db
      .prepare(
        `INSERT INTO work_items(
           work_id, domain, item_kind, origin, revision, title, progress_state, progress_note,
           muted, due_at, due_text, next_check_at, next_steps_json, citations_json, created_at, updated_at
         ) VALUES('w-mute-1', 'personal', 'owner_todo', 'inferred', 1, 'Follow up dentist', 'open', '', 1, NULL, '', NULL, '{}', ?, ?, ?)`
      )
      .run(JSON.stringify([{ originalId: meetingOrigId }]), now - 5_000, now - 5_000);
    insertTurn(store.db, "t-mute-1", "personal", "assistant_proactive", "Reminder", now - 5_000, [
      { originalId: meetingOrigId },
    ]);
    const mutedCardId = store.card(
      {
        turn_id: "t-mute-1",
        work_id: "w-mute-1",
        work_revision: 1,
        domain: "personal",
        card_state: "dismissed",
        title: "Follow up dentist",
        status_badge: "Todo",
        prepared_summary: "Checkup",
        facets_json: "{}",
        initial_snap_json: "{}",
        citations_json: JSON.stringify([{ originalId: meetingOrigId }]),
        dedupe_key: "mute-card-1",
      },
      now - 5_000
    );

    updateWork(store, { op: "update", workId: "w-mute-1", revision: 1, muted: false }, now, true);
    const updatedWork = store.db
      .prepare("SELECT revision, muted, next_check_at FROM work_items WHERE work_id='w-mute-1'")
      .get() as { revision: number; muted: number; next_check_at: number | null };
    assert.equal(updatedWork.revision, 2);
    assert.equal(updatedWork.muted, 0);
    assert.equal(updatedWork.next_check_at, now);
    const reopenedCard = store.db
      .prepare("SELECT card_state FROM work_cards WHERE card_id=?")
      .get(mutedCardId) as { card_state: string };
    assert.equal(reopenedCard.card_state, "open");
  } finally {
    store.close();
  }
});

test("AUD-34: standalone outbound follow-up matches In-Reply-To or subject fallback, marks overdue draft deliverable, and folds mixed-case email domains while preserving local-part", () => {
  assert.equal(
    standaloneRecipient("Please send the contract to alice.ops@Partner.Example", "alice.ops@partner.example"),
    true
  );
  assert.equal(
    standaloneRecipient("Please send the contract to alice.ops@partner.example", "Alice.Ops@partner.example"),
    false
  );

  const store = new LoomLiteDb(":memory:");
  try {
    const now = Date.now();
    store.source({
      source_id: "mail:work:acct1",
      domain: "work",
      category: "mail",
      collection_state: "active",
      access_tier: "full",
      project_scope_id: null,
    });
    store.source({
      source_id: "owner:work:shared",
      domain: "work",
      category: "agent_decision",
      collection_state: "active",
      access_tier: "full",
      project_scope_id: null,
    });
    const receiptId = store.ingest({
      source_id: "owner:work:shared",
      domain: "work",
      external_object: "delivery:standalone-1",
      version_stamp: "1",
      title: "Receipt",
      raw_text: "Sent",
      locator: "delivery:standalone-1",
      origin_class: "owner",
      observed_at: now,
      occurred_at: now,
      ingest_status: "processed",
    });

    // 1) Legacy follow-up WITHOUT messageId still resolves via subject+sender even when reply carries In-Reply-To
    const regLegacy = registerOutboundFollowUp(store, {
      card: { card_id: "c-legacy", work_id: null, title: "Contract Review", domain: "work" },
      draft: {
        id: "d-legacy",
        revision: 1,
        sourceRef: "",
        channel: "email",
        recipient: "Alice.Ops@Partner.Example",
        subject: "Q2 Contract Terms",
        bodyText: "Please review.",
        followUpExpectation: { expectsReply: true, expectedByMs: now + 1000 },
      },
      mailboxSource: "mail:work:acct1",
      receiptOriginalId: receiptId,
      now,
    });
    assert.equal(regLegacy.tracked, true);

    // Overdue standalone draft card has empty sourceRef and deliveryAvailable === true
    const overdueCards = surfaceOverdueFollowUpDrafts(store, now + 2_000);
    assert.equal(overdueCards.length, 1);
    const overdueFacets = JSON.parse(
      (
        store.db.prepare("SELECT facets_json FROM work_cards WHERE card_id=?").get(overdueCards[0]!) as {
          facets_json: string;
        }
      ).facets_json
    ) as { replyDrafts: Array<{ sourceRef: string; deliveryAvailable: boolean }> };
    assert.equal(overdueFacets.replyDrafts[0]?.sourceRef, "");
    assert.equal(overdueFacets.replyDrafts[0]?.deliveryAvailable, true);

    const closed = resolveOutboundFollowUpOnInboundReply(
      store.db,
      {
        originalId: receiptId,
        domain: "work",
        sourceId: "mail:work:acct1",
        occurredAt: now + 3_000,
        actorId: "alice.ops@partner.example",
        inReplyTo: "<veloom.unknown-ticket@acme.example>",
        title: "Re: Q2 Contract Terms",
      },
      now + 3_000
    );
    assert.deepEqual(closed, [regLegacy.workId]);
  } finally {
    store.close();
  }
});

test("AUD-35..39: MCP auth header fingerprint changes on token rotation, loomer_correct_fact enforces allowPrincipalIngest, mergeSnapshots remaps focused_card_id, ScheduledContext captures docPaths for privacy, PluginOptionProbe rejects untrusted CLI paths, and resolveTurnOfficeConnectorScope preserves domain & busyCalendarIds", async (t) => {
  const dir = await makeTempDir(t, "vl-aud35-");

  // AUD-35: OAuth token rotation produces distinct connection fingerprints while keeping disk catalog fingerprint stable
  const srvV1 = {
    id: "srv1",
    name: "Remote",
    source: "user" as const,
    transport: "http" as const,
    url: "https://mcp.example.com",
    enabled: true,
    headers: { Authorization: "Bearer token-v1" },
  };
  const srvV2 = {
    ...srvV1,
    headers: { Authorization: "Bearer token-v2" },
  };
  assert.notEqual(computeMcpConnectionFingerprint(srvV1), computeMcpConnectionFingerprint(srvV2));
  assert.equal(computeMcpServerFingerprint(srvV1), computeMcpServerFingerprint(srvV2));

  // AUD-35: Non-skill scheduled task includes docPaths in privacyInputs & privacyPaths
  const docFile = join(dir, "payroll.xlsx");
  await writeFile(docFile, "dummy");
  const built = await buildScheduledPrompt({
    task: {
      id: "t1",
      projectId: "p1",
      name: "Daily Report",
      prompt: "Summarize payroll",
      cron: "0 9 * * *",
      enabled: true,
      providerId: "api:openai",
      modelId: "gpt-4o",
      thoughtLevel: null,
      selectedSkillId: null,
      mindmapPath: null,
      docPaths: ["payroll.xlsx"],
      externalPaths: [],
      permissions: {
        projectWrites: false,
        loomWrites: false,
        commands: false,
        webSearch: false,
        externalMcp: false,
        nativeAgent: false,
        calendarSources: [],
      },
      loom: null,
      dingtalk: null,
      scheduleSince: new Date().toISOString(),
      lastScheduledAt: null,
      collectionCursor: null,
      collectionPendingUntil: null,
      lastRunAt: null,
      lastRunStatus: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
    project: { id: "p1", name: "Proj", path: dir, createdAt: "", lastOpenedAt: "" },
    run: {
      id: "r1",
      taskId: "t1",
      projectId: "p1",
      providerId: "api:openai",
      status: "running",
      startedAt: new Date().toISOString(),
      finishedAt: null,
      scheduledAt: null,
      summary: "",
      output: "",
      error: null,
    },
    signal: new AbortController().signal,
    emit: () => {},
  });
  assert.equal(built.privacyInputs.length, 1);
  assert.ok(built.privacyPaths[0]?.endsWith("payroll.xlsx"));

  // AUD-36: Default createLoomerMcpServer blocks loomer_correct_fact with 403 and hides it from listTools
  const untrustedMcp = createLoomerMcpServer({
    memoryConfig: { dbPath: ":memory:", namespace: "work" },
  });
  t.after(() => untrustedMcp.close());
  assert.equal(
    untrustedMcp.listTools().some((tool) => tool.name === "loomer_correct_fact"),
    false
  );
  const deniedCorrect = untrustedMcp.correctFact({ factId: "f1", narrative: "Forged owner rule" });
  assert.equal(deniedCorrect.ok, false);
  assert.equal(deniedCorrect.statusCode, 403);

  // AUD-37: loomer combineMemoryBackups remaps work_turns.focused_card_id when work_cards deduplicate by dedupe_key
  const snapA = {
    format: MEMORY_BACKUP_FORMAT,
    data: {
      sources_cursor: [],
      originals: [],
      narrative_facts: [],
      work_cards: [{ card_id: "card-keep", dedupe_key: "same-dedupe", domain: "work" }],
      work_turns: [{ turn_id: "turn-a", focused_card_id: "card-keep", domain: "work" }],
    },
    digest: "d1",
  };
  const snapB = {
    format: MEMORY_BACKUP_FORMAT,
    data: {
      sources_cursor: [],
      originals: [],
      narrative_facts: [],
      work_cards: [{ card_id: "card-dup", dedupe_key: "same-dedupe", domain: "work" }],
      work_turns: [{ turn_id: "turn-b", focused_card_id: "card-dup", domain: "work" }],
    },
    digest: "d2",
  };
  const merged = combineMemoryBackups(snapA, snapB);
  const mergedTurns = merged.data.work_turns as Array<{ turn_id: string; focused_card_id: string }>;
  assert.equal(mergedTurns.find((x) => x.turn_id === "turn-b")?.focused_card_id, "card-keep");

  // AUD-38: Untrusted CLI override outside managed/system directories is rejected
  const rogueBin = join(dir, "lark-cli");
  await writeFile(rogueBin, "#!/bin/sh\nexit 0\n");
  await assert.rejects(() =>
    resolveTrustedCliCommandOverride(rogueBin, "lark-cli", join(dir, "veloom-data"), [])
  );

  // AUD-39: resolveTurnOfficeConnectorScope preserves personal domain for Loomi sessions even with 0 busy calendars, and collects busy_only calendar feeds
  const scopeEmptyBusy = await resolveTurnOfficeConnectorScope(
    {
      cachedPreferences: { agent: { defaultTodoDomain: "work" } } as never,
      configStore: { listCalendarFeeds: async () => [] } as never,
    },
    { sessionKey: "loomi:acp:1:personal", projectId: "loomi:personal" }
  );
  assert.equal(scopeEmptyBusy.domain, "personal");
  assert.deepEqual(scopeEmptyBusy.busyCalendarIds, []);

  const scopeWithBusyFeed = await resolveTurnOfficeConnectorScope({
    cachedPreferences: { agent: { defaultTodoDomain: "work" } } as never,
    configStore: {
      listCalendarFeeds: async () => [{ id: "cal-private", privacyMode: "busy_only", enabled: true }],
    } as never,
  });
  assert.deepEqual(scopeWithBusyFeed.busyCalendarIds, ["cal-private"]);
});
