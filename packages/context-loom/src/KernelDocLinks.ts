import { randomUUID } from "node:crypto";
import type {
  LoomDocLinkKind,
  LoomDocLinkRecord,
  LoomUpsertDocLinkInput,
} from "../../shared/src/LoomTypes.js";
import { type KernelDbContext, parseJson } from "./KernelContext.js";
import { recomputeDocSalience } from "./KernelRetrieval.js";
import { runImmediateTx } from "./Schema.js";

const VALID_LINK_KINDS = new Set<LoomDocLinkKind>([
  "involves",
  "owned_by",
  "depends_on",
  "constrains",
  "contradicts",
  "informs",
  "derived_from",
  "part_of",
  "continues",
]);

export const DOC_LINK_KIND_LABEL: Record<LoomDocLinkKind, string> = {
  involves: "牵涉",
  owned_by: "负责/归属",
  depends_on: "依赖于",
  constrains: "制约",
  contradicts: "冲突",
  informs: "参考/警示",
  derived_from: "沉淀自",
  part_of: "隶属于",
  continues: "沿袭",
};

function mapDocLinkRow(row: Record<string, unknown>): LoomDocLinkRecord {
  return {
    linkId: String(row.link_id),
    projectId: String(row.project_id),
    sourceDocId: String(row.source_doc_id),
    targetDocId: String(row.target_doc_id),
    linkKind: row.link_kind as LoomDocLinkKind,
    label: String(row.label ?? ""),
    strength: Number(row.strength ?? 0.7),
    evidenceVersionIds: parseJson<string[]>(row.evidence_version_ids_json, []),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

/** Upsert a restrained strong semantic clue edge between two existing Loom documents. */
export function upsertDocLink(ctx: KernelDbContext, input: LoomUpsertDocLinkInput): LoomDocLinkRecord {
  const sourceDocId = input.sourceDocId.trim();
  const targetDocId = input.targetDocId.trim();
  if (!sourceDocId || !targetDocId || sourceDocId === targetDocId) {
    throw new Error("文档线索关联必须指向两篇不同的有效脉络文档");
  }
  const linkKind: LoomDocLinkKind = VALID_LINK_KINDS.has(input.linkKind) ? input.linkKind : "informs";
  const existsSrc = ctx.db
    .prepare(`SELECT 1 FROM loom_doc_index WHERE project_id = ? AND doc_id = ?`)
    .get(ctx.projectId, sourceDocId);
  const existsDst = ctx.db
    .prepare(`SELECT 1 FROM loom_doc_index WHERE project_id = ? AND doc_id = ?`)
    .get(ctx.projectId, targetDocId);
  if (!existsSrc || !existsDst) {
    throw new Error(`无法建立文档关联：源文档或目标文档不存在（${sourceDocId} -> ${targetDocId}）`);
  }

  const now = new Date().toISOString();
  const label = (input.label?.trim() || DOC_LINK_KIND_LABEL[linkKind]).slice(0, 48);
  const strength = Math.max(0.2, Math.min(1, Number(input.strength ?? 0.75)));
  const incomingEv = input.evidenceVersionIds ?? [];

  let savedId = "";
  runImmediateTx(ctx.db, () => {
    const existing = ctx.db
      .prepare(
        `SELECT * FROM loom_doc_links
         WHERE project_id = ? AND source_doc_id = ? AND target_doc_id = ? AND link_kind = ?`
      )
      .get(ctx.projectId, sourceDocId, targetDocId, linkKind) as Record<string, unknown> | undefined;

    if (existing) {
      savedId = String(existing.link_id);
      const mergedEv = [...new Set([...parseJson<string[]>(existing.evidence_version_ids_json, []), ...incomingEv])];
      const evidenceBoost = Math.min(0.18, Math.max(0, mergedEv.length - 1) * 0.06);
      const nextStrength = Number(
        Math.min(0.98, Math.max(Number(existing.strength ?? 0.7), strength) + (incomingEv.length > 0 ? evidenceBoost * 0.5 : 0)).toFixed(3)
      );
      ctx.db
        .prepare(
          `UPDATE loom_doc_links
           SET label = ?, strength = ?, evidence_version_ids_json = ?, updated_at = ?
           WHERE project_id = ? AND link_id = ?`
        )
        .run(label, nextStrength, JSON.stringify(mergedEv), now, ctx.projectId, savedId);
    } else {
      savedId = `dlnk_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
      const uniqueEv = [...new Set(incomingEv)];
      const initialStrength = Number(
        Math.min(0.98, strength + Math.min(0.12, Math.max(0, uniqueEv.length - 1) * 0.05)).toFixed(3)
      );
      ctx.db
        .prepare(
          `INSERT INTO loom_doc_links (
            project_id, link_id, source_doc_id, target_doc_id, link_kind, label, strength,
            evidence_version_ids_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          ctx.projectId,
          savedId,
          sourceDocId,
          targetDocId,
          linkKind,
          label,
          initialStrength,
          JSON.stringify(uniqueEv),
          now,
          now
        );
    }
  });

  recomputeDocSalience(ctx, [sourceDocId, targetDocId], now);

  const row = ctx.db
    .prepare(`SELECT * FROM loom_doc_links WHERE project_id = ? AND link_id = ?`)
    .get(ctx.projectId, savedId) as Record<string, unknown>;
  return mapDocLinkRow(row);
}

export function removeDocLink(ctx: KernelDbContext, linkId: string): boolean {
  const existing = ctx.db
    .prepare(`SELECT source_doc_id, target_doc_id FROM loom_doc_links WHERE project_id = ? AND link_id = ?`)
    .get(ctx.projectId, linkId) as { source_doc_id: string; target_doc_id: string } | undefined;
  const res = ctx.db
    .prepare(`DELETE FROM loom_doc_links WHERE project_id = ? AND link_id = ?`)
    .run(ctx.projectId, linkId);
  if (existing && Number(res.changes ?? 0) > 0) {
    recomputeDocSalience(ctx, [String(existing.source_doc_id), String(existing.target_doc_id)]);
  }
  return Number(res.changes ?? 0) > 0;
}

/** Remove obsolete or mistaken clue links by linkId or endpoint pair (symmetric option supported). */
export function unlinkDocs(
  ctx: KernelDbContext,
  params: {
    linkId?: string;
    sourceDocId?: string;
    targetDocId?: string;
    linkKind?: LoomDocLinkKind;
  }
): { removedCount: number; removedLinkIds: string[] } {
  if (params.linkId?.trim()) {
    const id = params.linkId.trim();
    const ok = removeDocLink(ctx, id);
    return { removedCount: ok ? 1 : 0, removedLinkIds: ok ? [id] : [] };
  }
  const src = params.sourceDocId?.trim();
  const dst = params.targetDocId?.trim();
  if (!src || !dst) {
    throw new Error("解除文档关联必须提供 linkId 或 sourceDocId + targetDocId");
  }
  const where = [
    "project_id = ?",
    "((source_doc_id = ? AND target_doc_id = ?) OR (source_doc_id = ? AND target_doc_id = ?))",
  ];
  const args: string[] = [ctx.projectId, src, dst, dst, src];
  if (params.linkKind) {
    where.push("link_kind = ?");
    args.push(params.linkKind);
  }
  const rows = ctx.db
    .prepare(`SELECT link_id FROM loom_doc_links WHERE ${where.join(" AND ")}`)
    .all(...args) as Array<{ link_id: string }>;
  const removedLinkIds = rows.map((r) => String(r.link_id));
  if (removedLinkIds.length === 0) return { removedCount: 0, removedLinkIds: [] };
  runImmediateTx(ctx.db, () => {
    ctx.db.prepare(`DELETE FROM loom_doc_links WHERE ${where.join(" AND ")}`).run(...args);
  });
  recomputeDocSalience(ctx, [src, dst]);
  return { removedCount: removedLinkIds.length, removedLinkIds };
}

export function listDocLinks(
  ctx: KernelDbContext,
  params: { docIds?: string[]; minStrength?: number } = {}
): LoomDocLinkRecord[] {
  const rows = ctx.db
    .prepare(
      `SELECT * FROM loom_doc_links
       WHERE project_id = ?
       ORDER BY strength DESC, updated_at DESC`
    )
    .all(ctx.projectId) as Array<Record<string, unknown>>;

  const filterIds = params.docIds && params.docIds.length > 0 ? new Set(params.docIds) : null;
  const minStrength = params.minStrength ?? 0;
  return rows
    .map(mapDocLinkRow)
    .filter((link) => {
      if (link.strength < minStrength) return false;
      if (filterIds && !filterIds.has(link.sourceDocId) && !filterIds.has(link.targetDocId)) return false;
      return true;
    });
}

/** Expand N-hop neighbor documents along explicit doc-to-doc clue edges. */
export function getDocLinkNeighbors(
  ctx: KernelDbContext,
  seedDocIds: string[],
  hops: 1 | 2 = 1,
  maxNeighbors = 16
): { neighborDocIds: string[]; links: LoomDocLinkRecord[] } {
  const seeds = new Set(seedDocIds.filter(Boolean));
  if (seeds.size === 0) return { neighborDocIds: [], links: [] };

  const allLinks = listDocLinks(ctx);
  const visited = new Set<string>(seeds);
  let frontier = new Set<string>(seeds);
  const collectedLinks = new Map<string, LoomDocLinkRecord>();
  const neighborOrder: string[] = [];

  for (let hop = 0; hop < hops; hop++) {
    const nextFrontier = new Set<string>();
    for (const link of allLinks) {
      const touchesSrc = frontier.has(link.sourceDocId);
      const touchesDst = frontier.has(link.targetDocId);
      if (!touchesSrc && !touchesDst) continue;
      collectedLinks.set(link.linkId, link);
      const other = touchesSrc ? link.targetDocId : link.sourceDocId;
      if (!visited.has(other)) {
        visited.add(other);
        nextFrontier.add(other);
        neighborOrder.push(other);
        if (neighborOrder.length >= maxNeighbors) break;
      }
    }
    frontier = nextFrontier;
    if (frontier.size === 0 || neighborOrder.length >= maxNeighbors) break;
  }

  return {
    neighborDocIds: neighborOrder,
    links: [...collectedLinks.values()],
  };
}

/** Atomically repoint explicit doc clue links when merging source docs into `targetDocId`. */
export function repointDocLinksForMerge(
  ctx: KernelDbContext,
  removedDocIds: Set<string>,
  targetDocId: string,
  now: string
): number {
  let repointed = 0;
  const allLinks = listDocLinks(ctx);
  for (const link of allLinks) {
    const srcRemoved = removedDocIds.has(link.sourceDocId);
    const dstRemoved = removedDocIds.has(link.targetDocId);
    if (!srcRemoved && !dstRemoved) continue;

    const nextSrc = srcRemoved ? targetDocId : link.sourceDocId;
    const nextDst = dstRemoved ? targetDocId : link.targetDocId;
    ctx.db.prepare(`DELETE FROM loom_doc_links WHERE project_id = ? AND link_id = ?`).run(ctx.projectId, link.linkId);
    if (nextSrc === nextDst) continue;

    const dup = ctx.db
      .prepare(
        `SELECT link_id, evidence_version_ids_json, strength FROM loom_doc_links
         WHERE project_id = ? AND source_doc_id = ? AND target_doc_id = ? AND link_kind = ?`
      )
      .get(ctx.projectId, nextSrc, nextDst, link.linkKind) as Record<string, unknown> | undefined;

    if (dup) {
      const mergedEv = [...new Set([...parseJson<string[]>(dup.evidence_version_ids_json, []), ...link.evidenceVersionIds])];
      ctx.db
        .prepare(
          `UPDATE loom_doc_links SET strength = ?, evidence_version_ids_json = ?, updated_at = ?
           WHERE project_id = ? AND link_id = ?`
        )
        .run(Math.max(Number(dup.strength ?? 0.7), link.strength), JSON.stringify(mergedEv), now, ctx.projectId, String(dup.link_id));
    } else {
      ctx.db
        .prepare(
          `INSERT INTO loom_doc_links (
            project_id, link_id, source_doc_id, target_doc_id, link_kind, label, strength,
            evidence_version_ids_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          ctx.projectId,
          link.linkId,
          nextSrc,
          nextDst,
          link.linkKind,
          link.label,
          link.strength,
          JSON.stringify(link.evidenceVersionIds),
          link.createdAt,
          now
        );
    }
    repointed++;
  }
  return repointed;
}
