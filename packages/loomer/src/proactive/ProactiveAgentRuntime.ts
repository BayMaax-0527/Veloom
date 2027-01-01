import { ActionJournal, type ActionJournalOptions } from "../delivery/Index.js";
import {
  DEFAULT_DOMAIN_PRESET,
  DEFAULT_LOCALE,
  type DomainPresetId,
  getDomainPreset,
  type LocaleCode,
  type ModelPolicyHook,
} from "../ldce/Index.js";
import {
  type CompileContextOptions,
  type CompiledMemoryContext,
  type ConsolidationOptions,
  createLoomerMemory,
  type ExternalTaintEvent,
  type ExtractFactsOptions,
  type ExtractFactsResult,
  type IngestBatchResult,
  type IngestEventInput,
  type LoomerMemory,
  type LoomerModelInput,
  type MemoryBackup,
  type MemoryBackupFormat,
  type MemoryDb,
  type NamespaceConsolidationResult,
} from "../memory/Index.js";
import {
  DEFAULT_NAMESPACE,
  type Namespace,
  normalizeNamespace,
  type Principal,
} from "../storage/MemoryPrimitives.js";
import type {
  FileDisposalPort,
  StorageExtensionPort,
  SyncSqliteDriver,
} from "../storage/SyncSqliteDriver.js";
import {
  type AirGapResearchOutcome,
  AirGapResearchRunner,
  type ResearchFirewallOptions,
  type ResearchRequest,
  type ResearchSearchPort,
  type ResearchTarget,
  TemporaryResearchCache,
} from "./AirGapResearch.js";
import {
  type CompiledForegroundContext,
  compileForegroundContext,
  type HistoryTurnInput,
} from "./ContextCompiler.js";
import {
  createDeliverableFacetRegistry,
  type DeliverableFacet,
  type DeliverableFacetRegistry,
} from "./DeliverableFacetRegistry.js";
import {
  createProactiveToolset,
  type ProactiveToolSpec,
  type StagedDeliverableRecord,
  type WatchProposal,
} from "./MemoryToolset.js";
import {
  type DismissRecordResult,
  type FileMtimeQuery,
  type QuietHoursConfig,
  TriageAndAttentionEngine,
  type TriageCandidateInput,
} from "./TriageAndAttentionEngine.js";
import {
  appendConversationTurn,
  type ConversationRow,
  type ConversationTurnRow,
  createConversation,
  createWorkCardProjectionPlugin,
  createWorkSchemaExtension,
  listConversationTurns,
  type ProactiveDecisionEvent,
  type WorkCardProjectionPlugin,
} from "./WorkSchemaExtension.js";

export interface ProactiveAgentConfig {
  /** SQLite path or `":memory:"` (ignored if `driver` is supplied). Defaults to `":memory:"`. */
  dbPath?: string;
  /** Optional cross-runtime `SyncSqliteDriver` (`node:sqlite`, `better-sqlite3`, `bun:sqlite`). */
  driver?: SyncSqliteDriver;
  /** Default partition namespace (e.g. `"work"`, `"repo:payments"`, `"prod"`). */
  namespace?: Namespace;
  /** Authoritative principal identity for this proactive agent. */
  principal?: Principal | string;
  role?: string;
  rules?: string;
  locale?: LocaleCode;
  domainPreset?: DomainPresetId;
  externalModel?: boolean;
  /** Optional LLM driver or infer callback for fact extraction, sleep consolidation, and semantic research audit. */
  model?: LoomerModelInput;
  modelPolicyHook?: ModelPolicyHook;
  fileDisposal?: FileDisposalPort;
  /** Additional host `StorageExtensionPort` plugins mounted alongside `WorkSchemaExtension`. */
  extensions?: readonly StorageExtensionPort[];
  /** Enable `work_cards` UI projection (defaults to `DOMAIN_PRESETS[domainPreset].defaultCardProjection`). */
  cardProjection?: boolean | WorkCardProjectionPlugin;
  /** Configurable tool prefix (defaults to `"loomer"`). */
  toolPrefix?: string;
  quietHours?: QuietHoursConfig;
  allowQuietOverride?: boolean;
  minNetVoi?: number;
  dismissStrikeThreshold?: number;
  getFileMtimeMs?: (info: FileMtimeQuery) => number | undefined;
  onEvent?: (event: ProactiveDecisionEvent) => void;
  onExternalTainted?: (event: ExternalTaintEvent) => void;
  onStaged?: (record: StagedDeliverableRecord) => void;
  confirmWatch?: (proposal: WatchProposal) => Promise<boolean> | boolean;
  /** Optional public web search transport for `AirGapResearchRunner`. */
  researchSearchPort?: ResearchSearchPort;
  researchFirewallOptions?: ResearchFirewallOptions;
  /** Initial host-registered deliverable facets. */
  facets?: readonly DeliverableFacet<unknown, unknown>[];
  /** Optional `ActionJournal` instance or SQLite path/config for 1-shot permit side-effect execution. */
  actionJournal?: ActionJournal | { dbPath: string; options?: ActionJournalOptions };
  /** Optional idle sleep consolidation loop interval in ms (disabled until `startIdleConsolidationLoop` is called unless `autoStartIdleLoop: true`). */
  idleConsolidationIntervalMs?: number;
  autoStartIdleLoop?: boolean;
  now?: () => number;
}

export interface ForegroundCompileRequest {
  conversationId?: string;
  query: string;
  currentUserMessage: string;
  namespace?: Namespace;
  externalModel?: boolean;
  historyTurns?: readonly HistoryTurnInput[];
  workingState?: Readonly<Record<string, unknown>>;
  dynamicTurnParts?: readonly string[];
  compileOptions?: CompileContextOptions;
  onExternalTainted?: (event: ExternalTaintEvent) => void;
}

export interface ProactiveAgentRuntime {
  readonly memory: LoomerMemory;
  readonly db: MemoryDb;
  readonly namespace: Namespace;
  readonly domainPreset: DomainPresetId;
  readonly locale: LocaleCode;
  readonly triage: TriageAndAttentionEngine;
  readonly researchRunner: AirGapResearchRunner;
  readonly facets: DeliverableFacetRegistry;
  readonly cardProjection: WorkCardProjectionPlugin;
  readonly actionJournal?: ActionJournal;

  ingest(events: IngestEventInput | readonly IngestEventInput[]): IngestBatchResult;
  extractFacts(options?: ExtractFactsOptions): Promise<ExtractFactsResult>;
  evaluateProposal(candidate: TriageCandidateInput): ProactiveDecisionEvent;
  triageBatch(candidates: readonly TriageCandidateInput[]): ProactiveDecisionEvent[];
  recordDismissal(input: Parameters<TriageAndAttentionEngine["recordDismissal"]>[0]): DismissRecordResult;
  compileForeground(request: ForegroundCompileRequest): {
    memoryContext: CompiledMemoryContext;
    prompt: CompiledForegroundContext;
  };
  createConversation(input?: {
    conversationId?: string;
    title?: string;
    namespace?: Namespace;
  }): ConversationRow;
  appendTurn(input: {
    conversationId: string;
    role: "user" | "assistant" | "system";
    content: string;
    tainted?: boolean;
    namespace?: Namespace;
  }): ConversationTurnRow;
  tools(options?: { namespace?: Namespace; externalModel?: boolean; prefix?: string }): ProactiveToolSpec[];
  research(
    requestOrTarget: ResearchTarget | ResearchRequest,
    options?: { eventExcerpt?: string; requireSemanticAudit?: boolean; signal?: AbortSignal }
  ): Promise<AirGapResearchOutcome>;
  runConsolidation(
    options?: ConsolidationOptions & { signal?: AbortSignal }
  ): Promise<NamespaceConsolidationResult[]>;
  startIdleConsolidationLoop(intervalMs?: number): void;
  stopIdleConsolidationLoop(): void;
  backup(options?: { format?: MemoryBackupFormat }): MemoryBackup;
  restore(snapshot: unknown, options?: { merging?: boolean }): void;
  close(): void;
}

/**
 * 10-line quickstart facade orchestrating:
 * `MemoryDb` + `WorkSchemaExtension` (+ optional host extensions) + `TriageAndAttentionEngine`
 * + `ContextCompiler` + `MemoryToolset` + `AirGapResearchRunner` + `DeliverableFacetRegistry`
 * + optional `ActionJournal` + unref'd idle sleep consolidation loop (0 Electron deps).
 */
export function createProactiveAgent(config: ProactiveAgentConfig = {}): ProactiveAgentRuntime {
  const ns = normalizeNamespace(config.namespace ?? DEFAULT_NAMESPACE);
  const locale = config.locale ?? DEFAULT_LOCALE;
  const domainPreset = config.domainPreset ?? DEFAULT_DOMAIN_PRESET;
  const externalModel = config.externalModel ?? true;
  const nowFn = config.now ?? (() => Date.now());
  const preset = getDomainPreset(domainPreset);

  const workExtension = createWorkSchemaExtension();
  const extraExtensions = (config.extensions ?? []).filter((e) => e.id !== workExtension.id);

  const memory = createLoomerMemory({
    dbPath: config.dbPath,
    driver: config.driver,
    namespace: ns,
    principal: config.principal,
    role: config.role,
    rules: config.rules,
    locale,
    domainPreset,
    externalModel,
    model: config.model,
    modelPolicyHook: config.modelPolicyHook,
    fileDisposal: config.fileDisposal,
    extensions: [workExtension, ...extraExtensions],
    toolPrefix: config.toolPrefix,
    onExternalTainted: config.onExternalTainted,
    now: nowFn,
  });

  const cardProjection: WorkCardProjectionPlugin =
    typeof config.cardProjection === "object"
      ? config.cardProjection
      : createWorkCardProjectionPlugin({
          enabled:
            typeof config.cardProjection === "boolean" ? config.cardProjection : preset.defaultCardProjection,
          locale,
        });

  const triage = new TriageAndAttentionEngine({
    driver: memory.db.driver,
    namespace: ns,
    principal: config.principal,
    domainPreset,
    locale,
    externalModel,
    quietHours: config.quietHours,
    allowQuietOverride: config.allowQuietOverride,
    minNetVoi: config.minNetVoi,
    dismissStrikeThreshold: config.dismissStrikeThreshold,
    cardProjection,
    getFileMtimeMs: config.getFileMtimeMs,
    onEvent: config.onEvent,
    now: nowFn,
  });

  const principalLabel =
    typeof config.principal === "string"
      ? config.principal
      : (config.principal?.displayName ?? config.principal?.id);

  const researchRunner = new AirGapResearchRunner({
    driver: memory.db.driver,
    firewallOptions: {
      principalName: principalLabel,
      ...config.researchFirewallOptions,
    },
    searchPort: config.researchSearchPort,
    cache: new TemporaryResearchCache({ now: nowFn }),
    model: config.model,
    modelPolicyHook: config.modelPolicyHook,
    locale,
    now: nowFn,
  });

  const facets = createDeliverableFacetRegistry(config.facets);

  let ownedJournal = false;
  let actionJournal: ActionJournal | undefined;
  if (config.actionJournal) {
    if (config.actionJournal instanceof ActionJournal) {
      actionJournal = config.actionJournal;
    } else {
      actionJournal = new ActionJournal(config.actionJournal.dbPath, {
        disposal: config.fileDisposal,
        ...config.actionJournal.options,
      });
      ownedJournal = true;
    }
  }

  let idleTimer: ReturnType<typeof setInterval> | undefined;
  let consolidating = false;

  const runConsolidation = async (
    options?: ConsolidationOptions & { signal?: AbortSignal }
  ): Promise<NamespaceConsolidationResult[]> => {
    if (!config.model) return [];
    return memory.consolidate({
      namespaces: [ns],
      ...options,
    });
  };

  const stopIdleConsolidationLoop = (): void => {
    if (idleTimer) {
      clearInterval(idleTimer);
      idleTimer = undefined;
    }
  };

  const startIdleConsolidationLoop = (
    intervalMs = config.idleConsolidationIntervalMs ?? 30 * 60_000
  ): void => {
    stopIdleConsolidationLoop();
    const safeInterval = Math.max(1_000, intervalMs);
    idleTimer = setInterval(() => {
      if (consolidating || !memory.db.driver.isOpen || !config.model) return;
      consolidating = true;
      void runConsolidation()
        .catch(() => {
          // Non-fatal background idle consolidation error
        })
        .finally(() => {
          consolidating = false;
        });
    }, safeInterval);
    idleTimer.unref?.();
  };

  if (config.autoStartIdleLoop) {
    startIdleConsolidationLoop();
  }

  const compileForeground = (request: ForegroundCompileRequest) => {
    const targetNs = normalizeNamespace(request.namespace ?? ns);
    const effectiveExternal = request.externalModel ?? externalModel;
    const memoryContext = memory.compileContext(request.query, {
      ...request.compileOptions,
      namespace: targetNs,
      externalModel: effectiveExternal,
      locale,
    });

    const historyTurns: HistoryTurnInput[] = request.historyTurns
      ? [...request.historyTurns]
      : request.conversationId
        ? listConversationTurns(memory.db.driver, request.conversationId, 40, {
            namespace: targetNs,
            externalModel: effectiveExternal,
          })
            .filter(
              (t): t is ConversationTurnRow & { role: "user" | "assistant" } =>
                t.role === "user" || t.role === "assistant"
            )
            .map((t) => ({ role: t.role, content: t.content_md }))
        : [];

    const priorityConstraints = memoryContext.facts
      .filter((f) => f.basis_kind === "owner" || f.fact_kind === "constraint")
      .map((f, idx) => ({
        id: `F${idx + 1}`,
        kind: f.fact_kind,
        basis: f.basis_kind,
        topic: f.topic_key,
        target: f.scope_target,
        text: f.narrative,
      }));

    const prompt = compileForegroundContext({
      namespace: targetNs,
      principal: config.principal,
      role: config.role,
      rules: config.rules,
      priorityConstraints,
      historyTurns,
      workingState: {
        coverage: memoryContext.coverage,
        ...(request.workingState ?? {}),
      },
      originals: memoryContext.originals,
      currentUserMessage: request.currentUserMessage,
      dynamicTurnParts: request.dynamicTurnParts,
      now: nowFn(),
      locale,
      domainPreset,
      toolPrefix: config.toolPrefix,
      onExternalTainted: request.onExternalTainted ?? config.onExternalTainted,
    });

    return { memoryContext, prompt };
  };

  return {
    memory,
    db: memory.db,
    namespace: ns,
    domainPreset,
    locale,
    triage,
    researchRunner,
    facets,
    cardProjection,
    ...(actionJournal ? { actionJournal } : {}),

    ingest: (events) => memory.ingest(events),
    extractFacts: (options) => memory.extractFacts(options),
    evaluateProposal: (candidate) => triage.evaluateProposal(candidate),
    triageBatch: (candidates) => triage.triageBatch(candidates),
    recordDismissal: (input) => triage.recordDismissal(input),
    compileForeground,
    createConversation: (input) =>
      createConversation(memory.db.driver, {
        conversationId: input?.conversationId,
        title: input?.title,
        namespace: input?.namespace ?? ns,
        principalId: principalLabel,
        now: nowFn(),
      }),
    appendTurn: (input) =>
      appendConversationTurn(memory.db.driver, {
        conversationId: input.conversationId,
        namespace: input.namespace ?? ns,
        role: input.role,
        content: input.content,
        tainted: input.tainted,
        now: nowFn(),
      }),
    tools: (toolOpts) => {
      const targetNs = normalizeNamespace(toolOpts?.namespace ?? ns);
      const effectiveExternal = toolOpts?.externalModel ?? externalModel;
      const prefix = toolOpts?.prefix ?? config.toolPrefix;
      const proactiveTools = createProactiveToolset({
        driver: memory.db.driver,
        namespace: targetNs,
        toolPrefix: prefix,
        externalModel: effectiveExternal,
        locale,
        confirmWatch: config.confirmWatch,
        onStaged: config.onStaged,
        now: nowFn,
      });
      const memoryTools = memory
        .tools({ namespace: targetNs, externalModel: effectiveExternal, prefix })
        .filter((t) => !proactiveTools.some((p) => p.name === t.name));
      return [...proactiveTools, ...memoryTools];
    },
    research: (requestOrTarget, opts) => researchRunner.execute(requestOrTarget, opts),
    runConsolidation,
    startIdleConsolidationLoop,
    stopIdleConsolidationLoop,
    backup: (options) => memory.backup(options),
    restore: (snapshot, options) => memory.restore(snapshot, options),
    close: () => {
      stopIdleConsolidationLoop();
      if (ownedJournal && actionJournal) {
        actionJournal.close();
      }
      memory.close();
    },
  };
}
