import type {
  CoreDocument,
  CoreInsight,
  CoreLink,
  CoreProposal,
  DocumentReference,
  EvidenceView,
  LibraryDocument,
} from "../../../shared/src/LoomCoreTypes.js";
import {
  authorityMap,
  check,
  clearIdentity,
  hash,
  iso,
  key,
  requireItem,
  type Grant,
  type Section,
  type StoredOriginal,
  type StoredRevision,
  unique,
} from "./Contracts.js";
import type { CoreDatabase } from "./Database.js";
import { syncNativeDuties } from "./Duties.js";
import type { Journal } from "./Journal.js";
import { pinDocumentLinks } from "./LibraryLinks.js";
import {
  asReference,
  bindClaim,
  documentId,
  loadParts,
  manifest,
  projectDocument,
  readableHeads,
  writeVersion,
  type CatalogHeader,
  type Content,
  type Entry,
  type StoredClaim,
} from "./LibraryStorage.js";
import { applyAnchoredProposalUpdates, type ProposalUserState } from "./NativeActionState.js";
import { anchorQuote, buildEvidenceView } from "./NativeAnchor.js";
import type { ParagraphBinding, ReasoningResponse } from "./NativeReasoning.js";
import { matterEvidenceBasis } from "./NativeScale.js";
import { pruneIgnoredOriginParagraphs, pruneRetiredDocuments } from "./NativeStoreCleanup.js";
export { pruneRetiredDocuments };
import { selectedForRun } from "./ReadPlan.js";
import {
  SYNTHESIS_SCHEMA_VERSION,
  type BatchOriginal,
  type ExistingDocDigest,
  type SynthesisBatch,
  type SynthesisMatterHint,
  type SynthesisResponse,
} from "./NativeSynthesis.js";
import { samePreview } from "./Reprepare.js";
import { readableRevision } from "./RevisionAccess.js";
import { checkStoredRevision } from "./Snapshot.js";
import { historicalCapture } from "./WindowAging.js";

function normalizeTopicKey(topic: string): string {
  return topic.trim().toLowerCase().replace(/\s+/g, " ");
}

function compactSectionText(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0)
    .join("\n")
    .trim();
}

function replacePromptRefs(text: string, paragraphMap: ReadonlyMap<string, ParagraphBinding>): string {
  if (!text || !text.includes(":P")) return text.trim();
  return text
    .replace(/\bD\d+:P\d+\b/g, (token) => {
      const bound = paragraphMap.get(token);
      return bound ? `「${bound.doc.title}」` : "";
    })
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

export function loadExistingDocDigests(
  db: CoreDatabase,
  scope: string,
  domain: LibraryDocument["domain"]
): ExistingDocDigest[] {
  return readableHeads(db, undefined, true)
    .filter((h) => h.scope === scope && h.state === "current")
    .map((h) => projectDocument(db, h))
    .filter((doc) => doc.domain === domain)
    .map((doc) => ({
      docId: doc.id,
      title: doc.title,
      topic: doc.topic,
      group: doc.group,
      role: doc.role,
      paragraphs: doc.paragraphs.map((p) => ({
        id: p.id,
        text: p.text,
        human: p.human,
      })),
    }));
}

export function commitSynthesisBatch(
  journal: Journal,
  grant: Grant,
  batch: SynthesisBatch,
  output: SynthesisResponse,
  originMap: ReadonlyMap<string, BatchOriginal>,
  docMap: ReadonlyMap<string, ExistingDocDigest>,
  paragraphMap: ReadonlyMap<string, { docId: string; paragraphId: string }>,
  requestHash: string
): { docIds: string[]; hints: SynthesisMatterHint[] } {
  const { db } = journal;
  const now = journal.now();
  const binding = requireItem(
    db.auth.bindings.find((b) => b.source === batch.source),
    "来源授权已变更，请重新更新"
  );
  const allowed = authorityMap(db.auth.bindings);
  const scope = requireItem(allowed.get(batch.source), "来源授权范围无效");
  const physical = clearIdentity(binding);
  const touchedOriginIds = new Set(batch.items.map((item) => item.origin.id));
  const writtenDocIds: string[] = [];

  db.tx(() => {
    journal.assert(grant, "S1");

    const currentHeads = readableHeads(db, undefined, true).filter(
      (h) => h.scope === scope && h.state === "current"
    );
    const headById = new Map(currentHeads.map((h) => [h.id, h]));
    const headByTopic = new Map<string, Entry>();
    for (const h of currentHeads) {
      const m = manifest(db, h);
      if (m.domain === batch.domain) {
        headByTopic.set(normalizeTopicKey(m.topic), h);
      }
    }

    const claimsByOrigin = new Map<string, Array<{ topic: string; kind: string; quote: string }>>();

    for (const docOut of output.documents) {
      const resolvedExistingDigest = docOut.docId ? docMap.get(docOut.docId) : undefined;
      let head =
        (resolvedExistingDigest ? headById.get(resolvedExistingDigest.docId) : undefined) ??
        headByTopic.get(normalizeTopicKey(docOut.topic));

      if (!head) {
        const slot = key("native-doc", batch.domain, normalizeTopicKey(docOut.topic));
        const id = documentId(scope, slot, 1);
        const existingRow = db.sql.prepare("SELECT * FROM library_heads WHERE id=?").get(id) as unknown as
          | Entry
          | undefined;
        if (existingRow && existingRow.held) {
          db.run("UPDATE library_heads SET held=0,state='current' WHERE id=?", id);
        }
        head = existingRow
          ? { ...existingRow, state: "current", held: 0 }
          : {
              id,
              scope,
              source: batch.source,
              physical,
              slot,
              volume: 1,
              revision: 0,
              chars: 0,
              updated: now,
              priority: 1,
              state: "current",
              held: 0,
            };
      }

      const priorManifest = head.revision ? manifest(db, head) : undefined;
      const priorParts = priorManifest ? loadParts(db, priorManifest) : [];
      const humanParts = priorParts.filter((p) => p.human);
      const humanIds = new Set(humanParts.map((p) => p.id));

      // Load prior claim origin map so untouched paragraphs from other unchanged files survive incremental updates.
      const priorClaimOrigin = new Map<string, string>();
      if (priorParts.length > 0) {
        const rows = db.items<StoredClaim>(
          `SELECT c.data FROM library_claims c WHERE c.scope=? AND c.ref IN
          (SELECT ref FROM library_index WHERE document=?)`,
          scope,
          head.id
        );
        for (const c of rows) priorClaimOrigin.set(c.evidence.id, c.evidence.origin);
      }

      const updatedPriorIds = new Set<string>();
      const newModelParts: Content[] = [];
      const usedIds = new Set<string>(humanIds);

      for (let idx = 0; idx < docOut.paragraphs.length; idx += 1) {
        const pOut = docOut.paragraphs[idx]!;
        const refIds: string[] = [];
        for (const oKey of pOut.originIds) {
          const item = originMap.get(oKey);
          if (!item || !item.text.length) continue;
          const span = anchorQuote(item.text, pOut.quote, item.sliceStart);
          if (!span.quote.length) continue;
          const ev = buildEvidenceView(item.origin, span, {
            kind: pOut.kind,
            subject: pOut.subject,
            attribute: pOut.attribute,
            value: pOut.value || pOut.quote || pOut.text.slice(0, 120),
            effective: pOut.effective,
          });
          const recordId = key("native-rec", scope, item.origin.id, docOut.topic);
          const stored: StoredClaim = {
            authority: scope,
            physical,
            label: {
              id: recordId,
              domain: batch.domain,
              group: docOut.group,
              topic: docOut.topic,
              period: "",
            },
            evidence: ev,
          };
          bindClaim(db, scope, stored);
          refIds.push(ev.id);

          const originSummary = claimsByOrigin.get(item.origin.id) ?? [];
          originSummary.push({ topic: docOut.topic, kind: pOut.kind, quote: ev.quote });
          claimsByOrigin.set(item.origin.id, originSummary);
        }
        const uniqueRefs = unique(refIds).sort();
        if (uniqueRefs.length === 0) continue;

        const mappedPrior = pOut.paragraphId ? paragraphMap.get(pOut.paragraphId) : undefined;
        let partId =
          mappedPrior && mappedPrior.docId === head.id && !humanIds.has(mappedPrior.paragraphId)
            ? mappedPrior.paragraphId
            : key("native-p", head.id, String(idx), uniqueRefs);
        while (usedIds.has(partId)) {
          partId = key("native-p", head.id, partId, String(idx));
        }
        usedIds.add(partId);
        if (mappedPrior && mappedPrior.docId === head.id) {
          updatedPriorIds.add(mappedPrior.paragraphId);
        }
        newModelParts.push({
          id: partId,
          text: pOut.text.trim(),
          human: false,
          refs: uniqueRefs,
          topic: docOut.topic,
        });
      }

      // Keep existing model paragraphs that came purely from untouched active originals (not re-sent in this batch)
      // and were not explicitly replaced by paragraphId.
      const activeOriginIds = new Set(
        priorClaimOrigin.size > 0
          ? db.sql
              .prepare("SELECT id FROM originals WHERE active=1 AND id IN (SELECT value FROM json_each(?))")
              .all(JSON.stringify([...new Set(priorClaimOrigin.values())]))
              .map((r) => String(r.id))
          : []
      );
      const preservedUntouchedModelParts: Content[] = [];
      for (const oldPart of priorParts) {
        if (oldPart.human || updatedPriorIds.has(oldPart.id) || usedIds.has(oldPart.id)) continue;
        const touchesBatch = oldPart.refs.some((r) => {
          const originId = priorClaimOrigin.get(r);
          return originId ? touchedOriginIds.has(originId) : false;
        });
        const allStillActive = oldPart.refs.every((r) => {
          const originId = priorClaimOrigin.get(r);
          return originId ? activeOriginIds.has(originId) : false;
        });
        if (!touchesBatch && allStillActive && oldPart.refs.length > 0) {
          usedIds.add(oldPart.id);
          preservedUntouchedModelParts.push({
            id: oldPart.id,
            text: oldPart.text,
            human: false,
            refs: oldPart.refs,
            ...(oldPart.period ? { period: oldPart.period } : {}),
            ...(oldPart.topic ? { topic: oldPart.topic } : {}),
          });
        }
      }

      const mergedSections: Content[] = [
        ...preservedUntouchedModelParts,
        ...newModelParts,
        ...humanParts.map((p) => ({
          id: p.id,
          text: p.text,
          human: true,
          refs: p.refs,
          ...(p.period ? { period: p.period } : {}),
          ...(p.topic ? { topic: p.topic } : {}),
        })),
      ];
      if (mergedSections.length === 0) continue;

      const header: CatalogHeader = {
        id: head.id,
        title: priorManifest && humanParts.length > 0 ? priorManifest.title : docOut.title.trim(),
        role: docOut.role,
        group: docOut.group,
        topic: docOut.topic,
        domain: batch.domain,
      };
      writeVersion(
        db,
        head,
        header,
        mergedSections,
        "model",
        now,
        head.revision ? "依据更新后重新归纳" : "首次整理归纳"
      );
      headById.set(head.id, head);
      headByTopic.set(normalizeTopicKey(docOut.topic), head);
      writtenDocIds.push(head.id);
    }

    const ignoredOriginIds = new Set(
      output.ignoredOrigins
        .map((item) => originMap.get(item.originId)?.origin.id)
        .filter((id): id is string => Boolean(id && !claimsByOrigin.has(id)))
    );
    pruneIgnoredOriginParagraphs({
      db,
      scope,
      domain: batch.domain,
      now,
      currentHeads,
      writtenDocIds,
      ignoredOriginIds,
    });

    // Mark every block in this batch as processed so coverage reflects exact progress and skips next time.
    for (const item of batch.items) {
      const matchedClaims = claimsByOrigin.get(item.origin.id) ?? [];
      const payload = JSON.stringify({
        schemaVersion: SYNTHESIS_SCHEMA_VERSION,
        status: matchedClaims.length > 0 ? "facts" : "irrelevant",
        reason: matchedClaims.length > 0 ? "" : "无新增需归档内容",
        claims: [],
        hash: requestHash,
      });
      for (const blockId of item.blockIds) {
        db.run("UPDATE blocks SET result=?,attempted=? WHERE id=?", payload, grant.generation, blockId);
      }
    }

    if (output.matters.length > 0) {
      const hintKey = key("native-hints", batch.source, requestHash);
      db.remember("native_hints", hintKey, hash(output.matters), output.matters);
    }
  });

  return { docIds: unique(writtenDocIds), hints: output.matters };
}

export function loadStage1Hints(db: CoreDatabase, generation: number): SynthesisMatterHint[] {
  const rows = db.sql
    .prepare("SELECT result FROM work WHERE stage='native_hints' AND generation=?")
    .all(generation);
  const out: SynthesisMatterHint[] = [];
  for (const row of rows) {
    try {
      const parsed = JSON.parse(String(row.result)) as SynthesisMatterHint[];
      if (Array.isArray(parsed)) out.push(...parsed);
    } catch {
      // ignore malformed hint
    }
  }
  return out;
}

const joinSections = (items: Section[]) => items.map((s) => s.text).join("\n\n");

export interface CommitReasoningContext {
  matterMap?: ReadonlyMap<string, CoreDocument>;
  actionIdByProposalId?: ReadonlyMap<string, string>;
  proposalUserStates?: ReadonlyMap<string, ProposalUserState>;
  closedTodoIds?: ReadonlySet<string>;
  globalConfigHash?: string;
  preservedMatterIds?: readonly string[];
}

export function commitReasoningResult(
  journal: Journal,
  grant: Grant,
  docs: readonly LibraryDocument[],
  output: ReasoningResponse,
  paragraphMap: ReadonlyMap<string, ParagraphBinding>,
  basisDigest: string,
  fullScope: boolean,
  contextOrMatterMap?: CommitReasoningContext | ReadonlyMap<string, CoreDocument>
): { matterIds: string[] } {
  const context: CommitReasoningContext =
    contextOrMatterMap && "get" in contextOrMatterMap && typeof contextOrMatterMap.get === "function"
      ? { matterMap: contextOrMatterMap }
      : ((contextOrMatterMap as CommitReasoningContext | undefined) ?? {});
  const matterMap = context.matterMap;
  const { db } = journal;
  const now = journal.now();
  const nowIso = iso(now);
  const allowed = authorityMap(db.auth.bindings);
  const paused = new Set(db.auth.selection.paused);
  const docsById = new Map(docs.map((d) => [d.id, d]));
  const writtenMatterIds: string[] = [];
  const usedMatterIds = new Set<string>();

  db.tx(() => {
    journal.assert(grant, "S2");

    for (const mOut of output.matters) {
      const bindings = mOut.paragraphIds
        .map((pid) => paragraphMap.get(pid))
        .filter((b): b is ParagraphBinding => Boolean(b));
      if (bindings.length === 0) continue;

      const domain = bindings[0]!.doc.domain;
      const sameDomainBindings = bindings.filter((b) => b.doc.domain === domain);
      if (sameDomainBindings.length === 0) continue;

      const documentRefs: DocumentReference[] = [];
      const seenDocRef = new Set<string>();
      const evidenceById = new Map<string, EvidenceView>();
      const bindingFirstRef = new Map<string, string>();

      for (const b of sameDomainBindings) {
        const refKey = key(b.doc.id, b.paragraph.id);
        if (!seenDocRef.has(refKey)) {
          seenDocRef.add(refKey);
          documentRefs.push(asReference(b.doc.id, b.paragraph));
        }
        const docEvMap = new Map(b.doc.evidence.map((e) => [e.id, e]));
        for (const r of b.paragraph.refs) {
          const ev = docEvMap.get(r);
          if (ev && !paused.has(ev.source) && allowed.has(ev.source)) {
            evidenceById.set(ev.id, ev);
            if (!bindingFirstRef.has(b.key)) bindingFirstRef.set(b.key, ev.id);
          }
        }
      }

      const evidence = [...evidenceById.values()];
      if (evidence.length === 0) continue;

      if (!grant.recheck) {
        const allConfirmed = unique(evidence.map((e) => e.origin)).every((originId) => {
          const row = db.sql
            .prepare("SELECT active, seen, source, data FROM originals WHERE id=?")
            .get(originId) as { active: number; seen: number; source: string; data: string } | undefined;
          if (!row || row.active !== 1) return false;
          if (selectedForRun(grant, row.source) && row.seen !== grant.generation) {
            const orig = JSON.parse(row.data) as StoredOriginal;
            if (!historicalCapture(orig, grant.asOf)) return false;
          }
          return true;
        });
        if (!allConfirmed) continue;
      }

      const anchoredExisting = mOut.matterId ? matterMap?.get(mOut.matterId) : undefined;
      const fallbackMatterId = key(
        "native-matter",
        domain,
        normalizeTopicKey(mOut.group),
        normalizeTopicKey(mOut.topic)
      );
      const matterId =
        anchoredExisting && anchoredExisting.domain === domain && !usedMatterIds.has(anchoredExisting.id)
          ? anchoredExisting.id
          : fallbackMatterId;
      usedMatterIds.add(matterId);
      const rawPriorDoc = db.get<CoreDocument>("SELECT data FROM matters WHERE id=?", matterId);
      const priorDoc = rawPriorDoc && rawPriorDoc.status !== "restricted" ? rawPriorDoc : undefined;
      const priorRevisions = db.items<StoredRevision>(
        "SELECT data FROM revisions WHERE matter=? ORDER BY revision",
        matterId
      );
      const isReadable = readableRevision(db);
      const lastRev = priorRevisions.at(-1);
      const editableRev = priorDoc && lastRev && isReadable(lastRev) ? lastRev : undefined;
      const humanSections = editableRev?.sections.filter((s) => s.human) ?? [];

      const links: CoreLink[] = [];
      for (const l of mOut.links) {
        const leftRef = bindingFirstRef.get(l.left);
        const rightRef = bindingFirstRef.get(l.right);
        if (leftRef && rightRef && leftRef !== rightRef) {
          links.push({
            left: leftRef,
            right: rightRef,
            relation: l.relation,
            why: replacePromptRefs(l.why, paragraphMap),
          });
        }
      }

      const insights: CoreInsight[] = mOut.insights.map((ins) => ({
        kind: ins.kind,
        note: replacePromptRefs(ins.note, paragraphMap),
        refs: unique(
          ins.paragraphIds.map((pid) => bindingFirstRef.get(pid)).filter((r): r is string => Boolean(r))
        ),
      }));

      const anchoredProposals =
        priorDoc && context.actionIdByProposalId?.size
          ? applyAnchoredProposalUpdates({
              priorProposals: priorDoc.proposals,
              actionIdByProposalId: context.actionIdByProposalId,
              actionUpdates: mOut.actionUpdates ?? [],
              userStates: context.proposalUserStates ?? new Map(),
              closedTodoIds: context.closedTodoIds ?? new Set(),
              evidence,
              evidenceById,
              documentRefs,
              cleanText: (text) => replacePromptRefs(text, paragraphMap),
              nowIso,
            })
          : [];

      const proposals: CoreProposal[] = [...anchoredProposals];
      const seenProposalIds = new Set<string>(anchoredProposals.map((p) => p.id));
      const seenAnchoredTitles = new Set<string>(
        anchoredProposals.map((p) => `${p.kind}:${normalizeTopicKey(p.title)}`)
      );
      for (let i = 0; i < mOut.proposals.length; i += 1) {
        const pOut = mOut.proposals[i]!;
        const cleanTitle = replacePromptRefs(pOut.title, paragraphMap);
        if (seenAnchoredTitles.has(`${pOut.kind}:${normalizeTopicKey(cleanTitle)}`)) {
          continue;
        }
        const pBindings = pOut.paragraphIds
          .map((pid) => paragraphMap.get(pid))
          .filter((b): b is ParagraphBinding => Boolean(b && b.doc.domain === domain));
        const pRefs = unique(pBindings.flatMap((b) => b.paragraph.refs.filter((r) => evidenceById.has(r))));
        const finalRefs = pRefs.length > 0 ? [...pRefs] : [evidence[0]!.id];
        const pDocRefs = pBindings.map((b) => asReference(b.doc.id, b.paragraph));

        let targetEv: EvidenceView | undefined;
        let targetOrig: StoredOriginal | undefined;
        let targetLabel = pOut.target.trim();
        if (pOut.kind === "patch") {
          const candidates = finalRefs
            .map((r) => evidenceById.get(r))
            .filter((e): e is EvidenceView => Boolean(e && e.source.startsWith("workspace:")));
          const pool =
            candidates.length > 0 ? candidates : evidence.filter((e) => e.source.startsWith("workspace:"));
          targetEv =
            (targetLabel
              ? pool.find(
                  (e) =>
                    e.locator === targetLabel ||
                    e.locator.endsWith("/" + targetLabel) ||
                    e.title === targetLabel
                )
              : undefined) ?? pool[0];
        } else if (pOut.kind === "draft") {
          const candidates = finalRefs
            .map((r) => evidenceById.get(r))
            .filter((e): e is EvidenceView =>
              Boolean(
                e &&
                  (e.source.startsWith("mail:") || e.source.startsWith("cli:") || e.source.startsWith("mcp:"))
              )
            );
          const pool =
            candidates.length > 0
              ? candidates
              : evidence.filter(
                  (e) =>
                    e.source.startsWith("mail:") || e.source.startsWith("cli:") || e.source.startsWith("mcp:")
                );
          targetEv =
            (targetLabel
              ? pool.find(
                  (e) =>
                    e.locator === targetLabel ||
                    e.actor === targetLabel ||
                    e.title === targetLabel ||
                    e.origin === targetLabel
                )
              : undefined) ?? pool[0];
        }
        const targetRef = targetEv?.id;
        if (targetEv) {
          targetOrig =
            db.get<StoredOriginal>("SELECT data FROM originals WHERE id=?", targetEv.origin) ?? undefined;
          if (targetOrig) {
            if (pOut.kind === "patch") {
              targetLabel = targetOrig.object;
            } else if (pOut.kind === "draft") {
              if ((targetOrig.category === "cli" || targetOrig.category === "mcp") && targetOrig.dispatch) {
                targetLabel = targetOrig.dispatch.targetLabel?.trim() || targetOrig.locator;
              } else if (targetOrig.category === "mail") {
                targetLabel = `${targetOrig.actor} · ${targetOrig.title} · ${targetOrig.locator}`;
              }
            }
          }
        }
        if (targetRef && !finalRefs.includes(targetRef)) {
          finalRefs.push(targetRef);
        }

        const targetScope = targetOrig?.origin ?? "";
        const requestKey = key(
          "native-req",
          matterId,
          pOut.kind,
          pOut.title.trim().toLowerCase(),
          targetScope
        );
        const taskId = key("native-task", matterId, pOut.title.trim().toLowerCase(), targetScope);
        let propId = targetOrig
          ? key(matterId, pOut.kind, requestKey, targetOrig.origin)
          : key("native-prop", matterId, pOut.kind, pOut.title.trim().toLowerCase(), String(i));
        while (seenProposalIds.has(propId)) {
          propId = key("native-prop", matterId, propId, String(i));
        }
        seenProposalIds.add(propId);

        const formattedBody =
          pOut.kind === "patch" && pOut.before && pOut.after
            ? `− ${pOut.before}\n+ ${pOut.after}`
            : replacePromptRefs(pOut.body, paragraphMap);
        const isManuscriptKind = pOut.kind !== "todo" && pOut.kind !== "decision";
        const hasPreviewBody = isManuscriptKind && formattedBody.trim().length > 0;
        const savedBody = pOut.kind === "decision" ? "" : formattedBody.trim();
        const propPrivacyRisk = (pOut.privacyRisk || pOut.risk).trim();
        const candidate: CoreProposal = {
          id: propId,
          taskId,
          request: requestKey,
          kind: pOut.kind,
          title: replacePromptRefs(pOut.title, paragraphMap),
          why: replacePromptRefs(pOut.why, paragraphMap),
          due: pOut.due.trim(),
          priority: pOut.priority,
          refs: finalRefs,
          documentRefs: pDocRefs.length > 0 ? pDocRefs : documentRefs.slice(0, 3),
          options: pOut.options.map((o) => ({
            text: replacePromptRefs(o.text, paragraphMap),
            impact: replacePromptRefs(o.impact, paragraphMap),
          })),
          target: targetLabel,
          ...(targetRef ? { targetRef } : {}),
          risk: propPrivacyRisk,
          body: savedBody,
          edited: false,
          state: hasPreviewBody ? "preview" : "pending",
        };

        // Preserve any user-edited preview from prior readable revision.
        const priorEdited = editableRev
          ? priorDoc?.proposals.find((old) => old.edited && samePreview(candidate, old))
          : undefined;
        if (priorEdited) {
          candidate.body = priorEdited.body;
          candidate.edited = true;
          candidate.state = priorEdited.state === "preview" ? "preview" : "changed";
        }
        proposals.push(candidate);
      }

      const sections: Section[] = [];
      const reserved = new Set(humanSections.map((s) => s.id));
      const pushSection = (slot: string, text: string, refs: string[]) => {
        if (!text.trim()) return;
        let id = key(matterId, slot);
        while (reserved.has(id)) id = key(matterId, "s", id);
        reserved.add(id);
        sections.push({ id, text, refs, human: false });
      };
      const cleanSummary = compactSectionText(replacePromptRefs(mOut.summary, paragraphMap));
      const cleanUnknowns = mOut.unknowns.map((u) => replacePromptRefs(u, paragraphMap)).filter(Boolean);
      const cleanConclusion = replacePromptRefs(mOut.conclusion || mOut.summary, paragraphMap).slice(0, 1200);
      const matterPrivacyRisk = (mOut.privacyRisk || mOut.risk).trim();

      const allEvIds = evidence.map((e) => e.id);
      if (cleanSummary) {
        pushSection("summary", cleanSummary, allEvIds);
      }
      if (cleanUnknowns.length > 0) {
        const bullets = cleanUnknowns.map((u) => (/^[-*•]\s/.test(u) ? u : `- ${u}`)).join("\n");
        pushSection("open", "## 待确认\n" + bullets, allEvIds);
      }
      if (humanSections.length > 0) {
        pushSection("notes", "## 本人补充", []);
        sections.push(...humanSections);
      }

      const nextRevNum = Math.max(rawPriorDoc?.revision ?? 0, lastRev?.revision ?? 0) + 1;
      const body = joinSections(sections);
      const sources = unique(evidence.map((e) => e.source));
      const authorities = sources.map((s) => requireItem(allowed.get(s), "来源未获授权"));

      const doc: CoreDocument = {
        id: matterId,
        revision: nextRevNum,
        title:
          editableRev && humanSections.length > 0
            ? editableRev.title
            : replacePromptRefs(mOut.title, paragraphMap),
        body,
        topic: mOut.topic.trim(),
        group: mOut.group.trim(),
        period: mOut.period.trim(),
        domain,
        status: "current",
        trackStatus: mOut.status,
        participants: mOut.participants,
        author: "model",
        createdAt: iso(now),
        note: priorDoc ? "依据或判断已更新" : "首次归纳",
        documentRefs,
        evidence,
        links,
        ...(insights.length ? { insights } : {}),
        ...(matterPrivacyRisk ? { risk: matterPrivacyRisk } : {}),
        conclusion: cleanConclusion,
        unknowns: cleanUnknowns,
        reasons: [],
        decisions: priorDoc?.decisions ?? [],
        proposals,
      };

      const refDocIds = unique(documentRefs.map((r) => r.id));
      const matterBasis = context.globalConfigHash
        ? matterEvidenceBasis(context.globalConfigHash, matterId, refDocIds, docsById, doc.decisions)
        : hash("native-matter-basis", basisDigest, matterId, documentRefs);

      // Skip growing revision history if nothing substantively changed.
      const unchanged =
        priorDoc &&
        priorDoc.status === "current" &&
        hash({ ...doc, revision: 0, createdAt: "", note: "" }) ===
          hash({ ...priorDoc, revision: 0, createdAt: "", note: "" });

      pinDocumentLinks(db, matterId, documentRefs);
      if (unchanged) {
        db.run("UPDATE matters SET state='current',basis=? WHERE id=?", matterBasis, matterId);
        syncNativeDuties(db, priorDoc, matterBasis);
        writtenMatterIds.push(matterId);
        continue;
      }

      const revRecord: StoredRevision = {
        id: doc.id,
        revision: doc.revision,
        title: doc.title,
        body: doc.body,
        author: doc.author,
        createdAt: doc.createdAt,
        note: doc.note,
        sections,
        sources,
        authorities,
      };
      checkStoredRevision(revRecord);
      check(unique(sections.map((s) => s.id)).length === sections.length, "段落标识冲突");

      db.run(
        `INSERT INTO matters VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,
        state=excluded.state,basis=excluded.basis,data=excluded.data`,
        matterId,
        doc.revision,
        "current",
        matterBasis,
        JSON.stringify(doc)
      );
      db.run("DELETE FROM dependencies WHERE matter=?", matterId);
      for (const originId of unique(evidence.map((e) => e.origin))) {
        const row = db.get<StoredOriginal>("SELECT data FROM originals WHERE id=?", originId);
        if (row && historicalCapture(row, grant.asOf)) continue;
        db.run("INSERT INTO dependencies VALUES(?,?)", matterId, originId);
      }
      db.run(
        "INSERT INTO revisions VALUES(?,?,?)",
        revRecord.id,
        revRecord.revision,
        JSON.stringify(revRecord)
      );
      syncNativeDuties(db, doc, matterBasis);
      writtenMatterIds.push(matterId);
    }

    if (fullScope) {
      pruneAndCacheReasoningScope(
        db,
        docs,
        unique([...(context.preservedMatterIds ?? []), ...writtenMatterIds]),
        basisDigest
      );
    }
  });

  return { matterIds: writtenMatterIds };
}

function pruneAndCacheReasoningScope(
  db: CoreDatabase,
  docs: readonly LibraryDocument[],
  writtenMatterIds: readonly string[],
  basisDigest: string
) {
  const keep = new Set(writtenMatterIds);
  const staleRows = db.sql.prepare("SELECT id FROM matters WHERE state IN ('current','pending')").all();
  for (const row of staleRows) {
    const id = String(row.id);
    if (!keep.has(id)) {
      db.run("UPDATE matters SET state='history' WHERE id=?", id);
      db.run("DELETE FROM duty_queue WHERE context=?", id);
      db.run("DELETE FROM duties WHERE context=?", id);
    }
  }
  db.remember("native_s2", "scope", basisDigest, {
    docs: docs.map((d) => d.id),
    matters: [...keep],
  });
}

export function finalizeReasoningScope(
  journal: Journal,
  grant: Grant,
  docs: readonly LibraryDocument[],
  writtenMatterIds: readonly string[],
  basisDigest: string
) {
  journal.db.tx(() => {
    journal.assert(grant, "S2");
    pruneAndCacheReasoningScope(journal.db, docs, writtenMatterIds, basisDigest);
  });
}
