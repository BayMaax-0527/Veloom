import {
  DEFAULT_DOMAIN_PRESET,
  DEFAULT_LOCALE,
  type DomainPresetId,
  getDomainPreset,
  key,
  type LocaleCode,
} from "../ldce/Index.js";
import {
  isVisible,
  NOTIFICATION_DISMISS_STRIKE_THRESHOLD,
  resolveNotificationTupleFromInput,
  shouldDowngradeToDigest,
} from "../memory/Index.js";
import {
  type CitationRef,
  type FactRow,
  type Namespace,
  normalizeNamespace,
  type OriginalRow,
  PRINCIPAL_ORIGIN_CLASS,
  type Principal,
} from "../storage/MemoryPrimitives.js";
import type { SyncSqliteDriver } from "../storage/SyncSqliteDriver.js";
import {
  activeBusyMeetingDeferUntil,
  computeAdaptiveSettlingWindow,
  dayStartMs,
  type FileMtimeQuery,
  findTwinActiveWork,
  isInQuietHours,
  nextDigestAnchorMs,
  nextMorningReleaseMs,
  nextQuietEndMs,
  type QuietHoursConfig,
  verifyWorkAttribution,
} from "./AttentionPolicy.js";
import { type DismissRecordResult, recordNotificationDismissal } from "./DismissDampening.js";
import type { ProactiveAttribution } from "./ProactiveSignatures.js";
import {
  type ActionProposedEvent,
  computeNextCheckAt,
  type DeferSettlingEvent,
  parseWorkSteps,
  type ProactiveDecisionEvent,
  recordWorkTurn,
  type SettlingWindow,
  type WorkCardProjectionPlugin,
  type WorkItemKind,
  type WorkItemRow,
  type WorkProgressState,
  type WorkSteps,
} from "./WorkSchemaExtension.js";

export {
  activeBusyMeetingDeferUntil,
  computeAdaptiveSettlingWindow,
  type DismissRecordResult,
  type FileMtimeQuery,
  findTwinActiveWork,
  isInQuietHours,
  nextDigestAnchorMs,
  nextMorningReleaseMs,
  nextQuietEndMs,
  type QuietHoursConfig,
  recordNotificationDismissal,
  verifyWorkAttribution,
};

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

export interface TriageEngineConfig {
  driver: SyncSqliteDriver;
  namespace?: Namespace;
  principal?: Principal | string;
  domainPreset?: DomainPresetId;
  locale?: LocaleCode;
  externalModel?: boolean;
  /** Optional quiet hours window (`"HH:MM"` local wall clock). */
  quietHours?: QuietHoursConfig;
  /** Allow urgent proposals with `quietOverride: true` to pierce quiet hours. Default: `false`. */
  allowQuietOverride?: boolean;
  /** Adaptive group settling window when >= 2 speakers are active in the thread. Default: 20m. */
  settlingActiveThreadMinutes?: number;
  /** Adaptive group settling window for a single unassigned group post. Default: 30m. */
  settlingSinglePostMinutes?: number;
  /** Daily non-urgent immediate proactive budget. Default: 2 (4 for today-priority/urgent). */
  dailyNormalBudget?: number;
  dailyPriorityBudget?: number;
  /** Minimum Net-VoI score (`impactScore - interruptionCost`) required to notify. Default: 0.2. */
  minNetVoi?: number;
  /** Dismiss strikes required to auto-dampen a `(namespace, source, thread/counterparty, topic)` tuple. Default: 3. */
  dismissStrikeThreshold?: number;
  /** Optional UI card projection plugin (disabled/omitted for headless agents). */
  cardProjection?: WorkCardProjectionPlugin;
  /** Optional callback returning local file mtime (ms) for self-discovery edit suppression. */
  getFileMtimeMs?: (info: FileMtimeQuery) => number | undefined;
  /** Optional event listener called synchronously for every emitted decision event. */
  onEvent?: (event: ProactiveDecisionEvent) => void;
  /** Optional clock provider. Defaults to `Date.now`. */
  now?: () => number;
}

export interface TriageCandidateInput {
  namespace?: Namespace;
  workId?: string;
  itemKind?: WorkItemKind;
  progressState?: WorkProgressState;
  title: string;
  summary?: string;
  topicKey?: string;
  counterpartyId?: string;
  counterpartyName?: string;
  threadKey?: string;
  targetFilePath?: string;
  dueAt?: number | null;
  dueText?: string;
  timeZone?: string | null;
  attribution?: ProactiveAttribution | null;
  urgency?: "normal" | "urgent";
  quietOverride?: boolean;
  /** Expected value of intervention in `[0, 1]` (default `0.7` normal, `0.95` urgent). */
  impactScore?: number;
  /** Estimated user/operator interruption cost in `[0, 1]` (default `0.25`, `0.5` during quiet/meeting). */
  interruptionCost?: number;
  /** Explicit anti-evidence flag indicating the item was already handled or claimed by a peer. */
  alreadyHandled?: boolean;
  peerClaimed?: boolean;
  reason?: string;
  facets?: Record<string, unknown>;
  citations: readonly CitationRef[];
  factIds?: readonly string[];
  isForegroundPrincipalTurn?: boolean;
  now?: number;
  quiet?: boolean;
}

export interface AntiEvidenceCheckResult {
  suppressed: boolean;
  reason?: "already_handled" | "peer_claimed" | "anti_evidence_suppressed";
  evidenceOriginalId?: string;
}

/**
 * Pure proactive triage & anti-interruption engine decoupled from chat cards.
 * Emits structured `ObserveOnly | DeferSettling | ActionProposed` events and invokes
 * an optional `WorkCardProjectionPlugin` only when explicitly enabled by the host.
 */
export class TriageAndAttentionEngine {
  readonly driver: SyncSqliteDriver;
  readonly namespace: Namespace;
  readonly domainPreset: DomainPresetId;
  readonly locale: LocaleCode;
  readonly externalModel: boolean;
  private readonly principal?: Principal | string;
  private readonly quietHours?: QuietHoursConfig;
  private readonly allowQuietOverride: boolean;
  private readonly settlingActiveThreadMinutes: number;
  private readonly settlingSinglePostMinutes: number;
  private readonly dailyNormalBudget: number;
  private readonly dailyPriorityBudget: number;
  private readonly minNetVoi: number;
  private readonly dismissStrikeThreshold: number;
  private readonly cardProjection?: WorkCardProjectionPlugin;
  private readonly getFileMtimeMs?: (info: FileMtimeQuery) => number | undefined;
  private readonly onEvent?: (event: ProactiveDecisionEvent) => void;
  private readonly nowFn: () => number;

  constructor(config: TriageEngineConfig) {
    this.driver = config.driver;
    this.namespace = normalizeNamespace(config.namespace ?? "work");
    this.domainPreset = config.domainPreset ?? DEFAULT_DOMAIN_PRESET;
    this.locale = config.locale ?? DEFAULT_LOCALE;
    this.externalModel = config.externalModel ?? true;
    this.principal = config.principal;
    this.quietHours = config.quietHours;
    this.allowQuietOverride = config.allowQuietOverride === true;
    const presetDefaults = getDomainPreset(this.domainPreset);
    this.settlingActiveThreadMinutes =
      config.settlingActiveThreadMinutes ?? presetDefaults.defaultSettlingMinutes;
    this.settlingSinglePostMinutes =
      config.settlingSinglePostMinutes ?? Math.max(30, this.settlingActiveThreadMinutes + 10);
    this.dailyNormalBudget = Math.max(1, config.dailyNormalBudget ?? 2);
    this.dailyPriorityBudget = Math.max(this.dailyNormalBudget, config.dailyPriorityBudget ?? 4);
    this.minNetVoi = config.minNetVoi ?? 0.2;
    this.dismissStrikeThreshold = Math.max(
      1,
      config.dismissStrikeThreshold ?? NOTIFICATION_DISMISS_STRIKE_THRESHOLD
    );
    this.cardProjection = config.cardProjection;
    this.getFileMtimeMs = config.getFileMtimeMs;
    this.onEvent = config.onEvent;
    this.nowFn = config.now ?? (() => Date.now());
  }

  private emit<T extends ProactiveDecisionEvent>(event: T): T {
    this.onEvent?.(event);
    return event;
  }

  private loadCitedOriginals(
    namespace: Namespace,
    citations: readonly CitationRef[]
  ): Array<OriginalRow & { category: string; project_scope_id: string | null }> {
    const out: Array<OriginalRow & { category: string; project_scope_id: string | null }> = [];
    const seen = new Set<string>();
    const stmt = this.driver.prepare(
      `SELECT o.*, s.category, s.project_scope_id
       FROM originals o JOIN sources_cursor s USING(source_id)
       WHERE o.original_id=? AND o.domain=? AND s.domain=o.domain
         AND s.collection_state!='removed' AND o.external_object<>''
         AND (?=0 OR (s.access_tier='full' AND s.collection_state!='restored'))`
    );
    for (const ref of citations) {
      if (!ref.originalId || seen.has(ref.originalId)) continue;
      seen.add(ref.originalId);
      const row = stmt.get<OriginalRow & { category: string; project_scope_id: string | null }>(
        ref.originalId,
        namespace,
        Number(this.externalModel)
      );
      if (row) out.push(row);
    }
    return out;
  }

  private loadCitedFacts(namespace: Namespace, factIds: readonly string[]): FactRow[] {
    if (!factIds.length) return [];
    const stmt = this.driver.prepare(
      "SELECT * FROM narrative_facts WHERE fact_id=? AND domain=? AND recorded_until IS NULL"
    );
    const out: FactRow[] = [];
    for (const id of factIds) {
      const row = stmt.get<FactRow>(id, namespace);
      if (
        row &&
        isVisible(this.driver, row.citations_json, { domain: namespace, external: this.externalModel })
      ) {
        out.push(row);
      }
    }
    return out;
  }

  detectAntiEvidence(
    namespace: Namespace,
    candidate: TriageCandidateInput,
    cited: readonly (OriginalRow & { category: string })[],
    now: number
  ): AntiEvidenceCheckResult {
    if (candidate.alreadyHandled) {
      return { suppressed: true, reason: "already_handled" };
    }
    if (candidate.peerClaimed) {
      return { suppressed: true, reason: "peer_claimed" };
    }

    const threadKey = candidate.threadKey || cited.find((o) => o.thread_key)?.thread_key || "";
    const maxTriggerTime = cited.length ? Math.max(...cited.map((o) => o.occurred_at)) : 0;
    const citedIds = new Set(cited.map((o) => o.original_id));

    if (threadKey && maxTriggerTime > 0) {
      const followUps = this.driver
        .prepare(
          `SELECT o.original_id, o.origin_class, o.metadata_json, o.occurred_at
           FROM originals o JOIN sources_cursor s USING(source_id)
           WHERE o.domain=? AND s.domain=o.domain AND s.collection_state!='removed'
             AND o.external_object<>'' AND (?=0 OR (s.access_tier='full' AND s.collection_state!='restored'))
             AND coalesce(json_extract(o.metadata_json,'$.captureRole'),'')!='external_clip'
             AND o.thread_key=? AND o.active=1 AND o.occurred_at>? AND o.occurred_at<=?
           ORDER BY o.occurred_at DESC LIMIT 20`
        )
        .all<{ original_id: string; origin_class: string; metadata_json: string; occurred_at: number }>(
          namespace,
          Number(this.externalModel),
          threadKey,
          maxTriggerTime,
          now
        );
      for (const row of followUps) {
        if (citedIds.has(row.original_id)) continue;
        if (row.origin_class === PRINCIPAL_ORIGIN_CLASS) {
          return {
            suppressed: true,
            reason: "already_handled",
            evidenceOriginalId: row.original_id,
          };
        }
        try {
          const meta = JSON.parse(row.metadata_json || "{}") as Record<string, unknown>;
          if (meta.peerClaimed === true || meta.claimedBy || meta.resolved === true) {
            return {
              suppressed: true,
              reason: meta.resolved === true ? "already_handled" : "peer_claimed",
              evidenceOriginalId: row.original_id,
            };
          }
        } catch {
          // Ignore malformed metadata
        }
      }
    }

    if (cited.length > 0) {
      const resolvedWork = this.driver
        .prepare(
          `SELECT work_id FROM work_items w
           WHERE w.domain=? AND (w.muted=1 OR w.progress_state IN ('done','cancelled'))
             AND NOT EXISTS (
               SELECT 1 FROM json_each(?) a WHERE NOT EXISTS (
                 SELECT 1 FROM json_each(w.citations_json) b
                 WHERE json_extract(b.value,'$.originalId')=json_extract(a.value,'$.originalId')
               )
             )
           LIMIT 1`
        )
        .get<{ work_id: string }>(namespace, JSON.stringify(candidate.citations));
      if (resolvedWork) {
        return { suppressed: true, reason: "already_handled" };
      }
    }

    return { suppressed: false };
  }

  private isSelfDiscoveredViaEdit(
    cited: readonly (OriginalRow & { category: string; project_scope_id: string | null })[],
    targetFilePath?: string
  ): boolean {
    if (!this.getFileMtimeMs) return false;
    const externalTriggers = cited.filter(
      (o) =>
        (o.category === "mail" || o.category === "cli" || o.category === "mcp" || o.category === "chat") &&
        o.origin_class !== PRINCIPAL_ORIGIN_CLASS
    );
    if (externalTriggers.length === 0) return false;

    const newestObserved = [...cited].sort((a, b) => b.observed_at - a.observed_at)[0];
    if (newestObserved?.category === "workspace") return false;

    const maxTriggerOccurredAt = Math.max(...externalTriggers.map((o) => o.occurred_at));
    const fileCandidates: FileMtimeQuery[] = cited
      .filter((o) => o.category === "workspace" && Boolean(o.active))
      .map((o) => ({
        projectScopeId: o.project_scope_id ?? null,
        locator: o.locator,
        sourceId: o.source_id,
      }));
    if (targetFilePath?.trim()) {
      fileCandidates.push({
        projectScopeId: null,
        locator: targetFilePath.trim(),
        sourceId: "",
      });
    }
    for (const info of fileCandidates) {
      const mtime = this.getFileMtimeMs(info);
      if (mtime != null && Number.isFinite(mtime) && mtime > maxTriggerOccurredAt) {
        return true;
      }
    }
    return false;
  }

  recordDismissal(input: {
    namespace?: Namespace;
    sourceId: string;
    threadOrCounterparty?: string;
    topicKey?: string;
    title?: string;
    citations?: readonly CitationRef[];
    now?: number;
  }): DismissRecordResult {
    return recordNotificationDismissal(this.driver, {
      ...input,
      namespace: input.namespace ?? this.namespace,
      dismissStrikeThreshold: this.dismissStrikeThreshold,
      now: input.now ?? this.nowFn(),
    });
  }

  private dailyProactiveCount(namespace: Namespace, now: number): number {
    const row = this.driver
      .prepare(
        "SELECT count(*) AS n FROM work_turns WHERE domain=? AND role='assistant_proactive' AND created_at>=?"
      )
      .get<{ n: number }>(namespace, dayStartMs(now));
    return Number(row?.n ?? 0);
  }

  private isTodayPriority(work: WorkItemRow, now: number): boolean {
    const endOfToday = new Date(dayStartMs(now));
    endOfToday.setHours(23, 59, 59, 999);
    if (work.due_at != null && work.due_at <= endOfToday.getTime()) return true;
    return Boolean(
      this.driver
        .prepare(
          `SELECT 1 FROM work_items
           WHERE domain=? AND progress_state NOT IN ('done','cancelled')
             AND json_extract(next_steps_json,'$.waitingOnWorkId')=?
           LIMIT 1`
        )
        .get(work.domain, work.work_id)
    );
  }

  evaluateProposal(candidate: TriageCandidateInput): ProactiveDecisionEvent {
    const ns = normalizeNamespace(candidate.namespace ?? this.namespace);
    const now = candidate.now ?? this.nowFn();
    const itemKind: WorkItemKind = candidate.itemKind ?? "owner_todo";
    const urgency = candidate.urgency ?? "normal";
    const isUrgent = urgency === "urgent";
    const isForeground = candidate.isForegroundPrincipalTurn === true;

    const citationsJson = JSON.stringify(candidate.citations);
    if (
      candidate.citations.length === 0 ||
      !isVisible(this.driver, citationsJson, { domain: ns, external: this.externalModel })
    ) {
      return this.emit({
        kind: "ObserveOnly",
        namespace: ns,
        workId: candidate.workId,
        title: candidate.title,
        reason: "invisible_or_missing_citations",
        citations: candidate.citations,
        decidedAt: now,
      });
    }

    const cited = this.loadCitedOriginals(ns, candidate.citations);
    if (cited.length === 0) {
      return this.emit({
        kind: "ObserveOnly",
        namespace: ns,
        workId: candidate.workId,
        title: candidate.title,
        reason: "no_authorized_originals",
        citations: candidate.citations,
        decidedAt: now,
      });
    }
    const citedFacts = this.loadCitedFacts(ns, candidate.factIds ?? []);

    let existing = candidate.workId
      ? this.driver
          .prepare("SELECT * FROM work_items WHERE work_id=? AND domain=?")
          .get<WorkItemRow>(candidate.workId, ns)
      : undefined;

    if (!existing && !isForeground) {
      existing = findTwinActiveWork(this.driver, ns, {
        itemKind,
        title: candidate.title,
        topicKey: candidate.topicKey,
        counterpartyId: candidate.counterpartyId ?? cited[0]?.actor_id,
        threadKey: candidate.threadKey ?? cited[0]?.thread_key,
      });
    }

    if (
      existing &&
      !isForeground &&
      (existing.muted === 1 || existing.progress_state === "done" || existing.progress_state === "cancelled")
    ) {
      return this.emit({
        kind: "ObserveOnly",
        namespace: ns,
        workId: existing.work_id,
        title: candidate.title,
        reason: existing.muted === 1 ? "work_muted" : "already_handled",
        citations: candidate.citations,
        decidedAt: now,
      });
    }

    if (!existing && !isForeground) {
      const attr = verifyWorkAttribution({
        driver: this.driver,
        namespace: ns,
        attribution: candidate.attribution,
        itemKind,
        isExistingWork: false,
        isForegroundPrincipalTurn: false,
        principal: this.principal,
        citedOriginals: cited,
        citedFacts,
      });
      if (!attr.allow) {
        return this.emit({
          kind: "ObserveOnly",
          namespace: ns,
          title: candidate.title,
          reason: attr.reason ?? "attribution_rejected",
          citations: candidate.citations,
          decidedAt: now,
        });
      }
    }

    const antiEvidence = this.detectAntiEvidence(ns, candidate, cited, now);
    if (antiEvidence.suppressed) {
      if (existing && existing.progress_state !== "done" && existing.progress_state !== "cancelled") {
        const nextSteps = parseWorkSteps(existing.next_steps_json);
        delete nextSteps.settling;
        nextSteps.notifyAt = undefined;
        nextSteps.checkAt = undefined;
        this.driver
          .prepare(
            "UPDATE work_items SET revision=revision+1, progress_state='cancelled', next_steps_json=?, next_check_at=NULL, updated_at=? WHERE work_id=?"
          )
          .run(JSON.stringify(nextSteps), now, existing.work_id);
        this.cardProjection?.supersedeWorkCards(this.driver, existing.work_id, now, "superseded");
      }
      return this.emit({
        kind: "ObserveOnly",
        namespace: ns,
        workId: existing?.work_id,
        title: candidate.title,
        reason: antiEvidence.reason ?? "anti_evidence_suppressed",
        ...(antiEvidence.evidenceOriginalId
          ? { details: { evidenceOriginalId: antiEvidence.evidenceOriginalId } }
          : {}),
        citations: candidate.citations,
        decidedAt: now,
      });
    }

    if (!isForeground && !isUrgent && this.isSelfDiscoveredViaEdit(cited, candidate.targetFilePath)) {
      return this.emit({
        kind: "ObserveOnly",
        namespace: ns,
        workId: existing?.work_id,
        title: candidate.title,
        reason: "self_discovered_via_edit",
        citations: candidate.citations,
        decidedAt: now,
      });
    }

    const workId =
      existing?.work_id ??
      candidate.workId ??
      key(
        ns,
        "work",
        candidate.citations.map((c) => c.originalId ?? c.factId ?? "").sort(),
        candidate.title.trim().toLowerCase()
      );
    const prevSteps = existing ? parseWorkSteps(existing.next_steps_json) : {};
    const dueAt = candidate.dueAt !== undefined ? candidate.dueAt : (existing?.due_at ?? null);
    const topicKey = candidate.topicKey ?? existing?.topic_key ?? "";
    const counterpartyId = candidate.counterpartyId ?? cited[0]?.actor_id ?? existing?.counterparty_id ?? "";
    const counterpartyName =
      candidate.counterpartyName ?? cited[0]?.actor_name ?? existing?.counterparty_name ?? "";
    const threadKey = candidate.threadKey ?? cited[0]?.thread_key ?? existing?.thread_key ?? "";

    const prevSettling = prevSteps.settling;
    let activeSettling: SettlingWindow | undefined;
    if (prevSettling) {
      const escalated =
        isForeground ||
        isUrgent ||
        cited.some((o) => o.origin_class === "direct") ||
        (dueAt != null && dueAt - now <= 3 * HOUR_MS);
      if (!escalated && prevSettling.until > now) {
        activeSettling = prevSettling;
      }
    } else if (!existing && !isForeground) {
      activeSettling = computeAdaptiveSettlingWindow({
        driver: this.driver,
        namespace: ns,
        now,
        itemKind,
        isUrgent,
        dueAt,
        title: candidate.title,
        topicKey,
        citedOriginals: cited,
        activeThreadMinutes: this.settlingActiveThreadMinutes,
        singlePostMinutes: this.settlingSinglePostMinutes,
      });
    }

    const nextRevision = existing ? existing.revision + 1 : 1;
    const nextSteps: WorkSteps = {
      ...prevSteps,
      urgent: isUrgent,
      quietOverride: isUrgent && candidate.quietOverride === true,
      reason: candidate.reason ?? prevSteps.reason,
      settling: activeSettling,
    };

    if (activeSettling) {
      nextSteps.checkAt = activeSettling.until;
      nextSteps.notifyAt = activeSettling.until;
      this.upsertWorkItem(existing, {
        workId,
        namespace: ns,
        itemKind,
        progressState: candidate.progressState ?? existing?.progress_state ?? "open",
        title: candidate.title,
        topicKey,
        counterpartyId,
        counterpartyName,
        threadKey,
        targetFilePath: candidate.targetFilePath ?? existing?.target_file_path ?? "",
        dueAt,
        dueText: candidate.dueText ?? existing?.due_text ?? "",
        timeZone: candidate.timeZone ?? existing?.time_zone ?? null,
        progressNote: candidate.summary ?? existing?.progress_note ?? "",
        steps: nextSteps,
        citationsJson,
        evidenceOrigId: cited[0]?.original_id ?? null,
        now,
      });
      return this.emit<DeferSettlingEvent>({
        kind: "DeferSettling",
        namespace: ns,
        workId,
        title: candidate.title,
        source: activeSettling.source,
        ...(activeSettling.thread ? { thread: activeSettling.thread } : {}),
        until: activeSettling.until,
        reason: "adaptive_group_settling_window",
        citations: candidate.citations,
        decidedAt: now,
      });
    }

    delete nextSteps.settling;

    let dampenedByDismissStrikes = false;
    if (!isForeground && !isUrgent) {
      const resolvedTuple = resolveNotificationTupleFromInput(ns, {
        topicKey,
        title: candidate.title,
        counterpartyId,
        threadKey,
        citedOriginals: cited,
        locale: this.locale,
      });
      const downgrade = shouldDowngradeToDigest(this.driver, resolvedTuple?.tuple, now);
      if (downgrade.downgrade) {
        dampenedByDismissStrikes = true;
        nextSteps.preference = downgrade.factId;
      }
    }

    const inQuiet = candidate.quiet ?? isInQuietHours(now, this.quietHours);
    const effectiveQuietOverride = isUrgent && candidate.quietOverride === true && this.allowQuietOverride;
    const quietDefer =
      inQuiet && !effectiveQuietOverride
        ? (nextQuietEndMs(now, this.quietHours?.end) ?? now + 15 * MINUTE_MS)
        : 0;
    const meetingDefer = isUrgent ? 0 : (activeBusyMeetingDeferUntil(this.driver, now) ?? 0);
    const deferWindowActive = quietDefer > now || meetingDefer > now;
    const impact = candidate.impactScore ?? (isUrgent ? 0.95 : 0.7);
    const baseInterruptionCost =
      candidate.interruptionCost ??
      (inQuiet && !effectiveQuietOverride ? 0.65 : meetingDefer > now ? 0.55 : 0.25);
    const immediateNetVoi = Number((impact - baseInterruptionCost).toFixed(4));
    const deferredNetVoi = deferWindowActive ? Number((impact - 0.25).toFixed(4)) : immediateNetVoi;
    const netVoi = deferWindowActive && immediateNetVoi < this.minNetVoi ? deferredNetVoi : immediateNetVoi;
    if (!isForeground && !isUrgent && !dampenedByDismissStrikes && netVoi < this.minNetVoi) {
      return this.emit({
        kind: "ObserveOnly",
        namespace: ns,
        workId: existing?.work_id,
        title: candidate.title,
        reason: "below_net_voi_threshold",
        details: { netVoi, minNetVoi: this.minNetVoi },
        citations: candidate.citations,
        decidedAt: now,
      });
    }

    const nestedTx = this.driver.isTransaction;
    this.driver.exec(nestedTx ? "SAVEPOINT triage_commit" : "BEGIN IMMEDIATE");
    let proposedEventBase: ActionProposedEvent;
    let cardProjectionResult: ReturnType<WorkCardProjectionPlugin["projectEvent"]> = null;
    try {
      const workRow = this.upsertWorkItem(existing, {
        workId,
        namespace: ns,
        itemKind,
        progressState: candidate.progressState ?? existing?.progress_state ?? "open",
        title: candidate.title,
        topicKey,
        counterpartyId,
        counterpartyName,
        threadKey,
        targetFilePath: candidate.targetFilePath ?? existing?.target_file_path ?? "",
        dueAt,
        dueText: candidate.dueText ?? existing?.due_text ?? "",
        timeZone: candidate.timeZone ?? existing?.time_zone ?? null,
        progressNote: candidate.summary ?? existing?.progress_note ?? "",
        steps: nextSteps,
        citationsJson,
        evidenceOrigId: cited[0]?.original_id ?? null,
        now,
      });
      const todayPriority = isUrgent || this.isTodayPriority(workRow, now);
      const sentToday = this.dailyProactiveCount(ns, now);
      const budgetLimit = todayPriority ? this.dailyPriorityBudget : this.dailyNormalBudget;
      const budgetDefer =
        !isUrgent && sentToday >= budgetLimit ? nextMorningReleaseMs(now, this.quietHours?.end) : 0;
      const cooldownUntil =
        !isForeground && workRow.last_notified_at != null && workRow.notify_count > 0
          ? workRow.last_notified_at + (isUrgent ? 5 : 30) * MINUTE_MS
          : 0;
      const maxNotifyCap = isUrgent ? 6 : 3;
      const capDefer = !isForeground && workRow.notify_count >= maxNotifyCap ? nextDigestAnchorMs(now) : 0;

      let delivery: "immediate" | "next_digest" | "later" = "immediate";
      let notifyAt = now;
      if (dampenedByDismissStrikes || (!isForeground && workRow.notify_count >= maxNotifyCap)) {
        delivery = "next_digest";
        notifyAt = Math.max(nextDigestAnchorMs(now), quietDefer, meetingDefer, capDefer);
      } else {
        const deferredUntil = Math.max(quietDefer, meetingDefer, budgetDefer, cooldownUntil);
        if (deferredUntil > now) {
          delivery = "later";
          notifyAt = deferredUntil;
        }
      }
      // Clear notifyAt once delivered immediately so wake queries never spin on this work item.
      nextSteps.notifyAt = delivery === "immediate" ? undefined : notifyAt;
      this.driver
        .prepare("UPDATE work_items SET next_steps_json=?, next_check_at=? WHERE work_id=?")
        .run(JSON.stringify(nextSteps), computeNextCheckAt(nextSteps), workId);
      if (delivery === "immediate") {
        recordWorkTurn(this.driver, {
          namespace: ns,
          role: "assistant_proactive",
          content: candidate.reason || candidate.summary || candidate.title,
          citations: candidate.citations,
          unread: true,
          now,
        });
        this.driver
          .prepare("UPDATE work_items SET last_notified_at=?, notify_count=notify_count+1 WHERE work_id=?")
          .run(now, workId);
      }
      proposedEventBase = {
        kind: "ActionProposed",
        namespace: ns,
        workId,
        revision: nextRevision,
        title: candidate.title,
        summary: candidate.summary || candidate.reason || candidate.title,
        itemKind,
        urgency,
        delivery,
        notifyAt,
        quietOverride: effectiveQuietOverride,
        dampenedByDismissStrikes,
        netVoi,
        ...(candidate.reason ? { reason: candidate.reason } : {}),
        ...(candidate.facets ? { facets: candidate.facets } : {}),
        citations: candidate.citations,
        decidedAt: now,
      };
      cardProjectionResult = this.cardProjection?.enabled
        ? this.cardProjection.projectEvent(this.driver, proposedEventBase, now)
        : null;
      this.driver.exec(nestedTx ? "RELEASE triage_commit" : "COMMIT");
    } catch (err) {
      if (this.driver.isTransaction) {
        this.driver.exec(nestedTx ? "ROLLBACK TO triage_commit; RELEASE triage_commit" : "ROLLBACK");
      }
      throw err;
    }

    return this.emit<ActionProposedEvent>({
      ...proposedEventBase,
      ...(cardProjectionResult !== null ? { cardProjection: cardProjectionResult } : {}),
    });
  }

  triageBatch(candidates: readonly TriageCandidateInput[]): ProactiveDecisionEvent[] {
    return candidates.map((c) => this.evaluateProposal(c));
  }

  private upsertWorkItem(
    existing: WorkItemRow | undefined,
    params: {
      workId: string;
      namespace: Namespace;
      itemKind: WorkItemKind;
      progressState: WorkProgressState;
      title: string;
      topicKey: string;
      counterpartyId: string;
      counterpartyName: string;
      threadKey: string;
      targetFilePath: string;
      dueAt: number | null;
      dueText: string;
      timeZone: string | null;
      progressNote: string;
      steps: WorkSteps;
      citationsJson: string;
      evidenceOrigId: string | null;
      now: number;
    }
  ): WorkItemRow {
    const nextCheck = computeNextCheckAt(params.steps);
    const stepsJson = JSON.stringify(params.steps);
    if (existing) {
      this.driver
        .prepare(
          `UPDATE work_items
           SET revision=revision+1, item_kind=?, progress_state=?, title=?, topic_key=?,
               counterparty_id=?, counterparty_name=?, thread_key=?, target_file_path=?,
               due_at=?, due_text=?, time_zone=?, next_check_at=?, next_steps_json=?,
               progress_note=?, citations_json=?, evidence_orig_id=?, updated_at=?
           WHERE work_id=?`
        )
        .run(
          params.itemKind,
          params.progressState,
          params.title,
          params.topicKey,
          params.counterpartyId,
          params.counterpartyName,
          params.threadKey,
          params.targetFilePath,
          params.dueAt,
          params.dueText,
          params.timeZone,
          nextCheck,
          stepsJson,
          params.progressNote,
          params.citationsJson,
          params.evidenceOrigId,
          params.now,
          params.workId
        );
    } else {
      this.driver
        .prepare(
          `INSERT INTO work_items(
             work_id, domain, item_kind, origin, revision, progress_state, muted, title, topic_key,
             counterparty_id, counterparty_name, thread_key, target_file_path, due_at, due_text,
             time_zone, next_check_at, next_steps_json, progress_note, citations_json,
             evidence_orig_id, created_at, updated_at
           ) VALUES (?, ?, ?, 'inferred', 1, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          params.workId,
          params.namespace,
          params.itemKind,
          params.progressState,
          params.title,
          params.topicKey,
          params.counterpartyId,
          params.counterpartyName,
          params.threadKey,
          params.targetFilePath,
          params.dueAt,
          params.dueText,
          params.timeZone,
          nextCheck,
          stepsJson,
          params.progressNote,
          params.citationsJson,
          params.evidenceOrigId,
          params.now,
          params.now
        );
    }
    return this.driver.prepare("SELECT * FROM work_items WHERE work_id=?").get<WorkItemRow>(params.workId)!;
  }
}
