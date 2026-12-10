/**
 * Veloom M7 Context Loom Reasoning Engine — Shared Types & Constants
 *
 * Architecture:
 * - L4 Human Projection (Foreground 95% Todo / Background 5% Loom 2-level Star Map & Pure Docs)
 * - L3 CoALA Cognitive Runtime (Working Memory + 2-stage Fast Cycle + Slow Gardener + Phase Action Router)
 * - L2 Deterministic Memory & Guardrail Kernel (Single Space = Single Loom, SQLite + Pure Markdown)
 * - L1 Environment Grounding (Inbound Read-Only Sense + Outbound Human-Gated DispatchRegistry)
 */

// ---------------------------------------------------------------------------
// Capacity & Guardrail Constants
// ---------------------------------------------------------------------------

export const GLOBAL_LOOM_ID = "default";

export type LoomDomainScope = "work" | "personal";

export type LoomExternalSourceType = "mcp" | "cli" | "workspace" | "builtin";

export const LOOM_MAX_DOCS = 300;
export const LOOM_MAX_TOTAL_CHARS = 1_000_000;
export const LOOM_MAX_DOC_CHARS = 50_000;
export const LOOM_DOC_SOFT_COMPACT_CHARS = 35_000;
export const LOOM_HUMAN_EDIT_CONFLICT_THRESHOLD = 3;
export const LOOM_FEW_SHOT_WINDOW = 20;
export const LOOM_RULE_GENERALIZE_MIN_SAMPLES = 6;
export const LOOM_DORMANT_DAYS = 45;
export const LOOM_MAX_ACTIONS_PER_CYCLE = 5;

// ---------------------------------------------------------------------------
// CoALA Memory Roles, Lifecycles, Temperatures & Phases
// ---------------------------------------------------------------------------

/** Five orthogonal memory document roles inside the <=300 Loom docs cap. */
export type LoomDocRole = "entity" | "matter" | "domain" | "case" | "playbook";

export type LoomDocCadence = "evergreen" | "one_off" | "cyclic";

export type LoomCyclicFrequency = "weekly" | "monthly" | "quarterly" | "semiannual" | "yearly";

export interface LoomDocRhythm {
  frequency: LoomCyclicFrequency;
  /** Human-readable cue, e.g. "每年 4 月/10 月" or "每周五". */
  anchorHint?: string;
  /** 1-12 months for semiannual/yearly/quarterly rhythms (e.g. [4, 10]). */
  anchorMonths?: number[];
  /** 1-31 day of month for monthly/yearly rhythms (default 15 or 1). */
  anchorDayOfMonth?: number;
  /** 0 (Sun) - 6 (Sat) for weekly rhythms (e.g. 5 = Friday). */
  anchorWeekday?: number;
  /** Days before anchor date to automatically warm up and trigger forward reasoning. */
  leadDays?: number;
}

/** Restrained strong semantic clue link kinds between Loom documents. */
export type LoomDocLinkKind =
  | "involves"
  | "owned_by"
  | "depends_on"
  | "constrains"
  | "contradicts"
  | "informs"
  | "derived_from"
  | "part_of"
  | "continues";

export interface LoomDocLinkRecord {
  linkId: string;
  projectId: string;
  sourceDocId: string;
  targetDocId: string;
  linkKind: LoomDocLinkKind;
  label: string;
  strength: number;
  evidenceVersionIds: string[];
  createdAt: string;
  updatedAt: string;
}

export interface LoomUpsertDocLinkInput {
  sourceDocId: string;
  targetDocId: string;
  linkKind: LoomDocLinkKind;
  label?: string;
  strength?: number;
  evidenceVersionIds?: string[];
}

export interface LoomDocMetaPatch {
  cadence?: LoomDocCadence;
  rhythm?: LoomDocRhythm | null;
  sensitivity?: "public" | "internal" | "confidential";
}

export type LoomLifecycle = "active" | "disputed" | "superseded" | "hypothesis";

export type LoomTemperature = "hot" | "warm" | "cold";

/** Four phase-scoped action spaces enforced across Direct API and workspace-mcp / ACP. */
export type LoomPhase = "chat_read" | "distill" | "reason" | "consolidate";

export type LoomEdgeKind =
  // Evolution
  | "supersedes"
  | "refines"
  | "contradicts"
  // Temporal
  | "precedes"
  // Ownership & attribution
  | "owned_by"
  | "decided_by"
  | "involves"
  // Hierarchy
  | "parent_of"
  // Causality & dependency
  | "causes"
  | "blocks"
  | "depends_on"
  // Governance & methodology
  | "governed_by";

export type LoomInferenceKind = "conclusion" | "conflict" | "risk" | "hypothesis";

export type LoomEvidenceSourceKind =
  | "chat_window"
  | "workspace_file"
  | "external_plugin"
  | "quick_inbox"
  | "human_decision"
  | "human_edit"
  | "human_marked_done"
  | "dispatch_receipt"
  | "plan_completed"
  | "legacy_migration";

export type LoomActionKind = "decision" | "draft" | "plan" | "todo";

export type LoomActionOrigin = "user" | "ai";

export type LoomActionStatus =
  | "pending"
  | "draft_saved"
  | "plan_saved"
  | "decided"
  | "issued"
  | "dispatched"
  | "executing"
  | "awaiting_review"
  | "completed"
  | "unknown"
  | "completed_manually"
  | "dismissed"
  | "rejected_as_wrong"
  | "cancelled_source_deleted"
  | "deleted";

export type LoomExecutionPlanCategory = "code" | "office" | "document" | "media" | "multi_step";

export interface LoomExecutionPlanDeliverable {
  path: string;
  description: string;
  format?: string;
}

export interface LoomExecutionPlanSpec {
  category: LoomExecutionPlanCategory;
  summary: string;
  deliverables: LoomExecutionPlanDeliverable[];
  steps: string[];
  expectedTools?: string[];
  acceptanceCriteria?: string[];
  followUpHint?: {
    channelLabel?: string;
    targetLabel?: string;
  } | null;
}

export interface LoomProducedArtifact {
  relativePath: string;
  sizeBytes: number;
  contentHash: string;
  producedAt: string;
}

export type LoomDispatchAdapterKind =
  | "local_workspace"
  | "generic_mcp"
  | "declared_cli"
  | "native_channel"
  | "manual_copy";

export type LoomDispatchAttemptStatus = "issued" | "dispatched" | "failed" | "unknown" | "reconciled";

export type LoomRuleOrigin = "human_authored" | "ai_learned";

export type LoomRuleStrength = "hard" | "soft";

export type LoomFeedbackKind =
  | "draft_diff"
  | "plan_diff"
  | "zero_edit_accept"
  | "decision"
  | "dismiss"
  | "rejection"
  | "human_edit";

// ---------------------------------------------------------------------------
// L2 Data Entities (Single-Space Project-Isolated)
// ---------------------------------------------------------------------------

/** Singleton self-positioning anchor per space (injected alongside Owner Block). */
export interface LoomSelfAnchor {
  projectId: string;
  ownerPrincipal: string;
  ownerName: string;
  ownerAliases: string[];
  role: string;
  goal: string;
  bias: string;
  updatedAt: string;
}

export type LoomSelfAnchorPatch = Partial<Omit<LoomSelfAnchor, "projectId" | "updatedAt">>;

/** Immutable raw source slice (Episodic Memory). */
export interface LoomEvidenceRecord {
  versionId: string;
  projectId: string;
  sourceKind: LoomEvidenceSourceKind;
  sourceLocator: string;
  channelId: string;
  isolationKey: string;
  mirrorFingerprint: string;
  eventAt: string;
  capturedAt: string;
  actorPrincipal: string | null;
  isOwnerAction: boolean;
  excerpt: string;
  contentHash: string;
  metadata: Record<string, unknown>;
}

/** Paragraph-level anchor inside a <=100 Loom doc (serves as Planet or Comet dynamically). */
export interface LoomSectionAnchor {
  anchorId: string;
  docId: string;
  sectionHeading: string;
  paragraphHash: string;
  excerpt: string;
  evidenceVersionIds: string[];
  /** Timestamp when user last manually edited this section (soft protection). */
  humanEditedAt: string | null;
  /** Number of distinct newer conflicting evidence slices observed against this human edit. */
  conflictHitCount: number;
  /** Distinct evidenceVersionIds that collided with this human-edited section. */
  conflictEvidenceIds: string[];
}

export interface LoomClaim {
  claimId: string;
  slotKey: string;
  scopeDomain: string;
  statement: string;
  value: string;
  authority: "owner" | "stakeholder" | "system" | "inferred";
  confidence: number;
  anchorId: string;
  evidenceVersionIds: string[];
  lifecycle: LoomLifecycle;
  eventAt: string;
}

export interface LoomDocIndexRecord {
  docId: string;
  projectId: string;
  slug: string;
  title: string;
  role: LoomDocRole;
  lifecycle: LoomLifecycle;
  temperature: LoomTemperature;
  cadence: LoomDocCadence;
  rhythm: LoomDocRhythm | null;
  lastTriggeredCycleKey: string | null;
  entityKeys: string[];
  tags: string[];
  keywordsText: string;
  eventAt: string;
  validFrom: string | null;
  validUntil: string | null;
  ownerPrincipal: string | null;
  deciderPrincipal: string | null;
  bodyHash: string;
  bodyCharCount: number;
  semanticStale: boolean;
  salienceScore: number;
  lastHumanEditAt: string | null;
  evidenceIds: string[];
  createdAt: string;
  updatedAt: string;
}

export interface LoomDocSemanticsRecord {
  docId: string;
  projectId: string;
  semanticSummary: string;
  sectionAnchors: LoomSectionAnchor[];
  claims: LoomClaim[];
  openQuestions: string[];
  audienceScope: string;
  sensitivity: "public" | "internal" | "confidential";
  updatedAt: string;
}

export interface LoomDocFullRecord {
  index: LoomDocIndexRecord;
  semantics: LoomDocSemanticsRecord;
  /** Pure Markdown body (always returned when semantic_stale=1 or layer includes body). */
  body: string;
  /** True when readDoc(layer="semantic") fell back to body due to semantic_stale=1. */
  staleFallbackUsed?: boolean;
}

export interface LoomDocSummaryCard {
  docId: string;
  slug: string;
  title: string;
  role: LoomDocRole;
  lifecycle: LoomLifecycle;
  temperature: LoomTemperature;
  cadence: LoomDocCadence;
  rhythm: LoomDocRhythm | null;
  sensitivity: "public" | "internal" | "confidential";
  semanticSummary: string;
  eventAt: string;
  bodyCharCount: number;
  semanticStale: boolean;
  salienceScore: number;
  tags: string[];
  updatedAt: string;
}

export interface LoomInferenceAnchorRef {
  docId: string;
  anchorId: string;
  relationLabel?: string;
}

export interface LoomInferenceNode {
  id: string;
  projectId: string;
  kind: LoomInferenceKind;
  title: string;
  summary: string;
  lifecycle: LoomLifecycle;
  slotKey: string | null;
  scopeDomain: string | null;
  eventAt: string;
  confidence: number;
  ownerPrincipal: string | null;
  anchorRefs: LoomInferenceAnchorRef[];
  evidenceVersionIds: string[];
  /** Present when inference collided with a user-edited doc section (<=3 hits). */
  humanEditConflictNote: string | null;
  rejectedByHuman: boolean;
  resolvedByHuman: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface LoomInferenceEdge {
  id: string;
  projectId: string;
  sourceId: string;
  targetId: string;
  edgeKind: LoomEdgeKind;
  label: string;
  evidenceVersionIds: string[];
  createdAt: string;
}

export interface LoomClusterRecord {
  clusterId: string;
  projectId: string;
  title: string;
  summary: string;
  salienceScore: number;
  docIds: string[];
  inferenceIds: string[];
  actionIds: string[];
  updatedAt: string;
}

/** External procedural rules (human_authored is the ONLY physically immutable truth). */
export interface LoomUserRule {
  ruleId: string;
  projectId: string;
  origin: LoomRuleOrigin;
  strength: LoomRuleStrength;
  audience: string;
  channel: string;
  docKind: string;
  statement: string;
  sourceDocId: string | null;
  sourceAnchorId: string | null;
  enabled: boolean;
  suppressed: boolean;
  observationCount: number;
  evidenceVersionIds: string[];
  createdAt: string;
  updatedAt: string;
}

export interface LoomFeedbackEntry {
  feedbackId: string;
  projectId: string;
  kind: LoomFeedbackKind;
  audience: string;
  channel: string;
  docKind: string;
  summary: string;
  factOnly: boolean;
  actionId: string | null;
  evidenceVersionId: string | null;
  createdAt: string;
}

/** Human Thought-Chain projection attached directly to loom_actions (zero double-write). */
export interface LoomReasoningView {
  origin: string;
  goal: string;
  considerations: string;
  appliedRules: string[];
  risks: string[];
  simulationCheck: string;
  humanEditConflictNotes?: string[];
}

export interface LoomDecisionOption {
  optionId: string;
  label: string;
  quote: string;
  sourceLabel: string;
  evidenceVersionId?: string;
}

export interface LoomDispatchPreview {
  adapterKind: LoomDispatchAdapterKind;
  channelLabel: string;
  targetLabel: string;
  actionName: string;
  /** Structured payload passed to the adapter after approval hash verification. */
  payload: Record<string, unknown>;
  /** Human-readable key/value fields rendered in Todo review UI. */
  readableFields: Array<{ label: string; value: string }>;
  /** Optional plugin id (for declared_cli) or MCP server name (for generic_mcp). */
  pluginId?: string;
  serverName?: string;
  toolName?: string;
}

export interface LoomActionItem {
  actionId: string;
  projectId: string;
  actionKind: LoomActionKind;
  origin: LoomActionOrigin;
  domainScope: LoomDomainScope;
  status: LoomActionStatus;
  dueAt?: string | null;
  snoozedUntil?: string | null;
  title: string;
  shortLabel: string;
  ownerPrincipal: string;
  reasoningView: LoomReasoningView;
  compiledAnchorIds: string[];
  compiledInferenceIds: string[];
  compiledRuleIds: string[];
  evidenceVersionIds: string[];
  conflictSlotKey: string | null;
  threadKey: string | null;
  fingerprint: string;
  staleNeedsRefresh: boolean;
  staleReason: string | null;
  approvalHash: string | null;
  aiDraftText: string | null;
  draftText: string | null;
  dispatchPreview: LoomDispatchPreview | null;
  aiExecutionPlan: LoomExecutionPlanSpec | null;
  executionPlan: LoomExecutionPlanSpec | null;
  linkedSessionId: string | null;
  executionSummary: string | null;
  producedArtifacts: LoomProducedArtifact[];
  decisionOptions: LoomDecisionOption[];
  chosenOptionId: string | null;
  chosenSummary: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface LoomDispatchAuditRecord {
  attemptId: string;
  projectId: string;
  actionId: string;
  approvalHash: string;
  adapterKind: LoomDispatchAdapterKind;
  channelLabel: string;
  previewJson: string;
  status: LoomDispatchAttemptStatus;
  receiptId: string | null;
  receiptJson: string | null;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface LoomIngestCursor {
  projectId: string;
  sourceKey: string;
  cursorValue: string;
  contentHash: string | null;
  updatedAt: string;
}

/** Loom read-only source configuration (external plugins, MCP servers, opted-in workspace folders, or built-in plugins). */
export interface LoomExternalSourceConfig {
  sourceId: string;
  projectId: string;
  pluginId: string;
  displayName: string;
  sourceType: LoomExternalSourceType;
  enabled: boolean;
  /** Work vs Personal isolation scope for items ingested from this source. */
  domainScope?: LoomDomainScope;
  /** User's plain-language read-only inspection scope. */
  scopeInstruction: string;
  /** Read-only tool/action names permitted during inspection (write tools strictly excluded). */
  allowedReadTools: string[];
  /** Optional transparent enhanced collector identifier (e.g. 'declarative_cli', 'agentic_readonly'). */
  enhancedCollectorId: string | null;
  /** Unified sync health persisted across all external sources (MCP, CLI, Mail, Calendar, Workspace). */
  lastSyncAt?: string | null;
  lastError?: string | null;
  updatedAt: string;
}

export type LoomActivityKind =
  | "cycle_summary"
  | "doc_upserted"
  | "link_created"
  | "link_removed"
  | "cyclic_woken"
  | "source_error"
  | "rule_proposed";

export interface LoomActivityEntry {
  id: string;
  projectId: string;
  cycleRunId: string | null;
  triggerSource: string;
  kind: LoomActivityKind;
  title: string;
  detail: string;
  docId: string | null;
  createdAt: string;
}

export interface LoomCycleProgress {
  projectId: string;
  stage: "sense" | "distill" | "reason" | "consolidate" | "done";
  current: number;
  total: number;
  label: string;
}

export interface LoomChatWindowMessage {
  id: string;
  /** Original message ID when this turn was copied into a branch. */
  originMessageId?: string;
  role: "user" | "assistant" | "system";
  content: string;
  createdAt: string;
  /** Workspace file paths created or modified during this turn (derivatives). */
  writtenWorkspaceFiles?: string[];
}

// ---------------------------------------------------------------------------
// Dynamic Two-Level Star Map Projection (Planet & Comet = SAME Doc Anchors)
// ---------------------------------------------------------------------------

export type LoomStarMapEffectiveTier = "core" | "star" | "planet" | "satellite" | "comet";

export type LoomStarMapGroup =
  | "decision"
  | "output"
  | "plan"
  | "inference"
  | "conflict"
  | "experience"
  | "doc"
  | "evidence"
  | "comet";

export interface LoomStarMapNode {
  id: string;
  entityId: string;
  entityKind: "action" | "inference" | "rule" | "doc" | "doc_anchor" | "evidence";
  effectiveTier: LoomStarMapEffectiveTier;
  group: LoomStarMapGroup;
  label: string;
  shortLabel: string;
  status: string;
  summary: string;
  docId?: string;
  docTitle?: string;
  docRole?: LoomDocRole;
  docCadence?: LoomDocCadence;
  docTemperature?: LoomTemperature;
  docSensitivity?: "public" | "internal" | "confidential";
  docRhythmLabel?: string;
  docLinkCount?: number;
  clusterId?: string;
  clusterTitle?: string;
  sectionHeading?: string;
  paragraphQuote?: string;
  locator?: string;
  quote?: string;
  adoptedByCoreIds?: string[];
  humanEditConflictNote?: string | null;
  staleNeedsRefresh?: boolean;
  rejectedByHuman?: boolean;
  isHardRule?: boolean;
}

export interface LoomStarMapEdge {
  source: string;
  target: string;
  relation: string;
  edgeKind?: LoomEdgeKind | LoomDocLinkKind | "derived_from" | "evidenced_by" | "drives" | "governed_by" | "doc_link";
  strength?: number;
}

export interface LoomStarMapProjection {
  projectId: string;
  mode: "panorama" | "focus";
  focusedCoreId: string | null;
  nodes: LoomStarMapNode[];
  edges: LoomStarMapEdge[];
  stats: {
    docCount: number;
    maxDocs: number;
    totalChars?: number;
    maxTotalChars?: number;
    docLinkCount?: number;
    activeCoreCount: number;
    adoptedAnchorCount: number;
    unadoptedAnchorCount: number;
  };
}

// ---------------------------------------------------------------------------
// Engine Primitive Inputs & Outputs (13 Unified Primitives)
// ---------------------------------------------------------------------------

export interface LoomSourceCheckpoint {
  sourceKey: string;
  /** Cursor observed when this item was fetched. Prevents stale polls from rewinding a source. */
  previousCursorValue?: string | null;
  cursorValue: string;
  contentHash?: string;
}

export interface LoomSenseDeltaItem {
  /** Accepted atomically with the evidence receipt and its pending distillation. */
  sourceCheckpoints?: LoomSourceCheckpoint[];
  sourceKey: string;
  sourceKind: LoomEvidenceSourceKind;
  sourceLocator: string;
  channelId: string;
  isolationKey: string;
  eventAt: string;
  actorPrincipal?: string | null;
  isOwnerAction?: boolean;
  /** Optional conversation/email/topic thread key for unified pre-distillation aggregation. */
  threadKey?: string | null;
  excerpt: string;
  metadata?: Record<string, unknown>;
}

export interface LoomUpsertDocInput {
  docId?: string;
  slug?: string;
  title: string;
  role: LoomDocRole;
  lifecycle?: LoomLifecycle;
  temperature?: LoomTemperature;
  cadence?: LoomDocCadence;
  rhythm?: LoomDocRhythm | null;
  /** Pure Markdown body (<= 50,000 chars, zero YAML frontmatter). */
  body: string;
  semanticSummary: string;
  claims?: Array<Omit<LoomClaim, "claimId"> & { claimId?: string }>;
  openQuestions?: string[];
  audienceScope?: string;
  sensitivity?: "public" | "internal" | "confidential";
  entityKeys?: string[];
  tags?: string[];
  eventAt: string;
  validFrom?: string | null;
  validUntil?: string | null;
  ownerPrincipal?: string | null;
  deciderPrincipal?: string | null;
  salienceScore?: number;
  evidenceVersionIds: string[];
  /** Optimistic concurrency hash for AI updates. */
  baseBodyHash?: string;
  /** Required isolation key during Stage 1 distill to prevent cross-source bleed. */
  isolationKey?: string;
  /** Explicit case structure validation markers when role === 'case'. */
  caseMeta?: {
    situation: string;
    tradeOff: string;
    outcome: string;
    takeaway: string;
  };
}

export interface LoomUpsertDocResult {
  doc: LoomDocFullRecord;
  created: boolean;
  sectionDiff: {
    unchanged: string[];
    modified: string[];
    added: string[];
    deleted: string[];
  };
  /** Sections protected by <=3 human-edit conflict hits (kept intact, conflict noted). */
  humanEditConflicts: Array<{
    anchorId: string;
    sectionHeading: string;
    conflictHitCount: number;
    overridden: boolean;
    note: string;
  }>;
  /** Pending actions marked stale_needs_refresh due to anchor modifications. */
  invalidatedActionIds: string[];
}

export interface LoomUpsertInferenceInput {
  id?: string;
  kind: LoomInferenceKind;
  title: string;
  summary: string;
  lifecycle?: LoomLifecycle;
  slotKey?: string | null;
  scopeDomain?: string | null;
  eventAt: string;
  confidence: number;
  ownerPrincipal?: string | null;
  anchorRefs: LoomInferenceAnchorRef[];
  evidenceVersionIds: string[];
  humanEditConflictNote?: string | null;
  edges?: Array<{
    targetId: string;
    edgeKind: LoomEdgeKind;
    label?: string;
    evidenceVersionIds?: string[];
  }>;
}

export interface LoomProposeRuleInput {
  strength: LoomRuleStrength;
  audience: string;
  channel: string;
  docKind: string;
  statement: string;
  sourceDocId?: string | null;
  sourceAnchorId?: string | null;
  evidenceVersionIds: string[];
  /** True when caller detected a purely numeric/date/entity factual edit (must abstain). */
  factOnly?: boolean;
}

export interface LoomSubmitActionInput {
  actionKind: LoomActionKind;
  /** Work vs Personal isolation domain for this action/draft/plan. */
  domainScope?: LoomDomainScope;
  title: string;
  shortLabel?: string;
  ownerPrincipal: string;
  reasoningView: LoomReasoningView;
  compiledAnchorIds: string[];
  compiledInferenceIds: string[];
  compiledRuleIds?: string[];
  evidenceVersionIds: string[];
  conflictSlotKey?: string | null;
  threadKey?: string | null;
  /** True if target thread's latest actor is already the owner (Already-Handled gate). */
  threadLastActorIsOwner?: boolean;
  fingerprint: string;
  aiDraftText?: string | null;
  dispatchPreview?: LoomDispatchPreview | null;
  executionPlan?: LoomExecutionPlanSpec | null;
  decisionOptions?: LoomDecisionOption[];
  /** Run cycle identifier to enforce LOOM_MAX_ACTIONS_PER_CYCLE. */
  cycleRunId?: string;
}

export interface LoomConsolidateOptions {
  nowIso?: string;
  dormantDays?: number;
  /** Optional explicit merges requested by slow Gardener LLM. */
  merges?: Array<{
    sourceDocIds: string[];
    targetDocId: string;
    mergedTitle?: string;
    mergedBody: string;
    mergedSummary: string;
  }>;
  /** Allow automatic cold doc eviction when doc count >= LOOM_MAX_DOCS. */
  allowColdEviction?: boolean;
}

export interface LoomConsolidateReport {
  dormantCooledDocIds: string[];
  warmedCyclicDocIds?: string[];
  mergedDocIds: string[];
  repointedEdgeCount: number;
  evictedDocIds: string[];
  protectedFromEvictionDocIds: string[];
  clustersRebuilt: number;
  staleDocsPendingRefresh: string[];
  generalizationReadyBuckets: Array<{
    audience: string;
    channel: string;
    docKind: string;
    sampleCount: number;
  }>;
  docCountAfter: number;
  totalCharsAfter?: number;
}

export interface LoomQuotaErrorDetails {
  code: "DOC_LIMIT_REACHED" | "DOC_CHAR_LIMIT_EXCEEDED" | "TOTAL_CHAR_LIMIT_EXCEEDED";
  currentCount: number;
  maxCount: number;
  coldCandidates?: Array<{ docId: string; title: string; temperature: LoomTemperature; salienceScore: number; updatedAt: string }>;
}

export type WelcomeTimePeriod =
  | "morning"
  | "forenoon"
  | "noon"
  | "afternoon"
  | "evening"
  | "late_night";

export interface LoomWelcomeGreetingCache {
  candidates: string[];
  period: WelcomeTimePeriod;
  contextDigest: string;
  source: "llm" | "local";
  generatedAt: string;
}
