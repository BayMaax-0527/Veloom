import type { DatabaseSync } from "node:sqlite";
import type { LiteCitation, LiteDomain } from "@veloom/shared/LoomLite.js";
import {
  extractTargetHints,
  isFactEligibleForTargetContext,
  isNotificationPreference,
  selectApplicableFacts,
} from "./LoomContextSelection.js";
import type { Context } from "./LoomDecisions.js";
import {
  type EntityAliasIndex,
  queryVerifiedVoiceSamples,
  resolveEntityAliases,
} from "./LoomEntityAliases.js";
import { reviewable } from "./LoomFactReview.js";
import type { LoomLiteDb } from "./LoomLiteDb.js";
import { isPreferenceStopped } from "./LoomPreference.js";
import {
  citedSources,
  isVisible,
  type LiteHit,
  type LiteSearchDetailedResult,
  searchLoomDetailed,
} from "./LoomSearch.js";
import { queryCounterEvidenceOriginals, queryRecentTerminalCounterWorks } from "./LoomSearchGraph.js";
import { LoomTurnSearchCache } from "./LoomSearchQuery.js";
import { type Fact, type LiteIO, materials, type Original, refsOf, type Work } from "./LoomWork.js";

export interface CandidateFactKey {
  /** Shown prompt reference (`F1`, `F2`, ...) when serialized, or internal `fact_id` prior to serialization. */
  factId: string;
  internalFactId: string;
  topicKey: string;
  supersessionKey: string | null;
  scopeTarget: string;
  hasOwnerCorrection: boolean;
}

export type EnrichedContext = Context & {
  candidateKeys?: CandidateFactKey[];
  fallbackFactIds?: ReadonlySet<string>;
  voiceSamples?: Original[];
  allowedDedicatedSources?: ReadonlySet<string>;
};

const wordSegmenter = new Intl.Segmenter("zh-CN", { granularity: "word" });
const CODE_TOKEN_RE =
  /\b(?:[A-Za-z]{1,10}[-_]\d[\w.-]{1,20}|[A-Za-z]+\d+[A-Za-z\d_-]*|\d+[A-Za-z]+[A-Za-z\d_-]*)\b/g;
const PURE_DIGITS_RE = /^\d+$/;

const LOW_SIGNAL_STOP_TERMS = new Set(
  [
    "re fw fwd subject http https www com cn net org mailto",
    "回复 转发 通知 消息 普通消息 系统通知 工作群 项目群 讨论群 沟通群 内部群 全员群 部门群",
    "部门 讨论 沟通 交流 协作 群聊 邮件 主题 您好 你好 大家 各位 同事 老师 谢谢 感谢",
    "收到 好的 明白 麻烦 请问 一下 关于 相关 同步 更新 确认 今天 明天 昨天 本周 下周 上周",
    "上午 下午 晚上 附件 查收 查看 进行 需要 可以 已经 目前 我们 你们 他们 本人 用户",
    "情况 问题 内容 资料 工作 事项 处理 安排 跟进 刚才 之前 之后 现在",
  ]
    .join(" ")
    .split(" ")
);

const SINGLE_CHAR_CJK_PARTICLES = new Set(
  "的地得了着过呢吗吧啊呀哦嘛在是有和与及或把被给对向从到为以按将就都也还又再很更最不没无非好请已未于之而且但如若则因由该此各每某本上下中内外前后新老大小多少高低"
);

function isCjkWord(token: string): boolean {
  for (const ch of token) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp >= 0x3400 && cp <= 0x9fff) return true;
  }
  return false;
}

/**
 * Extract 2–3 high-signal search terms from a single pending original (`title + raw_text.slice(0, 1200)`),
 * ensuring generic group titles never starve entity/project/contract terms in the body.
 */
export function extractHighSignalTermsForOriginal(
  o: Pick<Original, "title" | "actor_name" | "raw_text">,
  maxSlots = 3
): string[] {
  const title = (o.title ?? "").trim();
  const body = (o.raw_text ?? "").slice(0, 1200);
  const actor = (o.actor_name ?? "").trim();
  const titleScores = new Map<string, { display: string; score: number }>();
  const bodyScores = new Map<string, { display: string; score: number }>();

  const bumpIn = (target: Map<string, { display: string; score: number }>, raw: string, delta: number) => {
    const trimmed = raw.trim();
    const chars = [...trimmed];
    if (chars.length < 2 || chars.length > 28) return;
    if (PURE_DIGITS_RE.test(trimmed)) return;
    const low = trimmed.toLowerCase();
    if (LOW_SIGNAL_STOP_TERMS.has(low)) return;
    const cur = target.get(low);
    if (cur) {
      cur.score += delta;
    } else {
      target.set(low, { display: trimmed.slice(0, 32), score: delta });
    }
  };

  for (const m of title.matchAll(CODE_TOKEN_RE)) {
    bumpIn(titleScores, m[0], 7);
  }
  for (const m of body.matchAll(CODE_TOKEN_RE)) {
    bumpIn(bodyScores, m[0], 7.5);
  }

  const scanSegments = (
    text: string,
    target: Map<string, { display: string; score: number }>,
    isTitle: boolean
  ) => {
    const seen = new Map<string, number>();
    let prevCjk = "";
    let prevWasCoalesced = false;
    let singleCjkRun = "";

    const emitToken = (token: string, coalesced: boolean) => {
      const len = [...token].length;
      if (len < 2 || len > 24) {
        prevCjk = "";
        prevWasCoalesced = false;
        return;
      }
      const low = token.toLowerCase();
      if (LOW_SIGNAL_STOP_TERMS.has(low)) {
        prevCjk = "";
        prevWasCoalesced = false;
        return;
      }
      const count = (seen.get(low) ?? 0) + 1;
      seen.set(low, count);
      const cjk = isCjkWord(token);
      if (count === 1) {
        const bonus = coalesced
          ? isTitle
            ? 6.5
            : 6.2
          : cjk
            ? len >= 3 && len <= 8
              ? isTitle
                ? 5
                : 4.5
              : 3
            : len >= (isTitle ? 3 : 4)
              ? isTitle
                ? 4
                : 3.5
              : 2;
        bumpIn(target, token, bonus);
      } else if (!isTitle && count <= 3) {
        bumpIn(target, token, 1.5);
      }
      if (cjk && prevCjk && [...prevCjk].length + len <= 6) {
        bumpIn(target, prevCjk + token, prevWasCoalesced || coalesced ? 5.8 : 4.6);
      }
      prevCjk = cjk && len <= 4 ? token : "";
      prevWasCoalesced = coalesced;
    };

    const flushSingleRun = () => {
      if (!singleCjkRun) return;
      const run = singleCjkRun;
      singleCjkRun = "";
      if ([...run].length >= 2) {
        emitToken(run, true);
      } else {
        prevCjk = "";
        prevWasCoalesced = false;
      }
    };

    for (const { segment, isWordLike } of wordSegmenter.segment(text)) {
      if (!isWordLike) {
        flushSingleRun();
        prevCjk = "";
        prevWasCoalesced = false;
        continue;
      }
      const len = [...segment].length;
      if (len === 1) {
        if (isCjkWord(segment) && !SINGLE_CHAR_CJK_PARTICLES.has(segment)) {
          singleCjkRun += segment;
          if ([...singleCjkRun].length >= 6) {
            flushSingleRun();
          }
        } else {
          flushSingleRun();
          prevCjk = "";
          prevWasCoalesced = false;
        }
        continue;
      }
      flushSingleRun();
      emitToken(segment, false);
    }
    flushSingleRun();
  };

  const isGroupLikeTitle = title.endsWith("群");
  if (!isGroupLikeTitle) {
    scanSegments(title, titleScores, true);
  }
  scanSegments(body, bodyScores, false);

  if (actor && !actor.includes("@") && [...actor].length >= 2 && [...actor].length <= 16) {
    bumpIn(titleScores, actor, 2.2);
  }

  const rankedBody = [...bodyScores.values()]
    .sort((a, b) => b.score - a.score || b.display.length - a.display.length)
    .map((entry) => entry.display);
  const rankedTitle = [...titleScores.values()]
    .sort((a, b) => b.score - a.score || b.display.length - a.display.length)
    .map((entry) => entry.display);

  // Guarantee at least maxSlots - 1 slots from body whenever body has high-signal terms so group/subject titles never starve body entities
  const picked: string[] = [];
  const pickedLow = new Set<string>();
  const takeFrom = (list: readonly string[], cap: number) => {
    let added = 0;
    for (const term of list) {
      if (picked.length >= maxSlots || added >= cap) break;
      const low = term.toLowerCase();
      if (pickedLow.has(low)) continue;
      // Avoid redundant substring when compound already picked (e.g. "青鸾计划" covers "计划")
      if ([...pickedLow].some((existing) => existing.length >= 4 && existing.includes(low))) continue;
      pickedLow.add(low);
      picked.push(term);
      added += 1;
    }
  };

  const guaranteedBodySlots = rankedTitle.length > 0 ? Math.max(1, maxSlots - 1) : maxSlots;
  takeFrom(rankedBody, guaranteedBodySlots);
  takeFrom(rankedTitle, maxSlots - picked.length);
  takeFrom(rankedBody, maxSlots - picked.length);

  if (picked.length > 0) return picked;
  const fallback = title.slice(0, 32) || body.trim().slice(0, 32);
  return fallback ? [fallback] : [];
}

/**
 * Determine whether a dedicated per-source S1 reader applies to `pending`, and compute
 * its allowed source set (merging `io.pairedReaderSources`) plus `owner:*` rule eligibility.
 */
export function resolveDedicatedReaderScope(
  pending: readonly Original[],
  io: LiteIO
): {
  dedicatedSourceId: string | undefined;
  allowedDedicatedSources: ReadonlySet<string> | undefined;
  allowPrimaryLaneOwnerRules: boolean;
} {
  if (!pending.length || pending.some((o) => o.category === "agent_decision")) {
    return {
      dedicatedSourceId: undefined,
      allowedDedicatedSources: undefined,
      allowPrimaryLaneOwnerRules: false,
    };
  }
  const firstSource = pending[0]!.source_id;
  if (!io.readerSources?.has(firstSource)) {
    return {
      dedicatedSourceId: undefined,
      allowedDedicatedSources: undefined,
      allowPrimaryLaneOwnerRules: false,
    };
  }
  const paired = io.pairedReaderSources?.get(firstSource) ?? [];
  const allowedSet = new Set<string>([firstSource, ...paired]);
  if (!pending.every((o) => allowedSet.has(o.source_id))) {
    return {
      dedicatedSourceId: undefined,
      allowedDedicatedSources: undefined,
      allowPrimaryLaneOwnerRules: false,
    };
  }
  return {
    dedicatedSourceId: firstSource,
    allowedDedicatedSources: allowedSet,
    allowPrimaryLaneOwnerRules: Boolean(io.primaryLaneReaderSources?.has(firstSource)),
  };
}

function ruleLineageComesFromAllowedSources(
  db: DatabaseSync,
  fact: Pick<Fact, "fact_id" | "domain">,
  allowedSources: ReadonlySet<string>
): boolean {
  const allowedArr = [...allowedSources];
  const visited = new Set<string>([fact.fact_id]);
  let frontier = [fact.fact_id];
  const predStmt = db.prepare(
    "SELECT fact_id, citations_json, basis_kind FROM narrative_facts WHERE domain=? AND superseded_by=?"
  );

  for (let depth = 0; depth < 8 && frontier.length > 0; depth += 1) {
    const nextFrontier: string[] = [];
    for (const curId of frontier) {
      const preds = predStmt.all(fact.domain, curId) as Array<{
        fact_id: string;
        citations_json: string;
        basis_kind: string;
      }>;
      for (const pred of preds) {
        if (visited.has(pred.fact_id)) continue;
        visited.add(pred.fact_id);
        const grants = citedSources(db, pred.citations_json, {
          domain: fact.domain,
          external: true,
          sourceIds: allowedArr,
        });
        if (grants && grants.length > 0 && grants.every((s) => s.collection_state === "active")) {
          return true;
        }
        nextFrontier.push(pred.fact_id);
      }
    }
    frontier = nextFrontier;
  }
  return false;
}

function isOwnerRuleAllowedForDedicatedReader(
  db: DatabaseSync,
  fact: Fact,
  allowedSources: ReadonlySet<string>,
  allowPrimaryLaneOwnerRules: boolean
): boolean {
  if (fact.basis_kind !== "owner") return false;
  const allGrants = citedSources(db, fact.citations_json, {
    domain: fact.domain,
    external: true,
  });
  if (!allGrants || !allGrants.length || !allGrants.every((s) => s.collection_state === "active")) {
    return false;
  }
  const everyAllowedOrAgentDecision = allGrants.every(
    (s) => allowedSources.has(s.source_id) || s.category === "agent_decision"
  );
  if (!everyAllowedOrAgentDecision) return false;
  if (allowPrimaryLaneOwnerRules) return true;
  return ruleLineageComesFromAllowedSources(db, fact, allowedSources);
}

export function buildCandidateFactKeys(
  facts: readonly Fact[],
  shownIndices?: ReadonlyMap<number, string>
): CandidateFactKey[] {
  const out: CandidateFactKey[] = [];
  for (let i = 0; i < facts.length; i += 1) {
    const f = facts[i]!;
    if (!f.supersession_key && !f.correction_note && f.basis_kind !== "owner") continue;
    const shownRef = shownIndices ? shownIndices.get(i) : `F${i + 1}`;
    if (!shownRef) continue;
    out.push({
      factId: shownRef,
      internalFactId: f.fact_id,
      topicKey: f.topic_key,
      supersessionKey: f.supersession_key ?? null,
      scopeTarget: f.scope_target,
      hasOwnerCorrection: Boolean(f.correction_note) || f.basis_kind === "owner",
    });
  }
  return out;
}

export function makeContext(
  store: LoomLiteDb,
  io: LiteIO,
  domain: LiteDomain,
  pending: Original[],
  question?: string,
  options?: {
    relatedWorks?: readonly Work[];
    extraTargets?: readonly string[];
  }
): EnrichedContext {
  const db = store.db;
  const { dedicatedSourceId, allowedDedicatedSources, allowPrimaryLaneOwnerRules } =
    resolveDedicatedReaderScope(pending, io);
  const dedicatedSourceList = allowedDedicatedSources ? [...allowedDedicatedSources] : undefined;
  const scope = {
    domain,
    external: true,
    sourceIds: dedicatedSourceList,
    includeRelated: true,
  };
  const background = question === undefined;
  const baseVisible = (row: Work | Fact) =>
    background ? reviewable(db, row, scope.sourceIds) : isVisible(db, row.citations_json, scope);
  const factVisible = (fact: Fact) =>
    baseVisible(fact) ||
    Boolean(
      dedicatedSourceId &&
        allowedDedicatedSources &&
        isOwnerRuleAllowedForDedicatedReader(db, fact, allowedDedicatedSources, allowPrimaryLaneOwnerRules)
    );

  const aliasIndex: EntityAliasIndex = resolveEntityAliases(db, {
    domain,
    external: true,
    sourceIds: scope.sourceIds,
    activeSourcesOnly: background,
    now: io.now,
  });

  const activeSource = db.prepare(
    "SELECT 1 FROM sources_cursor WHERE source_id=? AND collection_state='active' AND access_tier='full' AND domain=?"
  );
  const works = (
    db
      .prepare(
        "SELECT * FROM work_items WHERE domain=? ORDER BY (progress_state NOT IN ('done','cancelled')) DESC,updated_at DESC LIMIT 160"
      )
      .all(domain) as unknown as Work[]
  ).filter(baseVisible);

  const searchCache = new LoomTurnSearchCache<LiteSearchDetailedResult>();
  const dataVersion = String(store.mutationVersion);
  let hits: LiteHit[] = [];

  if (question) {
    const cacheKey = {
      query: question,
      domain,
      external: true,
      sourceIds: scope.sourceIds,
      at: io.now,
      knownAt: io.now,
      dataVersion,
    };
    const res = searchLoomDetailed(db, question, {
      ...scope,
      aliasIndex,
      at: io.now,
      knownAt: io.now,
      limit: 20,
    });
    searchCache.set(cacheKey, 20, res);
    hits = res.hits;
  } else if (pending.length > 0) {
    // Per-pending uniform high-signal term extraction (2-3 guaranteed slots per pending item)
    const slotsPerItem = pending.length <= 6 ? 3 : 2;
    const perItemTermGroups: string[][] = [];
    for (const p of pending) {
      const terms = extractHighSignalTermsForOriginal(p, slotsPerItem);
      if (terms.length > 0) perItemTermGroups.push(terms);
    }
    // Group into bounded structured queries (<= 5 terms per structured query) and round-robin merge hits
    const queryBatches: string[][] = [];
    for (const group of perItemTermGroups) {
      const last = queryBatches.at(-1);
      if (last && last.length + group.length <= 5 && perItemTermGroups.length > 6) {
        for (const t of group) {
          if (!last.some((x) => x.toLowerCase() === t.toLowerCase())) last.push(t);
        }
      } else {
        queryBatches.push([...group]);
      }
      if (queryBatches.length >= 12) break;
    }

    const branchResults: LiteHit[][] = [];
    for (const terms of queryBatches) {
      const structuredQuery = JSON.stringify({ v: 1, terms: terms.slice(0, 5), related: true });
      const cacheKey = {
        query: structuredQuery,
        domain,
        external: true,
        sourceIds: scope.sourceIds,
        at: io.now,
        knownAt: io.now,
        dataVersion,
      };
      const res = searchLoomDetailed(db, structuredQuery, {
        ...scope,
        aliasIndex,
        at: io.now,
        knownAt: io.now,
        limit: 16,
      });
      if (!res.error) {
        searchCache.set(cacheKey, 16, res);
        branchResults.push(res.hits);
      }
    }

    const merged = new Map<string, LiteHit>();
    let depth = 0;
    let addedInPass = true;
    while (addedInPass && merged.size < 28) {
      addedInPass = false;
      for (const list of branchResults) {
        if (depth < list.length) {
          addedInPass = true;
          const h = list[depth]!;
          const hitKey = `${h.kind}:${h.id}`;
          if (!merged.has(hitKey)) {
            merged.set(hitKey, h);
            if (merged.size >= 28) break;
          }
        }
      }
      depth += 1;
    }
    hits = [...merged.values()];
  }

  const isCorrectionBatch = pending.some(
    (o) => o.category === "agent_decision" && o.ingest_status === "pending"
  );
  if (isCorrectionBatch) {
    // A correction has already invalidated the old plan. Revisit only work linked to that correction.
    const ids = new Set(pending.map((o) => o.original_id));
    works.splice(0, works.length, ...works.filter((w) => refsOf(w).some((r) => ids.has(r.originalId))));
  }

  const related = (w: Work) =>
    pending.some(
      (o) =>
        (o.thread_key && o.thread_key === w.thread_key) ||
        (o.actor_id &&
          w.counterparty_id &&
          aliasIndex.areVerifiedSameEntity(o.actor_id, w.counterparty_id)) ||
        (o.actor_id &&
          w.counterparty_name &&
          aliasIndex.areVerifiedSameEntity(o.actor_id, w.counterparty_name)) ||
        (o.actor_name &&
          w.counterparty_id &&
          aliasIndex.areVerifiedSameEntity(o.actor_name, w.counterparty_id)) ||
        refsOf(w).some((r) => r.originalId === o.original_id)
    );

  const matchedTopicsLower = new Set<string>();
  for (const h of hits) {
    if (h.kind === "fact" && h.title.trim()) matchedTopicsLower.add(h.title.trim().toLowerCase());
  }
  for (const w of works) {
    if (related(w) && w.topic_key.trim()) matchedTopicsLower.add(w.topic_key.trim().toLowerCase());
  }

  // Deterministic counter-evidence Slot B: up to 6 recent 14d done/cancelled matching works
  const terminalCounterWorks = isCorrectionBatch
    ? []
    : queryRecentTerminalCounterWorks(db, {
        domain,
        now: io.now,
        pending,
        matchedTopics: matchedTopicsLower,
        aliasIndex,
        visible: baseVisible,
        maxResults: 6,
      });

  const activeSorted = works.sort((a, b) => Number(related(b)) - Number(related(a)));
  const terminalIds = new Set(terminalCounterWorks.map((w) => w.work_id));
  const primaryWorks = activeSorted.filter((w) => !terminalIds.has(w.work_id));
  const chosen = [
    ...primaryWorks.slice(0, Math.max(0, 40 - terminalCounterWorks.length)),
    ...terminalCounterWorks,
  ].slice(0, 40);

  const explicitWorks = options?.relatedWorks ?? [];
  const targets = extractTargetHints(
    pending,
    [...chosen.filter(related), ...explicitWorks],
    options?.extraTargets ?? []
  );
  const selectedFacts = selectApplicableFacts(db, {
    domain,
    now: io.now,
    visible: factVisible,
    hits,
    targets,
    verifiedAliases: aliasIndex,
    sourceIds: scope.sourceIds,
    external: true,
  });

  const picked = [...selectedFacts.facts];
  const pickedIds = new Set(picked.map((f) => f.fact_id));
  const exactMatchedTopics = new Set<string>();
  for (const f of picked) {
    if (!selectedFacts.fallbackFactIds.has(f.fact_id) && f.topic_key.trim()) {
      exactMatchedTopics.add(f.topic_key.trim());
    }
  }
  for (const w of chosen) {
    if (related(w) && w.topic_key.trim()) exactMatchedTopics.add(w.topic_key.trim());
  }

  // Ensure active supersession_key / owner-correction anchor facts for matched topic_keys are present in `picked`
  if (exactMatchedTopics.size > 0) {
    const expandedTargets = aliasIndex.expandVerifiedTargets(targets);
    const anchorRows = (
      db
        .prepare(
          `SELECT * FROM narrative_facts
           WHERE domain=? AND recorded_until IS NULL AND created_at<=?
             AND valid_from<=? AND (invalid_at IS NULL OR invalid_at>?)
             AND topic_key IN (SELECT value FROM json_each(?))
             AND ((supersession_key IS NOT NULL AND supersession_key<>'') OR correction_note<>'' OR basis_kind='owner')
           ORDER BY (correction_note<>'' OR basis_kind='owner') DESC, created_at DESC
           LIMIT 16`
        )
        .all(domain, io.now, io.now, io.now, JSON.stringify([...exactMatchedTopics])) as unknown as Fact[]
    ).filter(
      (f) =>
        factVisible(f) &&
        !isPreferenceStopped(f) &&
        !isNotificationPreference(f) &&
        isFactEligibleForTargetContext(f, expandedTargets, aliasIndex)
    );

    const anchorsToInsert: Fact[] = [];
    for (const anchor of anchorRows) {
      if (pickedIds.has(anchor.fact_id)) continue;
      pickedIds.add(anchor.fact_id);
      anchorsToInsert.push(anchor);
    }
    if (anchorsToInsert.length > 0) {
      // Insert right before fallback facts in a single splice to preserve SQL priority order
      const insertAt = Math.min(picked.length, selectedFacts.matchedFactCount);
      picked.splice(insertAt, 0, ...anchorsToInsert);
    }
  }

  const survivors = pending.flatMap((o) =>
    o.active
      ? []
      : store.db
          .prepare(
            `SELECT f.citations_json FROM narrative_facts f WHERE f.domain=? AND f.recorded_until IS NOT NULL AND EXISTS(SELECT 1 FROM json_each(f.citations_json) WHERE json_extract(value,'$.originalId')=?) ORDER BY f.recorded_until DESC LIMIT 12`
          )
          .all(domain, o.original_id)
          .flatMap((row) => refsOf({ citations_json: String(row.citations_json) }))
  );

  // Deterministic counter-evidence Slot A: up to 6 recent 7d owner replies / post-occurred_at thread replies
  const counterEvidenceOriginals = isCorrectionBatch
    ? []
    : queryCounterEvidenceOriginals(db, {
        domain,
        now: io.now,
        pending,
        aliasIndex,
        background,
        allowedDedicatedSources,
        maxResults: 6,
      });

  // Never pull context originals from step-3 unrelated recency fallback facts!
  const matchedFactsOnly = picked.filter((f) => !selectedFacts.fallbackFactIds.has(f.fact_id));
  const refs: LiteCitation[] = [
    ...survivors,
    ...counterEvidenceOriginals.map((o) => ({ originalId: o.original_id })),
    ...hits.flatMap((h) => (h.kind === "original" ? [{ originalId: h.id }] : [])),
    ...chosen.filter(related).flatMap((w) => refsOf(w)),
    ...matchedFactsOnly.flatMap((f) => refsOf(f)),
  ];

  const context = materials(db, domain, refs)
    .filter(
      (o) =>
        o.active &&
        !pending.some((p) => p.original_id === o.original_id) &&
        o.ingest_status !== "pending" &&
        o.observed_at <= io.now &&
        (!background || activeSource.get(o.source_id, domain)) &&
        (!allowedDedicatedSources || allowedDedicatedSources.has(o.source_id))
    )
    .slice(0, 18);

  const pendingCounterparties = [
    ...new Set([
      ...pending.filter((o) => o.origin_class !== "owner" && o.actor_id).map((o) => o.actor_id),
      ...explicitWorks.flatMap((w) => [w.counterparty_id, w.counterparty_name].filter(Boolean)),
      ...(options?.extraTargets ?? []).filter((t) => !t.startsWith("file:")),
    ]),
  ];
  const voiceSamples =
    pendingCounterparties.length > 0
      ? queryVerifiedVoiceSamples(db, domain, pendingCounterparties, {
          sourceIds: scope.sourceIds,
          aliasIndex,
          now: io.now,
        })
      : [];

  const candidateKeys = buildCandidateFactKeys(picked);

  return {
    domain,
    now: io.now,
    digestTime: io.digestTime,
    pending,
    os: [...pending, ...context],
    works: chosen,
    facts: picked,
    searchCache,
    priorityRuleCount: selectedFacts.priorityRuleCount,
    omittedRuleCount: selectedFacts.omittedRuleCount,
    omittedRuleTopics: selectedFacts.omittedRuleTopics,
    candidateKeys,
    fallbackFactIds: selectedFacts.fallbackFactIds,
    voiceSamples,
    allowedDedicatedSources,
  };
}
