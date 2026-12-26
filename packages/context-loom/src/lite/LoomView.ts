import type { DatabaseSync } from "node:sqlite";
import type {
  LiteCardView,
  LiteCitation,
  LiteDomain,
  LiteFactView,
  LiteFacets,
  LiteTurn,
  LiteView,
  LiteWorkView,
} from "@veloom/shared/LoomLite.js";
import { isPreferenceStopped, preferenceEvidenceCount } from "./LoomPreference.js";
import { evaluateWorkWaiting } from "./LoomWorkWaiting.js";
import {
  dueLabel,
  original,
  parse,
  permitted,
  refsOf,
  steps,
  type Card,
  type Fact,
  type Work,
} from "./LoomWork.js";

export function visibleWork(db: DatabaseSync, enabled: boolean) {
  const rows = db
    .prepare("SELECT * FROM work_items WHERE (? OR origin='manual') ORDER BY updated_at DESC,rowid DESC")
    .all(+enabled) as unknown as Work[];
  return rows.filter((w) => !steps(w).interim && permitted(db, w, false));
}
// A single ordered pass per domain keeps the same per-card history limit.
// Membership is keyed by both domain and ID. Do not expose wording samples
// as business evidence or use them to pull unrelated facts onto the card.
function evidenceRefs(card: Card) {
  return refsOf(card).filter((r) => !("use" in r && r.use === "voice"));
}
function factsForCards(db: DatabaseSync, cards: Card[]) {
  const result = new Map<string, Fact[]>();
  for (const domain of ["work", "personal"] as const) {
    const byFact = new Map<string, Set<string>>(),
      byOriginal = new Map<string, Set<string>>();
    const link = (map: Map<string, Set<string>>, id: string, card: string) => {
      const list = map.get(id) ?? new Set<string>();
      list.add(card);
      map.set(id, list);
    };
    for (const c of cards) {
      if (c.domain !== domain) continue;
      const { memoryInspect } = parse<LiteFacets>(c.facets_json);
      for (const id of memoryInspect ?? []) link(byFact, id, c.card_id);
      for (const ref of evidenceRefs(c)) {
        if (ref.factId) link(byFact, ref.factId, c.card_id);
        if (ref.originalId) link(byOriginal, ref.originalId, c.card_id);
      }
    }
    if (!byFact.size && !byOriginal.size) continue;
    const values = db
      .prepare(`SELECT * FROM narrative_facts
      WHERE domain=? AND (fact_id IN (SELECT value FROM json_each(?)) OR
        EXISTS(SELECT 1 FROM json_each(citations_json)
          WHERE json_extract(value,'$.originalId') IN (SELECT value FROM json_each(?))))
      ORDER BY created_at DESC,rowid ASC`)
      .iterate(
        domain,
        JSON.stringify([...byFact.keys()]),
        JSON.stringify([...byOriginal.keys()])
      ) as unknown as Iterable<Fact>;
    for (const fact of values) {
      const hits = new Set(byFact.get(fact.fact_id));
      for (const r of refsOf(fact))
        if (r.originalId) for (const id of byOriginal.get(r.originalId) ?? []) hits.add(id);
      for (const id of hits) {
        const list = result.get(id) ?? [];
        if (list.length < 32) list.push(fact);
        result.set(id, list);
      }
    }
  }
  return result;
}
export type RawTurnRow = LiteTurn & { citations_json: string; execution_json?: string };

export function hydrateLiteViewFromTurnRows(
  db: DatabaseSync,
  enabled: boolean,
  turnRows: RawTurnRow[],
  more: boolean
): LiteView {
  const cache = new Map<string, LiteCitation>();
  const cite = (domain: LiteDomain, r: LiteCitation): LiteCitation => {
    const cacheKey = JSON.stringify([domain, r.originalId, r.quote]);
    let match = cache.get(cacheKey);
    if (!match) {
      const o = original(db, r.originalId, domain, false);
      const pos = o && r.quote ? Math.max(0, o.raw_text.indexOf(r.quote) - 220) : 0;
      match = o
        ? {
            originalId: o.original_id,
            title: o.title,
            locator: o.locator,
            text: o.raw_text.slice(pos, pos + 2500),
            at: o.occurred_at,
          }
        : { originalId: r.originalId, title: "原件暂不可用" };
      cache.set(cacheKey, match);
    }
    return { ...match, quote: r.quote, factId: r.factId };
  };
  const work = visibleWork(db, enabled).map((w): LiteWorkView => {
    const wait = evaluateWorkWaiting(db, w, { external: false });
    return {
      id: w.work_id,
      domain: w.domain,
      kind: w.item_kind,
      revision: w.revision,
      title: w.title,
      progress: w.progress_state,
      note: steps(w).invalidated && !steps(w).ownerNote ? "依据已变化，待核实" : w.progress_note,
      muted: !!w.muted,
      dueAt: w.due_at ?? undefined,
      dueLabel: dueLabel(w),
      updatedAt: w.updated_at,
      paths: steps(w).paths ?? [],
      sensitive: steps(w).sensitive,
      ...(wait.state !== "none"
        ? {
            waitingOnWorkId: wait.upstreamWorkId,
            waitingLabel: wait.label,
            waitingCondition: wait.condition,
          }
        : {}),
      citations: enabled ? refsOf(w).map((r) => cite(w.domain, r)) : [],
    };
  });
  if (!enabled) return { work, turns: [], cards: [], gaps: [] };
  const turns = turnRows
    .filter((t) => permitted(db, t, false))
    .map(({ citations_json: _, execution_json, ...t }) => {
      let run: { requestId?: string; attachments?: LiteTurn["attachments"] } | null = null;
      if (execution_json) {
        try {
          run = JSON.parse(execution_json);
        } catch {
          run = null;
        }
      }
      return {
        ...t,
        unread: !!t.unread,
        ...(run?.requestId ? { requestId: run.requestId, attachments: run.attachments } : {}),
      };
    });
  const rows = db
    .prepare(
      `SELECT * FROM work_cards c WHERE card_state IN ('prepared','open') OR turn_id IN (SELECT value FROM json_each(?))
      OR (turn_id IS NULL AND work_id IS NOT NULL AND card_state IN ('handled','superseded')
        AND (EXISTS (SELECT 1 FROM json_each(c.facets_json,'$.replyDrafts') WHERE json_extract(value,'$.edited')=1)
          OR EXISTS (SELECT 1 FROM json_each(c.facets_json,'$.filePlans') WHERE json_extract(value,'$.edited')=1))
        AND NOT EXISTS (SELECT 1 FROM work_cards n WHERE n.work_id=c.work_id AND n.rowid>c.rowid
          AND (EXISTS (SELECT 1 FROM json_each(n.facets_json,'$.replyDrafts') WHERE json_extract(value,'$.edited')=1)
            OR EXISTS (SELECT 1 FROM json_each(n.facets_json,'$.filePlans') WHERE json_extract(value,'$.edited')=1))))
      ORDER BY created_at,rowid`
    )
    .all(JSON.stringify(turns.map((t) => t.id))) as unknown as Card[];
  const current = new Map(
    rows.filter((c) => c.work_id && c.card_state === "open").map((c) => [c.work_id, c.turn_id])
  );
  const visible = rows.filter(
    (c) =>
      !(c.work_id && c.card_state === "superseded" && current.get(c.work_id) === c.turn_id) &&
      permitted(db, c, false)
  );
  const history = factsForCards(db, visible);
  const cards = visible.map((c): LiteCardView => {
    const facets = parse<LiteFacets>(c.facets_json);
    const refs = evidenceRefs(c);
    const values = history.get(c.card_id) ?? [];
    const facts = values
      .filter((f) => permitted(db, f, false))
      .map(
        (f): LiteFactView => ({
          id: f.fact_id,
          text: f.narrative,
          validFrom: f.valid_from,
          invalidAt: f.invalid_at ?? undefined,
          createdAt: f.created_at,
          recordedUntil: f.recorded_until ?? undefined,
          ownerCorrection: !!f.correction_note && f.basis_kind === "owner",
          basisKind: f.basis_kind,
          factKind: f.fact_kind,
          scopeTarget: f.scope_target !== "*" ? f.scope_target : undefined,
          ...(f.fact_kind === "preference" && f.basis_kind === "inferred"
            ? {
                preferenceEvidenceCount: preferenceEvidenceCount(f),
                preferenceStopped: isPreferenceStopped(f),
              }
            : {}),
          citations: refsOf(f).map((r) => cite(c.domain, r)),
        })
      );
    for (const file of facets.filePlans ?? []) delete file.seal;
    if (c.card_state !== "prepared" && c.card_state !== "open") {
      for (const draft of facets.replyDrafts ?? []) draft.deliveryAvailable = false;
      for (const plan of facets.filePlans ?? []) delete plan.verified;
    }
    if (facets.chosenOptionId)
      facets.filePlans = facets.filePlans?.filter((p) => !p.optionId || p.optionId === facets.chosenOptionId);
    return {
      id: c.card_id,
      workId: c.work_id ?? undefined,
      turnId: c.turn_id ?? undefined,
      domain: c.domain,
      title: c.title,
      statusBadge: c.status_badge,
      dueLabel: c.due_label,
      preparedSummary: c.prepared_summary,
      facets,
      facts,
      citations: refs.map((r) => cite(c.domain, r)),
      state: c.card_state,
      updatedAt: c.updated_at,
    };
  });
  const gaps = db
    .prepare(
      "SELECT DISTINCT last_gap_note FROM sources_cursor WHERE collection_state='active' AND last_gap_note<>'' LIMIT 24"
    )
    .all()
    .map((r) => String(r.last_gap_note));
  return { work, turns, cards, gaps, more };
}

export function viewLoom(db: DatabaseSync, enabled: boolean, limit = 100): LiteView {
  if (!enabled) return hydrateLiteViewFromTurnRows(db, false, [], false);
  const records = db
    .prepare(
      "SELECT turn_id id,domain,role,content_md text,created_at createdAt,unread,citations_json,execution_json FROM agent_turns ORDER BY created_at DESC,rowid DESC LIMIT ?"
    )
    .all(limit + 1) as unknown as RawTurnRow[];
  return hydrateLiteViewFromTurnRows(db, true, records.slice(0, limit).reverse(), records.length > limit);
}
