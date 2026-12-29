import type { DatabaseSync } from "node:sqlite";
import type { LiteDomain } from "@veloom/shared/LoomLite.js";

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
  /** Privacy-safe natural-language summary (never exposes source names, raw gap notes, paths or unauthorized sources). */
  summary: string;
}

const CATEGORY_LABELS: Record<string, string> = {
  mail: "邮件",
  sent: "已发送邮件",
  calendar: "日历",
  workspace: "项目文件",
  cli: "协作消息",
  mcp: "外部工具源",
  chat: "对话记录",
  capture: "本机速记",
  temporary: "临时关注",
};

const GLOBAL_PROJECT_SHARED_CATEGORIES = new Set(["mail", "sent", "cli", "mcp", "capture", "agent_decision"]);

/**
 * When `projectId` is specified (e.g. project conversations & scheduled tasks via LiteTools),
 * allow sources explicitly scoped to `projectId` PLUS same-domain `access_tier === 'full'`
 * global communication/capture/decision sources (`project_scope_id === null`), while strictly
 * blocking other projects, `calendar`, `local_only`, and non-matching `temporary`/`workspace`/`chat`.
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

/**
 * Build a minimal, privacy-safe source coverage summary for model prompts and tool outputs.
 * Strictly hides unauthorized/local_only sources on external channels and strips raw gap notes,
 * email addresses, group names, and file paths.
 */
export function buildSourceCoverageSummary(
  db: DatabaseSync,
  options: {
    domain: LiteDomain;
    external: boolean;
    now: number;
    checkedSources?: readonly string[];
    truncated?: boolean;
    projectId?: string;
    sourceIds?: readonly string[];
  }
): SourceCoverageSummary {
  const { domain, external, now, checkedSources, truncated = false, projectId, sourceIds } = options;
  const rows = db
    .prepare(
      `SELECT source_id, category, collection_state, access_tier, project_scope_id, last_synced_at, last_gap_note
       FROM sources_cursor
       WHERE domain=? AND category NOT IN ('agent_decision','supplement') AND collection_state!='removed'`
    )
    .all(domain) as Array<{
    source_id: string;
    category: string;
    collection_state: string;
    access_tier: string;
    project_scope_id: string | null;
    last_synced_at: number;
    last_gap_note: string;
  }>;

  const visibleRows = rows.filter((row) => {
    if (external && (row.access_tier !== "full" || row.collection_state === "restored")) return false;
    if (!isProjectVisibleSource(row, projectId)) return false;
    if (sourceIds && !sourceIds.includes(row.source_id)) return false;
    return true;
  });

  const pendingStmt = db.prepare(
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
    const pendingCount = Number((pendingStmt.get(row.source_id) as { n?: number } | undefined)?.n ?? 0);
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

    const label = CATEGORY_LABELS[category] ?? category;
    if (state === "checked") parts.push(`${label}已核对`);
    else if (state === "history_only_paused") parts.push(`${label}部分或全部暂停同步（仅含历史记录）`);
    else if (state === "backlog_pending") parts.push(`${label}仍有 ${info.pendingCount} 条待处理积压`);
    else if (state === "sync_gap") parts.push(`${label}存在同步缺口`);
    else if (state === "truncated") parts.push(`${label}查询结果已截断`);
    else if (info.neverSyncedCount > 0) parts.push(`${label}尚未完成首次同步`);
    else parts.push(`${label}本轮未重新拉取`);
  }

  const asOf = new Date(now).toISOString();
  const watermarkLabel =
    !checkedSet && Number.isFinite(minWatermark) && minWatermark > 0
      ? `截至最近同步 ${new Date(minWatermark).toISOString()}`
      : `截至 ${asOf}`;
  const summary =
    visibleRows.length === 0
      ? "当前范围暂无已授权可核对来源，仅能基于当前对话内容回答。"
      : complete
        ? `${watermarkLabel}，${parts.join("；")}，当前范围覆盖完整。`
        : `${watermarkLabel}，${parts.join("；")}${truncated ? "；结果已截断" : ""}。存在未完整核对的范围，不能据此下全称否定结论。`;

  return {
    asOf,
    complete,
    truncated,
    categories,
    summary,
  };
}
