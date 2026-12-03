import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, existsSync } from "node:fs";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  LOOM_DORMANT_DAYS,
  LOOM_FEW_SHOT_WINDOW,
  LOOM_MAX_DOC_CHARS,
  LOOM_MAX_DOCS,
  LOOM_RULE_GENERALIZE_MIN_SAMPLES,
  type LoomActionItem,
  type LoomActionStatus,
  type LoomClaim,
  type LoomClusterRecord,
  type LoomConsolidateOptions,
  type LoomConsolidateReport,
  type LoomDecisionOption,
  type LoomDispatchAuditRecord,
  type LoomDispatchPreview,
  type LoomDocFullRecord,
  type LoomDocIndexRecord,
  type LoomDocRole,
  type LoomDocSemanticsRecord,
  type LoomDocSummaryCard,
  type LoomEdgeKind,
  type LoomEvidenceRecord,
  type LoomExecutionPlanCategory,
  type LoomExecutionPlanSpec,
  type LoomFeedbackEntry,
  type LoomInferenceAnchorRef,
  type LoomInferenceEdge,
  type LoomInferenceNode,
  type LoomIngestCursor,
  type LoomLifecycle,
  type LoomProducedArtifact,
  type LoomProposeRuleInput,
  type LoomReasoningView,
  type LoomSectionAnchor,
  type LoomSelfAnchor,
  type LoomSenseDeltaItem,
  type LoomStarMapEdge,
  type LoomStarMapNode,
  type LoomStarMapProjection,
  type LoomSubmitActionInput,
  type LoomTemperature,
  type LoomUpsertDocInput,
  type LoomUpsertDocResult,
  type LoomUpsertInferenceInput,
  type LoomUserRule,
} from "../../shared/src/loom-types.js";
import {
  LoomGuardrailError,
  assertActionNotAlreadyHandled,
  assertDispatchAuthorized,
  assertDocCharLimit,
  assertDocCountLimit,
  assertEventTimeMonotonic,
  assertEvidenceRequired,
  assertHumanRuleImmutable,
  assertInferenceHygiene,
  assertNotThirdPartyOwnerDoc,
  assertOwnerAccountableForAction,
  assertSingleSourceIsolation,
  assertValidCaseDocument,
  classifyDraftEdit,
  computeApprovalHash,
  computeMirrorFingerprint,
  detectClaimSlotConflicts,
  sha256Hex,
} from "./guardrails.js";
import {
  computeBodyHash,
  diffSectionAnchors,
  mergeAiUpdateWithHumanProtection,
  parseMarkdownSections,
  sanitizeDocSlug,
} from "./markdown-sections.js";
import { type LoomSpacePaths, openLoomDatabase, runImmediateTx } from "./schema.js";

const ACTIVE_ACTION_STATUSES = new Set([
  "pending",
  "draft_saved",
  "plan_saved",
  "issued",
  "executing",
  "awaiting_review",
  "unknown",
]);
const PENDING_STALE_STATUSES = new Set(["pending", "draft_saved", "plan_saved"]);

function writeFileAtomicallySync(filePath: string, content: string): void {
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

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export interface LoomKernelOptions {
  dataRoot: string;
  projectId: string;
}

export class LoomKernel {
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
    const row = this.db
      .prepare(`SELECT * FROM loom_self_anchor WHERE project_id = ?`)
      .get(this.projectId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      projectId: String(row.project_id),
      ownerPrincipal: String(row.owner_principal),
      ownerName: String(row.owner_name),
      ownerAliases: parseJson<string[]>(row.owner_aliases_json, []),
      role: String(row.role ?? ""),
      goal: String(row.goal ?? ""),
      bias: String(row.bias ?? ""),
      updatedAt: String(row.updated_at),
    };
  }

  setSelfAnchor(input: {
    ownerPrincipal: string;
    ownerName: string;
    ownerAliases?: string[];
    role?: string;
    goal?: string;
    bias?: string;
  }): LoomSelfAnchor {
    const now = new Date().toISOString();
    const record: LoomSelfAnchor = {
      projectId: this.projectId,
      ownerPrincipal: input.ownerPrincipal.trim(),
      ownerName: input.ownerName.trim(),
      ownerAliases: [...new Set((input.ownerAliases ?? []).map((a) => a.trim()).filter(Boolean))],
      role: (input.role ?? "").trim(),
      goal: (input.goal ?? "").trim(),
      bias: (input.bias ?? "").trim(),
      updatedAt: now,
    };
    runImmediateTx(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO loom_self_anchor (project_id, owner_principal, owner_name, owner_aliases_json, role, goal, bias, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(project_id) DO UPDATE SET
             owner_principal = excluded.owner_principal,
             owner_name = excluded.owner_name,
             owner_aliases_json = excluded.owner_aliases_json,
             role = excluded.role,
             goal = excluded.goal,
             bias = excluded.bias,
             updated_at = excluded.updated_at`
        )
        .run(
          this.projectId,
          record.ownerPrincipal,
          record.ownerName,
          JSON.stringify(record.ownerAliases),
          record.role,
          record.goal,
          record.bias,
          record.updatedAt
        );
    });
    return record;
  }

  getIngestCursor(sourceKey: string): LoomIngestCursor | null {
    const row = this.db
      .prepare(`SELECT * FROM loom_ingest_cursors WHERE project_id = ? AND source_key = ?`)
      .get(this.projectId, sourceKey) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      projectId: String(row.project_id),
      sourceKey: String(row.source_key),
      cursorValue: String(row.cursor_value),
      contentHash: row.content_hash ? String(row.content_hash) : null,
      updatedAt: String(row.updated_at),
    };
  }

  setIngestCursor(sourceKey: string, cursorValue: string, contentHash?: string | null): LoomIngestCursor {
    const now = new Date().toISOString();
    runImmediateTx(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO loom_ingest_cursors (project_id, source_key, cursor_value, content_hash, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(project_id, source_key) DO UPDATE SET
             cursor_value = excluded.cursor_value,
             content_hash = excluded.content_hash,
             updated_at = excluded.updated_at`
        )
        .run(this.projectId, sourceKey, cursorValue, contentHash ?? null, now);
    });
    return {
      projectId: this.projectId,
      sourceKey,
      cursorValue,
      contentHash: contentHash ?? null,
      updatedAt: now,
    };
  }

  // -------------------------------------------------------------------------
  // Primitive #1: loom_sense_delta
  // -------------------------------------------------------------------------

  senseDelta(candidates: LoomSenseDeltaItem[] = []): {
    hasChanges: boolean;
    unseenItems: LoomSenseDeltaItem[];
    docCount: number;
    maxDocs: number;
    staleDocIds: string[];
    pendingActionCount: number;
  } {
    const unseenItems: LoomSenseDeltaItem[] = [];
    for (const item of candidates) {
      const mirrorFp = computeMirrorFingerprint({
        sourceKind: item.sourceKind,
        eventAt: item.eventAt,
        actorPrincipal: item.actorPrincipal,
        excerpt: item.excerpt,
      });
      const existing = this.db
        .prepare(`SELECT version_id FROM loom_evidence WHERE project_id = ? AND mirror_fingerprint = ?`)
        .get(this.projectId, mirrorFp);
      if (!existing) unseenItems.push(item);
    }
    const docCount = this.countDocs();
    const staleRows = this.db
      .prepare(`SELECT doc_id FROM loom_doc_index WHERE project_id = ? AND semantic_stale = 1`)
      .all(this.projectId) as Array<{ doc_id: string }>;
    const pendingRow = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM loom_actions WHERE project_id = ? AND status IN ('pending', 'draft_saved')`)
      .get(this.projectId) as { cnt: number };

    return {
      hasChanges: unseenItems.length > 0 || staleRows.length > 0,
      unseenItems,
      docCount,
      maxDocs: LOOM_MAX_DOCS,
      staleDocIds: staleRows.map((r) => r.doc_id),
      pendingActionCount: Number(pendingRow.cnt ?? 0),
    };
  }

  // -------------------------------------------------------------------------
  // Primitive #2: loom_list_clusters
  // -------------------------------------------------------------------------

  listClusters(): LoomClusterRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM loom_clusters WHERE project_id = ? ORDER BY salience_score DESC, updated_at DESC`)
      .all(this.projectId) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      clusterId: String(row.cluster_id),
      projectId: String(row.project_id),
      title: String(row.title),
      summary: String(row.summary),
      salienceScore: Number(row.salience_score),
      docIds: parseJson<string[]>(row.doc_ids_json, []),
      inferenceIds: parseJson<string[]>(row.inference_ids_json, []),
      actionIds: parseJson<string[]>(row.action_ids_json, []),
      updatedAt: String(row.updated_at),
    }));
  }

  // -------------------------------------------------------------------------
  // Primitive #3: loom_search_docs (Index Layer + FTS5 + CJK substring fallback)
  // -------------------------------------------------------------------------

  searchDocs(params: {
    query?: string;
    role?: LoomDocRole;
    lifecycle?: LoomLifecycle;
    includeCold?: boolean;
    limit?: number;
  } = {}): LoomDocSummaryCard[] {
    const limit = Math.max(1, Math.min(params.limit ?? 20, LOOM_MAX_DOCS));
    const where: string[] = ["i.project_id = ?"];
    const args: Array<string | number> = [this.projectId];

    if (!params.includeCold) {
      where.push("i.temperature != 'cold'");
    }
    if (params.role) {
      where.push("i.role = ?");
      args.push(params.role);
    }
    if (params.lifecycle) {
      where.push("i.lifecycle = ?");
      args.push(params.lifecycle);
    }

    const q = (params.query ?? "").trim();
    let ftsDocIds: Set<string> | null = null;
    if (q) {
      ftsDocIds = new Set<string>();
      const tokens = q
        .replace(/[^\p{L}\p{N}_-]+/gu, " ")
        .trim()
        .split(/\s+/)
        .filter(Boolean);
      if (tokens.length > 0) {
        const ftsExpr = tokens.map((t) => `"${t.replace(/"/g, "")}"*`).join(" OR ");
        try {
          const hits = this.db
            .prepare(`SELECT doc_id FROM loom_doc_fts WHERE project_id = ? AND loom_doc_fts MATCH ? LIMIT 100`)
            .all(this.projectId, ftsExpr) as Array<{ doc_id: string }>;
          for (const h of hits) ftsDocIds.add(h.doc_id);
        } catch {
          // FTS syntax edge-case falls back to LIKE below
        }
      }
      // Always complement FTS5 with CJK-safe substring search
      const likePattern = `%${q}%`;
      const likeHits = this.db
        .prepare(
          `SELECT i.doc_id
           FROM loom_doc_index i
           JOIN loom_doc_semantics s ON s.project_id = i.project_id AND s.doc_id = i.doc_id
           WHERE i.project_id = ?
             AND (i.title LIKE ? OR i.keywords_text LIKE ? OR i.tags_json LIKE ? OR i.entity_keys_json LIKE ? OR s.semantic_summary LIKE ?)`
        )
        .all(this.projectId, likePattern, likePattern, likePattern, likePattern, likePattern) as Array<{ doc_id: string }>;
      for (const h of likeHits) ftsDocIds.add(h.doc_id);

      if (ftsDocIds.size === 0) return [];
    }

    const rows = this.db
      .prepare(
        `SELECT i.*, s.semantic_summary
         FROM loom_doc_index i
         JOIN loom_doc_semantics s ON s.project_id = i.project_id AND s.doc_id = i.doc_id
         WHERE ${where.join(" AND ")}
         ORDER BY
           CASE i.temperature WHEN 'hot' THEN 0 WHEN 'warm' THEN 1 ELSE 2 END,
           i.salience_score DESC,
           i.event_at DESC`
      )
      .all(...args) as Array<Record<string, unknown>>;

    const filtered = ftsDocIds ? rows.filter((r) => ftsDocIds!.has(String(r.doc_id))) : rows;
    return filtered.slice(0, limit).map((row) => ({
      docId: String(row.doc_id),
      slug: String(row.slug),
      title: String(row.title),
      role: row.role as LoomDocRole,
      lifecycle: row.lifecycle as LoomLifecycle,
      temperature: row.temperature as LoomTemperature,
      semanticSummary: String(row.semantic_summary ?? ""),
      eventAt: String(row.event_at),
      bodyCharCount: Number(row.body_char_count),
      semanticStale: Number(row.semantic_stale) === 1,
      salienceScore: Number(row.salience_score),
      tags: parseJson<string[]>(row.tags_json, []),
      updatedAt: String(row.updated_at),
    }));
  }

  // -------------------------------------------------------------------------
  // Primitive #4: loom_read_doc (Anti-drift fallback to Body when semantic_stale=1)
  // -------------------------------------------------------------------------

  readDoc(docIdOrSlug: string, layer: "semantic" | "body" | "full" = "semantic"): LoomDocFullRecord | null {
    const indexRow = this.db
      .prepare(`SELECT * FROM loom_doc_index WHERE project_id = ? AND (doc_id = ? OR slug = ?)`)
      .get(this.projectId, docIdOrSlug, docIdOrSlug) as Record<string, unknown> | undefined;
    if (!indexRow) return null;

    const index = this.mapDocIndexRow(indexRow);
    const semRow = this.db
      .prepare(`SELECT * FROM loom_doc_semantics WHERE project_id = ? AND doc_id = ?`)
      .get(this.projectId, index.docId) as Record<string, unknown> | undefined;
    if (!semRow) return null;
    const semantics = this.mapDocSemanticsRow(semRow);

    const needsBody = layer === "body" || layer === "full" || index.semanticStale;
    const body = needsBody ? this.readDocBodyFile(index.slug) : "";
    const staleFallbackUsed = layer === "semantic" && index.semanticStale;

    return {
      index,
      semantics,
      body,
      staleFallbackUsed,
    };
  }

  // -------------------------------------------------------------------------
  // Primitive #5: loom_traverse_inferences (1-2 hop graph + paragraph anchors)
  // -------------------------------------------------------------------------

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
    const hops = params.hops === 2 ? 2 : 1;
    const seedSet = new Set<string>();

    if (params.seedIds && params.seedIds.length > 0) {
      for (const id of params.seedIds) seedSet.add(id);
    } else if (params.slotKey) {
      const rows = this.db
        .prepare(`SELECT id FROM loom_inferences WHERE project_id = ? AND slot_key = ?`)
        .all(this.projectId, params.slotKey) as Array<{ id: string }>;
      for (const r of rows) seedSet.add(r.id);
    } else {
      const rows = this.db
        .prepare(`SELECT id FROM loom_inferences WHERE project_id = ? AND lifecycle != 'superseded' ORDER BY event_at DESC LIMIT 20`)
        .all(this.projectId) as Array<{ id: string }>;
      for (const r of rows) seedSet.add(r.id);
    }

    const visited = new Set<string>(seedSet);
    let frontier = [...seedSet];
    const allEdges = this.listInferenceEdges();

    for (let h = 0; h < hops; h++) {
      const next: string[] = [];
      for (const cur of frontier) {
        for (const e of allEdges) {
          if (e.sourceId === cur && !visited.has(e.targetId)) {
            visited.add(e.targetId);
            next.push(e.targetId);
          } else if (e.targetId === cur && !visited.has(e.sourceId)) {
            visited.add(e.sourceId);
            next.push(e.sourceId);
          }
        }
      }
      frontier = next;
    }

    const allInfs = this.listInferences().filter((inf) => {
      if (!visited.has(inf.id)) return false;
      if (!params.includeRejected && inf.rejectedByHuman) return false;
      return true;
    });
    const infIds = new Set(allInfs.map((i) => i.id));
    const edges = allEdges.filter((e) => infIds.has(e.sourceId) && infIds.has(e.targetId));

    const anchorMap = this.getAllSectionAnchorsMap();
    const usedAnchors: LoomSectionAnchor[] = [];
    const seenAnchors = new Set<string>();
    for (const inf of allInfs) {
      for (const ref of inf.anchorRefs) {
        const a = anchorMap.get(ref.anchorId);
        if (a && !seenAnchors.has(a.anchorId)) {
          seenAnchors.add(a.anchorId);
          usedAnchors.push(a);
        }
      }
    }

    return { inferences: allInfs, edges, anchors: usedAnchors };
  }

  // -------------------------------------------------------------------------
  // Primitive #6: loom_get_user_context (Self + Human Rules > AI Rules + Few-Shot)
  // -------------------------------------------------------------------------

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
    const selfAnchor = this.getSelfAnchor();
    const allRules = this.listRules({ includeDisabled: false, includeSuppressed: false });
    const matchBucket = (ruleValue: string, queryValue?: string) => {
      if (!queryValue || !queryValue.trim()) return true;
      const rv = ruleValue.trim().toLowerCase();
      const qv = queryValue.trim().toLowerCase();
      return rv === "*" || rv === "all" || rv === "通用" || rv === qv || qv.includes(rv) || rv.includes(qv);
    };

    const matched = allRules.filter(
      (r) =>
        matchBucket(r.audience, params.audience) &&
        matchBucket(r.channel, params.channel) &&
        matchBucket(r.docKind, params.docKind)
    );
    const humanRules = matched.filter((r) => r.origin === "human_authored");
    const aiRules = matched.filter((r) => r.origin === "ai_learned");

    // Recent ~20 non-fact-only feedback samples as immediate Few-Shot
    const fbRows = this.db
      .prepare(
        `SELECT * FROM loom_feedback_ledger
         WHERE project_id = ? AND fact_only = 0
         ORDER BY created_at DESC LIMIT ?`
      )
      .all(this.projectId, LOOM_FEW_SHOT_WINDOW) as Array<Record<string, unknown>>;

    const recentFewShot = fbRows
      .map((r) => this.mapFeedbackRow(r))
      .filter(
        (fb) =>
          matchBucket(fb.audience, params.audience) &&
          matchBucket(fb.channel, params.channel) &&
          matchBucket(fb.docKind, params.docKind)
      );

    return { selfAnchor, humanRules, aiRules, recentFewShot };
  }

  // -------------------------------------------------------------------------
  // Primitive #7: loom_read_evidence
  // -------------------------------------------------------------------------

  readEvidence(versionIds: string[]): LoomEvidenceRecord[] {
    if (versionIds.length === 0) return [];
    const results: LoomEvidenceRecord[] = [];
    const stmt = this.db.prepare(`SELECT * FROM loom_evidence WHERE project_id = ? AND version_id = ?`);
    for (const id of new Set(versionIds)) {
      const row = stmt.get(this.projectId, id) as Record<string, unknown> | undefined;
      if (row) results.push(this.mapEvidenceRow(row));
    }
    return results;
  }

  // -------------------------------------------------------------------------
  // Primitive #8: loom_record_evidence (Cross-channel mirror dedup + isolation)
  // -------------------------------------------------------------------------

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
    const mirrorFp = computeMirrorFingerprint({
      sourceKind: input.sourceKind,
      eventAt: input.eventAt,
      actorPrincipal: input.actorPrincipal,
      excerpt: input.excerpt,
    });

    const existingRow = this.db
      .prepare(`SELECT * FROM loom_evidence WHERE project_id = ? AND mirror_fingerprint = ?`)
      .get(this.projectId, mirrorFp) as Record<string, unknown> | undefined;
    if (existingRow) {
      return { record: this.mapEvidenceRow(existingRow), deduplicated: true };
    }

    const now = new Date().toISOString();
    const versionId = `ev_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const contentHash = sha256Hex(input.excerpt);

    const record: LoomEvidenceRecord = {
      versionId,
      projectId: this.projectId,
      sourceKind: input.sourceKind,
      sourceLocator: input.sourceLocator,
      channelId: input.channelId,
      isolationKey: input.isolationKey,
      mirrorFingerprint: mirrorFp,
      eventAt: input.eventAt,
      capturedAt: now,
      actorPrincipal: input.actorPrincipal ?? null,
      isOwnerAction: Boolean(input.isOwnerAction),
      excerpt: input.excerpt,
      contentHash,
      metadata: input.metadata ?? {},
    };

    runImmediateTx(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO loom_evidence (
            project_id, version_id, source_kind, source_locator, channel_id, isolation_key,
            mirror_fingerprint, event_at, captured_at, actor_principal, is_owner_action,
            excerpt, content_hash, metadata_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          this.projectId,
          record.versionId,
          record.sourceKind,
          record.sourceLocator,
          record.channelId,
          record.isolationKey,
          record.mirrorFingerprint,
          record.eventAt,
          record.capturedAt,
          record.actorPrincipal,
          record.isOwnerAction ? 1 : 0,
          record.excerpt,
          record.contentHash,
          JSON.stringify(record.metadata)
        );
    });

    return { record, deduplicated: false };
  }

  // -------------------------------------------------------------------------
  // Primitive #9: loom_upsert_doc (Pure Body + Anchors + 3-Hit Protection + Cascades)
  // -------------------------------------------------------------------------

  upsertDoc(input: LoomUpsertDocInput): LoomUpsertDocResult {
    // Guardrail #1: Evidence required and must exist in project's loom_evidence
    assertEvidenceRequired(input.evidenceVersionIds, `文档《${input.title}》`);
    const evidenceRows = this.readEvidence(input.evidenceVersionIds);
    if (evidenceRows.length === 0) {
      throw new LoomGuardrailError(
        "EVIDENCE_NOT_FOUND",
        `铁律 #1 拦截：引用的原件切片不存在于当前空间（${input.evidenceVersionIds.join(", ")}）`
      );
    }

    // Guardrail #3: Owner Block & Single-Source Isolation
    const selfAnchor = this.getSelfAnchor();
    assertNotThirdPartyOwnerDoc(selfAnchor, input.role, input.title, input.entityKeys ?? []);
    assertSingleSourceIsolation(evidenceRows, input.isolationKey);

    // Case anti-bloat rule
    assertValidCaseDocument(input.role, input.title, input.body, input.caseMeta);

    // Guardrail #6: Char limit pre-check
    assertDocCharLimit(input.body);

    const existing = input.docId
      ? this.readDoc(input.docId, "full")
      : input.slug
        ? this.readDoc(input.slug, "full")
        : null;

    const isNew = !existing;
    if (isNew) {
      assertDocCountLimit(this.countDocs(), true, this.listColdEvictionCandidates());
    } else if (input.baseBodyHash && existing.index.bodyHash !== input.baseBodyHash) {
      throw new LoomGuardrailError(
        "OPTIMISTIC_LOCK_CONFLICT",
        `文档《${existing.index.title}》正文版本已变更，请重新读取最新正文后再合并更新`
      );
    }

    const docId = existing ? existing.index.docId : (input.docId?.trim() || `doc_${randomUUID().replace(/-/g, "").slice(0, 12)}`);
    const slug = existing ? existing.index.slug : this.allocateUniqueSlug(input.slug || input.title);
    const now = new Date().toISOString();

    // Section 6.1 #7: Prevent auto-recreating a user-deleted doc from old evidence unless newer decision arrives
    if (isNew) {
      const tombstone = this.db
        .prepare(
          `SELECT created_at FROM loom_sticky_dismissals
           WHERE project_id = ? AND fingerprint = ? AND reason_kind = 'deleted_doc'`
        )
        .get(this.projectId, `doc:${slug}`) as { created_at: string } | undefined;
      if (tombstone) {
        const hasNewerEvidence = evidenceRows.some((e) => e.eventAt > tombstone.created_at);
        if (!hasNewerEvidence) {
          throw new LoomGuardrailError(
            "DELETED_DOC_TOMBSTONE",
            `文档《${input.title}》已被用户手动删除，禁止基于旧证据自动复建（除非出现晚于删除时间的新决定）`
          );
        }
        this.db
          .prepare(
            `DELETE FROM loom_sticky_dismissals WHERE project_id = ? AND fingerprint = ? AND reason_kind = 'deleted_doc'`
          )
          .run(this.projectId, `doc:${slug}`);
      }
    }

    let finalBody: string;
    let finalAnchors: LoomSectionAnchor[];
    let sectionDiff: LoomUpsertDocResult["sectionDiff"];
    let humanEditConflicts: LoomUpsertDocResult["humanEditConflicts"] = [];

    if (!existing) {
      const parsed = parseMarkdownSections(docId, input.body, input.title);
      assertDocCharLimit(parsed.cleanBody);
      finalBody = parsed.cleanBody;
      finalAnchors = parsed.sections.map((s) => ({
        anchorId: s.anchorId,
        docId,
        sectionHeading: s.sectionHeading,
        paragraphHash: s.paragraphHash,
        excerpt: s.excerpt,
        evidenceVersionIds: [...new Set(input.evidenceVersionIds)],
        humanEditedAt: null,
        conflictHitCount: 0,
        conflictEvidenceIds: [],
      }));
      sectionDiff = {
        unchanged: [],
        modified: [],
        added: finalAnchors.map((a) => a.anchorId),
        deleted: [],
      };
    } else {
      const merged = mergeAiUpdateWithHumanProtection({
        docId,
        title: input.title,
        existingBody: existing.body,
        existingAnchors: existing.semantics.sectionAnchors,
        proposedBody: input.body,
        newEvidenceVersionIds: input.evidenceVersionIds,
        newEventAt: input.eventAt,
      });
      finalBody = merged.mergedBody;
      finalAnchors = merged.mergedAnchors;
      sectionDiff = merged.sectionDiff;
      humanEditConflicts = merged.humanEditConflicts;
    }

    const finalBodyHash = computeBodyHash(finalBody);
    const defaultAnchorId = finalAnchors[0]?.anchorId ?? `${docId}::overview`;
    const incomingClaims: LoomClaim[] = (input.claims ?? []).map((c) => {
      assertInferenceHygiene(c.statement, evidenceRows);
      return {
        ...c,
        claimId: c.claimId || `clm_${randomUUID().replace(/-/g, "").slice(0, 10)}`,
        anchorId: finalAnchors.some((a) => a.anchorId === c.anchorId) ? c.anchorId : defaultAnchorId,
      };
    });

    const mergedClaims = existing
      ? this.mergeClaimsWithConflicts(existing.semantics.claims, incomingClaims)
      : incomingClaims;

    const hasDisputedClaim = mergedClaims.some((c) => c.lifecycle === "disputed");
    const lifecycle: LoomLifecycle = input.lifecycle ?? (hasDisputedClaim ? "disputed" : existing?.index.lifecycle ?? "active");
    const temperature: LoomTemperature = input.temperature ?? existing?.index.temperature ?? "hot";
    const entityKeys = [...new Set([...(existing?.index.entityKeys ?? []), ...(input.entityKeys ?? [])])];
    const tags = [...new Set([...(existing?.index.tags ?? []), ...(input.tags ?? [])])];
    const evidenceIds = [...new Set([...(existing?.index.evidenceIds ?? []), ...input.evidenceVersionIds])];
    const keywordsText = [
      input.title,
      ...tags,
      ...entityKeys,
      ...finalAnchors.map((a) => a.sectionHeading),
    ].join(" ");
    const eventAt = existing && Date.parse(existing.index.eventAt) > Date.parse(input.eventAt)
      ? existing.index.eventAt
      : input.eventAt;

    let invalidatedActionIds: string[] = [];

    // Atomic file write + SQLite transaction
    const docPath = join(this.paths.docsDir, `${slug}.md`);
    writeFileAtomicallySync(docPath, finalBody);

    runImmediateTx(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO loom_doc_index (
            project_id, doc_id, slug, title, role, lifecycle, temperature,
            entity_keys_json, tags_json, keywords_text, event_at, valid_from, valid_until,
            owner_principal, decider_principal, body_hash, body_char_count, semantic_stale,
            salience_score, last_human_edit_at, evidence_ids_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)
          ON CONFLICT(project_id, doc_id) DO UPDATE SET
            title = excluded.title,
            role = excluded.role,
            lifecycle = excluded.lifecycle,
            temperature = excluded.temperature,
            entity_keys_json = excluded.entity_keys_json,
            tags_json = excluded.tags_json,
            keywords_text = excluded.keywords_text,
            event_at = excluded.event_at,
            valid_from = excluded.valid_from,
            valid_until = excluded.valid_until,
            owner_principal = excluded.owner_principal,
            decider_principal = excluded.decider_principal,
            body_hash = excluded.body_hash,
            body_char_count = excluded.body_char_count,
            semantic_stale = 0,
            salience_score = excluded.salience_score,
            evidence_ids_json = excluded.evidence_ids_json,
            updated_at = excluded.updated_at`
        )
        .run(
          this.projectId,
          docId,
          slug,
          input.title.trim(),
          input.role,
          lifecycle,
          temperature,
          JSON.stringify(entityKeys),
          JSON.stringify(tags),
          keywordsText,
          eventAt,
          input.validFrom ?? existing?.index.validFrom ?? null,
          input.validUntil ?? existing?.index.validUntil ?? null,
          input.ownerPrincipal ?? existing?.index.ownerPrincipal ?? null,
          input.deciderPrincipal ?? existing?.index.deciderPrincipal ?? null,
          finalBodyHash,
          finalBody.length,
          input.salienceScore ?? existing?.index.salienceScore ?? 0.7,
          existing?.index.lastHumanEditAt ?? null,
          JSON.stringify(evidenceIds),
          existing?.index.createdAt ?? now,
          now
        );

      this.db
        .prepare(
          `INSERT INTO loom_doc_semantics (
            project_id, doc_id, semantic_summary, section_anchors_json, claims_json,
            open_questions_json, audience_scope, sensitivity, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(project_id, doc_id) DO UPDATE SET
            semantic_summary = excluded.semantic_summary,
            section_anchors_json = excluded.section_anchors_json,
            claims_json = excluded.claims_json,
            open_questions_json = excluded.open_questions_json,
            audience_scope = excluded.audience_scope,
            sensitivity = excluded.sensitivity,
            updated_at = excluded.updated_at`
        )
        .run(
          this.projectId,
          docId,
          input.semanticSummary.trim(),
          JSON.stringify(finalAnchors),
          JSON.stringify(mergedClaims),
          JSON.stringify(input.openQuestions ?? existing?.semantics.openQuestions ?? []),
          input.audienceScope ?? existing?.semantics.audienceScope ?? "internal",
          input.sensitivity ?? existing?.semantics.sensitivity ?? "internal",
          now
        );

      this.syncFtsRow(docId, input.title.trim(), tags, entityKeys, keywordsText, input.semanticSummary.trim());

      // Section 6.1 Cascade: mark dependent pending actions stale & invalidate old approval hash!
      const changedAnchors = [...sectionDiff.modified, ...sectionDiff.deleted];
      if (changedAnchors.length > 0) {
        invalidatedActionIds = this.invalidatePendingActionsForAnchors(
          changedAnchors,
          `脉络文档《${input.title.trim()}》支撑段落已更新`
        );
      }
    });

    const doc = this.readDoc(docId, "full")!;
    return {
      doc,
      created: isNew,
      sectionDiff,
      humanEditConflicts,
      invalidatedActionIds,
    };
  }

  // -------------------------------------------------------------------------
  // Section 6.1 Human Doc Operations: humanEditDoc / mergeDocs / deleteDoc
  // -------------------------------------------------------------------------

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
    const existing = this.readDoc(params.docId, "full");
    if (!existing) throw new Error(`找不到脉络文档：${params.docId}`);
    assertDocCharLimit(params.body);

    const nextTitle = (params.title ?? existing.index.title).trim();
    const parsed = parseMarkdownSections(existing.index.docId, params.body, nextTitle);
    assertDocCharLimit(parsed.cleanBody);

    const diff = diffSectionAnchors(existing.semantics.sectionAnchors, parsed.sections);
    const prevById = new Map(existing.semantics.sectionAnchors.map((a) => [a.anchorId, a]));
    const now = new Date().toISOString();

    const updatedAnchors: LoomSectionAnchor[] = parsed.sections.map((sec) => {
      const prev = prevById.get(sec.anchorId);
      const changed = !prev || prev.paragraphHash !== sec.paragraphHash;
      if (changed) {
        // User edited this section -> enter soft protection with conflictHitCount = 0
        return {
          anchorId: sec.anchorId,
          docId: existing.index.docId,
          sectionHeading: sec.sectionHeading,
          paragraphHash: sec.paragraphHash,
          excerpt: sec.excerpt,
          evidenceVersionIds: prev?.evidenceVersionIds ?? [],
          humanEditedAt: now,
          conflictHitCount: 0,
          conflictEvidenceIds: [],
        };
      }
      return prev;
    });

    const nextBodyHash = computeBodyHash(parsed.cleanBody);
    const docPath = join(this.paths.docsDir, `${existing.index.slug}.md`);
    writeFileAtomicallySync(docPath, parsed.cleanBody);

    let invalidatedActionIds: string[] = [];

    runImmediateTx(this.db, () => {
      // Mark semantic_stale = 1 immediately so AI reads latest Body until refreshed!
      this.db
        .prepare(
          `UPDATE loom_doc_index
           SET title = ?, body_hash = ?, body_char_count = ?, semantic_stale = 1, last_human_edit_at = ?, updated_at = ?
           WHERE project_id = ? AND doc_id = ?`
        )
        .run(nextTitle, nextBodyHash, parsed.cleanBody.length, now, now, this.projectId, existing.index.docId);

      this.db
        .prepare(`UPDATE loom_doc_semantics SET section_anchors_json = ?, updated_at = ? WHERE project_id = ? AND doc_id = ?`)
        .run(JSON.stringify(updatedAnchors), now, this.projectId, existing.index.docId);

      const touchedAnchors = [...diff.modified, ...diff.deleted];
      if (touchedAnchors.length > 0) {
        invalidatedActionIds = this.invalidatePendingActionsForAnchors(
          touchedAnchors,
          `你已手动修订《${nextTitle}》的相关依据段落，旧草稿审批已作废`
        );
      }

      if (
        params.recordFeedback !== false &&
        (diff.modified.length > 0 || diff.added.length > 0 || diff.deleted.length > 0)
      ) {
        this.appendFeedbackTx({
          kind: "human_edit",
          audience: existing.semantics.audienceScope,
          channel: "loom_doc",
          docKind: existing.index.role,
          summary: `用户手工修订文档《${nextTitle}》（变更 ${diff.modified.length} 段、新增 ${diff.added.length} 段、删减 ${diff.deleted.length} 段）`,
          factOnly: false,
          actionId: null,
          evidenceVersionId: null,
        });
      }
    });

    return {
      doc: this.readDoc(existing.index.docId, "full")!,
      modifiedAnchors: diff.modified,
      deletedAnchors: diff.deleted,
      invalidatedActionIds,
    };
  }

  mergeDocs(params: {
    sourceDocIds: string[];
    targetDocId: string;
    mergedTitle?: string;
    mergedBody: string;
    mergedSummary: string;
  }): { targetDoc: LoomDocFullRecord; removedDocIds: string[]; repointedEdgeCount: number } {
    const target = this.readDoc(params.targetDocId, "full");
    if (!target) throw new Error(`合并目标文档不存在：${params.targetDocId}`);
    assertDocCharLimit(params.mergedBody);

    const sources = params.sourceDocIds
      .filter((id) => id !== params.targetDocId)
      .map((id) => this.readDoc(id, "full"))
      .filter((d): d is LoomDocFullRecord => d !== null);
    if (sources.length === 0) {
      return { targetDoc: target, removedDocIds: [], repointedEdgeCount: 0 };
    }

    const nextTitle = (params.mergedTitle ?? target.index.title).trim();
    const parsed = parseMarkdownSections(target.index.docId, params.mergedBody, nextTitle);
    assertDocCharLimit(parsed.cleanBody);

    const allEvidenceIds = new Set<string>(target.index.evidenceIds);
    const allTags = new Set<string>(target.index.tags);
    const allEntities = new Set<string>(target.index.entityKeys);
    const removedDocIds = new Set<string>();
    const oldAnchorToNewAnchor = new Map<string, string>();
    const defaultTargetAnchorId = parsed.sections[0]?.anchorId ?? `${target.index.docId}::overview`;

    for (const src of sources) {
      removedDocIds.add(src.index.docId);
      for (const ev of src.index.evidenceIds) allEvidenceIds.add(ev);
      for (const t of src.index.tags) allTags.add(t);
      for (const e of src.index.entityKeys) allEntities.add(e);
      for (const oldAnchor of src.semantics.sectionAnchors) {
        const matched = parsed.sections.find((s) => s.sectionHeading === oldAnchor.sectionHeading);
        oldAnchorToNewAnchor.set(oldAnchor.anchorId, matched?.anchorId ?? defaultTargetAnchorId);
      }
    }

    const nextAnchors: LoomSectionAnchor[] = parsed.sections.map((sec) => {
      const prev = target.semantics.sectionAnchors.find((a) => a.anchorId === sec.anchorId);
      return {
        anchorId: sec.anchorId,
        docId: target.index.docId,
        sectionHeading: sec.sectionHeading,
        paragraphHash: sec.paragraphHash,
        excerpt: sec.excerpt,
        evidenceVersionIds: [...allEvidenceIds],
        humanEditedAt: prev?.humanEditedAt ?? null,
        conflictHitCount: prev?.conflictHitCount ?? 0,
        conflictEvidenceIds: prev?.conflictEvidenceIds ?? [],
      };
    });

    const nextBodyHash = computeBodyHash(parsed.cleanBody);
    const now = new Date().toISOString();
    let repointedEdgeCount = 0;

    writeFileAtomicallySync(join(this.paths.docsDir, `${target.index.slug}.md`), parsed.cleanBody);

    runImmediateTx(this.db, () => {
      const keywordsText = [nextTitle, ...allTags, ...allEntities, ...parsed.sections.map((s) => s.sectionHeading)].join(" ");
      this.db
        .prepare(
          `UPDATE loom_doc_index
           SET title = ?, entity_keys_json = ?, tags_json = ?, keywords_text = ?, body_hash = ?,
               body_char_count = ?, semantic_stale = 0, evidence_ids_json = ?, updated_at = ?
           WHERE project_id = ? AND doc_id = ?`
        )
        .run(
          nextTitle,
          JSON.stringify([...allEntities]),
          JSON.stringify([...allTags]),
          keywordsText,
          nextBodyHash,
          parsed.cleanBody.length,
          JSON.stringify([...allEvidenceIds]),
          now,
          this.projectId,
          target.index.docId
        );

      this.db
        .prepare(
          `UPDATE loom_doc_semantics
           SET semantic_summary = ?, section_anchors_json = ?, updated_at = ?
           WHERE project_id = ? AND doc_id = ?`
        )
        .run(params.mergedSummary.trim(), JSON.stringify(nextAnchors), now, this.projectId, target.index.docId);

      this.syncFtsRow(target.index.docId, nextTitle, [...allTags], [...allEntities], keywordsText, params.mergedSummary.trim());

      // Atomic Edge Re-pointing: inferences, pending actions, and rules pointing to merged docs
      for (const inf of this.listInferences()) {
        let changed = false;
        const nextRefs = inf.anchorRefs.map((ref) => {
          if (removedDocIds.has(ref.docId)) {
            changed = true;
            repointedEdgeCount++;
            return {
              ...ref,
              docId: target.index.docId,
              anchorId: oldAnchorToNewAnchor.get(ref.anchorId) ?? defaultTargetAnchorId,
            };
          }
          return ref;
        });
        if (changed) {
          this.db
            .prepare(`UPDATE loom_inferences SET anchor_refs_json = ?, updated_at = ? WHERE project_id = ? AND id = ?`)
            .run(JSON.stringify(nextRefs), now, this.projectId, inf.id);
        }
      }

      for (const act of this.listActions()) {
        let changed = false;
        const nextAnchorIds = act.compiledAnchorIds.map((aid) => {
          const repointed = oldAnchorToNewAnchor.get(aid);
          if (repointed) {
            changed = true;
            repointedEdgeCount++;
            return repointed;
          }
          return aid;
        });
        if (changed) {
          this.db
            .prepare(`UPDATE loom_actions SET compiled_anchor_ids_json = ?, updated_at = ? WHERE project_id = ? AND action_id = ?`)
            .run(JSON.stringify([...new Set(nextAnchorIds)]), now, this.projectId, act.actionId);
        }
      }

      for (const srcId of removedDocIds) {
        this.db
          .prepare(
            `UPDATE loom_user_rules SET source_doc_id = ?, source_anchor_id = ?, updated_at = ?
             WHERE project_id = ? AND source_doc_id = ?`
          )
          .run(target.index.docId, defaultTargetAnchorId, now, this.projectId, srcId);
        this.db.prepare(`DELETE FROM loom_doc_fts WHERE project_id = ? AND doc_id = ?`).run(this.projectId, srcId);
        this.db.prepare(`DELETE FROM loom_doc_index WHERE project_id = ? AND doc_id = ?`).run(this.projectId, srcId);
      }
    });

    // Archive merged source markdown files cleanly outside active docs/
    for (const src of sources) {
      this.archiveDocFile(src.index.slug);
    }

    return {
      targetDoc: this.readDoc(target.index.docId, "full")!,
      removedDocIds: [...removedDocIds],
      repointedEdgeCount,
    };
  }

  deleteDoc(docId: string): {
    deleted: boolean;
    detachedInferenceIds: string[];
    cancelledActionIds: string[];
  } {
    const existing = this.readDoc(docId, "full");
    if (!existing) return { deleted: false, detachedInferenceIds: [], cancelledActionIds: [] };

    const now = new Date().toISOString();
    const removedAnchorIds = new Set(existing.semantics.sectionAnchors.map((a) => a.anchorId));
    const detachedInferenceIds: string[] = [];
    const cancelledActionIds: string[] = [];

    runImmediateTx(this.db, () => {
      // Cascade inferences: remove refs to this doc; if sole source -> archive/supersede
      for (const inf of this.listInferences()) {
        const hadRef = inf.anchorRefs.some((r) => r.docId === docId);
        if (!hadRef) continue;
        const remaining = inf.anchorRefs.filter((r) => r.docId !== docId);
        if (remaining.length === 0) {
          detachedInferenceIds.push(inf.id);
          this.db
            .prepare(`UPDATE loom_inferences SET anchor_refs_json = '[]', lifecycle = 'superseded', updated_at = ? WHERE project_id = ? AND id = ?`)
            .run(now, this.projectId, inf.id);
        } else {
          this.db
            .prepare(`UPDATE loom_inferences SET anchor_refs_json = ?, updated_at = ? WHERE project_id = ? AND id = ?`)
            .run(JSON.stringify(remaining), now, this.projectId, inf.id);
        }
      }

      // Cascade pending actions: cancel if solely dependent on this doc's anchors; otherwise stale
      for (const act of this.listActions()) {
        if (!PENDING_STALE_STATUSES.has(act.status)) continue;
        const usesRemoved = act.compiledAnchorIds.some((aid) => removedAnchorIds.has(aid));
        if (!usesRemoved) continue;
        const remainingAnchors = act.compiledAnchorIds.filter((aid) => !removedAnchorIds.has(aid));
        if (remainingAnchors.length === 0) {
          cancelledActionIds.push(act.actionId);
          this.db
            .prepare(
              `UPDATE loom_actions
               SET status = 'cancelled_source_deleted', approval_hash = NULL, stale_needs_refresh = 1,
                   stale_reason = ?, updated_at = ?
               WHERE project_id = ? AND action_id = ?`
            )
            .run(`唯一支撑文档《${existing.index.title}》已被用户删除`, now, this.projectId, act.actionId);
        } else {
          this.db
            .prepare(
              `UPDATE loom_actions
               SET compiled_anchor_ids_json = ?, approval_hash = NULL, stale_needs_refresh = 1,
                   stale_reason = ?, updated_at = ?
               WHERE project_id = ? AND action_id = ?`
            )
            .run(JSON.stringify(remainingAnchors), `部分支撑文档《${existing.index.title}》已被删除`, now, this.projectId, act.actionId);
        }
      }

      // Record tombstone against accidental immediate recreation
      this.db
        .prepare(
          `INSERT OR REPLACE INTO loom_sticky_dismissals (project_id, fingerprint, reason_kind, created_at)
           VALUES (?, ?, 'deleted_doc', ?)`
        )
        .run(this.projectId, `doc:${existing.index.slug}`, now);

      this.db.prepare(`DELETE FROM loom_doc_fts WHERE project_id = ? AND doc_id = ?`).run(this.projectId, docId);
      this.db.prepare(`DELETE FROM loom_doc_index WHERE project_id = ? AND doc_id = ?`).run(this.projectId, docId);
    });

    this.archiveDocFile(existing.index.slug);
    return { deleted: true, detachedInferenceIds, cancelledActionIds };
  }

  // -------------------------------------------------------------------------
  // Primitive #10: loom_upsert_inference (6 Edge Families + Monotonic Time + Cascades)
  // -------------------------------------------------------------------------

  upsertInference(input: LoomUpsertInferenceInput): {
    inference: LoomInferenceNode;
    edges: LoomInferenceEdge[];
    invalidatedActionIds: string[];
  } {
    assertEvidenceRequired(input.evidenceVersionIds, `推演节点「${input.title}」`);
    const evidenceRows = this.readEvidence(input.evidenceVersionIds);
    if (evidenceRows.length === 0) {
      throw new LoomGuardrailError("EVIDENCE_NOT_FOUND", "铁律 #1 拦截：推演节点引用的原件切片不存在");
    }
    assertInferenceHygiene(`${input.title} ${input.summary}`, evidenceRows);

    // Prevent re-creating an inference explicitly rejected by user from the exact same evidence set (same ID or fresh ID)
    const normalizedNewEv = [...new Set(input.evidenceVersionIds)].sort().join(",");
    if (input.id) {
      const existing = this.getInference(input.id);
      if (existing?.rejectedByHuman) {
        const oldEv = [...new Set(existing.evidenceVersionIds)].sort().join(",");
        if (oldEv === normalizedNewEv) {
          throw new LoomGuardrailError(
            "REJECTED_INFERENCE_FROZEN",
            `推演节点「${existing.title}」已被用户标记为推演有误，禁止使用同一批证据重复生成`
          );
        }
      }
    }
    const rejectedList = this.listInferences().filter((inf) => inf.rejectedByHuman);
    for (const rej of rejectedList) {
      const oldEv = [...new Set(rej.evidenceVersionIds)].sort().join(",");
      if (oldEv !== normalizedNewEv) continue;
      const sameSlot = Boolean(input.slotKey && rej.slotKey && input.slotKey === rej.slotKey);
      const sameTitle = rej.title.trim().toLowerCase() === input.title.trim().toLowerCase();
      if (sameSlot || sameTitle) {
        throw new LoomGuardrailError(
          "REJECTED_INFERENCE_FROZEN",
          `推演节点「${rej.title}」已被用户标记为推演有误，禁止基于同一批证据换 ID 重新生成`
        );
      }
    }

    // Check if any referenced doc anchor currently has a soft-protected human-edit conflict (<=3 hits)
    const anchorMap = this.getAllSectionAnchorsMap();
    const detectedConflictNotes: string[] = [];
    for (const ref of input.anchorRefs) {
      const anchor = anchorMap.get(ref.anchorId);
      if (anchor && anchor.humanEditedAt && anchor.conflictHitCount > 0) {
        detectedConflictNotes.push(
          `与用户曾手改段落「${anchor.sectionHeading}」存在第 ${anchor.conflictHitCount} 次新证据冲突`
        );
      }
    }
    const humanEditConflictNote =
      input.humanEditConflictNote ?? (detectedConflictNotes.length > 0 ? detectedConflictNotes.join("；") : null);

    // Guardrail #2: check monotonic event_at on any supersedes edges!
    for (const edge of input.edges ?? []) {
      if (edge.edgeKind === "supersedes") {
        const target = this.getInference(edge.targetId);
        if (target) {
          assertEventTimeMonotonic(input.eventAt, target.eventAt, `推演替代「${input.title}」→「${target.title}」`);
        }
      }
    }

    const now = new Date().toISOString();
    const id = input.id?.trim() || `inf_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const lifecycle: LoomLifecycle = input.lifecycle ?? (input.confidence < 0.5 ? "hypothesis" : input.kind === "conflict" ? "disputed" : "active");
    const createdEdges: LoomInferenceEdge[] = [];
    let invalidatedActionIds: string[] = [];

    runImmediateTx(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO loom_inferences (
            project_id, id, kind, title, summary, lifecycle, slot_key, scope_domain,
            event_at, confidence, owner_principal, anchor_refs_json, evidence_version_ids_json,
            human_edit_conflict_note, rejected_by_human, resolved_by_human, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)
          ON CONFLICT(project_id, id) DO UPDATE SET
            kind = excluded.kind,
            title = excluded.title,
            summary = excluded.summary,
            lifecycle = excluded.lifecycle,
            slot_key = excluded.slot_key,
            scope_domain = excluded.scope_domain,
            event_at = excluded.event_at,
            confidence = excluded.confidence,
            owner_principal = excluded.owner_principal,
            anchor_refs_json = excluded.anchor_refs_json,
            evidence_version_ids_json = excluded.evidence_version_ids_json,
            human_edit_conflict_note = excluded.human_edit_conflict_note,
            updated_at = excluded.updated_at`
        )
        .run(
          this.projectId,
          id,
          input.kind,
          input.title.trim(),
          input.summary.trim(),
          lifecycle,
          input.slotKey ?? null,
          input.scopeDomain ?? null,
          input.eventAt,
          input.confidence,
          input.ownerPrincipal ?? null,
          JSON.stringify(input.anchorRefs),
          JSON.stringify([...new Set(input.evidenceVersionIds)]),
          humanEditConflictNote,
          now,
          now
        );

      for (const edge of input.edges ?? []) {
        const target = this.getInference(edge.targetId);
        if (!target) {
          throw new LoomGuardrailError(
            "CROSS_SPACE_OR_MISSING_TARGET",
            `铁律 #8 拦截：边目标节点（${edge.targetId}）不存在于当前空间（${this.projectId}），禁止跨空间连边`
          );
        }
        const edgeId = `edge_${sha256Hex(`${id}|${edge.targetId}|${edge.edgeKind}`).slice(0, 16)}`;
        const edgeEv = [...new Set(edge.evidenceVersionIds ?? input.evidenceVersionIds)];
        this.db
          .prepare(
            `INSERT OR REPLACE INTO loom_inference_edges (
              project_id, id, source_id, target_id, edge_kind, label, evidence_version_ids_json, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(this.projectId, edgeId, id, edge.targetId, edge.edgeKind, edge.label ?? edge.edgeKind, JSON.stringify(edgeEv), now);

        createdEdges.push({
          id: edgeId,
          projectId: this.projectId,
          sourceId: id,
          targetId: edge.targetId,
          edgeKind: edge.edgeKind,
          label: edge.label ?? edge.edgeKind,
          evidenceVersionIds: edgeEv,
          createdAt: now,
        });

        // If supersedes: mark superseded target & stale actions depending on it
        if (edge.edgeKind === "supersedes") {
          this.db
            .prepare(`UPDATE loom_inferences SET lifecycle = 'superseded', updated_at = ? WHERE project_id = ? AND id = ?`)
            .run(now, this.projectId, edge.targetId);
          invalidatedActionIds.push(
            ...this.invalidatePendingActionsForInferences([edge.targetId], `推演结论「${target.title}」已被新结论替代`)
          );
        }
        // If contradicts: mark both sides disputed
        if (edge.edgeKind === "contradicts") {
          this.db
            .prepare(`UPDATE loom_inferences SET lifecycle = 'disputed', updated_at = ? WHERE project_id = ? AND id IN (?, ?)`)
            .run(now, this.projectId, id, edge.targetId);
          invalidatedActionIds.push(
            ...this.invalidatePendingActionsForInferences([edge.targetId], `推演结论「${target.title}」出现新冲突待拍板`)
          );
        }
      }
    });

    return {
      inference: this.getInference(id)!,
      edges: createdEdges,
      invalidatedActionIds: [...new Set(invalidatedActionIds)],
    };
  }

  // -------------------------------------------------------------------------
  // Primitive #11: loom_propose_user_rule & Human Rule CRUD (ONLY immutable truth!)
  // -------------------------------------------------------------------------

  proposeUserRule(input: LoomProposeRuleInput): {
    rule: LoomUserRule | null;
    abstained?: boolean;
    suppressed?: boolean;
    reason?: string;
  } {
    if (input.factOnly) {
      return {
        rule: null,
        abstained: true,
        reason: "纯数字/日期/具体事实纠偏强制弃权，不泛化为通用规则",
      };
    }
    assertEvidenceRequired(input.evidenceVersionIds, `规则提议「${input.statement}」`);

    const bucketNorm = (s: string) => s.trim().toLowerCase();
    const existingRules = this.listRules({ includeDisabled: true, includeSuppressed: true });
    const match = existingRules.find(
      (r) =>
        bucketNorm(r.audience) === bucketNorm(input.audience) &&
        bucketNorm(r.channel) === bucketNorm(input.channel) &&
        bucketNorm(r.docKind) === bucketNorm(input.docKind) &&
        bucketNorm(r.statement) === bucketNorm(input.statement)
    );

    if (match) {
      // Guardrail #5: human_authored rules are physically immutable by AI!
      assertHumanRuleImmutable(match);
      if (match.suppressed) {
        return { rule: match, suppressed: true, reason: "该规则已被用户抑制，永不复燃" };
      }
      const now = new Date().toISOString();
      const mergedEv = [...new Set([...match.evidenceVersionIds, ...input.evidenceVersionIds])];
      const nextObs = match.observationCount + 1;
      runImmediateTx(this.db, () => {
        this.db
          .prepare(
            `UPDATE loom_user_rules
             SET observation_count = ?, evidence_version_ids_json = ?, updated_at = ?
             WHERE project_id = ? AND rule_id = ?`
          )
          .run(nextObs, JSON.stringify(mergedEv), now, this.projectId, match.ruleId);
      });
      return { rule: this.getRule(match.ruleId)! };
    }

    const now = new Date().toISOString();
    const ruleId = `rule_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    // Hard rules proposed by AI start disabled awaiting explicit human confirmation; soft rules start enabled
    const enabled = input.strength === "soft";

    runImmediateTx(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO loom_user_rules (
            project_id, rule_id, origin, strength, audience, channel, doc_kind, statement,
            source_doc_id, source_anchor_id, enabled, suppressed, observation_count,
            evidence_version_ids_json, created_at, updated_at
          ) VALUES (?, ?, 'ai_learned', ?, ?, ?, ?, ?, ?, ?, ?, 0, 1, ?, ?, ?)`
        )
        .run(
          this.projectId,
          ruleId,
          input.strength,
          input.audience.trim() || "通用",
          input.channel.trim() || "all",
          input.docKind.trim() || "all",
          input.statement.trim(),
          input.sourceDocId ?? null,
          input.sourceAnchorId ?? null,
          enabled ? 1 : 0,
          JSON.stringify([...new Set(input.evidenceVersionIds)]),
          now,
          now
        );
    });

    return { rule: this.getRule(ruleId)! };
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
    const now = new Date().toISOString();
    const ruleId = input.ruleId?.trim() || `rule_h_${randomUUID().replace(/-/g, "").slice(0, 10)}`;
    runImmediateTx(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO loom_user_rules (
            project_id, rule_id, origin, strength, audience, channel, doc_kind, statement,
            source_doc_id, source_anchor_id, enabled, suppressed, observation_count,
            evidence_version_ids_json, created_at, updated_at
          ) VALUES (?, ?, 'human_authored', ?, ?, ?, ?, ?, ?, ?, ?, 0, 1, '[]', ?, ?)
          ON CONFLICT(project_id, rule_id) DO UPDATE SET
            strength = excluded.strength,
            audience = excluded.audience,
            channel = excluded.channel,
            doc_kind = excluded.doc_kind,
            statement = excluded.statement,
            enabled = excluded.enabled,
            suppressed = 0,
            updated_at = excluded.updated_at`
        )
        .run(
          this.projectId,
          ruleId,
          input.strength,
          input.audience.trim() || "通用",
          input.channel.trim() || "all",
          input.docKind.trim() || "all",
          input.statement.trim(),
          input.sourceDocId ?? null,
          input.sourceAnchorId ?? null,
          input.enabled === false ? 0 : 1,
          now,
          now
        );
    });
    return this.getRule(ruleId)!;
  }

  toggleRule(ruleId: string, enabled: boolean): LoomUserRule | null {
    const existing = this.getRule(ruleId);
    if (!existing) return null;
    const now = new Date().toISOString();
    runImmediateTx(this.db, () => {
      this.db
        .prepare(`UPDATE loom_user_rules SET enabled = ?, suppressed = 0, updated_at = ? WHERE project_id = ? AND rule_id = ?`)
        .run(enabled ? 1 : 0, now, this.projectId, ruleId);
    });
    return this.getRule(ruleId);
  }

  suppressRule(ruleId: string): LoomUserRule | null {
    const existing = this.getRule(ruleId);
    if (!existing) return null;
    const now = new Date().toISOString();
    runImmediateTx(this.db, () => {
      this.db
        .prepare(`UPDATE loom_user_rules SET enabled = 0, suppressed = 1, updated_at = ? WHERE project_id = ? AND rule_id = ?`)
        .run(now, this.projectId, ruleId);
    });
    return this.getRule(ruleId);
  }

  listRules(options: { includeDisabled?: boolean; includeSuppressed?: boolean } = {}): LoomUserRule[] {
    const where = ["project_id = ?"];
    if (!options.includeDisabled) where.push("enabled = 1");
    if (!options.includeSuppressed) where.push("suppressed = 0");
    const rows = this.db
      .prepare(
        `SELECT * FROM loom_user_rules
         WHERE ${where.join(" AND ")}
         ORDER BY CASE origin WHEN 'human_authored' THEN 0 ELSE 1 END,
                  CASE strength WHEN 'hard' THEN 0 ELSE 1 END,
                  observation_count DESC,
                  updated_at DESC`
      )
      .all(this.projectId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapRuleRow(r));
  }

  // -------------------------------------------------------------------------
  // Primitive #12: loom_consolidate_loom (Slow Gardener Consolidation)
  // -------------------------------------------------------------------------

  consolidateLoom(options: LoomConsolidateOptions = {}): LoomConsolidateReport {
    const nowIso = options.nowIso ?? new Date().toISOString();
    const nowMs = Date.parse(nowIso);
    const dormantMs = (options.dormantDays ?? LOOM_DORMANT_DAYS) * 24 * 60 * 60 * 1000;

    const activeActionDocIds = this.getDocIdsReferencedByOpenActions();
    const dormantCooledDocIds: string[] = [];
    const mergedDocIds: string[] = [];
    let repointedEdgeCount = 0;
    const evictedDocIds: string[] = [];
    const protectedFromEvictionDocIds: string[] = [];

    // 1. Execute requested merges (with atomic Edge Re-pointing)
    for (const m of options.merges ?? []) {
      const res = this.mergeDocs(m);
      mergedDocIds.push(...res.removedDocIds);
      repointedEdgeCount += res.repointedEdgeCount;
    }

    // 2. Dormancy cooling: cool stale matter docs (>45 days) not pinned by active actions
    runImmediateTx(this.db, () => {
      const docs = this.db
        .prepare(`SELECT doc_id, role, temperature, event_at, last_human_edit_at FROM loom_doc_index WHERE project_id = ?`)
        .all(this.projectId) as Array<{
        doc_id: string;
        role: LoomDocRole;
        temperature: LoomTemperature;
        event_at: string;
        last_human_edit_at: string | null;
      }>;

      for (const d of docs) {
        if (d.role !== "matter" || d.temperature === "cold") continue;
        if (activeActionDocIds.has(d.doc_id)) continue;
        // Judge dormancy by real event_at (and recent human edits), NOT capture/ingestion updated_at!
        const latestActivityMs = Math.max(
          Date.parse(d.event_at) || 0,
          d.last_human_edit_at ? Date.parse(d.last_human_edit_at) || 0 : 0
        );
        if (nowMs - latestActivityMs > dormantMs) {
          this.db
            .prepare(`UPDATE loom_doc_index SET temperature = 'cold', updated_at = ? WHERE project_id = ? AND doc_id = ?`)
            .run(nowIso, this.projectId, d.doc_id);
          dormantCooledDocIds.push(d.doc_id);
        }
      }
    });

    // 3. Optional cold eviction when at or near cap (physically protects docs referenced by open actions!)
    if (options.allowColdEviction) {
      const coldRows = this.db
        .prepare(
          `SELECT doc_id, slug, salience_score, last_human_edit_at, updated_at
           FROM loom_doc_index
           WHERE project_id = ? AND temperature = 'cold'
           ORDER BY CASE WHEN last_human_edit_at IS NULL THEN 0 ELSE 1 END, salience_score ASC, updated_at ASC`
        )
        .all(this.projectId) as Array<{ doc_id: string; slug: string }>;

      let count = this.countDocs();
      for (const row of coldRows) {
        if (count < LOOM_MAX_DOCS) break;
        if (activeActionDocIds.has(row.doc_id)) {
          protectedFromEvictionDocIds.push(row.doc_id);
          continue;
        }
        runImmediateTx(this.db, () => {
          this.db.prepare(`DELETE FROM loom_doc_fts WHERE project_id = ? AND doc_id = ?`).run(this.projectId, row.doc_id);
          this.db.prepare(`DELETE FROM loom_doc_index WHERE project_id = ? AND doc_id = ?`).run(this.projectId, row.doc_id);
        });
        this.archiveDocFile(row.slug);
        evictedDocIds.push(row.doc_id);
        count--;
      }
    }

    // 4. Rebuild 5-8 dynamic clusters by connectivity density
    const clustersRebuilt = this.rebuildDynamicClusters(nowIso);

    // 5. Identify stale docs needing semantic refresh & generalization-ready feedback buckets
    const staleDocsPendingRefresh = (
      this.db
        .prepare(`SELECT doc_id FROM loom_doc_index WHERE project_id = ? AND semantic_stale = 1`)
        .all(this.projectId) as Array<{ doc_id: string }>
    ).map((r) => r.doc_id);

    const bucketRows = this.db
      .prepare(
        `SELECT audience, channel, doc_kind, COUNT(*) AS cnt
         FROM loom_feedback_ledger
         WHERE project_id = ? AND fact_only = 0 AND kind IN ('draft_diff', 'plan_diff', 'dismiss', 'rejection', 'human_edit')
         GROUP BY audience, channel, doc_kind
         HAVING COUNT(*) >= ?`
      )
      .all(this.projectId, LOOM_RULE_GENERALIZE_MIN_SAMPLES) as Array<{
      audience: string;
      channel: string;
      doc_kind: string;
      cnt: number;
    }>;

    return {
      dormantCooledDocIds,
      mergedDocIds,
      repointedEdgeCount,
      evictedDocIds,
      protectedFromEvictionDocIds,
      clustersRebuilt,
      staleDocsPendingRefresh,
      generalizationReadyBuckets: bucketRows.map((b) => ({
        audience: b.audience,
        channel: b.channel,
        docKind: b.doc_kind,
        sampleCount: Number(b.cnt),
      })),
      docCountAfter: this.countDocs(),
    };
  }

  // -------------------------------------------------------------------------
  // Primitive #13: loom_submit_action (Guardrails #1, #3, #4, #7)
  // -------------------------------------------------------------------------

  submitAction(input: LoomSubmitActionInput): LoomActionItem {
    // Guardrail #1: Evidence required
    assertEvidenceRequired(input.evidenceVersionIds, `行动卡「${input.title}」`);
    const selfAnchor = this.getSelfAnchor();

    // Guardrail #3: Owner accountability
    assertOwnerAccountableForAction(selfAnchor, input.ownerPrincipal);

    // Guardrail #7: Already-Handled gate, sticky dismissal, cycle action cap
    const stickyRow = this.db
      .prepare(`SELECT reason_kind FROM loom_sticky_dismissals WHERE project_id = ? AND fingerprint = ?`)
      .get(this.projectId, input.fingerprint) as { reason_kind: string } | undefined;

    const cycleCount = input.cycleRunId
      ? Number(
          (
            this.db
              .prepare(`SELECT COUNT(*) AS cnt FROM loom_actions WHERE project_id = ? AND cycle_run_id = ?`)
              .get(this.projectId, input.cycleRunId) as { cnt: number }
          ).cnt
        )
      : 0;

    // Also check if an identical active fingerprint already exists
    const dupRow = this.db
      .prepare(
        `SELECT action_id FROM loom_actions
         WHERE project_id = ? AND fingerprint = ? AND status IN ('pending', 'draft_saved', 'plan_saved', 'executing', 'awaiting_review', 'issued', 'unknown')`
      )
      .get(this.projectId, input.fingerprint) as { action_id: string } | undefined;
    if (dupRow) {
      return this.getAction(dupRow.action_id)!;
    }

    assertActionNotAlreadyHandled({
      threadLastActorIsOwner: input.threadLastActorIsOwner,
      stickyDismissalReason: stickyRow?.reason_kind ?? null,
      cycleActionCount: cycleCount,
    });

    // Guardrail #4: Precise Claim-Level Conflict Blocking for drafts & execution plans!
    // Only blocks drafts/plans that actually depend on an unresolved conflict slot/inference; unrelated items pass!
    if (input.actionKind === "draft" || input.actionKind === "plan") {
      const blockingConflict = this.findUnresolvedConflictBlockingDraft(
        input.compiledInferenceIds,
        input.conflictSlotKey ?? null
      );
      if (blockingConflict) {
        throw new LoomGuardrailError(
          "CONFLICT_BLOCKS_DRAFT",
          `铁律 #4 精确拦截：${input.actionKind === "plan" ? "执行方案" : "草稿"}「${input.title}」依赖尚未拍板的冲突槽位「${blockingConflict.slotKey ?? blockingConflict.title}」，请先推送决策建议卡交由用户裁决`,
          { conflictInferenceId: blockingConflict.id, slotKey: blockingConflict.slotKey }
        );
      }
    }

    if (input.actionKind === "plan" && !input.executionPlan) {
      throw new LoomGuardrailError(
        "MISSING_EXECUTION_PLAN",
        `提交执行方案「${input.title}」时必须附带结构化 executionPlan（包含分类、产物清单与分步计划）`
      );
    }

    // Surface any soft-protected human-edit conflict notes transparently in reasoningView
    const conflictNotes = [...(input.reasoningView.humanEditConflictNotes ?? [])];
    for (const infId of input.compiledInferenceIds) {
      const inf = this.getInference(infId);
      if (inf?.humanEditConflictNote && !conflictNotes.includes(inf.humanEditConflictNote)) {
        conflictNotes.push(inf.humanEditConflictNote);
      }
    }
    const finalReasoningView: LoomReasoningView = {
      ...input.reasoningView,
      humanEditConflictNotes: conflictNotes.length > 0 ? conflictNotes : undefined,
    };

    const actionId = `act_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const now = new Date().toISOString();
    const draftText = input.aiDraftText ?? null;
    const approvalHash =
      input.actionKind === "draft"
        ? computeApprovalHash({
            actionId,
            actionKind: input.actionKind,
            draftText,
            dispatchPreview: input.dispatchPreview ?? null,
          })
        : null;

    const planJson = input.executionPlan ? JSON.stringify(input.executionPlan) : null;

    runImmediateTx(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO loom_actions (
            project_id, action_id, action_kind, status, title, short_label, owner_principal,
            reasoning_view_json, compiled_anchor_ids_json, compiled_inference_ids_json,
            compiled_rule_ids_json, evidence_version_ids_json, conflict_slot_key, thread_key,
            fingerprint, cycle_run_id, stale_needs_refresh, stale_reason, approval_hash,
            ai_draft_text, draft_text, dispatch_preview_json,
            ai_execution_plan_json, execution_plan_json, linked_session_id, execution_summary, produced_artifacts_json,
            decision_options_json, chosen_option_id, chosen_summary, created_at, updated_at
          ) VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, ?, ?, ?, ?, NULL, NULL, '[]', ?, NULL, NULL, ?, ?)`
        )
        .run(
          this.projectId,
          actionId,
          input.actionKind,
          input.title.trim(),
          (input.shortLabel ?? input.title).trim(),
          input.ownerPrincipal.trim(),
          JSON.stringify(finalReasoningView),
          JSON.stringify([...new Set(input.compiledAnchorIds)]),
          JSON.stringify([...new Set(input.compiledInferenceIds)]),
          JSON.stringify([...new Set(input.compiledRuleIds ?? [])]),
          JSON.stringify([...new Set(input.evidenceVersionIds)]),
          input.conflictSlotKey ?? null,
          input.threadKey ?? null,
          input.fingerprint,
          input.cycleRunId ?? null,
          approvalHash,
          input.aiDraftText ?? null,
          draftText,
          input.dispatchPreview ? JSON.stringify(input.dispatchPreview) : null,
          planJson,
          planJson,
          JSON.stringify(input.decisionOptions ?? []),
          now,
          now
        );
    });

    return this.getAction(actionId)!;
  }

  // -------------------------------------------------------------------------
  // Section 6.2 Action Lifecycle Operations (All 8 Reverse-Impact States)
  // -------------------------------------------------------------------------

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
    const action = this.getAction(params.actionId);
    if (!action) throw new Error(`找不到行动卡：${params.actionId}`);
    const now = new Date().toISOString();

    const { record: decisionEvidence } = this.recordEvidence({
      sourceKind: "human_decision",
      sourceLocator: `action:${action.actionId}`,
      channelId: "veloom_todo",
      isolationKey: `decision:${action.actionId}`,
      eventAt: now,
      actorPrincipal: this.getSelfAnchor()?.ownerPrincipal ?? action.ownerPrincipal,
      isOwnerAction: true,
      excerpt: `用户拍板「${action.title}」：${params.chosenSummary}${params.rationale ? `（理由：${params.rationale}）` : ""}`,
      metadata: { actionId: action.actionId, chosenOptionId: params.chosenOptionId ?? null },
    });

    const resolvedInferenceIds: string[] = [];
    const unlockedActionIds: string[] = [];

    runImmediateTx(this.db, () => {
      this.db
        .prepare(
          `UPDATE loom_actions
           SET status = 'decided', chosen_option_id = ?, chosen_summary = ?, updated_at = ?
           WHERE project_id = ? AND action_id = ?`
        )
        .run(params.chosenOptionId ?? null, params.chosenSummary.trim(), now, this.projectId, action.actionId);

      // Resolve associated conflict inferences
      for (const infId of action.compiledInferenceIds) {
        const inf = this.getInference(infId);
        if (inf && (inf.kind === "conflict" || inf.lifecycle === "disputed")) {
          this.db
            .prepare(
              `UPDATE loom_inferences
               SET kind = 'conclusion', lifecycle = 'active', resolved_by_human = 1,
                   summary = ?, evidence_version_ids_json = ?, updated_at = ?
               WHERE project_id = ? AND id = ?`
            )
            .run(
              `${inf.summary}（已拍板：${params.chosenSummary.trim()}）`,
              JSON.stringify([...new Set([...inf.evidenceVersionIds, decisionEvidence.versionId])]),
              now,
              this.projectId,
              inf.id
            );
          resolvedInferenceIds.push(inf.id);
        }
      }

      // Mark any pending downstream actions tied to this conflictSlotKey as ready to refresh / unlocked
      if (action.conflictSlotKey) {
        const downstream = this.db
          .prepare(
            `SELECT action_id FROM loom_actions
             WHERE project_id = ? AND action_id != ? AND conflict_slot_key = ? AND status IN ('pending', 'draft_saved', 'plan_saved')`
          )
          .all(this.projectId, action.actionId, action.conflictSlotKey) as Array<{ action_id: string }>;
        for (const row of downstream) {
          this.db
            .prepare(
              `UPDATE loom_actions
               SET stale_needs_refresh = 1, stale_reason = ?, approval_hash = NULL, updated_at = ?
               WHERE project_id = ? AND action_id = ?`
            )
            .run(`冲突已拍板（${params.chosenSummary.trim()}），可刷新草稿补全口径`, now, this.projectId, row.action_id);
          unlockedActionIds.push(row.action_id);
        }
      }

      if (params.rationale?.trim()) {
        this.appendFeedbackTx({
          kind: "decision",
          audience: "通用",
          channel: "todo_decision",
          docKind: "matter",
          summary: `拍板「${action.title}」选择「${params.chosenSummary.trim()}」，理由：${params.rationale.trim()}`,
          factOnly: false,
          actionId: action.actionId,
          evidenceVersionId: decisionEvidence.versionId,
        });
      }
    });

    // Write back settled decision into target matter doc (with human-edited soft protection)
    const targetDocId = params.targetMatterDocId ?? this.findPrimaryMatterDocId(action.compiledAnchorIds);
    let updatedDocId: string | null = null;
    if (targetDocId) {
      const doc = this.readDoc(targetDocId, "full");
      if (doc) {
        const decisionLine = `- [已拍板 ${now.slice(0, 10)}] ${action.title}：${params.chosenSummary.trim()}`;
        const nextBody = doc.body.includes("## 当前明确结论")
          ? doc.body.replace("## 当前明确结论", `## 当前明确结论\n${decisionLine}`)
          : `${doc.body.trim()}\n\n## 当前明确结论\n${decisionLine}\n`;
        this.humanEditDoc({ docId: doc.index.docId, body: nextBody });
        updatedDocId = doc.index.docId;
      }
    }

    return {
      action: this.getAction(action.actionId)!,
      evidence: decisionEvidence,
      resolvedInferenceIds,
      unlockedActionIds,
      updatedDocId,
    };
  }

  /** State #4: Save draft edit without dispatching -> ZERO reverse impact on docs/rules/Few-Shot! */
  saveDraftEdit(params: {
    actionId: string;
    draftText: string;
    dispatchPreview?: LoomDispatchPreview | null;
  }): LoomActionItem {
    const action = this.getAction(params.actionId);
    if (!action) throw new Error(`找不到行动卡：${params.actionId}`);
    const nextPreview = params.dispatchPreview === undefined ? action.dispatchPreview : params.dispatchPreview;
    const approvalHash = computeApprovalHash({
      actionId: action.actionId,
      actionKind: action.actionKind,
      draftText: params.draftText,
      dispatchPreview: nextPreview,
    });
    const now = new Date().toISOString();

    runImmediateTx(this.db, () => {
      this.db
        .prepare(
          `UPDATE loom_actions
           SET status = 'draft_saved', draft_text = ?, dispatch_preview_json = ?,
               approval_hash = ?, stale_needs_refresh = 0, stale_reason = NULL, updated_at = ?
           WHERE project_id = ? AND action_id = ?`
        )
        .run(
          params.draftText,
          nextPreview ? JSON.stringify(nextPreview) : null,
          approvalHash,
          now,
          this.projectId,
          action.actionId
        );
    });
    return this.getAction(action.actionId)!;
  }

  /** Guardrail #9 Step 1: Verify approval hash & unknown lock, then persist issued attempt BEFORE I/O */
  issueDispatchAttempt(params: {
    actionId: string;
    providedApprovalHash: string;
  }): LoomDispatchAuditRecord {
    const action = this.getAction(params.actionId);
    if (!action) throw new Error(`找不到行动卡：${params.actionId}`);
    const activeUnknown = this.getActiveUnknownAttempt(action.actionId);

    assertDispatchAuthorized({
      action,
      providedApprovalHash: params.providedApprovalHash,
      activeUnknownAttempt: activeUnknown,
    });

    const attemptId = `att_${randomUUID().replace(/-/g, "").slice(0, 14)}`;
    const now = new Date().toISOString();
    const adapterKind = action.dispatchPreview?.adapterKind ?? "manual_copy";
    const channelLabel = action.dispatchPreview?.channelLabel ?? "手动执行";
    const previewJson = JSON.stringify(action.dispatchPreview ?? {});

    runImmediateTx(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO loom_dispatch_audit (
            project_id, attempt_id, action_id, approval_hash, adapter_kind, channel_label,
            preview_json, status, receipt_id, receipt_json, error_message, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'issued', NULL, NULL, NULL, ?, ?)`
        )
        .run(this.projectId, attemptId, action.actionId, params.providedApprovalHash, adapterKind, channelLabel, previewJson, now, now);

      this.db
        .prepare(`UPDATE loom_actions SET status = 'issued', updated_at = ? WHERE project_id = ? AND action_id = ?`)
        .run(now, this.projectId, action.actionId);
    });

    return this.getDispatchAttempt(attemptId)!;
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
    const attempt = this.getDispatchAttempt(params.attemptId);
    if (!attempt) throw new Error(`找不到发布尝试记录：${params.attemptId}`);
    const action = this.getAction(attempt.actionId)!;
    const now = new Date().toISOString();

    // Missing receipt on supposed success MUST fall into unknown lock!
    const effectiveOutcome =
      params.outcome === "dispatched" && !params.receiptId?.trim() ? "unknown" : params.outcome;

    if (effectiveOutcome === "unknown") {
      runImmediateTx(this.db, () => {
        this.db
          .prepare(`UPDATE loom_dispatch_audit SET status = 'unknown', error_message = ?, updated_at = ? WHERE project_id = ? AND attempt_id = ?`)
          .run(params.errorMessage ?? "未获取到可验证回执，已锁定防盲目重发", now, this.projectId, attempt.attemptId);
        this.db
          .prepare(`UPDATE loom_actions SET status = 'unknown', updated_at = ? WHERE project_id = ? AND action_id = ?`)
          .run(now, this.projectId, action.actionId);
      });
      return {
        attempt: this.getDispatchAttempt(attempt.attemptId)!,
        action: this.getAction(action.actionId)!,
        receiptEvidence: null,
        diffFeedback: null,
      };
    }

    if (effectiveOutcome === "failed") {
      runImmediateTx(this.db, () => {
        this.db
          .prepare(`UPDATE loom_dispatch_audit SET status = 'failed', error_message = ?, updated_at = ? WHERE project_id = ? AND attempt_id = ?`)
          .run(params.errorMessage ?? "执行失败", now, this.projectId, attempt.attemptId);
        this.db
          .prepare(`UPDATE loom_actions SET status = 'pending', updated_at = ? WHERE project_id = ? AND action_id = ?`)
          .run(now, this.projectId, action.actionId);
      });
      return {
        attempt: this.getDispatchAttempt(attempt.attemptId)!,
        action: this.getAction(action.actionId)!,
        receiptEvidence: null,
        diffFeedback: null,
      };
    }

    // Dispatched with verifiable receipt! Backfill receipt into Episodic Memory + dual-track Draft-Diff feedback
    const finalText = action.draftText ?? action.aiDraftText ?? "";
    const { record: receiptEvidence } = this.recordEvidence({
      sourceKind: "dispatch_receipt",
      sourceLocator: `${attempt.adapterKind}:${action.dispatchPreview?.targetLabel ?? action.actionId}#${params.receiptId}`,
      channelId: attempt.channelLabel,
      isolationKey: `receipt:${attempt.attemptId}`,
      eventAt: now,
      actorPrincipal: this.getSelfAnchor()?.ownerPrincipal ?? action.ownerPrincipal,
      isOwnerAction: true,
      excerpt: `已授权通过「${attempt.channelLabel}」发送至「${action.dispatchPreview?.targetLabel ?? ""}」（回执 ${params.receiptId}）：${finalText.slice(0, 180)}`,
      metadata: {
        attemptId: attempt.attemptId,
        actionId: action.actionId,
        receiptId: params.receiptId,
        receiptPayload: params.receiptPayload ?? {},
      },
    });

    const diffFeedback =
      action.aiDraftText != null ? classifyDraftEdit(action.aiDraftText, finalText) : null;

    runImmediateTx(this.db, () => {
      this.db
        .prepare(
          `UPDATE loom_dispatch_audit
           SET status = 'dispatched', receipt_id = ?, receipt_json = ?, updated_at = ?
           WHERE project_id = ? AND attempt_id = ?`
        )
        .run(
          params.receiptId!,
          params.receiptPayload ? JSON.stringify(params.receiptPayload) : null,
          now,
          this.projectId,
          attempt.attemptId
        );

      this.db
        .prepare(`UPDATE loom_actions SET status = 'dispatched', updated_at = ? WHERE project_id = ? AND action_id = ?`)
        .run(now, this.projectId, action.actionId);

      // Section 6.2 #2: Auto-clear duplicate open actions on the same threadKey after real receipt
      if (action.threadKey) {
        this.db
          .prepare(
            `UPDATE loom_actions
             SET status = 'completed_manually', approval_hash = NULL, stale_reason = ?, updated_at = ?
             WHERE project_id = ? AND thread_key = ? AND action_id != ? AND status IN ('pending', 'draft_saved', 'plan_saved')`
          )
          .run(`同线程已通过回执 ${params.receiptId} 完成外发，自动消警`, now, this.projectId, action.threadKey, action.actionId);
      }

      if (diffFeedback) {
        this.appendFeedbackTx({
          kind: diffFeedback.changed ? "draft_diff" : "zero_edit_accept",
          audience: params.audience ?? action.dispatchPreview?.targetLabel ?? "通用",
          channel: attempt.channelLabel,
          docKind: params.docKind ?? action.actionKind,
          summary: diffFeedback.summary,
          factOnly: diffFeedback.factOnly,
          actionId: action.actionId,
          evidenceVersionId: receiptEvidence.versionId,
        });
      }

      // Section 6.2 #3: If edited draft changed factual/date/commitment terms, mark sibling actions stale
      if (diffFeedback?.changed && diffFeedback.factOnly && action.compiledAnchorIds.length > 0) {
        this.invalidatePendingActionsForAnchors(
          action.compiledAnchorIds,
          `关联草稿「${action.title}」已按新事实口径发送（回执 ${params.receiptId}），请同步核对`
        );
      }
    });

    // Section 6.2 #2 & #3: Write verified dispatch progress / edited commitment back to linked matter doc
    const anchorMap = this.getAllSectionAnchorsMap();
    const candidateDocIds = [
      ...new Set(
        action.compiledAnchorIds
          .map((aid) => anchorMap.get(aid)?.docId)
          .filter((id): id is string => Boolean(id))
      ),
    ];
    let targetMatterDoc: LoomDocFullRecord | null = null;
    for (const did of candidateDocIds) {
      const candidate = this.readDoc(did, "full");
      if (candidate && candidate.index.role === "matter") {
        targetMatterDoc = candidate;
        break;
      }
    }
    if (targetMatterDoc) {
      const progressLine = `- [${now.slice(0, 16)}] 已通过「${attempt.channelLabel}」执行（回执 ${params.receiptId}）：${finalText.slice(0, 160).replace(/\s+/g, " ")}`;
      const heading = "## 推进与回执记录";
      const nextBody = targetMatterDoc.body.includes(heading)
        ? `${targetMatterDoc.body.trimEnd()}\n${progressLine}\n`
        : `${targetMatterDoc.body.trimEnd()}\n\n${heading}\n${progressLine}\n`;
      if (nextBody.length <= LOOM_MAX_DOC_CHARS) {
        if (diffFeedback?.changed && diffFeedback.factOnly) {
          // Enter soft protection (conflictHitCount = 0) when user edited factual commitment before sending,
          // without double-recording a non-factOnly human_edit feedback entry!
          this.humanEditDoc({ docId: targetMatterDoc.index.docId, body: nextBody, recordFeedback: false });
        } else {
          // Append verified dispatch receipt cleanly without disrupting unrelated sections
          const parsed = parseMarkdownSections(targetMatterDoc.index.docId, nextBody, targetMatterDoc.index.title);
          const mergedAnchors = parsed.sections.map((s) => {
            const old = targetMatterDoc!.semantics.sectionAnchors.find((a) => a.anchorId === s.anchorId);
            return old
              ? {
                  ...old,
                  paragraphHash: s.paragraphHash,
                  excerpt: s.excerpt,
                  evidenceVersionIds: [...new Set([...old.evidenceVersionIds, receiptEvidence.versionId])],
                }
              : {
                  anchorId: s.anchorId,
                  docId: targetMatterDoc!.index.docId,
                  sectionHeading: s.sectionHeading,
                  paragraphHash: s.paragraphHash,
                  excerpt: s.excerpt,
                  evidenceVersionIds: [receiptEvidence.versionId],
                  humanEditedAt: null,
                  conflictHitCount: 0,
                  conflictEvidenceIds: [],
                };
          });
          const bodyHash = sha256Hex(parsed.cleanBody);
          const nextEvIds = [...new Set([...targetMatterDoc.index.evidenceIds, receiptEvidence.versionId])];
          writeFileAtomicallySync(join(this.paths.docsDir, `${targetMatterDoc.index.slug}.md`), parsed.cleanBody);
          runImmediateTx(this.db, () => {
            this.db
              .prepare(
                `UPDATE loom_doc_index
                 SET body_hash = ?, body_char_count = ?, evidence_ids_json = ?, updated_at = ?
                 WHERE project_id = ? AND doc_id = ?`
              )
              .run(bodyHash, parsed.cleanBody.length, JSON.stringify(nextEvIds), now, this.projectId, targetMatterDoc!.index.docId);
            this.db
              .prepare(`UPDATE loom_doc_semantics SET section_anchors_json = ?, updated_at = ? WHERE project_id = ? AND doc_id = ?`)
              .run(JSON.stringify(mergedAnchors), now, this.projectId, targetMatterDoc!.index.docId);
          });
        }
      }
    }

    return {
      attempt: this.getDispatchAttempt(attempt.attemptId)!,
      action: this.getAction(action.actionId)!,
      receiptEvidence,
      diffFeedback,
    };
  }

  /** Reconcile an unknown dispatch lock after verifying remote state or manual confirmation */
  reconcileDispatchAttempt(params: {
    attemptId: string;
    resolvedStatus: "dispatched" | "failed";
    receiptId?: string | null;
    receiptPayload?: Record<string, unknown> | null;
    note?: string;
  }): { attempt: LoomDispatchAuditRecord; action: LoomActionItem } {
    const attempt = this.getDispatchAttempt(params.attemptId);
    if (!attempt) throw new Error(`找不到发布尝试记录：${params.attemptId}`);
    if (attempt.status !== "unknown") {
      throw new Error(`该尝试记录当前状态为 ${attempt.status}，无需 reconcile 解锁`);
    }

    if (params.resolvedStatus === "dispatched") {
      const res = this.completeDispatchAttempt({
        attemptId: params.attemptId,
        outcome: "dispatched",
        receiptId: params.receiptId || `reconciled_${attempt.attemptId}`,
        receiptPayload: { ...(params.receiptPayload ?? {}), reconciledNote: params.note ?? "" },
      });
      return { attempt: res.attempt, action: res.action };
    }

    const now = new Date().toISOString();
    const action = this.getAction(attempt.actionId)!;
    const freshHash = computeApprovalHash({
      actionId: action.actionId,
      actionKind: action.actionKind,
      draftText: action.draftText,
      dispatchPreview: action.dispatchPreview,
    });

    runImmediateTx(this.db, () => {
      this.db
        .prepare(
          `UPDATE loom_dispatch_audit
           SET status = 'reconciled', error_message = ?, updated_at = ?
           WHERE project_id = ? AND attempt_id = ?`
        )
        .run(params.note ?? "核对确认未发送，已解锁可重新授权", now, this.projectId, attempt.attemptId);
      this.db
        .prepare(`UPDATE loom_actions SET status = 'pending', approval_hash = ?, updated_at = ? WHERE project_id = ? AND action_id = ?`)
        .run(freshHash, now, this.projectId, action.actionId);
    });

    return {
      attempt: this.getDispatchAttempt(attempt.attemptId)!,
      action: this.getAction(action.actionId)!,
    };
  }

  /** State #5: Mark Todo completed manually -> record evidence + release blocks edges */
  completeActionManually(params: { actionId: string; note?: string }): {
    action: LoomActionItem;
    evidence: LoomEvidenceRecord;
    clearedBlockingEdgeIds: string[];
  } {
    const action = this.getAction(params.actionId);
    if (!action) throw new Error(`找不到行动卡：${params.actionId}`);
    const now = new Date().toISOString();

    const { record: evidence } = this.recordEvidence({
      sourceKind: "human_marked_done",
      sourceLocator: `action:${action.actionId}`,
      channelId: "veloom_todo",
      isolationKey: `done:${action.actionId}`,
      eventAt: now,
      actorPrincipal: this.getSelfAnchor()?.ownerPrincipal ?? action.ownerPrincipal,
      isOwnerAction: true,
      excerpt: `用户确认已完成「${action.title}」${params.note ? `：${params.note}` : ""}`,
      metadata: { actionId: action.actionId },
    });

    const clearedBlockingEdgeIds: string[] = [];
    runImmediateTx(this.db, () => {
      this.db
        .prepare(`UPDATE loom_actions SET status = 'completed_manually', updated_at = ? WHERE project_id = ? AND action_id = ?`)
        .run(now, this.projectId, action.actionId);

      for (const infId of action.compiledInferenceIds) {
        const blocking = this.db
          .prepare(`SELECT id FROM loom_inference_edges WHERE project_id = ? AND source_id = ? AND edge_kind = 'blocks'`)
          .all(this.projectId, infId) as Array<{ id: string }>;
        for (const e of blocking) {
          this.db.prepare(`DELETE FROM loom_inference_edges WHERE project_id = ? AND id = ?`).run(this.projectId, e.id);
          clearedBlockingEdgeIds.push(e.id);
        }
      }
    });

    return {
      action: this.getAction(action.actionId)!,
      evidence,
      clearedBlockingEdgeIds,
    };
  }

  /** State #6: Dismiss / Ignore -> sticky fingerprint, optional human_authored suppression rule, NEVER mutate facts */
  dismissAction(params: {
    actionId: string;
    suppressCategory?: { audience: string; channel: string; docKind: string; statement: string };
  }): { action: LoomActionItem; createdRule: LoomUserRule | null } {
    const action = this.getAction(params.actionId);
    if (!action) throw new Error(`找不到行动卡：${params.actionId}`);
    const now = new Date().toISOString();

    runImmediateTx(this.db, () => {
      this.db
        .prepare(`UPDATE loom_actions SET status = 'dismissed', updated_at = ? WHERE project_id = ? AND action_id = ?`)
        .run(now, this.projectId, action.actionId);

      this.db
        .prepare(
          `INSERT OR REPLACE INTO loom_sticky_dismissals (project_id, fingerprint, reason_kind, created_at)
           VALUES (?, ?, 'dismissed', ?)`
        )
        .run(this.projectId, action.fingerprint, now);

      this.appendFeedbackTx({
        kind: "dismiss",
        audience: action.dispatchPreview?.targetLabel ?? "通用",
        channel: action.dispatchPreview?.channelLabel ?? "todo",
        docKind: action.actionKind,
        summary: `用户忽略事项「${action.title}」（已记入粘性指纹永不复扰）`,
        factOnly: false,
        actionId: action.actionId,
        evidenceVersionId: null,
      });
    });

    const createdRule = params.suppressCategory
      ? this.setHumanRule({
          strength: "hard",
          audience: params.suppressCategory.audience,
          channel: params.suppressCategory.channel,
          docKind: params.suppressCategory.docKind,
          statement: params.suppressCategory.statement,
          enabled: true,
        })
      : null;

    return { action: this.getAction(action.actionId)!, createdRule };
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
    const action = this.getAction(params.actionId);
    if (!action) throw new Error(`找不到行动卡：${params.actionId}`);
    const now = new Date().toISOString();
    const targetInfIds =
      params.wrongInferenceIds && params.wrongInferenceIds.length > 0
        ? params.wrongInferenceIds
        : action.compiledInferenceIds;

    const rootDocAnchorRefs: Array<{ docId: string; anchorId: string }> = [];
    const seenAnchors = new Set<string>();
    for (const infId of targetInfIds) {
      const inf = this.getInference(infId);
      if (!inf) continue;
      for (const ref of inf.anchorRefs) {
        if (!seenAnchors.has(ref.anchorId)) {
          seenAnchors.add(ref.anchorId);
          rootDocAnchorRefs.push({ docId: ref.docId, anchorId: ref.anchorId });
        }
      }
    }

    let affectedSiblingActionIds: string[] = [];

    runImmediateTx(this.db, () => {
      this.db
        .prepare(`UPDATE loom_actions SET status = 'rejected_as_wrong', approval_hash = NULL, updated_at = ? WHERE project_id = ? AND action_id = ?`)
        .run(now, this.projectId, action.actionId);

      for (const infId of targetInfIds) {
        this.db
          .prepare(`UPDATE loom_inferences SET rejected_by_human = 1, lifecycle = 'superseded', updated_at = ? WHERE project_id = ? AND id = ?`)
          .run(now, this.projectId, infId);
      }

      affectedSiblingActionIds = this.invalidatePendingActionsForInferences(
        targetInfIds,
        `关联推演已被用户标为有误（${params.reason}）`
      ).filter((id) => id !== action.actionId);

      this.appendFeedbackTx({
        kind: "rejection",
        audience: action.dispatchPreview?.targetLabel ?? "通用",
        channel: action.dispatchPreview?.channelLabel ?? "todo",
        docKind: action.actionKind,
        summary: `用户指出推演有误「${action.title}」：${params.reason}`,
        factOnly: false,
        actionId: action.actionId,
        evidenceVersionId: null,
      });
    });

    return {
      action: this.getAction(action.actionId)!,
      rejectedInferenceIds: targetInfIds,
      affectedSiblingActionIds,
      rootDocAnchorRefs,
    };
  }

  /** Direct Star-Map rejection: mark a single inference node rejected_by_human & invalidate dependent actions */
  rejectInference(params: { inferenceId: string; reason: string }): {
    inference: LoomInferenceNode;
    affectedActionIds: string[];
    rootDocAnchorRefs: Array<{ docId: string; anchorId: string }>;
  } {
    const inf = this.getInference(params.inferenceId);
    if (!inf) throw new Error(`找不到推演节点：${params.inferenceId}`);
    const now = new Date().toISOString();
    let affectedActionIds: string[] = [];

    runImmediateTx(this.db, () => {
      this.db
        .prepare(`UPDATE loom_inferences SET rejected_by_human = 1, lifecycle = 'superseded', updated_at = ? WHERE project_id = ? AND id = ?`)
        .run(now, this.projectId, inf.id);
      affectedActionIds = this.invalidatePendingActionsForInferences(
        [inf.id],
        `星图推演节点「${inf.title}」已被用户标为有误（${params.reason}）`
      );
      this.appendFeedbackTx({
        kind: "rejection",
        audience: "通用",
        channel: "star_map",
        docKind: inf.kind,
        summary: `用户在星图中指出推演有误「${inf.title}」：${params.reason}`,
        factOnly: false,
        actionId: null,
        evidenceVersionId: null,
      });
    });

    return {
      inference: this.getInference(inf.id)!,
      affectedActionIds,
      rootDocAnchorRefs: inf.anchorRefs.map((r) => ({ docId: r.docId, anchorId: r.anchorId })),
    };
  }

  /** State #8: Delete action card -> tombstone only, ZERO doc mutation & ZERO negative style learning! */
  deleteAction(actionId: string): { deleted: boolean } {
    const action = this.getAction(actionId);
    if (!action) return { deleted: false };
    const now = new Date().toISOString();

    runImmediateTx(this.db, () => {
      this.db
        .prepare(`UPDATE loom_actions SET status = 'deleted', approval_hash = NULL, updated_at = ? WHERE project_id = ? AND action_id = ?`)
        .run(now, this.projectId, actionId);
      this.db
        .prepare(
          `INSERT OR REPLACE INTO loom_sticky_dismissals (project_id, fingerprint, reason_kind, created_at)
           VALUES (?, ?, 'deleted_tombstone', ?)`
        )
        .run(this.projectId, action.fingerprint, now);
    });
    return { deleted: true };
  }

  // -------------------------------------------------------------------------
  // Execution Plan Lifecycle (Approve -> Background Execute -> Review -> Accept)
  // -------------------------------------------------------------------------

  /** Temp-save edits to an execution plan (ZERO reverse impact to docs/rules). */
  savePlanEdit(params: { actionId: string; executionPlan: LoomExecutionPlanSpec }): LoomActionItem {
    const action = this.getAction(params.actionId);
    if (!action) throw new Error(`找不到行动卡：${params.actionId}`);
    if (action.actionKind !== "plan") throw new Error("仅执行方案类待办支持方案编辑暂存");
    const now = new Date().toISOString();
    runImmediateTx(this.db, () => {
      this.db
        .prepare(
          `UPDATE loom_actions
           SET execution_plan_json = ?, status = 'plan_saved', stale_needs_refresh = 0, stale_reason = NULL, updated_at = ?
           WHERE project_id = ? AND action_id = ?`
        )
        .run(JSON.stringify(params.executionPlan), now, this.projectId, action.actionId);
    });
    return this.getAction(action.actionId)!;
  }

  /** Escalate a draft card into a full Execution Plan without losing anchors, inferences, or evidence. */
  escalateDraftToPlan(params: {
    actionId: string;
    category?: LoomExecutionPlanCategory;
    reason?: string;
  }): LoomActionItem {
    const action = this.getAction(params.actionId);
    if (!action) throw new Error(`找不到行动卡：${params.actionId}`);
    if (action.actionKind !== "draft") throw new Error("仅预制草稿支持转为执行方案");
    const now = new Date().toISOString();
    const targetPath =
      action.dispatchPreview?.adapterKind === "local_workspace"
        ? String(
            action.dispatchPreview.payload.relativePath ??
              action.dispatchPreview.payload.filePath ??
              action.dispatchPreview.targetLabel ??
              ""
          ).trim()
        : "";
    const inferredCategory: LoomExecutionPlanCategory =
      params.category ??
      (/\.(ts|tsx|js|jsx|py|go|rs|java|c|cpp|h|css|scss|sql|sh)$/i.test(targetPath)
        ? "code"
        : /\.(pptx|docx|xlsx|pdf)$/i.test(targetPath)
          ? "office"
          : /\.(png|jpg|jpeg|webp|svg|gif)$/i.test(targetPath)
            ? "media"
            : "document");
    const synthesizedPlan: LoomExecutionPlanSpec = {
      category: inferredCategory,
      summary: params.reason?.trim()
        ? `${action.reasoningView.goal || action.title}（${params.reason.trim()}）`
        : action.reasoningView.goal || action.title,
      deliverables: targetPath
        ? [{ path: targetPath, description: action.title }]
        : [{ path: "待确定产出路径", description: action.title }],
      steps: [
        "核对关联脉络文档与项目现有文件上下文",
        action.draftText?.trim()
          ? `基于原有草稿方向完善并产出完整内容：${action.draftText.trim().slice(0, 120)}`
          : `完成「${action.title}」所需的全部文件编写与修改`,
        "自检产出物是否符合用户亲定规则与验收标准",
      ],
      expectedTools: ["项目文件读写", "脉络只读查阅"],
      acceptanceCriteria: ["产出物已落盘至项目空间且内容完整可预览"],
      followUpHint:
        action.dispatchPreview && action.dispatchPreview.adapterKind !== "local_workspace"
          ? {
              channelLabel: action.dispatchPreview.channelLabel,
              targetLabel: action.dispatchPreview.targetLabel,
            }
          : null,
    };
    const planJson = JSON.stringify(synthesizedPlan);
    runImmediateTx(this.db, () => {
      this.db
        .prepare(
          `UPDATE loom_actions
           SET action_kind = 'plan', status = 'pending', approval_hash = NULL,
               ai_execution_plan_json = ?, execution_plan_json = ?, updated_at = ?
           WHERE project_id = ? AND action_id = ?`
        )
        .run(planJson, planJson, now, this.projectId, action.actionId);
    });
    return this.getAction(action.actionId)!;
  }

  /** Mark an Execution Plan as actively running in its bound background/quick-panel session. */
  startPlanExecution(params: { actionId: string; sessionId: string }): LoomActionItem {
    const action = this.getAction(params.actionId);
    if (!action) throw new Error(`找不到行动卡：${params.actionId}`);
    if (action.actionKind !== "plan") throw new Error("仅执行方案类待办支持启动托管执行");
    const now = new Date().toISOString();
    runImmediateTx(this.db, () => {
      this.db
        .prepare(
          `UPDATE loom_actions
           SET status = 'executing', linked_session_id = ?, stale_needs_refresh = 0, stale_reason = NULL, updated_at = ?
           WHERE project_id = ? AND action_id = ?`
        )
        .run(params.sessionId, now, this.projectId, action.actionId);
    });
    return this.getAction(action.actionId)!;
  }

  /** Record completed turn output & produced workspace artifacts -> transitions plan into awaiting_review. */
  recordPlanExecutionTurnResult(params: {
    actionId: string;
    sessionId: string;
    summary: string;
    producedArtifacts: LoomProducedArtifact[];
  }): LoomActionItem {
    const action = this.getAction(params.actionId);
    if (!action) throw new Error(`找不到行动卡：${params.actionId}`);
    if (action.actionKind !== "plan") throw new Error("目标行动卡不是执行方案");
    const now = new Date().toISOString();
    const mergedMap = new Map<string, LoomProducedArtifact>();
    for (const prev of action.producedArtifacts) mergedMap.set(prev.relativePath, prev);
    for (const art of params.producedArtifacts) mergedMap.set(art.relativePath, art);
    const mergedArtifacts = [...mergedMap.values()];

    runImmediateTx(this.db, () => {
      this.db
        .prepare(
          `UPDATE loom_actions
           SET status = 'awaiting_review', linked_session_id = ?, execution_summary = ?,
               produced_artifacts_json = ?, updated_at = ?
           WHERE project_id = ? AND action_id = ?`
        )
        .run(
          params.sessionId,
          params.summary.trim().slice(0, 2000),
          JSON.stringify(mergedArtifacts),
          now,
          this.projectId,
          action.actionId
        );
    });
    return this.getAction(action.actionId)!;
  }

  /** Safely revert an executing plan if the underlying model turn failed or was cancelled. */
  revertPlanExecutionOnAbort(params: { actionId: string; errorMessage?: string }): LoomActionItem | null {
    const action = this.getAction(params.actionId);
    if (!action || action.actionKind !== "plan" || action.status !== "executing") return action;
    const now = new Date().toISOString();
    const fallbackStatus: LoomActionStatus =
      action.producedArtifacts.length > 0 || Boolean(action.executionSummary) ? "awaiting_review" : "plan_saved";
    const summaryNote = params.errorMessage?.trim()
      ? action.executionSummary
        ? `${action.executionSummary}\n\n（最近一次执行中断：${params.errorMessage.trim().slice(0, 240)}）`
        : `执行中断：${params.errorMessage.trim().slice(0, 240)}`
      : action.executionSummary;
    runImmediateTx(this.db, () => {
      this.db
        .prepare(
          `UPDATE loom_actions
           SET status = ?, execution_summary = ?, updated_at = ?
           WHERE project_id = ? AND action_id = ?`
        )
        .run(fallbackStatus, summaryNote ?? null, now, this.projectId, action.actionId);
    });
    return this.getAction(action.actionId);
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
    const action = this.getAction(params.actionId);
    if (!action) throw new Error(`找不到行动卡：${params.actionId}`);
    if (action.actionKind !== "plan") throw new Error("仅执行方案支持产物验收");
    const now = new Date().toISOString();
    const artifactSummary =
      action.producedArtifacts.length > 0
        ? action.producedArtifacts.map((a) => `${a.relativePath} (${a.contentHash.slice(0, 8)})`).join("、")
        : "无新增文件";

    const { record: evidence } = this.recordEvidence({
      sourceKind: "plan_completed",
      sourceLocator: `plan:${action.actionId}`,
      channelId: "veloom_todo",
      isolationKey: `plan:${action.actionId}`,
      eventAt: now,
      actorPrincipal: this.getSelfAnchor()?.ownerPrincipal ?? action.ownerPrincipal,
      isOwnerAction: true,
      excerpt: `已验收通过执行方案「${action.title}」，空间产出物：${artifactSummary}${params.note ? `；备注：${params.note}` : ""}`,
      metadata: {
        actionId: action.actionId,
        linkedSessionId: action.linkedSessionId,
        producedArtifacts: action.producedArtifacts,
      },
    });

    const planEdited =
      Boolean(action.aiExecutionPlan && action.executionPlan) &&
      JSON.stringify(action.aiExecutionPlan) !== JSON.stringify(action.executionPlan);

    const clearedBlockingEdgeIds: string[] = [];
    runImmediateTx(this.db, () => {
      this.db
        .prepare(`UPDATE loom_actions SET status = 'completed', updated_at = ? WHERE project_id = ? AND action_id = ?`)
        .run(now, this.projectId, action.actionId);

      for (const infId of action.compiledInferenceIds) {
        const blocking = this.db
          .prepare(`SELECT id FROM loom_inference_edges WHERE project_id = ? AND source_id = ? AND edge_kind = 'blocks'`)
          .all(this.projectId, infId) as Array<{ id: string }>;
        for (const e of blocking) {
          this.db.prepare(`DELETE FROM loom_inference_edges WHERE project_id = ? AND id = ?`).run(this.projectId, e.id);
          clearedBlockingEdgeIds.push(e.id);
        }
      }

      this.appendFeedbackTx({
        kind: planEdited ? "plan_diff" : "zero_edit_accept",
        audience: "通用",
        channel: action.executionPlan?.category ?? "plan",
        docKind: "plan",
        summary: planEdited
          ? `用户调整执行方案「${action.title}」并验收通过（步骤数 ${action.executionPlan?.steps.length ?? 0}，产出 ${action.producedArtifacts.length} 个文件）`
          : `用户原样采纳执行方案「${action.title}」并验收通过`,
        factOnly: false,
        actionId: action.actionId,
        evidenceVersionId: evidence.versionId,
      });
    });

    // Write verified completion summary + workspace pointers back to linked matter doc (NEVER copy raw files into Loom!)
    const anchorMap = this.getAllSectionAnchorsMap();
    const candidateDocIds = [
      ...new Set(
        action.compiledAnchorIds
          .map((aid) => anchorMap.get(aid)?.docId)
          .filter((id): id is string => Boolean(id))
      ),
    ];
    for (const did of candidateDocIds) {
      const candidate = this.readDoc(did, "full");
      if (!candidate || candidate.index.role !== "matter") continue;
      const line = `- [${now.slice(0, 16)}] 执行方案「${action.title}」已验收通过，空间产物：${artifactSummary}${params.note ? `（${params.note}）` : ""}`;
      const heading = "## 推进与回执记录";
      const nextBody = candidate.body.includes(heading)
        ? `${candidate.body.trimEnd()}\n${line}\n`
        : `${candidate.body.trimEnd()}\n\n${heading}\n${line}\n`;
      if (nextBody.length <= LOOM_MAX_DOC_CHARS) {
        const parsed = parseMarkdownSections(candidate.index.docId, nextBody, candidate.index.title);
        const mergedAnchors = parsed.sections.map((s) => {
          const old = candidate.semantics.sectionAnchors.find((a) => a.anchorId === s.anchorId);
          return old
            ? {
                ...old,
                paragraphHash: s.paragraphHash,
                excerpt: s.excerpt,
                evidenceVersionIds: [...new Set([...old.evidenceVersionIds, evidence.versionId])],
              }
            : {
                anchorId: s.anchorId,
                docId: candidate.index.docId,
                sectionHeading: s.sectionHeading,
                paragraphHash: s.paragraphHash,
                excerpt: s.excerpt,
                evidenceVersionIds: [evidence.versionId],
                humanEditedAt: null,
                conflictHitCount: 0,
                conflictEvidenceIds: [],
              };
        });
        const bodyHash = sha256Hex(parsed.cleanBody);
        const nextEvIds = [...new Set([...candidate.index.evidenceIds, evidence.versionId])];
        writeFileAtomicallySync(join(this.paths.docsDir, `${candidate.index.slug}.md`), parsed.cleanBody);
        runImmediateTx(this.db, () => {
          this.db
            .prepare(
              `UPDATE loom_doc_index
               SET body_hash = ?, body_char_count = ?, evidence_ids_json = ?, updated_at = ?
               WHERE project_id = ? AND doc_id = ?`
            )
            .run(bodyHash, parsed.cleanBody.length, JSON.stringify(nextEvIds), now, this.projectId, candidate.index.docId);
          this.db
            .prepare(`UPDATE loom_doc_semantics SET section_anchors_json = ?, updated_at = ? WHERE project_id = ? AND doc_id = ?`)
            .run(JSON.stringify(mergedAnchors), now, this.projectId, candidate.index.docId);
        });
      }
      break;
    }

    // Optional follow-up notification / dispatch draft (user explicitly opted in!)
    let followUpDraftAction: LoomActionItem | null = null;
    if (params.createFollowUpDraft) {
      const f = params.createFollowUpDraft;
      const channelLabel = f.channelLabel || action.executionPlan?.followUpHint?.channelLabel || "复制终稿手动发送";
      const targetLabel = f.targetLabel || action.executionPlan?.followUpHint?.targetLabel || "相关干系人";
      const draftBody =
        f.draftText?.trim() ||
        [
          `已完成「${action.title}」。`,
          action.executionSummary ? `\n要点：${action.executionSummary.slice(0, 320)}` : "",
          action.producedArtifacts.length > 0
            ? `\n相关产出文件：${action.producedArtifacts.map((a) => a.relativePath).join("、")}`
            : "",
        ]
          .filter(Boolean)
          .join("");
      followUpDraftAction = this.submitAction({
        actionKind: "draft",
        title: f.title?.trim() || `同步成果：${action.title}`,
        shortLabel: `同步：${action.shortLabel}`,
        ownerPrincipal: action.ownerPrincipal,
        reasoningView: {
          origin: `执行方案「${action.title}」已验收通过`,
          goal: `将最终产出与进展同步给 ${targetLabel}`,
          considerations: "基于已验收的真实产物生成通知草稿，待你核对后决定是否发出。",
          appliedRules: action.reasoningView.appliedRules,
          risks: [],
          simulationCheck: "仅生成待审批草稿，未触发任何自动外发。",
        },
        compiledAnchorIds: action.compiledAnchorIds,
        compiledInferenceIds: [],
        compiledRuleIds: action.compiledRuleIds,
        evidenceVersionIds: [evidence.versionId],
        fingerprint: `followup:${action.actionId}:${now.slice(0, 19)}`,
        aiDraftText: draftBody,
        dispatchPreview: {
          adapterKind: "manual_copy",
          channelLabel,
          targetLabel,
          actionName: "copy",
          payload: { text: draftBody },
          readableFields: [
            { label: "同步对象", value: targetLabel },
            { label: "附带产物", value: artifactSummary },
          ],
        },
      });
    }

    return {
      action: this.getAction(action.actionId)!,
      evidence,
      clearedBlockingEdgeIds,
      followUpDraftAction,
    };
  }

  // -------------------------------------------------------------------------
  // Dynamic Two-Level Star Map Projection (Planet & Comet = SAME Doc Anchors!)
  // -------------------------------------------------------------------------

  projectStarMap(params: {
    mode: "panorama" | "focus";
    focusedCoreId?: string | null;
    includeComets?: boolean;
  }): LoomStarMapProjection {
    const includeComets = params.includeComets !== false;
    const activeActions = this.listActions().filter((a) => ACTIVE_ACTION_STATUSES.has(a.status));
    const allInfs = this.listInferences().filter((i) => !i.rejectedByHuman && i.lifecycle !== "superseded");
    const allInfEdges = this.listInferenceEdges();
    const infById = new Map(allInfs.map((i) => [i.id, i]));
    const rulesById = new Map(this.listRules({ includeDisabled: true, includeSuppressed: false }).map((r) => [r.ruleId, r]));

    // Collect all summarized doc anchors across the <=100 docs (ZERO separate comet table!)
    const docsMap = new Map<string, LoomDocIndexRecord>();
    const docRows = this.db
      .prepare(`SELECT * FROM loom_doc_index WHERE project_id = ?`)
      .all(this.projectId) as Array<Record<string, unknown>>;
    for (const r of docRows) {
      const idx = this.mapDocIndexRow(r);
      docsMap.set(idx.docId, idx);
    }
    const anchorMap = this.getAllSectionAnchorsMap();

    // Compute which active Cores adopt each doc anchor (via Core <- Star <- DocAnchor or direct compiledAnchorIds)
    const anchorAdoptedByCores = new Map<string, Set<string>>();
    for (const a of anchorMap.values()) anchorAdoptedByCores.set(a.anchorId, new Set());

    const coreSupportedStars = new Map<string, Set<string>>();
    const coreAdoptedAnchors = new Map<string, Set<string>>();

    for (const act of activeActions) {
      const starSet = new Set<string>();
      const anchorSet = new Set<string>();

      // Expand 1-hop upstream inference dependencies too
      const frontier = [...act.compiledInferenceIds];
      for (const sid of frontier) {
        if (infById.has(sid)) starSet.add(sid);
      }
      for (const e of allInfEdges) {
        if (starSet.has(e.targetId) && infById.has(e.sourceId)) {
          starSet.add(e.sourceId);
        }
      }

      for (const sid of starSet) {
        const inf = infById.get(sid);
        if (!inf) continue;
        for (const ref of inf.anchorRefs) {
          if (anchorMap.has(ref.anchorId)) anchorSet.add(ref.anchorId);
        }
      }
      for (const aid of act.compiledAnchorIds) {
        if (anchorMap.has(aid)) anchorSet.add(aid);
      }

      coreSupportedStars.set(act.actionId, starSet);
      coreAdoptedAnchors.set(act.actionId, anchorSet);
      for (const aid of anchorSet) {
        anchorAdoptedByCores.get(aid)?.add(act.actionId);
      }
    }

    const nodes: LoomStarMapNode[] = [];
    const edges: LoomStarMapEdge[] = [];
    const addedNodeIds = new Set<string>();

    const addNode = (node: LoomStarMapNode) => {
      if (addedNodeIds.has(node.id)) return;
      addedNodeIds.add(node.id);
      nodes.push(node);
    };

    const makeCoreNode = (act: LoomActionItem): LoomStarMapNode => ({
      id: `core:${act.actionId}`,
      entityId: act.actionId,
      entityKind: "action",
      effectiveTier: "core",
      group: act.actionKind === "decision" ? "decision" : act.actionKind === "plan" ? "plan" : "output",
      label: act.title,
      shortLabel: act.shortLabel,
      status: act.staleNeedsRefresh ? "需刷新" : act.status,
      summary: act.reasoningView.origin,
      staleNeedsRefresh: act.staleNeedsRefresh,
    });

    const makeStarNode = (inf: LoomInferenceNode): LoomStarMapNode => ({
      id: `star:${inf.id}`,
      entityId: inf.id,
      entityKind: "inference",
      effectiveTier: "star",
      group: inf.kind === "conflict" || inf.kind === "risk" ? "conflict" : "inference",
      label: inf.title,
      shortLabel: inf.title,
      status: inf.lifecycle,
      summary: inf.summary,
      humanEditConflictNote: inf.humanEditConflictNote,
      rejectedByHuman: inf.rejectedByHuman,
    });

    const makeRuleStarNode = (rule: LoomUserRule): LoomStarMapNode => ({
      id: `rule:${rule.ruleId}`,
      entityId: rule.ruleId,
      entityKind: "rule",
      effectiveTier: "star",
      group: "experience",
      label: rule.statement.slice(0, 32),
      shortLabel: rule.statement.slice(0, 18),
      status: rule.origin === "human_authored" ? "亲定铁则" : "启用规则",
      summary: rule.statement,
      isHardRule: rule.origin === "human_authored",
    });

    const clipLabel = (raw: string, max: number): string => {
      const clean = raw.trim();
      return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
    };

    const makeAnchorNode = (anchor: LoomSectionAnchor, asComet: boolean): LoomStarMapNode => {
      const doc = docsMap.get(anchor.docId);
      const adoptedCores = [...(anchorAdoptedByCores.get(anchor.anchorId) ?? [])];
      return {
        id: `anchor:${anchor.anchorId}`,
        entityId: anchor.anchorId,
        entityKind: "doc_anchor",
        effectiveTier: asComet ? "comet" : "planet",
        group: asComet ? "comet" : "doc",
        label: `${doc?.title ?? anchor.docId} · ${anchor.sectionHeading}`,
        shortLabel: `${clipLabel(doc?.title ?? anchor.docId, 8)} · ${clipLabel(anchor.sectionHeading, 8)}`,
        status: asComet ? "本次未采纳（彗星）" : "已采纳段落（行星）",
        summary: anchor.excerpt,
        docId: anchor.docId,
        docTitle: doc?.title,
        docRole: doc?.role,
        sectionHeading: anchor.sectionHeading,
        paragraphQuote: anchor.excerpt,
        adoptedByCoreIds: adoptedCores,
      };
    };

    if (params.mode === "panorama") {
      for (const act of activeActions) {
        addNode(makeCoreNode(act));
        for (const sid of coreSupportedStars.get(act.actionId) ?? []) {
          const inf = infById.get(sid);
          if (!inf) continue;
          addNode(makeStarNode(inf));
          if (act.compiledInferenceIds.includes(sid)) {
            edges.push({ source: `star:${sid}`, target: `core:${act.actionId}`, relation: "支撑", edgeKind: "drives" });
          }
        }
        for (const rid of act.compiledRuleIds) {
          const rule = rulesById.get(rid);
          if (!rule) continue;
          addNode(makeRuleStarNode(rule));
          edges.push({ source: `rule:${rid}`, target: `core:${act.actionId}`, relation: "约束口径", edgeKind: "governed_by" });
        }
      }
      for (const e of allInfEdges) {
        if (addedNodeIds.has(`star:${e.sourceId}`) && addedNodeIds.has(`star:${e.targetId}`)) {
          edges.push({ source: `star:${e.sourceId}`, target: `star:${e.targetId}`, relation: e.label || e.edgeKind, edgeKind: e.edgeKind });
        }
      }

      let adoptedAnchorCount = 0;
      let unadoptedAnchorCount = 0;
      for (const anchor of anchorMap.values()) {
        const cores = anchorAdoptedByCores.get(anchor.anchorId)?.size ?? 0;
        if (cores > 0) {
          adoptedAnchorCount++;
        } else {
          unadoptedAnchorCount++;
          if (includeComets) addNode(makeAnchorNode(anchor, true));
        }
      }

      return {
        projectId: this.projectId,
        mode: "panorama",
        focusedCoreId: null,
        nodes,
        edges,
        stats: {
          docCount: docsMap.size,
          maxDocs: LOOM_MAX_DOCS,
          activeCoreCount: activeActions.length,
          adoptedAnchorCount,
          unadoptedAnchorCount,
        },
      };
    }

    // Focus Mode (Single-Core 4-tier radial trace: Core <- Star <- Planet <- Satellite + optional Comets)
    const focused =
      (params.focusedCoreId ? activeActions.find((a) => a.actionId === params.focusedCoreId) : null) ??
      activeActions[0] ??
      null;

    if (!focused) {
      return {
        projectId: this.projectId,
        mode: "focus",
        focusedCoreId: null,
        nodes: [],
        edges: [],
        stats: {
          docCount: docsMap.size,
          maxDocs: LOOM_MAX_DOCS,
          activeCoreCount: 0,
          adoptedAnchorCount: 0,
          unadoptedAnchorCount: anchorMap.size,
        },
      };
    }

    addNode(makeCoreNode(focused));
    const focusedStars = coreSupportedStars.get(focused.actionId) ?? new Set<string>();
    const focusedAnchors = coreAdoptedAnchors.get(focused.actionId) ?? new Set<string>();
    const neededEvidenceIds = new Set<string>();

    for (const sid of focusedStars) {
      const inf = infById.get(sid);
      if (!inf) continue;
      addNode(makeStarNode(inf));
      if (focused.compiledInferenceIds.includes(sid)) {
        edges.push({ source: `star:${sid}`, target: `core:${focused.actionId}`, relation: "支撑", edgeKind: "drives" });
      }
      for (const ref of inf.anchorRefs) {
        const anchor = anchorMap.get(ref.anchorId);
        if (!anchor) continue;
        addNode(makeAnchorNode(anchor, false));
        edges.push({
          source: `anchor:${anchor.anchorId}`,
          target: `star:${sid}`,
          relation: ref.relationLabel || "源自段落",
          edgeKind: "derived_from",
        });
        for (const evId of anchor.evidenceVersionIds) neededEvidenceIds.add(evId);
      }
    }

    for (const rid of focused.compiledRuleIds) {
      const rule = rulesById.get(rid);
      if (!rule) continue;
      addNode(makeRuleStarNode(rule));
      edges.push({ source: `rule:${rid}`, target: `core:${focused.actionId}`, relation: "红线约束", edgeKind: "governed_by" });
      for (const evId of rule.evidenceVersionIds) neededEvidenceIds.add(evId);
    }

    for (const e of allInfEdges) {
      if (focusedStars.has(e.sourceId) && focusedStars.has(e.targetId)) {
        edges.push({ source: `star:${e.sourceId}`, target: `star:${e.targetId}`, relation: e.label || e.edgeKind, edgeKind: e.edgeKind });
      }
    }

    // Add Satellites (raw evidence slices)
    const evList = this.readEvidence([...neededEvidenceIds]);
    for (const ev of evList) {
      addNode({
        id: `ev:${ev.versionId}`,
        entityId: ev.versionId,
        entityKind: "evidence",
        effectiveTier: "satellite",
        group: "evidence",
        label: ev.sourceLocator,
        shortLabel: ev.sourceLocator.slice(0, 18),
        status: ev.sourceKind,
        summary: ev.excerpt,
        locator: ev.sourceLocator,
        quote: ev.excerpt,
      });
    }

    for (const aid of focusedAnchors) {
      const anchor = anchorMap.get(aid);
      if (!anchor) continue;
      addNode(makeAnchorNode(anchor, false));
      for (const evId of anchor.evidenceVersionIds) {
        if (addedNodeIds.has(`ev:${evId}`)) {
          edges.push({ source: `ev:${evId}`, target: `anchor:${aid}`, relation: "事实来源", edgeKind: "evidenced_by" });
        }
      }
    }
    for (const rid of focused.compiledRuleIds) {
      const rule = rulesById.get(rid);
      if (!rule) continue;
      for (const evId of rule.evidenceVersionIds) {
        if (addedNodeIds.has(`ev:${evId}`)) {
          edges.push({ source: `ev:${evId}`, target: `rule:${rid}`, relation: "规则依据", edgeKind: "evidenced_by" });
        }
      }
    }

    // Unadopted doc paragraphs for THIS focused Core -> dynamically projected as Comets!
    let unadoptedAnchorCount = 0;
    for (const anchor of anchorMap.values()) {
      if (focusedAnchors.has(anchor.anchorId)) continue;
      unadoptedAnchorCount++;
      if (includeComets) addNode(makeAnchorNode(anchor, true));
    }

    return {
      projectId: this.projectId,
      mode: "focus",
      focusedCoreId: focused.actionId,
      nodes,
      edges,
      stats: {
        docCount: docsMap.size,
        maxDocs: LOOM_MAX_DOCS,
        activeCoreCount: activeActions.length,
        adoptedAnchorCount: focusedAnchors.size,
        unadoptedAnchorCount,
      },
    };
  }

  // -------------------------------------------------------------------------
  // Query Helpers & Internal Mechanics
  // -------------------------------------------------------------------------

  countDocs(): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM loom_doc_index WHERE project_id = ?`)
      .get(this.projectId) as { cnt: number };
    return Number(row.cnt ?? 0);
  }

  listAllDocs(): LoomDocSummaryCard[] {
    return this.searchDocs({ includeCold: true, limit: LOOM_MAX_DOCS });
  }

  getInference(id: string): LoomInferenceNode | null {
    const row = this.db
      .prepare(`SELECT * FROM loom_inferences WHERE project_id = ? AND id = ?`)
      .get(this.projectId, id) as Record<string, unknown> | undefined;
    return row ? this.mapInferenceRow(row) : null;
  }

  listInferences(): LoomInferenceNode[] {
    const rows = this.db
      .prepare(`SELECT * FROM loom_inferences WHERE project_id = ? ORDER BY event_at DESC`)
      .all(this.projectId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapInferenceRow(r));
  }

  listInferenceEdges(): LoomInferenceEdge[] {
    const rows = this.db
      .prepare(`SELECT * FROM loom_inference_edges WHERE project_id = ?`)
      .all(this.projectId) as Array<Record<string, unknown>>;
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

  getAction(actionId: string): LoomActionItem | null {
    const row = this.db
      .prepare(`SELECT * FROM loom_actions WHERE project_id = ? AND action_id = ?`)
      .get(this.projectId, actionId) as Record<string, unknown> | undefined;
    return row ? this.mapActionRow(row) : null;
  }

  listActions(statusFilter?: LoomActionItem["status"][]): LoomActionItem[] {
    const rows = this.db
      .prepare(`SELECT * FROM loom_actions WHERE project_id = ? ORDER BY updated_at DESC`)
      .all(this.projectId) as Array<Record<string, unknown>>;
    const items = rows.map((r) => this.mapActionRow(r));
    if (!statusFilter || statusFilter.length === 0) return items;
    const allowed = new Set(statusFilter);
    return items.filter((a) => allowed.has(a.status));
  }

  getRule(ruleId: string): LoomUserRule | null {
    const row = this.db
      .prepare(`SELECT * FROM loom_user_rules WHERE project_id = ? AND rule_id = ?`)
      .get(this.projectId, ruleId) as Record<string, unknown> | undefined;
    return row ? this.mapRuleRow(row) : null;
  }

  getDispatchAttempt(attemptId: string): LoomDispatchAuditRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM loom_dispatch_audit WHERE project_id = ? AND attempt_id = ?`)
      .get(this.projectId, attemptId) as Record<string, unknown> | undefined;
    return row ? this.mapDispatchAuditRow(row) : null;
  }

  getActiveUnknownAttempt(actionId: string): LoomDispatchAuditRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM loom_dispatch_audit
         WHERE project_id = ? AND action_id = ? AND status = 'unknown'
         ORDER BY created_at DESC LIMIT 1`
      )
      .get(this.projectId, actionId) as Record<string, unknown> | undefined;
    return row ? this.mapDispatchAuditRow(row) : null;
  }

  listFeedbackLedger(limit = LOOM_FEW_SHOT_WINDOW): LoomFeedbackEntry[] {
    const rows = this.db
      .prepare(`SELECT * FROM loom_feedback_ledger WHERE project_id = ? ORDER BY created_at DESC LIMIT ?`)
      .all(this.projectId, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapFeedbackRow(r));
  }

  listColdEvictionCandidates() {
    const activeActionDocIds = this.getDocIdsReferencedByOpenActions();
    const rows = this.db
      .prepare(
        `SELECT doc_id, title, temperature, salience_score, updated_at
         FROM loom_doc_index
         WHERE project_id = ?
         ORDER BY CASE temperature WHEN 'cold' THEN 0 WHEN 'warm' THEN 1 ELSE 2 END, salience_score ASC, updated_at ASC
         LIMIT 10`
      )
      .all(this.projectId) as Array<{
      doc_id: string;
      title: string;
      temperature: LoomTemperature;
      salience_score: number;
      updated_at: string;
    }>;
    return rows
      .filter((r) => !activeActionDocIds.has(r.doc_id))
      .map((r) => ({
        docId: r.doc_id,
        title: r.title,
        temperature: r.temperature,
        salienceScore: Number(r.salience_score),
        updatedAt: r.updated_at,
      }));
  }

  private readDocBodyFile(slug: string): string {
    const docPath = join(this.paths.docsDir, `${slug}.md`);
    if (!existsSync(docPath)) return "";
    return readFileSync(docPath, "utf8");
  }

  private archiveDocFile(slug: string): void {
    const src = join(this.paths.docsDir, `${slug}.md`);
    if (!existsSync(src)) return;
    mkdirSync(this.paths.archiveDir, { recursive: true });
    const dst = join(this.paths.archiveDir, `${slug}.${Date.now()}.md`);
    renameSync(src, dst);
  }

  private allocateUniqueSlug(raw: string): string {
    const base = sanitizeDocSlug(raw);
    let candidate = base;
    let idx = 2;
    const stmt = this.db.prepare(`SELECT doc_id FROM loom_doc_index WHERE project_id = ? AND slug = ?`);
    while (stmt.get(this.projectId, candidate)) {
      candidate = `${base}-${idx++}`;
    }
    return candidate;
  }

  private syncFtsRow(
    docId: string,
    title: string,
    tags: string[],
    entityKeys: string[],
    keywordsText: string,
    semanticSummary: string
  ): void {
    this.db.prepare(`DELETE FROM loom_doc_fts WHERE project_id = ? AND doc_id = ?`).run(this.projectId, docId);
    this.db
      .prepare(
        `INSERT INTO loom_doc_fts (project_id, doc_id, title, tags_text, entity_keys_text, keywords_text, semantic_summary)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(this.projectId, docId, title, tags.join(" "), entityKeys.join(" "), keywordsText, semanticSummary);
  }

  private mergeClaimsWithConflicts(existing: LoomClaim[], incoming: LoomClaim[]): LoomClaim[] {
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

  private invalidatePendingActionsForAnchors(anchorIds: string[], reason: string): string[] {
    const targetSet = new Set(anchorIds);
    const affected: string[] = [];
    const now = new Date().toISOString();
    for (const act of this.listActions(["pending", "draft_saved"])) {
      if (act.compiledAnchorIds.some((id) => targetSet.has(id))) {
        this.db
          .prepare(
            `UPDATE loom_actions
             SET stale_needs_refresh = 1, stale_reason = ?, approval_hash = NULL, updated_at = ?
             WHERE project_id = ? AND action_id = ?`
          )
          .run(reason, now, this.projectId, act.actionId);
        affected.push(act.actionId);
      }
    }
    return affected;
  }

  private invalidatePendingActionsForInferences(inferenceIds: string[], reason: string): string[] {
    const targetSet = new Set(inferenceIds);
    const affected: string[] = [];
    const now = new Date().toISOString();
    for (const act of this.listActions(["pending", "draft_saved"])) {
      if (act.compiledInferenceIds.some((id) => targetSet.has(id))) {
        this.db
          .prepare(
            `UPDATE loom_actions
             SET stale_needs_refresh = 1, stale_reason = ?, approval_hash = NULL, updated_at = ?
             WHERE project_id = ? AND action_id = ?`
          )
          .run(reason, now, this.projectId, act.actionId);
        affected.push(act.actionId);
      }
    }
    return affected;
  }

  private findUnresolvedConflictBlockingDraft(
    compiledInferenceIds: string[],
    conflictSlotKey: string | null
  ): LoomInferenceNode | null {
    const activeConflicts = this.listInferences().filter(
      (i) => !i.resolvedByHuman && !i.rejectedByHuman && (i.kind === "conflict" || i.lifecycle === "disputed")
    );
    const compiledSet = new Set(compiledInferenceIds);

    for (const conf of activeConflicts) {
      if (compiledSet.has(conf.id)) return conf;
      if (conflictSlotKey && conf.slotKey === conflictSlotKey) return conf;
    }

    // Check unresolved contradicts edges directly attached to compiled inferences
    const edges = this.listInferenceEdges();
    for (const e of edges) {
      if (e.edgeKind !== "contradicts") continue;
      if (compiledSet.has(e.sourceId) || compiledSet.has(e.targetId)) {
        const src = this.getInference(e.sourceId);
        const dst = this.getInference(e.targetId);
        if (src && !src.resolvedByHuman && src.lifecycle === "disputed") return src;
        if (dst && !dst.resolvedByHuman && dst.lifecycle === "disputed") return dst;
      }
    }

    return null;
  }

  private findPrimaryMatterDocId(anchorIds: string[]): string | null {
    const anchorMap = this.getAllSectionAnchorsMap();
    for (const aid of anchorIds) {
      const anchor = anchorMap.get(aid);
      if (!anchor) continue;
      const row = this.db
        .prepare(`SELECT role FROM loom_doc_index WHERE project_id = ? AND doc_id = ?`)
        .get(this.projectId, anchor.docId) as { role: string } | undefined;
      if (row?.role === "matter") return anchor.docId;
    }
    return null;
  }

  private getDocIdsReferencedByOpenActions(): Set<string> {
    const anchorMap = this.getAllSectionAnchorsMap();
    const docIds = new Set<string>();
    for (const act of this.listActions(["pending", "draft_saved", "issued", "unknown"])) {
      for (const aid of act.compiledAnchorIds) {
        const a = anchorMap.get(aid);
        if (a) docIds.add(a.docId);
      }
    }
    return docIds;
  }

  private getAllSectionAnchorsMap(): Map<string, LoomSectionAnchor> {
    const rows = this.db
      .prepare(`SELECT section_anchors_json FROM loom_doc_semantics WHERE project_id = ?`)
      .all(this.projectId) as Array<{ section_anchors_json: string }>;
    const map = new Map<string, LoomSectionAnchor>();
    for (const r of rows) {
      for (const a of parseJson<LoomSectionAnchor[]>(r.section_anchors_json, [])) {
        map.set(a.anchorId, a);
      }
    }
    return map;
  }

  private appendFeedbackTx(entry: Omit<LoomFeedbackEntry, "feedbackId" | "projectId" | "createdAt">): void {
    const now = new Date().toISOString();
    const feedbackId = `fb_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    this.db
      .prepare(
        `INSERT INTO loom_feedback_ledger (
          project_id, feedback_id, kind, audience, channel, doc_kind, summary,
          fact_only, action_id, evidence_version_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        this.projectId,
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

  private rebuildDynamicClusters(nowIso: string): number {
    const docs = this.searchDocs({ includeCold: false, limit: LOOM_MAX_DOCS });
    const infs = this.listInferences().filter((i) => !i.rejectedByHuman && i.lifecycle !== "superseded");
    const actions = this.listActions(["pending", "draft_saved", "issued", "unknown"]);

    // Group primarily by active matter docs + shared tags/domains, capping at 8 macro clusters
    const buckets = new Map<
      string,
      { title: string; docIds: Set<string>; infIds: Set<string>; actIds: Set<string>; score: number }
    >();

    for (const doc of docs) {
      const key = doc.role === "matter" ? `matter:${doc.docId}` : `role:${doc.role}`;
      const b = buckets.get(key) ?? {
        title: doc.role === "matter" ? doc.title : `${doc.role} 主题沉淀`,
        docIds: new Set(),
        infIds: new Set(),
        actIds: new Set(),
        score: 0,
      };
      b.docIds.add(doc.docId);
      b.score += doc.salienceScore + (doc.temperature === "hot" ? 0.5 : 0.2);
      buckets.set(key, b);
    }

    const anchorMap = this.getAllSectionAnchorsMap();
    for (const inf of infs) {
      const docIds = inf.anchorRefs.map((r) => r.docId);
      for (const b of buckets.values()) {
        if (docIds.some((d) => b.docIds.has(d))) {
          b.infIds.add(inf.id);
          b.score += 0.3;
        }
      }
    }
    for (const act of actions) {
      const actDocIds = act.compiledAnchorIds.map((aid) => anchorMap.get(aid)?.docId).filter(Boolean) as string[];
      for (const b of buckets.values()) {
        if (actDocIds.some((d) => b.docIds.has(d))) {
          b.actIds.add(act.actionId);
          b.score += 0.6;
        }
      }
    }

    const topClusters = [...buckets.entries()]
      .sort((a, b) => b[1].score - a[1].score)
      .slice(0, 8);

    runImmediateTx(this.db, () => {
      this.db.prepare(`DELETE FROM loom_clusters WHERE project_id = ?`).run(this.projectId);
      for (const [key, b] of topClusters) {
        const clusterId = `clu_${sha256Hex(`${this.projectId}|${key}`).slice(0, 12)}`;
        const summary = `包含 ${b.docIds.size} 篇活跃文档、${b.infIds.size} 条推演结论、${b.actIds.size} 条待处理行动`;
        this.db
          .prepare(
            `INSERT INTO loom_clusters (
              project_id, cluster_id, title, summary, salience_score,
              doc_ids_json, inference_ids_json, action_ids_json, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            this.projectId,
            clusterId,
            b.title,
            summary,
            Number(b.score.toFixed(3)),
            JSON.stringify([...b.docIds]),
            JSON.stringify([...b.infIds]),
            JSON.stringify([...b.actIds]),
            nowIso
          );
      }
    });

    return topClusters.length;
  }

  // Row mappers
  private mapDocIndexRow(row: Record<string, unknown>): LoomDocIndexRecord {
    return {
      docId: String(row.doc_id),
      projectId: String(row.project_id),
      slug: String(row.slug),
      title: String(row.title),
      role: row.role as LoomDocRole,
      lifecycle: row.lifecycle as LoomLifecycle,
      temperature: row.temperature as LoomTemperature,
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

  private mapDocSemanticsRow(row: Record<string, unknown>): LoomDocSemanticsRecord {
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

  private mapEvidenceRow(row: Record<string, unknown>): LoomEvidenceRecord {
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

  private mapInferenceRow(row: Record<string, unknown>): LoomInferenceNode {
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

  private mapRuleRow(row: Record<string, unknown>): LoomUserRule {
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

  private mapActionRow(row: Record<string, unknown>): LoomActionItem {
    return {
      actionId: String(row.action_id),
      projectId: String(row.project_id),
      actionKind: row.action_kind as LoomActionItem["actionKind"],
      status: row.status as LoomActionItem["status"],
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

  private mapDispatchAuditRow(row: Record<string, unknown>): LoomDispatchAuditRecord {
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

  private mapFeedbackRow(row: Record<string, unknown>): LoomFeedbackEntry {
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
}
