import type { DatabaseSync } from "node:sqlite";
import { iso } from "@veloom/context-loom/core/Contracts";
import { visibleWork } from "@veloom/context-loom/lite/LoomView";
import {
  dueLabel,
  original,
  permitted,
  refsOf,
  steps,
  type Card,
  type Fact,
  type Work,
} from "@veloom/context-loom/lite/LoomWork";
import type { GlobalSearchItem } from "@veloom/shared/CoreTypes.js";
import { privateText, safeCaption } from "@veloom/shared/LibraryAccess.js";
import type { CoreDocument, EvidenceView } from "@veloom/shared/LoomCoreTypes.js";
import type { LiteDomain } from "@veloom/shared/LoomLite.js";

function excerpt(text: string, q: string): string | undefined {
  const lower = text.toLowerCase();
  const at = q ? lower.indexOf(q) : 0;
  if (at < 0) return undefined;
  const start = Math.max(0, at - 28);
  const body = text
    .slice(start, start + 120)
    .replace(/\s+/g, " ")
    .trim();
  if (!body) return undefined;
  return (start ? "…" : "") + body + (text.length > start + 120 ? "…" : "");
}

function buildWorkEvidence(db: DatabaseSync, w: Work): EvidenceView[] {
  const seen = new Set<string>();
  const evidence: EvidenceView[] = [];
  for (const ref of refsOf(w)) {
    if (!ref.originalId || seen.has(ref.originalId)) continue;
    seen.add(ref.originalId);
    const o = original(db, ref.originalId, w.domain, false);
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
export function projectLiteDocuments(db: DatabaseSync, enabled: boolean): CoreDocument[] {
  if (!enabled || !db.isOpen) return [];
  const works = visibleWork(db, true).filter((w) => !w.muted && w.progress_state !== "cancelled");
  if (!works.length) return [];

  const factsByTopic = new Map<string, string[]>();
  const factRows = db
    .prepare(
      "SELECT * FROM narrative_facts WHERE recorded_until IS NULL AND invalid_at IS NULL ORDER BY created_at DESC, rowid DESC LIMIT 400"
    )
    .all() as unknown as Fact[];
  for (const fact of factRows) {
    if (!fact.topic_key || !permitted(db, fact, false)) continue;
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
      evidence: buildWorkEvidence(db, w),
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
 * global search while respecting source permissions and sensitivity masking.
 */
export function searchLiteRecords(db: DatabaseSync, enabled: boolean, query: string): GlobalSearchItem[] {
  if (!enabled || !db.isOpen) return [];
  const q = query.trim().toLowerCase();
  const matches = (text: string) => !q || text.toLowerCase().includes(q);
  const items: GlobalSearchItem[] = [];
  const seenTargets = new Set<string>();

  const cardRows = db
    .prepare(
      "SELECT * FROM work_cards WHERE card_state IN ('prepared','open') ORDER BY updated_at DESC, rowid DESC LIMIT 120"
    )
    .all() as unknown as Card[];
  let addedCards = 0;
  for (const c of cardRows) {
    if (addedCards >= 6) break;
    if (!permitted(db, c, false)) continue;
    if (!matches(c.title) && !matches(c.prepared_summary)) continue;
    const targetId = c.work_id ? c.work_id : `card:${c.card_id}`;
    if (seenTargets.has(targetId)) continue;
    seenTargets.add(targetId);
    const domainLabel = c.domain === "personal" ? "个人" : "工作";
    const sensitive = privateText(`${c.title}\n${c.prepared_summary}`);
    items.push({
      id: `loom2:card:${c.card_id}`,
      kind: "loom_note",
      targetId,
      domainScope: c.domain,
      title: safeCaption(c.title, "脉络卡片"),
      subtitle: `脉络卡片 · ${domainLabel}${c.status_badge ? ` · ${c.status_badge}` : ""}`,
      snippet: sensitive ? "可能含敏感信息" : excerpt(c.prepared_summary, q),
    });
    addedCards += 1;
  }

  const factRows = db
    .prepare(
      "SELECT * FROM narrative_facts WHERE recorded_until IS NULL AND invalid_at IS NULL ORDER BY created_at DESC, rowid DESC LIMIT 200"
    )
    .all() as unknown as Fact[];
  let addedFacts = 0;
  for (const f of factRows) {
    if (addedFacts >= 6) break;
    if (!permitted(db, f, false)) continue;
    if (
      !matches(f.narrative) &&
      !matches(f.topic_key) &&
      !matches(f.scope_target || "") &&
      !matches(f.tags_text || "")
    )
      continue;
    const targetId = `fact:${f.fact_id}`;
    if (seenTargets.has(targetId)) continue;
    seenTargets.add(targetId);
    const domainLabel = f.domain === "personal" ? "个人" : "工作";
    const heading = f.topic_key || f.scope_target || f.narrative.slice(0, 48);
    const sensitive = privateText(`${heading}\n${f.narrative}`);
    items.push({
      id: `loom2:fact:${f.fact_id}`,
      kind: "loom_note",
      targetId,
      domainScope: f.domain,
      title: safeCaption(heading, "脉络事实"),
      subtitle: `脉络记忆 · ${domainLabel}`,
      snippet: sensitive ? "可能含敏感信息" : excerpt(f.narrative, q),
    });
    addedFacts += 1;
  }

  if (q) {
    const turnRows = db
      .prepare(
        "SELECT turn_id, domain, role, content_md, citations_json FROM agent_turns ORDER BY created_at DESC, rowid DESC LIMIT 120"
      )
      .all() as Array<{
      turn_id: string;
      domain: LiteDomain;
      role: string;
      content_md: string;
      citations_json: string;
    }>;
    let addedTurns = 0;
    for (const t of turnRows) {
      if (addedTurns >= 6) break;
      if (!permitted(db, t, false)) continue;
      if (!matches(t.content_md)) continue;
      const targetId = `turn:${t.turn_id}`;
      if (seenTargets.has(targetId)) continue;
      seenTargets.add(targetId);
      const domainLabel = t.domain === "personal" ? "个人" : "工作";
      const firstLine =
        t.content_md
          .split(/\r?\n/)
          .map((line) => line.trim())
          .find(Boolean) ?? "脉络记录";
      const sensitive = privateText(t.content_md);
      items.push({
        id: `loom2:turn:${t.turn_id}`,
        kind: "loom_note",
        targetId,
        domainScope: t.domain,
        title: safeCaption(firstLine.slice(0, 60), "脉络动态"),
        subtitle: `脉络动态 · ${domainLabel}`,
        snippet: sensitive ? "可能含敏感信息" : excerpt(t.content_md, q),
      });
      addedTurns += 1;
    }
  }

  return items;
}
