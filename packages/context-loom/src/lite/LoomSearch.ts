import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { LiteDomain, LiteFact, LiteSource } from "./LoomLiteDb.js";

export interface LiteScope {
  domain: LiteDomain;
  sourceIds?: readonly string[];
  projectId?: string;
  external?: boolean;
  at?: number;
  knownAt?: number;
  history?: boolean;
  limit?: number;
}
export interface LiteCitation {
  originalId?: string;
  factId?: string;
  sourceId?: string;
  quote?: string;
  start?: number;
  end?: number;
}
export interface LiteHit {
  kind: "fact" | "original";
  id: string;
  title: string;
  text: string;
  citations: LiteCitation[];
  sourceIds: string[];
  at: number;
  validUntil?: number;
  recordedAt?: number;
  recordedUntil?: number;
  factKind?: LiteFact["fact_kind"];
  basisKind?: LiteFact["basis_kind"];
}
export function sourceVisible(source: LiteSource, scope: LiteScope) {
  if (source.domain !== scope.domain || source.collection_state === "removed") return false;
  if (scope.sourceIds && !scope.sourceIds.includes(source.source_id)) return false;
  if (scope.projectId !== undefined && source.project_scope_id !== scope.projectId) return false;
  if (scope.external && (source.access_tier !== "full" || source.collection_state === "restored"))
    return false;
  return true;
}

// A derived item is available only when each independent input is available.
// Keep memoization within a read. Changing grants in the next transaction must take effect immediately.
function visibility(db: DatabaseSync, scope: LiteScope) {
  const source = db.prepare("SELECT * FROM sources_cursor WHERE source_id=?");
  const original = db.prepare(
    "SELECT source_id FROM originals WHERE original_id=? AND domain=? AND external_object<>''"
  );
  const fact = db.prepare("SELECT citations_json FROM narrative_facts WHERE fact_id=? AND domain=?");
  const grants = new Map<string, LiteSource>();
  const allowed = (id: string) => {
    if (!grants.has(id)) {
      const s = source.get(id) as LiteSource | undefined;
      if (s && sourceVisible(s, scope)) grants.set(id, s);
    }
    return grants.get(id);
  };
  return (json: string) => {
    const unique = new Map<string, LiteSource>();
    const queue = [json];
    const seen = new Set<string>();
    while (queue.length) {
      let refs: LiteCitation[];
      try {
        refs = JSON.parse(queue.pop()!);
      } catch {
        return;
      }
      if (
        !Array.isArray(refs) ||
        (!refs.length && (scope.external || scope.projectId !== undefined || scope.sourceIds !== undefined))
      )
        return;
      for (const ref of refs) {
        if (!ref || !(ref.originalId || ref.factId || ref.sourceId)) return;
        if (ref.factId) {
          if (typeof ref.factId !== "string") return;
          if (!seen.has(ref.factId)) {
            const row = fact.get(ref.factId, scope.domain);
            if (typeof row?.citations_json !== "string") return;
            seen.add(ref.factId);
            queue.push(row.citations_json);
          }
        }
        if (ref.originalId) {
          if (typeof ref.originalId !== "string") return;
          const s = original.get(ref.originalId, scope.domain)?.source_id;
          if (typeof s !== "string" || (ref.sourceId && ref.sourceId !== s)) return;
          const grant = allowed(s);
          if (!grant) return;
          unique.set(s, grant);
        } else if (ref.sourceId) {
          if (typeof ref.sourceId !== "string") return;
          const grant = allowed(ref.sourceId);
          if (!grant) return;
          unique.set(ref.sourceId, grant);
        }
      }
    }
    if (!unique.size && (scope.external || scope.projectId !== undefined || seen.size)) return;
    return [...unique.values()];
  };
}
export function isVisible(db: DatabaseSync, citationsJson: string, scope: LiteScope): boolean {
  return visibility(db, scope)(citationsJson) !== undefined;
}
export function citedSources(db: DatabaseSync, citationsJson: string, scope: LiteScope) {
  return visibility(db, scope)(citationsJson);
}

const wordSegments = new Intl.Segmenter("zh-CN", { granularity: "word" });

function excerpt(body: string, words: string[]) {
  if (body.length <= 1200) return body;
  const pos = words.map((word) => body.indexOf(word)).find((p) => p >= 0) ?? 0;
  const from = Math.max(0, pos - 300);
  return (from ? "…" : "") + body.slice(from, from + 1200) + (from + 1200 < body.length ? "…" : "");
}

export function searchLoom(db: DatabaseSync, query: string, scope: LiteScope): LiteHit[] {
  const phrase = query.trim().slice(0, 256);
  if (!phrase || phrase.includes("\u0000")) return [];
  const at = scope.at ?? Date.now(),
    known = scope.knownAt ?? Date.now();
  const limit = Math.max(1, Math.min(100, Math.trunc(scope.limit ?? 20)));
  const terms = [phrase];
  if ([...phrase].length > 4)
    for (const { segment, isWordLike } of wordSegments.segment(phrase)) {
      if (isWordLike && [...segment].length >= 2 && !terms.includes(segment)) terms.push(segment);
      if (terms.length >= 10) break;
    }
  const visible = visibility(db, scope);
  const hits = new Map<string, { hit: LiteHit; weight: number; exact: boolean; matched: number }>();
  for (const facts of [true, false]) {
    const fields = facts ? ["topic_key", "tags_text", "narrative"] : ["title", "actor_name", "raw_text"];
    const table = facts ? "narrative_facts" : "originals",
      fts = facts ? "facts_fts" : "originals_fts";
    const bound: SQLInputValue[] = [scope.domain, known];
    const where = [
      "r.domain=?",
      facts
        ? "r.created_at<=?"
        : "r.observed_at<=? AND r.external_object<>'' AND r.origin_class<>'system' AND json_extract(r.metadata_json,'$.question') IS NOT 1",
    ];
    if (!scope.history) {
      if (facts) {
        where.push(
          "(r.recorded_until IS NULL OR ?<r.recorded_until) AND r.valid_from<=? AND (r.invalid_at IS NULL OR ?<r.invalid_at)"
        );
        bound.push(known, at, at);
      } else {
        where.push("r.active=1 AND r.occurred_at<=?");
        bound.push(at);
      }
    }
    // Preserve the full query, especially two-character names that Segmenter splits into single characters.
    for (const short of [false, true]) {
      const words = terms.filter((t) => (short ? [...t].length < 3 : [...t].length >= 3));
      if (!words.length) continue;
      const join = short ? "" : "JOIN " + fts + " ON " + fts + ".rowid=r.rowid";
      const cond = short
        ? words.map(() => fields.map((f) => "instr(r." + f + ",?)>0").join(" OR ")).join(" OR ")
        : fts + " MATCH ?";
      const params = short
        ? words.flatMap((w) => fields.map(() => w))
        : [words.map((w) => '"' + w.replaceAll('"', '""') + '"').join(" OR ")];
      const order =
        (facts ? "(r.fact_kind IN ('constraint','decision','preference')) DESC, " : "") +
        (short ? (facts ? "r.created_at DESC" : "r.occurred_at DESC") : "rank");
      const sql =
        "SELECT r.* FROM " +
        table +
        " r " +
        join +
        " WHERE " +
        where.join(" AND ") +
        " AND (" +
        cond +
        ") ORDER BY " +
        order;
      let taken = 0;
      for (const row of db.prepare(sql).iterate(...bound, ...params)) {
        const id = String(facts ? row.fact_id : row.original_id);
        const refs = facts ? String(row.citations_json) : JSON.stringify([{ originalId: id }]);
        const allowed = visible(refs);
        if (!allowed) continue;
        const sourceIds = allowed.map((s) => s.source_id);
        const stamp = Number(facts ? row.valid_from : row.occurred_at);
        const title = String(facts ? row.topic_key : row.title);
        const text = String(facts ? row.narrative : row.raw_text);
        const ageDays = Math.max(
          0,
          (at - (facts ? Math.max(Number(row.created_at), stamp) : stamp)) / 86400000
        );
        const steady = facts && ["constraint", "decision", "preference"].includes(String(row.fact_kind));
        const weight = steady ? 1 : 0.3 + 0.7 * 2 ** (-ageDays / 45);
        const values = fields.map((f) => String(row[f]).toLowerCase());
        const matches = terms.filter((t) => values.some((v) => v.includes(t.toLowerCase())));

        const hit: LiteHit = {
          kind: facts ? "fact" : "original",
          id,
          title,
          text: excerpt(text, terms),
          citations: JSON.parse(refs),
          sourceIds,
          at: stamp,
        };
        if (facts) {
          hit.factKind = row.fact_kind as LiteFact["fact_kind"];
          hit.basisKind = row.basis_kind as LiteFact["basis_kind"];
          if (row.invalid_at !== null) hit.validUntil = Number(row.invalid_at);
          hit.recordedAt = Number(row.created_at);
          if (row.recorded_until !== null) hit.recordedUntil = Number(row.recorded_until);
        }
        hits.set(hit.kind + ":" + id, {
          hit,
          weight,
          exact: matches.includes(phrase),
          matched: matches.length,
        });
        if (++taken >= Math.max(80, limit * 6)) break;
      }
    }
  }
  return [...hits.values()]
    .sort(
      (a, b) =>
        Number(b.exact) - Number(a.exact) ||
        b.matched - a.matched ||
        Number(a.hit.basisKind === "inferred") - Number(b.hit.basisKind === "inferred") ||
        b.weight - a.weight ||
        Number(a.hit.kind === "original") - Number(b.hit.kind === "original") ||
        b.hit.at - a.hit.at
    )
    .slice(0, limit)
    .map((x) => x.hit);
}
