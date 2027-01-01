import type { DatabaseSync } from "node:sqlite";
import type {
  LiteAliasGroupView,
  LiteCitation,
  LiteDomain,
  LiteFactView,
  LiteMemoryDrawerView,
  LiteMutedWorkView,
  LiteUnboundAliasView,
} from "@veloom/shared/LoomLite.js";
import { check, key } from "../core/Contracts.js";
import { normalizeEntityKey, resolveEntityAliases } from "./LoomEntityAliases.js";
import type { LoomLiteDb } from "./LoomLiteDb.js";
import {
  isNotificationPreference,
  isPreferenceStopped,
  parsePreferenceMeta,
  preferenceEvidenceCount,
} from "./LoomPreference.js";
import { type Fact, original, permitted, refsOf } from "./LoomWork.js";

function hydrateDrawerCitation(db: DatabaseSync, domain: LiteDomain, ref: LiteCitation): LiteCitation {
  if (!ref.originalId) {
    return { originalId: "", quote: ref.quote, factId: ref.factId, title: "本人设定" };
  }
  const o = original(db, ref.originalId, domain, false);
  if (!o) return { originalId: ref.originalId, quote: ref.quote, factId: ref.factId, title: "原件暂不可用" };
  const src = db
    .prepare("SELECT category, project_scope_id FROM sources_cursor WHERE source_id=?")
    .get(o.source_id) as { category?: string; project_scope_id?: string | null } | undefined;
  const pos = ref.quote ? Math.max(0, o.raw_text.indexOf(ref.quote) - 180) : 0;
  return {
    originalId: o.original_id,
    quote: ref.quote,
    factId: ref.factId,
    title: o.title,
    locator: o.locator,
    text: o.raw_text.slice(pos, pos + 1600),
    at: o.occurred_at,
    ...(src?.project_scope_id ? { projectId: src.project_scope_id } : {}),
    ...(src?.category ? { sourceCategory: src.category } : {}),
  };
}

function toFactView(db: DatabaseSync, row: Fact): LiteFactView {
  const prefCount = row.fact_kind === "preference" ? preferenceEvidenceCount(row) : undefined;
  const prefMeta = row.fact_kind === "preference" ? parsePreferenceMeta(row.preference_json) : undefined;
  return {
    id: row.fact_id,
    text: row.narrative,
    validFrom: row.valid_from,
    invalidAt: row.invalid_at ?? undefined,
    createdAt: row.created_at,
    recordedUntil: row.recorded_until ?? undefined,
    ownerCorrection: row.basis_kind === "owner" || !!row.correction_note,
    basisKind: row.basis_kind,
    factKind: row.fact_kind,
    scopeTarget: row.scope_target || undefined,
    ...(prefMeta?.styleCategory ? { styleCategory: prefMeta.styleCategory } : {}),
    ...(prefCount !== undefined ? { preferenceEvidenceCount: prefCount } : {}),
    ...(row.fact_kind === "preference" && isPreferenceStopped(row) ? { preferenceStopped: true } : {}),
    citations: refsOf(row).map((r) => hydrateDrawerCitation(db, row.domain, r)),
  };
}

function isUnbindTombstone(row: Fact): boolean {
  return Boolean(row.supersession_key?.startsWith("alias_unbind:"));
}

function parseUnbindPair(row: Fact): { left: string; right: string } | null {
  const raw = (row.tags_text || "").startsWith("alias_unbind:")
    ? row.tags_text.slice("alias_unbind:".length)
    : "";
  const parts = raw
    .split("\t")
    .map((s) => normalizeEntityKey(s))
    .filter(Boolean);
  if (parts.length < 2) return null;
  return { left: parts[0]!, right: parts[1]! };
}

export function buildMemoryDrawerView(
  store: LoomLiteDb,
  domain: LiteDomain = "work",
  now = Date.now()
): LiteMemoryDrawerView {
  const db = store.db;
  const rows = (
    db
      .prepare(
        `SELECT * FROM narrative_facts
         WHERE domain=? AND recorded_until IS NULL AND (invalid_at IS NULL OR invalid_at>?)
           AND coalesce(supersession_key,'') NOT LIKE 'alias_unbind:%'
           AND NOT (fact_kind='preference' AND (scope_target LIKE 'notify:%' OR coalesce(preference_json,'') LIKE '%"notification"%'))
         ORDER BY CASE WHEN basis_kind='owner' THEN 0 ELSE 1 END, valid_from DESC, created_at DESC
         LIMIT 240`
      )
      .all(domain, now) as unknown as Fact[]
  ).filter((row) => permitted(db, row, false));

  // Query unbound aliases and downgraded notification topics independently so >240 active facts
  // never hide them from the Memory Drawer UI.
  const unboundRows = (
    db
      .prepare(
        `SELECT * FROM narrative_facts
         WHERE domain=? AND recorded_until IS NULL AND (invalid_at IS NULL OR invalid_at>?)
           AND supersession_key LIKE 'alias_unbind:%'
         ORDER BY created_at DESC
         LIMIT 120`
      )
      .all(domain, now) as unknown as Fact[]
  ).filter((row) => permitted(db, row, false));

  const downgradedRows = (
    db
      .prepare(
        `SELECT * FROM narrative_facts
         WHERE domain=? AND recorded_until IS NULL AND (invalid_at IS NULL OR invalid_at>?)
           AND fact_kind='preference'
           AND (scope_target LIKE 'notify:%' OR coalesce(preference_json,'') LIKE '%"notification"%')
         ORDER BY valid_from DESC, created_at DESC
         LIMIT 120`
      )
      .all(domain, now) as unknown as Fact[]
  ).filter((row) => permitted(db, row, false));

  const rulesAndPreferences: LiteFactView[] = [];
  const keyFacts: LiteFactView[] = [];
  const downgradedTopics: LiteFactView[] = [];
  const unboundAliases: LiteUnboundAliasView[] = [];

  for (const row of unboundRows) {
    if (isUnbindTombstone(row)) {
      const pair = parseUnbindPair(row);
      if (pair) {
        unboundAliases.push({
          factId: row.fact_id,
          left: pair.left,
          right: pair.right,
          createdAt: row.created_at,
        });
      }
    }
  }
  for (const row of downgradedRows) {
    if (isNotificationPreference(row) || row.scope_target.startsWith("notify:")) {
      if (!isPreferenceStopped(row)) downgradedTopics.push(toFactView(db, row));
    }
  }

  for (const row of rows) {
    if (row.fact_kind === "constraint" || row.fact_kind === "preference") {
      if (row.fact_kind === "preference" && isPreferenceStopped(row)) continue;
      if (rulesAndPreferences.length < 80) rulesAndPreferences.push(toFactView(db, row));
      continue;
    }
    if (keyFacts.length < 80) {
      keyFacts.push(toFactView(db, row));
    }
  }

  const aliasIndex = resolveEntityAliases(db, {
    domain,
    external: false,
    activeSourcesOnly: true,
    now,
  });
  const aliases: LiteAliasGroupView[] = aliasIndex.listVerifiedGroups().map((g) => ({
    canonical: g.canonical,
    members: g.members,
    factIds: g.factIds,
  }));

  const mutedWorks = (
    db
      .prepare(
        `SELECT work_id, domain, revision, title, item_kind, counterparty_name, citations_json, updated_at
         FROM work_items
         WHERE domain=? AND muted=1 AND progress_state NOT IN ('done','cancelled')
         ORDER BY updated_at DESC
         LIMIT 80`
      )
      .all(domain) as Array<{
      work_id: string;
      domain: LiteDomain;
      revision: number;
      title: string;
      item_kind: "owner_todo" | "awaiting_other" | "standing_watch";
      counterparty_name: string | null;
      citations_json: string;
      updated_at: number;
    }>
  )
    .filter((w) => permitted(db, w, false))
    .map(
      (w): LiteMutedWorkView => ({
        workId: w.work_id,
        revision: w.revision,
        title: w.title,
        kind: w.item_kind,
        ...(w.counterparty_name ? { counterpartyName: w.counterparty_name } : {}),
        updatedAt: w.updated_at,
      })
    );

  return {
    domain,
    generatedAt: now,
    rulesAndPreferences,
    keyFacts,
    aliases,
    unboundAliases,
    mutedWorks,
    downgradedTopics,
  };
}

export function withdrawMemoryFact(
  store: LoomLiteDb,
  factId: string,
  now = Date.now(),
  domain?: LiteDomain
): void {
  const row = (
    domain
      ? store.db
          .prepare("SELECT fact_id FROM narrative_facts WHERE fact_id=? AND domain=?")
          .get(factId, domain)
      : store.db.prepare("SELECT fact_id FROM narrative_facts WHERE fact_id=?").get(factId)
  ) as { fact_id?: string } | undefined;
  check(row?.fact_id, "找不到对应的记忆条目");
  store.withdrawFact(factId, now);
}

export function unbindEntityAlias(
  store: LoomLiteDb,
  domain: LiteDomain,
  left: string,
  right: string,
  now = Date.now()
): string {
  const a = normalizeEntityKey(left);
  const b = normalizeEntityKey(right);
  check(a && b && a !== b, "请提供两个不同的实体标识");
  const [first, second] = a < b ? [a, b] : [b, a];
  const pairHash = key("alias-unbind", domain, first, second);
  const supKey = `alias_unbind:${pairHash}`;
  const sourceId = `owner:${domain}:local`;

  return store.tx(() => {
    store.source({
      source_id: sourceId,
      category: "agent_decision",
      domain,
      collection_state: "active",
      access_tier: "local_only",
    });
    const existing = store.db
      .prepare(
        "SELECT fact_id FROM narrative_facts WHERE domain=? AND supersession_key=? AND recorded_until IS NULL LIMIT 1"
      )
      .get(domain, supKey) as { fact_id?: string } | undefined;
    if (existing?.fact_id) return existing.fact_id;

    return store.fact(
      {
        domain,
        fact_kind: "constraint",
        basis_kind: "owner",
        confidence: 1,
        topic_key: "alias_unbind",
        scope_target: first,
        supersession_key: supKey,
        narrative: `${first} 与 ${second} 不是同一人（已由本人解除归并）`,
        tags_text: `alias_unbind:${first}\t${second}`,
        valid_from: now,
        citations_json: JSON.stringify([{ sourceId }]),
        correction_note: "owner_alias_unbind",
      },
      now,
      { invalidate: false }
    );
  });
}

export function rebindEntityAlias(
  store: LoomLiteDb,
  factId: string,
  now = Date.now(),
  domain?: LiteDomain
): void {
  const row = (
    domain
      ? store.db
          .prepare("SELECT fact_id, supersession_key FROM narrative_facts WHERE fact_id=? AND domain=?")
          .get(factId, domain)
      : store.db.prepare("SELECT fact_id, supersession_key FROM narrative_facts WHERE fact_id=?").get(factId)
  ) as { fact_id?: string; supersession_key?: string | null } | undefined;
  check(row?.fact_id && row.supersession_key?.startsWith("alias_unbind:"), "未找到对应的别名解除记录");
  store.withdrawFact(factId, now);
}
