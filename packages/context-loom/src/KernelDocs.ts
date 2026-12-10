import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  LOOM_MAX_DOCS,
  type LoomClaim,
  type LoomDocCadence,
  type LoomDocFullRecord,
  type LoomDocRhythm,
  type LoomDocRole,
  type LoomDocSummaryCard,
  type LoomLifecycle,
  type LoomSectionAnchor,
  type LoomTemperature,
  type LoomUpsertDocInput,
  type LoomUpsertDocResult,
} from "../../shared/src/LoomTypes.js";
import {
  LoomGuardrailError,
  assertDocCharLimit,
  assertDocCountLimit,
  assertEvidenceRequired,
  assertInferenceHygiene,
  assertNotDeliverableArtifact,
  assertNotThirdPartyOwnerDoc,
  assertSingleSourceIsolation,
  assertTotalCharLimit,
  assertValidCaseDocument,
  sha256Hex,
} from "./Guardrails.js";
import { countTotalDocChars, normalizeDocCadence } from "./KernelCadence.js";
import {
  type KernelDbContext,
  PENDING_STALE_STATUSES,
  allocateUniqueSlug,
  appendFeedbackTx,
  archiveDocFile,
  countDocs,
  findDuplicateTopicDoc,
  findEntityDocByAlias,
  getDocIdsReferencedByOpenActions,
  invalidatePendingActionsForAnchors,
  listActions,
  listInferences,
  mapDocIndexRow,
  mapDocSemanticsRow,
  mergeClaimsWithConflicts,
  parseJson,
  readDocBodyFile,
  syncFtsRow,
  writeFileAtomicallySync,
} from "./KernelContext.js";
import { repointDocLinksForMerge } from "./KernelDocLinks.js";
import { getSelfAnchor, readEvidence } from "./KernelEvidenceRules.js";
import { recomputeDocSalience, searchDocs } from "./KernelRetrieval.js";
import {
  computeBodyHash,
  diffSectionAnchors,
  mergeAiUpdateWithHumanProtection,
  parseMarkdownSections,
} from "./MarkdownSections.js";
import { runImmediateTx } from "./Schema.js";

export { searchDocs };

export function listAllDocs(ctx: KernelDbContext): LoomDocSummaryCard[] {
  return searchDocs(ctx, { includeCold: true, limit: LOOM_MAX_DOCS });
}

// ---------------------------------------------------------------------------
// Primitive #4: loom_read_doc (Anti-drift fallback to Body when semantic_stale=1)
// ---------------------------------------------------------------------------

export function readDoc(
  ctx: KernelDbContext,
  docIdOrSlug: string,
  layer: "semantic" | "body" | "full" = "semantic"
): LoomDocFullRecord | null {
  const indexRow = ctx.db
    .prepare(`SELECT * FROM loom_doc_index WHERE project_id = ? AND (doc_id = ? OR slug = ?)`)
    .get(ctx.projectId, docIdOrSlug, docIdOrSlug) as Record<string, unknown> | undefined;
  if (!indexRow) return null;

  const index = mapDocIndexRow(indexRow);
  const semRow = ctx.db
    .prepare(`SELECT * FROM loom_doc_semantics WHERE project_id = ? AND doc_id = ?`)
    .get(ctx.projectId, index.docId) as Record<string, unknown> | undefined;
  if (!semRow) return null;
  const semantics = mapDocSemanticsRow(semRow);

  const needsBody = layer === "body" || layer === "full" || index.semanticStale;
  const body = needsBody ? readDocBodyFile(ctx, index.slug) : "";
  const staleFallbackUsed = layer === "semantic" && index.semanticStale;

  return {
    index,
    semantics,
    body,
    staleFallbackUsed,
  };
}

export function listColdEvictionCandidates(ctx: KernelDbContext) {
  const activeActionDocIds = getDocIdsReferencedByOpenActions(ctx);
  const rows = ctx.db
    .prepare(
      `SELECT doc_id, title, temperature, cadence, salience_score, updated_at
       FROM loom_doc_index
       WHERE project_id = ? AND cadence = 'one_off'
       ORDER BY CASE temperature WHEN 'cold' THEN 0 WHEN 'warm' THEN 1 ELSE 2 END, salience_score ASC, updated_at ASC
       LIMIT 10`
    )
    .all(ctx.projectId) as Array<{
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

// ---------------------------------------------------------------------------
// Primitive #9: loom_upsert_doc (Pure Body + Anchors + 3-Hit Protection + Cascades)
// ---------------------------------------------------------------------------

export function upsertDoc(ctx: KernelDbContext, input: LoomUpsertDocInput): LoomUpsertDocResult {
  // Guardrail #1: Evidence required and must exist in project's loom_evidence
  assertEvidenceRequired(input.evidenceVersionIds, `文档《${input.title}》`);
  const evidenceRows = readEvidence(ctx, input.evidenceVersionIds);
  if (evidenceRows.length === 0) {
    throw new LoomGuardrailError(
      "EVIDENCE_NOT_FOUND",
      `铁律 #1 拦截：引用的原件切片不存在于当前空间（${input.evidenceVersionIds.join(", ")}）`
    );
  }

  // Guardrail #3: Owner Block & Single-Source Isolation
  const selfAnchor = getSelfAnchor(ctx);
  assertNotThirdPartyOwnerDoc(selfAnchor, input.role, input.title, input.entityKeys ?? []);
  assertSingleSourceIsolation(evidenceRows, input.isolationKey);

  // Deliverable vs Loom separation & Case anti-bloat rules
  assertNotDeliverableArtifact(input.role, input.title, input.body);
  assertValidCaseDocument(input.role, input.title, input.body, input.caseMeta);

  // Guardrail #6: Per-doc char limit pre-check
  assertDocCharLimit(input.body);

  let existing = input.docId
    ? readDoc(ctx, input.docId, "full")
    : input.slug
      ? readDoc(ctx, input.slug, "full")
      : null;

  // Lightweight alias merge fallback for `entity` docs; strict title dedup guard for non-entity docs
  if (!existing && !input.docId) {
    if (input.role === "entity") {
      const matchedId = findEntityDocByAlias(ctx, input.title, input.entityKeys ?? []);
      if (matchedId) existing = readDoc(ctx, matchedId, "full");
    } else {
      const dup = findDuplicateTopicDoc(ctx, input.role, input.title);
      if (dup) {
        throw new LoomGuardrailError(
          "DUPLICATE_DOC_TITLE",
          `同类脉络中已存在同名文档《${dup.title}》（docId=${dup.docId}），请传 docId 更新合并而非重复新建`
        );
      }
    }
  }

  const isNew = !existing;
  const coldCandidates = listColdEvictionCandidates(ctx);
  if (isNew) {
    assertDocCountLimit(countDocs(ctx), true, coldCandidates);
  } else if (existing && input.baseBodyHash && existing.index.bodyHash !== input.baseBodyHash) {
    throw new LoomGuardrailError(
      "OPTIMISTIC_LOCK_CONFLICT",
      `文档《${existing.index.title}》正文版本已变更，请重新读取最新正文后再合并更新`
    );
  }

  const docId = existing ? existing.index.docId : (input.docId?.trim() || `doc_${randomUUID().replace(/-/g, "").slice(0, 12)}`);
  const slug = existing ? existing.index.slug : allocateUniqueSlug(ctx, input.slug || input.title);
  const now = new Date().toISOString();

  // Section 6.1 #7: Prevent auto-recreating a user-deleted doc from old evidence unless newer decision arrives
  if (isNew) {
    const tombstone = ctx.db
      .prepare(
        `SELECT created_at FROM loom_sticky_dismissals
         WHERE project_id = ? AND fingerprint = ? AND reason_kind = 'deleted_doc'`
      )
      .get(ctx.projectId, `doc:${slug}`) as { created_at: string } | undefined;
    if (tombstone) {
      const tombstoneMs = Date.parse(tombstone.created_at);
      const hasNewerEvidence = evidenceRows.some((e) => {
        const evMs = Date.parse(e.eventAt);
        return Number.isFinite(evMs) && Number.isFinite(tombstoneMs)
          ? evMs > tombstoneMs
          : e.eventAt > tombstone.created_at;
      });
      if (!hasNewerEvidence) {
        throw new LoomGuardrailError(
          "DELETED_DOC_TOMBSTONE",
          `文档《${input.title}》已被用户手动删除，禁止基于旧证据自动复建（除非出现晚于删除时间的新决定）`
        );
      }
      ctx.db
        .prepare(
          `DELETE FROM loom_sticky_dismissals WHERE project_id = ? AND fingerprint = ? AND reason_kind = 'deleted_doc'`
        )
        .run(ctx.projectId, `doc:${slug}`);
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
  assertTotalCharLimit(countTotalDocChars(ctx), existing?.index.bodyCharCount ?? 0, finalBody.length, coldCandidates);
  const { cadence, rhythm } = normalizeDocCadence(
    input.role,
    input.cadence ?? existing?.index.cadence,
    input.rhythm === undefined ? existing?.index.rhythm : input.rhythm
  );
  const lastTriggeredCycleKey =
    cadence === "cyclic" && JSON.stringify(rhythm) === JSON.stringify(existing?.index.rhythm ?? null)
      ? existing?.index.lastTriggeredCycleKey ?? null
      : null;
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
    ? mergeClaimsWithConflicts(existing.semantics.claims, incomingClaims)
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

  // Serialize disk + SQLite mutation inside BEGIN IMMEDIATE so cross-process writes stay consistent.
  const docPath = join(ctx.paths.docsDir, `${slug}.md`);

  runImmediateTx(ctx.db, () => {
    const prevDiskBody = existsSync(docPath) ? readFileSync(docPath, "utf8") : null;
    writeFileAtomicallySync(docPath, finalBody);
    try {
      ctx.db
        .prepare(
          `INSERT INTO loom_doc_index (
            project_id, doc_id, slug, title, role, lifecycle, temperature, cadence, rhythm_json, last_triggered_cycle_key,
            entity_keys_json, tags_json, keywords_text, event_at, valid_from, valid_until,
            owner_principal, decider_principal, body_hash, body_char_count, semantic_stale,
            salience_score, last_human_edit_at, evidence_ids_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)
          ON CONFLICT(project_id, doc_id) DO UPDATE SET
            title = excluded.title,
            role = excluded.role,
            lifecycle = excluded.lifecycle,
            temperature = excluded.temperature,
            cadence = excluded.cadence,
            rhythm_json = excluded.rhythm_json,
            last_triggered_cycle_key = excluded.last_triggered_cycle_key,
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
        ctx.projectId,
        docId,
        slug,
        input.title.trim(),
        input.role,
        lifecycle,
        temperature,
        cadence,
        rhythm ? JSON.stringify(rhythm) : null,
        lastTriggeredCycleKey,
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

    ctx.db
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
        ctx.projectId,
        docId,
        input.semanticSummary.trim(),
        JSON.stringify(finalAnchors),
        JSON.stringify(mergedClaims),
        JSON.stringify(input.openQuestions ?? existing?.semantics.openQuestions ?? []),
        input.audienceScope ?? existing?.semantics.audienceScope ?? "internal",
        input.sensitivity ?? existing?.semantics.sensitivity ?? "internal",
        now
      );

    const bodyPreview = finalAnchors.map((a) => `${a.sectionHeading} ${a.excerpt}`).join("\n");
    syncFtsRow(ctx, docId, input.title.trim(), tags, entityKeys, keywordsText, input.semanticSummary.trim(), bodyPreview);

      // Section 6.1 Cascade: mark dependent pending actions stale & invalidate old approval hash!
      const changedAnchors = [...sectionDiff.modified, ...sectionDiff.deleted];
      if (changedAnchors.length > 0) {
        invalidatedActionIds = invalidatePendingActionsForAnchors(
          ctx,
          changedAnchors,
          `脉络文档《${input.title.trim()}》支撑段落已更新`
        );
      }
    } catch (err) {
      try {
        if (prevDiskBody !== null) writeFileAtomicallySync(docPath, prevDiskBody);
        else rmSync(docPath, { force: true });
      } catch {
        // best-effort disk rollback
      }
      throw err;
    }
  });

  if (input.salienceScore === undefined) {
    recomputeDocSalience(ctx, [docId], now);
  }

  const doc = readDoc(ctx, docId, "full")!;
  return {
    doc,
    created: isNew,
    sectionDiff,
    humanEditConflicts,
    invalidatedActionIds,
  };
}

// ---------------------------------------------------------------------------
// Section 6.1 Human Doc Operations: humanEditDoc / mergeDocs / deleteDoc
// ---------------------------------------------------------------------------

export function humanEditDoc(
  ctx: KernelDbContext,
  params: {
    docId: string;
    body: string;
    title?: string;
    recordFeedback?: boolean;
  }
): {
  doc: LoomDocFullRecord;
  modifiedAnchors: string[];
  deletedAnchors: string[];
  invalidatedActionIds: string[];
} {
  const existing = readDoc(ctx, params.docId, "full");
  if (!existing) throw new Error(`找不到脉络文档：${params.docId}`);
  assertDocCharLimit(params.body);

  const nextTitle = (params.title ?? existing.index.title).trim();
  const parsed = parseMarkdownSections(existing.index.docId, params.body, nextTitle);
  assertDocCharLimit(parsed.cleanBody);
  assertTotalCharLimit(countTotalDocChars(ctx), existing.index.bodyCharCount, parsed.cleanBody.length, listColdEvictionCandidates(ctx));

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
  const docPath = join(ctx.paths.docsDir, `${existing.index.slug}.md`);

  let invalidatedActionIds: string[] = [];

  runImmediateTx(ctx.db, () => {
    const prevDiskBody = existsSync(docPath) ? readFileSync(docPath, "utf8") : null;
    writeFileAtomicallySync(docPath, parsed.cleanBody);
    try {
      // Mark semantic_stale = 1 immediately so AI reads latest Body until refreshed!
      ctx.db
        .prepare(
          `UPDATE loom_doc_index
           SET title = ?, body_hash = ?, body_char_count = ?, semantic_stale = 1, last_human_edit_at = ?, updated_at = ?
           WHERE project_id = ? AND doc_id = ?`
        )
        .run(nextTitle, nextBodyHash, parsed.cleanBody.length, now, now, ctx.projectId, existing.index.docId);

      ctx.db
        .prepare(`UPDATE loom_doc_semantics SET section_anchors_json = ?, updated_at = ? WHERE project_id = ? AND doc_id = ?`)
        .run(JSON.stringify(updatedAnchors), now, ctx.projectId, existing.index.docId);

      const updatedKeywords = [
        nextTitle,
        ...existing.index.tags,
        ...existing.index.entityKeys,
        ...updatedAnchors.map((a) => a.sectionHeading),
      ].join(" ");
      const bodyPreview = updatedAnchors.map((a) => `${a.sectionHeading} ${a.excerpt}`).join("\n");
      syncFtsRow(
        ctx,
        existing.index.docId,
        nextTitle,
        existing.index.tags,
        existing.index.entityKeys,
        updatedKeywords,
        existing.semantics.semanticSummary,
        bodyPreview
      );

      const touchedAnchors = [...diff.modified, ...diff.deleted];
      if (touchedAnchors.length > 0) {
        invalidatedActionIds = invalidatePendingActionsForAnchors(
          ctx,
          touchedAnchors,
          `你已手动修订《${nextTitle}》的相关依据段落，旧草稿审批已作废`
        );
      }

      if (
        params.recordFeedback !== false &&
        (diff.modified.length > 0 || diff.added.length > 0 || diff.deleted.length > 0)
      ) {
        appendFeedbackTx(ctx, {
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
    } catch (err) {
      try {
        if (prevDiskBody !== null) writeFileAtomicallySync(docPath, prevDiskBody);
        else rmSync(docPath, { force: true });
      } catch {
        // best-effort disk rollback
      }
      throw err;
    }
  });

  recomputeDocSalience(ctx, [existing.index.docId], now);

  return {
    doc: readDoc(ctx, existing.index.docId, "full")!,
    modifiedAnchors: diff.modified,
    deletedAnchors: diff.deleted,
    invalidatedActionIds,
  };
}

export function mergeDocs(
  ctx: KernelDbContext,
  params: {
    sourceDocIds: string[];
    targetDocId: string;
    mergedTitle?: string;
    mergedBody: string;
    mergedSummary: string;
  }
): { targetDoc: LoomDocFullRecord; removedDocIds: string[]; repointedEdgeCount: number } {
  const target = readDoc(ctx, params.targetDocId, "full");
  if (!target) throw new Error(`合并目标文档不存在：${params.targetDocId}`);
  assertDocCharLimit(params.mergedBody);

  const sources = params.sourceDocIds
    .filter((id) => id !== params.targetDocId)
    .map((id) => readDoc(ctx, id, "full"))
    .filter((d): d is LoomDocFullRecord => d !== null);
  if (sources.length === 0) {
    return { targetDoc: target, removedDocIds: [], repointedEdgeCount: 0 };
  }

  const nextTitle = (params.mergedTitle ?? target.index.title).trim();
  const now = new Date().toISOString();

  const allEvidenceIds = new Set<string>(target.index.evidenceIds);
  const allTags = new Set<string>(target.index.tags);
  const allEntities = new Set<string>(target.index.entityKeys);
  const removedDocIds = new Set<string>();
  const oldAnchorToNewAnchor = new Map<string, string>();
  const protectedSourceBlocks: string[] = [];

  for (const src of sources) {
    removedDocIds.add(src.index.docId);
    for (const ev of src.index.evidenceIds) allEvidenceIds.add(ev);
    for (const t of src.index.tags) allTags.add(t);
    for (const e of src.index.entityKeys) allEntities.add(e);
    // Preserve human-edited sections from source docs if omitted from proposed mergedBody
    const srcParsed = parseMarkdownSections(src.index.docId, src.body, src.index.title);
    const srcSecByAnchor = new Map(srcParsed.sections.map((s) => [s.anchorId, s]));
    for (const a of src.semantics.sectionAnchors) {
      if (!a.humanEditedAt) continue;
      const sec = srcSecByAnchor.get(a.anchorId);
      if (sec?.content && !params.mergedBody.includes(sec.content.trim())) {
        protectedSourceBlocks.push(`## ${sec.sectionHeading}\n\n${sec.content.trim()}`);
      }
    }
  }

  const proposedWithSourceHumanEdits =
    protectedSourceBlocks.length > 0
      ? `${params.mergedBody.trimEnd()}\n\n${protectedSourceBlocks.join("\n\n")}\n`
      : params.mergedBody;

  const protectedMerge = mergeAiUpdateWithHumanProtection({
    docId: target.index.docId,
    title: nextTitle,
    existingBody: target.body,
    existingAnchors: target.semantics.sectionAnchors,
    proposedBody: proposedWithSourceHumanEdits,
    newEvidenceVersionIds: [...allEvidenceIds],
    newEventAt: now,
  });
  const finalMergedBody = protectedMerge.mergedBody;
  const nextAnchors = protectedMerge.mergedAnchors;
  assertDocCharLimit(finalMergedBody);
  const replacedCharTotal =
    target.index.bodyCharCount + sources.reduce((sum, src) => sum + src.index.bodyCharCount, 0);
  assertTotalCharLimit(countTotalDocChars(ctx), replacedCharTotal, finalMergedBody.length, listColdEvictionCandidates(ctx));

  const defaultTargetAnchorId = nextAnchors[0]?.anchorId ?? `${target.index.docId}::overview`;
  for (const src of sources) {
    for (const oldAnchor of src.semantics.sectionAnchors) {
      const matched = nextAnchors.find((s) => s.sectionHeading === oldAnchor.sectionHeading);
      oldAnchorToNewAnchor.set(oldAnchor.anchorId, matched?.anchorId ?? defaultTargetAnchorId);
    }
  }

  // Preserve and merge structured claims from all source docs into target
  let mergedClaims = [...target.semantics.claims];
  for (const src of sources) {
    const remappedSourceClaims = src.semantics.claims.map((c) => ({
      ...c,
      anchorId: oldAnchorToNewAnchor.get(c.anchorId) ?? defaultTargetAnchorId,
    }));
    mergedClaims = mergeClaimsWithConflicts(mergedClaims, remappedSourceClaims);
  }

  const nextBodyHash = computeBodyHash(finalMergedBody);
  let repointedEdgeCount = 0;
  const targetDocPath = join(ctx.paths.docsDir, `${target.index.slug}.md`);

  runImmediateTx(ctx.db, () => {
    const prevDiskBody = existsSync(targetDocPath) ? readFileSync(targetDocPath, "utf8") : null;
    writeFileAtomicallySync(targetDocPath, finalMergedBody);
    try {
      const keywordsText = [nextTitle, ...allTags, ...allEntities, ...nextAnchors.map((s) => s.sectionHeading)].join(" ");
      ctx.db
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
          finalMergedBody.length,
          JSON.stringify([...allEvidenceIds]),
          now,
          ctx.projectId,
          target.index.docId
        );

      ctx.db
        .prepare(
          `UPDATE loom_doc_semantics
           SET semantic_summary = ?, section_anchors_json = ?, claims_json = ?, updated_at = ?
           WHERE project_id = ? AND doc_id = ?`
        )
        .run(
          params.mergedSummary.trim(),
          JSON.stringify(nextAnchors),
          JSON.stringify(mergedClaims),
          now,
          ctx.projectId,
          target.index.docId
        );

      const mergedBodyPreview = nextAnchors.map((a) => `${a.sectionHeading} ${a.excerpt}`).join("\n");
      syncFtsRow(
        ctx,
        target.index.docId,
        nextTitle,
        [...allTags],
        [...allEntities],
        keywordsText,
        params.mergedSummary.trim(),
        mergedBodyPreview
      );

      // Atomic Edge Re-pointing: inferences, pending actions, and rules pointing to merged docs
      for (const inf of listInferences(ctx)) {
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
          ctx.db
            .prepare(`UPDATE loom_inferences SET anchor_refs_json = ?, updated_at = ? WHERE project_id = ? AND id = ?`)
            .run(JSON.stringify(nextRefs), now, ctx.projectId, inf.id);
        }
      }

      for (const act of listActions(ctx)) {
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
          if (PENDING_STALE_STATUSES.has(act.status)) {
            ctx.db
              .prepare(
                `UPDATE loom_actions
                 SET compiled_anchor_ids_json = ?, stale_needs_refresh = 1, approval_hash = NULL, stale_reason = ?, updated_at = ?
                 WHERE project_id = ? AND action_id = ?`
              )
              .run(
                JSON.stringify([...new Set(nextAnchorIds)]),
                `关联脉络文档已合并至《${nextTitle}》，请复核草稿`,
                now,
                ctx.projectId,
                act.actionId
              );
          } else {
            ctx.db
              .prepare(`UPDATE loom_actions SET compiled_anchor_ids_json = ?, updated_at = ? WHERE project_id = ? AND action_id = ?`)
              .run(JSON.stringify([...new Set(nextAnchorIds)]), now, ctx.projectId, act.actionId);
          }
        }
      }

      const changedTargetAnchors = [...protectedMerge.sectionDiff.modified, ...protectedMerge.sectionDiff.deleted];
      if (changedTargetAnchors.length > 0) {
        invalidatePendingActionsForAnchors(
          ctx,
          changedTargetAnchors,
          `关联脉络文档《${nextTitle}》已完成合并更新，请复核草稿`
        );
      }

      repointedEdgeCount += repointDocLinksForMerge(ctx, removedDocIds, target.index.docId, now);

      for (const srcId of removedDocIds) {
        ctx.db
          .prepare(
            `UPDATE loom_user_rules SET source_doc_id = ?, source_anchor_id = ?, updated_at = ?
             WHERE project_id = ? AND source_doc_id = ?`
          )
          .run(target.index.docId, defaultTargetAnchorId, now, ctx.projectId, srcId);
        ctx.db.prepare(`DELETE FROM loom_doc_fts WHERE project_id = ? AND doc_id = ?`).run(ctx.projectId, srcId);
        ctx.db.prepare(`DELETE FROM loom_doc_index WHERE project_id = ? AND doc_id = ?`).run(ctx.projectId, srcId);
      }
    } catch (err) {
      try {
        if (prevDiskBody !== null) writeFileAtomicallySync(targetDocPath, prevDiskBody);
        else rmSync(targetDocPath, { force: true });
      } catch {
        // best-effort disk rollback
      }
      throw err;
    }
  });

  // Archive merged source markdown files cleanly outside active docs/
  for (const src of sources) {
    archiveDocFile(ctx, src.index.slug);
  }
  recomputeDocSalience(ctx, [target.index.docId], now);

  return {
    targetDoc: readDoc(ctx, target.index.docId, "full")!,
    removedDocIds: [...removedDocIds],
    repointedEdgeCount,
  };
}

export function deleteDoc(
  ctx: KernelDbContext,
  docId: string
): {
  deleted: boolean;
  detachedInferenceIds: string[];
  cancelledActionIds: string[];
} {
  const existing = readDoc(ctx, docId, "full");
  if (!existing) return { deleted: false, detachedInferenceIds: [], cancelledActionIds: [] };

  const now = new Date().toISOString();
  const removedAnchorIds = new Set(existing.semantics.sectionAnchors.map((a) => a.anchorId));
  const detachedInferenceIds: string[] = [];
  const cancelledActionIds: string[] = [];

  runImmediateTx(ctx.db, () => {
    // Cascade inferences: remove refs to this doc; if sole source -> archive/supersede
    for (const inf of listInferences(ctx)) {
      const hadRef = inf.anchorRefs.some((r) => r.docId === docId);
      if (!hadRef) continue;
      const remaining = inf.anchorRefs.filter((r) => r.docId !== docId);
      if (remaining.length === 0) {
        detachedInferenceIds.push(inf.id);
        ctx.db
          .prepare(`UPDATE loom_inferences SET anchor_refs_json = '[]', lifecycle = 'superseded', updated_at = ? WHERE project_id = ? AND id = ?`)
          .run(now, ctx.projectId, inf.id);
      } else {
        ctx.db
          .prepare(`UPDATE loom_inferences SET anchor_refs_json = ?, updated_at = ? WHERE project_id = ? AND id = ?`)
          .run(JSON.stringify(remaining), now, ctx.projectId, inf.id);
      }
    }

    // Cascade pending actions: cancel if solely dependent on this doc's anchors; otherwise stale
    for (const act of listActions(ctx)) {
      if (!PENDING_STALE_STATUSES.has(act.status)) continue;
      const usesRemoved = act.compiledAnchorIds.some((aid) => removedAnchorIds.has(aid));
      if (!usesRemoved) continue;
      const remainingAnchors = act.compiledAnchorIds.filter((aid) => !removedAnchorIds.has(aid));
      if (remainingAnchors.length === 0) {
        cancelledActionIds.push(act.actionId);
        ctx.db
          .prepare(
            `UPDATE loom_actions
             SET status = 'cancelled_source_deleted', approval_hash = NULL, stale_needs_refresh = 1,
                 stale_reason = ?, updated_at = ?
             WHERE project_id = ? AND action_id = ?`
          )
          .run(`唯一支撑文档《${existing.index.title}》已被用户删除`, now, ctx.projectId, act.actionId);
      } else {
        ctx.db
          .prepare(
            `UPDATE loom_actions
             SET compiled_anchor_ids_json = ?, approval_hash = NULL, stale_needs_refresh = 1,
                 stale_reason = ?, updated_at = ?
             WHERE project_id = ? AND action_id = ?`
          )
          .run(JSON.stringify(remainingAnchors), `部分支撑文档《${existing.index.title}》已被删除`, now, ctx.projectId, act.actionId);
      }
    }

    // Record tombstone against accidental immediate recreation
    ctx.db
      .prepare(
        `INSERT OR REPLACE INTO loom_sticky_dismissals (project_id, fingerprint, reason_kind, created_at)
         VALUES (?, ?, 'deleted_doc', ?)`
      )
      .run(ctx.projectId, `doc:${existing.index.slug}`, now);

    ctx.db.prepare(`DELETE FROM loom_doc_fts WHERE project_id = ? AND doc_id = ?`).run(ctx.projectId, docId);
    ctx.db.prepare(`DELETE FROM loom_doc_index WHERE project_id = ? AND doc_id = ?`).run(ctx.projectId, docId);
  });

  archiveDocFile(ctx, existing.index.slug);
  return { deleted: true, detachedInferenceIds, cancelledActionIds };
}

/** Append verified receipt / completion progress cleanly without disrupting unrelated sections. */
export function appendVerifiedMatterDocProgress(
  ctx: KernelDbContext,
  targetMatterDoc: LoomDocFullRecord,
  nextBody: string,
  evidenceVersionId: string,
  now: string
): void {
  const parsed = parseMarkdownSections(targetMatterDoc.index.docId, nextBody, targetMatterDoc.index.title);
  const mergedAnchors = parsed.sections.map((s) => {
    const old = targetMatterDoc.semantics.sectionAnchors.find((a) => a.anchorId === s.anchorId);
    return old
      ? {
          ...old,
          paragraphHash: s.paragraphHash,
          excerpt: s.excerpt,
          evidenceVersionIds: [...new Set([...old.evidenceVersionIds, evidenceVersionId])],
        }
      : {
          anchorId: s.anchorId,
          docId: targetMatterDoc.index.docId,
          sectionHeading: s.sectionHeading,
          paragraphHash: s.paragraphHash,
          excerpt: s.excerpt,
          evidenceVersionIds: [evidenceVersionId],
          humanEditedAt: null,
          conflictHitCount: 0,
          conflictEvidenceIds: [],
        };
  });
  const bodyHash = sha256Hex(parsed.cleanBody);
  const nextEvIds = [...new Set([...targetMatterDoc.index.evidenceIds, evidenceVersionId])];
  writeFileAtomicallySync(join(ctx.paths.docsDir, `${targetMatterDoc.index.slug}.md`), parsed.cleanBody);
  runImmediateTx(ctx.db, () => {
    ctx.db
      .prepare(
        `UPDATE loom_doc_index
         SET body_hash = ?, body_char_count = ?, evidence_ids_json = ?, updated_at = ?
         WHERE project_id = ? AND doc_id = ?`
      )
      .run(bodyHash, parsed.cleanBody.length, JSON.stringify(nextEvIds), now, ctx.projectId, targetMatterDoc.index.docId);
    ctx.db
      .prepare(`UPDATE loom_doc_semantics SET section_anchors_json = ?, updated_at = ? WHERE project_id = ? AND doc_id = ?`)
      .run(JSON.stringify(mergedAnchors), now, ctx.projectId, targetMatterDoc.index.docId);
  });
}
