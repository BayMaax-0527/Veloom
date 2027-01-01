import type { DatabaseSync } from "node:sqlite";
import { extractCitationAudioSeconds } from "@veloom/shared/DocDictationHelpers.js";
import type {
  LiteCardView,
  LiteCitation,
  LiteDomain,
  LiteFacets,
  LiteFactView,
  LiteTurn,
  LiteView,
  LiteWorkView,
} from "@veloom/shared/LoomLite.js";
import { isWorkSettling } from "./LoomInterruptibility.js";
import { isPreferenceStopped, preferenceEvidenceCount } from "./LoomPreference.js";
import { listUpcomingMeetings } from "./LoomPreMeetingBrief.js";
import {
  type Card,
  createPermittedChecker,
  dueLabel,
  type Fact,
  type Original,
  type PermittedChecker,
  parse,
  refsOf,
  steps,
  type Work,
} from "./LoomWork.js";
import { evaluateWorkWaiting } from "./LoomWorkWaiting.js";
import { evidenceForModel } from "./ResearchContract.js";

export function citationAudio(o: Original, quote?: string) {
  const audioSeconds = extractCitationAudioSeconds(o.raw_text, quote);
  if (audioSeconds === undefined) return {};
  if (o.category === "capture") {
    const doc = parse<{ captureDocument?: { projectId: string; relativePath: string } }>(
      o.metadata_json || "{}"
    ).captureDocument;
    if (doc?.projectId && doc.relativePath)
      return { audioSeconds, projectId: doc.projectId, captureDocumentPath: doc.relativePath };
  }
  return { audioSeconds };
}

function resolveViewClock(db: DatabaseSync, explicitNow?: number): number {
  if (explicitNow !== undefined) return explicitNow;
  const wall = Date.now();
  const row = db
    .prepare(
      `SELECT max(
         coalesce((SELECT max(observed_at) FROM originals), 0),
         coalesce((SELECT max(updated_at) FROM work_items), 0),
         coalesce((SELECT max(created_at) FROM agent_turns), 0),
         coalesce((SELECT max(last_synced_at) FROM sources_cursor), 0)
       ) AS maxTs`
    )
    .get() as { maxTs?: number | null } | undefined;
  const maxTs = Number(row?.maxTs ?? 0);
  if (maxTs > wall + 12 * 3600_000) {
    return maxTs;
  }
  return wall;
}

export function visibleWork(
  db: DatabaseSync,
  enabled: boolean,
  now?: number,
  isPermitted?: PermittedChecker
) {
  const effectiveNow = resolveViewClock(db, now);
  const canSee = isPermitted ?? createPermittedChecker(db, false);
  const rows = db
    .prepare("SELECT * FROM work_items WHERE (? OR origin='manual') ORDER BY updated_at DESC,rowid DESC")
    .all(+enabled) as unknown as Work[];
  return rows.filter((w) => !steps(w).interim && !isWorkSettling(w, effectiveNow) && canSee(w));
}
// A single ordered pass per domain keeps the same per-card history limit.
// Membership is keyed by both domain and ID. Do not expose wording samples
// as business evidence or use them to pull unrelated facts onto the card.
function evidenceRefs(card: Card) {
  return refsOf(card).filter((r) => !("use" in r && r.use === "voice"));
}
function loadWorksById(db: DatabaseSync, workIds: Iterable<string>): Map<string, Work> {
  const ids = [...new Set([...workIds].filter(Boolean))];
  const map = new Map<string, Work>();
  if (!ids.length) return map;
  const rows = db
    .prepare("SELECT * FROM work_items WHERE work_id IN (SELECT value FROM json_each(?))")
    .all(JSON.stringify(ids)) as unknown as Work[];
  for (const row of rows) map.set(row.work_id, row);
  return map;
}
function factsForCards(db: DatabaseSync, cards: Card[], workById?: ReadonlyMap<string, Work>) {
  const result = new Map<string, Fact[]>();
  const works =
    workById ??
    loadWorksById(
      db,
      cards.map((c) => c.work_id).filter((id): id is string => Boolean(id))
    );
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
      if (c.work_id) {
        const linkedWork = works.get(c.work_id);
        const prefFactId = linkedWork ? steps(linkedWork).preference : undefined;
        if (prefFactId) link(byFact, prefFactId, c.card_id);
      }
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

export interface PublicEvidenceViewItem {
  url: string;
  quote: string;
  title?: string;
  readAt?: string;
}

export function hydrateLiteViewFromTurnRows(
  db: DatabaseSync,
  enabled: boolean,
  turnRows: RawTurnRow[],
  more: boolean,
  now?: number
): LiteView {
  const effectiveNow = resolveViewClock(db, now);
  const canSee = createPermittedChecker(db, false);
  const originalStmt = db.prepare(
    "SELECT o.*,s.category,s.project_scope_id FROM originals o JOIN sources_cursor s USING(source_id) WHERE o.original_id=? AND o.external_object<>'' AND o.domain=? AND s.domain=o.domain AND s.collection_state!='removed'"
  );
  const originalCache = new Map<string, (Original & { project_scope_id?: string | null }) | null>();
  const cache = new Map<string, LiteCitation & { publicEvidence?: PublicEvidenceViewItem[] }>();
  const cite = (
    domain: LiteDomain,
    r: LiteCitation
  ): LiteCitation & { publicEvidence?: PublicEvidenceViewItem[] } => {
    if (!r.originalId) return { originalId: "", title: "本人设定", quote: r.quote, factId: r.factId };
    const cacheKey = JSON.stringify([domain, r.originalId, r.quote]);
    let match = cache.get(cacheKey);
    if (!match) {
      const origKey = `${domain}\0${r.originalId}`;
      let o = originalCache.get(origKey);
      if (o === undefined) {
        o =
          (originalStmt.get(r.originalId, domain) as unknown as
            | (Original & { project_scope_id?: string | null })
            | undefined) ?? null;
        originalCache.set(origKey, o);
      }
      if (o) {
        let isCompacted = false;
        try {
          isCompacted = Boolean(o.metadata_json && JSON.parse(o.metadata_json)?.compacted);
        } catch {
          isCompacted = false;
        }
        let text: string;
        if (r.quote && !o.raw_text.includes(r.quote) && (isCompacted || o.raw_text.length <= 460)) {
          const head = o.raw_text.trim();
          text = head ? `${head}\n\n⋯\n${r.quote}` : r.quote;
        } else {
          const pos = r.quote ? Math.max(0, o.raw_text.indexOf(r.quote) - 220) : 0;
          text = o.raw_text.slice(pos, pos + 2500);
        }
        const verifiedEvidence = evidenceForModel(o);
        const publicEvidence = verifiedEvidence?.map((ev) => ({
          url: ev.url,
          quote: ev.quote,
          ...(ev.scope ? { title: ev.scope } : {}),
          readAt: ev.readAt,
        }));
        match = {
          originalId: o.original_id,
          title: o.title,
          locator: o.locator,
          text,
          at: o.occurred_at,
          ...(o.project_scope_id ? { projectId: o.project_scope_id } : {}),
          ...(o.category ? { sourceCategory: o.category } : {}),
          ...citationAudio(o, r.quote),
          ...(publicEvidence?.length ? { publicEvidence } : {}),
        };
      } else {
        match = { originalId: r.originalId, title: "原件暂不可用" };
      }
      cache.set(cacheKey, match);
    }
    return { ...match, quote: r.quote, factId: r.factId };
  };
  const work = visibleWork(db, enabled, effectiveNow, canSee).map((w): LiteWorkView => {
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
    .filter((t) => canSee(t))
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
  const cardWorkById = loadWorksById(
    db,
    rows.map((c) => c.work_id).filter((id): id is string => Boolean(id))
  );
  const visible = rows.filter((c) => {
    if (c.work_id && c.card_state === "superseded" && current.get(c.work_id) === c.turn_id) return false;
    if (c.work_id && c.card_state === "prepared") {
      const lw = cardWorkById.get(c.work_id);
      if (lw && isWorkSettling(lw, effectiveNow)) return false;
    }
    return canSee(c);
  });
  const history = factsForCards(db, visible, cardWorkById);
  const cards = visible.map((c): LiteCardView => {
    const facets = parse<LiteFacets>(c.facets_json);
    const refs = evidenceRefs(c);
    const values = history.get(c.card_id) ?? [];
    const facts = values
      .filter((f) => canSee(f))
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
    const hydratedCitations = refs.map((r) => cite(c.domain, r));
    const cardPublicEvidenceMap = new Map<string, PublicEvidenceViewItem>();
    for (const cit of [...hydratedCitations, ...facts.flatMap((f) => f.citations)]) {
      const evList = (cit as LiteCitation & { publicEvidence?: PublicEvidenceViewItem[] }).publicEvidence;
      for (const item of evList ?? []) {
        const evKey = `${item.url}|${item.quote}`;
        if (!cardPublicEvidenceMap.has(evKey)) cardPublicEvidenceMap.set(evKey, item);
      }
    }
    const cardPublicEvidence = [...cardPublicEvidenceMap.values()];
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
      citations: hydratedCitations,
      ...(cardPublicEvidence.length ? { publicEvidence: cardPublicEvidence } : {}),
      state: c.card_state,
      updatedAt: c.updated_at,
    } as LiteCardView;
  });
  const gaps = db
    .prepare(
      "SELECT DISTINCT last_gap_note FROM sources_cursor WHERE collection_state='active' AND last_gap_note<>'' LIMIT 24"
    )
    .all()
    .map((r) => String(r.last_gap_note));
  const upcomingMeetings = [
    ...listUpcomingMeetings(db, "work", effectiveNow),
    ...listUpcomingMeetings(db, "personal", effectiveNow),
  ]
    .sort((a, b) => a.startAt - b.startAt)
    .slice(0, 6);
  return {
    work,
    turns,
    cards,
    gaps,
    more,
    ...(upcomingMeetings.length > 0 ? { upcomingMeetings } : {}),
  };
}

export function viewLoom(db: DatabaseSync, enabled: boolean, limit = 100, now?: number): LiteView {
  if (!enabled) return hydrateLiteViewFromTurnRows(db, false, [], false, now);
  const records = db
    .prepare(
      "SELECT turn_id id,domain,role,content_md text,created_at createdAt,unread,citations_json,execution_json FROM agent_turns ORDER BY created_at DESC,rowid DESC LIMIT ?"
    )
    .all(limit + 1) as unknown as RawTurnRow[];
  return hydrateLiteViewFromTurnRows(
    db,
    true,
    records.slice(0, limit).reverse(),
    records.length > limit,
    now
  );
}
