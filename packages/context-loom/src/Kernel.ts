import type { DatabaseSync } from "node:sqlite";
import {
  LOOM_FEW_SHOT_WINDOW,
  type LoomActionItem,
  type LoomClusterRecord,
  type LoomConsolidateOptions,
  type LoomConsolidateReport,
  type LoomDispatchAuditRecord,
  type LoomDispatchPreview,
  type LoomDocFullRecord,
  type LoomDocLinkRecord,
  type LoomDocMetaPatch,
  type LoomDocRole,
  type LoomDocSummaryCard,
  type LoomEvidenceRecord,
  type LoomExecutionPlanCategory,
  type LoomExecutionPlanSpec,
  type LoomFeedbackEntry,
  type LoomInferenceEdge,
  type LoomInferenceNode,
  type LoomIngestCursor,
  type LoomLifecycle,
  type LoomProducedArtifact,
  type LoomProposeRuleInput,
  type LoomSectionAnchor,
  type LoomSelfAnchor,
  type LoomSelfAnchorPatch,
  type LoomSenseDeltaItem,
  type LoomStarMapProjection,
  type LoomSubmitActionInput,
  type LoomUpsertDocInput,
  type LoomUpsertDocLinkInput,
  type LoomUpsertDocResult,
  type LoomUpsertInferenceInput,
  type LoomUserRule,
} from "../../shared/src/LoomTypes.js";
import {
  completeActionManually,
  createManualTodo,
  decideAction,
  deleteAction,
  dismissAction,
  rejectActionAsWrong,
  reopenAction,
  snoozeAction,
  submitAction,
  updateActionDomain,
  updateManualTodo,
} from "./KernelActions.js";
import {
  listActivityLog,
  recordActivity,
  recordExternalSourceHealth,
} from "./KernelActivity.js";
import {
  countTotalDocChars,
  findDueCyclicDocs,
  markCyclicDocTriggered,
  updateDocMeta,
  warmDueCyclicDocs,
  type DueCyclicDoc,
} from "./KernelCadence.js";
import {
  getDocLinkNeighbors,
  listDocLinks,
  removeDocLink,
  unlinkDocs,
  upsertDocLink,
} from "./KernelDocLinks.js";
import {
  analyzeGraphForConsolidation,
  detectImplicitDocClusters,
  discoverDeltaLinkCandidates,
  recomputeDocLinkStrengths,
  spreadDocActivation,
  type DeltaLinkCandidate,
  type GraphConsolidationDiagnostics,
  type ImplicitDocCluster,
  type SpreadingActivationResult,
} from "./KernelGraph.js";
import {
  findRelevantDocsForText,
  recomputeDocSalience,
  type ScoredDocHit,
} from "./KernelRetrieval.js";
import {
  type KernelDbContext,
  countDocs,
  getAction,
  getActiveUnknownAttempt,
  getDispatchAttempt,
  getInference,
  getRule,
  listActions,
  listFeedbackLedger,
  listInferenceEdges,
  listInferences,
  listRules,
} from "./KernelContext.js";
import {
  completeDispatchAttempt,
  issueDispatchAttempt,
  reconcileDispatchAttempt,
  recoverInterruptedDispatches,
  saveDraftEdit,
} from "./KernelDispatch.js";
import {
  deleteDoc,
  humanEditDoc,
  listAllDocs,
  listColdEvictionCandidates,
  mergeDocs,
  readDoc,
  searchDocs,
  upsertDoc,
} from "./KernelDocs.js";
import {
  getIngestCursor,
  getSelfAnchor,
  getUserContext,
  learnOwnerAlias,
  proposeUserRule,
  readEvidence,
  recordEvidence,
  senseDelta,
  setHumanRule,
  setIngestCursor,
  setSelfAnchor,
  suppressRule,
  toggleRule,
} from "./KernelEvidenceRules.js";
import { rejectInference, traverseInferences, upsertInference } from "./KernelInferences.js";
import { consolidateLoom, listClusters } from "./KernelMaintenance.js";
import {
  acceptPlanArtifacts,
  escalateDraftToPlan,
  recordPlanExecutionTurnResult,
  revertPlanExecutionOnAbort,
  savePlanEdit,
  startPlanExecution,
} from "./KernelPlans.js";
import { projectStarMap } from "./KernelStarMap.js";
import { type LoomSpacePaths, openLoomDatabase } from "./Schema.js";

export interface LoomKernelOptions {
  dataRoot: string;
  projectId: string;
}

export class LoomKernel implements KernelDbContext {
  readonly projectId: string;
  readonly paths: LoomSpacePaths;
  readonly db: DatabaseSync;

  constructor(options: LoomKernelOptions) {
    this.projectId = options.projectId;
    const opened = openLoomDatabase(options.dataRoot, options.projectId);
    this.db = opened.db;
    this.paths = opened.paths;
  }

  close(): void {
    this.db.close();
  }

  // -------------------------------------------------------------------------
  // Singleton Self Anchor & Shared Cursors
  // -------------------------------------------------------------------------

  getSelfAnchor(): LoomSelfAnchor | null {
    return getSelfAnchor(this);
  }

  setSelfAnchor(input: LoomSelfAnchorPatch): LoomSelfAnchor {
    return setSelfAnchor(this, input);
  }

  learnOwnerAlias(alias: string, evidenceSummary?: string): { added: boolean; alias: string; aliases: string[]; reason?: string } {
    const res = learnOwnerAlias(this, alias, evidenceSummary);
    if (res.added) {
      this.recordActivity({
        triggerSource: "distill",
        kind: "cycle_summary",
        title: `自动补全本人身份别名「${res.alias}」`,
        detail: evidenceSummary?.trim().slice(0, 140) || "跨来源信息识别出新的花名/邮箱/账号称谓，已加入自我锚点别名表。",
      });
    }
    return res;
  }

  getIngestCursor(sourceKey: string): LoomIngestCursor | null {
    return getIngestCursor(this, sourceKey);
  }

  setIngestCursor(sourceKey: string, cursorValue: string, contentHash?: string | null): LoomIngestCursor {
    return setIngestCursor(this, sourceKey, cursorValue, contentHash);
  }

  // -------------------------------------------------------------------------
  // Primitive #1 - #8: Sense, Clusters, Docs, Inferences, Context, Evidence
  // -------------------------------------------------------------------------

  senseDelta(candidates: LoomSenseDeltaItem[] = []): {
    hasChanges: boolean;
    unseenItems: LoomSenseDeltaItem[];
    docCount: number;
    maxDocs: number;
    staleDocIds: string[];
    pendingActionCount: number;
  } {
    return senseDelta(this, candidates);
  }

  listClusters(): LoomClusterRecord[] {
    return listClusters(this);
  }

  searchDocs(params: {
    query?: string;
    role?: LoomDocRole;
    lifecycle?: LoomLifecycle;
    includeCold?: boolean;
    limit?: number;
  } = {}): LoomDocSummaryCard[] {
    return searchDocs(this, params);
  }

  readDoc(docIdOrSlug: string, layer: "semantic" | "body" | "full" = "semantic"): LoomDocFullRecord | null {
    return readDoc(this, docIdOrSlug, layer);
  }

  traverseInferences(params: {
    seedIds?: string[];
    slotKey?: string;
    hops?: 1 | 2;
    includeRejected?: boolean;
  } = {}): {
    inferences: LoomInferenceNode[];
    edges: LoomInferenceEdge[];
    anchors: LoomSectionAnchor[];
  } {
    return traverseInferences(this, params);
  }

  getUserContext(params: {
    audience?: string;
    channel?: string;
    docKind?: string;
  } = {}): {
    selfAnchor: LoomSelfAnchor | null;
    humanRules: LoomUserRule[];
    aiRules: LoomUserRule[];
    recentFewShot: LoomFeedbackEntry[];
  } {
    return getUserContext(this, params);
  }

  readEvidence(versionIds: string[]): LoomEvidenceRecord[] {
    return readEvidence(this, versionIds);
  }

  recordEvidence(input: {
    sourceKind: LoomEvidenceRecord["sourceKind"];
    sourceLocator: string;
    channelId: string;
    isolationKey: string;
    eventAt: string;
    actorPrincipal?: string | null;
    isOwnerAction?: boolean;
    excerpt: string;
    metadata?: Record<string, unknown>;
  }): { record: LoomEvidenceRecord; deduplicated: boolean } {
    return recordEvidence(this, input);
  }

  // -------------------------------------------------------------------------
  // Primitive #9 & Section 6.1: Document Upsert & Human Doc Operations
  // -------------------------------------------------------------------------

  upsertDoc(input: LoomUpsertDocInput): LoomUpsertDocResult {
    return upsertDoc(this, input);
  }

  humanEditDoc(params: {
    docId: string;
    body: string;
    title?: string;
    recordFeedback?: boolean;
  }): {
    doc: LoomDocFullRecord;
    modifiedAnchors: string[];
    deletedAnchors: string[];
    invalidatedActionIds: string[];
  } {
    return humanEditDoc(this, params);
  }

  mergeDocs(params: {
    sourceDocIds: string[];
    targetDocId: string;
    mergedTitle?: string;
    mergedBody: string;
    mergedSummary: string;
  }): { targetDoc: LoomDocFullRecord; removedDocIds: string[]; repointedEdgeCount: number } {
    return mergeDocs(this, params);
  }

  deleteDoc(docId: string): {
    deleted: boolean;
    detachedInferenceIds: string[];
    cancelledActionIds: string[];
  } {
    return deleteDoc(this, docId);
  }

  // -------------------------------------------------------------------------
  // Primitive #10 - #12: Inferences, User Rules & Slow Gardener Consolidation
  // -------------------------------------------------------------------------

  upsertInference(input: LoomUpsertInferenceInput): {
    inference: LoomInferenceNode;
    edges: LoomInferenceEdge[];
    invalidatedActionIds: string[];
  } {
    return upsertInference(this, input);
  }

  proposeUserRule(input: LoomProposeRuleInput): {
    rule: LoomUserRule | null;
    abstained?: boolean;
    suppressed?: boolean;
    reason?: string;
  } {
    return proposeUserRule(this, input);
  }

  /** Human-authored rules: the ONLY physically AI-immutable rules in the entire system. */
  setHumanRule(input: {
    ruleId?: string;
    strength: LoomUserRule["strength"];
    audience: string;
    channel: string;
    docKind: string;
    statement: string;
    sourceDocId?: string | null;
    sourceAnchorId?: string | null;
    enabled?: boolean;
  }): LoomUserRule {
    return setHumanRule(this, input);
  }

  toggleRule(ruleId: string, enabled: boolean): LoomUserRule | null {
    return toggleRule(this, ruleId, enabled);
  }

  suppressRule(ruleId: string): LoomUserRule | null {
    return suppressRule(this, ruleId);
  }

  listRules(options: { includeDisabled?: boolean; includeSuppressed?: boolean } = {}): LoomUserRule[] {
    return listRules(this, options);
  }

  consolidateLoom(options: LoomConsolidateOptions = {}): LoomConsolidateReport {
    return consolidateLoom(this, options);
  }

  // -------------------------------------------------------------------------
  // Primitive #13 & Section 6.2: Actions, Draft Dispatch & Rejections
  // -------------------------------------------------------------------------

  submitAction(input: LoomSubmitActionInput): LoomActionItem {
    return submitAction(this, input);
  }

  /** State #1: Decision Proposal decided -> write back matter doc (soft protection) + resolve conflict + unlock downstream drafts */
  decideAction(params: {
    actionId: string;
    chosenOptionId?: string | null;
    chosenSummary: string;
    targetMatterDocId?: string | null;
    rationale?: string;
  }): {
    action: LoomActionItem;
    evidence: LoomEvidenceRecord;
    resolvedInferenceIds: string[];
    unlockedActionIds: string[];
    updatedDocId: string | null;
  } {
    return decideAction(this, params);
  }

  /** State #4: Save draft edit without dispatching -> ZERO reverse impact on docs/rules/Few-Shot! */
  saveDraftEdit(params: {
    actionId: string;
    draftText: string;
    dispatchPreview?: LoomDispatchPreview | null;
  }): LoomActionItem {
    return saveDraftEdit(this, params);
  }

  recoverInterruptedDispatches(): number {
    return recoverInterruptedDispatches(this);
  }

  /** Guardrail #9 Step 1: Verify approval hash & unknown lock, then persist issued attempt BEFORE I/O */
  issueDispatchAttempt(params: {
    actionId: string;
    providedApprovalHash: string;
  }): LoomDispatchAuditRecord {
    return issueDispatchAttempt(this, params);
  }

  /** States #2 & #3 (+ unknown lock): Finalize dispatch result with receipt backfill & dual-track Draft-Diff learning */
  completeDispatchAttempt(params: {
    attemptId: string;
    outcome: "dispatched" | "failed" | "unknown";
    receiptId?: string | null;
    receiptPayload?: Record<string, unknown> | null;
    errorMessage?: string | null;
    audience?: string;
    docKind?: string;
  }): {
    attempt: LoomDispatchAuditRecord;
    action: LoomActionItem;
    receiptEvidence: LoomEvidenceRecord | null;
    diffFeedback: { changed: boolean; factOnly: boolean; summary: string } | null;
  } {
    return completeDispatchAttempt(this, params);
  }

  /** Reconcile an unknown dispatch lock after verifying remote state or manual confirmation */
  reconcileDispatchAttempt(params: {
    attemptId: string;
    resolvedStatus: "dispatched" | "failed";
    receiptId?: string | null;
    receiptPayload?: Record<string, unknown> | null;
    note?: string;
  }): { attempt: LoomDispatchAuditRecord; action: LoomActionItem } {
    return reconcileDispatchAttempt(this, params);
  }

  /** State #5: Mark Todo completed manually -> record evidence + release blocks edges */
  completeActionManually(params: { actionId: string; note?: string }): {
    action: LoomActionItem;
    evidence: LoomEvidenceRecord;
    clearedBlockingEdgeIds: string[];
  } {
    return completeActionManually(this, params);
  }

  /** State #6: Dismiss / Ignore -> sticky fingerprint, optional human_authored suppression rule, NEVER mutate facts */
  dismissAction(params: {
    actionId: string;
    suppressCategory?: { audience: string; channel: string; docKind: string; statement: string };
  }): { action: LoomActionItem; createdRule: LoomUserRule | null } {
    return dismissAction(this, params);
  }

  /** State #7: Reject as wrong -> mark Star rejected_by_human + cancel/stale sibling drafts + return root anchors to fix */
  rejectActionAsWrong(params: {
    actionId: string;
    reason: string;
    wrongInferenceIds?: string[];
  }): {
    action: LoomActionItem;
    rejectedInferenceIds: string[];
    affectedSiblingActionIds: string[];
    rootDocAnchorRefs: Array<{ docId: string; anchorId: string }>;
  } {
    return rejectActionAsWrong(this, params);
  }

  /** Direct Star-Map rejection: mark a single inference node rejected_by_human & invalidate dependent actions */
  rejectInference(params: { inferenceId: string; reason: string }): {
    inference: LoomInferenceNode;
    affectedActionIds: string[];
    rootDocAnchorRefs: Array<{ docId: string; anchorId: string }>;
  } {
    return rejectInference(this, params);
  }

  /** State #8: Delete action card -> tombstone only, ZERO doc mutation & ZERO negative style learning! */
  deleteAction(actionId: string): { deleted: boolean } {
    return deleteAction(this, actionId);
  }

  createManualTodo(input: {
    title: string;
    domainScope: import("../../shared/src/LoomTypes.js").LoomDomainScope;
    notes?: string;
    dueAt?: string | null;
  }): LoomActionItem {
    return createManualTodo(this, input);
  }

  updateManualTodo(input: {
    actionId: string;
    title: string;
    domainScope: import("../../shared/src/LoomTypes.js").LoomDomainScope;
    notes?: string;
    dueAt?: string | null;
  }): LoomActionItem {
    return updateManualTodo(this, input);
  }

  updateActionDomain(
    actionId: string,
    domainScope: import("../../shared/src/LoomTypes.js").LoomDomainScope
  ): LoomActionItem {
    return updateActionDomain(this, actionId, domainScope);
  }

  snoozeAction(actionId: string, snoozedUntil: string | null): LoomActionItem {
    return snoozeAction(this, actionId, snoozedUntil);
  }

  reopenAction(actionId: string): LoomActionItem {
    return reopenAction(this, actionId);
  }

  // -------------------------------------------------------------------------
  // Execution Plan Lifecycle (Approve -> Background Execute -> Review -> Accept)
  // -------------------------------------------------------------------------

  /** Temp-save edits to an execution plan (ZERO reverse impact to docs/rules). */
  savePlanEdit(params: { actionId: string; executionPlan: LoomExecutionPlanSpec }): LoomActionItem {
    return savePlanEdit(this, params);
  }

  /** Escalate a draft card into a full Execution Plan without losing anchors, inferences, or evidence. */
  escalateDraftToPlan(params: {
    actionId: string;
    category?: LoomExecutionPlanCategory;
    reason?: string;
  }): LoomActionItem {
    return escalateDraftToPlan(this, params);
  }

  /** Mark an Execution Plan as actively running in its bound background/quick-panel session. */
  startPlanExecution(params: { actionId: string; sessionId: string }): LoomActionItem {
    return startPlanExecution(this, params);
  }

  /** Record completed turn output & produced workspace artifacts -> transitions plan into awaiting_review. */
  recordPlanExecutionTurnResult(params: {
    actionId: string;
    sessionId: string;
    summary: string;
    producedArtifacts: LoomProducedArtifact[];
  }): LoomActionItem {
    return recordPlanExecutionTurnResult(this, params);
  }

  /** Safely revert an executing plan if the underlying model turn failed or was cancelled. */
  revertPlanExecutionOnAbort(params: { actionId: string; errorMessage?: string }): LoomActionItem | null {
    return revertPlanExecutionOnAbort(this, params);
  }

  /** Accept plan artifacts -> write immutable completion evidence + matter progress + optional follow-up dispatch draft! */
  acceptPlanArtifacts(params: {
    actionId: string;
    note?: string;
    createFollowUpDraft?: {
      title?: string;
      draftText?: string;
      channelLabel?: string;
      targetLabel?: string;
    };
  }): {
    action: LoomActionItem;
    evidence: LoomEvidenceRecord;
    clearedBlockingEdgeIds: string[];
    followUpDraftAction: LoomActionItem | null;
  } {
    return acceptPlanArtifacts(this, params);
  }

  // -------------------------------------------------------------------------
  // Dynamic Two-Level Star Map Projection (Planet & Comet = SAME Doc Anchors!)
  // -------------------------------------------------------------------------

  projectStarMap(params: {
    mode: "panorama" | "focus";
    focusedCoreId?: string | null;
    includeComets?: boolean;
  }): LoomStarMapProjection {
    return projectStarMap(this, params);
  }

  // -------------------------------------------------------------------------
  // Query Helpers
  // -------------------------------------------------------------------------

  countDocs(): number {
    return countDocs(this);
  }

  countTotalDocChars(): number {
    return countTotalDocChars(this);
  }

  upsertDocLink(input: LoomUpsertDocLinkInput): LoomDocLinkRecord {
    return upsertDocLink(this, input);
  }

  removeDocLink(linkId: string): boolean {
    return removeDocLink(this, linkId);
  }

  unlinkDocs(params: {
    linkId?: string;
    sourceDocId?: string;
    targetDocId?: string;
    linkKind?: import("../../shared/src/LoomTypes.js").LoomDocLinkKind;
  }): { removedCount: number; removedLinkIds: string[] } {
    return unlinkDocs(this, params);
  }

  listDocLinks(params?: { docIds?: string[]; minStrength?: number }): LoomDocLinkRecord[] {
    return listDocLinks(this, params);
  }

  getDocLinkNeighbors(seedDocIds: string[], hops: 1 | 2 = 1, maxNeighbors = 16): {
    neighborDocIds: string[];
    links: LoomDocLinkRecord[];
  } {
    return getDocLinkNeighbors(this, seedDocIds, hops, maxNeighbors);
  }

  spreadDocActivation(
    seedDocIds: string[],
    options?: { hops?: 1 | 2; maxDocs?: number; hop2MinTension?: number; minActivation?: number }
  ): SpreadingActivationResult {
    return spreadDocActivation(this, seedDocIds, options);
  }

  findRelevantDocsForText(
    queryText: string,
    options?: {
      secondaryText?: string;
      role?: LoomDocRole;
      lifecycle?: LoomLifecycle;
      includeCold?: boolean;
      excludeSuperseded?: boolean;
      minScore?: number;
      limit?: number;
    }
  ): ScoredDocHit[] {
    return findRelevantDocsForText(this, queryText, options);
  }

  discoverDeltaLinkCandidates(deltaText: string, matchedDocIds: string[], maxCandidates = 10): DeltaLinkCandidate[] {
    return discoverDeltaLinkCandidates(this, deltaText, matchedDocIds, maxCandidates);
  }

  analyzeGraphForConsolidation(): GraphConsolidationDiagnostics {
    return analyzeGraphForConsolidation(this);
  }

  recomputeDocLinkStrengths(nowIso?: string): { updatedCount: number; weakLinkIds: string[] } {
    return recomputeDocLinkStrengths(this, nowIso);
  }

  recomputeDocSalience(targetDocIds?: string[], nowIso?: string): number {
    return recomputeDocSalience(this, targetDocIds, nowIso);
  }

  detectImplicitDocClusters(maxClusters = 8): ImplicitDocCluster[] {
    return detectImplicitDocClusters(this, maxClusters);
  }

  findDueCyclicDocs(nowIso?: string): DueCyclicDoc[] {
    return findDueCyclicDocs(this, nowIso);
  }

  warmDueCyclicDocs(dueDocs: DueCyclicDoc[], nowIso?: string): string[] {
    return warmDueCyclicDocs(this, dueDocs, nowIso ?? new Date().toISOString());
  }

  markCyclicDocTriggered(docId: string, cycleKey: string, nowIso?: string): void {
    return markCyclicDocTriggered(this, docId, cycleKey, nowIso);
  }

  updateDocMeta(docId: string, patch: LoomDocMetaPatch): void {
    return updateDocMeta(this, docId, patch);
  }

  listAllDocs(): LoomDocSummaryCard[] {
    return listAllDocs(this);
  }

  getInference(id: string): LoomInferenceNode | null {
    return getInference(this, id);
  }

  listInferences(): LoomInferenceNode[] {
    return listInferences(this);
  }

  listInferenceEdges(): LoomInferenceEdge[] {
    return listInferenceEdges(this);
  }

  getAction(actionId: string): LoomActionItem | null {
    return getAction(this, actionId);
  }

  listActions(statusFilter?: LoomActionItem["status"][]): LoomActionItem[] {
    return listActions(this, statusFilter);
  }

  getRule(ruleId: string): LoomUserRule | null {
    return getRule(this, ruleId);
  }

  getDispatchAttempt(attemptId: string): LoomDispatchAuditRecord | null {
    return getDispatchAttempt(this, attemptId);
  }

  getActiveUnknownAttempt(actionId: string): LoomDispatchAuditRecord | null {
    return getActiveUnknownAttempt(this, actionId);
  }

  listFeedbackLedger(limit = LOOM_FEW_SHOT_WINDOW): LoomFeedbackEntry[] {
    return listFeedbackLedger(this, limit);
  }

  listColdEvictionCandidates() {
    return listColdEvictionCandidates(this);
  }

  recordActivity(input: Parameters<typeof recordActivity>[1]) {
    return recordActivity(this, input);
  }

  listActivityLog(limit = 30) {
    return listActivityLog(this, limit);
  }

  recordExternalSourceHealth(sourceId: string, status: { ok: boolean; error?: string | null; nowIso?: string }) {
    return recordExternalSourceHealth(this, sourceId, status);
  }
}
