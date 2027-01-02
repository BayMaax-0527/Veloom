import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type {
  LiteCitation,
  LiteDomain,
  LiteFacets,
  LitePreMeetingBriefView,
} from "@veloom/shared/LoomLite.js";
import { key } from "../core/Contracts.js";
import type { LoomLiteDb } from "./LoomLiteDb.js";
import { buildPreMeetingBrief, listUpcomingMeetings } from "./LoomPreMeetingBrief.js";
import {
  buildPreMeetingSurfaceSpec,
  clampLabel,
  hasBriefableSignal,
  type PreMeetingBriefSynthesis,
  type PreMeetingSurfaceDocument,
  synthesizePreMeetingBrief,
} from "./LoomPreMeetingSurface.js";
import { isVisible } from "./LoomSearch.js";
import { insertTurn, type LiteIO } from "./LoomWork.js";

export {
  buildPreMeetingSurfaceSpec,
  formatLocalIso,
  hasBriefableSignal,
  type PreMeetingBriefChecklistItem,
  type PreMeetingBriefFollowUp,
  type PreMeetingBriefSynthesis,
  type PreMeetingBriefTakeaway,
  type PreMeetingSurfaceDocument,
  type PreMeetingSurfaceNode,
  type PreMeetingTakeawayTone,
  preMeetingBriefSynthesisSchema,
  preMeetingTakeawayToneSchema,
  synthesizePreMeetingBrief,
  synthesizePreMeetingBriefFallback,
} from "./LoomPreMeetingSurface.js";

export const DEFAULT_PRE_MEETING_LEAD_MS = 30 * 60_000;
export const DEFAULT_PRE_MEETING_GRACE_MS = 5 * 60_000;
export const PRE_MEETING_TURN_PREFIX = "pre_meeting:";
export const PRE_MEETING_BRIEF_STATUS_BADGE = "会前简报";
const activePushStores = new WeakSet<LoomLiteDb>();

export type PublishPreMeetingBriefParams = {
  domain?: LiteDomain;
  meetingOriginalId?: string;
  personQuery?: string;
  now?: number;
  external?: boolean;
  infer?: LiteIO["infer"];
  signal?: AbortSignal;
  withSession?: <T>(fn: (io: Pick<LiteIO, "infer" | "signal">) => Promise<T>) => Promise<T>;
  inferTimeoutMs?: number;
  fallbackToNextMeeting?: boolean;
};
export type PublishPreMeetingBriefResult = {
  published: boolean;
  turnId: string;
  brief: LitePreMeetingBriefView;
  synthesis?: PreMeetingBriefSynthesis;
  surface?: PreMeetingSurfaceDocument;
};
export type PublishUpcomingPreMeetingBriefsParams = {
  now?: number;
  external?: boolean;
  infer?: LiteIO["infer"];
  signal?: AbortSignal;
  leadMs?: number;
  graceMs?: number;
  inferTimeoutMs?: number;
};

export const preMeetingBriefDedupeKey = (domain: LiteDomain, meetingOriginalId: string): string =>
  key("pre_meeting_brief", domain, meetingOriginalId);

export function findExistingPreMeetingBriefTurn(
  db: DatabaseSync,
  domain: LiteDomain,
  meetingOriginalId: string
): string | null {
  const row = db
    .prepare(
      `SELECT c.turn_id FROM work_cards c JOIN agent_turns t ON t.turn_id = c.turn_id
       WHERE c.dedupe_key = ? AND c.domain = ? AND c.turn_id IS NOT NULL LIMIT 1`
    )
    .get(preMeetingBriefDedupeKey(domain, meetingOriginalId), domain) as
    | { turn_id?: string | null }
    | undefined;
  return row?.turn_id ? String(row.turn_id) : null;
}

export function hasPendingUpcomingPreMeetingBriefs(
  db: DatabaseSync,
  now = Date.now(),
  external = false,
  leadMs = DEFAULT_PRE_MEETING_LEAD_MS,
  graceMs = DEFAULT_PRE_MEETING_GRACE_MS
): boolean {
  for (const domain of ["work", "personal"] as const) {
    for (const m of listUpcomingMeetings(db, domain, now, { leadMs, graceMs, external })) {
      if (findExistingPreMeetingBriefTurn(db, domain, m.originalId)) continue;
      if (
        hasBriefableSignal(
          buildPreMeetingBrief({ db }, { domain, meetingOriginalId: m.originalId, external, now })
        )
      ) {
        return true;
      }
    }
  }
  return false;
}

function resolveNextMeetingForManual(
  db: DatabaseSync,
  domain: LiteDomain | undefined,
  now: number,
  external: boolean
) {
  const orderedDomains: LiteDomain[] = domain
    ? [domain, domain === "work" ? "personal" : "work"]
    : ["work", "personal"];
  for (const leadMs of [60 * 60_000, 24 * 60 * 60_000]) {
    if (domain) {
      for (const d of orderedDomains) {
        const primary = listUpcomingMeetings(db, d, now, { leadMs, graceMs: 15 * 60_000, external })
          .map((meeting) => ({ domain: d, meeting }))
          .sort((a, b) => a.meeting.startAt - b.meeting.startAt);
        if (primary[0]) return primary[0];
      }
      continue;
    }
    const list = orderedDomains
      .flatMap((d) =>
        listUpcomingMeetings(db, d, now, { leadMs, graceMs: 15 * 60_000, external }).map((meeting) => ({
          domain: d,
          meeting,
        }))
      )
      .sort((a, b) => a.meeting.startAt - b.meeting.startAt);
    if (list[0]) return list[0];
  }
  return undefined;
}

/**
 * Collects every contributing citation for a pre-meeting brief without ever stripping
 * citations when a manual/uncited work item is present. Uncited contributors receive an
 * explicit `owner:${domain}:local` fence so the resulting turn/card can never bypass
 * visibility, revocation, forget/clear, or export privacy checks.
 */
function briefCitations(
  brief: LitePreMeetingBriefView,
  domain: LiteDomain
): { refs: LiteCitation[]; needsLocalSource: boolean } {
  const items = [
    ...brief.openTodos,
    ...brief.awaitingOthers,
    ...brief.ownCommitments,
    ...brief.applicableConstraints,
  ];
  const refs = new Map<string, LiteCitation>();
  const add = (ref: LiteCitation & { sourceId?: string }) =>
    refs.set(key(ref.originalId, ref.factId, ref.sourceId), ref);
  if (brief.meeting) add({ originalId: brief.meeting.originalId });
  for (const { originalId } of brief.recentOriginals) add({ originalId });
  let needsLocalSource = false;
  for (const item of items) {
    if (!item.citations.length) {
      needsLocalSource = true;
      continue;
    }
    for (const ref of item.citations) {
      add("factKind" in item ? { ...ref, factId: item.id } : ref);
    }
  }
  if (needsLocalSource) {
    add({ originalId: "", sourceId: `owner:${domain}:local` });
  }
  return { refs: [...refs.values()], needsLocalSource };
}

export async function publishPreMeetingBriefForMeeting(
  store: LoomLiteDb,
  params: PublishPreMeetingBriefParams
): Promise<PublishPreMeetingBriefResult> {
  const now = params.now ?? Date.now();
  // Default fail-closed to external=true whenever an inference callback or session is supplied.
  const external = params.external ?? Boolean(params.infer || params.withSession);
  let domain: LiteDomain = params.domain ?? "work";
  let meetingOriginalId = params.meetingOriginalId?.trim() || undefined;
  const personQuery = params.personQuery?.trim() || undefined;

  if (!meetingOriginalId && !personQuery && params.fallbackToNextMeeting) {
    const next = resolveNextMeetingForManual(store.db, params.domain, now, external);
    if (next) {
      domain = next.domain;
      meetingOriginalId = next.meeting.originalId;
    }
  }
  if (meetingOriginalId) {
    const existing = findExistingPreMeetingBriefTurn(store.db, domain, meetingOriginalId);
    if (existing) {
      return {
        published: false,
        turnId: existing,
        brief: buildPreMeetingBrief(store, { domain, meetingOriginalId, personQuery, external, now }),
      };
    }
  }

  const brief = buildPreMeetingBrief(store, { domain, meetingOriginalId, personQuery, external, now });
  const effectiveMeetingId = meetingOriginalId ?? brief.meeting?.originalId;
  if (params.fallbackToNextMeeting && !effectiveMeetingId && !personQuery) {
    return { published: false, turnId: "", brief };
  }
  if (effectiveMeetingId) {
    const existing = findExistingPreMeetingBriefTurn(store.db, domain, effectiveMeetingId);
    if (existing) return { published: false, turnId: existing, brief };
  }

  const runSynth = (io?: Pick<LiteIO, "infer" | "signal">) =>
    synthesizePreMeetingBrief({
      brief,
      infer: io?.infer ?? params.infer,
      signal: io?.signal ?? params.signal,
      now,
      inferTimeoutMs: params.inferTimeoutMs,
    });
  const synthesis =
    !params.infer && params.withSession ? await params.withSession(runSynth) : await runSynth();

  const surface = buildPreMeetingSurfaceSpec(brief, synthesis, now);
  const contentMd = `${synthesis.intro}\n\n\`\`\`veloom-ui\n${JSON.stringify(surface, null, 2)}\n\`\`\``;
  const dedupeKey = effectiveMeetingId
    ? preMeetingBriefDedupeKey(domain, effectiveMeetingId)
    : key("pre_meeting_brief_adhoc", domain, brief.query || "empty", now, randomUUID());
  const title = clampLabel(
    brief.meeting?.title || brief.query || PRE_MEETING_BRIEF_STATUS_BADGE,
    120,
    PRE_MEETING_BRIEF_STATUS_BADGE
  );
  const facets: LiteFacets = brief.meeting
    ? {
        events: [
          {
            id: `brief-evt-${key(brief.meeting.originalId).slice(0, 12)}`,
            title: brief.meeting.title,
            startAt: brief.meeting.startAt,
            endAt: brief.meeting.endAt,
            ...(brief.meeting.location ? { location: brief.meeting.location } : {}),
            ...(brief.meeting.organizer ? { organizer: brief.meeting.organizer } : {}),
            ...(brief.meeting.attendees.length ? { attendees: brief.meeting.attendees } : {}),
          },
        ],
      }
    : {};

  const txResult = store.tx(() => {
    if (effectiveMeetingId) {
      const raced = findExistingPreMeetingBriefTurn(store.db, domain, effectiveMeetingId);
      if (raced) return { published: false, turnId: raced };
    }
    const { refs, needsLocalSource } = briefCitations(brief, domain);
    if (needsLocalSource) {
      if (external) {
        return { published: false, turnId: "" };
      }
      store.source({
        source_id: `owner:${domain}:local`,
        domain,
        category: "agent_decision",
        collection_state: "active",
        access_tier: "local_only",
        project_scope_id: null,
      });
    }
    const refsJson = JSON.stringify(refs);
    // TOCTOU re-check: verify all contributing citations remain visible at commit time.
    if (refs.length > 0 && !isVisible(store.db, refsJson, { domain, external })) {
      return { published: false, turnId: "" };
    }
    const baseTurnId = effectiveMeetingId
      ? `${PRE_MEETING_TURN_PREFIX}${key(domain, effectiveMeetingId)}`
      : `${PRE_MEETING_TURN_PREFIX}${key(domain, brief.query || "adhoc", now, randomUUID())}`;
    const turnId = store.db.prepare("SELECT 1 FROM agent_turns WHERE turn_id = ?").get(baseTurnId)
      ? `${PRE_MEETING_TURN_PREFIX}${key(baseTurnId, now, randomUUID())}`
      : baseTurnId;
    insertTurn(store.db, turnId, domain, "assistant_proactive", contentMd, now, refs);
    const facetsJson = JSON.stringify(facets);
    const prior = store.db.prepare("SELECT card_id FROM work_cards WHERE dedupe_key = ?").get(dedupeKey) as
      | { card_id?: string }
      | undefined;
    if (prior?.card_id) {
      store.db
        .prepare(
          `UPDATE work_cards SET turn_id=?, title=?, status_badge=?, prepared_summary=?,
             facets_json=?, initial_snap_json=?, citations_json=?, card_state='dismissed', updated_at=?
           WHERE card_id=?`
        )
        .run(
          turnId,
          title,
          PRE_MEETING_BRIEF_STATUS_BADGE,
          synthesis.intro,
          facetsJson,
          facetsJson,
          refsJson,
          now,
          prior.card_id
        );
    } else {
      store.card(
        {
          turn_id: turnId,
          domain,
          dedupe_key: dedupeKey,
          title,
          status_badge: PRE_MEETING_BRIEF_STATUS_BADGE,
          prepared_summary: synthesis.intro,
          facets_json: facetsJson,
          initial_snap_json: facetsJson,
          citations_json: refsJson,
          card_state: "dismissed",
        },
        now
      );
    }
    return { published: true, turnId };
  });

  return { published: txResult.published, turnId: txResult.turnId, brief, synthesis, surface };
}

export async function publishUpcomingPreMeetingBriefs(
  store: LoomLiteDb,
  params: PublishUpcomingPreMeetingBriefsParams = {}
): Promise<string[]> {
  const now = params.now ?? Date.now();
  const external = params.external ?? Boolean(params.infer);
  const leadMs = params.leadMs ?? DEFAULT_PRE_MEETING_LEAD_MS;
  const graceMs = params.graceMs ?? DEFAULT_PRE_MEETING_GRACE_MS;
  const publishedTurnIds: string[] = [];
  for (const domain of ["work", "personal"] as const) {
    if (params.signal?.aborted) break;
    for (const meeting of listUpcomingMeetings(store.db, domain, now, { leadMs, graceMs, external })) {
      if (params.signal?.aborted) break;
      if (findExistingPreMeetingBriefTurn(store.db, domain, meeting.originalId)) continue;
      if (
        !hasBriefableSignal(
          buildPreMeetingBrief(store, { domain, meetingOriginalId: meeting.originalId, external, now })
        )
      ) {
        continue;
      }
      const res = await publishPreMeetingBriefForMeeting(store, {
        domain,
        meetingOriginalId: meeting.originalId,
        now,
        external,
        infer: params.infer,
        signal: params.signal,
        inferTimeoutMs: params.inferTimeoutMs,
      });
      if (res.published) publishedTurnIds.push(res.turnId);
    }
  }
  return publishedTurnIds;
}

export async function dispatchPreMeetingBrief(
  store: LoomLiteDb,
  params: {
    now: number;
    external: boolean;
    req?: { domain?: LiteDomain; meetingOriginalId?: string; personQuery?: string };
    io?: Pick<LiteIO, "infer" | "signal">;
    withSession?: <T>(fn: (io: Pick<LiteIO, "infer" | "signal">) => Promise<T>) => Promise<T>;
    onPublished?: (turnIds: string[], notifyBanner: boolean) => void;
  }
): Promise<{ turnId?: string; turnIds: string[] }> {
  const { now, external, req, io, withSession, onPublished } = params;
  if (req) {
    const res = await publishPreMeetingBriefForMeeting(store, {
      ...req,
      now,
      external,
      infer: io?.infer,
      signal: io?.signal,
      withSession,
      fallbackToNextMeeting: !req.meetingOriginalId && !req.personQuery,
    });
    if (res.published) onPublished?.([res.turnId], false);
    return { turnId: res.turnId, turnIds: res.published ? [res.turnId] : [] };
  }
  const singleFlight = !io;
  if (singleFlight && activePushStores.has(store)) return { turnIds: [] };
  if (!hasPendingUpcomingPreMeetingBriefs(store.db, now, external)) return { turnIds: [] };
  if (singleFlight) activePushStores.add(store);
  try {
    const run = (live?: Pick<LiteIO, "infer" | "signal">) =>
      publishUpcomingPreMeetingBriefs(store, {
        now,
        external,
        infer: live?.infer ?? io?.infer,
        signal: live?.signal ?? io?.signal,
      });
    const turnIds = !io && withSession ? await withSession(run) : await run();
    if (turnIds.length > 0) onPublished?.(turnIds, true);
    return { turnIds };
  } finally {
    if (singleFlight) activePushStores.delete(store);
  }
}
