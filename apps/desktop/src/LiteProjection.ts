import type { DatabaseSync } from "node:sqlite";
import { iso } from "@veloom/context-loom/core/Contracts";
import { searchLoomHistory } from "@veloom/context-loom/lite/LoomTurnSearch";
import { visibleWork } from "@veloom/context-loom/lite/LoomView";
import {
  createPermittedChecker,
  dueLabel,
  type Fact,
  type Original,
  refsOf,
  steps,
  type Work,
} from "@veloom/context-loom/lite/LoomWork";
import type { GlobalSearchItem } from "@veloom/shared/CoreTypes.js";
import type { CoreDocument, EvidenceView } from "@veloom/shared/LoomCoreTypes.js";

function batchLoadOriginals(db: DatabaseSync, works: readonly Work[]): Map<string, Original> {
  const originalIds = new Set<string>();
  for (const w of works) {
    for (const ref of refsOf(w)) {
      if (ref.originalId) originalIds.add(ref.originalId);
    }
  }
  const map = new Map<string, Original>();
  if (originalIds.size === 0) return map;
  const rows = db
    .prepare(
      "SELECT o.*, s.category FROM originals o JOIN sources_cursor s USING(source_id) WHERE o.external_object<>'' AND s.domain=o.domain AND s.collection_state!='removed' AND o.original_id IN (SELECT value FROM json_each(?))"
    )
    .all(JSON.stringify([...originalIds])) as unknown as Original[];
  for (const row of rows) {
    map.set(`${row.domain}\0${row.original_id}`, row);
  }
  return map;
}

function buildWorkEvidence(w: Work, originalsByKey: ReadonlyMap<string, Original>): EvidenceView[] {
  const seen = new Set<string>();
  const evidence: EvidenceView[] = [];
  for (const ref of refsOf(w)) {
    if (!ref.originalId || seen.has(ref.originalId)) continue;
    seen.add(ref.originalId);
    const o = originalsByKey.get(`${w.domain}\0${ref.originalId}`);
    if (!o) continue;
    evidence.push({
      id: o.original_id,
      source: o.source_id,
      locator: o.locator,
      version: o.version_stamp,
      origin: o.external_object,
      when: iso(o.occurred_at),
      actor: o.actor_name || o.actor_id || "",
      title: o.title,
      quote: ref.quote ?? "",
      start: 0,
      end: 0,
      positions: [o.locator],
      type: o.category,
      subject: w.topic_key || w.title,
      attribute: "",
      value: "",
      effective: iso(o.occurred_at),
    });
  }
  return evidence;
}

/**
 * Projects active, permitted Loom Lite v2 work items and their supporting narrative
 * facts into `CoreDocument` records so global search, `@Loomi 资料` mentions, and
 * `ChatMatterReferences` resolve live Lite v2 state while preserving paused/localOnly
 * source boundaries enforced by `chatContexts()`.
 */
export function projectLiteDocuments(
  db: DatabaseSync,
  enabled: boolean,
  preloadedWorks?: readonly Work[]
): CoreDocument[] {
  if (!enabled || !db.isOpen) return [];
  const canSee = createPermittedChecker(db, false);
  const works = (preloadedWorks ?? visibleWork(db, true, undefined, canSee)).filter(
    (w) => !w.muted && w.progress_state !== "cancelled"
  );
  if (!works.length) return [];

  const originalsByKey = batchLoadOriginals(db, works);
  const factsByTopic = new Map<string, string[]>();
  const factRows = db
    .prepare(
      "SELECT * FROM narrative_facts WHERE recorded_until IS NULL AND invalid_at IS NULL ORDER BY created_at DESC, rowid DESC LIMIT 400"
    )
    .all() as unknown as Fact[];
  for (const fact of factRows) {
    if (!fact.topic_key || !canSee(fact)) continue;
    const topicKey = `${fact.domain}\0${fact.topic_key}`;
    const list = factsByTopic.get(topicKey) ?? [];
    if (list.length < 8) {
      list.push(fact.narrative);
      factsByTopic.set(topicKey, list);
    }
  }

  return works.map((w): CoreDocument => {
    const s = steps(w);
    const topicFacts = w.topic_key ? (factsByTopic.get(`${w.domain}\0${w.topic_key}`) ?? []) : [];
    const lines: string[] = [];
    if (w.progress_note.trim()) lines.push(w.progress_note.trim());
    if (w.counterparty_name.trim()) lines.push(`相关方：${w.counterparty_name.trim()}`);
    for (const factText of topicFacts) {
      if (factText.trim() && !lines.includes(factText.trim())) lines.push(`- ${factText.trim()}`);
    }
    const body = lines.join("\n") || w.title;
    return {
      id: w.work_id,
      revision: w.revision,
      title: w.title,
      body,
      author: w.origin === "manual" ? "human" : "model",
      createdAt: iso(w.updated_at),
      note: w.progress_note,
      domain: w.domain,
      period: dueLabel(w) ?? "",
      group: w.topic_key || (w.domain === "personal" ? "个人" : "工作"),
      topic: w.topic_key || w.title,
      status: w.progress_state === "done" ? "history" : "current",
      participants: w.counterparty_name ? [w.counterparty_name] : [],
      evidence: buildWorkEvidence(w, originalsByKey),
      links: [],
      conclusion: s.reason || w.progress_note,
      unknowns: [],
      reasons: s.reason ? [s.reason] : [],
      decisions: [],
      proposals: [],
      ...(s.sensitive ? { risk: s.sensitive } : {}),
    };
  });
}

/**
 * Searches visible Loom Lite v2 cards, narrative facts, and agent turns for `Cmd+K`
 * global search using the shared LoomTurnSearch index so global search and timeline
 * search share result IDs, ordering, permissions, and sensitivity masking.
 */
export function searchLiteRecords(db: DatabaseSync, enabled: boolean, query: string): GlobalSearchItem[] {
  if (!enabled || !db.isOpen) return [];
  const trimmed = query.trim();
  const result = searchLoomHistory(db, {
    query: trimmed || undefined,
    domain: "all",
    includeFacts: true,
    includeOrphanCards: true,
    limit: 18,
    maskSensitive: true,
  });
  return result.hits.map((hit) => ({
    id: hit.id,
    kind: "loom_note",
    targetId: hit.targetId,
    domainScope: hit.domain,
    title: hit.title,
    subtitle: hit.subtitle,
    snippet: hit.snippet,
    turnId: hit.turnId,
    cardId: hit.cardId,
    workId: hit.workId,
    productId: hit.productId,
    productKind: hit.productKind,
    productTitle: hit.productTitle,
    createdAt: hit.createdAt,
  }));
}
