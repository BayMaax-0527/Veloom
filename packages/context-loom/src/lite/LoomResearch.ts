import { z } from "zod";
import { check } from "../core/Contracts.js";
import {
  byRef,
  type Context,
  collectRefs,
  commitDecisions,
  decisions,
  type Outcome,
} from "./LoomDecisions.js";
import { reviewable } from "./LoomFactReview.js";
import type { LoomLiteDb } from "./LoomLiteDb.js";
import { inspectOutboundResearchTarget } from "./LoomResearchFirewall.js";
import {
  publicEvidenceExtractSignature,
  publicPageSelectSignature,
  researchPrivacyAuditSignature,
  researchVerdictSignature,
} from "./LoomResearchSignatures.js";
import { publishObservation } from "./LoomSchedule.js";
import { runSignature, SignatureExecutionError } from "./LoomSignature.js";
import { inputWork, type LiteIO, type Original, original, type Work } from "./LoomWork.js";
import {
  type Evidence,
  evidenceForModel,
  investigation,
  publicEvidence,
  type ResearchRequest,
  type ResearchTarget,
  type reviewResult,
} from "./ResearchContract.js";

type Page = { url: string; readAt: string; text: string; truncated: boolean };
export interface SearchResultItem {
  url: string;
  title: string;
  snippet?: string;
}
interface Search {
  gap?: boolean;
  items: SearchResultItem[];
  page(index: number): Promise<Page>;
}
export interface PublicResearch {
  revision: number;
  search(
    target: ResearchTarget,
    source: string,
    until: number,
    valid: () => boolean,
    signal?: AbortSignal
  ): Promise<Search>;
}

type IO = LiteIO & { publicResearch?: PublicResearch };
type Result = Outcome & {
  research?: ResearchRequest | null;
  researchReview?: z.infer<typeof reviewResult> | null;
};
const minute = 60000;
const maxAttempts = 3;
const planSchema = z.object({
  revision: z.number().int(),
  request: investigation,
  expires: z.number().int(),
  count: z.number().int().min(0).max(maxAttempts),
  submitted: z.boolean().optional(),
  at: z.number().int().optional(),
  finished: z.boolean().optional(),
  // Resume judgment after a model interruption without repeating the network request.
  cached: z
    .object({ evidence: z.array(publicEvidence).max(2), gap: z.boolean(), unknown: z.boolean().optional() })
    .optional(),
});
type Plan = z.infer<typeof planSchema>;

const inUse = new WeakSet<PublicResearch>();
function active(store: LoomLiteDb, o: Original) {
  const row = store.db
    .prepare(
      "SELECT o.ingest_status FROM originals o JOIN sources_cursor s USING(source_id) WHERE original_id=? AND o.version_stamp=? AND o.active=1 AND s.domain=o.domain AND o.domain=? AND o.source_id=? AND s.access_tier='full' AND s.collection_state='active'"
    )
    .get(o.original_id, o.version_stamp, o.domain, o.source_id);
  return row?.ingest_status === o.ingest_status;
}
function prior(o: Original) {
  return planSchema.safeParse(JSON.parse(o.metadata_json).publicInvestigation).data;
}
// Compare the exact plan across awaits. A stale completion cannot revive a
// stopped investigation or overwrite a newer claim, even with the same count.
function checkpoint(store: LoomLiteDb, o: Original) {
  let expected: string | null = JSON.stringify(JSON.parse(o.metadata_json).publicInvestigation) ?? null;
  const current = () =>
    !!store.db
      .prepare(
        "SELECT 1 FROM originals WHERE original_id=? AND json_extract(metadata_json,'$.publicInvestigation') IS ?"
      )
      .get(o.original_id, expected);
  const save = (plan?: Plan, evidence?: Evidence[]) => {
    const next = plan ? JSON.stringify(plan) : null;
    const entries = evidence?.length
      ? JSON.stringify([...(evidenceForModel(o) ?? []), ...evidence].slice(-6))
      : null;
    const result = store.db
      .prepare(
        `UPDATE originals SET metadata_json=CASE
        WHEN ? IS NULL THEN json_remove(metadata_json,'$.publicInvestigation')
        WHEN ? IS NULL THEN json_set(metadata_json,'$.publicInvestigation',json(?))
        ELSE json_set(metadata_json,'$.publicInvestigation',json(?),'$.publicEvidence',json(?)) END
        WHERE original_id=? AND json_extract(metadata_json,'$.publicInvestigation') IS ?`
      )
      .run(next, entries, next, next, entries, o.original_id, expected);
    if (!result.changes) return false;
    expected = next;
    return true;
  };
  return { current, save };
}

async function confirm(io: IO, o: Original, request: ResearchRequest, works: Work[], recent: string[]) {
  try {
    const res = await runSignature(
      io,
      researchPrivacyAuditSignature,
      {},
      {
        request,
        event: eventExcerpt(o, request.quote),
        works: works.map((w, i) =>
          inputWork(w, "W" + (i + 1), new Map(works.map((item, idx) => [item.work_id, "W" + (idx + 1)])))
        ),
        recent,
      }
    );
    return res.value === true;
  } catch (err) {
    io.signal?.throwIfAborted();
    if (err instanceof SignatureExecutionError) return false;
    throw err;
  }
}

function selectTopSearchPages(items: SearchResultItem[], target: ResearchTarget, limit = 2): number[] {
  const terms = [
    ...new Set(
      target.terms
        .normalize("NFKC")
        .toLowerCase()
        .split(/[\s-]+/)
        .filter((t) => t.length >= 2)
    ),
  ];
  const scored = items.map((item, idx) => {
    const title = item.title.normalize("NFKC").toLowerCase();
    const snippet = (item.snippet ?? "").normalize("NFKC").toLowerCase();
    let host = "";
    try {
      host = new URL(item.url).hostname.toLowerCase();
    } catch {
      host = "";
    }
    let score = 0;
    for (const term of terms) {
      if (title.includes(term)) score += 3;
      if (snippet.includes(term)) score += 2;
    }
    // Slight authoritative-domain preference as SEO tiebreaker
    if (/(?:\.gov|\.gov\.cn|\.edu|\.edu\.cn|\.org)$/i.test(host)) score += 1;
    return { oneBased: idx + 1, score, idx, host };
  });
  scored.sort((a, b) => b.score - a.score || a.idx - b.idx);
  const picked: number[] = [];
  const seenHosts = new Set<string>();
  for (const entry of scored) {
    if (picked.length >= limit) break;
    if (entry.host && seenHosts.has(entry.host)) continue;
    if (entry.host) seenHosts.add(entry.host);
    picked.push(entry.oneBased);
  }
  if (picked.length < limit) {
    for (const entry of scored) {
      if (picked.length >= limit) break;
      if (!picked.includes(entry.oneBased)) picked.push(entry.oneBased);
    }
  }
  return picked;
}

// Search and page processing have no private context, tool surface or authority to decide actions.
async function readEvidence(io: IO, search: Search, request: ResearchRequest, valid: () => boolean) {
  const publicIO = { ...io, owner: "", role: "", rules: undefined };
  const evidence: Evidence[] = [];
  if (!search.items.length) return { evidence, gap: search.gap === true };
  const hasSnippets = search.items.some((it) => Boolean(it.snippet?.trim()));
  let selectedPages: number[];
  if (hasSnippets) {
    selectedPages = selectTopSearchPages(search.items, request.target, 2);
  } else {
    const choice = await runSignature(
      publicIO,
      publicPageSelectSignature,
      { maxPage: search.items.length },
      { target: request.target, items: search.items },
      { omitOwnerContext: true }
    );
    selectedPages = choice.value.pages;
  }
  let gap = search.gap === true;
  const pages: Page[] = [];
  for (const n of new Set(selectedPages)) {
    if (!valid()) break;
    try {
      const page = await search.page(n - 1);
      gap ||= page.truncated;
      pages.push(page);
    } catch {
      io.signal?.throwIfAborted();
      gap = true;
    }
  }
  if (pages.length && valid()) {
    const extracted = await runSignature(
      publicIO,
      publicEvidenceExtractSignature,
      { maxPage: pages.length },
      { target: request.target, pages },
      { omitOwnerContext: true }
    );
    const result = extracted.value;
    const fallbackScope = request.target.terms.trim().slice(0, 80);
    for (const { page: n, ...data } of result.evidence) {
      const page = pages[n - 1];
      if (!page?.text.includes(data.quote) || evidence.some((e) => e.url === page.url)) continue;
      const rawScope = data.scope.trim();
      const verifiedScope =
        rawScope && rawScope.length <= 80 && !/[\r\n]/.test(rawScope) && page.text.includes(rawScope)
          ? rawScope
          : fallbackScope;
      evidence.push(
        publicEvidence.parse({
          ...data,
          scope: verifiedScope,
          published: data.published && page.text.includes(data.published) ? data.published : null,
          readAt: page.readAt,
          url: page.url,
          question: request.question,
          eventQuote: request.quote,
        })
      );
    }
  }
  return { evidence, gap };
}

type Judge<T extends Result> = (extra: unknown) => Promise<T>;
function related(store: LoomLiteDb, o: Original) {
  const works = store.db
    .prepare(
      `SELECT * FROM work_items
       WHERE domain=?
         AND (
           EXISTS(SELECT 1 FROM json_each(citations_json) WHERE json_extract(value,'$.originalId')=?)
           OR (? <> '' AND thread_key=? AND progress_state NOT IN ('done','cancelled'))
         )
       ORDER BY updated_at DESC LIMIT 20`
    )
    .all(o.domain, o.original_id, o.thread_key, o.thread_key) as unknown as Work[];
  return works.filter((w) => reviewable(store.db, w));
}
function latest(store: LoomLiteDb, o: Original) {
  if (!o.thread_key) return [];
  return store.db
    .prepare(
      "SELECT substr(raw_text,1,640) body FROM originals WHERE source_id=? AND thread_key=? AND domain=? AND active=1 AND observed_at>? ORDER BY observed_at DESC LIMIT 8"
    )
    .all(o.source_id, o.thread_key, o.domain, o.observed_at)
    .map((r) => String(r.body));
}

function retryAt(now: number, expires: number) {
  // Leave a recovery opportunity inside short windows without creating
  // immediately-due loops or extending the original grant.
  if (expires - now < 2) return;
  return Math.min(expires - 1, now + 30 * minute, Math.max(now + minute, expires - minute));
}

async function investigate<T extends Result>(
  store: LoomLiteDb,
  io: IO,
  o: Original,
  plan: Plan,
  judge: Judge<T>,
  apply?: (out: T) => void,
  defer?: (finish: () => void) => void
) {
  const web = io.publicResearch;
  if (!web || inUse.has(web)) return;
  const { request, expires } = plan;
  const works = related(store, o);
  const recent = latest(store, o);
  const { current, save } = checkpoint(store, o);
  const authorized = () =>
    active(store, o) &&
    io.publicResearch === web &&
    plan.revision === web.revision &&
    expires === Date.parse(request.until) &&
    io.now < expires &&
    o.raw_text.includes(request.quote);
  const same = () => {
    if (!authorized() || io.signal?.aborted || !current()) return false;
    const live = related(store, o);
    return (
      works.length === live.length &&
      works.every((w, i) => w.work_id === live[i].work_id && w.revision === live[i].revision) &&
      JSON.stringify(latest(store, o)) === JSON.stringify(recent)
    );
  };
  const finish = () =>
    save({ ...plan, at: undefined, finished: true, submitted: undefined, cached: undefined });
  if (!authorized()) {
    if (apply) finish();
    return;
  }
  // The retry is durable *before* approval, dispatch, page extraction or judgment.
  // A process exit does not require a catch/finally to restore the wake.
  plan.at = retryAt(io.now, expires);
  if (!save(plan)) return;
  try {
    if (plan.submitted && !plan.cached) {
      plan.cached = { evidence: [], gap: true, unknown: true };
      plan.submitted = undefined;
      if (!save(plan)) return;
    }
    if (!plan.cached) {
      if (plan.count >= maxAttempts) {
        finish();
        return;
      }
      io.signal?.throwIfAborted();
      // Layer-1 deterministic outbound privacy firewall BEFORE Layer-2 semantic review.
      const firewall = inspectOutboundResearchTarget(store, request.target, { ownerName: io.owner });
      if (!firewall.allowed) {
        if (apply) finish();
        else save();
        return;
      }
      const confirmed = await confirm(io, o, request, works, recent);
      if (!same()) return;
      if (!confirmed) {
        if (apply) finish();
        else save();
        return;
      }
      plan.count++;
      plan.submitted = true;
      if (!save(plan)) return;
      // Only lock the PublicResearch handle immediately before actual outbound network I/O.
      inUse.add(web);
      let search: Search | undefined;
      try {
        search = await web.search(request.target, o.source_id, expires, same, io.signal);
      } catch {
        io.signal?.throwIfAborted();
      }
      io.signal?.throwIfAborted();
      if (!same()) return;
      plan.cached = search ? await readEvidence(io, search, request, same) : { evidence: [], gap: true };
      io.signal?.throwIfAborted();
      if (!same()) return;
      plan.submitted = undefined;
      if (!save(plan, plan.cached.evidence)) return;
    }
    io.signal?.throwIfAborted();
    if (!same()) return;
    const out = await judge({
      publicResearch: {
        originalId: request.originalId,
        question: request.question,
        eventQuote: request.quote,
        stop: request.stop,
        until: request.until,
        ...plan.cached,
        remaining: maxAttempts - plan.count,
      },
    });
    io.signal?.throwIfAborted();
    check(same(), "求证依据已变更，请重新核实");
    const decision = out.researchReview;
    check(decision, "公开求证缺少复核结果，已保留核查进度");
    const next = decision.checkAt ? Date.parse(decision.checkAt) : NaN;
    plan.at =
      decision?.status === "unresolved" && next > io.now && next < expires && plan.count < maxAttempts
        ? next
        : undefined;
    plan.finished = !plan.at;
    plan.cached = undefined;
    const result = { ...out, research: undefined, setting: undefined, lookup: [] };
    const commit = () => {
      check(same(), "求证依据已变更，请重新核实");
      apply?.(result);
      check(save(plan), "求证进度已变化，请重新核实");
    };
    if (defer) defer(commit);
    else store.tx(commit);
    return result;
  } finally {
    if (!authorized()) finish();
  }
}

export async function researchEvent<T extends Result>(
  store: LoomLiteDb,
  io: IO,
  ctx: Context,
  outcome: T,
  judge: (extra: unknown) => Promise<T>,
  defer?: (finish: () => void) => void
): Promise<T> {
  const web = io.publicResearch;
  const request = investigation.safeParse(outcome.research).data;
  if (!web || !request || ctx.user) return outcome;
  const o = ctx.os[Number(request.originalId.slice(1)) - 1];
  if (
    !o ||
    (ctx.shownText && !ctx.shownText[ctx.os.indexOf(o)]?.some((text) => text.includes(request.quote))) ||
    o.ingest_status !== "pending" ||
    !ctx.pending.includes(o) ||
    o.category === "agent_decision" ||
    !o.active ||
    !active(store, o)
  )
    return outcome;
  const live = original(store.db, o.original_id, o.domain);
  if (!live) return outcome;
  const old = prior(live);
  if (old?.finished || old?.at != null) return outcome;
  const expires = Date.parse(request.until);
  if (!old && expires <= io.now) return outcome;
  const plan: Plan = old
    ? { ...old, request: { ...old.request, originalId: request.originalId } }
    : { revision: web.revision, request, count: 0, expires };
  if (!o.raw_text.includes(plan.request.quote) || plan.revision !== web.revision || plan.expires <= io.now)
    return outcome;
  // A focused public verdict must never replace a mixed private batch.
  // Queue its exact proposal for separate review after those decisions commit.
  if (
    ctx.pending.length > 1 ||
    outcome.workOps.length ||
    outcome.memoryOps.length ||
    inUse.has(web) ||
    (!io.focus && nextResearchCheck(store, io.now) <= io.now)
  ) {
    // This records a proposal only. No approval survives into a later dispatch.
    checkpoint(store, live).save({ ...plan, at: io.now });
    return outcome;
  }
  const result = await investigate(store, io, live, plan, judge, undefined, defer);
  return result ?? outcome;
}

const at = "json_extract(o.metadata_json,'$.publicInvestigation.at')";
const scheduled =
  " FROM originals o JOIN sources_cursor s USING(source_id) WHERE " +
  at +
  " IS NOT NULL AND o.active=1 AND (o.ingest_status='processed' OR (o.ingest_status='pending' AND (json_extract(o.metadata_json,'$.readingProgress') IS NOT NULL OR json_extract(o.metadata_json,'$.publicInvestigation.cached') IS NOT NULL))) AND s.collection_state='active' AND s.access_tier='full' AND o.domain=s.domain AND o.external_object<>'' AND json_extract(o.metadata_json,'$.publicInvestigation.expires')>?";
export function nextResearchCheck(store: LoomLiteDb, now: number) {
  return Number(store.db.prepare("SELECT min(" + at + ") t" + scheduled).get(now)?.t ?? Infinity);
}

function eventExcerpt(o: Original, quote: string) {
  const offset = Math.max(0, o.raw_text.indexOf(quote) - 3000);
  return {
    title: o.title,
    text: o.raw_text.slice(offset, offset + 6000),
    offset,
    at: new Date(o.occurred_at).toISOString(),
  };
}

// A public excerpt is untrusted input. This evaluator has no private directory,
// supplemental lookup, challenge, settings, file mutation, external send or research dispatch path.
export async function judgeResearch(
  store: LoomLiteDb,
  io: LiteIO,
  ctx: Context,
  additional: { instruction: string; body: unknown },
  id = "O1"
): Promise<Result> {
  const o = byRef(ctx.os, "O", id);
  const query = z
    .object({ publicResearch: z.object({ eventQuote: z.string().min(1) }) })
    .parse(additional.body);
  check(active(store, o) && o.raw_text.includes(query.publicResearch.eventQuote), "公开求证依据已失效");
  const event = eventExcerpt(o, query.publicResearch.eventQuote);
  const relatedIds = new Set(related(store, o).map((w) => w.work_id));
  const visibleWorksSlice = ctx.works.slice(0, ctx.shownWorks);
  const visibleWorkRefMap = new Map(visibleWorksSlice.map((w, i) => [w.work_id, "W" + (i + 1)]));
  const works = visibleWorksSlice.flatMap((w, i) =>
    relatedIds.has(w.work_id) ? [inputWork(w, "W" + (i + 1), visibleWorkRefMap)] : []
  );
  let rawVerdict: Record<string, unknown>;
  try {
    rawVerdict = (
      await runSignature(
        { ...io, owner: "", role: "", rules: undefined },
        researchVerdictSignature,
        { hasRelatedWorks: works.length > 0 },
        { event: { ...event, id }, works, conversation: additional.body },
        { omitOwnerContext: true }
      )
    ).value;
  } catch (err) {
    io.signal?.throwIfAborted();
    if (err instanceof SignatureExecutionError) {
      throw new Error("公开求证复核未完成或超过原问题范围");
    }
    throw err;
  }
  const out = decisions.parse(rawVerdict);
  check(
    out.researchReview &&
      !out.lookup.length &&
      !out.readMore.length &&
      !out.research &&
      !out.challenge &&
      !out.setting &&
      !out.supplement &&
      !out.foregroundRefs?.length &&
      !out.quietOverride &&
      !out.factRefs.length &&
      out.workDecisions.every(
        (d) =>
          d.workIndex < out.workOps.length &&
          !d.notify.quietOverride &&
          d.notify.urgency !== "urgent" &&
          d.prepare.neededFacets.every((facet) => facet === "advice")
      ),
    "公开求证复核未完成或超过原问题范围"
  );
  const valid = (citations: Outcome["citations"]) =>
    citations.length > 0 &&
    citations.every((c) => c.originalId === id && !!c.quote?.trim() && event.text.includes(c.quote));
  check(!out.alert || valid(out.citations), "公开求证提示缺少原事件引文");
  check(
    out.workOps.every((w) => {
      const existingWork = works.find((old) => old.id === w.existingWorkId);
      return (
        Boolean(existingWork) &&
        w.itemKind === existingWork!.kind &&
        w.title === existingWork!.title &&
        (!w.topicKey || w.topicKey === existingWork!.topic) &&
        !["done", "cancelled"].includes(w.progressState) &&
        w.dueAt === undefined &&
        w.dueText === undefined &&
        w.waitingOnWorkId === undefined &&
        w.waitingCondition === undefined &&
        valid(w.citations) &&
        !w.factRefs?.length &&
        !w.watch &&
        !w.fileRef &&
        !w.counterpartyRef &&
        !w.checkAt &&
        !w.endAt &&
        !w.condition
      );
    }),
    "公开求证不能新增工作、关闭待办、修改截止时间或扩展范围"
  );
  for (const w of out.workOps) {
    const existingWork = works.find((old) => old.id === w.existingWorkId);
    if (existingWork) {
      w.title = existingWork.title;
      w.topicKey = existingWork.topic;
    }
  }
  check(
    out.memoryOps.every(
      (f) =>
        f.op === "add" &&
        f.factKind === "hypothesis" &&
        f.basisKind === "inferred" &&
        !f.previousFactId &&
        !f.supersessionKey &&
        !f.verifyAt &&
        !f.changeNotice &&
        valid(f.citations)
    ),
    "公开求证仅可记录待核实假设，不能冒充内部证据或替代原有决定"
  );
  for (const f of out.memoryOps) {
    const existingTags = (f.tagsText ?? "").trim();
    if (!existingTags.includes("public_research_untrusted")) {
      f.tagsText = existingTags ? `${existingTags} public_research_untrusted` : "public_research_untrusted";
    }
  }
  const origIdx = ctx.os.indexOf(o);
  if (!ctx.shownText) ctx.shownText = [[event.text]];
  else ctx.shownText[origIdx]?.push(event.text);
  if (ctx.evidenceScope && origIdx >= 0) {
    ctx.evidenceScope.markOriginalShown(id, origIdx, o, event.text);
  }
  return out;
}

export async function runResearchChecks(
  store: LoomLiteDb,
  io: IO,
  issues: string[],
  evaluate: (
    store: LoomLiteDb,
    io: LiteIO,
    ctx: Context,
    additional: { instruction: string; body: unknown }
  ) => Promise<Result>
) {
  if (io.focus || (io.publicResearch && inUse.has(io.publicResearch))) return;
  const o = store.db
    .prepare("SELECT o.*,s.category" + scheduled + " AND " + at + "<=? ORDER BY " + at + ",o.rowid LIMIT 1")
    .get(io.now, io.now) as unknown as Original | undefined;
  if (!o) return;
  const plan = prior(o);
  if (!plan || plan.finished || !io.publicResearch || plan.revision !== io.publicResearch.revision) {
    checkpoint(store, o).save(
      plan ? { ...plan, at: undefined, finished: true, submitted: undefined, cached: undefined } : undefined
    );
    return;
  }
  plan.request.originalId = "O1";
  const ctx: Context = {
    now: io.now,
    domain: o.domain,
    os: [o],
    pending: [],
    works: related(store, o),
    facts: [],
    digestTime: io.digestTime,
  };
  try {
    const out = await investigate(
      store,
      io,
      o,
      plan,
      (extra) =>
        evaluate(store, io, ctx, {
          instruction: "",
          body: extra,
        }),
      (result) => {
        check(
          result.workOps.every((w) => w.existingWorkId),
          "复查只能更新原工作"
        );
        commitDecisions(store, ctx, result);
        if (result.alert)
          publishObservation(
            store,
            io,
            o.domain,
            result.alert,
            collectRefs(ctx, result.citations, result.factRefs)
          );
      }
    );
    if (out) io.onChange?.();
  } catch {
    io.signal?.throwIfAborted();
    issues.push("公开求证复查未完成，已保留核查进度");
  }
}
