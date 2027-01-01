import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { privateText, safeCaption } from "@veloom/shared/LibraryAccess.js";
import type {
  LiteDomain,
  LiteSearchCursor,
  LiteSearchHit,
  LiteSearchResult,
  LiteView,
} from "@veloom/shared/LoomLite.js";
import { searchLoom } from "./LoomSearch.js";
import {
  compactCjkSpaces,
  DEFAULT_SEARCH_BATCH_SIZE,
  extractSearchableCardFields,
  getTurnCardSearchIndexStatus,
  initTurnCardSearchIndex,
  rebuildTurnCardSearchIndex,
  type SearchableCardFields,
  type SearchableProductSegment,
  shortQueryToken,
  syncTurnCardSearchIndex,
} from "./LoomTurnSearchIndex.js";
import { hydrateLiteViewFromTurnRows, type RawTurnRow } from "./LoomView.js";
import { type Card, permitted } from "./LoomWork.js";

export {
  compactCjkSpaces,
  extractSearchableCardFields,
  getTurnCardSearchIndexStatus,
  initTurnCardSearchIndex,
  rebuildTurnCardSearchIndex,
  type SearchableCardFields,
  type SearchableProductSegment,
  syncTurnCardSearchIndex,
};

const MAX_FALLBACK_SCAN_ROWS = 4000;
const wordSegments = new Intl.Segmenter("zh-CN", { granularity: "word" });

export interface LiteTurnSearchQuery {
  query?: string;
  domain?: LiteDomain | "all";
  date?: string;
  deliverablesOnly?: boolean;
  includeFacts?: boolean;
  includeOrphanCards?: boolean;
  limit?: number;
  cursor?: LiteSearchCursor;
  migrationBatchSize?: number;
  maskSensitive?: boolean;
}

interface ParsedQuery {
  raw: string;
  compact: string;
  requiredTerms: string[];
  trigramTerms: string[];
  shortTerms: string[];
}

function parseQuery(rawInput: string): ParsedQuery | null {
  const raw = rawInput.trim().slice(0, 256);
  if (!raw || raw.includes("\u0000")) return null;
  const compact = compactCjkSpaces(raw);
  const requiredTerms = compact.split(/\s+/).filter(Boolean);
  const allTerms = new Set<string>(requiredTerms.length === 1 ? [compact, ...requiredTerms] : requiredTerms);
  if ([...compact].length >= 4) {
    for (const { segment, isWordLike } of wordSegments.segment(compact)) {
      if (isWordLike && [...segment].length >= 2) allTerms.add(segment);
      if (allTerms.size >= 12) break;
    }
  }
  const trigramTerms: string[] = [];
  const shortTerms: string[] = [];
  for (const term of allTerms) {
    const len = [...term].length;
    if (len >= 3) {
      trigramTerms.push(term);
    } else {
      const st = shortQueryToken(term);
      if (st) shortTerms.push(st);
    }
  }
  return { raw, compact, requiredTerms, trigramTerms, shortTerms };
}

function textMatchesQuery(haystack: string, q: ParsedQuery): boolean {
  if (!haystack) return false;
  const lower = haystack.toLowerCase();
  const compactLower = compactCjkSpaces(lower);
  if (lower.includes(q.raw.toLowerCase()) || compactLower.includes(q.compact.toLowerCase())) {
    return true;
  }
  return q.requiredTerms.every((term) => {
    const t = term.toLowerCase();
    return lower.includes(t) || compactLower.includes(t);
  });
}

function buildSnippet(text: string, q: ParsedQuery | null, maskSensitive: boolean): string | undefined {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return undefined;
  if (maskSensitive && privateText(text)) return "可能含敏感信息";
  if (!q) return clean.length > 120 ? `${clean.slice(0, 120)}…` : clean;
  const lower = clean.toLowerCase();
  const compactLower = compactCjkSpaces(lower);
  const probes = [
    q.raw.toLowerCase(),
    q.compact.toLowerCase(),
    ...q.requiredTerms.map((t) => t.toLowerCase()),
  ];
  let at = -1;
  for (const p of probes) {
    if (!p) continue;
    const idx = lower.indexOf(p);
    if (idx >= 0) {
      at = idx;
      break;
    }
  }
  if (at < 0) {
    const cIdx = compactLower.indexOf(q.compact.toLowerCase());
    if (cIdx >= 0) {
      const compactClean = compactCjkSpaces(clean);
      const start = Math.max(0, cIdx - 28);
      const body = compactClean.slice(start, start + 120).trim();
      return (start ? "…" : "") + body + (compactClean.length > start + 120 ? "…" : "");
    }
    return clean.length > 120 ? `${clean.slice(0, 120)}…` : clean;
  }
  const start = Math.max(0, at - 28);
  const body = clean.slice(start, start + 120).trim();
  return (start ? "…" : "") + body + (clean.length > start + 120 ? "…" : "");
}

function localDayRange(dateStr?: string): { start: number; end: number } | null {
  if (!dateStr) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr.trim());
  if (!match) return null;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  const startDate = new Date(y, m - 1, d, 0, 0, 0, 0);
  if (
    Number.isNaN(startDate.getTime()) ||
    startDate.getFullYear() !== y ||
    startDate.getMonth() !== m - 1 ||
    startDate.getDate() !== d
  ) {
    return null;
  }
  const endDate = new Date(y, m - 1, d + 1, 0, 0, 0, 0);
  return { start: startDate.getTime(), end: endDate.getTime() - 1 };
}

function ftsQuote(term: string): string {
  return `"${term.replaceAll('"', '""')}"`;
}

function compareHits(a: { hit: LiteSearchHit }, b: { hit: LiteSearchHit }): number {
  if (b.hit.createdAt !== a.hit.createdAt) return b.hit.createdAt - a.hit.createdAt;
  return b.hit.id.localeCompare(a.hit.id);
}

function passesCursor(hit: LiteSearchHit, cursor?: LiteSearchCursor): boolean {
  if (!cursor) return true;
  if (hit.createdAt < cursor.createdAt) return true;
  if (hit.createdAt > cursor.createdAt) return false;
  return hit.id.localeCompare(cursor.id) < 0;
}

type TurnSearchRow = {
  turn_id: string;
  domain: LiteDomain;
  role: string;
  content_md: string;
  citations_json: string;
  created_at: number;
};

export function searchLoomHistory(db: DatabaseSync, options: LiteTurnSearchQuery): LiteSearchResult {
  const indexing = syncTurnCardSearchIndex(db, {
    batchSize: options.migrationBatchSize ?? DEFAULT_SEARCH_BATCH_SIZE,
  });
  const limit = Math.max(1, Math.min(100, Math.trunc(options.limit ?? 20)));
  const parsed = options.query ? parseQuery(options.query) : null;
  const dayRange = localDayRange(options.date);
  const domainFilter = options.domain && options.domain !== "all" ? options.domain : undefined;
  const maskSensitive = options.maskSensitive !== false;
  const deliverablesOnly = Boolean(options.deliverablesOnly);
  const includeOrphanCards = options.includeOrphanCards ?? false;
  const includeFacts = Boolean(options.includeFacts) && !deliverablesOnly;

  const hitMap = new Map<string, { hit: LiteSearchHit }>();

  const registerHit = (hit: LiteSearchHit) => {
    if (!passesCursor(hit, options.cursor)) return;
    const existing = hitMap.get(hit.id);
    if (!existing) {
      hitMap.set(hit.id, { hit });
      return;
    }
    const merged: LiteSearchHit = {
      ...existing.hit,
      cardId: existing.hit.cardId ?? hit.cardId,
      workId: existing.hit.workId ?? hit.workId,
      productId: existing.hit.productId ?? hit.productId,
      productKind: existing.hit.productKind ?? hit.productKind,
      productTitle: existing.hit.productTitle ?? hit.productTitle,
      statusBadge: existing.hit.statusBadge ?? hit.statusBadge,
      cardState: existing.hit.cardState ?? hit.cardState,
      hasDeliverables: existing.hit.hasDeliverables || hit.hasDeliverables,
      snippet: hit.productId && !existing.hit.productId ? hit.snippet : (existing.hit.snippet ?? hit.snippet),
    };
    hitMap.set(hit.id, { hit: merged });
  };

  // 1. Search work_cards (title, summary, tables, artifacts, events, drafts, filePlans, advice)
  const cardWhere: string[] = ["c.card_state <> 'dismissed'"];
  const cardBound: SQLInputValue[] = [];
  if (!includeOrphanCards) {
    cardWhere.push("c.card_state <> 'prepared'");
  }
  if (domainFilter) {
    cardWhere.push("c.domain = ?");
    cardBound.push(domainFilter);
  }
  if (dayRange) {
    cardWhere.push("coalesce(t.created_at, c.updated_at) BETWEEN ? AND ?");
    cardBound.push(dayRange.start, dayRange.end);
  }
  if (options.cursor) {
    cardWhere.push(
      "(coalesce(t.created_at, c.updated_at) < ? OR (coalesce(t.created_at, c.updated_at) = ? AND (CASE WHEN t.turn_id IS NOT NULL THEN 'loom2:turn:' || t.turn_id ELSE 'loom2:card:' || c.card_id END) < ?))"
    );
    cardBound.push(options.cursor.createdAt, options.cursor.createdAt, options.cursor.id);
  }

  const candidateCards = new Map<string, Card & { turn_created_at?: number | null }>();
  const collectCardRows = (sql: string, params: SQLInputValue[]) => {
    let taken = 0;
    for (const row of db.prepare(sql).iterate(...params) as Iterable<
      Card & { turn_created_at?: number | null }
    >) {
      if (!candidateCards.has(row.card_id)) {
        candidateCards.set(row.card_id, row);
        taken += 1;
        if (taken >= Math.max(120, limit * 8)) break;
      }
    }
  };

  if (parsed) {
    if (parsed.trigramTerms.length > 0) {
      const matchExpr = parsed.trigramTerms.map(ftsQuote).join(" OR ");
      collectCardRows(
        `SELECT c.*, t.created_at AS turn_created_at
         FROM cards_fts f
         JOIN work_cards c ON c.rowid = f.rowid
         LEFT JOIN agent_turns t ON t.turn_id = c.turn_id
         WHERE ${cardWhere.join(" AND ")} AND cards_fts MATCH ?
         ORDER BY coalesce(t.created_at, c.updated_at) DESC, c.rowid DESC`,
        [...cardBound, matchExpr]
      );
    }
    if (parsed.shortTerms.length > 0) {
      const matchExpr = parsed.shortTerms.map(ftsQuote).join(" OR ");
      collectCardRows(
        `SELECT c.*, t.created_at AS turn_created_at
         FROM cards_short_fts f
         JOIN work_cards c ON c.rowid = f.rowid
         LEFT JOIN agent_turns t ON t.turn_id = c.turn_id
         WHERE ${cardWhere.join(" AND ")} AND cards_short_fts MATCH ?
         ORDER BY coalesce(t.created_at, c.updated_at) DESC, c.rowid DESC`,
        [...cardBound, matchExpr]
      );
    }
    const needsCardFallback =
      (parsed.trigramTerms.length === 0 && parsed.shortTerms.length === 0) ||
      parsed.requiredTerms.some((t) => [...t].length < 3 && !shortQueryToken(t));
    if (needsCardFallback) {
      collectCardRows(
        `SELECT c.*, t.created_at AS turn_created_at
         FROM work_cards c
         LEFT JOIN agent_turns t ON t.turn_id = c.turn_id
         WHERE ${cardWhere.join(" AND ")}
         ORDER BY coalesce(t.created_at, c.updated_at) DESC, c.rowid DESC
         LIMIT ${MAX_FALLBACK_SCAN_ROWS}`,
        cardBound
      );
    }
  } else {
    collectCardRows(
      `SELECT c.*, t.created_at AS turn_created_at
       FROM work_cards c
       LEFT JOIN agent_turns t ON t.turn_id = c.turn_id
       WHERE ${cardWhere.join(" AND ")}
       ORDER BY coalesce(t.created_at, c.updated_at) DESC, c.rowid DESC
       LIMIT ?`,
      [...cardBound, Math.max(80, limit * 4)]
    );
  }

  const readTurnById = db.prepare(
    "SELECT turn_id, domain, role, content_md, citations_json, created_at FROM agent_turns WHERE turn_id=?"
  );

  for (const card of candidateCards.values()) {
    // Check permission BEFORE generating title, snippet, or counts.
    if (card.citations_json !== "[]" && !permitted(db, card, false)) continue;
    const fields = extractSearchableCardFields(card);
    if (deliverablesOnly && !fields.hasDeliverables) continue;

    let matchedProduct: SearchableProductSegment | undefined;
    if (parsed) {
      matchedProduct = fields.products.find((p) => textMatchesQuery(p.text, parsed));
      const fullHaystack = [fields.title, fields.summary, fields.displayText].filter(Boolean).join("\n");
      if (!matchedProduct && !textMatchesQuery(fullHaystack, parsed)) continue;
    }

    const domainLabel = card.domain === "personal" ? "个人" : "工作";
    const linkedTurn = card.turn_id
      ? (readTurnById.get(card.turn_id) as TurnSearchRow | undefined)
      : undefined;
    const turnAllowed = linkedTurn
      ? linkedTurn.citations_json === "[]" || permitted(db, linkedTurn, false)
      : false;

    if (linkedTurn && turnAllowed) {
      const createdAt = Number(linkedTurn.created_at);
      const snippetSource = matchedProduct?.text || fields.summary || linkedTurn.content_md;
      const titleSource =
        fields.title || linkedTurn.content_md.split(/\r?\n/).find((l) => l.trim()) || "脉络动态";
      const subtitleParts = [
        matchedProduct ? `${matchedProduct.productTitle}` : "脉络卡片",
        domainLabel,
        card.status_badge || "",
      ].filter(Boolean);
      registerHit({
        id: `loom2:turn:${linkedTurn.turn_id}`,
        kind: "turn",
        targetId: `turn:${linkedTurn.turn_id}`,
        domain: linkedTurn.domain,
        createdAt,
        title: safeCaption(titleSource.slice(0, 64), "脉络动态"),
        subtitle: subtitleParts.join(" · "),
        snippet: buildSnippet(snippetSource, parsed, maskSensitive),
        turnId: linkedTurn.turn_id,
        cardId: card.card_id,
        workId: card.work_id ?? undefined,
        productId: matchedProduct?.productId,
        productKind: matchedProduct?.productKind,
        productTitle: matchedProduct?.productTitle,
        hasDeliverables: fields.hasDeliverables,
        statusBadge: card.status_badge || undefined,
        cardState: card.card_state,
      });
    } else if (includeOrphanCards && !card.turn_id) {
      const targetId = card.work_id ? card.work_id : `card:${card.card_id}`;
      const snippetSource = matchedProduct?.text || fields.summary || fields.displayText;
      registerHit({
        id: `loom2:card:${card.card_id}`,
        kind: "card",
        targetId,
        domain: card.domain,
        createdAt: Number(card.updated_at),
        title: safeCaption(fields.title, "脉络卡片"),
        subtitle: `脉络卡片 · ${domainLabel}${card.status_badge ? ` · ${card.status_badge}` : ""}`,
        snippet: buildSnippet(snippetSource, parsed, maskSensitive),
        cardId: card.card_id,
        workId: card.work_id ?? undefined,
        productId: matchedProduct?.productId,
        productKind: matchedProduct?.productKind,
        productTitle: matchedProduct?.productTitle,
        hasDeliverables: fields.hasDeliverables,
        statusBadge: card.status_badge || undefined,
        cardState: card.card_state,
      });
    }
  }

  // 2. Search agent_turns body text
  if (!deliverablesOnly) {
    const turnWhere: string[] = [];
    const turnBound: SQLInputValue[] = [];
    if (domainFilter) {
      turnWhere.push("t.domain = ?");
      turnBound.push(domainFilter);
    }
    if (dayRange) {
      turnWhere.push("t.created_at BETWEEN ? AND ?");
      turnBound.push(dayRange.start, dayRange.end);
    }
    if (options.cursor) {
      turnWhere.push("(t.created_at < ? OR (t.created_at = ? AND ('loom2:turn:' || t.turn_id) < ?))");
      turnBound.push(options.cursor.createdAt, options.cursor.createdAt, options.cursor.id);
    }
    const whereClause = turnWhere.length ? `WHERE ${turnWhere.join(" AND ")}` : "";
    const candidateTurns = new Map<string, TurnSearchRow>();

    const collectTurnRows = (sql: string, params: SQLInputValue[]) => {
      let taken = 0;
      for (const row of db.prepare(sql).iterate(...params) as Iterable<TurnSearchRow>) {
        if (!candidateTurns.has(row.turn_id)) {
          candidateTurns.set(row.turn_id, row);
          taken += 1;
          if (taken >= Math.max(120, limit * 8)) break;
        }
      }
    };

    if (parsed) {
      const prefix = turnWhere.length ? `${whereClause} AND` : "WHERE";
      if (parsed.trigramTerms.length > 0) {
        const matchExpr = parsed.trigramTerms.map(ftsQuote).join(" OR ");
        collectTurnRows(
          `SELECT t.turn_id, t.domain, t.role, t.content_md, t.citations_json, t.created_at
           FROM turns_fts f
           JOIN agent_turns t ON t.rowid = f.rowid
           ${prefix} turns_fts MATCH ?
           ORDER BY t.created_at DESC, t.turn_id DESC`,
          [...turnBound, matchExpr]
        );
      }
      if (parsed.shortTerms.length > 0) {
        const matchExpr = parsed.shortTerms.map(ftsQuote).join(" OR ");
        collectTurnRows(
          `SELECT t.turn_id, t.domain, t.role, t.content_md, t.citations_json, t.created_at
           FROM turns_short_fts f
           JOIN agent_turns t ON t.rowid = f.rowid
           ${prefix} turns_short_fts MATCH ?
           ORDER BY t.created_at DESC, t.turn_id DESC`,
          [...turnBound, matchExpr]
        );
      }
      const needsTurnFallback =
        (parsed.trigramTerms.length === 0 && parsed.shortTerms.length === 0) ||
        parsed.requiredTerms.some((t) => [...t].length < 3 && !shortQueryToken(t));
      if (needsTurnFallback) {
        collectTurnRows(
          `SELECT t.turn_id, t.domain, t.role, t.content_md, t.citations_json, t.created_at
           FROM agent_turns t
           ${whereClause}
           ORDER BY t.created_at DESC, t.turn_id DESC
           LIMIT ${MAX_FALLBACK_SCAN_ROWS}`,
          turnBound
        );
      }
    } else {
      collectTurnRows(
        `SELECT t.turn_id, t.domain, t.role, t.content_md, t.citations_json, t.created_at
         FROM agent_turns t
         ${whereClause}
         ORDER BY t.created_at DESC, t.turn_id DESC
         LIMIT ?`,
        [...turnBound, Math.max(80, limit * 4)]
      );
    }

    const cardCountByTurn = db.prepare(
      "SELECT card_id, work_id, status_badge, card_state, facets_json FROM work_cards WHERE turn_id=? AND card_state NOT IN ('dismissed','prepared') ORDER BY created_at DESC LIMIT 1"
    );

    for (const turn of candidateTurns.values()) {
      if (turn.citations_json !== "[]" && !permitted(db, turn, false)) continue;
      if (parsed && !textMatchesQuery(turn.content_md, parsed)) continue;
      const domainLabel = turn.domain === "personal" ? "个人" : "工作";
      const firstLine =
        turn.content_md
          .split(/\r?\n/)
          .map((line) => line.trim())
          .find(Boolean) ?? "脉络动态";
      const attachedCard = cardCountByTurn.get(turn.turn_id) as
        | {
            card_id: string;
            work_id: string | null;
            status_badge: string;
            card_state: Card["card_state"];
            facets_json: string;
          }
        | undefined;
      const hasDeliverables = attachedCard
        ? extractSearchableCardFields({
            title: "",
            prepared_summary: "",
            facets_json: attachedCard.facets_json,
          }).hasDeliverables
        : false;
      registerHit({
        id: `loom2:turn:${turn.turn_id}`,
        kind: "turn",
        targetId: `turn:${turn.turn_id}`,
        domain: turn.domain,
        createdAt: Number(turn.created_at),
        title: safeCaption(firstLine.slice(0, 64), "脉络动态"),
        subtitle: `脉络动态 · ${domainLabel}`,
        snippet: buildSnippet(turn.content_md, parsed, maskSensitive),
        turnId: turn.turn_id,
        cardId: attachedCard?.card_id,
        workId: attachedCard?.work_id ?? undefined,
        hasDeliverables,
        statusBadge: attachedCard?.status_badge || undefined,
        cardState: attachedCard?.card_state,
      });
    }
  }

  // 3. Facts search: ALWAYS match before limiting
  if (includeFacts) {
    const domains: LiteDomain[] = domainFilter ? [domainFilter] : ["work", "personal"];
    if (parsed) {
      for (const dom of domains) {
        const loomHits = searchLoom(db, parsed.compact, {
          domain: dom,
          limit: Math.max(limit, 24),
        });
        for (const fh of loomHits) {
          if (fh.kind !== "fact") continue;
          const createdAt = fh.recordedAt ?? fh.at;
          if (dayRange && (createdAt < dayRange.start || createdAt > dayRange.end)) continue;
          const domainLabel = dom === "personal" ? "个人" : "工作";
          const heading = fh.title || fh.text.slice(0, 48);
          registerHit({
            id: `loom2:fact:${fh.id}`,
            kind: "fact",
            targetId: `fact:${fh.id}`,
            domain: dom,
            createdAt,
            title: safeCaption(heading, "脉络事实"),
            subtitle: `脉络记忆 · ${domainLabel}`,
            snippet: buildSnippet(fh.text, parsed, maskSensitive),
            hasDeliverables: false,
          });
        }
      }
    } else {
      const factWhere = ["recorded_until IS NULL", "invalid_at IS NULL"];
      const factParams: SQLInputValue[] = [];
      if (domainFilter) {
        factWhere.push("domain = ?");
        factParams.push(domainFilter);
      }
      if (dayRange) {
        factWhere.push("created_at BETWEEN ? AND ?");
        factParams.push(dayRange.start, dayRange.end);
      }
      const rows = db
        .prepare(
          `SELECT fact_id, domain, topic_key, scope_target, narrative, citations_json, created_at
           FROM narrative_facts
           WHERE ${factWhere.join(" AND ")}
           ORDER BY created_at DESC, rowid DESC
           LIMIT ?`
        )
        .all(...factParams, Math.max(20, limit * 2)) as Array<{
        fact_id: string;
        domain: LiteDomain;
        topic_key: string;
        scope_target: string;
        narrative: string;
        citations_json: string;
        created_at: number;
      }>;
      for (const f of rows) {
        if (!permitted(db, f, false)) continue;
        const domainLabel = f.domain === "personal" ? "个人" : "工作";
        const heading = f.topic_key || f.scope_target || f.narrative.slice(0, 48);
        registerHit({
          id: `loom2:fact:${f.fact_id}`,
          kind: "fact",
          targetId: `fact:${f.fact_id}`,
          domain: f.domain,
          createdAt: Number(f.created_at),
          title: safeCaption(heading, "脉络事实"),
          subtitle: `脉络记忆 · ${domainLabel}`,
          snippet: buildSnippet(f.narrative, null, maskSensitive),
          hasDeliverables: false,
        });
      }
    }
  }

  const sorted = [...hitMap.values()].sort(compareHits);
  const page = sorted.slice(0, limit).map((entry) => entry.hit);
  const hasMore = sorted.length > limit;
  const last = page[page.length - 1];

  return {
    hits: page,
    ...(hasMore && last ? { nextCursor: { createdAt: last.createdAt, id: last.id } } : {}),
    indexing,
  };
}

/**
 * Loads a bounded context window centered on `aroundTurnId` while re-checking
 * visibility on open and preserving unread flags on unrelated turns.
 */
export function viewLoomAroundTurn(
  db: DatabaseSync,
  enabled: boolean,
  aroundTurnId: string,
  options?: { before?: number; after?: number }
): LiteView {
  if (!enabled) {
    return {
      ...hydrateLiteViewFromTurnRows(db, false, [], false),
      window: {
        mode: "around",
        anchorTurnId: aroundTurnId,
        anchorFound: false,
        hasOlder: false,
        hasNewer: false,
        newerCount: 0,
      },
    };
  }
  const beforeLimit = Math.max(0, Math.min(200, Math.trunc(options?.before ?? 30)));
  const afterLimit = Math.max(0, Math.min(200, Math.trunc(options?.after ?? 30)));

  const anchor = db
    .prepare(
      `SELECT rowid AS _rowid, turn_id id, domain, role, content_md text, created_at createdAt, unread, citations_json, execution_json
       FROM agent_turns WHERE turn_id = ?`
    )
    .get(aroundTurnId) as unknown as (RawTurnRow & { _rowid: number }) | undefined;

  if (!anchor || (anchor.citations_json !== "[]" && !permitted(db, anchor, false))) {
    const emptyBase = hydrateLiteViewFromTurnRows(db, true, [], false);
    return {
      ...emptyBase,
      turns: [],
      window: {
        mode: "around",
        anchorTurnId: aroundTurnId,
        anchorFound: false,
        hasOlder: false,
        hasNewer: false,
        newerCount: 0,
      },
    };
  }

  const isRowVisible = (row: { domain: LiteDomain; citations_json: string }) =>
    row.citations_json === "[]" || permitted(db, row, false);

  const olderRows: Array<RawTurnRow & { _rowid: number }> = [];
  let hasOlder = false;
  const olderIter = db
    .prepare(
      `SELECT rowid AS _rowid, turn_id id, domain, role, content_md text, created_at createdAt, unread, citations_json, execution_json
       FROM agent_turns
       WHERE created_at < ? OR (created_at = ? AND rowid < ?)
       ORDER BY created_at DESC, rowid DESC`
    )
    .iterate(anchor.createdAt, anchor.createdAt, anchor._rowid) as unknown as Iterable<
    RawTurnRow & { _rowid: number }
  >;
  for (const row of olderIter) {
    if (!isRowVisible(row)) continue;
    if (olderRows.length < beforeLimit) {
      olderRows.push(row);
    } else {
      hasOlder = true;
      break;
    }
  }

  const newerRows: Array<RawTurnRow & { _rowid: number }> = [];
  let hasExtraNewer = false;
  const newerIter = db
    .prepare(
      `SELECT rowid AS _rowid, turn_id id, domain, role, content_md text, created_at createdAt, unread, citations_json, execution_json
       FROM agent_turns
       WHERE created_at > ? OR (created_at = ? AND rowid > ?)
       ORDER BY created_at ASC, rowid ASC`
    )
    .iterate(anchor.createdAt, anchor.createdAt, anchor._rowid) as unknown as Iterable<
    RawTurnRow & { _rowid: number }
  >;
  for (const row of newerIter) {
    if (!isRowVisible(row)) continue;
    if (newerRows.length < afterLimit) {
      newerRows.push(row);
    } else {
      hasExtraNewer = true;
      break;
    }
  }

  let newerCount = 0;
  if (hasExtraNewer) {
    const tail = newerRows[newerRows.length - 1] ?? anchor;
    const plainNewer = Number(
      db
        .prepare(
          `SELECT count(*) AS n FROM agent_turns
           WHERE (created_at > ? OR (created_at = ? AND rowid > ?)) AND citations_json = '[]'`
        )
        .get(tail.createdAt, tail.createdAt, tail._rowid)?.n ?? 0
    );
    newerCount = plainNewer;
    const citedNewerIter = db
      .prepare(
        `SELECT domain, citations_json FROM agent_turns
         WHERE (created_at > ? OR (created_at = ? AND rowid > ?)) AND citations_json <> '[]'`
      )
      .iterate(tail.createdAt, tail.createdAt, tail._rowid) as unknown as Iterable<{
      domain: LiteDomain;
      citations_json: string;
    }>;
    const permCache = new Map<string, boolean>();
    for (const row of citedNewerIter) {
      const ck = `${row.domain}\0${row.citations_json}`;
      let ok = permCache.get(ck);
      if (ok === undefined) {
        ok = permitted(db, row, false);
        permCache.set(ck, ok);
      }
      if (ok) newerCount += 1;
    }
  }

  const stripRowid = ({ _rowid: _, ...rest }: RawTurnRow & { _rowid: number }): RawTurnRow => rest;
  const combined = [...olderRows.reverse().map(stripRowid), stripRowid(anchor), ...newerRows.map(stripRowid)];
  const baseView = hydrateLiteViewFromTurnRows(db, true, combined, hasOlder);

  return {
    ...baseView,
    window: {
      mode: "around",
      anchorTurnId: aroundTurnId,
      anchorFound: true,
      hasOlder,
      hasNewer: newerCount > 0,
      newerCount,
    },
  };
}
