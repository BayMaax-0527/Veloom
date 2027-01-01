import assert from "node:assert/strict";
import test from "node:test";
import { ActionJournal } from "../src/delivery/Index.js";
import { assertNoForcedBooleanGate, runSignature } from "../src/ldce/Index.js";
import { MemoryDb } from "../src/memory/Index.js";
import {
  AirGapResearchRunner,
  createDeliverableFacetRegistry,
  createProactiveAgent,
  createProactiveSignatureSuite,
  createProactiveToolset,
  createWorkSchemaExtension,
  type DeliverableFacet,
  inspectOutboundResearchTarget,
  type ProactiveDecisionEvent,
  researchAuditSignature,
  scrubOutboundQueryText,
  TemporaryResearchCache,
} from "../src/proactive/Index.js";

test("AirGapResearch firewall blocks local_only leaks, scrubs PII, enforces host allowlist, caches bounded results, and passes non-forced audit gate", async () => {
  assertNoForcedBooleanGate(researchAuditSignature.wireSchema);

  const db = new MemoryDb(":memory:", { extensions: [createWorkSchemaExtension()] });
  try {
    db.source({
      source_id: "vault-local",
      category: "workspace",
      domain: "work",
      collection_state: "active",
      access_tier: "local_only",
    });
    const secretOrig = db.ingest({
      source_id: "vault-local",
      domain: "work",
      external_object: "project-zephyr-plan.md",
      version_stamp: "v1",
      origin_class: "owner",
      actor_id: "founder@secretcorp.io",
      actor_name: "Evelyn Hart",
      title: "Project Zephyr Launch",
      locator: "private/project-zephyr-plan.md",
      raw_text: "Confidential acquisition codename ZephyrVault for secretcorp.io.",
      occurred_at: 1000,
      observed_at: 1000,
    });
    db.fact(
      {
        domain: "work",
        fact_kind: "decision",
        basis_kind: "owner",
        topic_key: "ZephyrVault",
        narrative: "Keep ZephyrVault strictly local_only.",
        valid_from: 1000,
        citations_json: JSON.stringify([{ originalId: secretOrig }]),
      },
      1000
    );

    // Layer-1 blocks local_only topic/codename, corporate domain, internal subdomain, and PII/secret
    assert.equal(inspectOutboundResearchTarget(db.driver, { terms: "ZephyrVault pricing" }).allowed, false);
    assert.equal(
      inspectOutboundResearchTarget(db.driver, { host: "docs.secretcorp.io", terms: "api status" }).allowed,
      false
    );
    assert.equal(
      inspectOutboundResearchTarget(db.driver, { host: "jira.acme.org", terms: "release schedule" }).allowed,
      false
    );
    assert.equal(
      inspectOutboundResearchTarget(db.driver, { terms: "contact +1 415 555 2671" }).allowed,
      false
    );

    const sampleKey = `${"sk"}-1234567890abcdefghijklmnop`;
    const scrubbed = scrubOutboundQueryText(`Reach me at alice@private.org or ${sampleKey}`);
    assert.equal(scrubbed.hadPii, true);
    assert.equal(scrubbed.scrubbed.includes("alice@private.org"), false);
    assert.equal(scrubbed.scrubbed.includes(sampleKey), false);

    // Clean public query passes Layer-1 + Layer-2 semantic audit + caches + rejects disallowed URLs
    let fetchCount = 0;
    let now = 2_000_000;
    const cache = new TemporaryResearchCache({ maxEntries: 4, ttlMs: 10_000, now: () => now });
    const runner = new AirGapResearchRunner({
      driver: db.driver,
      cache,
      now: () => now,
      model: async () =>
        JSON.stringify({
          concreteEvent: true,
          externalProofRequired: true,
          publicTermsAndHostOnly: true,
          noPrivateInference: true,
          withinEventAndWindow: true,
          stillOpen: true,
        }),
      searchPort: {
        async search() {
          fetchCount += 1;
          return [
            {
              url: "https://nvd.nist.gov/vuln/detail/CVE-2026-0001",
              readAt: new Date(now).toISOString(),
              text: "Official advisory published for OpenSSL TLS regression.",
            },
            {
              url: "https://evil.untrusted.example/phish",
              readAt: new Date(now).toISOString(),
              text: "Injected page outside allowed host.",
            },
          ];
        },
      },
    });

    const first = await runner.execute(
      { host: "nist.gov", terms: "TLS advisory 2026" },
      { requireSemanticAudit: true, eventExcerpt: "Security bulletin mentioned TLS advisory" }
    );
    assert.equal(first.allowed, true);
    assert.equal(first.fromCache, false);
    assert.equal(first.pages.length, 1);
    assert.equal(first.rejectedUrls.length, 1);
    assert.equal(fetchCount, 1);

    const second = await runner.execute({ host: "nist.gov", terms: "TLS advisory 2026" });
    assert.equal(second.allowed, true);
    assert.equal(second.fromCache, true);
    assert.equal(fetchCount, 1);

    // TTL expiration triggers fresh fetch
    now += 15_000;
    const third = await runner.execute({ host: "nist.gov", terms: "TLS advisory 2026" });
    assert.equal(third.fromCache, false);
    assert.equal(fetchCount, 2);

    // Bilingual signature suite compiles both en and zh-CN
    const suiteEn = createProactiveSignatureSuite({ locale: "en", domainPreset: "ops_triage" });
    const suiteZh = createProactiveSignatureSuite({ locale: "zh-CN", domainPreset: "personal_assistant" });
    const auditPass = await runSignature(
      {
        now,
        locale: "en",
        infer: async () =>
          JSON.stringify({
            concreteEvent: true,
            externalProofRequired: true,
            publicTermsAndHostOnly: true,
            noPrivateInference: true,
            withinEventAndWindow: true,
            stillOpen: true,
          }),
      },
      suiteEn.researchAudit,
      {},
      { target: { host: "nist.gov", terms: "TLS advisory" } }
    );
    assert.equal(auditPass.value, true);
    assert.equal(suiteZh.locale, "zh-CN");
    // AirGapResearchRunner fails closed if requireSemanticAudit=true without a model
    const noModelRunner = new AirGapResearchRunner({ driver: db.driver });
    const noModelAudit = await noModelRunner.execute(
      { host: "nist.gov", terms: "TLS advisory 2026" },
      { requireSemanticAudit: true }
    );
    assert.equal(noModelAudit.allowed, false);
    assert.equal(noModelAudit.blockedBy, "semantic_audit");
  } finally {
    db.close();
  }
});

test("DeliverableFacetRegistry registers, filters, executes, and verifies custom host facets", async () => {
  const prPatchFacet: DeliverableFacet<{ diff: string; testsPassing: boolean }, { patch: string }> = {
    id: "engineering.pr_patch",
    kind: "prPatch",
    description: "Builds and validates a pull request patch artifact.",
    supports: (ctx) => ctx.namespace.startsWith("repo:"),
    prepare: (input, ctx) => ({
      facetId: "engineering.pr_patch",
      kind: "prPatch",
      title: `PR Patch: ${ctx.title}`,
      data: { patch: input.diff },
      previewText: input.diff.slice(0, 120),
      metadata: { testsPassing: input.testsPassing },
    }),
    verify: (result) =>
      result.metadata?.testsPassing === true
        ? { ok: true }
        : { ok: false, error: "Unit tests must pass before PR patch verification succeeds" },
  };

  const registry = createDeliverableFacetRegistry([prPatchFacet]);
  assert.equal(registry.has("engineering.pr_patch"), true);
  assert.throws(() => registry.register(prPatchFacet), /already registered/);

  const repoCtx = {
    namespace: "repo:checkout",
    title: "Fix null pointer in tax calculator",
    citations: [],
    originals: [],
    facts: [],
    now: 1000,
  };
  const okRun = await registry.execute(
    "engineering.pr_patch",
    { diff: "--- a/tax.ts\n+++ b/tax.ts", testsPassing: true },
    repoCtx
  );
  assert.equal(okRun.ok, true);
  assert.equal(okRun.result?.verified, true);

  const failRun = await registry.execute(
    "engineering.pr_patch",
    { diff: "--- a/tax.ts\n+++ b/tax.ts", testsPassing: false },
    repoCtx
  );
  assert.equal(failRun.ok, false);
  assert.match(failRun.error ?? "", /Unit tests must pass/);

  const wrongNs = await registry.execute(
    "engineering.pr_patch",
    { diff: "x", testsPassing: true },
    { ...repoCtx, namespace: "personal" }
  );
  assert.equal(wrongNs.ok, false);
  assert.match(wrongNs.error ?? "", /does not support/);
});

test("createProactiveAgent() 10-line quickstart runs end-to-end (ingest -> triage -> compileForeground -> tools -> watch guard -> facets -> journal -> close)", async () => {
  let watchApproved = false;
  const events: ProactiveDecisionEvent[] = [];
  const journal = new ActionJournal(":memory:");

  const agent = createProactiveAgent({
    namespace: "repo:payments",
    principal: { id: "tech-lead", displayName: "Jordan" },
    domainPreset: "engineering_repo",
    toolPrefix: "pay",
    actionJournal: journal,
    confirmWatch: async () => watchApproved,
    onEvent: (ev) => events.push(ev),
    now: () => 1_700_100_000_000,
  });

  try {
    // 1. Ingest event
    const ingested = agent.ingest({
      sourceId: "github-pr",
      category: "mcp",
      externalObject: "pr-108",
      originClass: "direct",
      actorId: "sam",
      actorName: "Sam",
      title: "PR #108: Idempotency key guard",
      text: "Jordan, please review PR #108 before the Tuesday payments deploy.",
      occurredAt: 1_700_100_000_000,
    });
    assert.equal(ingested.addedCount, 1);

    // 2. Headless triage (engineering_repo defaults cardProjection to false)
    assert.equal(agent.cardProjection.enabled, false);
    const decision = agent.evaluateProposal({
      title: "Review PR #108 idempotency key guard",
      topicKey: "pr-108",
      attribution: "direct_request",
      citations: [{ originalId: ingested.originalIds[0]! }],
    });
    assert.equal(decision.kind, "ActionProposed");
    assert.equal(events.length, 1);

    // 3. Conversation + foreground KV-Cache compilation with CaMeL taint
    const conv = agent.createConversation({ title: "Payments deploy triage" });
    agent.appendTurn({
      conversationId: conv.conversation_id,
      role: "user",
      content: "What needs my review before Tuesday?",
    });
    const compiled = agent.compileForeground({
      conversationId: conv.conversation_id,
      query: "idempotency key",
      currentUserMessage: "Should we approve PR #108?",
    });
    assert.equal(compiled.prompt.taintedByExternal, true);
    assert.equal(compiled.prompt.historyTurnCount, 1);

    // 4. Configurable MemoryToolset (`pay_search`, `pay_work`, `pay_stage`, `pay_watch`)
    const toolMap = new Map(agent.tools().map((t) => [t.name, t]));
    assert.ok(toolMap.has("pay_search"));
    assert.ok(toolMap.has("pay_work"));
    assert.ok(toolMap.has("pay_stage"));
    assert.ok(toolMap.has("pay_watch"));

    const workList = (await toolMap.get("pay_work")!.execute({ query: "PR #108" })) as {
      count: number;
    };
    assert.equal(workList.count, 1);

    const staged = (await toolMap.get("pay_stage")!.execute({
      title: "PR #108 Checklist",
      facets: {
        tables: [
          {
            title: "Checks",
            columns: [
              { key: "item", label: "Check" },
              { key: "status", label: "Status" },
            ],
            cells: [["Idempotency", "Pass"]],
          },
        ],
      },
      citations: [{ originalId: ingested.originalIds[0]! }],
    })) as { ok: boolean; payload: { facets: { tables: Array<{ rows: Array<Record<string, unknown>> }> } } };
    assert.equal(staged.ok, true);
    assert.deepEqual(staged.payload.facets.tables[0]!.rows, [{ item: "Idempotency", status: "Pass" }]);

    // Watch fails closed when host confirmation declines, succeeds when approved
    const declinedWatch = (await toolMap.get("pay_watch")!.execute({
      title: "Watch payments CI",
      condition: "Alert if nightly build fails",
    })) as { ok: boolean; confirmed: boolean };
    assert.equal(declinedWatch.ok, false);
    assert.equal(declinedWatch.confirmed, false);

    watchApproved = true;
    const approvedWatch = (await toolMap.get("pay_watch")!.execute({
      title: "Watch payments CI",
      condition: "Alert if nightly build fails",
      until: new Date(1_700_200_000_000).toISOString(),
    })) as { ok: boolean; confirmed: boolean; workId?: string };
    assert.equal(approvedWatch.ok, true);
    assert.equal(approvedWatch.confirmed, true);
    assert.ok(approvedWatch.workId);

    // Watch fails closed on cross-namespace or local_only sourceId under externalModel=true
    agent.memory.source({
      source_id: "secret-local-src",
      category: "workspace",
      domain: "repo:payments",
      collection_state: "active",
      access_tier: "local_only",
    });
    const localSrcWatch = (await toolMap.get("pay_watch")!.execute({
      title: "Watch local secret",
      condition: "Should block",
      sourceId: "secret-local-src",
      until: new Date(1_700_200_000_000).toISOString(),
    })) as { ok: boolean; confirmed: boolean };
    assert.equal(localSrcWatch.ok, false);

    // Direct standalone toolset without confirmWatch always fails closed
    const noConfirmTools = createProactiveToolset({ driver: agent.db.driver, namespace: "repo:payments" });
    const noConfirmWatch = (await noConfirmTools
      .find((t) => t.name === "loomer_watch")!
      .execute({ title: "Unauthorized watch", condition: "Never allowed" })) as { ok: boolean };
    assert.equal(noConfirmWatch.ok, false);
  } finally {
    agent.close();
    journal.close();
  }
});
