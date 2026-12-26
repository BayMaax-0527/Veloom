import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type {
  ProviderId,
  UsageDailyPoint,
  UsageEventInput,
  UsageModelBreakdown,
  UsageProviderBreakdown,
  UsageRange,
  UsageRollup,
  UsageSource,
  UsageStatsSummary,
} from "@veloom/shared/Types.js";
import { runTransaction } from "./DatabaseSchema.js";

function usageSource(value: unknown): UsageSource {
  return value === "schedule" ||
    value === "loom_manual" ||
    value === "loom_auto" ||
    value === "loom_post_chat"
    ? value
    : "chat";
}

function parseUsageCharges(raw: unknown): Record<string, number> {
  if (typeof raw !== "string" || !raw.trim()) return Object.create(null);
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return Object.create(null);
    const safe: Record<string, number> = Object.create(null);
    for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
      const code = key.trim().toUpperCase();
      if (!/^[A-Z]{3}$/.test(code)) continue;
      const num = typeof val === "number" ? val : Number(val);
      if (Number.isFinite(num) && num >= 0) {
        safe[code] = num;
      }
    }
    return safe;
  } catch {
    return Object.create(null);
  }
}

function emptyUsageRollup(): UsageRollup {
  return {
    reportedTokenTurns: 0,
    costsByCurrency: Object.create(null),
    costAmount: null,
    costCurrency: null,
  };
}

function addUsageReceipt(
  rollup: UsageRollup,
  tokensReported: boolean,
  amount: number | null,
  currency: string | null,
  compensation?: Record<string, number>
) {
  if (tokensReported) rollup.reportedTokenTurns += 1;
  if (amount === null || !currency) return;
  const sums = rollup.costsByCurrency;
  const previous = sums[currency] ?? 0;
  // Use compensated summation for the budget totals, keeping sub-cent charges intact.
  const adjusted = amount - (compensation?.[currency] ?? 0);
  sums[currency] = previous + adjusted;
  if (compensation) compensation[currency] = sums[currency] - previous - adjusted;
  const singleCurrency = Object.keys(sums).length === 1;
  rollup.costCurrency = singleCurrency ? currency : null;
  rollup.costAmount = singleCurrency ? sums[currency] : null;
}

export function recordUsageEvent(
  db: DatabaseSync,
  input: UsageEventInput,
  createdAtOverride?: string
): string {
  const id = randomUUID();
  const createdAt = createdAtOverride ?? new Date().toISOString();
  const validCount = (n?: number | null): n is number =>
    typeof n === "number" && Number.isFinite(n) && n >= 0;
  const safeInt = (n?: number | null): number => (validCount(n) ? Math.round(n) : 0);
  const inputTokens = safeInt(input.inputTokens);
  const outputTokens = safeInt(input.outputTokens);
  const thoughtTokens = safeInt(input.thoughtTokens);
  const cachedTokens = safeInt(input.cachedTokens);
  const totalTokens = validCount(input.totalTokens)
    ? safeInt(input.totalTokens)
    : inputTokens + outputTokens + thoughtTokens;
  const reported =
    input.tokensReported ??
    [input.totalTokens, input.inputTokens, input.outputTokens, input.thoughtTokens, input.cachedTokens].some(
      validCount
    );
  const contextUsed = safeInt(input.contextUsed);
  const contextSize = safeInt(input.contextSize);
  const searchCount = safeInt(input.searchCount);
  const durationMs = safeInt(input.durationMs);
  const optInt = (n?: number | null): number | null => (validCount(n) ? Math.round(n) : null);
  const charges = Object.entries(input.costsByCurrency ?? {}).filter(
    ([code, value]) => /^[A-Z]{3}$/.test(code) && validCount(value)
  );
  const reportedCost =
    charges.length > 1
      ? null
      : charges.length === 1
        ? charges[0][1]
        : typeof input.costAmount === "number" && Number.isFinite(input.costAmount) && input.costAmount >= 0
          ? input.costAmount
          : null;
  const costCurrency =
    reportedCost !== null ? (charges[0]?.[0] || input.costCurrency?.trim() || "USD").toUpperCase() : null;
  const cumulativeSession = reportedCost !== null ? input.cumulativeCostSessionId || null : null;

  return runTransaction(db, () => {
    let costAmount = reportedCost;
    if (cumulativeSession && costCurrency && reportedCost !== null) {
      const previous = db
        .prepare(
          `SELECT MAX(cumulative_cost_amount) AS amount FROM usage_events
           WHERE provider_id = ? AND cumulative_cost_session_id = ? AND cost_currency = ?`
        )
        .get(input.providerId, cumulativeSession, costCurrency) as { amount: number | null };
      costAmount = Math.max(0, reportedCost - (previous.amount ?? 0));
    }
    db.prepare(
      `INSERT INTO usage_events (
         id, session_id, project_id, source, provider_id, model_id,
         input_tokens, output_tokens, thought_tokens, cached_tokens, total_tokens, tokens_reported,
         context_used, context_size, cost_amount, cost_currency, cost_estimated,
         cumulative_cost_session_id, cumulative_cost_amount, search_count, duration_ms,
         turn_id, actor_kind, ttft_ms, tool_duration_ms, approval_wait_ms, mcp_connect_ms, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      input.sessionId ?? null,
      input.projectId ?? null,
      usageSource(input.source),
      input.providerId,
      input.modelId?.trim() || null,
      inputTokens,
      outputTokens,
      thoughtTokens,
      cachedTokens,
      totalTokens,
      Number(reported),
      contextUsed,
      contextSize,
      costAmount,
      costCurrency,
      Number(Boolean(input.costEstimated && costAmount !== null)),
      cumulativeSession,
      cumulativeSession ? reportedCost : null,
      searchCount,
      durationMs,
      input.turnId?.trim() || null,
      input.actorKind?.trim() || null,
      optInt(input.ttftMs),
      optInt(input.toolDurationMs),
      optInt(input.approvalWaitMs),
      optInt(input.mcpConnectMs),
      createdAt
    );
    if (charges.length > 1) {
      db.prepare("INSERT INTO usage_breakdowns(usage_id,charges) VALUES(?,?)").run(
        id,
        JSON.stringify(Object.fromEntries(charges))
      );
    }
    return id;
  });
}

// Budget checks only need USD receipts and their coverage, never charts or session history.
export function getBudgetTotals(db: DatabaseSync, range: "today" | "30d") {
  const now = new Date();
  const since = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() - (range === "today" ? 0 : 29)
  ).toISOString();
  const result = db
    .prepare(`SELECT count(*) AS turns,
   count(*) FILTER(WHERE NOT verified) AS usdUnverifiedTurns,
   count(*) FILTER(WHERE NOT verified AND source IN ('loom_manual','loom_auto','loom_post_chat')) AS loomUsdUnverifiedTurns,
   sum(CASE WHEN abs(amount)<10000 THEN cast(round(amount*1e9) AS INTEGER) ELSE 0 END) AS scaled,
   sum(CASE WHEN abs(amount)<10000 THEN amount-round(amount*1e9)/1e9 ELSE amount END) AS residual
 FROM (SELECT source,cost_amount IS NOT NULL AND upper(coalesce(cost_currency,''))='USD' AS verified,
 CASE WHEN upper(cost_currency)='USD' THEN cost_amount END AS amount FROM usage_events WHERE created_at>=?)`)
    .get(since)!;
  const totals = {
    ...emptyUsageRollup(),
    turns: Number(result.turns),
    usdUnverifiedTurns: Number(result.usdUnverifiedTurns),
    loomUsdUnverifiedTurns: Number(result.loomUsdUnverifiedTurns),
  };
  const compensation: Record<string, number> = {};
  if (result.residual != null)
    addUsageReceipt(
      totals,
      false,
      Number(result.scaled) / 1e9 + Number(result.residual),
      "USD",
      compensation
    );
  const extras = db
    .prepare(
      "SELECT b.charges FROM usage_breakdowns b JOIN usage_events u ON u.id=b.usage_id WHERE u.created_at>=?"
    )
    .iterate(since);
  for (const row of extras)
    addUsageReceipt(totals, false, parseUsageCharges(row.charges).USD ?? null, "USD", compensation);
  return totals;
}
export function queryUsage(
  this: { getRawDatabase(): DatabaseSync },
  range: UsageRange,
  projectId?: string | null
): UsageStatsSummary;
export function queryUsage(
  this: { getRawDatabase(): DatabaseSync },
  range: "today" | "30d",
  projectId: null,
  detail: "budget"
): { totals: ReturnType<typeof getBudgetTotals> };
export function queryUsage(
  this: { getRawDatabase(): DatabaseSync },
  range: UsageRange,
  projectId?: string | null,
  detail?: "budget"
) {
  const db = this.getRawDatabase();
  if (detail === "budget" && (range === "today" || range === "30d"))
    return { totals: getBudgetTotals(db, range) };
  return getUsageStats(db, range, projectId);
}
export function getUsageStats(
  db: DatabaseSync,
  range: UsageRange,
  projectId?: string | null
): UsageStatsSummary {
  const now = new Date();
  const localDayStart = (daysBack: number): Date =>
    new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysBack, 0, 0, 0, 0);
  const formatLocalDate = (d: Date): string => {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  };

  const daysSpan = range === "today" ? 1 : range === "7d" ? 7 : range === "30d" ? 30 : 0;
  const sinceIso = daysSpan > 0 ? localDayStart(daysSpan - 1).toISOString() : null;

  const whereParts: string[] = [];
  const params: Array<string | number> = [];
  if (sinceIso) {
    whereParts.push("u.created_at >= ?");
    params.push(sinceIso);
  }
  if (projectId) {
    whereParts.push("u.project_id = ?");
    params.push(projectId);
  }
  const whereClause = whereParts.length > 0 ? `WHERE ${whereParts.join(" AND ")}` : "";
  const whereAnd = (extra: string): string =>
    whereClause ? `${whereClause} AND ${extra}` : `WHERE ${extra}`;
  const reportedSql =
    "COALESCE(u.tokens_reported, (u.total_tokens > 0 OR u.input_tokens > 0 OR u.output_tokens > 0)) != 0";
  const modelExpr =
    "CASE WHEN u.model_id IS NOT NULL AND u.model_id != '' THEN u.model_id ELSE '默认模型' END";
  const dayExpr = "COALESCE(date(u.created_at, 'localtime'), substr(u.created_at, 1, 10))";

  const totals = {
    turns: 0,
    chatTurns: 0,
    loomTurns: 0,
    usdUnverifiedTurns: 0,
    loomUsdUnverifiedTurns: 0,
    scheduleRuns: 0,
    inputTokens: 0,
    outputTokens: 0,
    thoughtTokens: 0,
    cachedTokens: 0,
    totalTokens: 0,
    searchCount: 0,
    maxContextUsed: 0,
    maxContextSize: 0,
    ...emptyUsageRollup(),
    avgDurationMs: 0,
    cacheHitRate: null as number | null,
  };
  const cliOnlyTotals = {
    turns: 0,
    totalTokens: 0,
    ...emptyUsageRollup(),
  };
  let totalDurationMs = 0;
  const compensation: Record<string, number> = Object.create(null);

  const summaryRows = db
    .prepare(
      `SELECT
         CASE WHEN u.provider_id LIKE 'api:%' THEN 1 ELSE 0 END AS is_api,
         COUNT(*) AS turns,
         SUM(CASE WHEN u.source = 'schedule' THEN 1 ELSE 0 END) AS schedule_runs,
         SUM(CASE WHEN u.source IN ('loom_manual', 'loom_auto', 'loom_post_chat') THEN 1 ELSE 0 END) AS loom_turns,
         SUM(CASE WHEN u.source NOT IN ('schedule', 'loom_manual', 'loom_auto', 'loom_post_chat') THEN 1 ELSE 0 END) AS chat_turns,
         SUM(CASE WHEN u.cost_amount IS NULL OR UPPER(COALESCE(u.cost_currency, '')) != 'USD' THEN 1 ELSE 0 END) AS usd_unverified_turns,
         SUM(CASE WHEN u.source IN ('loom_manual', 'loom_auto', 'loom_post_chat')
                  AND (u.cost_amount IS NULL OR UPPER(COALESCE(u.cost_currency, '')) != 'USD') THEN 1 ELSE 0 END) AS loom_usd_unverified_turns,
         COALESCE(SUM(u.input_tokens), 0) AS input_tokens,
         COALESCE(SUM(u.output_tokens), 0) AS output_tokens,
         COALESCE(SUM(u.thought_tokens), 0) AS thought_tokens,
         COALESCE(SUM(u.cached_tokens), 0) AS cached_tokens,
         COALESCE(SUM(u.total_tokens), 0) AS total_tokens,
         COALESCE(SUM(CASE WHEN COALESCE(u.search_count, 0) > 0 THEN ROUND(u.search_count) ELSE 0 END), 0) AS search_count,
         COALESCE(SUM(u.duration_ms), 0) AS duration_ms,
         COALESCE(SUM(CASE WHEN ${reportedSql} THEN 1 ELSE 0 END), 0) AS reported_token_turns
       FROM usage_events u
       ${whereClause}
       GROUP BY is_api`
    )
    .all(...params) as Array<Record<string, unknown>>;

  for (const r of summaryRows) {
    const isApi = Number(r.is_api ?? 0) === 1;
    const turns = Number(r.turns ?? 0);
    const totalTokens = Number(r.total_tokens ?? 0);
    const reportedTokenTurns = Number(r.reported_token_turns ?? 0);
    totals.turns += turns;
    totals.scheduleRuns += Number(r.schedule_runs ?? 0);
    totals.loomTurns += Number(r.loom_turns ?? 0);
    totals.chatTurns += Number(r.chat_turns ?? 0);
    totals.usdUnverifiedTurns += Number(r.usd_unverified_turns ?? 0);
    totals.loomUsdUnverifiedTurns += Number(r.loom_usd_unverified_turns ?? 0);
    totals.inputTokens += Number(r.input_tokens ?? 0);
    totals.outputTokens += Number(r.output_tokens ?? 0);
    totals.thoughtTokens += Number(r.thought_tokens ?? 0);
    totals.cachedTokens += Number(r.cached_tokens ?? 0);
    totals.totalTokens += totalTokens;
    totals.searchCount += Math.max(0, Math.round(Number(r.search_count ?? 0)));
    totals.reportedTokenTurns += reportedTokenTurns;
    totalDurationMs += Number(r.duration_ms ?? 0);
    if (!isApi) {
      cliOnlyTotals.turns += turns;
      cliOnlyTotals.totalTokens += totalTokens;
      cliOnlyTotals.reportedTokenTurns += reportedTokenTurns;
    }
  }
  totals.avgDurationMs = totals.turns > 0 ? Math.round(totalDurationMs / totals.turns) : 0;
  totals.cacheHitRate =
    totals.inputTokens > 0
      ? Math.min(1, Math.round((totals.cachedTokens / totals.inputTokens) * 1000) / 1000)
      : null;

  const maxCtxRow = db
    .prepare(
      `SELECT u.context_used, u.context_size
       FROM usage_events u
       ${whereAnd("u.context_used > 0")}
       ORDER BY u.context_used DESC, u.created_at DESC
       LIMIT 1`
    )
    .get(...params) as { context_used?: number; context_size?: number } | undefined;
  if (maxCtxRow) {
    totals.maxContextUsed = Number(maxCtxRow.context_used ?? 0);
    totals.maxContextSize = Number(maxCtxRow.context_size ?? 0);
  }

  const providerMap = new Map<ProviderId, UsageProviderBreakdown>();
  const providerRows = db
    .prepare(
      `SELECT
         u.provider_id,
         COUNT(*) AS turns,
         SUM(CASE WHEN u.source = 'schedule' THEN 1 ELSE 0 END) AS schedule_runs,
         COALESCE(SUM(u.input_tokens), 0) AS input_tokens,
         COALESCE(SUM(u.output_tokens), 0) AS output_tokens,
         COALESCE(SUM(u.thought_tokens), 0) AS thought_tokens,
         COALESCE(SUM(u.cached_tokens), 0) AS cached_tokens,
         COALESCE(SUM(u.total_tokens), 0) AS total_tokens,
         COALESCE(SUM(u.duration_ms), 0) AS duration_ms,
         COALESCE(SUM(CASE WHEN ${reportedSql} THEN 1 ELSE 0 END), 0) AS reported_token_turns,
         MAX(u.created_at) AS last_used_at
       FROM usage_events u
       ${whereClause}
       GROUP BY u.provider_id`
    )
    .all(...params) as Array<Record<string, unknown>>;

  for (const r of providerRows) {
    const providerId = String(r.provider_id) as ProviderId;
    const turns = Number(r.turns ?? 0);
    const durationSum = Number(r.duration_ms ?? 0);
    providerMap.set(providerId, {
      providerId,
      kind: providerId.startsWith("api:") ? "api" : "acp",
      turns,
      scheduleRuns: Number(r.schedule_runs ?? 0),
      inputTokens: Number(r.input_tokens ?? 0),
      outputTokens: Number(r.output_tokens ?? 0),
      thoughtTokens: Number(r.thought_tokens ?? 0),
      cachedTokens: Number(r.cached_tokens ?? 0),
      totalTokens: Number(r.total_tokens ?? 0),
      maxContextUsed: 0,
      maxContextSize: 0,
      ...emptyUsageRollup(),
      reportedTokenTurns: Number(r.reported_token_turns ?? 0),
      avgDurationMs: turns > 0 ? Math.round(durationSum / turns) : 0,
      lastUsedAt: r.last_used_at ? String(r.last_used_at) : null,
    });
  }

  const providerCtxRows = db
    .prepare(
      `WITH ranked_ctx AS (
         SELECT u.provider_id, u.context_used, u.context_size,
                ROW_NUMBER() OVER (PARTITION BY u.provider_id ORDER BY u.context_used DESC, u.created_at DESC) AS rn
         FROM usage_events u
         ${whereAnd("u.context_used > 0")}
       )
       SELECT provider_id, context_used, context_size FROM ranked_ctx WHERE rn = 1`
    )
    .all(...params) as Array<Record<string, unknown>>;
  for (const r of providerCtxRows) {
    const item = providerMap.get(String(r.provider_id) as ProviderId);
    if (item) {
      item.maxContextUsed = Number(r.context_used ?? 0);
      item.maxContextSize = Number(r.context_size ?? 0);
    }
  }

  const modelMap = new Map<string, UsageModelBreakdown>();
  const modelRows = db
    .prepare(
      `SELECT
         u.provider_id,
         ${modelExpr} AS model_id,
         COUNT(*) AS turns,
         COALESCE(SUM(u.input_tokens), 0) AS input_tokens,
         COALESCE(SUM(u.output_tokens), 0) AS output_tokens,
         COALESCE(SUM(u.total_tokens), 0) AS total_tokens,
         COALESCE(SUM(CASE WHEN ${reportedSql} THEN 1 ELSE 0 END), 0) AS reported_token_turns,
         MAX(u.created_at) AS last_used_at
       FROM usage_events u
       ${whereClause}
       GROUP BY u.provider_id, ${modelExpr}`
    )
    .all(...params) as Array<Record<string, unknown>>;

  for (const r of modelRows) {
    const providerId = String(r.provider_id) as ProviderId;
    const modelId = String(r.model_id);
    modelMap.set(`${providerId}::${modelId}`, {
      providerId,
      modelId,
      turns: Number(r.turns ?? 0),
      inputTokens: Number(r.input_tokens ?? 0),
      outputTokens: Number(r.output_tokens ?? 0),
      totalTokens: Number(r.total_tokens ?? 0),
      ...emptyUsageRollup(),
      reportedTokenTurns: Number(r.reported_token_turns ?? 0),
      lastUsedAt: r.last_used_at ? String(r.last_used_at) : null,
    });
  }

  const dailyMap = new Map<string, UsageDailyPoint>();
  if (daysSpan > 0) {
    for (let i = daysSpan - 1; i >= 0; i -= 1) {
      const key = formatLocalDate(localDayStart(i));
      dailyMap.set(key, {
        date: key,
        turns: 0,
        scheduleRuns: 0,
        totalTokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        ...emptyUsageRollup(),
      });
    }
  }

  const dailyRows = db
    .prepare(
      `SELECT
         ${dayExpr} AS day_key,
         COUNT(*) AS turns,
         SUM(CASE WHEN u.source = 'schedule' THEN 1 ELSE 0 END) AS schedule_runs,
         COALESCE(SUM(u.total_tokens), 0) AS total_tokens,
         COALESCE(SUM(u.input_tokens), 0) AS input_tokens,
         COALESCE(SUM(u.output_tokens), 0) AS output_tokens,
         COALESCE(SUM(CASE WHEN ${reportedSql} THEN 1 ELSE 0 END), 0) AS reported_token_turns
       FROM usage_events u
       ${whereClause}
       GROUP BY day_key`
    )
    .all(...params) as Array<Record<string, unknown>>;

  for (const r of dailyRows) {
    const dayKey = String(r.day_key);
    const existing = dailyMap.get(dayKey) ?? {
      date: dayKey,
      turns: 0,
      scheduleRuns: 0,
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      ...emptyUsageRollup(),
    };
    existing.turns += Number(r.turns ?? 0);
    existing.scheduleRuns += Number(r.schedule_runs ?? 0);
    existing.totalTokens += Number(r.total_tokens ?? 0);
    existing.inputTokens += Number(r.input_tokens ?? 0);
    existing.outputTokens += Number(r.output_tokens ?? 0);
    existing.reportedTokenTurns += Number(r.reported_token_turns ?? 0);
    dailyMap.set(dayKey, existing);
  }

  const applyGroupedCost = (
    providerId: ProviderId,
    modelId: string,
    dayKey: string,
    currency: string,
    amount: number
  ) => {
    addUsageReceipt(totals, false, amount, currency, compensation);
    if (!providerId.startsWith("api:")) {
      addUsageReceipt(cliOnlyTotals, false, amount, currency);
    }
    const pItem = providerMap.get(providerId);
    if (pItem) addUsageReceipt(pItem, false, amount, currency);
    const mItem = modelMap.get(`${providerId}::${modelId}`);
    if (mItem) addUsageReceipt(mItem, false, amount, currency);
    const dItem = dailyMap.get(dayKey);
    if (dItem) addUsageReceipt(dItem, false, amount, currency);
  };

  // Exact fixed-point nanodollar aggregation in SQL avoids IEEE-754 drift across thousands of sub-cent charges
  // while preserving sub-nanodollar and large-amount residuals without pulling raw rows into JS.
  const singleCurrencyCostRows = db
    .prepare(
      `SELECT
         u.provider_id,
         ${modelExpr} AS model_id,
         ${dayExpr} AS day_key,
         UPPER(u.cost_currency) AS currency,
         SUM(CASE WHEN ABS(u.cost_amount) < 10000 THEN CAST(ROUND(u.cost_amount * 1000000000) AS INTEGER) ELSE 0 END) AS scaled_int,
         SUM(CASE WHEN ABS(u.cost_amount) < 10000 THEN (u.cost_amount - CAST(ROUND(u.cost_amount * 1000000000) AS INTEGER) / 1000000000.0) ELSE u.cost_amount END) AS residual
       FROM usage_events u
       ${whereAnd("u.cost_amount IS NOT NULL AND u.cost_currency IS NOT NULL AND u.cost_currency != ''")}
       GROUP BY u.provider_id, ${modelExpr}, day_key, UPPER(u.cost_currency)`
    )
    .all(...params) as Array<Record<string, unknown>>;

  for (const r of singleCurrencyCostRows) {
    const providerId = String(r.provider_id) as ProviderId;
    const modelId = String(r.model_id);
    const dayKey = String(r.day_key);
    const currency = String(r.currency).toUpperCase();
    const scaledInt = Number(r.scaled_int ?? 0);
    const residual = Number(r.residual ?? 0);
    const amount = scaledInt / 1_000_000_000 + residual;
    if (Number.isFinite(amount)) {
      applyGroupedCost(providerId, modelId, dayKey, currency, amount);
    }
  }

  // Only rows that actually carry multi-currency JSON breakdowns are read into JS for safe parsing.
  const breakdownRows = db
    .prepare(
      `SELECT
         u.provider_id,
         ${modelExpr} AS model_id,
         ${dayExpr} AS day_key,
         b.charges
       FROM usage_breakdowns b
       INNER JOIN usage_events u ON u.id = b.usage_id
       ${whereClause}`
    )
    .all(...params) as Array<Record<string, unknown>>;

  for (const r of breakdownRows) {
    const charges = parseUsageCharges(r.charges);
    const providerId = String(r.provider_id) as ProviderId;
    const modelId = String(r.model_id);
    const dayKey = String(r.day_key);
    for (const [currency, amount] of Object.entries(charges)) {
      applyGroupedCost(providerId, modelId, dayKey, currency, amount);
    }
  }

  // Local SQLite historical activity metrics (sessions, messages, scheduled runs)
  const sessWhere: string[] = [];
  const sessParams: Array<string> = [];
  if (sinceIso) {
    sessWhere.push("created_at >= ?");
    sessParams.push(sinceIso);
  }
  if (projectId) {
    sessWhere.push("project_id = ?");
    sessParams.push(projectId);
  }
  const sessRow = db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM sessions ${sessWhere.length ? `WHERE ${sessWhere.join(" AND ")}` : ""}`
    )
    .get(...sessParams) as { cnt: number };

  const msgRow = projectId
    ? (db
        .prepare(
          `SELECT COUNT(*) AS total_cnt,
                  SUM(CASE WHEN m.role = 'assistant' THEN 1 ELSE 0 END) AS assistant_cnt
           FROM messages m
           JOIN sessions s ON s.id = m.session_id
           WHERE s.project_id = ?${sinceIso ? " AND m.created_at >= ?" : ""}`
        )
        .get(...(sinceIso ? [projectId, sinceIso] : [projectId])) as {
        total_cnt: number;
        assistant_cnt: number | null;
      })
    : (db
        .prepare(
          `SELECT COUNT(*) AS total_cnt,
                  SUM(CASE WHEN m.role = 'assistant' THEN 1 ELSE 0 END) AS assistant_cnt
           FROM messages m
           ${sinceIso ? "WHERE m.created_at >= ?" : ""}`
        )
        .get(...(sinceIso ? [sinceIso] : [])) as { total_cnt: number; assistant_cnt: number | null });

  const runWhere: string[] = [];
  const runParams: Array<string> = [];
  if (projectId) {
    runWhere.push("project_id = ?");
    runParams.push(projectId);
  }
  if (sinceIso) {
    runWhere.push("started_at >= ?");
    runParams.push(sinceIso);
  }
  const runRow = db
    .prepare(
      `SELECT COUNT(*) AS total_cnt,
              SUM(CASE WHEN status = 'succeeded' THEN 1 ELSE 0 END) AS ok_cnt,
              SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS fail_cnt
       FROM scheduled_task_runs
       ${runWhere.length ? `WHERE ${runWhere.join(" AND ")}` : ""}`
    )
    .get(...runParams) as { total_cnt: number; ok_cnt: number | null; fail_cnt: number | null };

  const byProvider: UsageProviderBreakdown[] = Array.from(providerMap.values()).sort(
    (a, b) => b.totalTokens - a.totalTokens || b.turns - a.turns
  );

  const byModel = Array.from(modelMap.values()).sort(
    (a, b) => b.totalTokens - a.totalTokens || b.turns - a.turns
  );

  const daily = Array.from(dailyMap.values()).sort((a, b) => a.date.localeCompare(b.date));

  const recentRows = db
    .prepare(
      `SELECT u.id, u.source, u.provider_id, u.model_id,
              u.input_tokens, u.output_tokens, u.total_tokens,
              COALESCE(u.tokens_reported, u.total_tokens > 0 OR u.input_tokens > 0 OR u.output_tokens > 0) AS tokens_reported,
              u.context_used, u.context_size, u.cost_amount, u.cost_currency,
              COALESCE(u.cost_estimated, 0) AS cost_estimated,
              COALESCE(u.search_count, 0) AS search_count, u.duration_ms,
              u.turn_id, u.actor_kind,
              u.ttft_ms, u.tool_duration_ms, u.approval_wait_ms, u.mcp_connect_ms, u.created_at
       FROM usage_events u
       ${whereClause}
       ORDER BY u.created_at DESC
       LIMIT 30`
    )
    .all(...params) as Array<Record<string, unknown>>;

  const recentEvents = recentRows.map((r) => ({
    id: String(r.id),
    tokensReported: Boolean(r.tokens_reported),
    source: usageSource(r.source),
    providerId: String(r.provider_id) as ProviderId,
    modelId: r.model_id ? String(r.model_id) : null,
    inputTokens: Number(r.input_tokens ?? 0),
    outputTokens: Number(r.output_tokens ?? 0),
    totalTokens: Number(r.total_tokens ?? 0),
    contextUsed: Number(r.context_used ?? 0),
    contextSize: Number(r.context_size ?? 0),
    costAmount: r.cost_amount != null ? Number(r.cost_amount) : null,
    costCurrency: r.cost_currency ? String(r.cost_currency) : null,
    costEstimated: Boolean(r.cost_estimated),
    searchCount: Math.max(0, Math.round(Number(r.search_count ?? 0))),
    durationMs: Number(r.duration_ms ?? 0),
    turnId: r.turn_id ? String(r.turn_id) : null,
    actorKind: r.actor_kind ? String(r.actor_kind) : null,
    ttftMs: r.ttft_ms != null ? Number(r.ttft_ms) : null,
    toolDurationMs: r.tool_duration_ms != null ? Number(r.tool_duration_ms) : null,
    approvalWaitMs: r.approval_wait_ms != null ? Number(r.approval_wait_ms) : null,
    mcpConnectMs: r.mcp_connect_ms != null ? Number(r.mcp_connect_ms) : null,
    createdAt: String(r.created_at),
  }));

  return {
    range,
    projectId: projectId ?? null,
    totals,
    cliOnlyTotals,
    localActivity: {
      totalSessions: Number(sessRow?.cnt ?? 0),
      totalMessages: Number(msgRow?.total_cnt ?? 0),
      assistantMessages: Number(msgRow?.assistant_cnt ?? 0),
      totalScheduledRuns: Number(runRow?.total_cnt ?? 0),
      succeededScheduledRuns: Number(runRow?.ok_cnt ?? 0),
      failedScheduledRuns: Number(runRow?.fail_cnt ?? 0),
    },
    byProvider,
    byModel,
    daily,
    recentEvents,
  };
}

export interface SessionUsageEventRow {
  id: string;
  sessionId: string;
  inputTokens: number;
  outputTokens: number;
  thoughtTokens: number;
  cachedTokens: number;
  totalTokens: number;
  durationMs: number;
  costAmount: number | null;
  costCurrency: string | null;
  charges: Record<string, number>;
  createdAt: string;
}

export function listSessionUsageRows(db: DatabaseSync, sessionId: string): SessionUsageEventRow[] {
  const rows = db
    .prepare(
      `SELECT u.id, u.session_id, u.input_tokens, u.output_tokens, u.thought_tokens,
              u.cached_tokens, u.total_tokens, u.duration_ms, u.cost_amount, u.cost_currency,
              b.charges, u.created_at
       FROM usage_events u
       LEFT JOIN usage_breakdowns b ON b.usage_id = u.id
       WHERE u.session_id = ?
       ORDER BY u.created_at ASC, u.rowid ASC`
    )
    .all(sessionId) as Array<Record<string, unknown>>;

  return rows.map((r) => {
    const charges: Record<string, number> = { ...parseUsageCharges(r.charges) };
    return {
      id: String(r.id),
      sessionId: String(r.session_id ?? sessionId),
      inputTokens: Math.max(0, Math.round(Number(r.input_tokens ?? 0))),
      outputTokens: Math.max(0, Math.round(Number(r.output_tokens ?? 0))),
      thoughtTokens: Math.max(0, Math.round(Number(r.thought_tokens ?? 0))),
      cachedTokens: Math.max(0, Math.round(Number(r.cached_tokens ?? 0))),
      totalTokens: Math.max(0, Math.round(Number(r.total_tokens ?? 0))),
      durationMs: Math.max(0, Math.round(Number(r.duration_ms ?? 0))),
      costAmount:
        r.cost_amount != null && Number.isFinite(Number(r.cost_amount)) ? Number(r.cost_amount) : null,
      costCurrency: r.cost_currency ? String(r.cost_currency).toUpperCase() : null,
      charges,
      createdAt: String(r.created_at ?? ""),
    };
  });
}
