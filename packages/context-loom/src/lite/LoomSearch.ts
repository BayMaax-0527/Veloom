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
const MAX_FALLBACK_SCAN_ROWS = 2500;
const shortFtsVersion = new WeakMap<DatabaseSync, number>();

function isIdeographicCodePoint(cp: number): boolean {
  return (
    (cp >= 0x3040 && cp <= 0x9fff) ||
    (cp >= 0xac00 && cp <= 0xd7af) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0x20000 && cp <= 0x2fa1f)
  );
}

function isAsciiAlnum(cp: number): boolean {
  return (cp >= 48 && cp <= 57) || (cp >= 65 && cp <= 90) || (cp >= 97 && cp <= 122);
}

function extractShortTokens(parts: readonly string[]): string {
  const tokens = new Set<string>();
  for (const part of parts) {
    if (!part) continue;
    let prevChar = "";
    let prevIdeo = false;
    let asciiRun = "";
    for (const ch of part) {
      const cp = ch.codePointAt(0) ?? 0;
      const ideo = isIdeographicCodePoint(cp);
      if (ideo) {
        if (asciiRun.length === 2) tokens.add(asciiRun.toLowerCase());
        asciiRun = "";
        if (prevIdeo) tokens.add(prevChar + ch);
        prevChar = ch;
        prevIdeo = true;
      } else {
        prevChar = "";
        prevIdeo = false;
        if (isAsciiAlnum(cp)) {
          if (asciiRun.length <= 2) asciiRun += ch;
        } else {
          if (asciiRun.length === 2) tokens.add(asciiRun.toLowerCase());
          asciiRun = "";
        }
      }
    }
    if (asciiRun.length === 2) tokens.add(asciiRun.toLowerCase());
  }
  return [...tokens].join(" ");
}

function twoCharQueryToken(term: string): string | null {
  const chars = [...term];
  if (chars.length !== 2) return null;
  const cp0 = chars[0]!.codePointAt(0) ?? 0;
  const cp1 = chars[1]!.codePointAt(0) ?? 0;
  if (isIdeographicCodePoint(cp0) && isIdeographicCodePoint(cp1)) return term;
  if (isAsciiAlnum(cp0) && isAsciiAlnum(cp1)) return term.toLowerCase();
  return null;
}

// Keep the short-token index temporary. Index newly ingested rows in their
// transaction, and defer the cost of tokenizing existing data until first use.
export function prepareShortFts(db: DatabaseSync): boolean {
  try {
    // TEMP triggers see this connection only. Rebuild after an external commit.
    const version = Number(db.prepare("PRAGMA main.data_version").get()?.data_version);
    if (version === shortFtsVersion.get(db)) return true;
    const nested = db.isTransaction;
    if (!shortFtsVersion.has(db)) {
      db.function("veloom_short_tokens", { deterministic: true, directOnly: true }, (title, actor, body) =>
        extractShortTokens([String(title), String(actor), String(body)])
      );
    }
    db.exec("SAVEPOINT lite_bi_setup");
    try {
      db.exec(`
        CREATE TEMP TABLE IF NOT EXISTS lite_bi_dirty (
          kind   INTEGER NOT NULL,
          row_id INTEGER NOT NULL,
          PRIMARY KEY (kind, row_id)
        ) WITHOUT ROWID;
        CREATE VIRTUAL TABLE IF NOT EXISTS temp.originals_bi_fts USING fts5(tokens, tokenize='unicode61');
        CREATE VIRTUAL TABLE IF NOT EXISTS temp.facts_bi_fts USING fts5(tokens, tokenize='unicode61');
        INSERT INTO temp.originals_bi_fts(originals_bi_fts, rank) VALUES('secure-delete', 1);
        INSERT INTO temp.facts_bi_fts(facts_bi_fts, rank) VALUES('secure-delete', 1);
        CREATE TEMP TRIGGER IF NOT EXISTS originals_bi_ai AFTER INSERT ON main.originals BEGIN
          INSERT OR REPLACE INTO originals_bi_fts(rowid, tokens)
            SELECT new.rowid, veloom_short_tokens(new.title,new.actor_name,new.raw_text)
            WHERE new.active=1 AND new.external_object<>'' AND new.origin_class<>'system';
        END;
        CREATE TEMP TRIGGER IF NOT EXISTS originals_bi_au AFTER UPDATE OF title, actor_name, raw_text, active, external_object, origin_class ON main.originals BEGIN
          DELETE FROM originals_bi_fts WHERE rowid = old.rowid;
          INSERT OR IGNORE INTO lite_bi_dirty(kind, row_id) VALUES (0, new.rowid);
        END;
        CREATE TEMP TRIGGER IF NOT EXISTS originals_bi_ad AFTER DELETE ON main.originals BEGIN
          DELETE FROM originals_bi_fts WHERE rowid = old.rowid;
          DELETE FROM lite_bi_dirty WHERE kind = 0 AND row_id = old.rowid;
        END;
        CREATE TEMP TRIGGER IF NOT EXISTS facts_bi_ai AFTER INSERT ON main.narrative_facts BEGIN
          INSERT OR REPLACE INTO facts_bi_fts(rowid, tokens)
            VALUES (new.rowid, veloom_short_tokens(new.topic_key,new.tags_text,new.narrative));
        END;
        CREATE TEMP TRIGGER IF NOT EXISTS facts_bi_au AFTER UPDATE OF topic_key, tags_text, narrative ON main.narrative_facts BEGIN
          DELETE FROM facts_bi_fts WHERE rowid = old.rowid;
          INSERT OR IGNORE INTO lite_bi_dirty(kind, row_id) VALUES (1, new.rowid);
        END;
        CREATE TEMP TRIGGER IF NOT EXISTS facts_bi_ad AFTER DELETE ON main.narrative_facts BEGIN
          DELETE FROM facts_bi_fts WHERE rowid = old.rowid;
          DELETE FROM lite_bi_dirty WHERE kind = 1 AND row_id = old.rowid;
        END;
        DELETE FROM temp.originals_bi_fts;
        DELETE FROM temp.facts_bi_fts;
        DELETE FROM temp.lite_bi_dirty;
        INSERT INTO temp.lite_bi_dirty(kind, row_id)
          SELECT 0, rowid FROM main.originals WHERE active = 1 AND external_object <> '' AND origin_class <> 'system';
        INSERT INTO temp.lite_bi_dirty(kind, row_id)
          SELECT 1, rowid FROM main.narrative_facts;
      `);
      db.exec("RELEASE lite_bi_setup");
      if (!nested) shortFtsVersion.set(db, version);
    } catch (err) {
      db.exec("ROLLBACK TO lite_bi_setup; RELEASE lite_bi_setup");
      throw err;
    }
    return true;
  } catch {
    return false;
  }
}

function ensureShortFts(db: DatabaseSync) {
  if (!prepareShortFts(db)) return false;
  try {
    if (!db.prepare("SELECT 1 FROM temp.lite_bi_dirty LIMIT 1").get()) return true;
    // Update and delete triggers have already removed obsolete terms. Build both
    // posting lists in SQL so that one pending row does not require four JS/SQLite
    // round trips. Keep the dirty set intact if either index cannot be updated.
    db.exec("SAVEPOINT lite_bi_sync");
    try {
      db.exec(`
        INSERT OR REPLACE INTO temp.originals_bi_fts(rowid, tokens)
          SELECT r.rowid, veloom_short_tokens(r.title, r.actor_name, r.raw_text)
          FROM temp.lite_bi_dirty d JOIN main.originals r ON r.rowid=d.row_id
          WHERE d.kind=0 AND r.active=1 AND r.external_object<>'' AND r.origin_class<>'system';
        INSERT OR REPLACE INTO temp.facts_bi_fts(rowid, tokens)
          SELECT r.rowid, veloom_short_tokens(r.topic_key, r.tags_text, r.narrative)
          FROM temp.lite_bi_dirty d JOIN main.narrative_facts r ON r.rowid=d.row_id
          WHERE d.kind=1;
        DELETE FROM temp.lite_bi_dirty;
        RELEASE lite_bi_sync;
      `);
    } catch (err) {
      db.exec("ROLLBACK TO lite_bi_sync; RELEASE lite_bi_sync");
      throw err;
    }
    return true;
  } catch {
    return false;
  }
}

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
  if ([...phrase].length >= 4)
    for (const { segment, isWordLike } of wordSegments.segment(phrase)) {
      if (isWordLike && [...segment].length >= 2 && !terms.includes(segment)) terms.push(segment);
      if (terms.length >= 10) break;
    }
  const visible = visibility(db, scope);
  const hits = new Map<string, { hit: LiteHit; weight: number; exact: boolean; matched: number }>();
  const canUseBi = !scope.history && terms.some((t) => twoCharQueryToken(t) !== null) && ensureShortFts(db);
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
    const biFts = facts ? "facts_bi_fts" : "originals_bi_fts";
    for (const mode of ["trigram", "bigram", "scan"] as const) {
      const words = terms.filter((t) => {
        const len = [...t].length;
        if (mode === "trigram") return len >= 3;
        const bi = twoCharQueryToken(t);
        return mode === "bigram" ? canUseBi && bi !== null : len < 3 && (!canUseBi || bi === null);
      });
      if (!words.length) continue;
      const join =
        mode === "trigram"
          ? "JOIN " + fts + " ON " + fts + ".rowid=r.rowid"
          : mode === "bigram"
            ? "JOIN temp." + biFts + " ON " + biFts + ".rowid=r.rowid"
            : "";
      const instrCond = words
        .map(() => fields.map((f) => "instr(lower(r." + f + "),lower(?))>0").join(" OR "))
        .join(" OR ");
      const cond =
        mode === "trigram"
          ? fts + " MATCH ?"
          : mode === "bigram"
            ? biFts + " MATCH ? AND (" + instrCond + ")"
            : instrCond;
      const params: SQLInputValue[] =
        mode === "trigram"
          ? [words.map((w) => '"' + w.replaceAll('"', '""') + '"').join(" OR ")]
          : mode === "bigram"
            ? [
                words.map((w) => '"' + twoCharQueryToken(w)!.replaceAll('"', '""') + '"').join(" OR "),
                ...words.flatMap((w) => fields.map(() => w)),
              ]
            : words.flatMap((w) => fields.map(() => w));
      const order =
        (facts ? "(r.fact_kind IN ('constraint','decision','preference')) DESC, " : "") +
        (mode === "trigram" ? "rank" : facts ? "r.created_at DESC" : "r.occurred_at DESC");
      const sql =
        mode === "scan"
          ? "SELECT r.* FROM (SELECT * FROM " +
            table +
            " r WHERE " +
            where.join(" AND ") +
            " ORDER BY " +
            (facts ? "r.created_at DESC" : "r.occurred_at DESC") +
            " LIMIT " +
            MAX_FALLBACK_SCAN_ROWS +
            ") r WHERE (" +
            cond +
            ") ORDER BY " +
            order
          : "SELECT r.* FROM " +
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
