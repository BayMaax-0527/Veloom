import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
  createLoomerMemory,
  EvidenceScope,
  extractMemoryFacts,
  MemoryDb,
  type MemoryExtractContext,
} from "../src/memory/Index.js";
import { PRINCIPAL_ORIGIN_CLASS } from "../src/storage/Index.js";

const NOW = Date.parse("2026-12-30T10:00:00Z");

test("Security: correct_fact tool fails closed on cross-namespace, local_only, and restored facts, and forwards principal identity", (t: TestContext) => {
  const mem = createLoomerMemory({
    namespace: "tenant:acme",
    principal: { id: "lead@acme.example", displayName: "Acme Lead" },
    externalModel: true,
    toolPrefix: "sec",
    now: () => NOW,
  });
  t.after(() => mem.close());

  mem.source({
    source_id: "acme:full",
    category: "mail",
    domain: "tenant:acme",
    collection_state: "active",
    access_tier: "full",
    last_synced_at: NOW,
  });
  mem.source({
    source_id: "acme:vault",
    category: "capture",
    domain: "tenant:acme",
    collection_state: "active",
    access_tier: "local_only",
    last_synced_at: NOW,
  });
  mem.source({
    source_id: "acme:restored",
    category: "mail",
    domain: "tenant:acme",
    collection_state: "restored",
    access_tier: "full",
    last_synced_at: 0,
  });
  mem.source({
    source_id: "beta:full",
    category: "mail",
    domain: "tenant:beta",
    collection_state: "active",
    access_tier: "full",
    last_synced_at: NOW,
  });

  const acmeFullOrig = mem.db.ingest({
    source_id: "acme:full",
    domain: "tenant:acme",
    external_object: "m-1",
    version_stamp: "v1",
    origin_class: "direct",
    locator: "mail/1",
    raw_text: "Acme SLA is 30 minutes.",
    occurred_at: NOW - 1000,
    observed_at: NOW - 1000,
  });
  const acmeVaultOrig = mem.db.ingest({
    source_id: "acme:vault",
    domain: "tenant:acme",
    external_object: "v-1",
    version_stamp: "v1",
    origin_class: PRINCIPAL_ORIGIN_CLASS,
    locator: "vault/1",
    raw_text: "Internal board compensation note.",
    occurred_at: NOW - 1000,
    observed_at: NOW - 1000,
  });
  const betaOrig = mem.db.ingest({
    source_id: "beta:full",
    domain: "tenant:beta",
    external_object: "b-1",
    version_stamp: "v1",
    origin_class: "direct",
    locator: "beta/1",
    raw_text: "Beta pricing is $99/mo.",
    occurred_at: NOW - 1000,
    observed_at: NOW - 1000,
  });

  const acmeFullFact = mem.db.fact(
    {
      domain: "tenant:acme",
      fact_kind: "constraint",
      basis_kind: "evidence",
      topic_key: "acme_sla",
      narrative: "Acme SLA is 30 minutes.",
      valid_from: NOW - 1000,
      citations_json: JSON.stringify([{ originalId: acmeFullOrig }]),
    },
    NOW
  );
  const acmeVaultFact = mem.db.fact(
    {
      domain: "tenant:acme",
      fact_kind: "constraint",
      basis_kind: "evidence",
      topic_key: "board_comp",
      narrative: "Internal board compensation note.",
      valid_from: NOW - 1000,
      citations_json: JSON.stringify([{ originalId: acmeVaultOrig }]),
    },
    NOW
  );
  const betaFact = mem.db.fact(
    {
      domain: "tenant:beta",
      fact_kind: "constraint",
      basis_kind: "evidence",
      topic_key: "beta_price",
      narrative: "Beta pricing is $99/mo.",
      valid_from: NOW - 1000,
      citations_json: JSON.stringify([{ originalId: betaOrig }]),
    },
    NOW
  );

  // Also seed a fact backed by an unverified restored source
  const acmeRestoredFact = mem.db.fact(
    {
      domain: "tenant:acme",
      fact_kind: "event",
      basis_kind: "evidence",
      topic_key: "restored_note",
      narrative: "Archived external memo.",
      valid_from: NOW - 1000,
      citations_json: JSON.stringify([{ sourceId: "acme:restored" }]),
    },
    NOW
  );

  const extTools = mem.tools({ namespace: "tenant:acme", externalModel: true });
  const extCorrectTool = extTools.find((tool) => tool.name === "sec_correct_fact")!;

  // 1. Cross-namespace mutation MUST fail closed
  const crossNs = extCorrectTool.execute({
    factId: betaFact,
    narrative: "Hijacked Beta pricing!",
  }) as { ok: boolean; error?: string };
  assert.equal(crossNs.ok, false);
  assert.equal(mem.db.getFact(betaFact)?.recorded_until, null);

  // 2. local_only fact mutation under externalModel=true MUST fail closed
  const localBlocked = extCorrectTool.execute({
    factId: acmeVaultFact,
    narrative: "Leaked/mutated vault fact!",
  }) as { ok: boolean; error?: string };
  assert.equal(localBlocked.ok, false);
  assert.equal(mem.db.getFact(acmeVaultFact)?.recorded_until, null);

  // 3. Unverified restored fact mutation under externalModel=true MUST fail closed
  const restoredBlocked = extCorrectTool.execute({
    factId: acmeRestoredFact,
    narrative: "Mutated restored fact!",
  }) as { ok: boolean; error?: string };
  assert.equal(restoredBlocked.ok, false);
  assert.equal(mem.db.getFact(acmeRestoredFact)?.recorded_until, null);

  // 4. Same-namespace full fact succeeds and forwards principal actorId / actorName
  const okRes = extCorrectTool.execute({
    factId: acmeFullFact,
    narrative: "Acme SLA is 15 minutes per Lead.",
  }) as { ok: boolean; factId?: string };
  assert.equal(okRes.ok, true);
  assert.ok(okRes.factId);
  const newFactRow = mem.db.getFact(okRes.factId!)!;
  const cites = JSON.parse(newFactRow.citations_json) as Array<{ originalId?: string }>;
  const corrOrig = mem.db.getOriginal(cites[0]!.originalId!)!;
  assert.equal(corrOrig.actor_id, "lead@acme.example");
  assert.equal(corrOrig.actor_name, "Acme Lead");

  // 5. Explicit local-model tool (externalModel=false) can correct same-namespace local_only fact
  const localTools = mem.tools({ namespace: "tenant:acme", externalModel: false });
  const localCorrectTool = localTools.find((tool) => tool.name === "sec_correct_fact")!;
  const localAllowed = localCorrectTool.execute({
    factId: acmeVaultFact,
    narrative: "Updated local board compensation note.",
  }) as { ok: boolean; factId?: string };
  assert.equal(localAllowed.ok, true);
  assert.ok(localAllowed.factId);
});

test("Security: extractMemoryFacts bounds semantic quote repair strictly to 1-shot (no nested double-retry) and reports exact attempts", async (t: TestContext) => {
  const store = new MemoryDb(":memory:");
  t.after(() => store.close());

  store.source({
    source_id: "repo:1",
    category: "git",
    domain: "repo:sec",
    collection_state: "active",
    access_tier: "full",
    last_synced_at: NOW,
  });
  const oid = store.ingest({
    source_id: "repo:1",
    domain: "repo:sec",
    external_object: "c-1",
    version_stamp: "v1",
    origin_class: "direct",
    locator: "commit/1",
    raw_text: "TLS 1.3 minimum enforced on all gateways.",
    occurred_at: NOW,
    observed_at: NOW,
  });
  const orig = store.getOriginal(oid)!;
  const scope = new EvidenceScope("repo:sec", true);
  scope.markOriginalShown("O1", 0, orig, orig.raw_text);

  const ctx: MemoryExtractContext = {
    namespace: "repo:sec",
    now: NOW,
    originals: [orig],
    facts: [],
    evidenceScope: scope,
  };

  let inferCalls = 0;
  const res = await extractMemoryFacts(
    {
      now: NOW,
      namespace: "repo:sec",
      infer: async () => {
        inferCalls += 1;
        if (inferCalls === 1) {
          // Valid schema, fabricated quote -> triggers semantic 1-shot repair
          return JSON.stringify({
            memoryOps: [
              {
                op: "assert",
                factKind: "constraint",
                basisKind: "evidence",
                topicKey: "tls_min",
                narrative: "TLS 1.3 minimum is enforced.",
                citations: [{ originalId: "O1", quote: "FABRICATED QUOTE" }],
              },
            ],
          });
        }
        // Repair pass returns malformed JSON -> MUST NOT trigger a nested retry (must stop at 2 total calls!)
        return "NOT_VALID_JSON_AT_ALL";
      },
    },
    ctx,
    { originals: [{ id: "O1", text: orig.raw_text }] }
  );

  assert.equal(inferCalls, 2, "Semantic repair pass must never trigger a nested runSignature retry");
  assert.equal(res.attempts, 2, "Reported attempts must equal exact total LLM calls");
  assert.equal(res.repaired, false);
  assert.equal(res.memoryOps.length, 0);
  assert.equal(res.remainingFailures.length, 1);
  assert.ok(res.evidenceIssue);
});
