import type { DatabaseSync } from "node:sqlite";
import type { LiteCitation, LiteDomain, LiteFacets } from "@veloom/shared/LoomLite.js";
import { buildSourceCoverageSummary, type SourceCoverageSummary } from "./LoomCoverageSummary.js";
import type { Card, Fact, Steps, Work } from "./LoomWork.js";

function parseJson<T>(raw: string): T {
  return JSON.parse(raw) as T;
}

function readSteps(w: Work): Steps {
  try {
    return parseJson<Steps>(w.next_steps_json || "{}");
  } catch {
    return {};
  }
}

function readCitations(row: { citations_json: string }): LiteCitation[] {
  try {
    return parseJson<LiteCitation[]>(row.citations_json || "[]");
  } catch {
    return [];
  }
}

function formatDueLabel(w: Work): string {
  if (w.due_at == null) return w.due_text;
  try {
    return new Intl.DateTimeFormat("zh-CN", {
      timeZone: w.time_zone ?? undefined,
      month: "numeric",
      day: "numeric",
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).format(w.due_at);
  } catch {
    return new Date(w.due_at).toISOString();
  }
}

export interface ProjectOverviewWorkEntry {
  workId: string;
  title: string;
  kind: Work["item_kind"];
  progress: Work["progress_state"];
  topicKey: string;
  counterparty?: string;
  dueLabel?: string;
  note?: string;
  waitingOnWorkId?: string;
  waitingCondition?: string;
  waitingStatus?: "blocked" | "ready" | "unverified";
  citationCount: number;
  updatedAt: string;
}

export interface ProjectOverviewDecisionEntry {
  factId: string;
  kind: Fact["fact_kind"];
  basis: Fact["basis_kind"];
  topic: string;
  summary: string;
  validFrom: string;
  invalidAt?: string;
  ownerCorrection: boolean;
}

export interface ProjectOverviewDeliverableEntry {
  cardId: string;
  title: string;
  state: Card["card_state"];
  productKinds: string[];
  hasUserEdits: boolean;
  deliveryStatus: "draft" | "edited_by_user" | "handled" | "superseded";
  updatedAt: string;
}

export interface ProjectOverviewProjection {
  asOf: string;
  domain: LiteDomain;
  topic?: string;
  truncated: boolean;
  activeWorks: ProjectOverviewWorkEntry[];
  blockers: Array<{ workId: string; title: string; reason: string }>;
  keyDecisions: ProjectOverviewDecisionEntry[];
  recentDeliverables: ProjectOverviewDeliverableEntry[];
  coverage: SourceCoverageSummary;
}

const MAX_OVERVIEW_SCAN_ROWS = 1000;

function hasActiveCitations(db: DatabaseSync, citationsJson: string, domain: LiteDomain): boolean {
  const refs = readCitations({ citations_json: citationsJson });
  if (!refs.length) return true;
  const checkOrig = db.prepare("SELECT 1 FROM originals WHERE original_id=? AND domain=? AND active=1");
  const checkFact = db.prepare(
    "SELECT 1 FROM narrative_facts WHERE fact_id=? AND domain=? AND recorded_until IS NULL"
  );
  for (const r of refs) {
    if (r.originalId && !checkOrig.get(r.originalId, domain)) return false;
    if (r.factId && !checkFact.get(r.factId, domain)) return false;
  }
  return true;
}

function matchesTopic(haystack: ReadonlyArray<string | undefined | null>, topic: string): boolean {
  if (!topic) return true;
  const low = topic.toLowerCase();
  return haystack.some((part) => (part ?? "").toLowerCase().includes(low));
}

/**
 * On-demand real-time project overview projection.
 * Computes directly from authorized work items, key facts, recent deliverables,
 * and source coverage — zero persistent overview table and zero stale cache.
 */
export function buildProjectOverview(
  db: DatabaseSync,
  options: {
    domain: LiteDomain;
    external: boolean;
    now: number;
    projectId?: string;
    topic?: string;
    sourceIds?: readonly string[];
    checkedSources?: readonly string[];
    isVisible: (citationsJson: string) => boolean;
  }
): ProjectOverviewProjection {
  const { domain, external, now, projectId, sourceIds, checkedSources, isVisible: checkVisible } = options;
  const topic = options.topic?.trim() || undefined;

  let truncated = false;
  const rawWorks = db
    .prepare(
      `SELECT * FROM work_items
       WHERE domain=? AND progress_state NOT IN ('cancelled')
       ORDER BY (progress_state NOT IN ('done')) DESC, updated_at DESC
       LIMIT ${MAX_OVERVIEW_SCAN_ROWS + 1}`
    )
    .all(domain) as unknown as Work[];
  if (rawWorks.length > MAX_OVERVIEW_SCAN_ROWS) {
    truncated = true;
    rawWorks.length = MAX_OVERVIEW_SCAN_ROWS;
  }

  const settlingWorkIds = new Set<string>();
  const visibleWorks = rawWorks.filter((w) => {
    const s = readSteps(w) as Steps & { settling?: { until?: number } };
    if (s.interim) return false;
    if (
      w.origin !== "manual" &&
      w.progress_state !== "done" &&
      w.progress_state !== "cancelled" &&
      typeof s.settling?.until === "number" &&
      s.settling.until > now
    ) {
      settlingWorkIds.add(w.work_id);
      return false;
    }
    if (!checkVisible(w.citations_json)) return false;
    return matchesTopic([w.title, w.topic_key, w.counterparty_name, w.progress_note], topic ?? "");
  });
  if (visibleWorks.length > 20) truncated = true;

  const upstreamStmt = db.prepare("SELECT * FROM work_items WHERE work_id=?");
  const blockers: Array<{ workId: string; title: string; reason: string }> = [];

  const activeWorks: ProjectOverviewWorkEntry[] = visibleWorks.slice(0, 20).map((w) => {
    const s = readSteps(w);
    let waitingStatus: "blocked" | "ready" | "unverified" | undefined;
    let visibleWaitingId: string | undefined;
    if (s.waitingOnWorkId) {
      const upstream = upstreamStmt.get(s.waitingOnWorkId) as unknown as Work | undefined;
      if (!upstream || upstream.domain !== w.domain || !checkVisible(upstream.citations_json)) {
        waitingStatus = "unverified";
        if (w.progress_state !== "done") {
          blockers.push({
            workId: w.work_id,
            title: w.title,
            reason: s.waitingCondition ? `前置条件待核对：${s.waitingCondition}` : "前置条件待核对",
          });
        }
      } else if (upstream.progress_state === "done") {
        if (!hasActiveCitations(db, upstream.citations_json, w.domain)) {
          waitingStatus = "unverified";
          if (w.progress_state !== "done") {
            blockers.push({
              workId: w.work_id,
              title: w.title,
              reason: s.waitingCondition
                ? `前置证据已变更待核对：${s.waitingCondition}`
                : "前置证据已变更待核对",
            });
          }
        } else {
          waitingStatus = "ready";
          visibleWaitingId = upstream.work_id;
        }
      } else if (upstream.progress_state === "cancelled") {
        waitingStatus = "blocked";
        visibleWaitingId = upstream.work_id;
        if (w.progress_state !== "done") {
          blockers.push({
            workId: w.work_id,
            title: w.title,
            reason: `前置「${upstream.title}」已取消，请重新确认`,
          });
        }
      } else {
        waitingStatus = "blocked";
        visibleWaitingId = upstream.work_id;
        if (w.progress_state !== "done") {
          blockers.push({
            workId: w.work_id,
            title: w.title,
            reason: s.waitingCondition
              ? `等待「${upstream.title}」（${s.waitingCondition}）`
              : `等待前置工作「${upstream.title}」完成`,
          });
        }
      }
    } else if (w.item_kind === "awaiting_other" && w.progress_state !== "done") {
      blockers.push({
        workId: w.work_id,
        title: w.title,
        reason: w.counterparty_name ? `等待 ${w.counterparty_name} 回复` : "等待对方回复",
      });
    }

    return {
      workId: w.work_id,
      title: w.title,
      kind: w.item_kind,
      progress: w.progress_state,
      topicKey: w.topic_key,
      counterparty: w.counterparty_name || undefined,
      dueLabel: formatDueLabel(w) || undefined,
      note: w.progress_note || undefined,
      ...(visibleWaitingId ? { waitingOnWorkId: visibleWaitingId } : {}),
      waitingCondition: s.waitingCondition,
      waitingStatus,
      citationCount: readCitations(w).length,
      updatedAt: new Date(w.updated_at).toISOString(),
    };
  });

  const factRows = db
    .prepare(
      `SELECT * FROM narrative_facts
       WHERE domain=? AND recorded_until IS NULL AND valid_from<=?
         AND (invalid_at IS NULL OR invalid_at>?)
         AND fact_kind IN ('decision','constraint')
       ORDER BY (basis_kind='owner') DESC, created_at DESC
       LIMIT ${MAX_OVERVIEW_SCAN_ROWS + 1}`
    )
    .all(domain, now, now) as unknown as Fact[];
  if (factRows.length > MAX_OVERVIEW_SCAN_ROWS) {
    truncated = true;
    factRows.length = MAX_OVERVIEW_SCAN_ROWS;
  }

  const matchedFacts = factRows.filter(
    (f) =>
      checkVisible(f.citations_json) &&
      matchesTopic([f.topic_key, f.tags_text, f.narrative, f.scope_target], topic ?? "")
  );
  if (matchedFacts.length > 15) truncated = true;
  const keyDecisions: ProjectOverviewDecisionEntry[] = matchedFacts.slice(0, 15).map((f) => ({
    factId: f.fact_id,
    kind: f.fact_kind,
    basis: f.basis_kind,
    topic: f.topic_key,
    summary: f.narrative.slice(0, 300),
    validFrom: new Date(f.valid_from).toISOString(),
    invalidAt: f.invalid_at != null ? new Date(f.invalid_at).toISOString() : undefined,
    ownerCorrection: Boolean(f.correction_note && f.basis_kind === "owner"),
  }));

  const cardRows = db
    .prepare(
      `SELECT * FROM work_cards
       WHERE domain=? AND card_state IN ('open','handled','prepared')
       ORDER BY updated_at DESC
       LIMIT ${MAX_OVERVIEW_SCAN_ROWS + 1}`
    )
    .all(domain) as unknown as Card[];
  if (cardRows.length > MAX_OVERVIEW_SCAN_ROWS) {
    truncated = true;
    cardRows.length = MAX_OVERVIEW_SCAN_ROWS;
  }

  const recentDeliverables: ProjectOverviewDeliverableEntry[] = [];
  for (const c of cardRows) {
    if (c.work_id && settlingWorkIds.has(c.work_id)) continue;
    if (!checkVisible(c.citations_json)) continue;
    if (!matchesTopic([c.title, c.prepared_summary], topic ?? "")) continue;
    let facets: LiteFacets = {};
    try {
      facets = parseJson<LiteFacets>(c.facets_json);
    } catch {
      continue;
    }
    const productKinds: string[] = [];
    if (facets.tables?.length) productKinds.push("table");
    if (facets.artifacts?.length) productKinds.push("artifact");
    if (facets.replyDrafts?.length) productKinds.push("reply_draft");
    if (facets.filePlans?.length) productKinds.push("file_plan");
    if (facets.events?.length) productKinds.push("event");
    if (!productKinds.length) continue;

    const hasUserEdits = Boolean(
      facets.replyDrafts?.some((d) => d.edited) ||
        facets.filePlans?.some((p) => p.edited) ||
        facets.tables?.some((t) => t.edited) ||
        facets.artifacts?.some((a) => a.edited)
    );
    const deliveryStatus: ProjectOverviewDeliverableEntry["deliveryStatus"] =
      c.card_state === "handled"
        ? "handled"
        : c.card_state === "superseded"
          ? "superseded"
          : hasUserEdits
            ? "edited_by_user"
            : "draft";

    recentDeliverables.push({
      cardId: c.card_id,
      title: c.title,
      state: c.card_state,
      productKinds,
      hasUserEdits,
      deliveryStatus,
      updatedAt: new Date(c.updated_at).toISOString(),
    });
    if (recentDeliverables.length >= 12) {
      truncated = true;
      break;
    }
  }

  const coverage = buildSourceCoverageSummary(db, {
    domain,
    external,
    now,
    projectId,
    sourceIds,
    checkedSources,
    truncated,
  });

  return {
    asOf: new Date(now).toISOString(),
    domain,
    ...(topic ? { topic } : {}),
    truncated,
    activeWorks,
    blockers,
    keyDecisions,
    recentDeliverables,
    coverage,
  };
}
