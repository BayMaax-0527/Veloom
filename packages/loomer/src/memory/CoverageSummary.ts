import { DEFAULT_LOCALE, type LocaleCode } from "../ldce/LocalePolicies.js";
import { type Namespace, normalizeNamespace } from "../storage/MemoryPrimitives.js";
import type { SyncSqliteDriver } from "../storage/SyncSqliteDriver.js";

export type CoverageCategoryState =
  | "checked"
  | "active_not_checked_this_turn"
  | "history_only_paused"
  | "backlog_pending"
  | "sync_gap"
  | "truncated";

export interface CategoryCoverageEntry {
  category: string;
  state: CoverageCategoryState;
  lastSyncedAt: string | null;
  pendingCount: number;
  hasGap: boolean;
}

export interface SourceCoverageSummary {
  asOf: string;
  complete: boolean;
  truncated: boolean;
  categories: CategoryCoverageEntry[];
  /** Privacy-safe natural-language summary (never exposes source names, raw gap notes, paths, or unauthorized sources). */
  summary: string;
}

export interface SourceCoverageOptions {
  domain: Namespace;
  namespace?: Namespace;
  external: boolean;
  now: number;
  checkedSources?: readonly string[];
  truncated?: boolean;
  projectId?: string;
  sourceIds?: readonly string[];
  locale?: LocaleCode;
}

const EN_CATEGORY_LABELS: Readonly<Record<string, string>> = Object.freeze({
  mail: "Email",
  sent: "Sent email",
  calendar: "Calendar",
  workspace: "Workspace files",
  cli: "Team messages",
  mcp: "External tools",
  chat: "Chat history",
  capture: "Local notes",
  temporary: "Temporary watches",
  api: "API events",
  webhook: "Webhooks",
  git: "Repository history",
  ticket: "Tickets",
});

const ZH_CATEGORY_LABELS: Readonly<Record<string, string>> = Object.freeze({
  mail: "邮件",
  sent: "已发送邮件",
  calendar: "日历",
  workspace: "项目文件",
  cli: "协作消息",
  mcp: "外部工具源",
  chat: "对话记录",
  capture: "本机速记",
  temporary: "临时关注",
});

export const GLOBAL_PROJECT_SHARED_CATEGORIES: ReadonlySet<string> = new Set([
  "mail",
  "sent",
  "cli",
  "mcp",
  "capture",
  "agent_decision",
]);

/**
 * When `projectId` is specified, allow sources explicitly scoped to `projectId` PLUS
 * same-namespace `access_tier === 'full'` shared communication/capture/decision sources
 * (`project_scope_id === null`), while blocking other projects, `calendar`, `local_only`,
 * and non-matching `temporary`/`workspace`/`chat`.
 */
export function isProjectVisibleSource(
  source: {
    category: string;
    access_tier?: string;
    project_scope_id?: string | null;
  },
  projectId: string | undefined
): boolean {
  if (projectId === undefined) return true;
  if (source.project_scope_id === projectId) return true;
  if (source.project_scope_id != null) return false;
  return source.access_tier === "full" && GLOBAL_PROJECT_SHARED_CATEGORIES.has(source.category);
}

function formatCategoryClause(
  category: string,
  state: CoverageCategoryState,
  pendingCount: number,
  neverSyncedCount: number,
  locale: LocaleCode
): string {
  if (locale === "zh-CN") {
    const label = ZH_CATEGORY_LABELS[category] ?? category;
    if (state === "checked") return `${label}已核对`;
    if (state === "history_only_paused") return `${label}部分或全部暂停同步（仅含历史记录）`;
    if (state === "backlog_pending") return `${label}仍有 ${pendingCount} 条待处理积压`;
    if (state === "sync_gap") return `${label}存在同步缺口`;
    if (state === "truncated") return `${label}查询结果已截断`;
    if (neverSyncedCount > 0) return `${label}尚未完成首次同步`;
    return `${label}本轮未重新拉取`;
  }
  const label = EN_CATEGORY_LABELS[category] ?? category;
  if (state === "checked") return `${label} checked`;
  if (state === "history_only_paused") return `${label} paused (history only)`;
  if (state === "backlog_pending") return `${label} has ${pendingCount} pending item(s)`;
  if (state === "sync_gap") return `${label} has sync gap(s)`;
  if (state === "truncated") return `${label} results truncated`;
  if (neverSyncedCount > 0) return `${label} has not completed initial sync`;
  return `${label} not re-fetched this turn`;
}

/**
 * Build a minimal, privacy-safe source coverage summary for prompts and tool outputs.
 * Strictly hides unauthorized/`local_only`/`restored` sources on external channels and strips
 * raw gap notes, addresses, channel names, and file paths.
 */
export function buildSourceCoverageSummary(
  driver: SyncSqliteDriver,
  options: SourceCoverageOptions
): SourceCoverageSummary {
  const domain = normalizeNamespace(options.namespace ?? options.domain);
  const { external, now, checkedSources, truncated = false, projectId, sourceIds } = options;
  const locale = options.locale ?? DEFAULT_LOCALE;

  const rows = driver
    .prepare(
      `SELECT source_id, category, collection_state, access_tier, project_scope_id, last_synced_at, last_gap_note
       FROM sources_cursor
       WHERE domain=? AND category NOT IN ('agent_decision','supplement') AND collection_state!='removed'`
    )
    .all<{
      source_id: string;
      category: string;
      collection_state: string;
      access_tier: string;
      project_scope_id: string | null;
      last_synced_at: number;
      last_gap_note: string;
    }>(domain);

  const visibleRows = rows.filter((row) => {
    if (external && (row.access_tier !== "full" || row.collection_state === "restored")) return false;
    if (!isProjectVisibleSource(row, projectId)) return false;
    if (sourceIds && !sourceIds.includes(row.source_id)) return false;
    return true;
  });

  const pendingStmt = driver.prepare(
    "SELECT COUNT(*) AS n FROM originals WHERE source_id=? AND active=1 AND ingest_status='pending'"
  );
  const checkedSet = checkedSources ? new Set(checkedSources) : null;

  const byCategory = new Map<
    string,
    {
      activeCount: number;
      pausedCount: number;
      checkedCount: number;
      neverSyncedCount: number;
      pendingCount: number;
      hasGap: boolean;
      latestSync: number;
      oldestActiveSync: number;
    }
  >();

  for (const row of visibleRows) {
    const entry = byCategory.get(row.category) ?? {
      activeCount: 0,
      pausedCount: 0,
      checkedCount: 0,
      neverSyncedCount: 0,
      pendingCount: 0,
      hasGap: false,
      latestSync: 0,
      oldestActiveSync: Infinity,
    };
    if (row.collection_state === "active") {
      entry.activeCount += 1;
      if (row.last_synced_at <= 0) {
        entry.neverSyncedCount += 1;
      } else if (row.last_synced_at < entry.oldestActiveSync) {
        entry.oldestActiveSync = row.last_synced_at;
      }
    } else {
      entry.pausedCount += 1;
    }
    if (checkedSet?.has(row.source_id)) entry.checkedCount += 1;
    const pendingCount = Number(pendingStmt.get<{ n?: number }>(row.source_id)?.n ?? 0);
    entry.pendingCount += pendingCount;
    if (row.last_gap_note && row.last_gap_note.trim().length > 0) entry.hasGap = true;
    if (row.last_synced_at > entry.latestSync) entry.latestSync = row.last_synced_at;
    byCategory.set(row.category, entry);
  }

  const categories: CategoryCoverageEntry[] = [];
  let complete = visibleRows.length > 0 && !truncated;
  let minWatermark = Infinity;
  const parts: string[] = [];

  for (const [category, info] of byCategory.entries()) {
    let state: CoverageCategoryState;
    if (info.activeCount === 0) {
      state = "history_only_paused";
      complete = false;
    } else if (info.hasGap) {
      state = "sync_gap";
      complete = false;
    } else if (info.pendingCount > 0) {
      state = "backlog_pending";
      complete = false;
    } else if (info.pausedCount > 0) {
      state = "history_only_paused";
      complete = false;
    } else if (truncated) {
      state = "truncated";
      complete = false;
    } else if (info.neverSyncedCount > 0 || (checkedSet && info.checkedCount < info.activeCount)) {
      state = "active_not_checked_this_turn";
      complete = false;
    } else {
      state = "checked";
      if (info.oldestActiveSync < minWatermark) minWatermark = info.oldestActiveSync;
    }

    const lastSyncedAt = info.latestSync > 0 ? new Date(info.latestSync).toISOString() : null;
    categories.push({
      category,
      state,
      lastSyncedAt,
      pendingCount: info.pendingCount,
      hasGap: info.hasGap,
    });
    parts.push(formatCategoryClause(category, state, info.pendingCount, info.neverSyncedCount, locale));
  }

  const asOf = new Date(now).toISOString();
  let summary: string;
  if (locale === "zh-CN") {
    const watermarkLabel =
      !checkedSet && Number.isFinite(minWatermark) && minWatermark > 0
        ? `截至最近同步 ${new Date(minWatermark).toISOString()}`
        : `截至 ${asOf}`;
    summary =
      visibleRows.length === 0
        ? "当前范围暂无已授权可核对来源，仅能基于当前对话内容回答。"
        : complete
          ? `${watermarkLabel}，${parts.join("；")}，当前范围覆盖完整。`
          : `${watermarkLabel}，${parts.join("；")}${truncated ? "；结果已截断" : ""}。存在未完整核对的范围，不能据此下全称否定结论。`;
  } else {
    const watermarkLabel =
      !checkedSet && Number.isFinite(minWatermark) && minWatermark > 0
        ? `As of last sync ${new Date(minWatermark).toISOString()}`
        : `As of ${asOf}`;
    summary =
      visibleRows.length === 0
        ? "No authorized sources are available in the current scope; answer only from current conversation context."
        : complete
          ? `${watermarkLabel}: ${parts.join("; ")}. Coverage is complete for this scope.`
          : `${watermarkLabel}: ${parts.join("; ")}${truncated ? "; results truncated" : ""}. Coverage is incomplete; do not draw universal negative conclusions.`;
  }

  return {
    asOf,
    complete,
    truncated,
    categories,
    summary,
  };
}
