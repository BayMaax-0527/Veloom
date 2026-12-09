import {
  LOOM_DOC_SOFT_COMPACT_CHARS,
  type LoomDocCadence,
  type LoomDocLinkKind,
  type LoomDocLinkRecord,
  type LoomDocRole,
  type LoomTemperature,
} from "../../shared/src/LoomTypes.js";
import { type KernelDbContext, parseJson } from "./KernelContext.js";
import { DOC_LINK_KIND_LABEL, listDocLinks } from "./KernelDocLinks.js";
import { extractSearchTerms, findRelevantDocsForText } from "./KernelRetrieval.js";
import { runImmediateTx } from "./Schema.js";

/**
 * Reasoning tension weights for spreading activation & clue prioritization.
 * High-tension links (contradicts, constrains, informs, depends_on) penetrate deeper
 * so Stage 2 & ChatRecall surface pitfalls and constraints automatically.
 */
export const DOC_LINK_TENSION_WEIGHT: Record<LoomDocLinkKind, number> = {
  contradicts: 1.5,
  constrains: 1.4,
  informs: 1.3,
  depends_on: 1.25,
  continues: 1.15,
  derived_from: 1.1,
  owned_by: 1.1,
  part_of: 1.05,
  involves: 0.92,
};

export interface ActivatedDocStep {
  fromDocId: string;
  toDocId: string;
  linkKind: LoomDocLinkKind;
  label: string;
  strength: number;
  reversed: boolean;
}

export interface ActivatedDocNode {
  docId: string;
  activation: number;
  hop: 1 | 2;
  path: ActivatedDocStep[];
}

export interface SpreadingActivationResult {
  activatedDocs: ActivatedDocNode[];
  links: LoomDocLinkRecord[];
  chains: string[];
}

interface GraphDocMeta {
  docId: string;
  title: string;
  role: LoomDocRole;
  cadence: LoomDocCadence;
  temperature: LoomTemperature;
  lifecycle: string;
  salienceScore: number;
  bodyCharCount: number;
  eventAt: string;
  updatedAt: string;
  entityKeys: string[];
  tags: string[];
  evidenceIds: string[];
  summary: string;
  keywordsText: string;
}

function loadGraphDocs(ctx: KernelDbContext): Map<string, GraphDocMeta> {
  const rows = ctx.db
    .prepare(
      `SELECT i.doc_id, i.title, i.role, i.cadence, i.temperature, i.lifecycle, i.salience_score,
              i.body_char_count, i.event_at, i.updated_at, i.entity_keys_json, i.tags_json,
              i.evidence_ids_json, i.keywords_text, s.semantic_summary
       FROM loom_doc_index i
       LEFT JOIN loom_doc_semantics s ON s.project_id = i.project_id AND s.doc_id = i.doc_id
       WHERE i.project_id = ?`
    )
    .all(ctx.projectId) as Array<Record<string, unknown>>;

  const map = new Map<string, GraphDocMeta>();
  for (const r of rows) {
    const role = r.role as LoomDocRole;
    map.set(String(r.doc_id), {
      docId: String(r.doc_id),
      title: String(r.title),
      role,
      cadence: ((r.cadence as LoomDocCadence | undefined) ?? (role === "matter" ? "one_off" : "evergreen")) as LoomDocCadence,
      temperature: r.temperature as LoomTemperature,
      lifecycle: String(r.lifecycle ?? "active"),
      salienceScore: Number(r.salience_score ?? 0.5),
      bodyCharCount: Number(r.body_char_count ?? 0),
      eventAt: String(r.event_at ?? ""),
      updatedAt: String(r.updated_at ?? ""),
      entityKeys: parseJson<string[]>(r.entity_keys_json, []).map((v) => v.trim()).filter(Boolean),
      tags: parseJson<string[]>(r.tags_json, []).map((v) => v.trim()).filter(Boolean),
      evidenceIds: parseJson<string[]>(r.evidence_ids_json, []),
      summary: String(r.semantic_summary ?? ""),
      keywordsText: String(r.keywords_text ?? ""),
    });
  }
  return map;
}

function pairKey(a: string, b: string): string {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

/**
 * Deterministic 1-2 hop weighted Spreading Activation over explicit `loom_doc_links`.
 * - Hop 1 traverses all incident edges weighted by `strength * tensionWeight`.
 * - Hop 2 selectively penetrates ONLY high-tension/high-strength bridges (contradicts,
 *   constrains, informs, depends_on, or strength >= 0.8) with hop decay 0.62, producing
 *   explicit multi-hop causal clue chains `《A》 --[label]--> 《B》 --[label]--> 《C》`.
 */
export function spreadDocActivation(
  ctx: KernelDbContext,
  seedDocIds: string[],
  options?: {
    hops?: 1 | 2;
    maxDocs?: number;
    hop2MinTension?: number;
    minActivation?: number;
  }
): SpreadingActivationResult {
  const seeds = new Set(seedDocIds.filter(Boolean));
  if (seeds.size === 0) return { activatedDocs: [], links: [], chains: [] };

  const maxHops = options?.hops ?? 2;
  const maxDocs = options?.maxDocs ?? 12;
  const hop2MinTension = options?.hop2MinTension ?? 1.2;
  const minActivation = options?.minActivation ?? 0.35;

  const docsMap = loadGraphDocs(ctx);
  const allLinks = listDocLinks(ctx);
  const adj = new Map<string, Array<{ neighbor: string; link: LoomDocLinkRecord; reversed: boolean }>>();
  for (const link of allLinks) {
    const a = adj.get(link.sourceDocId) ?? [];
    a.push({ neighbor: link.targetDocId, link, reversed: false });
    adj.set(link.sourceDocId, a);
    const b = adj.get(link.targetDocId) ?? [];
    b.push({ neighbor: link.sourceDocId, link, reversed: true });
    adj.set(link.targetDocId, b);
  }

  const bestByDoc = new Map<string, ActivatedDocNode>();
  const usedLinks = new Map<string, LoomDocLinkRecord>();

  // Hop 1 from every seed
  const hop1Frontier: Array<{ docId: string; activation: number; path: ActivatedDocStep[] }> = [];
  for (const seed of seeds) {
    for (const edge of adj.get(seed) ?? []) {
      if (seeds.has(edge.neighbor)) {
        usedLinks.set(edge.link.linkId, edge.link);
        continue;
      }
      const tension = DOC_LINK_TENSION_WEIGHT[edge.link.linkKind] ?? 1.0;
      const activation = Number((edge.link.strength * tension).toFixed(3));
      if (activation < minActivation) continue;
      usedLinks.set(edge.link.linkId, edge.link);
      const step: ActivatedDocStep = {
        fromDocId: seed,
        toDocId: edge.neighbor,
        linkKind: edge.link.linkKind,
        label: edge.link.label || DOC_LINK_KIND_LABEL[edge.link.linkKind],
        strength: edge.link.strength,
        reversed: edge.reversed,
      };
      const prev = bestByDoc.get(edge.neighbor);
      if (!prev || activation > prev.activation) {
        bestByDoc.set(edge.neighbor, { docId: edge.neighbor, activation, hop: 1, path: [step] });
      }
      hop1Frontier.push({ docId: edge.neighbor, activation, path: [step] });
    }
  }

  // Selective high-tension Hop 2 penetration
  if (maxHops >= 2) {
    hop1Frontier.sort((a, b) => b.activation - a.activation);
    for (const mid of hop1Frontier.slice(0, 12)) {
      for (const edge of adj.get(mid.docId) ?? []) {
        if (seeds.has(edge.neighbor) || edge.neighbor === mid.docId) continue;
        const tension = DOC_LINK_TENSION_WEIGHT[edge.link.linkKind] ?? 1.0;
        const passesGate = tension >= hop2MinTension || edge.link.strength >= 0.82;
        if (!passesGate) continue;
        const activation = Number((mid.activation * edge.link.strength * tension * 0.62).toFixed(3));
        if (activation < minActivation + 0.15) continue;
        const prev = bestByDoc.get(edge.neighbor);
        if (prev && prev.hop === 1) continue; // Prefer direct 1-hop path when already reachable directly
        const step: ActivatedDocStep = {
          fromDocId: mid.docId,
          toDocId: edge.neighbor,
          linkKind: edge.link.linkKind,
          label: edge.link.label || DOC_LINK_KIND_LABEL[edge.link.linkKind],
          strength: edge.link.strength,
          reversed: edge.reversed,
        };
        if (!prev || activation > prev.activation) {
          usedLinks.set(edge.link.linkId, edge.link);
          bestByDoc.set(edge.neighbor, {
            docId: edge.neighbor,
            activation,
            hop: 2,
            path: [...mid.path, step],
          });
        }
      }
    }
  }

  const activatedDocs = [...bestByDoc.values()]
    .sort((a, b) => b.activation - a.activation || a.hop - b.hop)
    .slice(0, maxDocs);

  const keptIds = new Set([...seeds, ...activatedDocs.map((d) => d.docId)]);
  const links = [...usedLinks.values()].filter((l) => keptIds.has(l.sourceDocId) && keptIds.has(l.targetDocId));

  const titleOf = (id: string) => docsMap.get(id)?.title ?? id;
  const chains = activatedDocs.map((node) => {
    const parts: string[] = [`《${titleOf(node.path[0]!.fromDocId)}》`];
    for (const s of node.path) {
      const arrow = s.reversed ? `<--[${s.label}]--` : `--[${s.label}]-->`;
      parts.push(`${arrow} 《${titleOf(s.toDocId)}》`);
    }
    return `${parts.join(" ")} (hop=${node.hop}, 权重=${node.activation.toFixed(2)})`;
  });

  return { activatedDocs, links, chains };
}

// ---------------------------------------------------------------------------
// 4-Signal Zero-Hallucination Candidate Link Discovery (Feeds Stage 1 & Gardener)
// ---------------------------------------------------------------------------

export interface DeltaLinkCandidate {
  docId: string;
  title: string;
  role: LoomDocRole;
  signal: "entity_mention" | "cross_role_hint" | "triadic_closure";
  reason: string;
}

export function discoverDeltaLinkCandidates(
  ctx: KernelDbContext,
  deltaText: string,
  matchedDocIds: string[],
  maxCandidates = 10
): DeltaLinkCandidate[] {
  const docsMap = loadGraphDocs(ctx);
  const lowerDelta = deltaText.toLowerCase();
  const matchedSet = new Set(matchedDocIds);
  const allLinks = listDocLinks(ctx);
  const existingPairs = new Set(allLinks.map((l) => pairKey(l.sourceDocId, l.targetDocId)));

  const out: DeltaLinkCandidate[] = [];
  const seen = new Set<string>();
  const push = (c: DeltaLinkCandidate) => {
    if (seen.has(c.docId) || out.length >= maxCandidates) return;
    seen.add(c.docId);
    out.push(c);
  };

  // Signal A: Hard entity mention (exact name / nickname / alias in deltaText)
  for (const doc of docsMap.values()) {
    if (doc.role !== "entity" || doc.lifecycle === "superseded") continue;
    const keys = [doc.title, ...doc.entityKeys];
    for (const k of keys) {
      const norm = k.trim().toLowerCase();
      if (norm.length >= 2 && lowerDelta.includes(norm)) {
        push({
          docId: doc.docId,
          title: doc.title,
          role: doc.role,
          signal: "entity_mention",
          reason: `切片直接提及实体「${k.trim()}」`,
        });
        break;
      }
    }
  }

  // Signal C: 2-hop triadic closure from already-matched docs
  if (matchedDocIds.length > 0) {
    const spread = spreadDocActivation(ctx, matchedDocIds.slice(0, 4), { hops: 2, maxDocs: 8 });
    for (const act of spread.activatedDocs) {
      if (act.hop !== 2 || matchedSet.has(act.docId)) continue;
      const target = docsMap.get(act.docId);
      if (!target) continue;
      const bridge = docsMap.get(act.path[0]!.toDocId);
      push({
        docId: target.docId,
        title: target.title,
        role: target.role,
        signal: "triadic_closure",
        reason: `经由「${bridge?.title ?? act.path[0]!.toDocId}」二跳桥接（${act.path[1]!.label}），若存在直接制约或参考可建边`,
      });
    }
  }

  // Signal D: Cross-role pairing hints (surface relevant domain rules / case lessons / playbooks not yet linked)
  const crossHits = findRelevantDocsForText(ctx, deltaText, {
    includeCold: true,
    excludeSuperseded: true,
    minScore: 2.2,
    limit: 12,
  });
  for (const hit of crossHits) {
    if (hit.doc.role !== "case" && hit.doc.role !== "domain" && hit.doc.role !== "playbook") continue;
    const alreadyLinkedToAnySeed = matchedDocIds.some((sid) => existingPairs.has(pairKey(sid, hit.doc.docId)));
    if (alreadyLinkedToAnySeed) continue;
    push({
      docId: hit.doc.docId,
      title: hit.doc.title,
      role: hit.doc.role,
      signal: "cross_role_hint",
      reason: `跨角色高相关${hit.doc.role === "case" ? "复盘警示" : hit.doc.role === "domain" ? "规则/领域背景" : "方法打法"}（命中：${hit.matchedSignals.join("/") || "语义重合"}）`,
    });
  }

  return out;
}

// ---------------------------------------------------------------------------
// Link Strength Evolution (Dynamic Evidence Boosting & Dormancy Decay)
// ---------------------------------------------------------------------------

export function recomputeDocLinkStrengths(
  ctx: KernelDbContext,
  nowIso = new Date().toISOString()
): { updatedCount: number; weakLinkIds: string[] } {
  const nowMs = Date.parse(nowIso) || Date.now();
  const docsMap = loadGraphDocs(ctx);
  const allLinks = listDocLinks(ctx);
  const weakLinkIds: string[] = [];
  let updatedCount = 0;

  runImmediateTx(ctx.db, () => {
    const stmt = ctx.db.prepare(`UPDATE loom_doc_links SET strength = ? WHERE project_id = ? AND link_id = ?`);
    for (const link of allLinks) {
      const src = docsMap.get(link.sourceDocId);
      const dst = docsMap.get(link.targetDocId);
      if (!src || !dst) continue;

      const tension = DOC_LINK_TENSION_WEIGHT[link.linkKind] ?? 1.0;
      const evBoost = Math.min(0.18, Math.max(0, link.evidenceVersionIds.length - 1) * 0.06);
      const ageDays = Math.max(0, (nowMs - (Date.parse(link.updatedAt) || nowMs)) / (24 * 60 * 60 * 1000));
      const bothColdOneOff =
        src.temperature === "cold" &&
        dst.temperature === "cold" &&
        src.cadence === "one_off" &&
        dst.cadence === "one_off";

      let next = Math.max(0.55, link.strength);
      if (link.evidenceVersionIds.length >= 2) {
        next = Math.min(0.98, Math.max(next, 0.72 + evBoost + (tension >= 1.3 ? 0.05 : 0)));
      }
      if (bothColdOneOff && ageDays > 45) {
        next = Math.max(0.3, next * Math.exp(-Math.LN2 * ((ageDays - 45) / 60)));
      }
      next = Number(Math.max(0.25, Math.min(0.98, next)).toFixed(3));
      if (next < 0.48) weakLinkIds.push(link.linkId);
      if (Math.abs(next - link.strength) >= 0.01) {
        stmt.run(next, ctx.projectId, link.linkId);
        updatedCount++;
      }
    }
  });

  return { updatedCount, weakLinkIds };
}

// ---------------------------------------------------------------------------
// Global Graph Diagnostics for Slow Gardener Cross-Source Consolidation
// ---------------------------------------------------------------------------

export interface GraphConsolidationDiagnostics {
  duplicateCandidates: Array<{ docA: string; titleA: string; docB: string; titleB: string; role: LoomDocRole; similarity: number }>;
  triadicLinkCandidates: Array<{ docA: string; titleA: string; docB: string; titleB: string; bridgeTitle: string; bridgeReason: string }>;
  entityMentionCandidates: Array<{ docId: string; title: string; entityDocId: string; entityTitle: string; matchedKey: string }>;
  coEvidenceCandidates: Array<{ docA: string; titleA: string; docB: string; titleB: string; sharedEvidenceCount: number }>;
  orphanDocs: Array<{ docId: string; title: string; role: LoomDocRole }>;
  overLinkedHubs: Array<{ docId: string; title: string; degree: number; weakestLinks: Array<{ linkId: string; otherTitle: string; label: string; strength: number }> }>;
  staleWeakLinks: Array<{ linkId: string; sourceTitle: string; targetTitle: string; label: string; strength: number }>;
  bloatedDocs: Array<{ docId: string; title: string; bodyCharCount: number; urgent: boolean }>;
  hasActionableOpportunities: boolean;
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

export function analyzeGraphForConsolidation(ctx: KernelDbContext): GraphConsolidationDiagnostics {
  const docsMap = loadGraphDocs(ctx);
  const activeDocs = [...docsMap.values()].filter((d) => d.lifecycle !== "superseded");
  const allLinks = listDocLinks(ctx);
  const existingPairs = new Set(allLinks.map((l) => pairKey(l.sourceDocId, l.targetDocId)));

  // Adjacency and degree counts
  const linksByDoc = new Map<string, LoomDocLinkRecord[]>();
  for (const l of allLinks) {
    const a = linksByDoc.get(l.sourceDocId) ?? [];
    a.push(l);
    linksByDoc.set(l.sourceDocId, a);
    const b = linksByDoc.get(l.targetDocId) ?? [];
    b.push(l);
    linksByDoc.set(l.targetDocId, b);
  }

  // 1. Suspected duplicate pairs (same role + high lexical similarity)
  const termSets = new Map<string, Set<string>>();
  for (const d of activeDocs) {
    termSets.set(d.docId, new Set(extractSearchTerms(`${d.title} ${d.tags.join(" ")} ${d.summary.slice(0, 120)}`, 24)));
  }
  const duplicateCandidates: GraphConsolidationDiagnostics["duplicateCandidates"] = [];
  for (let i = 0; i < activeDocs.length; i++) {
    for (let j = i + 1; j < activeDocs.length; j++) {
      const a = activeDocs[i]!;
      const b = activeDocs[j]!;
      if (a.role !== b.role) continue;
      const sim = jaccardSimilarity(termSets.get(a.docId)!, termSets.get(b.docId)!);
      if (sim >= 0.45) {
        duplicateCandidates.push({
          docA: a.docId,
          titleA: a.title,
          docB: b.docId,
          titleB: b.title,
          role: a.role,
          similarity: Number(sim.toFixed(2)),
        });
      }
    }
  }
  duplicateCandidates.sort((a, b) => b.similarity - a.similarity);

  // 2. Open triangles (A -- B -- C where A & C unlinked)
  const triadicLinkCandidates: GraphConsolidationDiagnostics["triadicLinkCandidates"] = [];
  const seenTriads = new Set<string>();
  for (const [bridgeId, incident] of linksByDoc.entries()) {
    if (incident.length < 2 || incident.length > 14) continue;
    const bridge = docsMap.get(bridgeId);
    if (!bridge) continue;
    const strongIncident = incident.filter((l) => l.strength >= 0.65).slice(0, 8);
    for (let i = 0; i < strongIncident.length; i++) {
      for (let j = i + 1; j < strongIncident.length; j++) {
        const l1 = strongIncident[i]!;
        const l2 = strongIncident[j]!;
        const docA = l1.sourceDocId === bridgeId ? l1.targetDocId : l1.sourceDocId;
        const docB = l2.sourceDocId === bridgeId ? l2.targetDocId : l2.sourceDocId;
        if (docA === docB) continue;
        const pk = pairKey(docA, docB);
        if (existingPairs.has(pk) || seenTriads.has(pk)) continue;
        const metaA = docsMap.get(docA);
        const metaB = docsMap.get(docB);
        if (!metaA || !metaB) continue;
        seenTriads.add(pk);
        triadicLinkCandidates.push({
          docA,
          titleA: metaA.title,
          docB,
          titleB: metaB.title,
          bridgeTitle: bridge.title,
          bridgeReason: `${l1.label || DOC_LINK_KIND_LABEL[l1.linkKind]} / ${l2.label || DOC_LINK_KIND_LABEL[l2.linkKind]}`,
        });
        if (triadicLinkCandidates.length >= 8) break;
      }
      if (triadicLinkCandidates.length >= 8) break;
    }
    if (triadicLinkCandidates.length >= 8) break;
  }

  // 3. Entity hard mentions missing links
  const entityDocs = activeDocs.filter((d) => d.role === "entity");
  const entityMentionCandidates: GraphConsolidationDiagnostics["entityMentionCandidates"] = [];
  for (const doc of activeDocs) {
    if (doc.role === "entity") continue;
    const hay = `${doc.title} ${doc.summary} ${doc.keywordsText}`.toLowerCase();
    for (const ent of entityDocs) {
      if (existingPairs.has(pairKey(doc.docId, ent.docId))) continue;
      for (const key of [ent.title, ...ent.entityKeys]) {
        const norm = key.trim().toLowerCase();
        if (norm.length >= 2 && hay.includes(norm)) {
          entityMentionCandidates.push({
            docId: doc.docId,
            title: doc.title,
            entityDocId: ent.docId,
            entityTitle: ent.title,
            matchedKey: key.trim(),
          });
          break;
        }
      }
      if (entityMentionCandidates.length >= 8) break;
    }
    if (entityMentionCandidates.length >= 8) break;
  }

  // 4. Co-evidence unlinked pairs
  const docsByEvidence = new Map<string, string[]>();
  for (const d of activeDocs) {
    for (const evId of d.evidenceIds) {
      const list = docsByEvidence.get(evId) ?? [];
      list.push(d.docId);
      docsByEvidence.set(evId, list);
    }
  }
  const coEvCounts = new Map<string, { a: string; b: string; cnt: number }>();
  for (const docIds of docsByEvidence.values()) {
    if (docIds.length < 2 || docIds.length > 10) continue;
    for (let i = 0; i < docIds.length; i++) {
      for (let j = i + 1; j < docIds.length; j++) {
        const pk = pairKey(docIds[i]!, docIds[j]!);
        if (existingPairs.has(pk)) continue;
        const cur = coEvCounts.get(pk) ?? { a: docIds[i]!, b: docIds[j]!, cnt: 0 };
        cur.cnt++;
        coEvCounts.set(pk, cur);
      }
    }
  }
  const coEvidenceCandidates = [...coEvCounts.values()]
    .sort((a, b) => b.cnt - a.cnt)
    .slice(0, 6)
    .flatMap((item) => {
      const a = docsMap.get(item.a);
      const b = docsMap.get(item.b);
      return a && b ? [{ docA: a.docId, titleA: a.title, docB: b.docId, titleB: b.title, sharedEvidenceCount: item.cnt }] : [];
    });

  // 5. Orphans, over-linked hubs (>8 edges), stale weak links, bloated docs (>12k chars)
  const orphanDocs = activeDocs
    .filter((d) => d.temperature !== "cold" && (linksByDoc.get(d.docId)?.length ?? 0) === 0)
    .slice(0, 10)
    .map((d) => ({ docId: d.docId, title: d.title, role: d.role }));

  const overLinkedHubs = activeDocs
    .filter((d) => (linksByDoc.get(d.docId)?.length ?? 0) > 8)
    .slice(0, 5)
    .map((d) => {
      const inc = [...(linksByDoc.get(d.docId) ?? [])].sort((a, b) => a.strength - b.strength);
      return {
        docId: d.docId,
        title: d.title,
        degree: inc.length,
        weakestLinks: inc.slice(0, 4).map((l) => {
          const otherId = l.sourceDocId === d.docId ? l.targetDocId : l.sourceDocId;
          return {
            linkId: l.linkId,
            otherTitle: docsMap.get(otherId)?.title ?? otherId,
            label: l.label || DOC_LINK_KIND_LABEL[l.linkKind],
            strength: l.strength,
          };
        }),
      };
    });

  const staleWeakLinks = allLinks
    .filter((l) => l.strength < 0.48)
    .slice(0, 8)
    .map((l) => ({
      linkId: l.linkId,
      sourceTitle: docsMap.get(l.sourceDocId)?.title ?? l.sourceDocId,
      targetTitle: docsMap.get(l.targetDocId)?.title ?? l.targetDocId,
      label: l.label || DOC_LINK_KIND_LABEL[l.linkKind],
      strength: l.strength,
    }));

  const bloatedDocs = activeDocs
    .filter((d) => d.bodyCharCount >= 12_000)
    .sort((a, b) => b.bodyCharCount - a.bodyCharCount)
    .slice(0, 6)
    .map((d) => ({
      docId: d.docId,
      title: d.title,
      bodyCharCount: d.bodyCharCount,
      urgent: d.bodyCharCount >= LOOM_DOC_SOFT_COMPACT_CHARS,
    }));

  const hasActionableOpportunities =
    duplicateCandidates.length > 0 ||
    triadicLinkCandidates.length > 0 ||
    entityMentionCandidates.length > 0 ||
    overLinkedHubs.length > 0 ||
    staleWeakLinks.length > 0 ||
    bloatedDocs.length > 0 ||
    (activeDocs.length >= 4 && orphanDocs.length >= 3);

  return {
    duplicateCandidates: duplicateCandidates.slice(0, 6),
    triadicLinkCandidates,
    entityMentionCandidates,
    coEvidenceCandidates,
    orphanDocs,
    overLinkedHubs,
    staleWeakLinks,
    bloatedDocs,
    hasActionableOpportunities,
  };
}

// ---------------------------------------------------------------------------
// Implicit Topic Constellations via Weighted Community Detection on `loom_doc_links`
// ---------------------------------------------------------------------------

export interface ImplicitDocCluster {
  clusterKey: string;
  title: string;
  hubDocId: string;
  docIds: string[];
  score: number;
}

/**
 * Group active documents into up to 8 implicit topic constellations directly from
 * `loom_doc_links` weighted connectivity (giving higher cohesion to `part_of`,
 * `continues`, `constrains`, and `informs` edges). Exposes zero extra sidebar categories
 * while allowing implicit sub-topic circles to emerge naturally in the Star Map!
 */
export function detectImplicitDocClusters(ctx: KernelDbContext, maxClusters = 8): ImplicitDocCluster[] {
  const docsMap = loadGraphDocs(ctx);
  const activeDocs = [...docsMap.values()].filter((d) => d.temperature !== "cold" && d.lifecycle !== "superseded");
  if (activeDocs.length === 0) return [];

  const activeIds = new Set(activeDocs.map((d) => d.docId));
  const allLinks = listDocLinks(ctx).filter((l) => activeIds.has(l.sourceDocId) && activeIds.has(l.targetDocId));

  // Build weighted undirected adjacency list
  const adj = new Map<string, Array<{ to: string; weight: number }>>();
  for (const d of activeDocs) adj.set(d.docId, []);
  for (const l of allLinks) {
    const cohesion =
      l.linkKind === "part_of"
        ? 1.4
        : l.linkKind === "continues" || l.linkKind === "derived_from" || l.linkKind === "constrains" || l.linkKind === "informs"
          ? 1.2
          : 1.0;
    const w = l.strength * cohesion;
    adj.get(l.sourceDocId)!.push({ to: l.targetDocId, weight: w });
    adj.get(l.targetDocId)!.push({ to: l.sourceDocId, weight: w });
  }

  // Deterministic weighted label propagation (6 iterations) to split dense hubs naturally while keeping connected communities tight
  const labels = new Map<string, string>();
  const orderedIds = [...activeDocs]
    .sort((a, b) => (adj.get(b.docId)!.length - adj.get(a.docId)!.length) || b.salienceScore - a.salienceScore || a.docId.localeCompare(b.docId))
    .map((d) => d.docId);
  for (const id of orderedIds) labels.set(id, id);

  for (let iter = 0; iter < 6; iter++) {
    let changed = false;
    for (const id of orderedIds) {
      const neighbors = adj.get(id)!;
      if (neighbors.length === 0) continue;
      const weights = new Map<string, number>();
      for (const n of neighbors) {
        const lbl = labels.get(n.to)!;
        weights.set(lbl, (weights.get(lbl) ?? 0) + n.weight);
      }
      let bestLbl = labels.get(id)!;
      let bestW = -1;
      for (const [lbl, w] of weights.entries()) {
        if (w > bestW + 1e-6 || (Math.abs(w - bestW) <= 1e-6 && lbl < bestLbl)) {
          bestW = w;
          bestLbl = lbl;
        }
      }
      if (bestLbl !== labels.get(id)) {
        labels.set(id, bestLbl);
        changed = true;
      }
    }
    if (!changed) break;
  }

  // Group linked communities vs isolated singletons
  const grouped = new Map<string, string[]>();
  const singletons: GraphDocMeta[] = [];
  for (const d of activeDocs) {
    if ((adj.get(d.docId)?.length ?? 0) === 0) {
      singletons.push(d);
      continue;
    }
    const lbl = labels.get(d.docId)!;
    const list = grouped.get(lbl) ?? [];
    list.push(d.docId);
    grouped.set(lbl, list);
  }

  const clusters: ImplicitDocCluster[] = [];
  for (const [lbl, memberIds] of grouped.entries()) {
    // Pick hub doc (prefer playbook/matter/domain with highest weighted degree + salience)
    const hubId = [...memberIds].sort((a, b) => {
      const da = docsMap.get(a)!;
      const db = docsMap.get(b)!;
      const degA = (adj.get(a)?.length ?? 0) + (da.role === "matter" || da.role === "playbook" ? 1.5 : 0);
      const degB = (adj.get(b)?.length ?? 0) + (db.role === "matter" || db.role === "playbook" ? 1.5 : 0);
      return degB - degA || db.salienceScore - da.salienceScore;
    })[0]!;
    const hub = docsMap.get(hubId)!;
    const score = memberIds.reduce((sum, id) => {
      const d = docsMap.get(id)!;
      return sum + d.salienceScore + (d.temperature === "hot" ? 0.5 : 0.2) + (adj.get(id)?.length ?? 0) * 0.15;
    }, 0);
    clusters.push({
      clusterKey: `graph:${lbl}`,
      title: memberIds.length > 1 ? `${hub.title} · 线索圈` : hub.title,
      hubDocId: hubId,
      docIds: memberIds,
      score: Number(score.toFixed(3)),
    });
  }

  // Group unlinked singletons cleanly by matter or role so zero active docs disappear from clusters
  const roleBuckets = new Map<string, GraphDocMeta[]>();
  for (const s of singletons) {
    const key = s.role === "matter" ? `matter:${s.docId}` : `role:${s.role}`;
    const list = roleBuckets.get(key) ?? [];
    list.push(s);
    roleBuckets.set(key, list);
  }
  const roleLabel: Record<LoomDocRole, string> = {
    entity: "人物与组织",
    matter: "事项与项目",
    domain: "领域与知识",
    case: "案例与复盘",
    playbook: "方法与套路",
  };
  for (const [key, list] of roleBuckets.entries()) {
    const lead = list.sort((a, b) => b.salienceScore - a.salienceScore)[0]!;
    const score = list.reduce((sum, d) => sum + d.salienceScore + (d.temperature === "hot" ? 0.4 : 0.15), 0);
    clusters.push({
      clusterKey: key,
      title: lead.role === "matter" && list.length === 1 ? lead.title : `${roleLabel[lead.role]}沉淀`,
      hubDocId: lead.docId,
      docIds: list.map((d) => d.docId),
      score: Number(score.toFixed(3)),
    });
  }

  return clusters.sort((a, b) => b.score - a.score).slice(0, maxClusters);
}
