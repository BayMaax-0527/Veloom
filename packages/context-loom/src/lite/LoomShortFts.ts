import type { DatabaseSync } from "node:sqlite";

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

export function twoCharQueryToken(term: string): string | null {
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
      // Dropping our connection-local FTS trees avoids thousands of secure-delete
      // updates when a different writer advances SQLite's data_version.
      if (shortFtsVersion.has(db))
        db.exec("DROP TABLE IF EXISTS temp.originals_bi_fts; DROP TABLE IF EXISTS temp.facts_bi_fts;");
      db.exec(`
        CREATE TEMP TABLE IF NOT EXISTS lite_bi_covered(token TEXT PRIMARY KEY) WITHOUT ROWID;
        DELETE FROM temp.lite_bi_covered;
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
          DELETE FROM lite_bi_dirty WHERE kind = 0 AND row_id = old.rowid;
          DELETE FROM lite_bi_dirty WHERE kind = 0 AND row_id = new.rowid;
          INSERT OR REPLACE INTO originals_bi_fts(rowid, tokens)
            SELECT new.rowid, veloom_short_tokens(new.title, new.actor_name, new.raw_text)
            WHERE new.active = 1 AND new.external_object <> '' AND new.origin_class <> 'system';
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
          DELETE FROM lite_bi_dirty WHERE kind = 1 AND row_id = old.rowid;
          DELETE FROM lite_bi_dirty WHERE kind = 1 AND row_id = new.rowid;
          INSERT OR REPLACE INTO facts_bi_fts(rowid, tokens)
            VALUES (new.rowid, veloom_short_tokens(new.topic_key, new.tags_text, new.narrative));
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

export function ensureShortFts(db: DatabaseSync, terms: readonly string[]): boolean {
  if (!prepareShortFts(db)) return false;
  try {
    if (!db.prepare("SELECT 1 FROM temp.lite_bi_dirty LIMIT 1").get()) return true;
    // New rows already enter the FTS via triggers. For old rows, tokenize
    // only candidates for the requested bigram, once per version. Keep the
    // coverage set transactional, including during nested/rolled-back writes.
    const covered = db.prepare("SELECT 1 FROM temp.lite_bi_covered WHERE token=?");
    const tokens = [...new Set(terms.map(twoCharQueryToken))].filter(
      (t): t is string => !!t && !covered.get(t)
    );
    if (!tokens.length) return true;
    db.exec("SAVEPOINT lite_bi_sync");
    try {
      for (const token of tokens) {
        const ascii = /^[a-z0-9]{2}$/.test(token);
        for (const kind of [0, 1]) {
          const [src, dst, fields] = kind
            ? (["narrative_facts", "facts_bi_fts", ["topic_key", "tags_text", "narrative"]] as const)
            : (["originals", "originals_bi_fts", ["title", "actor_name", "raw_text"]] as const);
          const values = fields.map((f) => "r." + f);
          const match = values.map((v) => "instr(" + (ascii ? "lower(" + v + ")" : v) + ",?)>0").join(" OR ");
          db.prepare(`INSERT OR REPLACE INTO temp.${dst}(rowid,tokens)
          SELECT r.rowid,veloom_short_tokens(${values.join(",")})
          FROM temp.lite_bi_dirty d CROSS JOIN main.${src} r ON r.rowid=d.row_id
          WHERE d.kind=? AND (${match}) ${kind ? "" : "AND r.active=1 AND r.external_object<>'' AND r.origin_class<>'system'"}`).run(
            kind,
            token,
            token,
            token
          );
          db.prepare(
            `DELETE FROM temp.lite_bi_dirty WHERE kind=? AND row_id IN (SELECT rowid FROM temp.${dst})`
          ).run(kind);
        }
        db.prepare("INSERT INTO temp.lite_bi_covered VALUES(?)").run(token);
      }
      db.exec("RELEASE lite_bi_sync");
    } catch (err) {
      db.exec("ROLLBACK TO lite_bi_sync; RELEASE lite_bi_sync");
      throw err;
    }
    return true;
  } catch {
    return false;
  }
}
