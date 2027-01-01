import { randomUUID } from "node:crypto";
import { hash, key } from "../ldce/Index.js";
import {
  isVisible,
  NOTIFICATION_DISMISS_STRIKE_THRESHOLD,
  type NotificationPreferenceTuple,
  notificationScopeTarget,
  type PreferenceMeta,
  parsePreferenceMeta,
} from "../memory/Index.js";
import {
  type CitationRef,
  type FactRow,
  type Namespace,
  normalizeNamespace,
} from "../storage/MemoryPrimitives.js";
import { syncFactShortTokens } from "../storage/AdaptiveShortFts.js";
import type { SyncSqliteDriver } from "../storage/SyncSqliteDriver.js";

export interface DismissRecordInput {
  namespace: Namespace;
  sourceId: string;
  threadOrCounterparty?: string;
  topicKey?: string;
  title?: string;
  citations?: readonly CitationRef[];
  dismissStrikeThreshold?: number;
  now?: number;
}

export interface DismissRecordResult {
  tuple: NotificationPreferenceTuple;
  scopeTarget: string;
  dismissCount: number;
  dampened: boolean;
  factId?: string;
}

/**
 * Persist a dismissal strike for a `(namespace, sourceId, threadOrCounterparty, topicKey)` tuple.
 * Once strikes reach `dismissStrikeThreshold` (default 3), promotes the `notification` preference
 * fact to active confidence (`>= 0.55`) so future non-urgent alerts automatically downgrade to digest.
 */
export function recordNotificationDismissal(
  driver: SyncSqliteDriver,
  input: DismissRecordInput
): DismissRecordResult {
  const ns = normalizeNamespace(input.namespace);
  const now = input.now ?? Date.now();
  const threshold = Math.max(1, input.dismissStrikeThreshold ?? NOTIFICATION_DISMISS_STRIKE_THRESHOLD);
  const tuple: NotificationPreferenceTuple = {
    domain: ns,
    sourceId: input.sourceId.trim().toLowerCase(),
    threadOrCounterparty: (input.threadOrCounterparty ?? "").trim().toLowerCase(),
    topicKey: (input.topicKey || input.title || "").trim().toLowerCase(),
  };
  const scopeTarget = notificationScopeTarget(tuple);
  const strikeKey = hash("dismiss-strike", ns, scopeTarget, now, randomUUID());

  let citationsJson = JSON.stringify(input.citations ?? []);
  if (!input.citations?.length || !isVisible(driver, citationsJson, { domain: ns, external: false })) {
    const anchorSourceId = `principal:dismissal:${ns}`;
    driver
      .prepare(
        `INSERT OR IGNORE INTO sources_cursor(source_id, category, domain, collection_state, access_tier, last_synced_at)
         VALUES (?, 'agent_decision', ?, 'active', 'full', ?)`
      )
      .run(anchorSourceId, ns, now);
    const origId = key("dismiss-orig", ns, scopeTarget, strikeKey);
    driver
      .prepare(
        `INSERT OR IGNORE INTO originals(
           original_id, source_id, domain, external_object, version_stamp, origin_class, channel_kind,
           actor_id, actor_name, locator, raw_text, metadata_json, ingest_status, occurred_at, observed_at, active
         ) VALUES (?, ?, ?, ?, 'v1', 'owner', 'human', 'principal', 'Principal', ?, ?, '{}', 'processed', ?, ?, 1)`
      )
      .run(
        origId,
        anchorSourceId,
        ns,
        origId,
        `dismissal:${scopeTarget}`,
        `Dismissed proactive proposal for ${tuple.topicKey || scopeTarget}`,
        now,
        now
      );
    citationsJson = JSON.stringify([{ originalId: origId }]);
  }

  const existing = driver
    .prepare(
      "SELECT * FROM narrative_facts WHERE domain=? AND fact_kind='preference' AND scope_target=? AND recorded_until IS NULL ORDER BY created_at DESC, rowid DESC LIMIT 1"
    )
    .get<FactRow>(ns, scopeTarget);

  if (existing) {
    const prevMeta = parsePreferenceMeta(existing.preference_json) ?? {
      v: 1 as const,
      kind: "notification" as const,
      applicability: "target" as const,
      status: "active" as const,
      evidenceKeys: [],
    };
    if (prevMeta.status === "stopped") {
      return {
        tuple,
        scopeTarget,
        dismissCount: prevMeta.evidenceKeys.length,
        dampened: false,
        factId: existing.fact_id,
      };
    }
    const nextEvidenceKeys = [...prevMeta.evidenceKeys, strikeKey].slice(-64);
    const nextCount = nextEvidenceKeys.length;
    const dampened = nextCount >= threshold;
    const nextMeta: PreferenceMeta = {
      ...prevMeta,
      kind: "notification",
      applicability: "target",
      status: prevMeta.status ?? "active",
      evidenceKeys: nextEvidenceKeys,
    };
    let mergedCitations: CitationRef[] = [];
    try {
      const prevCites = JSON.parse(existing.citations_json) as CitationRef[];
      const newCites = JSON.parse(citationsJson) as CitationRef[];
      const seen = new Set<string>();
      for (const c of [
        ...(Array.isArray(prevCites) ? prevCites : []),
        ...(Array.isArray(newCites) ? newCites : []),
      ]) {
        const k = `${c.originalId ?? ""}|${c.factId ?? ""}|${c.sourceId ?? ""}`;
        if (seen.has(k)) continue;
        seen.add(k);
        mergedCitations.push(c);
      }
    } catch {
      mergedCitations = JSON.parse(citationsJson) as CitationRef[];
    }
    const nextConfidence = dampened ? 0.75 : Math.min(0.45, 0.15 * nextCount);
    driver
      .prepare("UPDATE narrative_facts SET confidence=?, preference_json=?, citations_json=? WHERE fact_id=?")
      .run(nextConfidence, JSON.stringify(nextMeta), JSON.stringify(mergedCitations), existing.fact_id);
    syncFactShortTokens(driver, { fact_id: existing.fact_id });
    return { tuple, scopeTarget, dismissCount: nextCount, dampened, factId: existing.fact_id };
  }

  const factId = randomUUID();
  const dampened = 1 >= threshold;
  const meta: PreferenceMeta = {
    v: 1,
    kind: "notification",
    applicability: "target",
    status: "active",
    evidenceKeys: [strikeKey],
  };
  driver
    .prepare(
      `INSERT INTO narrative_facts(
        fact_id, domain, fact_kind, basis_kind, confidence, topic_key, scope_target, supersession_key,
        narrative, tags_text, valid_from, invalid_at, superseded_by, correction_note, citations_json,
        created_at, recorded_until, review_at, review_json, preference_json
      ) VALUES (?, ?, 'preference', 'inferred', ?, ?, ?, ?, ?, 'notification_dampen', ?, NULL, NULL, '', ?, ?, NULL, NULL, NULL, ?)`
    )
    .run(
      factId,
      ns,
      dampened ? 0.75 : 0.2,
      input.topicKey || input.title || "notification",
      scopeTarget,
      `notify:${scopeTarget}`,
      `Downgrade non-urgent notifications for ${tuple.topicKey || scopeTarget} to digest after repeated dismissals.`,
      now,
      citationsJson,
      now,
      JSON.stringify(meta)
    );
  syncFactShortTokens(driver, {
    fact_id: factId,
    topic_key: input.topicKey || input.title || "notification",
    tags_text: "notification_dampen",
    narrative: `Downgrade non-urgent notifications for ${tuple.topicKey || scopeTarget} to digest after repeated dismissals.`,
  });
  return { tuple, scopeTarget, dismissCount: 1, dampened, factId };
}
