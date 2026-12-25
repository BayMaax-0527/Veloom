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
         context_used, context_size, cost_amount, cost_currency, cumulative_cost_session_id,
         cumulative_cost_amount, search_count, duration_ms, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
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
      cumulativeSession,
      cumulativeSession ? reportedCost : null,
      searchCount,
      durationMs,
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
    whereParts.push("created_at >= ?");
    params.push(sinceIso);
  }
  if (projectId) {
    whereParts.push("project_id = ?");
    params.push(projectId);
  }
  const whereClause = whereParts.length > 0 ? `WHERE ${whereParts.join(" AND ")}` : "";

  const rows = db
    .prepare(
      `SELECT id, session_id, project_id, source, provider_id, model_id,
              input_tokens, output_tokens, thought_tokens, cached_tokens, total_tokens,
              COALESCE(tokens_reported, total_tokens > 0 OR input_tokens > 0 OR output_tokens > 0) AS tokens_reported,
              context_used, context_size, cost_amount, cost_currency, charges,
              COALESCE(search_count, 0) AS search_count, duration_ms, created_at
       FROM usage_events LEFT JOIN usage_breakdowns ON usage_breakdowns.usage_id=usage_events.id
       ${whereClause}
       ORDER BY created_at DESC`
    )
    .all(...params) as Array<Record<string, unknown>>;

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
  };
  const cliOnlyTotals = {
    turns: 0,
    totalTokens: 0,
    ...emptyUsageRollup(),
  };
  let totalDurationMs = 0;
  const compensation: Record<string, number> = Object.create(null);

  const providerMap = new Map<ProviderId, UsageProviderBreakdown & { _durationSum: number }>();
  const modelMap = new Map<string, UsageModelBreakdown>();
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

  for (const r of rows) {
    const providerId = String(r.provider_id) as ProviderId;
    const isApi = providerId.startsWith("api:");
    const source = usageSource(r.source);
    const modelId = r.model_id ? String(r.model_id) : "默认模型";
    const inputTokens = Number(r.input_tokens ?? 0);
    const outputTokens = Number(r.output_tokens ?? 0);
    const thoughtTokens = Number(r.thought_tokens ?? 0);
    const cachedTokens = Number(r.cached_tokens ?? 0);
    const totalTokens = Number(r.total_tokens ?? 0);
    const contextUsed = Number(r.context_used ?? 0);
    const contextSize = Number(r.context_size ?? 0);
    const reported = Boolean(r.tokens_reported);
    const costAmount = r.cost_amount != null ? Number(r.cost_amount) : null;
    const costCurrency = r.cost_currency ? String(r.cost_currency).toUpperCase() : null;
    const charges = parseUsageCharges(r.charges);
    const applyReceipt = (target: UsageRollup, correction?: Record<string, number>) => {
      addUsageReceipt(target, reported, costAmount, costCurrency, correction);
      for (const [currency, amount] of Object.entries(charges))
        addUsageReceipt(target, false, amount, currency, correction);
    };
    const searchCount = Math.max(0, Math.round(Number(r.search_count ?? 0)));
    const durationMs = Number(r.duration_ms ?? 0);
    const createdAt = String(r.created_at);

    totals.turns += 1;
    if (source === "schedule") totals.scheduleRuns += 1;
    else if (source === "chat") totals.chatTurns += 1;
    else totals.loomTurns += 1;
    // Count before the recent-events view is truncated. Tokens do not prove a dollar charge.
    if (costAmount === null || costCurrency !== "USD") {
      totals.usdUnverifiedTurns++;
      if (source.startsWith("loom_")) totals.loomUsdUnverifiedTurns++;
    }
    totals.inputTokens += inputTokens;
    totals.outputTokens += outputTokens;
    totals.thoughtTokens += thoughtTokens;
    totals.cachedTokens += cachedTokens;
    totals.totalTokens += totalTokens;
    totals.searchCount += searchCount;
    if (contextUsed > totals.maxContextUsed) {
      totals.maxContextUsed = contextUsed;
      totals.maxContextSize = contextSize;
    }
    applyReceipt(totals, compensation);
    totalDurationMs += durationMs;

    if (!isApi) {
      cliOnlyTotals.turns += 1;
      cliOnlyTotals.totalTokens += totalTokens;
      applyReceipt(cliOnlyTotals);
    }

    const pItem = providerMap.get(providerId) ?? {
      providerId,
      kind: isApi ? "api" : "acp",
      turns: 0,
      scheduleRuns: 0,
      inputTokens: 0,
      outputTokens: 0,
      thoughtTokens: 0,
      cachedTokens: 0,
      totalTokens: 0,
      maxContextUsed: 0,
      maxContextSize: 0,
      ...emptyUsageRollup(),
      avgDurationMs: 0,
      lastUsedAt: null,
      _durationSum: 0,
    };
    pItem.turns += 1;
    if (source === "schedule") pItem.scheduleRuns += 1;
    pItem.inputTokens += inputTokens;
    pItem.outputTokens += outputTokens;
    pItem.thoughtTokens += thoughtTokens;
    pItem.cachedTokens += cachedTokens;
    pItem.totalTokens += totalTokens;
    if (contextUsed > pItem.maxContextUsed) {
      pItem.maxContextUsed = contextUsed;
      pItem.maxContextSize = contextSize;
    }
    applyReceipt(pItem);
    pItem._durationSum += durationMs;
    if (!pItem.lastUsedAt || createdAt > pItem.lastUsedAt) pItem.lastUsedAt = createdAt;
    providerMap.set(providerId, pItem);

    const mKey = `${providerId}::${modelId}`;
    const mItem = modelMap.get(mKey) ?? {
      providerId,
      modelId,
      turns: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      ...emptyUsageRollup(),
      lastUsedAt: null,
    };
    mItem.turns += 1;
    mItem.inputTokens += inputTokens;
    mItem.outputTokens += outputTokens;
    mItem.totalTokens += totalTokens;
    applyReceipt(mItem);
    if (!mItem.lastUsedAt || createdAt > mItem.lastUsedAt) mItem.lastUsedAt = createdAt;
    modelMap.set(mKey, mItem);

    const dt = new Date(createdAt);
    const dayKey = Number.isNaN(dt.getTime()) ? createdAt.slice(0, 10) : formatLocalDate(dt);
    const dItem = dailyMap.get(dayKey) ?? {
      date: dayKey,
      turns: 0,
      scheduleRuns: 0,
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      ...emptyUsageRollup(),
    };
    dItem.turns += 1;
    if (source === "schedule") dItem.scheduleRuns += 1;
    dItem.totalTokens += totalTokens;
    dItem.inputTokens += inputTokens;
    dItem.outputTokens += outputTokens;
    applyReceipt(dItem);
    dailyMap.set(dayKey, dItem);
  }

  totals.avgDurationMs = totals.turns > 0 ? Math.round(totalDurationMs / totals.turns) : 0;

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

  const msgWhere: string[] = [];
  const msgParams: Array<string> = [];
  if (sinceIso) {
    msgWhere.push("m.created_at >= ?");
    msgParams.push(sinceIso);
  }
  if (projectId) {
    msgWhere.push("s.project_id = ?");
    msgParams.push(projectId);
  }
  const msgRow = db
    .prepare(
      `SELECT COUNT(*) AS total_cnt,
              SUM(CASE WHEN m.role = 'assistant' THEN 1 ELSE 0 END) AS assistant_cnt
       FROM messages m
       JOIN sessions s ON s.id = m.session_id
       ${msgWhere.length ? `WHERE ${msgWhere.join(" AND ")}` : ""}`
    )
    .get(...msgParams) as { total_cnt: number; assistant_cnt: number | null };

  const runWhere: string[] = [];
  const runParams: Array<string> = [];
  if (sinceIso) {
    runWhere.push("started_at >= ?");
    runParams.push(sinceIso);
  }
  if (projectId) {
    runWhere.push("project_id = ?");
    runParams.push(projectId);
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

  const byProvider: UsageProviderBreakdown[] = Array.from(providerMap.values())
    .map(({ _durationSum, ...item }) => ({
      ...item,
      avgDurationMs: item.turns > 0 ? Math.round(_durationSum / item.turns) : 0,
    }))
    .sort((a, b) => b.totalTokens - a.totalTokens || b.turns - a.turns);

  const byModel = Array.from(modelMap.values()).sort(
    (a, b) => b.totalTokens - a.totalTokens || b.turns - a.turns
  );

  const daily = Array.from(dailyMap.values()).sort((a, b) => a.date.localeCompare(b.date));

  const recentEvents = rows.slice(0, 30).map((r) => ({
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
    searchCount: Math.max(0, Math.round(Number(r.search_count ?? 0))),
    durationMs: Number(r.duration_ms ?? 0),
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
