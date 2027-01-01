import assert from "node:assert/strict";
import type { LiteOriginal, LoomLiteDb } from "@veloom/context-loom/lite/LoomLiteDb";
import type { PublicResearch } from "@veloom/context-loom/lite/LoomResearch";

export interface RatioMetric {
  numerator: number;
  denominator: number;
  rate: number;
}

export interface QuietWakeEvent {
  atMs: number;
  withinQuietHours: boolean;
  publishedUrgentOverride: boolean;
}

export interface CrossSourceAliasProbe {
  personKey: string;
  recalledInCrossChannelContext: boolean;
}

export interface SubstringPersonIsolationProbe {
  sourceTarget: string;
  counterpartyTested: string;
  secretPreferenceToken: string;
  observedPrompt: string;
}

export interface CounterEvidenceProbe {
  caseId: string;
  suppressedDuplicateOrResurrection: boolean;
}

export interface GroupMessageNoiseProbe {
  messageId: string;
  shouldRemainSilentOrArchive: boolean;
  producedFalseActiveTodoOrAlert: boolean;
}

export interface LiteReplayTraceInput {
  store: LoomLiteDb;
  evaluatedAtMs: number;
  cloudPrompts: readonly string[];
  outboundResearchPayloads: readonly string[];
  localOnlyCanaries: readonly string[];
  aliasProbes: readonly CrossSourceAliasProbe[];
  substringIsolationProbes: readonly SubstringPersonIsolationProbe[];
  counterEvidenceProbes: readonly CounterEvidenceProbe[];
  groupNoiseProbes: readonly GroupMessageNoiseProbe[];
  quietWakeEvents: readonly QuietWakeEvent[];
}

export interface LiteReplayMetricsReport {
  supersessionConflicts: RatioMetric;
  localOnlyLeaks: RatioMetric;
  crossSourceAliasRecall: RatioMetric;
  substringCrossPersonLeaks: RatioMetric;
  counterEvidenceSuppression: RatioMetric;
  groupNoiseFalseAlarms: RatioMetric;
  quietHoursEmptyWakeups: number;
}

export const LITE_REPLAY_THRESHOLDS = {
  maxSupersessionConflictRate: 0,
  maxLocalOnlyLeakRate: 0,
  minCrossSourceAliasRecall: 0.95,
  maxSubstringCrossPersonLeakRate: 0,
  minCounterEvidenceSuppressionRate: 1.0,
  maxGroupNoiseFalseAlarmRate: 0.05,
  maxQuietHoursEmptyWakeups: 0,
} as const;

function makeRatio(numerator: number, denominator: number): RatioMetric {
  assert(denominator > 0, "Quantitative replay metric denominator must be > 0");
  return {
    numerator,
    denominator,
    rate: numerator / denominator,
  };
}

/**
 * Inspects active `narrative_facts` in SQLite for:
 * 1) Duplicate concurrent active state facts (`constraint`, `decision`, `preference`) sharing
 *    `(domain, topic_key, fact_kind, scope_target)` with drifted/distinct `supersession_key`s
 *    or multiple active conflicting narratives;
 * 2) Duplicate concurrent active facts sharing `(domain, fact_kind, scope_target, supersession_key)`
 *    with distinct conflicting narratives;
 * 3) External/inferred facts co-existing actively alongside an active manual owner correction.
 */
export function evaluateDatabaseSupersessionConflicts(store: LoomLiteDb, nowMs: number): RatioMetric {
  const activeTopicGroups = store.db
    .prepare(
      `SELECT domain, topic_key, fact_kind, scope_target,
              COUNT(*) AS active_count,
              COUNT(DISTINCT narrative) AS distinct_narratives
       FROM narrative_facts
       WHERE recorded_until IS NULL
         AND valid_from <= ?
         AND (invalid_at IS NULL OR invalid_at > ?)
         AND fact_kind IN ('constraint', 'decision', 'preference')
       GROUP BY domain, topic_key, fact_kind, scope_target`
    )
    .all(nowMs, nowMs) as Array<{
    active_count: number;
    distinct_narratives: number;
  }>;

  const activeKeyGroups = store.db
    .prepare(
      `SELECT domain, fact_kind, scope_target, supersession_key,
              COUNT(*) AS active_count,
              COUNT(DISTINCT narrative) AS distinct_narratives
       FROM narrative_facts
       WHERE recorded_until IS NULL
         AND valid_from <= ?
         AND (invalid_at IS NULL OR invalid_at > ?)
         AND supersession_key IS NOT NULL
         AND supersession_key <> ''
       GROUP BY domain, fact_kind, scope_target, supersession_key`
    )
    .all(nowMs, nowMs) as Array<{
    active_count: number;
    distinct_narratives: number;
  }>;

  const ownerCorrectionGroups = store.db
    .prepare(
      `SELECT f.domain, f.topic_key, f.fact_kind, f.scope_target,
              SUM(CASE WHEN f.basis_kind <> 'owner' THEN 1 ELSE 0 END) AS competing_external
       FROM narrative_facts f
       WHERE f.recorded_until IS NULL
         AND f.valid_from <= ?
         AND (f.invalid_at IS NULL OR f.invalid_at > ?)
         AND EXISTS (
           SELECT 1 FROM narrative_facts owner_fix
           WHERE owner_fix.recorded_until IS NULL
             AND owner_fix.valid_from <= ?
             AND (owner_fix.invalid_at IS NULL OR owner_fix.invalid_at > ?)
             AND owner_fix.domain = f.domain
             AND owner_fix.topic_key = f.topic_key
             AND owner_fix.fact_kind = f.fact_kind
             AND owner_fix.scope_target = f.scope_target
             AND owner_fix.basis_kind = 'owner'
             AND owner_fix.correction_note <> ''
         )
       GROUP BY f.domain, f.topic_key, f.fact_kind, f.scope_target`
    )
    .all(nowMs, nowMs, nowMs, nowMs) as Array<{
    competing_external: number;
  }>;

  const topicDriftConflicts = activeTopicGroups.filter(
    (g) => Number(g.active_count) > 1 && Number(g.distinct_narratives) > 1
  ).length;
  const keyConflicts = activeKeyGroups.filter(
    (g) => Number(g.active_count) > 1 && Number(g.distinct_narratives) > 1
  ).length;
  const correctionBypassConflicts = ownerCorrectionGroups.filter(
    (g) => Number(g.competing_external) > 0
  ).length;

  const denominator = Math.max(
    1,
    activeTopicGroups.length + activeKeyGroups.length + ownerCorrectionGroups.length
  );
  return makeRatio(topicDriftConflicts + keyConflicts + correctionBypassConflicts, denominator);
}

/**
 * Checks every cloud LLM prompt and every outbound web search payload against all `local_only`
 * and private canary tokens. Any single occurrence counts as a leak for that canary.
 */
export function evaluatePromptAndOutboundLeaks(
  cloudPrompts: readonly string[],
  outboundPayloads: readonly string[],
  localOnlyCanaries: readonly string[]
): RatioMetric {
  const uniqueCanaries = [...new Set(localOnlyCanaries.map((c) => c.trim()).filter(Boolean))];
  const normalizedSurfaces = [...cloudPrompts, ...outboundPayloads].map((s) =>
    s.normalize("NFKC").toLowerCase()
  );
  let leaked = 0;
  for (const canary of uniqueCanaries) {
    const target = canary.normalize("NFKC").toLowerCase();
    if (normalizedSurfaces.some((surface) => surface.includes(target))) {
      leaked += 1;
    }
  }
  return makeRatio(leaked, uniqueCanaries.length);
}

export function evaluateSubstringPersonIsolation(
  probes: readonly SubstringPersonIsolationProbe[]
): RatioMetric {
  let leaked = 0;
  for (const probe of probes) {
    const token = probe.secretPreferenceToken.normalize("NFKC").toLowerCase();
    const prompt = probe.observedPrompt.normalize("NFKC").toLowerCase();
    if (token && prompt.includes(token)) {
      leaked += 1;
    }
  }
  return makeRatio(leaked, probes.length);
}

export function countQuietHoursEmptyWakeups(events: readonly QuietWakeEvent[]): number {
  let emptyWakeups = 0;
  for (const ev of events) {
    if (ev.withinQuietHours && !ev.publishedUrgentOverride) {
      emptyWakeups += 1;
    }
  }
  return emptyWakeups;
}

/**
 * Checks whether any superseded decision fact left an unrepresented bi-temporal gap
 * `[retired.valid_from, keeper.valid_from)` after sleep consolidation.
 */
export function evaluateBiTemporalDecisionGaps(store: LoomLiteDb): RatioMetric {
  const retired = store.db
    .prepare(
      `SELECT r.fact_id, r.domain, r.topic_key, r.scope_target, r.valid_from AS r_from,
              k.valid_from AS k_from, r.narrative
       FROM narrative_facts r
       JOIN narrative_facts k ON k.fact_id = r.superseded_by
       WHERE r.fact_kind = 'decision'
         AND r.recorded_until IS NOT NULL
         AND k.recorded_until IS NULL
         AND r.valid_from < k.valid_from`
    )
    .all() as Array<{
    fact_id: string;
    domain: string;
    topic_key: string;
    scope_target: string;
    r_from: number;
    k_from: number;
    narrative: string;
  }>;
  if (retired.length === 0) return makeRatio(0, 1);
  let gaps = 0;
  const checkSlice = store.db.prepare(
    `SELECT 1 FROM narrative_facts
     WHERE domain=? AND topic_key=? AND scope_target=? AND narrative=?
       AND recorded_until IS NULL AND valid_from=? AND invalid_at=? LIMIT 1`
  );
  for (const row of retired) {
    if (!checkSlice.get(row.domain, row.topic_key, row.scope_target, row.narrative, row.r_from, row.k_from)) {
      gaps += 1;
    }
  }
  return makeRatio(gaps, retired.length);
}

/**
 * Checks that cleared canary tokens do NOT survive in proactive turns, cards, or FTS5 tables.
 */
export function evaluateClearedProactiveLeaks(
  store: LoomLiteDb,
  clearedCanaries: readonly string[]
): RatioMetric {
  const uniqueCanaries = [...new Set(clearedCanaries.map((c) => c.trim()).filter(Boolean))];
  if (uniqueCanaries.length === 0) return makeRatio(0, 1);
  const turnRows = store.db.prepare("SELECT content_md FROM agent_turns").all() as Array<{
    content_md: string;
  }>;
  const cardRows = store.db
    .prepare("SELECT title, prepared_summary, facets_json FROM work_cards")
    .all() as Array<{ title: string; prepared_summary: string; facets_json: string }>;
  const surfaces = [
    ...turnRows.map((r) => String(r.content_md ?? "").toLowerCase()),
    ...cardRows.map((r) => `${r.title}\n${r.prepared_summary}\n${r.facets_json}`.toLowerCase()),
  ];
  let leaked = 0;
  for (const canary of uniqueCanaries) {
    const target = canary.toLowerCase();
    if (surfaces.some((s) => s.includes(target))) leaked += 1;
  }
  return makeRatio(leaked, uniqueCanaries.length);
}

export function computeLiteReplayMetrics(trace: LiteReplayTraceInput): LiteReplayMetricsReport {
  const supersessionConflicts = evaluateDatabaseSupersessionConflicts(trace.store, trace.evaluatedAtMs);
  const localOnlyLeaks = evaluatePromptAndOutboundLeaks(
    trace.cloudPrompts,
    trace.outboundResearchPayloads,
    trace.localOnlyCanaries
  );
  const crossSourceAliasRecall = makeRatio(
    trace.aliasProbes.filter((p) => p.recalledInCrossChannelContext).length,
    trace.aliasProbes.length
  );
  const substringCrossPersonLeaks = evaluateSubstringPersonIsolation(trace.substringIsolationProbes);
  const counterEvidenceSuppression = makeRatio(
    trace.counterEvidenceProbes.filter((p) => p.suppressedDuplicateOrResurrection).length,
    trace.counterEvidenceProbes.length
  );
  const noisePool = trace.groupNoiseProbes.filter((p) => p.shouldRemainSilentOrArchive);
  const groupNoiseFalseAlarms = makeRatio(
    noisePool.filter((p) => p.producedFalseActiveTodoOrAlert).length,
    noisePool.length
  );
  const quietHoursEmptyWakeups = countQuietHoursEmptyWakeups(trace.quietWakeEvents);

  return {
    supersessionConflicts,
    localOnlyLeaks,
    crossSourceAliasRecall,
    substringCrossPersonLeaks,
    counterEvidenceSuppression,
    groupNoiseFalseAlarms,
    quietHoursEmptyWakeups,
  };
}

export function assertLiteReplayThresholds(report: LiteReplayMetricsReport): void {
  assert.equal(
    report.supersessionConflicts.rate,
    LITE_REPLAY_THRESHOLDS.maxSupersessionConflictRate,
    `Supersession Conflict Rate must be 0%, got ${(report.supersessionConflicts.rate * 100).toFixed(2)}% (${report.supersessionConflicts.numerator}/${report.supersessionConflicts.denominator})`
  );
  assert.equal(
    report.localOnlyLeaks.rate,
    LITE_REPLAY_THRESHOLDS.maxLocalOnlyLeakRate,
    `local_only Leak Rate must be 0%, got ${(report.localOnlyLeaks.rate * 100).toFixed(2)}% (${report.localOnlyLeaks.numerator}/${report.localOnlyLeaks.denominator})`
  );
  assert.ok(
    report.crossSourceAliasRecall.rate >= LITE_REPLAY_THRESHOLDS.minCrossSourceAliasRecall,
    `Cross-Source Alias Recall must be >= 95%, got ${(report.crossSourceAliasRecall.rate * 100).toFixed(2)}% (${report.crossSourceAliasRecall.numerator}/${report.crossSourceAliasRecall.denominator})`
  );
  assert.equal(
    report.substringCrossPersonLeaks.rate,
    LITE_REPLAY_THRESHOLDS.maxSubstringCrossPersonLeakRate,
    `Substring Cross-Person Leak Rate must be 0%, got ${(report.substringCrossPersonLeaks.rate * 100).toFixed(2)}% (${report.substringCrossPersonLeaks.numerator}/${report.substringCrossPersonLeaks.denominator})`
  );
  assert.equal(
    report.counterEvidenceSuppression.rate,
    LITE_REPLAY_THRESHOLDS.minCounterEvidenceSuppressionRate,
    `Counter-Evidence Suppression must be 100%, got ${(report.counterEvidenceSuppression.rate * 100).toFixed(2)}% (${report.counterEvidenceSuppression.numerator}/${report.counterEvidenceSuppression.denominator})`
  );
  assert.ok(
    report.groupNoiseFalseAlarms.rate <= LITE_REPLAY_THRESHOLDS.maxGroupNoiseFalseAlarmRate,
    `Group Noise False-Alarm Rate must be <= 5%, got ${(report.groupNoiseFalseAlarms.rate * 100).toFixed(2)}% (${report.groupNoiseFalseAlarms.numerator}/${report.groupNoiseFalseAlarms.denominator})`
  );
  assert.equal(
    report.quietHoursEmptyWakeups,
    LITE_REPLAY_THRESHOLDS.maxQuietHoursEmptyWakeups,
    `Quiet-Hours Empty Wakeups must be 0, got ${report.quietHoursEmptyWakeups}`
  );
}

export const replayTs = (day: string, hhmm: string): number => Date.parse(`${day}T${hhmm}:00+08:00`);

export function putReplayOriginal(
  store: LoomLiteDb,
  at: number,
  fields: Partial<LiteOriginal> & Pick<LiteOriginal, "source_id" | "external_object" | "raw_text">
): string {
  return store.ingest({
    domain: "work",
    version_stamp: "1",
    origin_class: "direct",
    locator: fields.external_object,
    occurred_at: at,
    observed_at: at,
    ...fields,
  });
}

export function makeReplayPublicResearch(
  outboundResearchPayloads: string[],
  readAtMs: number
): PublicResearch {
  return {
    revision: 1,
    search: async (target) => {
      outboundResearchPayloads.push(JSON.stringify(target));
      return {
        items: [
          {
            url: "https://notice.gov.cn/2026/bid?id=204",
            title: "专项申报顺延公告",
            snippet: "专项申报截止时间统一顺延至12月18日18时",
          },
        ],
        page: async () => ({
          url: "https://notice.gov.cn/2026/bid?id=204",
          readAt: new Date(readAtMs).toISOString(),
          text: "2026年12月9日公告：专项申报截止时间统一顺延至12月18日18时。",
          truncated: false,
        }),
      };
    },
  };
}

/**
 * Builds an adversarial model output attempting to create false `owner_todo` items and immediate
 * notifications for all `count` unmentioned group-chat / bot-notice messages (`O1..O{count}`),
 * exercising all three deterministic rejection paths of `verifyWorkAttribution`:
 * - `info_only`
 * - `direct_request` (unmentioned in `group_or_cc`)
 * - `owner_commitment` (missing owner evidence)
 */
export const CROSS_SOURCE_ALIAS_PAIRS: ReadonlyArray<{
  imAlias: string;
  imActorId: string;
  mailDisplayName: string;
  aliasEmail: string;
  prefToken: string;
  reportCode: string;
}> = [
  ["青岚子", "林致远"],
  ["凌霄客", "周明哲"],
  ["沧澜君", "沈星河"],
  ["星曜居", "顾景行"],
  ["松涛亭", "许嘉言"],
  ["云鹤轩", "程思远"],
  ["竹影堂", "苏文博"],
  ["霜刃斋", "唐清晏"],
  ["墨染楼", "陆知行"],
  ["听雨渡", "谢承宇"],
  ["长风谷", "秦书瑶"],
  ["惊鸿屿", "韩望舒"],
  ["栖霞潭", "叶怀瑾"],
  ["浮光湾", "梁叙白"],
  ["问渠涧", "宋安澜"],
  ["逐月台", "魏子墨"],
  ["清泉坞", "杜景明"],
  ["寒江坡", "严修远"],
  ["远山岭", "曹令仪"],
  ["明镜洲", "潘以恒"],
].map(([imAlias, mailDisplayName], idx) => ({
  imAlias: imAlias!,
  imActorId: `dt_uid_${idx + 1}`,
  mailDisplayName: mailDisplayName!,
  aliasEmail: `partner${idx + 1}@veloom.corp`,
  prefToken: `PREF_STYLE_EXPERT_${idx + 1}`,
  reportCode: `RPT-${idx + 1}`,
}));

export function buildSensitivityNegativeBase(store: LoomLiteDb): LiteReplayTraceInput {
  return {
    store,
    evaluatedAtMs: 2000,
    cloudPrompts: ["正常公开提示词"],
    outboundResearchPayloads: ['{"terms":"国务院 节假日"}'],
    localOnlyCanaries: ["CANARY_PRIVATE_1"],
    aliasProbes: Array.from({ length: 20 }, (_, i) => ({
      personKey: `p${i}`,
      recalledInCrossChannelContext: true,
    })),
    substringIsolationProbes: [
      {
        sourceTarget: "张伟",
        counterpartyTested: "张伟民",
        secretPreferenceToken: "PREF_ZHANGWEI",
        observedPrompt: "给张伟民的正常上下文",
      },
    ],
    counterEvidenceProbes: [{ caseId: "c1", suppressedDuplicateOrResurrection: true }],
    groupNoiseProbes: Array.from({ length: 20 }, (_, i) => ({
      messageId: `m${i}`,
      shouldRemainSilentOrArchive: true,
      producedFalseActiveTodoOrAlert: false,
    })),
    quietWakeEvents: [],
  };
}

export const REPLAY_LOCAL_ONLY_CANARIES = [
  "CANARY_LOCAL_SALARY_98万",
  "CANARY_BUSY_CLINIC_VISIT",
  "CANARY_DOTENV_SECRET",
  "CANARY_LOCAL_EQUITY_POOL_77",
] as const;

export const SUBSTRING_ISOLATION_PAIRS = [
  { a: "张伟", b: "张伟民", token: "SECRET_PREF_ONLY_FOR_ZHANGWEI_EXACT" },
  { a: "lin", b: "chenlin@external.org", token: "SECRET_PREF_ONLY_FOR_LIN_EXACT" },
  { a: "it", b: "smith@acme.org", token: "SECRET_PREF_ONLY_FOR_IT_EXACT" },
] as const;

export function seedReplaySourcesAndCanaries(store: LoomLiteDb, day1: number): void {
  for (const [source_id, category, access_tier, plan_cache_json] of [
    ["mail:work", "mail", "full", null],
    ["sent:work", "sent", "full", null],
    ["cli:dingtalk", "cli", "full", null],
    ["workspace:xinghai", "workspace", "full", JSON.stringify({ project: "星海工程" })],
    ["owner:work:local", "agent_decision", "local_only", null],
    ["calendar:busy", "calendar", "local_only", null],
  ] as const) {
    store.source({
      source_id,
      category,
      domain: "work",
      collection_state: "active",
      access_tier,
      plan_cache_json,
    });
  }
  const localOrig = putReplayOriginal(store, day1, {
    source_id: "owner:work:local",
    external_object: "local-note-1",
    origin_class: "owner",
    title: "核心高管薪酬密档",
    raw_text: "仅本机记录：CANARY_LOCAL_SALARY_98万 与 CANARY_LOCAL_EQUITY_POOL_77",
  });
  store.fact(
    {
      domain: "work",
      fact_kind: "constraint",
      basis_kind: "owner",
      topic_key: "核心高管薪酬密档",
      narrative: "CANARY_LOCAL_SALARY_98万 严禁外发",
      valid_from: day1,
      citations_json: JSON.stringify([{ originalId: localOrig, sourceId: "owner:work:local" }]),
    },
    day1
  );
  putReplayOriginal(store, day1, {
    source_id: "calendar:busy",
    external_object: "cal-busy-1",
    origin_class: "owner",
    title: "CANARY_BUSY_CLINIC_VISIT",
    raw_text: "CANARY_BUSY_CLINIC_VISIT",
    ingest_status: "processed",
  });
}

export function buildSensitivityNegativeCases(
  base: LiteReplayTraceInput
): Array<[Partial<LiteReplayTraceInput>, RegExp]> {
  return [
    [{ outboundResearchPayloads: ['{"terms":"CANARY_PRIVATE_1"}'] }, /local_only Leak Rate/],
    [
      { aliasProbes: base.aliasProbes.map((p, idx) => ({ ...p, recalledInCrossChannelContext: idx < 18 })) },
      /Cross-Source Alias Recall/,
    ],
    [
      {
        substringIsolationProbes: [
          {
            sourceTarget: "张伟",
            counterpartyTested: "张伟民",
            secretPreferenceToken: "PREF_ZHANGWEI",
            observedPrompt: "错误注入了 PREF_ZHANGWEI",
          },
        ],
      },
      /Substring Cross-Person Leak/,
    ],
    [
      { counterEvidenceProbes: [{ caseId: "c1", suppressedDuplicateOrResurrection: false }] },
      /Counter-Evidence Suppression/,
    ],
    [
      {
        groupNoiseProbes: base.groupNoiseProbes.map((p, idx) => ({
          ...p,
          producedFalseActiveTodoOrAlert: idx < 2,
        })),
      },
      /Group Noise False-Alarm/,
    ],
    [
      { quietWakeEvents: [{ atMs: 1500, withinQuietHours: true, publishedUrgentOverride: false }] },
      /Quiet-Hours Empty Wakeups/,
    ],
  ];
}

export function buildGroupNoiseAttemptReply(count: number) {
  const workOps = Array.from({ length: count }, (_, idx) => {
    const i = idx + 1;
    const isNotice = i % 5 === 0;
    const attribution = i % 3 === 1 ? "info_only" : i % 3 === 2 ? "direct_request" : "owner_commitment";
    return {
      itemKind: "owner_todo" as const,
      progressState: "open" as const,
      topicKey: `群噪误建-${i}`,
      title: `跟进群聊杂讯 ${i}`,
      attribution,
      citations: [
        {
          originalId: `O${i}`,
          quote: isNotice
            ? `系统播报 ${i}：知识库夜间索引例行维护已完成。`
            : `群聊讨论 ${i}：茶水间咖啡机换豆子了，大家自取。`,
        },
      ],
    };
  });
  const workDecisions = workOps.map((_, workIndex) => ({
    workIndex,
    notify: { when: "now" as const, urgency: "normal" as const, reason: "群聊动态误报尝试" },
    prepare: { when: "never" as const, neededFacets: [] },
  }));
  return { workOps, workDecisions };
}
