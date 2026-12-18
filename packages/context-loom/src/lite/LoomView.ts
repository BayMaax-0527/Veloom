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
  return rows.filter((w) => permitted(db, w, false));
}
export function viewLoom(db: DatabaseSync, enabled: boolean, limit = 100): LiteView {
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
  const work = visibleWork(db, enabled).map(
    (w): LiteWorkView => ({
      id: w.work_id,
      domain: w.domain,
      kind: w.item_kind,
      revision: w.revision,
      title: w.title,
      progress: w.progress_state,
      note: w.progress_note,
      muted: !!w.muted,
      dueAt: w.due_at ?? undefined,
      dueLabel: dueLabel(w),
      updatedAt: w.updated_at,
      paths: steps(w).paths ?? [],
      sensitive: steps(w).sensitive,
      citations: enabled ? refsOf(w).map((r) => cite(w.domain, r)) : [],
    })
  );
  if (!enabled) return { work, turns: [], cards: [], gaps: [] };
  const records = db
    .prepare(
      "SELECT turn_id id,domain,role,content_md text,created_at createdAt,unread,citations_json,execution_json FROM agent_turns ORDER BY created_at DESC,rowid DESC LIMIT ?"
    )
    .all(limit + 1) as unknown as (LiteTurn & { citations_json: string; execution_json?: string })[];
  const turns = records
    .slice(0, limit)
    .reverse()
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
      "SELECT * FROM work_cards WHERE card_state IN ('prepared','open') OR turn_id IN (SELECT value FROM json_each(?)) ORDER BY created_at,rowid"
    )
    .all(JSON.stringify(turns.map((t) => t.id))) as unknown as Card[];
  const current = new Map(
    rows.filter((c) => c.work_id && c.card_state === "open").map((c) => [c.work_id, c.turn_id])
  );
  const cards = rows
    .filter(
      (c) =>
        !(c.work_id && c.card_state === "superseded" && current.get(c.work_id) === c.turn_id) &&
        permitted(db, c, false)
    )
    .map((c): LiteCardView => {
      const facets = parse<LiteFacets>(c.facets_json);
      const refs = refsOf(c);
      const ids = new Set([
        ...(facets.memoryInspect ?? []),
        ...refs.flatMap((r) => (r.factId ? [r.factId] : [])),
      ]);
      const values = db
        .prepare(
          "SELECT * FROM narrative_facts WHERE domain=? AND (fact_id IN (SELECT value FROM json_each(?)) OR EXISTS(SELECT 1 FROM json_each(citations_json) WHERE json_extract(value,'$.originalId') IN (SELECT value FROM json_each(?)))) ORDER BY created_at DESC LIMIT 32"
        )
        .all(
          c.domain,
          JSON.stringify([...ids]),
          JSON.stringify(refs.map((r) => r.originalId))
        ) as unknown as Fact[];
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
            citations: refsOf(f).map((r) => cite(c.domain, r)),
          })
        );
      for (const file of facets.filePlans ?? []) delete file.seal;
      if (facets.chosenOptionId)
        facets.filePlans = facets.filePlans?.filter(
          (p) => !p.optionId || p.optionId === facets.chosenOptionId
        );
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
  return { work, turns, cards, gaps, more: records.length > limit };
}
