import type { DatabaseSync } from "node:sqlite";
import type { LiteFacets, LiteSearchHit, LiteSearchIndexStatus } from "@veloom/shared/LoomLite.js";

export const DEFAULT_SEARCH_BATCH_SIZE = 500;

export interface SearchableProductSegment {
  productId: string;
  productKind: NonNullable<LiteSearchHit["productKind"]>;
  productTitle: string;
  text: string;
}

export interface SearchableCardFields {
  title: string;
  summary: string;
  displayText: string;
  hasDeliverables: boolean;
  products: SearchableProductSegment[];
}

export function isIdeographicCodePoint(cp: number): boolean {
  return (
    (cp >= 0x3040 && cp <= 0x9fff) ||
    (cp >= 0xac00 && cp <= 0xd7af) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0x20000 && cp <= 0x2fa1f)
  );
}

export function isAsciiAlnum(cp: number): boolean {
  return (cp >= 48 && cp <= 57) || (cp >= 65 && cp <= 90) || (cp >= 97 && cp <= 122);
}

function isSpaceCodePoint(cp: number): boolean {
  return cp === 32 || cp === 9 || cp === 10 || cp === 13 || cp === 0x3000;
}

/**
 * Collapses whitespace sitting strictly between an ASCII alphanumeric character
 * and a CJK ideograph (e.g. "38 万" <-> "38万", "第 2 期" <-> "第2期") without
 * using any CJK regexes.
 */
export function compactCjkSpaces(input: string): string {
  const chars = [...input];
  if (chars.length < 3) return input;
  const out: string[] = [];
  let i = 0;
  while (i < chars.length) {
    const ch = chars[i]!;
    const cp = ch.codePointAt(0) ?? 0;
    if (isSpaceCodePoint(cp) && out.length > 0) {
      let j = i;
      while (j < chars.length && isSpaceCodePoint(chars[j]!.codePointAt(0) ?? 0)) j++;
      if (j < chars.length) {
        const prevCp = out[out.length - 1]!.codePointAt(0) ?? 0;
        const nextCp = chars[j]!.codePointAt(0) ?? 0;
        const bridgesCjkAndAlnum =
          (isAsciiAlnum(prevCp) && isIdeographicCodePoint(nextCp)) ||
          (isIdeographicCodePoint(prevCp) && isAsciiAlnum(nextCp));
        if (bridgesCjkAndAlnum) {
          i = j;
          continue;
        }
      }
    }
    out.push(ch);
    i++;
  }
  return out.join("");
}

function toTrigramIndexText(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const compact = compactCjkSpaces(trimmed);
  return compact !== trimmed ? `${trimmed}\n${compact}` : trimmed;
}

export function extractShortSearchTokens(parts: readonly string[]): string {
  const tokens = new Set<string>();
  const process = (part: string) => {
    if (!part) return;
    let prevChar = "";
    let prevIdeo = false;
    let asciiRun = "";
    for (const ch of part) {
      const cp = ch.codePointAt(0) ?? 0;
      const ideo = isIdeographicCodePoint(cp);
      if (ideo) {
        if (asciiRun.length >= 1 && asciiRun.length <= 4) {
          const lower = asciiRun.toLowerCase();
          if (asciiRun.length === 2) tokens.add(lower);
          tokens.add(lower + ch);
        }
        asciiRun = "";
        if (prevIdeo) tokens.add(prevChar + ch);
        prevChar = ch;
        prevIdeo = true;
      } else {
        if (isAsciiAlnum(cp)) {
          if (prevIdeo) tokens.add(prevChar + ch.toLowerCase());
          if (asciiRun.length <= 6) asciiRun += ch;
        } else {
          if (asciiRun.length === 2) tokens.add(asciiRun.toLowerCase());
          asciiRun = "";
        }
        prevChar = "";
        prevIdeo = false;
      }
    }
    if (asciiRun.length === 2) tokens.add(asciiRun.toLowerCase());
  };
  for (const part of parts) {
    process(part);
    const compact = compactCjkSpaces(part);
    if (compact !== part) process(compact);
  }
  return [...tokens].join(" ");
}

export function shortQueryToken(term: string): string | null {
  const chars = [...term];
  if (chars.length === 2) {
    const cp0 = chars[0]!.codePointAt(0) ?? 0;
    const cp1 = chars[1]!.codePointAt(0) ?? 0;
    if (isIdeographicCodePoint(cp0) && isIdeographicCodePoint(cp1)) return term;
    if (isAsciiAlnum(cp0) && isAsciiAlnum(cp1)) return term.toLowerCase();
    if (
      (isAsciiAlnum(cp0) && isIdeographicCodePoint(cp1)) ||
      (isIdeographicCodePoint(cp0) && isAsciiAlnum(cp1))
    ) {
      return term.toLowerCase();
    }
  }
  return null;
}

function stripHtmlForSearch(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Extracts strictly displayable fields from a work_cards row for search indexing.
 * Auth metadata, seals, tickets, grants, permits, nonces, workspace paths,
 * hidden initial drafts (`initial_snap_json`), and internal JSON keys are excluded.
 */
export function extractSearchableCardFields(card: {
  title: string;
  prepared_summary: string;
  due_label?: string;
  status_badge?: string;
  facets_json?: string;
}): SearchableCardFields {
  const title = String(card.title || "").trim();
  const summary = String(card.prepared_summary || "").trim();
  const segments: string[] = [];
  const products: SearchableProductSegment[] = [];
  if (card.due_label?.trim()) segments.push(card.due_label.trim());
  if (card.status_badge?.trim()) segments.push(card.status_badge.trim());

  let facets: LiteFacets = {};
  if (card.facets_json) {
    try {
      const parsed = JSON.parse(card.facets_json);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        facets = parsed as LiteFacets;
      }
    } catch {
      facets = {};
    }
  }

  let hasDeliverables = false;

  if (facets.advice) {
    const adviceParts: string[] = [];
    if (facets.advice.summary) adviceParts.push(facets.advice.summary);
    for (const opt of facets.advice.options ?? []) {
      if (opt?.title) adviceParts.push(opt.title);
    }
    for (const step of facets.advice.steps ?? []) {
      if (step) adviceParts.push(step);
    }
    const text = adviceParts.join("\n").trim();
    if (text) {
      segments.push(text);
      products.push({ productId: "advice", productKind: "advice", productTitle: "建议与方案", text });
    }
  }

  for (const table of facets.tables ?? []) {
    if (!table) continue;
    hasDeliverables = true;
    const parts: string[] = [];
    if (table.title) parts.push(table.title);
    if (table.summary) parts.push(table.summary);
    if (table.sourceLabel) parts.push(table.sourceLabel);
    const cols = table.columns ?? [];
    if (cols.length)
      parts.push(
        cols
          .map((c) => c.label)
          .filter(Boolean)
          .join(" ")
      );
    for (const row of table.rows ?? []) {
      if (!row || typeof row !== "object") continue;
      const cells = cols.length
        ? cols.map((c) => (row[c.key] !== undefined && row[c.key] !== null ? String(row[c.key]) : ""))
        : Object.values(row).map((v) => (v !== undefined && v !== null ? String(v) : ""));
      const line = cells.filter(Boolean).join(" ");
      if (line) parts.push(line);
    }
    const text = parts.join("\n").trim();
    if (text) {
      segments.push(text);
      products.push({ productId: table.id, productKind: "table", productTitle: table.title || "表格", text });
    }
  }

  for (const art of facets.artifacts ?? []) {
    if (!art) continue;
    hasDeliverables = true;
    const parts: string[] = [];
    if (art.title) parts.push(art.title);
    if (art.summary) parts.push(art.summary);
    if (art.meta) parts.push(art.meta);
    for (const br of art.branches ?? []) {
      if (br?.title) parts.push(br.title);
    }
    if (art.content) {
      parts.push(art.kind === "html" ? stripHtmlForSearch(art.content) : art.content);
    }
    const text = parts.join("\n").trim();
    if (text) {
      segments.push(text);
      products.push({ productId: art.id, productKind: "artifact", productTitle: art.title || "文稿", text });
    }
  }

  for (const ev of facets.events ?? []) {
    if (!ev) continue;
    hasDeliverables = true;
    const parts: string[] = [];
    if (ev.title) parts.push(ev.title);
    if (ev.location) parts.push(ev.location);
    if (ev.organizer) parts.push(ev.organizer);
    if (ev.sourceLabel) parts.push(ev.sourceLabel);
    for (const attendee of ev.attendees ?? []) {
      if (attendee) parts.push(attendee);
    }
    if (ev.conflict?.title) parts.push(ev.conflict.title);
    if (ev.conflict?.suggestedSlot?.note) parts.push(ev.conflict.suggestedSlot.note);
    const text = parts.join("\n").trim();
    if (text) {
      segments.push(text);
      products.push({ productId: ev.id, productKind: "event", productTitle: ev.title || "日程", text });
    }
  }

  for (const draft of facets.replyDrafts ?? []) {
    if (!draft) continue;
    hasDeliverables = true;
    const parts: string[] = [];
    if (draft.subject) parts.push(draft.subject);
    if (draft.recipient) parts.push(draft.recipient);
    if (draft.bodyText) parts.push(draft.bodyText);
    const text = parts.join("\n").trim();
    if (text) {
      segments.push(text);
      products.push({
        productId: draft.id,
        productKind: "reply_draft",
        productTitle: draft.subject || "回信草稿",
        text,
      });
    }
  }

  for (const plan of facets.filePlans ?? []) {
    if (!plan) continue;
    hasDeliverables = true;
    const parts: string[] = [];
    if (plan.title) parts.push(plan.title);
    if (plan.preview) parts.push(plan.preview);
    if (plan.workbook) {
      if (plan.workbook.source) parts.push(plan.workbook.source);
      if (plan.workbook.destination) parts.push(plan.workbook.destination);
      for (const cell of plan.workbook.cells ?? []) {
        if (cell.label || cell.value) parts.push(`${cell.label} ${cell.value}`.trim());
      }
      for (const total of plan.workbook.totals ?? []) {
        if (total.label) {
          parts.push(`${total.label} ${total.before} ${total.remaining} ${total.moved}`);
        }
      }
    }
    const text = parts.join("\n").trim();
    if (text) {
      segments.push(text);
      products.push({
        productId: plan.id,
        productKind: "file_plan",
        productTitle: plan.title || "文件修订",
        text,
      });
    }
  }

  if (facets.confirm) {
    const parts: string[] = [];
    if (facets.confirm.title) parts.push(facets.confirm.title);
    if (facets.confirm.subtitle) parts.push(facets.confirm.subtitle);
    for (const impact of facets.confirm.impacts ?? []) {
      if (impact.label || impact.value) parts.push(`${impact.label} ${impact.value}`.trim());
    }
    const text = parts.join("\n").trim();
    if (text) {
      segments.push(text);
      products.push({
        productId: facets.confirm.id,
        productKind: "confirm",
        productTitle: facets.confirm.title || "确认事项",
        text,
      });
    }
  }

  return {
    title,
    summary,
    displayText: segments.join("\n").trim(),
    hasDeliverables,
    products,
  };
}

function readMetaInt(db: DatabaseSync, key: string): number | null {
  const row = db.prepare("SELECT value FROM lite_search_meta WHERE key=?").get(key);
  if (!row || typeof row.value !== "string") return null;
  const parsed = Number(row.value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function writeMetaInt(db: DatabaseSync, key: string, value: number): void {
  db.prepare(
    "INSERT INTO lite_search_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value"
  ).run(key, String(Math.max(0, Math.trunc(value))));
}

function indexSingleTurn(db: DatabaseSync, rowId: number): void {
  db.prepare("DELETE FROM turns_fts WHERE rowid=?").run(rowId);
  db.prepare("DELETE FROM turns_short_fts WHERE rowid=?").run(rowId);
  const row = db.prepare("SELECT content_md FROM agent_turns WHERE rowid=?").get(rowId);
  if (!row || typeof row.content_md !== "string") return;
  const indexed = toTrigramIndexText(row.content_md);
  if (indexed) {
    db.prepare("INSERT INTO turns_fts(rowid, content_md) VALUES (?, ?)").run(rowId, indexed);
  }
  const shortTok = extractShortSearchTokens([row.content_md]);
  if (shortTok) {
    db.prepare("INSERT INTO turns_short_fts(rowid, tokens) VALUES (?, ?)").run(rowId, shortTok);
  }
}

function indexSingleCard(db: DatabaseSync, rowId: number): void {
  db.prepare("DELETE FROM cards_fts WHERE rowid=?").run(rowId);
  db.prepare("DELETE FROM cards_short_fts WHERE rowid=?").run(rowId);
  const row = db
    .prepare(
      "SELECT title, prepared_summary, due_label, status_badge, facets_json, card_state FROM work_cards WHERE rowid=?"
    )
    .get(rowId);
  if (!row || row.card_state === "dismissed") return;
  const extracted = extractSearchableCardFields({
    title: String(row.title ?? ""),
    prepared_summary: String(row.prepared_summary ?? ""),
    due_label: String(row.due_label ?? ""),
    status_badge: String(row.status_badge ?? ""),
    facets_json: String(row.facets_json ?? "{}"),
  });
  const titleIdx = toTrigramIndexText(extracted.title);
  const summaryIdx = toTrigramIndexText(extracted.summary);
  const displayIdx = toTrigramIndexText(extracted.displayText);
  if (titleIdx || summaryIdx || displayIdx) {
    db.prepare("INSERT INTO cards_fts(rowid, title, summary, display_text) VALUES (?, ?, ?, ?)").run(
      rowId,
      titleIdx,
      summaryIdx,
      displayIdx
    );
  }
  const shortTok = extractShortSearchTokens([extracted.title, extracted.summary, extracted.displayText]);
  if (shortTok) {
    db.prepare("INSERT INTO cards_short_fts(rowid, tokens) VALUES (?, ?)").run(rowId, shortTok);
  }
}

export function getTurnCardSearchIndexStatus(db: DatabaseSync): LiteSearchIndexStatus {
  const totalTurns = Number(db.prepare("SELECT count(*) AS n FROM agent_turns").get()?.n ?? 0);
  const totalCards = Number(
    db.prepare("SELECT count(*) AS n FROM work_cards WHERE card_state <> 'dismissed'").get()?.n ?? 0
  );
  const pendingDirty = Number(db.prepare("SELECT count(*) AS n FROM lite_search_dirty").get()?.n ?? 0);
  const turnsMig = readMetaInt(db, "turns_migrated_rowid") ?? 0;
  const turnsTarget = readMetaInt(db, "turns_target_rowid") ?? 0;
  const cardsMig = readMetaInt(db, "cards_migrated_rowid") ?? 0;
  const cardsTarget = readMetaInt(db, "cards_target_rowid") ?? 0;
  const turnsRemaining =
    turnsMig < turnsTarget
      ? Number(
          db
            .prepare("SELECT count(*) AS n FROM agent_turns WHERE rowid > ? AND rowid <= ?")
            .get(turnsMig, turnsTarget)?.n ?? 0
        )
      : 0;
  const cardsRemaining =
    cardsMig < cardsTarget
      ? Number(
          db
            .prepare(
              "SELECT count(*) AS n FROM work_cards WHERE card_state <> 'dismissed' AND rowid > ? AND rowid <= ?"
            )
            .get(cardsMig, cardsTarget)?.n ?? 0
        )
      : 0;
  const complete = turnsRemaining === 0 && cardsRemaining === 0 && pendingDirty === 0;
  return {
    complete,
    indexedTurns: Math.max(0, totalTurns - turnsRemaining),
    totalTurns,
    indexedCards: Math.max(0, totalCards - cardsRemaining),
    totalCards,
    pendingDirty,
  };
}

export function initTurnCardSearchIndex(
  db: DatabaseSync,
  hadExistingFts: boolean,
  initialBatchSize = DEFAULT_SEARCH_BATCH_SIZE
): LiteSearchIndexStatus {
  db.exec(`
    INSERT INTO turns_fts(turns_fts, rank) VALUES('secure-delete', 1);
    INSERT INTO cards_fts(cards_fts, rank) VALUES('secure-delete', 1);
    INSERT INTO turns_short_fts(turns_short_fts, rank) VALUES('secure-delete', 1);
    INSERT INTO cards_short_fts(cards_short_fts, rank) VALUES('secure-delete', 1);
  `);
  const hasMeta = readMetaInt(db, "turns_target_rowid") !== null;
  if (!hadExistingFts || !hasMeta) {
    const maxTurn = Number(db.prepare("SELECT coalesce(max(rowid), 0) AS m FROM agent_turns").get()?.m ?? 0);
    const maxCard = Number(db.prepare("SELECT coalesce(max(rowid), 0) AS m FROM work_cards").get()?.m ?? 0);
    writeMetaInt(db, "turns_migrated_rowid", 0);
    writeMetaInt(db, "turns_target_rowid", maxTurn);
    writeMetaInt(db, "cards_migrated_rowid", 0);
    writeMetaInt(db, "cards_target_rowid", maxCard);
  }
  return syncTurnCardSearchIndex(db, { batchSize: initialBatchSize });
}

export function syncTurnCardSearchIndex(
  db: DatabaseSync,
  options?: { batchSize?: number }
): LiteSearchIndexStatus {
  const budget = Math.max(0, Math.trunc(options?.batchSize ?? DEFAULT_SEARCH_BATCH_SIZE));
  if (budget === 0) return getTurnCardSearchIndexStatus(db);

  let remaining = budget;
  db.exec("SAVEPOINT lite_turn_search_sync");
  try {
    const clearDirty = db.prepare("DELETE FROM lite_search_dirty WHERE kind=? AND row_id=?");

    const dirtyRows = db
      .prepare("SELECT kind, row_id FROM lite_search_dirty ORDER BY row_id ASC LIMIT ?")
      .all(remaining) as Array<{ kind: "turn" | "card"; row_id: number }>;
    for (const item of dirtyRows) {
      if (item.kind === "turn") indexSingleTurn(db, item.row_id);
      else indexSingleCard(db, item.row_id);
      clearDirty.run(item.kind, item.row_id);
      remaining -= 1;
    }

    if (remaining > 0) {
      let turnsMig = readMetaInt(db, "turns_migrated_rowid") ?? 0;
      const turnsTarget = readMetaInt(db, "turns_target_rowid") ?? 0;
      if (turnsMig < turnsTarget) {
        const rows = db
          .prepare(
            "SELECT rowid AS id FROM agent_turns WHERE rowid > ? AND rowid <= ? ORDER BY rowid ASC LIMIT ?"
          )
          .all(turnsMig, turnsTarget, remaining) as Array<{ id: number }>;
        for (const r of rows) {
          indexSingleTurn(db, r.id);
          clearDirty.run("turn", r.id);
          turnsMig = r.id;
          remaining -= 1;
        }
        writeMetaInt(db, "turns_migrated_rowid", rows.length === 0 ? turnsTarget : turnsMig);
      }
    }

    if (remaining > 0) {
      let cardsMig = readMetaInt(db, "cards_migrated_rowid") ?? 0;
      const cardsTarget = readMetaInt(db, "cards_target_rowid") ?? 0;
      if (cardsMig < cardsTarget) {
        const rows = db
          .prepare(
            "SELECT rowid AS id FROM work_cards WHERE rowid > ? AND rowid <= ? ORDER BY rowid ASC LIMIT ?"
          )
          .all(cardsMig, cardsTarget, remaining) as Array<{ id: number }>;
        for (const r of rows) {
          indexSingleCard(db, r.id);
          clearDirty.run("card", r.id);
          cardsMig = r.id;
          remaining -= 1;
        }
        writeMetaInt(db, "cards_migrated_rowid", rows.length === 0 ? cardsTarget : cardsMig);
      }
    }

    db.exec("RELEASE lite_turn_search_sync");
  } catch (err) {
    db.exec("ROLLBACK TO lite_turn_search_sync; RELEASE lite_turn_search_sync");
    throw err;
  }
  return getTurnCardSearchIndexStatus(db);
}

export function rebuildTurnCardSearchIndex(db: DatabaseSync): LiteSearchIndexStatus {
  db.exec("SAVEPOINT lite_turn_search_rebuild");
  try {
    db.exec(`
      DELETE FROM turns_fts;
      DELETE FROM cards_fts;
      DELETE FROM turns_short_fts;
      DELETE FROM cards_short_fts;
      DELETE FROM lite_search_dirty;
      INSERT INTO turns_fts(turns_fts, rank) VALUES('secure-delete', 1);
      INSERT INTO cards_fts(cards_fts, rank) VALUES('secure-delete', 1);
      INSERT INTO turns_short_fts(turns_short_fts, rank) VALUES('secure-delete', 1);
      INSERT INTO cards_short_fts(cards_short_fts, rank) VALUES('secure-delete', 1);
    `);
    const maxTurn = Number(db.prepare("SELECT coalesce(max(rowid), 0) AS m FROM agent_turns").get()?.m ?? 0);
    const maxCard = Number(db.prepare("SELECT coalesce(max(rowid), 0) AS m FROM work_cards").get()?.m ?? 0);
    for (const r of db
      .prepare("SELECT rowid AS id FROM agent_turns ORDER BY rowid ASC")
      .iterate() as Iterable<{
      id: number;
    }>) {
      indexSingleTurn(db, r.id);
    }
    for (const r of db
      .prepare("SELECT rowid AS id FROM work_cards ORDER BY rowid ASC")
      .iterate() as Iterable<{
      id: number;
    }>) {
      indexSingleCard(db, r.id);
    }
    writeMetaInt(db, "turns_migrated_rowid", maxTurn);
    writeMetaInt(db, "turns_target_rowid", maxTurn);
    writeMetaInt(db, "cards_migrated_rowid", maxCard);
    writeMetaInt(db, "cards_target_rowid", maxCard);
    for (const table of ["turns_fts", "cards_fts", "turns_short_fts", "cards_short_fts"]) {
      db.exec(`INSERT INTO ${table}(${table}, rank) VALUES('integrity-check', 1)`);
    }
    db.exec("RELEASE lite_turn_search_rebuild");
  } catch (err) {
    db.exec("ROLLBACK TO lite_turn_search_rebuild; RELEASE lite_turn_search_rebuild");
    throw err;
  }
  return getTurnCardSearchIndexStatus(db);
}
