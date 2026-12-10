import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  LOOM_FEW_SHOT_WINDOW,
  type LoomActionItem,
  type LoomActionStatus,
  type LoomClaim,
  type LoomDecisionOption,
  type LoomDispatchAuditRecord,
  type LoomDispatchPreview,
  type LoomDocCadence,
  type LoomDocIndexRecord,
  type LoomDocRhythm,
  type LoomDocRole,
  type LoomDocSemanticsRecord,
  type LoomEdgeKind,
  type LoomEvidenceRecord,
  type LoomExecutionPlanSpec,
  type LoomFeedbackEntry,
  type LoomInferenceAnchorRef,
  type LoomInferenceEdge,
  type LoomInferenceNode,
  type LoomLifecycle,
  type LoomProducedArtifact,
  type LoomReasoningView,
  type LoomSectionAnchor,
  type LoomTemperature,
  type LoomUserRule,
} from "../../shared/src/LoomTypes.js";
import { detectClaimSlotConflicts } from "./Guardrails.js";
import { sanitizeDocSlug } from "./MarkdownSections.js";
import type { LoomSpacePaths } from "./Schema.js";

export interface KernelDbContext {
  readonly projectId: string;
  readonly paths: LoomSpacePaths;
  readonly db: DatabaseSync;
}

export const ACTIVE_ACTION_STATUSES: ReadonlySet<LoomActionStatus> = new Set<LoomActionStatus>([
  "pending",
  "draft_saved",
  "plan_saved",
  "issued",
  "executing",
  "awaiting_review",
  "unknown",
]);

export const PENDING_STALE_STATUSES: ReadonlySet<LoomActionStatus> = new Set<LoomActionStatus>([
  "pending",
  "draft_saved",
  "plan_saved",
]);

export function writeFileAtomicallySync(filePath: string, content: string): void {
  const temp = `${filePath}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, content, { encoding: "utf8", flag: "wx", mode: 0o600 });
    renameSync(temp, filePath);
  } catch (error) {
    try {
      rmSync(temp, { force: true });
    } catch {
      // ignore cleanup error
    }
    throw error;
  }
}

export function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

// ---------------------------------------------------------------------------
// Shared Read Queries
// ---------------------------------------------------------------------------

export function countDocs(ctx: KernelDbContext): number {
  const row = ctx.db
    .prepare(`SELECT COUNT(*) AS cnt FROM loom_doc_index WHERE project_id = ?`)
    .get(ctx.projectId) as { cnt: number };
  return Number(row.cnt ?? 0);
}

function normalizeDedupKey(raw: string): string {
  return raw.toLowerCase().replace(/[\s·\-_—–/:：,，.。()（）【】[\]「」《》"'`]+/g, "").trim();
}

/** Lightweight alias fallback for `entity` docs (merges nickname / real name / English name hits). */
export function findEntityDocByAlias(ctx: KernelDbContext, title: string, entityKeys: string[]): string | null {
  const candidates = new Set<string>(
    [title, ...entityKeys].map(normalizeDedupKey).filter((k) => k.length >= 2)
  );
  if (candidates.size === 0) return null;
  const rows = ctx.db
    .prepare(`SELECT doc_id, title, entity_keys_json FROM loom_doc_index WHERE project_id = ? AND role = 'entity'`)
    .all(ctx.projectId) as Array<{ doc_id: string; title: string; entity_keys_json: string }>;
  for (const row of rows) {
    const existingKeys = [row.title, ...parseJson<string[]>(row.entity_keys_json, [])]
      .map(normalizeDedupKey)
      .filter((k) => k.length >= 2);
    if (existingKeys.some((k) => candidates.has(k))) return String(row.doc_id);
  }
  return null;
}

/** Strict title/topic dedup lookup for non-entity docs (matter/domain/case/playbook). */
export function findDuplicateTopicDoc(
  ctx: KernelDbContext,
  role: LoomDocRole,
  title: string
): { docId: string; title: string } | null {
  const key = normalizeDedupKey(title);
  if (key.length < 2) return null;
  const rows = ctx.db
    .prepare(`SELECT doc_id, title FROM loom_doc_index WHERE project_id = ? AND role = ?`)
    .all(ctx.projectId, role) as Array<{ doc_id: string; title: string }>;
  for (const row of rows) {
    if (normalizeDedupKey(row.title) === key) return { docId: String(row.doc_id), title: String(row.title) };
  }
  return null;
}

export function getInference(ctx: KernelDbContext, id: string): LoomInferenceNode | null {
  const row = ctx.db
    .prepare(`SELECT * FROM loom_inferences WHERE project_id = ? AND id = ?`)
    .get(ctx.projectId, id) as Record<string, unknown> | undefined;
  return row ? mapInferenceRow(row) : null;
}

export function listInferences(ctx: KernelDbContext): LoomInferenceNode[] {
  const rows = ctx.db
    .prepare(`SELECT * FROM loom_inferences WHERE project_id = ? ORDER BY event_at DESC`)
    .all(ctx.projectId) as Array<Record<string, unknown>>;
  return rows.map((r) => mapInferenceRow(r));
}

export function listInferenceEdges(ctx: KernelDbContext): LoomInferenceEdge[] {
  const rows = ctx.db
    .prepare(`SELECT * FROM loom_inference_edges WHERE project_id = ?`)
    .all(ctx.projectId) as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    id: String(r.id),
    projectId: String(r.project_id),
    sourceId: String(r.source_id),
    targetId: String(r.target_id),
    edgeKind: r.edge_kind as LoomEdgeKind,
    label: String(r.label ?? ""),
    evidenceVersionIds: parseJson<string[]>(r.evidence_version_ids_json, []),
    createdAt: String(r.created_at),
  }));
}

export function getAction(ctx: KernelDbContext, actionId: string): LoomActionItem | null {
  const row = ctx.db
    .prepare(`SELECT * FROM loom_actions WHERE project_id = ? AND action_id = ?`)
    .get(ctx.projectId, actionId) as Record<string, unknown> | undefined;
  return row ? mapActionRow(row) : null;
}

export function listActions(ctx: KernelDbContext, statusFilter?: LoomActionItem["status"][]): LoomActionItem[] {
  const rows = ctx.db
    .prepare(`SELECT * FROM loom_actions WHERE project_id = ? ORDER BY updated_at DESC`)
    .all(ctx.projectId) as Array<Record<string, unknown>>;
  const items = rows.map((r) => mapActionRow(r));
  if (!statusFilter || statusFilter.length === 0) return items;
  const allowed = new Set(statusFilter);
  return items.filter((a) => allowed.has(a.status));
}

export function getRule(ctx: KernelDbContext, ruleId: string): LoomUserRule | null {
  const row = ctx.db
    .prepare(`SELECT * FROM loom_user_rules WHERE project_id = ? AND rule_id = ?`)
    .get(ctx.projectId, ruleId) as Record<string, unknown> | undefined;
  return row ? mapRuleRow(row) : null;
}

export function listRules(
  ctx: KernelDbContext,
  options: { includeDisabled?: boolean; includeSuppressed?: boolean } = {}
): LoomUserRule[] {
  const where = ["project_id = ?"];
  if (!options.includeDisabled) where.push("enabled = 1");
  if (!options.includeSuppressed) where.push("suppressed = 0");
  const rows = ctx.db
    .prepare(
      `SELECT * FROM loom_user_rules
       WHERE ${where.join(" AND ")}
       ORDER BY CASE origin WHEN 'human_authored' THEN 0 ELSE 1 END,
                CASE strength WHEN 'hard' THEN 0 ELSE 1 END,
                observation_count DESC,
                updated_at DESC`
    )
    .all(ctx.projectId) as Array<Record<string, unknown>>;
  return rows.map((r) => mapRuleRow(r));
}

export function getDispatchAttempt(ctx: KernelDbContext, attemptId: string): LoomDispatchAuditRecord | null {
  const row = ctx.db
    .prepare(`SELECT * FROM loom_dispatch_audit WHERE project_id = ? AND attempt_id = ?`)
    .get(ctx.projectId, attemptId) as Record<string, unknown> | undefined;
  return row ? mapDispatchAuditRow(row) : null;
}

export function getActiveUnknownAttempt(ctx: KernelDbContext, actionId: string): LoomDispatchAuditRecord | null {
  const row = ctx.db
    .prepare(
      `SELECT * FROM loom_dispatch_audit
       WHERE project_id = ? AND action_id = ? AND status = 'unknown'
       ORDER BY created_at DESC LIMIT 1`
    )
    .get(ctx.projectId, actionId) as Record<string, unknown> | undefined;
  return row ? mapDispatchAuditRow(row) : null;
}

export function listFeedbackLedger(ctx: KernelDbContext, limit = LOOM_FEW_SHOT_WINDOW): LoomFeedbackEntry[] {
  const rows = ctx.db
    .prepare(`SELECT * FROM loom_feedback_ledger WHERE project_id = ? ORDER BY created_at DESC LIMIT ?`)
    .all(ctx.projectId, limit) as Array<Record<string, unknown>>;
  return rows.map((r) => mapFeedbackRow(r));
}

// ---------------------------------------------------------------------------
// Shared File, FTS & Cascade Helpers
// ---------------------------------------------------------------------------

export function readDocBodyFile(ctx: KernelDbContext, slug: string): string {
  const docPath = join(ctx.paths.docsDir, `${slug}.md`);
  if (!existsSync(docPath)) return "";
  return readFileSync(docPath, "utf8");
}

export function archiveDocFile(ctx: KernelDbContext, slug: string): void {
  const src = join(ctx.paths.docsDir, `${slug}.md`);
  if (!existsSync(src)) return;
  mkdirSync(ctx.paths.archiveDir, { recursive: true });
  const dst = join(ctx.paths.archiveDir, `${slug}.${Date.now()}.md`);
  renameSync(src, dst);
}

export function allocateUniqueSlug(ctx: KernelDbContext, raw: string): string {
  const base = sanitizeDocSlug(raw);
  let candidate = base;
  let idx = 2;
  const stmt = ctx.db.prepare(`SELECT doc_id FROM loom_doc_index WHERE project_id = ? AND slug = ?`);
  while (stmt.get(ctx.projectId, candidate)) {
    candidate = `${base}-${idx++}`;
  }
  return candidate;
}

export function syncFtsRow(
  ctx: KernelDbContext,
  docId: string,
  title: string,
  tags: string[],
  entityKeys: string[],
  keywordsText: string,
  semanticSummary: string,
  bodyPreview = ""
): void {
  ctx.db.prepare(`DELETE FROM loom_doc_fts WHERE project_id = ? AND doc_id = ?`).run(ctx.projectId, docId);
  ctx.db
    .prepare(
      `INSERT INTO loom_doc_fts (
        project_id, doc_id, title, tags_text, entity_keys_text, keywords_text, semantic_summary, body_preview
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      ctx.projectId,
      docId,
      title,
      tags.join(" "),
      entityKeys.join(" "),
      keywordsText,
      semanticSummary,
      bodyPreview.slice(0, 2400)
    );
}

export function mergeClaimsWithConflicts(existing: LoomClaim[], incoming: LoomClaim[]): LoomClaim[] {
  const conflicts = detectClaimSlotConflicts(existing, incoming);
  const conflictSlotPairs = new Set(conflicts.map((c) => `${c.slotKey}|${c.scopeDomain}`));
  const result: LoomClaim[] = existing.map((c) => {
    if (conflictSlotPairs.has(`${c.slotKey}|${c.scopeDomain}`) && c.lifecycle !== "superseded") {
      return { ...c, lifecycle: "disputed" };
    }
    return c;
  });
  const byId = new Map(result.map((c, idx) => [c.claimId, idx]));
  for (const inc of incoming) {
    const marked: LoomClaim = conflictSlotPairs.has(`${inc.slotKey}|${inc.scopeDomain}`)
      ? { ...inc, lifecycle: "disputed" }
      : inc;
    const existingIdx = byId.get(marked.claimId);
    if (existingIdx !== undefined) result[existingIdx] = marked;
    else result.push(marked);
  }
  return result;
}

export function invalidatePendingActionsForAnchors(
  ctx: KernelDbContext,
  anchorIds: string[],
  reason: string
): string[] {
  const targetSet = new Set(anchorIds);
  const affected: string[] = [];
  const now = new Date().toISOString();
  for (const act of listActions(ctx, [...PENDING_STALE_STATUSES])) {
    if (act.compiledAnchorIds.some((id) => targetSet.has(id))) {
      ctx.db
        .prepare(
          `UPDATE loom_actions
           SET stale_needs_refresh = 1, stale_reason = ?, approval_hash = NULL, updated_at = ?
           WHERE project_id = ? AND action_id = ?`
        )
        .run(reason, now, ctx.projectId, act.actionId);
      affected.push(act.actionId);
    }
  }
  return affected;
}

export function invalidatePendingActionsForInferences(
  ctx: KernelDbContext,
  inferenceIds: string[],
  reason: string
): string[] {
  const targetSet = new Set(inferenceIds);
  const affected: string[] = [];
  const now = new Date().toISOString();
  for (const act of listActions(ctx, [...PENDING_STALE_STATUSES])) {
    if (act.compiledInferenceIds.some((id) => targetSet.has(id))) {
      ctx.db
        .prepare(
          `UPDATE loom_actions
           SET stale_needs_refresh = 1, stale_reason = ?, approval_hash = NULL, updated_at = ?
           WHERE project_id = ? AND action_id = ?`
        )
        .run(reason, now, ctx.projectId, act.actionId);
      affected.push(act.actionId);
    }
  }
  return affected;
}

export function findPrimaryMatterDocId(ctx: KernelDbContext, anchorIds: string[]): string | null {
  const anchorMap = getAllSectionAnchorsMap(ctx);
  for (const aid of anchorIds) {
    const anchor = anchorMap.get(aid);
    if (!anchor) continue;
    const row = ctx.db
      .prepare(`SELECT role FROM loom_doc_index WHERE project_id = ? AND doc_id = ?`)
      .get(ctx.projectId, anchor.docId) as { role: string } | undefined;
    if (row?.role === "matter") return anchor.docId;
  }
  return null;
}

export function getDocIdsReferencedByOpenActions(ctx: KernelDbContext): Set<string> {
  const anchorMap = getAllSectionAnchorsMap(ctx);
  const docIds = new Set<string>();
  for (const act of listActions(ctx, [...ACTIVE_ACTION_STATUSES])) {
    for (const aid of act.compiledAnchorIds) {
      const a = anchorMap.get(aid);
      if (a) docIds.add(a.docId);
    }
  }
  return docIds;
}

export function getAllSectionAnchorsMap(ctx: KernelDbContext): Map<string, LoomSectionAnchor> {
  const rows = ctx.db
    .prepare(`SELECT section_anchors_json FROM loom_doc_semantics WHERE project_id = ?`)
    .all(ctx.projectId) as Array<{ section_anchors_json: string }>;
  const map = new Map<string, LoomSectionAnchor>();
  for (const r of rows) {
    for (const a of parseJson<LoomSectionAnchor[]>(r.section_anchors_json, [])) {
      map.set(a.anchorId, a);
    }
  }
  return map;
}

export function appendFeedbackTx(
  ctx: KernelDbContext,
  entry: Omit<LoomFeedbackEntry, "feedbackId" | "projectId" | "createdAt">
): void {
  const now = new Date().toISOString();
  const feedbackId = `fb_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  ctx.db
    .prepare(
      `INSERT INTO loom_feedback_ledger (
        project_id, feedback_id, kind, audience, channel, doc_kind, summary,
        fact_only, action_id, evidence_version_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      ctx.projectId,
      feedbackId,
      entry.kind,
      entry.audience,
      entry.channel,
      entry.docKind,
      entry.summary,
      entry.factOnly ? 1 : 0,
      entry.actionId,
      entry.evidenceVersionId,
      now
    );
}

// ---------------------------------------------------------------------------
// Row Mappers
// ---------------------------------------------------------------------------

export function mapDocIndexRow(row: Record<string, unknown>): LoomDocIndexRecord {
  return {
    docId: String(row.doc_id),
    projectId: String(row.project_id),
    slug: String(row.slug),
    title: String(row.title),
    role: row.role as LoomDocRole,
    lifecycle: row.lifecycle as LoomLifecycle,
    temperature: row.temperature as LoomTemperature,
    cadence: ((row.cadence as LoomDocCadence | undefined) ?? (row.role === "matter" ? "one_off" : "evergreen")) as LoomDocCadence,
    rhythm: parseJson<LoomDocRhythm | null>(row.rhythm_json, null),
    lastTriggeredCycleKey: row.last_triggered_cycle_key ? String(row.last_triggered_cycle_key) : null,
    entityKeys: parseJson<string[]>(row.entity_keys_json, []),
    tags: parseJson<string[]>(row.tags_json, []),
    keywordsText: String(row.keywords_text ?? ""),
    eventAt: String(row.event_at),
    validFrom: row.valid_from ? String(row.valid_from) : null,
    validUntil: row.valid_until ? String(row.valid_until) : null,
    ownerPrincipal: row.owner_principal ? String(row.owner_principal) : null,
    deciderPrincipal: row.decider_principal ? String(row.decider_principal) : null,
    bodyHash: String(row.body_hash),
    bodyCharCount: Number(row.body_char_count),
    semanticStale: Number(row.semantic_stale) === 1,
    salienceScore: Number(row.salience_score),
    lastHumanEditAt: row.last_human_edit_at ? String(row.last_human_edit_at) : null,
    evidenceIds: parseJson<string[]>(row.evidence_ids_json, []),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function mapDocSemanticsRow(row: Record<string, unknown>): LoomDocSemanticsRecord {
  return {
    docId: String(row.doc_id),
    projectId: String(row.project_id),
    semanticSummary: String(row.semantic_summary ?? ""),
    sectionAnchors: parseJson<LoomSectionAnchor[]>(row.section_anchors_json, []),
    claims: parseJson<LoomClaim[]>(row.claims_json, []),
    openQuestions: parseJson<string[]>(row.open_questions_json, []),
    audienceScope: String(row.audience_scope ?? "internal"),
    sensitivity: (row.sensitivity as LoomDocSemanticsRecord["sensitivity"]) ?? "internal",
    updatedAt: String(row.updated_at),
  };
}

export function mapEvidenceRow(row: Record<string, unknown>): LoomEvidenceRecord {
  return {
    versionId: String(row.version_id),
    projectId: String(row.project_id),
    sourceKind: row.source_kind as LoomEvidenceRecord["sourceKind"],
    sourceLocator: String(row.source_locator),
    channelId: String(row.channel_id),
    isolationKey: String(row.isolation_key),
    mirrorFingerprint: String(row.mirror_fingerprint),
    eventAt: String(row.event_at),
    capturedAt: String(row.captured_at),
    actorPrincipal: row.actor_principal ? String(row.actor_principal) : null,
    isOwnerAction: Number(row.is_owner_action) === 1,
    excerpt: String(row.excerpt),
    contentHash: String(row.content_hash),
    metadata: parseJson<Record<string, unknown>>(row.metadata_json, {}),
  };
}

export function mapInferenceRow(row: Record<string, unknown>): LoomInferenceNode {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    kind: row.kind as LoomInferenceNode["kind"],
    title: String(row.title),
    summary: String(row.summary),
    lifecycle: row.lifecycle as LoomLifecycle,
    slotKey: row.slot_key ? String(row.slot_key) : null,
    scopeDomain: row.scope_domain ? String(row.scope_domain) : null,
    eventAt: String(row.event_at),
    confidence: Number(row.confidence),
    ownerPrincipal: row.owner_principal ? String(row.owner_principal) : null,
    anchorRefs: parseJson<LoomInferenceAnchorRef[]>(row.anchor_refs_json, []),
    evidenceVersionIds: parseJson<string[]>(row.evidence_version_ids_json, []),
    humanEditConflictNote: row.human_edit_conflict_note ? String(row.human_edit_conflict_note) : null,
    rejectedByHuman: Number(row.rejected_by_human) === 1,
    resolvedByHuman: Number(row.resolved_by_human) === 1,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function mapRuleRow(row: Record<string, unknown>): LoomUserRule {
  return {
    ruleId: String(row.rule_id),
    projectId: String(row.project_id),
    origin: row.origin as LoomUserRule["origin"],
    strength: row.strength as LoomUserRule["strength"],
    audience: String(row.audience),
    channel: String(row.channel),
    docKind: String(row.doc_kind),
    statement: String(row.statement),
    sourceDocId: row.source_doc_id ? String(row.source_doc_id) : null,
    sourceAnchorId: row.source_anchor_id ? String(row.source_anchor_id) : null,
    enabled: Number(row.enabled) === 1,
    suppressed: Number(row.suppressed) === 1,
    observationCount: Number(row.observation_count),
    evidenceVersionIds: parseJson<string[]>(row.evidence_version_ids_json, []),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function mapActionRow(row: Record<string, unknown>): LoomActionItem {
  return {
    actionId: String(row.action_id),
    projectId: String(row.project_id),
    actionKind: row.action_kind as LoomActionItem["actionKind"],
    origin:
      row.origin === "user" || String(row.fingerprint ?? "").startsWith("manual:")
        ? "user"
        : "ai",
    domainScope: row.domain_scope === "personal" ? "personal" : "work",
    status: row.status as LoomActionItem["status"],
    dueAt: row.due_at ? String(row.due_at) : null,
    snoozedUntil: row.snoozed_until ? String(row.snoozed_until) : null,
    title: String(row.title),
    shortLabel: String(row.short_label),
    ownerPrincipal: String(row.owner_principal),
    reasoningView: parseJson<LoomReasoningView>(row.reasoning_view_json, {
      origin: "",
      goal: "",
      considerations: "",
      appliedRules: [],
      risks: [],
      simulationCheck: "",
    }),
    compiledAnchorIds: parseJson<string[]>(row.compiled_anchor_ids_json, []),
    compiledInferenceIds: parseJson<string[]>(row.compiled_inference_ids_json, []),
    compiledRuleIds: parseJson<string[]>(row.compiled_rule_ids_json, []),
    evidenceVersionIds: parseJson<string[]>(row.evidence_version_ids_json, []),
    conflictSlotKey: row.conflict_slot_key ? String(row.conflict_slot_key) : null,
    threadKey: row.thread_key ? String(row.thread_key) : null,
    fingerprint: String(row.fingerprint),
    staleNeedsRefresh: Number(row.stale_needs_refresh) === 1,
    staleReason: row.stale_reason ? String(row.stale_reason) : null,
    approvalHash: row.approval_hash ? String(row.approval_hash) : null,
    aiDraftText: row.ai_draft_text !== null ? String(row.ai_draft_text) : null,
    draftText: row.draft_text !== null ? String(row.draft_text) : null,
    dispatchPreview: parseJson<LoomDispatchPreview | null>(row.dispatch_preview_json, null),
    aiExecutionPlan: parseJson<LoomExecutionPlanSpec | null>(row.ai_execution_plan_json, null),
    executionPlan: parseJson<LoomExecutionPlanSpec | null>(row.execution_plan_json, null),
    linkedSessionId: row.linked_session_id ? String(row.linked_session_id) : null,
    executionSummary: row.execution_summary ? String(row.execution_summary) : null,
    producedArtifacts: parseJson<LoomProducedArtifact[]>(row.produced_artifacts_json, []),
    decisionOptions: parseJson<LoomDecisionOption[]>(row.decision_options_json, []),
    chosenOptionId: row.chosen_option_id ? String(row.chosen_option_id) : null,
    chosenSummary: row.chosen_summary ? String(row.chosen_summary) : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function mapDispatchAuditRow(row: Record<string, unknown>): LoomDispatchAuditRecord {
  return {
    attemptId: String(row.attempt_id),
    projectId: String(row.project_id),
    actionId: String(row.action_id),
    approvalHash: String(row.approval_hash),
    adapterKind: row.adapter_kind as LoomDispatchAuditRecord["adapterKind"],
    channelLabel: String(row.channel_label),
    previewJson: String(row.preview_json),
    status: row.status as LoomDispatchAuditRecord["status"],
    receiptId: row.receipt_id ? String(row.receipt_id) : null,
    receiptJson: row.receipt_json ? String(row.receipt_json) : null,
    errorMessage: row.error_message ? String(row.error_message) : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function mapFeedbackRow(row: Record<string, unknown>): LoomFeedbackEntry {
  return {
    feedbackId: String(row.feedback_id),
    projectId: String(row.project_id),
    kind: row.kind as LoomFeedbackEntry["kind"],
    audience: String(row.audience),
    channel: String(row.channel),
    docKind: String(row.doc_kind),
    summary: String(row.summary),
    factOnly: Number(row.fact_only) === 1,
    actionId: row.action_id ? String(row.action_id) : null,
    evidenceVersionId: row.evidence_version_id ? String(row.evidence_version_id) : null,
    createdAt: String(row.created_at),
  };
}
