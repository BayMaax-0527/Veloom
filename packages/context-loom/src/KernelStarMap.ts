import {
  LOOM_MAX_DOCS,
  type LoomActionItem,
  type LoomDocIndexRecord,
  type LoomInferenceNode,
  type LoomSectionAnchor,
  type LoomStarMapEdge,
  type LoomStarMapNode,
  type LoomStarMapProjection,
  type LoomUserRule,
} from "../../shared/src/LoomTypes.js";
import {
  ACTIVE_ACTION_STATUSES,
  type KernelDbContext,
  getAllSectionAnchorsMap,
  listActions,
  listInferenceEdges,
  listInferences,
  listRules,
  mapDocIndexRow,
} from "./KernelContext.js";
import { readEvidence } from "./KernelEvidenceRules.js";

// ---------------------------------------------------------------------------
// Dynamic Two-Level Star Map Projection (Planet & Comet = SAME Doc Anchors!)
// ---------------------------------------------------------------------------

export function projectStarMap(
  ctx: KernelDbContext,
  params: {
    mode: "panorama" | "focus";
    focusedCoreId?: string | null;
    includeComets?: boolean;
  }
): LoomStarMapProjection {
  const includeComets = params.includeComets !== false;
  const activeActions = listActions(ctx).filter((a) => ACTIVE_ACTION_STATUSES.has(a.status));
  const allInfs = listInferences(ctx).filter((i) => !i.rejectedByHuman && i.lifecycle !== "superseded");
  const allInfEdges = listInferenceEdges(ctx);
  const infById = new Map(allInfs.map((i) => [i.id, i]));
  const rulesById = new Map(listRules(ctx, { includeDisabled: true, includeSuppressed: false }).map((r) => [r.ruleId, r]));

  // Collect all summarized doc anchors across the <=100 docs (ZERO separate comet table!)
  const docsMap = new Map<string, LoomDocIndexRecord>();
  const docRows = ctx.db
    .prepare(`SELECT * FROM loom_doc_index WHERE project_id = ?`)
    .all(ctx.projectId) as Array<Record<string, unknown>>;
  for (const r of docRows) {
    const idx = mapDocIndexRow(r);
    docsMap.set(idx.docId, idx);
  }
  const anchorMap = getAllSectionAnchorsMap(ctx);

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
      projectId: ctx.projectId,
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
      projectId: ctx.projectId,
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
  const evList = readEvidence(ctx, [...neededEvidenceIds]);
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
    projectId: ctx.projectId,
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
