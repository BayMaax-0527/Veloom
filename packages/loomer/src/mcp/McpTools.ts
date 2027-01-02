import type { z } from "zod";
import type { ActionJournal, DeliveryReceipt, DeliveryStatus, MaterialResolver } from "../delivery/Index.js";
import { LoomError, type ModelPolicyHook } from "../ldce/Index.js";
import {
  commitMemoryOps,
  createLoomerMemory,
  EvidenceScope,
  type ExternalTaintEvent,
  type IngestEventInput,
  isVisible,
  type LoomerMemory,
  type LoomerMemoryConfig,
  type LoomerModelInput,
  type MemoryExtractContext,
  type MemoryOpWire,
  resolveShownOriginal,
  sourceVisible,
  validateMemoryOpEvidence,
} from "../memory/Index.js";
import {
  type FactRow,
  type Namespace,
  normalizeNamespace,
  type OriginalRow,
  type Principal,
  PRINCIPAL_ORIGIN_CLASS,
} from "../storage/Index.js";
import { extractWithInjectedModel } from "./McpModelExtractor.js";
import {
  createMcpDispatcher,
  formatMcpToolResult,
  type JsonRpcResponse,
  type McpJsonRpcDispatcher,
  type McpServerInfo,
  type McpServerSurface,
  type McpToolCallResult,
} from "./McpProtocol.js";
import {
  buildMcpToolDefinitions,
  commitVerifiedFactsArgsSchema,
  compileContextArgsSchema,
  correctFactArgsSchema,
  deliveryStatusArgsSchema,
  formatZodValidationIssues,
  ingestArgsSchema,
  normalizeMcpPrincipal,
  parseMcpTimestamp,
  readOriginalArgsSchema,
  searchArgsSchema,
} from "./McpToolSchemas.js";

export const DEFAULT_MCP_SERVER_INFO: McpServerInfo = Object.freeze({
  name: "@loomer/core-mcp",
  version: "0.1.0",
});

export interface LoomerMcpServerOptions {
  readonly memory?: LoomerMemory;
  readonly memoryConfig?: LoomerMemoryConfig;
  readonly model?: LoomerModelInput;
  readonly modelPolicyHook?: ModelPolicyHook;
  readonly role?: string;
  readonly rules?: string;
  readonly onExternalTainted?: (event: ExternalTaintEvent) => void;
  readonly hasModelDriver?: boolean;
  readonly namespace?: Namespace;
  readonly allowedNamespaces?: readonly Namespace[];
  readonly principal?: Principal | string;
  /** Defaults strictly to `false` (`externalModel = true`), physically blocking `local_only` records. */
  readonly allowLocalOnly?: boolean;
  /** Defaults strictly to `false`: untrusted external MCP callers cannot forge `originClass: "owner"` or `principalTurnText`. */
  readonly allowPrincipalIngest?: boolean;
  readonly actionJournal?: ActionJournal;
  /** @deprecated Kept for backward compatibility; read-only delivery status never invokes material resolvers. */
  readonly materialResolver?: MaterialResolver;
  readonly serverInfo?: McpServerInfo;
  readonly instructions?: string;
  readonly now?: () => number;
}

export interface McpToolExecutionOutcome {
  readonly ok: boolean;
  readonly statusCode: number;
  readonly payload: Record<string, unknown>;
}

export interface LoomerMcpServer extends McpServerSurface {
  readonly memory: LoomerMemory;
  readonly namespace: Namespace;
  readonly principal?: Principal;
  readonly allowLocalOnly: boolean;
  readonly externalModel: boolean;
  readonly hasDeliveryStatus: boolean;
  readonly dispatcher: McpJsonRpcDispatcher;

  ingest(args: Record<string, unknown>): Promise<McpToolExecutionOutcome>;
  commitVerifiedFacts(args: Record<string, unknown>): McpToolExecutionOutcome;
  search(args: Record<string, unknown>): McpToolExecutionOutcome;
  compileContext(args: Record<string, unknown>): McpToolExecutionOutcome;
  readOriginal(args: Record<string, unknown>): McpToolExecutionOutcome;
  correctFact(args: Record<string, unknown>): McpToolExecutionOutcome;
  deliveryStatus(args: Record<string, unknown>): McpToolExecutionOutcome;
  handleJsonRpc(payload: unknown): Promise<JsonRpcResponse | null>;
  close(): void;
}

const validationError = (err: z.ZodError): McpToolExecutionOutcome => ({
  ok: false,
  statusCode: 400,
  payload: { ok: false, error: `Invalid parameters: ${formatZodValidationIssues(err)}` },
});

const errorOutcome = (
  message: string,
  statusCode = 400,
  extra?: Record<string, unknown>
): McpToolExecutionOutcome => ({
  ok: false,
  statusCode,
  payload: { ok: false, error: message, ...extra },
});

const okOutcome = (payload: Record<string, unknown>): McpToolExecutionOutcome => ({
  ok: true,
  statusCode: 200,
  payload,
});

/**
 * Create a privacy-first `@loomer/core/mcp` server backed by `LoomerMemory` (and optional `ActionJournal`).
 * Defaults strictly to `externalModel: true` (`allowLocalOnly: false`), physically blocking
 * `access_tier = 'local_only'` facts and originals unless `allowLocalOnly: true` is explicitly passed.
 */
export function createLoomerMcpServer(options: LoomerMcpServerOptions = {}): LoomerMcpServer {
  const allowLocalOnly = options.allowLocalOnly === true;
  const allowPrincipalIngest = options.allowPrincipalIngest === true;
  const externalModel = !allowLocalOnly;
  const nowFn = options.now ?? (() => Date.now());
  const ownsMemory = !options.memory;

  const effectiveModelPolicyHook = options.modelPolicyHook ?? options.memoryConfig?.modelPolicyHook;
  const effectiveRole = options.role ?? options.memoryConfig?.role;
  const effectiveRules = options.rules ?? options.memoryConfig?.rules;
  const effectiveOnExternalTainted = options.onExternalTainted ?? options.memoryConfig?.onExternalTainted;

  const memory =
    options.memory ??
    createLoomerMemory({
      ...options.memoryConfig,
      ...(options.namespace !== undefined ? { namespace: options.namespace } : {}),
      ...(options.principal !== undefined ? { principal: options.principal } : {}),
      ...(options.model !== undefined ? { model: options.model } : {}),
      ...(effectiveModelPolicyHook !== undefined ? { modelPolicyHook: effectiveModelPolicyHook } : {}),
      ...(effectiveRole !== undefined ? { role: effectiveRole } : {}),
      ...(effectiveRules !== undefined ? { rules: effectiveRules } : {}),
      ...(effectiveOnExternalTainted !== undefined ? { onExternalTainted: effectiveOnExternalTainted } : {}),
      externalModel,
      now: nowFn,
    });

  const defaultNamespace = normalizeNamespace(options.namespace ?? memory.namespace);
  const allowedNamespaces = options.allowedNamespaces?.length
    ? new Set(options.allowedNamespaces.map((ns) => normalizeNamespace(ns)))
    : undefined;
  if (allowedNamespaces && !allowedNamespaces.has(defaultNamespace)) {
    throw new LoomError(
      "INVALID_INPUT",
      `Default namespace "${defaultNamespace}" is not in allowedNamespaces`
    );
  }

  const principal = normalizeMcpPrincipal(options.principal) ?? memory.principal;
  const serverInfo = options.serverInfo ?? DEFAULT_MCP_SERVER_INFO;
  const useInjectedExtractor = !ownsMemory && Boolean(options.model);
  const hasModelDriver =
    Boolean(options.model) ||
    (ownsMemory && Boolean(options.memoryConfig?.model)) ||
    options.hasModelDriver === true;
  const actionJournal = options.actionJournal;

  const resolveValidatedNamespace = (raw?: string): Namespace => {
    let ns: Namespace;
    try {
      ns = raw === undefined ? defaultNamespace : normalizeNamespace(raw);
    } catch (err) {
      throw new LoomError("INVALID_INPUT", err instanceof Error ? err.message : "Invalid namespace");
    }
    if (allowedNamespaces && !allowedNamespaces.has(ns)) {
      throw new LoomError("INVALID_INPUT", `Namespace "${ns}" is not permitted by this MCP server`);
    }
    return ns;
  };

  const executeIngest = async (rawArgs: Record<string, unknown>): Promise<McpToolExecutionOutcome> => {
    const parsed = ingestArgsSchema.safeParse(rawArgs);
    if (!parsed.success) return validationError(parsed.error);

    if (!allowPrincipalIngest && parsed.data.principalTurnText !== undefined) {
      return errorOutcome(
        'Supplying "principalTurnText" is disabled unless allowPrincipalIngest is explicitly enabled on the MCP server',
        403
      );
    }

    let ns: Namespace;
    const events: IngestEventInput[] = [];
    try {
      ns = resolveValidatedNamespace(parsed.data.namespace);
      for (const item of parsed.data.events) {
        if (!allowPrincipalIngest && item.originClass === PRINCIPAL_ORIGIN_CLASS) {
          return errorOutcome(
            'Ingesting originClass "owner" is disabled unless allowPrincipalIngest is explicitly enabled on the MCP server',
            403
          );
        }
        const existingSource = memory.db.getSource(item.sourceId);
        if (existingSource) {
          if (
            !sourceVisible(existingSource, { domain: ns, external: externalModel }) ||
            existingSource.collection_state !== "active"
          ) {
            return errorOutcome(
              `Source "${item.sourceId}" is unavailable or blocked by namespace/privacy scope`,
              403
            );
          }
        } else if (externalModel && item.accessTier === "local_only") {
          return errorOutcome('Cannot create a "local_only" source when externalModel is enabled', 403);
        }

        const isPrincipalOrigin = item.originClass === PRINCIPAL_ORIGIN_CLASS;
        events.push({
          sourceId: item.sourceId,
          category: item.category,
          namespace: ns,
          accessTier: item.accessTier,
          projectScopeId: item.projectScopeId,
          externalObject: item.externalObject,
          versionStamp: item.versionStamp,
          originClass: item.originClass,
          channelKind: item.channelKind,
          actorId: item.actorId ?? (isPrincipalOrigin ? principal?.id : undefined),
          actorName: item.actorName ?? (isPrincipalOrigin ? principal?.displayName : undefined),
          recipientScope: item.recipientScope,
          threadKey: item.threadKey,
          title: item.title,
          locator: item.locator,
          text: item.text,
          metadata: item.metadata,
          occurredAt: parseMcpTimestamp(item.occurredAt, "occurredAt"),
          observedAt: parseMcpTimestamp(item.observedAt, "observedAt"),
        });
      }
    } catch (err) {
      return errorOutcome(err instanceof Error ? err.message : String(err), 400);
    }

    const batch = memory.ingest(events);
    if (!hasModelDriver || parsed.data.extract === false) {
      return okOutcome({
        ok: true,
        mode: "stored_only",
        namespace: ns,
        externalModel,
        originalIds: batch.originalIds,
        addedCount: batch.addedCount,
        gaps: batch.gaps,
        nextStep:
          "Originals stored without server-side LLM extraction. Call loomer_commit_verified_facts with originalIds and verbatim-quoted memoryOps to verify and commit bi-temporal facts.",
      });
    }

    try {
      const extraction = useInjectedExtractor
        ? await extractWithInjectedModel({
            memory,
            ns,
            externalModel,
            originalIds: batch.originalIds,
            model: options.model!,
            modelPolicyHook: effectiveModelPolicyHook,
            role: effectiveRole,
            rules: effectiveRules,
            onExternalTainted: effectiveOnExternalTainted,
            principal,
            now: nowFn(),
            principalTurnText: parsed.data.principalTurnText,
          })
        : await memory
            .extractFacts({
              namespace: ns,
              originalIds: batch.originalIds,
              externalModel,
              principalTurnText: parsed.data.principalTurnText,
            })
            .then((res) => ({
              namespace: res.namespace,
              processedOriginalIds: res.processedOriginalIds,
              committedFactIds: res.commit.committedFactIds,
              withdrawnFactIds: res.commit.withdrawnFactIds,
              skippedCount: res.commit.skippedCount,
              repaired: res.repaired,
              attempts: res.attempts,
              remainingFailures: res.remainingFailures,
              ...(res.evidenceIssue ? { evidenceIssue: res.evidenceIssue } : {}),
            }));

      return okOutcome({
        ok: true,
        mode: "extracted",
        namespace: ns,
        externalModel,
        originalIds: batch.originalIds,
        addedCount: batch.addedCount,
        gaps: batch.gaps,
        extraction,
      });
    } catch (err) {
      if (err instanceof LoomError && err.code === "MODEL_NOT_ALLOWED") {
        return errorOutcome(err.message, 403, { code: err.code });
      }
      throw err;
    }
  };

  const executeCommitVerifiedFacts = (rawArgs: Record<string, unknown>): McpToolExecutionOutcome => {
    const parsed = commitVerifiedFactsArgsSchema.safeParse(rawArgs);
    if (!parsed.success) return validationError(parsed.error);

    let ns: Namespace;
    try {
      ns = resolveValidatedNamespace(parsed.data.namespace);
    } catch (err) {
      return errorOutcome(err instanceof Error ? err.message : String(err), 400);
    }

    const currentNow = nowFn();
    const originals: OriginalRow[] = [];
    const originalRefById = new Map<string, string>();
    const scopeLedger = new EvidenceScope(ns, externalModel, { locale: memory.locale });

    for (const oid of parsed.data.originalIds) {
      const orig = memory.db.getOriginal(oid);
      if (
        !orig ||
        orig.domain !== ns ||
        !isVisible(memory.db.driver, JSON.stringify([{ originalId: orig.original_id }]), {
          domain: ns,
          external: externalModel,
          knownAt: currentNow,
        })
      ) {
        return errorOutcome(`Original "${oid}" is unavailable or blocked by namespace/privacy scope`, 403);
      }
      if (!originalRefById.has(orig.original_id)) {
        const ref = `O${originals.length + 1}`;
        originalRefById.set(orig.original_id, ref);
        scopeLedger.markOriginalShown(ref, originals.length, orig, orig.raw_text);
        originals.push(orig);
      }
    }

    const facts: FactRow[] = [];
    const factRefById = new Map<string, string>();
    const registerFactById = (factId: string): string | null => {
      const existingRef = factRefById.get(factId);
      if (existingRef) return existingRef;
      const fact = memory.db.getFact(factId);
      if (
        !fact ||
        fact.domain !== ns ||
        fact.recorded_until !== null ||
        !isVisible(memory.db.driver, fact.citations_json, {
          domain: ns,
          external: externalModel,
          knownAt: currentNow,
        })
      ) {
        return null;
      }
      const ref = `F${facts.length + 1}`;
      factRefById.set(fact.fact_id, ref);
      scopeLedger.markFactShown(ref, facts.length, fact);
      facts.push(fact);
      return ref;
    };

    for (const fid of parsed.data.previousFactIds ?? []) {
      if (!registerFactById(fid)) {
        return errorOutcome(`Fact "${fid}" is unavailable or blocked by namespace/privacy scope`, 403);
      }
    }

    const normalizedOps: MemoryOpWire[] = [];
    for (const op of parsed.data.memoryOps) {
      let normalizedPrev = op.previousFactId;
      if (normalizedPrev && !/^F\d+$/.test(normalizedPrev)) {
        const mappedRef = registerFactById(normalizedPrev);
        if (!mappedRef) {
          return errorOutcome(
            `Referenced previousFactId "${normalizedPrev}" is unavailable or blocked by namespace/privacy scope`,
            403
          );
        }
        normalizedPrev = mappedRef;
      }
      normalizedOps.push({
        ...op,
        previousFactId: normalizedPrev,
        citations: op.citations.map((c) => ({
          ...c,
          originalId: originalRefById.get(c.originalId) ?? c.originalId,
        })),
      });
    }

    const ctx: MemoryExtractContext = {
      namespace: ns,
      now: currentNow,
      originals,
      facts,
      shownOriginals: originals.length,
      shownFacts: facts.length,
      evidenceScope: scopeLedger,
      locale: memory.locale,
      domainPreset: memory.domainPreset,
    };

    const verifiedOps: MemoryOpWire[] = [];
    const rejectedOps: Array<{ index: number; topicKey: string; reason: string }> = [];

    for (let i = 0; i < normalizedOps.length; i += 1) {
      const op = normalizedOps[i]!;
      if (op.citations.length === 0) {
        rejectedOps.push({
          index: i,
          topicKey: op.topicKey,
          reason: "At least one verbatim citation is required",
        });
        continue;
      }
      let quoteError: string | undefined;
      for (const cite of op.citations) {
        const orig = resolveShownOriginal(ctx, cite.originalId);
        const trimmedQuote = cite.quote?.trim();
        if (!orig) quoteError = `Cited original "${cite.originalId}" is not in authorized originalIds`;
        else if (!trimmedQuote)
          quoteError = `Citation for "${cite.originalId}" requires a non-empty verbatim quote`;
        else if (!scopeLedger.isQuoteInShownOriginal(cite.originalId, orig, trimmedQuote)) {
          quoteError = `Verbatim quote does not match stored original "${cite.originalId}"`;
        }
        if (quoteError) break;
      }
      const errMsg = quoteError ?? validateMemoryOpEvidence(ctx, op);
      if (errMsg) rejectedOps.push({ index: i, topicKey: op.topicKey, reason: errMsg });
      else verifiedOps.push(op);
    }

    if (verifiedOps.length === 0) {
      return errorOutcome("All proposed memoryOps failed verbatim quote or evidence verification", 422, {
        namespace: ns,
        externalModel,
        committedFactIds: [],
        withdrawnFactIds: [],
        skippedCount: rejectedOps.length,
        rejectedOps,
      });
    }

    const commit = memory.db.tx(() => {
      const res = commitMemoryOps(memory.db, ctx, verifiedOps);
      if (
        parsed.data.markProcessed !== false &&
        (res.committedFactIds.length > 0 || res.withdrawnFactIds.length > 0)
      ) {
        const markStmt = memory.db.driver.prepare(
          "UPDATE originals SET ingest_status='processed' WHERE original_id=? AND ingest_status='pending'"
        );
        for (const orig of originals) markStmt.run(orig.original_id);
      }
      return res;
    });

    return okOutcome({
      ok: true,
      namespace: ns,
      externalModel,
      committedFactIds: commit.committedFactIds,
      withdrawnFactIds: commit.withdrawnFactIds,
      skippedCount: commit.skippedCount + rejectedOps.length,
      rejectedOps,
      notices: commit.notices,
      ...(commit.evidenceIssue ? { evidenceIssue: commit.evidenceIssue } : {}),
    });
  };

  const executeSearch = (rawArgs: Record<string, unknown>): McpToolExecutionOutcome => {
    const parsed = searchArgsSchema.safeParse(rawArgs);
    if (!parsed.success) return validationError(parsed.error);
    try {
      const ns = resolveValidatedNamespace(parsed.data.namespace);
      const res = memory.search(parsed.data.query, {
        domain: ns,
        namespace: ns,
        external: externalModel,
        externalModel,
        limit: parsed.data.limit ?? 12,
        includeRelated: parsed.data.includeRelated ?? true,
        history: parsed.data.history,
        sourceIds: parsed.data.sourceIds,
        projectId: parsed.data.projectId,
        at: parseMcpTimestamp(parsed.data.atIso, "atIso"),
        knownAt: parseMcpTimestamp(parsed.data.knownAtIso, "knownAtIso"),
      });
      return okOutcome({
        ok: true,
        namespace: ns,
        externalModel,
        hits: res.hits,
        truncated: res.truncated,
        structured: res.structured,
        detail: res.detail,
        ...(res.coverage ? { coverage: res.coverage } : {}),
        ...(res.overview ? { overview: res.overview } : {}),
        ...(res.error ? { warning: res.error } : {}),
      });
    } catch (err) {
      return errorOutcome(err instanceof Error ? err.message : String(err), 400);
    }
  };

  const executeCompileContext = (rawArgs: Record<string, unknown>): McpToolExecutionOutcome => {
    const parsed = compileContextArgsSchema.safeParse(rawArgs);
    if (!parsed.success) return validationError(parsed.error);
    try {
      const ns = resolveValidatedNamespace(parsed.data.namespace);
      const compiled = memory.compileContext(parsed.data.query, {
        namespace: ns,
        externalModel,
        targets: parsed.data.targets,
        sourceIds: parsed.data.sourceIds,
        projectId: parsed.data.projectId,
        limit: parsed.data.limit ?? 16,
        maxFactChars: parsed.data.maxFactChars,
        maxOriginalChars: parsed.data.maxOriginalChars,
        includeRelated: parsed.data.includeRelated ?? true,
        at: parseMcpTimestamp(parsed.data.atIso, "atIso"),
        knownAt: parseMcpTimestamp(parsed.data.knownAtIso, "knownAtIso"),
        locale: parsed.data.locale,
      });
      return okOutcome({
        ok: true,
        namespace: ns,
        externalModel,
        tainted: compiled.taintedByExternal,
        taintedByExternal: compiled.taintedByExternal,
        factCount: compiled.facts.length,
        originalCount: compiled.originals.length,
        facts: compiled.facts.map((fact) => ({
          factId: fact.fact_id,
          factKind: fact.fact_kind,
          basisKind: fact.basis_kind,
          topicKey: fact.topic_key,
          scopeTarget: fact.scope_target,
          supersessionKey: fact.supersession_key,
          narrative: fact.narrative,
          validFrom: new Date(fact.valid_from).toISOString(),
          invalidAt: fact.invalid_at === null ? null : new Date(fact.invalid_at).toISOString(),
        })),
        originals: compiled.originals.map((item) => ({
          ref: item.ref,
          originalId: item.original.original_id,
          sourceId: item.original.source_id,
          title: item.original.title,
          actorName: item.original.actor_name,
          originClass: item.original.origin_class,
          excerpt: item.excerpt ?? item.original.raw_text,
        })),
        coverage: compiled.coverage,
        blocks: compiled.blocks,
        promptText: compiled.promptText,
      });
    } catch (err) {
      return errorOutcome(err instanceof Error ? err.message : String(err), 400);
    }
  };

  const executeReadOriginal = (rawArgs: Record<string, unknown>): McpToolExecutionOutcome => {
    const parsed = readOriginalArgsSchema.safeParse(rawArgs);
    if (!parsed.success) return validationError(parsed.error);
    let ns: Namespace;
    try {
      ns = resolveValidatedNamespace(parsed.data.namespace);
    } catch (err) {
      return errorOutcome(err instanceof Error ? err.message : String(err), 400);
    }
    const orig = memory.db.getOriginal(parsed.data.originalId);
    if (
      !orig ||
      orig.domain !== ns ||
      !isVisible(memory.db.driver, JSON.stringify([{ originalId: orig.original_id }]), {
        domain: ns,
        external: externalModel,
        knownAt: nowFn(),
      })
    ) {
      return errorOutcome("Original not found or blocked by namespace/privacy scope", 404, { found: false });
    }
    const offset = parsed.data.offset ?? 0;
    const maxChars = parsed.data.maxChars ?? 4000;
    return okOutcome({
      ok: true,
      found: true,
      namespace: ns,
      externalModel,
      originalId: orig.original_id,
      sourceId: orig.source_id,
      title: orig.title,
      actorName: orig.actor_name,
      originClass: orig.origin_class,
      occurredAt: new Date(orig.occurred_at).toISOString(),
      offset,
      totalLength: orig.raw_text.length,
      hasMore: offset + maxChars < orig.raw_text.length,
      text: orig.raw_text.slice(offset, offset + maxChars),
    });
  };

  const executeCorrectFact = (rawArgs: Record<string, unknown>): McpToolExecutionOutcome => {
    if (!allowPrincipalIngest) {
      return errorOutcome(
        'Calling "loomer_correct_fact" is disabled unless allowPrincipalIngest is explicitly enabled on the MCP server',
        403
      );
    }
    const parsed = correctFactArgsSchema.safeParse(rawArgs);
    if (!parsed.success) return validationError(parsed.error);
    let ns: Namespace;
    let validFrom: number | undefined;
    try {
      ns = resolveValidatedNamespace(parsed.data.namespace);
      validFrom = parseMcpTimestamp(parsed.data.validFromIso, "validFromIso");
    } catch (err) {
      return errorOutcome(err instanceof Error ? err.message : String(err), 400);
    }
    const target = memory.db.getFact(parsed.data.factId);
    if (
      !target ||
      target.recorded_until !== null ||
      target.domain !== ns ||
      !isVisible(memory.db.driver, target.citations_json, {
        domain: ns,
        external: externalModel,
        knownAt: nowFn(),
      })
    ) {
      return errorOutcome("Fact not found or blocked by namespace/privacy scope", 403);
    }
    const newFactId = memory.db.correct(parsed.data.factId, parsed.data.narrative, validFrom, nowFn(), {
      title: parsed.data.title,
      actorId: principal?.id,
      actorName: principal?.displayName,
    });
    return okOutcome({
      ok: true,
      namespace: ns,
      externalModel,
      previousFactId: parsed.data.factId,
      factId: newFactId,
    });
  };

  const executeDeliveryStatus = (rawArgs: Record<string, unknown>): McpToolExecutionOutcome => {
    if (!actionJournal) return errorOutcome("ActionJournal is not attached to this MCP server", 404);
    const parsed = deliveryStatusArgsSchema.safeParse(rawArgs);
    if (!parsed.success) return validationError(parsed.error);
    let requestedNs: Namespace | undefined;
    try {
      if (parsed.data.namespace !== undefined) {
        requestedNs = resolveValidatedNamespace(parsed.data.namespace);
      }
    } catch (err) {
      return errorOutcome(err instanceof Error ? err.message : String(err), 400);
    }
    let filtered: DeliveryReceipt[] = actionJournal.listReceipts({
      namespace: requestedNs,
      allowedNamespaces,
    });
    if (parsed.data.ticket) filtered = filtered.filter((item) => item.ticket === parsed.data.ticket);
    if (parsed.data.status) {
      const targetStatus: DeliveryStatus = parsed.data.status;
      filtered = filtered.filter((item) => item.status === targetStatus);
    }
    return okOutcome({
      ok: true,
      totalMatched: filtered.length,
      receipts: filtered.slice(0, parsed.data.limit ?? 20),
    });
  };

  const toolDefinitions = buildMcpToolDefinitions(Boolean(actionJournal)).filter(
    (tool) => allowPrincipalIngest || tool.name !== "loomer_correct_fact"
  );
  const toolHandlers = new Map<
    string,
    (args: Record<string, unknown>) => Promise<McpToolExecutionOutcome> | McpToolExecutionOutcome
  >([
    ["loomer_ingest", executeIngest],
    ["loomer_commit_verified_facts", executeCommitVerifiedFacts],
    ["loomer_search", executeSearch],
    ["loomer_compile_context", executeCompileContext],
    ["loomer_read_original", executeReadOriginal],
    ...(allowPrincipalIngest ? ([["loomer_correct_fact", executeCorrectFact]] as const) : []),
    ...(actionJournal ? ([["loomer_delivery_status", executeDeliveryStatus]] as const) : []),
  ]);

  const surface: McpServerSurface = {
    serverInfo,
    instructions:
      options.instructions ??
      (externalModel
        ? "Loomer evidence memory MCP server (externalModel=true: local_only records are physically hidden)."
        : "Loomer evidence memory MCP server (allowLocalOnly=true: local_only records enabled for trusted local model)."),
    listTools: () => toolDefinitions.map((tool) => ({ ...tool })),
    hasTool: (name: string) => toolHandlers.has(name),
    async callTool(name: string, args: Record<string, unknown> = {}): Promise<McpToolCallResult> {
      const handler = toolHandlers.get(name);
      if (!handler)
        return formatMcpToolResult({ ok: false, error: `Unknown tool: ${name}` }, { isError: true });
      const outcome = await handler(args);
      return formatMcpToolResult(outcome.payload, { isError: !outcome.ok });
    },
  };

  const dispatcher = createMcpDispatcher(surface);
  return {
    ...surface,
    memory,
    namespace: defaultNamespace,
    principal,
    allowLocalOnly,
    externalModel,
    hasDeliveryStatus: Boolean(actionJournal),
    dispatcher,
    ingest: executeIngest,
    commitVerifiedFacts: executeCommitVerifiedFacts,
    search: executeSearch,
    compileContext: executeCompileContext,
    readOriginal: executeReadOriginal,
    correctFact: executeCorrectFact,
    deliveryStatus: executeDeliveryStatus,
    handleJsonRpc: (payload: unknown) => dispatcher.handlePayload(payload),
    close: () => {
      if (ownsMemory) memory.close();
    },
  };
}
