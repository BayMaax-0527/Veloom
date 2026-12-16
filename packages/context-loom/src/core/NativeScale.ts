import type { CoreDocument, LibraryDocument, LoomDomain } from "../../../shared/src/LoomCoreTypes.js";
import { hash } from "./Contracts.js";
import type { CoreDatabase } from "./Database.js";
import type { ExistingDocDigest, SynthesisBatch } from "./NativeSynthesis.js";

const FEEDBACK_WINDOW_MS = 30 * 86_400_000;
const MAX_RESOLVED_ACTIONS = 32;
const MAX_MANUAL_TODOS = 24;

export interface ResolvedActionHint {
  title: string;
  status: "done" | "dismissed";
  updatedAt: string;
  matter?: string;
}

export interface ManualTodoHint {
  title: string;
  domain: LoomDomain;
  dueAt?: string;
}

function normalizedTokens(text: string): Set<string> {
  const clean = text.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
  const out = new Set<string>();
  if (!clean) return out;
  for (const part of clean.split(/[^a-z0-9\u3400-\u9fff]+/)) {
    if (part.length >= 2) out.add(part);
    if (part.length >= 3 && /[\u3400-\u9fff]/.test(part)) {
      for (let i = 0; i <= Math.min(part.length - 2, 16); i += 1) {
        out.add(part.slice(i, i + 2));
      }
    }
  }
  return out;
}

/**
 * Partition existing library documents into:
 * - `detailed`: top N most relevant documents to the current S1 batch (sent with section previews)
 * - `directory`: remaining documents up to 300 (sent as compact `{ docId, title, topic, role }` index)
 * so S1 can always reuse existing `docId`s even when the library grows past 30–100+ documents.
 */
export function selectExistingDocsForBatch(
  existingDocs: readonly ExistingDocDigest[],
  batch: SynthesisBatch,
  detailedLimit = 16,
  directoryLimit = 300
): { detailed: ExistingDocDigest[]; directory: ExistingDocDigest[] } {
  const capped = existingDocs.slice(0, directoryLimit);
  if (capped.length <= detailedLimit) {
    return { detailed: [...capped], directory: [] };
  }
  const batchText = batch.items
    .map((item) => `${item.origin.locator} ${item.origin.title} ${item.text.slice(0, 600)}`)
    .join(" ");
  const batchTokens = normalizedTokens(batchText);

  const scored = capped.map((doc, idx) => {
    const docTokens = normalizedTokens(`${doc.title} ${doc.topic} ${doc.group}`);
    let hits = 0;
    for (const token of docTokens) {
      if (batchTokens.has(token)) hits += 1;
    }
    return { doc, hits, idx };
  });
  scored.sort((a, b) => b.hits - a.hits || a.idx - b.idx);

  const detailedSet = new Set(scored.slice(0, detailedLimit).map((s) => s.doc.docId));
  const detailed: ExistingDocDigest[] = [];
  const directory: ExistingDocDigest[] = [];
  for (const doc of capped) {
    if (detailedSet.has(doc.docId)) detailed.push(doc);
    else directory.push(doc);
  }
  return { detailed, directory };
}

/**
 * Partition library documents into cohesive S2 reasoning clusters when the library grows large,
 * preventing S2 from crushing every section down to 80-character fragments.
 * Small/normal libraries (<= singleCallMaxDocs and <= singleCallMaxChars) stay in 1 single call.
 */
export function partitionReasoningClusters(
  docs: readonly LibraryDocument[],
  options?: {
    singleCallMaxDocs?: number;
    singleCallMaxChars?: number;
    maxClusterDocs?: number;
    maxClusterChars?: number;
  }
): LibraryDocument[][] {
  if (docs.length === 0) return [];
  const singleCallMaxDocs = options?.singleCallMaxDocs ?? 20;
  const singleCallMaxChars = options?.singleCallMaxChars ?? 28_000;
  const maxClusterDocs = options?.maxClusterDocs ?? 18;
  const maxClusterChars = options?.maxClusterChars ?? 24_000;

  const docChars = (d: LibraryDocument) => d.body.length + d.title.length + 120;
  const totalChars = docs.reduce((sum, d) => sum + docChars(d), 0);
  if (docs.length <= singleCallMaxDocs && totalChars <= singleCallMaxChars) {
    return [[...docs]];
  }

  // Separate strictly by domain first (matters never cross work/personal domains).
  const byDomain = new Map<LoomDomain, LibraryDocument[]>();
  for (const doc of docs) {
    const list = byDomain.get(doc.domain) ?? [];
    list.push(doc);
    byDomain.set(doc.domain, list);
  }

  const clusters: LibraryDocument[][] = [];
  for (const domainDocs of byDomain.values()) {
    // Group by explicit group or topic so closely related docs stay together in one cluster.
    const buckets = new Map<string, LibraryDocument[]>();
    for (const doc of domainDocs) {
      const bucketKey = (doc.group.trim() || doc.topic.trim() || doc.id).toLowerCase();
      const list = buckets.get(bucketKey) ?? [];
      list.push(doc);
      buckets.set(bucketKey, list);
    }
    const orderedBuckets = [...buckets.values()].sort((a, b) => {
      const latestA = Math.max(...a.map((d) => Date.parse(d.createdAt) || 0));
      const latestB = Math.max(...b.map((d) => Date.parse(d.createdAt) || 0));
      return latestB - latestA;
    });

    let current: LibraryDocument[] = [];
    let currentChars = 0;
    const flush = () => {
      if (current.length > 0) {
        clusters.push(current);
        current = [];
        currentChars = 0;
      }
    };

    for (const group of orderedBuckets) {
      const groupChars = group.reduce((sum, d) => sum + docChars(d), 0);
      if (group.length <= maxClusterDocs && groupChars <= maxClusterChars) {
        if (
          current.length > 0 &&
          (current.length + group.length > maxClusterDocs || currentChars + groupChars > maxClusterChars)
        ) {
          flush();
        }
        current.push(...group);
        currentChars += groupChars;
        continue;
      }
      // Oversized bucket: pack doc-by-doc into bounded clusters.
      for (const doc of group) {
        const size = docChars(doc);
        if (
          current.length > 0 &&
          (current.length >= maxClusterDocs || currentChars + size > maxClusterChars)
        ) {
          flush();
        }
        current.push(doc);
        currentChars += size;
      }
    }
    flush();
  }

  return clusters;
}

export function matterEvidenceBasis(
  globalConfigHash: string,
  matterId: string,
  docIds: readonly string[],
  docsById: ReadonlyMap<string, LibraryDocument>,
  decisions: readonly string[]
): string {
  const sortedDocIds = [...new Set(docIds)].sort();
  const docSig = sortedDocIds.map((id) => {
    const d = docsById.get(id);
    if (!d) return [id, "missing"];
    return [d.id, d.revision, d.paragraphs.map((p) => [p.id, p.revision, p.digest])];
  });
  return hash("native-matter-basis-v2", globalConfigHash, matterId, docSig, decisions);
}

/**
 * Physically freeze matters whose referenced library documents, user decisions, and global
 * reasoning settings have not changed — and that do not share topic/group/title tokens with
 * any dirty or newly added document. Unchanged matters skip S2 completely (0 tokens, 0 drift).
 */
export function selectDirtyReasoningScope(params: {
  targetDocs: readonly LibraryDocument[];
  existingMatters: readonly CoreDocument[];
  matterMeta: ReadonlyMap<string, { state: string; basis: string }>;
  globalConfigHash: string;
}): {
  dirtyDocs: LibraryDocument[];
  preservedMatterIds: string[];
} {
  const { targetDocs, existingMatters, matterMeta, globalConfigHash } = params;
  if (targetDocs.length === 0 || existingMatters.length === 0) {
    return { dirtyDocs: [...targetDocs], preservedMatterIds: [] };
  }

  const docsById = new Map(targetDocs.map((d) => [d.id, d]));
  const cleanMatters: Array<{ matter: CoreDocument; docIds: string[] }> = [];

  for (const m of existingMatters) {
    const meta = matterMeta.get(m.id);
    if (!meta || meta.state !== "current" || !meta.basis) continue;
    const refDocIds = [...new Set((m.documentRefs ?? []).map((r) => r.id))];
    if (refDocIds.length === 0) continue;
    if (!refDocIds.every((id) => docsById.has(id))) continue;
    const expectedBasis = matterEvidenceBasis(globalConfigHash, m.id, refDocIds, docsById, m.decisions);
    if (meta.basis !== expectedBasis) continue;
    cleanMatters.push({ matter: m, docIds: refDocIds });
  }

  if (cleanMatters.length === 0) {
    return { dirtyDocs: [...targetDocs], preservedMatterIds: [] };
  }

  const cleanDocIds = new Set(cleanMatters.flatMap((entry) => entry.docIds));
  const dirtyDocSet = new Set<string>(targetDocs.filter((d) => !cleanDocIds.has(d.id)).map((d) => d.id));
  const preserved = new Set<string>(cleanMatters.map((entry) => entry.matter.id));

  // Propagate dirtiness if any dirty doc shares topic/group or strong title/topic token overlap with a clean matter.
  let expanded = true;
  while (expanded) {
    expanded = false;
    const dirtyDocsList = [...dirtyDocSet]
      .map((id) => docsById.get(id))
      .filter((d): d is LibraryDocument => Boolean(d));
    if (dirtyDocsList.length === 0) break;

    for (const entry of cleanMatters) {
      if (!preserved.has(entry.matter.id)) continue;
      const m = entry.matter;
      const mDocs = entry.docIds
        .map((id) => docsById.get(id))
        .filter((d): d is LibraryDocument => Boolean(d));
      const mTopics = new Set(
        [m.topic, ...mDocs.map((d) => d.topic)].map((t) => t.trim().toLowerCase()).filter(Boolean)
      );
      const mGroups = new Set(
        [m.group, ...mDocs.map((d) => d.group)].map((g) => g.trim().toLowerCase()).filter(Boolean)
      );
      const mTokens = normalizedTokens(
        `${m.title} ${m.topic} ${mDocs.map((d) => `${d.title} ${d.topic}`).join(" ")}`
      );

      let overlaps = false;
      for (const dirtyDoc of dirtyDocsList) {
        if (dirtyDoc.domain !== m.domain) continue;
        const dTopic = dirtyDoc.topic.trim().toLowerCase();
        const dGroup = dirtyDoc.group.trim().toLowerCase();
        if ((dTopic && mTopics.has(dTopic)) || (dGroup && mGroups.has(dGroup))) {
          overlaps = true;
          break;
        }
        const dTokens = normalizedTokens(`${dirtyDoc.title} ${dirtyDoc.topic}`);
        let hits = 0;
        for (const tok of dTokens) {
          if (mTokens.has(tok)) {
            hits += 1;
            if (hits >= 2) break;
          }
        }
        if (hits >= 2) {
          overlaps = true;
          break;
        }
      }

      if (overlaps) {
        preserved.delete(m.id);
        for (const docId of entry.docIds) {
          if (!dirtyDocSet.has(docId)) {
            dirtyDocSet.add(docId);
            expanded = true;
          }
        }
      }
    }
  }

  // If a document is referenced by BOTH a dirty matter and a preserved matter, keep it in dirtyDocs
  // while still preserving the untouched matter? No: pull that matter dirty to avoid stale split ownership.
  for (const entry of cleanMatters) {
    if (!preserved.has(entry.matter.id)) continue;
    if (entry.docIds.some((id) => dirtyDocSet.has(id))) {
      preserved.delete(entry.matter.id);
      for (const id of entry.docIds) dirtyDocSet.add(id);
    }
  }

  const dirtyDocs = targetDocs.filter((d) => dirtyDocSet.has(d.id));
  return {
    dirtyDocs,
    preservedMatterIds: [...preserved],
  };
}

/**
 * Load user-resolved AI todo states (completed/dismissed) and active manual todos so S2
 * avoids resurrecting handled items or duplicating user-created tasks.
 */
export function loadActionFeedbackForReasoning(
  db: CoreDatabase,
  existingMatters: readonly CoreDocument[],
  now: number
): {
  resolvedActions: ResolvedActionHint[];
  manualTodos: ManualTodoHint[];
  closedTodoIds: Set<string>;
} {
  const proposalIndex = new Map<string, { title: string; matter: string }>();
  for (const m of existingMatters) {
    for (const p of m.proposals) {
      proposalIndex.set(p.id, { title: p.title, matter: m.title });
    }
  }

  const cutoff = now - FEEDBACK_WINDOW_MS;
  const resolvedActions: ResolvedActionHint[] = [];
  const closedTodoIds = new Set<string>();
  const seenResolved = new Set<string>();
  const rows = db.sql
    .prepare("SELECT subject, result FROM work WHERE stage='ai_todo_state' ORDER BY rowid DESC")
    .all();

  for (const row of rows) {
    try {
      const parsed = JSON.parse(String(row.result)) as {
        status?: string;
        updatedAt?: string;
        title?: string;
        matterTitle?: string;
      };
      if (parsed.status !== "completed_manually" && parsed.status !== "dismissed") continue;
      closedTodoIds.add(String(row.subject));
      if (resolvedActions.length >= MAX_RESOLVED_ACTIONS) continue;
      const updatedMs = parsed.updatedAt ? Date.parse(parsed.updatedAt) : now;
      if (Number.isFinite(updatedMs) && updatedMs < cutoff) continue;
      const fallback = proposalIndex.get(String(row.subject));
      const title = (parsed.title || fallback?.title || "").trim();
      if (!title) continue;
      const status = parsed.status === "completed_manually" ? "done" : "dismissed";
      const dedupeKey = `${status}:${title.toLowerCase()}`;
      if (seenResolved.has(dedupeKey)) continue;
      seenResolved.add(dedupeKey);
      const matter = (parsed.matterTitle || fallback?.matter || "").trim();
      resolvedActions.push({
        title: title.slice(0, 160),
        status,
        updatedAt: (parsed.updatedAt ?? "").slice(0, 10),
        ...(matter ? { matter: matter.slice(0, 120) } : {}),
      });
    } catch {
      // ignore malformed entry
    }
  }

  const manualTodos: ManualTodoHint[] = [];
  const manualRows = db.sql.prepare("SELECT data FROM personal ORDER BY rowid DESC LIMIT 64").all();
  for (const row of manualRows) {
    if (manualTodos.length >= MAX_MANUAL_TODOS) break;
    try {
      const item = JSON.parse(String(row.data)) as {
        title?: string;
        status?: string;
        domain?: LoomDomain;
        dueAt?: string | null;
      };
      if (item.status !== "pending" || !item.title?.trim()) continue;
      manualTodos.push({
        title: item.title.trim().slice(0, 160),
        domain: item.domain === "personal" ? "personal" : "work",
        ...(item.dueAt ? { dueAt: item.dueAt.slice(0, 16) } : {}),
      });
    } catch {
      // ignore malformed manual todo
    }
  }

  return { resolvedActions, manualTodos, closedTodoIds };
}
