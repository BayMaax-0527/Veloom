import {
  DEFAULT_DOMAIN_PRESET,
  DEFAULT_LOCALE,
  type ModelPolicyHook,
  type ModelResponse,
  type Request,
  type SignatureIO,
} from "../ldce/Index.js";
import {
  commitMemoryOps,
  EvidenceScope,
  type ExternalTaintEvent,
  extractMemoryFacts,
  isVisible,
  type LoomerMemory,
  type LoomerModelInput,
  type MemoryCandidateKey,
  type MemoryExtractContext,
} from "../memory/Index.js";
import {
  type FactRow,
  type Namespace,
  type OriginalRow,
  type Principal,
  PRINCIPAL_BASIS_KIND,
} from "../storage/Index.js";

function toInferFn(model: LoomerModelInput): (request: Request) => Promise<string | ModelResponse> {
  return typeof model === "function" ? model : (request) => model.infer(request);
}

/**
 * Run privacy-filtered verbatim-verified fact extraction against an explicitly injected
 * `ModelDriver` / infer callback when the underlying `LoomerMemory` was created without one.
 */
export async function extractWithInjectedModel(opts: {
  memory: LoomerMemory;
  ns: Namespace;
  externalModel: boolean;
  originalIds: readonly string[];
  model: LoomerModelInput;
  modelPolicyHook?: ModelPolicyHook;
  role?: string;
  rules?: string;
  onExternalTainted?: (event: ExternalTaintEvent) => void;
  principal?: Principal;
  now: number;
  principalTurnText?: string;
}) {
  const {
    memory,
    ns,
    externalModel,
    originalIds,
    model,
    modelPolicyHook,
    role,
    rules,
    onExternalTainted,
    principal,
    now,
    principalTurnText,
  } = opts;
  const rawOriginals = memory.db.driver
    .prepare(
      "SELECT * FROM originals WHERE domain=? AND original_id IN (SELECT value FROM json_each(?)) ORDER BY observed_at ASC"
    )
    .all<OriginalRow>(ns, JSON.stringify(originalIds));

  const visibleOriginals = rawOriginals.filter((orig) =>
    isVisible(memory.db.driver, JSON.stringify([{ originalId: orig.original_id }]), {
      domain: ns,
      external: externalModel,
      knownAt: now,
    })
  );

  if (visibleOriginals.length === 0) {
    return {
      namespace: ns,
      processedOriginalIds: [] as string[],
      committedFactIds: [] as string[],
      withdrawnFactIds: [] as string[],
      skippedCount: 0,
      repaired: false,
      attempts: 0,
      remainingFailures: [],
    };
  }

  const activeFacts = memory.db.driver
    .prepare(
      `SELECT * FROM narrative_facts
       WHERE domain=? AND recorded_until IS NULL AND created_at<=?
         AND valid_from<=? AND (invalid_at IS NULL OR invalid_at>?)
       ORDER BY (basis_kind=?) DESC, created_at DESC LIMIT 32`
    )
    .all<FactRow>(ns, now, now, now, PRINCIPAL_BASIS_KIND)
    .filter((fact) =>
      isVisible(memory.db.driver, fact.citations_json, {
        domain: ns,
        external: externalModel,
        knownAt: now,
      })
    );

  const locale = memory.locale ?? DEFAULT_LOCALE;
  const domainPreset = memory.domainPreset ?? DEFAULT_DOMAIN_PRESET;
  const evidenceScope = new EvidenceScope(ns, externalModel, { locale, onExternalTainted });
  const shownText: string[][] = [];
  const originalsPayload = visibleOriginals.map((orig, idx) => {
    const ref = `O${idx + 1}`;
    const snippet = orig.raw_text.slice(0, 4000);
    evidenceScope.markOriginalShown(ref, idx, orig, snippet);
    shownText.push([snippet]);
    return {
      id: ref,
      originClass: orig.origin_class,
      actor: orig.actor_name || orig.actor_id,
      title: orig.title,
      at: new Date(orig.occurred_at).toISOString(),
      text: snippet,
    };
  });

  const candidateKeys: MemoryCandidateKey[] = [];
  const factsPayload = activeFacts.map((fact, idx) => {
    const ref = `F${idx + 1}`;
    evidenceScope.markFactShown(ref, idx, fact);
    if (fact.supersession_key || fact.basis_kind === PRINCIPAL_BASIS_KIND) {
      candidateKeys.push({
        factId: ref,
        topicKey: fact.topic_key,
        supersessionKey: fact.supersession_key,
        scopeTarget: fact.scope_target,
        hasOwnerCorrection: Boolean(fact.correction_note) || fact.basis_kind === PRINCIPAL_BASIS_KIND,
      });
    }
    return {
      id: ref,
      kind: fact.fact_kind,
      basis: fact.basis_kind,
      topic: fact.topic_key,
      target: fact.scope_target,
      supersessionKey: fact.supersession_key,
      hasOwnerCorrection: Boolean(fact.correction_note) || fact.basis_kind === PRINCIPAL_BASIS_KIND,
      text: fact.narrative,
      from: new Date(fact.valid_from).toISOString(),
    };
  });

  const extractCtx: MemoryExtractContext = {
    namespace: ns,
    now,
    originals: visibleOriginals,
    facts: activeFacts,
    shownOriginals: visibleOriginals.length,
    shownFacts: activeFacts.length,
    shownText,
    evidenceScope,
    candidateKeys,
    principalTurnText,
    locale,
    domainPreset,
  };

  const io: SignatureIO = {
    now,
    principal: principal?.displayName ?? principal?.id,
    namespace: ns,
    role,
    rules,
    locale,
    domainPreset,
    modelPolicyHook,
    infer: toInferFn(model),
  };

  const extracted = await extractMemoryFacts(
    io,
    extractCtx,
    {
      namespace: ns,
      originals: originalsPayload,
      facts: factsPayload,
      ...(candidateKeys.length > 0 ? { candidateKeys } : {}),
    },
    { candidateKeys }
  );

  const commit = memory.db.tx(() => {
    const res = commitMemoryOps(memory.db, extractCtx, extracted.memoryOps);
    const markStmt = memory.db.driver.prepare(
      "UPDATE originals SET ingest_status='processed' WHERE original_id=? AND ingest_status='pending'"
    );
    for (const orig of visibleOriginals) markStmt.run(orig.original_id);
    return res;
  });

  return {
    namespace: ns,
    processedOriginalIds: visibleOriginals.map((o) => o.original_id),
    committedFactIds: commit.committedFactIds,
    withdrawnFactIds: commit.withdrawnFactIds,
    skippedCount: commit.skippedCount,
    repaired: extracted.repaired,
    attempts: extracted.attempts,
    remainingFailures: extracted.remainingFailures,
    ...(extracted.evidenceIssue || commit.evidenceIssue
      ? { evidenceIssue: extracted.evidenceIssue ?? commit.evidenceIssue }
      : {}),
  };
}
